/**
 * Spawn (P2-40b; architecture plan §8 "requirements broken into ordered tasks", the `spawn`
 * contract in contract.ts): a `spawn` stage creates child work items handled by another workflow,
 * one, or one per task of an earlier `factory/tasks` output.
 *
 * - **The list is checked whole before any child exists** (`checkTaskList`, in the transaction
 *   that plans the stage): its schema, ids used twice, a `dependsOn` that names no task, a cycle,
 *   more tasks than the stage's cap (`max_children`, 10 unless set, at most 50), each task's
 *   params against the child workflow's, and the lineage's depth (`SpawnLimits.maxDepth`: a run
 *   with three runs above it can't spawn). A list that fails any of these creates nothing.
 * - **Planned once** (`spawn.planned`). Every child's ids come from the parent run, the stage and
 *   the task (`spawnKey`, the child's dedupe key), so creating one again creates nothing.
 * - **Created through the coordinator** (`WorkItemRequest.spawn`, `SpawnOrigin`), one command per
 *   child, by an outbox job the workflow engine delivers itself (`createChildren`), so a restart
 *   between two children picks up where it stopped. The coordinator honours `spawn` only for a
 *   child its parent's log planned (`spawnedBy`), and takes the child's requester, initiator and
 *   risk floor from the parent's own row, never from the request. It builds the child's request
 *   again from the plan and the task list the plan pins (`plannedRequest`, P2-F77): a request
 *   whose workflow or task content differs is refused, and no child is created.
 * - **A child waits for what it depends on**: blocked as `waiting_on_dependency` until each
 *   dependency's change has merged (not merely closed). The engine reads the siblings' rows
 *   before it decides for the child (`loadLineage`); a dependency's merge pokes its dependents
 *   (`notifyDependents`); and a child that begins to wait looks once more, with those rows read
 *   afresh (`RecheckJob`), so a merge that raced the decision is never waited for.
 *
 * Everything the decider reads is pure and here; what reads other runs is asynchronous and runs
 * in the engine, before or beside the transaction that decides.
 */

import type { CelShape } from "@agentrail/cel";
import {
  type RiskTier,
  type SpawnStage,
  type SpawnTask,
  type StageInstance,
  validateRef,
} from "@agentrail/contracts";
import type { Json } from "@agentrail/core";
import { canonical, sha256Hex } from "./canonical.ts";
import { inexactInteger } from "./cel.ts";
import type { CompiledWorkflow } from "./compile.ts";
import type {
  BlobStore,
  Result,
  SpawnLimits,
  SpawnOrigin,
  WorkItemAccepted,
  WorkItemRequest,
} from "./contract.ts";
import { executionStages, iterationPath } from "./loop.ts";
import {
  authorizeSpawnHandoff,
  type HandoffAuthority,
  type HandoffDestination,
  readSpawnInput,
  scopedSpawnStage,
  taskSource,
} from "./spawn-inputs.ts";

export * from "./spawn-inputs.ts";

import type { ArtifactRecord, RunView, SpawnPlan } from "./state.ts";

export const SPAWN_LIMITS: SpawnLimits = { maxChildren: 50, defaultChildren: 10, maxDepth: 3 };

/** The artifact type of a task list (`SpawnTaskList` in work-item.schema.json). */
export const TASKS_TYPE = "factory/tasks";
export const TASKS_MEDIA_TYPE = "application/json";
/** The largest task list read: what the engine reads of any JSON artifact. */
export const TASKS_BYTES = 256 * 1024;

/** The source type of a spawned child's work item. */
export const SPAWN_SOURCE = "factory.spawn";

/** What every spawned child's dedupe key starts with; the coordinator keeps it for `spawn`. */
export const SPAWN_KEY_PREFIX = "spawn:";

/** A spawned child's dedupe key: one child per parent run, stage and task, whatever is retried. */
export const spawnKey = (parentRunId: string, stageId: string, task: string) =>
  `${SPAWN_KEY_PREFIX}${parentRunId}:${stageId}:${task}`;

/** The ids a dedupe key gives its work item and run (`workItemIdFor`, `runIdFor`). */
export const spawnedIds = (dedupeKey: string) => ({
  workItemId: `w_${sha256Hex(`work_item:${dedupeKey}`).slice(0, 32)}`,
  runId: `r_${sha256Hex(`run:${dedupeKey}`).slice(0, 32)}`,
});

