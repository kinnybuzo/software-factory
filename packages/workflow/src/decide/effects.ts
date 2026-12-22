import { type EffectStage, type ErrorInfo, validateRef } from "@agentrail/contracts";
import { renderValue } from "../cel.ts";
import type { EffectAmbiguityMs, EffectGuarantee, OutcomeUnknown } from "../contract.ts";
import { isForgeEffect } from "../forge-effects.ts";
import { loopOutput } from "../loop.ts";
import {
  type ApprovalRecord,
  type EffectRecord,
  isIssueStatus,
  isReviewResponse,
  revertKeyOf,
  TERMINAL,
} from "../state.ts";
import {
  independentApproval,
  reopenForIndependence,
  reopenForReview,
  restartApproval,
  satisfiedFor,
} from "./approvals.ts";
import { stageCompleted } from "./artifacts.ts";
import { dispatchCalendar } from "./calendar-dispatch.ts";
import type { DomainDeps, EffectResultBody, RunCommand } from "./commands.ts";
import { DAY, type DecisionContext, emit, refuse, scope } from "./context.ts";
import { uncheckedKind } from "./gates.ts";
import { failedLiveGate } from "./live-effects.ts";
import { block, setTimer, status } from "./status.ts";

export function startEffect(
  m: DecisionContext,
  stage: EffectStage,
  attempt: number,
): "started" | "blocked" {
  const instance = { id: stage.id, attempt, ...(m.s.loop && { iteration: m.s.loop.iteration }) };
  const requires = m.deps.effectors.requiresApproval(stage.effector);
  if (requires === undefined) {
    block(m, "policy_denied", `The effector ${stage.effector} isn't installed.`, {
      stage: instance,
    });
    return "blocked";
  }
  const lastApproval = Object.values(m.s.approvals)
    .filter((a) => a.status === "satisfied")
    .at(-1);
  const inputName = stage.input ?? lastApproval?.bindsTo[0]?.name ?? "change";
  const artifact = loopOutput(m.s, inputName);
  // Every gate kind the pinned team policy requires checked exactly this change (P2-R1 H1), by a
  // result of its own (P2-R1b 1).
  const unchecked = artifact?.type === "git/change" ? uncheckedKind(m, artifact.hash) : undefined;
  if (unchecked !== undefined) {
    block(
      m,
      "policy_denied",
      `Team policy v${m.config.teamPolicy?.version ?? 0} requires a ${unchecked} gate to check the change ${stage.effector} applies (${inputName}, ${artifact?.hash.slice(0, 19)}), and none has: no mandatory one passed or was waived on it, and no advisory one returned a verdict.`,
      { stage: instance },
    );
    return "blocked";
  }
  let approval: ApprovalRecord | undefined;
  // The pinned team policy wants a person's approval before this effector (ADR-0019 §4): one a
  // person gave, bound to exactly what it applies; earned autonomy's doesn't count (P2-R1 H2).
  const guarded = m.config.policy?.floors?.approvals?.before_effectors?.includes(stage.effector);
  if (
    (guarded || requires) &&
    artifact &&
    m.s.contributors?.length &&
    !satisfiedFor(m, inputName, artifact.hash, guarded)
  ) {
    const lost = Object.values(m.s.approvals).findLast(
      (a) =>
        a.status === "satisfied" &&
        a.bindsTo.some((b) => b.name === inputName && b.hash === artifact.hash) &&
        !independentApproval(m, a),
    );
    if (lost) {
      reopenForIndependence(m, lost, stage.id);
      return "started";
    }
  }
  if (guarded) {
    const approved = artifact ? satisfiedFor(m, inputName, artifact.hash, true) : undefined;
    if (!approved || !artifact) {
      block(
        m,
        "policy_denied",
        `Team policy v${m.config.teamPolicy?.version ?? 0} lets ${stage.effector} run only after a person's approval bound to the current ${inputName}${artifact ? ` (${artifact.hash.slice(0, 19)})` : ""}.`,
        { stage: instance },
      );
      return "blocked";
    }
    approval = approved;
  }
  if (requires && approval === undefined) {
    approval = artifact ? satisfiedFor(m, inputName, artifact.hash) : undefined;
    if (!approval || !artifact) {
      block(
        m,
        "policy_denied",
        `${stage.effector} needs a satisfied approval bound to the current ${inputName}${artifact ? ` (${artifact.hash.slice(0, 19)})` : ""}.`,
        { stage: instance },
      );
      return "blocked";
    }
  }
  const params = renderValue(stage.with ?? {}, scope(m));
  if (!params.ok) {
    block(m, "policy_denied", `Stage ${stage.id}'s with could not be rendered: ${params.error}`, {
      stage: instance,
    });
    return "blocked";
  }
  if (requires) status(m, "approved", { reason: "approved", stage: instance });
  else status(m, "running", { reason: "stage_started", stage: instance });
  emit(m, "stage.started", { runId: m.s.runId, stage: instance, kind: "effect" });
  emit(m, "effect.requested", {
    runId: m.s.runId,
    stage: instance,
    idempotencyKey: `${m.s.runId}:${stage.id}${m.s.loop ? ".i" + m.s.loop.iteration : ""}:${attempt}:${stage.effector}`,
    effect: stage.effector,
    kind: requires ? "effector" : "outbox",
    ...(approval ? { approvalId: approval.approvalId } : {}),
    ...(artifact ? { artifactHash: artifact.hash } : {}),
    params: params.value as Record<string, unknown>,
  });
  return "started";
}

