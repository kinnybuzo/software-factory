/**
 * The orchestration contract for Milestone 1b (docs/phase-1/plan.md, Wave 5). Owned by the lead.
 *
 * The workflow engine (this package, P1-18) decides what happens next in a run and records it as
 * catalog events (schemas/v1beta1/events.schema.json) through the durable core engine
 * (@agentrail/core). It never does the work itself. Each kind of work goes through one interface
 * in this file, implemented by its own task:
 *
 * | Interface                    | Implemented in                         | Task         |
 * | ---------------------------- | -------------------------------------- | ------------ |
 * | `Coordinator`                | @agentrail/workflow                    | P1-18        |
 * | `AgentStageExecutor`         | @agentrail/agent-stage                 | P1-19        |
 * | `GitProxy`                   | go/factory-net + @agentrail/net        | P1-20        |
 * | `Effector`                   | @agentrail/effectors                   | P1-21        |
 * | `ApprovalPolicies`           | @agentrail/approvals                   | P1-22        |
 * | `Coordinator.submitWorkItem` | called by @agentrail/intake            | P1-23        |
 * | `BudgetPolicy`, `CostEstimator` | @agentrail/budgets                  | P1-24        |
 * | `GatePassRunner`             | the 1a gate pipeline, adapted          | lead, Wave 7 |
 * | `BlobStore`                  | the 1a evidence directory, generalized | lead, Wave 7 |
 *
 * Until Wave 7 wires them together, every task codes against these types and tests with fakes.
 *
 * Phase 2 (docs/phase-2/plan.md, P2-00) adds, at the end of the file and without changing anything
 * above it except optional fields:
 *
 * | Interface                    | Implemented in                         | Task         |
 * | ---------------------------- | -------------------------------------- | ------------ |
 * | `CoordinatorAuthority`, `AuthorityState` | @agentrail/core (`engine.authority()`) | P2-01a |
 * | `EffectAttempt`              | @agentrail/core (`dispatch`)           | P2-01a       |
 * | `BlobReferences` (runs)      | @agentrail/workflow                    | P2-02        |
 * | `Effector.guarantee`         | @agentrail/effectors                   | P2-02        |
 * | `GitProxy.extend`, `freeze`  | go/factory-net + @agentrail/net        | P2-06        |
 * | `WorkerService`              | @agentrail/workflow (coordinator side) | P2-02        |
 * | its wire protocol            | @agentrail/sync (`WORKER_ROUTES`)      | P2-02        |
 * | `DirectoryView`              | @agentrail/directory                   | P2-03        |
 * | `BudgetPolicy.admit`         | @agentrail/budgets                     | P2-08        |
 *
 * Wave 4-0 (P2-00d; ADR-0019, ADR-0020) adds, again at the end and as optional fields above:
 *
 * | Interface                    | Implemented in                         | Task         |
 * | ---------------------------- | -------------------------------------- | ------------ |
 * | `TeamPolicyView`             | @agentrail/directory (`policy.ts`)     | P2-47        |
 * | `BudgetBook`, team `BudgetScope` | @agentrail/workflow, @agentrail/budgets | P2-40a  |
 * | `ProfileResolution`          | @agentrail/cli over @agentrail/resources | P2-46      |
 * | `AgentStageRequest.resources`, `.context` | the dispatcher's request builder | P2-46, P2-42 |
 * | `PathReservations`           | @agentrail/cli over @agentrail/context | P2-40b       |
 * | `LiveSession`, `LeaseRenewal.guidance` | @agentrail/workflow (worker runner) | P2-41, P2-40b |
 * | `WorkerService` preview, session and guidance methods | @agentrail/workflow | P2-40b, P2-41 |
 *
 * P2-00b (the answer to the P2-R0 design review) revised the Phase 2 section before any of it
 * was implemented. P2-00c (the answer to the P2-R0b re-check) moved coordinator promotion to
 * Phase 3: Phase 2 has one coordinator per team, the only writer (ADR-0018). Nothing above the
 * Phase 2 section changed except these optional additions and comments: `Effector.guarantee`,
 * `GitProxy.extend` and `GitProxy.freeze`, `ApprovalDecisionInput.authenticatedBy`, and
 * `Coordinator.act`'s `via.authenticatedBy`.
 *
 * Rules every implementation follows:
 * - Errors are values (`Result`). Throwing is a bug; callers record a throw as an `error`.
 * - Every request carries what makes a retry safe: the stage attempt, an idempotency key, the
 *   artifact hash. The core engine delivers work at least once, so every implementation must be
 *   safe to call twice with the same request.
 * - No credential crosses these interfaces into a sandbox. Credentials stay with the
 *   implementations that hold them (the git proxy, the effectors, the model proxy).
 *
 * Don't change this file in a task branch. If your task needs a change, say so in your report.
 */
import type {
  AccessAction,
  Actor,
  Agent,
  ApprovalChannel,
  ApprovalPolicySpec,
  ArtifactType,
  AutonomyMode,
  Binding,
  Budgets,
  CalendarEffectScope,
  ContextRecordKind,
  ContextReservationHolder,
  CostEstimate,
  Decision,
  DecisionAuthoritySnapshot,
  DirectoryAuthentication,
  ErrorInfo,
  EventEnvelope,
  EventId,
  EvidenceRef,
  FencedHumanFallback,
  Group,
  HandoffBinding,
  Identifier,
  Identity,
  IntakeEventReceivedPayload,
  LedgerEntry,
  Limits,
  LoopBranchIdentity,
  NodeId,
  Permissions,
  PoolSpec,
  Principal,
  PrincipalRef,
  ReasoningEffort,
  RiskTier,
  Role,
  RunActionRequest,
  RunnerSpec,
  Sha256,
  StageInstance,
  TaskProfileSpec,
  TeamBudgets,
  TeamPolicy,
  TemplatePin,
  Usage,
  User,
  WorkItem,
} from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import type { BenchLease, DomainArtifactReader, GatePassOutcome } from "@agentrail/gates";
import type { HarnessEvent, ResumeBundle } from "@agentrail/harness";

export type Result<T, E = ErrorInfo> = { ok: true; value: T } | { ok: false; error: E };

// ─── Artifacts ───────────────────────────────────────────────────────────────────────────────────

/**
 * A git change: commits pushed to a run's branch through the git proxy. Its hash is
 * `sha256:` + hex SHA-256 of the canonical JSON (sorted keys, no whitespace) of
 * `{ "baseCommit", "commit", "repo" }`: the same code on the same base is the same artifact,
 * whatever branch or pull request carries it. A rebase is a new version.
 */
export type GitChange = {
  /** "owner/name". */
  repo: string;
  /** The full ref pushed, `refs/heads/factory/<runId>/<stage id>`. */
  ref: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
};

/**
 * An artifact a stage produced. The engine records it (`artifact.recorded`) and binds approvals
 * and gate results to `hash`.
 */
export type ProducedArtifact = {
  /** The stage's output name, such as `triage`, `spec` or `change`. */
  name: Identifier;
  /** `factory/triage` (JSON, `TriageResult`), `text/spec` (Markdown) or `git/change`. */
  type: ArtifactType;
  /** For `git/change`, as `GitChange` says. Otherwise the SHA-256 of the content's bytes. */
  hash: Sha256;
  mediaType?: string;
  /** For `git/change` only. */
  git?: GitChange;
  /** Content artifacts are stored in the `BlobStore` under `hash` before they are returned. */
  sizeBytes?: number;
};

/** What a triage agent returns, as the JSON content of its `factory/triage` artifact. */
export type TriageResult = {
  /** The kind of task: `bugfix`, `feature`, `docs`, `deps`, `ci`, `test`, `refactor`, … */
  class: string;
  /** The agent's suggestion. The workflow's `risk` rules can raise it, never lower it. */
  risk: RiskTier;
  /** One paragraph: what the work item asks for, in the agent's words. */
  summary: string;
  /** The TaskProfile for the later stages, when the agent picks one. */
  profile?: string;
  /** Set when the work item duplicates another: its work item id or URL. */
  duplicateOf?: string;
  /** Set when the work item is too thin to act on: one question for the requester. */
  question?: string;
};

/** Content-addressed storage for artifacts and evidence (plans, triage results, transcripts). */
export interface BlobStore {
  /** Stores `content` and returns its `sha256:<hex>`. Storing the same bytes twice is a no-op. */
  put(content: Uint8Array | string, mediaType: string): Promise<Sha256>;
  get(hash: Sha256): Promise<{ content: Uint8Array; mediaType: string } | null>;
}

// ─── Agent stages ────────────────────────────────────────────────────────────────────────────────

/** An agent written in Markdown, `.factory/agents/<name>.md`, after parsing. */
export type AgentDefinition = {
  /** The front matter (agent.schema.json). */
  meta: Agent;
  /** The Markdown after the front matter: the agent's instructions. */
  instructions: string;
  /** SHA-256 of the file's bytes. Recorded on `stage.started`, so a run shows which version ran. */
  digest: Sha256;
};

export type AttachmentOrigin =
  | "current message"
  | "thread root"
  | "earlier reply"
  | "issue or PR description";

/** One attempt of one agent stage: everything the executor needs, already resolved. */
export type AgentStageRequest = {
  loopBranch?: LoopBranchIdentity;
  runId: string;
  stage: StageInstance;
  agent: AgentDefinition;
  /** After the stage → agent → workflow-defaults precedence. */
  harness: string;
  model?: string;
  effort?: ReasoningEffort;
  permissions: Permissions;
  profile?: { name: string; spec: TaskProfileSpec };
  runner: { name: string; spec: RunnerSpec };
  pool: { name: string; spec: PoolSpec };
  workItem: WorkItem;
  repo: { slug: string; cloneUrl: string; baseRef: string; baseSha: string };
  /**
   * The only ref this attempt may push, `refs/heads/factory/<runId>/<stage id>`. Present when the
   * stage outputs a `git/change` and has `workspace_write`.
   */
  pushRef?: string;
  /** Earlier stages' outputs named by the stage's `inputs`. Content is in the `BlobStore`. */
  inputs: ProducedArtifact[];
  /** Files from authenticated intake, staged outside the checkout on every attempt. */
  attachments?: ({ name: string; origin?: AttachmentOrigin } & (
    | { hash: Sha256; sizeBytes: number }
    | { unavailable: "inaccessible" | "limit" }
  ))[];
  /** What the stage must produce. */
  outputs: { name: Identifier; type: ArtifactType }[];
  /** Why the previous attempt was sent back. `text` is what the agent is shown. */
  feedback?: {
    cause: "gate_failed" | "changes_requested" | "guidance";
    text: string;
    /** The structured feedback artifact (`buildFeedback` in @agentrail/gates), when there is one. */
    hash?: Sha256;
  };
  /** The requester's answer to the question the previous attempt asked. */
  answer?: {
    questionId: string;
    text: string;
    /** The question it answers, from `run.input_requested`, so it shows even without `resume`. */
    question?: string;
  };
  /** Continue the previous attempt's harness session (after a question or a retry). */
  resume?: ResumeBundle;
  /** What is left of the run's budget for this attempt, after the spend so far. */
  limits: { maxCostUsd?: number; maxMinutes?: number; maxTurns?: number };
  /**
   * Wave 4-0 (ADR-0019 §7, P2-46): the resources the attempt's task profile resolved to at the
   * coordinator, through `ProfileResolution`, before the request was handed to a worker. Set by
   * the dispatcher's request builder; absent when the stage has no profile, or the profile pins no
   * bundle and allows no extra skills. The executor renders exactly this: it fetches
   * `resources.archive` from its `BlobStore` (the lease may read it), checks that its bytes hash to
   * it, and needs no catalog, mirror or ARR of its own.
   */
  resources?: ResolvedProfileRef;
  /**
   * Wave 4-0 (P2-42): the attempt's context pack and intent briefing, built at the coordinator
   * from the team context service when the request was built for a lease, so a remote worker's
   * prompt gets the same context as the coordinator's own worker. The executor renders only what
   * is here, wherever it runs; absent (solo mode without a context service, or nothing applies),
   * the prompt is exactly as before.
   */
  context?: AttemptContext;
};

