import { inputAccessWarning } from "@agentrail/harness";
import type { EgressPolicy, Sandbox, SandboxSpec } from "@agentrail/sandbox";
import type { AgentStageOutcome, BlobStore } from "@agentrail/workflow";
import { stageAttachments } from "./attachments.ts";
import { type CommandResult, runCommand } from "./commands.ts";
import { fail, messageOf, ok, type Step } from "./errors.ts";
import type { Attempt } from "./executor-attempt.ts";
import { branchName } from "./executor-git.ts";
import { redactPromptStrings } from "./executor-harness.ts";
import type { HarnessFactory } from "./executor-types.ts";
import { REPO_DIR } from "./git.ts";
import { planOutputs } from "./outputs.ts";
import {
  initialPrompt,
  MAX_INPUT_CHARS,
  type PromptContext,
  type PromptInput,
  resumePrompt,
} from "./prompt.ts";
import { loadAttemptResources } from "./resources.ts";
import {
  type ChosenProvider,
  chooseProvider,
  defaultEgress,
  egressAllowlist,
  modelBindings,
  sandboxSpec,
  sandboxTtl,
} from "./sandbox-spec.ts";
import { liveGuidance, startPreview } from "./session.ts";
import {
  DEFAULT_SETUP_MS,
  excludeSetupFiles,
  SETUP_FAILED,
  SETUP_GRACE_MS,
  SETUP_OUTPUT_LIMIT,
  seconds,
  setupFailure,
  setupStep,
} from "./setup.ts";
import { type FetchedSkill, fetchSkills } from "./skills.ts";