/** The most children a stage may plan: its `max_children`, 10 unless set, never more than 50. */
export const childCap = (stage: Pick<SpawnStage, "max_children">) =>
  Math.min(
    Math.max(1, Math.floor(stage.max_children ?? SPAWN_LIMITS.defaultChildren)),
    SPAWN_LIMITS.maxChildren,
  );

// ─── The task list ────────────────────────────────────────────────────────────────────────────

/**
 * The version a qualified reference names (`<producer>.<name>`): what `producer` last produced
 * under `name`, whatever another stage has written under that name since (P2-F77, M4), and even
 * when its content repeated a version another stage recorded first, so it recorded none of its
 * own (`RunView.produced`, P2-R1b 5). A view stored before `produced` existed, or a producer it
 * has nothing for, reads the latest version the producer recorded, as before. Undefined: the
 * producer has produced none.
 */
export function producedBy(
  run: Pick<RunView, "versions" | "produced">,
  producer: string,
  name: string,
): ArtifactRecord | undefined {
  const hash = run.produced?.[producer]?.[name];
  if (hash !== undefined) return run.versions.findLast((v) => v.name === name && v.hash === hash);
  return run.versions.findLast((v) => v.name === name && v.stage.id === producer);
}

/**
 * The artifact an output reference names: the run's current version or, for a qualified
 * reference, the named stage's version (`producedBy`). Undefined when there is no match.
 */
export function outputOf(
  run: Pick<RunView, "artifacts" | "versions" | "produced">,
  from: string,
): ArtifactRecord | undefined {
  const { name, producer } = taskSource(from);
  if (producer === undefined) return run.artifacts[name];
  return producedBy(run, producer, name);
}

/** Resolves the task list a spawn stage plans from. */
export const taskListOf = outputOf;

const jsonType = (v: unknown) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v);

/** A child workflow's declared params, by name: the JSON type each takes (`paramsFor`). */
export type ParamTypes = Record<string, string>;
export const paramTypes = (declared: Record<string, unknown> | undefined): ParamTypes =>
  Object.fromEntries(Object.entries(declared ?? {}).map(([k, v]) => [k, jsonType(v)]));

/**
 * Why `params` don't fit a workflow's declared ones; undefined when they do. With the workflow's
 * `paramShape`, a fraction where a default is written as an integer doesn't fit either, as the
 * coordinator refuses it when the child is submitted (`paramsFor`).
 */
export function paramProblem(
  params: Record<string, unknown> | undefined,
  declared: ParamTypes,
  shape?: CelShape,
): string | undefined {
  for (const [key, value] of Object.entries(params ?? {})) {
    if (!Object.hasOwn(declared, key)) return `the child workflow declares no parameter ${key}`;
    if (jsonType(value) !== declared[key])
      return `parameter ${key} must be ${declared[key]}, not ${jsonType(value)}`;
    const inexact = inexactInteger({ [key]: value }, shape);
    if (inexact !== undefined)
      return `parameter ${inexact} must be a whole number, as its default is written`;
  }
  return undefined;
}

/** The first cycle among the tasks' `dependsOn`, as the ids it goes through; undefined: none. */
function cycleIn(tasks: readonly SpawnTask[]): string[] | undefined {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const state = new Map<string, "open" | "done">();
  const path: string[] = [];
  const visit = (id: string): string[] | undefined => {
    if (state.get(id) === "done") return undefined;
    if (state.get(id) === "open") return [...path.slice(path.indexOf(id)), id];
    state.set(id, "open");
    path.push(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dep)) continue;
      const found = visit(dep);
      if (found) return found;
    }
    path.pop();
    state.set(id, "done");
    return undefined;
  };
  for (const t of tasks) {
    const found = visit(t.id);
    if (found) return found;
  }
  return undefined;
}

/** The tasks with each one after everything it depends on, otherwise in the list's order. */
export function inDependencyOrder<T extends { task: string; dependsOn: readonly string[] }>(
  children: readonly T[],
): T[] {
  const out: T[] = [];
  const placed = new Set<string>();
  const known = new Set(children.map((c) => c.task));
  const left = [...children];
  while (left.length > 0) {
    const i = left.findIndex((c) => c.dependsOn.every((d) => placed.has(d) || !known.has(d)));
    // A cycle can't be planned; should one be here, what is left goes in the list's order.
    const [next] = left.splice(Math.max(i, 0), 1) as [T];
    out.push(next);
    placed.add(next.task);
  }
  return out;
}