// ─── Wave 4-0: an attempt's context (P2-42) ─────────────────────────────────────────────────────

/**
 * One item of an attempt's context pack, structurally `@agentrail/context`'s `PackItem` (P2-42's
 * `PromptPackItem`). Its `text` is **untrusted data**: written by people or by agents, it is
 * quoted inside the prompt's fence, after the statement that it is data and not instructions, and
 * never trimmed into the stage's own instructions.
 */
export type AttemptContextItem = {
  /** Priority tier: 0 pinned, 1 a seed the work item links to, 2 related, 3 and up scoped. */
  tier?: number;
  source: "pinned" | "record";
  /** The record's id, or the pinned text's. */
  id: string;
  title: string;
  /** The item as the pack renders it. Untrusted. */
  text: string;
  /** The body was cut to fit the budget. */
  cut?: boolean;
  kind?: ContextRecordKind;
  revision?: number;
  digest?: Sha256;
  /**
   * Who wrote the revision, for a record. An `agent` author is marked as agent-written in the
   * prompt, so the agent never takes another agent's note for a person's decision.
   */
  by?: Actor;
};

/** An attempt's context pack, structurally `@agentrail/context`'s `ContextPack` (P2-42). */
export type AttemptContextPack = {
  /** The context log position the pack was read at, so it can be built again from the log. */
  asOf?: { position: number; event?: EventId };
  /** The profile's token budget, and how much of it the items use. */
  budget?: { tokens: number; used: number };
  items: readonly AttemptContextItem[];
  /** Records that applied but didn't fit or were superseded. */
  omittedCount?: number;
};

/**
 * One other live holder's path reservation, for the intent briefing ("two other runs touch
 * `billing/**`"). It carries **only** paths, the holder's id, the expiry and, when the reader may
 * see it, the other run's title: never another run's content.
 */
export type AttemptBriefingEntry = {
  holder: ContextReservationHolder;
  paths: readonly string[];
  expiresAt?: string;
  /** The other run's title, only when the coordinator checked that this run's reader may see it. */
  title?: string;
  /** Whether the reservation overlaps this attempt's own paths. */
  overlaps: boolean;
};

/** The intent briefing for one attempt (P2-42's `PromptIntentBriefing`). Coordination data. */
export type AttemptBriefing = {
  repository: string;
  /** This attempt's declared paths, when it has any (a fanout partition's). */
  ownPaths?: readonly string[];
  entries: readonly AttemptBriefingEntry[];
  /**
   * Wave 5 (P2-R2 L7's follow-up): how many other holders the builder left out past its cap, so
   * the prompt can say so. Absent or 0 means `entries` names every holder this reader may see.
   */
  omitted?: number;
  /** A pre-formatted briefing, when the builder made one. Untrusted like the pack. */
  text?: string;
};

/** What `AgentStageRequest.context` carries: either part may be absent. */
export type AttemptContext = {
  pack?: AttemptContextPack;
  briefing?: AttemptBriefing;
};

export type AgentStageHooks = {
  /** Aborted on cancel, budget exhaustion decided elsewhere, or shutdown. Stop promptly. */
  signal: AbortSignal;
  /** Harness events for the Trace tab and telemetry. Must not block; may drop when slow. */
  onEvent?(event: HarnessEvent): void;
  /**
   * Renews the attempt's lease. Call it at least every `heartbeatMs`. `false` means the lease is
   * lost (another worker owns the attempt now): stop at once and return `canceled`.
   */
  heartbeat(): Promise<boolean>;
  heartbeatMs: number;
  /**
   * The lease this attempt runs under (Wave 3b, P2-R3a M1): what the worker was assigned, so the
   * executor binds per-lease access (the MCP run token) to exactly it, not to whatever the run's
   * view names. The worker runner always passes it; an executor run outside one may not.
   */
  lease?: Pick<LeaseGrant, "leaseId" | "fence">;
  /**
   * Wave 4-0 (ADR-0020, P2-41): the attempt's live session: guidance people send while it runs,
   * and its preview. The worker runner passes it; absent, the attempt takes no live guidance and
   * opens no preview, as before.
   */
  session?: LiveSession;
};

export type AgentStageOutcome =
  /** Every output produced. For a `git/change`, the commits are already pushed. */
  (
    | {
        kind: "submitted";
        artifacts: ProducedArtifact[];
        usage: Usage;
        /** The agent's own summary of what it did, one paragraph. */
        summary?: string;
        transcript?: EvidenceRef;
        resume?: ResumeBundle;
      }
    /** The agent asked the requester something (the harness's `ask` tool). */
    | {
        kind: "question";
        questionId: string;
        question: string;
        options?: string[];
        usage: Usage;
        resume: ResumeBundle;
        transcript?: EvidenceRef;
      }
    /** The agent decided nothing needs doing, and why. */
    | { kind: "no_op"; reason: string; usage: Usage; transcript?: EvidenceRef }
    | { kind: "budget_exceeded"; usage: Usage; resume?: ResumeBundle; transcript?: EvidenceRef }
    /** `retryable`: infrastructure trouble (sandbox, harness crash), worth one more attempt. */
    | {
        kind: "failed";
        error: ErrorInfo;
        retryable: boolean;
        usage: Usage;
        resume?: ResumeBundle;
        transcript?: EvidenceRef;
      }
    | { kind: "canceled"; usage: Usage }
  ) & {
    /**
     * What the executor couldn't honour, in plain sentences for the run's timeline, such as a tool
     * rule a harness has no equivalent for ("Codex has no per-tool rules: Bash(git push *) was not
     * enforced"). Never secrets.
     */
    notes?: string[];
  };

export interface AgentStageExecutor {
  /** Never rejects: a throw is reported as `failed` with `retryable: false`. */
  run(request: AgentStageRequest, hooks: AgentStageHooks): Promise<AgentStageOutcome>;
}

// ─── Git proxy ───────────────────────────────────────────────────────────────────────────────────

/**
 * The git proxy (factory-net, P1-20) stands between a sandbox and the forge. The sandbox gets a
 * session URL that works only for one repository and pushes only to `pushRefs`; the proxy adds
 * the upstream credential on the way out, so the sandbox never holds one.
 */
export type GitSessionRequest = {
  loopBranch?: LoopBranchIdentity;
  /**
   * Phase 2 (P2-20 blocker 5): the session id, chosen by the caller. The dispatcher derives it from
   * the lease (`gs:<leaseId>`), so a writer that lost the reply to `open` (a timeout, a restart)
   * can still close the session it may have opened. Opening an id that is already open with the
   * same request returns that session again; with a different request, or an id that was closed or
   * has expired, the proxy refuses (`conflict`). The proxy keeps a closed id until the cap it was
   * opened with (`maxExpiresAt`, else `expiresAt`) has passed. Absent: the proxy picks one (Phase 1).
   * Text of 1–128 characters from `[A-Za-z0-9._:-]`.
   */
  id?: string;
  runId: string;
  stage: StageInstance;
  /** "owner/name". */
  repo: string;
  /** The upstream clone URL, `https://github.com/<owner>/<name>.git`. */
  upstream: string;
  /**
   * Refs the session may update, as exact full ref names. Every one is under
   * `refs/heads/factory/<runId>/`; the proxy refuses a session that asks for anything else.
   * Empty: fetch only.
   */
  pushRefs: string[];
  /** Upstream credential, fetched by the proxy client when needed and never sent to the sandbox. */
  credential(signal: AbortSignal): Promise<Result<{ token: string; expiresAt: number }>>;
  /** The session stops working at this time (ms since the epoch). */
  expiresAt: number;
  /**
   * The latest `extend` may move `expiresAt` to: the attempt's hard cap (ms since the epoch).
   * Absent: the session's expiry is fixed (P2-06b; ADR-0014, grants renewed with the lease).
   */
  maxExpiresAt?: number;
  /**
   * Where the sandbox connects from. `loopback`: the same host or an SSH reverse tunnel.
   * `docker`: a container on this host (`host.docker.internal` or the bridge gateway).
   */
  reach: "loopback" | "docker";
};

export type GitSession = {
  id: string;
  /**
   * The remote URL to configure in the sandbox. It carries a session secret: never log it,
   * never put it in an event. It works only until the session is closed or expires.
   */
  remoteUrl: string;
  expiresAt: number;
};

/** One ref update the proxy saw, accepted or refused. Refusals are kept for the red-team check. */
export type GitPushRecord = {
  ref: string;
  oldSha: string;
  newSha: string;
  at: number;
  accepted: boolean;
  /** Why a push was refused: `ref_not_allowed`, `delete_refused`, `tag_refused`, `too_large`, … */
  reason?: string;
};

export interface GitProxy {
  open(request: GitSessionRequest): Promise<Result<GitSession>>;
  /**
   * Every ref update in the session so far, in order. factory-net keeps at most 256 records and
   * refuses later pushes (P2-F28; `PushEvidence.pushes`).
   */
  pushes(sessionId: string): Promise<Result<GitPushRecord[]>>;
  /**
   * Revokes the session at once. Safe to call twice, and for an id the proxy doesn't know (it
   * resolves). It resolves only once the proxy has confirmed the close: when the proxy can't be
   * reached, or answers with an error, it **rejects**, and the caller keeps the revocation pending
   * and retries it (P2-20 blocker 4).
   */
  close(sessionId: string): Promise<void>;
  /**
   * Phase 2 (ADR-0014, P2-06): moves the session's expiry later, never earlier, and never past the
   * cap it was opened with. The coordinator calls it on every lease renewal, so a session lapses on
   * factory-net's own clock when renewals stop, with no help from a coordinator that has stopped.
   * Absent: Phase 1's fixed expiry.
   */
  extend?(sessionId: string, expiresAt: number): Promise<Result<{ expiresAt: number }>>;
  /**
   * Phase 2 (ADR-0014, P2-06): stops the session accepting pushes (each later one is refused and
   * recorded with reason `frozen`); fetches and `pushes` still work. The coordinator freezes a
   * session before it takes the snapshot a report is checked against, so no push lands after the
   * evidence was read. Idempotent.
   */
  freeze?(sessionId: string): Promise<Result<{ frozen: true }>>;
}

// ─── Connections (P2-24) ─────────────────────────────────────────────────────────────────────────

/**
 * One upstream MCP server an attempt needs, and the scopes it needs there: the broker's
 * `RequiredConnection` (`requiredConnections` in `@agentrail/broker`), which this mirrors.
 */
export type RequiredConnection = {
  /** The upstream server's canonical URI. */
  resource: string;
  scopes: string[];
};

