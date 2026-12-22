/**
 * `createPullRequestVerifier(deps)`: the one implementation of `VerifyPullRequest`
 * (src/contract.ts). README.md walks through it step by step.
 *
 * A verification is resumable. Everything a pass owes after it completes (its stage outcome,
 * the run's status, the evidence card and the check run) is derived from the run's events and
 * the check runs on the forge, so a later verification finishes what an interrupted one left
 * undone before it answers `already_verified` (R1 finding VER-01).
 */

import type {
  Actor,
  EvidenceCard,
  GateResultRecordedPayload,
  GateRow,
  Principal,
  RunStatus,
  RunStatusChangedPayload,
  StageInstance,
  WorkItem,
} from "@agentrail/contracts";
import {
  type Change,
  type ChangeReader,
  changeInputsDigest,
  createMemoryGateCache,
  type DedupeLookup,
  digestOf,
  type EvidenceSink,
  type GateCache,
  type GateEventDraft,
  type GatePassOutcome,
  type GatePassSummary,
  type GateWaiver,
  type InconclusiveResolution,
  type ResolvedGate,
  runGatePass,
} from "@agentrail/gates";
import { agentrailExecutionId } from "@agentrail/gates/evidence-summary";
import { type GitHubClient, gitPointer, readPullRequest } from "@agentrail/github";
import {
  type AgentrailAccess,
  type AgentrailRecovery,
  createAgentrailEvaluator,
  SIMULATION_KIND,
} from "@agentrail/verifier";
import { buildEvidenceCard, conclusionOf, evidenceRows } from "./card.ts";
import { cancelCheck, completeCheck, createCheck, listChecks } from "./checks.ts";
import type { ConfigLoader, FactoryConfig } from "./config.ts";
import type { VerifyOutcome, VerifyPullRequest, VerifyResult } from "./contract.ts";
import {
  buildEvaluators,
  buildVerifier,
  type JudgeAccess,
  type VerifierSettings,
} from "./evaluators.ts";
import { memoryEvidenceSink } from "./evidence.ts";
import { verifyRunIdFor, workItemIdFor } from "./ids.ts";
import { matchPullRequest, PULL_REQUEST_SOURCE } from "./intake.ts";
import { withRunLock, withSimulationLock } from "./lock.ts";
import type { VerifyFact, VerifyLog } from "./log.ts";
import { countReopens, localPeriod } from "./periods.ts";
import { resolveVerifyPlan, type VerifyPlan } from "./resolve.ts";
import {
  FINAL,
  type LoggedPass,
  PASS_KEY_HEX,
  passIdFor,
  reusablePass,
  runStateOf,
} from "./state.ts";

export type PullRequestVerifierDeps = {
  agentrail?: AgentrailAccess;
  /** Reads the PR and publishes the check run. Needs `checks: write` to publish. */
  github: GitHubClient;
  /** The forge host in the ids (default "github.com"). */
  host?: string;
  /** Loads `.factory/` at the PR's base revision (see `baseConfigLoader`). */
  loadConfig: ConfigLoader;
  log: VerifyLog;
  verifier?: VerifierSettings;
  /** Where gate evidence goes (default: memory). */
  evidence?: EvidenceSink;
  /** The judge, only when a model catalog and model-proxy access are configured. */
  judge?: JudgeAccess;
  /** Overrides the default dedupe lookup (one run per PR, so never a duplicate). */
  dedupe?: DedupeLookup;
  /** Gate results reused across verifications by this verifier (default: in memory). */
  cache?: GateCache;
  /** Publish the evidence card as the "Factory gates" check run (default true). */
  checkRuns?: boolean;
  /** The check run's details link, such as the Actions run or the local web app. */
  detailsUrl?: (ids: { runId: string; workItemId: string }) => string | undefined;
  /** Who owns a run waiting on a merge, a gate error or an inconclusive gate. */
  maintainers?: Principal;
  /** Days until a waiting run's deadline (default 7). */
  waitingDays?: number;
  /** How often the external-check gates poll (default 5 s). */
  githubPollMs?: number;
  now?: () => number;
  /**
   * Called with every evidence card once it is built: for a new pass, and for an earlier pass a
   * verification reuses (`already_verified`), whose outcome is then that pass's.
   */
  onEvidenceCard?: (
    card: EvidenceCard,
    outcome: Extract<VerifyOutcome, { status: "verified" }>,
  ) => void;
  /** Something didn't stop the verification but someone should know (a check run failed). */
  onWarning?: (message: string) => void;
};

