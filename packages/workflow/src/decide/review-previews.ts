import type { DirectoryAuthentication, EventEnvelope, Principal } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import { digestOf } from "../canonical.ts";
import type { LeaseId, ReviewTarget, ReviewView, StartReview } from "../contract.ts";
import { isForgeEffect } from "../forge-effects.ts";
import { currentChange, type RunView, sameStageInstance, TERMINAL } from "../state.ts";
import { requireSteerer } from "./access.ts";
import { type DecisionContext, emit, refuse, samePrincipal } from "./context.ts";

export type ReviewRecord = ReviewView & {
  runId: string;
  fence?: Fence;
  leaseId?: LeaseId;
  claimId?: string;
  hook?: string;
  cleanup?: boolean;
  port?: number;
  openedAt?: string;
  pool?: string;
  exclusive?: boolean;
};
export type ReviewBody = { type: "review"; reviewId: string } & (
  | {
      op: "start";
      limits?: { principal: number; team: number };
      request: StartReview;
      by: Principal;
      proof: DirectoryAuthentication;
    }
  | { op: "stop"; by: Principal; proof: DirectoryAuthentication }
  | {
      op: "claim";
      fence: Fence;
      leaseId: LeaseId;
      claimId: string;
      pool: string;
      exclusive: boolean;
      cap: number;
      hook?: string;
    }
  | { op: "publish"; previewId: string; url: string; port: number; leaseId: LeaseId }
  | { op: "end"; reason: "expired" | "failed" | "superseded" | "applied" | "stopped" }
  | { op: "cleaned" }
);
export function reviewTarget(run: RunView) {
  const a = currentChange(run);
  if (
    !a?.git ||
    TERMINAL.has(run.status) ||
    ["applying", "verifying_live", "rolling_back"].includes(run.status) ||
    run.closedReviewHead === a.git.commit
  )
    return;
  const openPull =
    !!a.git.pullRequest ||
    Object.values(run.effects).some(
      (e) =>
        isForgeEffect(e.effect, "open_change") &&
        e.artifactHash === a.hash &&
        e.status === "succeeded",
    );
  if (
    !openPull &&
    !Object.values(run.approvals).some(
      (p) =>
        (p.status === "open" || (p.status === "satisfied" && run.status === "approved")) &&
        p.bindsTo.some((b) => b.name === a.name && b.hash === a.hash),
    )
  )
    return;
  return { artifactHash: a.hash, headSha: a.git.commit, stage: a.stage, repo: a.git.repo };
}
export const activeReview = (r: ReviewRecord) => ["queued", "starting", "open"].includes(r.state);
const matches = (a: ReviewTarget, b: ReviewTarget) =>
  a.artifactHash === b.artifactHash && a.headSha === b.headSha;
