import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalPolicies, type DetailedApprovalOpened } from "@agentrail/approvals";
import type {
  ApprovalInboxItem,
  Binding,
  DirectoryAuthentication,
  IntakeEventReceivedPayload,
  Principal,
  RiskTier,
  RunActionRequest,
} from "@agentrail/contracts";
import {
  type DirectorySnapshot,
  decideDirectory,
  directoryView,
  foldDirectory,
  type TeamCommand,
  type TeamDirectoryView,
} from "@agentrail/directory";
import { createPushIntake, openPushAdmissionStore } from "@agentrail/intake";
import type {
  ApprovalParties,
  ApprovalState,
  Coordinator,
  Result,
  WorkItemRequest,
} from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AckDecision,
  approvalCard,
  createSlackApp,
  createSocketModeClient,
  type Envelope,
  encodeCardValue,
  memoryLinkCodes,
  slackWebApi,
} from "../src/index.ts";
import {
  APP_TOKEN,
  BOT_TOKEN,
  fakeClock,
  fakeSocketModeServer,
  fakeWebApi,
  gate,
  until,
} from "./fake-slack.ts";
import {
  appMention,
  approveClick,
  CHANNEL,
  DEV,
  PRIYA,
  SAM,
  STRANGER,
  slashCommand,
  TEAM,
} from "./fixtures.ts";

function replyText(ack: Record<string, unknown> | undefined): string {
  return String((ack?.payload as { text?: unknown } | undefined)?.text);
}

// ─── The directory ───────────────────────────────────────────────────────────────────────────────

const slack = (user: string) => ({ kind: "slack" as const, team: TEAM, user });
const person = (id: string): Principal => ({ kind: "user", id });
const priya = person("priya.nair");
const dev = person("dev.rao");
const sam = person("sam.kim");
const newHire = person("new.hire");

function apply(s: DirectorySnapshot | null, c: TeamCommand) {
  const d = decideDirectory(s, c);
  if (!d.ok) throw Error(d.error);
  const fact = d.facts[0];
  if (!fact) throw Error("expected a change");
  return foldDirectory(s, fact, "2026-11-27T08:00:00Z");
}

function team() {
  let s = apply(null, {
    kind: "initialize",
    id: "alice.chen",
    github: { kind: "github", login: "alice", id: 11 },
  });
  s = apply(s, {
    kind: "add_user",
    user: { id: priya.id, roles: ["requester", "approver"], identities: [slack(PRIYA)] },
  });
  s = apply(s, {
    kind: "add_user",
    user: { id: dev.id, roles: ["approver"], identities: [slack(DEV)] },
  });
  s = apply(s, {
    kind: "add_user",
    user: { id: sam.id, roles: ["requester"], identities: [slack(SAM)] },
  });
  s = apply(s, { kind: "add_user", user: { id: newHire.id, roles: ["viewer"] } });
  return s;
}

/** Priya's Slack identity, moved to the new hire (unbound first, as ADR-0015 requires). */
function moved(s: DirectorySnapshot) {
  const unbound = apply(s, { kind: "unbind_identity", id: priya.id, identity: slack(PRIYA) });
  return apply(unbound, { kind: "bind_identity", id: newHire.id, identity: slack(PRIYA) });
}

// ─── A coordinator that decides with the real approval policies ──────────────────────────────────

const HASH = `sha256:${"a".repeat(64)}`;
const NEWER = `sha256:${"b".repeat(64)}`;
const bindsTo: Binding[] = [{ name: "change", hash: HASH }];

type Approval = { runId: string; state: ApprovalState; parties: ApprovalParties; tier: RiskTier };

function openApproval(
  id: string,
  runId: string,
  requester: Principal,
  tier: RiskTier,
  required = 1,
): Approval {
  const opened: DetailedApprovalOpened = {
    quorum: [{ group: "default", required, eligible: [priya, dev] }],
    excluded: [],
    timers: [],
    exclude: ["requester", "run_initiator", "agent"],
    decisions: ["approve", "request_changes", "reject"],
    order: "any",
  };
  return {
    runId,
    tier,
    state: { approvalId: id, bindsTo, opened, decisions: [], status: "open" },
    parties: { requester, initiator: requester, agent: { kind: "bot", id: "factory[bot]" } },
  };
}

