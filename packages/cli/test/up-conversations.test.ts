import { parseGitHubCommentCommand } from "@agentrail/intake";
import { threadEvent } from "@agentrail/slack";
import { describe, expect, it } from "vitest";
import { boundedContext, selectTurn } from "../src/up-conversations.ts";

const root = "1700000000.000100";
const msg = {
  ts: "1700000010.000101",
  thread_ts: root,
  type: "message",
  user: "U0201",
  channel: "C102",
  text: "What is the threshold?",
};
const opts = {
  bot: "U100",
  bound: (team: string, c: string, r: string) => team === "T01" && c === "C102" && r === root,
};
describe("opt-in conversations", () => {
  it("binds Slack history to workspace/channel/root and drops ambient traffic", () => {
    expect(threadEvent(msg, "T01", opts)).toEqual({ ts: msg.ts, root, plain: true });
    for (const patch of [
      { channel: "C202" },
      { thread_ts: msg.ts },
      { bot_id: "B10" },
      { subtype: "message_changed" },
      { edited: {} },
      { app_id: "A01" },
      { text: "<@U0202> help" },
      { text: "<@U100> hi" },
    ])
      expect(threadEvent({ ...msg, ...patch }, "T01", opts)).toBeUndefined();
    expect(threadEvent(msg, "T02", opts)).toBeUndefined();
  });
  it("deduplicates mention plus message events", () => {
    const mention = { ...msg, type: "app_mention", text: "<@U100> hello" };
    expect(threadEvent(mention, "T01", opts)?.plain).toBe(false);
    expect(threadEvent({ ...mention, type: "message" }, "T01", opts)).toBeUndefined();
  });
  it("retains root and recent turns within a bound", () => {
    const s = boundedContext(["Original", ...Array(30).fill("w".repeat(1200)), "Latest"]);
    expect(s.startsWith("Original")).toBe(true);
    expect(s.endsWith("Latest")).toBe(true);
    expect(s.length).toBeLessThan(11000);
  });
  it("keeps GitHub command-only behavior unless opted in", () => {
    expect(parseGitHubCommentCommand("what now?").kind).toBe("ignored");
    const flags = { botLogin: "example[bot]", conversations: true };
    expect(parseGitHubCommentCommand("@example can you explain?", flags)).toEqual({
      kind: "reply",
      tagged: true,
      text: "can you explain?",
    });
    expect(parseGitHubCommentCommand("what now?", flags).kind).toBe("reply");
    expect(parseGitHubCommentCommand("/factory cancel", flags).kind).toBe("cancel");
    expect(parseGitHubCommentCommand("> quoted", flags).kind).toBe("ignored");
  });
  it("does not convert conversation into a vote or a second coding run", () => {
    expect(selectTurn("approve", true, true, true, false)).toBeUndefined();
    expect(selectTurn("answer", false, false, false, false)).toBeUndefined();
    expect(selectTurn("twenty", true, false, true, false)).toBe("answer");
    expect(selectTurn("what?", true, false, false, false)).toBe("ask");
    expect(selectTurn("keep tests", true, false, false, true)).toBe("guide");
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IntakeObservation } from "@agentrail/intake";
import type { RunView, WorkItemRequest } from "@agentrail/workflow";
import { conversations } from "../src/up-conversations.ts";

function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), "sf-threads-"));
  const emitted: string[] = [];
  const actions: string[] = [];
  const runs: Record<string, RunView> = {};
  const requester = { kind: "user", id: "person" } as const;
  const work = (deliveryId: string): WorkItemRequest => ({
    source: { type: "slack.app_mention", deliveryId },
    requester,
    dedupeKey: deliveryId,
    repo: "example/test",
    title: "Question",
  });
  const event: IntakeObservation = {
    source: { id: "mentions", provider: "slack", auth: "connection" },
    externalId: "evt",
    type: "slack.app_mention",
    deliveryId: "mentions:evt",
    title: "<@U100> What did we discuss?",
    actor: { identity: { kind: "slack", team: "T01", user: "U0201" }, bot: false },
    fields: { root, channel: "C102", plain: false, ts: msg.ts },
  };
  let blocked = false;
  const make = (github = {} as Parameters<typeof conversations>[0]["github"]) =>
    conversations({
      stateDir,
      now: () => 1700000400000,
      workflow: "conversation.reply",
      web: "https://example.invalid",
      login: "example[bot]",
      runs: { active: async () => Object.keys(runs), view: async (id) => runs[id] ?? null },
      blobs: {
        get: async () => ({
          content: new TextEncoder().encode("**Three boxes**"),
          mediaType: "text/markdown",
        }),
      },
      github,
      noChangeReason: async () => undefined,
      slack: {
        team: "T01",
        bot: "U100",
        web: {
          thread: async () => ({
            ok: true,
            value: [
              { ts: root, user: "U0201", text: "Early fact", bot: false },
              { ts: msg.ts, user: "U0201", text: "Future", bot: false },
            ],
          }),
          postMessage: async (m: { text: string; thread_ts?: string }) => {
            emitted.push(`${m.thread_ts} ${m.text}`);
            return { ok: true, value: { channel: "C102", ts: root } };
          },
        } as unknown as NonNullable<Parameters<typeof conversations>[0]["slack"]>["web"],
      },
      restricted: async () => blocked,
      warn: (why) => {
        throw Error(why);
      },
    });
  const sender: Parameters<ReturnType<typeof make>["handler"]>[0] = {
    submitWorkItem: async (w) => {
      runs.r1 = {
        runId: "r1",
        template: { name: w.workflow },
        workItem: { ...w, id: "w1" },
        status: "succeeded",
        effects: {},
        current: { kind: "none" },
        artifacts: { answer: { type: "text/markdown", hash: "sha256:abc", sizeBytes: 15 } },
      } as unknown as RunView;
      return { ok: true, value: { workItemId: "w1", runId: "r1", duplicate: false } };
    },
    act: async (id, action) => {
      actions.push(`${id} ${JSON.stringify(action)}`);
      return { ok: true, value: undefined };
    },
  };
  return {
    work,
    event,
    emitted,
    actions,
    runs,
    make,
    sender,
    restrict() {
      blocked = true;
    },
    close() {
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}
it("persists a scoped binding, deduplicates delivery and recovers an unsent reply after restart", async () => {
  const f = fixture();
  try {
    const handler = f.make().handler(f.sender),
      w = f.work("mentions:evt");
    const turn = await handler.prepare(f.event, w);
    if (!turn) throw Error("turn");
    expect(w.body).toContain("Early fact");
    expect(w.body).not.toContain("Future");
    expect(w.workflow).toBe("conversation.reply");
    await handler.apply(turn, w);
    const restarted = f.make();
    await restarted.handler(f.sender).apply(turn, w);
    expect(restarted.slack?.bound("T01", "C102", root)).toBe(true);
    expect(restarted.slack?.bound("T01", "C103", root)).toBe(false);
    await restarted.poll();
    await f.make().poll();
    expect(f.emitted).toEqual([`${root} *Three boxes*`]);
    const other = f.work("mentions:other");
    other.requester = { kind: "user", id: "other" };
    expect(
      await restarted
        .handler(f.sender)
        .prepare({ ...f.event, fields: { ...f.event.fields, plain: true } }, other),
    ).toBe(false);
  } finally {
    f.close();
  }
});
it("answers a pending question once on its original run without posting restricted content", async () => {
  const f = fixture();
  try {
    const c = f.make(),
      handler = c.handler(f.sender),
      w = f.work("mentions:evt");
    const turn = await handler.prepare(f.event, w);
    if (!turn) throw Error("turn");
    await handler.apply(turn, w);
    const v = f.runs.r1;
    if (!v) throw Error("run");
    Object.assign(v, {
      status: "awaiting_input",
      current: {
        kind: "question",
        questionId: "q1",
        question: "How many?",
        askedAt: "2023-11-14T22:13:20Z",
      },
    });
    const reply = f.work("mentions:answer");
    const a = await handler.prepare(
      {
        ...f.event,
        occurredAt: "2023-11-14T22:13:40Z",
        title: "Three",
        fields: { ...f.event.fields, plain: true },
      },
      reply,
    );
    if (!a) throw Error("answer");
    expect(a.runId).toBe("r1");
    await handler.apply(a, reply);
    await handler.apply(a, reply);
    expect(f.actions).toEqual(['r1 {"kind":"answer","questionId":"q1","text":"Three"}']);
    f.restrict();
    await c.poll();
    expect(f.emitted).toEqual([]);
  } finally {
    f.close();
  }
});

import { createGitHubClient } from "@agentrail/github";
import type { GitHubCommentObservation } from "@agentrail/intake";

it("publishes inline under the original review root and excludes other review conversations", async () => {
  const f = fixture();
  try {
    const calls: string[] = [];
    const github = createGitHubClient({
      baseUrl: "https://api.github.example",
      tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-write" }) },
      fetch: async (url, init) => {
        calls.push(`${init.method ?? "GET"} ${url.pathname}`);
        if (init.method === "POST") return Response.json({ id: 98 });
        if (url.pathname.endsWith("issues/1"))
          return Response.json({ number: 1, title: "Packing", pull_request: {} });
        return Response.json([
          { id: 40, body: "Other discussion", user: { login: "alex" } },
          { id: 44, body: "Relevant line", user: { login: "alex" } },
        ]);
      },
    });
    const c = f.make(github);
    const h = c.handler(f.sender);
    const event: GitHubCommentObservation = {
      source: { id: "comments", provider: "github", auth: "poll" },
      actor: { bot: false, identity: { kind: "github", login: "alex", id: 42 } },
      target: { repo: "example/test", number: 1, kind: "pull_request" },
      command: { kind: "reply", tagged: true, text: "Why?" },
      deliveryId: "comments:line:65",
      externalId: "example/test#1",
      title: "Packing",
      fields: { root: 44, line: "sample.py:3", hunk: "+ return count" },
      type: "github.issue_comment",
    };
    const w = f.work(event.deliveryId);
    w.source.type = event.type;
    w.body = "Why?";
    const turn = await h.prepare(event, w);
    if (!turn) throw Error("turn");
    expect(w.body).toContain("Relevant line");
    expect(w.body).toContain("+ return count");
    expect(w.body).not.toContain("Other discussion");
    await h.apply(turn, w);
    await c.poll();
    await c.poll();
    expect(calls.filter((x) => x.startsWith("POST"))).toEqual([
      "POST /repos/example/test/pulls/1/comments/44/replies",
    ]);
  } finally {
    f.close();
  }
});
