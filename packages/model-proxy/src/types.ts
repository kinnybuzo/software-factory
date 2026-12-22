export type Provider = "anthropic" | "openai" | "gemini" | "ollama" | "openai-compatible";

/** Local / self-hosted providers whose unpriced models default to $0 cost and accept omitted API keys. */
export type LocalProvider = "ollama" | "openai-compatible";

/** Returns true when `provider` is a local / self-hosted provider (`ollama` or `openai-compatible`). */
export function isLocalProvider(provider: string | undefined): provider is LocalProvider {
  return provider === "ollama" || provider === "openai-compatible";
}

/** Limits for one run. Tokens count input, cache and output tokens together. */
export interface Budget {
  maxTokens: number;
  maxRequests?: number;
  /**
   * Dollar budget for the run. Enforced for every model present in the registry's price table;
   * behavior for unpriced models depends on `RegistryOptions.unpricedModel` (`"refuse"` by
   * default, or `"allow"` to fail open on dollars while keeping `maxTokens`).
   */
  maxUsd?: number;
}

/** What a run may do through the proxy. The control plane issues one per run. */
export interface RunGrant {
  runId: string;
  providers: Provider[];
  /** Vendor-qualified selectors such as `openai/*`, or legacy bare IDs and prefix patterns. */
  models: string[];
  budget: Budget;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/** Legacy price shape (`inputUsdPerMTok` / `outputUsdPerMTok`). Prefer `ModelPrice` / `PriceTable`. */
export interface Price {
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
  cacheReadUsdPerMTok?: number;
  cacheWriteUsdPerMTok?: number;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Cache creation and cache read tokens (Anthropic). OpenAI includes these in input. */
  cacheTokens: number;
  /** Cache read tokens when reported separately (Anthropic `cache_read_input_tokens`). */
  cacheReadTokens?: number;
  /** Cache write tokens when reported separately (Anthropic `cache_creation_input_tokens`). */
  cacheWriteTokens?: number;
}

export type Outcome =
  | "ok"
  | "cut_budget"
  | "client_closed"
  | "upstream_error"
  | "refused_auth"
  | "refused_provider"
  | "refused_path"
  | "refused_model"
  | "refused_budget"
  | "refused_body"
  | "refused_unconfigured"
  /** For now: the run's spend can't be recorded or checked, or the proxy is stopping (503). */
  | "refused_unavailable";

/**
 * Where a charged usage figure came from.
 * - `reported`: the provider's own final count for the response.
 * - `reserved`: the provider did not report a final count for work it did (or may have done),
 *   so the request's reserved worst case was charged in its place.
 */
export type UsageBasis = "reported" | "reserved";

/** One line of the usage log. Never holds a token or a key. */
export interface UsageRecord {
  ts: number;
  runId: string | null;
  provider: Provider | null;
  model: string | null;
  path: string;
  status: number;
  outcome: Outcome;
  streamed: boolean;
  /** What the run was charged for this request. */
  usage: Usage;
  usageBasis: UsageBasis;
  durationMs: number;
}

export interface RunUsageSummary {
  runId: string;
  requests: number;
  refusals: number;
  tokens: number;
  usd: number;
  revoked: boolean;
  expiresAt: number;
}
