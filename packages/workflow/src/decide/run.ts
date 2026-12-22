/**
 * The run decider: `(command, run, now) → catalog facts`, or a refusal with an `ActionRefusal`
 * code. Pure: no I/O and no clock (`now` comes from the core engine, which stamps the facts with
 * it). It decides through the fold: each fact is folded into a working copy of the run before the
 * next is chosen, so a decision can never disagree with its replay.
 *
 * Guards ported from packages/runs (Phase 0's provisional machine):
 * - separation of duties: the requester, the initiator, the agent and the last pusher never
 *   approve a change, waive a gate or settle an inconclusive one, whatever the policy says;
 * - a decision, waiver or resolution names the artifact hash the person saw; a stale one is refused;
 * - a gate failure goes back to the agent at most `max_gate_retries` times, and the same failure
 *   fingerprint twice in a row blocks at once; guidance reopens the stage without replenishing
 *   the automatic retries;
 * - a gate `error` (after the verifier's own retry) blocks as `gate_error`, owned by the workflow
 *   maintainer, and `retry` re-runs the pass without using an agent retry;
 * - only `soft_mandatory` gates can be waived, with a written reason of at least 10 characters;
 * - an effector that requires approval runs only with a satisfied approval bound to the current
 *   hash of the artifact it applies, and only the effector presenting that approval starts it;
 * - `applying` can't be canceled, and nothing changes a final run except recording effects.
 *
 * Phase 2 (P2-24):
 * - An attempt whose profile grants MCP servers waits for its connection check before it is
 *   offered to a worker (preflight.ts): missing connections block the run `needs_connection`,
 *   and a check that couldn't run is retried.
 * - In team mode (ADR-0015) the identity checks go through the `DirectoryView` the engine read
 *   in the command's own transaction: every action's `authenticatedBy` must still name its actor
 *   and the actor's role must allow the action (`canActAs`); steering is `runs.act_own` on one's
 *   own run or `runs.act_any`; overriding a gate is `gates.operate`; and every exclusion compares
 *   people by `samePerson`. Without a team directory, everything is as in Phase 1.
 *
 * Phase 2 (P2-37): a `fanout` stage (fanout.ts) runs its branches in parallel, each with its own
 * lease and attempts, decided here like an agent attempt but kept out of the run's position: a
 * branch's events name it in `stage.branch`. Once every branch has settled, selection keeps the
 * best candidates and makes the first one's outputs the run's, or `integrate` merges the
 * partitions' branches and the gates run again on the merge.
 *
 * Wave 4 (P2-40a, ADR-0019):
 * - The transaction that starts a run reads the team policy (`deps.teamPolicy`) and refuses the
 *   start when it is no longer the one the run's config was compiled under (`stale_policy`,
 *   which undoes the transaction: the coordinator compiles again and resubmits under the key).
 * - Admission: with a budget policy that admits, the start transaction admits the run under its
 *   spend windows over the budget book read in the same transaction, and records
 *   `budget.reserved`, or blocks it `budget_exceeded` with `blocked.budget`, owned by the
 *   window's owner, until a retry, an over-budget retry by that owner, or the window's end. The
 *   reservation is released in the transaction of the run's final status (`budget.released`).
 * - Each agent stage's task profile is chosen from the eligible set (the pinned profiles, cut to
 *   the workflow's `spec.profiles`): the one named, else the first whose `match` holds
 *   (`stage.started.profileBy`); a named one outside it blocks `policy_denied`.
 * - The pinned policy is checked again at run time: what it allows when a stage starts, what it
 *   never auto-approves when an approval would be, and the effectors it wants approved.
 */

