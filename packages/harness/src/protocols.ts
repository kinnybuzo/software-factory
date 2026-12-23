/**
 * What an exec driver needs to know about one harness: how to build its
 * command line and env for a turn, how to read its output, and what it can do.
 *
 * Flags come from the Claude Code CLI reference and headless docs, and the
 * Codex non-interactive docs and CLI reference. None of them has been checked
 * against a live run yet (Phase 0 makes none); ADR-0001 lists the live checks.
 */

import type { ReasoningEffort } from "@agentrail/contracts";
import type { HarnessCapabilities } from "./capabilities.ts";
import { MODEL_PROXY_PLACEHOLDER_KEY, type SessionSpec } from "./driver.ts";
import type { HarnessKind } from "./events.ts";
import { createClaudeStreamJsonMapper } from "./mappers/claude.ts";
import { createCodexExecJsonMapper } from "./mappers/codex.ts";
import { createOpenCodeJsonMapper } from "./mappers/opencode.ts";
import { createPiJsonMapper } from "./mappers/pi.ts";
import { type PermissionPolicy, ruleMatches } from "./permission.ts";
import type { ProcessRunner, SpawnResult, SpawnSpec } from "./process.ts";
import type { ProtocolMapper } from "./turn.ts";

export interface InvocationInput {
  readonly spec: SessionSpec;
  readonly prompt: string;
  /** The native session to continue, if any. */
  readonly resumeSessionId?: string;
}

export interface Invocation {
  /** Arguments after the executable. */
  readonly args: readonly string[];
  /** Env vars added on top of `spec.env`. Never a real credential. */
  readonly env: Readonly<Record<string, string>>;
  /** The prompt goes on stdin, so a prompt starting with `-` can't be read as a flag. */
  readonly stdin: string;
}

export interface ExecProtocol {
  readonly harness: HarnessKind;
  readonly driverId: string;
  /** Executable name inside the sandbox. */
  readonly binary: string;
  /** Requires an absolute run-owned home and gives its isolation env precedence over extras. */
  readonly requiresIsolatedHome?: boolean;
  readonly capabilities: HarnessCapabilities;
  readonly efforts?: readonly ReasoningEffort[];
  spawn?(runner: ProcessRunner, spawn: SpawnSpec, input: InvocationInput): Promise<SpawnResult>;
  invocation(input: InvocationInput): Invocation;
  createMapper(spec: SessionSpec): ProtocolMapper;
  /** Files holding the native session, relative to the config dir. */
  stateFiles(sessionId: string, spec: SessionSpec): readonly string[];
}

export interface ClaudeCodeProtocolOptions {
  /** Pass `--include-partial-messages` for token deltas. Default true. */
  readonly partialMessages?: boolean;
}

export const CLAUDE_CODE_EXEC_CAPABILITIES: HarnessCapabilities = {
  harness: "claude-code",
  driver: "claude-code-exec",
  transport: "exec-jsonl",
  verified: "recorded",
  turns: {
    supportsInterrupt: true,
    interruptMechanism: "signal",
    supportsSteering: false,
    supportsQueuedTurns: false,
    processPerTurn: true,
    terminalStatusQuality: "strong",
  },
  sessions: {
    supportsResume: true,
    exposesNativeSessionId: true,
    resumeAcrossSandboxes: "native-state-files",
    supportsFork: true,
  },
  streaming: { assistantText: "delta", reasoning: "delta", toolOutput: "final" },
  tools: {
    emitsToolStarted: true,
    emitsToolCompleted: true,
    exposesToolCallIds: true,
    supportsMcp: true,
    fileChanges: "derived",
    commandExitCodes: "none",
  },
  approvals: {
    enforcement: "native",
    liveCallback: false,
    reportsDenials: true,
    toolAllowlist: true,
  },
  usage: { tokens: "per-turn", costUsd: "reported", cacheTokens: true, reasoningTokens: true },
  planning: { emitsPlan: true, questions: "mcp-tool" },
};

