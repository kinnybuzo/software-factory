/** The server's incremental read models over the durable core event log. */
import { gunzipSync, gzipSync } from "node:zlib";
import { validId } from "@agentrail/context";
import {
  type Actor,
  type EventEnvelope,
  type FactoryEvent,
  loadSchemas,
  type Principal,
  validate,
  validateRef,
} from "@agentrail/contracts";
import { type Domain, type EngineOptions, engine, type Handled } from "@agentrail/core";
import type { EventStore } from "@agentrail/store";
import { accessIn, sameStageInstance } from "@agentrail/workflow";
import type { PolicyBook } from "./projection.ts";
import {
  type AttemptContextProvenance,
  projectionSource,
  type ReadModelSource,
  type SourceSnapshot,
} from "./source.ts";

/** A catalog event before the engine gives it an id, clock and stream position. */
export interface CatalogFact {
  type: FactoryEvent["type"];
  typeVersion: number;
  payload: unknown;
  stream: string;
  actor: Actor;
  /** Wall-clock time to record (ms since the epoch). Defaults to now. */
  at?: number;
  correlationId?: string;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Body = { type: string; typeVersion: number; payload: Json };

/** A core refusal of a catalog append, with the command key it refused. */
export class CoreAppendError extends Error {
  readonly code: Extract<Handled, { ok: false }>["error"];
  readonly key: string;

  constructor(key: string, code: CoreAppendError["code"]) {
    super(`append ${key}: ${code}`);
    this.code = code;
    this.key = key;
  }
}

export interface CoreSourceOptions {
  /** Skip shared checkpoint writes for one-shot readers. */
  readOnly?: boolean;
  /** The local node id that appends (default "local"). */
  node?: string;
  identity?: EngineOptions["identity"];
  owner?: Principal;
  /** Also re-read the log on this interval, for writers that bypass `append`. 0 disables. */
  pollMs?: number;
  /** Called when the background poll fails (it keeps going). */
  onError?: (error: unknown) => void;
  /** Pinned configurations' approval policies (see `ReadModelSource.usePolicies`). */
  policies?: PolicyBook;
}

/** A domain whose commands each carry one catalog fact, validated against the catalog. */
const passThrough: Domain<Body, Record<string, never>> = {
  projections: {},
  decide: (command) => [command.body],
  // Conversation effects are reconciled by the connector. Their outcomes
  // use the catalog schema rather than core's internal completion envelope.
  ownsOutcomes: (stream) => stream === "thread-actions",
  accepts: (event) => validate("Event", event).ok,
};

// The catalog selects a single schema by event type. Other domains can commit envelopes
// with the same type, so check the selected branch before handing its payload to a reducer.
const catalog = loadSchemas().find((entry) => entry.kind === "Event");
if (!catalog) throw new Error("Event catalog is missing");
const branches = catalog.schema.allOf as {
  if: { properties: { type: { const: string }; typeVersion?: { const?: number } } };
  then: { $ref: string };
}[];
const eventSchemas = new Map(
  branches.map((b) => [
    b.if.properties.type.const + "@" + (b.if.properties.typeVersion?.const ?? 1),
    catalog.id + b.then.$ref,
  ]),
);
function catalogEvent(event: EventEnvelope): event is FactoryEvent {
  const ref = eventSchemas.get(event.type + "@" + event.typeVersion);
  return ref !== undefined && validateRef(ref, event).ok;
}

// Bump the key when the reducer or snapshot format changes. The log remains authoritative.
const CHECKPOINT = "server-read-models/v6";
interface Checkpoint {
  cursor: number | string;
  skipped: number;
  state: SourceSnapshot;
}

export async function coreSource(store: EventStore, options: CoreSourceOptions = {}) {
  let at: number | undefined;
  const writer = engine(
    store,
    options.node ?? "local",
    passThrough as never,
    () => at ?? Date.now(),
    options.identity ? { identity: options.identity } : {},
  );
  const projectionOptions = {
    validateEvents: false,
    ...(options.owner ? { owner: options.owner } : {}),
    ...(options.policies ? { policies: options.policies } : {}),
  };
  function warn(error: unknown) {
    if (options.onError) options.onError(error);
    else console.warn("Server read-model checkpoint unavailable", error);
  }
  async function* historyThrough(end: number | string) {
    let position: number | string = 0;
    while (BigInt(position) < BigInt(end)) {
      const page = await writer.historyPage(position, 256);
      if (!page.length) throw new Error("Checkpoint exceeds stored history");
      for (const row of page) {
        position = row.position;
        if (catalogEvent(row.event)) yield row.event;
        if (BigInt(position) === BigInt(end)) return;
      }
    }
  }
  async function restore() {
    try {
      const raw = await writer.checkpoint(CHECKPOINT);
      if (raw !== undefined) {
        const { cursor, skipped, state }: Checkpoint = JSON.parse(
          gunzipSync(Buffer.from(raw, "base64")).toString(),
        );
        const inner = projectionSource(projectionOptions, {
          state,
          history: () => historyThrough(cursor),
        });
        return { inner, cursor, skipped };
      }
    } catch (error) {
      warn(error);
    }
    return { inner: projectionSource(projectionOptions), cursor: 0, skipped: 0 };
  }
  const restored = await restore();
  const inner = restored.inner;
  let { cursor, skipped } = restored;
  let pending = 0;

  async function checkpoint() {
    if (pending === 0 || options.readOnly) return;
    try {
      await writer.saveCheckpoint(CHECKPOINT, cursor, () => {
        const data: Checkpoint = { cursor, skipped, state: inner.snapshot() };
        return gzipSync(JSON.stringify(data), { level: 1 }).toString("base64");
      });
    } catch (error) {
      warn(error);
    }
    pending = 0;
  }

  // One reader at a time: concurrent syncs would race on the cursor.
  let chain: Promise<unknown> = Promise.resolve();
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  }

