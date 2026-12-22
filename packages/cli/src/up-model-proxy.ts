/**
 * The model proxy for `factory up --agents` (packages/model-proxy), its price table loader,
 * startup price warnings, and the run tokens it accepts.
 *
 * - The upstream keys come from this process's environment (`ANTHROPIC_API_KEY`,
 *   `OPENAI_API_KEY`, `GEMINI_API_KEY`, and the optional `*_UPSTREAM_URL`s), are held in memory
 *   by the proxy and are never written anywhere, logged or handed to a sandbox.
 * - Each run gets one `sfrun_` token, issued the first time one of its agent attempts needs it,
 *   with the run's budget: a token cap always, and the run's `max_cost_usd` as a dollar cap when
 *   a price table is supplied. If a model has no price in the table, dollar enforcement fails open
 *   for that model while the token cap stays in force, and a clear warning is printed.
 * - A run's token after a restart carries only what is left: the cap minus what the run's events
 *   already recorded (`spentBy`). The engine remembers the spend; without this the proxy's own
 *   ceiling would start over at the full limit each time `factory up` restarts.
 * - The token is revoked when the run ends (`revokeEnded`, called with the runs still active),
 *   and every run token is revoked at shutdown.
 * - A token may call only the models the run's pinned workflow uses (`workflowModelGrant`): for
 *   each agent stage, the model its attempt's request carries, which is the stage's own or, under
 *   a team policy that restricts models, the harness default the run's config pinned when it was
 *   compiled, never one read from this installation's harness registry (P2-F81); each target of a
 *   selected router; and each judge's model. Every one is checked against the pinned policy.
 * - With `--serve-workers` (`leaseFile`), tokens are per lease and outlive a coordinator restart
 *   (ADR-0014). The file, the proxy's spend ledger, keeps each lease token's record (its SHA-256,
 *   never the token), each run's account (the allowance, what its requests settled, and what was
 *   set aside for requests in flight, written before each request is sent; P2-R2a H6), and the
 *   proxy's port, which a restarted proxy binds again so a running sandbox lane's forwarder still
 *   reaches it (H4). What a restart does with it (P2-R2d):
 *   - The whole ledger is checked before any of it is taken back. One that can't be read or
 *     doesn't add up, or that is gone though one was kept here before (`<file>.created` says
 *     so), is left as it is, as evidence, and no lease token is minted or honored, with the reason
 *     logged and in every refusal, until an operator recovers it (N1).
 *   - A run taken back spends nothing until its account has been checked against what its
 *     recorded events say it spent. Its requests wait for that check, and a check that fails
 *     refuses them (503) and is tried again by the next one (N2).
 *   - A stop refuses new requests, gives those in flight a few seconds, and leaves the lease
 *     records as they are, so a restart within their leases honors them again (N3).
 *   - A saved port that is taken while lease tokens are live refuses the start: a lane that was
 *     running reaches the proxy only there (N4).
 *   - A renewal answers only once the new expiry is on disk (N8).
 *
 * The proxy listens on 127.0.0.1 only. Boxes never reach it directly with a token: the egress
 * lane (up-sandboxes.ts) swaps the placeholder key the harness sends for the run's token.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createSecretGuard,
  defaultHarnessModel,
  harnessModelProvider,
} from "@agentrail/agent-stage";
import type { AgentStage, Limits, Usage } from "@agentrail/contracts";
import { type CatalogEntry, KNOWN_AGENT_LOGINS, selectModel } from "@agentrail/judge";
import {
  type Budget,
  createModelProxy,
  type LeaseTokenRecord,
  loadPriceTableFile,
  normalizePriceTable,
  type PriceInput,
  type PriceTable,
  type PriceTableResult,
  type Provider,
  priceFor,
  type RunAccountRecord,
  type RunningProxy,
  RunRegistry,
  serveProxy,
  type UsageRecord,
  upstreamsFromEnv,
} from "@agentrail/model-proxy";
import {
  agentModelSelection,
  branchAgent,
  type CompiledFactory,
  type CompiledWorkflow,
  harnessRefusal,
  modelRefusal,
  restrictsModels,
  routerTargets,
} from "@agentrail/workflow";
import { credentialRequest, type EnterCredentialLane } from "./credential-lane.ts";

/** A run's token cap when nothing else is configured: generous, but a hard stop. */
export const DEFAULT_RUN_MAX_TOKENS = 50_000_000;
const DAY = 86_400_000;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export type ModelProxyOptions = {
  env: Record<string, string | undefined>;
  /** USD per million tokens by model id or `vendor/prefix*`; enables dollar caps. */
  prices?: PriceInput;
  maxTokensPerRun?: number;
  port?: number;
  now?: () => number;
  /** Called once per distinct unpriced model when a run with `max_cost_usd` hits one. */
  onWarn?: (message: string) => void;
  /** One line per request, without tokens or keys (packages/model-proxy's usage record). */
  onUsage?: (record: UsageRecord) => void;
  log?: (line: string) => void;
  /** Replaces the upstream fetch (tests). */
  fetch?: typeof fetch;
  /**
   * What a run has already spent, by its recorded events, when its token is issued. The token's
   * budget is the rest of the run's caps. `factory up` reads it from the engine, so a run that
   * was active before a restart doesn't get its full limit again.
   */
  spentBy?: (runId: string) => Promise<RunSpend | undefined>;
  /**
   * Whether a lease is live in the coordinator's lease table (`factory up --serve-workers`):
   * asked on every request a lease token makes (ADR-0018).
   */
  live?: (lease: { runId: string; leaseId: string }) => Promise<boolean>;
  /**
   * Where lease tokens are kept across a restart (`factory up --serve-workers`): each token's
   * record, its SHA-256 and never the token, written before the mint answers, so a worker whose
   * attempt outlives a coordinator restart keeps using its token once the coordinator is back
   * (ADR-0014: "leases still within their TTL renew as soon as the coordinator is back"); each
   * run's account, written before each of its requests is sent, so a restart never gives a run
   * back what it spent (P2-R2a H6); and the port, bound again at the next start unless `port`
   * says otherwise, so lanes opened before a restart reach the proxy after it (H4).
   */
  leaseFile?: string;
  /**
   * How long a stop waits for requests in flight before cutting them: by default 5 s with a
   * `leaseFile`, none without.
   */
  drainMs?: number;
};