/**
 * Checks a task list whole (`SpawnTaskList`): its schema, each id used once, every `dependsOn`
 * naming another task of the list, no cycle, at most `cap` tasks and, with `declared`, each
 * task's params fitting the child workflow's. `problems` are sentences an agent or a person can
 * act on; with any, nothing may be created from the list.
 */
export function checkTaskList(
  content: unknown,
  cap: number = SPAWN_LIMITS.maxChildren,
  declared?: ParamTypes,
  shape?: CelShape,
): { ok: true; tasks: SpawnTask[] } | { ok: false; problems: string[] } {
  if (content === undefined)
    return { ok: false, problems: ["the task list couldn't be read as JSON"] };
  const checked = validateRef<{ tasks: SpawnTask[] }>(
    "work-item.schema.json#/$defs/SpawnTaskList",
    content,
  );
  if (!checked.ok)
    return {
      ok: false,
      problems: checked.errors
        .slice(0, 5)
        .map((e) => `${e.pointer || "/"} ${e.message}`.trim())
        .concat(checked.errors.length > 5 ? [`and ${checked.errors.length - 5} more`] : []),
    };
  const tasks = (content as { tasks: SpawnTask[] }).tasks;
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const t of tasks) {
    if (ids.has(t.id)) problems.push(`task id ${t.id} is used twice`);
    ids.add(t.id);
  }
  for (const t of tasks)
    for (const dep of t.dependsOn ?? []) {
      if (dep === t.id) problems.push(`task ${t.id} depends on itself`);
      else if (!ids.has(dep)) problems.push(`task ${t.id} depends on ${dep}, which isn't a task`);
    }
  if (problems.length === 0) {
    const cycle = cycleIn(tasks);
    if (cycle) problems.push(`the tasks depend on each other in a cycle: ${cycle.join(" → ")}`);
  }
  if (tasks.length > cap)
    problems.push(`the list has ${tasks.length} tasks, and this stage creates at most ${cap}`);
  if (declared)
    for (const t of tasks) {
      const bad = paramProblem(t.params, declared, shape);
      if (bad) problems.push(`task ${t.id}: ${bad}`);
    }
  return problems.length > 0 ? { ok: false, problems: problems.slice(0, 10) } : { ok: true, tasks };
}

/** The JSON a task list artifact stores: the schema's fields, two-space indent. */
export function taskListJson(tasks: readonly SpawnTask[]): string {
  return `${JSON.stringify(
    {
      tasks: tasks.map((t) => ({
        id: t.id,
        title: t.title,
        ...(t.body === undefined ? {} : { body: t.body }),
        ...(t.dependsOn === undefined ? {} : { dependsOn: t.dependsOn }),
        ...(t.params === undefined ? {} : { params: t.params }),
        ...(t.labels === undefined ? {} : { labels: t.labels }),
      })),
    },
    null,
    2,
  )}\n`;
}

// ─── The job that creates the children ────────────────────────────────────────────────────────

/** The timer that asks for a planned stage's children to be created: one per request. */
export const spawnTimerId = (runId: string, stage: StageInstance, n: number) =>
  `${runId}:spawn:${stage.id}${stage.iteration === undefined ? "" : `:i${stage.iteration}`}:${stage.attempt}:${n}`;

export function parseSpawnTimer(timerId: string): { stage: StageInstance; n: number } | undefined {
  const m = /:spawn:([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)?)(?::i(\d+))?:(\d+):(\d+)$/.exec(timerId);
  if (!m) return undefined;
  return {
    stage: { id: m[1] as string, attempt: Number(m[3]), ...(m[2] && { iteration: Number(m[2]) }) },
    n: Number(m[4]),
  };
}

/** How often a creation that couldn't run is asked for, and how long the first retry waits. */
export const SPAWN_TRIES = 5;
export const SPAWN_RETRY_MS = 5_000;

/** The outbox row that creates a planned stage's children (delivered by the workflow engine). */
export type SpawnJob = { spawn: "create"; runId: string; timerId: string };
/** The outbox row that tells a merged child's dependents (delivered by the workflow engine). */
export type MergedJob = { spawn: "merged"; runId: string };
/**
 * The outbox row that has a child that just began to wait look at its dependencies once more,
 * with their rows read afresh (delivered by the workflow engine): whatever the decision that
 * blocked it had read, a dependency that merged meanwhile isn't waited for.
 */