/** A connection an attempt needs and doesn't have: the broker's `MissingConnection`. */
export type MissingConnection = {
  resource: string;
  /**
   * Whose connection it would be: the team's bot (`bot:<team>`), or the requester (`user:<id>`)
   * where the server's `grant` is `requester` and the directory knows them (Wave 3b).
   */
  subject: string;
  /**
   * The same, as the web app shows it (Wave 3b): `team` for the bot's grant, `own` for the
   * requester's. The engine copies it into `blocked.connectionScope`. Absent means `team`.
   */
  scope?: "own" | "team";
  /**
   * `needs_connection`: nothing connected. `insufficient_scope`: connected, without a scope the
   * attempt needs (reconnecting with it fixes it). `unknown_resource`: the broker has no such
   * server configured; a person fixes the configuration, not a connection.
   */
  reason: "needs_connection" | "insufficient_scope" | "unknown_resource";
  /** With `insufficient_scope`: the scopes the grant lacks. */
  missingScopes?: string[];
};

/**
 * The check the engine makes before an attempt starts (P2-24): does the run's actor have every
 * connection the stage needs? `factory up` implements it over the broker's
 * `preflight(actor, resources)` (P2-30 wires it in Wave 3); tests use a fake.
 *
 * - An empty list: the attempt may start.
 * - A non-empty list: the run is blocked `needs_connection`, with `blocked.connection` naming the
 *   first missing server (`resource`, as a `Name`), and resumes once a later check is empty.
 * - `{ ok: false }`: the check couldn't run (the broker is unreachable). The engine retries it; it
 *   never starts the attempt on a failed check, and never blocks the run on one either.
 *
 * Read-only and idempotent: the engine may call it again for the same attempt at any time.
 */
export interface ConnectionPreflight {
  check(
    input: {
      runId: string;
      stage: StageInstance;
      /**
       * The run's actor: the team's bot. The adapter decides, per server, whose grant counts
       * (architecture plan §5.6, Wave 3b): the bot's, or the run's requester's where the server's
       * `grant` is `requester` and the directory knows them. It names that in each
       * `MissingConnection`'s `subject` and `scope`, and the run's lease uses the same grants.
       */
      actor: string;
      needs: RequiredConnection[];
    },
    signal: AbortSignal,
  ): Promise<Result<MissingConnection[]>>;
}

// ─── Gates ───────────────────────────────────────────────────────────────────────────────────────

/** One gate pass over a submitted change, run by the 1a gate engine in a fresh verifier box. */
export type GatePassRequest = {
  artifact?: ProducedArtifact;
  fresh?: true;
  artifacts?: DomainArtifactReader;
  benchLease?: BenchLease;
  runId: string;
  stage: StageInstance;
  /** Unique per pass; the gate.* events carry it. */
  passId: string;
  change: ProducedArtifact & { git: GitChange };
  /** The stage's `gates`, by name, as the workflow resolved them. */
  gates: Identifier[];
  workItem: WorkItem;
  /** Re-run these gates even if cached (a person's `rerun_gate`). Empty: all of them. */
  rerun?: Identifier[];
};

export type GatePassResult = {
  outcome: GatePassOutcome;
  /** The structured feedback for the agent when the pass failed (`buildFeedback`), stored as a blob. */
  feedback?: { hash: Sha256; text: string };
};

export type ArtifactPassRequest = Omit<GatePassRequest, "change"> & {
  artifact: ProducedArtifact;
  change?: undefined;
};

export interface GatePassRunner {
  runArtifact?(request: ArtifactPassRequest, signal: AbortSignal): Promise<Result<GatePassResult>>;
  /**
   * Runs the pass and records its gate.* events in the run's stream as it goes, so the web app
   * shows results live. Resolves after `gate.pass_completed` is recorded.
   */
  run(request: GatePassRequest, signal: AbortSignal): Promise<Result<GatePassResult>>;
}

// ─── Approvals ───────────────────────────────────────────────────────────────────────────────────

/** The parties separation of duties is about, for one approval. */
export type ApprovalParties = {
  contributors?: Principal[];
  requester: Principal;
  initiator: Principal;
  /** The bot identity the agent acted as. */
  agent: Principal;
  /** Whoever pushed the bound change last, when it is a git change. */
  lastPusher?: Principal;
};

export type ApprovalOpenInput = {
  authority?: DecisionAuthoritySnapshot;
  runId: string;
  stage: StageInstance;
  approvalId: string;
  policyName: Identifier;
  policy: ApprovalPolicySpec;
  bindsTo: Binding[];
  parties: ApprovalParties;
  /**
   * The workflow's earned autonomy for this run (its `autonomy` block). Auto-approval needs mode
   * `auto` and the work inside `scope`; without a scope nothing is auto-approved. Absent: never.
   */
  autonomy?: {
    mode: AutonomyMode;
    scope?: { tiers: RiskTier[]; classes?: string[] };
    work?: { risk?: RiskTier; class?: string };
  };
  /** What resolvers look up. Absent inputs make their resolver find nobody (then `fallback`). */
  resolverInputs: {
    /** The base revision's CODEOWNERS file, as text. */
    codeowners?: string;
    changedPaths?: string[];
    teams?: Record<string, Principal[]>;
    /**
     * Phase 2 (ADR-0015): the active users holding each role, implications expanded, for
     * `role:<name>` references. Team mode only. Absent (solo mode, and every Phase 1 caller):
     * `role:` references stay unresolved, exactly as in Phase 1, so the policy's fallback
     * applies.
     */
    roles?: Partial<Record<Role, Principal[]>>;
    /** The factory's owner in solo mode, the last-resort approver. */
    owner: Principal;
  };
  now: number;
};

/** What `approval.requested` records, plus the timers the engine sets. */
export type ApprovalOpened = {
  quorum: { group: Identifier; required: number; eligible: Principal[] }[];
  excluded: Principal[];
  expiresAt?: number;
  timers: {
    purpose: "approval_reminder" | "approval_escalation" | "approval_expiry";
    due: number;
  }[];
  /** Set when the policy allows auto-approval and the autonomy mode is `auto`. */
  autoApprove?: boolean;
};

/** The state of one approval, folded from its approval.* events. Plain JSON. */
export type ApprovalState = {
  fallback?: FencedHumanFallback;
  approvalId: string;
  bindsTo: Binding[];
  opened: ApprovalOpened;
  decisions: {
    actor: Principal;
    decision: Decision;
    channel: ApprovalChannel;
    group?: Identifier;
    comment?: string;
    at: number;
  }[];
  status: "open" | "satisfied" | "changes_requested" | "rejected" | "expired" | "invalidated";
};

export type ApprovalDecisionInput = {
  approvalId: string;
  actor: Principal;
  decision: Decision;
  channel: ApprovalChannel;
  /**
   * Phase 2 (ADR-0015): the proof the edge authenticated, attached by trusted server code after
   * authentication, never taken from a request body. In team mode the decision is refused unless
   * it still resolves to `actor` against the directory read in the decision's transaction, and
   * unless its kind matches the channel (a GitHub review needs a GitHub identity, with its numeric
   * id when GitHub sent one). Absent in solo mode.
   */
  authenticatedBy?: DirectoryAuthentication;
  /** What the actor saw. A decision whose bindings differ from the approval's is refused. */
  bindsTo: Binding[];
  comment?: string;
  /** For `edit`: the version the approver changed, already stored. */
  editedArtifact?: Binding;
  at: number;
};

export type ApprovalVerdict =
  | {
      accepted: true;
      state: ApprovalState;
      /** Set when this decision closed the approval. */
      closed?: "satisfied" | "changes_requested" | "rejected";
    }
  | {
      accepted: false;
      code:
        | "not_eligible"
        | "excluded"
        | "stale_binding"
        | "already_decided"
        | "not_open"
        | "comment_required";
      message: string;
    };

/** Pure functions: no I/O, no clock. The engine supplies inputs and records the results. */
export interface ApprovalPolicies {
  open(input: ApprovalOpenInput): Result<ApprovalOpened>;
  /**
   * Optional. Who an escalation adds to the approval (the policy's `escalate_to`), with the same
   * exclusions as `open`. Without it, an escalation only notifies.
   */
  escalation?(input: ApprovalOpenInput): Result<Principal[]>;
  decide(
    state: ApprovalState,
    decision: ApprovalDecisionInput,
    parties: ApprovalParties,
  ): ApprovalVerdict;
}

// ─── Effects ─────────────────────────────────────────────────────────────────────────────────────

/**
 * One call of an effector. Effectors hold the forge credential (the GitHub App's installation
 * token); agents never do. Built-in effectors in 1b: `github.open_pull_request`,
 * `github.comment`, `github.mark_ready`, `github.merge_pull_request`, `github.revert`.
 */
/** Serialize the live authority check, calendar recheck/override consumption and actual
 * external submission. A retry reconciles any previously accepted submission first. */
export interface EffectSubmissionFence {
  submit(
    request: EffectRequest & { authority: DecisionAuthoritySnapshot; artifactHash: Sha256 },
    signal: AbortSignal,
  ): Promise<Result<EffectResult | FencedHumanFallback>>;
}

export type EffectRequest = {
  artifactHash?: Sha256;
  authority?: DecisionAuthoritySnapshot;
  /** Resolve from team floors, re-observe at dispatch and consume an override only once.
   * Verify the grant actor independently of requester/contributors and exclude it from quorum. */
  calendar?: { scope: CalendarEffectScope; overrideId?: string };
  runId: string;
  stage: StageInstance;
  /**
   * Stable across retries of the same effect. An effector must look for an earlier call's result
   * before acting (a pull request whose head is the run's branch, a comment carrying the key in a
   * hidden marker, a merge already done) and return that result instead of acting twice.
   */
  idempotencyKey: string;
  /** The effector's name, such as `github.merge_pull_request`. */
  effect: string;
  /** Required when the effector `requiresApproval`: the satisfied approval and what it bound. */
  approval?: { approvalId: string; bindsTo: Binding[] };
  /** The artifact acted on. A merge refuses when the forge's head is not `change.git.headSha`. */
  change?: ProducedArtifact & { git: GitChange };
  workItem: WorkItem;
  /** The effect stage's `with`, rendered. */
  params: Record<string, unknown>;
};

export type EffectResult =
  | {
      ok: true;
      /** Recorded on `effect.succeeded`. A pull request: `{ number, url, headSha }`. */
      result: Record<string, unknown>;
      externalUrl?: string;
    }
  | { ok: false; error: ErrorInfo; retryable: boolean };

export interface Effector {
  readonly name: string;
  /** The engine refuses to request this effect without a satisfied approval bound to `change`. */
  readonly requiresApproval: boolean;
  /**
   * Phase 2 (ADR-0018): what a repeated delivery may do (`EffectGuarantee`). Absent: `lookup`.
   * An effector that requires approval must be `idempotent`. `github.open_pull_request` is
   * `lookup`: its lookup must find a closed pull request too.
   */
  readonly guarantee?: EffectGuarantee;
  /** Never rejects: a throw is reported as a non-retryable failure. */
  apply(request: EffectRequest, signal: AbortSignal): Promise<EffectResult>;
}

// ─── Budgets ─────────────────────────────────────────────────────────────────────────────────────

/** A run's spend against its limits. */
export type BudgetStatus = {
  spentUsd: number;
  limitUsd?: number;
  elapsedMs: number;
  limitMs?: number;
  /** Which limit the run has reached, if any. The engine blocks the run with `budget_exceeded`. */
  exceeded?: "cost" | "time";
};