export function claudeCodeProtocol(options: ClaudeCodeProtocolOptions = {}): ExecProtocol {
  const partial = options.partialMessages ?? true;
  return {
    harness: "claude-code",
    driverId: "claude-code-exec",
    binary: "claude",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    capabilities: partial
      ? CLAUDE_CODE_EXEC_CAPABILITIES
      : {
          ...CLAUDE_CODE_EXEC_CAPABILITIES,
          streaming: { assistantText: "message", reasoning: "message", toolOutput: "final" },
        },
    invocation({ spec, prompt, resumeSessionId }) {
      const args: string[] = ["-p", "--output-format", "stream-json", "--verbose"];
      if (partial) args.push("--include-partial-messages");
      if (spec.model) args.push("--model", spec.model);
      if (spec.effort) args.push("--effort", spec.effort);
      const policy = spec.permissions;
      if (policy.mode === "allowlist") {
        // dontAsk: anything that would prompt is denied. Never blocks.
        args.push("--permission-mode", "dontAsk");
        if (policy.allowTools.length > 0) args.push("--allowedTools", ...policy.allowTools);
      } else {
        args.push("--permission-mode", "bypassPermissions");
      }
      if (policy.denyTools.length > 0) args.push("--disallowedTools", ...policy.denyTools);
      if (spec.limits?.maxTurns !== undefined)
        args.push("--max-turns", String(spec.limits.maxTurns));
      if (spec.limits?.maxBudgetUsd !== undefined) {
        args.push("--max-budget-usd", String(spec.limits.maxBudgetUsd));
      }
      const iso = spec.isolation;
      if (iso?.mcpConfigPath) args.push("--strict-mcp-config", "--mcp-config", iso.mcpConfigPath);
      if (iso?.configDir) args.push("--setting-sources", "user");
      if (iso?.inputDir) args.push("--add-dir", iso.inputDir);
      for (const dir of iso?.pluginDirs ?? []) args.push("--plugin-dir", dir);
      if (resumeSessionId) args.push("--resume", resumeSessionId);

      const env: Record<string, string> = {
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      };
      if (iso?.configDir) env.CLAUDE_CONFIG_DIR = iso.configDir;
      if (spec.modelProxy) {
        env.ANTHROPIC_BASE_URL = spec.modelProxy.baseUrl;
        env.ANTHROPIC_API_KEY = MODEL_PROXY_PLACEHOLDER_KEY;
      }
      return { args, env, stdin: prompt };
    },
    createMapper(spec) {
      return createClaudeStreamJsonMapper(spec.askTool ? { askTool: spec.askTool } : {});
    },
    stateFiles(sessionId, spec) {
      // Claude Code keeps each session as projects/<cwd with non-alphanumerics as "-">/<id>.jsonl.
      return [`projects/${spec.cwd.replace(/[^A-Za-z0-9]/g, "-")}/${sessionId}.jsonl`];
    },
  };
}

export const CODEX_EXEC_CAPABILITIES: HarnessCapabilities = {
  harness: "codex",
  driver: "codex-exec",
  transport: "exec-jsonl",
  verified: "docs",
  turns: {
    supportsInterrupt: true,
    interruptMechanism: "signal",
    supportsSteering: false,
    supportsQueuedTurns: false,
    processPerTurn: true,
    terminalStatusQuality: "strong",
  },
  sessions: {
    supportsResume: true,
    exposesNativeSessionId: true,
    resumeAcrossSandboxes: "native-state-files",
    supportsFork: false,
  },
  streaming: { assistantText: "message", reasoning: "message", toolOutput: "final" },
  tools: {
    emitsToolStarted: true,
    emitsToolCompleted: true,
    exposesToolCallIds: true,
    supportsMcp: true,
    fileChanges: "native",
    commandExitCodes: "native",
  },
  approvals: {
    enforcement: "native",
    liveCallback: false,
    reportsDenials: true,
    toolAllowlist: false,
  },
  usage: { tokens: "per-turn", costUsd: "estimated", cacheTokens: true, reasoningTokens: true },
  planning: { emitsPlan: true, questions: "mcp-tool" },
};

