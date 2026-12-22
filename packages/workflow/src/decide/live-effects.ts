import type { StageInstance, VerifyLiveStage } from "@agentrail/contracts";
import { digestOf } from "../canonical.ts";
import { effectForge } from "../forge-effects.ts";
import type { PullState } from "../observe.ts";
import { durationMs } from "../simple.ts";
import {
  type Current,
  type EffectRecord,
  latestAppliedEffect,
  mergeEffectOf,
  type PassRecord,
  revertKeyOf,
  windowTimerOf,
} from "../state.ts";
import { pullNumberOf, stageCompleted } from "./artifacts.ts";
import type { RunCommand } from "./commands.ts";
import { DAY, type DecisionContext, emit, sameStage, stageDef, waitMs } from "./context.ts";
import { firstGate } from "./gates.ts";
import { block, setTimer, status } from "./status.ts";

/** A verify_live stage's window when it sets none. */
const LIVE_WINDOW_MS = 30 * 60_000;

/**
 * Starts watching the live gates on the commit that landed: `verifying_live`, a pass over the
 * merged change (`gate.pass_started`, trigger `post_effect`) and the window's timer. The
 * scheduler reports each gate's result; the window's end fails a gate still without one.
 */
export function startLive(
  m: DecisionContext,
  stage: VerifyLiveStage,
  attempt: number,
): "started" | "blocked" {
  const instance = { id: stage.id, attempt, ...(m.s.loop && { iteration: m.s.loop.iteration }) };
  const subject = m.s.merged?.sha ?? latestAppliedEffect(m.s)?.artifactHash;
  if (!subject) {
    block(m, "policy_denied", `Stage ${stage.id} has no applied effect to verify.`, {
      stage: instance,
    });
    return "blocked";
  }
  status(m, "verifying_live", {
    reason: "stage_started",
    detail: `Watching ${stage.gates.join(", ")} on ${subject.slice(0, 12)}.`,
    stage: instance,
  });
  emit(m, "stage.started", { runId: m.s.runId, stage: instance, kind: "verify_live" });
  const cur = m.s.current as Extract<Current, { kind: "live" }>;
  const pass = m.s.passes[cur.passId] as PassRecord;
  emit(m, "gate.pass_started", {
    runId: m.s.runId,
    stage: instance,
    passId: pass.passId,
    trigger: "post_effect",
    artifactHash: pass.artifactHash,
    gates: stage.gates,
    plan: stage.gates.map((g) => ({
      gate: g,
      kind: m.config.gates[g]?.kind ?? "builtin.required_checks",
      enforcement: m.config.gates[g]?.enforcement ?? "hard_mandatory",
      tier: "external",
    })),
  });
  const window = durationMs(stage.window) ?? LIVE_WINDOW_MS;
  setTimer(m, windowTimerOf(pass.passId), "verify_live_window", m.now + window, {
    stage: instance,
  });
  return "started";
}

function recordLive(
  m: DecisionContext,
  pass: PassRecord,
  gate: string,
  result: "pass" | "fail" | "error",
  summary: string,
) {
  const spec = m.config.gates[gate];
  emit(m, "gate.result_recorded", {
    runId: m.s.runId,
    stage: pass.stage,
    passId: pass.passId,
    gate,
    kind: spec?.kind ?? "builtin.required_checks",
    enforcement: spec?.enforcement ?? "hard_mandatory",
    result,
    artifactHash: pass.artifactHash,
    ...(m.s.merged ? { baseSha: m.s.merged.sha } : {}),
    definitionDigest: digestOf(spec ?? { gate }),
    cached: false,
    execution: 1,
    evidence: [],
    summary: summary.slice(0, 500) || `${gate}: ${result}`,
    ...(result === "fail" ? { fingerprint: `${gate}:${m.s.merged?.sha ?? "live"}` } : {}),
  });
}

export function onLiveResult(
  m: DecisionContext,
  cmd: Extract<RunCommand, { type: "live_result" }>,
) {
  const cur = m.s.current;
  if (cur.kind !== "live" || cur.passId !== cmd.passId) return;
  const pass = m.s.passes[cmd.passId] as PassRecord;
  if (!(pass.gates ?? []).includes(cmd.gate) || pass.results[cmd.gate] !== undefined) return;
  recordLive(m, pass, cmd.gate, cmd.result, cmd.summary);
  settleLive(m, cmd.passId);
}

