/**
 * What an agent attempt is given and what its report becomes, built at the coordinator: the
 * `AgentStageRequest` for a run's current attempt (as Phase 1's one-process scheduler built it),
 * and the outcome as the `agent_outcome` command carries it (the resume bundle stored, by hash).
 * The dispatcher (dispatch.ts) builds both for every worker, in-process or remote, so there is one
 * code path (ADR-0014).
 *
 * A fanout branch's attempt (P2-37) runs the fanout's `stage` under the fanout's id, pushes only to
 * its own branch (`factory/<run>/b<n>`), and gets two inputs of its own besides the stage's: its
 * slice of the work (`fanout_partition`), and the run's blackboard as it stood when the request
 * was built (`fanout_blackboard`), each stored as a blob the lease may read.
 */
import type { AgentStage, ErrorInfo } from "@agentrail/contracts";
import type { ChangeStats } from "./cel.ts";
import type {
  AgentStageOutcome,
  AgentStageRequest,
  AttemptContext,
  BlobStore,
  GitChange,
  ProducedArtifact,
  ProfileResolution,
  ProfileResolutionInput,
  Result,
} from "./contract.ts";
import { limitsOf, type OutcomeBody, resolveAgent, reviewOutput, runBudget } from "./decide.ts";
import { gitChangeOf, type WorkflowEngine } from "./engine.ts";
import {
  agentStageOf,
  branchPushRef,
  fanoutOf,
  partitionBrief,
  renderBlackboard,
} from "./fanout.ts";
import { branchResources, loopBranch, loopOutput } from "./loop.ts";
import { remainingLoopBudget } from "./loop-reservation.ts";

import type { Current, RunView } from "./state.ts";

export type RepoInfo = { cloneUrl: string; baseRef: string; baseSha: string };

/** The coordinator uses the agent's existing skill references to skip names during search. */
export interface AttemptProfileResolution extends ProfileResolution {
  resolve(
    input: ProfileResolutionInput & { agentSkillRefs?: readonly string[] },
    signal: AbortSignal,
  ): ReturnType<ProfileResolution["resolve"]>;
}

export type AttemptContextProvider = (
  request: AgentStageRequest,
  signal?: AbortSignal,
) => Promise<AttemptContext | undefined>;

export type AttemptRequestOptions = {
  profiles?: AttemptProfileResolution;
  context?: AttemptContextProvider | undefined;
  hasAttachments?: (item: RunView["workItem"]) => boolean;
  attachmentStore?: Pick<BlobStore, "get">;
  attachments?: (
    item: RunView["workItem"],
    signal: AbortSignal,
  ) => Promise<AgentStageRequest["attachments"]>;
};

export type RequestBuildError = ErrorInfo & { retryable?: boolean };

export type AgentCurrent = Extract<Current, { kind: "agent" }>;

const AGENT_IO_TIMEOUT_MS = 120_000;

export class AgentIOTimeout extends Error {
  readonly code: string;

  constructor(code: string, step: string) {
    super(`Timed out during ${step}`);
    this.code = code;
  }
}

