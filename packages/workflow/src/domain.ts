/**
 * The run domain on the durable core engine (@agentrail/core): projections, the decider, and the
 * intents that turn recorded facts into outbox effects and timers.
 *
 * - `timer.set` enqueues a core timer that fires `timer.fired` at `fireAt`; `timer.canceled`
 *   cancels it, so a canceled timer never fires. A fired timer is decided at once (`fired`).
 * - `effect.requested` enqueues one outbox row per request (a retry is a new request with the same
 *   idempotency key). The receiver's result comes back through `completed` as an `effect_result`
 *   command, decided in the transaction that finishes the row: the catalog's `effect.succeeded`
 *   or `effect.failed`, never core's private completion event. A `lookup` effector's row is
 *   marked `redeliverAfterMs: EffectAmbiguityMs` (ADR-0018): core redelivers it only once two
 *   minutes have passed on its own monotonic clock since the previous attempt (or this process's
 *   start), so the first call has settled at the forge before the lookup looks. The row also
 *   names its effect (`effectKey`: the idempotency key), because a retry after a failure that
 *   may have landed is a new row: core holds that row from the earlier row's attempt, as it
 *   would a redelivery of the same row.
 * - A fired `revert_watch` timer enqueues the revert watch's search as an outbox row (an
 *   `ObserveJob`, not an effect: nothing is applied, so no `effect.*` is recorded). Its result
 *   comes back through `completed` as a `revert_watch_result` command. This works on a run that
 *   ended, which the scheduler no longer walks.
 * - A fired connection-check timer (preflight.ts) enqueues the check as an outbox row too (a
 *   `PreflightJob`: read-only, so no `effect.*`), which the workflow engine delivers itself. Its
 *   result comes back through `completed` as a `preflight_result` command.
 * - A fired merge timer (fanout.ts, P2-37) enqueues the merge of a partitioned fanout's branches
 *   as an outbox row (an `IntegrateJob`), which the scheduler delivers to its `BranchIntegrator`.
 *   It pushes only to a factory branch through the coordinator's git proxy, never to the forge's
 *   base, so it is no `effect.*`. Its result comes back as an `integrate_result` command.
 * - The decider is given the directory as the command's transaction read it (`deps.directory`),
 *   when the directory's domain is composed into the same engine (ADR-0015).
 * - Wave 4 (P2-40a, ADR-0019): the `budget` projection is the budget book (budget-book.ts),
 *   global, read in every command's transaction; the decider is given it and the team policy
 *   the transaction read (`deps.teamPolicy`). A start whose pinned policy is stale throws
 *   `StalePolicy`, which undoes the transaction: the engine answers `stale-policy`. The book is
 *   versioned (P2-F76): on a store written before it, core folds it from the whole log in the
 *   coordinator's first transaction, so no admission reads a book missing what the log holds.
 * - Workers may send only `agent_outcome`, with their lease's fence, and a fanout branch's
 *   `blackboard_append`. A branch's command is fenced by the branch's own lease (`fencedBy`,
 *   `run:<id>/b<n>`), which core checks in the transaction that decides it (P2-R3d H3).
 * - Wave 4 (P2-40b, ADR-0020): a worker also sends, under its lease, what its executor did with
 *   live guidance (`guidance_delivered`), and its preview's opening and early close
 *   (`preview_opened`, `preview_closed`). The decider is given the command's key, which a live
 *   guidance's id is made from.
 * - Wave 4 (P2-40b, spawn.ts): a fired spawn timer enqueues the creation of a spawn stage's
 *   planned children as an outbox row (a `SpawnJob`), which the workflow engine delivers itself
 *   through the coordinator; its result comes back as a `spawn_result` command. A change that
 *   merged (`change.resolved`, or the merge effector's result) enqueues a `MergedJob`, which has
 *   the run's dependents, if it is a spawned child with any, look at their dependencies again;
 *   it records nothing of its own. A child blocked as `waiting_on_dependency` enqueues a
 *   `RecheckJob`: the engine reads its dependencies' rows afresh, and the child looks again
 *   (`dependency_check`).
 * - A fanout branch's outcome or note that its branch no longer holds the lease for, by the time
 *   its transaction decides it (the branch was canceled, reclaimed or given to another lease),
 *   throws `LeaseLapsed` (P2-R3a H9, P2-R3d H3), which undoes that transaction: nothing is
 *   recorded, no receipt either. The workflow engine answers it `stale-fence`.
 */