export function codexProtocol(): ExecProtocol {
  return {
    harness: "codex",
    driverId: "codex-exec",
    binary: "codex",
    efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
    capabilities: CODEX_EXEC_CAPABILITIES,
    invocation({ spec, prompt, resumeSessionId }) {
      const args: string[] = ["exec", "--json", "--skip-git-repo-check"];
      if (spec.model) args.push("--model", spec.model);
      if (spec.effort) args.push("-c", `model_reasoning_effort=${JSON.stringify(spec.effort)}`);
      // Codex has no tool allowlist. allowlist mode keeps its own sandbox on;
      // sandbox-boundary hands the boundary to our sandbox. Approvals never prompt.
      args.push(
        "--sandbox",
        spec.permissions.mode === "allowlist" ? "workspace-write" : "danger-full-access",
      );
      args.push("-c", 'approval_policy="never"');
      if (spec.modelProxy) {
        args.push(
          "-c",
          'model_provider="factory"',
          "-c",
          'model_providers.factory.name="factory"',
          "-c",
          `model_providers.factory.base_url=${JSON.stringify(spec.modelProxy.baseUrl)}`,
          "-c",
          'model_providers.factory.env_key="OPENAI_API_KEY"',
          "-c",
          'model_providers.factory.wire_api="responses"',
        );
      }
      if (resumeSessionId) args.push("resume", resumeSessionId);
      args.push("-");
      const env: Record<string, string> = {};
      if (spec.isolation?.configDir) env.CODEX_HOME = spec.isolation.configDir;
      if (spec.modelProxy) env.OPENAI_API_KEY = MODEL_PROXY_PLACEHOLDER_KEY;
      return { args, env, stdin: prompt };
    },
    createMapper(spec) {
      return createCodexExecJsonMapper(spec.askTool ? { askTool: spec.askTool } : {});
    },
    stateFiles(sessionId) {
      // Codex writes sessions/YYYY/MM/DD/rollout-<timestamp>-<id>.jsonl; the date is not known here.
      return [`sessions/**/rollout-*-${sessionId}.jsonl`];
    },
  };
}

export interface OpenCodeProtocolOptions {
  /** Pass `--thinking` to include reasoning parts in the JSON stream. Default false. */
  readonly thinking?: boolean;
}

export const OPENCODE_EXEC_CAPABILITIES: HarnessCapabilities = {
  harness: "opencode",
  driver: "opencode-exec",
  transport: "exec-jsonl",
  verified: "docs",
  turns: {
    supportsInterrupt: true,
    interruptMechanism: "signal",
    supportsSteering: false,
    supportsQueuedTurns: false,
    processPerTurn: true,
    terminalStatusQuality: "strong",
  },
  sessions: {
    supportsResume: true,
    exposesNativeSessionId: true,
    resumeAcrossSandboxes: "none",
    supportsFork: true,
  },
  streaming: { assistantText: "message", reasoning: "message", toolOutput: "final" },
  tools: {
    emitsToolStarted: true,
    emitsToolCompleted: true,
    exposesToolCallIds: true,
    supportsMcp: true,
    fileChanges: "derived",
    commandExitCodes: "native",
  },
  approvals: {
    enforcement: "native",
    liveCallback: false,
    reportsDenials: true,
    toolAllowlist: true,
  },
  usage: { tokens: "per-step", costUsd: "reported", cacheTokens: true, reasoningTokens: true },
  planning: { emitsPlan: true, questions: "mcp-tool" },
};