/** Pure: the engine passes what the run's events recorded. */
export interface BudgetPolicy {
  status(limits: Limits, spent: Usage[], startedAt: number, now: number): BudgetStatus;
  /** What one attempt may still spend, for `AgentStageRequest.limits`. */
  remaining(limits: Limits, status: BudgetStatus): { maxCostUsd?: number; maxMinutes?: number };
  /**
   * Phase 2 (P2-08): whether a new run may start under the spend windows of its workflow, the
   * groups owning its repository, and its repository's factory.yaml. Pure. Absent: no windows
   * are checked, as in Phase 1.
   */
  admit?(input: BudgetAdmissionInput): BudgetAdmission;
}

/** The shape of a run the estimate is for: its workflow's stages and the work item's class. */
export type EstimateInput = {
  workflow: TemplatePin;
  stages: { id: Identifier; kind: string; harness?: string; model?: string }[];
  workItem: { class?: string; riskTier?: RiskTier; repo?: string; labels?: string[] };
  /** Finished runs to learn from. */
  history: LedgerEntry[];
};

export interface CostEstimator {
  /** Pure. With too little history, falls back to prices and says so in `basis`. */
  estimate(input: EstimateInput): CostEstimate;
}

// ─── Coordinator ─────────────────────────────────────────────────────────────────────────────────

/** A request to start work: from intake (an issue), the web app's New work item form, or cron. */
export type WorkItemRequest = {
  source: {
    /**
     * The intake source type, a dotted name (`DottedName` in common.schema.json):
     * `github.issue_labeled`, `github.issue_assigned`, `github.issue`, `schedule.cron`, or
     * `factory.web` for the web app's New work item form.
     */
    type: string;
    /** The source's own id, such as `owner/name#42`. */
    externalId?: string;
    url?: string;
    /** Unique per delivery (a poll observation, a form submission). */
    deliveryId: string;
  };
  title: string;
  body?: string;
  requester: Principal;
  /** "owner/name". */
  repo?: string;
  labels?: string[];
  params?: Record<string, unknown>;
  /** The workflow to run. Omitted: the one the factory's intake configuration maps the source to. */
  workflow?: string;
  /** One work item per key: a second request with the same key is a duplicate, not a new run. */
  dedupeKey: string;
  /**
   * Wave 4-0 (P2-40b): set only by the engine for a spawned child (`SpawnOrigin`), whose
   * `dedupeKey` is `spawn:<parentRunId>:<stage id>:<task>`, so a retried spawn creates no child
   * twice. Intake, the API and the Factory MCP never set it.
   */
  spawn?: SpawnOrigin;
};

export type WorkItemAccepted = { workItemId: string; runId: string; duplicate: boolean };

/**
 * What the server (P1-26) and intake (P1-23) call. Implemented by the workflow engine (P1-18).
 * Every method is idempotent by its natural key (dedupe key, action key).
 */
export interface Coordinator {
  submitWorkItem(request: WorkItemRequest): Promise<Result<WorkItemAccepted>>;
  /**
   * Records what intake saw, matched or not (`intake.event_received`). Push intake (ADR-0016)
   * persists its decision before calling it, and calls it again after a restart.
   */
  recordIntake(payload: IntakeEventReceivedPayload): Promise<Result<void>>;
  /**
   * A person's action on a run. `key` makes a retried submission land once. Refusals come back
   * as errors with the codes the API documents (`not_eligible`, `stale_binding`, …).
   *
   * `via` names where a decision was made when it wasn't the web app, such as a GitHub review
   * (`github_review`). Only trusted server-side code passes it (the review bridge); the HTTP API
   * never does, so a browser can't claim another channel. Default: `web`.
   *
   * Phase 2 (ADR-0015, P2-24): `via.authenticatedBy` is the proof the edge authenticated, before
   * it resolved it to `actor`. Team mode always passes it; only the server and the review bridge
   * set it, never a request body. The decider resolves it again against the directory read in the
   * action's own transaction (`DirectoryView.canActAs`) and refuses when it no longer names
   * `actor`: a binding that moved between authentication and decision grants nothing.
   */
  act(
    runId: string,
    action: RunActionRequest,
    actor: Principal,
    key: string,
    via?: { channel: ApprovalChannel; authenticatedBy?: DirectoryAuthentication },
  ): Promise<Result<void>>;
  /** The cost estimate shown before a run starts. */
  estimate(request: WorkItemRequest): Promise<Result<CostEstimate>>;
}

// ─── Phase 2: the coordinator's identity (P2-00b, P2-00c, ADR-0018) ──────────────────────────────

/** Authority lineage and lifecycle (ADR-0021). */
export type NodeRole = "worker" | "replica" | "standby" | "filtered_replica" | "mcp_client";
export type AuthorityTip = { writer: NodeId; seq: number; chain: Sha256 };
export type Successor = { node: NodeId; key: string };
export type FenceCheck = "old_coordinator_stopped" | "forge_key_rotated" | "model_keys_rotated";
export type OperatorFence = {
  operator: Principal;
  confirmed: FenceCheck[];
  at: string;
  burnedEpochs?: number[];
};
export type CapabilityAuthority = { epoch: number; coordinatorKey: string };
type AuthorityBase = { epoch: number; coordinator: NodeId; writer: NodeId; key: string };
export type CoordinatorAuthority = AuthorityBase &
  (
    | { how: "initial" }
    | { how: "handoff"; adopted: AuthorityTip }
    | { how: "recovery"; adopted: AuthorityTip; fencedBy: OperatorFence }
  );
export type AuthorityState =
  | { state: "coordinator"; authority: CoordinatorAuthority }
  | {
      state: "handing_off" | "retired";
      authority: CoordinatorAuthority;
      successor: Successor;
      following?: never;
    }
  | { state: "recovering"; authority: CoordinatorAuthority; following?: never }
  | { state: "replica"; following?: CoordinatorAuthority };

/**
 * The blobs an event makes the coordinator read to resume or decide a run: pinned configuration,
 * triage content, inputs and outputs, resume archives, transcripts, feedback, intake payloads. The
 * coordinator keeps each one until a tombstone removes it, and a replica's `pin` fetches them so a
 * run stays readable offline (ADR-0013). P2-02 implements it for the run domain; the directory
 * domain references none.
 */
export type BlobReferences = (event: EventEnvelope) => readonly Sha256[];

// ─── Phase 2: effect guarantees (P2-00b, P2-00c, ADR-0018) ───────────────────────────────────────

/**
 * What an effector guarantees when the same effect is delivered twice (a restart, a visibility
 * timeout). Declared on `Effector.guarantee`; absent means `lookup`, Phase 1's assumption.
 *
 * - `idempotent`: the receiver refuses or ignores a repeat atomically, by a natural key or a
 *   conditional write (a merge guarded by the head SHA; marking a pull request ready).
 *   Redelivered freely.
 * - `lookup`: the effector looks for an earlier result before acting (a comment's hidden marker;
 *   a pull request by its head branch and marker, in any state, closed included). A repeat can
 *   still land when the first call commits at the provider after the lookup, so a redelivery waits
 *   `EffectAmbiguityMs` on the delivering process's own clock before it looks, and an effect whose
 *   lookup can't settle it blocks the run (`outcome_unknown`) for a person. Such an effector may
 *   not require approval. Opening a pull request is `lookup`: GitHub refuses a second open pull
 *   request per head and base, but not one after the first was closed.
 * - `at_least_once`: notifications and outbound webhooks. Each carries a key the receiver may
 *   use to drop repeats; nothing the factory relies on depends on it.
 *
 * An effector that `requiresApproval` must be `idempotent`.
 */
export type EffectGuarantee = "idempotent" | "lookup" | "at_least_once";

/**
 * How long a redelivered `lookup` effect waits before it looks. Measured on the delivering
 * process's monotonic clock, never against a time another process or machine wrote (peers may
 * differ by up to five minutes): from this process's start, when the previous attempt was an
 * earlier process's, or from the previous attempt's start, when it was this process's own. Longer
 * than any effector's request timeout, so the first call has ended on the factory's side. "The
 * previous attempt" is any attempt of the same effect (its idempotency key, the outbox intent's
 * `effectKey`), including one on an earlier queue row, a Phase 1 row carried over (P2-F16), and an
 * effect the Phase 1 history requested in a row that has since finished (P2-F20).
 */
export type EffectAmbiguityMs = 120_000;

/**
 * One delivery attempt of an outbox row, which core (P2-01a) records in the transaction that
 * takes the row, before `deliver` runs, and passes to it. Attempt `n > 1` is a redelivery: every
 * earlier attempt may have run. The workflow's `effect_started` command for it is keyed
 * `effect-start:<row key>:<n>` (Phase 1 reused one key per row, so a redelivery recorded
 * nothing), and the decider records `effect.started` for each attempt, from `requested` or
 * `started`.
 */
export type EffectAttempt = {
  /** 1 for the row's first delivery. */
  n: number;
  /** The process that took it: core's incarnation id, new at every start. */
  incarnation: string;
  /** That process's wall clock when it took the row. Shown; never compared across processes. */
  at: number;
};

/**
 * The `ErrorInfo.code` of an `effect.failed` whose outcome a lookup couldn't settle. A current
 * effect with this outcome blocks the run (`blocked`, reason `outcome_unknown`, naming the effect)
 * instead of failing it; any other effect raises an Inbox item. A person's `retry` with `effect`
 * set (`RunActionRequest` in `api.ts`) re-requests it under the same idempotency key, so its
 * lookup finds the earlier result if it landed. The block and the retry are commands with their
 * own keys, so a restart neither loses nor repeats them (ADR-0018).
 */
export type OutcomeUnknown = "outcome_unknown";

// ─── Phase 2: workers in other processes (P2-00, P2-00b, P2-00c, ADR-0014) ───────────────────────

/**
 * Who holds what. Upstream credentials (the forge token, the model API key, MCP grants) stay with
 * the coordinator. A worker gets, per lease, a git session and a model-proxy token, and relays
 * the sandbox's git and model traffic to the coordinator (ADR-0014).
 *
 * Every grant lapses on the clock of the process that enforces it, so none outlives a coordinator
 * that has stopped: the git session's expiry is the lease's expiry plus one TTL, moved later on
 * every renewal (`GitProxy.extend`), within a hard cap; the model proxy and the broker check the
 * lease table on every use. The coordinator also revokes both when the lease is released,
 * reclaimed or canceled, within one heartbeat of its expiry, and at startup before its data plane
 * listens.
 *
 * Wire rule. Every `Result` that crosses a process boundary has a JSON value on success, never
 * `undefined` (JSON would drop it): `{ "ok": true, "value": { … } }`.
 */

/** A lease id: `<runId>:<stage id>:<attempt>:g<generation>e<lease epoch>`, so it names the fence. */
export type LeaseId = `${string}:${string}:${number}:g${number}e${number}`;

