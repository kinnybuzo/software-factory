import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IntakeEventReceivedPayload, Principal } from "@agentrail/contracts";
import { createPushIntake, openPushAdmissionStore } from "@agentrail/intake";
import type { Serve, ServeOptions } from "@agentrail/server";
import type { Coordinator, DirectoryView, RunView, WorkItemRequest } from "@agentrail/workflow";
import { describe, expect, it, vi } from "vitest";
import { wireIntake } from "../src/up-intake.ts";
import { githubCommentCoordinator } from "../src/up-intake-github.ts";

const sourceId = "comments";
const repo = "acme/checkout";
const origin = "https://github.example";
const api = "https://api.github.example";
const signer = "test-token-hook";
const now = Date.parse("2026-11-28T14:00:00Z");
const date = new Date(now).toISOString();
const alex = { login: "alex", id: 42, type: "User" };
const unknown = { login: "stranger", id: 43, type: "User" };
const requester = { kind: "user", id: "a-team-user" } as const;
const issue = { number: 17, title: "Checkout", html_url: `${origin}/${repo}/issues/17` };
const pull = {
  number: 18,
  title: "Checkout changes",
  html_url: `${origin}/${repo}/pull/18`,
  pull_request: {},
};

function comment(id: number, body: string, user = alex, number = issue.number) {
  return {
    id,
    user,
    body,
    created_at: date,
    updated_at: date,
    issue_url: `${api}/repos/${repo}/issues/${number}`,
  };
}

