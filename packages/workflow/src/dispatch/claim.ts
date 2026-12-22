import type { NodeId } from "@agentrail/contracts";
import type {
  AttemptAssignment,
  Result,
  WorkClaim,
  WorkerHello,
  WorkerRefusal,
} from "../contract.ts";
import type { AccessRecord } from "../dispatch-records.ts";
import { type AgentCurrent, agentPool } from "../dispatch-request.ts";
import { SYSTEM } from "../domain.ts";
import { runStream } from "../engine.ts";
import { agentAttempt, agentAttempts, TERMINAL } from "../state.ts";
import { abandon, commit, ended, grantAttempt, ours } from "./claim-access.ts";
import { close } from "./close.ts";
import type { DispatchContext } from "./context.ts";
import { handover } from "./handover.ts";
import { current, live, takeBack } from "./lease.ts";
import { fits, grantNow, heldAway, holderOf, reserve, slotOf } from "./matching.ts";
import type { WorkerGrant } from "./options.ts";
import { notTheRuns, ok, type Refused, refuse, stale, unrecorded, writer } from "./refusals.ts";

/** The longest a claim is held (`SYNC_LIMITS.waitMs`). */
const MAX_WAIT_MS = 30_000;

/**
 * Grants one ready attempt to `worker`, or says why it can't; undefined: none is ready.
 * `target`: only that run's attempts are candidates (`claimRun`), cut before any pool slot is
 * reserved or any lease granted, so no other run's attempt is ever looked at.
 */
async function grantOne(
  context: DispatchContext,
  worker: NodeId,
  said: { hello: WorkerHello; pools: readonly string[] },
  claimId: string,
  target?: string,
): Promise<Result<AttemptAssignment, WorkerRefusal> | undefined> {
  const { engine, grants, granting } = context;
  if (!grants.has(worker)) return refuse("not_allowed", `${worker} holds no worker grant here.`);
  const gate = await writer(context, "This node is a replica; claim from its coordinator.");
  if (gate) return gate;
  // The grant as it stands when an attempt is ready for it, asked once per look (H8): a
  // long-polled claim waits with no other call from its worker that would carry a revocation.
  let grant: WorkerGrant | undefined;
  const active = await engine.active();
  for (const runId of target === undefined ? active : active.filter((id) => id === target)) {
    // A run held for a worker (R3e N1) is that worker's, through `claimRun` for it, alone.
    if (heldAway(await holderOf(context, runId), runId, worker, target)) continue;
    let v = await engine.view(runId);
    if (v && !engine.config(v.configDigest)) v = await engine.prepare(runId);
    if (!v || TERMINAL.has(v.status)) continue;
    // The run's agent attempt, or each of its fanout's branches that waits for a worker.
    for (const cur of agentAttempts(v)) {
      if (cur.phase !== "ready") continue;
      const slot = slotOf(runId, cur.stage);
      if (granting.has(slot)) continue;
      let pool: ReturnType<typeof agentPool>;
      try {
        pool = agentPool(engine, v, cur);
      } catch {
        continue;
      }
      if (!grant) {
        const now = await grantNow(context, worker);
        if (!now.ok) return now;
        grant = now.value;
      }
      if (!fits(grant, said, pool)) continue;
      if (
        !grant.trusted &&
        !said.hello.attachments &&
        context.options.requestOptions?.hasAttachments?.(v.workItem)
      )
        continue;
      const free = await reserve(context, slot, pool, worker);
      if (!free) continue;
      try {
        const granted = await grantAttempt(
          context,
          worker,
          said,
          claimId,
          target,
          v,
          cur,
          pool,
          free,
        );
        if (granted) return granted;
      } finally {
        free();
      }
    }
  }
  return undefined;
}

/** The pool a lease's attempt is in, as the run stands now; `gone`: it is no longer the run's. */
async function poolNow(
  context: DispatchContext,
  rec: AccessRecord,
): Promise<ReturnType<typeof agentPool> | undefined | "gone"> {
  const { engine } = context;
  let v = await engine.view(rec.runId);
  if (v && !engine.config(v.configDigest)) v = await engine.prepare(rec.runId);
  if (!v || !current(v, rec)) return "gone";
  try {
    return agentPool(engine, v, agentAttempt(v, rec.stage) as AgentCurrent);
  } catch {
    return undefined;
  }
}

/**
 * A claim retried with an id this process answered (R1e): its assignment again, only through
 * the checks its handover made, under a deadline of its own: the lease live and the worker's,
 * not yet renewed (a renewal takes the assignment up, P2-F27), the grant and the pool as they
 * stand now (R1a-H8; one that no longer allows the attempt hands it back), and the end of a
 * handover (`commit`), which reads the lease without moving it, checks all of that again in
 * one transaction, and names the expiries confirmed now.
 */
