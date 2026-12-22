# @agentrail/model-proxy

Per-run model API proxy for the software factory (Anthropic, OpenAI, Gemini, Ollama, and OpenAI-compatible local/self-hosted servers). Holds real vendor API keys in memory outside the sandbox, swaps per-run `sfrun_` tokens for upstream credentials on allowed model endpoints, counts reported (or reserved worst-case) token and dollar usage, and enforces per-run token, request, and dollar caps.

## Local and self-hosted providers (`ollama`, `openai-compatible`)

Local and self-hosted servers that expose an OpenAI-compatible `/v1` API (such as Ollama, vLLM, LM Studio, and llama.cpp) are supported as first-class providers without needing a dummy `OPENAI_API_KEY`.

### Environment variables

Set these on the proxy process (never inside a harness sandbox):

| Provider | Environment variable | Required | Default / Notes |
| --- | --- | --- | --- |
| `ollama` | `OLLAMA_UPSTREAM_URL` (or `OLLAMA_BASE_URL`) | No | Defaults to `http://127.0.0.1:11434/v1` when `OLLAMA_ENABLED=1` (or `true`) or `OLLAMA_API_KEY` is set |
| `ollama` | `OLLAMA_ENABLED` | No | Set to `1` or `true` to enable `ollama` at its default local URL without setting `OLLAMA_UPSTREAM_URL` |
| `ollama` | `OLLAMA_API_KEY` | No | Optional; when omitted or empty, no `Authorization` header is sent upstream |
| `openai-compatible` | `OPENAI_COMPATIBLE_UPSTREAM_URL` (or `OPENAI_COMPATIBLE_BASE_URL`) | Yes | Explicit base URL of the server (e.g. `http://127.0.0.1:8000/v1`) |
| `openai-compatible` | `OPENAI_COMPATIBLE_API_KEY` | No | Optional; when set, forwarded as `Authorization: Bearer <key>`; when omitted or empty, no `Authorization` header is sent |

### Example configurations

**Ollama (default local port, no API key):**

```sh
export OLLAMA_ENABLED=1
# or point at a custom host/port:
# export OLLAMA_UPSTREAM_URL=http://127.0.0.1:11434/v1
```

**vLLM / LM Studio / llama.cpp (explicit base URL, optional API key):**

```sh
# vLLM (default port 8000, no auth)
export OPENAI_COMPATIBLE_UPSTREAM_URL=http://127.0.0.1:8000/v1

# LM Studio (default port 1234, no auth)
export OPENAI_COMPATIBLE_UPSTREAM_URL=http://127.0.0.1:1234/v1

# llama.cpp server (default port 8080, with optional bearer token)
export OPENAI_COMPATIBLE_UPSTREAM_URL=http://127.0.0.1:8080/v1
export OPENAI_COMPATIBLE_API_KEY=local-server-token
```

Harnesses receive `harnessEnv(proxyUrl, runToken)`, which points `OPENAI_BASE_URL` at `<proxyUrl>/ollama/v1` or `<proxyUrl>/openai-compatible/v1` with `OPENAI_API_KEY=<runToken>`. The proxy validates and strips the `sfrun_` run token before forwarding to the local server.

### Pricing and budget behavior for local providers

- **Unpriced local models default to `$0`:** When a model on `ollama` or `openai-compatible` has no matching entry in the price table, `priceFor` returns `$0/MTok` (`ZERO_PRICE`). Workflows with `max_cost_usd` do not fail on unpriced local models, even when `RunRegistry` uses its default `unpricedModel: "refuse"`.
- **Token and request budgets still apply:** Usage (streaming and non-streaming) is still counted and enforced against `maxTokens`, `maxRequests`, and stage token caps.
- **Explicit prices still override:** If you want to track self-hosted GPU cost in USD, add an explicit entry (such as `"openai-compatible/Qwen/Qwen2.5-Coder-7B-Instruct"` or `"ollama/*"`) to your price table.
- **Endpoint trust and retention:** Prompts and tool context sent to `ollama` or `openai-compatible` are forwarded to the configured server; use a trusted endpoint, restrict direct network access to keyless servers, and rely on the server's own retention policy.