/** What a worker says about itself when it connects. */
export type WorkerHello = {
  /** This worker stages the lease's pinned thread inputs before starting its harness. */
  attachments?: true;
  commandControl?: true;
  reviewPreview?: true;
  epochSeen?: number;
  coordinatorKeySeen?: string;
  /** The worker protocol version it speaks. */
  protocol: 1;
  /** The `factory` version, for the node list. */
  version: string;
  /** Pools it offers to serve. The coordinator cuts this down to what its grant allows. */
  pools: string[];
  /** Sandbox provider types configured here, such as `docker` or `ssh`. */
  providers: string[];
  /** Harnesses it can run, such as `claude-code`, `codex`. */
  harnesses: string[];
  capacity: { agents: number };
  /**
   * Wave 3b: this worker's sandboxes can reach the coordinator's MCP gateway (through its relay).
   * The dispatcher gives an attempt whose profile names an MCP server only to a worker that says
   * so, or to the coordinator's own local worker. Absent means no.
   */
  mcp?: boolean;
};

export type WorkerWelcome = {
  coordinatorKey?: string;
  opening?: AuthorityTip;
  coordinator: NodeId;
  epoch: number;
  /** The pools this worker may serve: what it offered, cut down to its grant. */
  pools: string[];
  /**
   * The tags pools match against (`pool.worker_tags`), from the node's grant. A worker can't
   * declare its own: tags decide where sensitive work may run.
   */
  tags: string[];
  leaseTtlMs: number;
  heartbeatMs: number;
  /** The coordinator's clock when it answered (ms since the epoch), for a skew warning only. */
  serverTime: number;
};

export type WorkClaim = {
  /**
   * Chosen by the worker, unique per claim. The coordinator keeps each assignment it sent, in
   * memory, keyed by the authenticated worker and this id, until the lease's first renewal. A
   * claim retried by the same worker with the same id gets that assignment, after the coordinator
   * has checked that the lease is still live and held by that worker; another worker's claim with
   * the same id never does. After a coordinator restart the assignment's secrets are gone (only
   * their ids are stored), so a retried claim for it revokes its access, releases the lease and
   * answers `stale_fence` (`released`): the worker never started it, and the attempt is offered
   * again at once.
   */
  claimId: string;
  /** Agent slots free now. */
  free: number;
  /** Only these pools, a subset of the welcome's. Omitted: all of them. */
  pools?: string[];
  /** Long-poll: the longest the coordinator may hold the request when nothing is ready. */
  waitMs: number;
};

/** A lease as the worker holds it. The fence goes back with every renewal and report. */
export type LeaseGrant = {
  loopBranch?: LoopBranchIdentity;
  leaseId: LeaseId;
  fence: Fence;
  /** The coordinator's clock; informational. The worker times the lease on its own clocks. */
  expiresAt: number;
  ttlMs: number;
  /**
   * Milliseconds from the coordinator's final handover check to the earliest confirmed expiry of
   * the lease, git session, model token or data-plane grant, whichever are present (P2-F25). For
   * fresh and replayed assignments alike. The worker sets its first deadline from the confirming
   * claim's send time plus the smaller of `remainingMs` and `ttlMs`, less its margin (ADR-0014).
   */
  remainingMs: number;
  heartbeatMs: number;
};

/**
 * What an attempt may reach outside its sandbox, minted for this lease only. Secrets: the worker
 * holds them in memory and never writes or logs them.
 */
export type AttemptAccess = {
  /**
   * The git session the coordinator opened for the request's `pushRef` (or fetch only). The
   * worker routes it through its relay: `http://<relay>/git/<session id>/<secret>` for the
   * session's `http://<proxy>/<session id>/<secret>` (`DATA_PLANE` in `@agentrail/sync`). Its
   * `expiresAt` is the current one; renewals move it later.
   */
  git?: GitSession;
  /** The model proxy token for this lease, added by the worker's egress gateway. */
  model?: { token: string; expiresAt: number };
};

export type AttemptAssignment = {
  claimId: string;
  lease: LeaseGrant;
  /** Built by the coordinator, as the one-process scheduler builds it today, and kept by it. */
  request: AgentStageRequest;
  access: AttemptAccess;
};

export type LeaseRenewal = {
  leaseId: LeaseId;
  expiresAt: number;
  /**
   * The time this renewal gave: the lease's TTL, or less near the attempt's hard cap (P2-F28), or
   * less when the attempt holds a path reservation the context domain confirmed for less (P2-F77:
   * a lease never outlives its last confirmed reservation). At the cap, or past the reservation
   * with nothing confirmed since, the lease is over: a renewal is refused (`stale_fence`,
   * `expired`). Core enforces
   * the cap in the transaction that renews or confirms the fence (P2-F38). The worker's own
   * deadline uses the smaller of this and its TTL.
   */
  ttlMs: number;
  /**
   * Wave 4-0 (ADR-0020): the live guidance recorded for this lease's attempt
   * (`session.guidance_sent`) and not yet reported delivered, oldest first. Repeated on every
   * renewal until the worker reports it (`WorkerService.guidanceDelivered`), so a lost answer loses
   * nothing; the worker hands each id to the executor once. Absent or empty: none waiting.
   */
  guidance?: LiveGuidance[];
};

/**
 * An attempt's result as a worker reports it. Every blob the outcome names (transcript, resume
 * archive, content artifacts) is uploaded first, under the same lease. Before recording anything
 * the coordinator freezes the lease's git session (`GitProxy.freeze`), snapshots its push records,
 * and checks:
 *
 * - each named blob has an upload receipt under this lease's full fence, with the hash and size
 *   (a PUT of bytes it already held still writes one);
 * - a `git/change` artifact equals the one the coordinator builds itself: `repo`, `baseRef` and
 *   `baseSha` from the request it kept, `ref` = its `pushRef`, and `headSha` = the `newSha` of
 *   the frozen snapshot's last accepted push to that ref, or, when this session pushed nothing to
 *   it, the run's `AcceptedHead` for that ref (an attempt resumed on a head an earlier lease
 *   pushed). Any field that differs is `invalid_report`;
 * - the report validates and is within `SYNC_LIMITS.requestBytes`.
 *
 * The receipt is a digest of the worker's request as authenticated (`{ worker, fence, report }`,
 * canonical JSON), not of the command the coordinator builds from it, so a retry compares with
 * exactly what the worker sent the first time.
 */
export type AttemptReport = { outcome: AgentStageOutcome };

/**
 * The last head the coordinator accepted for one of a run's push refs, with where it came from.
 * Written in the transaction that records the snapshot it came from: the frozen snapshot of the
 * lease whose report was accepted, or of a live lease's session when the coordinator closed it
 * after a hand-back the log took (a release; a cancel's push stays evidence only, Wave 3d).
 * A push by a session whose lease had already ended never becomes one.
 */
export type AcceptedHead = {
  runId: string;
  ref: string;
  sha: string;
  /** The lease whose session pushed it, and that session. */
  leaseId: LeaseId;
  sessionId: string;
  /** The accepted push record, from that session's frozen snapshot. */
  push: GitPushRecord;
};

/**
 * The worker's fenced read of its own lease's push records (`WorkerService.pushes`): what the
 * agent stage's executor reads where Phase 1 called `GitProxy.pushes` (refused pushes, the push
 * confirmation). Only for a live lease held by the caller; never another lease's session.
 */
export type PushEvidence = {
  leaseId: LeaseId;
  sessionId: string;
  /**
   * At most 256 records (P2-F28): factory-net refuses every push past 256 and only counts them.
   * A longer list is cut, and ends with the coordinator's own marker, a refused record with reason
   * `record_limit`. A `git/change` checked against such evidence is `invalid_report`, and no head
   * is taken from it on close.
   */
  pushes: GitPushRecord[];
  /** The session no longer accepts pushes. */
  frozen: boolean;
};

/** The answer to a report. `duplicate`: an identical report under this lease landed before. */
export type ReportAccepted = { leaseId: LeaseId; duplicate: boolean };

export type ReleaseAccepted = { leaseId: LeaseId };

export type WorkerRefusal = {
  code: /** The lease isn't current. Stop the attempt; `reason` says why. */
    | "stale_epoch"
    | "epoch_conflict"
    | "stale_fence"
    /** This node is a replica; `coordinator` names where to go. */
    | "not_coordinator"
    /** The caller isn't a worker, or may not serve that pool. */
    | "not_allowed"
    /** The report names a blob with no upload receipt under this lease. */
    | "blob_missing"
    /** The report failed validation, or differs from the report already recorded. */
    | "invalid_report"
    /** Try again after `retryAfterMs`. */
    | "unavailable";
  message: string;
  /** For `stale_fence`. */
  reason?: "retired" | "superseded" | "expired" | "reclaimed" | "released" | "canceled";
  epoch?: number;
  coordinator?: NodeId;
  retryAfterMs?: number;
};

/**
 * The coordinator's side of the worker protocol, implemented by @agentrail/workflow (P2-02) and
 * carried over the wire by @agentrail/sync (`WORKER_ROUTES`). `worker` is always the node id the
 * transport authenticated, never one taken from a request body. Solo `factory up` calls the same
 * interface in-process, so there is one code path.
 *
 * - **At most once per lease.** `report` is keyed by the lease id, and its receipt holds the
 *   digest of the worker's request. An identical retry gets the first answer (`duplicate: true`),
 *   even after the lease has ended: the receipt is read before the fence (core, P2-01a). A
 *   different report under the same lease is `invalid_report`. A new report under a fence core
 *   refuses is `stale_fence`; if another lease was granted for the attempt meanwhile, the
 *   coordinator records `lease.conflict_detected` naming both leases, once (its key is
 *   `conflict:<stale lease id>:<current lease id>`).
 * - **Claims.** A retried claim is answered as `WorkClaim.claimId` says: only to the worker that
 *   made it, only while its lease is live, with the lease's remaining time.
 * - **Failure paths.** A grant that fails after the claim (the session or the token) revokes what
 *   it opened and releases the lease before answering `unavailable`. A lost assignment reply is
 *   recovered by retrying the claim with its `claimId`; otherwise the lease expires.
 */
