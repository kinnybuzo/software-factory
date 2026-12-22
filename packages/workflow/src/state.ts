import { fencedHumanFallback, type LoopCompletedPayload } from "@agentrail/contracts";
import { DEFAULT_OBSERVED_FORGE, effectForge, isForgeEffect } from "./forge-effects.ts";
import { iterationPath } from "./loop.ts";
import { type ActiveLoop, foldLoop } from "./loop-state.ts";
import { foldWait, type WaitJournal } from "./wait.ts";
/**
 * The run projection: one row per run stream, folded from the run's catalog events and nothing
 * else, so `replay` rebuilds it exactly. The run domain decides against it, and decides *through*
 * it: each fact a decision emits is folded into a working copy before the next one is chosen
 * (decide.ts), so a decision and its replay can't disagree.
 *
 * The fold needs no workflow configuration. What it can't know (stage order, `when`, gate specs)
 * the decider reads from the run's pinned `RunConfig`.
 */

import type {
  ApprovalAutoApprovedPayload,
  ApprovalDecidedPayload,
  ApprovalRequestedPayload,
  ArtifactManifest,
  Binding,
  BudgetBlock,
  Decision,
  EffectRequestedPayload,
  EventEnvelope,
  FactoryEvent,
  GitPointer,
  HandoffBinding,
  Limits,
  Principal,
  RiskTier,
  RunStatus,
  StageInstance,
  StageKind,
  TimerPurpose,
  Usage,
  WorkItem,
} from "@agentrail/contracts";
import type { CompiledWorkflow } from "./compile.ts";
import {
  type RestrictedArtifact,
  restrictedArtifactReplay,
  validRestrictedArtifact,
} from "./decide/artifacts.ts";
import { type ControlHold, foldControl } from "./decide/control.ts";
import { foldReview, type ReviewRecord } from "./decide/review-previews.ts";
import { type BlackboardNote, parseIntegrateTimer } from "./fanout.ts";
import { CHECKING_CONNECTIONS, parsePreflightTimer } from "./preflight.ts";
import { parseConflictTimer } from "./reservations.ts";
import { parseSpawnTimer } from "./spawn.ts";

export { type Assignment, assignSeats, type QuorumGroupState } from "./decide/quorum.ts";

export const TERMINAL: ReadonlySet<RunStatus> = new Set([
  "succeeded",
  "no_op",
  "rejected",
  "failed",
  "expired",
  "canceled",
  "rolled_back",
]);

/**
 * The artifact type that held a harness session to resume (`ResumeBundle` JSON, by hash), before
 * `stage.completed` and `run.input_requested` carried it as `resume`. Still read, for old logs.
 */
export const RESUME_TYPE = "harness/resume";

/** The artifact type of an agent attempt's transcript (harness events as JSON lines). */
export const TRANSCRIPT_TYPE = "harness/transcript";

/** A line comment on the artifact an approval binds to (plan review). */
export type LineComment = { text: string; line?: number; quote?: string };

/** What an agent is shown for a decision: the comment, then each line comment. */
export function feedbackText(
  comment: string | undefined,
  comments: readonly LineComment[] = [],
  channel?: ApprovalDecidedPayload["channel"],
) {
  const lines = comments.map((c) => {
    if (channel === "github_review" && c.quote?.startsWith("File: "))
      return `${c.quote.slice(6)}${c.line === undefined ? "" : `:${c.line}`} — ${c.text}`;
    const at = c.line === undefined ? "" : `Line ${c.line}`;
    const quote = c.quote === undefined ? "" : ` ("${c.quote}")`;
    return at === "" && quote === "" ? c.text : `${at}${quote}: ${c.text}`.trimStart();
  });
  return [comment?.trim(), ...lines].filter((x): x is string => !!x).join("\n");
}

/** A review response is a conditional output of the agent that produced the reviewed change. */
export const REVIEW_RESPONSE = { name: "review_response", type: "text/review_response" } as const;
export const REVIEW_RESPONSE_BYTES = 48 * 1024;

export type Feedback = {
  cause: "gate_failed" | "changes_requested" | "guidance";
  text?: string;
  hash?: string;
};

export type ArtifactRecord = {
  sensitivity?: "normal" | "restricted";
  name: string;
  type: string;
  hash: string;
  mediaType?: string;
  sizeBytes: number;
  stage: StageInstance;
  git?: GitPointer;
  supersedes?: string;
  recordedAt: string;
};

export type GateRecord = {
  result: "pass" | "fail" | "inconclusive" | "error" | "waived";
  enforcement: string;
  kind: string;
  fingerprint?: string;
  previous?: "fail" | "error" | "inconclusive";
  /** On a fanout branch's pass only (P2-37): what the gate measured, for selection. */
  metrics?: Record<string, number>;
  /** On a fanout branch's pass only: an `llm_judge` gate's confidence. */
  confidence?: number;
};

export type PassRecord = {
  passId: string;
  stage: StageInstance;
  artifactHash: string;
  /** Why the domain started it: `submitted`, `rerun_gate`, `waived`, `retry`. */
  trigger: string;
  /** Gates the verifier said it would run (gate.pass_started), when it recorded through us. */
  gates?: string[];
  results: Record<string, GateRecord>;
  outcome?: "satisfied" | "failed" | "error" | "inconclusive";
  stoppedAt?: string;
};

export type ApprovalRecord = {
  approvalId: string;
  stage: StageInstance;
  policy: string;
  bindsTo: Binding[];
  quorum: ApprovalRequestedPayload["quorum"];
  excluded: Principal[];
  expiresAt?: string;
  status: "open" | "satisfied" | "changes_requested" | "rejected" | "expired" | "invalidated";
  /** Another ballot in this round was dismissed on GitHub. */
  dismissedReview?: true;
  decisions: {
    githubReviewId?: number;
    githubLogin?: string;
    actor: Principal;
    decision: Decision;
    channel: ApprovalDecidedPayload["channel"];
    group?: string;
    comment?: string;
    comments?: LineComment[];
    at: string;
  }[];
  guidance?: string[];
  auto?: boolean;
  authority?: ApprovalAutoApprovedPayload["authority"];
};

export type EffectRecord = {
  calendar?: import("@agentrail/contracts").DispatchCalendarProof;
  calendarStartId?: string;
  key: string;
  stage: StageInstance;
  effect: string;
  kind: "effector" | "outbox";
  approvalId?: string;
  artifactHash?: string;
  params?: Record<string, unknown>;
  status: "requested" | "started" | "succeeded" | "failed" | "fenced";
  /** How many times it was requested (the first request and each retry). */
  tries: number;
  /**
   * How many times its current request was started: a delivery redelivered after the process
   * delivering it died counts twice, and the first may have landed (ADR-0018).
   */
  starts?: number;
  succeededAt?: string;
  /**
   * `tries` when its outcome was last found unknown (`outcome_unknown`, ADR-0018), so the tries
   * after a person's retry count from there.
   */
  unknownAfter?: number;
  result?: Record<string, unknown>;
  externalUrl?: string;
  error?: { code: string; message: string };
  retryable?: boolean;
};

export function isReviewResponse(fx: EffectRecord, runId: string) {
  return (
    fx.kind === "outbox" &&
    fx.effect === "github.comment" &&
    fx.key === `${runId}:review-response-${fx.stage.id}:${fx.stage.attempt}:github.comment`
  );
}

export function isIssueStatus(fx: EffectRecord, runId: string) {
  return (
    fx.kind === "outbox" &&
    fx.effect === "github.comment" &&
    fx.key === `${runId}:issue-status:${fx.stage.attempt}:github.comment`
  );
}

/**
 * Where a fanout branch is (P2-37): waiting for a worker, leased, in its gates, or done.
 * `blocked` (P2-40b): another holder's reservation overlaps its partition's paths, so it is
 * offered to no worker until the timer in `conflict` fires or a person retries.
 */
export type BranchPhase = "ready" | "leased" | "gates" | "done" | "blocked";

/** One branch of the run's fanout, folded from the events that name it in `stage.branch`. */
export type BranchRecord = {
  branch: string;
  gitBranch: string;
  /** The partition it owns, in a partitioned fanout. */
  partition?: string;
  /** Its latest attempt: the `attempt` of its stage instance. */
  attempt: number;
  phase: BranchPhase;
  pool?: string;
  lease?: LeaseRecord;
  /** The resume bundle its last attempt exported, by blob hash. */
  resume?: string;
  /** Attempts it was given again after a failure worth another one. */
  errorRetries: number;
  /** The attempt whose `stage.started` was recorded (at its first lease). */
  started?: number;
  /** What it submitted, by output name: the latest version of each. */
  artifacts: Record<string, ArtifactRecord>;
  /** Its gate pass, while its gates run and after. */
  passId?: string;
  outcome?: "candidate" | "disqualified" | "failed" | "canceled";
  artifactHash?: string;
  summary?: string;
  metrics?: Record<string, number>;
  disqualifiedBy?: string;
  /** What selection did with it. */
  kept?: boolean;
  dropped?: string;
  /**
   * P2-40b: its last try at its partition's paths found another holder's reservation in the way
   * (`blocked.paths`, `blocked.conflictsWith`), and `timer` offers it again. Kept until a lease
   * is granted for it, so the run stays `blocked` as `conflict` between tries.
   */
  conflict?: { paths: string[]; conflictsWith?: string; timer?: string };
};