export async function run(this: Attempt): Promise<AgentStageOutcome> {
  const { request, deps } = this;
  if (this.hooks.signal.aborted) return { kind: "canceled", usage: this.usage() };

  // 1. Everything that can be checked without I/O.
  this.setStep("validate request");
  const planned = this.plan();
  if (!planned.ok) return this.failed(planned.error);
  const { factory, provider } = planned.value;

  this.startWatching();

  // 2. Inputs and skills, outside the sandbox.
  this.setStep("load inputs");
  const inputs = await this.loadInputs();
  if (!inputs.ok) return this.failed(inputs.error);
  this.setStep("fetch skills");
  const skills = await fetchSkills(
    request.agent.meta.skills ?? [],
    {
      fetch: (skill) =>
        this.wait("skill_fetch_timeout", "fetch skills", () =>
          deps.skills.fetch(skill, this.halt.signal),
        ),
    },
    this.halt.signal,
  );
  if (this.reason) return this.stopped();
  if (!skills.ok) return this.failed(skills.error);
  // The resolved profile (ADR-0019 §7): its archive checked against the request's hash, its
  // skills beside the agent's, and its MCP servers, before git opens or any sandbox is made.
  let attemptSkills: readonly FetchedSkill[] = skills.value;
  this.mcpServers = deps.mcpServers;
  if (request.resources) {
    this.setStep("load profile resources");
    const resources = await loadAttemptResources(
      request,
      this.blobs,
      skills.value,
      deps.mcpServers,
    );
    if (this.reason) return this.stopped();
    if (!resources.ok) return this.failed(resources.error);
    attemptSkills = resources.value.skills;
    this.mcpServers = resources.value.mcpServers;
  }

  // 3. The git session, then the sandbox with egress only to the proxies.
  const ttlMs = sandboxTtl(request.runner.spec, request.limits.maxMinutes);
  this.setStep("open git session");
  const opened = await this.openGitSession(provider.reach, ttlMs);
  if (this.reason) return this.stopped();
  if (!opened.ok) return this.failed(opened.error);
  const modelProxyUrl = provider.entry.modelProxyUrl ?? deps.modelProxyUrl;
  const allow = egressAllowlist(
    [modelProxyUrl, opened.value.remoteUrl, ...Object.values(this.mcpServers ?? {})],
    request.runner.spec,
  );
  const egress = (deps.egress ?? defaultEgress)({
    allow,
    providerType: provider.type,
    isolation: provider.isolation,
    capabilities: provider.entry.provider.capabilities(),
  });
  if (!egress.ok) return this.failed(egress.error);
  const bindings = modelBindings({
    runId: request.runId,
    modelProxyUrl,
    network: egress.value,
    isolation: provider.isolation,
    capabilities: provider.entry.provider.capabilities(),
    providerType: provider.type,
  });
  if (!bindings.ok) return this.failed(bindings.error);
  this.setStep("create sandbox");
  const created = await this.createSandbox(provider, ttlMs, egress.value, bindings.value);
  if (this.reason) return this.stopped();
  if (!created.ok) return this.failed(created.error);
  const sandbox = created.value;

  // 4. The workspace and the checkout.
  this.setStep("prepare workspace");
  const prepared = await this.wait("sandbox_timeout", "prepare workspace", () =>
    this.prepareWorkspace(sandbox, provider.entry, opened.value),
  );
  if (this.reason) return this.stopped();
  if (!prepared.ok) return this.failed(prepared.error);
  const setup = await this.runSetup(sandbox, prepared.value);
  if (this.reason) return this.stopped();
  if (!setup.ok) return this.failed(setup.error);

  const attachments = request.attachments;
  if (attachments?.length) {
    this.setStep("stage attachments");
    const staged = await this.wait("sandbox_timeout", "stage attachments", () =>
      stageAttachments(attachments, this.blobs, sandbox),
    );
    if (!staged.ok) return this.failed(staged.error);
  }
  const preview = request.runner.spec.preview;
  if (preview) {
    if (!provider.entry.provider.capabilities().exposedPorts) {
      this.notes.push("This sandbox provider can't expose ports, so the run has no preview.");
    } else if (!this.hooks.session?.preview || !this.sandbox) {
      this.notes.push("This worker has no preview listener for its connection mode.");
    } else {
      this.closePreview = startPreview({
        sandbox: this.sandbox,
        preview,
        session: this.hooks.session,
        signal: this.halt.signal,
        cwd: REPO_DIR,
        env: prepared.value,
        note: (message) => this.notes.push(message),
      });
    }
  }

  // 5. The driver, the run-owned harness config and skills, and the session.
  this.setStep("build harness driver");
  const driver = await this.buildDriver(factory, sandbox);
  if (this.reason) return this.stopped();
  if (!driver.ok) return this.failed(driver.error);
  const kind = driver.value.harness;
  if (kind === "codex" && !driver.value.capabilities().approvals.toolAllowlist) {
    const tools = request.agent.meta.tools;
    if (tools?.allow !== undefined)
      this.notes.push("Codex has no per-tool rules. The agent's tools.allow was not enforced.");
    if (tools?.deny?.length)
      this.notes.push("Codex has no per-tool rules. The agent's tools.deny was not enforced.");
  }
  this.setStep("configure harness");
  const configured = await this.wait("sandbox_timeout", "configure harness", () =>
    this.configureHarness(sandbox, kind, attemptSkills),
  );
  if (!configured.ok) return this.failed(configured.error);
  const spec = this.sessionSpec(prepared.value, configured.value, kind, modelProxyUrl);
  if (!spec.ok) return this.failed(spec.error);
  this.setStep("start harness session");
  const started = await this.startSession(driver.value, spec.value);
  if (this.reason) return this.stopped();
  if (!started.ok) return this.failed(started.error);

  // Scrub the source strings before fencing, marking agent-written lines, or cutting a
  // briefing title to length. A registered credential still refuses the turn.
  let knownCredential = false;
  const untrusted = redactPromptStrings(
    {
      workItem: request.workItem,
      ...(request.context && { context: request.context }),
      ...(request.feedback && { feedback: request.feedback }),
      ...(request.answer && { answer: request.answer }),
    },
    (text) => {
      if (this.guard.leaks(text)) knownCredential = true;
      return this.guard.redact(text);
    },
    request.workItem.params,
  );
  const attachmentWarning = inputAccessWarning(kind, spec.value);
  if (attachmentWarning) this.notes.push(attachmentWarning);
  const context: PromptContext = {
    request,
    ...(attachmentWarning && { attachmentWarning }),
    outputs: this.outputs,
    inputs: inputs.value,
    branch: branchName(request),
    start: this.checkedOut?.start ?? request.repo.baseSha,
    ...(this.checkedOut?.continued ? { continued: this.checkedOut.continued } : {}),
  };
  const render = started.value.resumed ? resumePrompt : initialPrompt;
  // A resumed turn omits the original issue and pack. Refuse only a credential this turn
  // would actually send, including one in trusted instructions (checked again in runTurn).
  if (knownCredential && this.guard.leaks(render(context)))
    return this.failed({
      code: "secret_in_prompt",
      message: "the prompt would carry a credential into the sandbox",
      retryable: false,
    });
  if (this.session && this.hooks.session)
    this.guiding = liveGuidance(
      this.hooks.session,
      this.session,
      driver.value.capabilities(),
      // runTurn refuses a message carrying a registered credential.
      (message) => (this.guard.leaks(message) ? message : this.guard.redact(message)),
    );
  const basePrompt = render({
    ...context,
    request: { ...request, ...untrusted },
  });
  const prompt =
    preview && this.closePreview
      ? `${basePrompt}

## Preview
Preview port: ${preview.port}. Bind the application to 127.0.0.1.`
      : basePrompt;

  // 6–7. Turns, outputs, push.
  return this.turns(prompt);
}

