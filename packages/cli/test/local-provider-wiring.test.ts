import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findRawCredentials } from "@agentrail/harness";
import { type CompiledWorkflow, compileFactory, type FactoryDocument } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentLoader } from "../src/agent-loader.ts";
import { startModelProxy, workflowModelGrant, workflowModels } from "../src/up-model-proxy.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-local-provider-wiring-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function stageWorkflow(harness: string, model: string): Promise<CompiledWorkflow> {
  const docs: FactoryDocument[] = [
    {
      file: ".factory/factory.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "Factory",
        metadata: { name: "acme" },
        spec: {
          pools: { default: { providers: [{ type: "docker", isolation: "container" }] } },
          routing: [{ default: "default" }],
          defaults: { runner: "default", harness, model },
        },
      },
    },
    {
      file: ".factory/runners/default.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "Runner",
        metadata: { name: "default" },
        spec: { verify_commands: { test: "true" } },
      },
    },
    {
      file: ".factory/workflows/implement.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.implement", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          stages: [
            {
              id: "implement",
              kind: "agent",
              agent: "implement",
              permissions: "workspace_write",
              outputs: ["change"],
            },
          ],
        },
      },
    },
  ];
  const compiled = await compileFactory(docs, {
    loadAgent: agentLoader(join(dir, ".factory")),
  });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  const workflow = compiled.value.workflows[0];
  if (!workflow) throw new Error("no workflow");
  return workflow;
}

describe("local provider end-to-end wiring", () => {
  it("grants ollama and openai-compatible selectors in workflowModelGrant", async () => {
    const ollamaWorkflow = await stageWorkflow("opencode", "ollama/qwen2.5-coder:14b");
    expect(workflowModelGrant(ollamaWorkflow)).toEqual({
      models: ["ollama/qwen2.5-coder:14b"],
      refused: [],
    });

    const compatWorkflow = await stageWorkflow("codex", "openai-compatible/Qwen/Qwen2.5-Coder-32B");
    expect(workflowModels(compatWorkflow)).toEqual(["openai-compatible/Qwen/Qwen2.5-Coder-32B"]);
  });

  it("persists and reloads ollama and openai-compatible run accounts in the spend ledger", async () => {
    const ollamaWorkflow = await stageWorkflow("opencode", "ollama/qwen2.5-coder:14b");
    const compatWorkflow = await stageWorkflow("codex", "openai-compatible/Qwen/Qwen2.5-Coder-32B");
    const leaseFile = join(dir, "leases.json");
    const authHeaders: (string | null)[] = [];
    const logs: string[] = [];

    const stubFetch: typeof fetch = (async (_url, init) => {
      const headers = new Headers(init?.headers);
      authHeaders.push(headers.get("authorization"));
      return Response.json({
        id: "chatcmpl-local-1",
        object: "chat.completion",
        model: "qwen2.5-coder:14b",
        choices: [
          { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
      });
    }) as typeof fetch;

    const proxy1 = await startModelProxy({
      env: {
        OLLAMA_ENABLED: "1",
        OPENAI_COMPATIBLE_BASE_URL: "http://127.0.0.1:8000/v1",
      },
      leaseFile,
      fetch: stubFetch,
      log: (line) => logs.push(line),
    });
    try {
      const leases1 = proxy1.leaseTokens({
        runConfig: async () => ({ limits: { max_cost_usd: 1 }, workflow: ollamaWorkflow }),
      });
      const minted = await leases1.mint({
        id: "mt:l_local",
        runId: "r_local",
        leaseId: "l_local",
        expiresAt: Date.now() + 60_000,
        cap: Date.now() + 120_000,
      });
      expect(minted.ok).toBe(true);
      if (!minted.ok) return;
      const res = await fetch(`${proxy1.url}/ollama/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${minted.value.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "qwen2.5-coder:14b",
          max_tokens: 32,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(res.status).toBe(200);
      expect(authHeaders).toEqual([null]);
    } finally {
      await proxy1.close();
    }

    // Restarting from the same leaseFile must accept persisted ollama / openai-compatible accounts
    // instead of flagging the ledger as damaged.
    const proxy2 = await startModelProxy({
      env: {
        OLLAMA_ENABLED: "1",
        OPENAI_COMPATIBLE_BASE_URL: "http://127.0.0.1:8000/v1",
      },
      leaseFile,
      fetch: stubFetch,
      log: (line) => logs.push(line),
    });
    try {
      expect(logs.filter((l) => l.includes("damaged"))).toEqual([]);
      const leases2 = proxy2.leaseTokens({
        runConfig: async () => ({ limits: { max_cost_usd: 1 }, workflow: compatWorkflow }),
      });
      const minted2 = await leases2.mint({
        id: "mt:l_local_2",
        runId: "r_local_2",
        leaseId: "l_local_2",
        expiresAt: Date.now() + 60_000,
        cap: Date.now() + 120_000,
      });
      expect(minted2.ok).toBe(true);
      if (!minted2.ok) return;
      const res2 = await fetch(`${proxy2.url}/openai-compatible/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${minted2.value.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "Qwen/Qwen2.5-Coder-32B",
          max_tokens: 32,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(res2.status).toBe(200);
    } finally {
      await proxy2.close();
    }
  });

  it("treats optional local provider API keys as credentials that must not enter sandboxes", () => {
    expect(
      findRawCredentials({
        OLLAMA_API_KEY: "test-ollama-secret",
        OPENAI_COMPATIBLE_API_KEY: "test-compat-secret",
      }),
    ).toEqual(["OLLAMA_API_KEY", "OPENAI_COMPATIBLE_API_KEY"]);
  });
});