/** The window closed: a gate still without a result fails (a check that never arrives fails). */
export function windowClosed(m: DecisionContext, timerId: string) {
  const cur = m.s.current;
  if (cur.kind !== "live" || windowTimerOf(cur.passId) !== timerId) return;
  const pass = m.s.passes[cur.passId] as PassRecord;
  const stage = stageDef(m, pass.stage.id) as VerifyLiveStage | undefined;
  for (const gate of pass.gates ?? [])
    if (pass.results[gate] === undefined)
      recordLive(
        m,
        m.s.passes[cur.passId] as PassRecord,
        gate,
        "fail",
        `No result before the ${stage?.window ?? "30m"} window closed.`,
      );
  settleLive(m, cur.passId);
}

/**
 * Once every live gate has a result: satisfied goes on (the window's timer is canceled); a
 * mandatory failure rolls back or blocks, as the stage's `on_fail` says; a mandatory gate that
 * couldn't be read blocks as `gate_error` (a broken check never reverts a merge).
 */
function settleLive(m: DecisionContext, passId: string) {
  const pass = m.s.passes[passId] as PassRecord;
  if ((pass.gates ?? []).some((g) => pass.results[g] === undefined)) return;
  const timer = m.s.timers[windowTimerOf(passId)];
  if (timer?.open) emit(m, "timer.canceled", { timerId: timer.timerId, reason: "settled" });
  const failed = firstGate(m, pass, ["fail"]);
  const broken = failed === undefined ? firstGate(m, pass, ["error"]) : undefined;
  emit(m, "gate.pass_completed", {
    runId: m.s.runId,
    stage: pass.stage,
    passId,
    artifactHash: pass.artifactHash,
    outcome: failed ? "failed" : broken ? "error" : "satisfied",
    ...((failed ?? broken) ? { stoppedAt: failed ?? broken } : {}),
  });
  const after = m.s.passes[passId] as PassRecord;
  if (failed) return liveFailed(m, after, failed);
  if (broken) {
    stageCompleted(m, after.stage, "failed", undefined, {
      code: "gate_error",
      message: `${broken} couldn't be checked after the merge.`,
    });
    return block(m, "gate_error", `${broken} couldn't be checked after the merge.`, {
      stage: after.stage,
      blocked: { gate: broken },
    });
  }
  stageCompleted(m, after.stage, "succeeded");
  m.advance(m, after.stage.id);
}

function liveFailed(m: DecisionContext, pass: PassRecord, gate: string) {
  const stage = stageDef(m, pass.stage.id) as VerifyLiveStage | undefined;
  stageCompleted(m, pass.stage, "failed", undefined, {
    code: "verify_live_failed",
    message: `${gate} failed after the merge.`,
  });
  if (stage?.on_fail === "block")
    return block(m, "gate_failed", `${gate} failed after the merge.`, {
      stage: pass.stage,
      blocked: { gate, retriesUsed: 0 },
    });
  rollback(m, pass.stage, gate);
}

/** The first mandatory live gate that failed in the latest live pass. */
export function failedLiveGate(m: DecisionContext): string | undefined {
  const pass = m.s.lastPassId === undefined ? undefined : m.s.passes[m.s.lastPassId];
  return pass ? (firstGate(m, pass, ["fail"]) ?? firstGate(m, pass, ["error"])) : undefined;
}

/**
 * `rolling_back`: the revert pull request is opened (`github.revert`, the run's one revert), and
 * it is a new review: people review and merge it on the forge like any pull request. The run is
 * `rolled_back` when it merges, and blocks if it is closed, can't be opened, or nobody merges it
 * before the wait's deadline.
 */