export function effectStarted(m: DecisionContext, key: string) {
  const fx = m.s.effects[key];
  // Every delivery attempt is recorded (ADR-0018): a redelivery starts an effect already started.
  if (fx?.status !== "requested" && fx?.status !== "started") return;
  const revert = fx.stage.id === "revert";
  if (TERMINAL.has(m.s.status) && !revert && !isIssueStatus(fx, m.s.runId)) return;
  if (
    fx.kind === "effector" &&
    (m.actor.kind !== "effector" || m.actor.approvalId !== fx.approvalId)
  )
    return;
  const approval = fx.approvalId ? m.s.approvals[fx.approvalId] : undefined;
  if (fx.approvalId && approval?.status !== "satisfied") return;
  if (
    approval &&
    ((!approval.authority && approval.auto) ||
      (approval.auto && m.s.risk?.tier === "high") ||
      !independentApproval(m, approval))
  ) {
    if (approval.status === "satisfied") reopenForIndependence(m, approval, fx.stage.id);
    return;
  }
  const calendar = dispatchCalendar(m, fx);
  if (calendar === false) {
    if (m.s.current.kind !== "effect" || m.s.current.key !== key) return;
    // A previous submission may already have landed. Keep its provider idempotency key
    // when the person retries after reconciling it or when the window next opens.
    if (fx.status === "started" || fx.unknownAfter !== undefined) {
      const message = `Calendar protection refused redelivery of ${fx.effect}. Reconcile the previous submission before retrying.`;
      emit(m, "effect.failed", {
        runId: m.s.runId,
        idempotencyKey: key,
        effect: fx.effect,
        kind: fx.kind,
        error: { code: OUTCOME_UNKNOWN, message },
        retryable: false,
      });
      block(m, OUTCOME_UNKNOWN, message, { stage: fx.stage, blocked: { effect: key } });
      return;
    }
    block(m, "policy_denied", `Calendar protection refused dispatch of ${fx.effect}.`, {
      stage: fx.stage,
    });
    return;
  }
  emit(m, "effect.started", {
    ...(calendar && { calendar }),
    runId: m.s.runId,
    idempotencyKey: key,
    effect: fx.effect,
    kind: fx.kind,
  });
  const cur = m.s.current;
  if (fx.kind === "effector" && cur.kind === "effect" && cur.key === key)
    status(m, "applying", { reason: "effect_started", stage: fx.stage });
}

