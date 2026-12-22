/**
 * The workflow engine: the run domain on a core engine, plus what the domain reads synchronously
 * while deciding (a run's pinned configuration, the JSON content of its artifacts, the stats of
 * its change), loaded from the blob store before each command. Everything else in the package
 * (the scheduler, the coordinator, simulate) talks to the log through this.
 *
 * Phase 2 (P2-24):
 * - `preflight`: the connection check before an attempt starts (preflight.ts). The engine
 *   delivers a check's outbox row itself, inside `core.dispatch`, so whoever drives the outbox
 *   (the scheduler) needs to know nothing about it.
 * - `directory`: the directory's domain, composed into this engine beside the run domain
 *   (`composeDomains`), so the run decider reads the directory's projection in the transaction
 *   that decides each command (ADR-0015).
 *
 * Wave 4 (P2-40a, ADR-0019):
 * - `teamPolicy`: the view of the team policy domain's projection (P2-47's, composed through
 *   `domains`), read by the decider in the transaction that starts a run, and by the
 *   coordinator, which compiles under it (`teamPolicy()`).
 * - `budgetBook()`: the budget book as the store holds it now, for the budgets route.
 *
 * Wave 4 (P2-40b, spawn.ts):
 * - A spawned run's lineage (how deep it is, and where each run it depends on stands) is read
 *   from the other runs' rows before each command for it, as its configuration is: the decider
 *   reads no stream but its own.
 * - The engine delivers the two spawn jobs itself, inside `core.dispatch`: a planned stage's
 *   children are created through the coordinator attached with `spawnThrough`
 *   (`createCoordinator` attaches itself), and a merged child's dependents are told.
 */
import type { Actor, EventEnvelope, Principal, Sha256 } from "@agentrail/contracts";
import {
  type Command,
  composeDomains,
  type Delivered,
  type Domain,
  type EngineOptions,
  engine,
  type Fence,
  type Json,
} from "@agentrail/core";
import type { EventStore } from "@agentrail/store";
import { BUDGET_BOOK, budgetBookOf } from "./budget-book.ts";
import { canonical } from "./canonical.ts";
import { type ChangeStats, isTemplate } from "./cel.ts";
import { type CompiledWorkflow, configBytes, parseConfig } from "./compile.ts";
import type {
  ApprovalPolicies,
  BlobStore,
  BudgetBook,
  BudgetPolicy,
  DirectoryView,
  Effector,
  GitChange,
  ProducedArtifact,
  Result,
  TeamPolicyView,
  WorkItemAccepted,
  WorkItemRequest,
} from "./contract.ts";
import { Refused } from "./decide/context.ts";
import {
  ConfigUnavailable,
  connectionNeeds,
  type Decision,
  type DomainDeps,
  decideRun,
  type EngineApprovalPolicies,
  LeaseLapsed,
  type RunCommand,
  StalePolicy,
} from "./decide.ts";
import { LEASE_COMMANDS, type RunViews, runDomain, SYSTEM } from "./domain.ts";
import { branchAgent, isBranchLease, matchesBranchLease, runStreamOfLease } from "./fanout.ts";
import { executionStages } from "./loop.ts";
import {
  checkConnections,
  isPreflightJob,
  PREFLIGHT_TIMEOUT_MS,
  type PreflightJob,
  type PreflightOptions,
} from "./preflight.ts";
import { RESOLUTIONS, resolutionsOf } from "./resolutions.ts";
import { executionArtifacts, restrictedRecorder } from "./restricted-recorder.ts";
import {
  createChildren,
  isMergedJob,
  isRecheckJob,
  isSpawnJob,
  type Lineage,
  loadLineage,
  notifyDependents,
  readSpawnInput,
  type SpawnerDeps,
  TASKS_TYPE,
} from "./spawn.ts";
import {
  type ArtifactRecord,
  currentChange,
  type RunView,
  recordedStats,
  resolveRestrictedOutputs,
  TERMINAL,
} from "./state.ts";
import { clockFor } from "./wait.ts";
import {
  type ModelWithdrawalOptions,
  WithdrawalRefused,
  withdrawalGuard,
  withdrawalRecorder,
} from "./withdrawal/engine.ts";