function inboxItem(a: Approval): ApprovalInboxItem {
  return {
    id: `inbox-${a.state.approvalId}`,
    kind: "approval",
    title: "Fix checkout <!channel> rounding",
    run: { id: a.runId, status: "awaiting_approval" },
    workItem: { id: "wi_1", title: "Fix checkout rounding" },
    workflow: { name: "dev.fix", version: 1 },
    riskTier: a.tier,
    owner: dev,
    mine: false,
    why: "The change needs one approval.",
    since: "2026-11-27T08:30:00Z",
    stages: [],
    actions: [],
    approval: {
      approvalId: a.state.approvalId,
      policy: "default",
      approving: a.state.bindsTo.map((b) => ({ ...b, type: "git_change", label: "PR #913" })),
      quorum: {
        required: a.state.opened.quorum[0]?.required ?? 1,
        received: a.state.decisions.filter((d) => d.decision === "approve").length,
      },
      friction: { viewArtifact: false, reason: false, channels: [] },
    },
  } as ApprovalInboxItem;
}

type Act = {
  runId: string;
  action: RunActionRequest;
  actor: Principal;
  key: string;
  via?: { channel: string; authenticatedBy?: DirectoryAuthentication };
};

function fakeCoordinator(view: () => TeamDirectoryView, now: () => number) {
  const records: IntakeEventReceivedPayload[] = [];
  const submitted: WorkItemRequest[] = [];
  const acts: Act[] = [];
  const approvals = new Map<string, Approval>();
  const byKey = new Map<string, Result<void>>();
  const control: {
    recordGate?: Promise<void>;
    failRecord?: boolean;
    /** The next `act` answers `unavailable`, as factory up's input gate does while it drains. */
    failAct?: boolean;
    /** Runs after the approval lookup has read the approval, before it answers. */
    afterLookup?: (call: number) => Promise<void>;
    /** Runs before the approval lookup reads the approval. */
    beforeLookup?: (call: number) => Promise<void>;
    /** The outcome lookup's answer instead of the approval's status (`"refuse"`: it throws). */
    outcome?: "refuse" | "none";
    lookups: number;
  } = { lookups: 0 };
  const coordinator: Pick<Coordinator, "recordIntake" | "submitWorkItem" | "act"> = {
    async recordIntake(payload) {
      await control.recordGate;
      if (control.failRecord)
        return { ok: false, error: { code: "unavailable", message: "store busy" } };
      if (!records.some((r) => r.deliveryId === payload.deliveryId)) records.push(payload);
      return { ok: true, value: undefined };
    },
    async submitWorkItem(request) {
      submitted.push(request);
      return { ok: true, value: { workItemId: "wi_1", runId: "run_1", duplicate: false } };
    },
    async act(runId, action, actor, key, via) {
      acts.push({ runId, action, actor, key, ...(via ? { via } : {}) });
      if (control.failAct) {
        control.failAct = false;
        return { ok: false, error: { code: "unavailable", message: "factory up is stopping" } };
      }
      const earlier = byKey.get(key);
      if (earlier) return earlier;
      const approval = action.kind === "decide" ? approvals.get(action.approvalId) : undefined;
      if (action.kind !== "decide" || !approval || approval.runId !== runId)
        return { ok: false, error: { code: "not_found", message: "no such approval" } };
      const verdict = approvalPolicies({ directory: view() }).decide(
        approval.state,
        {
          approvalId: action.approvalId,
          actor,
          decision: action.decision,
          ...(action.comment === undefined ? {} : { comment: action.comment }),
          channel: via?.channel ?? "web",
          ...(via?.authenticatedBy ? { authenticatedBy: via.authenticatedBy } : {}),
          bindsTo: action.bindsTo,
          at: now(),
        },
        approval.parties,
      );
      const result: Result<void> = verdict.accepted
        ? { ok: true, value: undefined }
        : { ok: false, error: { code: verdict.code, message: verdict.message } };
      if (verdict.accepted) approval.state = verdict.state;
      byKey.set(key, result);
      return result;
    },
  };
  return { coordinator, records, submitted, acts, approvals, control };
}

// ─── The world: fake Slack, real intake and directory, the app over the socket client ────────────

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) await task();
});

