/**
 * Scripted stand-ins for the work the engine hands out: an `AgentStageExecutor`, a
 * `GatePassRunner`, `Effector`s and a `BranchIntegrator` that follow a script instead of doing
 * anything. `simulate` runs the real engine with them; the package's tests use them as fakes.
 *
 * A fanout's branches (P2-37) are scripted by `<stage id>.<branch>` (`generate.b2`), falling back
 * to the stage id; each branch's change is its own, so branches never share a head.
 *
 * A `factory/tasks` output (a spawn stage's list, P2-40b) is written as the JSON a spawn stage
 * reads (`SpawnTaskList`, P2-49): the stage's `tasks` script, else one task named after the work
 * item, so `factory simulate` of a spawn workflow plans its children.
 */
import type {
  GateResultRecordedPayload,
  GateSpec,
  Principal,
  SpawnTask,
  StageInstance,
  Usage,
} from "@agentrail/contracts";
import type { ResumeBundle } from "@agentrail/harness";
import { attachmentFormat } from "./attachments.ts";
import { digestOf, gitChangeHash, sha256Hex } from "./canonical.ts";
import type {
  AgentStageExecutor,
  AgentStageHooks,
  AgentStageOutcome,
  AgentStageRequest,
  ArtifactPassRequest,
  BlobStore,
  BranchIntegrator,
  Effector,
  EffectRequest,
  EffectResult,
  GatePassRequest,
  GatePassRunner,
  IntegrationRequest,
  ProducedArtifact,
  TriageResult,
} from "./contract.ts";
import { TASKS_MEDIA_TYPE, TASKS_TYPE, taskListJson } from "./spawn.ts";

/** A script key for a stage instance: `<id>.<branch>` for a fanout branch, else the id. */
const scriptKey = (stage: StageInstance) =>
  stage.branch === undefined ? stage.id : `${stage.id}.${stage.branch}`;

/** One attempt of an agent stage. */
export type AgentScript =
  | "submit"
  | { question: string; options?: string[] }
  | { no_op: string }
  | { fail: string; retryable?: boolean }
  | "budget_exceeded"
  /** Run until aborted (a cancel, a lost lease, shutdown), heartbeating; then `canceled`. */
  | "hang"
  /** Never return and never heartbeat: a crashed worker. */
  | "crash";

export type ScriptedExecutorOptions = {
  blobs: BlobStore;
  /**
   * Per stage id, one entry per attempt in order. Missing entries submit. A fanout branch looks
   * for `<stage id>.<branch>` first.
   */
  script?: Record<string, AgentScript[]>;
  /** What an attempt says it did (`submitted.summary`), per script key. Default "Done.". */
  summaries?: Record<string, string>;
  /** What a triage stage answers (merged over a low-risk bugfix). */
  triage?: Partial<TriageResult>;
  /**
   * The task list a `factory/tasks` output holds, per script key. Default: one task, `task_1`,
   * titled after the work item.
   */
  tasks?: Record<string, SpawnTask[]>;
  /** Cost of each attempt. */
  costUsd?: number;
  /** Override the stand-in usage with an estimate based on the resolved attempt. */
  estimateUsage?: (request: AgentStageRequest) => Usage;
  /** A run whose bundle the executor exports with every outcome. Default true. */
  exportResume?: boolean;
  /** Store a transcript (JSON lines) for each attempt and return it with the outcome. */
  transcripts?: boolean;
};

export type ScriptedExecutor = AgentStageExecutor & {
  requests: AgentStageRequest[];
  /** Resolves when an attempt of `stageId` has started. */
  started(stageId: string): Promise<AgentStageRequest>;
};

function bundle(req: AgentStageRequest, turns: number): ResumeBundle {
  return {
    version: 1,
    harness: req.harness === "codex" ? "codex" : "claude-code",
    driver: "scripted",
    runId: req.runId,
    stageId: req.stage.id,
    sessionId: `session-${req.runId}-${req.stage.id}`,
    turns,
    cwd: "/workspace",
    stateFiles: [],
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
    cost: { usd: 0, source: "unknown" },
  } as ResumeBundle;
}

