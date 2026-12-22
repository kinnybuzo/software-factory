import type { RunActionRequest } from "@agentrail/contracts";
import { commandDigest } from "@agentrail/core";
import {
  GITHUB_ISSUE_COMMENT,
  type GitHubCommentCoordinator,
  type GitHubCommentRun,
  type GitHubCommentTarget,
} from "@agentrail/intake";
import {
  type Coordinator,
  pullNumberOf,
  type RunView,
  TERMINAL,
  type WorkflowEngine,
} from "@agentrail/workflow";

export const terminalRefusals = new Set([
  "not_eligible",
  "not_applicable",
  "stale_binding",
  "reason_required",
  "invalid_decision",
]);

function blockedOnGate(view: RunView | null) {
  return view?.current.kind === "blocked" && view.current.reason === "gate_failed";
}

export async function* linkedGitHubRuns(
  runs: Pick<WorkflowEngine, "active" | "view">,
  target: GitHubCommentTarget,
) {
  for (const runId of await runs.active()) {
    const run = await runs.view(runId);
    if (!run || TERMINAL.has(run.status) || run.workItem.repo?.toLowerCase() !== target.repo)
      continue;
    const source = run.workItem.source;
    const sourceMatches =
      source.externalId?.toLowerCase() === `${target.repo}#${target.number}` ||
      source.externalId === `#${target.number}`;
    const linked =
      (target.kind === "pull_request" && pullNumberOf(run) === target.number) ||
      (sourceMatches &&
        (source.type === GITHUB_ISSUE_COMMENT ||
          (target.kind === "pull_request"
            ? source.type === "github.pull_request"
            : source.type === "github.issue" || source.type.startsWith("github.issue_"))));
    if (linked) yield run;
  }
}

/** Comment admission chooses the target once. The coordinator checks authority when it acts. */
export function githubCommentCoordinator(
  coordinator: Pick<Coordinator, "act" | "recordIntake" | "submitWorkItem">,
  runs: Pick<WorkflowEngine, "active" | "view"> & {
    core?: Pick<WorkflowEngine["core"], "receipt">;
  },
): GitHubCommentCoordinator & Pick<Coordinator, "recordIntake" | "submitWorkItem"> {
  return {
    recordIntake: (record) => coordinator.recordIntake(record),
    submitWorkItem: (request) => coordinator.submitWorkItem(request),
    async resolveGitHubCommentRun(target) {
      let matched: GitHubCommentRun | undefined;
      for await (const run of linkedGitHubRuns(runs, target)) {
        // A comment cannot specify a run ID. Leave an ambiguous subject alone.
        if (matched) return { ok: true, value: undefined };
        matched = {
          runId: run.runId,
          workItemId: run.workItem.id,
          workflow: run.template.name,
          guideOnGateFailure: blockedOnGate(run),
        };
      }
      return { ok: true, value: matched };
    },
    async actOnGitHubComment({
      target,
      runId,
      action,
      actor,
      deliveryId,
      authenticatedBy,
      guideOnGateFailure,
    }) {
      const via = { channel: "github_review", authenticatedBy } as const;
      let request: RunActionRequest = action;
      if (action.kind === "guide") {
        const guidance = { kind: "guide", message: action.message } as const;
        const live = { ...guidance, live: action.mode };
        let onGateFailure = guideOnGateFailure;
        if (action.mode === "next_turn" && onGateFailure === undefined) {
          // Older pending rows lack a mode. Check both former command shapes against the receipt.
          const receipt = await runs.core?.receipt(`act:${runId}:${deliveryId}`);
          if (receipt?.events.length && actor.kind === "user") {
            const digest = (action: RunActionRequest) =>
              commandDigest({
                stream: `run:${runId}`,
                actor: { kind: "user", id: actor.id },
                body: { type: "action", action, actor, ...via },
              });
            if (receipt.digest === digest(guidance) || receipt.digest === digest(live))
              return { ok: true, value: undefined };
          }
          onGateFailure = blockedOnGate(await runs.view(runId));
        }
        request = action.mode === "next_turn" && onGateFailure ? guidance : live;
      }
      const result = await coordinator.act(runId, request, actor, deliveryId, via);
      if (result.ok) return result;
      if (result.error.code === "duplicate") return { ok: true, value: undefined };
      if (!terminalRefusals.has(result.error.code)) return result;
      return coordinator.recordIntake({
        deliveryId: `${deliveryId}:action-refused`,
        sourceId: deliveryId.split(":")[0] as string,
        sourceType: GITHUB_ISSUE_COMMENT,
        externalId: `${target.repo}#${target.number}`,
        outcome: "rejected",
        reason: result.error.code,
      });
    },
  };
}