/** The run's fanout (P2-37): its branches, and how selection or integration ended. */
export type FanoutRecord = {
  /** The fanout stage's own instance. */
  stage: StageInstance;
  share: "none" | "blackboard";
  partitioned: boolean;
  /** In branch order, `b1` first. */
  branches: BranchRecord[];
  selected?: { strategy: string; kept: string[]; objectives?: string[] };
  integrated?: { outcome: "merged" | "conflict"; artifactHash?: string; conflictPaths?: string[] };
  /** The latest merge asked of the outbox: its timer, and how many were asked. */
  integration?: { timer: string; n: number };
};

export type TimerRecord = {
  waitFiredId?: string;
  timerId: string;
  purpose: TimerPurpose;
  fireAt: string;
  approvalId?: string;
  stage?: StageInstance;
  open: boolean;
};

export type LeaseRecord = {
  leaseId: string;
  epoch: number;
  worker: string;
  expiresAt: string;
};

/**
 * A person's live guidance for a running attempt (ADR-0020 §5), from `session.guidance_sent` until
 * its outcome is recorded (`session.guidance_delivered`). It belongs to the lease the attempt held
 * when it was sent: a renewal of that lease carries it to the worker, and the transaction that ends
 * the lease records it `not_delivered`.
 */
export type GuidanceRecord = {
  guidanceId: string;
  stage: StageInstance;
  leaseId: string;
  message: string;
  mode: "interrupt" | "next_turn";
  from: Principal;
  at: string;
};

/**
 * An attempt's preview while it is served (ADR-0020 §4): from `preview.opened` until
 * `preview.closed`, which the transaction that ends its lease records when nothing closed it
 * sooner.
 */
export type PreviewRecord = {
  /** `pv:<leaseId>:<port>`. */
  previewId: string;
  stage: StageInstance;
  leaseId: string;
  /** The port inside the sandbox. */
  port: number;
  url: string;
  /** The worker that serves it. */
  node: string;
  openedAt: string;
};

/** The id of the preview a lease serves on a sandbox port (ADR-0020 §4). */
export const previewIdOf = (leaseId: string, port: number) => `pv:${leaseId}:${port}`;

/** The lease and sandbox port a preview id names; undefined when it names none. */
export function parsePreviewId(previewId: string): { leaseId: string; port: number } | undefined {
  const m = /^pv:(.+):([1-9]\d{3,4})$/.exec(previewId);
  const port = Number(m?.[2]);
  return m?.[1] !== undefined && port >= 1024 && port <= 65535
    ? { leaseId: m[1], port }
    : undefined;
}

/**
 * A spawn stage's plan (P2-40b), from `spawn.planned`: every child, checked whole before any was
 * created, with the ids its dedupe key gives it. Kept by stage id for the run's life: a stage
 * plans once, and whatever asks for its children again creates none twice.
 */
export type SpawnPlan = {
  stage: StageInstance;
  /** The workflow every child runs (`name` or `name@version`). */
  template: string;
  /** The `factory/tasks` artifact the children came from, when the stage has `from`. */
  tasks?: string;
  children: {
    task: string;
    title: string;
    workItemId: string;
    runId: string;
    dependsOn: string[];
    inputs?: HandoffBinding[];
  }[];
  /** The latest creation asked of the outbox: its timer, and how many were asked. */
  request?: { timer: string; n: number };
  /** Every child was created (the stage completed). */
  created?: true;
};

/** The requester's answer to an agent's question, with the question it answers. */
export type Answer = { questionId: string; text: string; question?: string };

export type Current =
  | { kind: "wait"; stage: StageInstance }
  | {
      kind: "agent";
      stage: StageInstance;
      phase: "ready" | "leased";
      pool?: string;
      lease?: LeaseRecord;
      feedback?: Feedback;
      answer?: Answer;
      /** The resume bundle to continue from, by blob hash. */
      resume?: string;
    }
  /**
   * The attempt waits for its connection check (preflight.ts): nothing is offered to a worker
   * until the check finds every connection the stage needs.
   */
  | { kind: "preflight"; stage: StageInstance }
  | { kind: "gates"; stage: StageInstance; passId: string }
  | { kind: "approval"; stage: StageInstance; approvalId?: string }
  | {
      kind: "effect";
      stage: StageInstance;
      key?: string;
      /** The merge joined the merge queue: the run waits for the queue to merge it. */
      queued?: { since: string; number?: number };
    }
  /** `verify_live` is watching its gates on the commit that landed (`verifying_live`). */
  | { kind: "live"; stage: StageInstance; passId: string }
  /** A live gate failed: the revert pull request is open for review (`rolling_back`). */
  | { kind: "rollback"; stage: StageInstance }
  | {
      kind: "question";
      stage: StageInstance;
      questionId: string;
      question: string;
      options?: string[];
      askedAt: string;
    }
  | { kind: "inconclusive"; stage: StageInstance; passId: string }
  /** A fanout runs its branches, then selects or integrates (`RunView.fanout`). */
  | { kind: "fanout"; stage: StageInstance }
  /** A spawn stage planned its children and waits for them to be created (`RunView.spawned`). */
  | { kind: "spawn"; stage: StageInstance }
  | {
      kind: "blocked";
      stage?: StageInstance;
      reason: string;
      gate?: string;
      passId?: string;
      /** For `outcome_unknown`: the idempotency key of the effect nobody could settle. */
      effect?: string;
      /** For `needs_connection`: the MCP server whose connection is missing. */
      connection?: string;
      /** For `needs_connection`: whose grant it needs, the requester's (`own`) or the team's. */
      connectionScope?: "own" | "team";
      /**
       * Wave 4 (ADR-0019): for a run refused at admission (`budget_exceeded`), the window it
       * didn't fit and the estimate it is admitted again with.
       */
      budget?: BudgetBlock;
      /** For `waiting_on_dependency`: the work item whose change must merge first. */
      dependsOn?: string;
    }
  | { kind: "none" };

export type RunView = WaitJournal & {
  loop?: ActiveLoop;
  loopResults?: Record<string, LoopCompletedPayload>;
  iterationBoards?: Record<string, NonNullable<RunView["blackboard"]>>;
  auditSample?: import("@agentrail/contracts").AutonomyAuditSampledPayload;
  approvalRecheck?: {
    approvalStage: string;
    effectStage: string;
    fenced?: import("@agentrail/contracts").FencedHumanFallback;
  };
  closedReviewHead?: string;
  contributors?: Principal[];
  control?: ControlHold;
  reviews?: Record<string, ReviewRecord>;
  reviewKeys?: Record<string, string>;
  runId: string;
  lastEventId: string;
  issueStatusRevision?: number;
  workItem: WorkItem;
  template: { name: string; version: number; digest: string };
  configDigest: string;
  params: Record<string, unknown>;
  initiator: Principal;
  createdAt: string;
  /** The run's budgets as `run.created` recorded them. Absent in logs from before Wave 8. */
  limits?: Limits;
  /**
   * Wave 4 (ADR-0019): the directory groups owning the repository when the run was created
   * (`run.created.groups`). Absent in solo mode.
   */
  groups?: string[];
  /**
   * Wave 4 (ADR-0019 §6): what the run reserved at admission (`budget.reserved`), and whether
   * it was released (`budget.released`, in the transaction of its final status).
   */
  budget?: {
    usd: number;
    basis: "estimate" | "run_limit" | "none";
    override?: { window: "daily" | "monthly"; reason: string };
    released?: true;
  };
  status: RunStatus;
  reason?: string;
  /** The timer that ends the current wait, if any. */
  waitTimer?: string;
  risk?: { tier: RiskTier; rule: number | "default" | "triage" };
  workClass?: string;
  current: Current;
  /** The last stage the normal flow started (not a detour stage). */
  cursor?: string;
  /** Stages skipped because their `when` was false, and not run since. */
  skipped: string[];
  /** Stages started out of `skipped` after the risk tier rose: the current detour. */
  detour: string[];
  /** The last attempt started, per stage id. */
  attempts: Record<string, number>;
  /** Kinds of the stages seen, by id. */
  kinds: Record<string, StageKind>;
  /** The current version of each named artifact. */
  artifacts: Record<string, ArtifactRecord>;
  /**
   * P2-F76 (P2-R1 H1): what each `gate` stage checks, by stage id: its declared input as the
   * version that was current when the stage started, which the decider names in the stage's
   * `stage.submitted`. The stage's passes (a rerun's and a waiver's too) bind to it, never to a
   * newer change of another name. Absent for a gate stage with no declared input, and in logs
   * from before: their passes bind to the run's newest change, as they did.
   */
  gateInputs?: Record<string, Binding>;
  /**
   * P2-F80 (P2-R1b 5): what each stage last produced under each output name, by stage id, then
   * name, as a hash. Kept apart from `versions`, which hold one version per content: a stage whose
   * output repeats the current version's content records no version of its own, and is still its
   * producer here. From an agent stage's `stage.submitted` (every output it submitted), a fanout's
   * `fanout.selected` (its kept branch's outputs) and every `artifact.recorded` (a merge's
   * included). A qualified reference (`<stage>.<output>`) resolves through it (spawn.ts's `producedBy`).
   * Absent in a view stored before it, whose lookups read `versions` as they did.
   */
  produced?: Record<string, Record<string, string>>;
  /** Every version, oldest first. */
  versions: ArtifactRecord[];
  /** Opaque numeric slots. Execution hydrates their manifests only under a current read or hold. */
  restrictedLinks?: { handle: RestrictedArtifact; event: EventEnvelope["id"] }[];
  /** Handles waiting for the pinned output declaration on a cold replica. */
  restrictedOutputs?: { handle: RestrictedArtifact; at: string }[];
  /** The latest resume bundle per stage id, by blob hash. */
  sessions: Record<string, string>;
  /** Inputs waiting for a stage's next attempt. */
  /** Review remarks still owed a response, including across questions or interrupted attempts. */
  reviewFeedback?: Record<string, Feedback>;
  pending: Record<string, { feedback?: Feedback; answer?: Answer }>;
  lastComment?: string;
  lastGuidance?: string;
  passes: Record<string, PassRecord>;
  passCount: Record<string, number>;
  lastPassId?: string;
  gateRetries: Record<string, { used: number; last?: string }>;
  errorRetries: Record<string, number>;
  approvals: Record<string, ApprovalRecord>;
  effects: Record<string, EffectRecord>;
  timers: Record<string, TimerRecord>;
  timerSeq: number;
  usage: Usage[];
  /**
   * The fresh time allowance a person granted (`retry` on a run blocked for time): the time
   * budget counts the usage recorded from `usage[from]` on.
   */
  timeAllowance?: { from: number; at: string };
  /** The change landed on its base branch: by the merge effector, or by the merge queue. */
  merged?: MergedChange;
  /**
   * The latest connection check asked for (preflight.ts): the attempt it is for, the timer that
   * asks for it, how many this attempt has had, and how long that timer waited (the next retry's
   * backoff doubles it).
   */
  preflight?: { stage: StageInstance; timer: string; checks: number; delayMs: number };
  /** The landed change was reverted (`change.reverted`). */
  reverted?: { at: string; sha?: string; detectedBy: string };
  /** The revert watch: the end of its window, and how many searches it has scheduled. */
  revertWatch?: { until: string; tries: number };
  /** The run's fanout, from `fanout.started` (P2-37). A later attempt of it replaces it. */
  fanout?: FanoutRecord;
  /** The latest attempt of each fanout branch, across the fanout's attempts. */
  branchAttempts?: Record<string, number>;
  /** The run's blackboard (`share: blackboard`): its notes and revision, across attempts. */
  blackboard?: { notes: BlackboardNote[]; digest: string };
  /**
   * What each merge changed, by the merged change's hash, as `fanout.integrated` recorded it
   * (`stats`, P2-R3d M1): its paths and size, or `unknown`. Every decision after the merge reads
   * a merged change's statistics here, never from a process's cache, so a restart can't change
   * them. Absent for a merge recorded before Wave 3c.
   */
  mergeStats?: Record<string, RecordedStats>;
  /**
   * Wave 4 (ADR-0020 §5): live guidance sent to a running attempt and not yet reported delivered,
   * oldest first. Absent when none waits.
   */
  guidance?: GuidanceRecord[];
  /**
   * Wave 4 (P2-40b): the run whose spawn stage created this one (`run.created.parentRunId`), and
   * the lowest tier it may be classified at (`riskFloor`: the parent's tier when it spawned).
   */
  parentRunId?: string;
  riskFloor?: RiskTier;
  inputs?: HandoffBinding[];
  /** Wave 4 (P2-40b): this run's spawn stages' plans, by stage id. */
  spawned?: Record<string, SpawnPlan>;
  /** Wave 4 (ADR-0020 §4): the previews open now, oldest first. Absent when none is. */
  previews?: PreviewRecord[];
  /**
   * The previews a worker reported failed (`preview.closed` with `failed`), by the lease that
   * served them, while that lease lasts: one of them is never opened again, so an opening that
   * arrives after its own failure opens nothing.
   */
  failedPreviews?: Record<string, string[]>;
};

