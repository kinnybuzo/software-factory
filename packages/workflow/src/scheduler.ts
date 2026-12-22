/**
 * The one-process scheduler: it hands each kind of work to its interface and reports the result
 * back as a command. Each round (`tick`):
 *
 * 1. fires due timers (approval reminders and expiry, wait deadlines, effect retries);
 * 2. dispatches outbox effects to their `Effector` (`effect_started` first, under the effector's
 *    actor and approval, once per delivery attempt, so the timeline shows every one; the result is
 *    decided in the transaction that finishes the outbox row). A `lookup` effector's redelivery
 *    waits on core's monotonic clock (ADR-0018); a store this engine may not write (a replica, a
 *    clock ahead) leaves the round without dispatching, rather than spinning;
 * 3. sweeps the leases (dispatch.ts): an attempt whose lease expired (a crashed worker) is
 *    recorded `stalled` and offered again, with the last exported resume bundle, and every lease
 *    that is no longer live loses its access;
 * 4. walks the active runs: a gate pass runs through the `GatePassRunner`; an approval stage is
 *    opened with its resolver inputs; work for an attempt that is no longer current (a cancel) is
 *    aborted;
 * 5. lets the in-process worker claim attempts while it has free slots: every agent attempt is
 *    granted through `WorkerService` (the dispatcher), here or to a worker in another process
 *    (ADR-0014), and runs through the `AgentStageExecutor` with heartbeats that renew its lease.
 *    A round waits for a claim only until its lease is granted: preparing the request (the
 *    repository's base, the inputs) may be slow, so it goes on in the background, one claim at a
 *    time, counted as in-flight work, and the next round's timers, effects and sweep don't wait
 *    for it (M7);
 * 6. after the merge, looks at the forge through the `ForgeObserver` (observe.ts), at most once
 *    per `observeMs` per subject, in the background: a merge in the merge queue until the queue
 *    merges it (out of the queue counts only when seen twice in a row), each `verify_live` gate
 *    until it has a result, and a rollback's revert pull request until it merges or closes. Only
 *    news is recorded. The revert watch runs when its timer fires, through the outbox
 *    (domain.ts), so it works on a run that ended.
 *
 * Phase 2 (P2-37): a fanout's branches are attempts like any other (each under its own lease,
 * dispatch.ts), each branch's gate pass runs as any pass does (the fanout's gates, and its judge),
 * and a partitioned fanout's merge is delivered from the outbox to the `BranchIntegrator`.
 *
 * Agent stages and gate passes run in the background and report when they finish. `run(signal)`
 * loops until the signal aborts, then stops every attempt, hands its lease back (so the next
 * start picks it up at once) and returns. `workers` is the dispatcher, the `WorkerService` the
 * worker routes serve (`@agentrail/sync`); `localWorker: false` leaves every attempt to them.
 */
import type {
  DecisionAuthoritySnapshot,
  NodeId,
  Principal,
  StageInstance,
} from "@agentrail/contracts";
import type { Delivered, Json } from "@agentrail/core";
import type { BenchPlacement } from "@agentrail/gates";
import type { StoreTransaction } from "@agentrail/store";
import { dispatchGatePass } from "./bench-dispatch.ts";
import { digestOf, gitChangeHash } from "./canonical.ts";
import { type ChangeStats, UNKNOWN_CHANGE } from "./cel.ts";
import type {
  AgentStageExecutor,
  ArtifactPassRequest,
  BranchIntegrator,
  Effector,
  EffectRequest,
  EffectResult,
  EffectSubmissionFence,
  GatePassRequest,
  GatePassRunner,
  IntegrationResult,
  Result,
} from "./contract.ts";
import { changeStats, recordableStats } from "./decide.ts";
import {
  createDispatcher,
  type DispatcherOptions,
  type DispatchTimers,
  type LeaseAccess,
  LOCAL_GRANT,
} from "./dispatch.ts";
import { errorText, type RepoInfo } from "./dispatch-request.ts";
import { type EffectJob, effectActor, isObserveJob, type ObserveJob, SYSTEM } from "./domain.ts";
import { gitChangeOf, runStream, type WorkflowEngine } from "./engine.ts";
import {
  fanoutOf,
  type IntegrateJob,
  integrateRef,
  isIntegrateJob,
  passGatesOf,
} from "./fanout.ts";
import { DEFAULT_OBSERVED_FORGE, effectForge } from "./forge-effects.ts";
import type { ForgeObserver } from "./observe.ts";
import { RESOLUTIONS, resolutionsOf } from "./resolutions.ts";
import {
  dispatchRestrictedPublication,
  type RestrictedPublication,
} from "./restricted-publication.ts";
import {
  agentAttempt,
  currentChange,
  isIssueStatus,
  isReviewResponse,
  latestAppliedEffect,
  mergeEffectOf,
  type PassRecord,
  pullNumberFor,
  REVIEW_RESPONSE_BYTES,
  type RunView,
  revertKeyOf,
  stageKey,
  TERMINAL,
  windowTimerOf,
} from "./state.ts";
import { WithdrawalRefused } from "./withdrawal/engine.ts";
import { createWorkerRunner } from "./worker.ts";
import type { PreviewPublisher } from "./worker-preview.ts";

