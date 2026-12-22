/**
 * The server reads everything through a `ReadModelSource`. Two implementations ship:
 * `memorySource` (built from a FactoryEvent sequence, for tests and demo data) and
 * `coreSource` (over packages/core's event log in packages/store).
 */
import {
  type EventEnvelope,
  type EventId,
  type FactoryEvent,
  type FindingsReportedPayload,
  type InboxItem,
  type LeaseGrantedPayload,
  type LedgerEntry,
  type Principal,
  parseEventId,
  type RunDetailResponse,
  type RunSummary,
  type Sha256,
  type StageInstance,
  validate,
  type WorkItemsResponse,
} from "@agentrail/contracts";
import { createProjection, type PolicyBook, type Projection } from "./projection.ts";

export type EventsResult =
  | { ok: true; events: FactoryEvent[] }
  | { ok: false; error: "unknown_event_id" };

export interface EventsQuery {
  /** Return events strictly after this one, in log order. Omitted: from the start of the log. */
  after?: EventId;
  /** Only this run's events. */
  runId?: string;
  limit: number;
}

/** A ledger time window (RFC 3339): `from` inclusive, `to` exclusive, on when a run finished. */
export interface LedgerQuery {
  from?: string;
  to?: string;
}

export type AttemptContextProvenance = {
  stage: StageInstance;
  leaseId: string;
  records: { id: string; revision: number }[];
};

export interface ReadModelSource {
  restrictedRun?(id: string): boolean | Promise<boolean>;
  restrictedEvent?(event: FactoryEvent): boolean;
  blobAvailability?(
    hash: string,
    restricted: boolean,
    ref?: EventId,
  ): Promise<import("@agentrail/workflow").BlobRead | undefined>;
  /** Enable Slack in default approval channels once the coordinator wires its app. */
  enableSlack?(): void;
  /** Owner-socket diagnostics for findings and replay, read in one store transaction. */
  snapshot?(): Promise<{ events: EventEnvelope[]; projections: { key: string; value: string }[] }>;
  listRuns(): Promise<RunSummary[]>;
  /** Undefined when the run is unknown. */
  getRun(id: string, viewer?: Principal): Promise<RunDetailResponse | undefined>;
  /** The context IDs and revisions in the stored requests for the visible run's grants. */
  contextProvenance?(grants: readonly LeaseGrantedPayload[]): Promise<AttemptContextProvenance[]>;
  inbox(viewer?: Principal): Promise<InboxItem[]>;
  /**
   * The run ledger (`@agentrail/ledger`'s projection over the same events), sorted by id, kept to
   * entries whose run finished in the window (`inWindow`: `finishedAt`, else `updatedAt`).
   */
  ledger(query?: LedgerQuery): Promise<LedgerEntry[]>;
  listWorkItems(): Promise<WorkItemsResponse>;
  findingsReports?(): Promise<(FindingsReportedPayload & { at: string })[]>;
  restrictedBlob?(hash: string): Promise<boolean>;
  attachmentType?(hash: string): string | undefined;
  referencesBlob(hash: string): Promise<boolean>;
  hasRun(id: string): Promise<boolean>;
  /** Events after a cursor. `unknown_event_id` when `after` is not in the log. */
  events(query: EventsQuery): Promise<EventsResult>;
  /** The id of the newest event, if any. */
  head(): Promise<EventId | undefined>;
  /**
   * Live subscription: `onAppend` runs after new events become readable through `events`.
   * It carries no payload; readers pull from their own cursor, so nothing is buffered per
   * subscriber and a notification can never be missed between a read and the next wait.
   */
  subscribe(onAppend: () => void): () => void;
  /**
   * Where approval policies come from (the pinned configurations' `approvals`), for
   * `ApprovalView.rules` and the viewer's rights. Replaces any earlier book. Configurations are loaded on read. Optional: a source without it shows no rules.
   */
  usePolicies?(book: PolicyBook): void;
  /** Optional short subject from Slack triage. Never edits the recorded work item. */
  useTriageTitles?(
    read: (hash: Sha256) => Promise<string | undefined>,
  ): (id: string) => Promise<string | undefined>;
}

export interface MemorySourceOptions {
  slackEnabled?: boolean;
  /** The local owner. Gate asks in the inbox belong to them. */
  owner?: Principal;
  /** Clock used when reading approval expiry. */
  now?: () => number;
  /** Check every event against the v1beta1 catalog schema (default true). */
  validateEvents?: boolean;
  /** Pinned configurations' approval policies (see `ReadModelSource.usePolicies`). */
  policies?: PolicyBook;
}

export const LOCAL_OWNER: Principal = { kind: "user", id: "owner", displayName: "Local owner" };

export interface SourceSnapshot {
  projection: ReturnType<Projection["snapshot"]>;
}

