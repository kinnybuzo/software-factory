import type {
  Actor,
  Binding,
  EventEnvelope,
  Principal,
  Stage,
  StageInstance,
} from "@agentrail/contracts";
import type { Fact, Json } from "@agentrail/core";
import { type ChangeStats, NO_CHANGE, scopeOf, UNKNOWN_CHANGE } from "../cel.ts";
import type { CompiledWorkflow } from "../compile.ts";
import type { ApprovalPolicies, BudgetBook, DirectoryView, TeamPolicyView } from "../contract.ts";
import { loopBody, loopScope } from "../loop.ts";
import {
  currentChange,
  foldRun,
  type RunView,
  recordedStats,
  sameStageInstance,
} from "../state.ts";
import type { DomainDeps, LeaseRows, Refusal } from "./commands.ts";

export type DecisionContext = {
  s: RunView;
  now: number;
  iso: string;
  stream: string;
  actor: Actor;
  config: CompiledWorkflow;
  deps: DomainDeps;
  /** The team's directory as this command's transaction read it. Undefined in solo mode. */
  directory?: DirectoryView;
  /** The approval policies for this command: over `directory` in team mode. */
  approvals: ApprovalPolicies;
  /**
   * Wave 4: the team policy this command's transaction read, when the engine has one (team
   * mode); version 0 before the first. Undefined: no policy to check a start against.
   */
  teamPolicy?: TeamPolicyView;
  /** Wave 4: the budget book this command's transaction read. */
  book?: BudgetBook;
  /**
   * This run's inconclusive-gate resolutions, by artifact hash then gate: the command's
   * transaction read it from the `resolutions` global projection (P2-F76), never from `s`, which
   * is `perStream` and so never gets a version-bump fold over a store from before this existed.
   */
  resolutions?: Record<string, Record<string, "pass" | "fail">>;
  /**
   * A person's `retry` of a block (P2-R3d M1): a merge's statistics the log records as `unknown`
   * are read again for this decision, from this process's description of the change made while
   * preparing it. That is the person's ask to read them again; any other decision reads what the
   * log records, never a process's cache.
   */
  reread?: boolean;
  /** The key of the command being decided: what a live guidance's id is made from. */
  key?: string;
  /** The command's correlationId, mirrored onto synthetic events folded during decision. */
  correlationId?: string;
  /** Core's lease rows as this command's transaction read them (P2-F77): live guidance reads them. */
  leases?: LeaseRows;
  waitClock?: import("../wait.ts").RunClock | undefined;
  facts: Fact[];
  /** Continues stage traversal after a command handler completes a stage. */
  advance(context: DecisionContext, from: string): void;
};

export const DAY = 86_400_000;

export class Refused extends Error {
  readonly refusal: Refusal;
  constructor(code: string, message: string) {
    super(message);
    this.refusal = { code, message };
  }
}

export const refuse = (code: string, message: string): never => {
  throw new Refused(code, message);
};

export function synthetic(m: DecisionContext, type: string, payload: unknown): EventEnvelope {
  const seq = m.facts.length;
  return {
    id: `pending:${seq}`,
    node: "pending",
    seq,
    hlc: "",
    type,
    typeVersion: 1,
    stream: m.stream,
    actor: m.actor,
    occurredAt: m.iso,
    ...(m.correlationId === undefined ? {} : { correlationId: m.correlationId }),
    payload,
  };
}

export function emit(m: DecisionContext, type: string, payload: Record<string, unknown>) {
  const stage = payload.stage as StageInstance | undefined;
  if (
    stage &&
    m.s.loop &&
    stage.iteration === undefined &&
    stage.id.startsWith(m.s.loop.stage.id + ".")
  )
    payload = { ...payload, stage: { ...stage, iteration: m.s.loop.iteration } };
  const clean = JSON.parse(JSON.stringify(payload)) as Json;
  const first =
    m.facts.length === 0 &&
    /^[^:]+:\d+$/.test(m.s.lastEventId) &&
    !m.s.lastEventId.startsWith("pending:");
  m.facts.push({
    type,
    typeVersion: 1,
    payload: clean,
    ...(first ? { causationId: m.s.lastEventId as `${string}:${number}` } : {}),
  });
  m.s = foldRun(m.s, synthetic(m, type, clean)) as RunView;
}

export const iso = (ms: number) => new Date(ms).toISOString();

export const samePrincipal = (a: Principal | undefined, b: Principal | undefined) =>
  a !== undefined && b !== undefined && a.kind === b.kind && a.id === b.id;