export function plan(this: Attempt): Step<{ factory: HarnessFactory; provider: ChosenProvider }> {
  const { request, deps } = this;
  const outputs = planOutputs(request.outputs);
  if (!outputs.ok) return outputs;
  this.outputs = outputs.value;
  const wantsChange = outputs.value.some((o) => o.kind === "change");
  if (wantsChange && request.permissions !== "workspace_write") {
    return fail(
      "invalid_request",
      "a stage that outputs a git/change needs workspace_write",
      false,
    );
  }
  if (wantsChange && !request.pushRef) {
    return fail("invalid_request", "a stage that outputs a git/change needs a pushRef", false);
  }
  if (request.pushRef !== undefined) {
    const prefix = `refs/heads/factory/${request.runId}/`;
    if (!request.pushRef.startsWith(prefix) || request.pushRef.length === prefix.length) {
      return fail("invalid_request", `pushRef ${request.pushRef} is not under ${prefix}`, false);
    }
    if (request.permissions !== "workspace_write") {
      return fail("invalid_request", "a read-only stage can't have a pushRef", false);
    }
  }
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(request.repo.baseSha)) {
    return fail(
      "invalid_request",
      `baseSha ${request.repo.baseSha} is not a full commit id`,
      false,
    );
  }
  const factory = deps.harnesses[request.harness];
  if (!factory) {
    return fail(
      "harness_unknown",
      `no harness driver for ${request.harness} on this worker`,
      false,
    );
  }
  const provider = chooseProvider(
    request.pool.name,
    request.pool.spec,
    request.runner.spec,
    deps.sandboxes,
  );
  if (!provider.ok) return provider;
  const leaked = this.guard.checkEnv(provider.value.entry.env);
  if (leaked.length > 0) {
    return fail(
      "secret_in_env",
      `the ${provider.value.type} sandbox env sets ${leaked.join(", ")}; credentials stay outside the box`,
      false,
    );
  }
  return ok({ factory, provider: provider.value });
}

export async function loadInputs(this: Attempt): Promise<Step<PromptInput[]>> {
  const out: PromptInput[] = [];
  for (const artifact of this.request.inputs) {
    if (artifact.git || artifact.type === "git/change") {
      out.push({ artifact });
      continue;
    }
    let stored: Awaited<ReturnType<BlobStore["get"]>>;
    try {
      stored = await this.blobs.get(artifact.hash);
    } catch (error) {
      return fail(
        "blob_store_failed",
        `can't read input ${artifact.name}: ${messageOf(error)}`,
        true,
      );
    }
    if (!stored)
      return fail(
        "input_missing",
        `input ${artifact.name} (${artifact.hash}) is not stored`,
        false,
      );
    const media = stored.mediaType.toLowerCase();
    if (media.startsWith("text/") || media.includes("json") || media.includes("markdown")) {
      const text = new TextDecoder().decode(stored.content);
      out.push(
        text.length > MAX_INPUT_CHARS
          ? { artifact, text: text.slice(0, MAX_INPUT_CHARS), truncated: true }
          : { artifact, text },
      );
    } else {
      out.push({ artifact });
    }
  }
  return ok(out);
}

