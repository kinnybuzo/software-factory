import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DirectoryView } from "@agentrail/workflow";
import { describe, expect, it, vi } from "vitest";
import {
  createGitHubCommentAdapter,
  createPushIntake,
  GITHUB_ISSUE_COMMENT,
  openPushAdmissionStore,
  type PushIntakeOptions,
  parseGitHubCommentCommand,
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

const proof = { sourceId, secrets: [secret, "test-token-rotation"] };
const requester = { kind: "user", id: "alex.dev" } as const;
const directory: Pick<DirectoryView, "mode" | "resolve" | "roles" | "user"> = {
  mode: "team",
  resolve: (identity) =>
    identity.kind === "github" && identity.id === 42 ? requester : { kind: "user", id: "unbound" },
  roles: (principal) => (principal.id === requester.id ? ["requester"] : []),
  user: (id) =>
    id === requester.id
      ? {
          id,
          status: "active",
          roles: ["requester"],
          identities: [{ kind: "github", login: "alex", id: 42 }],
        }
      : undefined,
};
const openRun = { runId: "run-checkout", workItemId: "wi-checkout", workflow: "dev.fix" };

function setup(options: Partial<PushIntakeOptions> = {}) {
  const intake = createPushIntake({
    sources: [
      {
        id: sourceId,
        type: GITHUB_ISSUE_COMMENT,
        workflow: "dev.fix",
        filter: { repo: "acme/checkout" },
      },
    ],
    sourceSecrets: [proof],
    githubCommentPermission: async () => 3,
    ...options,
  });
  if (!intake.ok) throw Error(intake.error.join(", "));
  return intake.value;
}

describe("GitHub issue and PR comment adapter", () => {
  it("checks raw bytes, rotating keys, and signed event identity", () => {
    const adapter = createGitHubCommentAdapter();
    expect(adapter.verify(delivery(), proof, now)).toMatchObject({
      ok: true,
      delivery: { eventKey: "1234" },
    });
    expect(adapter.verify(delivery(payload, "test-token-rotation"), proof, now).ok).toBe(true);
    const inbound = delivery();
    expect(adapter.verify({ ...inbound, headers: {} }, proof, now)).toMatchObject({
      ok: false,
      code: "missing_signature",
    });
    expect(
      adapter.verify(
        { ...inbound, body: delivery({ ...payload, action: "edited" }).body },
        proof,
        now,
      ),
    ).toMatchObject({
      ok: false,
      code: "bad_signature",
    });
    expect(
      adapter.verify(
        { ...inbound, headers: { ...inbound.headers, "x-github-event": "push" } },
        proof,
        now,
      ),
    ).toMatchObject({
      ok: false,
      code: "inconsistent",
    });
    expect(adapter.verify(inbound, proof, now + 86_400_000)).toMatchObject({
      ok: false,
      code: "stale",
    });
  });

  it("parses leading commands, aliases, mentions, and invalid inputs", () => {
    expect(parseGitHubCommentCommand("  /FaCtOrY RuN Try again\nwith logs")).toEqual({
      kind: "run",
      instructions: "Try again\nwith logs",
    });
    expect(parseGitHubCommentCommand("@factory-bot start", { botLogin: "FACTORY-BOT" })).toEqual({
      kind: "run",
    });
    expect(parseGitHubCommentCommand("!go guide hello", { prefix: "!go" })).toEqual({
      kind: "guide",
      mode: "next_turn",
      message: "hello",
    });
    expect(parseGitHubCommentCommand("/factory INTERRUPT stop here")).toEqual({
      kind: "guide",
      mode: "interrupt",
      message: "stop here",
    });
    expect(parseGitHubCommentCommand("/factory retry")).toEqual({ kind: "retry" });
    expect(parseGitHubCommentCommand("/factory cancel")).toEqual({ kind: "cancel" });
    expect(parseGitHubCommentCommand("hello\n/factory run")).toEqual({
      kind: "ignored",
      reason: "not_a_command",
    });
    expect(parseGitHubCommentCommand("/factorybot run")).toEqual({
      kind: "ignored",
      reason: "not_a_command",
    });
    expect(parseGitHubCommentCommand("/factory reboot")).toEqual({
      kind: "rejected",
      reason: "unknown_command",
    });
    expect(parseGitHubCommentCommand("/factory guide")).toEqual({
      kind: "rejected",
      reason: "missing_message",
    });
    expect(parseGitHubCommentCommand(`/factory guide ${"x".repeat(4001)}`)).toEqual({
      kind: "rejected",
      reason: "message_too_long",
    });
  });

  it("refuses a signing secret shared by two sources", () => {
    const sources = [sourceId, "other"].map((id) => ({
      id,
      type: GITHUB_ISSUE_COMMENT,
      workflow: "dev.fix",
    }));
    expect(
      createPushIntake({
        sources,
        sourceSecrets: [proof, { sourceId: "other", secrets: ["test-token-rotation"] }],
      }),
    ).toMatchObject({ ok: false, error: [expect.stringContaining("share a signing secret")] });
  });

  it("accepts both forms of a GitHub App bot mention", () => {
    const options = { botLogin: "my-factory[bot]" };
    expect(parseGitHubCommentCommand("@my-factory run", options)).toEqual({ kind: "run" });
    expect(parseGitHubCommentCommand("@my-factory[bot] guide fix it", options)).toEqual({
      kind: "guide",
      mode: "next_turn",
      message: "fix it",
    });
    expect(parseGitHubCommentCommand("@MY-FACTORY RUN", options)).toEqual({ kind: "run" });
  });

  it("records admissions, redacts instructions, and binds an action retry to the same run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "intake-github-"));
    try {
      const store = openPushAdmissionStore(join(dir, "admissions"));
      const intake = setup();
      const recordIntake = vi.fn(async () => ({ ok: true as const, value: undefined }));
      const submitWorkItem = vi.fn(async () => ({
        ok: true as const,
        value: { runId: "run-new", workItemId: "wi-new", duplicate: false },
      }));
      const resolveGitHubCommentRun = vi.fn(async () => ({ ok: true as const, value: openRun }));
      let available = false;
      const actOnGitHubComment = vi.fn(async () =>
        available
          ? { ok: true as const, value: undefined }
          : { ok: false as const, error: { code: "unavailable", message: "retry later" } },
      );
      const coordinator = {
        recordIntake,
        submitWorkItem,
        resolveGitHubCommentRun,
        actOnGitHubComment,
      };
      const run = delivery({
        ...payload,
        comment: { ...comment, body: "/factory run hide test-token-synthetic" },
      });
      expect((await intake.processDelivery(run, now, directory, coordinator, store)).ok).toBe(true);
      expect(submitWorkItem).toHaveBeenCalledWith(
        expect.objectContaining({
          requester,
          body: "hide [redacted]",
          dedupeKey: `${sourceId}:1234`,
          source: expect.objectContaining({ externalId: "acme/checkout#17" }),
        }),
      );
      const action = delivery({
        ...payload,
        issue: {
          ...issue,
          html_url: "https://github.example/acme/checkout/pull/17",
          pull_request: {},
        },
        comment: { ...comment, id: 1235, body: "/factory interrupt wait for CI" },
      });
      expect((await intake.processDelivery(action, now, directory, coordinator, store)).ok).toBe(
        false,
      );
      available = true;
      action.headers["x-github-delivery"] = "a-different-unsigned-delivery-id";
      expect(
        (await intake.processDelivery(action, now + 90_000_000, directory, coordinator, store)).ok,
      ).toBe(true);
      expect(resolveGitHubCommentRun).toHaveBeenCalledTimes(1);
      expect(resolveGitHubCommentRun).toHaveBeenCalledWith({
        repo: "acme/checkout",
        number: 17,
        kind: "pull_request",
      });
      expect(actOnGitHubComment).toHaveBeenLastCalledWith(
        expect.objectContaining({
          runId: openRun.runId,
          deliveryId: `${sourceId}:1235`,
          actor: requester,
          authenticatedBy: { kind: "github", login: "alex", id: 42 },
          action: { kind: "guide", mode: "interrupt", message: "wait for CI" },
        }),
      );
      expect(submitWorkItem).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("comment admission", () => {
  it("rechecks the configured source role and repository when a conversation acts later", async () => {
    let rank = 2;
    const githubCommentPermission = async () => rank;
    const actor = { kind: "github", login: "alex", id: 42 } as const;
    const repo = "acme/checkout";
    const { admitsGitHub } = setup({
      admission: { requester_roles: ["triage"] },
      githubCommentPermission,
    });
    expect(await setup({ githubCommentPermission }).admitsGitHub(sourceId, repo, actor)).toBe(
      false,
    );
    expect(await admitsGitHub(sourceId, repo, actor)).toBe(true);
    expect(await admitsGitHub(sourceId, "acme/other", actor)).toBe(false);
    expect(await admitsGitHub("missing", repo, actor)).toBe(false);
    rank = 1;
    expect(await admitsGitHub(sourceId, repo, actor)).toBe(false);
  });

  it("records ignored and rejected deliveries, and checks team and repository authority", async () => {
    const dir = mkdtempSync(join(tmpdir(), "intake-github-admission-"));
    try {
      const store = openPushAdmissionStore(join(dir, "admissions"));
      const permission = vi.fn(async () => 2);
      const intake = setup({ githubCommentPermission: permission });
      const coordinator = {
        recordIntake: vi.fn(async () => ({ ok: true as const, value: undefined })),
        submitWorkItem: vi.fn(async () => ({
          ok: true as const,
          value: { runId: "run-a", workItemId: "wi-a", duplicate: false },
        })),
      };
      const { user } = comment;
      const rows = [
        [{ body: "Ordinary comment" }, "ignored", "not_a_command"],
        [{ body: "/factory reboot" }, "rejected", "unknown_command"],
        [{ user: { ...user, type: "Bot" } }, "ignored", "requester_is_bot"],
        [{ user: { ...user, id: undefined } }, "rejected", "requester_not_admitted"],
        [{ user: { ...user, id: 77 } }, "rejected", "requester_not_admitted"],
        [{}, "rejected", "requester_not_admitted"],
      ] as const;
      for (const [i, [patch, outcome, reason]] of rows.entries()) {
        const incoming = delivery({ ...payload, comment: { ...comment, id: 2000 + i, ...patch } });
        expect(
          (await intake.processDelivery(incoming, now, directory, coordinator, store)).ok,
        ).toBe(true);
        expect(coordinator.recordIntake).toHaveBeenLastCalledWith(
          expect.objectContaining({ outcome, reason }),
        );
      }
      expect(permission).toHaveBeenCalledTimes(1);
      expect(permission).toHaveBeenCalledWith("acme/checkout", {
        kind: "github",
        login: user.login,
        id: user.id,
      });
      expect(coordinator.submitWorkItem).not.toHaveBeenCalled();

      const allowBot = setup({
        admission: { ignore_bots: false, requester_roles: ["triage"] },
        githubCommentPermission: permission,
      });
      const bot = delivery({
        ...payload,
        comment: { ...comment, id: 2010, user: { ...user, type: "Bot" } },
      });
      expect((await allowBot.processDelivery(bot, now, directory, coordinator, store)).ok).toBe(
        true,
      );
      expect(coordinator.submitWorkItem).toHaveBeenCalledTimes(1);

      const spoof = { ...directory, resolve: () => requester };
      const unbound = delivery({
        ...payload,
        comment: { ...comment, id: 2011, user: { ...user, id: 77 } },
      });
      await allowBot.processDelivery(unbound, now, spoof, coordinator, store);
      expect(coordinator.recordIntake).toHaveBeenLastCalledWith(
        expect.objectContaining({ reason: "requester_not_admitted" }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