async function answerAgain(
  context: DispatchContext,
  worker: NodeId,
  key: string,
  answer: Result<AttemptAssignment | null, WorkerRefusal>,
): Promise<Result<AttemptAssignment | null, WorkerRefusal>> {
  const { records, welcomed, replies, handedOut } = context;
  if (!answer.ok || answer.value === null) return answer;
  const a = answer.value;
  const rec = await records.get(a.lease.leaseId);
  const state = await live(context, a.lease.fence);
  // The live fence first: an ended lease's credentials are never handed out again.
  const confirmed = handedOut.get(a.lease.leaseId);
  if (
    !rec ||
    rec.closed ||
    rec.handingBack ||
    !confirmed ||
    !state.live ||
    a.lease.fence.holder !== worker
  )
    return stale(context, rec, "The claimed lease has ended.");
  if (rec.renewed)
    return stale(context, rec, "That claim was answered before; its lease isn't claimable again.");
  const it = ours(rec);
  const h = handover(context, rec.fence, state.expires);
  h.capAt(rec.cap);
  // Every hand-back from here is conditional on the assignment still being unclaimed (P2-20
  // blocker 1): the worker may have had the first answer after all, and be renewing it.
  const replay = true;
  try {
    const still = await h.step(() => grantNow(context, worker));
    if (still === undefined) return ended(context, h, it, replay);
    if (!still.value.ok)
      return abandon(context, h, it, { why: "released", refusal: still.value }, replay);
    const pool = await poolNow(context, rec);
    if (pool === "gone")
      return abandon(context, h, it, { why: "canceled", refusal: notTheRuns() }, replay);
    const said = welcomed.get(worker);
    if (!said || !pool || !fits(still.value.value, said, pool))
      return abandon(
        context,
        h,
        it,
        {
          why: "released",
          refusal: refuse("not_allowed", `${worker}'s grant no longer allows pool ${rec.pool}.`),
        },
        replay,
      );
    const done = await commit(context, h, rec, confirmed, false);
    if (!done.ok) return done;
    handedOut.set(rec.leaseId, done.value.confirmed);
    const again = ok({ ...a, lease: done.value.lease, access: done.value.access });
    const kept = replies.get(key);
    if (kept) replies.set(key, { answer: Promise.resolve(again), target: kept.target });
    return again;
  } finally {
    h.done();
  }
}

/**
 * A claim retried with an id answered before this process started: its reply (with the
 * session's and token's secrets) didn't survive. If the worker never renewed the lease it never
 * had the assignment, so nothing ran: record the release, close the lease (its record first,
 * core's lease released, then its access revoked), and the attempt is offered again at once. The
 * worker may have had the reply after all and be renewing it, so the hand-back is conditional
 * on the assignment still being unclaimed, checked and marked in one transaction (`takeBack`,
 * P2-20 blocker 1). A node that may not write the log touches nothing (R1c): the release is
 * recorded before any access goes, and a refusal is passed on.
 */
async function claimedBefore(context: DispatchContext, record: AccessRecord): Promise<Refused> {
  const { engine, records } = context;
  const gate = await writer(
    context,
    "This node may not write the log; claim from its coordinator.",
  );
  if (gate) return gate;
  const taken = "That claim was answered before; its lease isn't claimable again.";
  if (record.renewed || record.closed) return stale(context, record, taken);
  const back = await takeBack(context, record);
  if (back === "not-authority")
    return unrecorded(context, "not-authority", "the claim's lease isn't released");
  if (back === "taken" || back === "closed")
    return stale(context, await records.get(record.leaseId), taken);
  const live = back === "ours";
  if (live) {
    const released = await engine.handle({
      key: `release:${record.leaseId}`,
      stream: runStream(record.runId),
      actor: SYSTEM.scheduler,
      body: { type: "lease_released", stage: record.stage, leaseId: record.leaseId },
    });
    if (!released.ok)
      return unrecorded(context, released.error, "the claim's lease isn't released");
  }
  if ((await close(context, record, "released", { release: live })) === "not-authority")
    return unrecorded(context, "not-authority", "the claim's lease isn't released");
  return refuse("stale_fence", "The coordinator restarted before this claim's reply arrived.", {
    reason: "released",
  });
}