/** A fanout branch's artifact by hash (its outputs aren't the run's versions). */
function branchArtifact(view: RunView, hash: string): ArtifactRecord | undefined {
  for (const b of view.fanout?.branches ?? [])
    for (const a of Object.values(b.artifacts)) if (a.hash === hash) return a;
  return undefined;
}

export * from "./budget-book.ts";
export * from "./preflight.ts";
export * from "./resolutions.ts";

export type WorkflowEngineOptions = {
  modelWithdrawal?: ModelWithdrawalOptions;
  /** Register the ledger projection for each configured scope across both run and authority streams.
   * Its applied-effect audit queue is committed in the transaction recording the effect outcome. */
  autonomyProjections?: Record<
    `autonomy:${string}`,
    {
      version: number;
      initial: Json;
      reduce(state: Json, event: EventEnvelope): Json;
    }
  >;
  store: EventStore;
  /** This writer's stable origin id (`engine(store, nodeId, …)`). */
  node: string;
  blobs: BlobStore;
  approvals: EngineApprovalPolicies;
  budget: BudgetPolicy;
  /**
   * The installed effectors (only `name`, `requiresApproval` and `guarantee` are read here). A
   * `lookup` effector's redeliveries wait `EffectAmbiguityMs` (ADR-0018); undeclared is `lookup`.
   */
  effectors: readonly Pick<Effector, "name" | "requiresApproval" | "guarantee">[];
  calendars?: DomainDeps["calendars"];
  handoffs?: DomainDeps["handoffs"];
  identity: DomainDeps["identity"];
  /** The paths and size of a change, for the risk rules and approval resolvers. */
  describeChange?: (change: GitChange) => Promise<ChangeStats | undefined>;
  waitMs?: number;
  effectRetries?: DomainDeps["effectRetries"];
  clock?: () => number;
  /**
   * The core engine's own options (P2-01a): this process's monotonic clock, which a redelivery's
   * wait is measured on (default `performance.now`), and the team-mode identity and role.
   */
  core?: EngineOptions;
  restrictedArtifacts?: boolean;
  /**
   * Phase 2 (P2-24): the connection check an attempt waits for before it starts, and the table
   * of upstream servers its MCP grants name. Absent: no attempt waits for a check.
   */
  preflight?: PreflightOptions;
  /**
   * Phase 2 (ADR-0015, P2-24): the team's directory. Its domain takes the commands and events of
   * the streams under `prefix` (default `directory`) in this engine, and the run decider is given
   * `view` of the projections its command's transaction read: the `DirectoryView` over the
   * directory's row, or undefined while there is no directory (solo mode). `approvals` builds
   * the approval policies over that same view. Absent: solo mode, exactly as in Phase 1.
   */
  directory?: {
    // biome-ignore lint/suspicious/noExplicitAny: the directory's domain has its own command and view types.
    domain: Domain<any, any>;
    prefix?: string;
    view(views: Readonly<Record<string, unknown>>): DirectoryView | undefined;
    approvals?(directory: DirectoryView): ApprovalPolicies;
  };
  /**
   * Phase 2 Wave 3 (P2-38): more domains in this engine, each taking the streams under its
   * `prefix` (the context domain under `context:`), composed beside the run domain and the
   * directory (`composeDomains`). Their deciders read the directory's row in the same
   * transaction. Absent or empty: the engine runs only the run domain and the directory.
   */
  domains?: readonly {
    prefix: string;
    // biome-ignore lint/suspicious/noExplicitAny: each domain has its own command and view types.
    domain: Domain<any, any>;
  }[];
  /**
   * Wave 4 (ADR-0019, P2-40a): the team policy, as the view of a projection composed into this
   * engine (P2-47's policy domain, through `domains`). `view` gets the projections of the
   * transaction deciding a command (every global projection's row), and answers version 0, or
   * undefined, before the first policy. The transaction that starts a run checks the run's pin
   * against it (`stale_policy`). Absent: solo mode, no check.
   */
  teamPolicy?: {
    view(views: Readonly<Record<string, unknown>>): TeamPolicyView | undefined;
  };
};

/** Whether the run is in its connection check: checking, or blocked on a missing connection. */
function awaitingConnections(v: RunView): boolean {
  const cur = v.current;
  return (
    !TERMINAL.has(v.status) &&
    (cur.kind === "preflight" || (cur.kind === "blocked" && cur.reason === "needs_connection"))
  );
}

const MAX_JSON_BYTES = 256 * 1024;
const APPROVAL_DESCRIBE_RETRY_MS = 30_000;