import { type Actor, validate } from "@agentrail/contracts";
import type { Domain, Json } from "@agentrail/core";
import { type AuditLineages, retainAuditDraw } from "./audit-sampling.ts";
import { BUDGET_BOOK, bookIn, budgetBookProjection } from "./budget-book.ts";
import { Refused } from "./decide/context.ts";
import {
  CONFIG_UNAVAILABLE,
  ConfigUnavailable,
  type DomainDeps,
  decideRun,
  EFFECT_AMBIGUITY_MS,
  guaranteeOf,
  LEASE_LAPSED,
  LeaseLapsed,
  type RunCommand,
  STALE_POLICY,
  StalePolicy,
} from "./decide.ts";
import {
  type IntegrateJob,
  isBranchLease,
  isIntegrateJob,
  leaseStreamOf,
  matchesBranchLease,
  parseIntegrateTimer,
} from "./fanout.ts";
import { isForgeEffect } from "./forge-effects.ts";
import { isPreflightJob, type PreflightJob, parsePreflightTimer } from "./preflight.ts";
import { RESOLUTIONS, resolutionsOf, resolutionsProjection } from "./resolutions.ts";
import {
  isMergedJob,
  isRecheckJob,
  isSpawnJob,
  type MergedJob,
  parseSpawnTimer,
  type RecheckJob,
  type SpawnJob,
} from "./spawn.ts";
import {
  agentAttempts,
  foldConfiguredRun,
  type RunView,
  resolveRestrictedOutputs,
  TERMINAL,
} from "./state.ts";
import { clockFor, waitClocks } from "./wait.ts";

export type RunViews = {
  auditLineages: AuditLineages;
  waitClocks: Record<string, import("./wait.ts").RunClock>;
  controlLosses: Json;
  reviewQueue: Json;
  run: Json;
  active: Json;
  budget: Json;
  resolutions: Json;
};

export const SYSTEM = {
  intake: { kind: "system", component: "intake" },
  coordinator: { kind: "system", component: "coordinator" },
  scheduler: { kind: "system", component: "scheduler" },
  verifier: { kind: "system", component: "verifier" },
  timers: { kind: "system", component: "timers" },
  effects: { kind: "system", component: "effects" },
  connections: { kind: "system", component: "connections" },
} as const satisfies Record<string, Actor>;

/**
 * The outbox row for one effect request: what the receiver needs to find it in the run, and who
 * records its outcome (an effector's own identity under its approval; the system otherwise).
 */
export type EffectJob = { runId: string; idempotencyKey: string; actor: Actor };

/** An outbox row that only reads the forge: the revert watch's search when its timer fires. */
export type ObserveJob = { observe: "revert_watch"; runId: string; timerId: string };

export const isObserveJob = (job: unknown): job is ObserveJob =>
  typeof job === "object" && job !== null && "observe" in job;

export function effectActor(p: { kind: string; effect: string; approvalId?: string }): Actor {
  return p.kind === "effector"
    ? { kind: "effector", name: p.effect, approvalId: p.approvalId ?? "" }
    : SYSTEM.effects;
}

/**
 * What a worker sends under its attempt's lease beside its outcome (ADR-0020, P2-40b): core admits
 * each under that lease's row, receipt first, in the transaction that decides it, and the decider
 * records it only while the run's attempt still names the lease.
 */
export const LEASE_COMMANDS: ReadonlySet<string> = new Set([
  "guidance_delivered",
  "preview_opened",
  "preview_closed",
]);

/**
 * Whether an event says the run's change landed on its base branch: the merge queue's verdict
 * (`change.resolved`, `merged`), or the merge effector's result naming the commit it made (a
 * queued merge names none yet).
 */
function landed(e: { type: string; payload: unknown }): boolean {
  if (e.type === "change.resolved")
    return (e.payload as { resolution?: unknown }).resolution === "merged";
  if (e.type !== "effect.succeeded") return false;
  const p = e.payload as {
    effect?: unknown;
    idempotencyKey?: unknown;
    result?: Record<string, unknown>;
  };
  // Any forge's merge lands the change, not only GitHub's (#94). The effect is named in the
  // payload; an older event names it only as its key's last segment.
  const effect =
    typeof p.effect === "string"
      ? p.effect
      : typeof p.idempotencyKey === "string"
        ? p.idempotencyKey.slice(p.idempotencyKey.lastIndexOf(":") + 1)
        : undefined;
  if (!isForgeEffect(effect, "merge_change")) return false;
  const r = p.result ?? {};
  const sha = r.mergeSha ?? r.sha;
  return r.status !== "queued" && typeof sha === "string" && sha !== "";
}

