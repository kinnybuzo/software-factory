import { isIPv4 } from "node:net";
import type { NodeId, Sha256 } from "@agentrail/contracts";
import { type Fence, type Json, requestDigest } from "@agentrail/core";
import { createSecretGuard, sessionUrlSecrets } from "@agentrail/harness/secrets";
import { canonical, hashBytes, sha256Hex } from "../canonical.ts";
import type { Result, WorkerRefusal } from "../contract.ts";
import { LEASE_LAPSED } from "../decide.ts";
import type { LeaseUpload } from "../dispatch-records.ts";
import { requestBlobs } from "../dispatch-request.ts";
import { SYSTEM } from "../domain.ts";
import { runStream } from "../engine.ts";
import { type BlackboardNote, blackboardPage } from "../fanout.ts";
import { agentAttempt, type RunView } from "../state.ts";
import type { DispatchContext } from "./context.ts";
import { confirmCapped, current, live, own, runIn } from "./lease.ts";
import { ok, refuse, stale, unrecorded } from "./refusals.ts";

export function workerSecretGuard(context: DispatchContext, text: string, callerBearer?: string) {
  const { access, handedOut } = context;
  const guard = createSecretGuard();
  for (const value of access.credentials?.() ?? []) guard.addCredential(value);
  if (callerBearer) guard.addCredential(callerBearer);
  // After restart, factory-net sessions still use a loopback or Docker-reachable host,
  // a dispatcher-assigned id and a 32-byte base64url secret. Relays add /git.
  for (const [url, ipv4] of text.matchAll(
    /http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|host\.docker\.internal|((?:\d{1,3}\.){3}\d{1,3})):\d{1,5}\/(?:git\/)?gs:[A-Za-z0-9._:-]{1,125}\/[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
  )) {
    if (ipv4 && !(isIPv4(ipv4) && /^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(ipv4)))
      continue;
    for (const value of sessionUrlSecrets(url)) guard.addRedaction(value);
  }
  for (const { git, model } of handedOut.values()) {
    if (git) for (const value of sessionUrlSecrets(git.remoteUrl)) guard.addRedaction(value);
    if (model) guard.addRedaction(model.token);
  }
  return guard;
}

async function leaseFor(context: DispatchContext, worker: NodeId, fence: Fence) {
  const owned = await own(context, worker, fence);
  if (!owned.ok) return owned;
  const rec = owned.value;
  if (!rec || !(await live(context, fence)).live)
    return stale(context, rec, "The lease has ended.");
  return ok(rec);
}

export function leaseBlobs(context: DispatchContext) {
  const { engine, clock, records } = context;
  return {
    /** A blob the lease's request names (its inputs, feedback, resume archive). */
    async read(
      worker: NodeId,
      fence: Fence,
      hash: string,
    ): Promise<Result<{ content: Uint8Array; mediaType: string } | null, WorkerRefusal>> {
      const rec = await leaseFor(context, worker, fence);
      if (!rec.ok) return rec;
      if (!requestBlobs(rec.value.request).has(hash))
        return refuse("not_allowed", "The lease's request doesn't name that blob.");
      const inputs = context.options.requestOptions?.attachmentStore;
      if (inputs && rec.value.request.attachments?.some((f) => "hash" in f && f.hash === hash))
        return ok(await inputs.get(hash));
      return ok(await engine.options.blobs.get(hash));
    },
    /**
     * An output uploaded under the lease. Its bytes must hash to `hash`; every upload, of bytes
     * already held too, records a receipt the report is checked against.
     */
    async write(
      worker: NodeId,
      fence: Fence,
      hash: string,
      content: Uint8Array,
      mediaType: string,
    ): Promise<Result<LeaseUpload, WorkerRefusal>> {
      const rec = await leaseFor(context, worker, fence);
      if (!rec.ok) return rec;
      if (hashBytes(content) !== hash)
        return refuse("invalid_report", "The bytes don't hash to the blob's name.");
      const existing = (await engine.options.blobs.get(hash)) !== null;
      if (!existing) await engine.options.blobs.put(content, mediaType);
      const receipt: LeaseUpload = {
        leaseId: rec.value.leaseId,
        fence,
        hash: hash as Sha256,
        sizeBytes: content.byteLength,
        mediaType,
        existing,
        at: clock(),
      };
      await records.upload(receipt);
      return ok(receipt);
    },
  };
}

/**
 * The run's blackboard, for a fanout branch's live lease that shares one: read it, a page at a
 * time, or append a note naming the revision read. The decider refuses a note over a newer
 * revision, so a sibling's note is never lost unseen. The note's key is the lease and what it
 * says, so a retry lands once.
 *
 * P2-R3a H9: a read checks the lease and that the run's branch still runs under it in one
 * transaction, so a canceled branch reads nothing although its lease row hasn't run out. A note
 * is checked by the decider against the lease's expiry in the transaction that records it, and
 * an identical retry of a note that was recorded gets its first answer before any lease check.
 */