## One price table (`factory up --prices <file>`)

The factory ships **no built-in prices**. Model list prices change frequently, and a stale or guessed price is worse than none. To enforce `max_cost_usd` budgets in the model proxy and populate list-price fallbacks in `@agentrail/budgets`, pass a JSON price file with `factory up --agents --prices <file>`.

### File format

The file is a JSON object mapping either an exact model id (`anthropic/claude-sonnet-5-5`, `gpt-6.2`) or a prefix wildcard ending in `*` (`anthropic/claude-sonnet-*`, `openai/gpt-*`, `*`) to USD per million tokens:

- `inputPerMTok` *(required)*: non-negative finite number, USD per 1,000,000 input tokens.
- `outputPerMTok` *(required)*: non-negative finite number, USD per 1,000,000 output tokens.
- `cacheReadPerMTok` *(optional)*: non-negative finite number, USD per 1,000,000 cache-read tokens (defaults to `inputPerMTok`).
- `cacheWritePerMTok` *(optional)*: non-negative finite number, USD per 1,000,000 cache-write tokens (defaults to `inputPerMTok`).

Example (**illustrative numbers only — copy current list prices from your provider before use**):

```json
{
  "anthropic/claude-sonnet-*": {
    "inputPerMTok": 1.0,
    "outputPerMTok": 5.0,
    "cacheReadPerMTok": 0.1,
    "cacheWritePerMTok": 1.25
  },
  "anthropic/claude-haiku-*": {
    "inputPerMTok": 0.5,
    "outputPerMTok": 2.0,
    "cacheReadPerMTok": 0.05,
    "cacheWritePerMTok": 0.6
  },
  "openai/gpt-example": {
    "inputPerMTok": 2.0,
    "outputPerMTok": 8.0
  }
}
```

### Matching rules

When a request arrives on `/<provider>/...` with body `model`, `priceFor` qualifies bare model ids as `<provider>/<model>` and checks in order:

1. Exact match on `<provider>/<model>`.
2. Exact match on bare `<model>`.
3. Longest prefix wildcard matching `<provider>/<model>` (e.g. `anthropic/claude-sonnet-*` beats `anthropic/*`, which beats `*`).
4. Longest bare prefix wildcard (no `/`, e.g. `claude-sonnet-*`).

When `provider` is unknown (such as static startup checks or `@agentrail/budgets`), a bare model id also matches a unique `vendor/<model>` exact key or unique longest `vendor/<prefix>*` key with a non-empty `<prefix>`.

The file is validated at startup with `loadPriceTableFile` / `parsePriceTable`: invalid JSON, non-object entries, unknown fields, mid-string wildcards, malformed `vendor/model` keys, missing required fields, and negative or non-finite numbers fail startup with a clear error listing every problem.

## Decision: fail-open on dollars when a model has no price

When a workflow sets `max_cost_usd` and a model it uses has no entry in the price table (or no `--prices` file was supplied):

- **`factory up` warns loudly once at startup**, naming the affected workflows and unpriced models.
- **Dollar enforcement fails open for unpriced models**, while **the per-run token cap (`maxTokens`, default 50,000,000 tokens) stays enforced** so runs remain bounded. Any model in the same run that *does* have a price still enforces `max_cost_usd`.
- If a harness requests an unpriced model at runtime that was not declared statically in `.factory/`, the proxy warns once per distinct model and keeps enforcing `maxTokens`.

In `RunRegistry`, this is controlled by `RegistryOptions.unpricedModel`:

- `"refuse"` *(default on `RunRegistry`)*: fails closed with HTTP 402 (`budget_exceeded`) when `maxUsd` is set and a model has no price.
- `"allow"` *(used by `factory up` via `startModelProxy`)*: fails open on dollars for unpriced models, calls `onUnpricedModel` once per model, and keeps `maxTokens` and `maxRequests` enforced.

## Verification

```sh
source ~/.nvm/nvm.sh && nvm use
bun run test packages/model-proxy
bun test packages/model-proxy
```
