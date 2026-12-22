import { API_ROUTES, type FactoryEvent, validate } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { DEMO_AGENT_RUN, demoAgent } from "../src/demo-agent.ts";
import { memorySource, toEvents } from "../src/index.ts";
import { demoApp, demoLive, NOW, OWNER } from "./helpers.ts";

function recording() {
  const { seed, live } = demoAgent(NOW, OWNER);
  return toEvents([...seed, ...live.map((fact, i) => ({ ...fact, at: NOW + i * 1000 }))]);
}

describe("agent runs", () => {
  it("replays a complete recorded run into the rail, artifacts, approval history, and spend", async () => {
    const events = recording();
    const source = memorySource(events, { now: () => NOW });
    const detail = await source.getRun(DEMO_AGENT_RUN);
    expect(detail?.workItem).toMatchObject({ class: "feature", riskTier: "medium" });
    expect(detail?.run).toMatchObject({
      status: "awaiting_approval",
      currentStage: "review",
      approvals: { required: 1, received: 0, eligible: [OWNER] },
      cost: { usd: 0.41, inputTokens: 12_000, outputTokens: 2_500 },
      time: { activeMs: 253_000, wallMs: 14_401_000 },
    });
    expect(detail?.estimate?.usd.expected).toBe(0.5);
    expect(detail?.run.stages.map(({ id, state }) => [id, state])).toEqual([
      ["triage", "done"],
      ["plan", "done"],
      ["plan_review", "done"],
      ["implement", "done"],
      ["verify", "done"],
      ["open_pr", "done"],
      ["review", "waiting"],
      ["mark_ready", "pending"],
      ["merge", "pending"],
    ]);
    expect(detail?.artifacts?.map(({ name }) => name)).toEqual(["triage", "spec", "change"]);
    expect(detail?.artifacts?.at(-1)).toMatchObject({
      git: { ref: "refs/heads/factory/r_demoagent/implement", repo: "example/webhooks" },
      pullRequest: { number: 936, url: "https://github.com/example/webhooks/pull/936" },
    });
    expect(detail?.run.artifact?.git?.pullRequest?.number).toBe(936);
    expect(detail?.approvals?.[0]).toMatchObject({
      status: "satisfied",
      decisions: [{ actor: { id: OWNER.id }, decision: "approve" }],
      quorum: [{ group: "owner", approvals: 1 }],
      viewer: { canDecide: false, refusal: "already_decided" },
    });
    expect(detail?.approvals?.[1]?.viewer).toEqual({ canDecide: true });
    expect(detail?.evidence).toHaveLength(1);
    expect(detail?.evidence[0]?.readiness?.state).toBe("ready");
    expect(validate("EvidenceCard", detail?.evidence[0]).ok).toBe(true);
    expect(validate("RunSummary", detail?.run).ok).toBe(true);
    const inbox = await source.inbox();
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      kind: "approval",
      mine: true,
      approval: { approvalId: "demo-change-review" },
    });
    expect(validate("InboxItem", inbox[0]).ok).toBe(true);
  });

  it("shows a queued merge in the runs list until the forge resolves it", async () => {
    const runId = DEMO_AGENT_RUN;
    const fact = {
      stream: `run:${runId}`,
      at: NOW,
      actor: {
        kind: "effector" as const,
        name: "github.merge_pull_request",
        approvalId: "demo-change-review",
      },
      typeVersion: 1 as const,
    };
    const source = memorySource(recording());
    source.append(
      toEvents(
        [
          {
            ...fact,
            type: "run.status_changed",
            payload: { runId, from: "approved", to: "applying", reason: "effect_started" },
          },
          {
            ...fact,
            type: "effect.succeeded",
            payload: {
              runId,
              effect: "github.merge_pull_request",
              kind: "effector",
              idempotencyKey: `${runId}:merge:1:github.merge_pull_request`,
              result: { status: "queued", number: 936 },
            },
          },
        ],
        "merge",
      ),
    );
    expect((await source.listRuns())[0]).toMatchObject({
      status: "applying",
      reason: "merge_queued",
      detail: "Pull request #936 is waiting in the merge queue.",
    });
    source.append(
      toEvents(
        [
          {
            ...fact,
            actor: { kind: "system", component: "observer" },
            type: "change.resolved",
            payload: { runId, resolution: "merged", headSha: "a".repeat(40), observedVia: "poll" },
          },
        ],
        "resolution",
      ),
    );
    expect((await source.listRuns())[0]?.reason).toBe("effect_started");
  });

  it("never lists or serves an agent's resume bundle", async () => {
    const { seed, live } = demoAgent(NOW, OWNER);
    const facts = [...seed, ...live.map((fact, i) => ({ ...fact, at: NOW + i * 1000 }))];
    const recorded = facts.find((f) => f.type === "artifact.recorded");
    if (!recorded) throw new Error("the demo records no artifact");
    const manifest = (recorded.payload as { manifest: Record<string, unknown> }).manifest;
    const hash = `sha256:${"7".repeat(64)}`;
    const resume = {
      ...recorded,
      payload: { manifest: { ...manifest, name: "session", type: "harness/resume", hash } },
    };
    const source = memorySource(toEvents([...facts, resume]));
    const detail = await source.getRun(DEMO_AGENT_RUN);
    expect(detail?.artifacts?.map(({ name }) => name)).toEqual(["triage", "spec", "change"]);
    expect(await source.referencesBlob(hash)).toBe(false);
  });

  it("shows the plan review while open and distinguishes excluded and ineligible viewers", async () => {
    const events = recording();
    const decision = events.findIndex((event) => event.type === "approval.decided");
    const source = memorySource(events.slice(0, decision), { now: () => NOW });
    expect((await source.inbox())[0]).toMatchObject({
      kind: "approval",
      approval: { approving: [{ type: "text/spec" }] },
    });
    const item = (await source.getRun(DEMO_AGENT_RUN))?.workItem;
    const excluded = item?.requester;
    expect(excluded).toBeDefined();
    const outsider = { kind: "user" as const, id: "outsider" };
    const viewer = async (principal: typeof outsider | typeof excluded) =>
      (await source.getRun(DEMO_AGENT_RUN, principal))?.approvals?.[0]?.viewer;
    // The requester is excluded from deciding, but may withdraw their own request.
    expect(await viewer(excluded)).toEqual({
      canDecide: false,
      refusal: "separation_of_duties",
      canWithdraw: true,
    });
    expect(await viewer(outsider)).toEqual({ canDecide: false, refusal: "not_eligible" });
    expect((await source.inbox(outsider))[0]?.mine).toBe(false);
  });

  it("keeps the bound artifact versions and clears questions when answered", async () => {
    const { seed } = demoAgent(NOW, OWNER);
    const original = recording().find(
      (e): e is Extract<FactoryEvent, { type: "artifact.recorded"; typeVersion: 1 }> =>
        e.type === "artifact.recorded" && e.typeVersion === 1 && e.payload.manifest.name === "spec",
    )?.payload.manifest;
    if (!original) throw new Error("missing plan fixture");
    const hash = `sha256:${"f".repeat(64)}`;
    const stage = { id: "plan", attempt: 2 };
    const runId = DEMO_AGENT_RUN;
    const stream = `run:${runId}`;
    const system = { kind: "system" as const, component: "coordinator" };
    const source = memorySource(
      toEvents([
        ...seed,
        {
          stream,
          actor: system,
          at: NOW,
          type: "artifact.recorded",
          typeVersion: 1,
          payload: {
            manifest: {
              ...original,
              hash,
              supersedes: original.hash,
              producedBy: { runId, stage },
            },
          },
        },
        {
          stream,
          actor: system,
          at: NOW,
          type: "run.input_requested",
          typeVersion: 1,
          payload: {
            runId,
            stage,
            questionId: "demo-question",
            question: "How many attempts?",
            options: ["10", "20"],
          },
        },
        {
          stream,
          actor: system,
          at: NOW,
          type: "run.status_changed",
          typeVersion: 1,
          payload: {
            runId,
            stage,
            from: "verifying",
            to: "awaiting_input",
            reason: "question_asked",
            waiting: { owner: OWNER, deadline: new Date(NOW + 1000).toISOString() },
          },
        },
      ]),
    );
    const detail = await source.getRun(runId);
    expect(detail?.artifacts?.find((a) => a.hash === original.hash)?.supersededBy).toBe(hash);
    expect(detail?.question).toMatchObject({ questionId: "demo-question", owner: OWNER });
    expect((await source.inbox())[0]).toMatchObject({
      kind: "question",
      question: { text: "How many attempts?" },
    });
    source.append(
      toEvents(
        [
          {
            stream,
            actor: { kind: "user", id: OWNER.id },
            at: NOW,
            type: "run.input_received",
            typeVersion: 1,
            payload: { runId, questionId: "demo-question", answer: "20" },
          },
        ],
        "answer",
      ),
    );
    expect((await source.getRun(runId))?.question).toBeUndefined();
    expect(await source.inbox()).toEqual([]);
    source.append(
      toEvents(
        [
          {
            stream,
            actor: system,
            at: NOW + 4 * 60 * 60_000,
            type: "run.status_changed",
            typeVersion: 1,
            payload: {
              runId,
              stage,
              from: "awaiting_input",
              to: "blocked",
              reason: "budget_exceeded",
              blocked: {},
              waiting: { owner: OWNER, deadline: new Date(NOW + 1000).toISOString() },
            },
          },
        ],
        "block",
      ),
    );
    expect((await source.inbox())[0]).toMatchObject({
      kind: "blocked",
      why: "Time limit reached (480 of 480 minutes).",
      blocked: { reason: "budget_exceeded" },
    });
  });
});

