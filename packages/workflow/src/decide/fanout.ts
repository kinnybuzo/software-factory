import type { Binding, ErrorInfo, FanoutStage, StageInstance, Usage } from "@agentrail/contracts";
import type { ProducedArtifact } from "../contract.ts";
import { branchAgent, branchGates, metricsOf, partitionViolation } from "../fanout.ts";
import { remainingLoopBudget } from "../loop-reservation.ts";
import { spawnOutputSensitivity } from "../spawn-inputs.ts";
import { type BranchRecord, branchStage } from "../state.ts";
import {
  connectionNeeds,
  maxGateRetries,
  mcpOutOfPlace,
  requestCheck,
  stageDenied,
} from "./agent-attempt.ts";
import { bundleOf, resolveAgent } from "./agent-profile.ts";
import { inputHashes, invalidOutputs, recordTranscript, stageCompleted } from "./artifacts.ts";
import { budgetOf } from "./budget.ts";
import { LEASE_LAPSED, type RunCommand } from "./commands.ts";
import { type DecisionContext, emit, iso, refuse } from "./context.ts";
import { beginBranches, branchIn, liveFanout } from "./fanout-state.ts";
import { firstGate, gatesOf, mandatoryResultsCleared } from "./gates.ts";
import { settleFanout } from "./integration.ts";
import { stopLoopForBudget } from "./loop.ts";
import { expireLease, releaseLease } from "./session.ts";
import { block, status } from "./status.ts";

const oneLine = (text: string | undefined) => {
  const line = text?.split("\n").find((l) => l.trim() !== "");
  return line === undefined ? undefined : line.trim().slice(0, 200);
};

/** Enters a fanout: its stage starts, its connections are checked once, then its branches. */
export function startFanout(
  m: DecisionContext,
  stage: FanoutStage,
  attempt: number,
): "started" | "blocked" {
  const instance = { id: stage.id, attempt, ...(m.s.loop && { iteration: m.s.loop.iteration }) };
  const spent = budgetOf(m);
  if (spent.exceeded) {
    block(
      m,
      "budget_exceeded",
      `The run reached its ${spent.exceeded} budget before ${stage.id} could start.`,
      { stage: instance },
    );
    return "blocked";
  }
  // The pinned team policy, and the profile its branches get (ADR-0019 §4, §7).
  const denied = stageDenied(m, branchAgent(stage));
  if (denied !== undefined) {
    block(m, "policy_denied", denied.slice(0, 500), { stage: instance });
    return "blocked";
  }
  // Its branches run in one pool, with one profile (P2-R3d M6).
  const misplaced = mcpOutOfPlace(m, branchAgent(stage));
  if (misplaced) {
    block(m, "policy_denied", misplaced.detail, {
      stage: instance,
      blocked: { pool: misplaced.pool },
    });
    return "blocked";
  }
  status(m, "running", { reason: "stage_started", stage: instance });
  emit(m, "stage.started", { runId: m.s.runId, stage: instance, kind: "fanout" });
  const body = branchAgent(stage);
  if (connectionNeeds(m.s, m.config, m.deps, body).length > 0) {
    requestCheck(m, body, instance);
    return "started";
  }
  beginBranches(m, stage, instance);
  return "started";
}

/** A branch's lease: its attempt starts with its first one; a reclaimed one replaces the last. */
export function branchLeaseGranted(
  m: DecisionContext,
  body: Extract<RunCommand, { type: "lease_granted" }>,
) {
  const at = branchIn(m, body.stage);
  if (!at) return;
  const { b, def } = at;
  if (b.phase === "leased") {
    const old = b.lease;
    if (!old || old.leaseId !== body.replaces) return;
    expireLease(m, old);
  } else if (b.phase !== "ready") return;
  const r = resolveAgent(m.s, m.config, m.deps, branchAgent(def));
  const pool = b.pool ?? r.pool;
  const bundle = bundleOf(m.config, r.profile);
  if (b.started !== body.stage.attempt)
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
  // The lease was granted with the branch's paths reserved (P2-40b): once no branch waits on a
  // path conflict any more, the run is no longer blocked on one.
  if (
    m.s.status === "blocked" &&
    m.s.reason === "conflict" &&
    !m.s.fanout?.branches.some((x) => x.conflict !== undefined)
  )
    status(m, "running", {
      reason: "conflict_cleared",
      detail: `${def.id}'s branch ${b.branch} has its paths; the fanout goes on.`,
      stage: at.f.stage,
    });
}