async function world(options: { teams?: string[]; threads?: boolean } = {}) {
  let snapshot = team();
  let coordinatorSnapshot: DirectorySnapshot | undefined;
  const clock = fakeClock();
  const server = await fakeSocketModeServer();
  const web = await fakeWebApi(server.url);
  const api = slackWebApi({ appToken: APP_TOKEN, botToken: BOT_TOKEN, baseUrl: web.baseUrl });
  const dir = mkdtempSync(join(tmpdir(), "sf-p2-26-admissions-"));
  const intake = createPushIntake({
    sources: [
      {
        id: "slack_cmd",
        type: "slack.command",
        workflow: "dev.triage",
        filter: { command: "/factory", repo: "acme/checkout" },
      },
      {
        id: "slack_mention",
        type: "slack.app_mention",
        workflow: "dev.triage",
        filter: { repo: "acme/checkout" },
      },
    ],
  });
  if (!intake.ok) throw Error(intake.error.join(", "));
  const fake = fakeCoordinator(() => directoryView(coordinatorSnapshot ?? snapshot), clock.now);
  const links = memoryLinkCodes();
  const errors: string[] = [];
  const app = createSlackApp({
    sources: ["slack_cmd", "slack_mention"],
    ...(options.threads && { threads: { bot: "U100", bound: () => true } }),
    ...(options.teams ? { teams: options.teams } : {}),
    intake: intake.value,
    admissions: openPushAdmissionStore(join(dir, "push")),
    coordinator: fake.coordinator,
    directory: () => directoryView(snapshot),
    approvals: async (runId, approvalId) => {
      const call = ++fake.control.lookups;
      await fake.control.beforeLookup?.(call);
      const a = fake.approvals.get(approvalId);
      const item = a && a.runId === runId && a.state.status === "open" ? inboxItem(a) : undefined;
      await fake.control.afterLookup?.(call);
      return item;
    },
    outcomes: async (runId, approvalId) => {
      if (fake.control.outcome === "refuse") throw Error("store busy");
      if (fake.control.outcome === "none") return undefined;
      const a = fake.approvals.get(approvalId);
      return a && a.runId === runId ? { status: a.state.status } : undefined;
    },
    links,
    web: api,
    webBaseUrl: "https://factory.tail-test.ts.net",
    clock,
    onError: (m) => errors.push(m),
  });
  const acks: { envelope: Envelope; decision: AckDecision }[] = [];
  const client = createSocketModeClient({
    openConnection: api.openConnection,
    handle: async (envelope, receivedAt) => {
      const decision = await app.handle(envelope, receivedAt);
      acks.push({ envelope, decision });
      return decision;
    },
    clock,
    random: () => 0.5,
  });
  client.start();
  await until(() => client.connected, "hello");
  cleanup.push(async () => {
    await client.stop();
    await app.idle();
    await web.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const socket = () => {
    const c = server.live()[0];
    if (!c) throw Error("no connection");
    return c;
  };
  const acked = (id: string) => socket().received.filter((m) => m.envelope_id === id);
  /** Sends an envelope and waits until the app has answered it (acknowledged or not). */
  async function deliver(envelope: Envelope) {
    const before = acks.length;
    const ackedBefore = acked(envelope.envelope_id).length;
    socket().send(envelope);
    await until(() => acks.length > before, `answer to ${envelope.envelope_id}`);
    const decision = acks[acks.length - 1]?.decision;
    if (decision?.ack)
      await until(() => acked(envelope.envelope_id).length > ackedBefore, "ack at the server");
    await client.idle();
    await app.idle();
    return decision;
  }
  const ephemerals = () =>
    web.callsTo("chat.postEphemeral").map((c) => c.body as { user: string; text: string });
  return {
    ...fake,
    app,
    web,
    links,
    clock,
    errors,
    deliver,
    acked,
    ephemerals,
    socket,
    setDirectory(next: DirectorySnapshot) {
      snapshot = next;
    },
    /** The directory the coordinator reads in its own transaction, when it differs. */
    setCoordinatorDirectory(next: DirectorySnapshot) {
      coordinatorSnapshot = next;
    },
    snapshot: () => snapshot,
  };
}

// ─── Intake: slash commands and mentions ─────────────────────────────────────────────────────────

describe("slash commands and mentions as observations", () => {
  it("records a linked requester's command through intake, then acknowledges with a reply", async () => {
    const w = await world();
    const recorded = gate();
    w.control.recordGate = recorded.promise;
    const envelope = slashCommand(SAM, "fix the flaky checkout test");
    w.socket().send(envelope);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(w.acked(envelope.envelope_id)).toEqual([]); // not before intake records
    recorded.open();
    await until(() => w.acked(envelope.envelope_id).length === 1, "ack");
    const ack = w.acked(envelope.envelope_id)[0];
    expect(ack?.payload).toMatchObject({
      response_type: "ephemeral",
      text: expect.stringContaining("submitted as work item"),
    });
    expect(w.submitted).toHaveLength(1);
    expect(w.submitted[0]).toMatchObject({
      requester: sam,
      repo: "acme/checkout",
      workflow: "dev.triage",
      title: "fix the flaky checkout test",
    });
    // Offered to both Socket Mode sources: one matched, the other recorded as ignored.
    expect(w.records.map((r) => [r.sourceId, r.outcome, r.reason])).toEqual([
      ["slack_cmd", "matched", "source_matched"],
      ["slack_mention", "ignored", "type_mismatch"],
    ]);
    expect(w.records[0]?.deliveryId).toMatch(/^slack_cmd:/);
  });

  it("submits a redelivered command once, and acknowledges each copy", async () => {
    const w = await world();
    const first = slashCommand(SAM, "bump the SDK", { triggerId: "1000.2000.same" });
    const retry = { ...first, envelope_id: "test-envelope-redelivered", retry_attempt: 1 };
    await w.deliver(first);
    await w.deliver(retry);
    expect(w.acked(first.envelope_id)).toHaveLength(1);
    expect(w.acked(retry.envelope_id)).toHaveLength(1);
    expect(w.submitted).toHaveLength(1);
  });

  it("leaves a delivery unacknowledged when the coordinator can't record it, and finishes it on redelivery", async () => {
    const w = await world();
    w.control.failRecord = true;
    const envelope = slashCommand(SAM, "rotate the logs");
    expect(await w.deliver(envelope)).toEqual({ ack: false, reason: "intake: unavailable" });
    expect(w.acked(envelope.envelope_id)).toEqual([]);
    expect(w.submitted).toHaveLength(0);
    w.control.failRecord = false;
    await w.deliver({ ...envelope, retry_attempt: 1 });
    expect(w.acked(envelope.envelope_id)).toHaveLength(1);
    expect(w.submitted).toHaveLength(1);
  });

  it("rejects an unlinked Slack user's command and offers the link", async () => {
    const w = await world();
    const envelope = slashCommand(STRANGER, "deploy everything");
    await w.deliver(envelope);
    expect(w.submitted).toHaveLength(0);
    expect(w.records[0]).toMatchObject({ outcome: "rejected", reason: "requester_not_admitted" });
    expect(w.acked(envelope.envelope_id)[0]?.payload).toMatchObject({
      text: expect.stringContaining("/factory link"),
    });
  });

  it("tells a linked user without the requester role why nothing started", async () => {
    const w = await world();
    const envelope = slashCommand(DEV, "refactor billing");
    await w.deliver(envelope);
    expect(w.submitted).toHaveLength(0);
    expect(w.acked(envelope.envelope_id)[0]?.payload).toMatchObject({
      text: expect.stringContaining("requester role"),
    });
  });

  it("replies through chat.postEphemeral when Slack takes no response payload", async () => {
    const w = await world();
    const envelope = slashCommand(SAM, "triage the alerts", { acceptsResponse: false });
    await w.deliver(envelope);
    expect(w.acked(envelope.envelope_id)).toEqual([{ envelope_id: envelope.envelope_id }]);
    expect(w.ephemerals()).toEqual([
      expect.objectContaining({
        channel: CHANNEL,
        user: SAM,
        text: expect.stringContaining("Got it"),
      }),
    ]);
    expect(w.web.callsTo("chat.postEphemeral")[0]?.authorization).toBe(`Bearer ${BOT_TOKEN}`);
  });

  it("records an app mention under its event_id, once across redeliveries", async () => {
    const w = await world();
    const mention = appMention(SAM, "look at the 500s", "Ev0MENTION1");
    await w.deliver(mention);
    await w.deliver({ ...mention, envelope_id: "test-envelope-mention-retry" });
    expect(w.records.map((r) => r.deliveryId)).toEqual([
      "slack_cmd:Ev0MENTION1",
      "slack_mention:Ev0MENTION1",
    ]);
    expect(w.submitted).toHaveLength(1);
    expect(w.submitted[0]?.source.deliveryId).toBe("slack_mention:Ev0MENTION1");
  });

  it("drops envelopes from a workspace the factory doesn't serve", async () => {
    const w = await world({ teams: [TEAM] });
    const envelope = slashCommand(SAM, "fix it", { team: "T0OTHER1" });
    await w.deliver(envelope);
    expect(w.acked(envelope.envelope_id)).toHaveLength(1);
    expect(w.records).toEqual([]);
    expect(w.errors).toEqual([expect.stringContaining("workspace")]);
  });
});

// ─── /factory link ───────────────────────────────────────────────────────────────────────────────

describe("/factory link", () => {
  it("gives an unlinked user a one-time code that redeems to their Slack identity", async () => {
    const w = await world();
    const envelope = slashCommand(STRANGER, "link");
    await w.deliver(envelope);
    const text = String(replyText(w.acked(envelope.envelope_id)[0]));
    expect(text).toContain("https://factory.tail-test.ts.net/link");
    const code = /\*([0-9A-Z]{5}-[0-9A-Z]{5})\*/.exec(text)?.[1];
    expect(code).toBeDefined();
    expect(w.records).toEqual([]); // not intake
    expect(w.links.redeem(code ?? "", w.clock.now())).toEqual(slack(STRANGER));
    expect(w.links.redeem(code ?? "", w.clock.now())).toBeUndefined(); // single use
  });

  it("gives no code for an identity already linked", async () => {
    const w = await world();
    const envelope = slashCommand(PRIYA, "link");
    await w.deliver(envelope);
    expect(replyText(w.acked(envelope.envelope_id)[0])).toContain("already linked to priya.nair");
  });

  it("answers help without recording anything", async () => {
    const w = await world();
    const envelope = slashCommand(SAM, "");
    await w.deliver(envelope);
    expect(replyText(w.acked(envelope.envelope_id)[0])).toContain("/factory link");
    expect(w.records).toEqual([]);
  });
});

// ─── Approval cards ──────────────────────────────────────────────────────────────────────────────

describe("approval cards", () => {
  async function withApproval(tier: RiskTier = "low", requester: Principal = sam, required = 1) {
    const w = await world();
    const approval = openApproval("apr_1", "run_1", requester, tier, required);
    w.approvals.set("apr_1", approval);
    const posted = await w.app.postApproval(CHANNEL, inboxItem(approval));
    if (!posted.ok) throw Error(posted.error);
    const value = encodeCardValue({ v: 1, run: "run_1", approval: "apr_1", bindsTo });
    return { w, approval, value, ts: posted.value.ts };
  }

  it("leaves the thread card to its publisher while refreshing the separate Inbox card", async () => {
    const w = await world({ threads: true });
    const a = openApproval("apr_1", "run_1", sam, "low", 1);
    w.approvals.set("apr_1", a);
    const vote = {
      key: "vote",
      run: "run_1",
      approval: "apr_1",
      actor: dev,
      identity: slack(DEV),
      bindsTo,
    };
    await Promise.all(
      [true, false].map((thread) =>
        w.app.refreshApproval({
          ...vote,
          card: { channel: CHANNEL, title: "Approval", ts: thread ? "1.001" : "1.002", thread },
        }),
      ),
    );
    expect(w.web.callsTo("chat.update").map((c) => (c.body as { ts: string }).ts)).toEqual([
      "1.002",
    ]);
  });
  it("posts a low-tier card with an Approve button, and an eligible approver's tap decides it via slack", async () => {
    const { w, approval, value, ts } = await withApproval();
    const post = w.web.callsTo("chat.postMessage")[0]?.body as { blocks: unknown[]; text: string };
    expect(JSON.stringify(post.blocks)).toContain('"action_id":"factory.approve"');
    expect(post.text).toContain("&lt;!channel&gt;");

    const click = approveClick(DEV, value, { messageTs: ts });
    await w.deliver(click);
    expect(w.acked(click.envelope_id)).toEqual([{ envelope_id: click.envelope_id }]);
    expect(w.acts).toEqual([
      {
        runId: "run_1",
        action: { kind: "decide", approvalId: "apr_1", decision: "approve", bindsTo },
        actor: dev,
        key: expect.stringMatching(/^slack\.[0-9a-f]{40}$/),
        via: { channel: "slack", authenticatedBy: slack(DEV) },
      },
    ]);
    expect(approval.state.status).toBe("satisfied");
    const update = w.web.callsTo("chat.update")[0]?.body as {
      channel: string;
      ts: string;
      text: string;
    };
    expect(update).toMatchObject({
      channel: CHANNEL,
      ts,
      text: expect.stringContaining(`<@${DEV}>`),
    });
  });

  type Update = { channel: string; ts: string; text: string; blocks: unknown[] };
  const updates = (w: Awaited<ReturnType<typeof world>>) =>
    w.web.callsTo("chat.update").map((c) => c.body as Update);
  const actionable = (u: Update | undefined) =>
    JSON.stringify(u?.blocks ?? []).includes('"action_id":"factory.approve"');

  it("keeps a two-person approval's card open after the first vote, and closes it on the second", async () => {
    const { w, approval, value, ts } = await withApproval("low", sam, 2);
    const first = approveClick(DEV, value, { messageTs: ts, actionTs: "1795600001.000001" });
    await w.deliver(first);
    expect(approval.state.status).toBe("open");
    const progress = updates(w)[0];
    expect(progress).toMatchObject({ channel: CHANNEL, ts });
    expect(actionable(progress)).toBe(true); // the button stays, so the second vote can be cast
    expect(progress?.text).toContain("1 of 2");
    expect(progress?.text).not.toMatch(/^Approved/);
    expect(JSON.stringify(progress?.blocks)).toContain(`Approved by <@${DEV}>`);
    expect(JSON.stringify(progress?.blocks)).toContain("1 of 2");

    const second = approveClick(PRIYA, value, { messageTs: ts, actionTs: "1795600002.000001" });
    await w.deliver(second);
    expect(w.acts.map((a) => a.actor)).toEqual([dev, priya]);
    expect(approval.state.status).toBe("satisfied");
    const final = updates(w)[1];
    expect(updates(w)).toHaveLength(2);
    expect(actionable(final)).toBe(false);
    expect(final?.text).toContain(`Approved by <@${PRIYA}>`);
    expect(w.ephemerals()).toEqual([]);
  });

  it("never reopens a closed card when an earlier vote's read answers last", async () => {
    const { w, approval, value, ts } = await withApproval("low", sam, 2);
    const held = gate();
    // Lookups: 1 and 2 are Dev's (before and after the vote). Hold Dev's second read, taken
    // while one vote of two was in, until Priya's vote has closed the approval.
    w.control.afterLookup = async (call) => {
      if (call === 2) await held.promise;
    };
    const first = approveClick(DEV, value, { messageTs: ts, actionTs: "1795600001.000001" });
    w.socket().send(first);
    await until(() => w.control.lookups === 2, "Dev's read after the vote");
    const second = approveClick(PRIYA, value, { messageTs: ts, actionTs: "1795600002.000001" });
    // Not `deliver`: it waits for every envelope in flight, and Dev's is held.
    w.socket().send(second);
    await until(() => w.acked(second.envelope_id).length === 1, "Priya's ack");
    await until(() => updates(w).length === 1, "the final card");
    expect(approval.state.status).toBe("satisfied");
    held.open();
    await until(() => w.acked(first.envelope_id).length === 1, "Dev's ack");
    await w.app.idle();
    const sent = updates(w);
    expect(sent.length).toBeGreaterThan(0);
    expect(actionable(sent.at(-1))).toBe(false);
    expect(sent.at(-1)?.text).toContain("Approved by");
  });

  describe("when the requester withdraws between a vote and its re-read (R2d N12)", () => {
    /**
     * A two-person approval: Dev's Slack vote is the first of two, and before the app reads the
     * approval again the requester withdraws it on the web (a rejection with a reason), through the
     * same coordinator and the real approval policies. The approval is gone from the Inbox at the
     * re-read, rejected, not approved.
     */
    async function withdrawnAfterVote(outcome?: "refuse" | "none") {
      const { w, approval, value, ts } = await withApproval("low", sam, 2);
      if (outcome) w.control.outcome = outcome;
      w.control.beforeLookup = async (call) => {
        // Lookups: 1 is Dev's before the vote, 2 is Dev's re-read after it.
        if (call !== 2) return;
        expect(approval.state.status).toBe("open");
        expect(approval.state.decisions).toHaveLength(1);
        const withdrawn = await w.coordinator.act(
          "run_1",
          {
            kind: "decide",
            approvalId: "apr_1",
            decision: "reject",
            bindsTo,
            comment: "Withdrawn: the totals need correcting first.",
          },
          sam,
          "web-withdraw-1",
          { channel: "web", authenticatedBy: slack(SAM) },
        );
        expect(withdrawn).toEqual({ ok: true, value: undefined });
      };
      const click = approveClick(DEV, value, { messageTs: ts, actionTs: "1795600001.000001" });
      await w.deliver(click);
      await w.app.idle();
      expect(w.acked(click.envelope_id)).toHaveLength(1);
      expect(w.control.lookups).toBe(2);
      const final = updates(w).at(-1);
      expect(updates(w)).toHaveLength(1);
      expect(actionable(final)).toBe(false);
      return { w, approval, final, all: `${final?.text} ${JSON.stringify(final?.blocks)}` };
    }

    it("closes the card as rejected, as recorded, never as approved", async () => {
      const { approval, final, all } = await withdrawnAfterVote();
      expect(approval.state.status).toBe("rejected");
      expect(final?.text).toMatch(/^Rejected: /);
      expect(all).not.toMatch(/Approved/);
      expect(all).toContain(`<@${DEV}>'s vote was recorded`);
      expect(all).toContain("https://factory.tail-test.ts.net/runs/run_1");
    });

    it("closes it with neutral text when the outcome can't be read, or isn't there", async () => {
      for (const outcome of ["refuse", "none"] as const) {
        const { w, approval, final, all } = await withdrawnAfterVote(outcome);
        expect(approval.state.status).toBe("rejected");
        expect(final?.text).toMatch(/^No longer waiting: /);
        expect(all).not.toMatch(/Approved|Rejected/);
        expect(all).toContain("The outcome is in the factory");
        expect(w.errors.some((e) => e.includes("couldn't be read"))).toBe(outcome === "refuse");
      }
    });
  });

  it("lands a redelivered tap once", async () => {
    const { w, value } = await withApproval();
    const click = approveClick(DEV, value);
    await w.deliver(click);
    await w.deliver({ ...click, envelope_id: "test-envelope-click-retry" });
    expect(w.acked("test-envelope-click-retry")).toHaveLength(1);
    expect(w.acts).toHaveLength(1);
    expect(w.ephemerals()).toEqual([]);
    expect(w.web.callsTo("chat.update")).toHaveLength(1);
  });

  it("leaves a tap the coordinator couldn't take yet unacknowledged, so its redelivery lands once (P2-R3f M4)", async () => {
    const { w, approval, value } = await withApproval();
    const click = approveClick(DEV, value);
    w.control.failAct = true;
    await w.deliver(click);
    // Not acknowledged: Slack delivers it again, and it isn't remembered as answered.
    expect(w.acked(click.envelope_id)).toEqual([]);
    expect(approval.state.decisions).toEqual([]);
    await w.deliver({ ...click, envelope_id: "test-envelope-click-again" });
    expect(w.acked("test-envelope-click-again")).toHaveLength(1);
    expect(approval.state.decisions).toHaveLength(1);
  });

  it("refuses self-approval: the requester's own tap is excluded by the coordinator", async () => {
    const { w, approval, value } = await withApproval("low", priya);
    const click = approveClick(PRIYA, value);
    await w.deliver(click);
    expect(w.acked(click.envelope_id)).toHaveLength(1);
    expect(w.acts.map((a) => a.actor)).toEqual([priya]);
    expect(approval.state.status).toBe("open");
    expect(approval.state.decisions).toEqual([]);
    expect(w.ephemerals()).toEqual([
      expect.objectContaining({
        user: PRIYA,
        text: expect.stringMatching(/didn't accept.*excluded as requester/),
      }),
    ]);
    expect(w.web.callsTo("chat.update")).toEqual([]);
  });

  it("refuses a Slack user bound to nobody without calling the coordinator, and offers the link", async () => {
    const { w, approval, value } = await withApproval();
    const click = approveClick(STRANGER, value);
    await w.deliver(click);
    expect(w.acked(click.envelope_id)).toHaveLength(1);
    expect(w.acts).toEqual([]);
    expect(approval.state.status).toBe("open");
    expect(w.ephemerals()).toEqual([
      expect.objectContaining({ user: STRANGER, text: expect.stringContaining("/factory link") }),
    ]);
  });

  it("acts as whoever the identity names now: an identity moved off an approver can't approve for them", async () => {
    const { w, approval, value } = await withApproval();
    w.setDirectory(moved(w.snapshot()));
    w.setCoordinatorDirectory(moved(team()));
    const click = approveClick(PRIYA, value);
    await w.deliver(click);
    expect(w.acts.map((a) => a.actor)).toEqual([newHire]); // never priya
    expect(approval.state.status).toBe("open");
    expect(w.ephemerals()[0]?.text).toMatch(/didn't accept/);
  });

  it("refuses when the identity moved between the tap and the coordinator's transaction", async () => {
    const { w, approval, value } = await withApproval();
    w.setCoordinatorDirectory(moved(team())); // the app still sees priya
    const click = approveClick(PRIYA, value);
    await w.deliver(click);
    expect(w.acts.map((a) => a.actor)).toEqual([priya]);
    expect(approval.state.status).toBe("open");
    expect(w.ephemerals()[0]?.text).toContain("no longer names this actor");
  });

  it("excludes a rebound identity from its old owner's run: the past only excludes", async () => {
    // Priya requested the run; her Slack identity now belongs to Dev, an approver.
    const { w, approval, value } = await withApproval("low", priya);
    const rebound = (s: DirectorySnapshot) =>
      apply(apply(s, { kind: "unbind_identity", id: priya.id, identity: slack(PRIYA) }), {
        kind: "bind_identity",
        id: dev.id,
        identity: slack(PRIYA),
      });
    w.setDirectory(rebound(w.snapshot()));
    w.setCoordinatorDirectory(rebound(team()));
    const click = approveClick(PRIYA, value);
    await w.deliver(click);
    expect(w.acts.map((a) => a.actor)).toEqual([dev]);
    expect(approval.state.status).toBe("open");
    expect(w.ephemerals()[0]?.text).toMatch(/excluded/);
  });

  it("shows a high-tier approval as a web link, and never decides one from Slack", async () => {
    const { w, approval, value } = await withApproval("high");
    const post = w.web.callsTo("chat.postMessage")[0]?.body as { blocks: unknown[] };
    const blocks = JSON.stringify(post.blocks);
    expect(blocks).not.toContain("factory.approve");
    expect(blocks).toContain("https://factory.tail-test.ts.net/runs/run_1");
    // A tap on an old or crafted button for the same approval is refused before the coordinator.
    const click = approveClick(DEV, value);
    await w.deliver(click);
    expect(w.acts).toEqual([]);
    expect(approval.state.status).toBe("open");
    expect(w.ephemerals()[0]?.text).toContain("on the web");
  });

  it("refuses a decision on a stale card through the coordinator's binding check", async () => {
    const { w, approval } = await withApproval();
    const stale = encodeCardValue({
      v: 1,
      run: "run_1",
      approval: "apr_1",
      bindsTo: [{ name: "change", hash: NEWER }],
    });
    const click = approveClick(DEV, stale);
    await w.deliver(click);
    expect(approval.state.status).toBe("open");
    expect(w.ephemerals()[0]?.text).toContain("different version");
  });

  it("says when the approval is no longer waiting", async () => {
    const { w, approval, value } = await withApproval();
    approval.state = { ...approval.state, status: "rejected" };
    const click = approveClick(DEV, value);
    await w.deliver(click);
    expect(w.acts).toEqual([]);
    expect(w.ephemerals()[0]?.text).toContain("no longer waiting");
  });

  it("escapes titles in mrkdwn so a card can't mention @channel", () => {
    const card = approvalCard(inboxItem(openApproval("apr_9", "run_9", sam, "low")), {
      webBaseUrl: "https://factory.tail-test.ts.net/",
    });
    const mrkdwn: string[] = [];
    JSON.stringify(card.blocks, (_key, value) => {
      if (value && value.type === "mrkdwn") mrkdwn.push(value.text);
      if (value && value.type === "plain_text") expect(typeof value.text).toBe("string");
      return value;
    });
    expect(mrkdwn.join("\n")).not.toContain("<!channel>");
    expect(card.text).not.toContain("<!channel>");
  });
});
