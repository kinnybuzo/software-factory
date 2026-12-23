import type { Identity, Principal } from "@agentrail/contracts";
import { threadPull, type threadPulls } from "@agentrail/effectors";
import type {
  BlobStore,
  Coordinator,
  DirectoryView,
  RunView,
  WorkflowEngine,
} from "@agentrail/workflow";
import { hashBytes, pullNumberOf, replyFiles } from "@agentrail/workflow";

import type { ThreadFiles } from "./up-thread-files.ts";

export type ThreadActions = {
  directory: () => Promise<DirectoryView>;
  sender: Pick<Coordinator, "act" | "submitWorkItem">;
  webBaseUrl: string;
  admitsGitHub?: (
    source: string,
    repo: string,
    actor: Extract<Identity, { kind: "github" }>,
  ) => Promise<boolean>;
  collectReviews?: (runId: string) => Promise<number>;
};
type Services = ThreadActions & {
  uploads?: Pick<ThreadFiles, "bind" | "inherit">;
  drafts: ReturnType<typeof threadPulls>;
  runs: Pick<WorkflowEngine, "view">;
  restricted: (id: string) => Promise<boolean>;
};
export type Route = {
  identity: Identity;
  workflow: string;
  sourceId?: string;
  request?: string;
  target?: { id: string; version: string };
};
export type Receipt = { message: string; refused?: boolean; child?: string; replace?: boolean };

const actions = [
  "answer",
  "blocked",
  "clarify",
  "guide",
  "retry",
  "change",
  "merge",
  "cancel",
  "close",
  "reopen",
  "replace",
] as const;
type Intent = {
  action: (typeof actions)[number];
  message: string;
  pull: number;
  selection?: NonNullable<ReturnType<typeof replyFiles>>;
};
export async function readIntent(
  v: RunView,
  blobs: Pick<BlobStore, "get">,
): Promise<Intent | undefined> {
  const a = Object.values(v.artifacts).find((a) => a.type === "meta/thread_action");
  if (a?.type !== "meta/thread_action" || a.sensitivity === "restricted" || a.sizeBytes > 65536)
    return;
  const data = await blobs.get(a.hash);
  if (!data || data.content.length > 65536 || hashBytes(data.content) !== a.hash) return;
  try {
    const i = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.content));
    if (
      !i ||
      typeof i !== "object" ||
      Array.isArray(i) ||
      !actions.includes(i.action) ||
      typeof i.message !== "string" ||
      !i.message.trim() ||
      !Number.isSafeInteger(i.pull ?? 0) ||
      i.pull < 0
    )
      return;
    const selection = replyFiles(i);
    if (selection === null) return;
    return {
      action: i.action,
      message: i.message.trim(),
      pull: i.pull ?? 0,
      ...(selection && { selection }),
    };
  } catch {
    return;
  }
}