export function endReview(m: DecisionContext, r: ReviewRecord, reason: string) {
  const link = { reviewId: r.reviewId, artifactHash: r.artifactHash, headSha: r.headSha };
  if (r.state === "open")
    emit(m, "preview.closed", {
      runId: r.runId,
      stage: r.stage,
      previewId: r.previewId,
      review: link,
      reason: reason === "expired" ? "lease_lost" : reason === "failed" ? "failed" : "canceled",
      ...(reason === "failed" ? {} : { reviewReason: reason }),
    });
  emit(m, "review.ended", { runId: r.runId, reviewId: r.reviewId, reason });
}
export function decideReview(m: DecisionContext, b: ReviewBody, active: ReviewRecord[]) {
  const run = m.s;
  const target = reviewTarget(run);
  const r = run.reviews?.[b.reviewId];
  const common = { runId: run.runId, reviewId: b.reviewId };
  if (b.op === "start" || b.op === "stop") {
    if (
      !samePrincipal(b.by, m.actor.kind === "user" ? m.actor : undefined) ||
      (m.directory
        ? !m.directory.canActAs?.(b.proof, b.by, "read")
        : !samePrincipal(m.deps.identity.owner, b.by))
    )
      return refuse("not_eligible", "Read access is required.");
  }
  if (b.op === "start") {
    const key = digestOf([b.by.kind, b.by.id, b.request.key]);
    const previous = run.reviewKeys?.[key];
    if (previous) {
      const old = run.reviews?.[previous];
      if (!old || !matches(old, b.request))
        return refuse("stale_binding", "The request key names another target.");
      return;
    }
    if (!target || !matches(target, b.request))
      return refuse("stale_binding", "The review target has changed.");
    const coalesced = Object.values(run.reviews ?? {}).find(
      (x) =>
        activeReview(x) &&
        x.expiresAt > m.now &&
        matches(x, target) &&
        sameStageInstance(x.stage, target.stage),
    );
    if (coalesced) {
      emit(m, "review.joined", { ...common, reviewId: coalesced.reviewId, key });
      return;
    }
    const live = active.filter((x) => activeReview(x) && x.expiresAt > m.now);
    if (
      live.length >= (b.limits?.team ?? 5) ||
      live.filter(
        (x) => samePrincipal(x.requestedBy, b.by) || m.directory?.samePerson(x.requestedBy, b.by),
      ).length >= (b.limits?.principal ?? 2)
    )
      return refuse("not_applicable", "The review preview limit is reached.");
    emit(m, "review.queued", {
      ...common,
      key,
      stage: target.stage,
      artifactHash: target.artifactHash,
      headSha: target.headSha,
      requestedBy: b.by,
      expiresAt: m.now + 300000,
    });
    return;
  }
  if (!r) return refuse("not_applicable", "Unknown review.");
  if (b.op === "stop" && !samePrincipal(b.by, r.requestedBy)) requireSteerer(m, b.by);
  if (b.op === "cleaned") {
    if (!activeReview(r) && r.cleanup) emit(m, "review.cleaned", common);
    return;
  }
  if (!activeReview(r)) {
    if (b.op === "stop") emit(m, "review.stop_acknowledged", common);
    return;
  }
  if (b.op === "stop" || b.op === "end") {
    endReview(m, r, b.op === "stop" ? "stopped" : b.reason);
    return;
  }
  if (!target || !matches(r, target) || m.now >= r.expiresAt)
    return refuse("stale_binding", "The review ended.");
  const stream = `review:${r.reviewId}`;
  const lease = m.leases?.get(stream);
  const fence = b.op === "claim" ? b.fence : r.fence;
  if (
    !fence ||
    fence.stream !== stream ||
    !lease ||
    lease.expires <= m.now ||
    lease.epoch !== fence.epoch ||
    lease.generation !== fence.generation ||
    lease.holder !== fence.holder
  )
    return refuse("stale_fence", "The review lease ended.");
  if (b.op === "claim" && r.state === "queued") {
    emit(m, "review.claimed", {
      ...common,
      fence: b.fence,
      leaseId: b.leaseId,
      claimId: b.claimId,
      pool: b.pool,
      exclusive: b.exclusive,
      expiresAt: Math.min(m.now + 1800000, b.cap),
      ...(b.hook ? { hook: b.hook } : {}),
    });
    return;
  }
  if (b.op === "publish" && r.state === "starting" && b.leaseId === r.leaseId) {
    emit(m, "preview.opened", {
      runId: r.runId,
      stage: r.stage,
      leaseId: r.leaseId,
      node: r.fence?.holder,
      port: b.port,
      previewId: b.previewId,
      url: b.url,
      review: { reviewId: r.reviewId, artifactHash: r.artifactHash, headSha: r.headSha },
    });
    return;
  }
  refuse("not_applicable", "This review no longer expects that operation.");
}

export function foldReview(s: RunView, e: EventEnvelope) {
  const p = e.payload as ReviewRecord & { key: string; review?: { reviewId: string } };
  const id = e.type.startsWith("preview.") ? p.review?.reviewId : p.reviewId;
  if (!id || id === "__proto__" || id === "constructor" || id === "prototype") return;
  if (e.type === "review.queued") {
    s.reviews ??= {};
    s.reviews[id] = {
      runId: p.runId,
      stage: p.stage,
      requestedBy: p.requestedBy,
      reviewId: p.reviewId,
      artifactHash: p.artifactHash,
      headSha: p.headSha,
      expiresAt: p.expiresAt,
      state: "queued",
    };
  }
  if (e.type === "review.queued" || e.type === "review.joined") {
    s.reviewKeys = { ...s.reviewKeys, [p.key]: id };
  }
  if (!s.reviews || !Object.hasOwn(s.reviews, id)) return;
  const r = s.reviews[id];
  if (!r) return;
  if (e.type === "review.claimed")
    Object.assign(r, {
      state: "starting",
      leaseId: p.leaseId,
      fence: p.fence,
      expiresAt: p.expiresAt,
      claimId: p.claimId,
      pool: p.pool,
      exclusive: p.exclusive,
      ...(p.hook ? { hook: p.hook } : {}),
    });
  if (e.type === "preview.opened" && p.review)
    Object.assign(r, {
      state: "open",
      previewId: p.previewId,
      url: p.url,
      port: p.port,
      openedAt: e.occurredAt,
    });
  if (e.type === "review.ended") {
    r.state = p.reason === "failed" ? "failed" : "closed";
    r.reason = p.reason ?? "stopped";
    r.cleanup = !!r.fence;
    delete r.url;
  }
  if (e.type === "review.cleaned") delete r.cleanup;
}