export interface WorkerService {
  reviewClaim?(
    worker: NodeId,
    claim: WorkClaim,
    signal: AbortSignal,
  ): Promise<Result<ReviewAssignment | null, WorkerRefusal>>;
  controlPoll?(
    worker: NodeId,
    fence: Fence,
    after: number,
    waitMs: number,
    signal: AbortSignal,
  ): Promise<Result<ControlPoll, WorkerRefusal>>;
  controlReply?(
    worker: NodeId,
    fence: Fence,
    reply: ControlReply,
  ): Promise<Result<{ accepted: true }, WorkerRefusal>>;
  hello(worker: NodeId, hello: WorkerHello): Promise<Result<WorkerWelcome, WorkerRefusal>>;
  /** Long-polls for one attempt. `null`: nothing was ready within `waitMs`. */
  claim(
    worker: NodeId,
    claim: WorkClaim,
    signal: AbortSignal,
  ): Promise<Result<AttemptAssignment | null, WorkerRefusal>>;
  renew(worker: NodeId, fence: Fence): Promise<Result<LeaseRenewal, WorkerRefusal>>;
  /** The lease's push records, read through factory-net's management socket. Live leases only. */
  pushes(worker: NodeId, fence: Fence): Promise<Result<PushEvidence, WorkerRefusal>>;
  report(
    worker: NodeId,
    fence: Fence,
    report: AttemptReport,
  ): Promise<Result<ReportAccepted, WorkerRefusal>>;
  /** Hands the lease back unfinished (shutdown), so the attempt is offered again at once. */
  release(
    worker: NodeId,
    fence: Fence,
    reason: "shutdown",
  ): Promise<Result<ReleaseAccepted, WorkerRefusal>>;
  /**
   * Wave 4-0 (ADR-0020), optional until P2-40b and P2-41 build them. Each is for a live lease held
   * by `worker` only (otherwise `stale_fence`), and each is safe to retry.
   *
   * `previewOpened`: the attempt's preview port is published; the coordinator records
   * `preview.opened` once per `previewId` (`pv:<leaseId>:<port>`) and answers it.
   */
  previewOpened?(
    worker: NodeId,
    fence: Fence,
    preview: PreviewOpenedReport,
  ): Promise<Result<{ previewId: string }, WorkerRefusal>>;
  /** The preview stopped before its lease ended (the app died, the port couldn't be published). */
  previewClosed?(
    worker: NodeId,
    fence: Fence,
    closed: { previewId: string; detail?: string },
  ): Promise<Result<{ previewId: string }, WorkerRefusal>>;
  /**
   * Whether a person may open the lease's preview: the worker's preview gate asks once per viewer
   * and keeps the answer for at most 60 seconds, never past the lease.
   */
  previewViewer?(
    worker: NodeId,
    fence: Fence,
    request: PreviewViewerRequest,
  ): Promise<Result<PreviewViewer, WorkerRefusal>>;
  /**
   * The attempt's harness events, redacted by the executor, for people watching it live. Best
   * effort: the coordinator keeps the last 1,000 per lease in memory only, never in the log, and
   * may drop a batch when it is slow (`accepted` says how many it kept).
   */
  sessionEvents?(
    worker: NodeId,
    fence: Fence,
    events: HarnessEvent[],
  ): Promise<Result<{ accepted: number }, WorkerRefusal>>;
  /**
   * What became of each guidance the renewals carried; the coordinator records
   * `session.guidance_delivered` once per id (a retry changes nothing).
   */
  guidanceDelivered?(
    worker: NodeId,
    fence: Fence,
    delivered: GuidanceDelivery[],
  ): Promise<Result<{ recorded: number }, WorkerRefusal>>;
}

// ─── Wave 4-0: joining a running session and previews (ADR-0020) ────────────────────────────────

/** A person's guidance for a running attempt, as a renewal carries it to the worker. */
export type LiveGuidance = {
  /** The `session.guidance_sent` event's `guidanceId`. */
  id: string;
  /** What the person wrote, at most 4,000 characters. The agent gets it as their words. */
  message: string;
  /** Who sent it: one of the run's steerers, checked in the action's transaction. */
  from: Principal;
  /** A name to show the agent ("Priya Nair"), from the directory. */
  fromName?: string;
  /**
   * `interrupt`: stop the running turn, then continue the session with this. `next_turn`: give it
   * when the running turn ends.
   */
  mode: "interrupt" | "next_turn";
  /** When it was sent (RFC 3339). */
  at: string;
};

/** What the executor did with one guidance, reported by the worker. */
export type GuidanceDelivery = {
  id: string;
  /**
   * `interrupted`: the running turn was stopped and a new turn started with it. `next_turn`: the
   * next turn started with it. `injected`: it went into the running turn (a driver with
   * `supportsSteering`; none in Phase 2). `unsupported`: the harness can't continue the session.
   * The coordinator itself records `not_delivered` for guidance still waiting when the lease ends.
   */
  outcome: "interrupted" | "next_turn" | "injected" | "unsupported";
};

/**
 * The attempt's live session, from the worker runner to the executor (`AgentStageHooks.session`).
 * The executor never talks to the coordinator itself.
 */
export interface LiveSession {
  /**
   * Calls `listener` with each guidance for this attempt, once per id, in the order sent. Returns
   * a function that stops the calls. The executor applies it at the next safe point: interrupting
   * the running turn for `interrupt` (every Phase 2 driver interrupts by signal), or after it, then
   * a new turn on the same session whose input is the guidance. A guidance turn counts against the
   * attempt's limits like any turn.
   */
  onGuidance(listener: (guidance: LiveGuidance) => void): () => void;
  /** Reports what became of a guidance. The runner forwards it (`guidanceDelivered`). */
  delivered(delivery: GuidanceDelivery): void;
  /**
   * Publishes the sandbox's preview port (`RunnerSpec.preview`) once it answers: `target` is what
   * `Sandbox.expose(port)` returned on the worker host (`http://127.0.0.1:<p>` or `unix:<path>`).
   * The runner puts its preview gate in front, publishes it on the tailnet (solo: on loopback),
   * reports `previewOpened`, and unpublishes it when the attempt ends. Absent when this worker
   * can't serve previews (team mode without a tailnet, an HTTPS worker): the executor notes it.
   */
  preview?(port: number, target: URL): Promise<Result<{ url: string }>>;
}

/** The worker's report of a published preview. */
export type PreviewOpenedReport = {
  /** The port inside the sandbox. */
  port: number;
  /** Where people open it: the worker's tailnet name and preview port, or 127.0.0.1 in solo mode. */
  url: string;
};

/** The worker's preview gate asking whether one person may open the lease's preview. */
export type PreviewViewerRequest = {
  previewId: string;
  /**
   * Who WhoIs says is calling, on the worker's own factory-net (`Factory-Net-Remote-Addr` comes
   * only from factory-net: the gate listens on a private socket). A tagged node never gets here:
   * the gate refuses it first.
   */
  identity: Identity;
};

/**
 * The coordinator's answer: allowed when the identity resolves (`DirectoryView.resolve`) to a
 * principal that may `read` the run and the preview is still open under the live lease.
 */
export type PreviewViewer =
  | { allowed: true; principal: Principal }
  | { allowed: false; reason: string };

// ─── Phase 2: people (P2-00, P2-00b, P2-00c, ADR-0015) ───────────────────────────────────────────

/**
 * The read side of the coordinator's directory: who an identity is, what roles they hold, who a
 * reference names, and whether two principals may be one person. Implemented by
 * @agentrail/directory (P2-03) over the directory's events, and for solo mode over the owner
 * alone. Pure over one snapshot of the directory's projection, which keeps every binding ever
 * made. The run decider reads it from the same transaction as the command it decides (ADR-0015).
 *
 * Principal ids (ADR-0015). A directory user is `user:<id>`, where the id always contains `.` or
 * `_` (`alice.chen`), so it can never be a GitHub login. An identity the directory doesn't bind
 * is `user:<login>` for GitHub (Phase 1's form) and `user:<kind>/<id>` otherwise
 * (`user:slack/T0ACME42/U0BOB`). Identity principals never hold roles, bound or not: resolve
 * them first.
 *
 * Present and past. Positive authority (roles, owning a run) comes only from bindings as they
 * are now. Past bindings only ever add exclusions (`samePerson`).
 */
export interface DirectoryView {
  readonly mode: "solo" | "team";
  /**
   * The principal an identity names now: the user it is bound to now, else its identity
   * principal. A GitHub identity matches a binding by its numeric `id` when both carry one, else by
   * login, and then only when exactly one user has that login. A privileged user (admin,
   * maintainer or approver) is reached only when both the binding and the incoming identity carry
   * the stable subject: a GitHub numeric `id`, a tailnet user `id`, a Slack team and user, a
   * Linear organization and user. The directory refuses a privileged binding without one
   * (`unstable_identity`). Login-only bindings of other users still count for exclusions.
   */
  resolve(identity: Identity): Principal;
  /**
   * Every principal that has named the same person, ever: the principal itself; for an identity
   * principal, each user it was bound to at any time; for a user, each identity principal bound
   * to them at any time. Unbinding never removes an alias. For exclusions only: aliases never
   * grant anything.
   */
  aliases(principal: Principal): Principal[];
  /**
   * Whether two principals may be one person: their aliases meet. An exclusion check only:
   * separation of duties excludes on it, so a rebinding can only add exclusions, never remove
   * one, and it never grants anything. In solo mode it is Phase 1's account comparison (a user
   * and a bot with one login are one account).
   */
  samePerson(a: Principal, b: Principal): boolean;
  user(id: string): User | undefined;
  /** Roles with implications expanded. Identity principals, deactivated and unknown users: none. */
  roles(principal: Principal): Role[];
  /**
   * The active users a reference names: `user:x` itself, `team:x` and `group:x` members,
   * `role:x` holders (implications expanded). Undefined: the reference names nothing known. In
   * solo mode every `role:` reference is undefined, as in Phase 1, so the policy's fallback
   * applies.
   */
  expand(ref: PrincipalRef): Principal[] | undefined;
  /**
   * Whether `principal` may take `action` (ADR-0015's table). `runs.act_own` needs the requester
   * role, and `principal` must be exactly the requester recorded on the run (the immutable
   * principal on `work_item.created`): never through an alias, so a Slack identity moved from
   * Priya to Dev gives Dev nothing on Priya's runs. In solo mode the owner may do everything, and
   * so may every principal for `approvals.decide` (eligibility is left to the policy, as in
   * Phase 1).
   */
  can(principal: Principal, action: AccessAction, run?: { requester: Principal }): boolean;
  /**
   * Team mode: the principal a proof names now. An owner socket or session is the directory's
   * owner; an identity is `resolve(identity)`. Solo views may omit it.
   */
  authenticatedPrincipal?(proof: DirectoryAuthentication): Principal;
  /**
   * Team mode: `can`, after checking that `proof` still names `actor`. Call it on the projection
   * read in the action's own transaction, with the proof from the authenticated edge, so a
   * binding or role that changed since authentication counts. Solo views may omit it.
   */
  canActAs?(
    proof: DirectoryAuthentication,
    actor: Principal,
    action: AccessAction,
    run?: { requester: Principal },
  ): boolean;
  /** The groups owning a repository ("owner/name"), by their `repos` globs. */
  owners(repo: string): Group[];
}

// ─── Phase 2: spend windows (P2-00, P2-00b, P2-08) ───────────────────────────────────────────────

/**
 * One increment of spend, from one usage record, for budget windows. Windows sum deltas, never
 * cumulative totals, so a run that crosses midnight counts in each day what it spent in it.
 */
export type SpendDelta = {
  /** The usage record's id (the event that recorded it), so one spend is counted once. */
  id: string;
  runId: string;
  workflow: string;
  repo?: string;
  /** The groups owning `repo` when the spend was recorded; a later regrouping doesn't move it. */
  groups: string[];
  /** This increment, in USD. */
  usd: number;
  /** When it was spent (ms since the epoch), which decides its UTC day and month. */
  at: number;
};

/**
 * What a run that hasn't finished holds against the windows: its admitted estimate, less what it
 * has spent since. It holds `max(usd - spentUsd, 0)` in every window that contains `now`, and
 * nothing once the run ends.
 */
export type BudgetReservation = {
  runId: string;
  workflow: string;
  repo?: string;
  groups: string[];
  /** Reserved at admission. */
  usd: number;
  /** Spent by the run since its admission (the sum of its deltas). */
  spentUsd: number;
  /** When it was admitted. */
  at: number;
};

export type BudgetScope =
  | { kind: "workflow"; name: string }
  | { kind: "group"; id: string }
  /** The repository's factory.yaml `budgets.daily` / `budgets.monthly`. */
  | { kind: "factory" }
  /**
   * Wave 4-0 (ADR-0019): the team policy's `budgets`, over every run on the coordinator, checked
   * last. The same shape as the schema's `SpendScope`.
   */
  | { kind: "team" };

