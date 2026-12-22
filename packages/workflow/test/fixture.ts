import type {
  DecisionAuthoritySnapshot,
  FactoryEvent,
  Principal,
  RunActionRequest,
} from "@agentrail/contracts";
import { validate } from "@agentrail/contracts";
import type { EngineOptions, Json } from "@agentrail/core";
import type { EventStore } from "@agentrail/store";
import {
  type AgentScript,
  type ApprovalPolicies,
  type AuditAdmission,
  type BudgetPolicy,
  type ChangeStats,
  type CompiledFactory,
  type CostEstimator,
  compileFactory,
  createCoordinator,
  createScheduler,
  type Effector,
  type EffectScript,
  type FactoryDocument,
  type GateScript,
  hashBytes,
  type LoadAgent,
  memoryBlobStore,
  memoryStore,
  NO_CHANGE,
  type ObserverScript,
  type RunView,
  replayStore,
  type SchedulerOptions,
  type ScriptedEffectors,
  SIMULATED,
  scriptedEffectors,
  scriptedExecutor,
  scriptedGates,
  scriptedObserver,
  simpleApprovalPolicies,
  simpleBudgetPolicy,
  type TriageResult,
  type WorkflowEngineOptions,
  type WorkItemRequest,
  workflowEngine,
} from "../src/index.ts";

export const REPO = "acme/app";
export const { owner, reviewer, requester, agent } = SIMULATED;
export const second: Principal = { kind: "user", id: "second-reviewer" };
export const START = Date.parse("2026-11-25T10:00:00.000Z");

export const loadAgent: LoadAgent = (name) => ({
  ok: true,
  value: {
    meta: { name, description: `The ${name} agent.` },
    instructions: `You are the ${name} agent.`,
    digest: hashBytes(`agent:${name}`),
  },
});

export const factoryYaml = (extra: Record<string, unknown> = {}): FactoryDocument => ({
  file: ".factory/factory.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "Factory",
    metadata: { name: "acme" },
    spec: {
      intake: {
        sources: [
          {
            id: "issues",
            type: "github.issue",
            filter: { label: "factory" },
            workflow: "dev.issue-to-pr",
          },
        ],
      },
      pools: {
        local: { providers: [{ type: "docker", isolation: "container" }], max_concurrent_runs: 2 },
      },
      routing: [{ default: "local" }],
      defaults: { runner: "default", harness: "claude-code" },
      ...extra,
    },
  },
});

export const runnerYaml: FactoryDocument = {
  file: ".factory/runners/default.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "Runner",
    metadata: { name: "default" },
    spec: { environment: { image: "node:24" }, verify_commands: { test: "bun test" } },
  },
};

export async function compileWith(docs: FactoryDocument[] = []): Promise<CompiledFactory> {
  const compiled = await compileFactory([factoryYaml(), runnerYaml, ...docs], { loadAgent });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error, null, 2));
  return compiled.value;
}

export type SetupOptions = {
  docs?: FactoryDocument[];
  factory?: CompiledFactory;
  agents?: Record<string, AgentScript[]>;
  triage?: Partial<TriageResult>;
  gates?: GateScript[];
  /** Gate passes per stage (`<stage id>.<branch>` for a fanout's branch), taken before `gates`. */
  gatesByStage?: Record<string, GateScript[]>;
  /** The workflow whose gate specs the scripted gates record kinds and enforcement from. */
  specsFrom?: string;
  /** What each attempt says it did, per agent stage or `<stage id>.<branch>`. */
  summaries?: Record<string, string>;
  effects?: Record<string, EffectScript[]>;
  change?: ChangeStats;
  approvals?: ApprovalPolicies;
  approvers?: Principal[];
  budget?: BudgetPolicy;
  store?: EventStore;
  blobs?: ReturnType<typeof memoryBlobStore>;
  workerId?: string;
  leaseTtlMs?: number;
  heartbeatMs?: number;
  /** Replaces the change's statistics lookup (a slow one, for lease tests). Gets the clock. */
  describeChange?: (clock: { now: number }) => Promise<ChangeStats>;
  costUsd?: number;
  /**
   * The cost estimate's expected value for each run the coordinator submits, from history (so a
   * $0 one is an estimate). Default $2, from list prices until there is history.
   */
  expectedUsd?: number;
  overrideActors?: Principal[];
  recordGates?: boolean;
  transcripts?: boolean;
  /** What the forge shows after the merge. Default: merged, checks pass, no revert. */
  observer?: ObserverScript;
  /** Leave the scheduler without a forge observer. */
  noObserver?: boolean;
  /** The forge the scripted observer reads (default: GitHub's, as `factory up`'s). */
  observerForge?: string;
  /** Effectors other than the scripted ones (a fake forge's). `t.effectors` is then these. */
  effectors?: Effector[];
  /** The wall clock to share, for a restart on the same store. Default: a new one at `START`. */
  clock?: { now: number };
  /** The core engine's options, such as a fake monotonic clock (ADR-0018's waits). */
  core?: EngineOptions;
  effectRetries?: { max: number; backoffMs: number };
  /** Phase 2 scheduler options (the dispatcher's access, an in-process worker or none). */
  scheduler?: Partial<SchedulerOptions>;
  /** Phase 2 engine options (the connection preflight, the team's directory). */
  engine?: Partial<WorkflowEngineOptions>;
  /** Phase 4 audit sampling configuration for earned-autonomy tests. */
  auditAdmission?: AuditAdmission;
};