export async function createSandbox(
  this: Attempt,
  provider: ChosenProvider,
  ttlMs: number,
  network: EgressPolicy | undefined,
  secretBindings?: SandboxSpec["secretBindings"],
): Promise<Step<Sandbox>> {
  const { request } = this;
  const entry = provider.entry;
  const spec = sandboxSpec({
    providerType: provider.type,
    runner: request.runner.spec,
    ttlMs,
    network,
    ...(secretBindings ? { secretBindings } : {}),
    labels: {
      "io.agentrail.run": request.runId,
      "io.agentrail.stage": request.stage.id,
      "io.agentrail.attempt": String(request.stage.attempt),
    },
  });
  const caps = entry.provider.capabilities();
  if (provider.type === "local") {
    delete spec.image;
    delete spec.resources;
  }
  const preview = request.runner.spec.preview;
  if (preview && this.hooks.session?.preview && caps.exposedPorts) spec.ports = [preview.port];
  try {
    const box = await this.wait("sandbox_timeout", "create sandbox", () =>
      this.provision(
        () => entry.provider.create(spec),
        (created) => created.destroy(),
      ),
    );
    this.sandbox = box;
    return ok(this.forWork(box));
  } catch (error) {
    const code = (error as { code?: string })?.code;
    const config = code === "invalid" || code === "unsupported";
    return fail(
      config ? "sandbox_unsupported" : "sandbox_failed",
      `can't create the sandbox: ${messageOf(error)}`,
      !config,
    );
  }
}

/**
 * The runner's `setup` commands, in order, in the checkout: the sandbox has no network to
 * install dependencies with, so this is what lets the agent run the repository's tests before
 * it pushes. Each runs with `/bin/sh -c` in the environment the harness is started from (the
 * sandbox's, with the throwaway HOME), and nothing of the harness exists yet.
 *
 * Two limits apply to a command. The sandbox stops it at `setupMs`, which leaves its output
 * to report. If the sandbox does not (a stream that never closes), `wait` ends the attempt a
 * little later, naming the command.
 */
export async function runSetup(
  this: Attempt,
  sandbox: Sandbox,
  env: Readonly<Record<string, string>>,
): Promise<Step<void>> {
  const commands = this.request.runner.spec.setup ?? [];
  if (commands.length === 0) return ok(undefined);
  const runner = this.request.runner.name;
  const total = commands.length;
  const limitMs = Math.min(
    Math.max(1, this.deps.timeouts?.setupMs ?? DEFAULT_SETUP_MS),
    2_147_483_647,
  );
  const started = this.clock();
  const took = () => seconds(this.clock() - started);
  const commandCount = `${total} command${total === 1 ? "" : "s"}`;
  this.setupPending = true;
  for (const [index, command] of commands.entries()) {
    if (this.reason) return ok(undefined);
    const step = setupStep(index, total);
    this.setStep(step);
    // The wall-clock limit and a cancel end the command, not only the attempt.
    const stop = new AbortController();
    this.setupStop = stop;
    let result: CommandResult;
    try {
      result = await this.wait(
        SETUP_FAILED,
        step,
        () =>
          runCommand(sandbox, ["/bin/sh", "-c", command], {
            cwd: REPO_DIR,
            env,
            signal: AbortSignal.any([this.halt.signal, stop.signal]),
            timeoutMs: limitMs,
            outputLimit: SETUP_OUTPUT_LIMIT,
            keep: "tail",
          }),
        limitMs + Math.min(limitMs, SETUP_GRACE_MS),
      );
    } finally {
      this.setupStop = undefined;
    }
    if (this.reason) return ok(undefined);
    const error = setupFailure({
      runner,
      index,
      total,
      result,
      timeoutMs: limitMs,
      redact: (text) => this.guard.redact(text),
    });
    if (error) {
      this.notes.push(`Runner setup stopped at command ${index + 1} of ${total} after ${took()}.`);
      return { ok: false, error };
    }
  }
  this.setStep("exclude runner setup files");
  const git = this.git;
  if (!git) return fail("internal_error", "no checkout", false);
  const excluded = await excludeSetupFiles(sandbox, git, {
    runner,
    start: this.checkedOut?.start ?? this.request.repo.baseSha,
  });
  if (this.reason) return ok(undefined);
  if (!excluded.ok) {
    this.notes.push(`Runner setup ran ${commandCount} in ${took()}, then failed its checks.`);
    return excluded;
  }
  this.setupPending = false;
  this.setupDirectories = excluded.value.directories;
  const count = excluded.value.excluded;
  const left =
    count > 0
      ? ` It left ${count} untracked path${count === 1 ? "" : "s"}, excluded from the change.`
      : "";
  this.notes.push(`Runner setup ran ${commandCount} in ${took()}.${left}`);
  return ok(undefined);
}
