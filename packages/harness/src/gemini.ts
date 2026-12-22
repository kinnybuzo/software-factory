import type { HarnessCapabilities } from "./capabilities.ts";
import { MODEL_PROXY_PLACEHOLDER_KEY } from "./driver.ts";
import { harnessError, type ToolKind, ZERO_USAGE } from "./events.ts";
import { createExecDriver, type ExecDriverOptions } from "./exec-driver.ts";
import { isolatedEnv } from "./isolation.ts";
import { sessionStream } from "./mappers/session-stream.ts";
import { isRecord, num, opt, str } from "./mappers/util.ts";
import type { PermissionPolicy } from "./permission.ts";
import { type ExecProtocol, PI_EXEC_CAPABILITIES } from "./protocols.ts";
import { createSecretGuard } from "./secrets.ts";
import type { ProtocolMapper } from "./turn.ts";

export const geminiCapabilities: HarnessCapabilities = {
  ...PI_EXEC_CAPABILITIES,
  harness: "gemini",
  driver: "gemini-exec",
  sessions: { ...PI_EXEC_CAPABILITIES.sessions, supportsFork: false },
  streaming: { assistantText: "delta", reasoning: "none", toolOutput: "final" },
  tools: { ...PI_EXEC_CAPABILITIES.tools, supportsMcp: true, commandExitCodes: "none" },
  usage: { tokens: "per-turn", costUsd: "estimated", cacheTokens: true, reasoningTokens: false },
};

function kind(name: string): ToolKind {
  if (name === "run_shell_command") return "command";
  if (name === "write_file" || name === "replace") return "file_change";
  if (name === "read_file") return "file_read";
  if (name.startsWith("mcp_")) return "mcp";
  return "other";
}
export function createGeminiMapper(): ProtocolMapper {
  const stream = sessionStream();
  let lastError: string | undefined;
  return {
    emitUnknownRecords: true,
    map(rec) {
      const events = [];
      switch (rec.type) {
        case "init":
          if (typeof rec.session_id === "string")
            events.push({
              type: "session.started" as const,
              sessionId: rec.session_id,
              ...opt("model", str(rec.model)),
            });
          break;
        case "message":
          if (rec.role === "assistant" && typeof rec.content === "string")
            events.push(...stream.append("text", rec.content, rec.delta === true));
          break;
        case "tool_use":
          if (typeof rec.tool_id === "string" && typeof rec.tool_name === "string")
            events.push(
              ...stream.start(
                rec.tool_id,
                rec.tool_name,
                kind(rec.tool_name),
                isRecord(rec.parameters) ? rec.parameters : {},
              ),
            );
          break;
        case "tool_result":
          if (typeof rec.tool_id === "string")
            events.push(
              ...stream.finish(
                rec.tool_id,
                rec.status !== "success",
                str(rec.output) ?? (isRecord(rec.error) ? str(rec.error.message) : "") ?? "",
              ),
            );
          break;
        case "error":
          if (rec.severity === "error") lastError = str(rec.message) ?? "Gemini error";
          else
            events.push({
              type: "error" as const,
              error: harnessError("harness_error", str(rec.message) ?? "Gemini warning", {
                fatal: false,
              }),
            });
          break;
        case "result": {
          const stats = rec.stats;
          const usage = isRecord(stats)
            ? {
                ...ZERO_USAGE,
                inputTokens: num(stats.input_tokens) ?? 0,
                outputTokens: num(stats.output_tokens) ?? 0,
                cacheReadTokens: num(stats.cached) ?? 0,
              }
            : undefined;
          const failed = rec.status !== "success" || !!lastError;
          return {
            known: true,
            events: stream.flush(),
            terminal: {
              status: failed ? "failed" : "completed",
              ...opt("usage", usage),
              ...opt("result", stream.result()),
              ...(failed
                ? {
                    error: harnessError(
                      "harness_error",
                      (isRecord(rec.error) ? str(rec.error.message) : undefined) ??
                        lastError ??
                        "Gemini turn failed",
                    ),
                  }
                : {}),
            },
          };
        }
        default:
          return { known: false, events: [] };
      }
      return { known: true, events };
    },
  };
}