function rollback(m: DecisionContext, stage: StageInstance, gate: string) {
  status(m, "rolling_back", {
    reason: "verify_live_failed",
    detail: `${gate} failed after the merge: a revert pull request is opened for review.`,
    stage,
  });
  const earlier = m.s.effects[revertKeyOf(m.s.runId)];
  if (earlier?.status === "failed" && !earlier.retryable)
    return block(
      m,
      "gate_failed",
      `${gate} failed after the merge, and the revert pull request couldn't be opened.`,
      { stage, blocked: { gate, retriesUsed: 0 } },
    );
  // An earlier revert is of a GitHub landing: it never undoes a later landing on another forge.
  const forge = foreignMerge(m.s);
  if (forge)
    return block(
      m,
      "gate_failed",
      `${gate} failed after the merge, and reverting a ${forge} merge isn't supported yet.`,
      { stage, blocked: { gate, retriesUsed: 0 } },
    );
  if (!earlier) requestRevert(m, `${gate} failed after the merge.`);
  setTimer(m, `${m.s.runId}:rollback:${stage.attempt}`, "wait", m.now + waitMs(m), { stage });
}

/**
 * The forge of the run's merge when it isn't GitHub's (#94). The revert is still `github.revert`,
 * which would act on a GitHub pull request with the same number, so such a merge isn't reverted.
 */
export function foreignMerge(s: DecisionContext["s"]): string | undefined {
  const forge = effectForge(mergeEffectOf(s)?.effect);
  return forge && forge !== "github" ? forge : undefined;
}

/** The run's revert: a person's `revert` action, or a rollback. One per run. */
export function requestRevert(m: DecisionContext, reason: string) {
  // The landing `merged` records, so the guard, the request and its completion name one change.
  const recorded = mergeEffectOf(m.s);
  const merge = recorded?.effect === "github.merge_pull_request" ? recorded : undefined;
  const requires = m.deps.effectors.requiresApproval("github.revert") === true;
  const approvalId = requires ? merge?.approvalId : undefined;
  const hash = merge?.artifactHash ?? m.s.merged?.changeHash;
  const number = m.s.merged?.number ?? pullNumberOf(m.s);
  emit(m, "effect.requested", {
    runId: m.s.runId,
    stage: { id: "revert", attempt: 1 },
    idempotencyKey: revertKeyOf(m.s.runId),
    effect: "github.revert",
    kind: approvalId ? "effector" : "outbox",
    ...(approvalId ? { approvalId } : {}),
    ...(hash === undefined ? {} : { artifactHash: hash }),
    params: {
      reason,
      ...(number === undefined ? {} : { number }),
      ...(merge?.result ? { pullRequest: merge.result } : {}),
    },
  });
}

export function onObserved(m: DecisionContext, cmd: Extract<RunCommand, { type: "observed" }>) {
  if (cmd.subject === "merge") return mergeObserved(m, cmd.key, cmd.pull);
  return revertObserved(m, cmd.key, cmd.pull);
}

/** The merge queue's verdict on a merge the effector queued. */
function mergeObserved(m: DecisionContext, key: string, pull: PullState) {
  const cur = m.s.current;
  if (cur.kind !== "effect" || cur.key !== key || !cur.queued) return;
  const fx = m.s.effects[key] as EffectRecord;
  const change = m.s.versions.find((v) => v.hash === fx.artifactHash);
  const approved = change?.git?.commit;
  const n =
    cur.queued.number === undefined ? "The pull request" : `Pull request #${cur.queued.number}`;
  const resolved = (resolution: "merged" | "closed") =>
    emit(m, "change.resolved", {
      runId: m.s.runId,
      resolution,
      headSha: pull.headSha,
      ...(change && pull.headSha === approved ? { artifactHash: change.hash } : {}),
      ...(resolution === "merged" && pull.mergeSha ? { mergeSha: pull.mergeSha } : {}),
      ...(pull.by ? { by: pull.by } : {}),
      ...(pull.url ? { url: pull.url } : {}),
      observedVia: "poll",
    });
  const stop = (code: string, reason: string, detail: string) => {
    stageCompleted(m, fx.stage, "failed", undefined, { code, message: detail.slice(0, 500) });
    block(m, reason, detail, { stage: fx.stage });
  };
  if (pull.state === "open") {
    if (pull.queued !== false) return;
    // policy_denied: the catalog's `conflict` names another run, which a dropped merge has none of.
    return stop(
      "dequeued",
      "policy_denied",
      `${n} left the merge queue without merging (a failing merge-group check or a conflict). Fix it on the forge, then retry the merge.`,
    );
  }
  if (pull.state === "closed") {
    resolved("closed");
    return stop("closed", "policy_denied", `${n} was closed before the merge queue merged it.`);
  }
  resolved("merged");
  if (pull.headSha !== approved)
    return stop(
      "head_moved",
      "policy_denied",
      `${n} merged at ${pull.headSha.slice(0, 12)}, not the approved head ${(approved ?? "?").slice(0, 12)}.`,
    );
  if (!pull.mergeSha)
    return stop(
      "no_merge_commit",
      "policy_denied",
      `${n} merged, but the forge gave no merge commit.`,
    );
  stageCompleted(m, fx.stage, "succeeded");
  m.advance(m, fx.stage.id);
}

