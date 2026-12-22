import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { staticToken } from "@agentrail/github";
import { describe, expect, it, vi } from "vitest";
import {
  createGitHubCommentAdapter,
  createGitHubCommentPoller,
  createPushIntake,
  GITHUB_ISSUE_COMMENT,
  type GitHubCommentObservation,
  githubCommentPermission,
  openPushAdmissionStore,
  type ThreadHandler,
} from "../src/index.ts";
import {
  comment,
  delivery,
  issue,
  now,
  payload,
  secret,
  sourceId,
} from "./fixtures/github-comment.ts";

const repo = "acme/checkout";
const baseUrl = "https://api.github.example";
const pull = {
  ...issue,
  number: 18,
  html_url: "https://github.example/acme/checkout/pull/18",
  pull_request: {},
};
const pullComment = {
  ...comment,
  id: 1235,
  body: "@factory-bot run Fix CI",
  issue_url: `${baseUrl}/repos/${repo}/issues/18`,
};

describe("GitHub comment polling", () => {
  it("resumes a failed page, handles a cached next page on 304, and shares webhook admission", async () => {
    const dir = mkdtempSync(join(tmpdir(), "intake-github-poll-"));
    try {
      const compiled = createPushIntake({
        sources: [{ id: sourceId, type: GITHUB_ISSUE_COMMENT, workflow: "fix" }],
        sourceSecrets: [{ sourceId, secrets: [secret] }],
        githubCommentPermission: async () => 3,
      });
      if (!compiled.ok) throw Error(compiled.error.join(", "));
      const intake = compiled.value;
      const store = openPushAdmissionStore(join(dir, "admissions"));
      const directory = {
        mode: "solo" as const,
        resolve: () => ({ kind: "user" as const, id: "alex" }),
        roles: () => [],
      };
      const coordinator = {
        recordIntake: vi.fn(async () => ({ ok: true as const, value: undefined })),
        submitWorkItem: vi.fn(async () => ({
          ok: true as const,
          value: { runId: "run-a", workItemId: "wi-a", duplicate: false },
        })),
      };
      await intake.processDelivery(delivery(), now, directory, coordinator, store);
      const observed: GitHubCommentObservation[] = [];
      let failSecond = true;
      const fetch = vi.fn(async (url: URL, request: RequestInit) => {
        if (url.pathname.endsWith("/17")) return Response.json(issue);
        if (url.pathname.endsWith("/18")) return Response.json(pull);
        expect(url.pathname).toBe(`/repos/${repo}/issues/comments`);
        expect(url.searchParams.get("direction")).toBe("asc");
        const page = url.searchParams.get("page");
        const etag = `"page-${page}"`;
        if (page === "2" && failSecond) {
          failSecond = false;
          return new Response(null, { status: 500 });
        }
        if (new Headers(request.headers).get("if-none-match") === etag)
          return new Response(null, { status: 304 });
        const headers = new Headers({ etag });
        if (page === "1") headers.set("link", '<https://untrusted.example/next>; rel="next"');
        const edited = { ...pullComment, id: 1236, updated_at: new Date(now).toISOString() };
        return Response.json(page === "1" ? [comment] : [pullComment, edited], { headers });
      });
      const options = {
        sourceId,
        repo,
        baseUrl,
        host: "github.example",
        tokenProvider: staticToken("test-token-fake-forge"),
        cursorPath: join(dir, "comments.json"),
        botLogin: "factory-bot",
        fetch,
        now: () => now,
        receive: async (event: GitHubCommentObservation, at: number) => {
          observed.push(event);
          return intake.processPolledGitHubComment(event, at, directory, coordinator, store);
        },
      };

      expect((await createGitHubCommentPoller(options).poll()).ok).toBe(false);
      expect((await createGitHubCommentPoller(options).poll()).ok).toBe(true);
      expect(observed.map(({ deliveryId, target }) => [deliveryId, target.kind])).toEqual([
        [`${sourceId}:1234`, "issue"],
        [`${sourceId}:1235`, "pull_request"],
        [`${sourceId}:1236`, "pull_request"],
      ]);
      expect(coordinator.recordIntake).toHaveBeenLastCalledWith(
        expect.objectContaining({ outcome: "ignored", reason: "comment_edited" }),
      );
      expect(coordinator.submitWorkItem).toHaveBeenCalledTimes(2);
      expect(coordinator.submitWorkItem).toHaveBeenLastCalledWith(
        expect.objectContaining({
          body: "Fix CI",
          source: expect.objectContaining({ externalId: `${repo}#18`, url: pull.html_url }),
        }),
      );

      fetch.mockClear();
      const reopened = createGitHubCommentPoller(options);
      expect((await reopened.poll()).ok).toBe(true);
      expect(
        fetch.mock.calls.map(([url, req]) => [
          url.searchParams.get("page"),
          new Headers(req.headers).get("if-none-match"),
        ]),
      ).toEqual([
        ["1", '"page-1"'],
        ["2", '"page-2"'],
      ]);
      expect(observed).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks repository permissions against the numeric GitHub subject", async () => {
    const get = vi.fn(async () => Response.json({ user: { id: 42 }, permission: "write" }));
    const lookup = githubCommentPermission(get);
    expect(await lookup(repo, { kind: "github", login: "alex", id: 42 })).toBe(3);
    expect(await lookup(repo, { kind: "github", login: "alex", id: 63 })).toBe(0);
    expect(get).toHaveBeenCalledWith(`repos/${repo}/collaborators/alex/permission`, null, [404]);
  });
  it("checks publication metadata before admitting a delayed inline reply", async () => {
    const dir = mkdtempSync(join(tmpdir(), "intake-inline-"));
    try {
      const later = new Date(Date.parse(comment.created_at) + 1000).toISOString();
      const rows = [
        "delayed",
        "immediate",
        "edited",
        "mismatch",
        "command",
        "missing",
        "draft",
      ].map((node_id, i) => ({
        ...comment,
        id: 1235 + i,
        node_id,
        updated_at: later,
        body: node_id === "command" ? "/factory run change" : "How many boxes?",
        pull_request_url: `${baseUrl}/repos/${repo}/pulls/18`,
        in_reply_to_id: 1200,
      }));
      const observed: GitHubCommentObservation[] = [];
      const calls: string[] = [];
      const poller = createGitHubCommentPoller({
        sourceId,
        repo,
        baseUrl,
        host: "github.example",
        tokenProvider: staticToken("test-token-fake-forge"),
        cursorPath: join(dir, "comments.json"),
        inline: true,
        conversations: true,
        now: () => now,
        fetch: async (url, request) => {
          if (url.pathname.endsWith("/18")) return Response.json(pull);
          if (url.pathname.endsWith("/pulls/comments")) return Response.json(rows);
          expect(url.pathname).toBe("/graphql");
          expect(request.method).toBe("POST");
          const id = JSON.parse(String(request.body)).variables.id;
          calls.push(id);
          if (id === "missing") return Response.json({ data: { node: null } });
          return Response.json({
            data: {
              node: {
                id,
                body: id === "mismatch" ? "Different text" : "How many boxes?",
                createdAt: comment.created_at,
                updatedAt: later,
                publishedAt:
                  id === "draft" ? null : id === "immediate" ? comment.created_at : later,
                lastEditedAt: id === "edited" ? later : null,
              },
            },
          });
        },
        receive: async (event) => {
          observed.push(event);
          return { ok: true, value: undefined };
        },
      });
      expect((await poller.poll()).ok).toBe(true);
      expect(calls).toEqual(["delayed", "immediate", "edited", "mismatch", "missing", "draft"]);
      expect(observed.map((c) => c.command.kind)).toEqual([
        "reply",
        "reply",
        "ignored",
        "ignored",
        "ignored",
        "ignored",
        "ignored",
      ]);
      expect(observed[0]?.fields).toMatchObject({ command: "reply", root: 1200 });
      expect(observed[0]?.occurredAt).toBe(new Date(comment.created_at).toISOString());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("admits tagged webhook and polling duplicates once and drains after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "intake-pending-"));
  try {
    const permission = vi.fn(async () => 3);
    const compiled = createPushIntake({
      adapters: {
        [sourceId]: createGitHubCommentAdapter({ botLogin: "factory-bot", conversations: true }),
      },
      sources: [{ id: sourceId, type: GITHUB_ISSUE_COMMENT, workflow: "fix", filter: { repo } }],
      sourceSecrets: [{ sourceId, secrets: [secret] }],
      githubCommentPermission: permission,
    });
    if (!compiled.ok) throw Error(compiled.error.join(", "));
    const store = openPushAdmissionStore(dir);
    const directory = {
      mode: "solo" as const,
      resolve: () => ({ kind: "user" as const, id: "alex" }),
      roles: () => [],
    };
    const jobs = new Map<string, () => Promise<boolean>>();
    const applied = vi.fn(async () => ({ ok: true as const, value: undefined }));
    const threads: ThreadHandler = {
      interested: async () => false,
      prepare: async () => ({
        identity: { kind: "github", login: "alex", id: 42 },
        address: "issue",
        mode: "ask",
        text: "how?",
      }),
      defer: (id, job) => {
        jobs.set(id, job);
      },
      apply: applied,
    };
    const coordinator = {
      threads,
      recordIntake: async () => ({ ok: true as const, value: undefined }),
      submitWorkItem: async () => {
        throw Error("unexpected submission");
      },
    };
    const first = { ...comment, body: "@factory-bot how?" };
    const second = { ...comment, id: 1235, body: "unrelated" };
    const intake = compiled.value;
    const hook = await intake.processDelivery(
      delivery({ ...payload, comment: first }),
      now,
      directory,
      coordinator,
      store,
    );
    expect(hook.ok).toBe(true);
    expect(jobs.size).toBe(1);
    const poller = createGitHubCommentPoller({
      sourceId,
      repo,
      baseUrl,
      lookbackMs: 900000,
      host: "github.example",
      tokenProvider: staticToken("test-token-github"),
      cursorPath: join(dir, "cursor.json"),
      botLogin: "factory-bot",
      conversations: true,
      now: () => now,
      fetch: async (url) => Response.json(url.pathname.endsWith("/17") ? issue : [first, second]),
      receive: async (event, at) =>
        intake.processPolledGitHubComment(event, at, directory, coordinator, store),
    });
    expect((await poller.poll()).ok).toBe(true);
    poller.stop();
    expect(permission).toHaveBeenCalledTimes(1);
    expect(applied).not.toHaveBeenCalled();
    jobs.clear();
    const startup = {
      ...coordinator,
      recordIntake: async () => {
        throw Error("deferred replay bypassed the live coordinator");
      },
    };
    await intake.resumePending(startup, openPushAdmissionStore(dir), coordinator);
    expect(jobs.size).toBe(1);
    for (const resume of jobs.values()) expect(await resume()).toBe(true);
    expect(applied).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
