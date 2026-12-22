import { approverApprovalPayload } from "@agentrail/contracts";
/**
 * Read models derived from the event log: RunSummary, EvidenceCard and InboxItem.
 *
 * packages/core has the projection machinery (per-stream reducers committed with each event) but
 * no catalog projections yet, so this module folds catalog `FactoryEvent`s into the API v0 read
 * models itself. It is incremental (`apply` one event at a time, in log order) and pure: the same
 * log always gives the same recorded state. Views check approval expiry against the read clock.
 * Every getter returns fresh copies.
 */

import { createHash } from "node:crypto";
import type {
  ArtifactManifest,
  ArtifactView,
  BlockedInfo,
  BlockedReason,
  BoundArtifact,
  CostEstimate,
  EventId,
  EvidenceCard,
  FactoryEvent,
  FindingsReportedPayload,
  GateRow,
  InboxAction,
  InboxItem,
  LedgerEntry,
  Limits,
  Principal,
  QuestionView,
  RunDetailResponse,
  RunSummary,
  Sha256,
  StageKind,
  StageRailItem,
  WorkItem,
  WorkItemLink,
  WorkItemsResponse,
} from "@agentrail/contracts";
import { evidenceLinks, readinessOf, summaryOfRows } from "@agentrail/gates/evidence-summary";
import {
  appliesToLedger,
  entriesOf,
  initialLedgerState,
  inWindow,
  type LedgerState,
  reduceLedger,
} from "@agentrail/ledger";
import { blobLedger, foldBlobEvent } from "@agentrail/workflow";
import {
  type ApprovalState,
  approvalView,
  artifactView,
  budgetDetail,
  escalateApproval,
  mayApproveInOrder,
  type PolicyRules,
  quorumProgress,
  type RecordedLimits,
  readEstimate,
  readLimits,
  rulesOf,
  samePrincipal,
} from "./agent-views.ts";
import { DEMO_APPROVALS, DEMO_CONFIG_DIGEST } from "./demo-config.ts";

/**
 * The artifact type the workflow engine recorded an agent's resume bundle under before Wave 8
 * (P1-18). Newer logs carry it as `stage.completed.resume`; old ones are still read.
 */
const RESUME_ARTIFACT_TYPE = "harness/resume";
/** An agent attempt's transcript (harness events, JSON lines), recorded by the engine (P1-33). */
const TRANSCRIPT_ARTIFACT_TYPE = "harness/transcript";

const FINAL = new Set<string>([
  "succeeded",
  "no_op",
  "rejected",
  "failed",
  "expired",
  "canceled",
  "rolled_back",
]);

const BLOCKED_REASONS = new Set<string>([
  "gate_failed",
  "gate_error",
  "needs_connection",
  "budget_exceeded",
  "no_capacity",
  "waiting_on_dependency",
  "policy_denied",
  "conflict",
]);

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type GateTier = "static" | "execution" | "external" | "judge";

interface CardState {
  hash: string;
  rows: Map<string, GateRow>;
  /** Tiers of the gates in the latest pass, from `gate.pass_started.plan` (or guessed by kind). */
  tiers: Map<string, GateTier>;
  recordedAt: Map<string, string>;
  verifiedAt?: string;
  verifier?: EvidenceCard["verifier"];
  /** Outcome of the latest pass over this hash, when one completed. */
  outcome?: "satisfied" | "failed" | "error" | "inconclusive";
  feedbackSent: boolean;
}

interface RunState {
  summary: Mutable<RunSummary>;
  workItemId: string;
  /** `run.created.configDigest`: the pinned configuration its approval policies come from. */
  configDigest: string;
  /** Log position of run.created, for stable newest-first ordering. */
  position: number;
  cards: Map<string, CardState>;
  /** Hashes in the order first seen. */
  cardOrder: string[];
  currentHash?: string;
  mainArtifact?: string;
  verifyOnly: boolean;
  manifests: Map<string, ArtifactManifest>;
  produced: Map<string, ArtifactView>;
  openPullRequests: Map<string, string>;
  approvals: Map<string, ApprovalState>;
  question?: Omit<QuestionView, "owner">;
  estimate?: CostEstimate;
  limits?: RecordedLimits;
  /** `run.created.limits`, as the API names them. */
  budgets?: RunDetailResponse["limits"];
  transcripts: NonNullable<RunDetailResponse["transcripts"]>;
  stageKinds: Map<string, StageKind>;
  /** The latest known kind and enforcement of each gate, for passes without a plan. */
  gateSpecs: Map<string, Pick<GateRow, "kind" | "enforcement">>;
  retriesMax?: number;
  queuedMergeDetail?: string;
  statusSince: string;
  activeMs: number;
}

/**
 * The approval policies of pinned run configurations, by `configDigest`: the `approvals` map of a
 * compiled workflow (packages/workflow `RunConfig`). Read when a view is built, so a configuration
 * loaded after its events were folded still applies. `prime` loads one, when the book can.
 */
export interface PolicyBook {
  get(configDigest: string): Readonly<Record<string, unknown>> | undefined;
  prime?(configDigest: string): Promise<void>;
}

export interface ProjectionOptions {
  /** A configured Slack app can accept decisions on unrestricted pinned policies. */
  slackEnabled?: boolean;
  /** The local owner, who owns gate asks in solo mode. */
  owner: Principal;
  now?: () => number;
  /** Where approval policies' rules come from. Without it, `ApprovalView.rules` is absent. */
  policies?: PolicyBook | (() => PolicyBook | undefined);
}

/** Which run an event belongs to, if any. */
export function runIdOf(event: FactoryEvent): string | undefined {
  if (event.type === "artifact.recorded" && event.typeVersion === 1)
    return event.payload.manifest.producedBy.runId;
  const payload = event.payload as { runId?: unknown };
  if (typeof payload === "object" && payload !== null && typeof payload.runId === "string")
    return payload.runId;
  if (event.stream.startsWith("run:")) return event.stream.slice(4);
  return undefined;
}

export { summaryOfRows as summarizeGates };

function link(item: WorkItem): WorkItemLink {
  return {
    id: item.id,
    title: item.title,
    ...(item.source.externalId === undefined ? {} : { externalId: item.source.externalId }),
    ...(item.source.url === undefined ? {} : { url: item.source.url }),
    sourceType: item.source.type,
    domain: item.domain,
  };
}

