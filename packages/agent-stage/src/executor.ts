/**
 * `AgentStageExecutor`: one attempt of one agent stage (workflow contract).
 *
 * 1. Check the request (outputs, push ref, harness, provider) before touching anything.
 * 2. Read the inputs and fetch the agent's skills, outside the sandbox.
 * 3. Open a git proxy session, then create the sandbox with egress only to the proxies.
 * 4. Clone through the session URL at the base commit; work on the push ref's branch. Run the
 *    runner's `setup` commands there and exclude what they leave from git.
 * 5. Write the run-owned harness config and skills; start or resume the harness session.
 * 6. Run turns, forwarding events, renewing the lease, watching the budget and the clock.
 * 7. Collect the outputs (follow-up turns for missing or invalid ones), store them, and for a
 *    `git/change` commit, push through the session and confirm the push with the proxy.
 * 8. Always close the session and destroy the sandbox.
 *
 * No credential enters the sandbox: git goes through the session URL, models through the model
 * proxy with a placeholder key. Every env given to the sandbox is checked for credentials.
 */
import type { HarnessKind, IsolatedLayout, SessionSpec } from "@agentrail/harness";
import type { Sandbox } from "@agentrail/sandbox";
import type {
  AgentStageExecutor,
  AgentStageHooks,
  AgentStageOutcome,
  AgentStageRequest,
  GitSession,
} from "@agentrail/workflow";
import { runCommand } from "./commands.ts";
import { fail, messageOf, ok, type Step } from "./errors.ts";
import { Attempt } from "./executor-attempt.ts";
import { branchName, DEFAULT_BOT_IDENTITY } from "./executor-git.ts";
import { minDefined } from "./executor-harness.ts";
import { leasedExecutor, requestProgress } from "./executor-lease.ts";
import type { AgentStageDeps } from "./executor-types.ts";
import { checkout, type Git, gitIn, REPO_DIR, SIGN_OFF_HOOK } from "./git.ts";
import { defaultHarnessModel, harnessModelProvider } from "./harnesses.ts";
import { permissionPolicy } from "./permissions.ts";
import type { SandboxEntry } from "./sandbox-spec.ts";
import { redactDeep } from "./secrets.ts";

export { DEFAULT_BOT_IDENTITY } from "./executor-git.ts";
export { redactPromptStrings } from "./executor-harness.ts";
export { agentAttemptProgress, leasedExecutor } from "./executor-lease.ts";
export type { AgentStageDeps, HarnessFactory, HarnessFactoryContext } from "./executor-types.ts";

const RUN_DIR = "run";

/** The model id the harness takes: the part after the vendor, unless it is a wildcard. */
export function harnessModel(selector: string | undefined): string | undefined {
  if (!selector) return undefined;
  const model = selector.includes("/") ? selector.slice(selector.indexOf("/") + 1) : selector;
  return model.includes("*") ? undefined : model;
}

/** Where a harness's model API lives on the model proxy (packages/model-proxy routes). */
export function modelBaseUrl(harness: HarnessKind, proxyUrl: string, selector?: string): string {
  const base = proxyUrl.replace(/(^|[^/])\/+$/, "$1");
  const provider = harnessModelProvider(harness, selector);
  if (provider === "openai" || provider === "ollama" || provider === "openai-compatible")
    return `${base}/${provider}/v1`;
  // Gemini CLI appends `/v1beta/models/<model>:<action>` itself.
  if (provider === "gemini") return `${base}/gemini`;
  return `${base}/anthropic`;
}

export function createAgentStageExecutor(deps: AgentStageDeps): AgentStageExecutor {
  return leasedExecutor(
    (request, hooks) => runAgentAttempt(deps, request, hooks),
    deps.timeouts?.attemptMarginMs,
  );
}