export async function setup(options: SetupOptions = {}) {
  const clock = options.clock ?? { now: START };
  const blobs = options.blobs ?? memoryBlobStore();
  const store = options.store ?? memoryStore();
  const effectors = (options.effectors ??
    scriptedEffectors(options.effects ?? {})) as ScriptedEffectors;
  const factory = options.factory ?? (await compileWith(options.docs));
  const engine = workflowEngine({
    store,
    node: "local",
    blobs,
    approvals:
      options.approvals ?? simpleApprovalPolicies({ approvers: options.approvers ?? [reviewer] }),
    budget: options.budget ?? simpleBudgetPolicy(),
    effectors,
    identity: { owner, agent, overrideActors: options.overrideActors ?? [owner] },
    ...(options.core ? { core: options.core } : {}),
    ...(options.effectRetries ? { effectRetries: options.effectRetries } : {}),
    describeChange: async () =>
      options.describeChange
        ? options.describeChange(clock)
        : (options.change ?? { paths: ["src/parser.ts"], linesChanged: 12, filesChanged: 1 }),
    clock: () => clock.now,
    ...options.engine,
  });
  const executor = scriptedExecutor({
    blobs,
    ...(options.agents ? { script: options.agents } : {}),
    ...(options.triage ? { triage: options.triage } : {}),
    ...(options.costUsd === undefined ? {} : { costUsd: options.costUsd }),
    ...(options.transcripts ? { transcripts: true } : {}),
    ...(options.summaries ? { summaries: options.summaries } : {}),
  });
  const workflow = factory.get(options.specsFrom ?? "dev.issue-to-pr");
  const gates = scriptedGates({
    blobs,
    ...(options.gates ? { script: options.gates } : {}),
    ...(options.gatesByStage ? { byStage: options.gatesByStage } : {}),
    ...(workflow ? { specs: workflow.gates } : {}),
    ...(options.recordGates === false
      ? {}
      : { record: (runId, facts) => engine.recordGateEvents(runId, facts) }),
  });
  const observer = Object.assign(
    scriptedObserver(options.observer),
    options.observerForge ? { forge: options.observerForge } : {},
  );
  const scheduler = createScheduler({
    engine,
    executor,
    gates,
    effectors,
    ...(options.noObserver ? {} : { observer }),
    resolveRepo: async (slug) => ({
      ok: true,
      value: {
        cloneUrl: `https://github.example/${slug}.git`,
        baseRef: "main",
        baseSha: "a".repeat(40),
      },
    }),
    workerId: options.workerId ?? "worker-1",
    ...(options.leaseTtlMs === undefined ? {} : { leaseTtlMs: options.leaseTtlMs }),
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
    onError: (e) => {
      throw e;
    },
    ...options.scheduler,
  });
  const estimator: CostEstimator = {
    estimate: (input) => ({
      usd: {
        low: Math.min(1, options.expectedUsd ?? 2),
        expected: options.expectedUsd ?? 2,
        high: Math.max(4, options.expectedUsd ?? 2),
      },
      minutes: { low: 5, expected: 10, high: 20 },
      basis:
        input.history.length > 0 || options.expectedUsd !== undefined
          ? { kind: "history", runs: Math.max(1, input.history.length) }
          : { kind: "prices", note: "no history yet" },
      byStage: input.stages
        .filter((s) => s.kind === "agent")
        .map((s) => ({ stage: s.id, usd: 0.5, minutes: 3 })),
    }),
  };
  const coordinator = createCoordinator({
    engine,
    factory,
    estimator,
    scheduler,
    ...(options.auditAdmission ? { auditAdmission: options.auditAdmission } : {}),
  });
  let deliveries = 0;
  const request = (extra: Partial<WorkItemRequest> = {}): WorkItemRequest => ({
    source: {
      type: "github.issue",
      externalId: `${REPO}#42`,
      url: `https://github.example/${REPO}/issues/42`,
      deliveryId: `d-${++deliveries}`,
    },
    title: "Parser crashes on empty input",
    body: "Calling parse('') throws.",
    requester,
    repo: REPO,
    labels: ["factory"],
    dedupeKey: `${REPO}#42`,
    ...extra,
  });
  let key = 0;
  const t = {
    clock,
    blobs,
    store,
    engine,
    executor,
    gates,
    effectors,
    observer,
    scheduler,
    coordinator,
    factory,
    request,
    async submit(extra: Partial<WorkItemRequest> = {}) {
      const r = await coordinator.submitWorkItem(request(extra));
      if (!r.ok) throw new Error(r.error.message);
      return r.value.runId;
    },
    drain: () => scheduler.drain(),
    async view(runId: string): Promise<RunView> {
      const v = await engine.view(runId);
      if (!v) throw new Error(`no run ${runId}`);
      return v;
    },
    async events(runId?: string): Promise<FactoryEvent[]> {
      const all = (await engine.core.history()) as FactoryEvent[];
      return runId === undefined ? all : all.filter((e) => e.stream === `run:${runId}`);
    },
    async types(runId: string) {
      return (await t.events(runId)).map((e) => e.type);
    },
    act(runId: string, action: RunActionRequest, actor: Principal = reviewer) {
      return coordinator.act(runId, action, actor, `k${++key}`);
    },
    /** Decides the open approval as `actor`, with what it binds to. */
    async decide(
      runId: string,
      decision: "approve" | "request_changes" | "reject",
      actor: Principal = reviewer,
      comment?: string,
    ) {
      const v = await t.view(runId);
      if (v.current.kind !== "approval" || !v.current.approvalId)
        throw new Error(`run is not awaiting an approval: ${v.status}`);
      const a = v.approvals[v.current.approvalId];
      if (!a) throw new Error("no approval");
      return t.act(
        runId,
        {
          kind: "decide",
          approvalId: a.approvalId,
          decision,
          bindsTo: a.bindsTo,
          ...(comment ? { comment } : {}),
        },
        actor,
      );
    },
    /** Every event is a valid catalog event, and a replay of the log equals the live projections. */
    async checkLog() {
      for (const e of await t.events()) {
        const r = validate("Event", e);
        if (!r.ok) throw new Error(`${e.type} invalid: ${JSON.stringify(r.errors)}`);
      }
      return replayStore(engine);
    },
  };
  return t;
}