import type { Actor, AgentStage, FactoryEvent } from "@agentrail/contracts";
import type { Json } from "@agentrail/core";
import type { CompiledWorkflow } from "../compile.ts";
import type { BudgetBook, DirectoryView, TeamPolicyView } from "../contract.ts";
import { issueStatus } from "../issue-status.ts";
import { type RunView, TERMINAL } from "../state.ts";
import { ownerOf } from "./access.ts";
import { act, cancelRun } from "./actions.ts";
import { onPreflight, recheckConnections, retryAgent } from "./agent-attempt.ts";
import { onOutcome } from "./agent-outcome.ts";
import { bundleOf, resolveAgent } from "./agent-profile.ts";
import { closeApproval, dismissReview, openApproval } from "./approvals.ts";
import { stageCompleted } from "./artifacts.ts";
import { appendNote } from "./blackboard.ts";
import {
  CONFIG_UNAVAILABLE,
  type Decision,
  type DomainDeps,
  LEASE_LAPSED,
  type LeaseRows,
  type RunCommand,
} from "./commands.ts";
import { type DecisionContext, emit, iso, Refused, sameStage, stageDef } from "./context.ts";
import { activeControl, decideControl } from "./control.ts";
import { effectResult, effectStarted } from "./effects.ts";
import { branchLeaseGranted, onBranchOutcome, onBranchPass } from "./fanout.ts";
import { branchIn } from "./fanout-state.ts";
import { onPassFinished } from "./gates.ts";
import { submitRun } from "./intake.ts";
import { onIntegrated } from "./integration.ts";
import { onLiveResult, onObserved, onRevertWatch } from "./live-effects.ts";
import { onReservationConflict } from "./path-reservations.ts";
import {
  activeReview,
  decideReview,
  endReview,
  type ReviewRecord,
  reviewTarget,
} from "./review-previews.ts";
import {
  endSession,
  expireLease,
  onGuidanceDelivered,
  onPreviewClosed,
  onPreviewOpened,
  releaseLease,
} from "./session.ts";
import { onSpawned, startRun, waitsOnDependency } from "./spawn.ts";
import { advance } from "./stages.ts";
import { block, status, wait } from "./status.ts";
import { timerFired } from "./timers.ts";
import { handleWait } from "./wait.ts";

const ENDED: CompiledWorkflow = {
  pin: { name: "ended", version: 1, digest: "" },
  source: { file: "" },
  definition: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "ended", version: 1 },
    spec: { stages: [] },
  },
  gates: {},
  approvals: {},
  agents: {},
  profiles: {},
  runners: {},
  pools: {},
  routing: [],
  factoryDefaults: {},
  configDigest: "",
};

