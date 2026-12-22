import {
  type AgentStage,
  type ApprovalChannel,
  type DiffLineComment,
  type DirectoryAuthentication,
  type Principal,
  parseDiffLineComments,
  type RunActionRequest,
  type Stage,
  type StageInstance,
} from "@agentrail/contracts";
import {
  type ApprovalRecord,
  type Current,
  currentChange,
  isIssueStatus,
  type PassRecord,
  revertKeyOf,
  TERMINAL,
} from "../state.ts";
import { authorize, requireOverride, requireSteerer } from "./access.ts";
import { retryAgent, startAgent } from "./agent-attempt.ts";
import { decideApproval, excludedReviewer } from "./approvals.ts";
import { stageCompleted } from "./artifacts.ts";
import { admissionBlock, budgetOf, overBudget, readmit } from "./budget.ts";
import {
  type DecisionContext,
  emit,
  refuse,
  sameAccount,
  samePrincipal,
  stageDef,
} from "./context.ts";
import { OUTCOME_UNKNOWN, retryEffect } from "./effects.ts";
import { cancelBranches } from "./fanout.ts";
import { enforcementOf, gatesOf, passFailed, reconsider, startPassAgain } from "./gates.ts";
import { keepPicked, pickOf } from "./integration.ts";
import { foreignMerge, requestRevert } from "./live-effects.ts";
import { retryPaths } from "./path-reservations.ts";
import { guideLive, releaseLease } from "./session.ts";
import { startRun, unmetDependency, waitsOnDependency } from "./spawn.ts";
import { enter } from "./stages.ts";
import { status } from "./status.ts";

/** Formats optional inline diff comments onto a guidance message so the agent receives every annotation. */
function formatGuidanceMessage(
  m: DecisionContext,
  message: string,
  diffComments: readonly DiffLineComment[] | undefined,
): string {
  const base = message.trim();
  if (!diffComments?.length) return base;
  const parsed = parseDiffLineComments(diffComments);
  if (parsed === undefined) {
    refuse("invalid_decision", "Invalid inline diff comments.");
    return base;
  }
  const activeHash = currentChange(m.s)?.hash;
  for (const c of parsed) {
    if (c.artifactHash !== undefined && (!activeHash || c.artifactHash !== activeHash)) {
      refuse(
        "stale_binding",
        "An inline diff comment references a change that is no longer current.",
      );
      return base;
    }
  }
  const lines = parsed.map((c) => {
    const range = c.endLine === undefined ? `${c.line}` : `${c.line}-${c.endLine}`;
    const side = c.side === "old" ? " (removed)" : "";
    return `- ${c.path}:${range}${side}: ${c.body}`;
  });
  return base ? `${base}\n\n${lines.join("\n")}` : lines.join("\n");
}