/**
 * A lease token's renewal that couldn't be kept across a restart (N8), so the token wasn't moved:
 * retryable, unlike `model_token` (the token is gone). The model's counterpart of up-git-proxy's
 * `GIT_PROXY_PERSISTENCE`.
 */
export const MODEL_TOKEN_PERSISTENCE = "model_token_persistence";

/** What `leaseFile` holds (version 2). */
type LeaseFile = {
  version: 2;
  /** The port the proxy listened on: a restart binds it again. */
  port?: number;
  runs: RunAccountRecord[];
  leases: LeaseTokenRecord[];
};

/**
 * What a start finds at `leaseFile`: nothing, on the first use of the state directory; a ledger
 * that adds up; or one it can't trust, with what is wrong (P2-R2d N1).
 */
type Ledger =
  | { kind: "new" }
  | { kind: "kept"; file: LeaseFile }
  | { kind: "damaged"; problem: string };

/** The file next to the ledger that says one was kept here: a missing ledger is then lost. */
export const ledgerMarker = (leaseFile: string) => `${leaseFile}.created`;

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isName = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const PROVIDERS: readonly string[] = [
  "anthropic",
  "openai",
  "gemini",
  "ollama",
  "openai-compatible",
];

/** What is wrong with a run's account in the ledger, if anything. */
function accountProblem(value: unknown): string | undefined {
  const run = value as Partial<RunAccountRecord> | null;
  if (!run || typeof run !== "object") return "isn't an object";
  if (!isName(run.runId)) return "has no run id";
  if (!Array.isArray(run.providers) || !run.providers.every((p) => PROVIDERS.includes(p)))
    return "has no list of providers";
  if (!Array.isArray(run.models) || !run.models.every((m) => typeof m === "string"))
    return "has no list of models";
  const b = run.budget;
  if (!b || typeof b !== "object" || !isCount(b.maxTokens)) return "has no token cap";
  if (b.maxUsd !== undefined && !isCount(b.maxUsd)) return "has a bad dollar cap";
  if (b.maxRequests !== undefined && !isCount(b.maxRequests)) return "has a bad request cap";
  for (const key of ["requests", "tokens", "usd", "reservedTokens", "reservedUsd"] as const)
    if (!isCount(run[key])) return `has a bad ${key}`;
  return undefined;
}

/** What is wrong with a lease token's record in the ledger, if anything. */
function leaseProblem(value: unknown, runs: ReadonlySet<string>): string | undefined {
  const lease = value as Partial<LeaseTokenRecord> | null;
  if (!lease || typeof lease !== "object") return "isn't an object";
  if (!isName(lease.id) || !isName(lease.leaseId)) return "has no id";
  if (!isName(lease.runId) || !runs.has(lease.runId)) return "names no run account in the ledger";
  if (!isCount(lease.expiresAt) || !isCount(lease.cap) || lease.expiresAt > lease.cap)
    return "has a bad expiry or cap";
  if (typeof lease.hash !== "string" || !/^[a-f0-9]{64}$/.test(lease.hash))
    return "has a bad token hash";
  return undefined;
}

/** The ledger as found: every account and record checked, and each lease's run present. */
function readLedger(path: string): Ledger {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "ENOENT")
      return { kind: "damaged", problem: `it can't be read (${message(error)})` };
    return existsSync(ledgerMarker(path))
      ? {
          kind: "damaged",
          problem: `it is missing, though ${ledgerMarker(path)} says one was kept here`,
        }
      : { kind: "new" };
  }
  let value: Partial<LeaseFile> | null;
  try {
    value = JSON.parse(text) as Partial<LeaseFile> | null;
  } catch (error) {
    return { kind: "damaged", problem: `it isn't JSON (${message(error)})` };
  }
  if (!value || typeof value !== "object" || value.version !== 2)
    return { kind: "damaged", problem: "it isn't a version 2 ledger" };
  const port = value.port;
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65_536))
    return { kind: "damaged", problem: "its port isn't one" };
  if (!Array.isArray(value.runs) || !Array.isArray(value.leases))
    return { kind: "damaged", problem: "it has no list of runs or of lease tokens" };
  const runs = new Set<string>();
  for (const [i, run] of value.runs.entries()) {
    const problem = accountProblem(run);
    if (problem) return { kind: "damaged", problem: `runs[${i}] ${problem}` };
    if (runs.has(run.runId)) return { kind: "damaged", problem: `run ${run.runId} is in it twice` };
    runs.add(run.runId);
  }
  const ids = new Set<string>();
  const hashes = new Set<string>();
  for (const [i, lease] of value.leases.entries()) {
    const problem = leaseProblem(lease, runs);
    if (problem) return { kind: "damaged", problem: `leases[${i}] ${problem}` };
    if (ids.has(lease.id) || hashes.has(lease.hash))
      return { kind: "damaged", problem: `lease token ${lease.id} is in it twice` };
    ids.add(lease.id);
    hashes.add(lease.hash);
  }
  return {
    kind: "kept",
    file: {
      version: 2,
      ...(port === undefined ? {} : { port }),
      runs: value.runs,
      leases: value.leases,
    },
  };
}

