import type { SlackApiResult, SlackWebApi } from "@agentrail/slack";
import { type RunView, TERMINAL } from "@agentrail/workflow";

/** A receipt belongs to the incoming message. The temporary status belongs to the thread. */
export type SlackProgress = {
  ts: string;
  reaction?: string;
  status?: string;
  reactionRetry?: Retry;
  statusRetry?: Retry;
};

type Retry = { failures: number; due?: number };
function display(v: RunView) {
  if (TERMINAL.has(v.status))
    return {
      reaction: ["succeeded", "no_op"].includes(v.status) ? "white_check_mark" : "x",
      status: "",
    };
  if (v.current.kind === "question" || v.status === "awaiting_approval" || v.status === "blocked")
    return { reaction: "raising_hand", status: "" };
  const current = v.current;
  const stage = "stage" in current ? current.stage?.id : undefined;
  let status = "is working on your request";
  if (current.kind === "gates") status = "is checking the change";
  else if (current.kind === "effect") status = "is applying the workflow step";
  else if (stage && /^[\w.-]{1,64}$/.test(stage))
    status = `is working on ${stage.replace(/[_.-]+/g, " ")}`;
  return { reaction: "eyes", status };
}

/** Best effort. Cosmetic API failures must never resubmit a task or its answer. */
export async function syncSlackProgress(
  web: SlackWebApi,
  target: { channel: string; root: string },
  state: SlackProgress,
  view: RunView | undefined,
  now: number,
  warn: (s: string) => void,
) {
  const next = view ? display(view) : { reaction: "", status: "" };
  let changed = false;
  async function update(
    key: "statusRetry" | "reactionRetry",
    call: () => Promise<SlackApiResult<void>>,
  ) {
    const retry = state[key];
    if (retry && (!retry.due || retry.due > now)) return false;
    const result = await call().catch(() => ({
      ok: false as const,
      error: "network",
      retryAfterMs: undefined,
    }));
    changed = true;
    if (result.ok) {
      delete state[key];
      return true;
    }
    const failures = (retry?.failures ?? 0) + 1;
    if (failures === 1) warn(`Slack progress unavailable: ${result.error}`);
    const stop =
      failures >= 4 ||
      ["missing_scope", "not_allowed_token_type", "method_not_supported_for_channel_type"].includes(
        result.error,
      );
    state[key] = {
      failures,
      ...(!stop && { due: now + Math.max(result.retryAfterMs ?? 0, 1000 * 2 ** failures) }),
    };
    return false;
  }
  const ref = { channel: target.channel, ts: state.ts };
  const reaction = web.reaction,
    status = web.threadStatus;
  await Promise.all([
    (async () => {
      if (!reaction || state.reaction === next.reaction) return;
      const last = state.reaction;
      if (last && !(await update("reactionRetry", () => reaction(ref, last, false)))) return;
      state.reaction = "";
      if (
        next.reaction &&
        (await update("reactionRetry", () => reaction(ref, next.reaction, true)))
      )
        state.reaction = next.reaction;
    })(),
    (async () => {
      if (!status || state.status === next.status) return;
      if (
        (!state.status && !next.status) ||
        (await update("statusRetry", () => status(target.channel, target.root, next.status)))
      )
        state.status = next.status;
    })(),
  ]);
  if (state.reaction === next.reaction && state.reactionRetry) {
    delete state.reactionRetry;
    changed = true;
  }
  if (state.status === next.status && state.statusRetry) {
    delete state.statusRetry;
    changed = true;
  }
  return changed;
}