/** A change's statistics as the log records them: its paths and size, or `unknown`. */
export type RecordedStats =
  | { paths: string[]; linesChanged: number; filesChanged: number }
  | "unknown";

/** A change's statistics as the run's log recorded them (a merge's), when it recorded any. */
export const recordedStats = (view: RunView, hash: string): RecordedStats | undefined =>
  view.mergeStats?.[hash];

export type MergedChange = {
  /** The commit on the base branch. */
  sha: string;
  /** The change's head commit it merged. */
  headSha: string;
  at: string;
  /** The `git/change` version the merge applied, when known. */
  changeHash?: string;
  /** The pull request. */
  number?: number;
  url?: string;
  /** The merge effect that landed it, when known: the one `mergeEffectOf` names (#94). */
  effectKey?: string;
};

/** The idempotency key of a run's revert: a person's `revert` and a rollback share it. */
export const revertKeyOf = (runId: string) => `${runId}:revert:1:github.revert`;
/** The timer that closes a `verify_live` pass's window. */
export const windowTimerOf = (passId: string) => `${passId}:window`;

export const stageKey = (s: StageInstance) => `${iterationPath(s)}#${s.attempt}`;
/** `stageKey`, and the fanout branch when there is one: one key per attempt of one branch. */
export const attemptKey = (s: StageInstance) =>
  s.branch === undefined ? stageKey(s) : `${stageKey(s)}#${s.branch}`;
/** The same execution of a stage: id, attempt, and fanout branch (absent on both, or equal). */
export const sameStageInstance = (a: StageInstance | undefined, b: StageInstance | undefined) =>
  a !== undefined &&
  b !== undefined &&
  a.id === b.id &&
  a.iteration === b.iteration &&
  a.attempt === b.attempt &&
  a.branch === b.branch;
const same = sameStageInstance;

/** Look up the preceding attempt by stage, independent of key ordering after replay. */
export function dismissedPredecessor(view: RunView, stage: StageInstance) {
  const previous = { ...stage, attempt: stage.attempt - 1 };
  return Object.values(view.approvals).find(
    (a) => a.dismissedReview && sameStageInstance(a.stage, previous),
  );
}

export function passIdFor(runId: string, stage: StageInstance, n: number): string {
  const id =
    stage.branch === undefined ? iterationPath(stage) : `${iterationPath(stage)}.${stage.branch}`;
  return `${runId}:${id}:${stage.attempt}:pass${n}`;
}

/** A fanout branch's stage instance. */
export const branchStage = (f: FanoutRecord, b: BranchRecord): StageInstance => ({
  ...f.stage,
  attempt: b.attempt,
  branch: b.branch,
});

/** The run's fanout branch an event's stage names (any attempt of it). */
function branchOf(s: RunView, stage: StageInstance | undefined): BranchRecord | undefined {
  if (
    stage?.branch === undefined ||
    s.fanout?.stage.id !== stage.id ||
    s.fanout.stage.iteration !== stage.iteration
  )
    return undefined;
  return s.fanout.branches.find((b) => b.branch === stage.branch);
}

export type AgentAttempt = Extract<Current, { kind: "agent" }>;

/**
 * Every agent attempt the run has open: its current agent stage's, and while a fanout runs, each
 * branch's that waits for a worker or holds a lease. The dispatcher grants, renews and sweeps
 * each of them under its own lease.
 */
export function agentAttempts(v: RunView | null): AgentAttempt[] {
  if (!v || TERMINAL.has(v.status)) return [];
  const cur = v.current;
  if (cur.kind === "agent") return [cur];
  const f = v.fanout;
  if (cur.kind !== "fanout" || !f || !sameStageInstance(cur.stage, f.stage)) return [];
  return f.branches
    .filter((b) => b.phase === "ready" || b.phase === "leased")
    .map((b) => ({
      kind: "agent",
      stage: branchStage(f, b),
      phase: b.phase === "leased" ? "leased" : "ready",
      ...(b.pool === undefined ? {} : { pool: b.pool }),
      ...(b.lease ? { lease: b.lease } : {}),
      ...(b.resume === undefined ? {} : { resume: b.resume }),
    }));
}

/** The run's open agent attempt for exactly `stage` (its branch included), if it has one. */
export const agentAttempt = (v: RunView | null, stage: StageInstance) =>
  agentAttempts(v).find((a) => sameStageInstance(a.stage, stage));

/** The previews open under a lease (ADR-0020 §4). */
export const openPreviews = (v: RunView | null, leaseId: string): PreviewRecord[] =>
  (v?.previews ?? []).filter((p) => p.leaseId === leaseId);

/** The live guidance waiting under a lease, oldest first (ADR-0020 §5). */
export const pendingGuidance = (v: RunView | null, leaseId: string): GuidanceRecord[] =>
  (v?.guidance ?? []).filter((g) => g.leaseId === leaseId);

function actorPrincipal(e: EventEnvelope): Principal {
  const a = e.actor;
  if (a.kind === "user") return { kind: "user", id: a.id };
  if (a.kind === "agent") return { kind: "bot", id: a.harness };
  if (a.kind === "effector") return { kind: "system", id: a.name };
  return { kind: "system", id: a.component };
}

const without = <T>(list: T[], item: T) => list.filter((x) => x !== item);