export function opencodeProtocol(options: OpenCodeProtocolOptions = {}): ExecProtocol {
  const thinking = options.thinking ?? false;
  return {
    harness: "opencode",
    driverId: "opencode-exec",
    binary: "opencode",
    capabilities: OPENCODE_EXEC_CAPABILITIES,
    invocation({ spec, prompt, resumeSessionId }) {
      const args: string[] = ["run", "--format", "json"];
      if (thinking) args.push("--thinking");
      const openAiProxy = isOpenAiProxy(spec);
      const providerKey = openAiProxy ? "openai" : "anthropic";
      let catalogModelId: string | undefined;
      if (spec.model) {
        // With a proxy, Agent Stage passes the raw upstream model ID, which may itself contain
        // "/" or start with "openai/" (e.g. "Qwen/Qwen2.5-Coder-32B", "openai/gpt-oss-20b"), so
        // local routes always qualify it. Other callers on the hosted routes may already pass a
        // provider-qualified model; keep it as is when it names the proxy's provider.
        const model = !spec.modelProxy
          ? spec.model.includes("/")
            ? spec.model
            : `${providerKey}/${spec.model}`
          : isLocalOpenAiProxy(spec) || !spec.model.startsWith(`${providerKey}/`)
            ? `${providerKey}/${spec.model}`
            : spec.model;
        args.push("--model", model);
        catalogModelId = spec.model;
      }
      if (resumeSessionId) args.push("--session", resumeSessionId);

      const inlineConfig: Record<string, unknown> = {
        autoupdate: false,
        share: "disabled",
        permission: opencodePermissionConfig(spec.permissions, spec.isolation?.inputDir),
      };
      // OpenCode appends /messages. The shared Anthropic proxy base omits /v1 for Claude Code.
      let baseURL = spec.modelProxy?.baseUrl;
      const proxy = baseURL && !openAiProxy ? URL.parse(baseURL) : null;
      if (proxy && /\/anthropic\/?$/.test(proxy.pathname)) {
        proxy.pathname = proxy.pathname.replace(/\/?$/, "/v1");
        baseURL = proxy.href;
      }
      if (baseURL) {
        const providerConfig: Record<string, unknown> = {
          options: { baseURL },
        };
        if (isLocalOpenAiProxy(spec) && catalogModelId) {
          providerConfig.models = { [catalogModelId]: { name: catalogModelId } };
        }
        inlineConfig.provider = { [providerKey]: providerConfig };
      }

      const env: Record<string, string> = {
        OPENCODE_DISABLE_AUTOUPDATE: "true",
        OPENCODE_DISABLE_PROJECT_CONFIG: "true",
        OPENCODE_DISABLE_CLAUDE_CODE: "true",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
        OPENCODE_CONFIG_CONTENT: JSON.stringify(inlineConfig),
      };
      if (spec.isolation?.configDir) {
        env.OPENCODE_CONFIG_DIR = spec.isolation.configDir;
        env.XDG_DATA_HOME = `${spec.isolation.configDir.replace(/(^|[^/])\/+$/, "$1")}/data`;
      }
      if (baseURL) {
        if (openAiProxy) {
          env.OPENAI_BASE_URL = baseURL;
          env.OPENAI_API_KEY = MODEL_PROXY_PLACEHOLDER_KEY;
        } else {
          env.ANTHROPIC_BASE_URL = baseURL;
          env.ANTHROPIC_API_KEY = MODEL_PROXY_PLACEHOLDER_KEY;
        }
      }
      return { args, env, stdin: prompt };
    },
    createMapper(spec) {
      return createOpenCodeJsonMapper(spec.askTool ? { askTool: spec.askTool } : {});
    },
    stateFiles() {
      // Portability of the SQLite session store requires a live check.
      return [];
    },
  };
}

export interface PiProtocolOptions {
  /** Extra thinking level flag (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`). */
  readonly thinking?: string;
}

export const PI_EXEC_CAPABILITIES: HarnessCapabilities = {
  harness: "pi",
  driver: "pi-exec",
  transport: "exec-jsonl",
  verified: "docs",
  turns: {
    supportsInterrupt: true,
    interruptMechanism: "signal",
    supportsSteering: false,
    supportsQueuedTurns: false,
    processPerTurn: true,
    terminalStatusQuality: "strong",
  },
  sessions: {
    supportsResume: true,
    exposesNativeSessionId: true,
    resumeAcrossSandboxes: "native-state-files",
    supportsFork: true,
  },
  streaming: { assistantText: "delta", reasoning: "delta", toolOutput: "final" },
  tools: {
    emitsToolStarted: true,
    emitsToolCompleted: true,
    exposesToolCallIds: true,
    supportsMcp: false,
    fileChanges: "derived",
    commandExitCodes: "native",
  },
  approvals: {
    enforcement: "whole-tool",
    liveCallback: false,
    reportsDenials: false,
    toolAllowlist: true,
  },
  usage: { tokens: "per-step", costUsd: "reported", cacheTokens: true, reasoningTokens: false },
  planning: { emitsPlan: false, questions: "none" },
};

