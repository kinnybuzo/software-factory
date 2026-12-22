/**
 * Harness factories over the exec drivers (packages/harness), and the check that a session a
 * later attempt resumes can move to that attempt's sandbox.
 */
import {
  claudeCodeProtocol,
  codexProtocol,
  createAcpDriver,
  createExecDriver,
  createGeminiDriver,
  type ExecDriverOptions,
  type ExecProtocol,
  type HarnessDriver,
  harnessError,
  opencodeProtocol,
  piProtocol,
  sandboxProcessRunner,
} from "@agentrail/harness";
import type { HarnessFactory } from "./executor.ts";

/**
 * Whether a later attempt can resume this driver's sessions (P2-R1b L15). Every attempt runs in a
 * new sandbox, and in Phase 2 on whichever worker claims it, so a session resumes only when it
 * travels with its native state files or lives server-side. OpenCode 1.2+ keeps its sessions in
 * a local SQLite database the resume bundle doesn't carry, so its capabilities say `none`.
 */
export function resumesAcrossSandboxes(driver: HarnessDriver): boolean {
  const { sessions } = driver.capabilities();
  return sessions.supportsResume && sessions.resumeAcrossSandboxes !== "none";
}

/**
 * The driver, unless its sessions can't resume in another sandbox: then one whose `resume` answers
 * `resume_mismatch`, so the agent stage starts a fresh session with the whole prompt (which
 * carries the answer or the feedback) instead of resuming a session that isn't there.
 */
export function acrossSandboxes(driver: HarnessDriver): HarnessDriver {
  if (resumesAcrossSandboxes(driver)) return driver;
  return {
    id: driver.id,
    harness: driver.harness,
    capabilities: () => driver.capabilities(),
    start: (spec) => driver.start(spec),
    resume: async () => ({
      ok: false,
      error: harnessError(
        "resume_mismatch",
        `${driver.harness} sessions can't be resumed in another sandbox; starting a new session`,
      ),
    }),
  };
}

/** A harness factory whose drivers resume only across sandboxes they can (`acrossSandboxes`). */
export function resumableHarness(factory: HarnessFactory): HarnessFactory {
  return async (context) => {
    const built = await factory(context);
    return built.ok ? { ok: true, value: acrossSandboxes(built.value) } : built;
  };
}

/** Factory defaults used both for the harness command and the run's model grant. */
export function defaultHarnessModel(harness: string): string | undefined {
  if (harness === "claude-code" || harness === "opencode" || harness === "pi")
    return "anthropic/claude-sonnet-5-5";
  if (harness === "codex") return "openai/gpt-6.2";
  return undefined;
}

/**
 * OpenCode and Pi choose a provider per selector. Codex defaults to OpenAI and also accepts
 * OpenAI-compatible local providers (`ollama`, `openai-compatible`). Claude Code and Gemini CLI
 * have fixed routes. Gemini CLI carries no default model here: the vendor's own default is
 * whatever the installed CLI ships with, and naming one would pin a model this repository cannot
 * check.
 */
export function harnessModelProvider(
  harness: string,
  selector?: string,
): "anthropic" | "openai" | "gemini" | "ollama" | "openai-compatible" | undefined {
  if (harness === "gemini") return "gemini";
  if (harness === "codex") {
    const vendor = selector?.includes("/") ? selector.split("/")[0] : undefined;
    if (vendor === "ollama" || vendor === "openai-compatible") return vendor;
    return "openai";
  }
  const selectable = harness === "opencode" || harness === "pi";
  const model = selectable && selector?.includes("/") ? selector : defaultHarnessModel(harness);
  const vendor = model?.split("/")[0];
  return vendor === "anthropic" ||
    vendor === "openai" ||
    vendor === "ollama" ||
    vendor === "openai-compatible"
    ? vendor
    : undefined;
}

/** agentgateway multiplexes all granted targets through one streamable HTTP endpoint. */
export function gatewayMcpServers(authority: string): Readonly<Record<string, string>> {
  return { gateway: `http://${authority}/mcp` };
}

export type ExecHarnessOptions = Pick<
  ExecDriverOptions,
  "command" | "extraEnv" | "timing" | "clock"
>;

/** A factory that runs `protocol`'s CLI in the attempt's sandbox. */
export function execHarness(
  protocol: ExecProtocol,
  options: ExecHarnessOptions = {},
): HarnessFactory {
  return async ({ sandbox, root }) => ({
    ok: true,
    value: acrossSandboxes(
      createExecDriver({
        protocol,
        runner: sandboxProcessRunner(sandbox, { root }),
        ...options,
      }),
    ),
  });
}

/** Claude Code, Codex, OpenCode and Pi through their exec drivers, by harness name. */
export function defaultHarnesses(acpCommand = "acp"): Record<string, HarnessFactory> {
  return {
    "claude-code": execHarness(claudeCodeProtocol()),
    codex: execHarness(codexProtocol()),
    opencode: execHarness(opencodeProtocol()),
    pi: execHarness(piProtocol()),
    gemini: resumableHarness(async ({ sandbox, root }) => ({
      ok: true,
      value: createGeminiDriver({ runner: sandboxProcessRunner(sandbox, { root }) }),
    })),
    acp: resumableHarness(async ({ sandbox, root }) => ({
      ok: true,
      value: createAcpDriver({
        runner: sandboxProcessRunner(sandbox, { root }),
        command: { path: acpCommand },
      }),
    })),
  };
}
