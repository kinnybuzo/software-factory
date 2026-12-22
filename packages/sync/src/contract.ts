/**
 * The peer sync protocol (ADR-0013) and the transport the worker protocol rides on (ADR-0014).
 * Owned by the lead (docs/phase-2/plan.md, P2-00, revised in P2-00b after the P2-R0 review and in
 * P2-00c after the P2-R0b re-check). Don't change it in a task branch; ask in your report.
 *
 * | Piece                                         | Implemented by                           |
 * | --------------------------------------------- | ---------------------------------------- |
 * | `LogCommit` (the store's commit journal)      | P2-01a, in @agentrail/core and store     |
 * | `SourceLog`, `ReplicaLog` over core           | P2-01b                                   |
 * | `Replicator`, `ReplicaBlobs`                  | P2-01b                                   |
 * | `PeerTransport`, `PeerListener` (unix, tailnet) | P2-01b (https with device keys: Wave 2) |
 * | `PeerAuthenticator`                           | P2-01b (tailnet: WhoIs; unix: same user) |
 * | hello, log, commit and blob routes            | P2-01b                                   |
 * | `WORKER_ROUTES` (`WorkerService`, lease blobs) | P2-02, as a `SyncRoutes` group          |
 * | `DATA_PLANE` (the relay's path mapping)       | P2-06, in go/factory-net                 |
 *
 * The rules:
 *
 * - **One active writer per epoch.** A successor adopts the immediately preceding journal tip.
 * - **The unit is a commit.** One store transaction is one `LogCommit`: its events, the command
 *   receipts it wrote, its queue changes, and any authority change. Pages carry whole commits and
 *   a replica ingests each in one transaction, so a replica never holds half a decision.
 * - **Chained.** Each commit carries a hash over the writer's previous commit, so two logs that
 *   hold the same commit with the same chain hold the same history before it, and a replica
 *   checks the chain of every commit it ingests.
 * - **Pull, not push.** A replica long-polls for commits after the last one it holds.
 * - **Trust is configured.** A replica or worker is given its coordinator's address, binds it to
 *   the authority (writer and key) it first sees, and refuses any other. A peer's claims (`last`)
 *   are diagnostics: they never stop the coordinator.
 * - **Identity from the transport.** A peer is who the transport proved it is (WhoIs on the
 *   tailnet, bound to the node's stable key; the socket's owner on a Unix socket), never what a
 *   header says.
 * - **Wire format.** HTTP/1.1. JSON bodies (UTF-8) for every route except blob bytes. Event
 *   envelopes travel exactly as stored. Errors are `SyncErrorBody` with a 4xx or 5xx status.
 *   Success bodies are `{ "ok": true, "value": … }`, with a JSON value, never `undefined`.
 */
import type {
  Actor,
  EventEnvelope,
  EventId,
  NodeId,
  Principal,
  Sha256,
} from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import type {
  AttemptAccess,
  AttemptAssignment,
  AuthorityState,
  BlackboardNote,
  BlobReferences,
  BlobStore,
  CoordinatorAuthority,
  EffectAttempt,
  LeaseId,
  NodeRole,
  Result,
  Successor,
  WorkerRefusal,
} from "@agentrail/workflow";

/** The protocol version every hello names. A peer that speaks another one is refused. */
export const SYNC_PROTOCOL = 1;

/** Every sync route is under this prefix, on a listener separate from the browser API. */
export const SYNC_PREFIX = "/sync/v1";

export const SYNC_ROUTES = {
  handoff: `${SYNC_PREFIX}/handoff`,
  /** POST `SyncHello` → `SyncWelcome`. Every node answers it, replicas and retired nodes too. */
  hello: `${SYNC_PREFIX}/hello`,
  /**
   * GET `?after=<writer>:<seq>&chain=<sha256>&limit=<n>&waitMs=<ms>` → `LogPage`: the commits
   * after that one. No `after`: from the start. Coordinator only (`not_coordinator` elsewhere).
   */
  log: `${SYNC_PREFIX}/log`,
  /**
   * GET `/sync/v1/commits/<writer>/<seq>?chain=<sha256>` → one commit's canonical JSON bytes, for
   * a `CommitStub` in a page: a legacy commit too large to travel inline. `chain` is required
   * (400 without), because core finds a commit only by its full reference (P2-01b). Coordinator
   * only.
   */
  commit: `${SYNC_PREFIX}/commits/:writer/:seq`,
  /**
   * GET: the blob's bytes, `x-factory-media-type` naming its media type. Replicas, for blobs the
   * log references and no tombstone removed. Workers use `WORKER_ROUTES.blob`.
   */
  blob: `${SYNC_PREFIX}/blobs/:hash`,
  /** The worker protocol's prefix (`WORKER_ROUTES`). */
  worker: `${SYNC_PREFIX}/worker/`,
} as const;

