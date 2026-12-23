/**
 * HTTP API v0 between `factory up` (@agentrail/server) and its clients (the web app, the Mac
 * app). Owned by the lead (docs/phase-1/plan.md, "Shared contracts").
 *
 * Milestone 1a: read runs and their gate evidence, follow events live, re-run a gate.
 * Milestone 1b (Wave 5) adds, without changing anything above: work items and the New work item
 * form, the cost estimate, decisions on approvals (plan review included), answers to an agent's
 * question, guidance, cancel, retry, waivers and revert, blobs (plans, transcripts, logs) and the
 * read-only workflows view. The prefix stays `/api/v0`: the server and its clients ship together,
 * so the API grows additively until a third-party client needs a frozen version.
 *
 * Phase 2 (docs/phase-2/plan.md, P2-00) adds, again without changing anything above: who the
 * viewer is and what they may do (`MeResponse`'s roles, ADR-0015), the node serving the request
 * (`HealthResponse.node`: solo, coordinator or read replica, ADR-0013), the team directory and the
 * node list (`TEAM_API_ROUTES`), 401/403/503 refusals (`AccessError`), the event disclosure table
 * (`EventDisclosureRule`), and `retry`'s optional `effect`. Peer sync and workers don't use this
 * API: they speak `@agentrail/sync`'s protocol on its own listener.
 *
 * Wave 4-0 (P2-00d; ADR-0019, ADR-0020) adds, again without changing anything that exists: the
 * team policy, spend windows, a run's previews and live session, and the findings reports
 * (`TEAM_API_ROUTES`); `guide`'s optional `live` and `retry`'s optional `overBudget`; and the
 * ledger's `group` query parameter.
 *
 * Rules every route follows:
 * - JSON bodies. Errors are `{ ok: false, error, code? }` with a 4xx/5xx status. A refused action
 *   is a 409 whose `code` says why (`ActionRefusal`).
 * - The server binds 127.0.0.1 by default and rejects requests whose Host header isn't
 *   `127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding).
 * - Non-GET requests must carry an Origin header equal to the server's own origin (CSRF).
 * - SSE streams send `id: <event id>` and `data: <FactoryEvent JSON>`, and a `: keepalive`
 *   comment every 15 s. A stream resumes after the event named by the `Last-Event-ID` header
 *   or, for a browser's first connection (EventSource can't set headers), the `lastEventId`
 *   query parameter, with no gaps or duplicates. Without either it starts at the beginning of
 *   the log. A malformed id is a 400; an id the log doesn't hold is a 410 (reload, then
 *   reconnect).
 * - Snapshot, then stream: every GET response carries `x-factory-event-head` (EVENT_HEAD_HEADER),
 *   the id of the last event the snapshot includes. Subscribe with that id as `lastEventId` to
 *   continue from the snapshot without a race.
 */
import type {
  ApprovalChannel,
  ApprovalDecidedPayload,
  ArtifactTombstonedV2Payload,
  Binding,
  ContextRecordContent,
  ContextRecordKind,
  ContextScope,
  Decision,
  Directory,
  EvidenceCard,
  FactoryEvent,
  FindingsReportInboxItem,
  GithubIdentity,
  Group,
  Identity,
  InboxItem,
  LedgerEntry,
  PreviewView,
  Principal,
  PublicDirectory,
  ReviewLink,
  Role,
  RunId,
  RunSummary,
  Sha256,
  SpendScope,
  StageInstance,
  TeamPolicy,
  Timestamp,
  User,
  WorkItem,
} from "./generated/index.ts";
import { isBoundedText, isClosedArray, isPlainClosedRecord } from "./mobile.ts";

export const API_PREFIX = "/api/v0";

/** Why an action was refused (409). */
export type ActionRefusal =
  /** The actor may not decide this approval (not an approver, or excluded). */
  | "not_eligible"
  /** What the actor saw is no longer the current version: reload and look again. */
  | "stale_binding"
  /** The run is not in a state where this action applies. */
  | "not_applicable"
  /** The approval already has this actor's decision, or is closed. */
  | "already_decided"
  /** The policy doesn't offer this decision or channel, or an `edit` came without its version. */
  | "invalid_decision"
  /** A waiver or rejection needs a written reason (at least 10 characters). */
  | "reason_required"
  /** Separation of duties: the actor is the requester, the agent or the last pusher. */
  | "separation_of_duties";

export type ApiError = { ok: false; error: string; code?: ActionRefusal };

/** Response header on GET routes: the last event id the snapshot includes. */
export const EVENT_HEAD_HEADER = "x-factory-event-head";

/** GET health */
export type HealthResponse = {
  ok: true;
  version: string;
  mode: "local";
  /**
   * What this server can do beyond reading runs: `verify` (verify-only runs and `rerun_gate`),
   * `agents` (agent runs: work items, the estimate, decisions and every other action). Absent on
   * an older server: probe as before.
   */
  capabilities?: ("verify" | "agents")[];
  /** Phase 2: the node that answered (`NodeView`). Absent: a Phase 1 server, which is solo. */
  node?: NodeView;
};

/**
 * GET me: the local owner in solo mode. Phase 2 adds the viewer's mode, roles and permitted
 * actions (`MeView`, all optional), so a bare `Principal` is still a valid answer.
 */
export type MeResponse = Principal & MeView;

/** GET runs: newest first. */
export type RunsResponse = RunSummary[];

/** GET runs/:id (404 with ApiError when unknown). */
export type RunDetailResponse = {
  sandbox?: { leaseId: string; commandControl: true; control?: ControlView };
  run: RunSummary;
  /** One card per artifact version, newest first. The first is the current one. */
  evidence: EvidenceCard[];
  /** The run's events in log order, for the Timeline tab. */
  events: FactoryEvent[];
  /** Agent runs (Milestone 1b). Absent for verify-only runs. */
  workItem?: WorkItem;
  /** Every artifact the run produced, oldest first: triage results, plans, changes. */
  artifacts?: ArtifactView[];
  /** Every approval the run opened, oldest first. The open one, if any, is last. */
  approvals?: ApprovalView[];
  /** The question the run is waiting on, when it is `awaiting_input`. */
  question?: QuestionView;
  /** The estimate made before the run started, to compare with `run.cost`. */
  estimate?: CostEstimate;
  /** The run's budgets (`run.created`'s `limits`), to show spend against them. */
  limits?: { maxCostUsd?: number; maxMinutes?: number; maxGateRetries?: number };
  /** Each agent stage attempt's transcript (harness events, JSON lines), fetched from `blob`. */
  transcripts?: { stage: StageInstance; hash: Sha256 }[];
};

/** One artifact a stage produced. Content artifacts are fetched from `blob` by `hash`. */
export type ArtifactView = {
  availability?: ContentAvailability;
  name: string;
  /** `factory/triage`, `text/spec` or `git/change`. */
  type: string;
  hash: Sha256;
  mediaType?: string;
  stage: StageInstance;
  createdAt: string;
  /** For `git/change`. */
  git?: { repo: string; ref: string; baseSha: string; headSha: string };
  /** Set once an effector opened a pull request for it. */
  pullRequest?: { number: number; url: string };
  /** Set when a newer version replaced it. */
  supersededBy?: Sha256;
};