export function scriptedExecutor(options: ScriptedExecutorOptions): ScriptedExecutor {
  const requests: AgentStageRequest[] = [];
  const counts = new Map<string, number>();
  const waiters = new Map<string, ((r: AgentStageRequest) => void)[]>();
  const usage = (req: AgentStageRequest) =>
    options.estimateUsage?.(req) ?? {
      costUsd: options.costUsd ?? 0.25,
      inputTokens: 1000,
      outputTokens: 200,
      activeMs: 60_000,
    };

  async function produce(req: AgentStageRequest): Promise<ProducedArtifact[]> {
    const out: ProducedArtifact[] = [];
    for (const o of req.outputs) {
      // Optional media should only come from a real capture, never placeholder Markdown.
      if (attachmentFormat(o.type)) continue;
      if (o.type === "git/change") {
        const branch = req.stage.branch === undefined ? "" : `:${req.stage.branch}`;
        const headSha = sha256Hex(
          `${req.runId}:${req.stage.id}:${req.stage.attempt}${branch}`,
        ).slice(0, 40);
        const git = {
          repo: req.repo.slug,
          ref: req.pushRef ?? `refs/heads/factory/${req.runId}/${req.stage.id}`,
          baseRef: req.repo.baseRef,
          baseSha: req.repo.baseSha,
          headSha,
        };
        out.push({ name: o.name, type: o.type, hash: gitChangeHash(git), git });
      } else if (o.type === "factory/triage") {
        const result: TriageResult = {
          class: "bugfix",
          risk: "low",
          summary: req.workItem.title,
          ...options.triage,
        };
        const text = JSON.stringify(result);
        const hash = await options.blobs.put(text, "application/json");
        out.push({
          name: o.name,
          type: o.type,
          hash,
          mediaType: "application/json",
          sizeBytes: text.length,
        });
      } else if (o.type === TASKS_TYPE) {
        const tasks = options.tasks?.[scriptKey(req.stage)] ??
          options.tasks?.[req.stage.id] ?? [
            { id: "task_1", title: req.workItem.title.slice(0, 200) || "Follow-up" },
          ];
        const text = taskListJson(tasks);
        const hash = await options.blobs.put(text, TASKS_MEDIA_TYPE);
        out.push({
          name: o.name,
          type: o.type,
          hash,
          mediaType: TASKS_MEDIA_TYPE,
          sizeBytes: new TextEncoder().encode(text).byteLength,
        });
      } else {
        const text = `# ${req.workItem.title}\n\nAttempt ${req.stage.attempt} of ${req.stage.id}.${req.feedback ? `\n\nAddressed: ${req.feedback.text}` : ""}\n`;
        const hash = await options.blobs.put(text, "text/markdown");
        out.push({
          name: o.name,
          type: o.type,
          hash,
          mediaType: "text/markdown",
          sizeBytes: text.length,
        });
      }
    }
    return out;
  }

  return {
    requests,
    started(stageId) {
      const found = requests.find(
        (r) => r.stage.id === stageId && !(r as { claimed?: boolean }).claimed,
      );
      if (found) return Promise.resolve(found);
      return new Promise((resolve) => {
        const list = waiters.get(stageId) ?? [];
        list.push(resolve);
        waiters.set(stageId, list);
      });
    },
    async run(req: AgentStageRequest, hooks: AgentStageHooks): Promise<AgentStageOutcome> {
      requests.push(structuredClone(req));
      for (const w of waiters.get(req.stage.id) ?? []) w(req);
      waiters.delete(req.stage.id);
      const key = scriptKey(req.stage);
      const n = counts.get(key) ?? 0;
      counts.set(key, n + 1);
      const step =
        (req.stage.branch === undefined ? undefined : options.script?.[key]?.[n]) ??
        options.script?.[req.stage.id]?.[n] ??
        "submit";
      const resume = options.exportResume === false ? {} : { resume: bundle(req, n + 1) };
      const transcript = options.transcripts
        ? {
            transcript: {
              kind: "transcript" as const,
              mediaType: "application/x-ndjson",
              hash: await options.blobs.put(
                `${JSON.stringify({ type: "turn", stage: req.stage, attempt: n + 1 })}\n`,
                "application/x-ndjson",
              ),
            },
          }
        : {};
      if (step === "crash") return new Promise<AgentStageOutcome>(() => {});
      if (step === "hang") {
        while (!hooks.signal.aborted) {
          if (!(await hooks.heartbeat())) break;
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 5);
            hooks.signal.addEventListener("abort", () => {
              clearTimeout(t);
              resolve();
            });
          });
        }
        return { kind: "canceled", usage: usage(req) };
      }
      if (step === "submit")
        return {
          kind: "submitted",
          artifacts: await produce(req),
          usage: usage(req),
          summary: options.summaries?.[key] ?? "Done.",
          ...resume,
          ...transcript,
        };
      if (step === "budget_exceeded")
        return { kind: "budget_exceeded", usage: usage(req), ...resume };
      if ("question" in step)
        return {
          kind: "question",
          questionId: `q-${req.stage.id}-${req.stage.attempt}`,
          question: step.question,
          ...(step.options ? { options: step.options } : {}),
          usage: usage(req),
          resume: bundle(req, n + 1),
          ...transcript,
        };
      if ("no_op" in step) return { kind: "no_op", reason: step.no_op, usage: usage(req) };
      return {
        kind: "failed",
        error: { code: "agent_failed", message: step.fail },
        retryable: step.retryable ?? false,
        usage: usage(req),
        ...resume,
      };
    },
  };
}