async function longPoll(
  context: DispatchContext,
  worker: NodeId,
  said: { hello: WorkerHello; pools: readonly string[] },
  claim: WorkClaim,
  signal: AbortSignal,
  target?: string,
): Promise<Result<AttemptAssignment | null, WorkerRefusal>> {
  const { options, waiters } = context;
  const waitMs = Math.max(0, Math.min(Number(claim.waitMs) || 0, MAX_WAIT_MS));
  const until = Date.now() + waitMs;
  // A claim may ask for fewer pools than the welcome's, never more.
  const asked = Array.isArray(claim.pools)
    ? {
        ...said,
        pools: said.pools.includes("*")
          ? claim.pools
          : said.pools.filter((p) => claim.pools?.includes(p)),
      }
    : said;
  for (;;) {
    if (!(claim.free >= 1)) return ok(null);
    const granted = await grantOne(context, worker, asked, claim.claimId, target);
    if (granted) return granted;
    const left = until - Date.now();
    if (signal.aborted || left <= 0) return ok(null);
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(left, options.pollMs ?? 250));
      waiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }
}

/**
 * Whether a claim retried after a restart asks what its lease's claim asked (P2-R3a M2): the
 * same run, or any run, as the record kept it. A record from before Wave 3b kept only the run it
 * awarded, which a retry for another run can't name.
 */
const sameScope = (record: AccessRecord, target: string | undefined) =>
  record.claimTarget === undefined
    ? target === undefined || record.runId === target
    : (record.claimTarget ?? undefined) === target;

const otherTarget = (claimId: string) =>
  refuse(
    "not_allowed",
    `Claim id ${JSON.stringify(claimId).slice(0, 140)} was used for a claim of another run; a retry names the same run, and a new claim a new id.`,
  );

/**
 * A claim (`WorkerService.claim`), for any run, or only for `target`'s attempts (`claimRun`).
 * Every check is the same either way; a target only cuts the candidates, before admission.
 * A claim id answers one target: a retry with another (a run, or any run) is refused, with
 * nothing granted, handed back or replayed. After a restart only the lease's record is left,
 * which names its run: a claim for another run under its id is refused the same way.
 */
export async function claimFor(
  context: DispatchContext,
  worker: NodeId,
  claim: WorkClaim,
  signal: AbortSignal,
  target?: string,
): Promise<Result<AttemptAssignment | null, WorkerRefusal>> {
  const { records, grants, welcomed, replies } = context;
  const grant = grants.get(worker);
  const said = welcomed.get(worker);
  if (!grant || !said)
    return refuse("not_allowed", "This coordinator hasn't welcomed the worker: say hello first.");
  if (typeof claim.claimId !== "string" || claim.claimId === "")
    return refuse("not_allowed", "A claim needs a claim id.");
  const key = JSON.stringify([worker, claim.claimId]);
  const earlier = replies.get(key);
  if (earlier) {
    if (earlier.target !== target) return otherTarget(claim.claimId);
    return answerAgain(context, worker, key, await earlier.answer);
  }
  // The answer is installed before the first await (H5): a retry racing its original waits
  // for the same answer instead of claiming a second attempt under the same claim id.
  const answer = (async () => {
    const before = await records.byClaim(worker, claim.claimId);
    if (before && !sameScope(before, target)) return otherTarget(claim.claimId);
    if (before) return claimedBefore(context, before);
    return longPoll(context, worker, said, claim, signal, target);
  })();
  replies.set(key, { answer, target });
  let result: Result<AttemptAssignment | null, WorkerRefusal>;
  try {
    result = await answer;
  } catch (error) {
    if (replies.get(key)?.answer === answer) replies.delete(key);
    throw error;
  }
  // Only an assignment is kept, until its lease's first renewal.
  if ((!result.ok || result.value === null) && replies.get(key)?.answer === answer)
    replies.delete(key);
  return result;
}

/**
 * A claim for one run's attempts only (the Factory MCP's `work.claim`: a session is bound to
 * its run). It answers what `claim` answers, after the same grant, pool and admission checks;
 * the candidates are cut to `runId` before any slot is reserved or lease granted, so no other
 * run is ever leased. A fanout's branches are the run's attempts: each claim leases at most one
 * ready branch, in branch order, under the branch's own lease (`run:<id>/b<n>`), so sessions
 * claiming one run share its branches out. A retry is answered only to the same worker for the
 * same run. A run that is unknown, finished or has nothing ready answers `null` after the
 * claim's wait, like any claim that finds nothing.
 */
export async function claimRun(
  context: DispatchContext,
  runId: string,
  worker: NodeId,
  claim: WorkClaim,
  signal: AbortSignal,
): Promise<Result<AttemptAssignment | null, WorkerRefusal>> {
  if (typeof runId !== "string" || runId === "")
    return refuse("not_allowed", "A claim for one run names the run.");
  return claimFor(context, worker, claim, signal, runId);
}