/**
 * The worker protocol (ADR-0014), one POST route per `WorkerService` method, plus lease blobs
 * and a fanout branch's blackboard (P2-32b). Bodies are the method's arguments after `worker`
 * (`{ hello }`, `{ claim }`, `{ fence }`, `{ fence, report }`, `{ fence, reason }`,
 * `{ fence, note }`); answers are its `Result`.
 */
export const WORKER_ROUTES = {
  hello: `${SYNC_PREFIX}/worker/hello`,
  claim: `${SYNC_PREFIX}/worker/claim`,
  renew: `${SYNC_PREFIX}/worker/renew`,
  /** `{ fence }` → `PushEvidence`: the lease's own push records, for a live lease only. */
  pushes: `${SYNC_PREFIX}/worker/pushes`,
  report: `${SYNC_PREFIX}/worker/report`,
  release: `${SYNC_PREFIX}/worker/release`,
  /**
   * Under the lease in `LEASE_HEADER`, which must be current. GET: a blob the lease's request
   * names (inputs, the resume archive). PUT: an output, at most `SYNC_LIMITS.blobBytes`; 201
   * stored, 200 already held, 400 when the bytes don't hash to `:hash`. Every successful PUT,
   * including 200, records an `UploadReceipt` for the lease, which `report` checks.
   */
  blob: `${SYNC_PREFIX}/worker/blobs/:hash`,
  /**
   * `BlackboardReadRequest` (`{ fence }`) → `BlackboardView`: the run's blackboard (P2-37), for a
   * fanout branch's live lease whose fanout shares one. Another lease is `not_allowed`.
   */
  blackboardRead: `${SYNC_PREFIX}/worker/blackboard/read`,
  /**
   * `BlackboardAppendRequest` (`{ fence, note }`) → `BlackboardAppended`: a note on the board,
   * over the revision the writer read (`previousDigest`; omitted for an empty board). A note over
   * an older revision is `invalid_report` (read it again). The note is keyed by the lease and what
   * it says, so a retry lands once and gets the first answer, whatever was written since.
   */
  blackboardAppend: `${SYNC_PREFIX}/worker/blackboard/append`,
  /**
   * Wave 4-0 (ADR-0020), the optional `WorkerService` methods, each `{ fence, … }` for a live lease
   * the caller holds; a route the coordinator doesn't serve yet answers 404, and the worker then
   * offers no preview and forwards no events. `{ fence, preview }` (`PreviewOpenedReport`) →
   * `{ previewId }`.
   */
  previewOpened: `${SYNC_PREFIX}/worker/previews/opened`,
  /** `{ fence, closed: { previewId, detail? } }` → `{ previewId }`. */
  previewClosed: `${SYNC_PREFIX}/worker/previews/closed`,
  /** `{ fence, request }` (`PreviewViewerRequest`) → `PreviewViewer`. */
  previewViewer: `${SYNC_PREFIX}/worker/previews/viewer`,
  /**
   * `{ fence, events }` (redacted `HarnessEvent`s, at most 64 per batch) → `{ accepted }`. Best
   * effort: never stored, never retried by the worker.
   */
  sessionEvents: `${SYNC_PREFIX}/worker/session/events`,
  /** `{ fence, delivered }` (`GuidanceDelivery[]`) → `{ recorded }`. */
  guidanceDelivered: `${SYNC_PREFIX}/worker/session/guidance`,
} as const;

/**
 * A lease's MCP access (P2-F48, additive): the run token the coordinator minted for the lease, as
 * it mints a local attempt's (the same grants, through its broker), for a profile that names MCP
 * servers and a worker whose hello said `mcp`. It rides in the claim's answer as `access.mcp`,
 * beside the git session and the model token (`WorkerAttemptAccess`), and is never written
 * anywhere on the worker host.
 *
 * The worker host adds it outside the sandbox, as a local attempt's egress gateway does: the
 * sandbox's harness names only `gateway.factory.internal:<port>` on the worker host, whose TLS
 * front holds the token for the attempt and forwards to the coordinator's gateway. A worker on
 * the coordinator's host (the Unix socket) dials `authority`'s port on loopback, pinning `caPem`;
 * a relayed worker sends `DATA_PLANE.mcp` through its relay, and the coordinator's data plane
 * forwards it to the same front under the lease's grant, which names this token. It lapses with
 * the lease: the broker's deadline for the lease and the data-plane grant move with each renewal
 * and end when the lease does, as the model token's do; the token itself runs to the lease's cap.
 */
