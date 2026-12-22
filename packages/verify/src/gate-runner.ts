/**
 * The `GatePassRunner` (packages/workflow/src/contract.ts) over the 1a gate pipeline: one gate
 * pass over a change an agent pushed, run by the same engine, evaluators and verifier sandbox as
 * `factory gate run` and `factory up --verify`.
 *
 * 1. The pushed `GitChange` becomes a `Change` and a `ChangeReader` (`ChangeSource`; local git by
 *    default, see git-change.ts). Its `artifactHash` is the change artifact's hash, so gate
 *    results bind to the exact code the approval later binds.
 * 2. The stage's gates come from the run's pinned configuration (`plan`), resolved with
 *    `resolveGate` (definition digest, timeout).
 * 3. Waivers (`gate.waived`) and resolutions (`gate.inconclusive_resolved`) already in the run's
 *    log are honoured, as 1a's pipeline honours them.
 * 4. Each `gate.*` event is recorded through `record` (the engine's `recordGateEvents`) before
 *    the next is made, so the web app shows results live and the engine sees every result,
 *    enforcement and fingerprint. A record that fails stops the pass (`emit_failed`).
 * 5. A pass that didn't succeed returns `buildFeedback`'s structured feedback, stored as a JSON
 *    blob, and its text.
 * 6. Once the run has a pull request, the pass is published as the "Factory gates" check run
 *    (`AgentCheckPublisher`); before that there is nothing to attach it to, and the publisher is
 *    called again when the pull request opens.
 */

import type {
  FactoryEvent,
  GateSpec,
  RunnerSpec,
  StageInstance,
  WorkItem,
} from "@agentrail/contracts";
import {
  buildFeedback,
  type Change,
  type ChangeReader,
  createMemoryGateCache,
  type DomainArtifactReader,
  type EvidenceSink,
  formatFeedback,
  type GateCache,
  type GateEvaluator,
  type GateEventDraft,
  type ResolvedGate,
  resolveGate,
  runGatePass,
} from "@agentrail/gates";
import type { GitHubClient } from "@agentrail/github";
import { type AgentrailAccess, createAgentrailEvaluator } from "@agentrail/verifier";
import type {
  ArtifactPassRequest,
  BlobStore,
  GatePassRequest,
  GatePassResult,
  GatePassRunner,
  Result,
} from "@agentrail/workflow";
import { blobEvidenceSink } from "./blobs.ts";
import { buildEvidenceCard, conclusionOf, evidenceRows } from "./card.ts";
import { completeCheck, createCheck, listChecks } from "./checks.ts";
import { buildVerifier, type VerifierSettings } from "./evaluators.ts";
import type { ChangeSource } from "./git-change.ts";
import { runStateOf } from "./state.ts";

/** What a pass reads from the run's pinned configuration. */
export type GatePlan = {
  /** Every gate the workflow defines, by name (`CompiledWorkflow.gates`). */
  gates: Readonly<Record<string, GateSpec>>;
  runners: Readonly<Record<string, RunnerSpec>>;
  /** The runner for execution-tier gates that name none. */
  runner?: string;
};

export type GatePassRunnerDeps = {
  agentrail?: AgentrailAccess;
  changes: ChangeSource;
  /** The pass's gates and runners, from the run's pinned configuration, for its stage. */
  plan(runId: string, stage: StageInstance): Promise<Result<GatePlan>>;
  /** The run's events in log order (its waivers and resolutions are read from them). */
  runEvents(runId: string): Promise<readonly FactoryEvent[]>;
  /** Records gate.* events in the run's stream: `engine.recordGateEvents`. */
  record(
    runId: string,
    facts: readonly { key: string; type: string; payload: unknown }[],
  ): Promise<Result<void>>;
  /** Gate feedback is stored here; so is gate evidence unless `evidence` is given. */
  blobs: BlobStore;
  evidence?: EvidenceSink;
  /** One per gate kind (`buildEvaluators`). */
  evaluators: readonly GateEvaluator[];
  verifier?: VerifierSettings;
  /** Gate results reused across passes (default: in memory). */
  cache?: GateCache;
  /** Publishes the pass as a check run once the run has a pull request. */
  checks?: AgentCheckPublisher;
  now?: () => number;
  onWarning?(message: string): void;
};

const fail = <T>(code: string, message: string): Result<T> => ({
  ok: false,
  error: { code, message: message.slice(0, 500) || code },
});