/** Run inside a leasedExecutor. factory up also owns a lane outside the attempt. */
export async function runAgentAttempt(
  deps: AgentStageDeps,
  request: AgentStageRequest,
  hooks: AgentStageHooks,
): Promise<AgentStageOutcome> {
  const attempt = new ExecutorAttempt(deps, request, hooks, requestProgress.get(request));
  let outcome: AgentStageOutcome;
  let audit: Step<void>;
  try {
    try {
      outcome = await attempt.run();
    } catch (error) {
      outcome = attempt.halt.signal.aborted
        ? await attempt.stopped()
        : attempt.failed({ code: "internal_error", message: messageOf(error), retryable: false });
    }
    const timeout = attempt.timeout;
    if (timeout) {
      outcome = attempt.failed({ code: timeout.code, message: timeout.message, retryable: true });
    }
  } finally {
    audit = await attempt.dispose();
    attempt.setStep("close sandbox network lane");
  }
  if (!audit.ok) {
    const error = { code: audit.error.code, message: attempt.guard.redact(audit.error.message) };
    if (error.code === "push_refused" || outcome.kind !== "failed") {
      outcome = {
        kind: "failed",
        error,
        retryable: audit.error.retryable,
        usage: outcome.usage,
        ...("transcript" in outcome && outcome.transcript
          ? { transcript: outcome.transcript }
          : {}),
      };
    } else {
      attempt.notes.push(error.message);
    }
  }
  return attempt.notes.length ? { ...outcome, notes: attempt.notes } : outcome;
}

// Keep the environment checks and structured parser here for the credential exit matrix.
class ExecutorAttempt extends Attempt {
  async prepareWorkspace(
    sandbox: Sandbox,
    entry: SandboxEntry,
    session: GitSession,
  ): Promise<Step<Record<string, string>>> {
    const { request } = this;
    const pwd = await runCommand(sandbox, ["sh", "-c", "pwd -P"], {
      env: { ...entry.env },
      signal: this.halt.signal,
    });
    const root = pwd.stdout.trim();
    if (pwd.code !== 0 || !root.startsWith("/")) {
      return fail(
        "sandbox_failed",
        `can't find the sandbox workspace: ${pwd.error ?? pwd.stderr.trim()}`,
        true,
      );
    }
    this.root = root;
    const runDir = `${root}/${RUN_DIR}`;
    const home = `${runDir}/home`;
    const env: Record<string, string> = {
      ...entry.env,
      HOME: home,
      TMPDIR: `${runDir}/tmp`,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: `${home}/.gitconfig`,
      GIT_TERMINAL_PROMPT: "0",
    };
    const leaked = this.guard.checkEnv(env);
    if (leaked.length > 0) {
      return fail(
        "secret_in_env",
        `the sandbox env sets ${leaked.join(", ")}; credentials stay outside the box`,
        false,
      );
    }
    const mkdir = await runCommand(
      sandbox,
      ["mkdir", "-p", REPO_DIR, `${RUN_DIR}/home`, `${RUN_DIR}/tmp`, `${RUN_DIR}/hooks`],
      {
        env,
        signal: this.halt.signal,
      },
    );
    if (mkdir.code !== 0)
      return fail(
        "sandbox_failed",
        `can't prepare the workspace: ${mkdir.error ?? mkdir.stderr.trim()}`,
        true,
      );
    const identity = this.deps.botIdentity ?? DEFAULT_BOT_IDENTITY;
    const gitconfig = [
      "[user]",
      `\tname = ${identity.name}`,
      `\temail = ${identity.email}`,
      "[core]",
      // The agent's git runs only the factory's hooks: the DCO sign-off (SIGN_OFF_HOOK).
      `\thooksPath = ${runDir}/hooks`,
      "[safe]",
      "\tdirectory = *",
      "[advice]",
      "\tdetachedHead = false",
      "",
    ].join("\n");
    try {
      await sandbox.files.write(`${RUN_DIR}/home/.gitconfig`, new TextEncoder().encode(gitconfig));
      await sandbox.files.write(
        `${RUN_DIR}/hooks/commit-msg`,
        new TextEncoder().encode(SIGN_OFF_HOOK),
      );
    } catch (error) {
      return fail("sandbox_failed", `can't write the git config: ${messageOf(error)}`, true);
    }
    const hookMode = await runCommand(sandbox, ["chmod", "755", `${RUN_DIR}/hooks/commit-msg`], {
      env,
      signal: this.halt.signal,
    });
    if (hookMode.code !== 0)
      return fail(
        "sandbox_failed",
        `can't install the commit-msg hook: ${hookMode.error ?? hookMode.stderr.trim()}`,
        true,
      );
    const git = gitIn(sandbox, {
      env,
      signal: this.halt.signal,
      redact: (t) => this.guard.redact(t),
    });
    const boundedGit: Git = (args, stdin, options) =>
      this.wait("sandbox_timeout", "run sandbox git command", () => git(args, stdin, options));
    this.git = boundedGit;
    const checked = await checkout(sandbox, boundedGit, {
      remoteUrl: session.remoteUrl,
      baseRef: request.repo.baseRef,
      baseSha: request.repo.baseSha,
      ...(request.pushRef ? { pushRef: request.pushRef } : {}),
      branch: branchName(request),
    });
    if (!checked.ok) return checked;
    // Don't publish files planted by a checkout before the agent ran.
    if (this.outputs.some((o) => o.kind === "attachment" || o.type === "meta/thread_action")) {
      const tracked = await boundedGit(["ls-files", "--", ".factory-out"]);
      if (tracked.code !== 0 || tracked.stdout)
        return fail("invalid_request", "Repository tracks the reserved output directory", false);
    }
    this.checkedOut = checked.value;
    return ok(env);
  }