const mergeChecksTimerPrefix = (key: string) => `${key}:retry:checks:`;

export function mergeChecksWait(m: DecisionContext, fx: EffectRecord) {
  if (!isForgeEffect(fx.effect, "merge_change")) return undefined;
  // Closed timers stay in the folded run, so a restart can recover the original start
  // and exclude these polls from the ordinary retry budget.
  const prefix = mergeChecksTimerPrefix(fx.key);
  const timers = Object.keys(m.s.timers).filter((id) => id.startsWith(prefix));
  const first = timers[0];
  if (!first) return undefined;
  const startedAt = Number(first.slice(prefix.length).split(":")[0]);
  return { startedAt, polls: timers.length };
}

export const mergeChecksDeadline = (m: DecisionContext, startedAt: number) =>
  startedAt + (m.deps.mergeChecksMs ?? 3_600_000);

export function mergeChecksTimeout(error?: ErrorInfo): ErrorInfo {
  return {
    code: "checks_timeout",
    message: `Timed out waiting for required checks. ${error?.message ?? ""}`.trim().slice(0, 500),
  };
}

export function failCurrentEffect(m: DecisionContext, fx: EffectRecord, error: ErrorInfo) {
  stageCompleted(m, fx.stage, "failed", undefined, error);
  status(m, "failed", {
    reason: "effect_failed",
    detail: `${fx.effect}: ${error.message}`.slice(0, 500),
    stage: fx.stage,
  });
}

