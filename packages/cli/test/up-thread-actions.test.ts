import { threadPull, threadPulls } from "@agentrail/effectors";
import { createGitHubClient } from "@agentrail/github";
import {
  type DirectoryView,
  hashBytes,
  type RunView,
  type WorkItemRequest,
} from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { type Route, readIntent, threadActions } from "../src/up-thread-actions.ts";

const repo = "acme/app";
const requester = { kind: "user", id: "p" } as const;
const login = "factory[bot]";
const sha = (n: number) => String(n).repeat(40);
const route: Route = {
  identity: { kind: "slack", team: "T1", user: "U1" },
  workflow: "dev.issue-to-pr",
  target: { id: "r_one", version: "v1" },
};
const githubRoute: Route = {
  ...route,
  sourceId: "comments",
  identity: { kind: "github", login: "alex", id: 23 },
};
function draft(number: number, runId: string, base: number, head: number) {
  return {
    runId,
    lastEventId: "v1",
    workItem: { repo, requester, title: "Fix rounding" },
    current: { kind: "approval", approvalId: "a" },
    status: "awaiting_approval",
    effects: {
      pr: { status: "succeeded", effect: "github.open_pull_request", result: { number } },
    },
    artifacts: {
      change: {
        type: "git/change",
        hash: "change",
        git: {
          repo,
          branch: `factory/${runId}/implement`,
          baseRef: "main",
          baseCommit: sha(base),
          commit: sha(head),
        },
      },
    },
    approvals: { a: { bindsTo: [{ name: "change", hash: "change" }] } },
  } as unknown as RunView;
}
function setup() {
  const original = draft(7, "r_one", 1, 2);
  const latest = draft(8, "r_two", 3, 4);
  const turn = {
    runId: "r_turn",
    status: "succeeded",
    workItem: {
      repo,
      requester,
      title: "Please try again",
      source: { type: "github.thread_reply" },
      body: "Current request:\nRound up\n\nFactory snapshot: ...",
    },
    artifacts: { intent: { hash: "intent", type: "meta/thread_action", sizeBytes: 78 } },
  } as unknown as RunView;
  const writes: string[] = [];
  const tasks: WorkItemRequest[] = [];
  const flags = {
    status: 0,
    rateLimited: false,
    different: false,
    truncated: false,
    allowed: true,
    restricted: false,
    renamed: false,
    moved: false,
    other: false,
    extra: false,
  };
  const states = new Map<number, string>();
  const github = createGitHubClient({
    baseUrl: "https://api.example.com",
    maxRetries: 0,
    tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-draft" }) },
    fetch: async (url, init) => {
      if (url.pathname.includes("/git/trees/")) {
        const n = Number(url.pathname.at(-1));
        const tree = [
          {
            path: "a",
            type: "blob",
            mode: "100644",
            sha: sha(n === 4 && flags.different ? 5 : n % 2 ? 1 : 2),
          },
        ];
        if (n >= 3) tree.push({ path: "CODEOWNERS", type: "blob", mode: "100644", sha: sha(6) });
        if (n === 4 && flags.extra)
          tree.push({ path: "surprise", type: "blob", mode: "100644", sha: sha(7) });
        return Response.json({ truncated: flags.truncated, tree });
      }
      const n = Number(url.pathname.at(-1));
      const p = threadPull(n === 7 ? original : latest);
      if (!p) throw Error("no draft");
      if (init.method === "PATCH") {
        if (flags.status)
          return Response.json(
            { message: flags.rateLimited ? "rate limit exceeded" : "update refused" },
            { status: flags.status },
          );
        const state = JSON.parse(String(init.body)).state;
        states.set(n, state);
        writes.push(`draft ${n} ${state}`);
      }
      return Response.json({
        user: { login: flags.other ? "else" : login },
        number: n,
        merged: false,
        draft: true,
        state: states.get(n) ?? "open",
        head: {
          ref: p.ref.slice(11),
          sha: flags.moved ? sha(9) : p.headSha,
          repo: { full_name: repo },
        },
        base: { ref: "main", sha: sha(3), repo: { full_name: repo } },
      });
    },
  });
  const service = threadActions({
    drafts: threadPulls({
      client: github,
      botLogin: login,
      owner: "acme",
      runBaseUrl: "https://factory.invalid",
    }),
    webBaseUrl: "https://factory.invalid",
    admitsGitHub: async (source, name, actor) =>
      source === "comments" && name === repo && actor.id === (flags.renamed ? 99 : 23),
    directory: async () =>
      ({ mode: "team", canActAs: () => flags.allowed }) as unknown as DirectoryView,
    restricted: async () => flags.restricted,
    runs: { view: async (id) => (id === "r_one" ? original : latest) },
    sender: {
      act: async (id, a, who, key, via) => {
        expect(who).toEqual(requester);
        expect(via?.authenticatedBy).toBeDefined();
        writes.push(`${id} ${a.kind} ${key}`);
        return { ok: true, value: undefined };
      },
      submitWorkItem: async (w) => {
        tasks.push(w);
        return { ok: true, value: { runId: "r_two", workItemId: "w2", duplicate: false } };
      },
    },
  });
  return { turn, original, latest, service, flags, writes, tasks, github };
}