function bound(hash: string, manifest: ArtifactManifest | undefined, version: number) {
  const artifact: Mutable<BoundArtifact> = {
    name: manifest?.name ?? "change",
    type: manifest?.type ?? "git/commit",
    hash,
    version,
  };
  const git = manifest?.git;
  if (git) {
    artifact.git = {
      repo: git.repo,
      commit: git.commit,
      ...(git.baseRef === undefined ? {} : { baseRef: git.baseRef }),
      ...(git.baseCommit === undefined ? {} : { baseCommit: git.baseCommit }),
      ...(git.patchId === undefined ? {} : { patchId: git.patchId }),
      ...(git.pullRequest === undefined ? {} : { pullRequest: git.pullRequest }),
    };
    if (git.pullRequest) {
      artifact.label = `PR #${git.pullRequest.number}`;
      if (git.pullRequest.url) artifact.url = git.pullRequest.url;
    }
  }
  return artifact;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function elapsed(from: string, to: string) {
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/**
 * The engine's tier for a gate kind (§5.5 "Order inside one pass"), for passes whose
 * `gate.pass_started` has no `plan`. Built-in execution gates run in the verifier sandbox.
 */
export function tierOfKind(kind: string): GateTier {
  if (kind === "llm_judge") return "judge";
  if (kind === "external_check" || kind === "builtin.required_checks") return "external";
  if (kind === "command" || kind === "builtin.fail_to_pass" || kind === "builtin.secret_scan")
    return "execution";
  return "static";
}

/** Why the engine did not run a gate: the same words `runGatePass` uses. */
export function notRunReason(tier: GateTier, stoppedAt: string | undefined): string {
  if (stoppedAt === undefined) return "Not run: the pass ended without a result for this gate.";
  return tier === "judge"
    ? `Not run: the judge runs only once every mandatory gate has passed, and ${stoppedAt} did not.`
    : `Not run: the pass stopped at ${stoppedAt}.`;
}

/** `run.created.limits` in the API's words. Undefined when nothing was recorded. */
function budgetsOf(limits: Limits | undefined): RunDetailResponse["limits"] {
  if (!limits) return undefined;
  const minutes =
    limits.max_minutes ?? (limits.max_hours === undefined ? undefined : limits.max_hours * 60);
  const out = {
    ...(limits.max_cost_usd === undefined ? {} : { maxCostUsd: limits.max_cost_usd }),
    ...(minutes === undefined ? {} : { maxMinutes: minutes }),
    ...(limits.max_gate_retries === undefined ? {} : { maxGateRetries: limits.max_gate_retries }),
  };
  return Object.keys(out).length === 0 ? undefined : out;
}

/** Only reducer-owned maps change representation. User payloads stay ordinary JSON. */
function snapshotRun(run: RunState) {
  return {
    ...run,
    cards: [...run.cards].map(
      ([id, card]) =>
        [
          id,
          {
            ...card,
            rows: [...card.rows],
            tiers: [...card.tiers],
            recordedAt: [...card.recordedAt],
          },
        ] as const,
    ),
    manifests: [...run.manifests],
    produced: [...run.produced],
    openPullRequests: [...run.openPullRequests],
    approvals: [...run.approvals],
    stageKinds: [...run.stageKinds],
    gateSpecs: [...run.gateSpecs],
  };
}

function restoreRun(run: ReturnType<typeof snapshotRun>): RunState {
  return {
    ...run,
    cards: new Map(
      run.cards.map(([id, card]) => [
        id,
        {
          ...card,
          rows: new Map(card.rows),
          tiers: new Map(card.tiers),
          recordedAt: new Map(card.recordedAt),
        },
      ]),
    ),
    manifests: new Map(run.manifests),
    produced: new Map(run.produced),
    openPullRequests: new Map(run.openPullRequests),
    approvals: new Map(run.approvals),
    stageKinds: new Map(run.stageKinds),
    gateSpecs: new Map(run.gateSpecs),
  };
}

// An in-memory index for event feed and run detail queries. Its source of truth is the store.
function eventIndex() {
  const log: FactoryEvent[] = [];
  const positions = new Map<string, number>();
  const byRun = new Map<string, number[]>();
  const early = new Map<string, number[]>();
  function add(event: FactoryEvent) {
    const position = log.length;
    log.push(event);
    positions.set(event.id, position);
    if (event.type === "run.created" && !byRun.has(event.payload.runId)) {
      byRun.set(event.payload.runId, early.get(event.stream) ?? []);
      early.delete(event.stream);
    }
    const id = runIdOf(event);
    if (id === undefined) return;
    const list = byRun.get(id);
    if (list) list.push(position);
    else if (event.stream === `run:${id}`) {
      const pending = early.get(event.stream) ?? [];
      pending.push(position);
      early.set(event.stream, pending);
    }
  }
  return { log, byRun, positions, add };
}

interface ProjectionSnapshot {
  size: number;
  head?: EventId;
  ledger: LedgerState;
  reports: (FindingsReportedPayload & { at: string })[];
  runs: [string, ReturnType<typeof snapshotRun>][];
  workItems: [string, WorkItem][];
  artifacts: [string, ArtifactManifest][];
  restrictedRuns: string[];
  restrictedWorkItems?: string[];
  restricted: string[];
  blobReferences: string[];
  tombstones: string[];
}

/** An incremental fold of the event log into API v0 read models. */
export function createProjection(options: ProjectionOptions, saved?: ProjectionSnapshot) {
  let slackEnabled = options.slackEnabled === true;
  const now = options.now ?? Date.now;
  let history = eventIndex();
  let size = saved?.size ?? 0;
  let head = saved?.head;
  let ledger = saved?.ledger ?? initialLedgerState();
  let ledgerEntries: LedgerEntry[] | undefined;
  const reports = saved?.reports ?? [];
  const runs = new Map(saved?.runs.map(([id, run]) => [id, restoreRun(run)]));
  const workItems = new Map<string, WorkItem>(saved?.workItems);
  const artifacts = new Map<string, ArtifactManifest>(saved?.artifacts);
  let content = blobLedger();
  let folded = 0;
  const restrictedRuns = new Set(saved?.restrictedRuns);
  const restrictedWorkItems = new Set(saved?.restrictedWorkItems);
  const restricted = new Set<string>(saved?.restricted);
  const blobReferences = new Set<string>(saved?.blobReferences);
  const tombstones = new Set<string>(saved?.tombstones);

  function card(run: RunState, hash: string): CardState {
    let c = run.cards.get(hash);
    if (!c) {
      c = {
        hash,
        rows: new Map(),
        tiers: new Map(),
        recordedAt: new Map(),
        feedbackSent: false,
      };
      run.cards.set(hash, c);
      run.cardOrder.push(hash);
    }
    if (run.verifyOnly || run.currentHash === undefined) run.currentHash = hash;
    return c;
  }

  function rail(run: RunState, id: string): Mutable<StageRailItem> {
    let item = run.summary.stages.find((s) => s.id === id) as Mutable<StageRailItem> | undefined;
    if (!item) {
      item = { id, kind: run.stageKinds.get(id) ?? "agent", state: "pending" };
      run.summary.stages.push(item);
    }
    return item;
  }

  function book(): PolicyBook | undefined {
    return typeof options.policies === "function" ? options.policies() : options.policies;
  }

  /** The pinned policy's rules for an approval of this run, when its configuration is known. */
  function rulesFor(run: RunState, policy: string): PolicyRules | undefined {
    const approvals =
      run.configDigest === DEMO_CONFIG_DIGEST ? DEMO_APPROVALS : book()?.get(run.configDigest);
    return approvals && Object.hasOwn(approvals, policy) ? rulesOf(approvals[policy]) : undefined;
  }

  function viewOf(run: RunState, approval: ApprovalState, viewer: Principal) {
    return approvalView(approval, viewer, now(), {
      rules: rulesFor(run, approval.view.policy),
      requester: workItems.get(run.workItemId)?.requester,
    });
  }

  function touch(run: RunState, at: string) {
    run.summary.updatedAt = at;
    run.summary.time = {
      activeMs: run.activeMs,
      wallMs: elapsed(run.summary.createdAt, run.summary.completedAt ?? at),
    };
  }

  function applyToRun(run: RunState, e: FactoryEvent) {
    const s = run.summary;
    switch (e.type) {
      case "preview.opened": {
        if (e.payload.review) break;
        const { previewId, stage, port, url } = e.payload;
        s.previews = [
          ...(s.previews ?? []).filter((p) => p.previewId !== previewId),
          { previewId, stage, port, url, openedAt: e.occurredAt },
        ];
        break;
      }
      case "preview.closed": {
        s.previews = s.previews?.filter((p) => p.previewId !== e.payload.previewId) ?? [];
        break;
      }
      case "run.status_changed": {
        const p = e.payload;
        s.status = p.to;
        if (p.to !== "applying") delete run.queuedMergeDetail;
        run.statusSince = e.occurredAt;
        if (p.reason === undefined) delete s.reason;
        else s.reason = p.reason;
        if (p.detail === undefined) delete s.detail;
        else s.detail = p.detail;
        if (p.waiting)
          s.waiting = { owner: p.waiting.owner, since: e.occurredAt, deadline: p.waiting.deadline };
        else delete s.waiting;
        if (p.to === "blocked") {
          const b = p.blocked ?? {};
          const info: Mutable<BlockedInfo> = {
            reason: (BLOCKED_REASONS.has(p.reason ?? "")
              ? p.reason
              : "gate_failed") as BlockedReason,
          };
          if (b.gate !== undefined) info.gate = b.gate;
          if (b.retriesUsed !== undefined)
            info.retries = { used: b.retriesUsed, max: run.retriesMax ?? b.retriesUsed };
          if (b.connection !== undefined) info.connection = b.connection;
          if (b.connectionScope !== undefined) info.connectionScope = b.connectionScope;
          if (b.pool !== undefined) info.pool = b.pool;
          if (b.dependsOn !== undefined) info.dependsOn = b.dependsOn;
          if (b.conflictsWith !== undefined) info.conflictsWith = b.conflictsWith;
          // Where a conflict is (P2-40b, P2-49): Git's files for a fanout's merge, the overlapping
          // partition paths for a branch another holder's reservation blocks.
          if (b.paths !== undefined && b.paths.length > 0) info.paths = [...b.paths];
          // The spend window a run refused at admission didn't fit (P2-40a, P2-R3 H2): the Budgets
          // screen's "Refused at admission" and the run's "Start over budget" read it.
          if (b.budget !== undefined) info.budget = clone(b.budget);
          s.blocked = info;
        } else delete s.blocked;
        if (p.stage) {
          s.currentStage = p.stage.id;
          if (!run.verifyOnly && (p.to === "awaiting_approval" || p.to === "awaiting_input")) {
            const item = rail(run, p.stage.id);
            item.attempts = p.stage.attempt;
            item.state = "waiting";
          }
        }
        if (FINAL.has(p.to)) s.completedAt = e.occurredAt;
        else delete s.completedAt;
        break;
      }
      case "run.risk_classified":
        s.riskTier = e.payload.tier;
        break;
      case "run.input_requested": {
        const { questionId, stage, question, options } = e.payload;
        rail(run, stage.id).state = "waiting";
        run.question = {
          questionId,
          stage,
          question,
          askedAt: e.occurredAt,
          ...(options ? { options } : {}),
        };
        break;
      }
      case "run.input_received": {
        if (run.question?.questionId === e.payload.questionId) {
          rail(run, run.question.stage.id).state = "pending";
          delete run.question;
        }
        break;
      }
      case "stage.started": {
        const p = e.payload;
        run.stageKinds.set(p.stage.id, p.kind);
        const item = rail(run, p.stage.id);
        item.kind = p.kind;
        item.state = "running";
        item.attempts = p.stage.attempt;
        if (!run.verifyOnly) delete item.note;
        s.currentStage = p.stage.id;
        if (p.isolation) s.isolation = p.isolation;
        if (p.pool) s.pool = p.pool;
        break;
      }
      case "stage.skipped": {
        const kind = e.payload.kind;
        if (kind !== undefined) run.stageKinds.set(e.payload.stage.id, kind);
        const item = rail(run, e.payload.stage.id);
        if (kind !== undefined) item.kind = kind;
        item.state = "skipped";
        item.note = `skipped (${e.payload.reason})`;
        break;
      }
      case "stage.completed": {
        const p = e.payload;
        const item = rail(run, p.stage.id);
        item.state =
          !run.verifyOnly &&
          run.question?.stage.id === p.stage.id &&
          run.question.stage.attempt === p.stage.attempt
            ? "waiting"
            : p.outcome === "succeeded"
              ? "done"
              : "failed";
        if (!run.verifyOnly) {
          item.attempts = p.stage.attempt;
          if (p.error && item.state === "failed") item.note = p.error.message;
        }
        if (p.outcome === "canceled") item.note = "canceled";
        if (p.usage) {
          const cost = s.cost;
          cost.usd = Math.round((cost.usd + p.usage.costUsd) * 1e6) / 1e6;
          if (p.usage.inputTokens !== undefined)
            cost.inputTokens = (cost.inputTokens ?? 0) + p.usage.inputTokens;
          if (p.usage.outputTokens !== undefined)
            cost.outputTokens = (cost.outputTokens ?? 0) + p.usage.outputTokens;
          run.activeMs += p.usage.activeMs ?? 0;
        }
        break;
      }
      case "stage.retry_scheduled": {
        const p = e.payload;
        run.retriesMax = p.retriesMax;
        const item = rail(run, p.stage.id);
        item.attempts = p.stage.attempt;
        if (!run.verifyOnly) item.state = "pending";
        item.note = `retry ${p.retriesUsed} of ${p.retriesMax}`;
        if (p.feedback && run.currentHash) {
          const c = run.cards.get(run.currentHash);
          if (c) c.feedbackSent = true;
        }
        break;
      }
      case "artifact.recorded": {
        if (e.typeVersion !== 1) break;
        const m = e.payload.manifest;
        // A harness resume bundle (P1-18) is the engine's own bookkeeping, not a run artifact.
        if (m.type === RESUME_ARTIFACT_TYPE) break;
        // A transcript is the stage's evidence: listed with the run's transcripts, not its artifacts.
        if (m.type === TRANSCRIPT_ARTIFACT_TYPE) {
          if (!run.transcripts.some((t) => t.hash === m.hash))
            run.transcripts.push({ stage: m.producedBy.stage, hash: m.hash });
          break;
        }
        run.manifests.set(m.hash, m);
        if (run.verifyOnly) {
          // The first artifact a verify-only run records is the change being verified.
          run.mainArtifact ??= m.name;
          if (m.name === run.mainArtifact) card(run, m.hash);
          break;
        }
        const previous = m.supersedes ? run.produced.get(m.supersedes) : undefined;
        if (previous && previous.hash !== m.hash) previous.supersededBy = m.hash;
        const existing = run.produced.get(m.hash);
        if (existing) {
          if (m.supersedes && existing.supersededBy) delete existing.supersededBy;
        } else {
          run.produced.set(m.hash, artifactView(m));
        }
        if (
          (m.type === "git/change" || (m.type === "text/diff" && m.name === "change")) &&
          !run.produced.get(m.hash)?.supersededBy
        ) {
          run.currentHash = m.hash;
          card(run, m.hash);
          const idx = run.cardOrder.indexOf(m.hash);
          if (idx !== -1 && idx !== run.cardOrder.length - 1) {
            run.cardOrder.splice(idx, 1);
            run.cardOrder.push(m.hash);
          }
        }
        break;
      }
      case "approval.requested": {
        const p = approverApprovalPayload(e.payload);
        if (run.approvals.has(p.approvalId)) break;
        run.approvals.set(p.approvalId, {
          requestedAt: e.occurredAt,
          view: {
            approvalId: p.approvalId,
            stage: p.stage,
            policy: p.policy,
            bindsTo: p.bindsTo,
            status: "open",
            decisions: [],
            excluded: p.excluded ?? [],
            // Copied: escalation adds people, and the logged event must not change.
            quorum: p.quorum.map((q) => ({
              ...q,
              eligible: [...(q.eligible ?? [])],
              approvals: 0,
            })),
            ...(p.expiresAt ? { expiresAt: p.expiresAt } : {}),
          },
        });
        if (p.autonomyMode) s.autonomyMode = p.autonomyMode;
        run.stageKinds.set(p.stage.id, "approval");
        const item = rail(run, p.stage.id);
        item.kind = "approval";
        item.state = "waiting";
        item.attempts = p.stage.attempt;
        s.currentStage = p.stage.id;
        break;
      }
      case "approval.decided": {
        const p = e.payload;
        const approval = run.approvals.get(p.approvalId);
        const actor = e.actor;
        if (
          approval?.view.status !== "open" ||
          (p.decision !== "respond" &&
            approval.view.decisions.some(
              (d) =>
                d.decision !== "respond" && d.actor.id.toLowerCase() === actor.id.toLowerCase(),
            ))
        )
          break;
        const principal: Principal = approval.view.quorum
          .flatMap((q) => q.eligible)
          .find((person) => person.kind === "user" && person.id === actor.id) ?? {
          kind: "user",
          id: actor.id,
        };
        approval.view.decisions.push({
          actor: principal,
          decision: p.decision,
          channel: p.channel,
          at: e.occurredAt,
          ...(p.comment === undefined ? {} : { comment: p.comment }),
          ...(p.comments === undefined || p.comments.length === 0
            ? {}
            : { comments: p.comments.map((c) => ({ ...c })) }),
        });
        if (p.decision === "reject" || p.decision === "request_changes") {
          approval.view.status = p.decision === "reject" ? "rejected" : "changes_requested";
          rail(run, approval.view.stage.id).state = "failed";
        }
        break;
      }
      case "approval.auto_approved": {
        const p = e.payload;
        const approval = run.approvals.get(p.approvalId);
        if (approval) approval.view.status = "satisfied";
        else
          run.approvals.set(p.approvalId, {
            requestedAt: e.occurredAt,
            view: {
              approvalId: p.approvalId,
              stage: p.stage,
              policy: p.policy,
              bindsTo: p.bindsTo,
              status: "satisfied",
              decisions: [],
              excluded: [],
              quorum: [],
            },
          });
        run.stageKinds.set(p.stage.id, "approval");
        const item = rail(run, p.stage.id);
        item.kind = "approval";
        item.state = "done";
        item.attempts = p.stage.attempt;
        break;
      }
      case "approval.satisfied":
      case "approval.expired":
      case "approval.invalidated": {
        const approval = run.approvals.get(e.payload.approvalId);
        if (!approval) break;
        // An expiry only closes an approval that is still waiting: the workflow fold keeps a
        // decided approval decided, so a late expiry must not make the read model disagree with
        // it. An invalidation still applies after a decision, as it does in the approvals reducer.
        if (e.type === "approval.expired" && approval.view.status !== "open") break;
        const { id, attempt } = approval.view.stage;
        const item = rail(run, id);
        if (e.type === "approval.satisfied") {
          approval.view.status = "satisfied";
          if (item.attempts === attempt) item.state = "done";
        } else {
          approval.view.status = e.type === "approval.expired" ? e.payload.outcome : "invalidated";
          if (item.attempts === attempt) item.state = "failed";
        }
        break;
      }
      case "approval.escalated": {
        const approval = run.approvals.get(e.payload.approvalId);
        if (approval) escalateApproval(approval, e.payload.to);
        break;
      }
      case "approval.carried_over": {
        const p = e.payload;
        const approval = run.approvals.get(p.approvalId);
        if (approval)
          approval.view.bindsTo = approval.view.bindsTo.map((binding) =>
            binding.name === p.from.name && binding.hash === p.from.hash ? p.to : binding,
          );
        break;
      }
      case "effect.requested": {
        const p = e.payload;
        if (p.effect === "github.open_pull_request" && p.artifactHash)
          run.openPullRequests.set(p.idempotencyKey, p.artifactHash);
        break;
      }
      case "change.resolved":
        delete run.queuedMergeDetail;
        break;
      case "effect.succeeded": {
        const p = e.payload;
        if (p.effect === "github.merge_pull_request") {
          if (p.result?.status === "queued" && s.status === "applying") {
            const number = p.result.number;
            const subject =
              typeof number === "number" && Number.isSafeInteger(number) && number > 0
                ? `Pull request #${number}`
                : "The pull request";
            run.queuedMergeDetail = `${subject} is waiting in the merge queue.`;
          } else delete run.queuedMergeDetail;
          break;
        }
        if (p.effect !== "github.open_pull_request") break;
        const result = p.result;
        const number = result?.number;
        const url = result?.url ?? p.externalUrl;
        if (
          typeof number !== "number" ||
          !Number.isSafeInteger(number) ||
          number < 1 ||
          typeof url !== "string" ||
          !/^https?:\/\//i.test(url)
        )
          break;
        const hash = run.openPullRequests.get(p.idempotencyKey);
        const artifact = hash ? run.produced.get(hash) : undefined;
        if (
          artifact?.type === "git/change" &&
          (result?.headSha === undefined ||
            result.headSha === run.manifests.get(artifact.hash)?.git?.commit)
        )
          artifact.pullRequest = { number, url };
        break;
      }
      case "gate.pass_started": {
        const p = e.payload;
        if (p.trigger === "verify_only") run.verifyOnly = true;
        const c = card(run, p.artifactHash);
        delete c.outcome;
        c.tiers.clear();
        const plan = new Map((p.plan ?? []).map((g) => [g.gate, g]));
        for (const gate of p.gates) {
          // The plan says what each gate is. Without one (events from before Wave 2), the
          // last known kind for this gate name, then a guess.
          const planned = plan.get(gate);
          const known = planned ?? run.gateSpecs.get(gate) ?? c.rows.get(gate);
          const kind = known?.kind ?? "command";
          const enforcement = known?.enforcement ?? "hard_mandatory";
          if (planned) run.gateSpecs.set(gate, { kind, enforcement });
          c.tiers.set(gate, planned?.tier ?? tierOfKind(kind));
          c.rows.set(gate, {
            name: gate,
            kind,
            enforcement,
            state: "pending",
            artifactHash: p.artifactHash,
          });
        }
        // A live pass (verify_live, trigger post_effect) belongs to its own stage kind.
        const kind = p.trigger === "post_effect" ? "verify_live" : "gate";
        if (!run.verifyOnly) run.stageKinds.set(p.stage.id, kind);
        const item = rail(run, p.stage.id);
        if (!run.verifyOnly) {
          item.kind = kind;
          item.attempts = p.stage.attempt;
          item.state = "running";
          s.currentStage = p.stage.id;
        }
        break;
      }
      case "gate.result_recorded": {
        const p = e.payload;
        const c = card(run, p.artifactHash);
        const row: Mutable<GateRow> = {
          name: p.gate,
          kind: p.kind,
          enforcement: p.enforcement,
          state: "done",
          result: p.result,
          artifactHash: p.artifactHash,
          cached: p.cached,
        };
        if (p.summary !== undefined) row.summary = p.summary;
        if (p.durationMs !== undefined) row.durationMs = p.durationMs;
        if (p.flaky !== undefined) row.flaky = p.flaky;
        if (p.findings !== undefined) row.findings = p.findings;
        if (p.metrics !== undefined) row.metrics = p.metrics;
        if (p.judge !== undefined) row.judge = p.judge;
        if (p.evidence.length > 0) row.evidence = evidenceLinks(p.kind, p.evidence);
        c.rows.set(p.gate, row);
        run.gateSpecs.set(p.gate, { kind: p.kind, enforcement: p.enforcement });
        c.recordedAt.set(p.gate, e.occurredAt);
        c.verifiedAt = e.occurredAt;
        break;
      }
      case "gate.waived": {
        const p = e.payload;
        const row = run.cards.get(p.artifactHash)?.rows.get(p.gate);
        if (row) {
          row.result = "waived";
          row.state = "done";
          const by: Principal =
            e.actor.kind === "user"
              ? { kind: "user", id: e.actor.id }
              : { kind: "system", id: "unknown" };
          row.waiver = { by, reason: p.reason, at: e.occurredAt };
        }
        break;
      }
      case "gate.inconclusive_resolved": {
        const p = e.payload;
        const row = run.cards.get(p.artifactHash)?.rows.get(p.gate);
        if (row) {
          row.result = p.resolution;
          row.detail = `Resolved by a person: ${p.reason}`;
        }
        break;
      }
      case "gate.pass_completed": {
        const c = card(run, e.payload.artifactHash);
        c.outcome = e.payload.outcome;
        c.verifiedAt = e.occurredAt;
        if (!run.verifyOnly)
          rail(run, e.payload.stage.id).state =
            e.payload.outcome === "satisfied"
              ? "done"
              : e.payload.outcome === "inconclusive"
                ? "waiting"
                : "failed";
        // Gates still without a result did not run: the pass stopped before their tier
        // (§5.5), or the judge waited for mandatory gates that did not pass.
        for (const row of c.rows.values()) {
          if (row.state === "done") continue;
          const reason = notRunReason(
            c.tiers.get(row.name) ?? tierOfKind(row.kind),
            e.payload.stoppedAt,
          );
          row.summary = "Not run";
          row.detail = reason;
        }
        break;
      }
      default:
        break;
    }
    touch(run, e.occurredAt);
  }

  function classifiedContent() {
    for (; folded < history.log.length; folded++)
      foldBlobEvent(content, history.log[folded]!, undefined, true);
    return content;
  }
  function markRestrictedRun(id: string, workItemId?: string) {
    restrictedRuns.add(id);
    const wi = workItemId ?? runs.get(id)?.workItemId;
    if (wi) restrictedWorkItems.add(wi);
  }
  function restrictedEvent(event: FactoryEvent) {
    const runId = runIdOf(event);
    if (runId && restrictedRuns.has(runId)) return true;
    if (event.type === "work_item.created" && restrictedWorkItems.has(event.payload.workItem.id))
      return true;
    if (
      event.stream.startsWith("work_item:") &&
      restrictedWorkItems.has(event.stream.slice("work_item:".length))
    )
      return true;
    if (
      event.type === "intake.event_received" &&
      (event.payload.workflow?.startsWith("sre.") ||
        event.payload.sourceType.startsWith("pagerduty.") ||
        event.payload.sourceType.startsWith("opsgenie.") ||
        (event.payload.workItemId !== undefined &&
          restrictedWorkItems.has(event.payload.workItemId)))
    )
      return true;
    const refs = classifiedContent();
    if (event.type === "artifact.tombstoned")
      return (
        refs.classification(event.typeVersion === 2 ? event.payload.sha256 : event.payload.hash) ===
        "restricted"
      );
    if (event.type === "artifact.recorded" && event.typeVersion === 1)
      return [event.payload.manifest.hash, ...event.payload.manifest.derivedFrom].some(
        (h) => refs.classification(h) === "restricted",
      );
    if (event.type === "stage.submitted")
      return event.payload.artifacts.some((a) => refs.classification(a.hash) === "restricted");
    return refs.citations(event.id).some((h) => refs.classification(h) === "restricted");
  }
  function apply(event: FactoryEvent): boolean {
    if (history.positions.has(event.id)) return false;
    const position = size++;
    head = event.id;
    if (appliesToLedger(event)) {
      ledger = reduceLedger(ledger, event);
      ledgerEntries = undefined;
    }
    history.add(event);
    const privateInput = (input: { classification: string; type: string }) =>
      input.classification === "restricted" || input.type.startsWith("sre/");
    if (
      event.type === "run.created" &&
      (event.payload.template.name.startsWith("sre.") ||
        event.payload.inputs?.some(privateInput) ||
        restrictedRuns.has(event.payload.runId))
    )
      markRestrictedRun(event.payload.runId, event.payload.workItemId);
    if (event.type === "spawn.planned")
      for (const child of event.payload.children)
        if (child.inputs?.some(privateInput)) {
          markRestrictedRun(child.runId);
          markRestrictedRun(event.payload.runId);
        }
    // Operational transcripts/resume bundles are gated per-artifact/per-blob, not run-wide,
    // so ordinary dev runs remain visible to approvers who lack read_restricted (P4-R2Cr N1).
    const isOperationalArtifact =
      event.type === "artifact.recorded" &&
      (event.typeVersion === 2
        ? event.payload.slot === "transcript" ||
          event.payload.slot === "control_transcript" ||
          event.payload.kind === TRANSCRIPT_ARTIFACT_TYPE ||
          event.payload.kind === RESUME_ARTIFACT_TYPE
        : event.payload.manifest.type === TRANSCRIPT_ARTIFACT_TYPE ||
          event.payload.manifest.type === RESUME_ARTIFACT_TYPE);
    if (
      event.type === "artifact.recorded" &&
      !isOperationalArtifact &&
      (event.typeVersion === 2 ||
        event.payload.manifest.sensitivity === "restricted" ||
        event.payload.manifest.type.startsWith("sre/"))
    ) {
      const id = runIdOf(event);
      if (id) markRestrictedRun(id);
    }
    if (
      event.type === "artifact.recorded" &&
      event.typeVersion === 1 &&
      event.payload.manifest.sensitivity === "restricted"
    )
      restricted.add(event.payload.manifest.hash);

    if (
      event.type === "artifact.recorded" &&
      event.typeVersion === 2 &&
      event.payload.kind !== RESUME_ARTIFACT_TYPE
    ) {
      for (const ref of [event.payload.blob, event.payload.manifestBlob]) {
        restricted.add(ref.sha256);
        blobReferences.add(ref.sha256);
      }
    }
    if (event.type === "work_item.created") {
      const item = event.payload.workItem;
      if (
        item.domain === "sre" ||
        item.source.type.startsWith("pagerduty.") ||
        item.source.type.startsWith("opsgenie.")
      )
        restrictedWorkItems.add(item.id);
      workItems.set(item.id, clone(item));
      for (const run of runs.values()) {
        if (run.workItemId !== item.id) continue;
        run.summary.workItem = link(item);
        run.summary.requester = item.requester;
        if (item.source.type === "github.pull_request") run.verifyOnly = true;
      }
    } else if (event.type === "work_item.classified") {
      const item = workItems.get(event.payload.workItemId);
      if (item) {
        if (event.payload.class !== undefined) item.class = event.payload.class;
        if (event.payload.riskTier !== undefined) item.riskTier = event.payload.riskTier;
      }
    } else if (
      event.type === "artifact.recorded" &&
      event.typeVersion === 1 &&
      event.payload.manifest.type === TRANSCRIPT_ARTIFACT_TYPE
    ) {
      // Served from `blob` for the Trace tab; not one of the artifacts a card binds to.
      blobReferences.add(event.payload.manifest.hash);
    } else if (
      event.type === "artifact.recorded" &&
      event.typeVersion === 1 &&
      // Resume bundles carry an agent's session state: never listed, never served as blobs.
      event.payload.manifest.type !== RESUME_ARTIFACT_TYPE
    ) {
      artifacts.set(event.payload.manifest.hash, event.payload.manifest);
      blobReferences.add(event.payload.manifest.hash);
    } else if (event.type === "gate.result_recorded") {
      for (const evidence of event.payload.evidence) blobReferences.add(evidence.hash);
    } else if (event.type === "stage.retry_scheduled" && event.payload.feedback) {
      blobReferences.add(event.payload.feedback);
    } else if (event.type === "intake.event_received" && event.payload.payloadHash) {
      blobReferences.add(event.payload.payloadHash);
    } else if (event.type === "findings.reported" && event.stream === "findings") {
      reports.push({ ...event.payload, at: event.occurredAt });
      reports.sort(
        (a, b) => Date.parse(b.at) - Date.parse(a.at) || b.reportId.localeCompare(a.reportId),
      );
      if (reports.length > 12) reports.pop();
      blobReferences.add(event.payload.markdown);
      blobReferences.add(event.payload.json);
    } else if (event.type === "artifact.tombstoned" && event.typeVersion === 1) {
      tombstones.add(event.payload.hash);
    }

    if (event.type === "run.created") {
      const p = event.payload;
      if (!runs.has(p.runId)) {
        const item = workItems.get(p.workItemId);
        const summary: Mutable<RunSummary> = {
          id: p.runId,
          workItem: item ? link(item) : { id: p.workItemId, title: p.workItemId },
          workflow: { name: p.template.name, version: p.template.version },
          status: "queued",
          initiator: p.initiator,
          stages: [],
          gates: summaryOfRows([]),
          cost: { usd: 0 },
          time: { activeMs: 0, wallMs: 0 },
          createdAt: event.occurredAt,
          updatedAt: event.occurredAt,
        };
        if (item) summary.requester = item.requester;
        if (item?.riskTier) summary.riskTier = item.riskTier;
        if (p.parentRunId !== undefined) {
          summary.parentRunId = p.parentRunId;
          // The parent lists each child it spawned once the child exists (P2-R3 M5), in the order
          // the children were created: the order the spawn stage planned them, as its outbox job
          // creates them one by one. A replay of the same log lists the same children.
          const parent = runs.get(p.parentRunId)?.summary;
          if (parent && !parent.childRunIds?.includes(p.runId))
            parent.childRunIds = [...(parent.childRunIds ?? []), p.runId];
        }
        if (p.retryOf !== undefined) summary.retryOf = p.retryOf;
        const estimate = readEstimate(p.params?.estimate);
        const limits = readLimits(p.limits ?? p.params?.limits);
        const budgets = budgetsOf(p.limits);
        runs.set(p.runId, {
          summary,
          verifyOnly: item?.source.type === "github.pull_request",
          produced: new Map(),
          manifests: new Map(),
          openPullRequests: new Map(),
          approvals: new Map(),
          ...(estimate ? { estimate } : {}),
          ...(limits ? { limits } : {}),
          ...(budgets ? { budgets } : {}),
          transcripts: [],
          workItemId: p.workItemId,
          configDigest: p.configDigest,
          position,
          cards: new Map(),
          cardOrder: [],
          stageKinds: new Map(),
          gateSpecs: new Map(),
          statusSince: event.occurredAt,
          activeMs: 0,
        });
      }
    }

    const runId = runIdOf(event);
    const run = runId === undefined ? undefined : runs.get(runId);
    if (run) applyToRun(run, event);
    return true;
  }

  function currentCard(run: RunState) {
    return run.currentHash === undefined ? undefined : run.cards.get(run.currentHash);
  }

  function summaryOf(run: RunState): RunSummary {
    const s = clone(run.summary) as Mutable<RunSummary>;
    // Demo recordings stop at review, before either effector starts.
    if (run.configDigest === DEMO_CONFIG_DIGEST) {
      const review = s.stages.findIndex((stage) => stage.id === "review");
      if (review >= 0) {
        for (const [offset, id] of ["mark_ready", "merge"].entries())
          if (!s.stages.some((stage) => stage.id === id))
            s.stages.splice(review + 1 + offset, 0, { id, kind: "effect", state: "pending" });
      }
    }
    if (s.status === "applying" && run.queuedMergeDetail) {
      s.reason = "merge_queued";
      s.detail = run.queuedMergeDetail;
    }
    if (!run.verifyOnly && s.blocked?.reason === "budget_exceeded" && !s.detail && run.limits) {
      const detail = budgetDetail(run.limits, s.cost.usd, s.time.wallMs);
      if (detail) s.detail = detail;
    }
    const c = currentCard(run);
    s.gates = summaryOfRows(c?.rows.values() ?? []);
    if (c) s.artifact = boundFor(run, c.hash);
    const approval =
      [...run.approvals.values()].findLast((a) => a.view.status === "open") ??
      [...run.approvals.values()].at(-1);
    if (!run.verifyOnly && approval)
      s.approvals = clone(quorumProgress(approval, viewOf(run, approval, options.owner)));
    return s;
  }

  function boundFor(run: RunState, hash: string) {
    if (!run.verifyOnly) {
      const manifest = run.manifests.get(hash);
      const sameName = [...run.produced.values()].filter((a) => a.name === manifest?.name);
      const artifact = bound(
        hash,
        manifest,
        Math.max(1, sameName.findIndex((a) => a.hash === hash) + 1),
      );
      const pullRequest = run.produced.get(hash)?.pullRequest;
      if (pullRequest && artifact.git) {
        artifact.git.pullRequest = { ...pullRequest };
        artifact.label = `PR #${pullRequest.number}`;
        artifact.url = pullRequest.url;
      }
      return artifact;
    }
    const manifest = artifacts.get(hash);
    const name = manifest?.name ?? "change";
    let version = 0;
    for (const h of run.cardOrder) {
      if ((artifacts.get(h)?.name ?? "change") === name) version++;
      if (h === hash) break;
    }
    return bound(hash, manifest, Math.max(version, 1));
  }

  function cardOf(run: RunState, c: CardState, index: number): EvidenceCard {
    const rows = [...c.rows.values()].map(clone);
    const summary = summaryOf(run);
    const history = run.cardOrder.slice(0, index).map((hash, i) => {
      const earlier = run.cards.get(hash) as CardState;
      const failed = [...earlier.rows.values()]
        .filter(
          (r) =>
            r.result !== undefined &&
            r.result !== "pass" &&
            r.result !== "waived" &&
            r.enforcement !== "advisory" &&
            r.enforcement !== "shadow",
        )
        .map((r) => r.name);
      const outcome =
        earlier.outcome === undefined
          ? "running"
          : earlier.outcome === "satisfied"
            ? "passed"
            : earlier.outcome === "error"
              ? "error"
              : "gate_failed";
      return {
        attempt: i + 1,
        outcome,
        summary:
          earlier.outcome === undefined
            ? "Gates still running"
            : failed.length === 0
              ? `Gates ${earlier.outcome}`
              : `Gates ${earlier.outcome}: ${failed.join(", ")}`,
        ...(failed.length === 0 ? {} : { failedGates: failed }),
        feedbackSent: earlier.feedbackSent,
      } as const;
    });
    const result: Mutable<EvidenceCard> = {
      runId: run.summary.id,
      workItem: summary.workItem,
      workflow: summary.workflow,
      approving: [boundFor(run, c.hash)],
      evidenceHash: evidenceHash(c.hash, rows),
      gates: rows,
      gateSummary: summaryOfRows(rows),
      claims: [],
      cost: summary.cost,
      time: summary.time,
    };
    if (!run.verifyOnly) {
      const approval = [...run.approvals.values()].findLast((a) =>
        a.view.bindsTo.some((binding) => binding.hash === c.hash),
      );
      result.readiness = readinessOf(rows, {
        artifactHash: c.hash,
        current: run.currentHash === c.hash && !run.produced.get(c.hash)?.supersededBy,
        status: approval?.view.status,
        checking: c.outcome === undefined,
      });
    }
    if (summary.riskTier) result.riskTier = summary.riskTier;
    if (c.verifiedAt) result.verifiedAt = c.verifiedAt;
    if (summary.isolation) result.verifier = { isolation: summary.isolation };
    if (history.length > 0) result.history = history;
    return result;
  }

  function inboxFor(run: RunState, viewer: Principal): InboxItem[] {
    // A finished run has nothing to act on: skip it before its summary is copied.
    if (FINAL.has(run.summary.status)) return [];
    const s = summaryOf(run);
    const owner = s.waiting?.owner ?? options.owner;
    const mine = samePrincipal(owner, viewer);
    const open: InboxAction = { id: "open", label: "Open run", href: `/runs/${s.id}` };
    const base = {
      title: s.workItem.title,
      run: { id: s.id, status: s.status, ...(s.reason === undefined ? {} : { reason: s.reason }) },
      workItem: s.workItem,
      workflow: s.workflow,
      ...(s.riskTier === undefined ? {} : { riskTier: s.riskTier }),
      owner,
      mine,
      stages: s.stages,
      gates: s.gates,
      cost: s.cost,
      time: s.time,
    };
    const canSteer = [s.requester ?? owner, s.initiator, options.owner].some(
      (actor) => actor !== undefined && samePrincipal(actor, viewer),
    );
    const items: InboxItem[] = [];
    if (FINAL.has(s.status)) return items;
    if (!run.verifyOnly) {
      if (s.status === "awaiting_approval") {
        for (const approval of run.approvals.values()) {
          if (approval.view.status !== "open") continue;
          const view = viewOf(run, approval, viewer);
          const rules = rulesFor(run, view.policy);
          const quorum = quorumProgress(approval, view);
          const assignees = quorum.eligible ?? [];
          const approving = view.bindsTo.map((b) => boundFor(run, b.hash));
          const plan = approving.some((a) => a.type === "text/spec");
          const outsideWeb = view.rules?.channels && !view.rules.channels.includes("web");
          const disabledReason = view.viewer.refusal?.replaceAll("_", " ");
          const decide = (
            id: "approve" | "request_changes" | "reject",
            label: string,
          ): InboxAction[] => {
            if (outsideWeb || (rules && !rules.decisions.includes(id))) return [];
            const reason =
              disabledReason ??
              (id === "approve" && !mayApproveInOrder(view, viewer, rules)
                ? "An earlier approval group decides first"
                : undefined);
            return [{ id, label, ...(reason ? { disabledReason: reason } : {}) }];
          };
          items.push({
            ...base,
            id: view.approvalId,
            kind: "approval",
            owner: s.waiting?.owner ?? assignees[0] ?? options.owner,
            assignees,
            mine: view.viewer.canDecide || view.viewer.canWithdraw === true,
            why: s.detail ?? (plan ? "The plan needs review." : "The change needs review."),
            since: approval.requestedAt,
            ...(view.expiresAt ? { deadline: { at: view.expiresAt, action: "expires" } } : {}),
            actions: [
              {
                ...open,
                label:
                  view.viewer.canWithdraw && !view.viewer.canDecide
                    ? "Withdraw request"
                    : plan
                      ? "Review plan"
                      : "Review change",
                primary: true,
              },
              ...decide("approve", "Approve"),
              ...decide("request_changes", "Request changes"),
              ...decide("reject", "Reject"),
            ],
            approval: {
              approvalId: view.approvalId,
              policy: view.policy,
              approving,
              quorum,
              viewerApproved: view.decisions.some(
                (d) => samePrincipal(d.actor, viewer) && d.decision === "approve",
              ),
              // The pinned policy's rules when its configuration is known; else a guess by risk.
              friction: rules
                ? {
                    viewArtifact: rules.viewArtifact || plan,
                    reason: rules.reason,
                    channels:
                      rules.channels ??
                      (slackEnabled ? ["web", "github_review", "slack"] : ["web", "github_review"]),
                  }
                : {
                    viewArtifact: plan || s.riskTier !== "low",
                    reason: s.riskTier === "high",
                    channels: ["web"],
                  },
              ...(s.autonomyMode ? { autonomyMode: s.autonomyMode } : {}),
            },
          });
        }
      }
      const question = questionOf(run);
      if (question) {
        items.push({
          ...base,
          id: question.questionId,
          kind: "question",
          owner: question.owner,
          assignees: [question.owner],
          mine: canSteer,
          since: question.askedAt,
          why: question.question,
          actions: [
            { ...open, primary: true },
            {
              id: "answer",
              label: "Answer",
              ...(!canSteer
                ? {
                    disabledReason: "Only the requester, run initiator or factory owner can answer",
                  }
                : {}),
            },
          ],
          question: {
            questionId: question.questionId,
            text: question.question,
            askedAt: question.askedAt,
            stageId: question.stage.id,
            ...(question.options ? { options: question.options } : {}),
          },
        });
      }
    }
    if (s.status === "blocked" && s.blocked) {
      const { reason } = s.blocked;
      const actions: InboxAction[] = [{ ...open, primary: true }];
      if (run.verifyOnly) {
        if (reason === "gate_failed" || reason === "gate_error")
          actions.push({ id: "retry", label: "Re-run gates" });
      } else if (reason === "gate_failed") {
        if (canSteer && s.currentStage && run.stageKinds.get(s.currentStage) === "agent")
          actions.push({ id: "guide", label: "Guide" });
        if (canSteer) actions.push({ id: "cancel", label: "Cancel" });
      } else {
        actions.push({ id: "retry", label: "Retry" });
      }
      items.push({
        ...base,
        id: `blocked:${s.id}`,
        kind: "blocked",
        why: s.detail ?? `Blocked: ${s.blocked.reason}`,
        since: run.statusSince,
        actions,
        blocked: s.blocked,
      });
    }
    const c = currentCard(run);
    for (const row of c?.rows.values() ?? []) {
      if (row.result !== "inconclusive" || row.enforcement === "shadow") continue;
      items.push({
        ...base,
        id: `inconclusive:${s.id}:${row.name}:${row.artifactHash}`,
        kind: "inconclusive",
        why: `${row.name} could not decide${row.summary ? `: ${row.summary}` : ""}`,
        since: c?.recordedAt.get(row.name) ?? run.statusSince,
        actions: [
          { ...open, primary: true },
          { id: "retry", label: "Re-run gate" },
        ],
        gate: {
          name: row.name,
          enforcement: row.enforcement,
          result: "inconclusive",
          summary: row.summary ?? "The gate could not decide.",
          artifactHash: row.artifactHash,
        },
      });
    }
    return items;
  }

  function questionOf(run: RunState): QuestionView | undefined {
    if (run.summary.status !== "awaiting_input" || !run.question) return;
    return {
      ...run.question,
      owner:
        run.summary.waiting?.owner ?? workItems.get(run.workItemId)?.requester ?? options.owner,
    };
  }

  const newestFirst = (a: RunState, b: RunState) =>
    b.summary.createdAt.localeCompare(a.summary.createdAt) || b.position - a.position;

  return {
    apply,
    async restoreHistory(prefix: AsyncIterable<FactoryEvent>) {
      const full = eventIndex();
      for await (const event of prefix) full.add(event);
      // Appends can continue while the prefix loads.
      for (const event of history.log) full.add(event);
      history = full;
      content = blobLedger();
      folded = 0;
    },
    ledgerEntries(query: { from?: string; to?: string } = {}) {
      ledgerEntries ??= entriesOf(ledger);
      const entries =
        query.from === undefined && query.to === undefined
          ? ledgerEntries
          : ledgerEntries.filter((entry) => inWindow(entry, query));
      return clone(entries);
    },
    snapshot: (): ProjectionSnapshot => ({
      ledger,
      size,
      ...(head === undefined ? {} : { head }),
      reports,
      runs: [...runs].map(([id, run]) => [id, snapshotRun(run)]),
      workItems: [...workItems],
      artifacts: [...artifacts],
      restrictedRuns: [...restrictedRuns],
      restrictedWorkItems: [...restrictedWorkItems],
      restricted: [...restricted],
      blobReferences: [...blobReferences],
      tombstones: [...tombstones],
    }),
    /** Number of events folded so far. */
    size: () => size,
    /** Log position of an event id (0-based), or undefined when unknown. */
    position: (id: string) => history.positions.get(id),
    /** The id of the last event, if any. */
    head: (): EventId | undefined => head,
    hasRun: (id: string) => runs.has(id),
    /** Only the current, visible, unexpired triage artifact may supply a display title. */
    triageHash(id: string) {
      const run = runs.get(id);
      if (!run || restrictedRuns.has(id) || restrictedWorkItems.has(run.workItemId)) return;
      const source = run.summary.workItem.sourceType;
      if (source !== "slack.app_mention" && source !== "slack.command") return;
      const m = [...run.manifests.values()].findLast(
        (a) => a.type === "factory/triage" && !run.produced.get(a.hash)?.supersededBy,
      );
      if (
        m?.sensitivity !== "normal" ||
        m.sizeBytes > 32768 ||
        restricted.has(m.hash) ||
        tombstones.has(m.hash) ||
        !blobReferences.has(m.hash)
      )
        return;
      if (classifiedContent().read(m.hash, { restricted: false, now: now() }).state === "live")
        return m.hash;
    },
    approvalConfigDigest(id: string) {
      const run = runs.get(id);
      if (run?.approvals.size && run.configDigest !== DEMO_CONFIG_DIGEST) return run.configDigest;
    },
    inboxConfigDigests() {
      return [
        ...new Set(
          [...runs.values()].flatMap((run) =>
            run.summary.status === "awaiting_approval" &&
            run.approvals.size &&
            run.configDigest !== DEMO_CONFIG_DIGEST
              ? [run.configDigest]
              : [],
          ),
        ),
      ];
    },
    /** Events strictly after `after` (a log position, -1 for the start), optionally one run's. */
    eventsAfter(after: number, limit: number, runId?: string): FactoryEvent[] {
      if (runId === undefined) return history.log.slice(after + 1, after + 1 + limit).map(clone);
      const list = history.byRun.get(runId) ?? [];
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((list[mid] as number) <= after) lo = mid + 1;
        else hi = mid;
      }
      return list.slice(lo, lo + limit).map((p) => clone(history.log[p] as FactoryEvent));
    },
    listRuns: (): RunSummary[] => [...runs.values()].sort(newestFirst).map(summaryOf),
    getRun(id: string, viewer = options.owner): RunDetailResponse | undefined {
      const run = runs.get(id);
      if (!run) return undefined;
      const cards = run.cardOrder
        .map((hash, i) => cardOf(run, run.cards.get(hash) as CardState, i))
        .reverse();
      if (!run.verifyOnly)
        cards.sort(
          (a, b) =>
            Number(b.approving[0]?.hash === run.currentHash) -
            Number(a.approving[0]?.hash === run.currentHash),
        );
      const detail: RunDetailResponse = {
        run: summaryOf(run),
        evidence: cards,
        events: (history.byRun.get(id) ?? []).map((p) => clone(history.log[p] as FactoryEvent)),
      };
      if (!run.verifyOnly) {
        const item = workItems.get(run.workItemId);
        if (item) detail.workItem = clone(item);
        detail.artifacts = clone([...run.produced.values()]);
        detail.approvals = clone(
          [...run.approvals.values()]
            .map((approval) => viewOf(run, approval, viewer))
            .sort((a, b) => Number(a.status === "open") - Number(b.status === "open")),
        );
        const question = questionOf(run);
        if (question) detail.question = clone(question);
        if (run.estimate) detail.estimate = clone(run.estimate);
        if (run.budgets) detail.limits = clone(run.budgets);
        if (run.transcripts.length > 0) detail.transcripts = clone(run.transcripts);
      }
      return detail;
    },
    listWorkItems(): WorkItemsResponse {
      const byItem = new Map<string, string[]>();
      for (const run of [...runs.values()].sort(newestFirst)) {
        const ids = byItem.get(run.workItemId) ?? [];
        if (!byItem.has(run.workItemId)) byItem.set(run.workItemId, ids);
        ids.push(run.summary.id);
      }
      return [...workItems.values()]
        .reverse()
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .map((workItem) => ({ workItem: clone(workItem), runIds: byItem.get(workItem.id) ?? [] }));
    },
    blobAvailability(hash: string, restricted: boolean, refEvent?: EventId) {
      classifiedContent();
      const key = hash as Sha256;
      if (!content.classification(key)) return undefined;
      // Only explicit download references are served. Operational blobs belong to the engine.
      if (!refEvent && !blobReferences.has(key)) return { state: "missing" } as const;
      return content.read(key, { restricted, now: now(), ...(refEvent && { refEvent }) });
    },
    restrictedRun: (id: string) => restrictedRuns.has(id),
    restrictedEvent,
    restrictedBlob: (hash: string) =>
      restricted.has(hash) || classifiedContent().classification(hash) === "restricted",
    findingsReports: () => clone(reports),
    attachmentType(hash: string) {
      const type = artifacts.get(hash)?.type;
      return type?.startsWith("attachment/") ? type : undefined;
    },
    referencesBlob: (hash: string) => blobReferences.has(hash) && !tombstones.has(hash),
    enableSlack() {
      slackEnabled = true;
    },
    inbox(viewer = options.owner): InboxItem[] {
      const items = [...runs.values()].flatMap((run) => inboxFor(run, viewer));
      return clone(
        items.sort((a, b) => a.since.localeCompare(b.since) || a.id.localeCompare(b.id)),
      );
    },
  };
}

export type Projection = ReturnType<typeof createProjection>;

/** A stable content hash of a card's gate rows, in the Sha256 format the schemas use. */
function evidenceHash(artifactHash: string, rows: GateRow[]): string {
  return `sha256:${sha256Hex(canonical({ artifactHash, rows }))}`;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(text: string) {
  return createHash("sha256").update(text).digest("hex");
}
