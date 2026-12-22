import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createModelProxy,
  DEFAULT_OLLAMA_BASE_URL,
  harnessEnv,
  isLocalProvider,
  modelMatches,
  type PriceTable,
  parsePriceTable,
  priceFor,
  type RunningProxy,
  RunRegistry,
  serveProxy,
  type UsageRecord,
  upstreamsFromEnv,
  ZERO_PRICE,
} from "../src/index.ts";
import { type FakeUpstream, startFakeUpstream } from "./fake-upstream.ts";

let upstream: FakeUpstream | undefined;
let proxy: RunningProxy | undefined;

afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  await upstream?.close();
  upstream = undefined;
});

function chatBody(model: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    model,
    max_tokens: 100,
    messages: [{ role: "user", content: "hello" }],
    ...extra,
  });
}

describe("local provider env configuration", () => {
  it("keeps empty env unconfigured", () => {
    expect(upstreamsFromEnv({})).toEqual({});
    expect(upstreamsFromEnv({ OLLAMA_ENABLED: "0" })).toEqual({});
    expect(upstreamsFromEnv({ OLLAMA_ENABLED: "false" })).toEqual({});
  });

  it("enables ollama at its default base URL without an API key", () => {
    expect(upstreamsFromEnv({ OLLAMA_ENABLED: "1" }).ollama).toEqual({
      baseUrl: DEFAULT_OLLAMA_BASE_URL,
    });
    expect(upstreamsFromEnv({ OLLAMA_ENABLED: "true" }).ollama).toEqual({
      baseUrl: "http://127.0.0.1:11434/v1",
    });
  });

  it("accepts custom ollama base URLs and optional API key", () => {
    expect(
      upstreamsFromEnv({
        OLLAMA_UPSTREAM_URL: "http://192.168.1.50:11434/v1",
        OLLAMA_API_KEY: "",
      }).ollama,
    ).toEqual({
      baseUrl: "http://192.168.1.50:11434/v1",
    });

    expect(
      upstreamsFromEnv({
        OLLAMA_BASE_URL: "http://127.0.0.1:11435/v1",
        OLLAMA_API_KEY: "ollama-proxy-secret",
      }).ollama,
    ).toEqual({
      baseUrl: "http://127.0.0.1:11435/v1",
      apiKey: "ollama-proxy-secret",
    });

    expect(upstreamsFromEnv({ OLLAMA_API_KEY: "ollama-key-only" }).ollama).toEqual({
      baseUrl: DEFAULT_OLLAMA_BASE_URL,
      apiKey: "ollama-key-only",
    });
  });

  it("requires an explicit base URL for openai-compatible and treats API key as optional", () => {
    expect(
      upstreamsFromEnv({ OPENAI_COMPATIBLE_API_KEY: "orphan-key" })["openai-compatible"],
    ).toBeUndefined();

    expect(
      upstreamsFromEnv({
        OPENAI_COMPATIBLE_UPSTREAM_URL: "http://127.0.0.1:8000/v1",
      })["openai-compatible"],
    ).toEqual({
      baseUrl: "http://127.0.0.1:8000/v1",
    });

    expect(
      upstreamsFromEnv({
        OPENAI_COMPATIBLE_BASE_URL: "http://127.0.0.1:1234/v1",
        OPENAI_COMPATIBLE_API_KEY: "   ",
      })["openai-compatible"],
    ).toEqual({
      baseUrl: "http://127.0.0.1:1234/v1",
    });

    expect(
      upstreamsFromEnv({
        OPENAI_COMPATIBLE_UPSTREAM_URL: "http://127.0.0.1:8080/v1",
        OPENAI_COMPATIBLE_API_KEY: "vllm-token",
      })["openai-compatible"],
    ).toEqual({
      baseUrl: "http://127.0.0.1:8080/v1",
      apiKey: "vllm-token",
    });
  });

  it("gives harnesses provider-scoped proxy URLs and the run token", () => {
    const env = harnessEnv("http://127.0.0.1:55610", "sfrun_local");
    expect(env.ollama).toEqual({
      OPENAI_BASE_URL: "http://127.0.0.1:55610/ollama/v1",
      OPENAI_API_KEY: "sfrun_local",
    });
    expect(env["openai-compatible"]).toEqual({
      OPENAI_BASE_URL: "http://127.0.0.1:55610/openai-compatible/v1",
      OPENAI_API_KEY: "sfrun_local",
    });
  });
});