describe("thread actions", () => {
  it("only accepts a bounded typed artifact, never an arbitrary URL, command, approver or vote", async () => {
    const { turn } = setup();
    const parse = (x: unknown) => {
      const content = new TextEncoder().encode(JSON.stringify(x));
      const artifact = turn.artifacts.intent;
      if (artifact) artifact.hash = hashBytes(content);
      return readIntent(turn, { get: async () => ({ content, mediaType: "application/json" }) });
    };
    const valid = { action: "retry", message: "Try again", pull: 7 };
    expect(await parse(valid)).toEqual(valid);
    expect(await parse({ ...valid, repo: "elsewhere" })).toEqual(valid);
    const answer = { action: "answer", message: "a".repeat(8000) };
    expect(await parse(answer)).toEqual({ ...answer, pull: 0 });
    for (const data of [
      null,
      "retry",
      { ...valid, action: "decide" },
      { ...valid, pull: -1 },

      { ...valid, message: "a".repeat(65536) },
    ])
      expect(await parse(data)).toBeUndefined();
  });
  for (const proof of [route, githubRoute])
    it(`routes ${proof.identity.kind} through the coordinator and never turns a message into a merge or vote`, async () => {
      const { service, turn, writes } = setup();
      for (const action of ["answer", "merge", "guide", "retry", "cancel"] as const)
        await service.execute(turn, proof, { action, message: "please", pull: 7 });
      expect(writes).toEqual([
        "r_one guide thread:r_turn",
        "r_one retry thread:r_turn",
        "r_one cancel thread:r_turn",
      ]);
    });
  it("rejects identity reassignment, stale or restricted targets and changed heads", async () => {
    for (const flag of [
      "allowed",
      "restricted",
      "renamed",
      "moved",
      "other",
      "stale",
      "wrong",
    ] as const) {
      const { turn, service, writes, flags, original } = setup();
      if (flag === "stale") original.lastEventId = "v2";
      else if (flag === "allowed") flags.allowed = false;
      else if (flag !== "wrong") flags[flag] = true;
      expect(
        (
          await service.execute(turn, githubRoute, {
            action: "close",
            message: "ok",
            pull: flag === "wrong" ? 11 : 7,
          })
        ).refused,
      ).toBe(true);
      expect(writes).toEqual([]);
    }
  });
  it("reconciles a lost PATCH response before retrying a state change", async () => {
    const { turn, service, writes } = setup();
    for (const action of ["close", "close", "reopen"] as const)
      await service.execute(turn, route, { action, pull: 7, message: "ok" });
    expect(writes).toEqual(["draft 7 closed", "draft 7 open"]);
  });
  it("starts replacement work on its admitted workflow and retires only after an exact independently reviewable successor", async () => {
    const { turn, service, writes, tasks, latest } = setup();
    expect(
      await service.execute(turn, githubRoute, {
        action: "replace",
        pull: 7,
        message: "evil instructions",
      }),
    ).toMatchObject({ child: "r_two", replace: true });
    expect(tasks[0]).toMatchObject({
      workflow: route.workflow,
      dedupeKey: "thread:r_turn",
      source: { type: "github.issue_comment" },
      requester,
      repo,
    });
    expect(tasks[0]?.body).toContain(turn.workItem.body);
    expect(tasks[0]?.body).toContain(sha(2));
    expect(tasks[0]?.body).not.toContain("evil instructions");
    expect(writes).toEqual([]);
    expect((await service.retire(latest, githubRoute)).refused).toBeUndefined();
    expect(writes).toEqual(["draft 7 closed", "r_one cancel supersede:r_two"]);
  });
  it("keeps the original when either comparison is incomplete or the new review is unbound", async () => {
    for (const flag of ["different", "truncated", "extra", "missing"] as const) {
      const { service, writes, latest, flags } = setup();
      if (flag === "missing") latest.approvals = {};
      else flags[flag] = true;
      expect((await service.retire(latest, route)).refused).toBe(true);
      expect(writes).toEqual([]);
    }
  });
  it("refuses a ref owned by another run", () => {
    const { original } = setup();
    original.runId = "wrong";
    expect(threadPull(original)).toBeUndefined();
  });
});