export const runStream = (runId: string) => `run:${runId}`;
export const runIdOfStream = (stream: string) =>
  stream.startsWith("run:") ? stream.slice(4) : undefined;

export function userActor(p: Principal): Actor {
  return p.kind === "user"
    ? { kind: "user", id: p.id }
    : { kind: "system", component: `${p.kind}:${p.id}` };
}

/** A change as the contract describes it, from its recorded manifest. */
export function gitChangeOf(
  view: RunView,
  hash?: string,
  /** The artifact itself, when it isn't one of the run's versions (a fanout branch's). */
  record?: ArtifactRecord,
): (ProducedArtifact & { git: GitChange }) | undefined {
  const a =
    record ??
    (hash === undefined
      ? currentChange(view)
      : (view.versions.find((v) => v.hash === hash) ?? branchArtifact(view, hash)));
  if (!a?.git) return undefined;
  return {
    name: a.name,
    type: a.type,
    hash: a.hash,
    ...(a.mediaType === undefined ? {} : { mediaType: a.mediaType }),
    git: {
      repo: a.git.repo,
      ref: `refs/heads/${a.git.branch ?? ""}`,
      baseRef: a.git.baseRef ?? "",
      baseSha: a.git.baseCommit ?? "",
      headSha: a.git.commit,
    },
  };
}