/** Repository and artifact I/O around the executor also occupies the leased slot. */
export async function agentIO<T>(
  code: string,
  step: string,
  signal: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const timeout = new AbortController();
  const combined = AbortSignal.any([signal, timeout.signal]);
  const timer = setTimeout(
    () => timeout.abort(new AgentIOTimeout(code, step)),
    AGENT_IO_TIMEOUT_MS,
  );
  let aborted: (() => void) | undefined;
  try {
    const stopped = new Promise<never>((_, reject) => {
      aborted = () => reject(combined.reason);
      combined.addEventListener("abort", aborted, { once: true });
    });
    return await Promise.race([stopped, work(combined)]);
  } finally {
    clearTimeout(timer);
    if (aborted) combined.removeEventListener("abort", aborted);
  }
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The pool an attempt runs in: the pinned one, on recovery too, and its run cap. */
export function agentPool(engine: WorkflowEngine, v: RunView, cur: AgentCurrent) {
  const config = engine.config(v.configDigest);
  const stage = config ? agentStageOf(config.definition.spec.stages, cur.stage) : undefined;
  if (!config || stage === undefined) throw Error("Agent stage configuration is missing");
  const r = resolveAgent(v, config, engine.deps, stage);
  const name = cur.pool ?? r.pool;
  const spec = config.pools[name];
  // Wave 3b (`WorkerHello.mcp`): an attempt whose profile names MCP servers needs a worker whose
  // sandboxes reach the coordinator's MCP gateway.
  const profile = r.profile === undefined ? undefined : config.profiles[r.profile];
  const mcp = (profile?.mcp?.length ?? 0) > 0;
  return { name, limit: spec?.max_concurrent_runs, spec, harness: r.harness, mcp };
}

async function text(
  engine: WorkflowEngine,
  hash: string | undefined,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (hash === undefined) return undefined;
  signal.throwIfAborted();
  const blob = await engine.options.blobs.get(hash);
  return blob ? new TextDecoder().decode(blob.content) : undefined;
}

/** The request for a run's current agent attempt, exactly as the one-process scheduler built it. */
export async function buildRequest(
  engine: WorkflowEngine,
  resolveRepo: (slug: string, signal: AbortSignal) => Promise<Result<RepoInfo>>,
  v: RunView,
  cur: AgentCurrent,
  signal: AbortSignal,
  options: AttemptRequestOptions = {},
): Promise<Result<AgentStageRequest, RequestBuildError>> {
  const config = engine.config(v.configDigest);
  const stage = config ? agentStageOf(config.definition.spec.stages, cur.stage) : undefined;
  if (!config || stage === undefined)
    return {
      ok: false,
      error: { code: "config_missing", message: "the run's configuration isn't loaded" },
    };
  const branch = cur.stage.branch;
  const r = resolveAgent(v, config, engine.deps, stage as AgentStage);
  const agent = config.agents[r.agentName];
  const runner = config.runners[r.runner];
  const poolName = cur.pool ?? r.pool;
  const pool = config.pools[poolName];
  if (!agent || !runner || !pool)
    return {
      ok: false,
      error: {
        code: "config_missing",
        message: `agent ${r.agentName}, runner ${r.runner} or pool ${poolName} is missing`,
      },
    };
  if (!v.workItem.repo)
    return {
      ok: false,
      error: { code: "no_repo", message: "the work item names no repository" },
    };
  const slug = v.workItem.repo;
  signal.throwIfAborted();
  const repo = await resolveRepo(slug, signal);
  if (!repo.ok) return repo;
  const decls = config.definition.spec.artifacts ?? {};
  const inputs: ProducedArtifact[] = [];
  for (const ref of stage.inputs ?? []) {
    const a = loopOutput(v, ref);
    if (!a) continue;
    const change = a.type === "git/change" ? gitChangeOf(v, a.hash, a) : undefined;
    inputs.push(
      change ?? {
        name: a.name,
        type: a.type,
        hash: a.hash,
        ...(a.mediaType === undefined ? {} : { mediaType: a.mediaType }),
        sizeBytes: a.sizeBytes,
      },
    );
  }
  for (const hash of v.loop?.inputHashes ?? []) {
    if (inputs.some((i) => i.hash === hash)) continue;
    const a = v.loop?.keptArtifacts[hash] ?? v.versions.find((a) => a.hash === hash);
    if (a && (v.loop?.iteration ?? 1) > 1)
      inputs.push(
        gitChangeOf(v, hash, a) ?? { name: a.name, type: a.type, hash, sizeBytes: a.sizeBytes },
      );
  }
  const outputs = stage.outputs.map((name) => ({
    name,
    type: decls[name]?.type ?? "unknown/unknown",
  }));
  // A branch answers no review: its outputs become the run's only once it is selected.
  const response = branch === undefined ? reviewOutput(v, stage, config) : undefined;
  if (response && !stage.outputs.includes(response.name)) outputs.push(response);
  const identity = loopBranch(v.runId, cur.stage);
  const resources = branchResources(v.runId, cur.stage);
  const pushRef =
    outputs.some((o) => o.type === "git/change") && r.permissions === "workspace_write"
      ? branch === undefined
        ? `refs/heads/factory/${v.runId}/${stage.id}`
        : resources
          ? `refs/heads/${resources.gitBranch}`
          : branchPushRef(v.runId, branch)
      : undefined;
  if (branch !== undefined) inputs.push(...(await branchInputs(engine, v, cur, signal)));
  let feedback: AgentStageRequest["feedback"];
  const previous =
    cur.feedback ?? (branch === undefined ? v.reviewFeedback?.[stage.id] : undefined);
  if (previous) {
    const body = previous.text ?? (await text(engine, previous.hash, signal));
    feedback = {
      cause: previous.cause,
      text: body ?? `The previous attempt was sent back (${previous.cause}).`,
      ...(previous.hash === undefined ? {} : { hash: previous.hash }),
    };
  }
  let resume: AgentStageRequest["resume"];
  const bundle = await text(engine, cur.resume, signal);
  if (bundle !== undefined) {
    try {
      resume = JSON.parse(bundle);
    } catch {
      resume = undefined;
    }
  }
  const limits = v.limits ?? limitsOf(config);
  const status = runBudget(v, limits, engine.deps.budget, engine.clock());
  const remaining = engine.deps.budget.remaining(limits, status);
  const own = stage.limits ?? agent.meta.limits;
  const cap = (a: number | undefined, b: number | undefined) =>
    a === undefined ? b : b === undefined ? a : Math.min(a, b);
  const ownMinutes =
    own?.max_minutes ?? (own?.max_hours === undefined ? undefined : own.max_hours * 60);
  const reservation = remainingLoopBudget(v, config, engine.clock());
  if (reservation && (reservation.maxCostUsd <= 0 || reservation.maxMinutes <= 0))
    return {
      ok: false,
      error: { code: "budget_exceeded", message: "Loop reservation exhausted." },
    };
  const maxCostUsd = cap(cap(remaining.maxCostUsd, own?.max_cost_usd), reservation?.maxCostUsd);
  const maxMinutes = cap(cap(remaining.maxMinutes, ownMinutes), reservation?.maxMinutes);
  const profileSpec = r.profile === undefined ? undefined : config.profiles[r.profile];
  const request: AgentStageRequest = {
    runId: v.runId,
    stage: cur.stage,
    ...(identity && { loopBranch: identity }),
    agent,
    harness: r.harness,
    // The model the decider checked (P2-R1 H4): the stage's, else the harness default the run's
    // config pinned under a policy that restricts models, so a worker whose harness registry has
    // another default can't run a model the policy never checked.
    ...((r.model ?? config.harnessModels?.[r.harness]) === undefined
      ? {}
      : { model: (r.model ?? config.harnessModels?.[r.harness]) as string }),
    ...(r.effort === undefined ? {} : { effort: r.effort }),
    permissions: r.permissions,
    ...(r.profile !== undefined && profileSpec
      ? { profile: { name: r.profile, spec: profileSpec } }
      : {}),
    runner: { name: r.runner, spec: runner },
    pool: { name: poolName, spec: pool },
    workItem: v.workItem,
    repo: { slug: v.workItem.repo, ...repo.value },
    ...(pushRef === undefined ? {} : { pushRef }),
    inputs,
    outputs,
    ...(feedback ? { feedback } : {}),
    ...(cur.answer ? { answer: cur.answer } : {}),
    ...(resume ? { resume } : {}),
    limits: {
      ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
      ...(maxMinutes === undefined ? {} : { maxMinutes }),
      ...(agent.meta.max_turns === undefined ? {} : { maxTurns: agent.meta.max_turns }),
    },
  };
  if (request.profile && options.profiles) {
    const { runId, stage, profile, harness } = request;
    const resolved = await options.profiles.resolve(
      {
        runId,
        stage,
        profile,
        harness,
        ...(profile.spec.resources?.extra_skills?.search ? { query: request.workItem.title } : {}),
        ...(request.agent.meta.skills ? { agentSkillRefs: request.agent.meta.skills } : {}),
      },
      signal,
    );
    if (!resolved.ok) return resolved;
    request.resources = resolved.value;
  }
  if (options.attachments) {
    const files = await options.attachments(v.workItem, signal);
    signal.throwIfAborted();
    if (files?.length) request.attachments = files;
  }
  if (options.context) {
    signal.throwIfAborted();
    const context = await options.context(request, signal);
    signal.throwIfAborted();
    if (context) request.context = context;
  }
  return { ok: true, value: request };
}

/** What a fanout branch is given besides its stage's inputs: its slice, and the blackboard. */
async function branchInputs(
  engine: WorkflowEngine,
  v: RunView,
  cur: AgentCurrent,
  signal: AbortSignal,
): Promise<ProducedArtifact[]> {
  const config = engine.config(v.configDigest);
  const fanout = config ? fanoutOf(config.definition.spec.stages, cur.stage.id) : undefined;
  const branch = v.fanout?.branches.find((b) => b.branch === cur.stage.branch);
  if (!fanout || !branch) return [];
  const out: ProducedArtifact[] = [];
  const store = async (name: string, type: string, text: string) => {
    signal.throwIfAborted();
    const hash = await engine.options.blobs.put(text, "text/markdown");
    out.push({
      name,
      type: type as ProducedArtifact["type"],
      hash,
      mediaType: "text/markdown",
      sizeBytes: new TextEncoder().encode(text).byteLength,
    });
  };
  const partition = fanout.partitions?.find((p) => p.id === branch.partition);
  if (partition)
    await store(
      "fanout_partition",
      "fanout/partition",
      partitionBrief(v.runId, fanout, partition, branch.branch, branch.gitBranch),
    );
  if (fanout.share === "blackboard")
    await store(
      "fanout_blackboard",
      "fanout/blackboard",
      renderBlackboard(v.blackboard?.notes ?? [], v.blackboard?.digest),
    );
  return out;
}

/** The outcome as the worker command carries it: the resume bundle stored, by hash. */
export async function toBody(
  engine: WorkflowEngine,
  outcome: AgentStageOutcome,
): Promise<{ body: OutcomeBody; change?: ChangeStats }> {
  const blobs = engine.options.blobs;
  const store = async (resume: unknown) =>
    resume === undefined ? undefined : await blobs.put(JSON.stringify(resume), "application/json");
  switch (outcome.kind) {
    case "submitted": {
      await engine.learn(outcome.artifacts);
      const change = outcome.artifacts.find((a) => a.type === "git/change" && a.git);
      const stats = change
        ? await engine.describe(change as ProducedArtifact & { git: GitChange })
        : undefined;
      const resume = await store(outcome.resume);
      const { resume: _r, ...rest } = outcome;
      return {
        body: { ...rest, ...(resume ? { resume } : {}) },
        ...(stats ? { change: stats } : {}),
      };
    }
    case "question":
    case "budget_exceeded":
    case "failed": {
      const resume = await store(outcome.resume);
      const { resume: _r, ...rest } = outcome;
      return { body: { ...rest, ...(resume ? { resume } : {}) } as OutcomeBody };
    }
    default:
      return { body: outcome };
  }
}

/**
 * The blobs a request names, which a worker may read under its lease (`WORKER_ROUTES.blob` GET):
 * its inputs, feedback, resume state archive, and resolved profile archive.
 */
export function requestBlobs(request: AgentStageRequest): Set<string> {
  const names = new Set<string>();
  for (const input of request.inputs) if (input.type !== "git/change") names.add(input.hash);
  for (const file of request.attachments ?? []) if ("hash" in file) names.add(file.hash);
  if (request.feedback?.hash) names.add(request.feedback.hash);
  const archive = request.resume?.stateArchive?.hash;
  if (archive) names.add(archive);
  if (request.resources) names.add(request.resources.archive);
  return names;
}

/**
 * The blobs an outcome names, each of which needs an upload receipt under the lease before a
 * remote worker's report is recorded (ADR-0014): its transcript, its content artifacts (not a git
 * change, whose hash is of its commits) and its resume bundle's state archive.
 */
export function outcomeBlobs(
  outcome: AgentStageOutcome,
): { hash: string; sizeBytes?: number; what: string }[] {
  const named: { hash: string; sizeBytes?: number; what: string }[] = [];
  if ("transcript" in outcome && outcome.transcript)
    named.push({ hash: outcome.transcript.hash, what: "the transcript" });
  if (outcome.kind === "submitted")
    for (const a of outcome.artifacts)
      if (a.type !== "git/change")
        named.push({
          hash: a.hash,
          ...(a.sizeBytes === undefined ? {} : { sizeBytes: a.sizeBytes }),
          what: a.name,
        });
  const archive = "resume" in outcome ? outcome.resume?.stateArchive?.hash : undefined;
  if (archive) named.push({ hash: archive, what: "the resume archive" });
  return named;
}