export function decideRun(
  body: RunCommand,
  view: RunView | null,
  stream: string,
  actor: Actor,
  now: number,
  deps: DomainDeps,
  /**
   * The directory the command's transaction read (`deps.directory.view`). Only a `team` view
   * changes anything; absent or `solo`, every check is Phase 1's.
   */
  directory?: DirectoryView,
  /**
   * Wave 4 (ADR-0019): what else the command's transaction read: the team policy (when the engine
   * has one) and the budget book.
   */
  extra: {
    waitClock?: DecisionContext["waitClock"];
    reviews?: ReviewRecord[];
    teamPolicy?: TeamPolicyView;
    book?: BudgetBook;
    resolutions?: Record<string, Record<string, "pass" | "fail">>;
    /** The key of the command being decided (P2-40b): a live guidance's id is made from it. */
    key?: string;
    correlationId?: string;
    /**
     * Core's lease rows as the command's transaction read them (P2-F77, M7), for the run's leased
     * attempts: `guide` with `live` goes only to an attempt whose lease is live there. Absent (a
     * preview, which records nothing): the projection's word is taken, as before.
     */
    leases?: LeaseRows;
  } = {},
): Decision {
  if (body.type === "intake")
    return {
      facts: [
        { type: "intake.event_received", typeVersion: 1, payload: body.payload as unknown as Json },
      ],
    };
  const digest = body.type === "submit" ? body.configDigest : view?.configDigest;
  // A run that ended only records effects (a revert and its retries): it needs no stage graph.
  const config =
    (digest === undefined ? undefined : deps.configs.get(digest)) ??
    (view !== null && (TERMINAL.has(view.status) || body.type === "model_withdrawal_cancel")
      ? ENDED
      : undefined);
  if (!config) {
    // A worker's report or note is refused for now, never answered as decided (R3f M2).
    const worker =
      body.type === "agent_outcome" ||
      body.type === "blackboard_append" ||
      body.type === "guidance_delivered" ||
      body.type === "preview_opened" ||
      body.type === "preview_closed";
    return {
      refusal: {
        code: worker ? CONFIG_UNAVAILABLE : "not_applicable",
        message: "The run's configuration isn't loaded.",
      },
    };
  }
  const m: DecisionContext = {
    s: view as RunView,
    now,
    iso: iso(now),
    stream,
    actor,
    config,
    deps,
    ...(directory?.mode === "team" ? { directory } : {}),
    approvals:
      directory?.mode === "team" && deps.directory?.approvals
        ? deps.directory.approvals(directory)
        : deps.approvals,
    ...(extra.teamPolicy ? { teamPolicy: extra.teamPolicy } : {}),
    ...(extra.book ? { book: extra.book } : {}),
    ...(extra.resolutions ? { resolutions: extra.resolutions } : {}),
    ...(extra.key === undefined ? {} : { key: extra.key }),
    ...(extra.correlationId === undefined ? {} : { correlationId: extra.correlationId }),
    ...(extra.leases === undefined ? {} : { leases: extra.leases }),
    waitClock: extra.waitClock,
    facts: [],
    advance,
  };
  try {
    switch (body.type) {
      case "model_withdrawal_cancel":
        if (
          deps.modelWithdrawal &&
          actor.kind === "system" &&
          actor.component === "coordinator" &&
          view &&
          !TERMINAL.has(view.status)
        ) {
          // A started submission can have reached its receiver before the withdrawal.
          // Preserve its unresolved key for the operator when terminating the run.
          if (view.status === "applying" && view.current.kind === "effect" && view.current.key) {
            block(
              m,
              "outcome_unknown",
              "Model withdrawal stopped delivery before the provider outcome was recorded.",
              { stage: view.current.stage, blocked: { effect: view.current.key } },
            );
          }
          cancelRun(m, "model_withdrawn");
        }
        break;
      case "review":
        if (!m.s) return { refusal: { code: "not_applicable", message: "Unknown run." } };
        decideReview(m, body, extra.reviews ?? []);
        break;
      case "control":
        if (!m.s) return { refusal: { code: "not_applicable", message: "Unknown run." } };
        decideControl(m, body);
        break;
      case "submit": {
        const refusal = submitRun(m, view, body);
        if (refusal) return refusal;
        break;
      }
      case "lease_granted": {
        if (body.stage.branch !== undefined) {
          if (m.s) branchLeaseGranted(m, body);
          break;
        }
        const cur = m.s?.current;
        if (cur?.kind !== "agent" || !sameStage(cur.stage, body.stage) || TERMINAL.has(m.s.status))
          break;
        if (cur.phase === "leased") {
          const old = cur.lease;
          if (!old || old.leaseId !== body.replaces) break;
          expireLease(m, old);
        }
        const r = resolveAgent(m.s, m.config, m.deps, stageDef(m, body.stage.id) as AgentStage);
        const pool = cur.pool ?? r.pool;
        if (m.s.status === "queued") {
          const bundle = bundleOf(m.config, r.profile);
          status(m, "running", { reason: "stage_started", stage: body.stage });
          emit(m, "stage.started", {
            runId: m.s.runId,
            stage: body.stage,
            kind: "agent",
            ...(r.profile === undefined ? {} : { profile: r.profile }),
            ...(r.profileBy === undefined ? {} : { profileBy: r.profileBy }),
            ...(bundle === undefined ? {} : { bundleDigest: bundle }),
            harness: r.harness,
            ...(r.model === undefined ? {} : { model: r.model }),
            pool,
            runner: r.runner,
            ...(r.isolation === undefined ? {} : { isolation: r.isolation }),
          });
        }
        emit(m, "lease.granted", {
          leaseId: body.leaseId,
          runId: m.s.runId,
          stage: body.stage,
          worker: body.worker,
          pool,
          epoch: body.epoch,
          expiresAt: iso(body.expiresAt),
          heartbeatSeconds: body.heartbeatSeconds,
        });
        if (m.s.status === "stalled")
          status(m, "running", {
            reason: "lease_reclaimed",
            detail: `${body.worker} picked up ${body.stage.id} again.`,
            stage: body.stage,
          });
        break;
      }
      case "lease_expired": {
        if (body.stage.branch !== undefined) {
          const at = m.s ? branchIn(m, body.stage) : undefined;
          // A branch's worker is gone: the branch is offered again; the others go on.
          if (at?.b.lease?.leaseId === body.leaseId) expireLease(m, at.b.lease);
          break;
        }
        const cur = m.s?.current;
        if (
          cur?.kind !== "agent" ||
          !sameStage(cur.stage, body.stage) ||
          cur.lease?.leaseId !== body.leaseId ||
          TERMINAL.has(m.s.status)
        )
          break;
        expireLease(m, cur.lease);
        // The worker is gone: infrastructure, so the factory's owner owns the wait.
        wait(m, "stalled", ownerOf(m), {
          reason: "lease_expired",
          detail: `The worker running ${body.stage.id} (${cur.lease.worker}) stopped renewing its lease; the attempt runs again when a worker is free.`,
          stage: body.stage,
        });
        break;
      }
      case "lease_released": {
        if (body.stage.branch !== undefined) {
          const at = m.s ? branchIn(m, body.stage) : undefined;
          if (at?.b.lease?.leaseId === body.leaseId) releaseLease(m, at.b.lease, "handed_over");
          break;
        }
        const cur = m.s?.current;
        if (cur?.kind === "agent" && cur.lease?.leaseId === body.leaseId)
          releaseLease(m, cur.lease, "handed_over");
        break;
      }
      case "agent_outcome":
        if (m.s && activeControl(m.s, body.leaseId))
          return {
            refusal: { code: LEASE_LAPSED, message: "The attempt is under human control." },
          };
        // A branch's report is recorded only while its branch holds the lease, whatever the run
        // did meanwhile: one for a run that ended (a cancel) is refused, with nothing recorded and
        // no receipt (P2-R3d H3).
        if (body.stage.branch !== undefined) {
          if (!m.s)
            return {
              refusal: {
                code: LEASE_LAPSED,
                message: "There is no such run: nothing is recorded.",
              },
            };
          onBranchOutcome(m, body);
        } else if (m.s && !TERMINAL.has(m.s.status)) onOutcome(m, body);
        break;
      case "lease_conflict":
        // Recorded whatever the run's state: both results are kept and shown.
        if (m.s && body.leaseIds[0] !== body.leaseIds[1])
          emit(m, "lease.conflict_detected", {
            runId: m.s.runId,
            stage: body.stage,
            leaseIds: [...body.leaseIds],
          });
        break;
      case "gate_events": {
        const pass = m.s?.passes[body.passId];
        if (
          !pass ||
          (pass.stage.iteration !== undefined &&
            (pass.outcome ||
              pass.stage.iteration !== m.s.loop?.iteration ||
              !pass.stage.id.startsWith(m.s.loop.stage.id + ".")))
        )
          break;
        const allowed = new Set([
          "gate.pass_started",
          "gate.result_recorded",
          "gate.pass_completed",
        ]);
        if (
          !body.events.every(
            (e) =>
              allowed.has(e.type) &&
              (e.payload as { runId?: unknown; passId?: unknown }).runId === m.s.runId &&
              (e.payload as { passId?: unknown }).passId === body.passId,
          )
        )
          break;
        for (const e of body.events) emit(m, e.type, e.payload as Record<string, unknown>);
        break;
      }
      case "gate_pass_finished":
        if (m.s && !TERMINAL.has(m.s.status)) {
          if (m.s.passes[body.passId]?.stage.branch !== undefined) onBranchPass(m, body);
          else onPassFinished(m, body);
        }
        break;
      case "open_approval":
        if (m.s && !TERMINAL.has(m.s.status)) openApproval(m, body);
        break;
      case "observed":
        if (m.s && !TERMINAL.has(m.s.status)) onObserved(m, body);
        break;
      case "live_result":
        if (m.s && !TERMINAL.has(m.s.status)) onLiveResult(m, body);
        break;
      case "revert_watch_result":
        if (m.s) onRevertWatch(m, body);
        break;
      case "dismiss_review":
        if (
          actor.kind === "system" &&
          actor.component === "coordinator" &&
          m.s &&
          !TERMINAL.has(m.s.status)
        )
          dismissReview(m, body.approvalId, body.reviewId);
        break;
      case "finish_reviews": {
        const cur = m.s.current;
        if (cur.kind !== "approval" || cur.approvalId !== body.approvalId) break;
        const a = m.s.approvals[body.approvalId];
        if (a?.status === "changes_requested") closeApproval(m, a, "changes_requested");
        else if (a?.status === "open" && a.guidance?.length) {
          const target = stageDef(m, m.s.artifacts[a.bindsTo[0]?.name ?? ""]?.stage.id ?? "");
          if (target?.kind !== "agent") break;
          for (const t of Object.values(m.s.timers))
            if (t.open && t.approvalId === a.approvalId)
              emit(m, "timer.canceled", { timerId: t.timerId, reason: "review_guidance" });
          stageCompleted(m, a.stage, "canceled", undefined, {
            code: "review_guidance",
            message: "The agent is addressing the review remarks.",
          });
          retryAgent(m, target, "guidance");
        }
        break;
      }
      case "wait_observe":
      case "wait_signal":
      case "wait_override":
        handleWait(m, body);
        break;
      case "effect_started":
        if (m.s) effectStarted(m, body.key);
        break;
      case "effect_result":
        if (m.s) effectResult(m, body);
        break;
      case "timer_fired":
        if (m.s) timerFired(m, body);
        break;
      case "preflight_result":
        if (m.s) onPreflight(m, body);
        break;
      case "preflight_recheck":
        if (m.s) recheckConnections(m);
        break;
      case "blackboard_append":
        if (!m.s) return { refusal: { code: "not_applicable", message: "There is no such run." } };
        appendNote(m, body);
        break;
      case "integrate_result":
        if (m.s) onIntegrated(m, body);
        break;
      case "guidance_delivered":
        if (!m.s) return { refusal: { code: LEASE_LAPSED, message: "There is no such run." } };
        onGuidanceDelivered(m, body);
        break;
      case "preview_opened":
        if (!m.s) return { refusal: { code: LEASE_LAPSED, message: "There is no such run." } };
        onPreviewOpened(m, body);
        break;
      case "preview_closed":
        if (!m.s) return { refusal: { code: LEASE_LAPSED, message: "There is no such run." } };
        onPreviewClosed(m, body);
        break;
      case "reservation_conflict":
        if (m.s) onReservationConflict(m, body);
        break;
      case "spawn_result":
        if (m.s && !TERMINAL.has(m.s.status)) onSpawned(m, body);
        break;
      case "dependency_check":
        if (m.s && !TERMINAL.has(m.s.status) && waitsOnDependency(m)) startRun(m);
        break;
      case "action":
        if (!m.s) return { refusal: { code: "not_applicable", message: "There is no such run." } };
        act(m, body.action, body.actor, body.channel, body.reviewApprovalId, body.authenticatedBy);
        break;
    }
  } catch (error) {
    if (error instanceof Refused) return { refusal: error.refusal };
    throw error;
  }
  if (
    m.s?.control &&
    TERMINAL.has(m.s.status) &&
    m.s.control.state !== "closed" &&
    m.s.control.reason !== "lease_lost"
  )
    endSession(m, m.s.control.leaseId, "lease_lost");
  if (m.s?.reviews && m.facts.length) {
    const target = reviewTarget(m.s);
    for (const r of Object.values(m.s.reviews))
      if (
        activeReview(r) &&
        (!target ||
          target.artifactHash !== r.artifactHash ||
          target.headSha !== r.headSha ||
          r.expiresAt <= now)
      )
        endReview(
          m,
          r,
          r.expiresAt <= now ? "expired" : m.s.status === "applying" ? "applied" : "superseded",
        );
  }
  if (m.s && /^github\.issue(?:[._]|$)/.test(m.s.workItem.source.type)) {
    for (const fact of [...m.facts]) {
      const body = issueStatus(m.s, fact as unknown as FactoryEvent);
      if (!body) continue;
      const revision = (m.s.issueStatusRevision ?? 0) + 1;
      emit(m, "effect.requested", {
        runId: m.s.runId,
        stage: { id: "issue_status", attempt: revision },
        effect: "github.comment",
        kind: "outbox",
        idempotencyKey: `${m.s.runId}:issue-status:${revision}:github.comment`,
        params: { mode: "update_in_place", revision, body },
      });
    }
  }
  return { facts: m.facts };
}