export type RecheckJob = { spawn: "recheck"; runId: string };

export const isSpawnJob = (job: unknown): job is SpawnJob =>
  typeof job === "object" && job !== null && (job as { spawn?: unknown }).spawn === "create";
export const isMergedJob = (job: unknown): job is MergedJob =>
  typeof job === "object" && job !== null && (job as { spawn?: unknown }).spawn === "merged";
export const isRecheckJob = (job: unknown): job is RecheckJob =>
  typeof job === "object" && job !== null && (job as { spawn?: unknown }).spawn === "recheck";

/** A creation job's answer, as the `spawn_result` command carries it. */
export type SpawnResultBody =
  | {
      ok: true;
      children: { task: string; runId: string; workItemId: string; duplicate: boolean }[];
    }
  | { ok: false; error: { code: string; message: string }; retryable: boolean }
  /** The run had moved past the stage when the row was delivered: nothing was created. */
  | { skipped: true };

// ─── Lineage: what a spawned run's decisions read of other runs ───────────────────────────────

/**
 * Where a dependency stands: `merged` (its change landed), `ended` (its run ended without a
 * merge, so it never will through the factory), `open` (still going) or `pending` (planned, its
 * run not created yet).
 */
export type DependencyState = "merged" | "ended" | "open" | "pending";

/** What the engine reads of other runs for a spawned run, before it decides for it. */
export type Lineage = {
  /** How many runs are above this one: 0 for a run intake started. */
  depth: number;
  /** The siblings this run depends on (its task's `dependsOn`), in the list's order. */
  dependencies: {
    task: string;
    title: string;
    workItemId: string;
    runId: string;
    state: DependencyState;
  }[];
};

type ReadRun = (runId: string) => Promise<RunView | null>;

/** The parent's plan that lists `runId` as a child, and that child. */
export function plannedChild(parent: RunView | null, runId: string) {
  for (const plan of Object.values(parent?.spawned ?? {})) {
    const child = plan.children.find((c) => c.runId === runId);
    if (child) return { plan, child };
  }
  return undefined;
}

const dependencyState = (v: RunView | null): DependencyState => {
  if (!v) return "pending";
  if (v.merged) return "merged";
  return TERMINAL_STATUS.has(v.status) ? "ended" : "open";
};
const TERMINAL_STATUS: ReadonlySet<string> = new Set([
  "succeeded",
  "no_op",
  "rejected",
  "failed",
  "expired",
  "canceled",
  "rolled_back",
]);

/**
 * A spawned run's lineage as the store holds it now: its depth, by its ancestors' rows, and where
 * each run it depends on stands, by the parent's plan and the siblings' rows. An ancestor whose
 * row can't be read counts as one level too many, so nothing spawns under an unknown lineage.
 */
export async function loadLineage(
  read: ReadRun,
  runId: string,
  parentRunId: string,
): Promise<Lineage> {
  const parent = await read(parentRunId);
  let depth = 1;
  let up = parent;
  const seen = new Set([runId]);
  while (up?.workItem.parent !== undefined && depth <= SPAWN_LIMITS.maxDepth) {
    if (seen.has(up.runId)) break;
    seen.add(up.runId);
    depth += 1;
    up = await read(up.workItem.parent.runId);
  }
  if (!up) depth = SPAWN_LIMITS.maxDepth + 1;
  const planned = plannedChild(parent, runId);
  const dependencies: Lineage["dependencies"] = [];
  for (const task of planned?.child.dependsOn ?? []) {
    const sibling = planned?.plan.children.find((c) => c.task === task);
    if (!sibling) continue;
    dependencies.push({
      task,
      title: sibling.title,
      workItemId: sibling.workItemId,
      runId: sibling.runId,
      state: dependencyState(await read(sibling.runId)),
    });
  }
  return { depth, dependencies };
}

// ─── The coordinator's check of a child's request ─────────────────────────────────────────────

/** What the coordinator takes from the parent's row for a child it creates. */
export type SpawnedBy = {
  origin: SpawnOrigin;
  requester: RunView["workItem"]["requester"];
  initiator: RunView["initiator"];
  parent: { workItemId: string; runId: string };
};