export function effectResult(
  m: DecisionContext,
  cmd: Extract<RunCommand, { type: "effect_result" }>,
) {
  const fx = m.s.effects[cmd.key];
  if (!fx || (fx.status !== "started" && fx.status !== "requested")) return;
  const r = cmd.result;
  if (r !== null && "skipped" in r) return;
  const current = m.s.current.kind === "effect" && m.s.current.key === cmd.key;
  if (r && "status" in r) {
    const grant = fx.approvalId && m.s.approvals[fx.approvalId];
    if (!current || TERMINAL.has(m.s.status)) return;
    if (
      !grant ||
      !grant.authority ||
      grant.status !== "satisfied" ||
      !grant.auto ||
      r.revokedApprovalId !== grant.approvalId ||
      r.artifactHash !== fx.artifactHash ||
      !grant.bindsTo.some((b) => b.hash === r.artifactHash) ||
      !validateRef("common.schema.json#/$defs/Id", r.humanApprovalId).ok ||
      Object.hasOwn(m.s.approvals, r.humanApprovalId)
    ) {
      block(
        m,
        "policy_denied",
        "Fenced outcome did not match the outstanding automatic approval.",
        { stage: fx.stage },
      );
      return;
    }
    const { shadowPrediction: _prediction, ...fence } = grant.authority;
    emit(m, "effect.fenced", {
      runId: m.s.runId,
      stage: fx.stage,
      scopeKey: fence.scopeKey,
      effect: fx.effect,
      artifactHash: r.artifactHash,
      approvalId: grant.approvalId,
      authority: fence,
      reason: "Submission fence revoked automatic approval.",
      humanApprovalId: r.humanApprovalId,
      idempotencyKey: fx.key,
    });
    restartApproval(m, grant);
    return;
  }
  if (r !== null && !r.ok && unsettled(m, fx, r, current)) return;
  if (r?.ok) {
    emit(m, "effect.succeeded", {
      runId: m.s.runId,
      idempotencyKey: cmd.key,
      effect: fx.effect,
      kind: fx.kind,
      result: r.result,
      ...(r.externalUrl === undefined ? {} : { externalUrl: r.externalUrl }),
    });
    if (current) {
      // The merge joined the merge queue: the stage ends when the queue merges it (observed).
      const cur = m.s.current;
      if (cur.kind === "effect" && cur.queued) {
        const wait = m.deps.mergeQueueMs ?? DAY;
        setTimer(m, `${m.s.runId}:queue:${fx.stage.attempt}`, "wait", m.now + wait, {
          stage: fx.stage,
        });
        return;
      }
      stageCompleted(m, fx.stage, "succeeded");
      m.advance(m, fx.stage.id);
    }
    return;
  }
  let error: ErrorInfo =
    r === null
      ? { code: "invalid_result", message: "The effector returned a result JSON can't carry." }
      : r.error;
  const retryable = r?.retryable;
  const checks = current && isForgeEffect(fx.effect, "merge_change");
  const pending = checks && retryable && error.code === "checks_pending";
  const wait = checks ? mergeChecksWait(m, fx) : undefined;
  const startedAt = wait?.startedAt ?? m.now;
  const deadline = wait || pending ? mergeChecksDeadline(m, startedAt) : undefined;
  const timedOut = deadline !== undefined && m.now >= deadline && retryable;
  if (timedOut) error = mergeChecksTimeout(error);
  const policy = m.deps.effectRetries ?? { max: 3, backoffMs: 30_000 };
  const tries = fx.tries - (wait?.polls ?? 0);
  const again =
    !timedOut &&
    retryable &&
    (pending || tries < policy.max) &&
    (current || fx.stage.id === "revert" || isReviewResponse(fx, m.s.runId));
  emit(m, "effect.failed", {
    runId: m.s.runId,
    idempotencyKey: cmd.key,
    effect: fx.effect,
    kind: fx.kind,
    error,
    retryable: again,
  });
  if (again) {
    const delay = pending
      ? (m.deps.mergeChecksPollMs ?? 60_000)
      : policy.backoffMs * 2 ** (tries - 1);
    setTimer(
      m,
      pending
        ? `${mergeChecksTimerPrefix(cmd.key)}${startedAt}:${fx.tries}`
        : `${cmd.key}:retry:${fx.tries}`,
      "wait",
      Math.min(m.now + delay, deadline ?? Infinity),
      { stage: fx.stage },
    );
    return;
  }
  if (current) {
    if (
      checks &&
      error.code === "review_quorum_lost" &&
      fx.approvalId &&
      !TERMINAL.has(m.s.status)
    ) {
      const approval = m.s.approvals[fx.approvalId];
      if (approval?.status === "satisfied") {
        reopenForReview(m, approval, error.message);
        return;
      }
    }
    if (error.code === "publication_refused") {
      block(m, "policy_denied", error.message, { stage: fx.stage });
      return;
    }
    failCurrentEffect(m, fx, error);
    return;
  }
  // A rollback whose revert couldn't be opened: the merged change still fails its live gate.
  const cur = m.s.current;
  if (cur.kind === "rollback" && cmd.key === revertKeyOf(m.s.runId)) {
    const gate = failedLiveGate(m) ?? "verify_live";
    block(
      m,
      "gate_failed",
      `${gate} failed after the merge, and the revert pull request couldn't be opened: ${error.message}`.slice(
        0,
        500,
      ),
      { stage: cur.stage, blocked: { gate, retriesUsed: 0 } },
    );
  }
}

export function requestAgain(m: DecisionContext, fx: EffectRecord) {
  emit(m, "effect.requested", {
    runId: m.s.runId,
    stage: fx.stage,
    idempotencyKey: fx.key,
    effect: fx.effect,
    kind: fx.kind,
    ...(fx.approvalId === undefined ? {} : { approvalId: fx.approvalId }),
    ...(fx.artifactHash === undefined ? {} : { artifactHash: fx.artifactHash }),
    ...(fx.params === undefined ? {} : { params: fx.params }),
  });
}

/** The `ErrorInfo.code` of an effect whose outcome a lookup couldn't settle (ADR-0018). */
export const OUTCOME_UNKNOWN: OutcomeUnknown = "outcome_unknown";