export type LeaseMcpAccess = {
  /** The run JWT, `Authorization: Bearer` at the gateway. Never in the sandbox, a log or an event. */
  token: string;
  /** Epoch ms on the coordinator's clock: the lease's deadline when it was minted. */
  expiresAt: number;
  /** The gateway's TLS front as the coordinator's host reaches it: `gateway.factory.internal:<port>`. */
  authority: string;
  /** The front's certificate (PEM), the trust anchor for `authority`'s name. Public. */
  caPem: string;
};

/** `AttemptAssignment.access` as the worker routes carry it: `mcp` when the lease has one. */
export type WorkerAttemptAccess = AttemptAccess & { mcp?: LeaseMcpAccess };

/** A claim's answer as the worker routes carry it (`WorkerAttemptAccess`). */
export type WorkerAttemptAssignment = Omit<AttemptAssignment, "access"> & {
  access: WorkerAttemptAccess;
};

/**
 * `WORKER_ROUTES.blackboardRead`'s body: under which lease, and which page (Wave 3b, P2-R3a L1):
 * the notes after `after`, an opaque cursor that is the previous page's `next` (from the start
 * without it), at most `limit` of them (50 by default, at most 200).
 */
export type BlackboardReadRequest = { fence: Fence; after?: string; limit?: number };

/** A page of the run's blackboard request: after which cursor (a page's `next`), and how long. */
export type BlackboardPage = { after?: string; limit?: number };

/**
 * A page of the run's blackboard: its notes in order, the board's revision (none before the first
 * note), and `next`, an opaque cursor to pass as the following page's `after`, when there is one.
 */
export type BlackboardView = { notes: BlackboardNote[]; digest?: string; next?: string };

/** A note to append: at most `BLACKBOARD_NOTE_CHARS` characters, and the revision read. */
export type BlackboardAppend = { text: string; previousDigest?: string };

/** `WORKER_ROUTES.blackboardAppend`'s body. */
export type BlackboardAppendRequest = { fence: Fence; note: BlackboardAppend };

/** The note recorded, and the board's revision after it. */
export type BlackboardAppended = { noteId: string; digest: string };

/**
 * The two blackboard routes as calls, under one lease: the coordinator's dispatcher
 * (`Dispatcher.blackboard`) serves them, and the worker's client makes them. `worker` is the node
 * the transport proved, never one taken from a body.
 */
export type WorkerBlackboard = {
  read(
    worker: NodeId,
    fence: Fence,
    page?: BlackboardPage,
  ): Promise<Result<BlackboardView, WorkerRefusal>>;
  append(
    worker: NodeId,
    fence: Fence,
    note: BlackboardAppend,
  ): Promise<Result<BlackboardAppended, WorkerRefusal>>;
};

/**
 * The coordinator's data plane (ADR-0014): sandbox git and model traffic that a worker host's
 * relay (`factory-net relay`, P2-06) forwards over the tailnet. It is its own listener and tailnet
 * port, never the browser API or the sync listener, and it answers only worker nodes. The paths
 * are exact; anything else is 404 at the relay and again at the coordinator:
 *
 * | Relay path (worker host)                              | Coordinator target                     |
 * | ----------------------------------------------------- | -------------------------------------- |
 * | `/model/<provider>/<rest>` (Anthropic, OpenAI, Gemini, Ollama, OpenAI-compatible) | the model proxy's `/<provider>/<rest>` |
 * | `/git/<session>/<secret>/info/refs?service=git-upload-pack` or `git-receive-pack` | the git proxy's data listener, `/<session>/<secret>/info/refs?…` |
 * | `/git/<session>/<secret>/git-upload-pack`, `/git/<session>/<secret>/git-receive-pack` | the git proxy's data listener, `/<session>/<secret>/<service>` |
 * | `/mcp` (POST, GET, DELETE; no query), `Authorization: Bearer <run token>` (P2-F48) | the MCP gateway's loopback TLS front, `/mcp`, its certificate pinned |
 *
 * The git proxy's session API (`/git/sessions…` on factory-net's Unix socket) is never reachable
 * through it: `/git/sessions` has too few segments to be a data path. `/mcp` is forwarded only
 * with the bearer a live lease grant names (`LeaseMcpAccess`), and only when the coordinator
 * started the data plane with its gateway's front; otherwise it is 404.
 */
export const DATA_PLANE = {
  model: "/model/",
  git: "/git/",
  mcp: "/mcp",
  modelProviders: ["anthropic", "openai", "gemini", "ollama", "openai-compatible"],
  gitServices: ["info/refs", "git-upload-pack", "git-receive-pack"],
} as const;

/** Request header: the node id the caller declares. Checked against the transport's proof. */
export const NODE_HEADER = "x-factory-node";
/** Request header on lease blob reads and uploads: the lease's `Fence`, as JSON. */
export const LEASE_HEADER = "x-factory-lease";
/** Header on blob bytes: the media type the blob was stored with. */
export const MEDIA_TYPE_HEADER = "x-factory-media-type";