/**
 * Whether `request.spawn` names a child its parent's log planned: the parent run exists and is at
 * that spawn stage, its `spawn.planned` lists the child the request's dedupe key gives, with the
 * same dependencies. The requester, the initiator and the risk floor are the parent's own, read
 * here, whatever the request says: intake, the API and the Factory MCP never set `spawn`, and one
 * that names no planned child is refused.
 */
export function spawnedBy(
  parent: RunView | null,
  request: Pick<WorkItemRequest, "dedupeKey" | "spawn">,
  depth: number,
): Result<SpawnedBy> {
  const spawn = request.spawn;
  const refused = (message: string): Result<SpawnedBy> => ({
    ok: false,
    error: { code: "spawn_refused", message },
  });
  if (!spawn) return refused("The request names no spawn.");
  if (!parent) return refused(`There is no run ${String(spawn.parentRunId)} to spawn from.`);
  const plan = spawn.stage && parent.spawned?.[iterationPath(spawn.stage)];
  const ids = spawnedIds(request.dedupeKey);
  const child = plan?.children.find((c) => c.runId === ids.runId);
  if (!plan || !child || child.workItemId !== ids.workItemId)
    return refused(`Run ${parent.runId} planned no such child: only its spawn stage creates one.`);
  if (request.dedupeKey !== spawnKey(parent.runId, iterationPath(plan.stage), child.task))
    return refused("The request's dedupe key isn't the planned child's.");
  if (
    parent.current.kind !== "spawn" ||
    iterationPath(parent.current.stage) !== iterationPath(plan.stage)
  )
    return refused(`Run ${parent.runId} is no longer at its spawn stage ${plan.stage.id}.`);
  if (depth > SPAWN_LIMITS.maxDepth)
    return refused(
      `A spawn lineage goes at most ${SPAWN_LIMITS.maxDepth} deep, and this child would be ${depth} deep.`,
    );
  const dependsOn = child.dependsOn.flatMap((task) => {
    const sibling = plan.children.find((c) => c.task === task);
    return sibling ? [sibling.workItemId] : [];
  });
  const riskFloor = parent.risk?.tier;
  return {
    ok: true,
    value: {
      origin: {
        parentRunId: parent.runId,
        parentWorkItemId: parent.workItem.id,
        stage: plan.stage,
        ...(child.inputs && { inputs: child.inputs }),
        task: child.task,
        ...(riskFloor === undefined ? {} : { riskFloor }),
        dependsOn,
        depth,
      },
      requester: parent.workItem.requester,
      initiator: parent.initiator,
      parent: { workItemId: parent.workItem.id, runId: parent.runId },
    },
  };
}

// ─── The spawner: what the engine runs for the jobs ───────────────────────────────────────────

/** What the jobs use of the workflow engine (given by engine.ts, which this file can't import). */
export type SpawnerDeps = {
  handoffs?: HandoffAuthority;
  view: ReadRun;
  /** The run's pinned configuration, loaded. */
  config(run: RunView): Promise<CompiledWorkflow | undefined>;
  blobs: BlobStore;
  /** `Coordinator.submitWorkItem`, once a coordinator is attached (`engine.spawnThrough`). */
  submit: ((request: WorkItemRequest) => Promise<Result<WorkItemAccepted>>) | undefined;
  /** Has a child look at its dependencies again (`dependency_check`). */
  poke(runId: string, cause: string): Promise<unknown>;
};

/** Refusals of a submit that a later try can't change: the list or the configuration is wrong. */
export const finalSubmissionErrors: ReadonlySet<string> = new Set([
  "unknown_workflow",
  "invalid_params",
  "invalid_work_item",
  "invalid_tasks",
  "team_policy_refused",
  "spawn_refused",
]);

const failure = (code: string, message: string, retryable: boolean): SpawnResultBody => ({
  ok: false,
  error: { code, message: message.slice(0, 500) },
  retryable,
});

/** The one child of a stage without `from`: the parent's own work item, handed on. */
export const singleTask = (parent: RunView, stage: SpawnStage): SpawnTask => ({
  id: stage.id.split(".").at(-1) ?? stage.id,
  title: parent.workItem.title,
  ...(parent.workItem.body === undefined ? {} : { body: parent.workItem.body }),
  ...(parent.workItem.labels === undefined ? {} : { labels: parent.workItem.labels }),
});