export function runDomain(deps: DomainDeps): Domain<Json, RunViews> {
  return {
    projections: {
      auditLineages: {
        version: 1,
        initial: {},
        appliesTo: (e) => e.type === "autonomy.audit_sampled",
        reduce: (prior, e) => {
          const p = e.payload as import("@agentrail/contracts").AutonomyAuditSampledPayload;
          return { ...prior, [p.lineageId]: p };
        },
      },
      waitClocks,
      run: {
        perStream: true,
        appliesTo: (e) => e.stream.startsWith("run:"),
        initial: null,
        reduce: (view, e) => {
          const run = view as RunView | null;
          return foldConfiguredRun(
            run,
            e,
            run ? deps.configs.get(run.configDigest) : undefined,
          ) as unknown as Json;
        },
      },
      active: {
        appliesTo: (e) => e.type === "run.created" || e.type === "run.status_changed",
        initial: [],
        reduce(active, e) {
          const list = active as string[];
          const runId = (e.payload as { runId?: string }).runId;
          if (typeof runId !== "string") return active;
          if (e.type === "run.created") return list.includes(runId) ? active : [...list, runId];
          const to = (e.payload as { to?: string }).to;
          return TERMINAL.has(to as never) && list.includes(runId)
            ? list.filter((r) => r !== runId)
            : active;
        },
      },
      controlLosses: {
        initial: [],
        appliesTo: (e) =>
          e.type === "session.control_lost" || e.type === "session.control_released",
        reduce: (state, e) => {
          const p = e.payload as { runId: string; controlId: string; leaseId: string };
          const pending = (state as (typeof p)[]).filter((x) => x.controlId !== p.controlId);
          if (e.type === "session.control_lost")
            pending.push({ runId: p.runId, controlId: p.controlId, leaseId: p.leaseId });
          return pending;
        },
      },
      reviewQueue: {
        initial: [],
        appliesTo: (e) =>
          ["review.queued", "review.ended", "review.cleaned", "review.claimed"].includes(e.type),
        reduce: (state, e) => {
          const rows = state as unknown as import("./decide/review-previews.ts").ReviewRecord[];
          const p = e.payload as import("./decide/review-previews.ts").ReviewRecord;
          if (e.type === "review.queued")
            return [...rows, { ...p, state: "queued" }] as unknown as Json;
          if (e.type === "review.cleaned")
            return rows.filter((x) => x.reviewId !== p.reviewId) as unknown as Json;
          return rows.flatMap((x) =>
            x.reviewId !== p.reviewId
              ? [x]
              : e.type === "review.claimed"
                ? [{ ...x, ...p, state: "starting" as const }]
                : x.fence
                  ? [{ ...x, state: "closed" as const, cleanup: true }]
                  : [],
          ) as unknown as Json;
        },
      },
      [BUDGET_BOOK]: budgetBookProjection,
      [RESOLUTIONS]: resolutionsProjection,
    },
    // A live `guide` goes only to attempts whose lease is live in core's table (P2-R1 M7): the
    // keys of the run's leased attempts, whose rows core reads in the deciding transaction.
    leasesRead(command, views) {
      const body = command.body as { type?: unknown; action?: { kind?: unknown; live?: unknown } };
      const run = views.run as unknown as RunView | null;
      if (body.type === "review") {
        const review = command.body as unknown as import("./decide/review-previews.ts").ReviewBody;
        if (review.op === "claim" || review.op === "publish") return [`review:${review.reviewId}`];
      }
      if (run && body.type === "control")
        return agentAttempts(run)
          .filter((a) => a.phase === "leased")
          .map((a) => leaseStreamOf(run.runId, a.stage));
      if (!run || body.type !== "action" || body.action?.kind !== "guide") return [];
      if (body.action.live === undefined) return [];
      return agentAttempts(run)
        .filter((a) => a.phase === "leased")
        .map((a) => leaseStreamOf(run.runId, a.stage));
    },
    decide(command, views, now, leases) {
      const read = views as Readonly<Record<string, unknown>>;
      const policy = deps.teamPolicy ? (deps.teamPolicy.view(read) ?? { version: 0 }) : undefined;
      const resolutions = resolutionsOf(read[RESOLUTIONS], command.stream.slice(4));
      const projected = views.run as unknown as RunView | null;
      const pinned = projected && deps.configs.get(projected.configDigest);
      const input = command.body as unknown as RunCommand;
      const decision = decideRun(
        input.type === "submit" && input.auditSample
          ? {
              ...input,
              auditSample: retainAuditDraw(
                input.auditSample,
                views.auditLineages[input.auditSample.lineageId],
              ),
            }
          : input,
        projected && pinned ? resolveRestrictedOutputs(projected, pinned) : projected,
        command.stream,
        command.actor,
        now,
        deps,
        deps.directory?.view(read),
        {
          ...(policy ? { teamPolicy: policy } : {}),
          book: bookIn(read),
          ...(resolutions ? { resolutions } : {}),
          reviews:
            views.reviewQueue as unknown as import("./decide/review-previews.ts").ReviewRecord[],
          waitClock: clockFor(views.waitClocks, command.stream),
          key: command.key,
          ...(command.correlationId === undefined ? {} : { correlationId: command.correlationId }),
          ...(leases ? { leases: { get: (key: string) => leases[key] } } : {}),
        },
      );
      // A branch's command whose lease ran out undoes its whole transaction (P2-R3a H9): no
      // receipt is written, so nothing says it was decided. The engine answers `stale-fence`.
      if ("refusal" in decision && decision.refusal.code === LEASE_LAPSED)
        throw new LeaseLapsed(decision.refusal.message);
      // A worker's report or note this process can't decide yet (R3f M2): undone the same way,
      // and answered as retryable.
      if ("refusal" in decision && decision.refusal.code === CONFIG_UNAVAILABLE)
        throw new ConfigUnavailable(decision.refusal.message);
      // A start compiled under a replaced team policy (ADR-0019 §3): undone the same way, so the
      // coordinator compiles again and resubmits under the same key.
      if ("refusal" in decision && decision.refusal.code === STALE_POLICY)
        throw new StalePolicy(decision.refusal.message);
      const body = command.body as { type?: string };
      if (
        "refusal" in decision &&
        (body.type === "wait_signal" ||
          body.type === "wait_observe" ||
          body.type === "wait_override")
      )
        throw new Refused(decision.refusal.code, decision.refusal.message);
      return "facts" in decision ? decision.facts : [];
    },
    intents(e) {
      if (e.type === "timer.set") {
        const p = e.payload as { timerId: string; purpose: string; fireAt: string };
        return {
          timers: [
            {
              key: p.timerId,
              due: Date.parse(p.fireAt),
              event: {
                type: "timer.fired",
                typeVersion: 1,
                payload: { timerId: p.timerId, purpose: p.purpose },
              },
            },
          ],
        };
      }
      if (e.type === "timer.canceled")
        return { cancelTimers: [(e.payload as { timerId: string }).timerId] };
      if (
        e.type === "timer.fired" &&
        (e.payload as { purpose?: string }).purpose === "revert_watch"
      ) {
        const timerId = (e.payload as { timerId: string }).timerId;
        const job: ObserveJob = { observe: "revert_watch", runId: e.stream.slice(4), timerId };
        return { effects: [{ key: `${timerId}@${e.id}`, request: job }] };
      }
      if (e.type === "timer.fired") {
        const timerId = (e.payload as { timerId: string }).timerId;
        if (parsePreflightTimer(timerId)) {
          const job: PreflightJob = { preflight: true, runId: e.stream.slice(4), timerId };
          return { effects: [{ key: `${timerId}@${e.id}`, request: job }] };
        }
        if (parseIntegrateTimer(timerId)) {
          const job: IntegrateJob = { integrate: true, runId: e.stream.slice(4), timerId };
          return { effects: [{ key: `${timerId}@${e.id}`, request: job }] };
        }
        if (parseSpawnTimer(timerId)) {
          const job: SpawnJob = { spawn: "create", runId: e.stream.slice(4), timerId };
          return { effects: [{ key: `${timerId}@${e.id}`, request: job }] };
        }
      }
      // A spawned child began to wait for a dependency: it looks once more, the siblings' rows
      // read afresh, in case one merged while the decision that blocked it was being made.
      if (e.type === "run.status_changed") {
        const p = e.payload as { to?: unknown; reason?: unknown };
        if (p.to === "blocked" && p.reason === "waiting_on_dependency") {
          const job: RecheckJob = { spawn: "recheck", runId: e.stream.slice(4) };
          return { effects: [{ key: `recheck@${e.id}`, request: job }] };
        }
      }
      // A change landed: a spawned child's dependents may start (spawn.ts).
      if (landed(e)) {
        const job: MergedJob = { spawn: "merged", runId: e.stream.slice(4) };
        return { effects: [{ key: `merged@${e.id}`, request: job }] };
      }
      if (e.type === "effect.requested") {
        const p = e.payload as {
          runId: string;
          idempotencyKey: string;
          kind: string;
          effect: string;
          approvalId?: string;
        };
        const job: EffectJob = {
          runId: p.runId,
          idempotencyKey: p.idempotencyKey,
          actor: effectActor(p),
        };
        const lookup = guaranteeOf(deps, p.effect) === "lookup";
        return {
          effects: [
            {
              key: `${p.idempotencyKey}@${e.id}`,
              request: job,
              ...(lookup
                ? { redeliverAfterMs: EFFECT_AMBIGUITY_MS, effectKey: p.idempotencyKey }
                : {}),
            },
          ],
        };
      }
      return {};
    },
    completed(effect, result) {
      if (isObserveJob(effect.request))
        return {
          key: `observed:${effect.key}`,
          stream: effect.stream,
          actor: SYSTEM.scheduler,
          body: {
            type: "revert_watch_result",
            timerId: effect.request.timerId,
            result: result ?? null,
          } as Json,
        };
      if (isIntegrateJob(effect.request))
        return {
          key: `integrate-result:${effect.key}`,
          stream: effect.stream,
          actor: SYSTEM.scheduler,
          body: {
            type: "integrate_result",
            timerId: effect.request.timerId,
            result: result ?? null,
          } as Json,
        };
      if (isSpawnJob(effect.request))
        return {
          key: `spawn-result:${effect.key}`,
          stream: effect.stream,
          actor: SYSTEM.coordinator,
          body: {
            type: "spawn_result",
            timerId: effect.request.timerId,
            result: result ?? null,
          } as Json,
        };
      // Telling a merged child's dependents records nothing on the child's own stream.
      if (isMergedJob(effect.request)) return undefined;
      if (isRecheckJob(effect.request))
        return {
          key: `dependency-recheck:${effect.key}`,
          stream: effect.stream,
          actor: SYSTEM.coordinator,
          body: { type: "dependency_check" },
        };
      if (isPreflightJob(effect.request))
        return {
          key: `preflight-result:${effect.key}`,
          stream: effect.stream,
          actor: SYSTEM.connections,
          body: {
            type: "preflight_result",
            timerId: effect.request.timerId,
            result: result ?? null,
          } as Json,
        };
      const job = effect.request as EffectJob;
      return {
        key: `effect-result:${effect.key}`,
        stream: effect.stream,
        actor:
          result &&
          typeof result === "object" &&
          "status" in result &&
          result.status === "awaiting_human"
            ? SYSTEM.coordinator
            : job.actor,
        body: { type: "effect_result", key: job.idempotencyKey, result: result ?? null } as Json,
      };
    },
    fired(e) {
      if (e.type !== "timer.fired") return undefined;
      const p = e.payload as { timerId: string; purpose: string };
      return {
        key: `fired:${e.id}`,
        stream: e.stream,
        actor: SYSTEM.timers,
        body: { type: "timer_fired", timerId: p.timerId, purpose: p.purpose },
      };
    },
    // An attempt's outcome, what it did with its live guidance and its preview (ADR-0020), and a
    // fanout branch's note, which only a branch's lease writes.
    workerCommand(command) {
      const body = command.body as { type?: unknown; stage?: { branch?: unknown } };
      return (
        body.type === "agent_outcome" ||
        LEASE_COMMANDS.has(body.type as string) ||
        (body.type === "blackboard_append" && typeof body.stage?.branch === "string")
      );
    },
    /**
     * A fanout branch's outcome or note is admitted under the branch's own lease (P2-R3d H3):
     * its key names the run's stream and the command's branch, and nothing else.
     */
    fencedBy(command, lease) {
      const body = command.body as { type?: unknown; stage?: { branch?: unknown } };
      const branch = body.stage?.branch;
      return (
        (body.type === "agent_outcome" ||
          body.type === "blackboard_append" ||
          LEASE_COMMANDS.has(body.type as string)) &&
        typeof branch === "string" &&
        isBranchLease(lease) &&
        matchesBranchLease(command.stream, body.stage, lease)
      );
    },
    accepts: (e) => validate("Event", e).ok,
  };
}