/** One approval, with what the current viewer may do about it. */
export type ApprovalView = {
  approvalId: string;
  stage: StageInstance;
  policy: string;
  bindsTo: Binding[];
  status: "open" | "satisfied" | "changes_requested" | "rejected" | "expired" | "invalidated";
  quorum: { group: string; required: number; approvals: number; eligible: Principal[] }[];
  excluded: Principal[];
  decisions: {
    actor: Principal;
    decision: Decision;
    channel: ApprovalChannel;
    comment?: string;
    comments?: PlanComment[];
    at: string;
  }[];
  expiresAt?: string;
  /**
   * Whether the viewer (`me`) may decide it now; `refusal` says why not. `canWithdraw`: the
   * viewer is the requester, who may withdraw the request (a `reject` with a reason) even though
   * separation of duties keeps them from approving.
   */
  viewer: { canDecide: boolean; refusal?: ActionRefusal; canWithdraw?: boolean };
  /**
   * What the policy asks of a decision, so the screen can collect it before submitting: a
   * written reason (`require.reason`, at least 10 characters), the decisions it offers, and the
   * channels it accepts (a web-only policy ignores GitHub reviews). Absent: no constraints shown.
   */
  rules?: {
    reason?: boolean;
    decisions?: Decision[];
    channels?: ApprovalChannel[];
  };
};

/** A comment on a plan, anchored to a line of the plan's Markdown when it has one. */
export type PlanComment = NonNullable<ApprovalDecidedPayload["comments"]>[number];

export type DiffLineComment = {
  /** Repository-relative path (validated: no traversal, no NUL). */
  path: string;
  side: "old" | "new";
  line: number;
  endLine?: number;
  body: string;
  artifactHash?: Sha256;
};