export function queueTimedOut(m: DecisionContext, timerId: string) {
  const cur = m.s.current;
  const t = m.s.timers[timerId];
  if (cur.kind !== "effect" || !cur.queued || !t?.stage || !sameStage(cur.stage, t.stage)) return;
  const hours = Math.round((m.deps.mergeQueueMs ?? DAY) / 3_600_000);
  stageCompleted(m, cur.stage, "failed", undefined, {
    code: "merge_queue_timeout",
    message: `Still in the merge queue after ${hours} h.`,
  });
  block(m, "policy_denied", `The pull request is still in the merge queue after ${hours} h.`, {
    stage: cur.stage,
  });
}

/** What happened to the revert pull request a rollback opened. */
function revertObserved(m: DecisionContext, key: string, pull: PullState) {
  const cur = m.s.current;
  const fx = m.s.effects[key];
  if (cur.kind !== "rollback" || key !== revertKeyOf(m.s.runId) || fx?.status !== "succeeded")
    return;
  if (pull.state === "open") return;
  const gate = failedLiveGate(m) ?? "verify_live";
  const n = typeof fx.result?.number === "number" ? `#${fx.result.number}` : "";
  if (pull.state === "merged") {
    emit(m, "change.reverted", {
      runId: m.s.runId,
      ...(pull.mergeSha ? { revertSha: pull.mergeSha } : {}),
      ...(pull.by ? { by: pull.by } : {}),
      ...(pull.url ? { url: pull.url } : {}),
      detectedBy: "observer",
      reason: "verify_live_failed",
    });
    return status(m, "rolled_back", {
      reason: "reverted",
      detail: `The revert pull request ${n} merged after ${gate} failed.`.replace("  ", " "),
    });
  }
  block(
    m,
    "gate_failed",
    `The revert pull request ${n} was closed without merging; ${gate} still fails on the merged change.`.replace(
      "  ",
      " ",
    ),
    { stage: cur.stage, blocked: { gate, retriesUsed: 0 } },
  );
}

export function rollbackTimedOut(m: DecisionContext, timerId: string) {
  const cur = m.s.current;
  const t = m.s.timers[timerId];
  if (cur.kind !== "rollback" || !t?.stage || !sameStage(cur.stage, t.stage)) return;
  const gate = failedLiveGate(m) ?? "verify_live";
  block(
    m,
    "gate_failed",
    `Nobody merged the revert pull request before its deadline; ${gate} still fails on the merged change.`,
    { stage: cur.stage, blocked: { gate, retriesUsed: 0 } },
  );
}

/** The revert watch's search: a revert found is recorded; a failed search is tried again. */
export function onRevertWatch(
  m: DecisionContext,
  cmd: Extract<RunCommand, { type: "revert_watch_result" }>,
) {
  const watch = m.s.revertWatch;
  if (!watch || m.s.reverted) return;
  const r = cmd.result;
  if (r?.ok) {
    if (r.found)
      emit(m, "change.reverted", {
        runId: m.s.runId,
        revertSha: r.found.sha,
        ...(r.found.by ? { by: r.found.by } : {}),
        ...(r.found.url ? { url: r.found.url } : {}),
        detectedBy: "revert_watch",
      });
    return;
  }
  if (r !== null && !r.retryable) return;
  if (watch.tries >= 5) return;
  setTimer(
    m,
    `${m.s.runId}:revert_watch:${watch.tries + 1}`,
    "revert_watch",
    m.now + 3_600_000 * 2 ** (watch.tries - 1),
  );
}
