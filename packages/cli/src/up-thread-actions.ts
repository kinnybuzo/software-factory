import type { Identity, Principal } from "@agentrail/contracts";
import { threadPull, threadPulls } from "@agentrail/effectors";
import type { GitHubClient } from "@agentrail/github";
import type {
  BlobStore,
  Coordinator,
  DirectoryView,
  RunView,
  WorkflowEngine,
} from "@agentrail/workflow";
import { pullNumberOf } from "@agentrail/workflow";

export type ThreadActions = {
  directory: () => Promise<DirectoryView>;
  sender: Pick<Coordinator, "act" | "submitWorkItem">;
  webBaseUrl: string;
  collectReviews?: (runId: string) => Promise<number>;
};
type Services = ThreadActions & {
  github: GitHubClient;
  login: string;
  runs: Pick<WorkflowEngine, "view">;
  restricted: (id: string) => Promise<boolean>;
};
export type Route = {
  identity: Identity;
  workflow: string;
  target?: { id: string; version: string };
};
export type Receipt = { message: string; refused?: boolean; child?: string; replace?: boolean };

const actions = [
  "answer",
  "guide",
  "retry",
  "change",
  "merge",
  "cancel",
  "close",
  "reopen",
  "replace",
] as const;
type Intent = { action: (typeof actions)[number]; message: string; pull: number };
export async function readIntent(
  v: RunView,
  blobs: Pick<BlobStore, "get">,
): Promise<Intent | undefined> {
  const a = v.artifacts.intent;
  if (a?.type !== "meta/thread_action" || a.sensitivity === "restricted" || a.sizeBytes > 16384)
    return;
  const data = await blobs.get(a.hash);
  if (!data || data.content.length > 16384) return;
  try {
    const i = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.content));
    if (
      !i ||
      typeof i !== "object" ||
      Object.keys(i).length !== 3 ||
      !actions.includes(i.action) ||
      typeof i.message !== "string" ||
      !i.message.trim() ||
      i.message.length > 3400 ||
      !Number.isSafeInteger(i.pull) ||
      i.pull < 0
    )
      return;
    return { action: i.action, message: i.message.trim(), pull: i.pull };
  } catch {
    return;
  }
}

const stopped = (message: string): Receipt => ({ message, refused: true });
const changed = "The linked run or PR has changed. Please check its current state and ask again.";
const denied = "I couldn't verify permission for this operation. No action was dispatched.";
const sameRequester = (v: RunView, who: Principal, repo: string) =>
  v.workItem.repo === repo &&
  v.workItem.requester.kind === "user" &&
  v.workItem.requester.id === who.id;