/** What a lease token's budget and models come from: the run's pinned workflow and its limits. */
export type LeaseTokenSource = {
  runConfig(runId: string): Promise<{ limits: Limits; workflow: CompiledWorkflow }>;
  judgeCatalog?: readonly CatalogEntry[];
  authorLogin?: string;
};

/** The dispatcher's model-token adapter (`LeaseAccess.model` in `@agentrail/workflow`). */
export type LeaseTokens = {
  mint(lease: {
    id: string;
    runId: string;
    leaseId: string;
    stage?: { id: string };
    expiresAt: number;
    cap: number;
  }): Promise<
    { ok: true; value: { token: string; expiresAt: number } } | { ok: false; error: ProxyError }
  >;
  renew(
    id: string,
    expiresAt: number,
  ): Promise<{ ok: true; value: undefined } | { ok: false; error: ProxyError }>;
  revoke(id: string): Promise<void>;
};
type ProxyError = { code: string; message: string };

/** A run's recorded spend: dollars and model tokens (input plus output). */
export type RunSpend = { usd: number; tokens: number };

/** Sums a run's recorded usage (`RunView.usage`). Missing or bad numbers count as zero. */
export function spendOf(usage: readonly Usage[]): RunSpend {
  const n = (v: number | undefined) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
  let usd = 0;
  let tokens = 0;
  for (const u of usage) {
    usd += n(u.costUsd);
    tokens += n(u.inputTokens) + n(u.outputTokens);
  }
  return { usd, tokens };
}

export type RunTokens = {
  /** The run's token, issued on first use. */
  tokenFor(runId: string, limits: Limits, models?: readonly string[]): Promise<string>;
  /** Revokes the tokens of runs not in `active`. Returns the runs revoked. */
  revokeEnded(active: ReadonlySet<string>): string[];
  /** Runs holding a live token. */
  live(): string[];
  revokeAll(): void;
};

export type ModelProxy = {
  useCredentialLane?(enter: EnterCredentialLane): void;
  url: string;
  providers: Provider[];
  prices: PriceTable;
  tokens: RunTokens;
  /**
   * One token per lease instead of one per run (`factory up --serve-workers`, ADR-0018): minted by
   * the dispatcher under its id for the lease (`mt:<leaseId>`), lapsing with the lease, and
   * checked against the live lease table (`live`) on every request.
   */
  leaseTokens(source: LeaseTokenSource): LeaseTokens;
  registry: RunRegistry;
  close(): Promise<void>;
};

export type UnpricedModelsReport = {
  /** Workflows that set `max_cost_usd` and have at least one unpriced (or unspecified) model. */
  readonly workflows: readonly string[];
  /** Distinct explicitly declared models missing from the price table. */
  readonly missingModels: readonly string[];
  /** True when at least one `max_cost_usd` workflow has an agent stage with no explicit model. */
  readonly hasUnspecifiedModels: boolean;
};

/** Loads and validates a `--prices <file>` JSON price table relative to `cwd`. */
export function loadPricesFile(filePath: string, cwd: string): PriceTableResult {
  return loadPriceTableFile(resolve(cwd, filePath));
}

function isTemplateValue(value: string): boolean {
  return value.includes("{{");
}

/**
 * The agent stages a workflow's attempts run as: each agent stage, and each fanout's branch (the
 * fanout's `stage` under the fanout's id, `branchAgent`). A workflow whose agents are all fanout
 * branches has no top-level agent stage, and still needs models and a pool (P2-R3a H6).
 */
export function agentStagesOf(workflow: Pick<CompiledWorkflow, "definition">): AgentStage[] {
  const out: AgentStage[] = [];
  for (const stage of workflow.definition.spec.stages)
    if (stage.kind === "agent") out.push(stage);
    else if (stage.kind === "fanout") out.push(branchAgent(stage));
  return out;
}

function workflowSetsMaxCost(workflow: CompiledWorkflow): boolean {
  if (workflow.definition.spec.defaults?.limits?.max_cost_usd !== undefined) return true;
  if (workflow.factoryDefaults.limits?.max_cost_usd !== undefined) return true;
  return agentStagesOf(workflow).some((s) => s.limits?.max_cost_usd !== undefined);
}

/**
 * Finds workflows that set `max_cost_usd` while using models with no price in `prices`.
 * Uses the same stage -> agent -> workflow -> factory model precedence as the workflow engine.
 */