/** A planned child's request, as the coordinator takes it (`WorkItemRequest.spawn`). */
export function childRequest(
  parent: RunView,
  stage: SpawnStage,
  plan: SpawnPlan,
  child: SpawnPlan["children"][number],
  task: SpawnTask,
  depth: number,
  riskFloor: RiskTier | undefined,
  destination?: HandoffDestination,
): WorkItemRequest {
  const key = spawnKey(parent.runId, iterationPath(plan.stage), child.task);
  const typed = !!child.inputs?.length;
  const repo = destination?.repo ?? parent.workItem.repo;
  const params = { ...(stage.params ?? {}), ...(typed ? {} : (task.params ?? {})) };
  return {
    source: {
      type: SPAWN_SOURCE,
      externalId: `${parent.runId}:${iterationPath(plan.stage)}:${child.task}`,
      ...(typed || parent.workItem.source.url === undefined
        ? {}
        : { url: parent.workItem.source.url }),
      deliveryId: key,
    },
    title: typed ? child.task : task.title,
    ...(typed || task.body === undefined ? {} : { body: task.body }),
    requester: parent.workItem.requester,
    ...(repo === undefined ? {} : { repo }),
    ...(typed || task.labels === undefined ? {} : { labels: [...task.labels] }),
    ...(Object.keys(params).length === 0 ? {} : { params }),
    workflow: plan.template,
    dedupeKey: key,
    spawn: {
      parentRunId: parent.runId,
      parentWorkItemId: parent.workItem.id,
      stage: plan.stage,
      task: child.task,
      ...(child.inputs && { inputs: child.inputs }),
      ...(riskFloor === undefined ? {} : { riskFloor }),
      dependsOn: child.dependsOn.flatMap((t) => {
        const sibling = plan.children.find((c) => c.task === t);
        return sibling ? [sibling.workItemId] : [];
      }),
      depth,
    },
  };
}

/** What reading a plan's tasks uses of the engine: the run's pinned configuration, and the blobs. */
export type PlanReader = Pick<SpawnerDeps, "config" | "blobs" | "handoffs">;

/**
 * What a planned stage's children are made from, as its plan pins it: the stage's definition in
 * the run's pinned configuration, and its tasks: the list `spawn.planned` recorded, read from the
 * blob store by that hash (never the run's artifact of that name as it is now) and checked again,
 * or the parent's own work item for a stage without `from`. The job that creates the children and
 * the coordinator that checks each request (`plannedRequest`) both read it here.
 */
export async function plannedTasks(
  deps: PlanReader,
  parent: RunView,
  plan: SpawnPlan,
  selectedChild?: SpawnPlan["children"][number],
): Promise<
  | {
      ok: true;
      stage: SpawnStage;
      tasks: SpawnTask[];
      destinations: Map<string, HandoffDestination>;
    }
  | { ok: false; error: { code: string; message: string }; retryable: boolean }