describe("local provider pricing and model selectors", () => {
  it("identifies local providers", () => {
    expect(isLocalProvider("ollama")).toBe(true);
    expect(isLocalProvider("openai-compatible")).toBe(true);
    expect(isLocalProvider("openai")).toBe(false);
    expect(isLocalProvider("anthropic")).toBe(false);
    expect(isLocalProvider("gemini")).toBe(false);
    expect(isLocalProvider(undefined)).toBe(false);
  });

  it("defaults unpriced ollama and openai-compatible models to $0 while leaving cloud models unpriced", () => {
    const empty: PriceTable = {};
    expect(priceFor(empty, "llama3.2:latest", "ollama")).toEqual(ZERO_PRICE);
    expect(priceFor(empty, "ollama/llama3.2:latest")).toEqual(ZERO_PRICE);
    expect(priceFor(empty, "Qwen/Qwen2.5-Coder-7B-Instruct", "openai-compatible")).toEqual(
      ZERO_PRICE,
    );
    expect(priceFor(empty, "openai-compatible/Qwen/Qwen2.5-Coder-7B-Instruct")).toEqual(ZERO_PRICE);

    expect(priceFor(empty, "gpt-4o", "openai")).toBeUndefined();
    expect(priceFor(empty, "claude-sonnet-4", "anthropic")).toBeUndefined();
    expect(priceFor(empty, "gemini-2.5-pro", "gemini")).toBeUndefined();
  });

  it("allows explicit price table entries to override the $0 default", () => {
    const parsed = parsePriceTable({
      "ollama/llama3.2:latest": { inputPerMTok: 0.05, outputPerMTok: 0.1 },
      "openai-compatible/Qwen/*": { inputPerMTok: 0.2, outputPerMTok: 0.4 },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(priceFor(parsed.value, "llama3.2:latest", "ollama")).toEqual({
      inputPerMTok: 0.05,
      outputPerMTok: 0.1,
    });
    expect(priceFor(parsed.value, "qwen2.5-coder:7b", "ollama")).toEqual(ZERO_PRICE);
    expect(priceFor(parsed.value, "Qwen/Qwen2.5-Coder-7B-Instruct", "openai-compatible")).toEqual({
      inputPerMTok: 0.2,
      outputPerMTok: 0.4,
    });
    expect(priceFor(parsed.value, "local-model", "openai-compatible")).toEqual(ZERO_PRICE);
  });

  it("matches ollama tags and namespaced openai-compatible model selectors in registry", () => {
    expect(modelMatches(["ollama/*"], "llama3.2:latest", "ollama")).toBe(true);
    expect(modelMatches(["ollama/qwen2.5-coder:*"], "qwen2.5-coder:7b", "ollama")).toBe(true);
    expect(
      modelMatches(
        ["ollama/hf.co/bartowski/*"],
        "hf.co/bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M",
        "ollama",
      ),
    ).toBe(true);
    expect(
      modelMatches(
        ["openai-compatible/Qwen/Qwen2.5-Coder-7B-Instruct"],
        "Qwen/Qwen2.5-Coder-7B-Instruct",
        "openai-compatible",
      ),
    ).toBe(true);
    expect(
      modelMatches(["openai-compatible/*"], "Qwen/Qwen2.5-Coder-7B-Instruct", "openai-compatible"),
    ).toBe(true);

    // Cross-provider isolation
    expect(modelMatches(["openai/*"], "llama3.2:latest", "ollama")).toBe(false);
    expect(modelMatches(["openai/*"], "Qwen/Qwen2.5-Coder-7B-Instruct", "openai-compatible")).toBe(
      false,
    );
    expect(modelMatches(["openai-compatible/*"], "gpt-4o", "openai")).toBe(false);
  });
});

describe("ollama and openai-compatible proxy forwarding, auth, usage, and budgets", () => {
  it("forwards requests to ollama without an Authorization header when apiKey is omitted", async () => {
    upstream = await startFakeUpstream();
    upstream.respond((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-ollama-1",
          choices: [{ message: { role: "assistant", content: "hi" } }],
          usage: { prompt_tokens: 14, completion_tokens: 6 },
        }),
      );
    });

    const records: UsageRecord[] = [];
    const registry = new RunRegistry();
    const token = await registry.issue({
      runId: "run-ollama-no-key",
      providers: ["ollama"],
      models: ["ollama/*"],
      budget: { maxTokens: 10_000, maxUsd: 1.0 },
      expiresAt: Date.now() + 60_000,
    });

    proxy = await serveProxy(
      createModelProxy({
        upstreams: upstreamsFromEnv({ OLLAMA_UPSTREAM_URL: `${upstream.url}/v1` }),
        registry,
        onUsage: (r) => records.push(r),
      }),
      { port: 0 },
    );

    const res = await fetch(`${proxy.url}/ollama/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: chatBody("llama3.2:latest"),
    });
    expect(res.status).toBe(200);
    await res.json();

    expect(upstream.requests).toHaveLength(1);
    const seen = upstream.requests[0];
    expect(seen?.method).toBe("POST");
    expect(seen?.url).toBe("/v1/chat/completions");
    // No Authorization or x-api-key header sent, and run token never leaks upstream.
    expect(seen?.headers.authorization).toBeUndefined();
    expect(seen?.headers["x-api-key"]).toBeUndefined();
    expect(JSON.stringify(seen?.headers)).not.toContain(token);

    expect(records).toHaveLength(1);
    expect(records[0]?.provider).toBe("ollama");
    expect(records[0]?.model).toBe("llama3.2:latest");
    expect(records[0]?.outcome).toBe("ok");
    expect(records[0]?.usage).toEqual({ inputTokens: 14, outputTokens: 6, cacheTokens: 0 });
    expect(records[0]?.usageBasis).toBe("reported");

    const summary = registry.summary("run-ollama-no-key");
    expect(summary?.tokens).toBe(20);
    expect(summary?.usd).toBe(0);
  });

  it("omits Authorization when apiKey is empty/whitespace and sends Bearer when apiKey is provided", async () => {
    upstream = await startFakeUpstream();
    upstream.respond((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ok", usage: { prompt_tokens: 5, completion_tokens: 5 } }));
    });

    const registry = new RunRegistry();
    const token = await registry.issue({
      runId: "run-compat-auth",
      providers: ["ollama", "openai-compatible"],
      models: ["ollama/*", "openai-compatible/*"],
      budget: { maxTokens: 10_000, maxUsd: 0 },
      expiresAt: Date.now() + 60_000,
    });

    proxy = await serveProxy(
      createModelProxy({
        upstreams: {
          ollama: { baseUrl: `${upstream.url}/v1`, apiKey: "   " },
          "openai-compatible": { baseUrl: `${upstream.url}/llm/v1`, apiKey: "vllm-real-key" },
        },
        registry,
      }),
      { port: 0 },
    );

    const r1 = await fetch(`${proxy.url}/ollama/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: chatBody("qwen2.5-coder:7b"),
    });
    expect(r1.status).toBe(200);
    await r1.text();

    const r2 = await fetch(`${proxy.url}/openai-compatible/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "Qwen/Qwen2.5-Coder-7B-Instruct",
        max_output_tokens: 64,
        input: "hello",
      }),
    });
    expect(r2.status).toBe(200);
    await r2.text();

    expect(upstream.requests).toHaveLength(2);
    expect(upstream.requests[0]?.url).toBe("/v1/chat/completions");
    expect(upstream.requests[0]?.headers.authorization).toBeUndefined();

    expect(upstream.requests[1]?.url).toBe("/llm/v1/responses");
    expect(upstream.requests[1]?.headers.authorization).toBe("Bearer vllm-real-key");
    expect(JSON.stringify(upstream.requests[1]?.headers)).not.toContain(token);
  });

  it("supports GET /v1/models and refuses disallowed paths and ungranted providers", async () => {
    upstream = await startFakeUpstream();
    upstream.respond((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "llama3.2:latest" }] }));
    });

    const registry = new RunRegistry();
    const token = await registry.issue({
      runId: "run-routes",
      providers: ["ollama"],
      models: ["ollama/*"],
      budget: { maxTokens: 10_000 },
      expiresAt: Date.now() + 60_000,
    });

    proxy = await serveProxy(
      createModelProxy({
        upstreams: {
          ollama: { baseUrl: upstream.url },
          "openai-compatible": { baseUrl: `${upstream.url}/v1` },
        },
        registry,
      }),
      { port: 0 },
    );

    const listRes = await fetch(`${proxy.url}/ollama/v1/models`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listRes.status).toBe(200);
    expect(upstream.requests[0]?.url).toBe("/v1/models");

    const modelRes = await fetch(`${proxy.url}/ollama/v1/models/llama3.2:latest`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(modelRes.status).toBe(200);
    expect(upstream.requests[1]?.url).toBe("/v1/models/llama3.2:latest");

    const badPath = await fetch(`${proxy.url}/ollama/v1/files`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(badPath.status).toBe(403);

    const wrongProvider = await fetch(`${proxy.url}/openai-compatible/v1/models`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(wrongProvider.status).toBe(403);
  });

  it("accounts streaming SSE usage and cuts off streams when maxTokens is exceeded", async () => {
    upstream = await startFakeUpstream();
    upstream.respond((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "chunk1" } }] })}\n\n`);
      res.write(
        "data: " +
          JSON.stringify({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 80 } }) +
          "\n\n",
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const records: UsageRecord[] = [];
    const registry = new RunRegistry();
    const token = await registry.issue({
      runId: "run-stream-budget",
      providers: ["openai-compatible"],
      models: ["openai-compatible/*"],
      budget: { maxTokens: 100, maxUsd: 0.5 },
      expiresAt: Date.now() + 60_000,
    });

    proxy = await serveProxy(
      createModelProxy({
        upstreams: { "openai-compatible": { baseUrl: `${upstream.url}/v1` } },
        registry,
        onUsage: (r) => records.push(r),
      }),
      { port: 0 },
    );

    const res = await fetch(`${proxy.url}/openai-compatible/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: chatBody("local-7b", { max_tokens: 50, stream: true }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("budget_exceeded");

    expect(records[0]?.outcome).toBe("cut_budget");
    expect(records[0]?.streamed).toBe(true);
    expect(records[0]?.usage).toEqual({ inputTokens: 40, outputTokens: 80, cacheTokens: 0 });
    expect(registry.summary("run-stream-budget")?.tokens).toBe(120);
    expect(registry.summary("run-stream-budget")?.usd).toBe(0);

    // Subsequent request is refused with 402 because token budget is exhausted.
    const next = await fetch(`${proxy.url}/openai-compatible/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: chatBody("local-7b", { max_tokens: 10 }),
    });
    expect(next.status).toBe(402);
  });

  it("enforces maxRequests and charges reserved worst-case tokens when local server omits usage", async () => {
    upstream = await startFakeUpstream();
    upstream.respond((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "no-usage", choices: [{ message: { content: "ok" } }] }));
    });

    const records: UsageRecord[] = [];
    const onUnpriced = vi.fn();
    const registry = new RunRegistry({
      unpricedModel: "allow",
      onUnpricedModel: onUnpriced,
    });
    const token = await registry.issue({
      runId: "run-reserved-usage",
      providers: ["ollama"],
      models: ["ollama/*"],
      budget: { maxTokens: 5_000, maxRequests: 1, maxUsd: 0.01 },
      expiresAt: Date.now() + 60_000,
    });

    proxy = await serveProxy(
      createModelProxy({
        upstreams: { ollama: { baseUrl: `${upstream.url}/v1` } },
        registry,
        onUsage: (r) => records.push(r),
      }),
      { port: 0 },
    );

    const r1 = await fetch(`${proxy.url}/ollama/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: chatBody("llama3.2:latest", { max_tokens: 60 }),
    });
    expect(r1.status).toBe(200);
    await r1.json();

    expect(records[0]?.usageBasis).toBe("reserved");
    expect(records[0]?.usage.outputTokens).toBe(60);
    expect(registry.summary("run-reserved-usage")?.usd).toBe(0);
    // Local provider defaults to $0, so onUnpricedModel is not triggered.
    expect(onUnpriced).not.toHaveBeenCalled();

    const r2 = await fetch(`${proxy.url}/ollama/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: chatBody("llama3.2:latest", { max_tokens: 10 }),
    });
    expect(r2.status).toBe(402);
  });

  it("enforces maxUsd when an explicit non-zero price is configured for a local provider", async () => {
    upstream = await startFakeUpstream();
    upstream.respond((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "priced",
          usage: { prompt_tokens: 100_000, completion_tokens: 100_000 },
        }),
      );
    });

    const registry = new RunRegistry({
      prices: { "openai-compatible/gpu-70b": { inputPerMTok: 10, outputPerMTok: 10 } },
    });
    const token = await registry.issue({
      runId: "run-priced-local",
      providers: ["openai-compatible"],
      models: ["openai-compatible/*"],
      budget: { maxTokens: 10_000_000, maxUsd: 0.5 },
      expiresAt: Date.now() + 60_000,
    });

    proxy = await serveProxy(
      createModelProxy({
        upstreams: { "openai-compatible": { baseUrl: `${upstream.url}/v1` } },
        registry,
      }),
      { port: 0 },
    );

    // Reserve for 100_000 output tokens at $10/MTok = $1.00 > $0.50 maxUsd -> 402
    const refused = await fetch(`${proxy.url}/openai-compatible/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: chatBody("gpu-70b", { max_tokens: 100_000 }),
    });
    expect(refused.status).toBe(402);
  });

  it("rejects conflicting or non-positive output limits on local chat completions and preserves single valid limits", async () => {
    upstream = await startFakeUpstream();
    const seenBodies: Array<Record<string, unknown>> = [];
    upstream.respond((req, res) => {
      seenBodies.push(JSON.parse(req.body) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "ok",
          usage: { prompt_tokens: 10, completion_tokens: 20 },
        }),
      );
    });

    const registry = new RunRegistry();
    const token = await registry.issue({
      runId: "run-limit-precedence",
      providers: ["ollama", "openai-compatible"],
      models: ["ollama/*", "openai-compatible/*"],
      budget: { maxTokens: 500 },
      expiresAt: Date.now() + 60_000,
    });

    proxy = await serveProxy(
      createModelProxy({
        upstreams: {
          ollama: { baseUrl: `${upstream.url}/v1` },
          "openai-compatible": { baseUrl: `${upstream.url}/v1` },
        },
        registry,
      }),
      { port: 0 },
    );

    // Conflicting max_tokens + max_completion_tokens must be rejected before dispatch.
    const conflict = await fetch(`${proxy.url}/ollama/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen2.5-coder:14b",
        max_tokens: 1,
        max_completion_tokens: 100_000,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(conflict.status).toBe(400);
    expect(seenBodies).toHaveLength(0);

    // Non-positive output limits (e.g. Ollama's -1 infinite generation) must be rejected.
    const nonPositive = await fetch(`${proxy.url}/ollama/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen2.5-coder:14b",
        max_tokens: -1,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(nonPositive.status).toBe(400);
    expect(seenBodies).toHaveLength(0);

    // Single valid max_completion_tokens above remaining budget is refused with 402.
    const overBudget = await fetch(`${proxy.url}/ollama/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen2.5-coder:14b",
        max_completion_tokens: 100_000,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(overBudget.status).toBe(402);
    expect(seenBodies).toHaveLength(0);

    // Multi-completion or invalid n values on local chat completions are rejected before dispatch.
    for (const badN of [2, 0, -1, 1.5, "1"]) {
      const badNRes = await fetch(`${proxy.url}/openai-compatible/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "Qwen/Qwen2.5-Coder-32B",
          max_tokens: 100,
          n: badN,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(badNRes.status).toBe(400);
    }
    const ollamaBadN = await fetch(`${proxy.url}/ollama/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen2.5-coder:14b",
        max_tokens: 100,
        n: 2,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(ollamaBadN.status).toBe(400);
    expect(seenBodies).toHaveLength(0);

    // best_of asking for extra candidates is rejected the same way; best_of: 1 or null is fine.
    for (const badBestOf of [2, 0, -1, 1.5, "1"]) {
      const badBestOfRes = await fetch(`${proxy.url}/openai-compatible/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "Qwen/Qwen2.5-Coder-32B",
          max_tokens: 100,
          n: 1,
          best_of: badBestOf,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(badBestOfRes.status).toBe(400);
    }
    expect(seenBodies).toHaveLength(0);
    for (const okBestOf of [1, null]) {
      const okBestOfRes = await fetch(`${proxy.url}/ollama/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "qwen2.5-coder:14b",
          max_tokens: 100,
          best_of: okBestOf,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(okBestOfRes.status).toBe(200);
    }
    expect(seenBodies).toHaveLength(2);
    seenBodies.length = 0;

    // Single valid max_completion_tokens (even with max_tokens: null and n: 1) is preserved unchanged.
    const validCompletion = await fetch(`${proxy.url}/ollama/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen2.5-coder:14b",
        max_tokens: null,
        max_completion_tokens: 120,
        n: 1,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(validCompletion.status).toBe(200);
    expect(seenBodies).toHaveLength(1);
    expect(seenBodies[0]?.max_completion_tokens).toBe(120);
    expect(seenBodies[0]?.max_tokens).toBeNull();
    expect(seenBodies[0]?.n).toBe(1);

    // Explicit n: null is treated as omitted and allowed through.
    const nullN = await fetch(`${proxy.url}/openai-compatible/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "Qwen/Qwen2.5-Coder-32B",
        max_tokens: 100,
        n: null,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(nullN.status).toBe(200);
    expect(seenBodies).toHaveLength(2);
  });

  it("injects endpoint-appropriate output limits on local requests that omit them", async () => {
    upstream = await startFakeUpstream();
    const seen: Array<{ path: string; body: Record<string, unknown> }> = [];
    upstream.respond((req, res) => {
      seen.push({ path: req.url, body: JSON.parse(req.body) as Record<string, unknown> });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "ok",
          usage: { prompt_tokens: 10, completion_tokens: 20 },
        }),
      );
    });

    const registry = new RunRegistry();
    const token = await registry.issue({
      runId: "run-default-cap",
      providers: ["ollama", "openai-compatible"],
      models: ["ollama/*", "openai-compatible/*"],
      budget: { maxTokens: 50_000 },
      expiresAt: Date.now() + 60_000,
    });

    proxy = await serveProxy(
      createModelProxy({
        upstreams: {
          ollama: { baseUrl: `${upstream.url}/v1` },
          "openai-compatible": { baseUrl: `${upstream.url}/v1` },
        },
        registry,
        defaultMaxOutputTokens: 2048,
      }),
      { port: 0 },
    );

    // Non-streaming /v1/chat/completions omitting limit gets max_tokens = defaultMaxOutputTokens.
    const chatRes = await fetch(`${proxy.url}/ollama/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen2.5-coder:14b",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(chatRes.status).toBe(200);
    expect(seen[0]?.path).toBe("/v1/chat/completions");
    expect(seen[0]?.body.max_tokens).toBe(2048);
    expect(seen[0]?.body.max_output_tokens).toBeUndefined();

    // Non-streaming /v1/responses omitting limit gets max_output_tokens = defaultMaxOutputTokens (never max_tokens).
    const responsesRes = await fetch(`${proxy.url}/openai-compatible/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "Qwen/Qwen2.5-Coder-32B",
        input: "hi",
      }),
    });
    expect(responsesRes.status).toBe(200);
    expect(seen[1]?.path).toBe("/v1/responses");
    expect(seen[1]?.body.max_output_tokens).toBe(2048);
    expect(seen[1]?.body.max_tokens).toBeUndefined();

    // Explicit max_output_tokens on /v1/responses is preserved unchanged.
    const explicitResponses = await fetch(`${proxy.url}/openai-compatible/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "Qwen/Qwen2.5-Coder-32B",
        max_output_tokens: 512,
        input: "hi",
      }),
    });
    expect(explicitResponses.status).toBe(200);
    expect(seen[2]?.body.max_output_tokens).toBe(512);
    expect(seen[2]?.body.max_tokens).toBeUndefined();

    // Streaming /v1/chat/completions omitting a limit also gets max_tokens = defaultMaxOutputTokens.
    const streamChatRes = await fetch(`${proxy.url}/ollama/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen2.5-coder:14b",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(streamChatRes.status).toBe(200);
    expect(seen[3]?.path).toBe("/v1/chat/completions");
    expect(seen[3]?.body.max_tokens).toBe(2048);
    expect(seen[3]?.body.max_output_tokens).toBeUndefined();

    // Streaming /v1/responses omitting a limit gets max_output_tokens = defaultMaxOutputTokens.
    const streamResponsesRes = await fetch(`${proxy.url}/openai-compatible/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "Qwen/Qwen2.5-Coder-32B",
        stream: true,
        input: "hi",
      }),
    });
    expect(streamResponsesRes.status).toBe(200);
    expect(seen[4]?.path).toBe("/v1/responses");
    expect(seen[4]?.body.max_output_tokens).toBe(2048);
    expect(seen[4]?.body.max_tokens).toBeUndefined();

    // Streaming request with an explicit limit preserves that limit unchanged.
    const explicitStreamRes = await fetch(`${proxy.url}/openai-compatible/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "Qwen/Qwen2.5-Coder-32B",
        stream: true,
        max_tokens: 256,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(explicitStreamRes.status).toBe(200);
    expect(seen[5]?.body.max_tokens).toBe(256);
  });
});