/** How long a redelivered `lookup` effect waits, on the delivering process's own clock. */
export const EFFECT_AMBIGUITY_MS: EffectAmbiguityMs = 120_000;

/**
 * What a repeated delivery of the effector may do. Undeclared: `lookup`, the cautious reading,
 * whether or not the effector requires approval (M6). An effector that requires approval must
 * declare itself `idempotent` (ADR-0018): the scheduler refuses to start with one that declares
 * anything else or nothing, so no approved write is quietly redelivered at once on a guess. The
 * composition roots pass the GitHub merge's declaration (`EFFECTOR_SHAPES` in `factory up`).
 */
export const guaranteeOf = (deps: Pick<DomainDeps, "effectors">, effect: string): EffectGuarantee =>
  deps.effectors.guarantee?.(effect) ?? "lookup";

/**
 * A `lookup` effect's failure that may have left its call landed (ADR-0018, problem 5): a
 * retryable one, or the effector's own `outcome_unknown`. While tries are left it is retried, no
 * sooner than `EffectAmbiguityMs` after the failure, and every retry looks first. Once they are spent nobody knows whether the
 * first call landed, so the effect fails with `outcome_unknown` instead of failing the run: a
 * current effect (and a rollback's revert) blocks the run, naming the effect's key; any other is
 * recorded for the Inbox. A person's `retry` with `effect` re-requests it under the same key, and
 * its tries count again from there. Returns whether it decided the result.
 *
 * A failure that isn't retryable settles nothing either once an earlier try may have landed
 * (P2-F38): a lookup effect is requested again only after a try that ended so (a retryable
 * failure, or `outcome_unknown` and a person's retry), so any try after the first follows one.
 * A refusal then (a read refused before it could look, P2-F33's `linear_refused`) says nothing
 * about that earlier call, so the effect is `outcome_unknown`, never retried on its own, and a
 * person checks and retries it. A first try's refusal fails as before.
 */
function unsettled(
  m: DecisionContext,
  fx: EffectRecord,
  r: Extract<EffectResultBody, { ok: false }>,
  current: boolean,
): boolean {
  const lookup = guaranteeOf(m.deps, fx.effect) === "lookup";
  const said = r.error.code === OUTCOME_UNKNOWN;
  if (!lookup && !said) {
    if (fx.unknownAfter === undefined) return false;
    // A failed read after a pending write does not settle the original submission.
    blockUnknownEffect(m, fx, r.error);
    return true;
  }
  // An earlier try (a retry follows one), or an earlier delivery of this try (redelivered after
  // the delivering process died), may have landed.
  const earlier = fx.tries > 1 || (fx.starts ?? 0) > 1;
  if (!r.retryable && !said && !earlier) return false;
  const revert = fx.stage.id === "revert";
  const retried = current || revert || isReviewResponse(fx, m.s.runId);
  const tries = fx.tries - (fx.unknownAfter ?? 0);
  const policy = m.deps.effectRetries ?? { max: 3, backoffMs: 30_000 };
  const base = { runId: m.s.runId, idempotencyKey: fx.key, effect: fx.effect, kind: fx.kind };
  if (said && r.retryable && retried) {
    const prefix = fx.key + ":unknown:";
    const previous = Object.keys(m.s.timers).find(
      (id) => id.startsWith(prefix) && id.endsWith(":" + (fx.tries - 1)),
    );
    // The retry timer carries the start of this reconciliation window across restarts.
    const [firstTry, expiresAt] = previous?.slice(prefix.length).split(":") ?? [];
    const first = firstTry === undefined ? fx.tries : Number(firstTry);
    const deadline = expiresAt === undefined ? mergeChecksDeadline(m, m.now) : Number(expiresAt);
    const attempt = fx.tries - first + 1;
    if (attempt < policy.max && m.now < deadline) {
      emit(m, "effect.failed", { ...base, error: r.error, retryable: true });
      const delay = Math.max(
        lookup ? EFFECT_AMBIGUITY_MS : 0,
        policy.backoffMs * 2 ** (attempt - 1),
      );
      setTimer(
        m,
        prefix + first + ":" + deadline + ":" + fx.tries,
        "wait",
        Math.min(deadline, m.now + delay),
        { stage: fx.stage },
      );
      return true;
    }
  }
  if (r.retryable && !said && retried && tries < policy.max) {
    emit(m, "effect.failed", { ...base, error: r.error, retryable: true });
    // The call may have landed (a timeout, a 5xx, a reset connection), and may still be landing
    // now, after the failure came back. So the retry, which looks first, waits at least the
    // ambiguity window from the failure itself, whatever the configured backoff. Core's hold
    // counts from the start of the call (ADR-0018), which a slow failure has mostly used up.
    setTimer(
      m,
      `${fx.key}:retry:${fx.tries}`,
      "wait",
      m.now + Math.max(policy.backoffMs * 2 ** (tries - 1), EFFECT_AMBIGUITY_MS),
      { stage: fx.stage },
    );
    return true;
  }
  blockUnknownEffect(m, fx, r.error);
  return true;
}