  /** Reads events committed since the last sync and folds them. Returns how many were new. */
  function sync() {
    return serial(async () => {
      queued = false;
      let added = 0;
      while (true) {
        const page = await writer.historyPage(cursor, 256);
        const events: FactoryEvent[] = [];
        for (const { event } of page) {
          // The engine's own events (effect results) are not catalog events; skip them.
          if (catalogEvent(event)) events.push(event);
          else skipped++;
        }
        added += inner.append(events);
        cursor = page.at(-1)?.position ?? cursor;
        pending += page.length;
        if (page.length < 256) break;
      }
      if (pending >= Math.max(256, Math.ceil((inner.size() + skipped) / 16))) await checkpoint();
      return added;
    });
  }

  /** Appends catalog facts, one command each, in order, then syncs. Keys make it idempotent. */
  function append(facts: readonly (CatalogFact & { key: string })[]) {
    return serial(async () => {
      const ids: string[] = [];
      for (const fact of facts) {
        at = fact.at;
        try {
          const result = await writer.handle({
            key: fact.key,
            stream: fact.stream,
            actor: fact.actor,
            body: { type: fact.type, typeVersion: fact.typeVersion, payload: fact.payload as Json },
            ...(fact.correlationId === undefined ? {} : { correlationId: fact.correlationId }),
          });
          if (!result.ok) throw new CoreAppendError(fact.key, result.error);
          ids.push(...result.ids);
        } finally {
          at = undefined;
        }
      }
      return ids;
    }).then(async (ids) => {
      await sync();
      return ids;
    });
  }

  // Coalesce bursts. Clear the flag when the reader starts so a commit racing the last
  // page can still schedule the next read.
  let queued = false;
  function wake() {
    if (queued) return;
    queued = true;
    void sync().catch((error) => options.onError?.(error));
  }
  const unsubscribe = writer.subscribe(wake);
  try {
    await sync();
    await serial(checkpoint);
  } catch (error) {
    unsubscribe();
    throw error;
  }
  const timer =
    options.pollMs && options.pollMs > 0 ? setInterval(wake, options.pollMs) : undefined;
  timer?.unref?.();

  const source: ReadModelSource = {
    ...inner.source,
    async contextProvenance(grants) {
      if (grants.length === 0) return [];
      return store.transaction(async (tx) => {
        const attempts: AttemptContextProvenance[] = [];
        for (const { leaseId, runId, stage } of grants) {
          const record = await accessIn(tx, leaseId);
          if (!record || record.runId !== runId || !sameStageInstance(record.stage, stage))
            continue;
          const records = (record.request.context?.pack?.items ?? []).flatMap((item) =>
            item.source === "record" && validId(item.id) && item.revision !== undefined
              ? [{ id: item.id, revision: item.revision }]
              : [],
          );
          if (records.length) attempts.push({ stage, leaseId, records });
        }
        return attempts;
      });
    },
  };
  return {
    ...source,
    snapshot: () =>
      store.transaction(async (tx) => ({
        events: await tx.history(),
        projections: await tx.projectionRows(),
      })),
    append,
    sync,
    /** Non-catalog events the log holds (engine bookkeeping), which the API does not expose. */
    skipped: () => skipped,
    /** Stops polling. The caller closes the store. */
    async close() {
      if (timer) clearInterval(timer);
      unsubscribe();
      await serial(checkpoint);
    },
  };
}

export type CoreSource = Awaited<ReturnType<typeof coreSource>>;