export function piProtocol(options: PiProtocolOptions = {}): ExecProtocol {
  return {
    harness: "pi",
    driverId: "pi-exec",
    binary: "pi",
    capabilities: PI_EXEC_CAPABILITIES,
    invocation({ spec, prompt, resumeSessionId }) {
      const args: string[] = ["--mode", "json", "-p", "--no-extensions", "--no-skills"];
      const openAiProxy = isOpenAiProxy(spec);
      // Always pin the provider to the proxy route so bare and namespaced model IDs route through it.
      if (spec.modelProxy && spec.model)
        args.push("--provider", openAiProxy ? "openai" : "anthropic");
      if (spec.model) args.push("--model", spec.model);
      if (options.thinking) args.push("--thinking", options.thinking);
      const toolArgs = piToolArgs(spec.permissions);
      if (toolArgs) args.push(...toolArgs);
      const iso = spec.isolation;
      if (iso?.configDir) {
        args.push("--session-dir", `${iso.configDir.replace(/(^|[^/])\/+$/, "$1")}/sessions`);
      }
      for (const dir of iso?.pluginDirs ?? []) args.push("--skill", dir);
      if (resumeSessionId) args.push("--session", resumeSessionId);

      const env: Record<string, string> = {
        PI_SKIP_VERSION_CHECK: "1",
        PI_OFFLINE: "1",
      };
      if (iso?.configDir) env.PI_CODING_AGENT_DIR = iso.configDir;
      if (spec.modelProxy) {
        if (openAiProxy) {
          env.OPENAI_BASE_URL = spec.modelProxy.baseUrl;
          env.OPENAI_API_KEY = MODEL_PROXY_PLACEHOLDER_KEY;
        } else {
          env.ANTHROPIC_BASE_URL = spec.modelProxy.baseUrl;
          env.ANTHROPIC_API_KEY = MODEL_PROXY_PLACEHOLDER_KEY;
        }
      }
      return { args, env, stdin: prompt };
    },
    createMapper(spec) {
      return createPiJsonMapper(spec.askTool ? { askTool: spec.askTool } : {});
    },
    stateFiles(sessionId) {
      // Pi writes JSONL sessions to <sessionDir>/--<encoded-cwd>--/<timestamp>_<id>.jsonl.
      return [`sessions/**/*_${sessionId}.jsonl`];
    },
  };
}

function isLocalOpenAiProxy(spec: SessionSpec): boolean {
  return (
    spec.modelProxy !== undefined &&
    /\/(?:ollama|openai-compatible)(?:\/v1)?\/?$/i.test(spec.modelProxy.baseUrl)
  );
}

function isOpenAiProxy(spec: SessionSpec): boolean {
  if (
    spec.modelProxy &&
    /\/(?:openai|ollama|openai-compatible)(?:\/v1)?\/?$/i.test(spec.modelProxy.baseUrl)
  )
    return true;
  return (
    spec.model?.startsWith("openai/") === true ||
    spec.model?.startsWith("ollama/") === true ||
    spec.model?.startsWith("openai-compatible/") === true
  );
}

function parseToolRule(rule: string): { readonly tool: string; readonly pattern?: string } {
  const open = rule.indexOf("(");
  if (open !== -1 && rule.endsWith(")")) {
    return { tool: rule.slice(0, open).trim(), pattern: rule.slice(open + 1, -1) };
  }
  return { tool: rule.trim() };
}

function normalizeOpenCodeTool(name: string): string {
  switch (name.toLowerCase()) {
    case "write":
    case "edit":
    case "multiedit":
    case "patch":
    case "apply_patch":
      return "edit";
    case "ls":
      return "list";
    default:
      return name.toLowerCase();
  }
}

/**
 * Translates a `PermissionPolicy` into OpenCode's `permission` config object.
 * Never sets `"ask"`, so headless runs cannot block on an interactive prompt.
 */