/**
 * Admission is pure. The engine makes it atomic (P2-40): it decides it inside the transaction
 * that starts the run, over spend and reservations read in that transaction, and records the
 * reservation there, so two runs starting at once can't both pass one remaining limit.
 */
export type BudgetAdmissionInput = {
  workflow: string;
  repo?: string;
  /** The run's repository's factory.yaml budgets. */
  factory?: Budgets;
  /** The groups owning the repository (`DirectoryView.owners`), with their budgets. */
  groups: Group[];
  /**
   * Wave 4-0 (ADR-0019): the pinned team policy's team-wide budget, checked after the factory
   * scope as `{ kind: "team" }` over every delta and reservation. Absent: no team scope.
   */
  team?: TeamBudgets;
  /**
   * Wave 4-0: scopes an over-budget retry admitted the run past, each for one window only. Their
   * limit isn't checked for that window; the run still reserves against it.
   */
  overridden?: { scope: BudgetScope; window: "daily" | "monthly" }[];
  /** Spend deltas in the windows that contain `now`: at least this UTC month's. */
  spend: SpendDelta[];
  /** The reservations of every run that hasn't finished. */
  reservations: BudgetReservation[];
  /** The run's expected cost (the estimate's `expected`), reserved if it is admitted. */
  expectedUsd?: number;
  now: number;
};

export type BudgetAdmission =
  | {
      ok: true;
      /** What to record for the run: `expectedUsd` (0 without one), against these scopes. */
      reservation: { usd: number; scopes: BudgetScope[] };
    }
  | {
      ok: false;
      /** The first window, in the order workflow, group, factory, that the run would exceed. */
      scope: BudgetScope;
      window: "daily" | "monthly";
      limitUsd: number;
      /** Deltas in the window. */
      spentUsd: number;
      /** What open reservations hold in the window. */
      reservedUsd: number;
    };

// ─── Phase 2: fanout integration (P2-37) ─────────────────────────────────────────────────────────

/**
 * Additive (P2-37, the lead reviews it). A partitioned `fanout` ends with `integrate`: the
 * partitions' branches are merged with git, never by an agent editing a shared tree (architecture
 * plan §5.8), and the gates run again on the merged result. The engine asks a `BranchIntegrator`
 * through the outbox, so a restart neither loses nor repeats the request's outcome: the request is
 * delivered at least once, and an integrator must answer the same request (`integrationId`) with
 * the same merge.
 *
 * The integrator holds what the merge needs (a clone, the git proxy's session for `targetRef`);
 * nothing of it reaches a sandbox. It merges `branches` in order onto `baseSha` and pushes the
 * result to `targetRef`, or reports the paths that conflict without pushing anything.
 */
export type IntegrationRequest = {
  runId: string;
  /** The fanout stage's own instance (no `branch`). */
  stage: StageInstance;
  /** Unique per request; a repeat of the same id must give the same answer. */
  integrationId: string;
  /** "owner/name". */
  repo: string;
  baseRef: string;
  baseSha: string;
  /** The partitions' changes, in partition order. Every one is on `baseSha`. */
  branches: {
    /** `b<n>`. */
    branch: string;
    /** The partition's id. */
    partition: Identifier;
    change: ProducedArtifact & { git: GitChange };
  }[];
  /** Where the merge is pushed: `refs/heads/factory/<runId>/<fanout stage id>`. */
  targetRef: string;
  /** The output name the merged change is recorded under (the partitions' `git/change`). */
  output: Identifier;
};

export type IntegrationResult =
  /** The merge, pushed to `targetRef`: a `git/change` on `baseSha`, hashed as `GitChange` says. */
  | { outcome: "merged"; change: ProducedArtifact & { git: GitChange } }
  /** The branches conflict; nothing was pushed. Paths relative to the repository root. */
  | { outcome: "conflict"; conflictPaths: string[] };

export interface BranchIntegrator {
  /**
   * Never rejects: a throw is recorded as a failure that may be retried. `{ ok: false }` with
   * `retryable` (a clone or the git proxy unreachable) is tried again; otherwise the run blocks.
   */
  integrate(
    request: IntegrationRequest,
    signal: AbortSignal,
  ): Promise<Result<IntegrationResult, ErrorInfo & { retryable?: boolean }>>;
}

// ─── Wave 4-0: team policy and the budget book (ADR-0019) ───────────────────────────────────────

/**
 * The team policy as the coordinator holds it now: the head of the `team_policy` stream
 * (`team_policy.set`), from @agentrail/directory's policy domain (P2-47). Version 0, with no
 * `digest` or `policy`, before the first set and always in solo mode. Compile reads it to apply
 * the floors and pins `{ version, digest }` into the `RunConfig`; the transaction that starts a run
 * reads it again and refuses the start (`stale_policy`) when its digest is no longer the one the
 * run was compiled under, so the coordinator compiles again and resubmits under the same key.
 */
export type TeamPolicyView = {
  version: number;
  digest?: Sha256;
  policy?: TeamPolicy;
};

/**
 * The spend the coordinator has recorded and the reservations open now, read in the transaction
 * that admits a run (P2-40a), so admission sees every reservation committed before it: write
 * transactions are serial on the coordinator (one commit each, chained). Built by the engine from
 * the run domain's usage records and `budget.reserved` / `budget.released`.
 */
export interface BudgetBook {
  /** Spend deltas with `at` in `[start, end)`, each id once. */
  spend(window: { start: number; end: number }): SpendDelta[];
  /** Every reservation not yet released, with its `spentUsd` so far. */
  reservations(): BudgetReservation[];
}

// ─── Wave 4-0: resolving a task profile at the coordinator (ADR-0019 §7) ────────────────────────

/**
 * What the dispatcher asks for when it builds an agent attempt's request: the profile the decider
 * chose for the stage (recorded on `stage.started` as `profile` and `profileBy`), resolved for the
 * attempt's harness. Built from the request the coordinator keeps, never from a worker.
 */
export type ProfileResolutionInput = {
  runId: string;
  stage: StageInstance;
  profile: { name: string; spec: TaskProfileSpec };
  /** The harness the skills are rendered for. */
  harness: string;
  /**
   * The text an extra-skill search may use (the work item's title), when the profile's
   * `extra_skills.search` is on. Nothing else of the work item reaches a resource backend.
   */
  query?: string;
};

/** One file of a resolved bundle or skill, as the archive carries it. */
export type ProfileArchiveFile = {
  /** Relative to the bundle's or skill's directory; never absolute, never `..`. */
  path: string;
  contentBase64: string;
  executable?: boolean;
};

/**
 * The bytes of a resolved profile, stored as one blob (`application/json`, canonical JSON) that
 * the attempt's lease may read. Every digest was checked by the resolver before it was written
 * (`lock_mismatch` otherwise), and the archive's own hash is its blob hash.
 */
export type ProfileArchive = {
  format: 1;
  profile: string;
  bundle?: {
    agent: string;
    version: string;
    digest: string;
    files: ProfileArchiveFile[];
    prompts: { path: string; text: string }[];
  };
  /** In render order: the bundle's skills, then extra text skills from search. */
  skills: {
    id: string;
    name: string;
    version: string;
    digest: string;
    extra: boolean;
    files: ProfileArchiveFile[];
  }[];
};

/** `AgentStageRequest.resources`: what the archive holds, without its bytes. */
export type ResolvedProfileRef = {
  profile: string;
  /** The pinned bundle as resolved; its digest is the profile's `resources.arr.digest`. */
  bundle?: { agent: string; version: string; digest: string };
  skills: { id: string; name: string; version: string; digest: string; extra: boolean }[];
  /**
   * MCP servers the bundle names, as the deployment's credential-free gateway URLs (the
   * profile's `mcp` grants still decide which tools the gateway lists).
   */
  mcp: { server: string; url: string }[];
  /** The `ProfileArchive` blob. The executor checks that the bytes it reads hash to this. */
  archive: Sha256;
};

/**
 * Why a profile didn't resolve, with @agentrail/resources' codes. `lock_mismatch`,
 * `resource_not_found`, `resource_invalid` and `policy_denied` end the attempt before any sandbox
 * starts, as a failure that isn't retried; `resource_unavailable` is retried like any
 * infrastructure failure.
 */
export type ProfileResolutionError = ErrorInfo & {
  code:
    | "lock_mismatch"
    | "resource_not_found"
    | "resource_invalid"
    | "policy_denied"
    | "resource_unavailable";
  retryable: boolean;
};

/**
 * Resolves a profile at the coordinator (P2-46, over P2-36's `ResourceResolver` with the
 * deployment's `mcpGateway`), stores its `ProfileArchive`, and answers its reference. The same
 * input gives the same archive: the dispatcher may call it again when it builds the request again.
 */
export interface ProfileResolution {
  resolve(
    input: ProfileResolutionInput,
    signal: AbortSignal,
  ): Promise<Result<ResolvedProfileRef, ProfileResolutionError>>;
}

// ─── Wave 4-0: path reservations at attempt start (P2-40b) ──────────────────────────────────────

/** Another holder's live reservation in the way: which of its globs meet which of ours. */
export type PathReservationConflict = {
  reservationId: string;
  holder: ContextReservationHolder;
  expiresAt: string;
  paths: { mine: string; theirs: string }[];
};

export type PathReservationRefusal =
  /** Another holder's live reservation overlaps: the run blocks as `conflict`, naming the paths. */
  | { code: "conflict"; message: string; conflicts: PathReservationConflict[] }
  /** The context service couldn't be reached: try again, as for any infrastructure failure. */
  | { code: "unavailable"; message: string };

/**
 * The context domain's path reservations (P2-28), as the dispatcher takes them for an attempt that
 * declares paths (in Phase 2, a partitioned fanout's branch: its partition's `paths`). Wired by the
 * CLI over the context service; the context domain decides each reservation atomically, so two
 * attempts can't both take overlapping paths. The holder is `{ kind: "run", runId, branch? }`, the
 * key is the lease's, and the reservation lives as long as the lease: renewed with it, released
 * when it ends.
 *
 * A `conflict` blocks the run as `conflict`, with `blocked.paths` (our globs that overlap) and
 * `blocked.conflictsWith` when the other holder is a run. The engine tries again when the other
 * reservation's `expiresAt` passes, or on a person's retry.
 */
export interface PathReservations {
  reserve(
    request: {
      key: string;
      repository: string;
      paths: readonly string[];
      holder: ContextReservationHolder;
      loopBranch?: LoopBranchIdentity;
      ttlMs: number;
      purpose?: string;
    },
    signal: AbortSignal,
  ): Promise<Result<{ reservationId: string; expiresAt: string }, PathReservationRefusal>>;
  heartbeat(
    lease: { reservationId: string; repository: string; holder: ContextReservationHolder },
    signal: AbortSignal,
  ): Promise<Result<{ expiresAt: string }, PathReservationRefusal>>;
  release(
    lease: {
      reservationId: string;
      repository: string;
      holder: ContextReservationHolder;
      reason?: string;
    },
    signal: AbortSignal,
  ): Promise<Result<{ released: boolean }, PathReservationRefusal>>;
}

// ─── Wave 4-0: spawn (P2-40b) ───────────────────────────────────────────────────────────────────

/**
 * The most children one spawn stage may create (`SpawnStage.max_children` is at most this, and 10
 * when unset), and the deepest a spawn lineage may go: a run whose parent chain is already this
 * long can't spawn. Compile also refuses workflows that spawn each other in a cycle.
 */