it("the combined demo adds a review to the inbox live and serves its plan blob", async () => {
  const { source, request } = demoApp({ blobs: demoAgent(NOW, OWNER).blobs });
  expect((await source.inbox()).some((item) => item.run.id === DEMO_AGENT_RUN)).toBe(false);
  source.append(demoLive());
  expect((await source.inbox()).find((item) => item.run.id === DEMO_AGENT_RUN)).toMatchObject({
    kind: "approval",
    mine: true,
    owner: OWNER,
  });
  const plan = (await source.getRun(DEMO_AGENT_RUN))?.artifacts?.find(
    (item) => item.type === "text/spec",
  );
  expect(plan).toBeDefined();
  const blob = await request(API_ROUTES.blob.replace(":hash", plan?.hash ?? ""));
  expect(blob.status).toBe(200);
  expect(blob.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
  expect(await blob.text()).toMatch(/^# Show webhook delivery attempts/);
});

describe("opt-in Slack triage subjects", () => {
  function waiting() {
    const events = recording();
    const i = events.findIndex((e) => e.type === "approval.decided");
    const pending = events.slice(0, i);
    const created = pending.find((e) => e.type === "work_item.created");
    if (created?.type !== "work_item.created") throw Error("Missing work item");
    created.payload.workItem.source = { type: "slack.app_mention", externalId: "Ev100" };
    created.payload.workItem.title = "Could you please fix that?";
    return pending;
  }

  it("keeps the original event and applies one subject to run, inbox and work item views", async () => {
    const events = waiting();
    const source = memorySource(events, { owner: OWNER, now: () => NOW });
    const message = "Could you please fix that?";
    const title = "Show recent webhook delivery attempts";
    expect((await source.listRuns())[0]?.workItem.title).toBe(message);
    let loads = 0;
    const subject = source.useTriageTitles?.(async () => {
      loads++;
      return title;
    });
    const run = (await source.listRuns())[0];
    if (!run) throw Error("run");
    expect(run.workItem.title).toBe(title);
    expect(await subject?.(run.id)).toBe(title);
    const detail = await source.getRun(run.id);
    expect(detail?.workItem?.title).toBe(title);
    expect(detail?.run.workItem.title).toBe(title);
    expect((await source.listWorkItems())[0]?.workItem.title).toBe(title);
    expect((await source.inbox())[0]?.title).toBe(title);
    expect(loads).toBe(1);
    const original = events.find((e) => e.type === "work_item.created");
    expect(original?.type === "work_item.created" && original.payload.workItem.title).toBe(message);
    source.useTriageTitles?.(async () => {
      throw Error("blob unavailable");
    });
    expect((await source.listRuns())[0]?.workItem.title).toBe(message);
  });

  it("does not resolve restricted artifacts or override issue titles", async () => {
    const events = waiting();
    for (const event of events)
      if (
        event.type === "artifact.recorded" &&
        event.typeVersion === 1 &&
        event.payload.manifest.name === "triage"
      )
        event.payload.manifest.sensitivity = "restricted";
    for (const data of [events, recording()]) {
      const source = memorySource(data, { owner: OWNER, now: () => NOW });
      let loaded = false;
      source.useTriageTitles?.(async () => {
        loaded = true;
        return "Wrong title";
      });
      const runs = await source.listRuns();
      expect(runs[0]?.workItem.title).not.toBe("Wrong title");
      expect(loaded).toBe(false);
    }
  });
});