function opencodePermissionConfig(
  policy: PermissionPolicy,
  inputDir?: string,
): Record<string, "allow" | "deny" | Record<string, "allow" | "deny">> {
  const config: Record<string, "allow" | "deny" | Record<string, "allow" | "deny">> = {
    "*": policy.mode === "allowlist" ? "deny" : "allow",
  };

  const applyRule = (raw: string, decision: "allow" | "deny"): void => {
    const parsed = parseToolRule(raw);
    if (!parsed.tool) return;
    const key = normalizeOpenCodeTool(parsed.tool);
    if (parsed.pattern === undefined) {
      config[key] = decision;
      return;
    }
    const existing = config[key];
    const table: Record<string, "allow" | "deny"> =
      typeof existing === "object" && existing !== null
        ? { ...existing }
        : { "*": existing ?? (policy.mode === "allowlist" ? "deny" : "allow") };
    table[parsed.pattern] = decision;
    config[key] = table;
  };

  if (policy.mode === "allowlist") {
    for (const rule of policy.allowTools) applyRule(rule, "allow");
    // Staged files are siblings of the checkout. Tool rules (including
    // explicit denials below) still govern operations on this directory.
    if (
      inputDir &&
      !config.external_directory &&
      !/[*?]/.test(inputDir) &&
      !policy.denyTools.some(
        (rule) => normalizeOpenCodeTool(parseToolRule(rule).tool) === "external_directory",
      )
    )
      config.external_directory = { "*": "deny", [`${inputDir}/**`]: "allow" };
  }
  for (const rule of policy.denyTools) applyRule(rule, "deny");
  return config;
}

/** Can this driver address the staged sibling directory under this profile?
 * This never grants access. An external ACP agent controls its own filesystem. */
export function inputAccessWarning(harness: HarnessKind, spec: SessionSpec): string | undefined {
  const dir = spec.isolation?.inputDir;
  if (!dir) return;
  switch (harness) {
    case "claude-code":
    case "codex":
      return;
    case "gemini":
      if (!dir.includes(",")) return;
      break;
    case "pi": {
      const tools = piToolArgs(spec.permissions);
      if (!tools || tools[1]?.split(",").includes("read")) return;
      break;
    }
    case "opencode": {
      const policy = opencodePermissionConfig(spec.permissions, dir);
      const external = policy.external_directory ?? policy["*"];
      if (
        external === "allow" ||
        (typeof external === "object" && external[`${dir}/**`] === "allow" && !/[*?]/.test(dir))
      )
        return;
      break;
    }
  }
  return `${harness} may not have access to staged attachments. Report any unreadable files instead of inferring their contents.`;
}

const PI_DEFAULT_TOOLS = ["read", "bash", "edit", "write"] as const;
const PI_BUILTIN_MAP: Readonly<Record<string, string>> = {
  read: "read",
  bash: "bash",
  edit: "edit",
  multiedit: "edit",
  write: "write",
  grep: "grep",
  glob: "find",
  find: "find",
  ls: "ls",
  list: "ls",
};

/** Maps a `PermissionPolicy` to Pi's `--tools` / `--no-tools` CLI flags. */
function piToolArgs(policy: PermissionPolicy): readonly string[] | undefined {
  const wholeDenied = new Set<string>();
  for (const rule of policy.denyTools) {
    const parsed = parseToolRule(rule);
    const namePattern = parsed.tool.toLowerCase();
    for (const [name, mapped] of Object.entries(PI_BUILTIN_MAP)) {
      if (ruleMatches(namePattern, { tool: name, input: null })) wholeDenied.add(mapped);
    }
  }

  if (policy.mode === "allowlist") {
    const allowed: string[] = [];
    for (const rule of policy.allowTools) {
      const parsed = parseToolRule(rule);
      if (parsed.pattern !== undefined) continue;
      const mapped = PI_BUILTIN_MAP[parsed.tool.toLowerCase()];
      if (mapped && !wholeDenied.has(mapped) && !allowed.includes(mapped)) {
        allowed.push(mapped);
      }
    }
    return allowed.length > 0 ? ["--tools", allowed.join(",")] : ["--no-tools"];
  }

  if (wholeDenied.size === 0) return undefined;
  const remaining = PI_DEFAULT_TOOLS.filter((tool) => !wholeDenied.has(tool));
  return remaining.length > 0 ? ["--tools", remaining.join(",")] : ["--no-tools"];
}