/** The tailnet app capability that carries node roles (ADR-0005 finding 2; ADR-0013). */
export const FACTORY_CAPABILITY = "agentrail.dev/cap/factory";

/** Limits every implementation enforces on both ends. */
export const SYNC_LIMITS = {
  standbys: 1,
  handoffDrainMs: 60_000,
  /** Most commits in one page. */
  pageCommits: 500,
  /**
   * Most bytes in one page's JSON body. A page stops before the commit that would cross it. A
   * first commit larger than this (only a legacy one can be) travels as a `CommitStub`, and the
   * replica fetches it alone from `SYNC_ROUTES.commit`, so every commit moves, whatever its size.
   */
  pageBytes: 4 * 1024 * 1024,
  /**
   * Largest commit core writes, measured over the commit's canonical JSON without `chain`. A
   * transaction over it is refused (`too-large`), not committed. The legacy migration splits its
   * receipt and queue commits to fit; one Phase 1 event bigger than this still becomes one legacy
   * commit, and moves as a stub. Ingest doesn't re-check it: the chain covers what was written.
   */
  commitBytes: 4 * 1024 * 1024,
  /** Longest a long-poll is held (`waitMs` is capped to this). */
  waitMs: 30_000,
  /** Largest blob uploaded or served. */
  blobBytes: 256 * 1024 * 1024,
  /** Largest JSON body of any other request (a worker report included). */
  requestBytes: 4 * 1024 * 1024,
  /** Default largest clock difference accepted from a peer (core's `maxPeerSkewMs`). */
  skewMs: 300_000,
} as const;

// ─── Identity ────────────────────────────────────────────────────────────────────────────────────

/** How a peer reached this node. `https` (device-key signed requests) arrives in Wave 2. */
export type TransportKind = "unix" | "tailnet" | "https";

/**
 * What a peer may do. A node can hold both.
 * - `worker`: claim leases in its pools, report, read and write its leases' blobs.
 * - `replica`: read the whole log and every referenced blob, never write, never promote. Only
 *   trusted nodes: a tagged node with this grant, or a person's node whose owner may
 *   `read_restricted` (maintainers, admins). Anyone else reads through the coordinator's HTTP API
 *   (ADR-0013). Phase 3 adds a `standby` role that may be promoted.
 */
export type {
  AuthorityState,
  AuthorityTip,
  CoordinatorAuthority,
  FenceCheck,
  NodeRole,
  OperatorFence,
  Successor,
} from "@agentrail/workflow";
export type StandbyReadiness = {
  caughtUp: boolean;
  missingBlobs: number;
  missing?: Sha256[];
  ready: boolean;
};
export type HandoffRequest = {
  operation: string;
  epoch: number;
  successor: Successor;
  checkpoint: CommitRef;
};
export type HandoffResult = { epoch: number; final: CommitRef; inFlight: string[] };
export type Candidate = Successor & { address: PeerAddress };

/**
 * One grant in a tailnet node's capability map under `FACTORY_CAPABILITY`, as the tailnet policy
 * writes it: `{"agentrail.dev/cap/factory": [{"role": "worker", "pools": ["laptop"], "tags":
 * ["macos"]}]}`. A tagged node with no grant may do nothing.
 */
export type NodeGrant = {
  role: NodeRole;
  /** The pools a worker may serve. Absent: none. */
  pools?: string[];
  /** The tags pools match against (`pool.worker_tags`). Only grants carry tags. */
  tags?: string[];
};

/** Who a request came from, as the transport proved it. */
export type PeerIdentity = {
  transport: TransportKind;
  /**
   * The peer's node id. On the tailnet it is the node's tailnet host name; on a Unix socket, the
   * declared `NODE_HEADER` (only the socket's owner can connect).
   */
  node: NodeId;
  /**
   * The stable key the transport proved: the tailnet's stable node id, a device key's
   * fingerprint, or `unix:<uid>`. The coordinator binds a node id to the first key it sees and
   * refuses (`forbidden`) another key under that id until an admin forgets the node.
   */
  key: string;
  roles: NodeRole[];
  /** Workers: the pools and tags from their grant. */
  pools?: string[];
  tags?: string[];
  /** A person's own machine: the directory user its owner resolved to. Tagged nodes have none. */
  owner?: Principal;
  /**
   * On the tailnet: the names WhoIs proved the node answers to (P2-49), lowercased, with no
   * trailing dot: its host name (`node`) and, when the tailnet gives one, its MagicDNS name
   * (`WhoIs.node.name`, the node's fully qualified name). A worker's preview URL is recorded only
   * on one of them (`WorkerGrant.tailnetNames`). Absent on other transports.
   */
  tailnetNames?: string[];
};