export function leaseBlackboard(context: DispatchContext) {
  const { engine, core, store } = context;
  return {
    /**
     * At most `page.limit` notes (`BLACKBOARD_PAGE` by default, at most `BLACKBOARD_PAGE_MAX`),
     * from the first, or after the revision `page.after` names (a note's `digest`, P2-R3a L1).
     * `digest` is the board's head revision, which a note is written over; `next`, when more
     * notes follow, is the cursor of the next page.
     */
    async read(
      worker: NodeId,
      fence: Fence,
      page: { after?: string; limit?: number } = {},
    ): Promise<Result<{ notes: BlackboardNote[]; digest?: string; next?: string }, WorkerRefusal>> {
      const owned = await own(context, worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      if (!rec) return stale(context, rec, "The lease has ended.");
      if (rec.stage.branch === undefined)
        return refuse("not_allowed", "This lease runs no fanout branch.");
      let board: RunView["blackboard"];
      let share: string | undefined;
      const read = await confirmCapped(context, rec.fence, rec.cap, async (tx) => {
        const v = await runIn(tx, rec.runId);
        const cur = agentAttempt(v, rec.stage);
        if (!current(v, rec) || cur?.phase !== "leased") return "ended";
        share = v?.fanout?.share;
        board = v?.blackboard;
        return undefined;
      });
      if (!read.ok) {
        if (read.error === "not-authority")
          return refuse("not_coordinator", "This node no longer serves the blackboard.");
        return stale(context, rec, "The lease has ended.");
      }
      // Only a fanout that shares one reads it: another fanout's branches work alone (P2-32b).
      if (share !== "blackboard")
        return refuse("not_allowed", "This lease's fanout shares no blackboard.");
      const paged = blackboardPage(board?.notes ?? [], page);
      if (!paged.ok) return refuse("invalid_report", paged.error);
      return ok({
        notes: paged.notes,
        ...(board ? { digest: board.digest } : {}),
        ...(paged.next === undefined ? {} : { next: paged.next }),
      });
    },
    async append(
      worker: NodeId,
      fence: Fence,
      note: { text: string; previousDigest?: string },
      callerBearer?: string,
    ): Promise<Result<{ noteId: string; digest: string }, WorkerRefusal>> {
      const owned = await own(context, worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      if (!rec) return stale(context, rec, "The lease has ended.");
      const { runId, stage, leaseId } = rec;
      if (stage.branch === undefined)
        return refuse("not_allowed", "This lease runs no fanout branch.");
      const text = typeof note.text === "string" ? note.text : "";
      const previous = typeof note.previousDigest === "string" ? note.previousDigest : undefined;
      const said = canonical([text, previous ?? null]);
      const key = `note:${leaseId}:${sha256Hex(said)}`;
      /** The note this write recorded, by the event its command's receipt names. */
      const recorded = async () => {
        const ids = (await core.receipt(key))?.events ?? [];
        const id = ids[0];
        const event = id === undefined ? undefined : await store.transaction((tx) => tx.event(id));
        const p = event?.payload as { noteId?: string; digest?: string } | undefined;
        return p?.noteId !== undefined && p.digest !== undefined
          ? ok({ noteId: p.noteId, digest: p.digest })
          : undefined;
      };
      // A retry of a note that landed gets its first answer, whatever was written since, and
      // even once the lease has ended (receipt first, as a report's).
      const earlier = await recorded();
      if (earlier) return earlier;
      if (!(await live(context, fence)).live) return stale(context, rec, "The lease has ended.");
      // Not a stale lease: the decider says `not_applicable` for it, and this one is final.
      if ((await engine.view(runId))?.fanout?.share !== "blackboard")
        return refuse("not_allowed", "This lease's fanout shares no blackboard.");
      const guard = workerSecretGuard(context, text, callerBearer);
      const body = {
        type: "blackboard_append",
        stage,
        leaseId,
        text: guard.redact(text),
        ...(previous === undefined ? {} : { previousDigest: previous }),
      } as const;
      const lapsedOrStale = (code: string) => code === "not_applicable" || code === LEASE_LAPSED;
      const preview = await engine.preview(runId, body, SYSTEM.scheduler);
      if ("refusal" in preview)
        return lapsedOrStale(preview.refusal.code)
          ? stale(context, rec, preview.refusal.message)
          : refuse("invalid_report", preview.refusal.message);
      // Admitted under the branch's lease in the transaction that records it (P2-R3d H3): its
      // fence and current expiry, and the branch still holding it. The receipt keeps what the
      // worker said, so an identical retry is the same request.
      const handled = await engine.handleBranch(
        { key, stream: runStream(runId), actor: SYSTEM.scheduler, body: body as unknown as Json },
        fence,
        { digest: requestDigest({ worker, leaseId, note: said }) },
      );
      if (!handled.ok) {
        if (handled.error === "stale-fence") return stale(context, rec, "The lease has ended.");
        return unrecorded(context, handled.error, "the note isn't recorded");
      }
      return (
        (await recorded()) ??
        refuse("invalid_report", "The blackboard changed since it was read: read it again.")
      );
    },
  };
}