const stopped = (message: string): Receipt => ({ message, refused: true });
const changed = "The linked run or PR has changed. Please check its current state and ask again.";
const denied = "I couldn't verify permission for this operation. No action was dispatched.";
export function threadActions(o: Services) {
  const pulls = o.drafts;
  async function changeDraft(v: RunView, ...args: Parameters<typeof pulls.setState>) {
    const effect = pulls.setState(...args);
    const result = await effect.apply(
      {
        runId: v.runId,
        stage: { id: "thread", attempt: 1 },
        effect: effect.name,
        idempotencyKey: `${v.runId}:thread:1:${effect.name}`,
        workItem: v.workItem,
        params: {},
      },
      AbortSignal.timeout(25000),
    );
    if (!result.ok && result.retryable) throw Error(result.error.code);
    return result.ok;
  }
  // Coordinator actions authorize their own actor. Submissions and direct forge writes
  // also need a fresh directory check because they happen outside that transaction.
  async function allowed(
    route: Route,
    who: Principal,
    repo: string,
    action: Intent["action"],
    target?: RunView,
  ) {
    const proof = route.identity;
    if (who.kind !== "user" || (proof.kind !== "slack" && proof.kind !== "github")) return false;
    if (
      proof.kind === "github" &&
      !(route.sourceId && proof.id && (await o.admitsGitHub?.(route.sourceId, repo, proof)))
    )
      return false;
    // These operations go directly to Coordinator.act, which checks the actor in the transaction.
    if (action === "guide" || action === "retry" || action === "cancel") return true;
    const directory = await o.directory();
    if (directory.mode !== "team" || !directory.canActAs) return false;
    if (action === "change" || action === "replace") {
      if (!directory.canActAs(proof, who, "work_items.create")) return false;
      if (action === "change") return true;
    }
    return (
      !!target &&
      (directory.canActAs(proof, who, "runs.act_any") ||
        directory.canActAs(proof, who, "runs.act_own", { requester: target.workItem.requester }))
    );
  }
  async function current(route: Route, repo: string, pinned = true) {
    if (!route.target) return;
    const v = await o.runs.view(route.target.id);
    if (
      !v ||
      v.workItem.repo?.toLowerCase() !== repo.toLowerCase() ||
      (pinned && v.lastEventId !== route.target.version) ||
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
  // Leave transient deliveries pending. The coordinator deduplicates the original key.
  function refused(error: { code: string }): Receipt {
    if (["unavailable", "act_failed", "submit_failed"].includes(error.code))
      throw Error("Coordinator unavailable");
    return stopped(`AgentRail declined the request (${error.code}).`);
  }
  async function execute(v: RunView, route: Route | undefined, intent: Intent): Promise<Receipt> {
    const { action, pull } = intent;
    const { repo, requester: who, body, title, labels } = v.workItem;
    if (v.status !== "succeeded" || (await o.restricted(v.runId))) return stopped(denied);
    if (action === "answer") return { message: intent.message };
    if (action === "blocked") return stopped(intent.message);
    if (!route || !repo) return stopped("Which run do you mean? Please reply on its thread.");
    const pinnedVersion = ["clarify", "cancel", "close", "reopen", "replace"].includes(action);
    const target = await current(route, repo, pinnedVersion);
    if ((route.target && !target) || pull !== (target ? (pullNumberOf(target) ?? 0) : 0))
      return stopped(changed);
    if (!target && action !== "change")
      return stopped("Which run do you mean? Please reply on its thread or pull request.");
    if (!(await allowed(route, who, repo, action, target))) return stopped(denied);
    const key = `thread:${v.runId}`;
    if (action === "clarify") {
      if (target?.current.kind !== "question" || !route.request) return stopped(changed);
      o.uploads?.inherit(v.workItem, key, target.workItem);
      const reply = await o.sender.act(
        target.runId,
        { kind: "answer", questionId: target.current.questionId, text: route.request },
        who,
        key,
        via(route),
      );
      if (!reply.ok && reply.error.code !== "duplicate") return refused(reply.error);
      return { message: "I passed your answer to the waiting run." };
    }
    if (action === "merge") {
      if (!target) return stopped("Which change should I check? Please reply on the pull request.");
      // Only collect real forge reviews. The workflow still owns the merge and all gates.
      if (target.current.kind === "approval" && pull) await o.collectReviews?.(target.runId);
      const now = await o.runs.view(target.runId);
      if (!now || (await o.restricted(now.runId))) return stopped(changed);
      if (now.merged) return { message: "The workflow has already merged this change." };
      if (now.status === "blocked") return stopped(`The run is blocked (${now.reason}).`);
      if (now.current.kind === "approval") return stopped("An approval is still pending.");
      return { message: `Current run status: ${now.status}.` };
    }
    const pinned = target && threadPull(target);
    if (action === "change" || action === "replace") {
      if (action === "replace" && (!pinned || (await pulls.read(pinned))?.state !== "open"))
        return stopped(changed);
      const replay = action === "replace" && pinned;
      const request = body ?? title;
      if (!replay) o.uploads?.inherit(v.workItem, key);
      const submitted = await o.sender.submitWorkItem({
        source: {
          ...v.workItem.source,
          ...(v.workItem.source.type === "github.thread_reply" && { type: "github.issue_comment" }),
          deliveryId: key,
        },
        title: replay && target ? target.workItem.title : title,
        body: replay
          ? `Replacement source: PR #${replay.number}, base ${replay.baseSha}, head ${replay.headSha}\n\n${request}`
          : request,
        requester: who,
        repo,
        ...(labels ? { labels } : {}),
        workflow: route.workflow,
        dedupeKey: key,
      });
      if (!submitted.ok) return refused(submitted.error);
      return {
        message: replay
          ? `I started a replacement. #${pull} stays open until the same change reaches review.`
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
      const ok = await changeDraft(
        v,
        pinned,
        action === "close" ? "closed" : "open",
        async () =>
          !!(await current(route, repo)) && (await allowed(route, who, repo, action, target)),
      );
      return ok
        ? { message: `Draft #${pull}${action === "close" ? " is closed." : " is open."}` }
        : stopped(changed);
    }
    const request =
      action === "guide"
        ? {
            kind: action,
            message: route.request ?? title,
            ...(target.status === "running" ? { live: "next_turn" as const } : {}),
          }
        : { kind: action };
    const r = await o.sender.act(target.runId, request, who, key, via(route));
    if (!r.ok && r.error.code !== "duplicate") return refused(r.error);
    return {
      message: {
        retry: "The retry was accepted.",
        cancel: "AgentRail canceled the run.",
        guide: "AgentRail accepted your guidance.",
      }[action],
    };
  }

  async function retire(next: RunView, route: Route): Promise<Receipt> {
    const { requester: who, repo } = next.workItem;
    const old = repo && (await current(route, repo));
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
    const closed = await changeDraft(next, before, "closed", async () => {
      const live = await o.runs.view(next.runId);
      return (
        live?.lastEventId === next.lastEventId &&
        !!(await current(route, repo)) &&
        !(await o.restricted(next.runId)) &&
        (await allowed(route, who, repo, "close", old))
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
    const message = `Verified the same change in #${after.number} and closed #${before.number}. A fresh review is required.`;
    return { message: canceled.ok ? message : `${message} The earlier run still needs attention.` };
  }
  return { execute, retire };
}
