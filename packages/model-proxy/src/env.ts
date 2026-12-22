import type { Upstream } from "./proxy.ts";
import type { Provider } from "./types.ts";

/** Default OpenAI-compatible base URL for a local Ollama server. */
export const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434/v1";

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function isEnabledFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

/**
 * Reads the real keys and upstream URLs from the proxy's own environment. Run this in the proxy
 * process only. A harness process must never see these variables (see `assertNoModelKeys` in the
 * spike).
 *
 * Cloud providers (require an API key):
 * - `ANTHROPIC_API_KEY`, optional `ANTHROPIC_UPSTREAM_URL` (default https://api.anthropic.com)
 * - `OPENAI_API_KEY`, optional `OPENAI_UPSTREAM_URL` (default https://api.openai.com)
 * - `GEMINI_API_KEY`, optional `GEMINI_UPSTREAM_URL`
 *   (default https://generativelanguage.googleapis.com)
 *
 * Local / self-hosted providers (API key is optional; when omitted or empty, no `Authorization`
 * header is sent upstream):
 * - `ollama`: configured when `OLLAMA_UPSTREAM_URL` (or `OLLAMA_BASE_URL`), `OLLAMA_API_KEY`, or
 *   `OLLAMA_ENABLED=1|true|yes` is set. Defaults to `http://127.0.0.1:11434/v1`.
 * - `openai-compatible`: configured when `OPENAI_COMPATIBLE_UPSTREAM_URL` (or
 *   `OPENAI_COMPATIBLE_BASE_URL`) is set, with optional `OPENAI_COMPATIBLE_API_KEY`.
 */
export function upstreamsFromEnv(
  env: Record<string, string | undefined>,
): Partial<Record<Provider, Upstream>> {
  const out: Partial<Record<Provider, Upstream>> = {};
  if (env.ANTHROPIC_API_KEY) {
    out.anthropic = {
      apiKey: env.ANTHROPIC_API_KEY,
      baseUrl: env.ANTHROPIC_UPSTREAM_URL ?? "https://api.anthropic.com",
    };
  }
  if (env.OPENAI_API_KEY) {
    out.openai = {
      apiKey: env.OPENAI_API_KEY,
      baseUrl: env.OPENAI_UPSTREAM_URL ?? "https://api.openai.com",
    };
  }
  if (env.GEMINI_API_KEY) {
    out.gemini = {
      apiKey: env.GEMINI_API_KEY,
      baseUrl: env.GEMINI_UPSTREAM_URL ?? "https://generativelanguage.googleapis.com",
    };
  }
  const ollamaUrl = nonEmpty(env.OLLAMA_UPSTREAM_URL) ?? nonEmpty(env.OLLAMA_BASE_URL);
  const ollamaKey = nonEmpty(env.OLLAMA_API_KEY);
  if (ollamaUrl || ollamaKey || isEnabledFlag(env.OLLAMA_ENABLED)) {
    out.ollama = {
      baseUrl: ollamaUrl ?? DEFAULT_OLLAMA_BASE_URL,
      ...(ollamaKey ? { apiKey: ollamaKey } : {}),
    };
  }
  const compatUrl =
    nonEmpty(env.OPENAI_COMPATIBLE_UPSTREAM_URL) ?? nonEmpty(env.OPENAI_COMPATIBLE_BASE_URL);
  const compatKey = nonEmpty(env.OPENAI_COMPATIBLE_API_KEY);
  if (compatUrl) {
    out["openai-compatible"] = {
      baseUrl: compatUrl,
      ...(compatKey ? { apiKey: compatKey } : {}),
    };
  }
  return out;
}

/** What to give a harness so it talks to the proxy with a run token. */
export function harnessEnv(
  proxyUrl: string,
  token: string,
): Record<Provider, Record<string, string>> {
  return {
    // Claude Code appends `/v1/messages` to the base URL.
    anthropic: { ANTHROPIC_BASE_URL: `${proxyUrl}/anthropic`, ANTHROPIC_API_KEY: token },
    // The OpenAI SDKs and Codex append `/responses` or `/chat/completions` to a base that ends in `/v1`.
    openai: { OPENAI_BASE_URL: `${proxyUrl}/openai/v1`, OPENAI_API_KEY: token },
    // Gemini CLI appends `/v1beta/models/<model>:<action>` to the base URL, and sends the key
    // in `x-goog-api-key`. With GOOGLE_GEMINI_BASE_URL set it takes its gateway auth path,
    // which still carries whatever GEMINI_API_KEY holds in that header.
    gemini: { GOOGLE_GEMINI_BASE_URL: `${proxyUrl}/gemini`, GEMINI_API_KEY: token },
    // Local / self-hosted OpenAI-compatible servers (Ollama, vLLM, LM Studio, llama.cpp) are
    // reached through the proxy's `/<provider>/v1` route using the per-run token.
    ollama: { OPENAI_BASE_URL: `${proxyUrl}/ollama/v1`, OPENAI_API_KEY: token },
    "openai-compatible": {
      OPENAI_BASE_URL: `${proxyUrl}/openai-compatible/v1`,
      OPENAI_API_KEY: token,
    },
  };
}