/** A read-model source over a projection, fed by `append`. Shared by both implementations. */
export function projectionSource(
  options: MemorySourceOptions = {},
  saved?: { state: SourceSnapshot; history: () => AsyncIterable<FactoryEvent> },
) {
  let book = options.policies;
  const { policies: _policies, ...rest } = options;
  const projection: Projection = createProjection(
    {
      ...rest,
      owner: options.owner ?? LOCAL_OWNER,
      policies: () => book,
    },
    saved?.state.projection,
  );
  const history = saved?.history;
  let loading: Promise<void> | undefined;
  function loadHistory() {
    if (history)
      loading ??= projection.restoreHistory(history()).catch((error) => {
        loading = undefined;
        throw error;
      });
    return loading;
  }
  const listeners = new Set<() => void>();
  const check = options.validateEvents ?? true;

  function notify() {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A broken subscriber must not stop the others.
      }
    }
  }

  /** Folds events in log order. Returns how many were new. Invalid events throw. */
  function append(events: readonly FactoryEvent[]): number {
    let added = 0;
    for (const event of events) {
      if (check) {
        const result = validate("Event", event);
        if (!result.ok)
          throw new TypeError(
            `event ${event.id} (${event.type}) is not a valid catalog event: ${result.errors
              .slice(0, 3)
              .map((e) => `${e.pointer || "/"} ${e.message}`)
              .join("; ")}`,
          );
      }
      if (projection.apply(event)) added++;
    }
    if (added > 0) notify();
    return added;
  }

  let readTitle: ((hash: Sha256) => Promise<string | undefined>) | undefined;
  const titles = new Map<Sha256, string>();
  // A cold projection may include years of runs. Bound both pending blob reads and the cache.
  async function withTitles<T>(rows: T[], apply: (row: T) => Promise<void>) {
    if (!readTitle) return;
    const batch = 8;
    for (let offset = 0; offset < rows.length; offset += batch)
      await Promise.all(rows.slice(offset, offset + batch).map(apply));
  }
  async function triageTitle(id: string) {
    if (!readTitle) return;
    // Rebuild retention and classification from the log after restoring a checkpoint.
    await loadHistory();
    const hash = projection.triageHash(id);
    if (!hash) return;
    const cached = titles.get(hash);
    if (cached) return cached;
    const title = await readTitle(hash).catch(() => undefined);
    if (!title || projection.triageHash(id) !== hash) return;
    if (titles.size >= 2048) {
      const oldest = titles.keys().next();
      if (!oldest.done) titles.delete(oldest.value);
    }
    titles.set(hash, title);
    return title;
  }

  const source: ReadModelSource = {
    useTriageTitles(read) {
      readTitle = read;
      titles.clear();
      return triageTitle;
    },
    enableSlack: projection.enableSlack,
    usePolicies(next) {
      book = next;
    },
    async listRuns() {
      const runs = projection.listRuns();
      await withTitles(runs, async (run) => {
        const title = await triageTitle(run.id);
        if (title) run.workItem.title = title;
      });
      return runs;
    },
    async getRun(id, viewer) {
      if (!projection.hasRun(id)) return undefined;
      await loadHistory();
      const digest = projection.approvalConfigDigest(id);
      if (digest) await book?.prime?.(digest);
      const detail = projection.getRun(id, viewer);
      const title = await triageTitle(id);
      if (title && detail) {
        detail.run.workItem.title = title;
        if (detail.workItem) detail.workItem.title = title;
      }
      return detail;
    },
    async inbox(viewer) {
      const current = book;
      if (current?.prime)
        await Promise.all(projection.inboxConfigDigests().map((digest) => current.prime?.(digest)));
      const items = projection.inbox(viewer);
      await withTitles(items, async (item) => {
        const title = await triageTitle(item.run.id);
        if (title) item.title = item.workItem.title = title;
      });
      return items;
    },
    async listWorkItems() {
      const items = projection.listWorkItems();
      await withTitles(items, async ({ workItem, runIds }) => {
        const title = runIds[0] && (await triageTitle(runIds[0]));
        if (title) workItem.title = title;
      });
      return items;
    },
    findingsReports: async () => projection.findingsReports(),
    blobAvailability: async (hash, restricted, ref) => {
      await loadHistory();
      return projection.blobAvailability(hash, restricted, ref);
    },
    restrictedRun: projection.restrictedRun,
    restrictedEvent: projection.restrictedEvent,
    restrictedBlob: async (hash) => projection.restrictedBlob(hash),
    attachmentType: projection.attachmentType,
    referencesBlob: async (hash) => projection.referencesBlob(hash),
    ledger: async (query) => projection.ledgerEntries(query),
    hasRun: async (id) => projection.hasRun(id),
    head: async () => projection.head(),
    async events({ after, runId, limit }) {
      await loadHistory();
      let position = -1;
      if (after !== undefined) {
        const found = projection.position(after);
        if (found === undefined) return { ok: false, error: "unknown_event_id" };
        position = found;
      }
      return { ok: true, events: projection.eventsAfter(position, limit, runId) };
    },
    subscribe(onAppend) {
      listeners.add(onAppend);
      return () => listeners.delete(onAppend);
    },
  };
  return {
    source,
    append,
    size: () => projection.size(),
    snapshot: (): SourceSnapshot => ({ projection: projection.snapshot() }),
  };
}

/** An in-memory source built from a FactoryEvent sequence. `append` adds more, live. */
export function memorySource(events: readonly FactoryEvent[] = [], options?: MemorySourceOptions) {
  const inner = projectionSource(options);
  inner.append(events);
  return {
    ...inner.source,
    append: (more: readonly FactoryEvent[]) => inner.append(more),
  };
}

/** True when `id` is a syntactically valid event id. */
export function isEventId(id: string): id is EventId {
  try {
    parseEventId(id);
    return true;
  } catch {
    return false;
  }
}
