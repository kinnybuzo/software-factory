import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitHubClient } from "@agentrail/github";
import type { GitHubCommentObservation, IntakeObservation } from "@agentrail/intake";
import { parseGitHubCommentCommand } from "@agentrail/intake";
import { type SlackWebApi, threadEvent } from "@agentrail/slack";
import type { RunView, WorkItemRequest } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { boundedContext, conversations, selectTurn } from "../src/up-conversations.ts";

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

function fixture(options?: {
  now?: () => number;
  warn?: (message: string) => void;
  triage?: boolean;
  feedback?: Partial<SlackWebApi>;
  answer?: string;
}) {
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
      now: options?.now ?? (() => 1700000400000),
      workflow: "conversation.reply",
      web: "https://example.invalid",
      login: "example[bot]",
      runs: { active: async () => Object.keys(runs), view: async (id) => runs[id] ?? null },
      blobs: {
        get: async () => ({
          content: new TextEncoder().encode(options?.answer ?? "**Three boxes**"),
          mediaType: "text/markdown",
        }),
      },
      github,
      noChangeReason: async () => undefined,
      slack: {
        team: "T01",
        triage: options?.triage ?? false,
        bot: "U100",
        web: {
          ...options?.feedback,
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
      warn:
        options?.warn ??
        ((why) => {
          throw Error(why);
        }),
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
    current() {
      const run = runs.r1;
      if (!run) throw Error("Expected a submitted run");
      return run;
    },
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

it("publishes inline under the original review root and excludes other review conversations", async () => {
  const f = fixture({ answer: "`amount < 0` or `amount >= 50` <!-- forged -->" });
  try {
    const calls: string[] = [];
    let posted = "";
    const github = createGitHubClient({
      baseUrl: "https://api.github.example",
      tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-write" }) },
      fetch: async (url, init) => {
        calls.push(`${init.method ?? "GET"} ${url.pathname}`);
        if (init.method === "POST") {
          posted = JSON.parse(String(init.body)).body;
          return Response.json({ id: 98 });
        }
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
    expect(posted).toContain("`amount < 0` or `amount >= 50`");
    expect(posted).not.toContain("<!-- forged");
    expect(calls.filter((x) => x.startsWith("POST"))).toEqual([
      "POST /repos/example/test/pulls/1/comments/44/replies",
    ]);
  } finally {
    f.close();
  }
});

it("reconciles a lost GitHub acknowledgement beyond page one without blocking Slack", async () => {
  let now = 1700000400000;
  const warnings: string[] = [];
  const f = fixture({ now: () => now, warn: (s) => warnings.push(s) });
  try {
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sent: string[] = [];
    const github = createGitHubClient({
      baseUrl: "https://api.github.example",
      tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-retry" }) },
      fetch: async (url, init) => {
        if (init.method === "POST") {
          sent.push(JSON.parse(String(init.body)).body);
          writing.resolve();
          await release.promise;
          return Response.json({ message: "forbidden" }, { status: 403 });
        }
        if (url.pathname.endsWith("/issues/1"))
          return Response.json({ number: 1, title: "Packing" });
        if (url.searchParams.get("page") === "1")
          return Response.json(
            Array.from({ length: 100 }, (_, id) => ({
              id,
              body: "Older",
              user: { login: "alex" },
            })),
          );
        return Response.json([
          { id: 102, user: { login: "alex" }, body: "New context" },
          ...sent.map((body) => ({ id: 105, user: { login: "example[bot]" }, body })),
        ]);
      },
    });
    const c = f.make(github);
    const h = c.handler(f.sender);
    const event: GitHubCommentObservation = {
      source: { id: "comments", provider: "github", auth: "poll" },
      actor: { bot: false, identity: { kind: "github", login: "alex", id: 42 } },
      target: { repo: "example/test", number: 1, kind: "issue" },
      command: { kind: "reply", tagged: true, text: "Why?" },
      deliveryId: "comments:104",
      externalId: "example/test#1",
      title: "Packing",
      fields: { command: "reply" },
      type: "github.issue_comment",
    };
    const w = f.work(event.deliveryId);
    w.source.type = event.type;
    w.body = "Why?";
    const turn = await h.prepare(event, w);
    if (!turn) throw Error("turn");
    expect(w.body).toContain("New context");
    await h.apply(turn, w);
    const publish = c.pollProvider("github");
    const duplicate = c.pollProvider("github");
    await writing.promise;
    const other = f.work("mentions:concurrent");
    const slack = await h.prepare(f.event, other);
    if (!slack) throw Error("turn");
    await h.apply(slack, other);
    await c.pollProvider("slack");
    expect(f.emitted).toHaveLength(1);
    release.resolve();
    await Promise.all([publish, duplicate]);
    expect(warnings).toHaveLength(1);
    now += 5000;
    await f.make(github).poll();
    expect(sent).toHaveLength(1);
  } finally {
    f.close();
  }
});

it("leaves prose to the configured read-only triage stage, including untagged follow-ups", async () => {
  const f = fixture({ triage: true });
  try {
    const h = f.make().handler(f.sender);
    for (const [i, title] of [
      "<@U100> Update me on the fix",
      "Could you fix that?",
      "Please make it work in French too",
      "What's the status?",
    ].entries()) {
      const w = { ...f.work(`mention:${i}`), workflow: "dev.issue-to-pr" };
      const t = await h.prepare(
        { ...f.event, title, fields: { ...f.event.fields, plain: i > 0 } },
        w,
      );
      if (!t) throw Error("missing");
      expect(t.messageTs).toBe(msg.ts);
      expect(w.workflow).toBe("dev.issue-to-pr");
      expect(w.body).toContain("Early fact");
      expect(w.body).toContain(title.replace("<@U100> ", ""));
      if (!i) await h.apply(t, w);
    }
    const v = f.current();
    Object.assign(v, { status: "running", current: { kind: "agent", stage: { id: "implement" } } });
    const w = f.work("query");
    await h.prepare(
      { ...f.event, title: "Update me please", fields: { ...f.event.fields, plain: true } },
      w,
    );
    expect(w.workflow).toBe("conversation.reply");
    expect(w.body).toContain("running, implement");
    expect(await h.prepare({ ...f.event, title: "approve" }, f.work("no-vote"))).toBe(false);
    expect(f.actions).toEqual([]);
  } finally {
    f.close();
  }
});
it("preserves opt-in boundaries and the explicit run shortcut", async () => {
  const f = fixture();
  try {
    const h = f.make().handler(f.sender);
    for (const [title, mode] of [
      ["Update me on this", "ask"],
      ["run fix the bug", "run"],
    ] as const) {
      const t = await h.prepare({ ...f.event, title: `<@U100> ${title}` }, f.work(title));
      if (!t) throw Error("turn");
      expect(t.mode).toBe(mode);
    }
  } finally {
    f.close();
  }
});
it("tracks the exact message across restart, updates the root status and clears on completion", async () => {
  const calls: string[] = [];
  const f = fixture({
    feedback: {
      reaction: async (m, name, on) => {
        calls.push(`${m.ts} ${on ? "+" : "-"}${name}`);
        return { ok: true, value: undefined };
      },
      threadStatus: async (_c, r, status) => {
        calls.push(`${r} ${status}`);
        return { ok: true, value: undefined };
      },
    },
  });
  try {
    const c = f.make(),
      h = c.handler(f.sender),
      w = f.work("m");
    const t = await h.prepare(f.event, w);
    if (!t) throw Error("turn");
    const s = {
      ...f.sender,
      submitWorkItem: async (work: WorkItemRequest) => {
        const r = await f.sender.submitWorkItem(work);
        Object.assign(f.current(), {
          status: "running",
          current: { kind: "agent", stage: { id: "triage" } },
        });
        return r;
      },
    };
    await c.handler(s).apply(t, w);
    await c.poll();
    expect(calls).toContain(`${msg.ts} +eyes`);
    expect(calls).toContain(`${root} is looking into your request`);
    const restarted = f.make();
    await restarted.poll();
    expect(calls).toHaveLength(2);
    Object.assign(f.current(), { status: "verifying", current: { kind: "gates" } });
    await restarted.poll();
    expect(calls).toContain(`${root} is checking the change`);
    Object.assign(f.current(), { status: "awaiting_approval", current: { kind: "approval" } });
    await restarted.poll();
    expect(calls).toContain(`${msg.ts} -eyes`);
    expect(calls).toContain(`${msg.ts} +raising_hand`);
    expect(calls).toContain(`${root} `);
    Object.assign(f.current(), { status: "succeeded", current: { kind: "none" } });
    await restarted.poll();
    await restarted.poll();
    expect(calls.slice(-2)).toEqual([`${msg.ts} -raising_hand`, `${msg.ts} +white_check_mark`]);
    expect(f.emitted).toHaveLength(2);
  } finally {
    f.close();
  }
});
it("retries cosmetic rate limits independently without double posting an answer", async () => {
  let clock = 1000,
    attempts = 0;
  const f = fixture({
    now: () => clock,
    warn: () => {},
    feedback: {
      reaction: async () =>
        ++attempts === 1
          ? { ok: false, error: "ratelimited", retryAfterMs: 10000 }
          : { ok: true, value: undefined },
    },
  });
  try {
    const c = f.make(),
      h = c.handler(f.sender),
      w = f.work("m"),
      t = await h.prepare(f.event, w);
    if (!t) throw Error("turn");
    await h.apply(t, w);
    await c.poll();
    clock += 5000;
    await c.poll();
    expect(attempts).toBe(1);
    clock += 5100;
    await f.make().poll();
    expect(attempts).toBe(2);
    expect(f.emitted).toHaveLength(1);
  } finally {
    f.close();
  }
});

it("removes the working indicator when a turn fails", async () => {
  const calls: string[] = [];
  const f = fixture({
    feedback: {
      reaction: async (_m, name, add) => {
        calls.push((add ? "+" : "-") + name);
        return { ok: true, value: undefined };
      },
      threadStatus: async (_c, _r, status) => {
        calls.push(status);
        return { ok: true, value: undefined };
      },
    },
  });
  try {
    const c = f.make(),
      w = f.work("failure");
    const h = c.handler({
      ...f.sender,
      submitWorkItem: async (work) => {
        const result = await f.sender.submitWorkItem(work);
        Object.assign(f.current(), { status: "running" });
        return result;
      },
    });
    const t = await h.prepare(f.event, w);
    if (!t) throw Error("turn");
    await h.apply(t, w);
    await c.poll();
    Object.assign(f.current(), { status: "failed" });
    await c.poll();
    for (const value of ["+eyes", "-eyes", "+x", ""]) expect(calls).toContain(value);
    expect(f.emitted).toHaveLength(1);
  } finally {
    f.close();
  }
});