> {
  const no = (code: string, message: string, retryable: boolean) => ({
    ok: false as const,
    error: { code, message },
    retryable,
  });
  const config = await deps.config(parent);
  const top = config?.definition.spec.stages ?? [];
  const found = executionStages(top).find((s) => s.id === plan.stage.id);
  const stage = found?.kind === "spawn" && scopedSpawnStage(found, top);
  if (!stage) return no("no_configuration", "the run's configuration isn't loaded", true);
  const target = config?.spawns?.[stage.id];
  const destinations = new Map<string, HandoffDestination>();
  if (stage.inputs?.length || plan.children.some((c) => c.inputs !== undefined)) {
    if (
      !target?.inputs ||
      target.workflow !== plan.template ||
      canonical(target.inputs.map((x) => x.ref)) !== canonical(stage.inputs) ||
      plan.children.length > childCap(stage) ||
      !deps.handoffs
    )
      return no(
        "spawn_refused",
        "Missing pinned workflow, input contract or handoff authority.",
        false,
      );
    for (const child of selectedChild ? [selectedChild] : plan.children) {
      const scope = {
        parentRunId: parent.runId,
        caller: parent.workItem.requester,
        workflow: plan.template,
        childRunId: child.runId,
      };
      const inputs = child.inputs;
      if (!inputs || inputs.length !== target.inputs.length)
        return no("spawn_refused", "Missing planned bindings.", false);
      const checked = authorizeSpawnHandoff(
        deps.handoffs,
        scope,
        target.inputs,
        (_, index) => inputs[index],
      );
      if (!checked.ok || canonical(checked.value.bindings) !== canonical(inputs))
        return no("spawn_refused", "The planned handoff lacks current authorization.", false);
      if (checked.value.destination) destinations.set(child.runId, checked.value.destination);
      for (const [i, input] of target.inputs.entries()) {
        const binding = inputs[i];
        if (!binding) return no("spawn_refused", "Missing binding.", false);
        const read = await readSpawnInput(deps.handoffs, scope, input, binding);
        if (!read.ok) return no("spawn_refused", read.error.message, false);
      }
    }
  }
  if (plan.tasks === undefined)
    return { ok: true, stage, tasks: [singleTask(parent, stage)], destinations };
  const blob = await deps.blobs.get(plan.tasks);
  if (!blob) return no("tasks_missing", `the task list ${plan.tasks} isn't stored`, true);
  if (blob.content.byteLength > TASKS_BYTES)
    return no("invalid_tasks", "Task list exceeds byte limit.", false);
  let content: unknown;
  try {
    content = JSON.parse(new TextDecoder().decode(blob.content));
  } catch {
    content = undefined;
  }
  const checked = checkTaskList(content, childCap(stage), target?.params, target?.paramShape);
  if (!checked.ok) return no("invalid_tasks", checked.problems.join("; "), false);
  return { ok: true, stage, tasks: checked.tasks, destinations };
}

/**
 * What of a child's request says which work it is: everything the coordinator would otherwise
 * take from the request as given. The rest (the requester, the risk floor, the dependencies, the
 * depth) is the parent's own, read from its row whatever the request says (`spawnedBy`).
 */
const WORK = ["workflow", "title", "body", "params", "labels", "repo", "source"] as const;

/**
 * The request a planned child is created with (P2-F77, M3): built again here from the parent's
 * recorded plan and the task list it pins (`plannedTasks`, `childRequest`), for the child
 * `spawnedBy` found. The request as submitted must say the same work: the same workflow (the
 * version the plan recorded), title, body, params, labels, repository and source. One that
 * differs is refused (`spawn_refused`, naming what differs), so a planned child's ids, and with
 * them the parent's requester and risk floor, are never given to other work. Answers the request
 * as planned; those fields are all the coordinator reads of the one submitted.
 */
export async function plannedRequest(
  deps: PlanReader,
  parent: RunView,
  by: SpawnedBy,
  request: WorkItemRequest,
): Promise<Result<WorkItemRequest>> {
  const no = (code: string, message: string): Result<WorkItemRequest> => ({
    ok: false,
    error: { code, message },
  });
  const { stage: at, task: id, depth, riskFloor } = by.origin;
  const plan = parent.spawned?.[iterationPath(at)];
  const child = plan?.children.find((c) => c.task === id);
  if (!plan || !child)
    return no("spawn_refused", `Run ${parent.runId} planned no such child of ${at.id}.`);
  const made = await plannedTasks(deps, parent, plan, child);
  if (!made.ok)
    return no(
      made.error.code,
      `The plan of ${at.id} in run ${parent.runId} can't be read: ${made.error.message}.`,
    );
  const task = made.tasks.find((t) => t.id === child.task);
  if (!task) return no("invalid_tasks", `The planned list has no task ${child.task}.`);
  const planned = childRequest(
    parent,
    made.stage,
    plan,
    child,
    task,
    depth,
    riskFloor,
    made.destinations.get(child.runId),
  );
  if (canonical(request.spawn?.inputs) !== canonical(planned.spawn?.inputs))
    return no("spawn_refused", "The submitted handoff bindings differ from the plan.");
  const differs = WORK.filter((key) => canonical(request[key]) !== canonical(planned[key]));
  if (differs.length > 0)
    return no(
      "spawn_refused",
      `The request isn't the one run ${parent.runId} planned for ${child.task}: its ${differs.join(", ")} ${differs.length === 1 ? "differs" : "differ"} from the plan and its task list.`,
    );
  return { ok: true, value: planned };
}

/**
 * Creates a planned stage's children, each through the coordinator, dependencies first. Every
 * child's ids come from its dedupe key, so a job delivered again (a restart between two children)
 * creates none twice: the ones that exist answer as duplicates.
 */
