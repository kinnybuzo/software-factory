import type { SlackApiResult, SlackWebApi } from "@agentrail/slack";
import { type RunView, TERMINAL } from "@agentrail/workflow";

/** A receipt belongs to the incoming message. The temporary status belongs to the thread. */
export type SlackProgress = {
  ts: string;
  reaction?: string;
  status?: string;
  retryAt?: number;
  failures?: number;
};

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
  else if (stage === "plan") status = "is preparing a plan";
  else if (stage === "implement") status = "is making the change";
  else if (stage === "triage") status = "is looking into your request";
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
  if (
    (state.retryAt ?? 0) > now ||
    (state.status === next.status && state.reaction === next.reaction)
  )
    return;
  let delay = 0;
  const attempt = async (call: () => Promise<SlackApiResult<void>>) => {
    const result = await call().catch(() => ({
      ok: false as const,
      error: "network",
      retryAfterMs: undefined,
    }));
    if (result.ok) return true;
    delay = Math.max(delay, result.retryAfterMs ?? 0, 2000 * 2 ** (state.failures ?? 0));
    if (!state.failures) warn(`Slack progress unavailable: ${result.error}`);
    return false;
  };
  const ref = { channel: target.channel, ts: state.ts };
  const reaction = web.reaction,
    status = web.threadStatus;
  await Promise.all([
    (async () => {
      if (!reaction || state.reaction === next.reaction) return;
      const last = state.reaction;
      if (last && !(await attempt(() => reaction(ref, last, false)))) return;
      state.reaction = "";
      if (next.reaction && (await attempt(() => reaction(ref, next.reaction, true))))
        state.reaction = next.reaction;
    })(),
    (async () => {
      if (!status || state.status === next.status) return;
      if (
        (!state.status && !next.status) ||
        (await attempt(() => status(target.channel, target.root, next.status)))
      )
        state.status = next.status;
    })(),
  ]);
  if (delay) {
    state.failures = (state.failures ?? 0) + 1;
    state.retryAt = now + delay;
  } else {
    delete state.failures;
    delete state.retryAt;
  }
  return true;
}