export function isRepositoryRelativePath(path: unknown): path is string {
  return (
    isBoundedText(path, 4096) &&
    !/^[A-Za-z]:/.test(path) &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function isDiffLineComment(value: unknown): value is DiffLineComment {
  if (!isPlainClosedRecord(value, ["path", "side", "line", "body"], ["endLine", "artifactHash"]))
    return false;
  const { path, side, line, body, endLine, artifactHash } = value;
  return (
    isRepositoryRelativePath(path) &&
    (side === "old" || side === "new") &&
    typeof line === "number" &&
    Number.isSafeInteger(line) &&
    line > 0 &&
    (!Object.hasOwn(value, "endLine") ||
      (typeof endLine === "number" && Number.isSafeInteger(endLine) && endLine >= line)) &&
    isBoundedText(body, 4000) &&
    (!Object.hasOwn(value, "artifactHash") ||
      (typeof artifactHash === "string" && /^sha256:[a-f0-9]{64}$/.test(artifactHash)))
  );
}

export function parseDiffLineComments(value: unknown): DiffLineComment[] | undefined {
  if (isClosedArray(value, 100, isDiffLineComment)) return value;
}

export type QuestionView = {
  questionId: string;
  stage: StageInstance;
  question: string;
  options?: string[];
  askedAt: string;
  /** Who is asked to answer. */
  owner: Principal;
};

/**
 * What a run is expected to cost, before it starts. `basis` says where the numbers come from:
 * finished runs of the same workflow and task class, or list prices when there are too few.
 */
export type CostEstimate = {
  usd: { low: number; expected: number; high: number };
  minutes: { low: number; expected: number; high: number };
  basis: { kind: "history"; runs: number; class?: string } | { kind: "prices"; note: string };
  byStage: { stage: string; usd: number; minutes: number }[];
};

/** GET inbox: in v0 only gate asks (inconclusive results, blocked runs). */
export type InboxResponse = InboxItem[];

/**
 * GET ledger: every ledger entry, sorted by id (the same order `@agentrail/ledger` exports).
 * Optional `from` and `to` query parameters (RFC 3339) keep entries whose run finished in that
 * window. Insights are computed from these entries with `@agentrail/ledger`'s pure functions.
 *
 * Wave 4-0 (P2-44): an optional `group` query parameter (a directory group id, repeatable) keeps
 * the entries whose `groups` name one of them, for Insights by group. Each entry's `groups` are the
 * groups owning its repository when its run finished; solo mode has none, so `group` matches
 * nothing there.
 */
export type LedgerResponse = LedgerEntry[];

/**
 * POST runs/:id/actions. Accepted actions answer 202 (they run asynchronously; the result
 * arrives as events). 409 with a `code` means the action was refused. 501 means this server has
 * no handler for the kind (a verify-only server handles only `rerun_gate`).
 *
 * Every action carries what the person saw, so a decision never lands on a version they didn't
 * look at: approvals carry `bindsTo`, waivers carry `artifactHash`. The request may carry an
 * `Idempotency-Key` header; a retried request with the same key lands once.
 */
export type RunActionRequest =
  | { kind: "rerun_gate"; gate?: string }
  /** Approve, request changes or reject an approval: plan review and change review alike. */
  | {
      kind: "decide";
      approvalId: string;
      decision: Extract<Decision, "approve" | "request_changes" | "reject">;
      bindsTo: Binding[];
      /** Required for `request_changes` and `reject`. Sent to the agent on `request_changes`. */
      comment?: string;
      /** Plan review: comments anchored to lines of the plan. */
      comments?: PlanComment[];
      diffComments?: DiffLineComment[];
    }
  /** Answer the question the agent asked. */
  | { kind: "answer"; questionId: string; text: string }
  /**
   * Send the agent back to work with guidance (does not use a gate retry). Wave 4-0 (ADR-0020):
   * with `live`, guidance for the agent attempt running now, recorded as `session.guidance_sent`
   * and delivered into its session (`interrupt`: stop the running turn first; `next_turn`: when it
   * ends). Live guidance needs a running attempt (otherwise 409 `not_applicable`), comes only from
   * the run's steerers, and is at most 4,000 characters. Without `live`, as before.
   */
  | {
      kind: "guide";
      message: string;
      live?: "interrupt" | "next_turn";
      diffComments?: DiffLineComment[];
      attachments?: {
        mediaType: "image/png" | "image/jpeg" | "image/webp" | "text/markdown";
        label?: string;
        dataBase64: string;
      }[];
    }
  /**
   * Try again after a block or a failed stage. Phase 2 (ADR-0018): with `effect`, re-request that
   * effect under its own idempotency key, after its outcome was unknown (`outcome_unknown`): its
   * lookup runs first, so it finds the earlier result if the first call landed.
   */
  | {
      kind: "retry";
      effect?: string;
      /**
       * Wave 4-0 (ADR-0019): for a run refused at admission (`budget_exceeded` with
       * `blocked.budget`), admit it past that one window, with a reason of at least 10 characters.
       * Only the window's owner: `team_policy.manage` for a group or team window, `runs.act_any`
       * for a workflow or repository window. Recorded on `budget.reserved` as `override`.
       */
      overBudget?: { reason: string };
    }
  | { kind: "cancel"; reason?: string }
  /** Waive a failed gate on this version. Needs an override actor and a reason. */
  | { kind: "waive_gate"; gate: string; artifactHash: Sha256; reason: string }
  /** Settle an inconclusive gate on this version. */
  | { kind: "resolve_gate"; gate: string; artifactHash: Sha256; pass: boolean; reason: string }
  /** Open a revert pull request for the merged change. */
  | { kind: "revert"; reason: string };
export type RunActionResponse = { ok: true } | ApiError;

/** GET work-items: newest first, with the run each one started. */
export type WorkItemsResponse = { workItem: WorkItem; runIds: string[] }[];

/** POST work-items: the New work item form. */
export type WorkItemCreateRequest = {
  title: string;
  body?: string;
  /** "owner/name". Omitted: the factory's only repository, when it has exactly one. */
  repo?: string;
  labels?: string[];
  /** Omitted: the default workflow for web requests. */
  workflow?: string;
  params?: Record<string, unknown>;
};
export type WorkItemCreated = {
  ok: true;
  workItemId: string;
  runId: string;
  /** True when an open work item with the same title and repository already had a run. */
  duplicate: boolean;
};

/** POST estimate: the same body as a new work item. */
export type EstimateRequest = WorkItemCreateRequest;
export type EstimateResponse = CostEstimate;

/** GET workflows: the effective workflows, for the read-only Workflows view. */
export type WorkflowsResponse = {
  name: string;
  version: number;
  digest: Sha256;
  description?: string;
  /** Where it was defined: a repo file, or a pack template it extends. */
  source: { path: string; extends?: string };
  stages: {
    id: string;
    kind: string;
    /** The `when` condition, when the stage is conditional. */
    when?: string;
    agent?: string;
    gates?: string[];
    approval?: string;
    effector?: string;
  }[];
  intake: { source: string; filter?: string }[];
}[];

/** Backwards-compatible subset of the team routes. */
export const TEAM_API_ROUTES = {
  /**
   * GET: the directory (`DirectoryResponse`): `view: "full"`, with identities, for callers who
   * may `read_restricted`; `view: "public"` for everyone else. POST: one change
   * (`DirectoryCommand`), admins only, 202 when accepted. Solo mode answers 404: it has none,
   * except to `TeamInitCommand` on the owner socket, which is how a solo factory gets one.
   */
  users: `${API_PREFIX}/users`,
  /** GET: the workers and replicas the coordinator knows, live (`NodesResponse`). Maintainers. */
  nodes: `${API_PREFIX}/nodes`,
  /** POST a NodeTokenRequest (nodes.manage). The response contains a one-time token. */
  nodeTokens: `${API_PREFIX}/nodes/tokens`,
  /** POST to revoke a device binding (nodes.manage). */
  nodeForget: `${API_PREFIX}/nodes/:id/forget`,
  /**
   * POST, on the owner's 0600 socket only (`factory login`): a one-time code for a browser session
   * as the owner (`LoginCodeResponse`). Any other channel answers 403 `AccessError`. On a
   * coordinator and on a replica alike (ADR-0013 problem 9, ADR-0015).
   */
  loginCode: `${API_PREFIX}/login/code`,
  /**
   * GET `?code=…`, from the browser: exchanges a code from `loginCode` for a session cookie
   * (`HttpOnly`, `SameSite=Strict`, and `Secure` unless the page is on loopback) and redirects to
   * `/`. The session's channel is `owner_session`. A used, expired or unknown code answers 401
   * `AccessError` and opens nothing. Not under `API_PREFIX`: the browser opens it as a page.
   */
  login: "/login",
  /**
   * POST (Phase 2 Wave 3, P2-38 mounts P2-29's `connectionHandler`): connect the MCP server
   * `:server` for yourself (`:scope` `own`, needs `work_items.create`) or for the team (`team`,
   * `connections.manage`), in the browser (`:flow` `browser`) or with the device flow (`device`).
   * The answer streams `ConnectEvent`s, one JSON object per line, until it ends.
   *
   * Wave 3b: the browser flow's callback listens on the coordinator's own loopback, so only a
   * caller on the coordinator host may use it (the owner socket, a `factory login` session, or
   * solo mode's loopback). Anyone else gets 403 `AccessError` for `browser` and uses `device`;
   * `ConnectionsResponse.flows` says which this caller may use. In solo mode the same routes
   * answer on loopback, the caller being the owner, and `own` and `team` are the same grant.
   */
  connect: `${API_PREFIX}/connections/:server/:scope/:flow`,
  /** GET: the MCP servers this factory can connect, and the caller's and the team's connections (`ConnectionsResponse`). */
  connections: `${API_PREFIX}/connections`,
  /**
   * POST a `FactoryMcpSessionRequest` (Wave 3b): a Factory MCP session for one run, for the
   * owner's own MCP client (`factory mcp session`). On the owner's 0600 socket in team mode, on
   * loopback in solo mode; any other channel answers 403 `AccessError`. 201,
   * `FactoryMcpSessionResponse`; 404 for an unknown or finished run. The bearer is shown once and
   * kept only as a digest.
   */
  factoryMcpSessions: `${API_PREFIX}/factory-mcp/sessions`,
  /**
   * POST a `FactoryMcpSessionRevoke` (Wave 3c, P2-R3e N5): ends a Factory MCP session and every
   * child it made. The same channels as `factoryMcpSessions`. 204, also for a token already ended
   * or never issued, so the answer says nothing about which tokens exist.
   */
  factoryMcpSessionRevoke: `${API_PREFIX}/factory-mcp/sessions/revoke`,
  /** GET: the coordinator's VAPID public key for web push (`PushKeyResponse`); 404 when web push is off. */
  pushKey: `${API_PREFIX}/push/key`,
  /**
   * POST a `PushSubscriptionRequest` for the caller (201, `PushRegistrationResponse`). A person
   * holds at most 16; a 17th replaces the oldest. Only the caller's own.
   */
  pushSubscriptions: `${API_PREFIX}/push/subscriptions`,
  /** DELETE: one of the caller's own push registrations (204; 404 for anyone else's). */
  pushSubscription: `${API_PREFIX}/push/subscriptions/:id`,
  /**
   * GET (`read`): search the team's context records (`ContextSearchResponse`). Query: `kind`, `path`
   * and `tag` (each repeatable), `repo`, `level`, `run`, `q` (words), `retired` and `superseded`
   * (`true` to include them), `limit` (at most 100), `cursor`. POST a `ContextRecordCreate`: 201,
   * `ContextWriteResponse`; the write is checked against the context permission mapping (P2-28's
   * `accessFor`, until ADR-0015 gains context rows).
   */
  context: `${API_PREFIX}/context`,
  /**
   * GET (`read`): one record with its revisions (`ContextRecordResponse`). POST a
   * `ContextRecordChange` (revise or retire) naming the digest the writer read: 200,
   * `ContextWriteResponse`, or 409 `stale_revision` with the current digest.
   *
   * A write's answer is always the revision and digest that write made, never the head at answer
   * time (Wave 3b, P2-F50). A retried write that changed nothing answers 200 with the revision it
   * matched in the record's history. When that match is ambiguous (the record went A, B, A), it
   * answers 409 `stale_revision` with the current digest, and the writer reads the record again.
   */
  contextRecord: `${API_PREFIX}/context/:id`,
  /**
   * Wave 4-0 (ADR-0019). GET (`read`): the team policy now (`TeamPolicyResponse`; `version` 0
   * before the first). PUT a `TeamPolicyPut` (`team_policy.manage`): 200 `TeamPolicyResponse`;
   * 409 `TeamPolicyRefusal` `stale_policy` when `expect` isn't the current version, with the
   * current one; 422 `invalid_policy` with the schema errors. Solo mode answers 404: it has none.
   */
  teamPolicy: `${API_PREFIX}/team-policy`,
  /**
   * Wave 4-0 (ADR-0019). GET (`read`): every spend window with a limit, today's and this month's,
   * with what is spent and held in it (`BudgetsResponse`).
   */
  budgets: `${API_PREFIX}/budgets`,
  /** Wave 4-0 (ADR-0020). GET (`read`): the run's open previews (`RunPreviewsResponse`). */
  runPreviews: `${API_PREFIX}/runs/:id/previews`,
  /**
   * Wave 4-0 (ADR-0020). GET (`read`), SSE: the running attempt's live harness events
   * (`data: SessionEvent`), redacted by the executor. Live only and never stored: a new stream gets
   * the last events the coordinator holds in memory (at most 1,000 per lease), then live ones; it
   * has no `Last-Event-ID` resume, and it ends when the run has no running attempt. Guidance goes to
   * `runActions` (`guide` with `live`).
   *
   * Wave 5: the stream always ends with one `event: end` message (`SESSION_STREAM_END`, data
   * `{}`) before it closes: at once when the run has no running attempt (200, not 204), and when
   * its last running attempt ends. A client that gets `end` stops and doesn't reconnect; any other
   * close or error is a dropped connection, and the client may reconnect.
   */
  runSession: `${API_PREFIX}/runs/:id/session`,
  /**
   * Wave 4-0 (P2-44). GET (`read`): the findings reports, newest first, at most 12
   * (`FindingsReportsResponse`). The Inbox shows the newest beside the run rows; the report's bytes
   * are `API_ROUTES.blob`.
   */
  findingsReports: `${API_PREFIX}/findings/reports`,
} as const;

/** Route templates. `:id` is a RunId. */
export const API_ROUTES = {
  ...TEAM_API_ROUTES,
  health: `${API_PREFIX}/health`,
  me: `${API_PREFIX}/me`,
  runs: `${API_PREFIX}/runs`,
  run: `${API_PREFIX}/runs/:id`,
  inbox: `${API_PREFIX}/inbox`,
  /** The run ledger, for Insights. */
  ledger: `${API_PREFIX}/ledger`,
  /** SSE: every event, in log order. */
  events: `${API_PREFIX}/events`,
  /** SSE: one run's events. */
  runEvents: `${API_PREFIX}/runs/:id/events`,
  runActions: `${API_PREFIX}/runs/:id/actions`,
  /** GET: work items, newest first. POST: the New work item form (202, `WorkItemCreated`). */
  workItems: `${API_PREFIX}/work-items`,
  /** POST: the cost estimate for a work item that hasn't started (`EstimateRequest`). */
  estimate: `${API_PREFIX}/estimate`,
  /** GET: the effective workflows, read-only. */
  workflows: `${API_PREFIX}/workflows`,
  /** Web Config Studio (ADR-0028): list, read, validate, test intake/router filters, and apply/propose `.factory/` config. */
  configTree: `${API_PREFIX}/config/tree`,
  configFile: `${API_PREFIX}/config/file`,
  configValidate: `${API_PREFIX}/config/validate`,
  configTestFilter: `${API_PREFIX}/config/test-filter`,
  configApply: `${API_PREFIX}/config/apply`,
  /** Benchmark Suites & Pareto Frontier (ADR-0028). */
  benchmarks: `${API_PREFIX}/benchmarks`,
  benchmarkSuite: `${API_PREFIX}/benchmarks/:suite`,
  benchmarkRun: `${API_PREFIX}/benchmarks/:suite/run`,
  benchmarkCases: `${API_PREFIX}/benchmarks/:suite/cases`,
  /** Worktree & sandbox disk resource manager + repo quick commands. */
  resources: `${API_PREFIX}/resources`,
  resourcesPrune: `${API_PREFIX}/resources/prune`,
  quickCommands: `${API_PREFIX}/quick-commands`,
  /**
   * GET: one stored blob by `sha256:<hex>` (a plan, a triage result, a transcript, a log), with
   * its media type. Only blobs a run's events reference are served; anything else is a 404.
   * Wave 4-0: also the two blobs a `findings.reported` event references (the report as Markdown
   * and as JSON), to anyone who may `read`.
   */
  blob: `${API_PREFIX}/blobs/:hash`,
} as const;

// ─── Phase 2: people, roles and nodes (P2-00, revised in P2-00b and P2-00c) ──────────────────────

// ─── Wave 4-0: team policy, budgets, previews, live sessions, findings (P2-00d) ─────────────────

/** GET `TEAM_API_ROUTES.teamPolicy`. */
export type TeamPolicyResponse = {
  /** 0 before the first policy is set. */
  version: number;
  /** SHA-256 of the policy's canonical JSON, as runs pin it. Absent at version 0. */
  digest?: Sha256;
  policy?: TeamPolicy;
  /** Who set it and when, from `team_policy.set`. */
  setBy?: Principal;
  setAt?: Timestamp;
};

/** PUT `TEAM_API_ROUTES.teamPolicy`. */
export type TeamPolicyPut = {
  policy: TeamPolicy;
  /** The version the admin read (0 for the first). Any other current version is `stale_policy`. */
  expect: number;
  reason?: string;
};

/** Advertised by GET team-policy when PUT with dryRun=true can safely preview a candidate. */
export const TEAM_POLICY_DRY_RUN_HEADER = "x-factory-dry-run";

export type TeamPolicyImpact = { repo: string; workflow: string } & (
  | { status: "ok" }
  | { status: "raised"; raised: string[] }
  | { status: "refused"; reasons: string[] }
);

/** PUT team-policy?dryRun=true. Each summary count is over repository/workflow pairs. */
export type TeamPolicyDryRunResponse = {
  dryRun: true;
  impacts: TeamPolicyImpact[];
  summary: Record<TeamPolicyImpact["status"], number>;
};

/** Why a team policy change was refused. */
export type TeamPolicyRefusal = {
  ok: false;
  error: string;
  code: "stale_policy" | "invalid_policy";
  /** For `stale_policy`: the policy as it stands. */
  current?: TeamPolicyResponse;
  /** For `invalid_policy`: what the schema or the policy's own rules refused (a gate kind twice). */
  problems?: { pointer: string; message: string }[];
};

/** One spend window with a limit, as admission sees it now. */
export type BudgetWindowView = {
  scope: SpendScope;
  window: "daily" | "monthly";
  /** The window's bounds: start inclusive, end exclusive (UTC). */
  from: Timestamp;
  to: Timestamp;
  limitUsd: number;
  spentUsd: number;
  /** What open runs still hold in it. */
  reservedUsd: number;
  /** The runs holding part of it now. */
  holders: number;
};

/** GET `TEAM_API_ROUTES.budgets`. */
export type BudgetsResponse = { at: Timestamp; windows: BudgetWindowView[] };

/** GET `TEAM_API_ROUTES.runPreviews`. */
export type ReviewTarget = Pick<ReviewLink, "artifactHash" | "headSha">;
export type StartReview = ReviewTarget & { key: string };
export type ReviewView = ReviewLink & {
  stage: StageInstance;
  requestedBy: Principal;
  state: "queued" | "starting" | "open" | "closed" | "failed";
  expiresAt: number;
  previewId?: string;
  url?: string;
  reason?: string;
};
export type Take = { leaseId: string; key: string };
export type ControlRef = { leaseId: string; controlId: string };
export type ControlView = ControlRef & {
  holder: Principal;
  state: "pausing" | "held" | "closing";
  expiresAt: number;
  maxExpiresAt: number;
};
export type RunCommand = ControlRef & { key: string; command: string };
export type EndControl = ControlRef & { key: string; disposition: "resume" | "submit" };
export type RunPreviewsResponse = { previews: PreviewView[]; reviews?: ReviewView[] };
export type TombstoneInfo =
  | ArtifactTombstonedV2Payload
  | {
      sha256: Sha256;
      reason: "retention" | "manual" | "secret_detected";
      tombstonedAt: Timestamp;
    };
export type ContentAvailability =
  | { state: "live" }
  | { state: "tombstoned"; tombstone: TombstoneInfo };
export type ArtifactTombstonedResponse = {
  ok: false;
  error: { code: "artifact_tombstoned"; tombstone: TombstoneInfo };
};

/**
 * One SSE message of `TEAM_API_ROUTES.runSession`: a harness event of the running attempt, in the
 * normalized form the Trace tab reads. `seq` counts within the lease, so a client sees a gap when
 * the coordinator dropped events.
 */
export type SessionEvent = {
  runId: RunId;
  stage: StageInstance;
  leaseId: string;
  seq: number;
  at: Timestamp;
  /** A normalized harness event (`HarnessEvent` in @agentrail/harness), already redacted. */
  event: { type: string } & Record<string, unknown>;
};

/**
 * Wave 5: the SSE event name of `TEAM_API_ROUTES.runSession`'s last message. Its data is `{}`. It
 * tells a client the session is over, which a dropped connection doesn't.
 */
export const SESSION_STREAM_END = "end";

/** GET `TEAM_API_ROUTES.findingsReports`. */
export type FindingsReportsResponse = FindingsReportInboxItem[];

/** One line of `TEAM_API_ROUTES.connect`'s answer. The last one is `connected` or `error`. */
export type ConnectEvent =
  /** Open `url` (the browser flow) or enter `userCode` at it (the device flow). */
  { prompt: { url: string; userCode?: string } } | { connected: true } | { error: string };

/** A connection the broker holds: a grant for one upstream, for one person or for the team. */
export type ConnectionView = {
  /** The configured server's name: `:server` in `connect`. */
  server: string;
  /** The upstream's canonical resource URI. */
  resource: string;
  /** The caller's own, or the team's (held by the factory's bot). */
  scope: "own" | "team";
  scopes: string[];
  /** RFC 3339, when the grant was stored. */
  connectedAt?: string;
};

/** GET `TEAM_API_ROUTES.connections`. */
export type ConnectionsResponse = {
  /**
   * The servers configured for this factory, connected or not. `grant` (Wave 3b) is whose grant a
   * run uses there (architecture plan §5.6): the team's, or the requester's own when the
   * directory knows them. Absent means `team`.
   */
  servers: { name: string; resource: string; scopes: string[]; grant?: "team" | "requester" }[];
  /** The caller's own connections and the team's. Never anyone else's own. */
  connections: ConnectionView[];
  /**
   * Wave 3b: the connect flows this caller may use. `browser` only on the coordinator host (see
   * `TEAM_API_ROUTES.connect`). Absent means both, as before Wave 3b.
   */
  flows?: ("browser" | "device")[];
};

/** POST `TEAM_API_ROUTES.factoryMcpSessions`. */
export type FactoryMcpSessionRequest = {
  peer?: { transport: "https" | "tailnet"; key: string };
  runId: RunId;
  /** The session's scopes, the Factory MCP's names (`work.claim`, `submit`, …). Default: all. */
  scopes?: string[];
  /** How long the session lives, at most 8 hours. Default 1 hour. */
  ttlSeconds?: number;
};

/** POST `TEAM_API_ROUTES.factoryMcpSessionRevoke`: the bearer to end, as it was issued. */
export type FactoryMcpSessionRevoke = { token: string };

/** The session a `FactoryMcpSessionRequest` made. Shown once; never logged. */
export type FactoryMcpSessionResponse = {
  /** The Factory MCP endpoint, on the coordinator's loopback (`http://127.0.0.1:<port>/mcp`). */
  url: string;
  /** The bearer for `Authorization: Bearer …`: 43 base64url characters. */
  token: string;
  expiresAt: Timestamp;
  scopes: string[];
};

/** GET `TEAM_API_ROUTES.pushKey`: the VAPID public key, base64url, for `PushManager.subscribe`. */
export type PushKeyResponse = { publicKey: string };

/** POST `TEAM_API_ROUTES.pushSubscriptions`: a browser's `PushSubscription.toJSON()`, trimmed. */
export type PushSubscriptionRequest = {
  /** An `https:` push service URL; the server refuses literal private addresses. */
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

export type PushRegistrationResponse = { registrationId: string };

/** Who made a context write, and when. */
export type ContextWriteInfo = {
  /** RFC 3339. */
  at: string;
  /** `user:<id>`, `agent:<id>` or `system:<id>`. */
  by: string;
  /** Set when an agent wrote it in a run: shown as such, and never trusted as a person's (P2-28). */
  runId?: string;
};

/** A context record as the API serves it (P2-28's `ContextRecord`). */
export type ContextRecordView = {
  availability?: ContentAvailability;
  id: string;
  kind: ContextRecordKind;
  revision: number;
  digest: Sha256;
  status: "active" | "retired";
  content: ContextRecordContent;
  created: ContextWriteInfo;
  /** The write that made this revision (a retirement, for a retired record). */
  written: ContextWriteInfo;
  retiredReason?: string;
  /** Active records that supersede this one. Empty: it stands. */
  supersededBy: string[];
};

/** One hit of a context search: a record without its body. */
export type ContextSearchHit = Omit<ContextRecordView, "content"> & {
  title: string;
  scope: ContextScope;
  tags: string[];
  runId?: string;
  /** A short excerpt around the matched words. */
  snippet?: string;
};

/** GET `TEAM_API_ROUTES.context`. */
export type ContextSearchResponse = {
  hits: ContextSearchHit[];
  /** Pass as `cursor` for the next page; absent on the last. */
  next?: string;
};

/** GET `TEAM_API_ROUTES.contextRecord`. */
export type ContextRecordResponse = {
  record: ContextRecordView;
  /** Oldest first. */
  revisions: {
    revision: number;
    digest: Sha256;
    status: "active" | "retired";
    written: ContextWriteInfo;
  }[];
};

/** POST `TEAM_API_ROUTES.context`. */
export type ContextRecordCreate = { kind: ContextRecordKind; content: ContextRecordContent };

/** POST `TEAM_API_ROUTES.contextRecord`: `expect` is the digest the writer read. */
export type ContextRecordChange =
  | { kind: "revise"; expect: Sha256; content: ContextRecordContent }
  | { kind: "retire"; expect: Sha256; reason?: string };

export type ContextWriteResponse = { recordId: string; revision: number; digest: Sha256 };

/**
 * 409 from `TEAM_API_ROUTES.contextRecord`: the record changed since the writer read it (P2-38).
 * `current` is the digest it stands at now, to read again before retrying.
 */
export type ContextStaleRevision = {
  ok: false;
  error: string;
  code: "stale_revision";
  current?: Sha256;
};

/** POST `TEAM_API_ROUTES.loginCode`. */
export type LoginCodeResponse = {
  /** Single use; at least 128 bits of randomness; never logged. */
  code: string;
  /** The page to open: this server's `login` route with the code, e.g. `http://127.0.0.1:4100/login?code=…`. */
  url: string;
  /** RFC 3339. At most 120 s after it was issued. */
  expiresAt: string;
};

/**
 * Something a person may do, as ADR-0015's table names it. The server checks each request against
 * the caller's roles; `MeResponse.can` lists what the viewer may do, so screens hide the rest.
 * Policies still decide who is eligible for an approval: `approvals.decide` only says the viewer
 * may decide approvals at all.
 */
export type AccessAction =
  /** Every GET route, except restricted artifacts and directory identities. */
  | "read"
  /**
   * Blobs and artifacts declared `sensitivity: restricted`, directory identities, and holding a
   * full replica of the log on one's own machine (ADR-0013): whoever holds the log can read all
   * of it.
   */
  | "read_restricted"
  /** POST work-items and estimate. */
  | "work_items.create"
  /** answer, guide, retry and cancel on runs the viewer requested. */
  | "runs.act_own"
  /** answer, guide, retry and cancel on anyone's run. */
  | "runs.act_any"
  /** decide: approve, request changes, reject (subject to the policy's eligibility). */
  | "approvals.decide"
  /** rerun_gate, waive_gate (the override actor) and resolve_gate. */
  | "gates.operate"
  /** revert: open a revert pull request, itself reviewed. */
  | "runs.revert"
  /** Edit `.factory/` through the UI, which opens a pull request. */
  | "workflows.propose"
  /** POST users: users, roles, identities and groups. */
  | "directory.manage"
  /** Team policy floors, team and group budgets. */
  | "team_policy.manage"
  /** The team's MCP connections (2c). A person's own connections need no role beyond requester. */
  | "connections.manage"
  /** Node join tokens and forgetting nodes. */
  | "nodes.manage";

/**
 * How the server learned who the caller is (ADR-0015). Plain loopback proves nothing in team
 * mode: any local process can reach it.
 */
export type AuthChannel =
  /** Solo mode only: a loopback caller is the owner, as in Phase 1. */
  | "loopback"
  /** Team mode: the owner's 0600 Unix socket in their state directory (the CLI). */
  | "owner_socket"
  /** Team mode: a browser session opened with a one-time code from `factory login`. */
  | "owner_session"
  /**
   * WhoIs on the tailnet address that sent the request. The browser listener behind factory-net
   * is a 0600 Unix socket only factory-net connects to, so `Factory-Net-Remote-Addr` can't be
   * forged by a local process.
   */
  | "tailnet"
  /** A session from a GitHub login (the GitHub App's user authorization). */
  | "github_session"
  /** A verified proxy-forwarded OpenID Connect identity. */
  | "oidc";

/**
 * GET me, Phase 2 shape: the `Principal` as before, plus the viewer's roles. Every field added
 * here is optional, so a solo server that sends a bare `Principal` still satisfies it.
 */
export type MeView = {
  /** "solo": no directory; the owner may do everything and roles aren't checked (ADR-0015). */
  mode?: "solo" | "team";
  /** The roles granted (not expanded). In solo mode, the owner's `["admin"]`. */
  roles?: Role[];
  /** What the viewer may do, with role implications expanded. */
  can?: AccessAction[];
  via?: AuthChannel;
  /** The identity the request arrived with, before it was resolved to this user. */
  identity?: Identity;
};

/** The node that answered, for the header bar and the replica banner (ADR-0013, ADR-0018). */
export type NodeView = {
  authority?: "active" | "handing_off" | "retired" | "recovering";
  successor?: { node: string };
  ready?: boolean;
  readiness?: { ready: boolean; caughtUp: boolean; missingBlobs: number; missing?: Sha256[] };
  missingBlobHolds?: { runId: string; missing: Sha256[] }[];
  /** This node's id. */
  id: string;
  /**
   * "solo": coordinator, worker and UI in one process with no peers. "coordinator": the team's
   * coordinator, its only writer. "replica": a read-only copy of the coordinator's log on its
   * owner's machine; actions answer 403 `read_only_replica` with `coordinator` to go to instead.
   * Phase 2 has no standby: a replica never takes over (ADR-0018).
   */
  role: "solo" | "coordinator" | "replica";
  /** The coordinator's node id, and on a replica its address when known. */
  coordinator?: string;
  coordinatorUrl?: string;
  /** The coordinator epoch this node holds or follows (core's lease generation; 1 in Phase 2). */
  epoch?: number;
  /** Replicas: when the last page from the coordinator arrived, and how far behind it is. */
  syncedAt?: string;
  lagCommits?: number;
  /**
   * Replicas: "copying" until it holds the coordinator's `start` commit, and so the whole baseline
   * of history; meanwhile every other route answers 503 `replica_syncing`. Then "complete".
   */
  baseline?: "copying" | "complete";
};

/** One worker or replica the coordinator has heard from since it started. */
export type NodeSummary = {
  id: string;
  /** The stable transport key the node id is bound to (ADR-0013). */
  key: string;
  roles: ("worker" | "replica" | "filtered_replica" | "standby" | "mcp_client")[];
  transport: "unix" | "tailnet" | "https";
  /** A person's own machine. Tagged nodes (shared workers) have none. */
  owner?: Principal;
  /** Workers: the pools and tags from their grant, and free and total agent slots. */
  pools?: string[];
  tags?: string[];
  capacity?: { agents: number; free: number };
  /** Workers: the attempts they hold leases for now. */
  running?: { runId: string; stage: StageInstance; leaseExpiresAt: string }[];
  version?: string;
  lastSeenAt: string;
  /** "connected": heard from within two heartbeats. */
  state: "connected" | "stale" | "gone";
};

/** GET nodes */
export type NodesResponse = { nodes: NodeSummary[] };

/** Node roles supported by the current HTTPS enrollment transport. */
export type NodeTokenRequest = {
  role: "replica" | "worker" | "filtered_replica" | "mcp_client";
  userId?: string;
  pools: string[];
  tags?: string[];
};
export type NodeTokenResponse = { token: string };
export type NodeForgetResponse = { ok: true };

/**
 * GET users. `full` (with identities) for callers who may `read_restricted`; `public` for the
 * rest, which is its own shape, so leaving identities out never breaks the type (P2-R0 H10).
 */
export type DirectoryResponse =
  | (Directory & {
      view: "full";
      /** The id of the last directory event this snapshot includes. */
      version?: string;
    })
  | (PublicDirectory & { view: "public"; version?: string });

/**
 * POST users: one directory change. Admins only. The coordinator records it as a directory event
 * (P2-03) and refuses, with 409 and `DirectoryRefusal`, a change that breaks a directory rule.
 */
export type DirectoryCommand =
  | {
      kind: "add_user";
      user: Pick<User, "id" | "roles"> & Partial<Pick<User, "displayName" | "identities">>;
    }
  | { kind: "update_user"; id: string; displayName: string }
  | { kind: "set_roles"; id: string; roles: Role[] }
  | { kind: "bind_identity"; id: string; identity: Identity }
  | { kind: "unbind_identity"; id: string; identity: Identity }
  | { kind: "deactivate_user"; id: string; reason: string }
  | { kind: "reactivate_user"; id: string }
  | { kind: "put_group"; group: Group }
  | { kind: "remove_group"; id: string }
  | { kind: "set_default_role"; role: "viewer" | null };

/**
 * POST `TEAM_API_ROUTES.users` from `factory team init` (ADR-0015): creates the directory, so a
 * solo factory becomes a team, with the caller as its first admin and owner. Accepted only on the
 * owner's 0600 socket (any other channel: 403 `AccessError`), and only while there is no
 * directory: solo mode accepts it (202) although it answers every other `users` request with 404.
 * Once a directory exists, it is refused as the directory refuses it (409, `duplicate`). The
 * directory domain decides it as its `initialize` command (`TeamCommand` in `@agentrail/directory`).
 */
export type TeamInitCommand = {
  kind: "initialize";
  /** The new admin's directory user id. */
  id: string;
  /** Their GitHub login and numeric user id (a stable subject, ADR-0015). */
  github: GithubIdentity & { id: number };
  displayName?: string;
};

/**
 * What the server proved about a caller, in the form the directory checks (ADR-0015): an identity
 * from a channel, or the owner's 0600 socket or `factory login` session. Trusted server code
 * attaches it after authentication (`ApprovalDecisionInput.authenticatedBy`, `Coordinator.act`'s
 * `via`, `AuthenticatedDirectoryCommand`); no request body may carry it.
 */
export type DirectoryAuthentication =
  | Identity
  | { kind: "owner_socket" }
  | { kind: "owner_session" };

/**
 * A directory change as the coordinator decides it: the POST body, plus the proof the server
 * attached. The directory domain re-checks the proof against its projection in the command's
 * transaction (`DirectoryView.canActAs`), so a role revoked since authentication counts.
 */
export type AuthenticatedDirectoryCommand = DirectoryCommand & {
  authenticatedBy: DirectoryAuthentication;
};

/** Why a directory change was refused (409). */
export type DirectoryRefusal =
  /** Another user already has this id, or this identity is bound to another user now. */
  | "duplicate"
  | "unknown_user"
  /** The change would leave the team with no active admin. */
  | "last_admin"
  /** A group names a user the directory doesn't have. */
  | "unknown_member"
  /**
   * A privileged user (admin, maintainer, approver) with a binding that lacks the identity's
   * stable subject: a GitHub identity without its numeric `id`, a tailnet identity without its
   * user `id` (ADR-0015). Logins can be renamed and reused; those ids can't.
   */
  | "unstable_identity";

/** Why a request was refused before any action rule ran: 401, 403 or 503. */
export type AccessRefusal =
  /** 401: no identity (an unknown tailnet user with no default role, no session). */
  | "unauthenticated"
  /** 403: the caller's roles don't include what the action needs (`needs`). */
  | "role_required"
  /** 403: a requester acting on someone else's run. */
  | "not_own_run"
  /** 403: a restricted artifact. */
  | "restricted"
  /** 403: this node is a read replica; `coordinator` is where to act. */
  | "read_only_replica"
  /** 403: the caller is a tagged node (a worker), which is not a person. */
  | "not_a_person"
  /**
   * 403 (Wave 3b): this connect flow can't reach this caller. The browser flow's callback listens
   * on the coordinator host, so a teammate elsewhere uses the device flow;
   * `ConnectionsResponse.flows` lists the flows this caller may use.
   */
  | "flow_unavailable"
  /**
   * 503: this replica is still copying the coordinator's baseline of history, so anything it
   * answered could be partial; `coordinator` is where to read meanwhile.
   */
  | "replica_syncing"
  | "not_coordinator";

export type AccessError = {
  ok: false;
  error: string;
  code: AccessRefusal;
  reason?: "retired" | "handing_off" | "recovering";
  /** For `role_required`: any one of these roles would do. */
  needs?: Role[];
  /** For `read_only_replica` and `replica_syncing`. */
  coordinator?: { node: string; url?: string };
};

/**
 * How an event is shown to a viewer who may `read` but not `read_restricted` (ADR-0015, "Event
 * disclosure"). The coordinator applies it to every route that returns events: `GET events`,
 * `runs/:id/events`, and SSE on both, deciding per event as it sends, with the viewer's roles as
 * the directory stands after that event, not when the stream opened. An omitted event leaves a gap
 * in the ids a client never needs to fill: `Last-Event-ID` resumes after the id it names.
 * - `as_stored`: unchanged.
 * - `omitted`: not sent.
 * - `identities_removed`: sent with every `User.identities` in its payload replaced by `[]`.
 */
export type EventDisclosure = "as_stored" | "omitted" | "identities_removed";

/**
 * One row of the disclosure table, which P2-03 exports beside the permission table and P2-21
 * applies. Event types the table doesn't name are `as_stored`.
 */
export type EventDisclosureRule = { type: string; withoutRestricted: EventDisclosure };

/** Remove these fields for every approver, including privileged users, on cards, REST
 * timelines and SSE. Removing authority hides shadowPrediction (wouldAutoApprove and vetoes)
 * and keeps historical wire readers compatible. Paths are relative to the approval payload. */
export const APPROVER_REDACTED_FIELDS = ["wouldAutoApprove", "authority"] as const;

/** Operator response and mutation DTOs. All mutations require authenticated authorization. */
export type {
  AuditQueueEntry,
  AutonomyScopeView,
  DemoteAutonomyRequest,
  ReplayComparisonView,
  SetAutonomySwitchRequest,
  SwitchReceipt,
} from "./generated/domain.ts";
export type { JudgeCalibrationRecordedPayload as CalibrationView } from "./generated/events.ts";

// ─── ADR-0028: Model Routers, Web Config Studio & Benchmark Pareto UI ──────────────────────────

/** Deterministic routing trace recorded whenever a ModelRouter resolves a stage target. */
export type RouterDecisionView = {
  routerName: string;
  routerDigest: Sha256;
  strategy: "rules" | "classifier";
  matchedRoute: string;
  resolvedModel: string;
  resolvedHarness?: string;
  fallbackUsed: boolean;
  reason: string;
  classifierLabel?: string;
};

export type ConfigFileCategory =
  | "factory"
  | "workflows"
  | "agents"
  | "routers"
  | "gates"
  | "approvals"
  | "runners"
  | "profiles"
  | "pools"
  | "benchmarks"
  | "other";

export type ConfigSaveMode = "atomic" | "pr";

export type ConfigTreeEntry = {
  /** Path relative to `.factory/`, e.g. `routers/coding.yaml` or `agents/implement.md`. */
  path: string;
  category: ConfigFileCategory;
  kind?: string;
  name?: string;
  format: "yaml" | "markdown" | "json";
  digest: Sha256;
  sizeBytes: number;
};

export type ConfigTreeResponse = {
  root: string;
  writable: boolean;
  supportedModes: ConfigSaveMode[];
  defaultMode: ConfigSaveMode;
  entries: ConfigTreeEntry[];
};

export type ConfigFileResponse = {
  path: string;
  category: ConfigFileCategory;
  kind?: string;
  format: "yaml" | "markdown" | "json";
  digest: Sha256;
  content: string;
};

export type ConfigDiagnostic = {
  severity: "error" | "warning";
  path: string;
  pointer: string;
  code: string;
  message: string;
};

export type ConfigPlanChange = {
  path: string;
  action: "create" | "update" | "unchanged";
  diff: string;
};

export type ConfigValidateRequest = {
  files: { path: string; content: string }[];
  checkTeamPolicy?: boolean;
};

export type ConfigValidateResponse = {
  ok: boolean;
  diagnostics: ConfigDiagnostic[];
  changes: ConfigPlanChange[];
  policyImpacts?: TeamPolicyImpact[];
};

export type ConfigTestFilterRequest = {
  source: string;
  event?: string;
  payload: Record<string, unknown>;
  workItem?: {
    riskTier?: "low" | "medium" | "high";
    domain?: string;
    class?: string;
    labels?: string[];
    title?: string;
  };
  stage?: {
    id: string;
    attempt?: number;
    retryCount?: number;
    priorGateFailures?: number;
  };
  diff?: {
    filesChanged?: number;
    linesChanged?: number;
    paths?: string[];
  };
  /** Optional unsaved file overrides to simulate before saving. */
  overrides?: { path: string; content: string }[];
};

export type ConfigFilterMatch = {
  id: string;
  sourceType: string;
  workflow: string;
  matched: boolean;
  reasons: string[];
};

export type ConfigRouterSimulation = {
  router: string;
  ok: boolean;
  decision?: RouterDecisionView;
  error?: string;
};

export type ConfigTestFilterResponse = {
  matches: ConfigFilterMatch[];
  routers: ConfigRouterSimulation[];
};

export type ConfigApplyRequest = {
  files: { path: string; content: string }[];
  mode?: ConfigSaveMode;
  message?: string;
  branch?: string;
  prTitle?: string;
  prBody?: string;
};

export type ConfigApplyResponse = {
  ok: true;
  mode: ConfigSaveMode;
  changed: boolean;
  changes: ConfigPlanChange[];
  pr?: {
    branch: string;
    url?: string;
    number?: number;
    title: string;
    status: "opened" | "prepared";
  };
};

export type ParetoObjective = "cost_vs_quality" | "latency_vs_quality";

export type BenchmarkCaseOutcomeView = {
  caseId: string;
  title: string;
  split: "test" | "holdout";
  passed: boolean;
  score: number;
  possible: number;
  costUsd: number;
  latencyMs: number;
  gateResults: Record<string, "pass" | "fail">;
  externalScores?: Record<string, number>;
};

export type BenchmarkVariantMetricsView = {
  id: string;
  label: string;
  baseline: boolean;
  harness?: string;
  model?: string;
  router?: string;
  agent?: string;
  profile?: string;
  repetitions: number;
  casesEvaluated: number;
  casesPassed: number;
  /** Pass rate in [0, 1]. */
  qualityScore: number;
  /** 95% CI half-width across repetitions/cases. */
  qualityCiHalfWidth: number;
  medianCostUsd: number;
  p95CostUsd: number;
  medianLatencyMs: number;
  p95LatencyMs: number;
  medianHumanReviewMs: number | null;
  costPerAcceptedUsd: number | null;
  paretoCostQuality: boolean;
  paretoLatencyQuality: boolean;
  gateFailures: Record<string, number>;
  cases: BenchmarkCaseOutcomeView[];
};

export type BenchmarkRecommendationsView = {
  bestQuality: string | null;
  bestValue: string | null;
  fastestPassing: string | null;
};

export type BenchmarkReportView = {
  suite: string;
  workflow: string;
  generatedAt: Timestamp;
  reportDigest: Sha256;
  repetitions: number;
  totalCases: number;
  variants: BenchmarkVariantMetricsView[];
  frontiers: {
    costVsQuality: string[];
    latencyVsQuality: string[];
  };
  recommendations: BenchmarkRecommendationsView;
  evaluatorsUsed: string[];
};

export type BenchmarkSuiteSummaryView = {
  name: string;
  description?: string;
  workflow: string;
  variantCount: number;
  caseCount: number;
  repetitions: number;
  latestReport?: Pick<
    BenchmarkReportView,
    "generatedAt" | "reportDigest" | "recommendations" | "frontiers"
  >;
};

export type BenchmarkListResponse = {
  suites: BenchmarkSuiteSummaryView[];
};

export type BenchmarkDetailResponse = {
  name: string;
  description?: string;
  workflow: string;
  repetitions: number;
  cases: {
    id: string;
    title: string;
    sourceRunId?: string;
    split: "test" | "holdout";
    riskTier?: "low" | "medium" | "high";
    expectedGates: Record<string, "pass" | "fail">;
  }[];
  variants: {
    id: string;
    label: string;
    baseline: boolean;
    harness?: string;
    model?: string;
    router?: string;
    agent?: string;
    profile?: string;
  }[];
  report: BenchmarkReportView | null;
};

export type AddBenchmarkCaseRequest = {
  id?: string;
  title: string;
  sourceRunId?: string;
  repo?: string;
  baseSha?: string;
  riskTier?: "low" | "medium" | "high";
  split?: "test" | "holdout";
  expectedGates: Record<string, "pass" | "fail">;
  successCriteria?: string;
};

// ─── Worktree Resource Manager & Quick Commands ────────────────────────────────────────────────

export type WorktreeResourceView = {
  path: string;
  branch?: string;
  head?: string;
  main: boolean;
  prunable: boolean;
  stale: boolean;
  activeRunId?: string;
  sizeBytes: number;
  lastModifiedAt?: Timestamp;
};

export type ResourcesResponse = {
  scannedAt: Timestamp;
  repoRoot: string;
  totalWorktrees: number;
  staleWorktrees: number;
  totalBytes: number;
  reclaimableBytes: number;
  sharedCaches: {
    path: string;
    strategy: "cow" | "symlink" | "copy";
    exists: boolean;
    sizeBytes: number;
  }[];
  worktrees: WorktreeResourceView[];
};

export type PruneResourcesRequest = {
  paths?: string[];
  dryRun?: boolean;
};

export type PruneResourcesResponse = {
  ok: true;
  dryRun: boolean;
  pruned: string[];
  skipped: { path: string; reason: string }[];
  reclaimedBytes: number;
};

export type QuickCommandView = {
  id: string;
  label: string;
  description?: string;
  workflow?: string;
  titleTemplate?: string;
  prompt: string;
  riskTier?: "low" | "medium" | "high";
  labels?: string[];
};

export type QuickCommandsResponse = {
  commands: QuickCommandView[];
};