/** One gate pass. */
export type GateScript =
  | "satisfied"
  | "failed"
  | "error"
  | "inconclusive"
  | {
      outcome: "satisfied" | "failed" | "error" | "inconclusive";
      gate?: string;
      fingerprint?: string;
      /** A non-mandatory gate that fails without failing the pass. */
      advisoryFail?: string;
      /** What each gate measured (`gate.result_recorded.metrics`), by gate. */
      metrics?: Record<string, Record<string, number>>;
      /** An `llm_judge` gate's verdict and confidence, by gate. */
      judge?: Record<string, { result: "pass" | "fail" | "inconclusive"; confidence?: number }>;
    }
  /** The runner itself fails (no result). */
  | "broken";

export type ScriptedGatesOptions = {
  blobs: BlobStore;
  /** Gate passes in the order they run. */
  script?: GateScript[];
  /**
   * Per stage (`<stage id>.<branch>` for a fanout branch, else the stage id), its passes in
   * order. Taken before `script`, which branches running at once would reach in any order.
   */
  byStage?: Record<string, GateScript[]>;
  /** The gate specs, for kind and enforcement. */
  specs?: Record<string, GateSpec>;
  /** Replay evidence for a specific gate. Undefined uses the scripted result. */
  replayGate?: (
    stage: StageInstance,
    pass: number,
    gate: string,
    definitionDigest: string,
  ) => Pick<GateResultRecordedPayload, "result" | "fingerprint" | "metrics" | "judge"> | undefined;
  /** Where the runner records its gate.* events (the engine's `recordGateEvents`). */
  record?: (
    runId: string,
    facts: { key: string; type: string; payload: unknown }[],
  ) => Promise<unknown>;
};