export function workflowEngine(options: WorkflowEngineOptions) {
  const clock = options.clock ?? Date.now;
  const configs = new Map<string, CompiledWorkflow>();
  const contents = new Map<string, unknown>();
  const stats = new Map<string, ChangeStats>();
  const approvalDescribeRetryAt = new Map<string, number>();
  /** Each spawned run's lineage as last read (P2-40b), until the run ends. */
  const lineage = new Map<string, Lineage>();
  /** `Coordinator.submitWorkItem`, once a coordinator is attached: how children are created. */
  let submitChild: SpawnerDeps["submit"];
  const deps: DomainDeps = {
    ...(options.modelWithdrawal && { modelWithdrawal: true }),
    ...(options.handoffs && { handoffs: options.handoffs }),
    ...(options.calendars && { calendars: options.calendars }),
    configs,
    contents: { get: (h) => contents.get(h), stats: (h) => stats.get(h) },
    lineage: { get: (runId) => lineage.get(runId) },
    approvals: options.approvals,
    budget: options.budget,
    effectors: {
      requiresApproval: (name) => options.effectors.find((e) => e.name === name)?.requiresApproval,
      guarantee: (name) => options.effectors.find((e) => e.name === name)?.guarantee,
    },
    identity: options.identity,
    ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
    ...(options.effectRetries === undefined ? {} : { effectRetries: options.effectRetries }),
    ...(options.preflight
      ? {
          preflight: {
            server: options.preflight.server,
            ...(options.preflight.recheckMs === undefined
              ? {}
              : { recheckMs: options.preflight.recheckMs }),
            ...(options.preflight.retryMs === undefined
              ? {}
              : { retryMs: options.preflight.retryMs }),
            ...(options.preflight.maxRetryMs === undefined
              ? {}
              : { maxRetryMs: options.preflight.maxRetryMs }),
          },
        }
      : {}),
    ...(options.directory
      ? {
          directory: {
            view: options.directory.view,
            ...(options.directory.approvals ? { approvals: options.directory.approvals } : {}),
          },
        }
      : {}),
    ...(options.teamPolicy ? { teamPolicy: { view: options.teamPolicy.view } } : {}),
  };
  const runs = runDomain(deps);
  // With a directory, one engine runs both domains, so a run command's transaction reads the
  // directory's row. The composed domain erases the member types; the run views are still there.
  const extra = options.domains ?? [];
  const domain =
    options.directory || extra.length > 0
      ? (composeDomains([
          { prefix: "", domain: runs },
          ...(options.directory
            ? [
                {
                  prefix: options.directory.prefix ?? "directory",
                  domain: options.directory.domain,
                },
              ]
            : []),
          ...extra,
        ]) as unknown as Domain<Json, RunViews>)
      : runs;
  for (const [name, projection] of Object.entries(options.autonomyProjections ?? {})) {
    if (Object.hasOwn(domain.projections, name)) throw new Error(`Duplicate projection: ${name}`);
    Object.assign(domain.projections, { [name]: projection });
  }
  const prepareFact = options.restrictedArtifacts
    ? restrictedRecorder(options.blobs, configs)
    : options.core?.prepareFact;
  const raw = engine(options.store, options.node, domain, clock, {
    ...options.core,
    ...(options.modelWithdrawal
      ? {
          allowDecision: withdrawalGuard(options.modelWithdrawal, options.core?.allowDecision),
          prepareFact: withdrawalRecorder(options.modelWithdrawal, configs, prepareFact),
        }
      : prepareFact && { prepareFact }),
    ...(options.restrictedArtifacts && {
      async prepareRunView(tx, raw, now) {
        const run = raw as unknown as RunView;
        const config = configs.get(run.configDigest);
        return run.restrictedLinks?.length && config
          ? ((await executionArtifacts(tx, run, config, options.blobs, now)) as unknown as Json)
          : raw;
      },
    }),
  });
  /**
   * The core engine, with one difference: a connection check's outbox row is delivered here, by
   * the engine, and never reaches the caller's `deliver`.
   */
  const core: typeof raw = {
    ...raw,
    dispatch: (deliver, visibilityMs) =>
      raw.dispatch(async (effect: Delivered) => {
        const job = effect.request;
        if (
          options.modelWithdrawal &&
          job &&
          typeof job === "object" &&
          "runId" in job &&
          typeof job.runId === "string"
        ) {
          const id = job.runId;
          const authority = options.modelWithdrawal.authority;
          if (!(await options.store.transaction((tx) => authority.allowsDispatch(tx, id))))
            return { skipped: true } as Json;
        }
        if (isPreflightJob(job)) return deliverPreflight(job);
        if (isSpawnJob(job)) return deliverSpawn(job);
        if (isMergedJob(job)) return notifyDependents(spawner, job);
        // What the child's next look reads: its dependencies' rows as they are now.
        if (isRecheckJob(job)) return prepare(job.runId).then((): Json => ({ ok: true }));
        return deliver(effect);
      }, visibilityMs),
  };

  async function view(runId: string): Promise<RunView | null> {
    const run = (await core.projection("run", runStream(runId))) as unknown as RunView | null;
    if (
      (run?.restrictedLinks?.length || run?.restrictedOutputs?.length) &&
      (await loadConfig(run.configDigest))
    ) {
      const config = configs.get(run.configDigest);
      if (config)
        return options.restrictedArtifacts
          ? options.store.transaction((tx) =>
              executionArtifacts(tx, run, config, options.blobs, clock(), options.store.readOnly),
            )
          : resolveRestrictedOutputs(run, config);
    }
    return run;
  }

  /** Stores a compiled workflow's configuration under its digest and caches it. */
  async function register(config: CompiledWorkflow): Promise<Result<void>> {
    const { configDigest: _digest, ...rest } = config;
    const hash = await options.blobs.put(configBytes(rest), "application/json");
    if (hash !== config.configDigest)
      return {
        ok: false,
        error: {
          code: "config_digest",
          message: `stored config hashed to ${hash}, not ${config.configDigest}`,
        },
      };
    configs.set(config.configDigest, config);
    return { ok: true, value: undefined };
  }

  async function loadConfig(digest: string): Promise<boolean> {
    if (configs.has(digest)) return true;
    const blob = await options.blobs.get(digest);
    const parsed = blob ? parseConfig(blob.content, digest) : undefined;
    if (parsed) configs.set(digest, parsed);
    return parsed !== undefined;
  }

  /** Loads the JSON content of artifacts CEL and the decider read (triage results). */
  async function learn(
    artifacts: readonly { hash: string; type: string; mediaType?: string; sizeBytes?: number }[],
  ) {
    for (const a of artifacts) {
      if (contents.has(a.hash)) continue;
      const json =
        a.type === "factory/triage" || a.type === TASKS_TYPE || a.mediaType === "application/json";
      if (!json || (a.sizeBytes ?? 0) > MAX_JSON_BYTES) continue;
      const blob = await options.blobs.get(a.hash);
      if (!blob || blob.content.byteLength > MAX_JSON_BYTES) continue;
      try {
        contents.set(a.hash, JSON.parse(new TextDecoder().decode(blob.content)));
      } catch {
        // Not JSON: the decider treats it as unreadable.
      }
    }
  }

  async function describe(
    change: (ProducedArtifact & { git: GitChange }) | undefined,
    forApproval = false,
  ): Promise<ChangeStats | undefined> {
    if (!change) return undefined;
    const { hash, git } = change;
    const known = stats.get(hash);
    if (known || !options.describeChange) return known;
    const retryAt = approvalDescribeRetryAt.get(hash);
    if (forApproval && retryAt !== undefined && clock() < retryAt) return undefined;
    const found = await options.describeChange(git);
    if (found) {
      stats.set(hash, found);
      approvalDescribeRetryAt.delete(hash);
    } else if (forApproval) {
      approvalDescribeRetryAt.set(hash, clock() + APPROVAL_DESCRIBE_RETRY_MS);
    }
    return found;
  }

  /**
   * Makes sure the decider has what this run's next decision reads. A change whose statistics the
   * log records (a merge's, P2-R3d M1) is read from there, so it isn't described here; one the log
   * records as `unknown` is, for a person's retry, which reads it again.
   */
  async function prepare(runId: string): Promise<RunView | null> {
    const v = await view(runId);
    if (!v) return v;
    await loadConfig(v.configDigest);
    // And the task lists earlier stages wrote (P2-R1 M4): a spawn stage that names the stage
    // that wrote its list reads that version, which a later stage may have replaced as the run's
    // current one.
    await learn([
      ...Object.values(v.artifacts),
      ...v.versions.filter((a) => a.type === TASKS_TYPE),
    ]);
    const changes = new Map<string, { artifact: ArtifactRecord; forApproval: boolean }>();
    const head = currentChange(v);
    if (head) changes.set(head.hash, { artifact: head, forApproval: false });
    for (const approval of Object.values(v.approvals)) {
      if (approval.status !== "open") continue;
      for (const { name, hash } of approval.bindsTo) {
        const change = v.versions.find(
          (a) => a.name === name && a.hash === hash && a.type === "git/change",
        );
        if (change) changes.set(hash, { artifact: change, forApproval: true });
      }
    }
    // Opening a review also decides whether to auto-approve it. Its bindings aren't in the
    // log yet, so load the current artifacts the pinned policy can bind before that decision.
    if (v.current.kind === "approval" && v.current.approvalId === undefined) {
      const config = configs.get(v.configDigest);
      const stageId = v.current.stage.id;
      const stage = executionStages(config?.definition.spec.stages ?? []).find(
        (s) => s.id === stageId,
      );
      if (config && stage?.kind === "approval") {
        const policies = isTemplate(stage.policy)
          ? Object.values(config.approvals)
          : [config.approvals[stage.policy]];
        for (const policy of policies) {
          if (!policy) continue;
          const names = Array.isArray(policy.binds_to) ? policy.binds_to : [policy.binds_to];
          for (const name of names) {
            const change = v.artifacts[name];
            if (change?.type === "git/change")
              changes.set(change.hash, { artifact: change, forApproval: true });
          }
        }
      }
    }
    for (const [hash, { artifact, forApproval }] of changes) {
      const recorded = recordedStats(v, hash);
      if (recorded === undefined || recorded === "unknown")
        await describe(gitChangeOf(v, hash, artifact), forApproval);
    }
    // A fanout's branches' changes: selection and the partitions' paths read their stats.
    for (const b of v.fanout?.branches ?? [])
      for (const a of Object.values(b.artifacts))
        if (a.type === "git/change") await describe(gitChangeOf(v, a.hash, a));
    await readLineage(v);
    return v;
  }

  /**
   * A spawned run's lineage, for its next decision (P2-40b): read once for its depth, and again
   * before each command until its first stage has started, so its start, a retry or a poke
   * decides on the siblings' rows as they are now. Dropped once the run has ended.
   */
  async function readLineage(v: RunView) {
    const parent = v.parentRunId ?? v.workItem.parent?.runId;
    if (parent === undefined) return;
    if (TERMINAL.has(v.status)) {
      lineage.delete(v.runId);
      return;
    }
    // Until its first stage starts, where its dependencies stand may still decide its start.
    if (v.cursor === undefined || !lineage.has(v.runId))
      lineage.set(v.runId, await loadLineage(view, v.runId, parent));
  }

  /** What the spawn jobs use of this engine (spawn.ts). */
  const spawner: SpawnerDeps = {
    ...(options.handoffs && { handoffs: options.handoffs }),
    view,
    async config(run) {
      await loadConfig(run.configDigest);
      return configs.get(run.configDigest);
    },
    blobs: options.blobs,
    get submit() {
      return submitChild;
    },
    poke: (runId, cause) =>
      handle({
        key: `dependency:${runId}:${cause}`,
        stream: runStream(runId),
        actor: SYSTEM.coordinator,
        body: { type: "dependency_check" },
      }),
  };

  /** Creates a planned spawn stage's children; its answer is decided as `spawn_result`. */
  async function deliverSpawn(job: Parameters<typeof createChildren>[1]): Promise<Json> {
    // What the answer's decision reads (the stage after the spawn may start in it).
    await prepare(job.runId);
    return JSON.parse(JSON.stringify(await createChildren(spawner, job))) as Json;
  }

  /**
   * One connection check: asks the `ConnectionPreflight` about the attempt the row's timer names.
   * A row the run has moved past checks nothing. A run the log has in its check (checking, or
   * blocked on a connection) keeps that requirement when this process was started without the
   * checker (P2-F38, M5): the absent checker is a check that couldn't run, never an empty one, so
   * the decider tries again (a pending check with its back-off, a blocked run at its recheck) and
   * the attempt starts only once a check that did run finds nothing missing. A run that never
   * entered a check has no such row: nothing waits for one without a checker.
   */
  async function deliverPreflight(job: PreflightJob): Promise<Json> {
    const v = await prepare(job.runId);
    const p = v?.preflight;
    if (!v || !p || p.timer !== job.timerId || !awaitingConnections(v)) return { skipped: true };
    const preflight = options.preflight;
    if (!preflight)
      return {
        ok: false,
        error: {
          code: "preflight_unavailable",
          message:
            "this factory was started without its connection check, so the connections can't be checked",
        },
      };
    const config = configs.get(v.configDigest);
    const def = executionStages(config?.definition.spec.stages ?? []).find(
      (s) => s.id === p.stage.id,
    );
    // A fanout checks its branches' connections once, before its branches start (P2-37).
    const stage =
      def?.kind === "agent" ? def : def?.kind === "fanout" ? branchAgent(def) : undefined;
    if (!config || stage === undefined)
      return {
        ok: false,
        error: { code: "no_configuration", message: "the run's configuration isn't loaded" },
      };
    const needs = connectionNeeds(v, config, deps, stage);
    if (needs.length === 0) return { ok: true, missing: [] };
    const agent = options.identity.agent;
    const actor =
      typeof preflight.actor === "function"
        ? preflight.actor(v)
        : (preflight.actor ?? `${agent.kind}:${agent.id}`);
    const result = await checkConnections(
      preflight.check,
      {
        runId: v.runId,
        stage: p.stage,
        actor,
        needs: needs.map(({ resource, scopes }) => ({ resource, scopes: [...scopes] })),
      },
      preflight.timeoutMs ?? PREFLIGHT_TIMEOUT_MS,
    );
    return JSON.parse(JSON.stringify(result)) as Json;
  }

  /**
   * `request`: for a worker's report, the digest of what the worker sent (`{ worker, fence,
   * report }`, ADR-0014). The receipt keeps it, so a retry of the same bytes gets the first
   * answer even after the lease ended, whatever command it would be built into now.
   */
  async function handle(command: Command<Json>, fence?: Fence, request?: { digest: Sha256 }) {
    // An agent stage's outcome, and what it reports of its live session, come only from the
    // worker holding the attempt's lease.
    const type = (command.body as { type?: unknown }).type;
    if (fence === undefined && (type === "agent_outcome" || LEASE_COMMANDS.has(type as string)))
      return { ok: false, error: "stale-fence" } as const;
    const runId = runIdOfStream(command.stream);
    if (runId !== undefined) await prepare(runId);
    // A spawned child's start reads where its dependencies stand before its run exists.
    const origin =
      type === "submit" ? (command.body as { spawn?: { parentRunId?: unknown } }).spawn : undefined;
    if (runId !== undefined && typeof origin?.parentRunId === "string")
      lineage.set(runId, await loadLineage(view, runId, origin.parentRunId));
    return lapsed(() =>
      fence ? core.handleWorker(command, fence, request) : core.handle(command, undefined, request),
    );
  }

  /**
   * A fanout branch's command its branch no longer held the lease for by the time its transaction
   * decided it (P2-R3a H9, P2-R3d H3): the run domain undid that transaction (`LeaseLapsed`), and
   * it is answered as a stale fence, as core answers one. A worker's report or note this process
   * couldn't decide for want of the run's pinned configuration (R3f M2) was undone the same way
   * (`ConfigUnavailable`), and is answered `config-unavailable`: nothing recorded, no receipt, to
   * be retried once the configuration loads.
   */
  async function lapsed<T>(work: () => Promise<T>) {
    try {
      return await work();
    } catch (error) {
      if (error instanceof WithdrawalRefused)
        return { ok: false, error: "withdrawal-refused", reason: error.message } as const;
      if (error instanceof LeaseLapsed) return { ok: false, error: "stale-fence" } as const;
      if (error instanceof ConfigUnavailable)
        return { ok: false, error: "config-unavailable" } as const;
      if (error instanceof Refused)
        return { ok: false, error: "wait-refused", refusal: error.refusal } as const;
      if (error instanceof StalePolicy) return { ok: false, error: "stale-policy" } as const;
      throw error;
    }
  }

  /**
   * A fanout branch's outcome or blackboard note (P2-37), or what it reports of its live session
   * (`LEASE_COMMANDS`, P2-40b), under the branch's own lease (P2-R3d H3). It is admitted in the transaction that records it, as a run's own lease admits its
   * outcome: core reads the receipt first (an identical retry gets its first answer, even after
   * the lease ended), then the branch lease's row (its exact fence, and its current expiry, which
   * a renewal made meanwhile moved later), and the decider records it only while the run's branch
   * still names that lease. Anything else is `stale-fence`, with nothing recorded and no receipt.
   * Refused unless the fence is a branch lease of the command's run that names the command's
   * branch, and the command's lease id names the fence's generation and epoch. `request`: as for
   * `handle`.
   */
  async function handleBranch(command: Command<Json>, fence: Fence, request?: { digest: Sha256 }) {
    const body = command.body as {
      type?: unknown;
      leaseId?: unknown;
      stage?: { branch?: unknown };
    };
    if (
      (body.type !== "agent_outcome" &&
        body.type !== "blackboard_append" &&
        !LEASE_COMMANDS.has(body.type as string)) ||
      !isBranchLease(fence.stream) ||
      runStreamOfLease(fence.stream) !== command.stream ||
      !matchesBranchLease(command.stream, body.stage, fence.stream) ||
      typeof body.leaseId !== "string" ||
      !body.leaseId.endsWith(`:g${fence.generation}e${fence.epoch}`)
    )
      return { ok: false, error: "stale-fence" } as const;
    const runId = runIdOfStream(command.stream);
    if (runId !== undefined) await prepare(runId);
    return lapsed(() => core.handleWorker(command, fence, request));
  }

  return {
    core,
    deps,
    options,
    clock,
    view,
    register,
    loadConfig,
    learn,
    describe,
    prepare,
    handle,
    handleBranch,
    config: (digest: string) => configs.get(digest),
    /** Trusted callers pass the authenticated reader. Only a binding from this child's
     * creation event can be read, under the current parent/child grants. */
    async readChildInput(runId: string, name: string, caller: Principal): Promise<Result<unknown>> {
      const child = await view(runId);
      const binding = child?.inputs?.find((input) => input.name === name);
      if (!binding || !child?.parentRunId || !child.template || !options.handoffs)
        return {
          ok: false,
          error: { code: "spawn_refused", message: "No authorized child input." },
        };
      return readSpawnInput(
        options.handoffs,
        {
          parentRunId: child.parentRunId,
          childRunId: runId,
          caller,
          workflow: `${child.template.name}@${child.template.version}`,
          ...(child.workItem.repo !== undefined && { targetRepo: child.workItem.repo }),
        },
        {
          ref: name,
          name,
          type: binding.type,
          schemaDigest: binding.schemaDigest,
          sensitivity: binding.classification,
        },
        binding,
      );
    },
    /**
     * Wave 4 (P2-40b): how spawn stages' children are created: through `submit`, the
     * coordinator's `submitWorkItem` (`createCoordinator` attaches itself). Until one is attached
     * a spawn stage blocks, saying so.
     */
    spawnThrough(
      submit: ((request: WorkItemRequest) => Promise<Result<WorkItemAccepted>>) | undefined,
    ) {
      submitChild = submit;
    },
    async active(): Promise<string[]> {
      return ((await core.projection("active", "")) as string[] | null) ?? [];
    },
    /** What the decider would do with `body` now, without recording anything. */
    async preview(
      runId: string,
      body: RunCommand,
      actor: Actor,
      correlationId?: string,
    ): Promise<Decision> {
      await prepare(runId);
      const views = (await core.projections(runStream(runId))) as Record<string, unknown>;
      const policy = deps.teamPolicy ? (deps.teamPolicy.view(views) ?? { version: 0 }) : undefined;
      const resolutions = resolutionsOf(views[RESOLUTIONS], runId);
      return decideRun(
        body,
        views.run as RunView | null,
        runStream(runId),
        actor,
        clock(),
        deps,
        deps.directory?.view(views),
        {
          waitClock: clockFor(views.waitClocks, runStream(runId)),
          ...(policy ? { teamPolicy: policy } : {}),
          book: budgetBookOf(views[BUDGET_BOOK]),
          ...(correlationId === undefined ? {} : { correlationId }),
          ...(resolutions ? { resolutions } : {}),
        },
      );
    },
    /**
     * Wave 4 (ADR-0019): the team policy as the store holds it now (version 0 before the first),
     * or undefined when this engine has none (solo mode). The coordinator compiles under it.
     */
    async teamPolicy(): Promise<TeamPolicyView | undefined> {
      if (!deps.teamPolicy) return undefined;
      const views = (await core.projections("")) as Record<string, unknown>;
      return deps.teamPolicy.view(views) ?? { version: 0 };
    },
    /**
     * Wave 4 (P2-40b): the team's directory as the store holds it now, with `runId`'s run as the
     * same transaction read it: what the dispatcher answers a preview's viewer from, and names a
     * guidance's sender by. Undefined directory: solo mode, or a team with no directory yet.
     */
    async runAndDirectory(
      runId: string,
    ): Promise<{ directory: DirectoryView | undefined; run: RunView | null }> {
      const views = (await core.projections(runStream(runId))) as Record<string, unknown>;
      return { directory: deps.directory?.view(views), run: views.run as RunView | null };
    },
    /** Wave 4 (ADR-0019 §6): the budget book as the store holds it now (P2-47's budgets route). */
    async budgetBook(): Promise<BudgetBook> {
      return budgetBookOf((await core.projections(""))[BUDGET_BOOK]);
    },
    /**
     * A connection observation (P2-24): a grant was stored or changed, or may have been. Every
     * run waiting on a connection check has it pulled forward to now, instead of at its next
     * recheck. Whoever stores a grant calls it (`factory connect`, the broker's `connect`); it is
     * safe to call at any time and for no reason. Returns how many runs check again.
     */
    async connectionsChanged(): Promise<number> {
      let asked = 0;
      for (const runId of ((await core.projections("")).active as string[] | null) ?? []) {
        const v = await view(runId);
        if (!v?.preflight || !awaitingConnections(v)) continue;
        const result = await handle({
          key: `preflight-recheck:${v.preflight.timer}`,
          stream: runStream(runId),
          actor: SYSTEM.connections,
          body: { type: "preflight_recheck" },
        });
        if (result.ok && result.ids.length > 0) asked++;
      }
      return asked;
    },
    /** Records gate.* events for a pass, as the gate pass runner reports them. */
    async recordGateEvents(
      runId: string,
      facts: readonly { key: string; type: string; payload: unknown }[],
    ): Promise<Result<void>> {
      for (const fact of facts) {
        const passId = (fact.payload as { passId?: unknown }).passId;
        if (typeof passId !== "string")
          return {
            ok: false,
            error: { code: "invalid_event", message: `${fact.type} has no passId` },
          };
        const result = await handle({
          key: `gate:${fact.key}`,
          stream: runStream(runId),
          actor: SYSTEM.verifier,
          body: {
            type: "gate_events",
            passId,
            events: [{ type: fact.type, payload: JSON.parse(canonical(fact.payload)) as Json }],
          } as Json,
        });
        if (!result.ok)
          return {
            ok: false,
            error: { code: "append_failed", message: `${fact.key}: ${result.error}` },
          };
      }
      return { ok: true, value: undefined };
    },
  };
}

export type WorkflowEngine = ReturnType<typeof workflowEngine>;