export function findUnpricedModels(
  factory: CompiledFactory,
  prices: PriceInput | undefined,
): UnpricedModelsReport {
  const table = normalizePriceTable(prices);
  const workflows = new Set<string>();
  const missingModels = new Set<string>();
  let hasUnspecifiedModels = false;

  for (const w of factory.workflows) {
    if (!workflowSetsMaxCost(w)) continue;
    const wfDefaults = w.definition.spec.defaults ?? {};
    const fd = w.factoryDefaults;
    const wfName = `${w.pin.name}@${w.pin.version}`;

    for (const stage of agentStagesOf(w)) {
      const agentName = stage.agent ?? stage.id;
      const agent = w.agents[agentName];
      const model = stage.model ?? agent?.meta.model ?? wfDefaults.model ?? fd.model;
      if (model === undefined) {
        if (!Object.hasOwn(table, "*")) {
          hasUnspecifiedModels = true;
          workflows.add(wfName);
        }
        continue;
      }
      if (isTemplateValue(model)) continue;
      if (!priceFor(table, model)) {
        missingModels.add(model);
        workflows.add(wfName);
      }
    }
  }

  return {
    workflows: [...workflows],
    missingModels: [...missingModels],
    hasUnspecifiedModels,
  };
}

/**
 * Formats and emits one startup warning when any workflow sets `max_cost_usd` and uses models
 * without a price. Returns the emitted warning text, or `undefined` if every model is priced.
 */
export function warnUnpricedModels(
  factory: CompiledFactory,
  prices: PriceInput | undefined,
  warn: (message: string) => void,
  maxTokensPerRun: number = DEFAULT_RUN_MAX_TOKENS,
): string | undefined {
  const report = findUnpricedModels(factory, prices);
  if (report.workflows.length === 0) return undefined;

  const cap = maxTokensPerRun.toLocaleString("en-US");
  const wfList = report.workflows.join(", ");
  let message: string;
  if (report.missingModels.length > 0) {
    const extra = report.hasUnspecifiedModels ? " (and stages without an explicit model)" : "";
    message = `max_cost_usd is set on ${wfList}, but no price is configured for model(s): ${report.missingModels.join(", ")}${extra}. Dollar budgets cannot be enforced for unpriced models; runs keep their token cap (default ${cap} tokens). Pass --prices <file> with prices for these models.`;
  } else {
    const empty = !prices || Object.keys(prices).length === 0;
    message = empty
      ? `max_cost_usd is set on ${wfList}, but no --prices file was supplied. Dollar budgets cannot be enforced; runs keep their token cap (default ${cap} tokens). Pass --prices <file> to enforce dollar caps.`
      : `max_cost_usd is set on ${wfList}, which has agent stage(s) without an explicit model and no "*" fallback price. Dollar budgets cannot be enforced for unpriced models; runs keep their token cap (default ${cap} tokens).`;
  }
  warn(message);
  return message;
}

/**
 * What a run's token is scoped to, from its pinned workflow: `models`, the ones it may call, and
 * `refused`, why each model the workflow would use was left out (the pinned team policy doesn't
 * allow it), a sentence each.
 *
 * - **An agent stage's model is the one its attempt's request carries** (`buildRequest` in
 *   `@agentrail/workflow`): the model the stage, its agent, the workflow or the factory names;
 *   else, under a team policy that restricts models, the default of the stage's harness as the
 *   run's config pinned it when it was compiled (`RunConfig.harnessModels`), which is what the
 *   decider checked against the policy and what the request names (P2-R1 H4). That pin is never
 *   replaced by this installation's harness registry (P2-F81, P2-R1b finding 2): a registry
 *   that has moved since (a run resumed after an upgrade) would take the attempt's own model out
 *   of its token and put in one the policy never checked. A stage with no model and no pin under
 *   such a policy is granted none: the decider refuses to start it for the same reason.
 * - Without such a policy nothing is pinned and the request names no model: the worker's harness
 *   runs its installed default, so that default is what is granted, as before.
 * - A stage's model is granted only on the route its harness uses for that selector.
 *   Every attempt's agent counts, a fanout's branches included (P2-R3a H6).
 * - A routed stage may run any agent target of its selected router, including on retry or
 *   fallback. Check each target using its own harness override or the stage's inherited harness.
 * - **The final grant is checked against the pinned policy** (`RunConfig.policy.allow`), every
 *   model of it, a judge's included: one the policy doesn't allow is refused, whatever named it.
 */
