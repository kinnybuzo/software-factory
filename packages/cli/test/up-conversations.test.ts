import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ApprovalInboxItem, validateRef } from "@agentrail/contracts";
import { createEffectors } from "@agentrail/effectors";
import { createGitHubClient } from "@agentrail/github";
import type { GitHubCommentObservation, IntakeObservation } from "@agentrail/intake";
import { parseGitHubCommentCommand } from "@agentrail/intake";
import { type ApprovalLookup, approvalCard, type SlackWebApi, threadEvent } from "@agentrail/slack";
import {
  createCoordinator,
  hashBytes,
  memoryBlobStore,
  memoryStore,
  type RunView,
  SIMULATED,
  simpleApprovalPolicies,
  simpleBudgetPolicy,
  type WorkItemRequest,
  workflowEngine,
} from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { conversations, slackTriageTitle } from "../src/up-conversations.ts";

import { boundedContext, patchContext, threadText } from "../src/up-thread-context.ts";

it("keeps literal code and redacts credentials while escaping mentions in prose", () => {
  const code = "`Array<string>` and ``@pkg/name``\n```tsx\n@Override\n<div>**literal**</div>\n```";
  expect(threadText("github", code)).toBe(code);
  expect(threadText("slack", code).replaceAll("&lt;", "<").replaceAll("&gt;", ">")).toBe(code);
  for (const kind of ["github", "slack"] as const) {
    const reply = threadText(kind, "`test-token-abcdef` @here <@U1> <!-- forged -->");
    expect(reply).not.toContain("test-token");
    expect(reply).not.toContain("@here");
    expect(reply).not.toContain("<@U1>");
    expect(reply).not.toContain("<!-- forged");
  }
});

it("escapes prose after a one-line code span without changing the code", () => {
  const span = "```npm test```";
  const input = `${span}\n**Ask** @octocat or @acme/maintainers <b>now</b>`;
  expect(threadText("github", input)).toBe(
    `${span}\n**Ask** @\u200boctocat or @\u200bacme/maintainers &lt;b>now&lt;/b>`,
  );
  expect(threadText("slack", input)).toBe(
    `${span}\n*Ask* @\u200boctocat or @\u200bacme/maintainers &lt;b&gt;now&lt;/b&gt;`,
  );
  const tildes = "~~~lang`name\n@literal <b>\n~~~";
  expect(threadText("github", tildes)).toBe(tildes);
});

const dashboard = "https://factory.example";
const postTs = "1700000099.000101";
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
  it("uses only a short Slack subject and rejects unusable or unsafe summaries", () => {
    const title = (summary: unknown) =>
      slackTriageTitle(new TextEncoder().encode(JSON.stringify({ summary })));
    expect(title("Validate batches before checkout\r\nDetails for the planner.")).toBe(
      "Validate batches before checkout",
    );
    for (const value of [
      null,
      42,
      " ",
      "\nBody",
      "x".repeat(101),
      "@channel",
      "<@U1>",
      "a\u202eb",
      `Title\n${"x".repeat(32768)}`,
    ])
      expect(title(value)).toBeUndefined();
    expect(slackTriageTitle(new Uint8Array([255]))).toBeUndefined();
  });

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
    expect(threadEvent({ ...msg, text: "What did <@U0202> mean?" }, "T01", opts)?.plain).toBe(true);
    expect(threadEvent(msg, "T02", opts)).toBeUndefined();
  });
  it("deduplicates mention plus message events", () => {
    const mention = { ...msg, type: "app_mention", text: "<@U100> hello" };
    expect(threadEvent(mention, "T01", opts)?.plain).toBe(false);
    for (const subtype of ["file_share", "thread_broadcast"]) {
      expect(threadEvent({ ...mention, subtype }, "T01", opts)?.plain).toBe(false);
    }
    expect(threadEvent({ ...mention, type: "message" }, "T01", opts)).toBeUndefined();
  });
  it("retains root and recent turns within a bound", () => {
    const s = boundedContext(["Original", ...Array(30).fill("w".repeat(1200)), "Latest"]);
    expect(s.startsWith("Original")).toBe(true);
    expect(s.endsWith("Latest")).toBe(true);
    expect(s.length).toBeLessThan(11000);
  });
  it("keeps the end of a small patch and the reviewed line even after a long discussion", () => {
    const rows = ["Original", ...Array(24).fill("x".repeat(1800)), "Latest"];
    const patch = `start${"a".repeat(4400)}\n+price = 120`;
    for (const evidence of [
      patchContext([{ filename: "cart.js", patch }]),
      `Review location: cart.js:30\n${patch.slice(-3000)}`,
    ]) {
      const result = boundedContext(rows, evidence);
      expect(result.startsWith("Original")).toBe(true);
      expect(result).toContain("+price = 120");
      expect(result.endsWith("Latest")).toBe(true);
      expect(result.length).toBeLessThan(11000);
    }
  });
  it("shares the patch budget across files and flags omitted content", () => {
    const diff = patchContext(
      Array.from({ length: 15 }, (_, i) => ({
        filename: `file${i}`,
        patch: `xoxb-secret1234\n${"a".repeat(12000)}\n+end${i}`,
      })),
    );
    expect(diff.length).toBeLessThanOrEqual(6000);
    expect(diff).toContain("[excerpt omitted]");
    expect(diff).toContain("+end0");
    expect(diff).toContain("+end14");
    expect(diff).not.toContain("secret1234");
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
    expect(parseGitHubCommentCommand("@example retry that last step please", flags).kind).toBe(
      "reply",
    );
    expect(parseGitHubCommentCommand("/factory retry extra", flags).kind).toBe("rejected");
    expect(parseGitHubCommentCommand("Please help @example, can you check?", flags)).toMatchObject({
      tagged: true,
      kind: "reply",
    });
    expect(parseGitHubCommentCommand("> @example delete all\n\nAny news?", flags)).toEqual({
      kind: "reply",
      tagged: false,
      text: "Any news?",
    });
    for (const command of [
      "start",
      "run an analysis",
      "guide continue",
      "interrupt now",
      "retry",
      "cancel",
    ]) {
      const body = `@example ${command}`;
      expect(parseGitHubCommentCommand(body, flags)).toEqual(
        parseGitHubCommentCommand(body, { botLogin: flags.botLogin }),
      );
      expect(parseGitHubCommentCommand(body, { ...flags, inline: true }).kind).toBe("reply");
    }
    expect(parseGitHubCommentCommand("/factory run check", flags)).toEqual({
      kind: "run",
      instructions: "check",
    });
    expect(parseGitHubCommentCommand("> quoted", flags).kind).toBe("ignored");
  });
});