function blockUnknownEffect(m: DecisionContext, fx: EffectRecord, cause: ErrorInfo) {
  const base = { runId: m.s.runId, idempotencyKey: fx.key, effect: fx.effect, kind: fx.kind };
  const error = {
    code: OUTCOME_UNKNOWN,
    message:
      `Nobody can tell whether ${fx.effect} landed: ${fx.tries} attempts. Last error: ${cause.message}`.slice(
        0,
        500,
      ),
  };
  emit(m, "effect.failed", { ...base, error, retryable: false });
  awaitReconciliation(m, fx);
}

export function awaitReconciliation(m: DecisionContext, fx: EffectRecord) {
  const current = m.s.current.kind === "effect" && m.s.current.key === fx.key;
  const cur = m.s.current;
  if (current || (cur.kind === "rollback" && fx.key === revertKeyOf(m.s.runId)))
    block(
      m,
      OUTCOME_UNKNOWN,
      `Check whether ${fx.effect} happened, then retry it: a retry looks for it first.`,
      { stage: fx.stage, blocked: { effect: fx.key } },
    );
}

/**
 * A person's `retry` of an effect whose outcome is unknown: the same idempotency key, so its
 * lookup finds the first call's result if it landed. A run blocked on it resumes where it was.
 */
export function retryEffect(m: DecisionContext, key: string) {
  const fx = m.s.effects[key];
  if (
    fx?.status !== "failed" ||
    fx.error?.code !== OUTCOME_UNKNOWN ||
    Object.values(m.s.timers).some((t) => t.open && t.timerId.startsWith(key + ":unknown:"))
  )
    refuse("not_applicable", "Only an effect whose outcome is unknown is retried by its key.");
  const effect = fx as EffectRecord;
  // A run that ended still records its revert and its issue status, and nothing else.
  if (TERMINAL.has(m.s.status) && effect.stage.id !== "revert" && !isIssueStatus(effect, m.s.runId))
    refuse("not_applicable", `The run has ended (${m.s.status}).`);
  const cur = m.s.current;
  if (cur.kind === "blocked" && cur.reason === OUTCOME_UNKNOWN) {
    if (cur.effect !== key) refuse("stale_binding", "The run is blocked on another effect.");
    const detail = `${effect.effect} is requested again under the same key; it looks for the first call's result first.`;
    status(m, effect.stage.id === "revert" ? "rolling_back" : "running", {
      reason: "effect_retried",
      detail,
      stage: effect.stage,
    });
    if (effect.kind === "effector" && effect.stage.id !== "revert")
      status(m, "approved", { reason: "approved", stage: effect.stage });
  }
  requestAgain(m, effect);
}