export function scriptedGates(
  options: ScriptedGatesOptions,
): GatePassRunner & { requests: GatePassRequest[] } {
  const requests: GatePassRequest[] = [];
  const perStage = new Map<string, number>();
  const perAttempt = new Map<string, number>();
  let ordered = 0;
  async function run(
    req: GatePassRequest | ArtifactPassRequest,
  ): ReturnType<GatePassRunner["run"]> {
    if (req.change) requests.push({ ...req });
    const artifact = req.change ?? req.artifact;
    const key = scriptKey(req.stage);
    const own = options.byStage?.[key];
    const n = perStage.get(key) ?? 0;
    perStage.set(key, n + 1);
    const raw = (own ? own[n] : options.script?.[ordered++]) ?? "satisfied";
    if (raw === "broken")
      return {
        ok: false,
        error: { code: "verifier_down", message: "the verifier didn't start" },
      };
    const step = typeof raw === "string" ? { outcome: raw } : raw;
    const spec = (g: string) => options.specs?.[g];
    const base = { runId: req.runId, stage: req.stage, passId: req.passId };
    const attempt = `${key}:${req.stage.iteration ?? 0}:${req.stage.attempt}`;
    const pass = perAttempt.get(attempt) ?? 0;
    perAttempt.set(attempt, pass + 1);
    const facts: { key: string; type: string; payload: unknown }[] = [];
    const fact = (type: string, payload: Record<string, unknown>) =>
      facts.push({
        key: `${req.passId}:${facts.length + 1}`,
        type,
        payload: { ...base, ...payload },
      });
    fact("gate.pass_started", {
      trigger: "submit",
      artifactHash: artifact.hash,
      ...(req.change && { baseSha: req.change.git.baseSha }),
      gates: req.gates,
    });
    const mandatoryGates = req.gates.filter((g) =>
      (spec(g)?.enforcement ?? "hard_mandatory").endsWith("_mandatory"),
    );
    const failing =
      step.outcome === "satisfied" ? undefined : (step.gate ?? mandatoryGates[0] ?? req.gates[0]);
    let stoppedAt: string | undefined;
    let inconclusive: string | undefined;
    let outcome = step.outcome;
    for (const gate of req.gates) {
      if (stoppedAt !== undefined || (options.replayGate && inconclusive !== undefined)) break;
      const definitionDigest = digestOf(spec(gate) ?? { gate });
      const recorded = options.replayGate?.(req.stage, pass, gate, definitionDigest);
      const advisory = "advisoryFail" in step ? step.advisoryFail : undefined;
      const judged = "judge" in step ? step.judge?.[gate] : undefined;
      const measured = recorded?.metrics ?? ("metrics" in step ? step.metrics?.[gate] : undefined);
      const result =
        recorded?.result ??
        (gate === failing
          ? step.outcome === "failed"
            ? "fail"
            : step.outcome
          : gate === advisory
            ? "fail"
            : (judged?.result ?? "pass"));
      fact("gate.result_recorded", {
        gate,
        kind: spec(gate)?.kind ?? "command",
        enforcement: spec(gate)?.enforcement ?? "hard_mandatory",
        result,
        artifactHash: artifact.hash,
        ...(req.change && { baseSha: req.change.git.baseSha }),
        definitionDigest,
        cached: false,
        execution: 1,
        evidence: [],
        ...(measured ? { metrics: measured } : {}),
        ...(recorded?.judge
          ? { judge: recorded.judge }
          : judged
            ? {
                judge: {
                  model: "scripted/judge",
                  ...(judged.confidence === undefined ? {} : { confidence: judged.confidence }),
                },
              }
            : {}),
        ...(result === "fail"
          ? {
              fingerprint:
                recorded?.fingerprint ??
                ("fingerprint" in step ? step.fingerprint : undefined) ??
                `${gate}:${req.stage.attempt}`,
            }
          : {}),
      });
      if (gate === failing && (result === "fail" || result === "error")) stoppedAt = gate;
      if (gate === failing && result === "inconclusive") inconclusive = gate;
      if (recorded && mandatoryGates.includes(gate)) {
        if (result === "fail" || result === "error") stoppedAt = gate;
        if (result === "inconclusive") inconclusive = gate;
        if (result !== "pass") outcome = result === "fail" ? "failed" : result;
      }
    }
    fact("gate.pass_completed", {
      artifactHash: artifact.hash,
      outcome,
      ...((stoppedAt ?? inconclusive) ? { stoppedAt: stoppedAt ?? inconclusive } : {}),
    });
    await options.record?.(req.runId, facts);
    if (outcome !== "failed") return { ok: true, value: { outcome } };
    const head = (req.change?.git.headSha ?? artifact.hash).slice(0, 12);
    const text = options.replayGate
      ? `${stoppedAt ?? failing} failed on ${head} in the replay.`
      : `${failing} failed on ${head}: 1 test failed (test_parse_empty).`;
    const hash = await options.blobs.put(text, "text/markdown");
    return { ok: true, value: { outcome: "failed", feedback: { hash, text } } };
  }
  return { requests, run, runArtifact: run };
}

/** `queued`: a merge joins the merge queue (`status: "queued"`), as GitHub's does with one. */
export type EffectScript = "ok" | "fail" | "retryable" | "queued";

export type ScriptedEffectors = Effector[] & {
  /** Every call, in order (a redelivery included). */
  calls: EffectRequest[];
  /** Distinct effects carried out, by idempotency key. */
  applied: Map<string, EffectResult>;
};

const APPROVAL: Record<string, boolean> = {
  "github.open_pull_request": false,
  "github.comment": false,
  "github.mark_ready": false,
  "github.merge_pull_request": true,
  "github.revert": false,
};

/**
 * The built-in 1b effectors, idempotent by key: a second call returns the first call's result. So
 * they declare `idempotent` (ADR-0018), and their redeliveries don't wait.
 */