describe("factory up GitHub comment intake", () => {
  it("polls both GitHub comment streams for a repository without requiring a label", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "sf-comments-"));
    const records: IntakeEventReceivedPayload[] = [];
    const wiring = wireIntake({
      stateDir,
      sources: [
        {
          id: sourceId,
          type: "github.issue_comment",
          conversations: true,
          filter: { repo },
          workflow: "fix",
        },
      ],
      sourceSecrets: [],
      github: {
        host: "github.example",
        baseUrl: api,
        tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-github" }) },
        repos: [repo],
        fetch: async (url) => {
          if (url.pathname.endsWith("/issues/comments"))
            return Response.json([comment(201, "Can you continue?", alex, 18)]);
          if (url.pathname.endsWith("/pulls/comments"))
            return Response.json([
              {
                ...comment(202, "How does this work?", alex, 18),
                pull_request_url: `${api}/repos/${repo}/pulls/18`,
              },
            ]);
          if (url.pathname.endsWith("/issues/18")) return Response.json(pull);
          if (url.pathname.endsWith("/collaborators/alex/permission"))
            return Response.json({ user: alex, permission: "write" });
          throw Error(`Unexpected fake GitHub path ${url.pathname}`);
        },
      },
      now: () => now,
    });
    const coordinator = {
      threads: {
        prepare: async () => false as const,
        apply: async () => {
          throw Error("Unrelated thread");
        },
      },
      async recordIntake(record: IntakeEventReceivedPayload) {
        records.push(record);
        return { ok: true as const, value: undefined };
      },
      async submitWorkItem() {
        throw Error("Unrelated comment must not start a run");
      },
    };
    const running = await wiring.start({
      coordinator,
      directory: () => ({
        mode: "team",
        resolve: () => requester,
        roles: () => ["requester"],
        user: () => ({
          id: requester.id,
          status: "active",
          roles: ["requester"],
          identities: [{ kind: "github", login: alex.login, id: alex.id }],
        }),
      }),
    });
    try {
      await running.poll();
      expect(records.map((r) => r.reason)).toEqual([
        "outside_conversation",
        "outside_conversation",
      ]);
    } finally {
      await running.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("replays persisted gate guidance after the action moves the run back to an agent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-p3-f2-comments-"));
    try {
      const intake = createPushIntake({
        sources: [{ id: sourceId, type: "github.issue_comment", workflow: "fix" }],
        sourceSecrets: [{ sourceId, secrets: [signer] }],
        githubCommentPermission: async () => 3,
      });
      if (!intake.ok) throw Error(intake.error.join(", "));
      const identity = { kind: "github", login: alex.login, id: alex.id } as const;
      const directory: Pick<DirectoryView, "mode" | "resolve" | "roles" | "user"> = {
        mode: "team",
        resolve: () => requester,
        roles: () => ["requester"],
        user: () => ({
          id: requester.id,
          status: "active",
          roles: ["requester"],
          identities: [identity],
        }),
      };
      let applied: Parameters<Coordinator["act"]>[1] | undefined;
      const records: IntakeEventReceivedPayload[] = [];
      const coordinator: Pick<Coordinator, "act" | "recordIntake" | "submitWorkItem"> = {
        async act(_runId, action) {
          if (applied)
            return JSON.stringify(action) === JSON.stringify(applied)
              ? { ok: false, error: { code: "duplicate", message: "Guidance already applied" } }
              : {
                  ok: false,
                  error: { code: "not_applicable", message: "Idempotency key conflict" },
                };
          applied = action;
          return {
            ok: false,
            error: { code: "unavailable", message: "Response lost after commit" },
          };
        },
        async recordIntake(record) {
          records.push(record);
          return { ok: true, value: undefined };
        },
        async submitWorkItem() {
          throw Error("Guidance must target the existing run");
        },
      };
      const runs = {
        active: async () => ["r_issue"],
        view: async () =>
          ({
            status: applied ? "running" : "blocked",
            current: applied ? { kind: "agent" } : { kind: "blocked", reason: "gate_failed" },
            template: { name: "fix" },
            workItem: {
              id: "w_issue",
              repo,
              source: { type: "github.issue", externalId: `${repo}#17` },
            },
          }) as RunView,
      };
      const delivery = {
        transport: "webhook" as const,
        receivedAt: now,
        sourceId,
        body: new TextEncoder().encode(
          JSON.stringify({
            action: "created",
            repository: { full_name: repo },
            issue,
            comment: comment(110, "/factory guide use a timeout"),
          }),
        ),
        headers: { "x-github-event": "issue_comment", "x-github-delivery": "test-110" },
      };
      const signed = {
        ...delivery,
        headers: {
          ...delivery.headers,
          "x-hub-signature-256": `sha256=${createHmac("sha256", signer).update(delivery.body).digest("hex")}`,
        },
      };
      const path = join(dir, "admissions");
      const first = await intake.value.processDelivery(
        signed,
        now,
        directory,
        githubCommentCoordinator(coordinator, runs),
        openPushAdmissionStore(path),
      );
      expect(first).toMatchObject({ ok: false, error: { code: "unavailable" } });
      expect(applied).toEqual({ kind: "guide", message: "use a timeout" });

      const reopened = openPushAdmissionStore(path);
      expect(
        await intake.value.resumePending(githubCommentCoordinator(coordinator, runs), reopened),
      ).toEqual({ ok: true, value: undefined });
      expect(reopened.get("comments:110")?.completed).toBe(true);
      expect(records.every((record) => record.deliveryId === "comments:110")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid GitHub command prefixes at source compilation", () => {
    for (const prefix of [42, "", "/two words", "x".repeat(65)]) {
      const result = createPushIntake({
        sources: [
          { id: sourceId, type: "github.issue_comment", workflow: "fix", filter: { prefix } },
        ],
      });
      expect(result.ok ? [] : result.error).toEqual([expect.stringContaining("prefix")]);
    }
  });

  it.each([undefined, "/helper"])("deduplicates push and poll (%s)", async (prefix) => {
    const cmd = prefix ?? "/factory";
    const stateDir = mkdtempSync(join(tmpdir(), "sf-p3-05a-comments-"));
    let handle: ServeOptions["fetch"] | undefined;
    const serve: Serve = async (options) => {
      handle = options.fetch;
      return { hostname: options.hostname, port: options.port, async close() {} };
    };
    const records: IntakeEventReceivedPayload[] = [];
    const work: WorkItemRequest[] = [];
    const actions: Parameters<Coordinator["act"]>[] = [];
    const action: Coordinator["act"] = async (...args) => {
      actions.push(args);
      if (args[3] === "comments:105")
        return {
          ok: false,
          error: { code: "not_eligible", message: "GitHub binding was removed" },
        };
      return { ok: true, value: undefined };
    };
    const directory: Pick<DirectoryView, "mode" | "resolve" | "roles" | "user"> = {
      mode: "team",
      resolve: (identity): Principal =>
        identity.kind === "github" && identity.id === alex.id
          ? requester
          : { kind: "user", id: "unbound" },
      roles: (principal) => (principal.id === requester.id ? ["requester"] : []),
      user: (id) =>
        id === requester.id
          ? {
              id,
              status: "active",
              roles: ["requester"],
              identities: [{ kind: "github", login: alex.login, id: alex.id }],
            }
          : undefined,
    };
    const coordinator = githubCommentCoordinator(
      {
        async recordIntake(record) {
          records.push(record);
          return { ok: true, value: undefined };
        },
        async submitWorkItem(request) {
          work.push(request);
          return { ok: true, value: { workItemId: "w_new", runId: "r_new", duplicate: false } };
        },
        act: action,
      },
      {
        active: async () => ["r_issue", "r_pull"],
        view: async (runId) =>
          ({
            runId,
            status: "running",
            current: { kind: "agent" },
            template: { name: "fix" },
            effects: {},
            workItem: {
              id: `w_${runId}`,
              repo,
              source: {
                type: runId === "r_issue" ? "github.issue_labeled" : "github.pull_request",
                externalId: `${repo}#${runId === "r_issue" ? 17 : 18}`,
              },
            },
          }) as RunView,
      },
    );

    const start = comment(100, `${cmd} run reproduce this`);
    const fetch = vi.fn(async (url: URL) => {
      if (url.pathname.endsWith("/issues/comments"))
        return Response.json([
          start,
          comment(102, "@factory-bot interrupt replace this", alex, pull.number),
          comment(103, `${cmd} cancel`, unknown),
          comment(104, `${cmd} retry`),
          comment(105, `${cmd} cancel`),
        ]);
      if (url.pathname.endsWith("/issues/17")) return Response.json(issue);
      if (url.pathname.endsWith("/issues/18")) return Response.json(pull);
      if (url.pathname.endsWith("/collaborators/alex/permission"))
        return Response.json({ user: alex, permission: "write" });
      throw Error(`Unexpected fake GitHub path ${url.pathname}`);
    });
    const wiring = wireIntake({
      stateDir,
      sources: [
        {
          id: sourceId,
          type: "github.issue_comment",
          workflow: "fix",
          filter: prefix ? { prefix } : {},
        },
      ],
      sourceSecrets: [{ sourceId, secrets: [signer] }],
      github: {
        host: "github.example",
        baseUrl: api,
        tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-github" }) },
        fetch,
        repos: [repo],
        botLogin: "factory-bot",
      },
      hooks: { serve, port: 0 },
      now: () => now,
    });
    let running: Awaited<ReturnType<typeof wiring.start>> | undefined;
    try {
      running = await wiring.start({ coordinator, directory: () => directory });
      const send = async (input: ReturnType<typeof comment>) => {
        if (!handle) throw Error("Webhook listener did not start");
        const body = JSON.stringify({
          action: "created",
          issue,
          repository: { full_name: repo },
          comment: input,
        });
        return handle(
          new Request(`http://localhost/hooks/v1/${sourceId}`, {
            method: "POST",
            body,
            headers: {
              "x-hub-signature-256": `sha256=${createHmac("sha256", signer).update(body).digest("hex")}`,
              "x-github-event": "issue_comment",
              "x-github-delivery": `test-${input.id}`,
            },
          }),
        );
      };
      if (prefix) expect((await send(comment(107, "/factory run old prefix"))).ok).toBe(true);
      expect((await send(start)).ok).toBe(true);
      expect((await send(comment(101, `${cmd} guide use a timeout`))).ok).toBe(true);
      expect((await send(comment(106, `${cmd} retry`, unknown))).ok).toBe(true);
      await running.poll();
      expect(work).toEqual([
        expect.objectContaining({
          body: "reproduce this",
          requester,
          dedupeKey: "comments:100",
          source: expect.objectContaining({ deliveryId: "comments:100" }),
        }),
      ]);
      expect(records.filter(({ outcome }) => outcome === "rejected")).toEqual([
        expect.objectContaining({ deliveryId: "comments:106" }),
        expect.objectContaining({ deliveryId: "comments:103" }),
        expect.objectContaining({
          deliveryId: "comments:105:action-refused",
          reason: "not_eligible",
        }),
      ]);
      const via = {
        channel: "github_review",
        authenticatedBy: { kind: "github", login: alex.login, id: alex.id },
      };
      expect(actions).toEqual([
        [
          "r_issue",
          { kind: "guide", live: "next_turn", message: "use a timeout" },
          requester,
          "comments:101",
          via,
        ],
        [
          "r_pull",
          { kind: "guide", live: "interrupt", message: "replace this" },
          requester,
          "comments:102",
          via,
        ],
        ["r_issue", { kind: "retry" }, requester, "comments:104", via],
        ["r_issue", { kind: "cancel" }, requester, "comments:105", via],
      ]);
      await running.poll();
      expect(actions).toHaveLength(4);
    } finally {
      await running?.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
