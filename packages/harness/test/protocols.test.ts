import { defaultAgentsFactoryDir, loadAgent, permissionPolicy } from "@agentrail/agent-stage";
import { describe, expect, it } from "vitest";
import {
  CLAUDE_CODE_EXEC_CAPABILITIES,
  CODEX_EXEC_CAPABILITIES,
  capabilityMatrixMarkdown,
  capabilityRows,
  claudeCodeProtocol,
  codexProtocol,
  findRawCredentials,
  inputAccessWarning,
  MODEL_PROXY_PLACEHOLDER_KEY,
  OPENCODE_EXEC_CAPABILITIES,
  opencodeProtocol,
  PI_EXEC_CAPABILITIES,
  piProtocol,
  type SessionSpec,
} from "../src/index.ts";

const base: SessionSpec = {
  runId: "r",
  stageId: "s",
  cwd: "/workspace/repo",
  env: {},
  permissions: {
    mode: "sandbox-boundary",
    allowTools: [],
    denyTools: ["Bash(git push *)"],
    onDenied: "continue",
  },
  limits: { maxTurns: 40, maxBudgetUsd: 2.5 },
  isolation: {
    configDir: "/run/claude",
    mcpConfigPath: "/run/mcp.json",
    pluginDirs: ["/run/p1", "/run/p2"],
  },
};

describe("Claude Code invocation", () => {
  it("sandbox-boundary mode, deny rules, limits and isolation flags", () => {
    const inv = claudeCodeProtocol({ partialMessages: false }).invocation({
      spec: base,
      prompt: "-starts with a dash",
    });
    expect(inv.args).not.toContain("--include-partial-messages");
    expect(inv.args).toEqual(
      expect.arrayContaining([
        "--permission-mode",
        "bypassPermissions",
        "--disallowedTools",
        "Bash(git push *)",
      ]),
    );
    expect(inv.args.join(" ")).toContain("--max-turns 40 --max-budget-usd 2.5");
    expect(inv.args.join(" ")).toContain(
      "--strict-mcp-config --mcp-config /run/mcp.json --setting-sources user",
    );
    expect(inv.args.join(" ")).toContain("--plugin-dir /run/p1 --plugin-dir /run/p2");
    expect(inv.stdin).toBe("-starts with a dash");
    // No model proxy: no key of any kind goes in.
    expect(inv.env).toEqual({
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CONFIG_DIR: "/run/claude",
    });
  });

  it("names the native session file for the resume bundle", () => {
    expect(claudeCodeProtocol().stateFiles("abc", base)).toEqual([
      "projects/-workspace-repo/abc.jsonl",
    ]);
  });
});

describe("Codex invocation", () => {
  it("sandbox-boundary maps to danger-full-access; the proxy becomes a model provider", () => {
    const inv = codexProtocol().invocation({
      spec: { ...base, modelProxy: { baseUrl: "http://proxy:1/v1" } },
      prompt: "p",
      resumeSessionId: "t1",
    });
    expect(inv.args).toEqual(expect.arrayContaining(["--sandbox", "danger-full-access"]));
    expect(inv.args).toEqual(
      expect.arrayContaining(["-c", 'model_providers.factory.base_url="http://proxy:1/v1"']),
    );
    expect(inv.args.slice(-3)).toEqual(["resume", "t1", "-"]);
    expect(findRawCredentials(inv.env)).toEqual([]);
  });
});