/** What a transport knows about a caller before authentication. */
export type TransportCaller =
  | { transport: "unix"; declaredNode: string; uid?: number }
  /**
   * `remoteAddr` is factory-net's `Factory-Net-Remote-Addr`. The sync listener behind factory-net
   * is a 0600 Unix socket only factory-net connects to, so the header can't come from anyone else
   * (ADR-0015, "isolated backends").
   */
  | { transport: "tailnet"; declaredNode: string; remoteAddr: string }
  /** A TLS request whose Ed25519 signature the listener verified; key is its SPKI fingerprint. */
  | { transport: "https"; declaredNode: string; key: string };

export interface PeerAuthenticator {
  /**
   * Who sent a request. Refuses (`unauthenticated`) a caller the transport can't vouch for, and
   * (`forbidden`) one whose declared node id doesn't match the proof, whose key differs from the
   * one bound to that id, or that holds no role.
   */
  authenticate(caller: TransportCaller): Promise<Result<PeerIdentity, SyncError>>;
}

// ─── Errors ──────────────────────────────────────────────────────────────────────────────────────

export type SyncErrorCode =
  | "stale_epoch"
  | "epoch_conflict"
  | "orphaned"
  | "standby_not_ready"
  /** 401: the transport couldn't prove who is calling. */
  | "unauthenticated"
  /** 403: the caller lacks the role, its key doesn't match its node id, or the blob isn't served. */
  | "forbidden"
  /** 404: no such blob, or the log doesn't reference it. */
  | "not_found"
  /** 409: the caller asked a replica for what only the coordinator serves. */
  | "not_coordinator"
  /**
   * 409: the caller's commit has a different chain here, this log never had its writer, or the
   * coordinator's authority (writer or key) isn't the one the caller first followed. The caller
   * stops until a person acts (`factory replica --rebuild`).
   */
  | "fork"
  /**
   * 409: the caller claims commits of this coordinator's writer beyond its head: a store restored
   * from a copy, or a forgery. Refused and logged; it never stops the coordinator. The replica
   * stops until a person acts.
   */
  | "ahead"
  /** 409: a commit's events are more than the allowed skew in this node's future. Retry later. */
  | "clock_skew"
  /** 400: malformed request, commit or event. */
  | "invalid"
  /** 413: over a `SYNC_LIMITS` bound. */
  | "too_large"
  /** 400: the peer speaks another protocol version. */
  | "protocol"
  /** 503: try again after `retryAfterMs` (starting, migrating, shutting down). */
  | "unavailable";

export type SyncError = {
  canceledOperation?: string;
  epoch?: number;
  adopted?: CommitRef;
  reason?: "retired" | "handing_off" | "recovering";
  code: SyncErrorCode;
  message: string;
  retryAfterMs?: number;
  /** For `not_coordinator`: whom this node follows. */
  coordinator?: NodeId;
};

export type SyncErrorBody = { ok: false; error: SyncError };

// ─── Commits ─────────────────────────────────────────────────────────────────────────────────────

/**
 * A commit by its writer and its per-writer sequence number (gapless from 1), with its chain
 * hash. Written `<writer>:<seq>` in a query string, with `chain` beside it.
 */
export type CommitRef = { writer: NodeId; seq: number; chain: Sha256 };

/**
 * A command the commit decided, so a retry gets the same answer: after a lease ends, after a
 * restart, on any node that holds the commit (ADR-0018).
 */
export type CommandReceipt = {
  /** The command's idempotency key. */
  key: string;
  /**
   * `sha256:` + hex SHA-256 of the canonical JSON (sorted keys, no whitespace) of the command as
   * decided: `{ actor, body, correlationId?, stream }`. A retry with the same key and another
   * digest is `key-conflict`, unless `request` decides.
   */
  digest: Sha256;
  /**
   * Worker commands: the digest of the worker's request as authenticated, `{ worker, fence,
   * report }` in canonical JSON, before the coordinator built the command from it. A retry is
   * compared with this, not with `digest`, so a report the coordinator enriched (descriptions,
   * the hash it computed) still matches its first answer.
   */
  request?: Sha256;
  /** Who the command was decided for, as authenticated. */
  actor: Actor;
  /** Worker commands: the lease holder whose fence admitted it. */
  worker?: NodeId;
  /** The events it appended, in order. Empty: decided, and nothing needed recording. */
  events: EventId[];
  /** Carried over from a Phase 1 receipt by the migration (its digest is of the stored command). */
  legacy?: true;
};

/** One outbox or timer row, as core stores it. `body` is core's own JSON text. */
export type QueueRow = { kind: "effect" | "timer"; key: string; due: number; body: string };

/**
 * A change the commit made to the outbox or the timers. A replica applies them to dormant
 * queues it never runs, so its queues equal the coordinator's, and every finished row has a
 * settlement, including a row that finished with no event (a revert watch that found nothing).
 */