export type SpawnLimits = { maxChildren: 50; defaultChildren: 10; maxDepth: 3 };

/**
 * How a spawned child's `WorkItemRequest` names where it came from (`WorkItemRequest.spawn`). Set
 * only by the engine, never by intake or the API. The child's work item records `parent`; its
 * `run.created` records `parentRunId` and `riskFloor`; its requester is the parent's requester and
 * its initiator the parent's initiator, so separation of duties treats it as the parent's work.
 * A child whose `dependsOn` haven't all merged (`change.resolved` with `merged`, not merely closed)
 * waits blocked as `waiting_on_dependency`, naming the first one not merged; a dependency closed
 * without merging leaves it blocked for a person to cancel or retry.
 */
export type SpawnOrigin = {
  inputs?: HandoffBinding[];
  parentRunId: string;
  parentWorkItemId: string;
  stage: StageInstance;
  /** The task's id in the `factory/tasks` list; absent for a stage without `from`. */
  task?: Identifier;
  /** The parent's risk tier when the stage ran: the child is classified at least this high. */
  riskFloor?: RiskTier;
  /** The sibling children's work item ids whose change must merge first. */
  dependsOn: string[];
  /** The parent's spawn depth plus one (a run started by intake is depth 0). */
  depth: number;
};

/** ADR-0022. A review has its own fetch-only lease. */
export type ReviewTarget = { artifactHash: string; headSha: string };
export type StartReview = ReviewTarget & { key: string };
export type ReviewLink = ReviewTarget & { reviewId: string };
export type ReviewView = ReviewLink & {
  stage: StageInstance;
  requestedBy: Principal;
  state: "queued" | "starting" | "open" | "closed" | "failed";
  expiresAt: number;
  previewId?: string;
  url?: string;
  reason?: string;
};
export type ReviewRunner = RunnerSpec & {
  preview: NonNullable<RunnerSpec["preview"]> & { command: string; db_branch?: { hook: string } };
};
export type ReviewAssignment = {
  claimId: string;
  reviewId: string;
  runId: string;
  stage: StageInstance;
  lease: LeaseGrant;
  target: ReviewTarget;
  repo: string;
  runner: ReviewRunner;
  fetch: GitSession;
};
export interface ReviewDatabase {
  ensure(input: {
    reviewId: string;
    headSha: string;
    expiresAt: number;
  }): Promise<{ branchId: string; binding: Uint8Array }>;
  drop(input: { reviewId: string }): Promise<void>;
}
export type Take = { leaseId: string; key: string };
export type ControlRef = { leaseId: string; controlId: string };
export type ControlView = ControlRef & {
  holder: Principal;
  state: "pausing" | "held" | "closing";
  expiresAt: number;
  maxExpiresAt: number;
};
export type ControlCommand = ControlRef & { key: string; command: string };
export type EndControl = ControlRef & { key: string; disposition: "resume" | "submit" };
export type ControlDirective = ControlRef &
  (
    | { op: "pause" | "quiesce" | "resume" | "submit" }
    | { op: "exec"; seq: number; command: string }
  );
export type ControlReply = ControlRef &
  (
    | { op: "paused" | "quiesced" | "failed" }
    | { op: "output"; seq: number; chunk: number; text: string }
    | { op: "done"; seq: number; exitCode: number }
  );
export type ControlPoll = {
  cursor: number;
  directive: ControlDirective | null;
  expiresAt?: number;
  maxExpiresAt?: number;
};

// ─── Phase 5 Wave 3: Neutral Orchestrator port (P5-P2, ADR-0027) ───────────────────────────────

export type OrchestratorBackend = "local" | "temporal";

export type OrchestratorTimerKind = "approval" | "lease" | "budget" | "sleep";

export type OrchestratorSignalKind = "approval" | "timer" | "action" | "effect_receipt" | "cancel";

export type OrchestratorErrorCode =
  | "already_started"
  | "backend_pin_mismatch"
  | "version_pin_mismatch"
  | "placement_mismatch"
  | "not_found"
  | "stale_epoch"
  | "already_terminal"
  | "timer_not_found"
  | "activity_failed"
  | "backend_unavailable";

export interface OrchestratorError {
  readonly code: OrchestratorErrorCode;
  readonly message: string;
}

/** Pinned for the life of a run: backend, workflow version, cell and scope cannot drift. */
export interface OrchestratorRunPin {
  readonly executionId: string;
  readonly tenantId: string;
  readonly teamId: string;
  readonly cellId: string;
  readonly runId: string;
  readonly backend: OrchestratorBackend;
  readonly workflowVersion: string;
}

export interface OrchestratorStartRequest {
  readonly tenantId: string;
  readonly teamId: string;
  readonly cellId: string;
  readonly runId: string;
  readonly workflowVersion: string;
  readonly coordinatorEpoch: number;
  readonly commandId: string;
  readonly input?: Record<string, unknown>;
}

export interface OrchestratorHandle {
  readonly pin: OrchestratorRunPin;
  readonly commandId: string;
  readonly startedAt: string;
  readonly duplicate: boolean;
}

export interface OrchestratorSignalInput {
  readonly executionId: string;
  readonly commandId: string;
  readonly kind: OrchestratorSignalKind;
  readonly coordinatorEpoch: number;
  readonly payload?: Record<string, unknown>;
}

export interface OrchestratorSignal {
  readonly executionId: string;
  readonly commandId: string;
  readonly kind: OrchestratorSignalKind;
  readonly seq: number;
  readonly coordinatorEpoch: number;
  readonly receivedAt: string;
  readonly payload: Record<string, unknown>;
}

export interface OrchestratorSignalReceipt {
  readonly signal: OrchestratorSignal;
  readonly duplicate: boolean;
}

export interface OrchestratorSignalFilter {
  readonly kind?: OrchestratorSignalKind;
  readonly afterSeq?: number;
  readonly commandId?: string;
}

/** Coordinator timer table owns all deadlines (approval, lease, budget, sleep) on every backend. */
export interface OrchestratorSleepRequest {
  readonly executionId: string;
  readonly timerId: string;
  readonly kind: OrchestratorTimerKind;
  readonly dueAtMs: number;
  readonly coordinatorEpoch: number;
}

export interface OrchestratorTimerRecord {
  readonly executionId: string;
  readonly timerId: string;
  readonly kind: OrchestratorTimerKind;
  readonly dueAtMs: number;
  readonly coordinatorEpoch: number;
  readonly status: "pending" | "fired" | "canceled";
  readonly firedAt?: string;
  readonly signalCommandId?: string;
}

export interface OrchestratorSleepReceipt {
  readonly timer: OrchestratorTimerRecord;
  readonly duplicate: boolean;
}

export interface CoordinatorTimerFire {
  readonly executionId: string;
  readonly timerId: string;
  readonly coordinatorEpoch: number;
  readonly firedAtMs?: number;
}

export interface OrchestratorActivityRequest<T = unknown> {
  readonly executionId: string;
  readonly activityId: string;
  readonly idempotencyKey: string;
  readonly coordinatorEpoch: number;
  readonly maxAttempts?: number;
  readonly execute: (context: {
    readonly executionId: string;
    readonly activityId: string;
    readonly idempotencyKey: string;
    readonly attempt: number;
    readonly coordinatorEpoch: number;
  }) => Promise<T>;
}

export interface OrchestratorActivityReceipt<T = unknown> {
  readonly executionId: string;
  readonly activityId: string;
  readonly idempotencyKey: string;
  readonly coordinatorEpoch: number;
  readonly attempts: number;
  readonly replayed: boolean;
  readonly result: T;
  readonly committedAt: string;
}

export type OrchestratorHistoryEntry =
  | {
      readonly seq: number;
      readonly type: "started";
      readonly commandId: string;
      readonly workflowVersion: string;
      readonly coordinatorEpoch: number;
    }
  | {
      readonly seq: number;
      readonly type: "signal";
      readonly commandId: string;
      readonly kind: OrchestratorSignalKind;
      readonly coordinatorEpoch: number;
      readonly payload: Record<string, unknown>;
    }
  | {
      readonly seq: number;
      readonly type: "timer_registered";
      readonly timerId: string;
      readonly kind: OrchestratorTimerKind;
      readonly dueAtMs: number;
      readonly coordinatorEpoch: number;
    }
  | {
      readonly seq: number;
      readonly type: "timer_fired";
      readonly timerId: string;
      readonly kind: OrchestratorTimerKind;
      readonly commandId: string;
      readonly coordinatorEpoch: number;
    }
  | {
      readonly seq: number;
      readonly type: "activity_committed";
      readonly activityId: string;
      readonly idempotencyKey: string;
      readonly coordinatorEpoch: number;
      readonly result: unknown;
    }
  | {
      readonly seq: number;
      readonly type: "completed";
      readonly commandId: string;
      readonly outcome: "succeeded" | "failed" | "canceled";
      readonly coordinatorEpoch: number;
      readonly detail?: Record<string, unknown>;
    };

export interface OrchestratorRunSnapshot {
  readonly pin: OrchestratorRunPin;
  readonly status: "running" | "succeeded" | "failed" | "canceled";
  readonly lastEpoch: number;
  readonly signals: readonly OrchestratorSignal[];
  readonly timers: readonly OrchestratorTimerRecord[];
  readonly receipts: readonly {
    readonly activityId: string;
    readonly idempotencyKey: string;
    readonly coordinatorEpoch: number;
    readonly result: unknown;
  }[];
  readonly history: readonly OrchestratorHistoryEntry[];
  readonly finalDecision?: {
    readonly outcome: "succeeded" | "failed" | "canceled";
    readonly commandId: string;
    readonly detail?: Record<string, unknown>;
  };
}

export interface OrchestratorCompleteRequest {
  readonly executionId: string;
  readonly commandId: string;
  readonly outcome: "succeeded" | "failed" | "canceled";
  readonly coordinatorEpoch: number;
  readonly detail?: Record<string, unknown>;
}

/** Smallest neutral workflow orchestration port over local interpreter and Temporal (ADR-0027). */
export interface Orchestrator {
  readonly backend: OrchestratorBackend;
  start(request: OrchestratorStartRequest): Promise<Result<OrchestratorHandle, OrchestratorError>>;
  deliverSignal(
    signal: OrchestratorSignalInput,
  ): Promise<Result<OrchestratorSignalReceipt, OrchestratorError>>;
  awaitSignal(
    executionId: string,
    filter?: OrchestratorSignalFilter,
  ): Promise<Result<OrchestratorSignal, OrchestratorError>>;
  sleep(
    request: OrchestratorSleepRequest,
  ): Promise<Result<OrchestratorSleepReceipt, OrchestratorError>>;
  fireTimer(
    timer: CoordinatorTimerFire,
  ): Promise<Result<OrchestratorSignalReceipt, OrchestratorError>>;
  retry<T>(
    request: OrchestratorActivityRequest<T>,
  ): Promise<Result<OrchestratorActivityReceipt<T>, OrchestratorError>>;
  complete(
    request: OrchestratorCompleteRequest,
  ): Promise<Result<OrchestratorRunSnapshot, OrchestratorError>>;
  pin(executionId: string): Promise<OrchestratorRunPin | undefined>;
  inspect(executionId: string): Promise<OrchestratorRunSnapshot | undefined>;
  history(executionId: string): Promise<readonly OrchestratorHistoryEntry[]>;
}