export type SchedulerOptions = {
  /** Additional hosted relay/process revocations. Reject until they are acknowledged. */
  revokeWithdrawal?(runId: string): Promise<void>;
  engine: WorkflowEngine;
  executor: AgentStageExecutor;
  gates: GatePassRunner;
  benchPlacement?: BenchPlacement;
  /** The composition root binds a domain reader and measurement freshness to this run and stage. */
  gatePassInputs?(
    run: RunView,
    stage: GatePassRequest["stage"],
  ): Pick<GatePassRequest, "artifacts" | "fresh">;
  effectors: readonly Effector[];
  /** The repository an agent stage clones, and its base. */
  resolveRepo(slug: string, signal: AbortSignal): Promise<Result<RepoInfo>>;
  /** What the coordinator adds to each attempt's request: its resolved profile and context. */
  requestOptions?: DispatcherOptions["requestOptions"];
  /** The live-session ring the dispatcher appends to and the server reads (ADR-0020 §5). */
  sessions?: DispatcherOptions["sessions"];
  /** Resolve the approval's eligible, fenceable effect scope before issuing the replayable command. */
  authoritySnapshot?(
    run: RunView,
    stage: StageInstance,
  ): Promise<DecisionAuthoritySnapshot | undefined>;
  submissionFence?: EffectSubmissionFence;
  restrictedPublication?: RestrictedPublication;
  /** What approval resolvers look up (CODEOWNERS, teams). Changed paths are filled in here. */
  resolverInputs?(
    run: RunView,
    stage: StageInstance,
  ): Promise<{ codeowners?: string; teams?: Record<string, Principal[]> }>;
  /**
   * Reads the forge after the merge: the merge queue, `verify_live`'s checks, the revert pull
   * request and the revert watch. Without one, a live gate records an `error` at once, a queued
   * merge waits until its deadline, and the revert watch finds nothing.
   */
  observer?: ForgeObserver;
  /** How often one subject (a queued merge, a live gate, a revert PR) is looked at. Default 30 s. */
  observeMs?: number;
  /** This scheduler's worker id: the in-process worker's, the lease holder. Unique per process. */
  workerId: string;
  leaseTtlMs?: number;
  heartbeatMs?: number;
  /** How long a claimed attempt has to prepare its request. Default 120 s. */
  requestPrepareMs?: number;
  /**
   * The timers the dispatcher renews a lease with while it holds it for a worker (a claim until
   * its assignment is handed out, a report while it is checked), for tests that drive time.
   * Default `setTimeout`/`clearTimeout`.
   */
  leaseTimers?: DispatchTimers;
  /**
   * The monotonic clock for preparation and handover deadlines, for tests that drive time.
   * Default `performance.now`.
   */
  leaseMonotonic?: () => number;
  /** Agent stages run at once. */
  maxConcurrent?: number;
  /** How long a claimed effect is hidden from other dispatches. */
  effectVisibilityMs?: number;
  /** How often `run` polls when nothing wakes it. */
  pollMs?: number;
  onError?(error: unknown): void;
  /**
   * Phase 2 (ADR-0014, ADR-0018): what each lease gets: a git session, a model token, a
   * data-plane grant for a worker behind the relay, the broker's lease deadline. Without `git` the
   * executor opens its own sessions, as in Phase 1.
   */
  access?: LeaseAccess;
  /**
   * Run attempts in this process, through the same `WorkerService` a remote worker calls.
   * Default true. False: a coordinator that leaves every attempt to its workers.
   */
  localWorker?: boolean;
  /**
   * ADR-0020: how the in-process worker serves a preview (`WorkerRunnerOptions.previews`). Without
   * one, its attempts open none.
   */
  previews?: PreviewPublisher;
  /** This coordinator's node id, for the workers' welcome. Default: the engine's. */
  node?: NodeId;
  /**
   * Phase 2 (P2-37): merges a partitioned fanout's branches. Without one, a fanout that
   * integrates blocks, saying no integrator is configured.
   */
  integrator?: BranchIntegrator;
  /**
   * R3e N1: the worker a run is held for, or undefined (`DispatcherOptions.heldFor`). A held
   * run's attempts go only to that worker's `claimRun` for the run: the in-process worker and
   * every other worker, and any unrestricted claim, pass it over. Asked when a claim picks its
   * candidates, and again with `tx` in the transaction that finally admits the lease, so a hold
   * placed while a claim was prepared still wins. `factory up` passes the live Factory MCP
   * sessions' lookup (`factorySessions(store, clock).heldFor`), so a session issued for a run
   * claims its attempts.
   */
  heldFor?(runId: string, tx?: StoreTransaction): NodeId | undefined | Promise<NodeId | undefined>;
};

/**
 * ADR-0018: an effector that requires approval must declare itself `idempotent`. A `lookup` effect
 * can still duplicate when the forge commits the first call after a redelivery's lookup, so one
 * declared `lookup` (or `at_least_once`) may never carry an approval, and the scheduler refuses to
 * start. So does one that declares nothing (M6): the domain would read it as `lookup`, and an
 * approved write's guarantee is never a guess. An effector without approval may stay undeclared
 * (`lookup`), as in Phase 1.
 */
export function checkEffectors(effectors: readonly Effector[]): void {
  for (const e of effectors)
    if (e.requiresApproval && e.guarantee !== "idempotent")
      throw new Error(
        e.guarantee === undefined
          ? `${e.name} requires approval, so it must declare its guarantee: idempotent (ADR-0018)`
          : `${e.name} requires approval, so it must be idempotent, not ${e.guarantee} (ADR-0018)`,
      );
}

