# Choose Your Agent and Model

Software Factory runs agent stages through one of several harnesses (agent CLIs) and routes every model request through a local model proxy. This guide explains how to choose a harness and model in `.factory/`, which environment variables the proxy and each harness use, how to point the factory at OpenAI-compatible servers (local or hosted), how prices and token caps interact with unpriced models, and which paths are verified live.

Source files this guide is checked against:

- `packages/model-proxy/src/env.ts`
- `packages/agent-stage/src/harnesses.ts`
- `packages/harness/src/{protocols,gemini,acp,isolation}.ts`
- `packages/cli/src/up-model-proxy.ts`
- `packages/model-proxy/src/{proxy,prices}.ts`
- `schemas/v1beta1/{common,agent,stage,workflow-template,factory}.schema.json`

## At a glance

| Topic | Current behavior |
| --- | --- |
| Harness names with drivers | `claude-code`, `codex`, `opencode`, `pi`, `gemini`, `acp` |
| Model selector format | `<vendor>/<model>` (lowercase vendor, one slash; wildcards allowed by the schema for selectors such as judges/routers) |
| Built-in harness defaults | `claude-code`, `opencode`, `pi` → `anthropic/claude-sonnet-5-5`; `codex` → `openai/gpt-6.2`; `gemini`, `acp` → none |
| Model proxy providers | `anthropic` and `openai` only |
| Default per-run token cap | `50,000,000` tokens (`DEFAULT_RUN_MAX_TOKENS`) when `limits.max_tokens` is not set |
| Dollar cap | Enforced only when `--prices` supplies a price table and the run/stage/workflow sets `max_cost_usd` |
| Unpriced model behavior | Dollar cap fails open for that model with a warning; the token cap stays in force |
| Live-verified harnesses | None; the capability matrix marks Claude Code `recorded` and the others `docs` |

## Setting `harness:` and `model:`

Both fields accept the same values at every level where they are allowed; a more specific level overrides a less specific one.

### Repo-wide defaults: `.factory/factory.yaml`

```yaml
apiVersion: factory/v1beta1
kind: Factory
metadata:
  name: acme-web
spec:
  defaults:
    harness: claude-code
    model: anthropic/claude-sonnet-5-5
    limits: { max_cost_usd: 15, max_minutes: 60 }
```

### Workflow defaults: `.factory/workflows/<name>.yaml`

```yaml
apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata:
  name: dev.issue-to-pr
  version: 1
spec:
  artifacts:
    change: { type: git/change }
  defaults:
    harness: codex
    model: openai/gpt-6.2
  stages:
    - id: implement
      kind: agent
      outputs: [change]
      harness: opencode
      model: openai/qwen2.5-coder
```

The same `harness:` and `model:` fields can be set directly on an agent stage, including a fanout branch's nested `stage:`. A stage named with `agent: <name>` uses that agent's front matter for fields the stage does not set. If `agent:` is omitted, the stage resolves the agent named after the stage id.

### Agent front matter: `.factory/agents/<name>.md`

```md
---
name: implement
description: Implements the approved plan.
harness: claude-code
model: anthropic/claude-sonnet-5-5
max_turns: 40
---

Markdown instructions for the agent go here.
```

### Precedence

The workflow engine and `workflowModelGrant` resolve values in this order:

```
stage.harness / stage.model
  > agent front matter
  > workflow spec.defaults
  > factory spec.defaults
  > built-in harness default
```

Built-in defaults come from `defaultHarnessModel` in `packages/agent-stage/src/harnesses.ts`:

- `claude-code`, `opencode`, `pi` → `anthropic/claude-sonnet-5-5`
- `codex` → `openai/gpt-6.2`
- `gemini`, `acp` → no default

### Model selector syntax

The schema (`common.schema.json#/$defs/ModelSelector`) requires `<vendor>/<model>`:

- vendor: lowercase letters, digits, `_`, `-`
- model: letters, digits, `.`, `:`, `_`, `-`; a trailing `*` wildcard is allowed
- the value contains exactly one slash

Concrete models are needed for actual agent stages. Wildcards such as `openai/*` are accepted by the selector schema where a pattern is useful, for example an LLM judge.

### Reasoning effort

Set `effort: high` on an agent stage, in agent front matter, or in workflow or factory `spec.defaults`. A ModelRouter target can also set `effort` alongside its model. The stage's setting wins, followed by the selected target, agent, workflow and factory. When every layer omits it, the harness uses its own default.