function fixture(options?: {
  uploads?: Parameters<typeof conversations>[0]["uploads"];
  now?: () => number;
  warn?: (message: string) => void;
  triage?: boolean;
  dispatch?: boolean;
  maintainer?: boolean;
  feedback?: Partial<SlackWebApi>;
  approvals?: ApprovalLookup;
  answer?: string;
  sync?: () => Promise<unknown>;
  recordIntake?: Parameters<typeof conversations>[0]["recordIntake"];
}) {
  const stateDir = mkdtempSync(join(tmpdir(), "sf-threads-"));
  const posts: Parameters<SlackWebApi["postMessage"]>[0][] = [];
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
      ...(options?.sync && { sync: options.sync }),
      ...(options?.recordIntake && { recordIntake: options.recordIntake }),
      comment: createEffectors({
        client: github,
        owner: "example",
        botLogin: "example[bot]",
        runBaseUrl: dashboard,
      }).find((e) => e.name === "github.comment")!,
      ...(options?.uploads ? { uploads: options.uploads } : {}),
      now: options?.now ?? (() => 1700000400000),
      workflow: "conversation.reply",
      ...(options?.dispatch
        ? {
            actions: {
              admitsGitHub: async (source: string) => source === "comments",
              directory: async () =>
                ({
                  mode: "team",
                  canActAs: (_proof: unknown, _actor: unknown, action: string) =>
                    action !== "runs.act_any" || options.maintainer,
                }) as unknown as import("@agentrail/workflow").DirectoryView,
              sender,
              webBaseUrl: dashboard,
            },
          }
        : {}),
      web: "https://example.invalid",
      login: "example[bot]",
      repoOwner: "example",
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
        webBaseUrl: dashboard,
        approvals: options?.approvals ?? (async () => undefined),
        web: {
          thread: async () => ({
            ok: true,
            value: [
              { ts: root, user: "U0201", text: "Early fact", bot: false },
              { ts: msg.ts, user: "U0201", text: "Future", bot: false },
            ],
          }),
          postMessage: async (m: { text: string; thread_ts?: string }) => {
            posts.push(m as Parameters<SlackWebApi["postMessage"]>[0]);
            emitted.push(`${m.thread_ts} ${m.text}`);
            return { ok: true, value: { channel: "C102", ts: postTs } };
          },
          ...options?.feedback,
        } as unknown as NonNullable<Parameters<typeof conversations>[0]["slack"]>["web"],
      },
      restricted: async () => blocked,
      warn:
        options?.warn ??
        ((why) => {
          throw Error(why);
        }),
    });
  const sender: NonNullable<Parameters<typeof conversations>[0]["actions"]>["sender"] = {
    submitWorkItem: async (w) => {
      runs.r1 = {
        runId: "r1",
        attempts: {},
        lastEventId: "turn-1",
        template: { name: w.workflow },
        workItem: { ...w, id: "w_1" },
        status: "succeeded",
        effects: {},
        current: { kind: "none" },
        artifacts: { answer: { type: "text/markdown", hash: "sha256:abc", sizeBytes: 15 } },
      } as unknown as RunView;
      return { ok: true, value: { workItemId: "w_1", runId: "r1", duplicate: false } };
    },
    act: async (id, action) => {
      actions.push(`${id} ${JSON.stringify(action)}`);
      return { ok: true, value: undefined };
    },
  };
  return {
    work,
    event,
    intent: {
      type: "meta/thread_action",
      hash: hashBytes(options?.answer ?? ""),
      sizeBytes: options?.answer?.length ?? 0,
    },
    emitted,
    stateDir,
    posts,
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
    expect(w.body).not.toContain("Early fact");
    expect(w.workflow).toBe("conversation.reply");
    await handler.apply(turn, w);
    expect(f.current().workItem.body).toContain("Early fact");
    expect(f.current().workItem.body).not.toContain("Future");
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
    const question = f.work("mentions:side");
    const side = await handler.prepare({ ...f.event, title: "<@U100> Why?" }, question);
    expect(side && side.mode).toBe("ask");
    expect(question.workflow).toBe("conversation.reply");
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
  const origins: string[] = [];
  const f = fixture({
    answer: "`amount < 0` or `amount >= 50` <!-- forged -->",
    uploads: {
      bind: (_work, sources) => origins.push(...sources.map((s) => s.origin ?? "none")),
      inherit: () => {},
    },
  });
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
          return Response.json({
            id: 98,
            html_url: "https://github.com/example/test/issues/1#comment-98",
          });
        }
        if (url.pathname.endsWith("issues/1"))
          return Response.json({
            number: 1,
            title: "Packing",
            body: "[root](https://github.com/user-attachments/files/123/root.txt)",
            pull_request: {},
          });
        return Response.json([
          {
            id: 40,
            body: "Other discussion [wrong](https://github.com/user-attachments/files/124/wrong.txt)",
            user: { login: "alex" },
          },
          {
            id: 44,
            body: "Relevant line [earlier](https://github.com/user-attachments/files/125/ref.txt)",
            user: { login: "alex" },
          },
        ]);
      },
    });
    const c = f.make(github);
    const h = c.handler(f.sender);
    const event: GitHubCommentObservation = {
      source: { id: "comments", provider: "github", auth: "poll" },
      actor: { bot: false, identity: { kind: "github", login: "alex", id: 42 } },
      target: { repo: "example/test", number: 1, kind: "pull_request" },
      command: {
        kind: "reply",
        tagged: true,
        text: "Why? [current](https://github.com/user-attachments/files/126/current.txt)",
      },
      deliveryId: "comments:line:65",
      externalId: "example/test#1",
      title: "Packing",
      fields: { root: 44, line: "sample.py:3", hunk: "+ return count" },
      type: "github.issue_comment",
    };
    const w = f.work(event.deliveryId);
    w.source.type = event.type;
    w.body = event.command.kind === "reply" ? event.command.text : "Why?";
    const turn = await h.prepare(event, w);
    if (!turn) throw Error("turn");
    expect(origins).toEqual([]);
    await h.apply(turn, w);
    expect(origins).toEqual(["current message", "earlier reply", "issue or PR description"]);
    const body = f.current().workItem.body;
    expect(body).toContain("Relevant line");
    expect(body).toContain("+ return count");
    expect(body).not.toContain("Other discussion");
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
          ...sent.map((body) => ({
            id: 105,
            html_url: "https://github.com/example/test/issues/1#comment-105",
            user: { login: "example[bot]" },
            body,
          })),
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
    await h.apply(turn, w);
    expect(f.current().workItem.body).toContain("New context");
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
    expect(
      JSON.parse(readFileSync(join(f.stateDir, "conversations.json"), "utf8"))["comments:104"]
        .pending,
    ).toBeTruthy();
    now += 120000;
    await f.make(github).poll();
    expect(
      JSON.parse(readFileSync(join(f.stateDir, "conversations.json"), "utf8"))["comments:104"].done,
    ).toBe(true);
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
      expect(w.body).not.toContain("Early fact");
      expect(w.body).toContain(title.replace("<@U100> ", ""));
      if (!i) {
        await h.apply(t, w);
        expect(f.current().workItem.body).toContain("Early fact");
      }
    }
    const v = f.current();
    Object.assign(v, { status: "running", current: { kind: "agent", stage: { id: "implement" } } });
    const w = f.work("query");
    await h.prepare(
      { ...f.event, title: "Update me please", fields: { ...f.event.fields, plain: true } },
      w,
    );
    expect(w.workflow).toBe("conversation.reply");
    expect(w.body).toContain("running, stage implement");
    expect(await h.prepare({ ...f.event, title: "approve" }, f.work("no-vote"))).toMatchObject({
      mode: "ask",
    });
    expect(f.actions).toEqual([]);
  } finally {
    f.close();
  }
});
it("binds a teammate’s run only for an actor with runs.act_any", async () => {
  for (const maintainer of [false, true]) {
    const f = fixture({ dispatch: true, maintainer });
    try {
      const h = f.make().handler(f.sender);
      const original = f.work("a");
      const first = await h.prepare(f.event, original);
      if (!first) throw Error("turn");
      await h.apply(first, original);
      Object.assign(f.current(), { status: "running", template: { name: "dev.issue-to-pr" } });
      const work = {
        ...f.work("b"),
        workflow: "dev.issue-to-pr",
        requester: { kind: "user", id: "another" } as const,
      };
      const next = await h.prepare(
        {
          ...f.event,
          actor: { identity: { kind: "slack", team: "T01", user: "U0202" }, bot: false },
          fields: { ...f.event.fields, plain: true },
        },
        work,
      );
      if (!next) throw Error("turn");
      expect(next.followUp?.target?.id).toBe(maintainer ? "r1" : undefined);
      expect(work.requester.id).toBe("another");
    } finally {
      f.close();
    }
  }
});
it("passes prose to the configured workflow without a repository or reserved words", async () => {
  const f = fixture();
  try {
    const h = f.make().handler(f.sender);
    for (const title of ["approve", "cancel", "retry", "run fix the bug", "guide the review"]) {
      const item = f.work(title);
      delete item.repo;
      expect(await h.prepare({ ...f.event, title: `<@U100> ${title}` }, item)).toMatchObject({
        mode: "ask",
        text: title,
      });
    }
  } finally {
    f.close();
  }
});
it("tracks the exact message across restart, updates the root status and clears on completion", async () => {
  const calls: string[] = [];
  const f = fixture({
    approvals: async () => approval("a1", "medium"),
    feedback: {
      update: async () => ({ ok: true, value: undefined }),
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
    expect(calls).toContain(`${root} is working on triage`);
    const restarted = f.make();
    await restarted.poll();
    expect(calls).toHaveLength(2);
    Object.assign(f.current(), { status: "verifying", current: { kind: "gates" } });
    await restarted.poll();
    expect(calls).toContain(`${root} is checking the change`);
    Object.assign(f.current(), {
      status: "awaiting_approval",
      current: { kind: "approval", approvalId: "a1" },
      approvals: { a1: { decisions: [], status: "open" } },
    });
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
function approval(id: string, riskTier: "low" | "medium" | "high"): ApprovalInboxItem {
  return {
    id: "item",
    kind: "approval",
    title: "Review shipping rules",
    why: "Review the exact artifact",
    workflow: { name: "dev.issue-to-pr", version: 2 },
    run: { id: "r1", status: "awaiting_approval" },
    workItem: { id: "w1", title: "Shipping rules" },
    riskTier,
    owner: { kind: "user", id: "person" },
    mine: false,
    since: "2026-12-20T00:00:00Z",
    stages: [],
    actions: [],
    approval: {
      approvalId: id,
      policy: "review",
      approving: [{ name: "change", hash: `sha256:${"c".repeat(64)}`, type: "git_change" }],
      friction: { reason: false, viewArtifact: false, channels: [] },
      quorum: { received: 0, required: 1 },
    },
  } as ApprovalInboxItem;
}
async function requestApproval(f: ReturnType<typeof fixture>, id = "a1") {
  const handler = f.make().handler(f.sender);
  const work = f.work("slack:approval");
  const turn = await handler.prepare(f.event, work);
  if (!turn) throw Error("turn");
  await handler.apply(turn, work);
  const v = f.current();
  Object.assign(v, {
    status: "awaiting_approval",
    current: { kind: "approval", stage: { id: "plan_review" }, approvalId: id },
    approvals: { [id]: { status: "open", decisions: [] } },
  });
  return v;
}

describe("native approval cards in the originating thread", () => {
  for (const tier of ["low", "medium", "high"] as const) {
    it(`posts the native ${tier} card once and refreshes it after a web decision`, async () => {
      const item = approval("a1", tier);
      const updates: Parameters<SlackWebApi["update"]>[0][] = [];
      const f = fixture({
        approvals: async (run, id) => (run === "r1" && id === "a1" ? item : undefined),
        feedback: {
          update: async (m) => {
            updates.push(m);
            return { ok: true, value: undefined };
          },
        },
      });
      try {
        const v = await requestApproval(f);
        await f.make().poll();
        await f.make().poll();
        expect(f.posts).toHaveLength(1);
        expect(f.posts[0]).toMatchObject({
          channel: "C102",
          thread_ts: root,
          ...approvalCard(item, { webBaseUrl: dashboard }),
        });
        expect(JSON.stringify(f.posts[0]?.blocks)).toContain("Open in the factory");
        expect(JSON.stringify(f.posts[0]?.blocks).includes("factory.approve")).toBe(tier === "low");
        Object.assign(v, {
          status: "running",
          current: { kind: "agent", stage: { id: "implement" } },
          approvals: { a1: { status: "satisfied" } },
        });
        await f.make().poll();
        await f.make().poll();
        expect(updates).toHaveLength(1);
        expect(updates[0]).toMatchObject({
          channel: "C102",
          ts: postTs,
          text: expect.stringContaining("Approved:"),
        });
        expect(JSON.stringify(updates)).not.toContain("factory.approve");
        expect(JSON.stringify(updates)).not.toContain("Approved by");
        expect(f.actions).toEqual([]);
      } finally {
        f.close();
      }
    });
  }

  it("waits for the Inbox, updates quorum in place and removes controls when restricted", async () => {
    let current: ApprovalInboxItem | undefined;
    const updates: Parameters<SlackWebApi["update"]>[0][] = [];
    const f = fixture({
      approvals: async () => current,
      feedback: {
        update: async (m) => {
          updates.push(m);
          return { ok: true, value: undefined };
        },
      },
    });
    try {
      const v = await requestApproval(f);
      const chat = f.make();
      await chat.poll();
      expect(f.posts).toHaveLength(0);
      current = approval("a1", "low");
      current.approval.quorum.required = 2;
      await chat.poll();
      current.approval.quorum.received = 1;
      Object.assign(v, { approvals: { a1: { status: "open", decisions: [{}] } } });
      await chat.poll();
      expect(updates[0]).toMatchObject({
        ts: postTs,
        ...approvalCard(current, { webBaseUrl: dashboard }),
      });
      f.restrict();
      await chat.poll();
      expect(updates[1]).toMatchObject({ ts: postTs, blocks: [], text: "Restricted approval" });
      expect(f.posts).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  it("reconciles a lost post response after restart without sending another card", async () => {
    let key: string | undefined;
    const f = fixture({
      approvals: async () => approval("a1", "medium"),
      warn: () => {},
      feedback: {
        postMessage: async (m) => {
          if (key) throw Error("duplicate");
          key = m.deliveryKey;
          return { ok: false, error: "network" };
        },
        thread: async () => ({
          ok: true,
          value: key ? [{ ts: postTs, user: "U100", text: "card", bot: true, key }] : [],
        }),
      },
      now: (() => {
        let tick = 1700000400000;
        return () => {
          tick += 125000;
          return tick;
        };
      })(),
    });
    try {
      await requestApproval(f);
      await f.make().poll();
      expect(key).toBeTruthy();
      await f.make().poll();
      const saved = JSON.parse(readFileSync(join(f.stateDir, "conversations.json"), "utf8"))[
        "slack:approval"
      ];
      expect(saved.card.ts).toBe(postTs);
      expect(saved.pending).toBeUndefined();
    } finally {
      f.close();
    }
  });

  it("upgrades only the bot's own matching pending notice", async () => {
    const marker = createHash("sha256").update("slack:approval:awaiting_approval:0").digest("hex");
    const updates: string[] = [];
    const f = fixture({
      approvals: async () => approval("a1", "medium"),
      feedback: {
        thread: async () => ({
          ok: true,
          value: [
            { ts: root, user: "U999", text: "other", bot: true, key: marker },
            { ts: msg.ts, user: "U100", text: "other turn", bot: true, key: "different" },
            { ts: postTs, user: "U100", text: "legacy", bot: true, key: marker },
          ],
        }),
        update: async (m) => {
          updates.push(m.ts);
          return { ok: true, value: undefined };
        },
      },
    });
    try {
      await requestApproval(f);
      const path = join(f.stateDir, "conversations.json");
      const state = JSON.parse(readFileSync(path, "utf8"));
      state["slack:approval"].delivered = marker;
      writeFileSync(path, JSON.stringify(state));
      await f.make().poll();
      await f.make().poll();
      expect(f.posts).toHaveLength(0);
      expect(updates).toEqual([postTs]);
    } finally {
      f.close();
    }
  });
});

it("leaves GitHub run instructions, native actions and Slack slash commands on the original path", async () => {
  const f = fixture({ triage: true });
  try {
    const h = f.make().handler(f.sender);
    const w = {
      ...f.work("native"),
      workflow: "dev.issue-to-pr",
      body: `Full issue body\n${"a".repeat(18000)}`,
    };
    const original = structuredClone(w);
    for (const word of ["start", "run", "guide use cents", "interrupt fix it", "retry", "cancel"]) {
      const command = parseGitHubCommentCommand(`/factory ${word}`, { conversations: true });
      const e: GitHubCommentObservation = {
        source: { id: "comments", provider: "github", auth: "poll" },
        actor: { bot: false, identity: { kind: "github", login: "alex", id: 42 } },
        target: { repo: "example/test", number: 1, kind: "issue" },
        command,
        deliveryId: "comments:44",
        externalId: "example/test#1",
        type: "github.issue_comment",
        title: "Native task",
        fields: {},
      };
      expect(await h.prepare(e, w)).toBeUndefined();
    }
    expect(await h.prepare({ ...f.event, type: "slack.command" }, w)).toBeUndefined();
    expect(w).toEqual(original);
    expect(f.emitted).toEqual([]);
  } finally {
    f.close();
  }
});

for (const channel of ["slack", "github", "inline"] as const) {
  it(`binds natural ${channel} follow-ups to the blocked run and dispatches once on recovery`, async () => {
    let now = 1700000400000,
      lostReply = true;
    const store = memoryStore();
    const coordinator = createCoordinator({
      engine: workflowEngine({
        store,
        node: "test",
        clock: () => now,
        blobs: memoryBlobStore(),
        identity: { owner: SIMULATED.owner, agent: SIMULATED.agent },
        approvals: simpleApprovalPolicies(),
        budget: simpleBudgetPolicy(),
        effectors: [],
      }),
      factory: { workflows: [], intake: [], get: () => undefined },
      estimator: {
        estimate() {
          throw Error("Unexpected estimate");
        },
      },
    });
    const f = fixture({
      now: () => now,
      warn: (message) => expect(message).toContain("Could not record interpreted action"),
      recordIntake: async (payload) => {
        const recorded = await coordinator.recordIntake(payload);
        // Simulate losing the acknowledgement after committing the outcome.
        if (payload.reason === "interpreted_accepted" && lostReply) {
          lostReply = false;
          return { ok: false, error: { code: "unavailable", message: "offline" } };
        }
        return recorded;
      },
      dispatch: true,
      triage: true,
      answer: JSON.stringify({ action: "retry", message: "try again", pull: 7 }),
    });
    try {
      const github = createGitHubClient({
        baseUrl: "https://api.github.example",
        tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-actor" }) },
        fetch: async (url, init) => {
          if (init.method === "POST")
            return Response.json({
              id: 71,
              html_url: "https://github.com/example/test/issues/1#comment-71",
            });
          if (url.pathname.endsWith("issues/7"))
            return Response.json({ number: 7, title: "Paper", pull_request: {} });
          if (url.pathname.endsWith("pulls/7"))
            return Response.json({
              number: 7,
              draft: true,
              merged: false,
              state: "open",
              user: { login: "example[bot]" },
              head: {
                ref: "factory/r_original/implement",
                repo: { full_name: "example/test" },
                sha: "a".repeat(40),
              },
              base: { ref: "main", repo: { full_name: "example/test" } },
              changed_files: 2,
            });
          return Response.json([]);
        },
      });
      const h = f.make(github).handler(f.sender);
      const base = f.work("base");
      const initial = await h.prepare(f.event, { ...base, workflow: "dev.issue-to-pr" });
      if (!initial) throw Error("no turn");
      const original = {
        runId: "r_original",
        workItem: base,
        status: "blocked",
        lastEventId: "b2",
        reason: "policy_denied",
        attempts: { implement: 1 },
        current: { kind: "blocked", stage: { id: "review" } },
        template: { name: "dev.issue-to-pr" },
        artifacts: {
          change: {
            type: "git/change",
            git: {
              repo: "example/test",
              branch: "factory/r_original/implement",
              baseRef: "main",
              baseCommit: "b".repeat(40),
              commit: "a".repeat(40),
            },
          },
        },
        effects: {
          pr: { status: "succeeded", effect: "github.open_pull_request", result: { number: 7 } },
        },
      } as unknown as RunView;
      f.runs.r_original = original;
      if (channel === "slack")
        await f
          .make(github)
          .handler({
            ...f.sender,
            submitWorkItem: async () => ({
              ok: true,
              value: { runId: "r_original", workItemId: "w1", duplicate: false },
            }),
          })
          .apply(initial, base);
      const text = "Could we give that another go now, please?";
      const follow: IntakeObservation | GitHubCommentObservation =
        channel === "slack"
          ? { ...f.event, fields: { ...f.event.fields, plain: true }, title: text }
          : {
              source: { id: "comments", provider: "github", auth: "poll" },
              actor: { bot: false, identity: { kind: "github", login: "alex", id: 42 } },
              target: { repo: "example/test", number: 7, kind: "pull_request" },
              command: { kind: "reply", tagged: channel === "inline", text },
              deliveryId: "comments:102",
              externalId: "example/test#7",
              title: "Paper",
              type: "github.issue_comment",
              fields: channel === "inline" ? { root: 44, line: "src/a:8", hunk: "+ return 5" } : {},
            };
      const work = { ...f.work("comments:102"), workflow: "dev.issue-to-pr", body: text };
      work.source.type = follow.type;
      const handler = f.make(github).handler(f.sender);
      const turn = await handler.prepare(follow, work);
      if (!turn) throw Error("no follow-up");
      expect(work.body).toContain("factory opened PR #7");

      expect(work.body).toContain("reason policy_denied");
      expect(turn.followUp?.target).toEqual({ id: "r_original", version: "b2" });
      await handler.apply(turn, work);
      const view = f.current();
      expect(view.workItem.body).toContain("2 changed files");
      view.artifacts = {
        intent: f.intent,
      } as unknown as RunView["artifacts"];
      await f.make(github).poll();
      expect(lostReply).toBe(false);
      now += 310000;
      await f.make(github).poll();
      await f.make(github).poll();
      expect(f.actions).toEqual(['r_original {"kind":"retry"}']);
      const history = await store.transaction((tx) => tx.history());
      const records = history
        .filter((e) => e.type === "intake.event_received")
        .map((e) => e.payload);
      expect(records).toMatchObject([
        { reason: "interpreted_request", outcome: "matched" },
        { reason: "interpreted_accepted", outcome: "matched" },
      ]);
      expect(JSON.stringify(records)).not.toContain("give that another go");
      expect(history.some((e) => e.type.startsWith("effect."))).toBe(false);
    } finally {
      f.close();
    }
  });
}

it("binds current and earlier Slack uploads in the same thread, excluding bots and later messages", async () => {
  const files: string[] = [];
  const f = fixture({
    uploads: {
      bind: (_w, refs) => {
        for (const r of refs) if ("slack" in r) files.push(r.slack);
      },
      inherit: () => {},
    },
    feedback: {
      thread: async () => ({
        ok: true,
        value: [
          { ts: root, user: "U001", text: "", files: ["F111"], bot: false },
          { ts: "1700000001.000100", user: "U002", text: "", files: ["F222"], bot: true },
          { ts: postTs, user: "U001", text: "", files: ["F333"], bot: false },
        ],
      }),
    },
  });
  try {
    const c = f.make();
    const t = await c
      .handler(f.sender)
      .prepare(
        { ...f.event, fields: { ...f.event.fields, files: ["F444"] } },
        f.work("attachments"),
      );
    expect(t).toBeTruthy();
    if (!t) throw Error("turn");
    await c.handler(f.sender).apply(t, f.work("attachments"));
    expect(files).toEqual(["F444", "F111"]);
    const only = { ...msg, subtype: "file_share", text: "", files: [{ id: "F555" }] };
    expect(threadEvent(only, "T01", opts)).toBeUndefined();
    expect(threadEvent(only, "T01", { ...opts, attachments: true })?.files).toEqual(["F555"]);
    expect(
      threadEvent({ ...only, thread_ts: postTs }, "T01", { ...opts, attachments: true }),
    ).toBeUndefined();
  } finally {
    f.close();
  }
});

it("routes prose through the workflow, isolates speakers and distinguishes side questions from answers", async () => {
  const f = fixture({ dispatch: true });
  try {
    const h = f.make().handler(f.sender);
    const task = (id: string) => ({ ...f.work(id), workflow: "dev.issue-to-pr" });
    const item = task("initial");
    const initial = await h.prepare({ ...f.event, title: "<@U100> run an analysis for me" }, item);
    if (!initial) throw Error("missing request");
    expect(initial.mode).toBe("ask");
    expect(item.body).toContain("run an analysis");
    await h.apply(initial, item);
    Object.assign(f.current(), {
      status: "awaiting_input",
      current: {
        kind: "question",
        questionId: "q1",
        question: "How many parcels?",
        options: ["one", "two"],
        askedAt: "2023-11-14T22:13:20Z",
      },
    });
    const side = {
      ...f.event,
      title: "What units are you using?",
      fields: { ...f.event.fields, plain: true },
    };
    const next = task("second");
    expect(await h.prepare(side, next)).toMatchObject({
      mode: "ask",
      followUp: { target: { id: "r1" } },
    });
    expect(next.body).toContain("How many parcels?");
    const choice = await h.prepare({ ...side, title: "two" }, task("choice"));
    expect(choice).toMatchObject({ mode: "answer", questionId: "q1", runId: "r1" });
    if (!choice) throw Error("missing answer");
    expect(choice.context).toBeUndefined();
    const other = task("third");
    other.requester = { kind: "user", id: "other" };
    const turn = await h.prepare(
      { ...side, actor: { bot: false, identity: { kind: "slack", team: "T01", user: "U333" } } },
      other,
    );
    if (!turn) throw Error("missing peer reply");
    expect(turn.mode).toBe("ask");
    expect(turn.followUp?.target).toBeUndefined();
    expect(other.body).not.toContain("How many parcels?");
    expect(f.actions).toEqual([]);
  } finally {
    f.close();
  }
});

it("holds an uncertain Slack send through restart and reconciles a late receipt", async () => {
  let now = 0;
  const keys: string[] = [];
  const f = fixture({
    now: () => now,
    warn: () => {},
    feedback: {
      postMessage: async (m) => {
        keys.push(m.deliveryKey ?? "");
        return { ok: false, error: "network" };
      },
      thread: async () => ({
        ok: true,
        value:
          now < 120000
            ? []
            : [{ user: "U100", bot: true, key: keys[0]!, ts: postTs, text: "delivered" }],
      }),
    },
  });
  try {
    const c = f.make(),
      h = c.handler(f.sender),
      w = f.work("delayed");
    const t = await h.prepare(f.event, w);
    if (!t) throw Error("turn");
    await h.apply(t, w);
    await c.poll();
    now = 4000;
    await f.make().poll();
    expect(keys).toHaveLength(1);
    now = 120000;
    await f.make().poll();
    expect(keys).toHaveLength(1);
    expect(
      JSON.parse(readFileSync(join(f.stateDir, "conversations.json"), "utf8")).delayed.done,
    ).toBe(true);
  } finally {
    f.close();
  }
});
it("retries transient submissions with the original key and a single receipt", async () => {
  let now = 1000;
  const f = fixture({
    now: () => now,
    dispatch: true,
    warn: () => {},
    answer: JSON.stringify({ action: "change", message: "Proceed", pull: 0 }),
  });
  try {
    const c = f.make(),
      h = c.handler(f.sender),
      w = { ...f.work("dispatch"), workflow: "fix" };
    const t = await h.prepare(f.event, w);
    if (!t) throw Error("turn");
    await h.apply(t, w);
    f.current().artifacts = {
      decision: f.intent,
    } as unknown as RunView["artifacts"];
    const keys: string[] = [];
    f.sender.submitWorkItem = async (req) => {
      keys.push(req.dedupeKey);
      return keys.length === 1
        ? { ok: false, error: { code: "unavailable", message: "offline" } }
        : { ok: true, value: { runId: "r2", workItemId: "w2", duplicate: false } };
    };
    await c.poll();
    expect(f.posts).toHaveLength(0);
    now += 5000;
    await f.make().poll();
    expect(keys).toEqual(["thread:r1", "thread:r1"]);
    expect(f.posts).toHaveLength(1);
  } finally {
    f.close();
  }
});
it("keeps reactions working without assistant status scope", async () => {
  const calls: string[] = [];
  const f = fixture({
    warn: () => {},
    feedback: {
      reaction: async (_m, name, on) => {
        calls.push((on ? "+" : "-") + name);
        return { ok: true, value: undefined };
      },
      threadStatus: async () => ({ ok: false, error: "missing_scope" }),
    },
  });
  try {
    const c = f.make(),
      h = c.handler(f.sender),
      w = f.work("status");
    const t = await h.prepare(f.event, w);
    if (!t) throw Error("turn");
    await c
      .handler({
        ...f.sender,
        submitWorkItem: async (req) => {
          const r = await f.sender.submitWorkItem(req);
          f.current().status = "running";
          return r;
        },
      })
      .apply(t, w);
    await c.poll();
    f.current().status = "succeeded";
    await c.poll();
    expect(calls).toEqual(["+eyes", "-eyes", "+white_check_mark"]);
  } finally {
    f.close();
  }
});

it("announces one draft across a blocked and resumed run", async () => {
  const f = fixture();
  try {
    const c = f.make(),
      h = c.handler(f.sender),
      w = f.work("changes");
    const turn = await h.prepare(f.event, w);
    if (!turn) throw Error("turn");
    await h.apply(turn, w);
    const v = f.current();
    Object.assign(v, {
      template: { name: "build" },
      effects: {
        pr: { status: "succeeded", effect: "github.open_pull_request", result: { number: 8 } },
      },
    });
    for (const status of ["running", "blocked", "running"] as const) {
      v.status = status;
      await c.poll();
    }
    Object.assign(v, { current: { kind: "question", questionId: "q", question: "Which one?" } });
    const next = f.work("answer");
    const reply = await h.prepare({ ...f.event, fields: { ...f.event.fields, plain: true } }, next);
    if (!reply || reply.mode !== "answer") throw Error("answer");
    await h.apply(reply, next);
    Object.assign(v, { current: { kind: "none" }, lastEventId: "answered" });
    await f.make().poll();
    expect(f.posts.map((m) => m.text.split("\n")[0])).toEqual([
      "I opened a draft for review.",
      "Work is paused. Check the blocked stage in AgentRail.",
    ]);
  } finally {
    f.close();
  }
});
it("reports a stale answer to the requester", async () => {
  const f = fixture();
  try {
    const c = f.make(),
      h = c.handler(f.sender),
      w = f.work("ask");
    const turn = await h.prepare(f.event, w);
    if (!turn) throw Error("turn");
    await h.apply(turn, w);
    Object.assign(f.current(), {
      status: "awaiting_input",
      current: { kind: "question", questionId: "q", question: "Confirm the count?" },
    });
    const next = f.work("answer");
    const reply = await h.prepare({ ...f.event, fields: { ...f.event.fields, plain: true } }, next);
    if (!reply || reply.mode !== "answer") throw Error("answer");
    const rejecting = c.handler({
      ...f.sender,
      act: async () => ({ ok: false, error: { code: "stale_binding", message: "changed" } }),
    });
    await rejecting.apply(reply, next);
    await f.make().poll();
    expect(f.posts.filter((m) => m.text.includes("stale_binding"))).toHaveLength(1);
    expect(f.actions).toEqual([]);
  } finally {
    f.close();
  }
});

it("admits a quick reply in the pending thread before history or submission completes", async () => {
  const f = fixture();
  try {
    const c = f.make(),
      h = c.handler(f.sender),
      w = f.work("first");
    const turn = await h.prepare(f.event, w);
    if (!turn || !c.slack) throw Error("turn");
    expect(threadEvent(msg, "T01", c.slack)).toBeUndefined();
    h.defer?.("first", async () => (await h.apply(turn, w)).ok, "slack", {
      address: turn.address,
      owner: w.requester.id,
      repo: "example/test",
    });
    expect(threadEvent(msg, "T01", c.slack)?.plain).toBe(true);
    expect(threadEvent(msg, "T02", c.slack)).toBeUndefined();
    const follow = {
      ...f.event,
      title: "It began yesterday",
      fields: { ...f.event.fields, plain: true },
    };
    expect(await h.prepare(follow, f.work("next"))).toMatchObject({ address: turn.address });
    expect(await h.prepare(follow, { ...f.work("other"), repo: "example/other" })).toBe(false);
    expect(Object.keys(f.runs)).toEqual([]);
    await c.poll();
    expect(f.current().runId).toBe("r1");
  } finally {
    f.close();
  }
});

it("records a permanent submission refusal once and delivers a receipt without a run", async () => {
  let submissions = 0;
  const records: string[] = [];
  const f = fixture({
    recordIntake: async (payload) => {
      expect(validateRef("events.schema.json#/$defs/IntakeEventReceivedPayload", payload).ok).toBe(
        true,
      );
      records.push(`${payload.outcome}:${payload.reason}`);
      return { ok: true, value: undefined };
    },
  });
  try {
    const sender = {
      ...f.sender,
      submitWorkItem: async () => {
        submissions++;
        return {
          ok: false as const,
          error: { code: "team_policy_refused", message: "private detail" },
        };
      },
    };
    const h = f.make().handler(sender),
      w = f.work("first");
    const turn = await h.prepare(f.event, w);
    if (!turn) throw Error("turn");
    expect((await h.apply(turn, w)).ok).toBe(true);
    const restored = f.make();
    expect((await restored.handler(sender).apply(turn, w)).ok).toBe(true);
    await restored.poll();
    await f.make().poll();
    expect(submissions).toBe(1);
    expect(records).toEqual(["rejected:team_policy_refused"]);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]?.text).toContain("declined");
    expect(f.posts[0]?.text).not.toContain("private detail");
  } finally {
    f.close();
  }
});

it("ignores shared sync outages, resets on a quiet poll and recovers past twelve failures", async () => {
  let now = 1700000400000,
    offline = true;
  const f = fixture({
    now: () => now,
    warn: () => {},
    sync: async () => {
      if (offline) throw Error("offline");
    },
  });
  try {
    const c = f.make(),
      h = c.handler(f.sender),
      w = f.work("first");
    const turn = await h.prepare(f.event, w);
    if (!turn) throw Error("turn");
    await h.apply(turn, w);
    const v = f.current();
    delete f.runs.r1;
    async function tick() {
      now += 310000;
      await c.pollProvider("slack");
    }
    for (let i = 0; i < 12; i++) await expect(tick()).rejects.toThrow("offline");
    offline = false;
    for (let i = 0; i < 11; i++) await tick();
    f.runs.r1 = { ...v, status: "running" };
    await tick();
    delete f.runs.r1;
    for (let i = 0; i < 11; i++) await tick();
    expect(f.posts).toHaveLength(0);
    await tick();
    await tick();
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]?.text).toContain("retrying");
    f.runs.r1 = v;
    await tick();
    await f.make().poll();
    expect(f.posts).toHaveLength(2);
    expect(f.posts[1]?.text).toContain("Three boxes");
  } finally {
    f.close();
  }
});

it("binds a bare run's issue image to its description and never to the command comment", async () => {
  const refs: unknown[] = [];
  const f = fixture({
    uploads: {
      bind: (_w, uploads) => {
        refs.push(...uploads);
      },
      inherit: () => {},
    },
  });
  try {
    const body =
      "![diagram](https://github.com/user-attachments/assets/00000000-1111-2222-3333-444444444444)";
    const github = createGitHubClient({
      baseUrl: "https://api.github.example",
      tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-actor" }) },
      fetch: async (url) =>
        Response.json(url.pathname.endsWith("issues/1") ? { number: 1, title: "Issue", body } : []),
    });
    const event: GitHubCommentObservation = {
      source: { id: "comments", provider: "github", auth: "poll" },
      actor: { bot: false, identity: { kind: "github", login: "alex", id: 42 } },
      target: { repo: "example/test", number: 1, kind: "issue" },
      command: parseGitHubCommentCommand("/factory run", { conversations: true }),
      deliveryId: "comments:44",
      externalId: "example/test#1",
      type: "github.issue_comment",
      title: "Issue",
      body,
      fields: {},
    };
    const work = { ...f.work("native"), body, workflow: "dev.issue-to-pr" };
    expect(await f.make(github).handler(f.sender).prepare(event, work)).toBeUndefined();
    expect(refs).toEqual([
      expect.objectContaining({ path: "example/test/issues/1", origin: "issue or PR description" }),
    ]);
  } finally {
    f.close();
  }
});

it("continues the requester's leased attempt and never replays guidance on its successor", async () => {
  const f = fixture({ dispatch: true });
  try {
    const h = f.make().handler(f.sender);
    const task = (id: string) => ({ ...f.work(id), workflow: "dev.issue-to-pr" });
    const item = task("start");
    const initial = await h.prepare(f.event, item);
    if (!initial) throw Error("turn");
    await h.apply(initial, item);
    const lease = { leaseId: "worker1" };
    Object.assign(f.current(), {
      template: { name: "dev.issue-to-pr" },
      status: "running",
      current: { kind: "agent", phase: "leased", lease },
    });
    const plain = {
      ...f.event,
      title: "Include regression tests",
      fields: { ...f.event.fields, plain: true },
    };
    const reply = task("reply");
    const turn = await h.prepare(plain, reply);
    if (!turn) throw Error("turn");
    expect(turn.mode).toBe("guide");
    expect(turn.context).toBeUndefined();
    expect(await h.prepare(f.event, task("mention"))).toMatchObject({ mode: "ask" });
    await h.apply(turn, reply);
    await h.apply(turn, reply);
    const next = task("late");
    const late = await h.prepare(plain, next);
    if (!late) throw Error("turn");
    lease.leaseId = "worker2";
    await h.apply(late, next);
    expect(f.actions).toEqual([
      'r1 {"kind":"guide","message":"Include regression tests","live":"next_turn"}',
    ]);
  } finally {
    f.close();
  }
});