/** An artifact a branch submitted: the branch's own until selection or integration. */
function recordBranchArtifact(
  m: DecisionContext,
  a: ProducedArtifact,
  stage: StageInstance,
  b: BranchRecord,
  derivedFrom: string[],
) {
  const prev = b.artifacts[a.name];
  if (prev?.hash === a.hash) return;
  const decl = m.config.definition.spec.artifacts?.[a.name];
  emit(m, "artifact.recorded", {
    manifest: {
      hash: a.hash,
      name: a.name,
      type: a.type,
      schemaVersion: 1,
      producedBy: { runId: m.s.runId, stage },
      derivedFrom,
      ...(prev ? { supersedes: prev.hash } : {}),
      sizeBytes: a.sizeBytes ?? 0,
      sensitivity: spawnOutputSensitivity(m.s.inputs, decl?.sensitivity),
      ...(a.mediaType === undefined ? {} : { mediaType: a.mediaType }),
      ...(a.git
        ? {
            git: {
              repo: a.git.repo,
              commit: a.git.headSha,
              branch: a.git.ref.replace(/^refs\/heads\//, ""),
              baseRef: a.git.baseRef,
              baseCommit: a.git.baseSha,
            },
          }
        : {}),
      createdAt: m.iso,
    },
  });
}

/**
 * A branch's attempt reported. Its lease goes; what happens next is the branch's alone. Core
 * admitted the report under the branch's lease row in this transaction (its fence and its current
 * expiry); a branch that no longer holds that lease here (a cancel, a reclaim, a newer lease)
 * records nothing, and no receipt says it did (P2-R3d H3).
 */
export function onBranchOutcome(
  m: DecisionContext,
  cmd: Extract<RunCommand, { type: "agent_outcome" }>,
) {
  const at = branchIn(m, cmd.stage);
  if (at?.b.phase !== "leased" || at.b.lease?.leaseId !== cmd.leaseId)
    return refuse(
      LEASE_LAPSED,
      `The branch no longer holds the lease ${cmd.leaseId}, so its report isn't recorded.`,
    );
  const { def, b } = at;
  const body = branchAgent(def);
  const o = cmd.outcome;
  releaseLease(m, at.b.lease, o.kind === "canceled" ? "canceled" : "completed");
  if ("transcript" in o) recordTranscript(m, cmd.stage, o.transcript);
  const resume = "resume" in o ? o.resume : undefined;
  switch (o.kind) {
    case "submitted": {
      const invalid = invalidOutputs(m, body, o.artifacts, undefined, `refs/heads/${b.gitBranch}`);
      if (invalid)
        return failBranch(
          m,
          cmd.stage,
          o.usage,
          { code: "invalid_output", message: `The agent's submission was refused: ${invalid}.` },
          true,
          resume,
        );
      const derivedFrom = inputHashes(m, body);
      for (const a of o.artifacts) recordBranchArtifact(m, a, cmd.stage, b, derivedFrom);
      emit(m, "stage.submitted", {
        runId: m.s.runId,
        stage: cmd.stage,
        artifacts: o.artifacts.map((a): Binding => ({ name: a.name, hash: a.hash })),
      });
      stageCompleted(m, cmd.stage, "succeeded", o.usage, undefined, resume);
      const change = o.artifacts.find((a) => a.type === "git/change");
      const primary = (change ?? o.artifacts[0]) as ProducedArtifact;
      const stats = change ? (cmd.change ?? m.deps.contents.stats(change.hash)) : undefined;
      const summary = oneLine(o.summary);
      // A partition's branch changes only its own paths (its reservation, §5.8): none outside
      // its partition, and none another partition's globs match too (P2-R3a H7). A configuration
      // compiled before the compiler refused overlapping partitions can still have them; a path
      // two partitions match is neither's, so the branch that changed it is disqualified.
      const partition = def.partitions?.find((p) => p.id === b.partition);
      if (partition && change) {
        const violation = stats
          ? partitionViolation(def, partition, stats.paths)
          : `Its changed paths couldn't be read, so its partition ${partition.id} can't be checked.`;
        if (violation !== undefined)
          return completeBranch(m, cmd.stage, "disqualified", {
            artifactHash: change.hash,
            disqualifiedBy: "partition_paths",
            summary: violation.slice(0, 200),
          });
      }
      const now = branchIn(m, cmd.stage)?.b;
      // Its gates run on its change (the scheduler starts the pass the fold opened).
      if (now?.phase === "gates" && branchGates(def).length > 0) return;
      return completeBranch(m, cmd.stage, "candidate", {
        artifactHash: primary.hash,
        ...(summary === undefined ? {} : { summary }),
        metrics: metricsOf({}, stats),
      });
    }
    case "question":
      // A branch runs on its own: nobody answers one of several attempts mid-way.
      stageCompleted(m, cmd.stage, "succeeded", o.usage, undefined, resume);
      return completeBranch(m, cmd.stage, "failed", {
        summary: `It asked a question a branch can't wait for: ${o.question}`.slice(0, 200),
      });
    case "no_op":
      stageCompleted(m, cmd.stage, "succeeded", o.usage);
      return completeBranch(m, cmd.stage, "failed", {
        summary: `It found nothing to do: ${o.reason}`.slice(0, 200),
      });
    case "budget_exceeded":
      stageCompleted(
        m,
        cmd.stage,
        "failed",
        o.usage,
        { code: "budget_exceeded", message: "The attempt reached its budget." },
        resume,
      );
      return completeBranch(m, cmd.stage, "failed", { summary: "It stopped at its budget." });
    case "failed":
      return failBranch(m, cmd.stage, o.usage, o.error, o.retryable, resume);
    case "canceled":
      return failBranch(
        m,
        cmd.stage,
        o.usage,
        { code: "canceled", message: "The attempt stopped before it finished." },
        true,
      );
  }
}

/** A branch's attempt failed: one more when it is worth it, else the branch has failed. */
function failBranch(
  m: DecisionContext,
  instance: StageInstance,
  usage: Usage,
  error: ErrorInfo,
  retryable: boolean,
  resume?: string,
) {
  stageCompleted(m, instance, "failed", usage, error, resume);
  const at = branchIn(m, instance);
  if (!at) return;
  const allowance = remainingLoopBudget(m.s, m.config, m.now);
  if (allowance && allowance.maxCostUsd <= 0) return stopLoopForBudget(m);
  if (retryable && at.b.errorRetries < 1) {
    emit(m, "stage.retry_scheduled", {
      runId: m.s.runId,
      stage: { ...instance, attempt: (m.s.branchAttempts?.[at.b.branch] ?? instance.attempt) + 1 },
      cause: "error",
      retriesUsed: 0,
      retriesMax: maxGateRetries(m, branchAgent(at.def)),
    });
    return;
  }
  completeBranch(m, instance, "failed", {
    summary: (oneLine(error.message) ?? error.code).slice(0, 200),
  });
}

/** `fanout.branch_completed`; once every branch has, the fanout selects or integrates. */
function completeBranch(
  m: DecisionContext,
  instance: StageInstance,
  outcome: "candidate" | "disqualified" | "failed" | "canceled",
  extra: {
    artifactHash?: string;
    summary?: string;
    metrics?: Record<string, number>;
    disqualifiedBy?: string;
  } = {},
) {
  emit(m, "fanout.branch_completed", {
    runId: m.s.runId,
    stage: instance,
    branch: instance.branch,
    outcome,
    ...(extra.artifactHash === undefined ? {} : { artifactHash: extra.artifactHash }),
    ...(extra.summary === undefined || extra.summary === "" ? {} : { summary: extra.summary }),
    ...(extra.disqualifiedBy === undefined ? {} : { disqualifiedBy: extra.disqualifiedBy }),
    ...(extra.metrics === undefined || Object.keys(extra.metrics).length === 0
      ? {}
      : { metrics: extra.metrics }),
  });
  const live = liveFanout(m);
  if (live?.f.branches.every((x) => x.phase === "done")) settleFanout(m, live.f, live.def);
  else if (
    live?.f.branches.some((b) => b.phase === "ready") &&
    (remainingLoopBudget(m.s, m.config, m.now)?.maxCostUsd ?? Infinity) <= 0
  )
    stopLoopForBudget(m);
}

/** A branch's gates: satisfied makes it a candidate; anything else disqualifies it. */
export function onBranchPass(
  m: DecisionContext,
  cmd: Extract<RunCommand, { type: "gate_pass_finished" }>,
) {
  const live = liveFanout(m);
  const b = live?.f.branches.find((x) => x.passId === cmd.passId && x.phase === "gates");
  const pass = m.s.passes[cmd.passId];
  if (!live || !b || !pass) return;
  const instance = branchStage(live.f, b);
  const metrics = metricsOf(pass.results, m.deps.contents.stats(pass.artifactHash));
  if (cmd.outcome === "satisfied" && mandatoryResultsCleared(m, pass))
    return completeBranch(m, instance, "candidate", { artifactHash: pass.artifactHash, metrics });
  const order = pass.gates ?? gatesOf(m, pass.stage);
  const gate =
    firstGate(m, pass, ["fail"]) ??
    firstGate(m, pass, ["error"]) ??
    firstGate(m, pass, ["inconclusive"]) ??
    order[0] ??
    "gates";
  completeBranch(m, instance, "disqualified", {
    artifactHash: pass.artifactHash,
    disqualifiedBy: gate,
    metrics,
  });
}

/** A cancel stops every branch still going; the fanout selects nothing. */
export function cancelBranches(m: DecisionContext) {
  const f = m.s.fanout;
  if (!f) return;
  for (const b of f.branches) {
    if (b.phase === "done") continue;
    const instance = branchStage(f, b);
    if (b.lease) releaseLease(m, b.lease, "canceled");
    if (b.started === b.attempt) stageCompleted(m, instance, "canceled");
    emit(m, "fanout.branch_completed", {
      runId: m.s.runId,
      stage: instance,
      branch: b.branch,
      outcome: "canceled",
    });
  }
}