/**
 * One forge account, for separation of duties: a person and a bot with the same login are the
 * same account (the factory acting with a person's token is `bot:<login>`, and that account's
 * reviews arrive as `user:<login>`), and logins compare without case.
 */
const accountOf = (p: Principal) =>
  `${p.kind === "user" || p.kind === "bot" ? "account" : p.kind}:${p.id.toLowerCase()}`;

export const sameAccount = (a: Principal | undefined, b: Principal | undefined) =>
  a !== undefined && b !== undefined && accountOf(a) === accountOf(b);

/** The same execution: id, attempt and fanout branch. */
export const sameStage = (a: StageInstance, b: StageInstance) => sameStageInstance(a, b);

export function stages(m: DecisionContext): Stage[] {
  const top = m.config.definition.spec.stages;
  const loop = m.s.loop && top.find((s) => s.id === m.s.loop?.stage.id);
  return loop?.kind === "loop" ? loopBody(loop) : top;
}

export function stageDef(m: DecisionContext, id: string): Stage | undefined {
  return stages(m).find((s) => s.id === id);
}

export function waitMs(m: DecisionContext) {
  return m.deps.waitMs ?? 7 * DAY;
}

/** The CEL scope of the run as it stands. */
export function runScope(
  view: RunView,
  config: CompiledWorkflow,
  deps: DomainDeps,
  change?: ChangeStats | typeof UNKNOWN_CHANGE,
) {
  const decls = config.definition.spec.artifacts ?? {};
  const artifacts: Record<
    string,
    { schema?: NonNullable<(typeof decls)[string]["schema"]>; content?: unknown }
  > = {};
  for (const [name, a] of Object.entries(view.artifacts)) {
    const schema = decls[name]?.schema;
    if (schema === undefined) continue;
    const content = deps.contents.get(a.hash);
    artifacts[name] = { schema, ...(content === undefined ? {} : { content }) };
  }
  return scopeOf({
    workItem: view.workItem,
    params: { ...(config.definition.spec.params ?? {}), ...view.params },
    ...(config.paramShape === undefined ? {} : { paramShape: config.paramShape }),
    ...(view.risk ? { risk: view.risk.tier } : {}),
    run: { id: view.runId, status: view.status, ...(view.reason ? { reason: view.reason } : {}) },
    change: change ?? changeStatsOf(view, deps),
    artifacts,
  });
}

/**
 * A change's paths and size as a decision reads them (P2-R3d M1): what the run's log records
 * (a merge's, `fanout.integrated.stats`), else this process's description of it (an agent's
 * change, whose statistics the log doesn't keep). Undefined: neither has them. `reread`: a
 * person's retry, which reads a recorded `unknown` again.
 */
export function changeStats(
  view: RunView,
  deps: DomainDeps,
  hash: string,
  reread = false,
): ChangeStats | typeof UNKNOWN_CHANGE | undefined {
  const recorded = recordedStats(view, hash);
  if (recorded !== undefined && !(reread && recorded === UNKNOWN_CHANGE)) return recorded;
  return deps.contents.stats(hash) ?? recorded;
}

/**
 * What CEL sees of the run's change (P2-R3a H8): its paths and size, an empty change when the run
 * has none yet, and `unknown` when it has one whose statistics aren't known, which is never an
 * empty change: an expression that reads it fails, and the risk rules fail closed. A merge's are
 * the log's (P2-R3d M1).
 */
export function changeStatsOf(
  view: RunView,
  deps: DomainDeps,
  reread = false,
): ChangeStats | typeof UNKNOWN_CHANGE {
  const head = currentChange(view);
  if (!head) return NO_CHANGE;
  return changeStats(view, deps, head.hash, reread) ?? UNKNOWN_CHANGE;
}

export function scope(m: DecisionContext, change?: ChangeStats | typeof UNKNOWN_CHANGE) {
  const base = runScope(m.s, m.config, m.deps, change ?? changeStatsOf(m.s, m.deps, m.reread));
  const active = m.s.loop;
  return active ? loopScope(base, active.stage.id, active.iteration, active.withoutGain) : base;
}

/** Bindings are equal when they name the same artifacts with the same hashes, in any order. */
export function sameBindings(a: readonly Binding[], b: readonly Binding[]): boolean {
  if (a.length !== b.length) return false;
  const key = (x: Binding) => `${x.name}\u0000${x.hash}`;
  const left = a.map(key).sort();
  const right = b.map(key).sort();
  return left.every((k, i) => k === right[i]);
}

export const MIN_REASON = 10;