export function threadActions(o: Services) {
  const pulls = threadPulls(o.github, o.login);
  async function allowed(route: Route, who: Principal, repo: string, create = false) {
    const proof = route.identity;
    if (who.kind !== "user" || !(proof.kind === "slack" || proof.kind === "github")) return false;
    if (proof.kind === "github") {
      if (!proof.id) return false;
      const r = await o.github.request(
        `repos/${repo}/collaborators/${encodeURIComponent(proof.login)}/permission`,
        (v) => v as { permission?: string; user?: { id?: number } },
      );
      if (
        !r.ok ||
        r.value?.user?.id !== proof.id ||
        !["write", "admin", "maintain"].includes(r.value.permission ?? "")
      )
        return false;
    }
    const directory = await o.directory();
    return (
      directory.mode === "team" &&
      !!directory.canActAs?.(proof, who, create ? "work_items.create" : "runs.act_own", {
        requester: who,
      })
    );
  }
  async function current(route: Route, who: Principal, repo: string) {
    if (!route.target) return;
    const v = await o.runs.view(route.target.id);
    if (
      !v ||
      v.lastEventId !== route.target.version ||
      !sameRequester(v, who, repo) ||
      (await o.restricted(v.runId))
    )
      return;
    return v;
  }
  const via = (r: Route) => ({
    channel: r.identity.kind === "slack" ? ("slack" as const) : ("github_review" as const),
    authenticatedBy: r.identity,
  });

  // The classifier can select only an operation. All arguments, targets, credentials and
  // deduplication keys come from the authenticated intake record and original run.
  async function execute(v: RunView, route: Route, intent: Intent): Promise<Receipt> {
    const { action, pull } = intent;
    const { repo, requester: who, body, title, labels } = v.workItem;
    if (v.status !== "succeeded" || !repo || (await o.restricted(v.runId))) return stopped(denied);
    if (action === "answer") return { message: intent.message };
    const target = await current(route, who, repo);
    if ((route.target && !target) || pull !== (target ? (pullNumberOf(target) ?? 0) : 0))
      return stopped(changed);
    if (!(await allowed(route, who, repo, action === "change" || action === "replace")))
      return stopped(denied);
    const key = `thread:${v.runId}`;
    if (action === "merge") {
      if (!target) return stopped("Which change should I check? Please reply on the pull request.");
      // Only collect real forge reviews. The workflow still owns the merge and all gates.
      if (target.current.kind === "approval" && pull) await o.collectReviews?.(target.runId);
      const now = await o.runs.view(target.runId);
      if (!now || (await o.restricted(now.runId))) return stopped(changed);
      if (now.merged) return { message: "The workflow has already merged this change." };
      if (now.status === "blocked")
        return stopped(
          `The run is blocked (${now.reason}). Resolve that block before the workflow can merge.`,
        );
      if (now.current.kind === "approval")
        return stopped(
          "An approval is still pending. The workflow will continue when the required reviewers approve the current version.",
        );
      return {
        message: `The run is ${now.status}. The workflow will handle the merge after its checks and approvals pass.`,
      };
    }
    const pinned = target && threadPull(target);
    if (action === "change" || action === "replace") {
      if (action === "replace" && (!pinned || (await pulls.read(pinned))?.state !== "open"))
        return stopped(changed);
      const replay = action === "replace" && pinned;
      const source = v.workItem.source;
      const instructions = replay
        ? "Recreate the exact existing change from PR #" +
          replay.number +
          " on the current default branch. Use git fetch --no-tags origin " +
          replay.headSha +
          " and git diff --binary " +
          replay.baseSha +
          " " +
          replay.headSha +
          " | git apply --index in the sandbox. Preserve every changed file exactly. Run the normal checks. Stop and ask if the patch conflicts. The factory manages the PRs and review."
        : (body ?? title);
      const submitted = await o.sender.submitWorkItem({
        source: { ...source, deliveryId: key },
        title: replay && target ? target.workItem.title : title,
        body: instructions,
        requester: who,
        repo,
        ...(labels ? { labels } : {}),
        workflow: route.workflow,
        dedupeKey: key,
      });
      if (!submitted.ok)
        return stopped(`The workflow declined the request (${submitted.error.code}).`);
      return {
        message: replay
          ? "I started a fresh run. I'll keep #" +
            pull +
            " open until the replacement passes checks, matches the original change and reaches review."
          : "I started the coding workflow.",
        child: submitted.value.runId,
        ...(replay ? { replace: true } : {}),
      };
    }
    if (!target)
      return stopped("I couldn't identify one linked run. Please use the original work thread.");
    if (action === "close" || action === "reopen") {
      if (!pinned)
        return stopped(
          "Which factory draft should I update? Ask on its PR or in the thread that opened it.",
        );
      const ok = await pulls.setState(
        pinned,
        action === "close" ? "closed" : "open",
        async () => !!(await current(route, who, repo)) && (await allowed(route, who, repo)),
      );
      return ok
        ? { message: `Draft #${pull}${action === "close" ? " is closed." : " is open."}` }
        : stopped(changed);
    }
    const request =
      action === "guide"
        ? {
            kind: action,
            message: (body?.split("\n\nFactory snapshot:")[0] ?? title)
              .replace(/^Current request:\n/, "")
              .slice(0, 4000),
            ...(target.status === "running" ? { live: "next_turn" as const } : {}),
          }
        : { kind: action };
    const r = await o.sender.act(target.runId, request, who, key, via(route));
    if (!r.ok)
      return stopped(`AgentRail declined the action (${r.error.code}). ${r.error.message}`);
    return {
      message:
        action === "retry"
          ? "The retry was accepted. The same policy and checks still apply."
          : action === "cancel"
            ? "AgentRail canceled the run."
            : "AgentRail accepted your guidance.",
    };
  }

  async function retire(next: RunView, route: Route): Promise<Receipt> {
    const { requester: who, repo } = next.workItem;
    const old = repo && (await current(route, who, repo));
    const before = old && threadPull(old);
    const after = threadPull(next);
    if (
      !repo ||
      !old ||
      !before ||
      !after ||
      next.current.kind !== "approval" ||
      !next.current.approvalId ||
      !next.approvals[next.current.approvalId]?.bindsTo.some(
        (b) => next.artifacts[b.name]?.git?.commit === after.headSha,
      ) ||
      !(await pulls.equivalent(before, after))
    )
      return stopped(
        "I couldn't verify an exact replacement ready for review. I left the original PR untouched.",
      );
    const closed = await pulls.setState(before, "closed", async () => {
      const live = await o.runs.view(next.runId);
      return (
        live?.lastEventId === next.lastEventId &&
        !!(await current(route, who, repo)) &&
        !(await o.restricted(next.runId)) &&
        (await allowed(route, who, repo))
      );
    });
    if (!closed) return stopped(changed);
    const canceled = await o.sender.act(
      old.runId,
      { kind: "cancel", reason: `Superseded by #${after.number}` },
      who,
      `supersede:${next.runId}`,
      via(route),
    );
    return {
      message:
        "Verified the same change in #" +
        after.number +
        " and closed #" +
        before.number +
        ". A fresh review is required." +
        (canceled.ok ? "" : " The earlier run still needs attention."),
    };
  }
  return { execute, retire };
}