Claude Code receives `--effort` and Codex receives `-c model_reasoning_effort`. Both accept `low`, `medium`, `high`, `xhigh` and `max` where the installed version and model support them. Codex also accepts `none`, `minimal` and `ultra` on supported models and versions. Setting effort on another harness produces an error.

### Which provider route a harness uses

`harnessModelProvider` in `packages/agent-stage/src/harnesses.ts` maps a harness and selector to the model proxy's provider route:

| Harness | Route |
| --- | --- |
| `claude-code` | Always Anthropic (`/anthropic`) |
| `codex` | Always OpenAI (`/openai/v1`) |
| `opencode`, `pi` | Chosen by the selector's vendor: `anthropic/...` → `/anthropic`, `openai/...` → `/openai/v1` |
| `gemini`, `acp` | No working proxy provider mapping; see [Live verification status](#live-verification-status) |

In `packages/agent-stage/src/executor.ts`, `modelBaseUrl` falls back to the `/anthropic` route for harnesses not mapped to OpenAI, so a Gemini CLI invocation currently receives an Anthropic-shaped proxy URL.

## Environment variables

### Read by `@agentrail/model-proxy`

These are read in the proxy process only (`packages/model-proxy/src/env.ts`). They are held in memory and never handed to a sandbox.

| Variable | Meaning |
| --- | --- |
| `ANTHROPIC_API_KEY` | Enables the `anthropic` provider |
| `ANTHROPIC_UPSTREAM_URL` | Optional base URL for Anthropic; default `https://api.anthropic.com` |
| `OPENAI_API_KEY` | Enables the `openai` provider |
| `OPENAI_UPSTREAM_URL` | Optional base URL for OpenAI; default `https://api.openai.com` |

A provider is enabled only when its `*_API_KEY` is non-empty. The proxy does not read Gemini or Google API variables.

### Environment the factory gives each harness

A harness never receives a real upstream key. It receives the placeholder key `factory-proxy-placeholder` and a base URL on the local model proxy; the sandbox egress lane swaps the placeholder for the run's scoped `sfrun_` token.

| Harness | Model-related env set by the factory |
| --- | --- |
| Claude Code | `ANTHROPIC_BASE_URL=<proxy>/anthropic`, `ANTHROPIC_API_KEY=factory-proxy-placeholder`; isolation also sets `CLAUDE_CONFIG_DIR` |
| Codex | `OPENAI_API_KEY=factory-proxy-placeholder`; base URL is injected through CLI config (`-c model_providers.factory.base_url=<proxy>/openai/v1`, `wire_api="responses"`, `env_key="OPENAI_API_KEY"`), not `OPENAI_BASE_URL`; isolation sets `CODEX_HOME` |
| OpenCode | If the model routes to OpenAI: `OPENAI_BASE_URL=<proxy>/openai/v1`, `OPENAI_API_KEY=placeholder`; otherwise `ANTHROPIC_BASE_URL=<proxy>/anthropic`, `ANTHROPIC_API_KEY=placeholder`. Also sets inline provider `baseURL` config and `OPENCODE_*`/`XDG_DATA_HOME` isolation variables |
| Pi | Same Anthropic/OpenAI split as OpenCode: either `OPENAI_BASE_URL`/`OPENAI_API_KEY` or `ANTHROPIC_BASE_URL`/`ANTHROPIC_API_KEY`, plus `PI_CODING_AGENT_DIR`, `PI_SKIP_VERSION_CHECK`, `PI_OFFLINE` |
| Gemini CLI | `GEMINI_API_KEY=factory-proxy-placeholder` and `GOOGLE_GEMINI_BASE_URL=<proxy base URL>`; also sets `GEMINI_CLI_HOME` and trust/settings paths. Not currently usable end to end through the proxy |
| ACP | The driver passes only the isolated `HOME`; it does not inject model-proxy credentials or a base URL. Configure model access in the chosen ACP agent |

## Routing OpenAI-compatible local and hosted servers

Ollama, vLLM, LM Studio, LiteLLM, OpenRouter, and similar servers all use the proxy's `openai` provider. Set `OPENAI_API_KEY` to a non-empty value (a real key for hosted services, or any non-empty placeholder such as `ollama` for a local server) and point `OPENAI_UPSTREAM_URL` at the server.

| Server | Example `OPENAI_UPSTREAM_URL` |
| --- | --- |
| Ollama | `http://127.0.0.1:11434/v1` |
| vLLM | `http://127.0.0.1:8000/v1` |
| LM Studio | `http://127.0.0.1:1234/v1` |
| LiteLLM | `http://127.0.0.1:4000/v1` (or the gateway's base URL, including any path prefix) |
| OpenRouter | `https://openrouter.ai/api/v1` |

Sample environment for a local server:

```sh
export OPENAI_API_KEY=ollama
export OPENAI_UPSTREAM_URL=http://127.0.0.1:11434/v1
```

Then choose a harness that uses the OpenAI route and a model with the `openai/` vendor prefix:

```yaml
# .factory/workflows/dev.issue-to-pr.yaml
spec:
  artifacts:
    change: { type: git/change }
  defaults:
    harness: codex
    model: openai/gpt-6.2

  stages:
    - id: implement
      kind: agent
      outputs: [change]
      harness: opencode
      model: openai/qwen2.5-coder
```

`codex` always uses the OpenAI route. `opencode` and `pi` route to OpenAI when the selector begins with `openai/`. `claude-code` cannot be routed to an OpenAI-compatible server.

### How the proxy forwards requests

From `packages/model-proxy/src/proxy.ts`:

- Only these upstream paths are allowed on the `openai` provider:
  - `POST /v1/responses`
  - `POST /v1/chat/completions`
  - `GET /v1/models` and `GET /v1/models/<id>`
- The proxy keeps any path prefix in `OPENAI_UPSTREAM_URL`, but removes a trailing `/v1` when the incoming request path already starts with `/v1/`, so both `http://host:11434` and `http://host:11434/v1` work.
- The proxy replaces the client's placeholder token with `Authorization: Bearer <OPENAI_API_KEY>`.
- The proxy listens on `127.0.0.1` on the coordinator host. A local model server must be reachable from that host; sandboxes reach only the proxy, not the model server directly.
- Run model grants filter by provider prefix, so the selector must start with `openai/`.
- Because the selector schema allows only one slash, an OpenRouter model id that itself contains a slash (for example an `org/model` id) cannot be written directly as `openai/org/model`. Use a slash-free alias or model id, for example through a LiteLLM alias, unless the selector/grant rules change.

## Prices, dollar caps, and token caps

### Token caps

Every run has a run-level token cap: `limits.max_tokens` from the workflow `spec.defaults`, falling back to the factory `spec.defaults`, and otherwise `DEFAULT_RUN_MAX_TOKENS = 50,000,000`. A stage-level `max_tokens` does not change the run cap; it applies only to that stage's lease tokens. The token cap applies regardless of whether any price is configured.

### Dollar caps and `--prices`

Pass a JSON price table to `factory up --agents`:

```sh
factory up --agents --owner <login> --prices .factory-local/prices.json
```

`--prices` requires `--agents`. Prices are USD per million tokens. Keys may be an exact model id, a `vendor/prefix*` pattern, or `"*"` as a fallback for models the table does not name:

```json
{
  "anthropic/claude-sonnet-5-5": { "inputPerMTok": 2, "outputPerMTok": 10 },
  "openai/llama3.1": { "inputPerMTok": 0, "outputPerMTok": 0 },
  "*": { "inputPerMTok": 4, "outputPerMTok": 20 }
}
```

Supported price fields are `inputPerMTok`, `outputPerMTok`, optional `cacheReadPerMTok`, and optional `cacheWritePerMTok`.

A run's `max_cost_usd` is enforced by the model proxy only when both conditions hold:

1. `--prices` supplied a non-empty price table.
2. The run-level limits include `max_cost_usd`, which comes only from the workflow `spec.defaults` or factory `spec.defaults`.

A `max_cost_usd` set on a stage or agent does not become the proxy's run dollar cap; it applies to that attempt's worker request, capped by the run's remaining budget. Without a price table, runs keep only the token cap and `factory up` prints a startup warning.

### Worker estimates

On the coordinator `--prices` continues to configure the model proxy. An independently configured `factory worker --prices <file>` can also estimate cost when a harness reports tokens without a dollar amount. The worker selects one rate for the attempt's provider and model. Harness-reported cost takes precedence. The proxy checks its own reservations. The run budget uses stage usage once and does not add the proxy reservation to it. A stage's numeric cost alone cannot distinguish a provider charge from an estimate. Omit the worker flag if you need only reported charges.

### Unpriced models

The proxy allows unpriced models and fails open for dollar enforcement on them:

- If a workflow sets `max_cost_usd` and uses a model with no matching price, `factory up` warns at startup whether or not a price table was supplied.
- When a price table is supplied, the proxy enforces dollar caps for runs with a budget and warns once per distinct unpriced model when it is used, failing open on dollars for that model while the token cap remains in force.
- Without a price table, the proxy budget has no dollar cap (`maxUsd`), so per-model warnings on use are not issued; only the startup warning and token cap apply.
- To make dollar accounting apply to a free local model, give it an explicit zero price (`inputPerMTok: 0`, `outputPerMTok: 0`) or add a `"*"` fallback.
- If a workflow sets `max_cost_usd` but a stage does not name a model and no `"*"` fallback exists, the startup warning also reports that unspecified-model case.
- When an upstream response omits usage, the proxy still charges the reserved worst case toward limits: estimated input from request size (`bytes / 3`) and the requested output (`max_tokens`, or a default of `16,384`). This keeps token caps enforceable with local servers that do not report usage.

## Live verification status

The capability matrix (`packages/harness/src/capabilities.ts`) records how far each harness driver has been checked against a real CLI. The values in source today are:

| Harness | `verified` marker | What it means |
| --- | --- | --- |
| Claude Code | `recorded` | Tested against recorded fixtures; not live |
| Codex | `docs` | Documented wire format and hand-written fixtures; not live |
| OpenCode | `docs` | Documented format fixtures; not live |
| Pi | `docs` | Documented format fixtures; not live |
| Gemini CLI | `docs` | Inherits the Pi capability baseline; documented wire format and fake CLI; not live |
| ACP | `docs` | Inherits the Gemini capability baseline; fake ACP server; not live |

No harness currently declares `verified: "live"`.

Project-level status from the README and `CHANGELOG.md`:

- The full issue → agent → offline verifier → GitHub App Check Runs → human approval → merged PR loop has not been verified end to end with a real GitHub App.
- Live agent execution through draft PR creation has been exercised with a personal token; separation of duties blocks self-approval in that setup.
- OpenCode and Pi are explicitly listed as not yet run against their live harnesses.
- The public status wording points to `CHANGELOG.md` for the current list of paths that pass on recorded fixtures, fakes, and local Docker but have not run against live services.

### Gemini CLI and the model proxy

The Gemini driver (`packages/harness/src/gemini.ts`) sets `GEMINI_API_KEY` to the placeholder and `GOOGLE_GEMINI_BASE_URL` to the model proxy base URL. However, the model proxy does not currently implement Gemini as a provider or route:

- `packages/model-proxy/src/env.ts` reads only Anthropic and OpenAI credentials and upstream URLs.
- `packages/model-proxy/src/proxy.ts` allows only `/anthropic/...` paths (Anthropic messages, count tokens, models) and `/openai/...` paths (responses, chat completions, models). There is no Gemini native API route.
- `packages/agent-stage/src/harnesses.ts` has no Gemini entry in `defaultHarnessModel` or `harnessModelProvider`; `modelBaseUrl` therefore falls back to `/anthropic` for Gemini.
- `workflowModelGrant` only grants models that begin with a mapped provider prefix (`anthropic/` or `openai/`), so Gemini/Google models are not granted to a run token.

Treat Gemini CLI through the model proxy as unverified and not usable end to end today. The same practical gap applies to ACP, whose driver injects no model-proxy credentials at all.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Proxy refuses with "provider is not configured" | Set the matching `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` on the `factory up` process (or for a local server, any non-empty `OPENAI_API_KEY`) |
| Proxy refuses the model as not allowed for the run | Use a model prefixed with the harness's provider route (`anthropic/...` for Claude Code, `openai/...` for Codex or OpenAI-routed OpenCode/Pi) and check any team policy restricting models |
| Startup warning about `max_cost_usd` and unpriced models | Pass `--prices <file>` with entries for those models, or add a `"*"` fallback; otherwise only the token cap is enforced |
| Local model server cannot be reached | Confirm the server is reachable from the coordinator host and that `OPENAI_UPSTREAM_URL` includes the correct base path |
| OpenAI-compatible server returns an unsupported-path error at the proxy | The proxy allows only `/v1/responses`, `/v1/chat/completions`, and `/v1/models[/<id>]` |
| Claude Code stage cannot use an OpenAI-compatible model | Claude Code always uses the Anthropic route; use `codex`, `opencode`, or `pi` for the OpenAI route |