export function scriptedEffectors(script: Record<string, EffectScript[]> = {}): ScriptedEffectors {
  const calls: EffectRequest[] = [];
  const applied = new Map<string, EffectResult>();
  const tries = new Map<string, number>();
  /** The pull request each run opened, by run id. */
  const opened = new Map<string, number>();
  let nextPullNumber = 100;
  const list = Object.entries(APPROVAL).map(
    ([name, requiresApproval]): Effector => ({
      name,
      requiresApproval,
      guarantee: "idempotent",
      async apply(req) {
        calls.push(structuredClone(req));
        const earlier = applied.get(req.idempotencyKey);
        if (earlier) return earlier;
        const n = tries.get(req.idempotencyKey) ?? 0;
        tries.set(req.idempotencyKey, n + 1);
        const step = script[name]?.[n] ?? "ok";
        if (step === "fail")
          return {
            ok: false,
            error: { code: "forge_refused", message: `${name} was refused` },
            retryable: false,
          };
        if (step === "retryable")
          return {
            ok: false,
            error: { code: "forge_unavailable", message: "502 from the forge" },
            retryable: true,
          };
        // A ready mark and a merge act on the pull request the run opened; anything else opens
        // a new one.
        const number =
          name === "github.merge_pull_request" || name === "github.mark_ready"
            ? (opened.get(req.runId) ?? nextPullNumber)
            : nextPullNumber;
        if (name !== "github.comment") nextPullNumber++;
        if (name === "github.open_pull_request") opened.set(req.runId, number);
        const url = `https://github.example/${req.workItem.repo ?? "acme/app"}/pull/${number}`;
        const pull = { number, url, headSha: req.change?.git.headSha ?? "" };
        // The merge effector's shape: the pull request, then `merged` with the commit that landed
        // on the base, or `queued` when the base has a merge queue.
        const result: EffectResult = {
          ok: true,
          result:
            name !== "github.merge_pull_request"
              ? pull
              : step === "queued"
                ? { ...pull, status: "queued", queueEntryId: `MQE_${number}` }
                : {
                    ...pull,
                    status: "merged",
                    mergeSha: sha256Hex(`merge:${req.idempotencyKey}`).slice(0, 40),
                  },
          externalUrl: url,
        };
        applied.set(req.idempotencyKey, result);
        return result;
      },
    }),
  );
  return Object.assign(list, { calls, applied });
}

/** One merge of a fanout's branches: merged, a conflict on these paths, or the integrator down. */
export type IntegrateScript = "merged" | { conflict: string[] } | "unavailable" | "refused";

/**
 * A `BranchIntegrator` that merges by script. A merge is a new commit on the branches' base,
 * pushed to the target ref, the same for the same request (`integrationId`).
 */
export function scriptedIntegrator(
  script: IntegrateScript[] = [],
): BranchIntegrator & { requests: IntegrationRequest[] } {
  const requests: IntegrationRequest[] = [];
  return {
    requests,
    async integrate(req) {
      requests.push(structuredClone(req));
      const step = script[requests.length - 1] ?? "merged";
      if (step === "unavailable")
        return {
          ok: false,
          error: { code: "clone_failed", message: "the scratch clone failed", retryable: true },
        };
      if (step === "refused")
        return {
          ok: false,
          error: { code: "push_refused", message: "the git proxy refused the push" },
        };
      if (typeof step === "object")
        return { ok: true, value: { outcome: "conflict", conflictPaths: [...step.conflict] } };
      const git = {
        repo: req.repo,
        ref: req.targetRef,
        baseRef: req.baseRef,
        baseSha: req.baseSha,
        headSha: sha256Hex(`merge:${req.runId}:${req.integrationId}`).slice(0, 40),
      };
      return {
        ok: true,
        value: {
          outcome: "merged",
          change: { name: req.output, type: "git/change", hash: gitChangeHash(git), git },
        },
      };
    },
  };
}

export const SIMULATED = {
  owner: { kind: "user", id: "owner" } as Principal,
  reviewer: { kind: "user", id: "reviewer" } as Principal,
  secondReviewer: { kind: "user", id: "second-reviewer" } as Principal,
  requester: { kind: "user", id: "requester" } as Principal,
  agent: { kind: "bot", id: "factory[bot]" } as Principal,
};

export type { StageInstance };