export function createScheduler(options: SchedulerOptions) {
  checkEffectors(options.effectors);
  const { engine } = options;
  const core = engine.core;
  const ttl = options.leaseTtlMs ?? 60_000;
  const heartbeatMs = options.heartbeatMs ?? Math.max(1000, Math.floor(ttl / 3));
  const maxConcurrent = options.maxConcurrent ?? 2;
  const passes = new Map<
    string,
    { controller: AbortController; done: Promise<void>; runId: string }
  >();
  const opening = new Set<string>();
  const rerun = new Map<string, string[]>();
  const observeMs = options.observeMs ?? 30_000;
  /** Looks at the forge in flight, by subject, and when each subject was last looked at. */
  const observing = new Map<string, Promise<void>>();
  const looked = new Map<string, number>();
  /** Consecutive looks that found a queued merge out of its queue, by merge effect key. */
  const outOfQueue = new Map<string, number>();
  const observeStop = new AbortController();
  /** The in-process worker's claims in flight (M7): one at a time, prepared beside the rounds. */
  let claiming: Promise<void> | undefined;
  /** Told when the in-process worker's claim starts preparing a granted attempt's request. */
  let preparing: (() => void) | undefined;
  let stopping = false;
  let wake: (() => void) | undefined;
  const report = (e: unknown) => options.onError?.(e);

  // ── Workers ────────────────────────────────────────────────────────────────────────────────

  /** The coordinator's `WorkerService`: every attempt is granted, renewed and reported here. */
  const workers = createDispatcher({
    engine,
    resolveRepo: options.resolveRepo,
    ...(options.requestOptions ? { requestOptions: options.requestOptions } : {}),
    ...(options.sessions ? { sessions: options.sessions } : {}),
    leaseTtlMs: ttl,
    heartbeatMs,
    ...(options.requestPrepareMs === undefined
      ? {}
      : { requestPrepareMs: options.requestPrepareMs }),
    ...(options.access ? { access: options.access } : {}),
    ...(options.node ? { node: options.node } : {}),
    ...(options.leaseTimers ? { timers: options.leaseTimers } : {}),
    ...(options.leaseMonotonic ? { monotonic: options.leaseMonotonic } : {}),
    ...(options.heldFor ? { heldFor: options.heldFor } : {}),
    onPreparing: (worker) => {
      if (worker === options.workerId) preparing?.();
    },
    onError: report,
  });
  /**
   * The one-process path: a worker in this process, calling the same service. Its clocks are
   * the coordinator's, so it keeps no deadline of its own; a lost lease shows as a refused renewal.
   */
  const local =
    options.localWorker === false
      ? undefined
      : createWorkerRunner({
          service: workers,
          worker: options.workerId,
          executor: options.executor,
          hello: {
            protocol: 1,
            version: "local",
            pools: ["*"],
            providers: ["*"],
            harnesses: ["*"],
            capacity: { agents: maxConcurrent },
          },
          clocks: false,
          claimWaitMs: 0,
          ...(options.previews ? { previews: options.previews } : {}),
          onError: report,
        });
  if (local) workers.admit(options.workerId, LOCAL_GRANT);

  function kick() {
    wake?.();
  }

  // ── Effects ────────────────────────────────────────────────────────────────────────────────

  const withdrawal = engine.options.modelWithdrawal;
  const submitting = new Map<AbortController, string>();

  async function reconcileWithdrawals(ids?: readonly string[]) {
    if (!withdrawal) return [];
    const pending = await core.leases.under((tx) => withdrawal.authority.pending(tx));
    if (!pending.ok) throw Error("Only the coordinator may reconcile model withdrawals.");
    const selected = ids && new Set(ids);
    return Promise.all(
      pending.value
        .filter((id) => !selected || selected.has(id))
        .map(async (runId) => {
          try {
            local?.abortRun(runId);
            for (const [controller, id] of submitting) if (id === runId) controller.abort();
            for (const pass of passes.values()) if (pass.runId === runId) pass.controller.abort();
            const revoked = await Promise.allSettled([
              workers.revokeRunAccess(runId),
              options.revokeWithdrawal?.(runId),
            ]);
            for (const result of revoked) if (result.status === "rejected") throw result.reason;
            if ([...submitting.values()].includes(runId))
              throw Error("Effect submission is still closing.");
            const result = await engine.handle({
              stream: runStream(runId),
              actor: SYSTEM.coordinator,
              key: "model-withdrawal:" + runId,
              body: { type: "model_withdrawal_cancel" },
            });
            if (!result.ok || !result.ids.length)
              throw Error("Model withdrawal cancellation was refused.");
            return { ok: true as const, runId };
          } catch (error) {
            report(error);
            return { ok: false as const, runId, error: "cancellation_pending" as const };
          }
        }),
    );
  }

  /** Begin the adapter handoff under the same writer lock as withdrawal. Await the
   * reply outside the lock: an adapter may use the store during submission. */
  async function dispatchAllowed<T>(
    runId: string,
    controller: AbortController,
    send: () => Promise<T>,
  ): Promise<T> {
    if (!withdrawal) return send();
    try {
      const started = await core.leases.under(async (tx) => {
        if (!(await withdrawal.authority.allowsDispatch(tx, runId)))
          throw new WithdrawalRefused("model_withdrawn");
        submitting.set(controller, runId);
        const reply = send();
        // Observe a rejection while the writer finishes its transaction.
        void reply.catch(() => {});
        return { reply };
      });
      if (!started.ok) throw new WithdrawalRefused("not-authority");
      return await started.value.reply;
    } finally {
      submitting.delete(controller);
    }
  }

  async function deliver(effect: Delivered): Promise<Json> {
    if (isObserveJob(effect.request)) return searchForRevert(effect.request);
    if (isIntegrateJob(effect.request)) return integrate(effect.request);
    const job = effect.request as EffectJob;
    const v = await engine.prepare(job.runId);
    const fx = v?.effects[job.idempotencyKey];
    if (!v || !fx) return { skipped: true };
    const effector = options.effectors.find((e) => e.name === fx.effect);
    if (!effector)
      return {
        ok: false,
        error: { code: "unknown_effector", message: `${fx.effect} isn't installed` },
        retryable: false,
      };
    const actor = effectActor(fx);
    // One start per delivery attempt (ADR-0018): a redelivery is recorded too, under its own key.
    const receipt = await engine.handle({
      key: `effect-start:${effect.key}:${effect.attempt.n}`,
      stream: runStream(job.runId),
      actor,
      body: { type: "effect_started", key: job.idempotencyKey },
    });
    const after = await engine.view(job.runId);
    const started = after?.effects[job.idempotencyKey];
    if (
      !receipt.ok ||
      !receipt.ids.length ||
      !after ||
      started?.status !== "started" ||
      (started.calendarStartId && !receipt.ids.some((id) => id === started.calendarStartId)) ||
      (fx.status === "started" && started.starts === fx.starts)
    )
      return { skipped: true };
    // A run that ended (a cancel accepted) makes no new write, even for an effect started before;
    // only its revert runs after the end.
    if (
      TERMINAL.has(after.status) &&
      started.stage.id !== "revert" &&
      !isIssueStatus(started, after.runId)
    )
      return { skipped: true };
    const approval = fx.approvalId === undefined ? undefined : after.approvals[fx.approvalId];
    const change = fx.artifactHash === undefined ? undefined : gitChangeOf(after, fx.artifactHash);
    const request: EffectRequest = {
      runId: job.runId,
      stage: fx.stage,
      idempotencyKey: job.idempotencyKey,
      ...(started.calendar && {
        calendar: {
          scope: started.calendar.scope,
          ...(started.calendar.consumedOverrideId && {
            overrideId: started.calendar.consumedOverrideId,
          }),
        },
      }),
      effect: fx.effect,
      ...(approval
        ? { approval: { approvalId: approval.approvalId, bindsTo: approval.bindsTo } }
        : {}),
      ...(change ? { change } : {}),
      ...(fx.artifactHash && { artifactHash: fx.artifactHash }),
      workItem: after.workItem,
      params: fx.params ?? {},
    };
    let result: EffectResult;
    try {
      if (isReviewResponse(fx, v.runId)) {
        const hash = fx.params?.responseHash;
        const blob = typeof hash === "string" ? await engine.options.blobs.get(hash) : undefined;
        if (!blob?.content.byteLength || blob.content.byteLength > REVIEW_RESPONSE_BYTES)
          throw Error("The review response is missing or exceeds the size limit.");
        const body = new TextDecoder("utf-8", { fatal: true }).decode(blob.content);
        request.params = { number: fx.params?.number, body };
      }
      const controller = new AbortController();
      const signal = controller.signal;
      const publication = await dispatchRestrictedPublication(
        options.restrictedPublication,
        after,
        fx,
        request,
        !!approval?.auto,
        signal,
        (send) => dispatchAllowed(job.runId, controller, send),
      );
      if (publication) return JSON.parse(JSON.stringify(publication)) as Json;
      if (approval?.auto) {
        const fence = options.submissionFence;
        const authority = approval.authority;
        const artifactHash = fx.artifactHash;
        if (!fence || !authority || !artifactHash)
          throw Error("Automatic submission requires a recorded grant and a submission fence.");
        const submitted = await dispatchAllowed(job.runId, controller, () =>
          fence.submit({ ...request, authority, artifactHash }, signal),
        );
        if (!submitted.ok) {
          if (["missing_authority_or_binding", "human_required"].includes(submitted.error.code))
            return {
              status: "awaiting_human",
              artifactHash,
              revokedApprovalId: approval.approvalId,
              humanApprovalId: "human-" + digestOf([fx.key, approval.approvalId]).slice(7, 39),
            };
          return {
            ok: false,
            error: { code: "outcome_unknown", message: submitted.error.message },
            retryable: true,
          };
        }
        return JSON.parse(JSON.stringify(submitted.value)) as Json;
      }
      result = await dispatchAllowed(job.runId, controller, () => effector.apply(request, signal));
    } catch (error) {
      if (error instanceof WithdrawalRefused) return { skipped: true };
      result = {
        ok: false,
        error: {
          code: approval?.auto ? "outcome_unknown" : "effector_threw",
          message: errorText(error),
        },
        retryable: !!approval?.auto,
      };
    }
    return JSON.parse(JSON.stringify(result)) as Json;
  }

  // ── A fanout's merge (P2-37) ───────────────────────────────────────────────────────────────

  /**
   * Merges a partitioned fanout's branches, when its timer fired (the outbox delivers it). A row
   * the run has moved past merges nothing. The integrator's answer is recorded as it came; the
   * decider checks the merge against what was asked.
   */
  async function integrate(job: IntegrateJob): Promise<Json> {
    const v = await engine.prepare(job.runId);
    const f = v?.fanout;
    const config = v ? engine.config(v.configDigest) : undefined;
    const def = f && config ? fanoutOf(config.definition.spec.stages, f.stage.id) : undefined;
    if (
      !v ||
      !f ||
      !def ||
      f.integration?.timer !== job.timerId ||
      f.integrated ||
      TERMINAL.has(v.status)
    )
      return { skipped: true };
    if (!options.integrator)
      return {
        ok: false,
        error: {
          code: "no_integrator",
          message: "no branch integrator is configured",
          retryable: false,
        },
      };
    const branches = [];
    for (const b of f.branches) {
      const record = Object.values(b.artifacts).find((a) => a.type === "git/change");
      const change = record ? gitChangeOf(v, record.hash, record) : undefined;
      if (!record || !change || b.partition === undefined)
        return {
          ok: false,
          error: {
            code: "branch_missing",
            message: `${b.branch} has no change to merge`,
            retryable: false,
          },
        };
      branches.push({ branch: b.branch, partition: b.partition, change });
    }
    const first = branches[0]?.change.git;
    if (!first)
      return {
        ok: false,
        error: { code: "branch_missing", message: "no branches", retryable: false },
      };
    const result = await options.integrator
      .integrate(
        {
          runId: v.runId,
          stage: f.stage,
          integrationId: job.timerId,
          repo: first.repo,
          baseRef: first.baseRef,
          baseSha: first.baseSha,
          branches,
          targetRef: integrateRef(v.runId, def.id, f.stage.iteration),
          output: branches[0]?.change.name ?? "change",
        },
        observeStop.signal,
      )
      .catch((error: unknown) => ({
        ok: false as const,
        error: { code: "integrator_threw", message: errorText(error), retryable: true },
      }));
    // An answer that isn't a merge goes to the decider as it came; it checks it.
    const value = result.ok ? (result.value as Partial<IntegrationResult> | undefined) : undefined;
    if (value?.outcome !== "merged") return JSON.parse(JSON.stringify(result)) as Json;
    // The merge's paths and size, read here before its answer is decided (P2-R3a H8): the
    // decider classifies the merged change and may move on in the same decision, so its
    // statistics travel with the answer instead of waiting for a cache that has none yet. Read
    // only for a change whose hash is of its own commits (the decider refuses any other), and
    // `unknown` when the description isn't there: never an empty change. Bounded as the event
    // records them before the answer is serialized (R3f M3): a merge too large for them (paths
    // or bytes) is still a merge, with `unknown` statistics, never an answer too large to record.
    const merged = value.change;
    let stats: ChangeStats | undefined;
    if (merged?.git && gitChangeHash(merged.git) === merged.hash) {
      try {
        stats = await engine.describe(merged);
      } catch (error) {
        report(error);
      }
    }
    const answer = { ok: true, value, stats: recordableStats(stats ?? UNKNOWN_CHANGE) };
    return JSON.parse(JSON.stringify(answer)) as Json;
  }

  // ── After the merge ────────────────────────────────────────────────────────────────────────

  /** The observer, for a change on `forge` only (#94): another forge's change has none. */
  const observerFor = (effect: string | undefined) =>
    effectForge(effect) === (options.observer?.forge ?? DEFAULT_OBSERVED_FORGE)
      ? options.observer
      : undefined;

  /** The revert watch's search, when its window closed (the outbox delivers it). */
  async function searchForRevert(job: ObserveJob): Promise<Json> {
    const v = await engine.prepare(job.runId);
    const merged = v?.merged;
    if (!v || !merged || !v.revertWatch) return { ok: true, found: null };
    const observer = observerFor(mergeEffectOf(v)?.effect);
    if (!observer)
      return {
        ok: false,
        error: {
          code: "no_observer",
          message: options.observer
            ? "the forge observer doesn't read the forge this change landed on"
            : "no forge observer is configured",
        },
        retryable: false,
      };
    const change = gitChangeOf(v, merged.changeHash) ?? gitChangeOf(v);
    const repo = change?.git.repo ?? v.workItem.repo;
    if (!repo)
      return {
        ok: false,
        error: { code: "no_repo", message: "the run names no repository" },
        retryable: false,
      };
    const number = merged.number ?? pullNumberFor(v, mergeEffectOf(v)?.effect);
    const found = await observer
      .findRevert(
        {
          repo,
          baseRef: change?.git.baseRef ?? "main",
          mergeSha: merged.sha,
          headSha: merged.headSha,
          ...(number === undefined ? {} : { pullRequest: number }),
          since: Date.parse(merged.at),
          until: Date.parse(v.revertWatch.until),
        },
        observeStop.signal,
      )
      .catch((error: unknown) => ({
        ok: false as const,
        error: { code: "observer_threw", message: errorText(error) },
      }));
    if (!found.ok) return { ok: false, error: found.error, retryable: true } as unknown as Json;
    return JSON.parse(JSON.stringify({ ok: true, found: found.value })) as Json;
  }

  /** Starts a look at the forge for `subject` unless one is in flight or it was looked at lately. */
  function look(subject: string, work: () => Promise<void>): boolean {
    if (observing.has(subject)) return false;
    const last = looked.get(subject);
    if (last !== undefined && engine.clock() - last < observeMs) return false;
    looked.set(subject, engine.clock());
    const done = work()
      .catch(report)
      .finally(() => {
        observing.delete(subject);
        kick();
      });
    observing.set(subject, done);
    return true;
  }

  function observeRun(v: RunView): boolean {
    const cur = v.current;
    const observer = options.observer;
    const stream = runStream(v.runId);
    const signal = observeStop.signal;
    if (cur.kind === "effect" && cur.queued && cur.key) {
      const key = cur.key;
      const fx = v.effects[key];
      const change = gitChangeOf(v, fx?.artifactHash);
      const number = cur.queued.number ?? pullNumberFor(v, fx?.effect);
      // A queued merge on another forge waits for its deadline, as with no observer (#94).
      const reader = observerFor(fx?.effect);
      if (!reader || !change || number === undefined) return false;
      return look(`merge:${key}`, async () => {
        const r = await reader.pullRequest(
          { repo: change.git.repo, number, headSha: change.git.headSha },
          signal,
        );
        if (!r.ok) return;
        const pull = r.value;
        if (pull.state === "open") {
          if (pull.queued !== false) {
            outOfQueue.delete(key);
            return;
          }
          // Out of the queue on two looks in a row, so a merge in progress isn't taken for a drop.
          const seen = (outOfQueue.get(key) ?? 0) + 1;
          outOfQueue.set(key, seen);
          if (seen < 2) return;
        }
        outOfQueue.delete(key);
        await engine.handle({
          key: `observed:${key}:${pull.state}`,
          stream,
          actor: SYSTEM.scheduler,
          body: { type: "observed", subject: "merge", key, pull } as unknown as Json,
        });
      });
    }
    if (cur.kind === "live") {
      const pass = v.passes[cur.passId];
      const config = engine.config(v.configDigest);
      const merged = v.merged;
      const landedOn = merged ? effectForge(mergeEffectOf(v)?.effect) : undefined;
      const foreign =
        observer !== undefined &&
        landedOn !== undefined &&
        landedOn !== (observer.forge ?? DEFAULT_OBSERVED_FORGE);
      const applied = merged ? undefined : latestAppliedEffect(v);
      const change = gitChangeOf(v, merged?.changeHash) ?? gitChangeOf(v);
      const window = v.timers[windowTimerOf(cur.passId)];
      if (!pass) return false;
      let did = false;
      for (const gate of pass.gates ?? []) {
        if (pass.results[gate] !== undefined) continue;
        const spec = config?.gates[gate];
        const record = (result: "pass" | "fail" | "error", summary: string) =>
          engine.handle({
            key: `live:${cur.passId}:${gate}`,
            stream,
            actor: SYSTEM.verifier,
            body: { type: "live_result", passId: cur.passId, gate, result, summary },
          });
        did =
          look(`live:${cur.passId}:${gate}`, async () => {
            if (!observer || foreign || !spec || (!applied && !(merged && change))) {
              await record(
                "error",
                !observer
                  ? "No forge observer is configured, so the checks after the merge can't be read."
                  : foreign
                    ? `${gate} can't be checked: the change landed on ${landedOn}, which the forge observer doesn't read.`
                    : `${gate} can't be checked: the run has no merged change or gate definition.`,
              );
              return;
            }
            const r = await observer.liveCheck(
              {
                runId: v.runId,
                stage: pass.stage,
                gate,
                spec,
                repo: change?.git.repo ?? v.workItem.repo ?? "",
                baseRef: change?.git.baseRef ?? "",
                sha: merged?.sha ?? pass.artifactHash,
                ...(applied && { artifactHash: pass.artifactHash, effect: applied.effect }),
                since: Date.parse(merged?.at ?? applied?.succeededAt ?? v.createdAt),
                until: window ? Date.parse(window.fireAt) : engine.clock(),
              },
              signal,
            );
            if (!r.ok || r.value.result === "pending") return;
            await record(r.value.result, r.value.summary);
          }) || did;
      }
      return did;
    }
    if (cur.kind === "rollback") {
      const key = revertKeyOf(v.runId);
      const fx = v.effects[key];
      const number = fx?.status === "succeeded" ? fx.result?.number : undefined;
      const repo = gitChangeOf(v)?.git.repo ?? v.workItem.repo;
      const reader = observerFor(fx?.effect);
      if (!reader || typeof number !== "number" || !repo) return false;
      return look(`revert:${v.runId}`, async () => {
        const r = await reader.pullRequest({ repo, number }, signal);
        if (!r.ok || r.value.state === "open") return;
        await engine.handle({
          key: `observed:${key}:${r.value.state}`,
          stream,
          actor: SYSTEM.scheduler,
          body: { type: "observed", subject: "revert", key, pull: r.value } as unknown as Json,
        });
      });
    }
    return false;
  }

  // ── Gate passes and approvals ──────────────────────────────────────────────────────────────

  /**
   * A pass whose `gate.pass_completed` is already in the log (the worker stopped between the
   * runner's last record and its report): its settlement comes from that record, never from a
   * second evaluation under the same pass id. A failed pass's detailed feedback went with the
   * worker, so the agent is told which gates failed.
   */
  async function settlePass(v: RunView, pass: PassRecord) {
    const recorded = pass.outcome as NonNullable<PassRecord["outcome"]>;
    const config = engine.config(v.configDigest);
    const gates = [
      ...new Set([
        ...(pass.gates ?? []),
        ...(config ? passGatesOf(config.definition.spec.stages, pass.stage) : []),
      ]),
    ];
    const waived = new Set<string>();
    for (const p of Object.values(v.passes)) {
      if (p.artifactHash !== pass.artifactHash) continue;
      for (const [g, r] of Object.entries(p.results)) if (r.result === "waived") waived.add(g);
    }
    const views = (await core.projections(runStream(v.runId))) as Record<string, unknown>;
    const resMap = resolutionsOf(views[RESOLUTIONS], v.runId);
    const byGate =
      resMap && Object.hasOwn(resMap, pass.artifactHash) ? resMap[pass.artifactHash] : undefined;
    const cleared = (
      gate: string,
      r: PassRecord["results"][string] | undefined,
      enforcement: string,
    ) => {
      if (enforcement !== "soft_mandatory" && enforcement !== "hard_mandatory") return true;
      if (r === undefined) return false;
      if (r.result === "pass") return true;
      if (
        r.result === "inconclusive" &&
        byGate !== undefined &&
        Object.hasOwn(byGate, gate) &&
        byGate[gate] === "pass"
      )
        return true;
      // A waiver clears only a soft_mandatory gate, never a hard_mandatory one (gates engine).
      return enforcement === "soft_mandatory" && (r.result === "waived" || waived.has(gate));
    };
    const mismatch =
      recorded === "satisfied" &&
      (gates.some(
        (g) =>
          !cleared(
            g,
            pass.results[g],
            pass.results[g]?.enforcement ?? config?.gates[g]?.enforcement ?? "hard_mandatory",
          ),
      ) ||
        Object.entries(pass.results).some(([g, r]) => !cleared(g, r, r.enforcement)));
    const outcome = mismatch ? "error" : recorded;
    const done = (async () => {
      let feedback: string | undefined;
      if (outcome === "failed") {
        const failed = Object.entries(pass.results)
          .filter(([, r]) => r.result === "fail" || r.result === "error")
          .map(([gate]) => gate);
        const change = gitChangeOf(v, pass.artifactHash);
        const text = `${failed.length > 0 ? failed.join(", ") : "A gate"} failed on ${change?.git.headSha.slice(0, 12) ?? "the change"}. The verifier's detailed report wasn't kept across a restart of the factory: run the checks to see the failures.`;
        feedback = await engine.options.blobs.put(text, "text/markdown");
      }
      await engine.handle({
        key: `pass-finished:${pass.passId}`,
        stream: runStream(v.runId),
        actor: SYSTEM.verifier,
        body: {
          type: "gate_pass_finished",
          passId: pass.passId,
          outcome,
          ...(feedback ? { feedback: { hash: feedback } } : {}),
        },
      });
      rerun.delete(pass.passId);
    })()
      .catch(report)
      .finally(() => {
        passes.delete(pass.passId);
        kick();
      });
    passes.set(pass.passId, { controller: new AbortController(), done, runId: v.runId });
    return true;
  }

  async function startPass(v: RunView, passId: string) {
    const pass = v.passes[passId];
    if (pass?.outcome !== undefined) return settlePass(v, pass);
    const config = engine.config(v.configDigest);
    const change = gitChangeOf(v, pass?.artifactHash);
    if (!pass || !config) return false;
    const subject = v.versions.find((a) => a.hash === pass.artifactHash);
    // A fanout's branch runs the fanout's gates (and its judge); its merge, the merge's.
    const gates = passGatesOf(config.definition.spec.stages, pass.stage);
    const controller = new AbortController();
    // A person's rerun bypasses the cache: the gates they named, or all of them. The pass's
    // trigger is in the log, so a rerun the scheduler lost (a restart) runs every gate fresh.
    const inputs = options.gatePassInputs?.(v, pass.stage);
    const extra = rerun.get(passId) ?? (pass.trigger === "rerun_gate" ? [] : undefined);
    const done = (async () => {
      const common = {
        runId: v.runId,
        stage: pass.stage,
        passId,
        gates,
        workItem: v.workItem,
        ...(extra ? { rerun: extra } : {}),
        ...(inputs?.artifacts && { artifacts: inputs.artifacts }),
        ...((inputs?.fresh || extra?.length === 0) && { fresh: true as const }),
      };
      const request: GatePassRequest | ArtifactPassRequest | undefined = change
        ? { ...common, change, artifact: change }
        : subject && {
            ...common,
            artifact: { name: subject.name, type: subject.type, hash: subject.hash },
            artifacts: inputs?.artifacts ?? {
              read: async (binding) => {
                if (
                  binding.hash !== subject.hash ||
                  binding.name !== subject.name ||
                  binding.type !== subject.type
                )
                  return null;
                const pin = config.definition.spec.artifacts?.[subject.name]?.schema_digest;
                if (pin && binding.schemaDigest !== pin) return null;
                return (await engine.options.blobs.get(subject.hash))?.content ?? null;
              },
            },
          };
      const result = request
        ? await dispatchGatePass(
            config,
            options.gates,
            options.benchPlacement,
            request,
            controller.signal,
          )
        : {
            ok: false as const,
            error: { code: "missing_gate_subject", message: "Gate subject is missing." },
          };
      if (controller.signal.aborted) return;
      let feedback: string | undefined;
      if (result.ok && result.value.feedback)
        feedback = await engine.options.blobs.put(result.value.feedback.text, "text/markdown");
      await engine.handle({
        key: `pass-finished:${passId}`,
        stream: runStream(v.runId),
        actor: SYSTEM.verifier,
        body: {
          type: "gate_pass_finished",
          passId,
          outcome: result.ok ? result.value.outcome : "error",
          ...(feedback ? { feedback: { hash: feedback } } : {}),
        },
      });
      rerun.delete(passId);
    })()
      .catch(report)
      .finally(() => {
        passes.delete(passId);
        kick();
      });
    passes.set(passId, { controller, done, runId: v.runId });
    return true;
  }

  async function openApproval(v: RunView, stage: StageInstance) {
    const key = `${v.runId}/${stageKey(stage)}`;
    if (opening.has(key)) return false;
    opening.add(key);
    try {
      const extra = (await options.resolverInputs?.(v, stage)) ?? {};
      const authority = !v.approvalRecheck && (await options.authoritySnapshot?.(v, stage));
      const change = currentChange(v);
      // A merge's paths as the log records them (P2-R3d M1), else this process's description.
      const stats = change ? changeStats(v, engine.deps, change.hash) : undefined;
      const paths = stats && stats !== UNKNOWN_CHANGE ? { changedPaths: stats.paths } : {};
      await engine.handle({
        key: `open:${v.runId}:${stageKey(stage)}`,
        stream: runStream(v.runId),
        actor: SYSTEM.coordinator,
        body: {
          type: "open_approval",
          stage,
          resolver: { ...extra, ...paths },
          ...(authority && { authority }),
          autoDispatchAvailable:
            !!authority &&
            !!options.submissionFence &&
            Object.hasOwn(
              engine.options.autonomyProjections ?? {},
              `autonomy:${authority.scopeKey}`,
            ),
        } as unknown as Json,
      });
    } finally {
      opening.delete(key);
    }
    return true;
  }

  // ── One round ──────────────────────────────────────────────────────────────────────────────

  // A manual tick and the polling loop can overlap. Share the admission round so both
  // global and pool capacity stay reserved while a lease is being acquired.
  let round: Promise<boolean> | undefined;
  function tick(): Promise<boolean> {
    round ??= runRound().finally(() => {
      round = undefined;
    });
    return round;
  }

  async function runRound(): Promise<boolean> {
    let did = withdrawal ? (await reconcileWithdrawals()).some((result) => result.ok) : false;
    const active = await engine.active();
    for (const runId of active) await engine.prepare(runId);
    while (await core.fireTimer()) did = true;
    for (;;) {
      const r = await core.dispatch(deliver, options.effectVisibilityMs ?? 300_000);
      if (r.status === "idle") break;
      // Refused (a replica, or a clock ahead of the log): nothing was delivered, so nothing is
      // left for another pass of this round to do.
      if ("refused" in r && r.refused !== undefined) break;
      did = true;
      if (r.status === "retry") break;
    }
    // Leases that ran out are reclaimed (the run shows `stalled`) and lose their access. An
    // attempt running in this process learns of a lost lease from its own renewal.
    const running = () => local?.running() ?? [];
    const here = new Set(running().map((a) => a.leaseId));
    if (!stopping && (await workers.sweep({ skip: (leaseId) => here.has(leaseId) }))) did = true;
    for (const runId of await engine.active()) {
      if (stopping) break;
      const v = await engine.view(runId);
      if (
        !v ||
        (withdrawal &&
          !(await engine.options.store.transaction((tx) => withdrawal.authority.allows(tx, runId))))
      )
        continue;
      const cur = v.current;
      // Work for an attempt that is no longer current stops (a cancel, a timeout).
      for (const attempt of running()) {
        if (attempt.runId !== runId) continue;
        const still = agentAttempt(v, attempt.stage) !== undefined;
        if (!still && !attempt.aborted) local?.abort(attempt.leaseId);
      }
      // An agent attempt is granted through the dispatcher when a worker claims it (below, or in
      // another process).
      if (cur.kind === "agent") continue;
      if (cur.kind === "fanout") {
        // Each branch's gates run once it submitted; its attempts are claimed like any other.
        for (const b of v.fanout?.branches ?? []) {
          if (b.phase !== "gates" || b.passId === undefined || passes.has(b.passId)) continue;
          if (await startPass(v, b.passId)) did = true;
        }
        continue;
      }
      if (cur.kind === "gates") {
        if (passes.has(cur.passId)) continue;
        if (await startPass(v, cur.passId)) did = true;
      } else if (cur.kind === "approval" && cur.approvalId === undefined) {
        if (await openApproval(v, cur.stage)) did = true;
      } else if (observeRun(v)) did = true;
    }
    // Work on runs that ended, and gate passes the run has moved past, stops.
    for (const attempt of running()) {
      if (active.includes(attempt.runId) || attempt.aborted) continue;
      const v = await engine.view(attempt.runId);
      if (v && !agentAttempt(v, attempt.stage)) local?.abort(attempt.leaseId);
    }
    for (const [passId, pass] of passes) {
      if (pass.controller.signal.aborted) continue;
      const v = await engine.view(pass.runId);
      const at = v?.current;
      const branch =
        at?.kind === "fanout" &&
        !TERMINAL.has(v?.status ?? "canceled") &&
        v?.fanout?.branches.some((b) => b.passId === passId && b.phase === "gates");
      if (
        (v && TERMINAL.has(v.status)) ||
        (!branch && (at?.kind !== "gates" || at.passId !== passId))
      )
        pass.controller.abort();
    }
    // The in-process worker takes what is ready, while it has free slots; a worker in another
    // process is woken to look.
    if (!stopping && local && (await claim(local))) did = true;
    workers.kick();
    return did;
  }

  /**
   * Starts the in-process worker's claims unless some are in flight, and waits until they finish
   * or one of them was granted a lease and is preparing its request. The rest goes on beside the
   * rounds, counted in `inFlight`; an attempt it starts runs the next round at once. Returns
   * whether it granted or started anything.
   */
  async function claim(worker: NonNullable<typeof local>): Promise<boolean> {
    if (claiming) return false;
    let granted!: () => void;
    const prepared = new Promise<true>((resolve) => {
      granted = () => resolve(true);
    });
    preparing = granted;
    let finished = false;
    const done: Promise<void> = worker
      .poll()
      .then((started) => {
        if (started) kick();
        return started;
      })
      .catch((error: unknown) => {
        report(error);
        return false;
      })
      .then((started) => {
        if (claiming === done) claiming = undefined;
        if (preparing === granted) preparing = undefined;
        finished = started;
      });
    claiming = done;
    return Promise.race([done.then(() => finished), prepared]);
  }

  function inFlight(): Promise<unknown>[] {
    return [
      ...(claiming ? [claiming] : []),
      ...(local?.inFlight() ?? []),
      ...[...passes.values()].map((p) => p.done),
      ...observing.values(),
    ];
  }

  return {
    reconcileWithdrawals,
    tick,
    kick,
    /** Gates to re-run even if cached, for the next pass of a run (a person's `rerun_gate`). */
    rerun(passId: string, gates: string[]) {
      rerun.set(passId, gates);
    },
    inFlight: () => (claiming ? 1 : 0) + (local?.count() ?? 0) + passes.size + observing.size,
    /**
     * The coordinator's `WorkerService` (ADR-0014): what the worker routes serve, with `admit`
     * for the identity the transport proved and `sweep` for startup, before the data plane opens.
     */
    workers,
    /** The in-process worker, when there is one: its `gitProxy` is the executor's (one path). */
    localWorker: local,
    /** Ticks until nothing is left to do and no work is in flight (tests, simulate). */
    async drain(maxRounds = 10_000) {
      for (let i = 0; i < maxRounds; i++) {
        // Work that finishes during a tick may leave work for the next one, so the drain ends
        // only after a tick that did nothing, with nothing in flight before or after it.
        const before = inFlight().length;
        const did = await tick();
        const pending = inFlight();
        if (!did && before === 0 && pending.length === 0) return;
        if (!did && pending.length > 0) await Promise.race(pending);
      }
      throw new Error("scheduler did not settle");
    },
    /** Loops until `signal` aborts, then stops every attempt and hands its lease back. */
    async run(signal: AbortSignal) {
      // One listener for the whole run: one per idle poll would pile up on a long-lived signal.
      signal.addEventListener("abort", () => wake?.(), { once: true });
      while (!signal.aborted) {
        try {
          const did = await tick();
          if (did) continue;
        } catch (error) {
          report(error);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, options.pollMs ?? 1000);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        wake = undefined;
      }
      stopping = true;
      const stopped = local?.stop();
      for (const p of passes.values()) p.controller.abort();
      observeStop.abort();
      await Promise.allSettled([...inFlight(), stopped]);
      // A claim that was still preparing at the stop hands its attempt back: wait for that too.
      await Promise.allSettled(local?.inFlight() ?? []);
    },
  };
}

export type Scheduler = ReturnType<typeof createScheduler>;