  sessionSpec(
    baseEnv: Record<string, string>,
    layout: IsolatedLayout,
    kind: HarnessKind,
    modelProxyUrl: string,
  ): Step<SessionSpec> {
    const { request, deps } = this;
    const env = { ...baseEnv, ...layout.env };
    const leaked = this.guard.checkEnv(env);
    if (leaked.length > 0) {
      return fail(
        "secret_in_env",
        `the harness env sets ${leaked.join(", ")}; credentials stay outside the box`,
        false,
      );
    }
    const maxTurns = minDefined(request.limits.maxTurns, request.agent.meta.max_turns);
    const selector = request.model ?? defaultHarnessModel(request.harness);
    const model = harnessModel(selector);
    const limits: NonNullable<SessionSpec["limits"]> = {
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(request.limits.maxCostUsd !== undefined
        ? { maxBudgetUsd: request.limits.maxCostUsd }
        : {}),
      ...(deps.idleTimeoutMs !== undefined ? { idleTimeoutMs: deps.idleTimeoutMs } : {}),
    };
    return ok({
      runId: request.runId,
      stageId: request.stage.id,
      cwd: `${this.root}/${REPO_DIR}`,
      env,
      ...(model ? { model } : {}),
      ...(request.effort === undefined ? {} : { effort: request.effort }),
      modelProxy: { baseUrl: modelBaseUrl(kind, modelProxyUrl, selector) },
      permissions: permissionPolicy(request.agent.meta, request.permissions),
      isolation: request.attachments?.some((file) => "hash" in file)
        ? { ...layout.isolation, inputDir: `${this.root}/inputs` }
        : layout.isolation,
      limits,
      ...(deps.priceTable ? { priceTable: deps.priceTable } : {}),
    });
  }

  structuredOutputParser() {
    const credentialProblem = "contains a credential. Remove the credential and rewrite the file";
    // The text fields from checkTriage, checkQuestion and the SpawnTask schema used by checkTasks.
    // Keys, triage class/risk/profile/duplicateOf, task id/dependsOn/params/labels and question
    // options are protected. The question file has no id field, and SpawnTask has no workflow field.
    const proseFields = {
      triage: ["summary", "question"],
      tasks: ["title", "body"],
      question: ["question"],
      reply: ["message"],
    } as const;
    const jsonRecord = (value: unknown): Record<string, unknown> | undefined =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
    const redactProse = (
      record: Record<string, unknown> | undefined,
      fields: readonly string[],
    ) => {
      if (!record) return;
      for (const field of fields) {
        const text = record[field];
        if (typeof text === "string" && Object.hasOwn(record, field))
          record[field] = this.guard.redact(text);
      }
    };
    const parseStructured = (
      text: string,
      format: keyof typeof proseFields,
    ): { ok: true; value: unknown } | { ok: false; problem: string } => {
      try {
        const value: unknown = JSON.parse(text);
        const record = jsonRecord(value);
        if (format === "tasks") {
          if (Array.isArray(record?.tasks)) {
            for (const task of record.tasks) redactProse(jsonRecord(task), proseFields.tasks);
          }
        } else {
          redactProse(record, proseFields[format]);
        }
        // JSON escapes can hide credentials until decoding. Once prose is clean, any change
        // to keys, other values, or the serialized structure requires a correction.
        let changed = false;
        redactDeep(value, (part) => {
          const redacted = this.guard.redact(part);
          changed ||= redacted !== part;
          return redacted;
        });
        return changed ? { ok: false, problem: credentialProblem } : { ok: true, value };
      } catch (error) {
        if (this.guard.redact(text) !== text) return { ok: false, problem: credentialProblem };
        return { ok: false, problem: `is not valid JSON (${this.guard.redact(messageOf(error))})` };
      }
    };
    return parseStructured;
  }
}
