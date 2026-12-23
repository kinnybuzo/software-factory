import type {
  HarnessEvent,
  HarnessKind,
  HarnessSession,
  IsolatedLayout,
  SessionSpec,
} from "@agentrail/harness";
import type { Sandbox } from "@agentrail/sandbox";
import type {
  AgentStageHooks,
  AgentStageRequest,
  BlobStore,
  GitSession,
} from "@agentrail/workflow";
import type { Step } from "./errors.ts";
import {
  budgetExceeded,
  failed,
  failedWithEvidence,
  question,
  resumeBundle,
  stopped,
  transcript,
  usage,
} from "./executor-evidence.ts";
import { openGitSession, pushChange, refusedPushes, saveWork } from "./executor-git.ts";
import { buildDriver, configureHarness, relative, startSession } from "./executor-harness.ts";
import type { AttemptTimeout, Progress } from "./executor-lease.ts";
import {
  adopt,
  cleanup,
  dispose,
  forWork,
  interrupt,
  provision,
  setStep,
  startWatching,
  wait,
} from "./executor-lifecycle.ts";
import { collect, finish, readOutput } from "./executor-outputs.ts";
import { createSandbox, loadInputs, plan, run, runSetup } from "./executor-setup.ts";
import { forward, runTurn, turns } from "./executor-turns.ts";
import type { AgentStageDeps } from "./executor-types.ts";
import type { Checkout, Git, SetupDirectories } from "./git.ts";
import type { PlannedOutput } from "./outputs.ts";
import type { SandboxEntry } from "./sandbox-spec.ts";
import { createSecretGuard } from "./secrets.ts";
import type { liveGuidance } from "./session.ts";

type StopReason = "canceled" | "deadline";

export abstract class Attempt {
  readonly deps: AgentStageDeps;
  readonly request: AgentStageRequest;
  readonly hooks: AgentStageHooks;
  readonly clock: () => number;
  readonly startedAt: number;
  readonly guard = createSecretGuard();
  /** Aborted on cancel and on a lost lease: everything stops, nothing more is pushed or stored. */
  readonly halt = new AbortController();
  reason: StopReason | undefined;
  readonly events: HarnessEvent[] = [];
  transcriptBytes = 0;
  transcriptFull = false;
  readonly notes: string[] = [];
  readonly progress: Progress;
  readonly provisioning = new Set<Promise<unknown>>();
  readonly blobs: BlobStore;
  timeout: AttemptTimeout | undefined;
  budgetTimer: ReturnType<typeof setTimeout> | undefined;
  abortListener: (() => void) | undefined;

  // Set as the attempt goes.
  outputs: PlannedOutput[] = [];
  gitSession: GitSession | undefined;
  sandbox: Sandbox | undefined;
  root = "";
  git: Git | undefined;
  checkedOut: Checkout | undefined;
  session: HarnessSession | undefined;
  /** Stops the runner setup command that is running now. */
  setupStop: AbortController | undefined;
  /** True from the first setup command until what setup left is excluded from git. */
  setupPending = false;
  /** Set when setup's files are excluded by directory: what the commit needs to stay exact. */
  setupDirectories: SetupDirectories | undefined;
  configDir = "";
  /**
   * The harness's MCP servers: the lane's (`deps.mcpServers`), or, for a request whose profile
   * was resolved at the coordinator, its archive's (`loadAttemptResources`).
   */
  mcpServers: Readonly<Record<string, string>> | undefined;
  baseUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  summary: string | undefined;
  guiding?: ReturnType<typeof liveGuidance>;
  closePreview?: () => Promise<void>;

  constructor(
    deps: AgentStageDeps,
    request: AgentStageRequest,
    hooks: AgentStageHooks,
    progress?: Progress,
  ) {
    this.deps = deps;
    this.request = request;
    this.hooks = hooks;
    this.clock = deps.clock ?? Date.now;
    this.startedAt = this.clock();
    this.progress = progress ?? { stage: request.stage, step: "validate request" };
    this.progress.usage = () => this.usage();
    this.blobs = {
      get: (hash) => this.wait("blob_store_timeout", "read blob", () => deps.blobs.get(hash)),
      put: (bytes, type) =>
        this.wait("blob_store_timeout", "store blob", () => deps.blobs.put(bytes, type)),
    };
  }

  setStep: typeof setStep = setStep;
  wait: typeof wait = wait;
  interrupt: typeof interrupt = interrupt;
  startWatching: typeof startWatching = startWatching;
  cleanup: typeof cleanup = cleanup;
  dispose: typeof dispose = dispose;
  provision: typeof provision = provision;
  adopt: typeof adopt = adopt;
  forWork: typeof forWork = forWork;

  usage: typeof usage = usage;
  transcript: typeof transcript = transcript;
  resumeBundle: typeof resumeBundle = resumeBundle;
  failed: typeof failed = failed;
  failedWithEvidence: typeof failedWithEvidence = failedWithEvidence;
  stopped: typeof stopped = stopped;
  budgetExceeded: typeof budgetExceeded = budgetExceeded;
  question: typeof question = question;

  run: typeof run = run;
  plan: typeof plan = plan;
  loadInputs: typeof loadInputs = loadInputs;
  createSandbox: typeof createSandbox = createSandbox;
  runSetup: typeof runSetup = runSetup;

  configureHarness: typeof configureHarness = configureHarness;
  relative: typeof relative = relative;
  buildDriver: typeof buildDriver = buildDriver;
  startSession: typeof startSession = startSession;

  forward: typeof forward = forward;
  runTurn: typeof runTurn = runTurn;
  turns: typeof turns = turns;

  openGitSession: typeof openGitSession = openGitSession;
  refusedPushes: typeof refusedPushes = refusedPushes;
  pushChange: typeof pushChange = pushChange;
  saveWork: typeof saveWork = saveWork;

  readOutput: typeof readOutput = readOutput;
  collect: typeof collect = collect;
  finish: typeof finish = finish;

  abstract prepareWorkspace(
    sandbox: Sandbox,
    entry: SandboxEntry,
    session: GitSession,
  ): Promise<Step<Record<string, string>>>;

  abstract sessionSpec(
    baseEnv: Record<string, string>,
    layout: IsolatedLayout,
    kind: HarnessKind,
    modelProxyUrl: string,
  ): Step<SessionSpec>;

  abstract structuredOutputParser(): (
    text: string,
    format: "triage" | "tasks" | "question" | "reply",
  ) => { ok: true; value: unknown } | { ok: false; problem: string };
}