type Verified = Extract<VerifyOutcome, { status: "verified" }>;

const SYSTEM: Record<"intake" | "verify", Actor> = {
  intake: { kind: "system", component: "intake" },
  verify: { kind: "system", component: "verify" },
};
const DAY = 86_400_000;
const SLUG = /^[\w.-]+\/[\w.-]+$/;
const MAX_BODY = 8000;

type PrState = { state: "open" | "closed"; merged: boolean };

function decodeState(value: unknown): PrState {
  const pr = (value ?? {}) as Record<string, unknown>;
  return {
    // GitHub always sends `state`; an absent one is read as open.
    state: pr.state === "closed" ? "closed" : "open",
    merged: pr.merged === true,
  };
}

const skipped = (reason: Extract<VerifyOutcome, { status: "skipped" }>["reason"], detail: string) =>
  ({ ok: true, value: { status: "skipped", reason, detail } }) as const;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nonce(): string {
  return [...crypto.getRandomValues(new Uint8Array(4))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * What a pass ran on: the effective plan (the workflow, its gates and runner, all from the base
 * revision) and the change's mutable inputs (title, body, labels, author). A completed pass with
 * the same artifact and key still answers for the change; any difference verifies it again
 * (R1 finding GATE-01). 32 hex digits (128 bits), carried in the pass id: the change's author
 * controls the mutable inputs, so a shorter key could be ground offline until it collides with
 * an earlier pass and reuses that verdict without running the gates the base now requires.
 */
async function passKey(plan: VerifyPlan, change: Change): Promise<string> {
  const digest = await digestOf({ plan: plan.configDigest, inputs: changeInputsDigest(change) });
  return digest.slice("sha256:".length, "sha256:".length + PASS_KEY_HEX);
}

// A restart creates a new Factory pass, but must replay the original paid request.
// Walk back through consecutive interruptions of the same plan and artifact only.
function interruptedLaunches(
  history: readonly LoggedPass[],
  plan: VerifyPlan,
  artifact: string,
  key: string,
) {
  const resume = new Map<string, AgentrailRecovery>();
  for (const gate of plan.gates) {
    if (gate.spec.kind !== SIMULATION_KIND) continue;
    const recovery: AgentrailRecovery = { timedOut: [] };
    for (let i = history.length - 1; i >= 0; i--) {
      const prior = history[i];
      if (!prior || prior.artifactHash !== artifact || prior.key !== key) break;
      if (prior.completed) {
        const result = prior.results.get(gate.name);
        const metrics = result?.metrics;
        // An acknowledged launch ends recovery. Older results only recorded the attempt.
        if (metrics?.launch_unconfirmed === 0 || metrics?.attempt !== undefined) break;
        if (metrics?.launch_unconfirmed !== 1) {
          // The engine records a hard timeout as a failure without evaluator metrics.
          // Only a saved intent can establish that this pass reached launch.
          if (result?.result === "fail") recovery.timedOut.push(prior.passId);
          continue;
        }
        // An evidence link can survive even when both writes to the launch record failed.
        const report = result?.evidence[0];
        const id = report && agentrailExecutionId(report);
        if (id) recovery.executionId ??= id;
      }
      recovery.origin = prior.passId;
    }
    if (recovery.origin || recovery.timedOut.length) resume.set(gate.name, recovery);
  }
  return resume;
}

export function createPullRequestVerifier(deps: PullRequestVerifierDeps): VerifyPullRequest {
  const cache = deps.cache ?? createMemoryGateCache();
  const host = deps.host ?? "github.com";
  const now = deps.now ?? Date.now;
  const evidence = deps.evidence ?? memoryEvidenceSink();
  const publishing = deps.checkRuns ?? true;
  const warn = (text: string) => deps.onWarning?.(text);

  return async (target, options) => {
    try {
      return await verify(target, options);
    } catch (error) {
      if (options.signal.aborted) return { ok: false, error: "verification was canceled" };
      return { ok: false, error: message(error) };
    }
  };

  async function verify(
    target: Parameters<VerifyPullRequest>[0],
    options: Parameters<VerifyPullRequest>[1],
  ): Promise<VerifyResult> {
    const { signal } = options;
    const slug = target.repo;
    if (!SLUG.test(slug)) return { ok: false, error: `repo must be owner/name, not ${slug}` };

    // 1. The PR: open, not a draft, still at the head the caller saw.
    const state = await deps.github.request(`repos/${slug}/pulls/${target.number}`, decodeState, {
      signal,
    });
    if (!state.ok)
      return { ok: false, error: `reading PR #${target.number}: ${state.error.message}` };
    if (state.value.state === "closed")
      return skipped(
        "closed",
        `PR #${target.number} is ${state.value.merged ? "merged" : "closed"}`,
      );
    const read = await readPullRequest(deps.github, slug, target.number, signal);
    if (!read.ok)
      return { ok: false, error: `reading PR #${target.number}: ${read.error.message}` };
    const pr = read.value.change.pullRequest;
    if (!pr) return { ok: false, error: "the change has no pull request" };
    if (pr.draft) return skipped("draft", `PR #${pr.number} is a draft`);
    if (target.headSha !== undefined && read.value.change.head.sha !== target.headSha)
      return skipped(
        "head_moved",
        `PR #${pr.number}'s head is ${read.value.change.head.sha}, not ${target.headSha}`,
      );

    // 2. The run of the PR's current open period (one per period, contract.ts).
    const counted = await countReopens(deps.github, slug, pr.number, signal);
    if (!counted.ok) return { ok: false, error: counted.error };
    let runId: string;
    if (counted.reopens === undefined) {
      warn(`the forge has no timeline for PR #${pr.number}; counting its reopens from this store`);
      runId = (await localPeriod(deps.log, host, slug, pr.number)).runId;
    } else runId = await verifyRunIdFor(host, slug, pr.number, counted.reopens);

    const workItemId = await workItemIdFor(host, slug, pr.number);
    const change = {
      ...read.value.change,
      pullRequest: pr,
      workItem: {
        id: workItemId,
        title: pr.title,
        ...(pr.body ? { body: pr.body } : {}),
        sourceType: PULL_REQUEST_SOURCE,
      },
    };
    // 3. Configuration from the base revision, never the head. Read every time: a new base is a
    //    new artifact version, verified under that base's configuration (INR-01), and the intake
    //    source must still admit the PR before an earlier result is reused (GATE-01).
    const loaded = await deps.loadConfig(change, signal);
    if (!loaded.ok) return { ok: false, error: loaded.error };
    if (!loaded.config)
      return skipped("no_matching_source", loaded.detail ?? "the base revision has no .factory/");
    const config = loaded.config;

    // 4. Intake: which source admits it, and the workflow's gates.
    const match = matchPullRequest(config.factory, change);
    if (!match.matched) return skipped(match.reason, match.detail);
    const resolved = await resolveVerifyPlan(config, match.source.workflow);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const plan = resolved.plan;

    // Lock before reading history so a competing process sees the pass we published.
    const work = () =>
      verifyRun({
        slug,
        runId,
        change,
        reader: read.value.reader,
        config,
        plan,
        rerun: options.rerun,
        signal,
      });
    const dir = deps.agentrail?.launchDir;
    return withRunLock(deps.log, runId, () =>
      dir && plan.gates.some((gate) => gate.spec.kind === SIMULATION_KIND)
        ? withSimulationLock(dir, runId, signal, work)
        : work(),
    );
  }

  async function verifyRun(input: {
    slug: string;
    runId: string;
    change: Change & Required<Pick<Change, "pullRequest" | "workItem">>;
    reader: ChangeReader;
    config: FactoryConfig;
    plan: VerifyPlan;
    rerun: string[] | undefined;
    signal: AbortSignal;
  }): Promise<VerifyResult> {
    const { slug, runId, change, reader, config, plan, signal } = input;
    const {
      pullRequest: pr,
      workItem: { id: workItemId },
    } = change;
    const runStream = `run:${runId}`;
    const at = () => now();
    const deadline = () => new Date(at() + (deps.waitingDays ?? 7) * DAY).toISOString();
    const fact = (
      key: string,
      stream: string,
      actor: Actor,
      type: VerifyFact["type"],
      payload: unknown,
    ): VerifyFact => ({
      key: `verify:${key}`,
      type,
      typeVersion: 1,
      stream,
      actor,
      payload,
      at: at(),
    });

    let events = await deps.log.runEvents(runId);
    let run = runStateOf(events);
    const reread = async () => {
      events = await deps.log.runEvents(runId);
      run = runStateOf(events);
    };
    if (run.status !== undefined && FINAL.has(run.status))
      return {
        ok: false,
        error: `run ${runId} has ended (${run.status}) but PR #${pr.number} is open; the forge does not show its reopen yet, so try again shortly`,
      };

    const key = await passKey(plan, change);

    const isolation = deps.verifier?.isolation === "local" ? "direct" : "container";
    const requester: Principal = {
      kind: change.author.kind === "bot" ? "bot" : "user",
      id: change.author.login,
      displayName: change.author.login,
    };
    const maintainers = deps.maintainers ?? {
      kind: "team",
      id: `${slug}:maintainers`,
      displayName: `${slug} maintainers`,
    };
    const who = () => ({ requester, maintainers, deadline: deadline() });
    const title = pr.title.trim() === "" ? `PR #${pr.number}` : pr.title;

    // 5. Owed work: a pass that completed but whose stage outcome or status was never recorded.
    const owed = run.history.filter(
      (p) =>
        p.completed !== undefined &&
        (!p.settled || (!p.stageCompleted && p.completed.outcome !== "inconclusive")),
    );
    for (const pass of owed) {
      await settle(pass);
      // The next one's status change starts where this one left the run.
      await reread();
    }

    // 6. An earlier pass that still answers for this artifact version and these inputs.
    const resume = interruptedLaunches(run.history, plan, change.artifactHash, key);
    const interrupted = resume.size > 0 && !run.history.at(-1)?.completed;
    const reused =
      input.rerun === undefined && !interrupted
        ? reusablePass(run, change.artifactHash, key)
        : undefined;
    if (reused) return reuse(reused);

    // 7. A new pass. Lifecycle up to `verifying`.
    const attempt = run.stageStarts + 1;
    const stage = { id: plan.stageId, attempt };
    const passId = passIdFor(runId, attempt, key, nonce());
    const before: VerifyFact[] = [];
    if (!run.created) {
      const workItem: WorkItem = {
        id: workItemId,
        title,
        ...(pr.body.trim() === "" ? {} : { body: pr.body.slice(0, MAX_BODY) }),
        source: { type: PULL_REQUEST_SOURCE, externalId: `#${pr.number}`, url: pr.url },
        requester,
        domain: "software",
        repo: change.repo.slug,
        ...(change.labels.length > 0 ? { labels: [...change.labels] } : {}),
        createdAt: new Date(at()).toISOString(),
      };
      // The work item is on its own stream, which a retry can't read back. Its key names its
      // content, so a retry after an interruption here restates it instead of conflicting with
      // the receipt of the first attempt (VER-02).
      const content = (await digestOf(workItem)).slice("sha256:".length, "sha256:".length + 16);
      before.push(
        fact(
          `${runId}:work_item.created:${content}`,
          `work_item:${workItemId}`,
          SYSTEM.intake,
          "work_item.created",
          { workItem },
        ),
        fact(`${runId}:run.created`, runStream, SYSTEM.verify, "run.created", {
          runId,
          workItemId,
          template: plan.workflow,
          configDigest: plan.configDigest,
          initiator: { kind: "system", id: "verify" },
        }),
      );
    }
    const moved = run.current !== change.artifactHash;
    if (moved) before.push(artifactFact(stage));
    const from: RunStatus = run.status ?? "queued";
    if (from !== "verifying") {
      const first = !run.created || run.passes === 0;
      const reason = first
        ? "verify_only"
        : moved
          ? "new_artifact_version"
          : input.rerun !== undefined
            ? "rerun"
            : "inputs_changed";
      const detail = {
        verify_only: `Verifying PR #${pr.number}.`,
        new_artifact_version: `PR #${pr.number} has a new version: head ${change.head.sha.slice(0, 12)} on ${change.base.ref} at ${change.base.sha.slice(0, 12)}.`,
        rerun: `Verifying PR #${pr.number} again.`,
        inputs_changed: `Verifying PR #${pr.number} again: its title, body, labels or author, or the base configuration, changed.`,
      }[reason];
      before.push(
        fact(`${passId}:verifying`, runStream, SYSTEM.verify, "run.status_changed", {
          runId,
          from,
          to: "verifying",
          reason,
          detail,
          stage,
        }),
      );
    }
    before.push(
      fact(`${passId}:stage.started`, runStream, SYSTEM.verify, "stage.started", {
        runId,
        stage,
        kind: "gate",
        ...(plan.runner === undefined ? {} : { runner: plan.runner }),
        isolation,
      }),
    );
    await deps.log.append(before);

    // 8. The check run, in progress. Its external_id is the pass id, so a later verification
    //    can find it and finish it.
    let checkRunId: number | undefined;
    if (publishing) {
      const started = await createCheck(
        deps.github,
        slug,
        {
          headSha: change.head.sha,
          externalId: passId,
          ...detailsUrlFor(),
        },
        signal,
      );
      if (started.ok) checkRunId = started.value;
      else warn(`could not start the check run: ${started.error}`);
    }

    // 9. The gate pass. Every engine event is appended before the next one is made.
    let seq = 0;
    const emit = async (draft: GateEventDraft) => {
      seq++;
      await deps.log.append([
        {
          key: `${passId}:gate:${seq}`,
          type: draft.type,
          typeVersion: draft.typeVersion,
          stream: draft.stream,
          actor: draft.actor,
          payload: draft.payload,
          at: Date.parse(draft.occurredAt),
        },
      ]);
    };
    const result = await runGatePass(
      {
        runId,
        stage,
        passId,
        trigger: "verify_only",
        change,
        gates: plan.gates,
        waivers: run.waivers,
        resolutions: run.resolutions,
      },
      {
        evaluators: buildEvaluators({
          domains: {
            extra: [
              createAgentrailEvaluator(deps.agentrail ?? { apiKey: undefined }, passId, resume),
            ],
          },
          github: deps.github,
          ...(deps.githubPollMs === undefined ? {} : { githubPollMs: deps.githubPollMs }),
          ...(deps.dedupe ? { dedupe: deps.dedupe } : {}),
          ...(deps.judge ? { judge: deps.judge } : {}),
        }),
        verifier: buildVerifier({
          settings: deps.verifier ?? {},
          evidence,
          runner: plan.runner,
          runners: config.runners,
        }),
        reader,
        evidence,
        cache: rerunCache(cache, plan.gates, input.rerun),
        clock: { now },
        emit,
        signal,
      },
    );
    if (!result.ok) {
      await deps.log.append([
        fact(`${passId}:stage.completed`, runStream, SYSTEM.verify, "stage.completed", {
          runId,
          stage,
          outcome: "canceled",
          error: {
            code: result.error.kind,
            message: result.error.message.slice(0, 500) || "stopped",
          },
        }),
      ]);
      if (checkRunId !== undefined)
        await cancelCheck(
          deps.github,
          slug,
          checkRunId,
          result.error.message,
          AbortSignal.timeout(30_000),
        );
      return { ok: false, error: `the gate pass stopped: ${result.error.message}` };
    }

    // 10. Lifecycle after the pass, then the evidence card on the check run.
    await reread();
    const pass = run.history.find((p) => p.passId === passId);
    if (!pass?.completed) throw new Error(`pass ${passId} is not in the log after it completed`);
    await settle(pass, result.summary);
    await reread();
    return publishPass(pass, {
      fresh: result.summary,
      ...(checkRunId === undefined ? {} : { checkRunId }),
      reused: false,
    });

    // ---- helpers, closed over this verification ------------------------------------------

    function detailsUrlFor(): { detailsUrl?: string } {
      const url = deps.detailsUrl?.({ runId, workItemId });
      return url ? { detailsUrl: url } : {};
    }

    /** `artifact.recorded` for the change: a new version, or a return to an earlier one. */
    function artifactFact(producedBy: StageInstance): VerifyFact {
      const first = !run.artifacts.includes(change.artifactHash);
      return fact(
        first
          ? `${runId}:artifact:${change.artifactHash}`
          : `${runId}:artifact:${change.artifactHash}:${run.heads}`,
        runStream,
        SYSTEM.verify,
        "artifact.recorded",
        {
          manifest: {
            hash: change.artifactHash,
            name: "change",
            type: "git/pull_request",
            schemaVersion: 1,
            producedBy: { runId, stage: producedBy },
            derivedFrom: [],
            ...(run.current === undefined ? {} : { supersedes: run.current }),
            sizeBytes: 0,
            sensitivity: "normal",
            git: gitPointer(change),
            createdAt: new Date(at()).toISOString(),
          },
        },
      );
    }

    function rowsOf(pass: LoggedPass): GateRow[] {
      return evidenceRows(events, pass.artifactHash, pass.passId);
    }

    /**
     * Records what a completed pass owes the lifecycle: its stage outcome (none for an
     * inconclusive pass, whose stage waits on a person) and the run's next status. From the log
     * alone, so an interrupted verification's pass can be settled by the next one. Facts already
     * in the log are not repeated.
     */
    async function settle(pass: LoggedPass, fresh?: GatePassSummary) {
      const done = pass.completed;
      if (!done) return;
      const rows = rowsOf(pass);
      const { outcome, mismatchGate } = effectiveOutcome(
        done.outcome,
        pass,
        run.waivers,
        run.resolutions,
      );
      const stoppedAt = done.stoppedAt ?? mismatchGate;
      const facts: VerifyFact[] = [];
      if (!pass.stageCompleted && outcome !== "inconclusive") {
        facts.push(
          fact(`${pass.passId}:stage.completed`, runStream, SYSTEM.verify, "stage.completed", {
            runId,
            stage: pass.stage,
            outcome: outcome === "satisfied" ? "succeeded" : "failed",
            // The cost is known only to the process that ran the pass; a resumed one leaves it out.
            ...(fresh ? { usage: { costUsd: fresh.costUsd, activeMs: fresh.durationMs } } : {}),
            ...(outcome === "satisfied"
              ? {}
              : {
                  error: {
                    code: outcome === "error" ? "gate_error" : "gate_failed",
                    message: `Stopped at ${stoppedAt ?? "a gate"}.`,
                  },
                }),
          }),
        );
      }
      if (!pass.settled)
        facts.push(
          fact(`${pass.passId}:settled`, runStream, SYSTEM.verify, "run.status_changed", {
            runId,
            from: currentStatus(),
            ...settlement(outcome, stoppedAt, pass, rows, who(), run.waivers, run.resolutions),
            stage: pass.stage,
          }),
        );
      if (facts.length > 0) await deps.log.append(facts);
    }

    /** The status a change starts from: never a final one, which ends the run. */
    function currentStatus(): RunStatusChangedPayload["from"] {
      const status = run.status ?? "queued";
      if (FINAL.has(status)) throw new Error(`run ${runId} has ended (${status})`);
      return status as RunStatusChangedPayload["from"];
    }

    /**
     * Answers with an earlier pass. First the run is put back on that pass: a return to an
     * earlier head is recorded as a change of head, and the status is the pass's own (VER-03).
     * Then its card is published, finishing a check run an interruption left open.
     */
    async function reuse(pass: LoggedPass): Promise<VerifyResult> {
      const done = pass.completed as NonNullable<LoggedPass["completed"]>;
      if (run.current !== change.artifactHash) {
        await deps.log.append([artifactFact(pass.stage)]);
        await reread();
      }
      const rows = rowsOf(pass);
      const { outcome, mismatchGate } = effectiveOutcome(
        done.outcome,
        pass,
        run.waivers,
        run.resolutions,
      );
      const target = settlement(
        outcome,
        done.stoppedAt ?? mismatchGate,
        pass,
        rows,
        who(),
        run.waivers,
        run.resolutions,
      );
      if (run.statusPass !== pass.passId || run.status !== target.to) {
        // A visit that corrects this pass's own earlier settlement at the same heads (a reused
        // pass re-derived to `error` after it settled `awaiting_approval`) gets its own key: the
        // earlier fact's key with a different payload is dropped by the memory log and refused
        // (`key-conflict`) by the source log, which would leave the run on the stale status.
        const correcting = run.statusPass === pass.passId && run.status !== target.to;
        await deps.log.append([
          fact(
            `${pass.passId}:settled@${run.heads}${correcting ? `:${target.to}` : ""}`,
            runStream,
            SYSTEM.verify,
            "run.status_changed",
            {
              runId,
              from: currentStatus(),
              ...target,
              detail:
                `PR #${pr.number} is back at a version verified earlier. ${target.detail}`.slice(
                  0,
                  500,
                ),
              stage: pass.stage,
            },
          ),
        ]);
        await reread();
      }
      const published = await publishPass(pass, { reused: true });
      if (!published.ok) return published;
      return skipped(
        "already_verified",
        `head ${change.head.sha.slice(0, 12)} on base ${change.base.sha.slice(0, 12)} was already verified (${outcome}, pass ${pass.passId}); pass rerun to verify it again`,
      );
    }

    /** Builds the pass's card from the log and publishes it on its check run. */
    async function publishPass(
      pass: LoggedPass,
      how: { fresh?: GatePassSummary; checkRunId?: number; reused: boolean },
    ): Promise<VerifyResult> {
      const done = pass.completed as NonNullable<LoggedPass["completed"]>;
      const rows = rowsOf(pass);
      const { outcome: derived } = effectiveOutcome(
        done.outcome,
        pass,
        run.waivers,
        run.resolutions,
      );
      const outcome: Verified = {
        status: "verified",
        runId,
        workItemId,
        passId: pass.passId,
        artifactHash: change.artifactHash,
        headSha: change.head.sha,
        outcome: derived,
        workflow: plan.workflow.name,
      };
      const card = await buildEvidenceCard({
        runId,
        workItem: {
          id: workItemId,
          title,
          externalId: `#${pr.number}`,
          url: pr.url,
          sourceType: PULL_REQUEST_SOURCE,
        },
        workflow: { name: plan.workflow.name, version: plan.workflow.version },
        change,
        rows,
        verifiedAt: done.at,
        version: Math.max(1, run.artifacts.indexOf(change.artifactHash) + 1),
        isolation,
        ...(how.fresh ? { costUsd: how.fresh.costUsd, durationMs: how.fresh.durationMs } : {}),
      });
      if (!card.ok) {
        if (how.checkRunId !== undefined)
          await cancelCheck(
            deps.github,
            slug,
            how.checkRunId,
            card.error,
            AbortSignal.timeout(30_000),
          );
        return { ok: false, error: card.error };
      }
      const id = await publishCheck(pass, card.card, conclusionOf(derived, rows), how);
      if (id !== undefined) outcome.checkRunId = id;
      deps.onEvidenceCard?.(card.card, outcome);
      return { ok: true, value: outcome };
    }

    /**
     * Puts the card on the pass's check run: the one it opened, or the one a later verification
     * finds by its external_id. A pass whose check run isn't the newest of this run's on the
     * commit (another version shares the head) gets a fresh one, so the commit shows this
     * pass's result. A forge failure is a warning; the next verification tries again.
     */
    async function publishCheck(
      pass: LoggedPass,
      card: EvidenceCard,
      conclusion: ReturnType<typeof conclusionOf>,
      how: { checkRunId?: number; reused: boolean },
    ): Promise<number | undefined> {
      if (!publishing) return undefined;
      let id = how.checkRunId;
      if (id === undefined) {
        // A new pass whose check run could not be started has already been warned about.
        if (!how.reused) return undefined;
        const listed = await listChecks(deps.github, slug, change.head.sha, signal);
        if (!listed.ok) {
          warn(`could not read the check runs: ${listed.error}`);
          return undefined;
        }
        const latest = listed.value.filter((c) => c.externalId?.startsWith(`${runId}.`)).at(-1);
        if (latest?.externalId === pass.passId && latest.status !== "completed") {
          id = latest.id;
        } else if (latest?.externalId === pass.passId && latest.conclusion === conclusion) {
          return latest.id;
        } else {
          // No check run for this pass yet, or its completed one shows another conclusion (a
          // reused pass re-derived to `error` after a green run was published): a new check run
          // replaces it, so GitHub never keeps a stale "success" while Factory blocks.
          const created = await createCheck(
            deps.github,
            slug,
            { headSha: change.head.sha, externalId: pass.passId, ...detailsUrlFor() },
            signal,
          );
          if (!created.ok) {
            warn(`could not start the check run: ${created.error}`);
            return undefined;
          }
          id = created.value;
        }
      }
      const finished = await completeCheck(deps.github, slug, id, card, conclusion, signal);
      if (!finished.ok) {
        warn(`could not finish the check run: ${finished.error}`);
        return undefined;
      }
      return id;
    }
  }
}

function isMandatory(enforcement: string) {
  return enforcement === "soft_mandatory" || enforcement === "hard_mandatory";
}

/**
 * Whether one gate of a pass cleared, from that pass's own recorded result (`gate.result_recorded`
 * under its `passId`, never another pass's row on the same artifact). A waiver clears only a
 * `soft_mandatory` gate, as the gate engine applies waivers (packages/gates/src/engine.ts).
 */
function resultCleared(
  gate: string,
  result: GateResultRecordedPayload | undefined,
  enforcement: string,
  waived: ReadonlySet<string>,
  resolved: ReadonlyMap<string, InconclusiveResolution["resolution"]>,
) {
  if (!isMandatory(enforcement)) return true;
  if (result === undefined) return false;
  if (result.result === "pass") return true;
  if (result.result === "inconclusive" && resolved.get(gate) === "pass") return true;
  return enforcement === "soft_mandatory" && waived.has(gate);
}

/**
 * Re-derives pass clearance from the pass's own recorded results, waivers and inconclusive
 * resolutions when it reports `satisfied`. Judges only the pass's recorded plan (falling back to
 * `pass.gates` on pre-plan logs) and fails closed to `error` on any failed or missing mandatory
 * gate. `rows` (artifact-wide, for the card) are never read here: a passing row from an earlier
 * pass on the same artifact must not clear a gate this pass did not record.
 */
function effectiveOutcome(
  recorded: GatePassOutcome,
  pass: Pick<LoggedPass, "plan" | "gates" | "artifactHash" | "results">,
  waivers: readonly GateWaiver[] = [],
  resolutions: readonly InconclusiveResolution[] = [],
): { outcome: GatePassOutcome; mismatchGate?: string } {
  if (recorded !== "satisfied") return { outcome: recorded };
  const waived = new Set(
    waivers
      .filter((w) => w.artifactHash === pass.artifactHash && w.reason.trim() !== "")
      .map((w) => w.gate),
  );
  const resolved = new Map<string, InconclusiveResolution["resolution"]>();
  for (const r of resolutions) {
    if (r.artifactHash === pass.artifactHash) resolved.set(r.gate, r.resolution);
  }
  const recordedPlan: ReadonlyArray<{ gate: string; enforcement?: string }> =
    pass.plan.length > 0 ? pass.plan : pass.gates.map((gate) => ({ gate }));
  for (const entry of recordedPlan) {
    const result = pass.results.get(entry.gate);
    const enforcement = entry.enforcement ?? result?.enforcement ?? "hard_mandatory";
    if (!resultCleared(entry.gate, result, enforcement, waived, resolved))
      return { outcome: "error", mismatchGate: entry.gate };
  }
  return { outcome: recorded };
}

/** The run's next status once a pass is over (docs/phase-1/plan.md, Wave 2 decisions). */
function settlement(
  recordedOutcome: GatePassOutcome,
  stoppedAt: string | undefined,
  pass: LoggedPass,
  rows: readonly GateRow[],
  who: { requester: Principal; maintainers: Principal; deadline: string },
  waivers: readonly GateWaiver[] = [],
  resolutions: readonly InconclusiveResolution[] = [],
) {
  const { outcome, mismatchGate } = effectiveOutcome(recordedOutcome, pass, waivers, resolutions);
  const blocking = rows.find(
    (r) =>
      r.state === "done" &&
      isMandatory(r.enforcement) &&
      r.result !== "pass" &&
      r.result !== "waived",
  );
  const gate =
    stoppedAt ?? mismatchGate ?? blocking?.name ?? pass.plan[0]?.gate ?? pass.gates[0] ?? "verify";
  const row = rows.find((r) => r.name === gate);
  const why = row?.summary ? `${gate}: ${row.summary}` : gate;
  switch (outcome) {
    case "satisfied": {
      const advisory = rows.filter(
        (r) => r.state === "done" && r.enforcement === "advisory" && r.result !== "pass",
      ).length;
      return {
        to: "awaiting_approval" as const,
        reason: "gates_satisfied",
        detail:
          advisory === 0
            ? "Every mandatory gate passed. A maintainer merges the PR on GitHub."
            : `Every mandatory gate passed, with ${advisory} advisory result${advisory === 1 ? "" : "s"}. A maintainer merges the PR on GitHub.`,
        waiting: { owner: who.maintainers, deadline: who.deadline },
      };
    }
    case "failed":
      return {
        to: "blocked" as const,
        reason: "gate_failed",
        detail: `${why}.`.slice(0, 500),
        blocked: { gate },
        waiting: { owner: who.requester, deadline: who.deadline },
      };
    case "error":
      return {
        to: "blocked" as const,
        reason: "gate_error",
        detail: `${why} (the gate itself failed; the workflow maintainer owns it).`.slice(0, 500),
        blocked: { gate },
        waiting: { owner: who.maintainers, deadline: who.deadline },
      };
    case "inconclusive":
      return {
        to: "awaiting_input" as const,
        reason: "gate_inconclusive",
        detail: `${why}: a person decides.`.slice(0, 500),
        waiting: { owner: who.maintainers, deadline: who.deadline },
      };
  }
}

/**
 * The cache, minus the gates being re-run: `rerun: []` re-runs every gate, `rerun: ["tests"]`
 * only that one. The fresh results are still stored for the next pass.
 */
function rerunCache(
  cache: GateCache,
  gates: readonly ResolvedGate[],
  rerun?: readonly string[],
): GateCache {
  if (rerun === undefined) return cache;
  const fresh = new Set(
    gates
      .filter((g) => rerun.length === 0 || rerun.includes(g.name))
      .map((g) => g.definitionDigest),
  );
  return {
    get: async (key) => (fresh.has(key.definitionDigest) ? undefined : cache.get(key)),
    set: (key, value) => cache.set(key, value),
  };
}