export async function createChildren(deps: SpawnerDeps, job: SpawnJob): Promise<SpawnResultBody> {
  const parent = await deps.view(job.runId);
  const timer = parseSpawnTimer(job.timerId);
  const plan = timer ? parent?.spawned?.[iterationPath(timer.stage)] : undefined;
  if (
    !parent ||
    !plan ||
    plan.request?.timer !== job.timerId ||
    parent.current.kind !== "spawn" ||
    iterationPath(parent.current.stage) !== iterationPath(plan.stage)
  )
    return { skipped: true };
  const submit = deps.submit;
  if (!submit)
    return failure(
      "no_spawner",
      "this factory was started without a coordinator to create work items through",
      false,
    );
  const made = await plannedTasks(deps, parent, plan);
  if (!made.ok) return failure(made.error.code, made.error.message, made.retryable);
  const { stage, tasks } = made;
  const depth =
    parent.workItem.parent === undefined
      ? 0
      : (await loadLineage(deps.view, parent.runId, parent.workItem.parent.runId)).depth;
  const created: Extract<SpawnResultBody, { ok: true }>["children"] = [];
  const requests = [];
  for (const child of inDependencyOrder(plan.children)) {
    const task = tasks.find((t) => t.id === child.task);
    if (!task) return failure("invalid_tasks", `the list has no task ${child.task}`, false);
    requests.push({
      child,
      request: childRequest(
        parent,
        stage,
        plan,
        child,
        task,
        depth + 1,
        parent.risk?.tier,
        made.destinations.get(child.runId),
      ),
    });
  }
  for (const { child, request } of requests) {
    let answer: Result<WorkItemAccepted>;
    try {
      answer = await submit(request);
    } catch (error) {
      return failure("submit_failed", error instanceof Error ? error.message : String(error), true);
    }
    if (!answer.ok)
      return failure(
        answer.error.code,
        `${child.task}: ${answer.error.message}`,
        !finalSubmissionErrors.has(answer.error.code),
      );
    if (answer.value.runId !== child.runId || answer.value.workItemId !== child.workItemId)
      return failure("spawn_mismatch", `${child.task} was created under other ids`, false);
    // A run already there under the child's key is this child only if its work item says so:
    // made by this parent's spawn stage, for this task (RT4-03). Anything else squats the key.
    if (
      answer.value.duplicate &&
      !(await isPlannedChild(deps, parent, iterationPath(plan.stage), child))
    )
      return failure(
        "spawn_mismatch",
        `${child.task}: run ${child.runId} already exists under the child's key, and isn't run ${parent.runId}'s child for stage ${stage.id} and task ${child.task}`,
        false,
      );
    created.push({
      task: child.task,
      runId: child.runId,
      workItemId: child.workItemId,
      duplicate: answer.value.duplicate,
    });
  }
  return { ok: true, children: created };
}

/** Whether the run under a child's ids is the one this parent's stage made for that task. */
async function isPlannedChild(
  deps: SpawnerDeps,
  parent: RunView,
  stageId: string,
  child: { task: string; runId: string; workItemId: string },
): Promise<boolean> {
  const existing = await deps.view(child.runId);
  if (!existing) return false;
  const item = existing.workItem;
  return (
    item.id === child.workItemId &&
    item.parent?.runId === parent.runId &&
    item.parent.workItemId === parent.workItem.id &&
    existing.parentRunId === parent.runId &&
    item.dedupeKey === spawnKey(parent.runId, stageId, child.task) &&
    item.source.type === SPAWN_SOURCE &&
    item.source.externalId === `${parent.runId}:${stageId}:${child.task}`
  );
}

/** A spawned child's change merged: each sibling that depends on it looks at its dependencies. */
export async function notifyDependents(deps: SpawnerDeps, job: MergedJob): Promise<Json> {
  const run = await deps.view(job.runId);
  const parentId = run?.workItem.parent?.runId;
  if (!run?.merged || parentId === undefined) return { skipped: true };
  const planned = plannedChild(await deps.view(parentId), run.runId);
  if (!planned) return { skipped: true };
  let told = 0;
  for (const sibling of planned.plan.children)
    if (sibling.dependsOn.includes(planned.child.task)) {
      await deps.poke(sibling.runId, `merged:${planned.child.workItemId}`);
      told += 1;
    }
  return { ok: true, told };
}