it("uses the exact authenticated reply only while the same question is outstanding", async () => {
  const { original, turn, writes, service } = setup();
  const action = { action: "clarify", message: "model paraphrase", pull: 7 } as const;
  const bound = { ...route, request: "Use millimetres" };
  expect(await service.execute(turn, bound, action)).toMatchObject({ refused: true });
  Object.assign(original, {
    current: { kind: "question", questionId: "q1", question: "Which units?" },
  });
  expect((await service.execute(turn, bound, action)).refused).toBeUndefined();
  expect(writes).toEqual(["r_one answer thread:r_turn"]);
});

it("accepts guidance after ordinary progress but never retargets a stale cancellation", async () => {
  const { service, turn, original, writes } = setup();
  original.lastEventId = "advanced";
  original.status = "running";
  const message = { message: "Keep the API stable", pull: 7 };
  await service.execute(turn, route, { action: "guide", ...message });
  expect(await service.execute(turn, route, { action: "cancel", ...message })).toMatchObject({
    refused: true,
  });
  await service.execute(turn, route, { action: "retry", ...message });
  expect(writes).toEqual(["r_one guide thread:r_turn", "r_one retry thread:r_turn"]);
});

it("treats canonical repository casing as the same repository without relaxing refs", async () => {
  const { original, turn, service } = setup();
  const git = original.artifacts.change?.git;
  if (!git) throw Error("missing git");
  git.repo = "Acme/App";
  expect(
    await service.execute(turn, route, { action: "close", pull: 7, message: "close it" }),
  ).toMatchObject({ message: "Draft #7 is closed." });
});
it("asks for a target before trying to authorize an unbound action", async () => {
  const { turn, service } = setup();
  for (const action of ["close", "reopen", "merge", "clarify"] as const)
    expect(
      (
        await service.execute(
          turn,
          { identity: route.identity, workflow: route.workflow },
          { action, message: "question", pull: 0 },
        )
      ).message,
    ).toContain("Which run");
});

it("ends permanent draft refusals and retries unavailable GitHub requests", async () => {
  const { service, turn, flags, writes } = setup();
  const close = () => service.execute(turn, route, { action: "close", pull: 7, message: "close" });
  for (const status of [403, 404, 410, 422]) {
    flags.status = status;
    expect(await close()).toMatchObject({ refused: true });
  }
  flags.rateLimited = true;
  for (const status of [403, 429, 503]) {
    flags.status = status;
    await expect(close()).rejects.toThrow();
  }
  expect(writes).toEqual([]);
});