export type QueueChange =
  | { op: "enqueue"; row: QueueRow }
  /**
   * A delivery attempt of an outbox row (`EffectAttempt`), written in the transaction that takes
   * the row, before the delivery starts. `due` is when the row may be taken again.
   */
  | { op: "attempt"; kind: "effect"; key: string; attempt: EffectAttempt; due: number }
  | { op: "finish"; kind: "effect" | "timer"; key: string }
  /** A timer whose event was invalid: never fires again. */
  | { op: "fail"; kind: "timer"; key: string };

/**
 * What the migration of a Phase 1 store carried into the log before this commit: every legacy
 * event, every Phase 1 receipt, every pending outbox and timer row. Zero for a new store. A
 * replica checks its counts against these when it ingests the `start` commit.
 */
export type Baseline = { events: number; receipts: number; rows: number };

/**
 * A change of who writes, carried by the commit that made it (ADR-0018). Phase 2 has one: the
 * log's first non-legacy commit, written in the same transaction as the legacy migration, so a
 * log holding it holds the whole baseline. A replica serves nothing until it has ingested it.
 * Phase 3 adds `retire` and `resume` (ADR-0018's appendix).
 */
export type AuthorityChange =
  | { kind: "start"; authority: CoordinatorAuthority; baseline: Baseline }
  | { kind: "retire"; epoch: number; successor: Successor; inFlight: string[] }
  | { kind: "promote"; authority: Extract<CoordinatorAuthority, { how: "handoff" | "recovery" }> }
  | { kind: "resume"; by: Principal };

/**
 * One store transaction, as the coordinator committed it and as every replica stores it.
 *
 * The chain: `digest = sha256(canonical(commit without "chain"))`, and `chain =
 * sha256(utf8(previous chain + "|" + digest))`, where a writer's first commit takes as previous
 * `sha256(utf8("agentrail-commits/v1|" + writer))`. Every hash is `sha256:<hex>`, and canonical
 * JSON sorts object keys and has no whitespace.
 */
export type LogCommit = {
  acceptedHead?: import("@agentrail/core").AcceptedPush;
  writer: NodeId;
  seq: number;
  chain: Sha256;
  /** The writer's HLC when it committed: its last event's, or a fresh tick for one with none. */
  hlc: string;
  /**
   * Every event the transaction appended, in order. May be empty. Most are by `writer`; a Phase 1
   * store also holds events a second local engine wrote under its own node id (intake and the
   * server's `local` engine, `coreSource`), and they ride in the commit of the transaction that
   * appended them. No commit has another *writer*: `writer` and `seq` chain the commits, not the
   * events. P2-20 gives `factory up` one node id for all its engines, which removes the exception.
   */
  events: EventEnvelope[];
  receipts?: CommandReceipt[];
  queue?: QueueChange[];
  authority?: AuthorityChange;
  /**
   * Phase 1 history, imported when the store first migrates, in one store transaction with the
   * `start` commit that follows it (ADR-0018): one commit per Phase 1 event; then the Phase 1
   * receipts and every row still pending, in as many commits as `SYNC_LIMITS.commitBytes` needs.
   */
  legacy?: true;
};

/**
 * A commit too large for a page (only a legacy commit can be), standing in its place. The
 * replica fetches the commit from `SYNC_ROUTES.commit`, checks that it is the commit `ref` names
 * (its chain included), and ingests it before anything after it.
 */
export type CommitStub = { stub: true; ref: CommitRef; sizeBytes: number };

// ─── Handshake ───────────────────────────────────────────────────────────────────────────────────

export type SyncHello = {
  epochSeen?: number;
  coordinatorKeySeen?: string;
  promotionVersion?: 1;
  protocol: typeof SYNC_PROTOCOL;
  /** The caller's `factory` version, for the node list. */
  version: string;
  /** The roles it wants. The answer says which it got. */
  roles: NodeRole[];
  /** The caller's wall clock (ms since the epoch), to detect skew before any commit moves. */
  clock: number;
  /** The last commit the caller holds. A diagnostic: it never stops the coordinator. */
  last?: CommitRef;
};

export type SyncWelcome = {
  successor?: Successor;
  promotionVersion?: 1;
  protocol: typeof SYNC_PROTOCOL;
  /** This node's id. */
  node: NodeId;
  /** What this node is now. */
  state: AuthorityState["state"];
  /** The authority this node holds or follows. Absent: a replica that follows no one yet. */
  authority?: CoordinatorAuthority;
  /** The coordinator's last commit when it answered. */
  head?: CommitRef;
  /** The roles granted to the caller, a subset of what it asked for. */
  granted: NodeRole[];
  /** This node's wall clock when it answered. */
  serverTime: number;
  maxSkewMs: number;
};

// ─── The log ─────────────────────────────────────────────────────────────────────────────────────