describe("OpenCode invocation", () => {
  it("builds run --format json args, inline permission config, proxy env and resume flags", () => {
    const inv = opencodeProtocol({ thinking: true }).invocation({
      spec: {
        ...base,
        model: "claude-sonnet-5-5",
        modelProxy: { baseUrl: "http://proxy:1/anthropic" },
        isolation: { configDir: "/run/opencode" },
      },
      prompt: "-starts with a dash",
      resumeSessionId: "ses_123",
    });
    expect(inv.args).toEqual([
      "run",
      "--format",
      "json",
      "--thinking",
      "--model",
      "anthropic/claude-sonnet-5-5",
      "--session",
      "ses_123",
    ]);
    expect(inv.stdin).toBe("-starts with a dash");
    expect(inv.env.OPENCODE_CONFIG_DIR).toBe("/run/opencode");
    expect(inv.env.XDG_DATA_HOME).toBe("/run/opencode/data");
    expect(inv.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("true");
    expect(inv.env.OPENCODE_DISABLE_CLAUDE_CODE).toBe("true");
    expect(inv.env.ANTHROPIC_BASE_URL).toBe("http://proxy:1/anthropic/v1");
    expect(inv.env.ANTHROPIC_API_KEY).toBe(MODEL_PROXY_PLACEHOLDER_KEY);
    expect(findRawCredentials(inv.env)).toEqual([]);
    const inline = JSON.parse(inv.env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(inline.permission).toEqual({
      "*": "allow",
      bash: { "*": "allow", "git push *": "deny" },
    });
    expect(inline.provider).toEqual({
      anthropic: { options: { baseURL: "http://proxy:1/anthropic/v1" } },
    });
  });

  it("versions only the unversioned Anthropic proxy route", () => {
    for (const [route, expected] of [
      ["nested/anthropic/", "nested/anthropic/v1"],
      ["anthropic/v1", "anthropic/v1"],
      ["custom", "custom"],
      ["custom?path=/anthropic", "custom?path=/anthropic"],
    ]) {
      const { env } = opencodeProtocol().invocation({
        spec: { ...base, modelProxy: { baseUrl: `http://proxy:1/${route}` } },
        prompt: "p",
      });
      expect(env.ANTHROPIC_BASE_URL).toBe(`http://proxy:1/${expected}`);
      expect(
        JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}").provider.anthropic.options.baseURL,
      ).toBe(env.ANTHROPIC_BASE_URL);
    }
  });

  it("translates allowlist mode into deny-by-default OpenCode permissions", () => {
    const inv = opencodeProtocol().invocation({
      spec: {
        ...base,
        permissions: {
          mode: "allowlist",
          allowTools: ["Read", "Grep", "Write(./.factory-out/**)"],
          denyTools: ["Bash"],
          onDenied: "continue",
        },
        model: "openai/gpt-6.2",
        modelProxy: { baseUrl: "http://proxy:1/openai/v1" },
      },
      prompt: "p",
    });
    expect(inv.args).toEqual(["run", "--format", "json", "--model", "openai/gpt-6.2"]);
    expect(inv.env.OPENAI_BASE_URL).toBe("http://proxy:1/openai/v1");
    expect(inv.env.OPENAI_API_KEY).toBe(MODEL_PROXY_PLACEHOLDER_KEY);
    const inline = JSON.parse(inv.env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(inline.permission).toEqual({
      "*": "deny",
      read: "allow",
      grep: "allow",
      edit: { "*": "deny", "./.factory-out/**": "allow" },
      bash: "deny",
    });
    expect(OPENCODE_EXEC_CAPABILITIES.sessions.resumeAcrossSandboxes).toBe("none");
    expect(opencodeProtocol().stateFiles("ses_123", base)).toEqual([]);
  });

  it("qualifies namespaced models under the proxy provider and registers local models", () => {
    const compat = opencodeProtocol().invocation({
      spec: {
        ...base,
        model: "Qwen/Qwen2.5-Coder-32B",
        modelProxy: { baseUrl: "http://proxy:1/openai-compatible/v1" },
      },
      prompt: "p",
    });
    expect(compat.args).toEqual([
      "run",
      "--format",
      "json",
      "--model",
      "openai/Qwen/Qwen2.5-Coder-32B",
    ]);
    expect(compat.env.OPENAI_BASE_URL).toBe("http://proxy:1/openai-compatible/v1");
    expect(compat.env.OPENAI_API_KEY).toBe(MODEL_PROXY_PLACEHOLDER_KEY);
    const compatInline = JSON.parse(compat.env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(compatInline.provider).toEqual({
      openai: {
        options: { baseURL: "http://proxy:1/openai-compatible/v1" },
        models: { "Qwen/Qwen2.5-Coder-32B": { name: "Qwen/Qwen2.5-Coder-32B" } },
      },
    });

    // A local model ID that itself begins with "openai/" keeps its full ID under the proxy provider.
    const openaiPrefixed = opencodeProtocol().invocation({
      spec: {
        ...base,
        model: "openai/gpt-oss-20b",
        modelProxy: { baseUrl: "http://proxy:1/openai-compatible/v1" },
      },
      prompt: "p",
    });
    expect(openaiPrefixed.args).toEqual([
      "run",
      "--format",
      "json",
      "--model",
      "openai/openai/gpt-oss-20b",
    ]);
    const openaiPrefixedInline = JSON.parse(openaiPrefixed.env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(openaiPrefixedInline.provider).toEqual({
      openai: {
        options: { baseURL: "http://proxy:1/openai-compatible/v1" },
        models: { "openai/gpt-oss-20b": { name: "openai/gpt-oss-20b" } },
      },
    });

    const ollama = opencodeProtocol().invocation({
      spec: {
        ...base,
        model: "qwen2.5-coder:14b",
        modelProxy: { baseUrl: "http://proxy:1/ollama/v1" },
      },
      prompt: "p",
    });
    expect(ollama.args).toEqual(["run", "--format", "json", "--model", "openai/qwen2.5-coder:14b"]);
    const ollamaInline = JSON.parse(ollama.env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(ollamaInline.provider).toEqual({
      openai: {
        options: { baseURL: "http://proxy:1/ollama/v1" },
        models: { "qwen2.5-coder:14b": { name: "qwen2.5-coder:14b" } },
      },
    });

    // Hosted OpenAI proxy qualifies namespaced models without injecting custom catalog entries.
    const hosted = opencodeProtocol().invocation({
      spec: {
        ...base,
        model: "Qwen/Qwen2.5-Coder-32B",
        modelProxy: { baseUrl: "http://proxy:1/openai/v1" },
      },
      prompt: "p",
    });
    expect(hosted.args).toEqual([
      "run",
      "--format",
      "json",
      "--model",
      "openai/Qwen/Qwen2.5-Coder-32B",
    ]);
    const hostedInline = JSON.parse(hosted.env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(hostedInline.provider).toEqual({
      openai: { options: { baseURL: "http://proxy:1/openai/v1" } },
    });

    // A caller that already passes a provider-qualified model on the hosted OpenAI route keeps it.
    const qualified = opencodeProtocol().invocation({
      spec: {
        ...base,
        model: "openai/gpt-4.1",
        modelProxy: { baseUrl: "http://proxy:1/openai/v1" },
      },
      prompt: "p",
    });
    expect(qualified.args).toEqual(["run", "--format", "json", "--model", "openai/gpt-4.1"]);

    // The Anthropic route likewise keeps a model already qualified with "anthropic/".
    const qualifiedAnthropic = opencodeProtocol().invocation({
      spec: {
        ...base,
        model: "anthropic/claude-sonnet-5-5",
        modelProxy: { baseUrl: "http://proxy:1/anthropic" },
      },
      prompt: "p",
    });
    expect(qualifiedAnthropic.args).toEqual([
      "run",
      "--format",
      "json",
      "--model",
      "anthropic/claude-sonnet-5-5",
    ]);

    // Without a modelProxy, already-qualified provider/model selectors stay unchanged.
    const direct = opencodeProtocol().invocation({
      spec: {
        ...base,
        model: "openrouter/google/gemini-2.5-pro",
      },
      prompt: "p",
    });
    expect(direct.args).toEqual([
      "run",
      "--format",
      "json",
      "--model",
      "openrouter/google/gemini-2.5-pro",
    ]);
  });
});

describe("Pi invocation", () => {
  it("takes the provider from the route even when the proxy host is named openai", () => {
    const inv = piProtocol().invocation({
      spec: {
        ...base,
        model: "claude-sonnet-5-5",
        modelProxy: { baseUrl: "http://openai/anthropic" },
      },
      prompt: "p",
    });
    expect(inv.args[inv.args.indexOf("--provider") + 1]).toBe("anthropic");
    expect(inv.env.ANTHROPIC_BASE_URL).toBe("http://openai/anthropic");
  });

  it("limits the shipped triage policy to unrestricted read tools", async () => {
    const triage = await loadAgent(defaultAgentsFactoryDir(), "triage");
    if (!triage.ok) throw Error(triage.error.message);
    const permissions = permissionPolicy(triage.value.meta, "read_only");
    const args = piProtocol().invocation({ spec: { ...base, permissions }, prompt: "p" }).args;
    expect(args[args.indexOf("--tools") + 1]).toBe("read,find,grep");
    expect(PI_EXEC_CAPABILITIES.approvals.enforcement).toBe("whole-tool");
  });

  it("drops a whole tool for a pattern deny", () => {
    const args = piProtocol().invocation({ spec: base, prompt: "p" }).args;
    expect(args[args.indexOf("--tools") + 1]).toBe("read,edit,write");
    expect(
      piProtocol().invocation({
        spec: { ...base, permissions: { ...base.permissions, denyTools: ["*(private/**)"] } },
        prompt: "p",
      }).args,
    ).toContain("--no-tools");
  });

  it("builds --mode json -p with isolation flags, tool allowlist, resume and proxy env", () => {
    const inv = piProtocol({ thinking: "medium" }).invocation({
      spec: {
        ...base,
        model: "claude-sonnet-5-5",
        modelProxy: { baseUrl: "http://proxy:1/anthropic" },
        permissions: {
          mode: "allowlist",
          allowTools: ["Read", "Glob", "Grep", "Edit", "Bash"],
          denyTools: ["Bash"],
          onDenied: "continue",
        },
        isolation: { configDir: "/run/pi", pluginDirs: ["/run/pi/skills"] },
      },
      prompt: "-starts with a dash",
      resumeSessionId: "019a8f12-3b4c-7d5e-8f90-1a2b3c4d5e6f",
    });
    expect(inv.args).toEqual([
      "--mode",
      "json",
      "-p",
      "--no-extensions",
      "--no-skills",
      "--provider",
      "anthropic",
      "--model",
      "claude-sonnet-5-5",
      "--thinking",
      "medium",
      "--tools",
      "read,find,grep,edit",
      "--session-dir",
      "/run/pi/sessions",
      "--skill",
      "/run/pi/skills",
      "--session",
      "019a8f12-3b4c-7d5e-8f90-1a2b3c4d5e6f",
    ]);
    expect(inv.stdin).toBe("-starts with a dash");
    expect(inv.env).toEqual({
      PI_SKIP_VERSION_CHECK: "1",
      PI_OFFLINE: "1",
      PI_CODING_AGENT_DIR: "/run/pi",
      ANTHROPIC_BASE_URL: "http://proxy:1/anthropic",
      ANTHROPIC_API_KEY: MODEL_PROXY_PLACEHOLDER_KEY,
    });
    expect(findRawCredentials(inv.env)).toEqual([]);
    expect(piProtocol().stateFiles("019a8f12", base)).toEqual(["sessions/**/*_019a8f12.jsonl"]);
  });

  it("pins --provider to the proxy route even for namespaced local model IDs", () => {
    const inv = piProtocol().invocation({
      spec: {
        ...base,
        model: "Qwen/Qwen2.5-Coder-32B",
        modelProxy: { baseUrl: "http://proxy:1/openai-compatible/v1" },
      },
      prompt: "p",
    });
    expect(inv.args[inv.args.indexOf("--provider") + 1]).toBe("openai");
    expect(inv.args[inv.args.indexOf("--model") + 1]).toBe("Qwen/Qwen2.5-Coder-32B");
    expect(inv.env.OPENAI_BASE_URL).toBe("http://proxy:1/openai-compatible/v1");
  });

  it("passes --no-tools when allowlist leaves no built-in Pi tools", () => {
    const { isolation: _, ...withoutIsolation } = base;
    const inv = piProtocol().invocation({
      spec: {
        ...withoutIsolation,
        permissions: { mode: "allowlist", allowTools: [], denyTools: [], onDenied: "continue" },
      },
      prompt: "p",
    });
    expect(inv.args).toContain("--no-tools");
  });
});

describe("capability matrix", () => {
  it("all four exec drivers state every capability, and the table renders them side by side", () => {
    const claude = capabilityRows(CLAUDE_CODE_EXEC_CAPABILITIES).map(([k]) => k);
    const codex = capabilityRows(CODEX_EXEC_CAPABILITIES).map(([k]) => k);
    const opencode = capabilityRows(OPENCODE_EXEC_CAPABILITIES).map(([k]) => k);
    const pi = capabilityRows(PI_EXEC_CAPABILITIES).map(([k]) => k);
    expect(codex).toEqual(claude);
    expect(opencode).toEqual(claude);
    expect(pi).toEqual(claude);
    const table = capabilityMatrixMarkdown([
      CLAUDE_CODE_EXEC_CAPABILITIES,
      CODEX_EXEC_CAPABILITIES,
      OPENCODE_EXEC_CAPABILITIES,
      PI_EXEC_CAPABILITIES,
    ]);
    expect(table.split("\n")).toHaveLength(claude.length + 2);
    expect(table).toContain("| approvals.toolAllowlist | true | false | true | true |");
    expect(table).toContain("| tools.supportsMcp | true | true | true | false |");
  });
});

it("exposes the staged input directory without expanding the read-only tool list", async () => {
  const loaded = await loadAgent(
    new URL("../../../examples/thread-conversations/.factory/", import.meta.url).pathname,
    "respond",
  );
  if (!loaded.ok) throw Error(loaded.error.message);
  const permissions = permissionPolicy(loaded.value.meta, "read_only");
  expect(permissions.allowTools).toEqual([
    "Read",
    "Glob",
    "Grep",
    "Write(./.factory-out/**)",
    "Edit(./.factory-out/**)",
    "mcp__factory__ask",
  ]);
  const inputDir = "/workspace/inputs";
  const spec = { ...base, permissions, isolation: { ...base.isolation, inputDir } };
  const command = { spec, prompt: "Inspect the attached file" };
  expect(claudeCodeProtocol().invocation(command).args.join(" ")).toContain(
    "--add-dir /workspace/inputs",
  );
  const config = JSON.parse(
    opencodeProtocol().invocation(command).env.OPENCODE_CONFIG_CONTENT ?? "{}",
  );
  expect(config.permission.external_directory).toEqual({
    "*": "deny",
    "/workspace/inputs/**": "allow",
  });
  expect(codexProtocol().invocation(command).args).toContain("workspace-write");
  for (const harness of ["pi", "claude-code", "codex", "opencode", "gemini"] as const)
    expect(inputAccessWarning(harness, spec)).toBeUndefined();
  expect(inputAccessWarning("acp", spec)).toContain("may not have access");
  expect(inputAccessWarning("acp", base)).toBeUndefined();
  const path = (inputDir: string) => ({ ...spec, isolation: { ...spec.isolation, inputDir } });
  expect(inputAccessWarning("gemini", path("/one,/two"))).toBeDefined();
  expect(inputAccessWarning("opencode", path("/other/*"))).toBeDefined();
  const denied = {
    ...spec,
    permissions: { ...permissions, denyTools: ["Read", "external_directory"] },
  };
  expect(inputAccessWarning("opencode", denied)).toBeDefined();
  expect(inputAccessWarning("pi", denied)).toBeDefined();
  const restricted = opencodeProtocol().invocation({ ...command, spec: denied });
  expect(
    JSON.parse(restricted.env.OPENCODE_CONFIG_CONTENT ?? "{}").permission.external_directory,
  ).toBe("deny");
});