/** Folds one run event. Events on other streams, and unknown ones, leave the row as it is. */
export function reduceRun(
  view: RunView | null,
  envelope: EventEnvelope,
  config?: CompiledWorkflow,
): RunView | null {
  if (!envelope.stream.startsWith("run:")) return view;
  const e = envelope as FactoryEvent;
  if (e.type === "run.created") {
    if (view) return view;
    return null;
  }
  if (e.type === "work_item.created" && view === null) {
    // The work item comes first in the run's stream; the run row starts at run.created.
    return {
      runId: envelope.stream.slice(4),
      lastEventId: e.id,
      workItem: e.payload.workItem,
      template: { name: "", version: 1, digest: "" },
      configDigest: "",
      params: {},
      initiator: e.payload.workItem.requester,
      createdAt: e.occurredAt,
      status: "queued",
      current: { kind: "none" },
      skipped: [],
      detour: [],
      attempts: {},
      kinds: {},
      artifacts: {},
      versions: [],
      sessions: {},
      pending: {},
      passes: {},
      passCount: {},
      gateRetries: {},
      errorRetries: {},
      approvals: {},
      effects: {},
      timers: {},
      timerSeq: 0,
      usage: [],
    };
  }
  if (view === null) return null;
  const s: RunView = structuredClone(view);
  s.lastEventId = e.id;
  if (envelope.type === "approval.independence_lost") {
    const p = envelope.payload as { approvalId: string; effectStage: string };
    const a = s.approvals[p.approvalId];
    if (a) {
      a.status = "invalidated";
      for (const fx of Object.values(s.effects)) {
        if (
          fx.approvalId === a.approvalId &&
          (fx.status === "requested" || fx.status === "started")
        )
          fx.status = "failed";
      }
      s.approvalRecheck = { approvalStage: a.stage.id, effectStage: p.effectStage };
    }
    return s;
  }
  if (
    envelope.type === "artifact.recorded" &&
    envelope.typeVersion === 2 &&
    (envelope.payload as { slot?: unknown }).slot === "control_transcript"
  )
    return s;
  if (
    envelope.type.startsWith("review.") ||
    (envelope.type.startsWith("preview.") && (envelope.payload as { review?: unknown }).review)
  ) {
    foldReview(s, envelope);
    return s;
  }
  if (
    envelope.type.startsWith("session.control_") ||
    envelope.type.startsWith("session.command_")
  ) {
    foldControl(s, envelope);
    return s;
  }
  switch (e.type) {
    case "run.status_changed": {
      const p = e.payload;
      s.status = p.to;
      if (p.reason === undefined) delete s.reason;
      else s.reason = p.reason;
      if (p.reason === "review_guidance" && p.detail && s.current.kind === "approval") {
        const a = s.approvals[s.current.approvalId ?? ""];
        if (a) a.guidance = [...(a.guidance ?? []), p.detail];
      }
      if (p.reason === "guide" && p.detail !== undefined) s.lastGuidance = p.detail;
      if (p.reason === "time_budget_renewed")
        s.timeAllowance = { from: s.usage.length, at: e.occurredAt };
      if (p.to === "queued" && p.reason === "waiting_for_agent_slot" && p.stage) {
        s.current = { kind: "agent", stage: p.stage, phase: "ready" };
      } else if (p.to === "queued" && p.reason === CHECKING_CONNECTIONS && p.stage) {
        s.current = { kind: "preflight", stage: p.stage };
      } else if (p.to === "verifying" && p.stage) {
        const key = stageKey(p.stage);
        const n = (s.passCount[key] ?? 0) + 1;
        s.passCount[key] = n;
        const passId = passIdFor(s.runId, p.stage, n);
        // The change the stage produced; for a `gate` stage, the input it names (P2-R1 H1), or
        // with none named, the run's current one.
        const change =
          gateInputOf(s, p.stage.id) ??
          Object.values(s.artifacts).find(
            (a) => a.type === "git/change" && a.stage.id === p.stage?.id,
          ) ??
          currentChange(s);
        s.passes[passId] = {
          passId,
          stage: p.stage,
          artifactHash: change?.hash ?? "",
          trigger: p.reason ?? "submitted",
          results: {},
        };
        s.lastPassId = passId;
        s.current = { kind: "gates", stage: p.stage, passId };
      } else if (
        p.to === "blocked" &&
        p.reason === "conflict" &&
        p.stage?.branch !== undefined &&
        s.current.kind === "fanout" &&
        branchOf(s, p.stage)
      ) {
        // A branch's path conflict (P2-40b): the fanout stays the run's position, so its other
        // branches go on; only that branch waits.
        const b = branchOf(s, p.stage) as BranchRecord;
        b.conflict = {
          paths: [...(p.blocked?.paths ?? [])],
          ...(p.blocked?.conflictsWith === undefined
            ? {}
            : { conflictsWith: p.blocked.conflictsWith }),
        };
      } else if (p.to === "blocked") {
        s.current = {
          kind: "blocked",
          reason: p.reason ?? "gate_failed",
          ...(p.stage === undefined ? {} : { stage: p.stage }),
          ...(p.blocked?.gate === undefined ? {} : { gate: p.blocked.gate }),
          ...(s.lastPassId === undefined ? {} : { passId: s.lastPassId }),
          ...(p.blocked?.effect === undefined ? {} : { effect: p.blocked.effect }),
          ...(p.blocked?.connection === undefined ? {} : { connection: p.blocked.connection }),
          ...(p.blocked?.connectionScope === undefined
            ? {}
            : { connectionScope: p.blocked.connectionScope }),
          ...(p.blocked?.budget === undefined ? {} : { budget: p.blocked.budget }),
          ...(p.blocked?.dependsOn === undefined ? {} : { dependsOn: p.blocked.dependsOn }),
        };
      } else if (p.to === "running" && p.reason === "effect_retried" && p.stage) {
        // A person retried the effect the run was blocked on: its stage is current again.
        s.current = { kind: "effect", stage: p.stage };
      } else if (p.to === "verifying_live" && p.stage) {
        // A live pass over the change that landed, opened with the stage (verify_live).
        const key = stageKey(p.stage);
        const n = (s.passCount[key] ?? 0) + 1;
        s.passCount[key] = n;
        const passId = passIdFor(s.runId, p.stage, n);
        s.passes[passId] = {
          passId,
          stage: p.stage,
          artifactHash:
            (s.merged
              ? (s.merged.changeHash ?? currentChange(s)?.hash)
              : latestAppliedEffect(s)?.artifactHash) ?? "",
          trigger: p.reason ?? "stage_started",
          results: {},
        };
        s.lastPassId = passId;
        s.current = { kind: "live", stage: p.stage, passId };
      } else if (p.to === "rolling_back" && p.stage) {
        s.current = { kind: "rollback", stage: p.stage };
      } else if (p.to === "awaiting_input" && p.reason === "gate_inconclusive" && p.stage) {
        s.current = { kind: "inconclusive", stage: p.stage, passId: s.lastPassId ?? "" };
      } else if (TERMINAL.has(p.to)) {
        s.current = { kind: "none" };
      }
      break;
    }
    case "run.risk_classified":
      s.risk = { tier: e.payload.tier, rule: e.payload.rule };
      break;
    case "budget.reserved":
      s.budget = {
        usd: e.payload.usd,
        basis: e.payload.basis,
        ...(e.payload.override === undefined
          ? {}
          : { override: { window: e.payload.override.window, reason: e.payload.override.reason } }),
      };
      break;
    case "budget.released":
      if (s.budget) s.budget.released = true;
      break;
    case "change.resolved": {
      const p = e.payload;
      s.closedReviewHead = p.headSha;
      if (p.resolution === "merged" && p.mergeSha !== undefined) {
        // The queue's verdict lands the merge the run is waiting on, whichever forge it is on,
        // when it landed that merge's approved head: the verdict names no forge, so another
        // change landing meanwhile (a GitHub pull request while a GitLab merge is queued) isn't
        // bound to it. Its number too, so the revert watch reads this change, never another's.
        const waiting = s.current.kind === "effect" && s.current.queued ? s.current : undefined;
        const fx = waiting?.key === undefined ? undefined : s.effects[waiting.key];
        const approved = s.versions.find((v) => v.hash === fx?.artifactHash)?.git?.commit;
        const queued = approved !== undefined && approved === p.headSha ? waiting : undefined;
        const number = queued?.queued?.number;
        s.merged = {
          sha: p.mergeSha,
          headSha: p.headSha,
          at: e.occurredAt,
          ...(p.artifactHash === undefined ? {} : { changeHash: p.artifactHash }),
          ...(p.url === undefined ? {} : { url: p.url }),
          ...(number === undefined ? {} : { number }),
          ...(queued?.key === undefined ? {} : { effectKey: queued.key }),
        };
      }
      break;
    }
    case "change.reverted":
      s.reverted ??= {
        at: e.occurredAt,
        detectedBy: e.payload.detectedBy,
        ...(e.payload.revertSha === undefined ? {} : { sha: e.payload.revertSha }),
      };
      break;
    case "work_item.classified":
      if (e.payload.class !== undefined) s.workClass = e.payload.class;
      if (e.payload.class !== undefined) s.workItem.class = e.payload.class;
      if (e.payload.riskTier !== undefined) s.workItem.riskTier = e.payload.riskTier;
      break;
    case "stage.started": {
      const p = e.payload;
      if (s.approvalRecheck?.effectStage === p.stage.id) delete s.approvalRecheck;
      // A fanout branch's attempt is the branch's, never the run's position.
      if (p.stage.branch !== undefined) {
        const b = branchOf(s, p.stage);
        if (b) {
          b.attempt = p.stage.attempt;
          b.started = p.stage.attempt;
          if (p.pool) b.pool = p.pool;
        }
        break;
      }
      s.attempts[p.stage.id] = p.stage.attempt;
      s.kinds[p.stage.id] = p.kind;
      if (s.skipped.includes(p.stage.id)) {
        s.skipped = without(s.skipped, p.stage.id);
        s.detour = [...s.detour, p.stage.id];
      } else if (!s.detour.includes(p.stage.id)) {
        s.cursor = p.stage.id;
        s.detour = [];
      }
      if (p.kind === "agent") {
        const pending = s.pending[p.stage.id] ?? {};
        delete s.pending[p.stage.id];
        const resume = s.sessions[p.stage.id];
        s.current = {
          kind: "agent",
          stage: p.stage,
          phase: "ready",
          ...(p.pool ? { pool: p.pool } : {}),
          ...(pending.feedback ? { feedback: pending.feedback } : {}),
          ...(pending.answer ? { answer: pending.answer } : {}),
          ...(resume === undefined ? {} : { resume }),
        };
      } else if (p.kind === "wait") s.current = { kind: "wait", stage: p.stage };
      else if (p.kind === "approval") s.current = { kind: "approval", stage: p.stage };
      else if (p.kind === "effect") s.current = { kind: "effect", stage: p.stage };
      else if (p.kind === "fanout") s.current = { kind: "fanout", stage: p.stage };
      else if (p.kind === "spawn") s.current = { kind: "spawn", stage: p.stage };
      break;
    }
    case "stage.skipped":
      if (!s.skipped.includes(e.payload.stage.id)) s.skipped.push(e.payload.stage.id);
      if (e.payload.kind) s.kinds[e.payload.stage.id] = e.payload.kind;
      if (!s.detour.includes(e.payload.stage.id)) s.cursor = e.payload.stage.id;
      break;
    case "spawn.planned": {
      const p = e.payload;
      const key = iterationPath(p.stage);
      // A stage plans once (`startSpawn` re-requests the same plan's children rather than planning
      // again), so the record it has is the one to keep: replacing it dropped the creation request
      // `createChildren` matches on, and the children a blocked spawn was waiting for were never
      // created.
      if (s.spawned?.[key]) break;
      s.spawned = {
        ...s.spawned,
        [key]: {
          stage: p.stage,
          template: p.template,
          ...(p.tasks === undefined ? {} : { tasks: p.tasks }),
          children: p.children.map((c) => ({
            task: c.task,
            title: c.title,
            workItemId: c.workItemId,
            runId: c.runId,
            dependsOn: [...c.dependsOn],
            ...(c.inputs && { inputs: c.inputs }),
          })),
        },
      };
      break;
    }
    case "stage.completed": {
      // A spawn stage that completed created every child it planned.
      const plan = s.spawned?.[iterationPath(e.payload.stage)];
      if (
        plan &&
        e.payload.outcome === "succeeded" &&
        s.current.kind === "spawn" &&
        same(s.current.stage, e.payload.stage)
      )
        plan.created = true;
      // Every branch's spend counts against the run's budget.
      if (e.payload.usage) s.usage.push(e.payload.usage);
      if (e.payload.stage.branch !== undefined) {
        const b = branchOf(s, e.payload.stage);
        if (b && e.payload.resume !== undefined) b.resume = e.payload.resume;
      } else if (e.payload.resume !== undefined) s.sessions[e.payload.stage.id] = e.payload.resume;
      break;
    }
    case "stage.retry_scheduled": {
      const p = e.payload;
      if (p.stage.branch !== undefined) {
        // A branch's attempt that failed for a reason worth another try: offered again.
        const b = branchOf(s, p.stage);
        if (b) {
          b.attempt = p.stage.attempt;
          b.phase = "ready";
          b.errorRetries++;
          delete b.lease;
          delete b.passId;
          s.branchAttempts = { ...s.branchAttempts, [b.branch]: p.stage.attempt };
        }
        break;
      }
      const id = p.stage.id;
      const setOwn = <T>(record: Record<string, T>, key: string, value: T) => {
        Object.defineProperty(record, key, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      };
      const getOwn = <T>(record: Record<string, T>, key: string): T | undefined =>
        Object.hasOwn(record, key) ? record[key] : undefined;
      if (p.cause === "gate_failed") {
        setOwn(s.gateRetries, id, {
          used: p.retriesUsed,
          ...(p.fingerprint === undefined ? {} : { last: p.fingerprint }),
        });
        setOwn(s.pending, id, {
          feedback: {
            cause: "gate_failed",
            ...(p.feedback === undefined ? {} : { hash: p.feedback }),
          },
        });
      } else if (p.cause === "changes_requested") {
        const retries = getOwn(s.gateRetries, id);
        if (retries) delete retries.last;
        setOwn(s.pending, id, {
          feedback: {
            cause: "changes_requested",
            ...(s.lastComment === undefined ? {} : { text: s.lastComment }),
          },
        });
      } else if (p.cause === "guidance") {
        const retries = getOwn(s.gateRetries, id);
        if (retries) delete retries.last;
        setOwn(s.pending, id, {
          feedback: {
            cause: "guidance",
            ...(s.lastGuidance === undefined ? {} : { text: s.lastGuidance }),
          },
        });
      } else {
        setOwn(s.errorRetries, id, (getOwn(s.errorRetries, id) ?? 0) + 1);
      }
      if (
        (p.cause === "changes_requested" || p.cause === "guidance") &&
        s.current.kind === "approval"
      ) {
        // Resuming the refused effect directly is only valid for an unchanged reapproval.
        // A new implementation must run every intervening stage again.
        if (s.approvalRecheck?.approvalStage === s.current.stage.id) delete s.approvalRecheck;
        const approval = s.approvals[s.current.approvalId ?? ""];
        if (approval?.bindsTo.some((b) => s.artifacts[b.name]?.type === "git/change")) {
          const remarks = [
            ...(approval.guidance ?? []),
            ...approval.decisions
              .filter((d) => d.decision === "request_changes")
              .map((d) => feedbackText(d.comment, d.comments, d.channel)),
          ].join("\n");
          if (remarks) {
            const feedback = { cause: p.cause, text: remarks };
            s.pending[id] = { feedback };
            s.reviewFeedback ??= {};
            s.reviewFeedback[id] = feedback;
          }
        }
      }
      break;
    }
    case "stage.submitted": {
      const p = e.payload;
      if (p.stage.branch !== undefined) {
        // A branch that submitted a change has a gate pass waiting for it. The decider settles
        // a branch with no gates at once, and that pass goes with it (fanout.branch_completed).
        const b = branchOf(s, p.stage);
        const change = p.artifacts
          .map((a) => b?.artifacts[a.name])
          .find((a) => a?.type === "git/change" && a.hash !== undefined);
        if (b && change) {
          const key = attemptKey(p.stage);
          const n = (s.passCount[key] ?? 0) + 1;
          s.passCount[key] = n;
          const passId = passIdFor(s.runId, p.stage, n);
          s.passes[passId] = {
            passId,
            stage: p.stage,
            artifactHash: change.hash,
            trigger: "submitted",
            results: {},
          };
          b.passId = passId;
          b.phase = "gates";
        }
        break;
      }
      if (s.reviewFeedback) delete s.reviewFeedback[p.stage.id];
      // A gate stage submits the input it checks (P2-R1 H1): its passes bind to that version.
      const input =
        p.artifacts.find((a) => s.artifacts[a.name]?.type === "git/change") ?? p.artifacts[0];
      if (
        input !== undefined &&
        (s.kinds[p.stage.id] === "gate" || s.kinds[p.stage.id] === "agent")
      )
        s.gateInputs = { ...s.gateInputs, [p.stage.id]: { name: input.name, hash: input.hash } };
      // An agent stage's submission names every output it produced, including one whose content
      // the run already had (no version recorded): it is that output's producer (P2-R1b 5).
      if (s.kinds[p.stage.id] === "agent")
        for (const a of p.artifacts) bindProduced(s, p.stage.id, a.name, a.hash);
      break;
    }
    case "artifact.recorded": {
      if (e.typeVersion === 2) {
        const h = e.payload;
        if (!validRestrictedArtifact(h) || h.runId !== s.runId)
          throw Error("invalid restricted artifact");
        if (typeof h.slot !== "number") break;
        s.restrictedLinks ??= [];
        s.restrictedLinks.push({ handle: h, event: e.id });
        if (config) {
          const record = restrictedArtifactReplay(h, config, e.occurredAt);
          bindRestrictedOutput(s, record);
        } else {
          s.restrictedOutputs ??= [];
          s.restrictedOutputs.push({ handle: h, at: e.occurredAt });
        }
        break;
      }
      const m: ArtifactManifest = e.payload.manifest;
      const record: ArtifactRecord = {
        name: m.name,
        sensitivity: m.sensitivity,
        type: m.type,
        hash: m.hash,
        sizeBytes: m.sizeBytes,
        stage: m.producedBy.stage,
        recordedAt: m.createdAt,
        ...(m.mediaType === undefined ? {} : { mediaType: m.mediaType }),
        ...(m.git === undefined ? {} : { git: m.git }),
        ...(m.supersedes === undefined ? {} : { supersedes: m.supersedes }),
      };
      // A branch's outputs are the branch's until selection or integration makes one the run's.
      if (m.producedBy.stage.branch !== undefined) {
        const b = branchOf(s, m.producedBy.stage);
        if (b && m.type !== TRANSCRIPT_TYPE && m.type !== RESUME_TYPE) b.artifacts[m.name] = record;
        break;
      }
      // Old logs recorded the resume bundle as an artifact; transcripts are evidence. Neither is
      // one of the run's named artifacts.
      if (m.type === RESUME_TYPE) s.sessions[m.producedBy.stage.id] = m.hash;
      else if (m.type !== TRANSCRIPT_TYPE) {
        s.artifacts[m.name] = record;
        s.versions.push(record);
        bindProduced(s, m.producedBy.stage.id, m.name, m.hash);
      }
      break;
    }
    case "lease.granted": {
      const b = branchOf(s, e.payload.stage);
      if (b && b.attempt === e.payload.stage.attempt && b.phase !== "done") {
        b.phase = "leased";
        // Its paths are its own now: whatever conflict it waited on is over.
        delete b.conflict;
        b.lease = {
          leaseId: e.payload.leaseId,
          epoch: e.payload.epoch,
          worker: e.payload.worker,
          expiresAt: e.payload.expiresAt,
        };
        if (e.payload.pool) b.pool = e.payload.pool;
        break;
      }
      if (s.current.kind === "agent" && same(s.current.stage, e.payload.stage)) {
        s.current.phase = "leased";
        s.current.lease = {
          leaseId: e.payload.leaseId,
          epoch: e.payload.epoch,
          worker: e.payload.worker,
          expiresAt: e.payload.expiresAt,
        };
      }
      break;
    }
    case "lease.released":
    case "lease.expired": {
      if (s.failedPreviews?.[e.payload.leaseId]) {
        const { [e.payload.leaseId]: _over, ...rest } = s.failedPreviews;
        if (Object.keys(rest).length > 0) s.failedPreviews = rest;
        else delete s.failedPreviews;
      }
      if (s.current.kind === "agent" && s.current.lease?.leaseId === e.payload.leaseId) {
        delete s.current.lease;
        s.current.phase = "ready";
      }
      const b = s.fanout?.branches.find((x) => x.lease?.leaseId === e.payload.leaseId);
      if (b) {
        delete b.lease;
        if (b.phase === "leased") b.phase = "ready";
      }
      break;
    }
    case "run.input_requested": {
      const p = e.payload;
      // A question is the run's current one only while its stage is: a request recorded after the
      // run moved on would pull it back to a question it already answered, and it would wait for an
      // answer nobody owes.
      if (!("stage" in s.current) || !same(s.current.stage, p.stage)) break;
      if (p.resume !== undefined) s.sessions[p.stage.id] = p.resume;
      s.current = {
        kind: "question",
        stage: p.stage,
        questionId: p.questionId,
        question: p.question,
        ...(p.options === undefined ? {} : { options: p.options }),
        askedAt: e.occurredAt,
      };
      break;
    }
    case "run.input_received":
      if (s.current.kind === "question" && s.current.questionId === e.payload.questionId) {
        const id = s.current.stage.id;
        s.pending[id] = {
          answer: {
            questionId: e.payload.questionId,
            text: e.payload.answer,
            question: s.current.question,
          },
        };
      }
      break;
    case "gate.pass_started": {
      const pass = s.passes[e.payload.passId];
      // Only the gate names: `run` is `perStream`, so a field added here would make a store
      // written before it disagree with `factory replay`'s refold. A pass's plan takes its
      // enforcement from the run's pinned config (`configDigest`), which `enforcementOf` reads.
      if (pass) pass.gates = [...e.payload.gates];
      break;
    }
    case "gate.result_recorded": {
      const p = e.payload;
      const pass = s.passes[p.passId];
      // What a branch's gates measured is what selection ranks it by.
      const branch = pass?.stage.branch !== undefined;
      const confidence = branch ? p.judge?.confidence : undefined;
      if (pass)
        pass.results[p.gate] = {
          result: p.result,
          enforcement: p.enforcement,
          kind: p.kind,
          ...(p.fingerprint === undefined ? {} : { fingerprint: p.fingerprint }),
          ...(branch && p.metrics !== undefined ? { metrics: { ...p.metrics } } : {}),
          ...(confidence === undefined ? {} : { confidence }),
        };
      break;
    }
    case "gate.pass_completed": {
      const pass = s.passes[e.payload.passId];
      if (pass) {
        pass.outcome = e.payload.outcome;
        if (e.payload.stoppedAt !== undefined) pass.stoppedAt = e.payload.stoppedAt;
        if (e.payload.outcome === "satisfied") {
          const retries = s.gateRetries[pass.stage.id];
          if (retries && Object.hasOwn(s.gateRetries, pass.stage.id)) delete retries.last;
        }
      }
      break;
    }
    case "gate.waived":
    case "gate.inconclusive_resolved": {
      const pass = Object.values(s.passes)
        .reverse()
        .find((p) => p.artifactHash === e.payload.artifactHash && same(p.stage, e.payload.stage));
      if (pass) {
        const before = pass.results[e.payload.gate];
        const result = e.type === "gate.waived" ? "waived" : e.payload.resolution;
        pass.results[e.payload.gate] = {
          result,
          enforcement:
            before?.enforcement ??
            (e.type === "gate.waived" ? e.payload.enforcement : "hard_mandatory"),
          kind: before?.kind ?? "command",
          ...(before?.fingerprint === undefined ? {} : { fingerprint: before.fingerprint }),
          ...(e.type === "gate.waived" ? { previous: e.payload.previousResult } : {}),
        };
      }
      break;
    }
    case "autonomy.audit_sampled":
      s.auditSample = e.payload;
      break;
    case "effect.fenced": {
      const p = e.payload;
      const a = s.approvals[p.approvalId];
      const fx = s.effects[p.idempotencyKey];
      if (a && fx) {
        a.status = "invalidated";
        fx.status = "fenced";
        s.approvalRecheck = {
          approvalStage: a.stage.id,
          effectStage: fx.stage.id,
          fenced: fencedHumanFallback(p),
        };
      }
      break;
    }
    case "approval.requested": {
      const p = e.payload;
      // The first request names the approval. The server's read model
      // (`server/src/projection.ts`) and the approvals reducer (`approvals/src/reduce.ts`) both
      // keep it, and the decide guard reads this fold, so replacing it reopened a decided
      // approval and the same approval could be decided again.
      if (s.approvals[p.approvalId]) break;
      // A dismissal retires votes, but already-receipted guidance still needs an answer.
      const guidance = dismissedPredecessor(s, p.stage)?.guidance;
      s.approvals[p.approvalId] = {
        approvalId: p.approvalId,
        stage: p.stage,
        policy: p.policy,
        bindsTo: p.bindsTo,
        quorum: p.quorum,
        excluded: p.excluded ?? [],
        ...(p.expiresAt === undefined ? {} : { expiresAt: p.expiresAt }),
        status: "open",
        decisions: [],
        ...(guidance?.length && { guidance }),
      };
      if (s.current.kind === "approval" && same(s.current.stage, p.stage))
        s.current.approvalId = p.approvalId;
      break;
    }
    case "approval.decided": {
      const p = e.payload;
      const a = s.approvals[p.approvalId];
      const review =
        p.channel === "github_review"
          ? e.correlationId?.match(/^github-review:(?:(\d+)(?::(.+))?|:(.+))$/)
          : undefined;
      const githubReviewId = review?.[1] ? Number(review[1]) : undefined;
      const githubLogin = review?.[2] ?? review?.[3];
      if (a)
        a.decisions.push({
          ...(githubReviewId !== undefined && { githubReviewId }),
          ...(githubLogin !== undefined && { githubLogin }),
          actor: actorPrincipal(e),
          decision: p.decision,
          channel: p.channel,
          ...(p.group === undefined ? {} : { group: p.group }),
          ...(p.comment === undefined ? {} : { comment: p.comment }),
          ...(p.comments === undefined ? {} : { comments: p.comments }),
          at: e.occurredAt,
        });
      if (p.comment !== undefined || (p.comments?.length ?? 0) > 0)
        s.lastComment = feedbackText(p.comment, p.comments, p.channel);
      if (a && p.decision === "request_changes") {
        a.status = "changes_requested";
        // A dismissed GitHub vote can give the same human fallback stage a fresh approval ID.
        if (s.approvalRecheck?.fenced && s.approvalRecheck.approvalStage === a.stage.id)
          delete s.approvalRecheck;
      }
      if (a && p.decision === "reject") a.status = "rejected";
      break;
    }
    case "approval.auto_approved": {
      const p: ApprovalAutoApprovedPayload = e.payload;
      const a = s.approvals[p.approvalId];
      if (a) {
        a.auto = true;
        if (p.authority) a.authority = p.authority;
      }
      break;
    }
    case "approval.satisfied": {
      const a = s.approvals[e.payload.approvalId];
      if (a) a.status = "satisfied";
      break;
    }
    case "approval.invalidated": {
      const a = s.approvals[e.payload.approvalId];
      if (a) {
        a.status = "invalidated";
        if (e.payload.cause === "approver_ineligible") {
          a.dismissedReview = true;
          const cur = s.current;
          if (cur.kind === "effect" && cur.key && s.effects[cur.key]?.approvalId === a.approvalId)
            s.approvalRecheck = { approvalStage: a.stage.id, effectStage: cur.stage.id };
        }
      }
      break;
    }
    case "approval.expired": {
      const a = s.approvals[e.payload.approvalId];
      // An expiry only closes an approval that is still waiting: the timer can fire after the
      // decision (its cancel is a separate event, and a late expiry can arrive after it), and a
      // satisfied approval must not become expired. The approvals reducer guards this the same way.
      if (a?.status !== "open") break;
      a.status = "expired";
      break;
    }
    case "approval.escalated": {
      // The escalation's people may decide too: every group gains them, never an excluded one.
      const a = s.approvals[e.payload.approvalId];
      if (a?.status !== "open") break;
      const account = (p: Principal) =>
        `${p.kind === "user" || p.kind === "bot" ? "account" : p.kind}:${p.id.toLowerCase()}`;
      const barred = new Set(a.excluded.map(account));
      const added = e.payload.to.filter((p) => p.kind === "user" && !barred.has(account(p)));
      if (added.length === 0) break;
      a.quorum = a.quorum.map((q) => {
        const eligible = [...(q.eligible ?? [])];
        for (const p of added)
          if (!eligible.some((x) => x.kind === p.kind && x.id === p.id)) eligible.push(p);
        return { ...q, eligible };
      });
      break;
    }
    case "effect.requested": {
      const p: EffectRequestedPayload = e.payload;
      const before = s.effects[p.idempotencyKey];
      // Only success is protected: `requestAgain()` re-requests the same key on purpose when a
      // person retries a failure, and that must still reset the record. Replacing a succeeded one
      // made the run forget the result (a merge, a published artifact) and counted another try,
      // and `decide/live-effects.ts` reads the merge from this record.
      if (before?.status === "succeeded") break;
      s.effects[p.idempotencyKey] = {
        key: p.idempotencyKey,
        stage: p.stage,
        effect: p.effect,
        kind: p.kind,
        ...(p.approvalId === undefined ? {} : { approvalId: p.approvalId }),
        ...(p.artifactHash === undefined ? {} : { artifactHash: p.artifactHash }),
        ...(p.params === undefined ? {} : { params: p.params }),
        status: "requested",
        tries: (before?.tries ?? 0) + 1,
        ...(before?.unknownAfter === undefined ? {} : { unknownAfter: before.unknownAfter }),
      };
      if (isIssueStatus(s.effects[p.idempotencyKey] as EffectRecord, s.runId))
        s.issueStatusRevision = p.stage.attempt;
      else if (s.current.kind === "effect" && same(s.current.stage, p.stage))
        s.current.key = p.idempotencyKey;
      break;
    }
    case "effect.started": {
      const fx = s.effects[e.payload.idempotencyKey];
      // An effect that already succeeded is done: a start recorded after the success must not put it
      // back in flight, count another attempt, or move the calendar entry it recorded. A retry
      // re-requests the effect first, and `effect.requested` resets the record itself, so no
      // legitimate transition needs this one.
      if (!fx || fx.status === "succeeded") break;
      if (e.payload.calendar) {
        fx.calendar = e.payload.calendar;
        fx.calendarStartId = e.id;
      }
      fx.status = "started";
      fx.starts = (fx.starts ?? 0) + 1;
      break;
    }
    case "effect.succeeded": {
      const fx = s.effects[e.payload.idempotencyKey];
      if (fx) {
        fx.status = "succeeded";
        fx.succeededAt = e.occurredAt;
        if (e.payload.result !== undefined) fx.result = e.payload.result;
        if (e.payload.externalUrl !== undefined) fx.externalUrl = e.payload.externalUrl;
        if (isForgeEffect(fx.effect, "merge_change")) merge(s, fx, e.occurredAt);
      }
      break;
    }
    case "effect.failed": {
      const fx = s.effects[e.payload.idempotencyKey];
      if (fx) {
        // An effect that already succeeded is done. A retry re-requests the same key and the
        // failure carries no attempt, so a late failure of an earlier try would otherwise mark a
        // merge that landed as failed, and the scheduler would run the effect again.
        if (fx.status === "succeeded") break;
        fx.status = "failed";
        fx.error = e.payload.error;
        fx.retryable = e.payload.retryable;
        if (e.payload.error.code === "outcome_unknown") fx.unknownAfter = fx.tries;
      }
      break;
    }
    case "timer.set": {
      const p = e.payload;
      // `open` is the only record of whether a deadline still stands: the coordinator schedules the
      // timers it sees open, and `timerFired` acts on whatever the log has. A timer that already
      // fired or was canceled stays closed. Every timer id carries its attempt or a counter
      // (`:queue:<attempt>`, `:approval:<n>`, `:admit:<seq>`), so a set of a closed id is never a
      // deliberate re-arm.
      // The sequence advances even for a closed id: ids minted later come from it, so a replay that
      // undercounted it could mint one that an earlier timer already recorded.
      s.timerSeq++;
      const known = s.timers[p.timerId];
      if (known && !known.open) break;
      s.timers[p.timerId] = {
        timerId: p.timerId,
        purpose: p.purpose,
        fireAt: p.fireAt,
        ...(p.approvalId === undefined ? {} : { approvalId: p.approvalId }),
        ...(p.stage === undefined ? {} : { stage: p.stage }),
        open: true,
      };
      // A connection check's timer asks for the check; it bounds no wait.
      const check = parsePreflightTimer(p.timerId);
      const merge = check ? undefined : parseIntegrateTimer(p.timerId);
      const paths = check || merge ? undefined : parseConflictTimer(p.timerId);
      const spawn = check || merge || paths ? undefined : parseSpawnTimer(p.timerId);
      if (spawn) {
        // A spawn stage's children, asked of the outbox; it bounds no wait.
        const plan = s.spawned?.[iterationPath(spawn.stage)];
        if (plan) plan.request = { timer: p.timerId, n: spawn.n };
      } else if (paths) {
        // A branch waits for the reservation in its way to end; the timer bounds no wait of the
        // run's.
        const b = s.fanout?.branches.find((x) => x.branch === paths.branch);
        if (b && b.phase === "ready") {
          b.phase = "blocked";
          b.conflict = { paths: [], ...b.conflict, timer: p.timerId };
        }
      } else if (check)
        s.preflight = {
          stage: check.stage,
          timer: p.timerId,
          checks: check.n,
          delayMs: Math.max(0, Date.parse(p.fireAt) - Date.parse(e.occurredAt)),
        };
      else if (merge) {
        // A merge of the fanout's branches, asked of the outbox; it bounds no wait either.
        if (s.fanout && same(s.fanout.stage, merge.stage))
          s.fanout.integration = { timer: p.timerId, n: merge.n };
      } else if (p.purpose === "wait" || p.purpose === "input_expiry") {
        if (
          p.approvalId === undefined &&
          !p.timerId.includes(":retry:") &&
          !p.timerId.includes(":stage-wait:") &&
          !p.timerId.includes(":loop:") &&
          !p.timerId.includes(":loop-finish:") &&
          !p.timerId.includes(":loop-expiry:")
        )
          s.waitTimer = p.timerId;
      }
      if (p.purpose === "revert_watch")
        s.revertWatch = {
          until: s.revertWatch?.until ?? p.fireAt,
          tries: (s.revertWatch?.tries ?? 0) + 1,
        };
      break;
    }
    case "fanout.started": {
      const p = e.payload;
      const attempts = { ...s.branchAttempts };
      s.fanout = {
        stage: p.stage,
        share: p.share,
        partitioned: p.branches.some((b) => b.partition !== undefined),
        branches: p.branches.map((b) => {
          const attempt = (attempts[b.branch] ?? 0) + 1;
          attempts[b.branch] = attempt;
          return {
            branch: b.branch,
            gitBranch: b.gitBranch,
            ...(b.partition === undefined ? {} : { partition: b.partition }),
            attempt,
            phase: "ready",
            errorRetries: 0,
            artifacts: {},
          };
        }),
      };
      s.branchAttempts = attempts;
      s.current = { kind: "fanout", stage: p.stage };
      break;
    }
    case "fanout.branch_completed": {
      const p = e.payload;
      const b = branchOf(s, p.stage);
      if (!b) break;
      b.phase = "done";
      b.outcome = p.outcome;
      delete b.lease;
      if (p.artifactHash !== undefined) b.artifactHash = p.artifactHash;
      if (p.summary !== undefined) b.summary = p.summary;
      if (p.metrics !== undefined) b.metrics = { ...p.metrics };
      if (p.disqualifiedBy !== undefined) b.disqualifiedBy = p.disqualifiedBy;
      // A pass that never ran (a fanout without gates) isn't one.
      const pass = b.passId === undefined ? undefined : s.passes[b.passId];
      if (pass && pass.gates === undefined && Object.keys(pass.results).length === 0) {
        delete s.passes[pass.passId];
        delete b.passId;
      }
      break;
    }
    case "fanout.selected": {
      const p = e.payload;
      const f = s.fanout;
      if (!f || !same(f.stage, p.stage)) break;
      f.selected = {
        strategy: p.strategy,
        kept: p.kept.map((k) => k.branch),
        ...(f.stage.iteration !== undefined && p.objectives && { objectives: p.objectives }),
      };
      for (const k of p.kept) {
        const b = f.branches.find((x) => x.branch === k.branch);
        if (b) b.kept = true;
      }
      // The first kept branch's outputs become the fanout's own, recorded under its stage, or
      // not when the run already had that content (P2-R1b 5): either way the fanout produced them.
      const best = f.branches.find((x) => x.branch === p.kept[0]?.branch);
      for (const a of Object.values(best?.artifacts ?? {}))
        bindProduced(s, p.stage.id, a.name, a.hash);
      for (const d of p.dropped) {
        const b = f.branches.find((x) => x.branch === d.branch);
        if (b) b.dropped = d.reason;
      }
      break;
    }
    case "fanout.integrated": {
      const p = e.payload;
      const f = s.fanout;
      if (!f || !same(f.stage, p.stage)) break;
      f.integrated = {
        outcome: p.outcome,
        ...(p.artifactHash === undefined ? {} : { artifactHash: p.artifactHash }),
        ...(p.conflictPaths === undefined ? {} : { conflictPaths: [...p.conflictPaths] }),
      };
      if (p.artifactHash !== undefined && p.stats !== undefined)
        s.mergeStats = {
          ...s.mergeStats,
          [p.artifactHash]:
            p.stats === "unknown"
              ? "unknown"
              : {
                  paths: [...p.stats.paths],
                  linesChanged: p.stats.linesChanged,
                  filesChanged: p.stats.filesChanged,
                },
        };
      break;
    }
    case "blackboard.note_appended": {
      const p = e.payload;
      s.blackboard = {
        notes: [
          ...(s.blackboard?.notes ?? []),
          { noteId: p.noteId, branch: p.branch, text: p.text, digest: p.digest, at: e.occurredAt },
        ],
        digest: p.digest,
      };
      break;
    }
    case "preview.opened": {
      const p = e.payload;
      if (s.previews?.some((x) => x.previewId === p.previewId)) break;
      // Its worker reported it failed: an opening the failure overtook opens nothing.
      if (s.failedPreviews?.[p.leaseId]?.includes(p.previewId)) break;
      s.previews = [
        ...(s.previews ?? []),
        {
          previewId: p.previewId,
          stage: p.stage,
          leaseId: p.leaseId,
          port: p.port,
          url: p.url,
          node: p.node,
          openedAt: e.occurredAt,
        },
      ];
      break;
    }
    case "preview.closed": {
      const { previewId, reason } = e.payload;
      const left = (s.previews ?? []).filter((p) => p.previewId !== previewId);
      if (left.length > 0) s.previews = left;
      else delete s.previews;
      const leaseId = reason === "failed" ? parsePreviewId(previewId)?.leaseId : undefined;
      if (leaseId !== undefined && !s.failedPreviews?.[leaseId]?.includes(previewId))
        s.failedPreviews = {
          ...s.failedPreviews,
          [leaseId]: [...(s.failedPreviews?.[leaseId] ?? []), previewId],
        };
      break;
    }
    case "session.guidance_sent": {
      const p = e.payload;
      // It waits under the lease its attempt holds now; an attempt with none takes no guidance.
      const leaseId = agentAttempt(s, p.stage)?.lease?.leaseId;
      if (leaseId === undefined || s.guidance?.some((g) => g.guidanceId === p.guidanceId)) break;
      s.guidance = [
        ...(s.guidance ?? []),
        {
          guidanceId: p.guidanceId,
          stage: p.stage,
          leaseId,
          message: p.message,
          mode: p.mode,
          from: actorPrincipal(e),
          at: e.occurredAt,
        },
      ];
      break;
    }
    case "session.guidance_delivered": {
      const left = (s.guidance ?? []).filter((g) => g.guidanceId !== e.payload.guidanceId);
      if (left.length > 0) s.guidance = left;
      else delete s.guidance;
      break;
    }
    case "timer.fired":
    case "timer.canceled": {
      const t = s.timers[e.payload.timerId];
      if (t) {
        t.open = false;
        if (e.type === "timer.fired" && t.timerId.startsWith("wait:stage-wait:"))
          t.waitFiredId = e.id;
      }
      if (s.waitTimer === e.payload.timerId) delete s.waitTimer;
      // The reservation in a branch's way has ended, or a person retried: it is offered again.
      const waited = s.fanout?.branches.find(
        (b) => b.phase === "blocked" && b.conflict?.timer === e.payload.timerId,
      );
      if (waited) waited.phase = "ready";
      break;
    }
    default:
      break;
  }
  foldWait(s, e);
  foldLoop(s, e);
  return s;
}

/**
 * A merge effect's result: queued (the run waits for the queue), or merged (the change landed).
 * The effector reports `{ number, url, headSha, status, mergeSha }`; older or scripted ones
 * `{ merged: true, sha }`.
 */
function merge(s: RunView, fx: EffectRecord, at: string) {
  const r = fx.result ?? {};
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
  const number = typeof r.number === "number" ? r.number : undefined;
  if (r.status === "queued") {
    if (s.current.kind === "effect" && s.current.key === fx.key)
      s.current.queued = { since: at, ...(number === undefined ? {} : { number }) };
    return;
  }
  const sha = str(r.mergeSha) ?? str(r.sha);
  if (sha === undefined) return;
  const change = s.versions.find((v) => v.hash === fx.artifactHash);
  const url = str(r.url);
  s.merged = {
    sha,
    headSha: str(r.headSha) ?? change?.git?.commit ?? sha,
    at,
    ...(fx.artifactHash === undefined ? {} : { changeHash: fx.artifactHash }),
    ...(number === undefined ? {} : { number }),
    ...(url === undefined ? {} : { url }),
    effectKey: fx.key,
  };
}

/** The first fold step: `run.created` after `work_item.created` fills in the pinned config. */
export function reduceRunCreated(view: RunView | null, envelope: EventEnvelope): RunView | null {
  const e = envelope as FactoryEvent;
  if (e.type !== "run.created" || view === null || view.configDigest !== "")
    return reduceRun(view, envelope);
  return {
    ...structuredClone(view),
    runId: e.payload.runId,
    lastEventId: e.id,
    template: e.payload.template,
    configDigest: e.payload.configDigest,
    params: (e.payload.params ?? {}) as Record<string, unknown>,
    initiator: e.payload.initiator,
    createdAt: e.occurredAt,
    ...(e.payload.limits === undefined ? {} : { limits: e.payload.limits }),
    ...(e.payload.groups === undefined ? {} : { groups: [...e.payload.groups] }),
    ...(e.payload.parentRunId === undefined ? {} : { parentRunId: e.payload.parentRunId }),
    ...(e.payload.inputs && { inputs: e.payload.inputs }),
    ...(e.payload.riskFloor === undefined ? {} : { riskFloor: e.payload.riskFloor }),
  };
}

/** The full fold: what the `run` projection's reducer does. */
function bindRestrictedOutput(s: RunView, record: ArtifactRecord) {
  record.sensitivity = "restricted";
  if (record.stage.branch !== undefined) {
    const branch = branchOf(s, record.stage);
    if (branch) branch.artifacts[record.name] = record;
    return;
  }
  s.artifacts[record.name] = record;
  s.versions.push(record);
  bindProduced(s, record.stage.id, record.name, record.hash);
}

export function resolveRestrictedOutputs(view: RunView, config: CompiledWorkflow) {
  if (!view.restrictedOutputs?.length) return view;
  const resolved = structuredClone(view);
  for (const { handle, at } of view.restrictedOutputs)
    bindRestrictedOutput(resolved, restrictedArtifactReplay(handle, config, at));
  delete resolved.restrictedOutputs;
  return resolved;
}
export function foldRun(view: RunView | null, envelope: EventEnvelope) {
  return foldConfiguredRun(view, envelope);
}
export function foldConfiguredRun(
  view: RunView | null,
  envelope: EventEnvelope,
  config?: CompiledWorkflow,
): RunView | null {
  if (view && config) view = resolveRestrictedOutputs(view, config);
  return envelope.type === "run.created"
    ? reduceRunCreated(view, envelope)
    : reduceRun(view, envelope, config);
}

export function isTerminal(view: RunView | null): boolean {
  return view !== null && TERMINAL.has(view.status);
}

/**
 * The most recently opened pull request on `forge` (default GitHub). A closed PR may have been
 * replaced on a later attempt. Its number is only meaningful on its own forge (#94): a GitLab
 * merge request 100 is not GitHub pull request 100, so GitHub's readers never see it.
 */
export function latestPull(
  view: RunView,
  forge: string = DEFAULT_OBSERVED_FORGE,
): { number: number; url?: string } | undefined {
  const result = Object.values(view.effects).findLast(
    (fx) =>
      isForgeEffect(fx.effect, "open_change") &&
      effectForge(fx.effect) === forge &&
      fx.status === "succeeded" &&
      typeof fx.result?.number === "number",
  )?.result;
  if (typeof result?.number === "number")
    return {
      number: result.number,
      ...(typeof result.url === "string" ? { url: result.url } : {}),
    };
}

/**
 * The number of the pull request `effect` acts on: the latest one opened on that effect's own
 * forge (#94). A merge on GitLab reads GitLab's merge request, never a GitHub pull request of a
 * mixed-forge run; an effect on no known forge has none.
 */
export function pullNumberFor(view: RunView, effect: string | undefined): number | undefined {
  const forge = effectForge(effect);
  return forge === undefined ? undefined : latestPull(view, forge)?.number;
}

/**
 * The merge effect that `merged` records: the one it names, else the one that landed
 * `merged.sha` (two forges can land the same commit, so the name comes first), else the latest
 * succeeded merge that landed, or GitHub's (a queued merge confirmed by the observer carries no
 * landed commit; another forge's queued receipt that `merged` doesn't name never landed it). Its
 * forge is the forge the change landed on (#94).
 */
export function mergeEffectOf(view: RunView): EffectRecord | undefined {
  const merged = view.merged;
  if (!merged) return undefined;
  const named = merged.effectKey === undefined ? undefined : view.effects[merged.effectKey];
  if (named && isForgeEffect(named.effect, "merge_change")) return named;
  const merges = Object.values(view.effects).filter(
    (fx) => isForgeEffect(fx.effect, "merge_change") && fx.status === "succeeded",
  );
  return (
    merges.findLast((fx) => (fx.result?.mergeSha ?? fx.result?.sha) === merged.sha) ??
    merges.findLast(
      (fx) => fx.result?.status !== "queued" || effectForge(fx.effect) === DEFAULT_OBSERVED_FORGE,
    )
  );
}

/** Records that `stage` produced `hash` under `name` (`RunView.produced`). */
function bindProduced(s: RunView, stage: string, name: string, hash: string) {
  s.produced = { ...s.produced, [stage]: { ...s.produced?.[stage], [name]: hash } };
}

/**
 * The change a `gate` stage checks, as its `stage.submitted` named it (P2-R1 H1): the version of
 * its declared input when it started. Undefined for a stage that named none.
 */
export function gateInputOf(view: RunView, stageId: string): ArtifactRecord | undefined {
  const bound = view.gateInputs?.[stageId];
  return bound === undefined
    ? undefined
    : view.versions.find((v) => v.hash === bound.hash && v.name === bound.name);
}

export function latestAppliedEffect(view: RunView) {
  return Object.values(view.effects).findLast(
    (fx) =>
      fx.kind === "effector" &&
      fx.status === "succeeded" &&
      fx.artifactHash &&
      view.versions.some((v) => v.hash === fx.artifactHash && v.type !== "git/change"),
  );
}

/** The current change artifact (the newest `git/change`), if any. */
export function currentChange(view: RunView): ArtifactRecord | undefined {
  return Object.values(view.artifacts)
    .filter((a) => a.type === "git/change")
    .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt))
    .at(-1);
}