function rerunCache(
  cache: GateCache,
  gates: readonly ResolvedGate[],
  rerun: readonly string[] | undefined,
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

export function createGatePassRunner(deps: GatePassRunnerDeps): GatePassRunner {
  const cache = deps.cache ?? createMemoryGateCache();
  const evidence = deps.evidence ?? blobEvidenceSink(deps.blobs);
  const now = deps.now ?? Date.now;
  const warn = (text: string) => deps.onWarning?.(text);

  async function pass(
    request: GatePassRequest,
    signal: AbortSignal,
  ): Promise<Result<GatePassResult>> {
    const plan = await deps.plan(request.runId, request.stage);
    if (!plan.ok) return plan;
    const gates: ResolvedGate[] = [];
    for (const name of request.gates) {
      const spec = plan.value.gates[name];
      if (!spec) return fail("gate_config", `gate ${name} is not in the run's configuration`);
      const resolved = await resolveGate(name, spec);
      if (!resolved.ok) return fail("gate_config", `gate ${name}: ${resolved.error.message}`);
      gates.push(resolved.gate);
    }
    const read = await deps.changes.read(
      { git: request.change.git, hash: request.change.hash, workItem: request.workItem },
      signal,
    );
    if (!read.ok) return read;
    const { change, reader } = read.value;
    const events = await deps.runEvents(request.runId);
    const { waivers, resolutions } = runStateOf(events as FactoryEvent[]);

    let seq = 0;
    const emit = async (draft: GateEventDraft) => {
      seq++;
      const recorded = await deps.record(request.runId, [
        { key: `${request.passId}:${seq}`, type: draft.type, payload: draft.payload },
      ]);
      if (!recorded.ok) throw new Error(`${draft.type}: ${recorded.error.message}`);
    };
    const result = await runGatePass(
      {
        runId: request.runId,
        stage: request.stage,
        passId: request.passId,
        trigger: request.stage.attempt > 1 ? "new_artifact_version" : "submit",
        change,
        gates,
        ...(request.fresh && { fresh: true }),
        ...(request.artifacts && { artifacts: request.artifacts }),
        ...(request.benchLease && { benchLease: request.benchLease }),
        waivers,
        resolutions,
      },
      {
        evaluators: [
          ...deps.evaluators,
          createAgentrailEvaluator(deps.agentrail ?? { apiKey: undefined }, request.passId),
        ],
        verifier: buildVerifier({
          settings: deps.verifier ?? {},
          evidence,
          runner: plan.value.runner,
          runners: plan.value.runners,
        }),
        reader,
        evidence,
        cache: rerunCache(cache, gates, request.rerun),
        clock: { now },
        emit,
        signal,
      },
    );
    if (!result.ok)
      return fail(
        result.error.kind === "aborted" ? "aborted" : "record_failed",
        result.error.message,
      );
    const summary = result.summary;
    if (deps.checks) {
      // The pass is recorded; publishing it is a courtesy that must not change its outcome.
      const published = await deps.checks
        .publish(request.runId, { workItem: request.workItem }, signal)
        .catch((error: unknown) =>
          fail("check_run_failed", error instanceof Error ? error.message : String(error)),
        );
      if (!published.ok) warn(`check run for ${request.runId}: ${published.error.message}`);
    }
    const feedback = buildFeedback(summary);
    if (!feedback) return { ok: true, value: { outcome: summary.outcome } };
    const hash = await deps.blobs.put(JSON.stringify(feedback), "application/json");
    return {
      ok: true,
      value: { outcome: summary.outcome, feedback: { hash, text: formatFeedback(feedback) } },
    };
  }

  async function passArtifact(
    request: ArtifactPassRequest,
    signal: AbortSignal,
  ): Promise<Result<GatePassResult>> {
    const plan = await deps.plan(request.runId, request.stage);
    if (!plan.ok) return plan;
    const gates: ResolvedGate[] = [];
    for (const name of request.gates) {
      const spec = plan.value.gates[name];
      if (!spec) return fail("gate_config", `gate ${name} is not in the run's configuration`);
      const resolved = await resolveGate(name, spec);
      if (!resolved.ok) return fail("gate_config", `gate ${name}: ${resolved.error.message}`);
      gates.push(resolved.gate);
    }
    const zeroSha = "0".repeat(40);
    const change: Change = {
      artifactHash: request.artifact.hash,
      repo: { slug: request.workItem?.repo ?? "artifact/local", url: "" },
      base: { ref: "artifact", sha: zeroSha },
      head: { ref: "artifact", sha: zeroSha },
      files: [],
      author: { login: "factory", kind: "bot" },
      labels: [],
      ...(request.workItem && {
        workItem: {
          id: request.workItem.id,
          title: request.workItem.title,
          ...(request.workItem.body !== undefined && { body: request.workItem.body }),
          ...(request.workItem.source?.type !== undefined && {
            sourceType: request.workItem.source.type,
          }),
        },
      }),
    };
    const reader: ChangeReader = {
      patch: async () => "",
      readFile: async () => null,
    };
    const artifacts: DomainArtifactReader = {
      async read(binding, readSignal) {
        const direct = await request.artifacts?.read(binding, readSignal);
        if (direct !== null && direct !== undefined) return direct;
        if (binding.hash === request.artifact.hash) {
          const blob = await deps.blobs.get(binding.hash);
          return blob ? blob.content : null;
        }
        return null;
      },
    };
    const events = await deps.runEvents(request.runId);
    const { waivers, resolutions } = runStateOf(events as FactoryEvent[]);

    let seq = 0;
    const emit = async (draft: GateEventDraft) => {
      seq++;
      const recorded = await deps.record(request.runId, [
        { key: `${request.passId}:${seq}`, type: draft.type, payload: draft.payload },
      ]);
      if (!recorded.ok) throw new Error(`${draft.type}: ${recorded.error.message}`);
    };
    const result = await runGatePass(
      {
        runId: request.runId,
        stage: request.stage,
        passId: request.passId,
        trigger: request.stage.attempt > 1 ? "new_artifact_version" : "submit",
        change,
        gates,
        ...(request.fresh && { fresh: true }),
        artifacts,
        ...(request.benchLease && { benchLease: request.benchLease }),
        waivers,
        resolutions,
      },
      {
        evaluators: [
          ...deps.evaluators,
          createAgentrailEvaluator(deps.agentrail ?? { apiKey: undefined }, request.passId),
        ],
        verifier: buildVerifier({
          settings: deps.verifier ?? {},
          evidence,
          runner: plan.value.runner,
          runners: plan.value.runners,
        }),
        reader,
        evidence,
        cache: rerunCache(cache, gates, request.rerun),
        clock: { now },
        emit,
        signal,
      },
    );
    if (!result.ok)
      return fail(
        result.error.kind === "aborted" ? "aborted" : "record_failed",
        result.error.message,
      );
    const summary = result.summary;
    const feedback = buildFeedback(summary);
    if (!feedback) return { ok: true, value: { outcome: summary.outcome } };
    const hash = await deps.blobs.put(JSON.stringify(feedback), "application/json");
    return {
      ok: true,
      value: { outcome: summary.outcome, feedback: { hash, text: formatFeedback(feedback) } },
    };
  }

  return {
    async run(request, signal) {
      try {
        return await pass(request, signal);
      } catch (error) {
        if (signal.aborted) return fail("aborted", "the gate pass was canceled");
        return fail("gate_pass_failed", error instanceof Error ? error.message : String(error));
      }
    },
    async runArtifact(request, signal) {
      try {
        return await passArtifact(request, signal);
      } catch (error) {
        if (signal.aborted) return fail("aborted", "the gate pass was canceled");
        return fail("gate_pass_failed", error instanceof Error ? error.message : String(error));
      }
    },
  };
}

// ─── Check runs for agent runs ────────────────────────────────────────────────────────────────

export type PullRequestRef = { number: number; url: string };

export interface AgentCheckPublisher {
  /**
   * Publishes the latest completed pass over the run's current change as the "Factory gates"
   * check run on its head commit, once the run has a pull request (`pull`, or the one an
   * `effect.succeeded` of `github.open_pull_request` recorded). Idempotent: the check run's
   * `external_id` is the pass id, so a second call finishes the same check run.
   */
  publish(
    runId: string,
    options: { pull?: PullRequestRef; workItem?: WorkItem },
    signal: AbortSignal,
  ): Promise<Result<{ checkRunId?: number }>>;
}

export type AgentCheckPublisherDeps = {
  github: GitHubClient;
  runEvents(runId: string): Promise<readonly FactoryEvent[]>;
  changes: ChangeSource;
  /** The check run's details link: the run in the web app. */
  detailsUrl?: (runId: string) => string | undefined;
  isolation?: "container" | "direct";
};

type Pass = { passId: string; artifactHash: string; outcome?: string; at?: string };

/** The run's PR, its current change and that change's latest completed pass, from its log. */
export function agentRunFacts(events: readonly FactoryEvent[]) {
  let workItem: WorkItem | undefined;
  let workflow: { name: string; version: number } | undefined;
  let pull: PullRequestRef | undefined;
  const changes: {
    hash: string;
    git: { repo: string; commit: string; baseCommit?: string; baseRef?: string; branch?: string };
  }[] = [];
  const passes = new Map<string, Pass>();
  for (const e of events) {
    const p = e.payload as Record<string, unknown>;
    switch (e.type) {
      case "work_item.created":
        workItem = (p as { workItem: WorkItem }).workItem;
        break;
      case "run.created": {
        const t = p.template as { name: string; version: number } | undefined;
        if (t) workflow = { name: t.name, version: t.version };
        break;
      }
      case "artifact.recorded": {
        // Version 2 records an opaque handle, not a manifest. A transcript
        // must not hide a gated change or trigger a restricted blob read.
        if (e.typeVersion === 2) {
          // A private change supersedes the public head. Never publish the old pass
          // or resolve a restricted blob on the external check path.
          if (p.kind === "git/change") changes.length = 0;
          break;
        }
        const m = p.manifest as {
          hash: string;
          type: string;
          git?: (typeof changes)[number]["git"];
        };
        if (m.type === "git/change" && m.git) changes.push({ hash: m.hash, git: m.git });
        break;
      }
      case "gate.pass_started":
        passes.set(p.passId as string, {
          passId: p.passId as string,
          artifactHash: p.artifactHash as string,
        });
        break;
      case "gate.pass_completed": {
        const known = passes.get(p.passId as string);
        if (known) {
          known.outcome = p.outcome as string;
          known.at = e.occurredAt;
        }
        break;
      }
      case "effect.succeeded": {
        const r = p.result as { number?: unknown; url?: unknown } | undefined;
        if (
          p.effect === "github.open_pull_request" &&
          typeof r?.number === "number" &&
          typeof r.url === "string"
        )
          pull = { number: r.number, url: r.url };
        break;
      }
      default:
        break;
    }
  }
  const current = changes.at(-1);
  const pass = current
    ? [...passes.values()].filter((x) => x.artifactHash === current.hash && x.outcome).at(-1)
    : undefined;
  const version = current ? new Set(changes.map((c) => c.hash)).size : 0;
  return { workItem, workflow, pull, current, pass, version };
}

export function createAgentCheckPublisher(deps: AgentCheckPublisherDeps): AgentCheckPublisher {
  return {
    async publish(runId, options, signal) {
      const events = await deps.runEvents(runId);
      const facts = agentRunFacts(events);
      const pull = options.pull ?? facts.pull;
      // A run's per-run event query may leave out `work_item.created` (no runId in its payload).
      const workItem = options.workItem ?? facts.workItem;
      const { current, pass, workflow } = facts;
      if (!pull || !current || !pass?.outcome || !pass.at || !workItem || !workflow)
        return { ok: true, value: {} };
      const g = current.git;
      if (!g.baseCommit || !g.baseRef)
        return fail("change_unreadable", "the change has no recorded base");
      const read = await deps.changes.read(
        {
          git: {
            repo: g.repo,
            ref: `refs/heads/${g.branch ?? ""}`,
            baseRef: g.baseRef,
            baseSha: g.baseCommit,
            headSha: g.commit,
          },
          hash: current.hash,
          workItem,
        },
        signal,
      );
      if (!read.ok) return read;
      const change = {
        ...read.value.change,
        pullRequest: {
          number: pull.number,
          url: pull.url,
          title: workItem.title,
          body: "",
          draft: true,
        },
      };
      const rows = evidenceRows(events as FactoryEvent[], current.hash, pass.passId);
      const built = await buildEvidenceCard({
        runId,
        workItem: {
          id: workItem.id,
          title: workItem.title,
          externalId: workItem.source.externalId ?? workItem.id,
          url: workItem.source.url ?? pull.url,
          sourceType: workItem.source.type,
        },
        workflow,
        change,
        rows,
        verifiedAt: pass.at,
        version: facts.version,
        ...(deps.isolation ? { isolation: deps.isolation } : {}),
      });
      if (!built.ok) return fail("card_invalid", built.error);
      const slug = g.repo;
      const listed = await listChecks(deps.github, slug, g.commit, signal);
      if (!listed.ok) return fail("check_run_failed", listed.error);
      let id = listed.value.find((c) => c.externalId === pass.passId)?.id;
      if (id === undefined) {
        const url = deps.detailsUrl?.(runId);
        const created = await createCheck(
          deps.github,
          slug,
          { headSha: g.commit, externalId: pass.passId, ...(url ? { detailsUrl: url } : {}) },
          signal,
        );
        if (!created.ok) return fail("check_run_failed", created.error);
        id = created.value;
      }
      const outcome = pass.outcome as Parameters<typeof conclusionOf>[0];
      const completed = await completeCheck(
        deps.github,
        slug,
        id,
        built.card,
        conclusionOf(outcome, rows),
        signal,
      );
      if (!completed.ok) return fail("check_run_failed", completed.error);
      return { ok: true, value: { checkRunId: id } };
    },
  };
}