export const autoAuthoritySnapshot: DecisionAuthoritySnapshot = {
  scopeKey: `sha256:${"a".repeat(64)}`,
  epoch: 1,
  transitionId: "ev_auto_1",
  transitionSeq: 1,
  teamSwitchGen: 0,
  globalSwitchGen: 0,
  policyDigest: `sha256:${"b".repeat(64)}`,
  mode: "auto",
  shadowPrediction: { wouldAutoApprove: true, vetoes: [] },
};

/** Opt-in audit admission for tests exercising earned-autonomy auto-approval. */
export const autoAuditAdmission: AuditAdmission = {
  auditKeyId: "test-key-fixture",
  key: new TextEncoder().encode("test-token-fixture-audit"),
  resolve: (req) => ({
    tenantId: "t",
    teamId: "eng",
    workItemLineage: req.dedupeKey ?? req.source.externalId ?? "lineage",
    scopeKey: autoAuthoritySnapshot.scopeKey,
    rate: 0.1,
  }),
};

/** Opt-in scheduler hooks for tests exercising earned-autonomy auto-approval with a snapshot. */
export const autoScheduler = (
  extra: Partial<SchedulerOptions> = {},
): Partial<SchedulerOptions> => ({
  authoritySnapshot: async () => autoAuthoritySnapshot,
  submissionFence: {
    submit: async (req) => ({
      ok: true,
      value: {
        ok: true,
        result: {
          status: "merged",
          mergeSha: "c".repeat(40),
          headSha: req.change?.git.headSha ?? "",
          number: 1,
          url: "https://github.example/acme/app/pull/1",
        },
      },
    }),
  },
  ...extra,
});

/** Opt-in engine + coordinator + scheduler options for earned-autonomy tests. */
export const autoSetupOptions = (
  extra: Pick<SetupOptions, "engine" | "scheduler"> = {},
): Pick<SetupOptions, "auditAdmission" | "engine" | "scheduler"> => ({
  auditAdmission: autoAuditAdmission,
  engine: {
    autonomyProjections: {
      [`autonomy:${autoAuthoritySnapshot.scopeKey}`]: {
        version: 1,
        initial: {} as Json,
        reduce: (s: Json) => s,
      },
    } as NonNullable<WorkflowEngineOptions["autonomyProjections"]>,
    ...extra.engine,
  },
  scheduler: autoScheduler(extra.scheduler),
});

/** Recorded auto-approval vetoes from the durable audit log (redacted from approvers). */
export const vetoesOf = (events: readonly FactoryEvent[]): string[] =>
  events.flatMap((e) =>
    e.type === "approval.requested" ? (e.payload.authority?.shadowPrediction.vetoes ?? []) : [],
  );

export type Harness = Awaited<ReturnType<typeof setup>>;
export { NO_CHANGE };