export function workflowModelGrant(
  workflow: CompiledWorkflow,
  judgeCatalog?: readonly CatalogEntry[],
  authorLogin = "",
): { models: string[]; refused: string[] } {
  const wanted = new Set<string>();
  const allow = workflow.policy?.allow;
  const restricted = restrictsModels(allow);
  const label = `team policy v${workflow.teamPolicy?.version ?? 0}`;
  const refused: string[] = [];
  const grantStageModel = (stageId: string, harness: string, model: string | undefined) => {
    const denied = harnessRefusal(allow, harness, label);
    if (denied !== undefined) {
      refused.push(`Stage ${stageId}'s ${denied}.`);
      return;
    }
    // A harness like Gemini CLI has a fixed route even when no stage pins its model: the
    // CLI uses its installed default, so without pinning the grant authorises the whole route
    // with a wildcard. Under a policy that restricts models no wildcard is granted; the decider
    // refuses the unpinned stage for the same reason.
    if (model === undefined) {
      if (restricted) return;
      const fixedRoute = harnessModelProvider(harness);
      if (fixedRoute !== undefined) wanted.add(`${fixedRoute}/*`);
      return;
    }
    const route = harnessModelProvider(harness, model);
    if (route && model.startsWith(`${route}/`)) wanted.add(model);
  };
  for (const stage of agentStagesOf(workflow)) {
    const { harness, model, router } = agentModelSelection(stage, workflow);
    if (router !== undefined) {
      const spec = workflow.routers?.[router];
      if (spec !== undefined) {
        for (const item of routerTargets(spec)) {
          // The classifier model itself is never an agent attempt's target.
          if (item.label === "classifier") continue;
          grantStageModel(stage.id, item.target.harness ?? harness, item.target.model);
        }
      }
      continue;
    }
    grantStageModel(
      stage.id,
      harness,
      model ??
        workflow.harnessModels?.[harness] ??
        (restricted ? undefined : defaultHarnessModel(harness)),
    );
  }
  // compile includes only gates referenced by the effective stages and their preconditions.
  for (const gate of Object.values(workflow.gates)) {
    if (gate.kind !== "llm_judge") continue;
    if (judgeCatalog) {
      const judge = selectModel(judgeCatalog, gate.model, KNOWN_AGENT_LOGINS[authorLogin] ?? {});
      if (judge.ok) wanted.add(`${judge.entry.vendor}/${judge.entry.model}`);
    } else if (gate.model) {
      wanted.add(gate.model);
    }
  }
  const models: string[] = [];
  for (const model of wanted) {
    const why = modelRefusal(allow, model, label);
    if (why === undefined) models.push(model);
    else refused.push(why);
  }
  return { models, refused };
}

/** The models a run's token may call (`workflowModelGrant`). */
export function workflowModels(
  workflow: CompiledWorkflow,
  judgeCatalog?: readonly CatalogEntry[],
  authorLogin = "",
): string[] {
  return workflowModelGrant(workflow, judgeCatalog, authorLogin).models;
}