export type LogPage = {
  /** In the coordinator's log order. A legacy commit larger than a page is a `CommitStub`. */
  commits: (LogCommit | CommitStub)[];
  /** The coordinator's last commit, read in the same transaction as the page. */
  head: CommitRef;
  /**
   * More commits are ready now: ask again without waiting. False exactly when the page's last
   * commit, or the request's `after` for an empty page, is `head`: the replica is tailing.
   */
  more: boolean;
  /** The authority the coordinator held when it read the page. */
  authority: CoordinatorAuthority;
};

/** The coordinator's log, as the sync routes serve it. P2-01b implements it over core. */
export interface SourceLog {
  handoff?(peer: PeerIdentity, req: HandoffRequest): Promise<Result<HandoffResult, SyncError>>;
  readonly node: NodeId;
  authority(): Promise<AuthorityState>;
  /**
   * Commits after `after` (from the start when absent), at most `limit`, within the byte rule.
   * Refuses `fork` or `ahead` as `SyncErrorCode` says.
   */
  page(after: CommitRef | undefined, limit: number): Promise<Result<LogPage, SyncError>>;
  /** One commit's canonical JSON bytes, for a `CommitStub` (`SYNC_ROUTES.commit`). */
  commit(ref: CommitRef): Promise<Result<Uint8Array, SyncError>>;
  /** Resolves once the log holds a commit after `after`, or when `signal` aborts. */
  appended(after: CommitRef | undefined, signal: AbortSignal): Promise<void>;
}

/** What core's commit ingest answers. */
export type IngestResult =
  | { ok: true; inserted: boolean }
  | {
      ok: false;
      error:
        | "invalid-commit"
        | "invalid-event"
        | "sequence-gap"
        | "chain-mismatch"
        | "clock-regression"
        | "clock-skew"
        | "id-conflict"
        /** The commit's writer or `start` authority isn't the one this replica follows. */
        | "not-followed"
        /** A `start` commit whose `baseline` doesn't match the legacy commits before it. */
        | "baseline-mismatch";
      /** For `clock-skew`: when the commit would be inside the skew, in this node's clock. */
      retryAt?: number;
    };

/**
 * A replica's local log, as the replicator writes it. P2-01b implements it over core's engine
 * (P2-01a): each commit in one local transaction, its events through the relayed ingest checks,
 * its chain checked, its receipts stored, its queue changes applied to dormant queues. No intents
 * run, so a replica never performs effects or fires timers. It ingests only the writer of the
 * authority it follows; the first commit it ingests binds that authority.
 */
export interface ReplicaLog {
  quarantine?(adopted: CommitRef): Promise<Result<{ exported: number; path: string }, SyncError>>;
  /** The last commit held. Absent: none. */
  last(): Promise<CommitRef | undefined>;
  ingest(commit: unknown, sender: NodeId): Promise<IngestResult>;
  authority(): Promise<AuthorityState>;
  /**
   * Checks a page's `authority` against the one this replica follows: the same writer and key
   * pass; anything else is `fork`, and the replica stops. Before its first commit it follows
   * nothing, and the `start` commit binds it.
   */
  follow(authority: CoordinatorAuthority): Promise<Result<{ epoch: number }, SyncError>>;
  /** Whether it has ingested the `start` commit, and so the whole baseline. */
  baseline(): Promise<boolean>;
  /**
   * `factory replica --rebuild`, after a `fork` or `ahead`: exports the local log for inspection,
   * then empties it so the replica copies the coordinator's log from the start. Blobs are kept.
   */
  rebuild(): Promise<Result<{ exported: number; path: string }, SyncError>>;
}

export type ReplicaStatus = {
  readiness?: StandbyReadiness;
  /** `copying`: not yet holding the `start` commit, so it serves nothing (ADR-0013). */
  state: "connecting" | "copying" | "tailing" | "stopped" | "failed" | "rebuilding";
  coordinator?: NodeId;
  /** When the last page arrived (ms since the epoch). */
  syncedAt?: number;
  /** Commits the coordinator holds that this replica doesn't yet, when known. */
  lagCommits?: number;
  /** Why it is `failed` or retrying. `fork` and `ahead` stop it until a person acts. */
  error?: SyncError;
};

/**
 * Keeps a replica's log in step with its coordinator: hello, then tail it from its last commit.
 * It follows only the address it was given, and only the authority it first saw there.
 */
export interface Replicator {
  /** Runs until `signal` aborts. Retries with backoff; never throws for network trouble. */
  run(signal: AbortSignal): Promise<void>;
  status(): ReplicaStatus;
}

