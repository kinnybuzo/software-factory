import type { FactoryEvent } from "@agentrail/contracts";
import { DEFAULT_OBSERVED_FORGE, effectForge, isForgeEffect } from "./forge-effects.ts";
import { latestPull, mergeEffectOf, type RunView } from "./state.ts";

/** Public destinations come from the recorded pull request, never the local factory server. */
function pullLink(view: RunView): string | undefined {
  const pull = latestPull(view);
  if (!pull?.url) return undefined;
  const url = URL.parse(pull.url);
  if (
    !url ||
    !["https:", "http:"].includes(url.protocol) ||
    /^(localhost|.*\.localhost|127\..*|\[::1\])$/i.test(url.hostname) ||
    url.username ||
    url.password
  )
    return undefined;
  return `[pull request #${pull.number}](<${url.href}>)`;
}

/** The issue's next public update. Each returned message gets its own durable outbox delivery. */
export function issueStatus(view: RunView, event: FactoryEvent): string | undefined {
  switch (event.type) {
    case "work_item.classified":
      return `The factory triaged this issue as ${event.payload.class} with ${event.payload.riskTier} risk.`;
    case "run.input_requested":
      return `The agent needs an answer from the requester before work can continue.\n\n${event.payload.question
        .split(/\r?\n/)
        .map((line) => `> ${line}`)
        .join("\n")}`;
    case "effect.succeeded": {
      if (isForgeEffect(event.payload.effect, "open_change")) {
        // Another forge's change (#94): say so without its link, nor another change's GitHub one.
        if (effectForge(event.payload.effect) !== DEFAULT_OBSERVED_FORGE)
          return "The change is ready for review.";
        const link = pullLink(view);
        return link ? `The change is ready for review in ${link}.` : undefined;
      }
      if (!isForgeEffect(event.payload.effect, "merge_change") || !view.merged) return undefined;
      // This receipt's own landing, not an earlier one: a queued merge is announced by the
      // queue's verdict (`change.resolved`) when it lands.
      if (!landedReceipt(event.payload.result)) return undefined;
      return merged(view, effectForge(event.payload.effect));
    }
    case "change.resolved":
      if (event.payload.resolution !== "merged") return undefined;
      return merged(view, landingForge(view));
    case "change.reverted": {
      const link = landingForge(view) === DEFAULT_OBSERVED_FORGE ? pullLink(view) : undefined;
      return `The change from ${link ?? "this run"} was reverted.`;
    }
    case "run.status_changed": {
      const p = event.payload;
      if (p.to === "awaiting_approval" && view.current.kind === "approval") {
        const approval = view.approvals[view.current.approvalId ?? ""];
        if (approval?.bindsTo.some((b) => view.artifacts[b.name]?.type === "text/spec"))
          return "The plan is ready and waiting for approval. The requester can review it with the factory operator.";
      }
      if (p.to === "blocked" && p.blocked?.gate) {
        const next =
          p.reason === "gate_error"
            ? "The factory operator can repair the check and retry it."
            : "Review the gate result with the factory operator and provide guidance or rerun the check.";
        return `The ${p.blocked.gate} gate is blocking this run. ${next}`;
      }
      if (p.reason === "gate_inconclusive" && p.detail)
        return `${p.detail} Ask the factory operator to resolve the check.`;
      if (p.to === "rolling_back")
        return `${p.detail ?? "A check failed after the merge."} Review the revert pull request with the factory operator.`;
      if (p.to === "failed")
        return `The run failed${p.stage ? ` during ${p.stage.id}` : ""}. Contact the factory operator for the failure details.`;
      if (p.to === "canceled") return "The run was canceled.";
      if (p.to === "expired") return "The run expired while waiting for action.";
      if (p.to === "rejected") return "The request was rejected.";
      if (p.to === "no_op") return "The run finished without a change.";
      return undefined;
    }
    default:
      return undefined;
  }
}

/** Whether a merge effect's result names the commit it landed (a queued merge names none yet). */
function landedReceipt(result: unknown): boolean {
  const r = (result ?? {}) as Record<string, unknown>;
  const sha = r.mergeSha ?? r.sha;
  return r.status !== "queued" && typeof sha === "string" && sha !== "";
}

/** The forge the run's change landed on; GitHub when no merge effect records it. */
function landingForge(view: RunView): string {
  return effectForge(mergeEffectOf(view)?.effect) ?? DEFAULT_OBSERVED_FORGE;
}

/** The merge's update, linked only when it landed on GitHub, the forge `pullLink` reads. */
function merged(view: RunView, forge: string | undefined): string {
  const link = forge === DEFAULT_OBSERVED_FORGE ? pullLink(view) : undefined;
  return `The change was merged${link ? ` in ${link}` : ""}.`;
}