export async function startModelProxy(options: ModelProxyOptions): Promise<ModelProxy> {
  const now = options.now ?? Date.now;
  const maxTokens = options.maxTokensPerRun ?? DEFAULT_RUN_MAX_TOKENS;
  const upstreams = upstreamsFromEnv(options.env);
  const providers = Object.keys(upstreams) as Provider[];
  const prices = normalizePriceTable(options.prices);
  const hasPrices = Object.keys(prices).length > 0;
  const leaseFile = options.leaseFile;
  const ledger = leaseFile ? readLedger(leaseFile) : undefined;
  /**
   * Why no lease token is minted or honored (N1): the ledger can't be trusted, so the runs it
   * held can't be told from new ones, and none may spend until it is recovered. It is never
   * written over: it is the evidence.
   */
  const damaged =
    leaseFile && ledger?.kind === "damaged"
      ? `the model proxy's spend ledger ${leaseFile} is damaged (${ledger.problem}), so no lease's model token is minted or honored until it is recovered`
      : undefined;
  if (leaseFile && damaged)
    options.log?.(
      `model proxy: ${damaged}. The file is left as it is, as evidence. To recover, put back a copy that adds up (from a backup) and start again; or, to start every run's account over from its recorded events, forgetting what requests in flight had set aside, move the file aside (if it is there), delete ${ledgerMarker(leaseFile)}, and start again.`,
    );
  const stored = ledger?.kind === "kept" ? ledger.file : undefined;
  // Lease tokens minted before a restart, recognized again until their leases end.
  const kept = new Map<string, LeaseTokenRecord>();
  let port: number | undefined;
  let restoring = true;
  /** Stopping (`close`): nothing new is let in, and the lease records stay as they are (N3). */
  let stopping = false;
  /** Stopped: nothing more is written, so nothing overwrites what a next process keeps. */
  let stopped = false;
  let marked = false;
  /**
   * Writes the lease file as things stand now, at once (H6): a run's account is on disk before
   * its request is sent. False: it couldn't be written (or mustn't be: a damaged ledger, or a
   * stopped proxy).
   */
  function persist(renewing?: { at: number; id: string }): boolean {
    if (!leaseFile || restoring) return true;
    if (damaged !== undefined || stopped) return false;
    // A renewal in progress counts its token live at the instant it was admitted, so a clock that
    // passes the old expiry meanwhile can't prune the record it is writing (P2-R2e E1).
    const live = new Set(registry.liveLeases(renewing?.at));
    if (renewing) live.add(renewing.id);
    for (const id of kept.keys()) if (!live.has(id)) kept.delete(id);
    const file: LeaseFile = {
      version: 2,
      ...(port === undefined ? {} : { port }),
      runs: registry.leaseRuns().flatMap((runId) => registry.runAccount(runId) ?? []),
      leases: [...kept.values()],
    };
    try {
      const temp = `${leaseFile}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(file)}\n`, { mode: 0o600 });
      renameSync(temp, leaseFile);
    } catch (error) {
      options.log?.(`model proxy: can't keep the lease tokens: ${message(error)}`);
      return false;
    }
    // From now on a missing ledger is a lost one, not a first start (N1).
    if (!marked)
      try {
        writeFileSync(
          ledgerMarker(leaseFile),
          `The model proxy has kept its spend ledger, ${leaseFile}, here since ${new Date(now()).toISOString()}. While this file exists, a start that finds no ledger refuses every lease's model token rather than starting each run's account over.\n`,
          { mode: 0o600, flag: "wx" },
        );
        marked = true;
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === "EEXIST") marked = true;
        else {
          // Without the marker a lost ledger would read as a first start and refill every account,
          // so nothing chargeable is admitted until it is written (P2-R2e E2); the next write tries
          // again.
          options.log?.(`model proxy: can't mark the ledger as kept: ${message(error)}`);
          return false;
        }
      }
    return true;
  }
  const registry = new RunRegistry({
    now,
    ...(hasPrices ? { prices } : {}),
    ...(leaseFile ? { onAccount: () => persist() } : {}),
    unpricedModel: "allow",
    ...(options.onWarn
      ? {
          onUnpricedModel: (model, provider) => {
            const name = provider && !model.includes("/") ? `${provider}/${model}` : model;
            options.onWarn?.(
              `model "${name}" has no price in the price table; dollar budget not enforced for this model (the run token cap still applies)`,
            );
          },
        }
      : {}),
  });
  const STOPPING = "the model proxy is stopping";
  /**
   * The runs taken back from the ledger whose accounts haven't been checked against their
   * recorded spend yet (N2): `running`, the check under way; `failed`, why the last one failed.
   */
  const checks = new Map<string, { running?: Promise<string | undefined>; failed?: string }>();
  /** Where checks read a run's limits: the dispatcher's source, once it is given (`leaseTokens`). */
  let source: LeaseTokenSource | undefined;
  const guard = createSecretGuard();
  for (const upstream of Object.values(upstreams)) {
    if (upstream.apiKey) guard.addCredential(upstream.apiKey);
  }
  let enterLane: EnterCredentialLane | undefined;
  const modelHandler = createModelProxy({
    upstreams,
    registry,
    now,
    ...(options.live ? { live: options.live } : {}),
    // A token the registry doesn't know, while the ledger is damaged, is told why (N1); a run
    // taken back waits for its check (N2).
    ...(leaseFile ? { held: (runId) => (runId === undefined ? damaged : check(runId)) } : {}),
    onUsage(record) {
      options.onUsage?.(record);
      if (!options.log) return;
      // Never log arbitrary paths, request bodies, or credentials disguised as model names.
      // A namespaced id carries its owner ("Qwen/Qwen2.5-Coder-7B-Instruct"), so '/' is allowed
      // between segments that each start with a letter or digit. That still admits no '..', no
      // leading or trailing separator and nothing that could read as a path.
      const model =
        record.model === null
          ? null
          : record.model.length <= 200 &&
              /^[A-Za-z0-9][A-Za-z0-9._:-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:-]*)*$/.test(record.model)
            ? guard.redact(record.model)
            : "[invalid]";
      options.log(
        `model proxy ${JSON.stringify({
          runId: record.runId,
          provider: record.provider,
          model,
          reason: record.outcome,
          status: record.status,
          usage: record.usage,
          usageBasis: record.usageBasis,
          refusals: record.runId ? registry.summary(record.runId)?.refusals : undefined,
        })}`,
      );
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  async function handler(request: Request) {
    if (!enterLane) return modelHandler(request);
    const key = request.headers.get("x-api-key");
    const goog = request.headers.get("x-goog-api-key");
    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    // Any two forms that disagree is a bug in the client, not a credential to pick between.
    const candidates = [key, goog, bearer].filter(
      (v): v is string => v !== null && v !== undefined,
    );
    if (candidates.length > 1 && candidates.some((v) => v !== candidates[0])) {
      return new Response(null, { status: 401 });
    }
    const token = candidates[0];
    const grant = token && (await registry.lookup(token));
    return grant && grant.ok && grant.lease
      ? credentialRequest(request, enterLane, grant.lease.leaseId, "model", modelHandler)
      : modelHandler(request);
  }

  // The runs' accounts first, then their lease tokens: every lease of a run spends from one. A
  // run taken back spends nothing until its account has been checked (N2).
  for (const run of stored?.runs ?? []) {
    if (!registry.restoreRun(run))
      throw new Error(`model proxy: run ${run.runId}'s account in ${leaseFile} wasn't taken back`);
    registry.holdRun(
      run.runId,
      `run ${run.runId}'s spend hasn't been checked against its recorded events since the coordinator restarted`,
    );
    checks.set(run.runId, {});
  }
  for (const record of stored?.leases ?? [])
    if (registry.restoreLease(record)) kept.set(record.id, record);
  restoring = false;
  // The port a restarted proxy had, so lanes opened before the restart still reach it (H4). A
  // lane reaches the proxy only there, so while a lease token it may hold is live, a taken port
  // refuses the start rather than moving the proxy where the lane can't follow (N4).
  let running: RunningProxy;
  const wanted = options.port ?? stored?.port;
  try {
    running = await serveProxy(handler, { port: wanted ?? 0, hostname: "127.0.0.1" });
  } catch (error) {
    if (options.port !== undefined || wanted === undefined) throw error;
    const live = registry.liveLeases().flatMap((id) => kept.get(id) ?? []);
    if (live.length > 0) {
      // A cap past what a Date holds (a huge stage limit, P2-R2e E5) still gets the port named.
      const cap = Math.max(...live.map((l) => l.cap));
      const by =
        Number.isFinite(cap) && Math.abs(cap) <= 8.64e15 ? new Date(cap).toISOString() : "";
      throw new Error(
        `the model proxy can't listen on port ${wanted} of 127.0.0.1 again (${message(error)}). Sandbox lanes started before this restart reach it only there, and ${live.length} of their lease tokens are still live, so it won't listen anywhere else: free port ${wanted} and start again${by ? ` (their leases end by ${by} at the latest)` : ""}. ${leaseFile} keeps the port.`,
      );
    }
    options.log?.(
      `model proxy: port ${wanted} is taken (${message(error)}), and no lease token from before the restart is live: listening on another one`,
    );
    running = await serveProxy(handler, { port: 0, hostname: "127.0.0.1" });
  }
  port = running.port;
  persist();
  const issued = new Map<string, Promise<string>>();
  const revoked = new Set<string>();

  /** The run's caps less what it has already spent (after a restart, say). */
  function budget(limits: Limits, spent: RunSpend | undefined): Budget {
    const out: Budget = {
      maxTokens: Math.max(0, (limits.max_tokens ?? maxTokens) - (spent?.tokens ?? 0)),
    };
    if (hasPrices && limits.max_cost_usd !== undefined)
      out.maxUsd = Math.max(0, limits.max_cost_usd - (spent?.usd ?? 0));
    return out;
  }

  function expiry(limits: Limits): number {
    const ms =
      limits.max_minutes !== undefined
        ? limits.max_minutes * 60_000
        : limits.max_hours !== undefined
          ? limits.max_hours * 3_600_000
          : DAY;
    // A run's budget counts from its start, so a token never outlives the run's own limit by
    // more than the time it takes the run to begin, capped at a week.
    return now() + Math.min(ms + DAY, 7 * DAY);
  }

  /** The models a run may use here, and the providers they need. */
  function scope(models: readonly string[]) {
    const scoped = models.filter((model) => providers.some((p) => model.startsWith(`${p}/`)));
    return {
      providers: providers.filter((p) => scoped.some((model) => model.startsWith(`${p}/`))),
      models: scoped,
    };
  }

  /**
   * Checks a run taken back from the ledger against what its recorded events say it spent (the
   * rule a first mint follows: its allowance is lowered if they say less is left, never raised),
   * and lets it spend once that has been done (N2). Undefined: it may spend. Otherwise why it may
   * not yet: the check can't run until the dispatcher's source is given, or it failed, which is
   * logged, and the next request or mint tries it again. Requests during a check wait for it.
   */
  function check(runId: string): Promise<string | undefined> {
    const entry = checks.get(runId);
    if (!entry) return Promise.resolve(undefined);
    if (stopping) return Promise.resolve(STOPPING);
    const from = source;
    if (!from)
      return Promise.resolve(
        entry.failed ?? registry.heldRun(runId) ?? `run ${runId}'s spend hasn't been checked`,
      );
    if (!entry.running) {
      const running = (async () => {
        try {
          const { limits, workflow } = await from.runConfig(runId);
          const spent = options.spentBy ? await options.spentBy(runId) : undefined;
          // Ended meanwhile (`revokeEnded`): the registry refuses it now.
          if (checks.get(runId) !== entry) return undefined;
          registry.tightenRun(runId, budget(limits, spent));
          registry.rescopeLeaseRun(runId, leaseScope(runId, workflow, from));
          if (!persist()) throw new Error("could not persist the restored account");
          checks.delete(runId);
          registry.releaseRun(runId);
          return undefined;
        } catch (error) {
          entry.failed = `can't check run ${runId}'s spend against its recorded events since the coordinator restarted (${message(error)}), so it may not spend yet`;
          options.log?.(
            `model proxy: ${entry.failed}. Its next request or lease tries the check again.`,
          );
          return entry.failed;
        }
      })();
      entry.running = running;
      void running.then(() => {
        if (entry.running === running) delete entry.running;
      });
    }
    return entry.running;
  }

  const tokens: RunTokens = {
    tokenFor(runId, limits, models = []) {
      if (revoked.has(runId)) return Promise.reject(new Error(`run ${runId} has ended`));
      let token = issued.get(runId);
      if (!token) {
        const spentBy = options.spentBy;
        token = (async () => {
          const spent = spentBy ? await spentBy(runId) : undefined;
          if (revoked.has(runId)) throw new Error(`run ${runId} has ended`);
          return registry.issue({
            runId,
            ...scope(models),
            budget: budget(limits, spent),
            expiresAt: expiry(limits),
          });
        })();
        issued.set(runId, token);
        token.catch(() => issued.delete(runId));
      }
      return token;
    },
    revokeEnded(active) {
      const ended: string[] = [];
      for (const runId of issued.keys()) {
        if (active.has(runId)) continue;
        registry.revoke(runId);
        issued.delete(runId);
        revoked.add(runId);
        ended.push(runId);
      }
      // A lease run's account goes with the run, once none of its lease tokens is live: the
      // dispatcher revokes those with their leases.
      const holding = new Set(
        registry.liveLeases().flatMap((id) => kept.get(id)?.runId ?? leaseRuns.get(id) ?? []),
      );
      for (const runId of registry.leaseRuns()) {
        if (active.has(runId) || holding.has(runId)) continue;
        registry.revoke(runId);
        checks.delete(runId);
        leftOut.delete(runId);
        ended.push(runId);
      }
      return ended;
    },
    live: () => [...issued.keys()],
    revokeAll() {
      for (const runId of issued.keys()) {
        registry.revoke(runId);
        revoked.add(runId);
      }
      issued.clear();
    },
  };

  /** The run of each lease token minted here (a restored one's is in `kept`). */
  const leaseRuns = new Map<string, string>();
  /** Lease ids whose mint a damaged ledger refused, so each is logged once. */
  const refusedMints = new Set<string>();
  /** Runs whose token left a model out (the pinned policy doesn't allow it), each logged once. */
  const leftOut = new Set<string>();
  function leaseScope(runId: string, workflow: CompiledWorkflow, from: LeaseTokenSource) {
    // From the run's pinned config alone, checked against its pinned policy (P2-F81).
    const grant = workflowModelGrant(workflow, from.judgeCatalog, from.authorLogin);
    if (grant.refused.length > 0 && !leftOut.has(runId)) {
      leftOut.add(runId);
      for (const why of grant.refused)
        options.log?.(
          `model proxy: run ${runId}'s token leaves out a model its pinned workflow would use: ${guard.redact(why)}`,
        );
    }
    return scope(grant.models);
  }
  function leaseTokens(given: LeaseTokenSource): LeaseTokens {
    source = given;
    // Every restored run's check starts now, so its first request rarely waits for it (N2).
    for (const runId of checks.keys()) void check(runId);
    return {
      async mint(lease) {
        try {
          if (damaged !== undefined) {
            if (!refusedMints.has(lease.id)) {
              refusedMints.add(lease.id);
              options.log?.(`model proxy: ${lease.id} isn't minted: ${damaged}`);
            }
            throw new Error(damaged);
          }
          if (stopping) throw new Error(STOPPING);
          const held = await check(lease.runId);
          if (held !== undefined) throw new Error(held);
          const { limits, workflow } = await given.runConfig(lease.runId);
          const spent = options.spentBy ? await options.spentBy(lease.runId) : undefined;
          const stageMaxTokens = agentStagesOf(workflow).find((s) => s.id === lease.stage?.id)
            ?.limits?.max_tokens;
          const token = await registry.issueLease({
            ...(stageMaxTokens === undefined ? {} : { stageMaxTokens }),
            id: lease.id,
            leaseId: lease.leaseId,
            runId: lease.runId,
            ...leaseScope(lease.runId, workflow, given),
            budget: budget(limits, spent),
            expiresAt: lease.expiresAt,
            cap: lease.cap,
          });
          leaseRuns.set(lease.id, lease.runId);
          const record = registry.leaseRecord(lease.id);
          if (record && leaseFile) {
            kept.set(lease.id, record);
            if (!persist()) {
              registry.revokeLease(lease.id);
              kept.delete(lease.id);
              throw new Error("the lease token couldn't be kept across a restart");
            }
          }
          return { ok: true, value: { token, expiresAt: lease.expiresAt } };
        } catch (error) {
          return { ok: false, error: { code: "model_token", message: message(error) } };
        }
      },
      async renew(id, expiresAt) {
        // One instant for the whole renewal (P2-R2e E1): the token is live at it, and every step
        // (the preview, the kept record, the move) is judged at it, so a clock that passes the
        // old expiry midway can't answer ok for a token it has already let lapse.
        const at = registry.now();
        const lapsed = {
          ok: false as const,
          error: { code: "model_token", message: `${id} is revoked or has lapsed` },
        };
        const next = registry.leaseRenewal(id, expiresAt, at);
        if (!next) return lapsed;
        // The new expiry is on disk before the token is moved, or neither happens (N8): a
        // restart never forgets a renewal this answered, and asking again moves it.
        const before = kept.get(id);
        const changed = before !== undefined && next.expiresAt !== before.expiresAt;
        if (changed) {
          kept.set(id, next);
          if (!persist({ at, id })) {
            kept.set(id, before);
            return {
              ok: false,
              error: {
                code: MODEL_TOKEN_PERSISTENCE,
                message: `${id}'s new expiry couldn't be kept across a restart, so it wasn't moved; ask again`,
              },
            };
          }
        }
        if (!registry.renewLease(id, expiresAt, at)) {
          // Revoked meanwhile: the kept record goes back too, and the renewal is refused.
          if (changed) {
            kept.set(id, before);
            persist();
          }
          return lapsed;
        }
        return { ok: true, value: undefined };
      },
      async revoke(id) {
        registry.revokeLease(id);
        leaseRuns.delete(id);
        if (kept.delete(id)) persist();
      },
    };
  }

  let closing: Promise<void> | undefined;
  return {
    url: running.url,
    providers,
    prices,
    tokens,
    leaseTokens,
    registry,
    useCredentialLane(enter) {
      enterLane = enter;
    },
    close() {
      closing ??= (async () => {
        // No new request from here (the listener answers 503), and none waits for a check.
        // Run tokens are never kept; the lease records stay as they are, so a restart within
        // their leases honors them again (N3).
        stopping = true;
        tokens.revokeAll();
        // The requests in flight get a few seconds. Nothing is written after that, so one cut
        // short stays charged what was set aside for it, which is on disk already: its answer
        // may still be billed.
        await running.drain(options.drainMs ?? (leaseFile ? 5000 : 0));
        stopped = true;
        await running.close();
        for (const id of registry.liveLeases()) registry.revokeLease(id);
      })();
      return closing;
    },
  };
}