/** What a replicator is built from (P2-01b). The composition root passes the domain's refs. */
export type ReplicatorOptions = {
  candidates?: readonly Candidate[];
  standbySnapshot?: () => Promise<{
    tip: CommitRef | undefined;
    refs: ReadonlyMap<Sha256, Set<string>>;
  }>;

  log: ReplicaLog;
  transport: PeerTransport;
  /** The coordinator, by one address (`factory replica --coordinator <addr>`). */
  coordinator: PeerAddress;
  roles: NodeRole[];
  /** What each event references, for `ReplicaBlobs.pin`. */
  blobRefs?: BlobReferences;
  blobs?: ReplicaBlobs;
};

// ─── Blobs ───────────────────────────────────────────────────────────────────────────────────────

/**
 * A replica's blob store: local first, then the coordinator on a miss, checked against the hash
 * and cached. Replicas fetch on first view, and `pin` a run to keep it readable offline.
 */
export interface ReplicaBlobs extends BlobStore {
  /** Fetches each listed blob not yet cached. */
  pin(
    hashes: readonly Sha256[],
    signal?: AbortSignal,
  ): Promise<{ fetched: number; missing: Sha256[] }>;
}

/**
 * The coordinator's record of one successful lease upload (`WORKER_ROUTES.blob` PUT), kept in
 * its store by P2-02. `report` requires one for every blob an outcome names.
 */
export type UploadReceipt = {
  leaseId: LeaseId;
  fence: Fence;
  hash: Sha256;
  sizeBytes: number;
  mediaType: string;
  /** True when the coordinator already held the bytes. Still a receipt. */
  existing: boolean;
  at: number;
};

/** A worker's blob store for one lease: reads and uploads go to the coordinator under `fence`. */
export type LeaseBlobs = (fence: Fence) => BlobStore;

// ─── Transport ───────────────────────────────────────────────────────────────────────────────────

export type PeerAddress =
  /** A Unix socket (0600) on this machine: a worker or replica process beside the coordinator. */
  | { transport: "unix"; socketPath: string }
  /** A tailnet peer, reached through this node's factory-net (`NetClient.fetch`). */
  | { transport: "tailnet"; host: string; port?: number }
  /** A device-key peer reached at a certificate-verified HTTPS origin. */
  | { transport: "https"; origin: string };

export type PeerRequest = {
  method: "GET" | "POST" | "PUT";
  /** The full request path, `SYNC_PREFIX` included (`SYNC_ROUTES`, `WORKER_ROUTES`), with its query string. */
  path: string;
  headers?: Record<string, string>;
  body?: Uint8Array;
  /** Aborts the request, long-polls included (`NetClient.fetch` gains it, P2-01b). */
  signal?: AbortSignal;
  /** Overrides the transport's default timeout; a long-poll sets `waitMs` plus a margin. */
  timeoutMs?: number;
};

export type PeerResponse = {
  status: number;
  /** Lowercased names. */
  headers: Record<string, string>;
  body: Uint8Array;
};

export type TransportError = {
  /**
   * `unreachable`: no route, offline, or (on a tailnet) a policy drop, which looks the same
   * (ADR-0005). `timeout`: no answer in time. `aborted`: the caller's signal. `protocol`: an
   * answer that isn't HTTP we expect.
   */
  code: "unreachable" | "timeout" | "aborted" | "protocol";
  message: string;
};

/** The client side. Adds `NODE_HEADER`; never retries on its own. */
export interface PeerTransport {
  request(peer: PeerAddress, request: PeerRequest): Promise<Result<PeerResponse, TransportError>>;
}

export type InboundPeerRequest = {
  method: string;
  /** Path and query string, as received. */
  path: string;
  headers: Record<string, string>;
  body: Uint8Array;
  signal: AbortSignal;
};

/** The server side: serves sync routes on one transport until `signal` aborts. */
export interface PeerListener {
  listen(
    handle: (caller: TransportCaller, request: InboundPeerRequest) => Promise<PeerResponse>,
    signal: AbortSignal,
  ): Promise<{ address: PeerAddress; closed: Promise<void> }>;
}

/**
 * A group of routes the sync server mounts under `prefix`, after authentication. P2-01b serves
 * hello, log, commit and replica blobs; P2-02 adds `WORKER_ROUTES`. A group answers only paths
 * under its prefix.
 */
export interface SyncRoutes {
  admitWorker?(): Promise<SyncError | undefined>;
  readonly prefix: string;
  handle(peer: PeerIdentity, request: InboundPeerRequest): Promise<PeerResponse>;
}

export { standbyReadiness, standbyReferences } from "./blobs.ts";
// Transfer-capable adapters share the sync package's public entry point.
export { handoffHandler } from "./handoff.ts";
export { promotionSourceLog } from "./log.ts";
export {
  listOrphans,
  type OrphanArchive,
  quarantineOrphans,
  replicaQuarantine,
} from "./quarantine.ts";
export { standbySnapshot } from "./standby.ts";