const aliases: Record<string, string> = {
  Read: "read_file",
  Bash: "run_shell_command",
  Edit: "replace",
  Write: "write_file",
  Glob: "glob",
  Grep: "grep_search",
};
function policyToml(policy: PermissionPolicy) {
  const rules: string[] = [];
  function rule(raw: string, decision: string, priority: number) {
    const [tool] = raw.split("(");
    if (!tool || (decision === "allow" && tool !== raw)) return;
    // Gemini supports wildcards for MCP names. Broaden an unrepresentable deny, never an allow.
    let name = aliases[tool] ?? tool.replace(/^mcp__([^*]+?)__/, "mcp_$1_");
    if (name.includes("*") && name !== "*" && !name.startsWith("mcp_")) {
      if (decision === "allow") return;
      name = "*";
    }
    rules.push(
      "[[rule]]\ntoolName = " +
        JSON.stringify(name) +
        "\ndecision = " +
        JSON.stringify(decision) +
        "\npriority = " +
        priority,
    );
  }
  rule("*", policy.mode === "allowlist" ? "deny" : "allow", 100);
  if (policy.mode === "allowlist") for (const raw of policy.allowTools) rule(raw, "allow", 500);
  for (const raw of policy.denyTools) rule(raw, "deny", 900);
  return rules.join("\n\n");
}

// Materialize the native policy inside the execution site before replacing this
// process with the CLI. The command and prompt never pass through a shell.
const launch = `
import os,sys,tempfile
home=os.environ["HOME"]
os.makedirs(home,mode=0o700,exist_ok=True)
with tempfile.NamedTemporaryFile(mode="w",dir=home,suffix=".toml",delete=False) as f:
    f.write(sys.argv[1])
os.execvp(sys.argv[2], [*sys.argv[2:], "--policy", f.name])
`;
export function createGeminiDriver(options: Omit<ExecDriverOptions, "protocol">) {
  const protocol: ExecProtocol = {
    harness: "gemini",
    driverId: "gemini-exec",
    binary: "python3",
    requiresIsolatedHome: true,
    capabilities: geminiCapabilities,
    invocation({ spec, prompt, resumeSessionId }) {
      const env = isolatedEnv(spec);
      const home = env.HOME;
      const args = [
        "-I",
        "-c",
        launch,
        policyToml(spec.permissions),
        options.command?.path ?? "gemini",
        ...(options.command?.prefixArgs ?? []),
        "--ignore-env",
        "--output-format",
        "stream-json",
        "-p",
        "",
      ];
      // Gemini splits this argument at commas. Never grant additional roots.
      const input = spec.isolation?.inputDir;
      if (input && !input.includes(",")) args.push("--include-directories", input);
      if (spec.model) args.push("--model", spec.model);
      if (resumeSessionId) args.push("--resume", resumeSessionId);
      return {
        args,
        stdin: prompt,
        env: {
          ...env,
          GEMINI_CLI_HOME: home,
          GEMINI_CLI_TRUST_WORKSPACE: "false",
          GEMINI_CLI_TRUSTED_FOLDERS_PATH: home + "/.gemini/trustedFolders.json",
          GEMINI_CLI_SYSTEM_SETTINGS_PATH: home + "/system/settings.json",
          GEMINI_CLI_SYSTEM_DEFAULTS_PATH: home + "/system/system-defaults.json",
          ...(spec.modelProxy
            ? {
                GEMINI_API_KEY: MODEL_PROXY_PLACEHOLDER_KEY,
                GOOGLE_GEMINI_BASE_URL: spec.modelProxy.baseUrl,
              }
            : {}),
        },
      };
    },
    createMapper: createGeminiMapper,
    stateFiles: () => [".gemini/projects.json", ".gemini/tmp/*/chats/*"],
  };
  return createExecDriver({
    ...options,
    secretGuard: options.secretGuard ?? createSecretGuard(),
    command: { path: "python3" },
    protocol,
  });
}