export function act(
  m: DecisionContext,
  action: RunActionRequest,
  actor: Principal,
  channel?: ApprovalChannel,
  reviewApprovalId?: string,
  proof?: DirectoryAuthentication,
) {
  const s = m.s;
  authorize(m, action, actor, proof, channel === "github_review" && reviewApprovalId !== undefined);
  // A retried effect decides for itself what an ended run may still do (`retryEffect`).
  const effectRetry = action.kind === "retry" && action.effect !== undefined;
  if (TERMINAL.has(s.status) && action.kind !== "revert" && !effectRetry)
    refuse("not_applicable", `The run has ended (${s.status}).`);
  const collect = channel === "github_review" && reviewApprovalId !== undefined;
  if (collect && (s.current.kind !== "approval" || s.current.approvalId !== reviewApprovalId))
    refuse("stale_binding", "The pull request review no longer matches the open approval.");
  switch (action.kind) {
    case "decide":
      return decideApproval(
        m,
        action,
        actor,
        channel,
        collect && action.decision === "request_changes",
        proof,
      );
    case "answer": {
      requireSteerer(m, actor);
      const cur = s.current;
      if (cur.kind !== "question") refuse("not_applicable", "The run isn't waiting for an answer.");
      const q = cur as Extract<Current, { kind: "question" }>;
      if (q.questionId !== action.questionId)
        refuse("stale_binding", "That question is no longer the open one.");
      if (action.text.trim() === "") refuse("reason_required", "An answer needs text.");
      const asked = stageDef(m, q.stage.id);
      // A person's pick among a fanout's candidates (P2-37): checked before it is recorded.
      const pick = asked?.kind === "fanout" ? pickOf(m, asked, q, action.text) : undefined;
      emit(m, "run.input_received", {
        runId: s.runId,
        questionId: q.questionId,
        answer: action.text,
      });
      if (asked?.kind === "fanout" && pick) return keepPicked(m, asked, pick);
      const stage = asked;
      if (stage?.kind !== "agent") return;
      startAgent(m, stage, (m.s.attempts[stage.id] ?? 0) + 1);
      return;
    }
    case "guide": {
      const message = formatGuidanceMessage(m, action.message, action.diffComments);
      if (collect && reviewApprovalId) {
        const a = s.approvals[reviewApprovalId];
        if (
          !a ||
          (a.status !== "open" && a.status !== "changes_requested") ||
          a.bindsTo.length !== 1 ||
          !a.bindsTo.every(
            (b) =>
              s.artifacts[b.name]?.type === "git/change" && s.artifacts[b.name]?.hash === b.hash,
          )
        )
          refuse("stale_binding", "The reviewed change is no longer current.");
        const approval = a as ApprovalRecord;
        if (
          actor.kind !== "user" ||
          !approval.quorum.some((q) =>
            q.eligible?.some((who) =>
              m.directory ? samePrincipal(who, actor) : sameAccount(who, actor),
            ),
          ) ||
          excludedReviewer(m, approval, actor, proof)
        )
          refuse("not_eligible", "Only an eligible reviewer can send review guidance.");
        if (!message) refuse("reason_required", "Guidance needs a message.");
        emit(m, "run.status_changed", {
          runId: s.runId,
          from: s.status,
          to: "running",
          reason: "review_guidance",
          detail: message,
          stage: approval.stage,
        });
        return;
      }
      requireSteerer(m, actor);
      // Guidance for the attempt running now (ADR-0020 §5): recorded, and delivered on renewals.
      if (action.live !== undefined) return guideLive(m, message, action.live, actor);
      const cur = s.current;
      if (cur.kind !== "blocked" || cur.reason !== "gate_failed" || cur.stage === undefined)
        refuse("not_applicable", "Guidance applies to a run blocked on a failed gate.");
      if (message === "") refuse("reason_required", "Guidance needs a message.");
      const blockedStage = stageDef(m, (cur as { stage: StageInstance }).stage.id);
      const targetId =
        blockedStage?.kind === "agent"
          ? (blockedStage.on_gate_fail?.feedback_to ?? blockedStage.id)
          : undefined;
      const target = targetId === undefined ? undefined : stageDef(m, targetId);
      if (target?.kind !== "agent") refuse("not_applicable", "No agent stage takes guidance here.");
      const next = {
        id: (target as AgentStage).id,
        attempt: (m.s.attempts[(target as AgentStage).id] ?? 0) + 1,
      };
      status(m, "running", { reason: "guide", detail: message, stage: next });
      retryAgent(m, target as AgentStage, "guidance");
      return;
    }
    case "retry": {
      requireSteerer(m, actor);
      // A run refused at admission (ADR-0019 §6): past one window by its owner, or by the rule.
      if (action.overBudget !== undefined)
        return overBudget(m, actor, proof, action.overBudget.reason);
      if (action.effect !== undefined) return retryEffect(m, action.effect);
      const refused = admissionBlock(m);
      if (refused) return readmit(m, refused);
      // A fanout whose branch waits on someone else's paths: offered again now (P2-40b).
      if (retryPaths(m)) return;
      // A spawned child waiting for what it depends on: looked at again now (P2-40b).
      if (waitsOnDependency(m)) {
        const waiting = unmetDependency(m);
        if (waiting)
          refuse("not_applicable", `${waiting.sentence} Cancel the run if it never will.`);
        return startRun(m);
      }
      // A person's retry reads a merge's unknown statistics again (P2-R3d M1).
      m.reread = true;
      const cur = s.current;
      if (cur.kind !== "blocked") refuse("not_applicable", "Retry applies to a blocked run.");
      const b = cur as Extract<Current, { kind: "blocked" }>;
      // A run blocked on an effect nobody could settle retries that effect, under its own key
      // (H4): entering the stage again would start a new attempt, and a new provider marker
      // (`open_pr:1` becoming `open_pr:2`) would miss a call that landed under the first.
      if (b.reason === OUTCOME_UNKNOWN) {
        if (b.effect === undefined)
          refuse(
            "not_applicable",
            "The run is blocked on an effect whose outcome is unknown, but the block doesn't name it; retry it by its key.",
          );
        return retryEffect(m, b.effect as string);
      }
      // After the merge: watch the live gates again (a new window), the merged change as it is.
      const live = b.stage === undefined ? undefined : stageDef(m, b.stage.id);
      if (live?.kind === "verify_live") {
        enter(m, live, (m.s.attempts[live.id] ?? 0) + 1);
        return;
      }
      if (b.reason === "gate_failed")
        refuse(
          "not_applicable",
          "Gate failures need guidance, a waiver or a rejection, not a retry.",
        );
      if (b.reason === "gate_error") return startPassAgain(m, "retry");
      const stage = b.stage === undefined ? undefined : stageDef(m, b.stage.id);
      if (!stage) refuse("not_applicable", "There is nothing to retry.");
      if (stage?.kind === "agent" && b.reason === "budget_exceeded") {
        const spent = budgetOf(m);
        // Money spent stays spent: a run over its cost budget needs a larger budget, not a retry.
        if (spent.exceeded === "cost")
          refuse("not_applicable", "The run is still over its cost budget.");
        // Time is different: a person retrying grants the agents a fresh allowance, recorded with
        // who granted it (the event's actor).
        if (spent.exceeded === "time") {
          const minutes = Math.round((spent.limitMs ?? 0) / 60_000);
          status(m, "running", {
            reason: "time_budget_renewed",
            detail: `${actor.id} granted the agents a fresh ${minutes}-minute time allowance.`,
            stage: { id: stage.id, attempt: (m.s.attempts[stage.id] ?? 0) + 1 },
          });
        }
        retryAgent(m, stage, "error");
        return;
      }
      enter(m, stage as Stage, (m.s.attempts[(stage as Stage).id] ?? 0) + 1);
      return;
    }
    case "rerun_gate": {
      // Team mode: `gates.operate`, which `authorize` checked; steering a run is another right.
      if (!m.directory) requireSteerer(m, actor);
      const cur = s.current;
      if (cur.kind !== "blocked" && cur.kind !== "inconclusive")
        refuse("not_applicable", "Gates are re-run on a blocked run or an inconclusive result.");
      const blockedAt = "stage" in cur && cur.stage ? stageDef(m, cur.stage.id) : undefined;
      if (blockedAt?.kind === "verify_live") {
        enter(m, blockedAt, (m.s.attempts[blockedAt.id] ?? 0) + 1);
        return;
      }
      const last = m.s.lastPassId === undefined ? undefined : m.s.passes[m.s.lastPassId];
      if (
        action.gate !== undefined &&
        last &&
        !(last.gates ?? gatesOf(m, last.stage)).includes(action.gate)
      )
        refuse("not_applicable", `${action.gate} isn't one of this pass's gates.`);
      return startPassAgain(m, "rerun_gate");
    }
    case "cancel": {
      requireSteerer(m, actor);
      if (s.status === "applying")
        refuse("not_applicable", "An effect is being applied; it can't be canceled.");
      // An outward write that started and whose outcome isn't recorded may have happened, or may
      // still: cancel after it, so a canceled run never writes to the forge afterwards.
      const writing = Object.values(s.effects).find(
        (fx) => fx.status === "started" && fx.stage.id !== "revert" && !isIssueStatus(fx, s.runId),
      );
      if (writing)
        refuse(
          "not_applicable",
          `${writing.effect} has started and its outcome isn't known yet; cancel once it finishes.`,
        );
      return cancelRun(m, "canceled", action.reason);
    }
    case "waive_gate": {
      const cur = s.current;
      if (
        cur.kind !== "blocked" ||
        (cur.reason !== "gate_failed" && cur.reason !== "gate_error") ||
        cur.passId === undefined
      )
        refuse("not_applicable", "Waivers apply to a run blocked on a gate.");
      const pass = m.s.passes[(cur as { passId: string }).passId] as PassRecord;
      if (
        pass.artifactHash !== action.artifactHash ||
        currentChange(m.s)?.hash !== action.artifactHash
      )
        refuse("stale_binding", "That version is no longer the current one.");
      const enforcement = enforcementOf(m, pass, action.gate);
      if (enforcement !== "soft_mandatory")
        refuse(
          "not_applicable",
          `${action.gate} is ${enforcement}; only soft_mandatory gates can be waived.`,
        );
      const before =
        pass.results[action.gate]?.result ?? (pass.stoppedAt === action.gate ? "fail" : undefined);
      if (before !== "fail" && before !== "error" && before !== "inconclusive")
        refuse("not_applicable", `${action.gate} didn't fail on this version.`);
      if (action.reason.trim().length < 10)
        refuse("reason_required", "A waiver needs a written reason of at least 10 characters.");
      requireOverride(m, actor);
      emit(m, "gate.waived", {
        runId: s.runId,
        stage: pass.stage,
        gate: action.gate,
        artifactHash: action.artifactHash,
        enforcement: "soft_mandatory",
        previousResult: before,
        reason: action.reason.trim(),
      });
      return reconsider(m, m.s.passes[pass.passId] as PassRecord);
    }
    case "resolve_gate": {
      const cur = s.current;
      if (cur.kind !== "inconclusive")
        refuse("not_applicable", "The run isn't waiting on an inconclusive gate.");
      const pass = m.s.passes[(cur as { passId: string }).passId] as PassRecord | undefined;
      if (
        !pass ||
        pass.artifactHash !== action.artifactHash ||
        currentChange(m.s)?.hash !== action.artifactHash
      )
        refuse("stale_binding", "That version is no longer the current one.");
      const p = pass as PassRecord;
      // Only a gate that ran on this version and couldn't decide can be settled.
      if (p.results[action.gate]?.result !== "inconclusive")
        refuse("not_applicable", `${action.gate} wasn't inconclusive on this version.`);
      if (action.reason.trim().length < 10)
        refuse("reason_required", "A resolution needs a written reason of at least 10 characters.");
      requireOverride(m, actor);
      emit(m, "gate.inconclusive_resolved", {
        runId: s.runId,
        stage: p.stage,
        gate: action.gate,
        artifactHash: action.artifactHash,
        resolution: action.pass ? "pass" : "fail",
        reason: action.reason.trim(),
      });
      const after = m.s.passes[p.passId] as PassRecord;
      if (!action.pass) return passFailed(m, after, action.gate, `inconclusive:${action.gate}`);
      return reconsider(m, after);
    }
    case "revert": {
      // Team mode: `runs.revert` (approvers and up), which `authorize` checked.
      if (!m.directory) requireSteerer(m, actor);
      if (action.reason.trim().length < 10)
        refuse("reason_required", "A revert needs a reason of at least 10 characters.");
      if (!s.merged) refuse("not_applicable", "Nothing this run merged can be reverted.");
      const forge = foreignMerge(s);
      if (forge) refuse("not_applicable", `Reverting a ${forge} merge isn't supported yet.`);
      if (s.effects[revertKeyOf(s.runId)])
        refuse("already_decided", "A revert was already requested.");
      if (m.deps.effectors.requiresApproval("github.revert") === undefined)
        refuse("not_applicable", "The github.revert effector isn't installed.");
      requestRevert(m, action.reason.trim());
      return;
    }
  }
}

export function cancelRun(m: DecisionContext, reason: string, detail?: string) {
  const s = m.s;
  const cur = s.current;
  if (cur.kind === "agent") {
    if (cur.lease) releaseLease(m, cur.lease, "canceled");
    if (s.status !== "queued") stageCompleted(m, cur.stage, "canceled");
  }
  if (cur.kind === "fanout") cancelBranches(m);
  if (s.loop)
    emit(m, "loop.completed", {
      runId: s.runId,
      stage: s.loop.stage,
      iterations: s.loop.completed,
      stoppedBy: "canceled",
      ...(s.loop.best && { best: s.loop.best }),
    });
  status(m, "canceled", {
    reason,
    ...(detail?.trim() ? { detail: detail.trim().slice(0, 500) } : {}),
  });
}
