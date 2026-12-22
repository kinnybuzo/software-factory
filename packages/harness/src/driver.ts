/**
 * `HarnessDriver`: the contract between the factory and an agent harness
 * running inside a sandbox (architecture plan §5.4).
 *
 * Shaped after T3 Code's `ProviderAdapterV2` (provider-core, commit f9b19a7)
 * in plain TypeScript: promises and async iterables instead of Effect, and
 * errors as values at the boundary.
 *
 * | Plan §5.4 method          | Here                                         |
 * | ------------------------- | -------------------------------------------- |
 * | `capabilities()`          | `driver.capabilities()`                      |
 * | `start(sessionSpec)`      | `driver.start(spec)` then `session.sendTurn` |
 * | `followUp(msg)`           | `session.sendTurn` again                     |
 * | `interrupt()`             | `session.interrupt()`                        |
 * | `exportSession() → bundle`| `session.exportSession()`                    |
 * | `resume(bundle)`          | `driver.resume(bundle, spec)`                |
 * | `usage()`                 | `session.usage()`                            |
 *
 * One stage of kind `agent` (§2.1) maps to one session. A session runs one
 * turn at a time; each turn yields its own event stream and a final result.
 */

import type { ReasoningEffort } from "@agentrail/contracts";
import type { HarnessCapabilities } from "./capabilities.ts";
import type { Cost, HarnessError, HarnessEvent, HarnessKind, TurnStatus, Usage } from "./events.ts";
import type { PermissionPolicy } from "./permission.ts";

export type Result<T, E = HarnessError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export function ok<T>(value: T): { readonly ok: true; readonly value: T } {
  return { ok: true, value };
}

export function err<E>(error: E): { readonly ok: false; readonly error: E } {
  return { ok: false, error };
}

/** Per-model prices in USD per million tokens, used to estimate cost when the harness reports none. */
export type PriceTable = Readonly<
  Record<
    string,
    {
      readonly inputPerMTok: number;
      readonly outputPerMTok: number;
      readonly cacheReadPerMTok?: number;
      readonly cacheWritePerMTok?: number;
    }
  >
>;

export interface SessionSpec {
  /** The run (§2.1) this session works for. Recorded in the bundle; never sent to the model. */
  readonly runId: string;
  /** The stage within the run. */
  readonly stageId: string;
  /** Working directory inside the sandbox, usually the repo checkout. */
  readonly cwd: string;
  /**
   * Base environment for the harness process, from the sandbox (PATH, HOME,
   * LANG, …). It is the whole env: nothing else is inherited. It must not
   * carry raw credentials; see `findRawCredentials`.
   */
  readonly env: Readonly<Record<string, string>>;
  readonly model?: string;
  readonly effort?: ReasoningEffort;
  /**
   * How the harness reaches its model API (§5.6). The base URL points at the
   * factory's egress proxy, which adds the real key on the way out. The box
   * only ever sees `MODEL_PROXY_PLACEHOLDER_KEY`.
   */
  readonly modelProxy?: { readonly baseUrl: string };
  readonly permissions: PermissionPolicy;
  /** Harness isolation from the developer's own config (§5.4). Paths are inside the sandbox. */
  readonly isolation?: {
    /** Run-owned config dir: `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`. */
    readonly configDir?: string;
    /** A generated MCP config; the harness loads only the servers in it. */
    readonly mcpConfigPath?: string;
    /** Rendered plugin or skill dirs (ARR bundles, §5.7). */
    readonly pluginDirs?: readonly string[];
    /** Run-owned directory containing only user-supplied files. */
    readonly inputDir?: string;
  };
  readonly limits?: {
    readonly maxTurns?: number;
    readonly maxBudgetUsd?: number;
    /** Kill the turn after this long with no output. Default 300 000 ms. */
    readonly idleTimeoutMs?: number;
    /** Kill the turn after this long in total. Default: no limit. */
    readonly turnTimeoutMs?: number;
  };
  /** Name of the factory `ask` tool as the harness sees it. Default `mcp__factory__ask`. */
  readonly askTool?: string;
  readonly priceTable?: PriceTable;
}

export interface TurnInput {
  readonly prompt: string;
}

export interface TurnDiagnostics {
  readonly exitCode: number | null;
  readonly exitSignal: string | null;
  readonly malformedLines: number;
  /** Lines that parsed but whose `type` the mapper does not know. Kept as `raw` events and counted. */
  readonly unknownLines: number;
  /** The last few KiB of stderr. Kept for debugging, never put in events. */
  readonly stderrTail: string;
}

export interface TurnResult {
  readonly turn: number;
  readonly status: TurnStatus;
  readonly result?: string;
  /** The harness's session id after this turn. */
  readonly sessionId?: string;
  readonly usage: Usage;
  readonly cost: Cost;
  readonly error?: HarnessError;
  readonly question?: { readonly questionId: string; readonly text: string };
  readonly durationMs: number;
  readonly eventCount: number;
  readonly diagnostics: TurnDiagnostics;
}

export interface TurnRun {
  readonly turn: number;
  /**
   * This turn's events, ending with `turn.completed`. Single consumer:
   * iterate it once. Events are buffered, so starting late loses nothing.
   */
  readonly events: AsyncIterable<HarnessEvent>;
  /** Resolves when the turn ends. Never rejects. */
  readonly result: Promise<TurnResult>;
}

/**
 * What it takes to continue a session later, possibly in a fresh sandbox.
 * Plain JSON, so it can sit in the event log.
 */
export interface ResumeBundle {
  readonly version: 1;
  readonly harness: HarnessKind;
  readonly driver: string;
  readonly runId: string;
  readonly stageId: string;
  /** The harness's own session or thread id. */
  readonly sessionId: string;
  /** Turns completed so far; the next turn is `turns + 1`. */
  readonly turns: number;
  readonly cwd: string;
  /**
   * Files the harness keeps the session in, relative to the config dir. The
   * sandbox layer copies them out at export and back in before resume.
   * Empty when the state lives outside the box.
   */
  readonly stateFiles: readonly string[];
  readonly usage: Usage;
  readonly cost: Cost;
  /**
   * Where the sandbox layer archived the state files' contents after export,
   * so a fresh box can restore them before resume: a content hash in the
   * factory's blob store. Absent when nothing was archived. Drivers never set
   * or read it.
   */
  readonly stateArchive?: { readonly hash: string; readonly mediaType: string };
  /**
   * The question the attempt asked when it paused for input, so the next
   * attempt can quote it alongside the requester's answer even if the session
   * cannot be resumed. Drivers never set or read it.
   */
  readonly pendingQuestion?: {
    readonly questionId: string;
    readonly text: string;
    readonly options?: readonly string[];
  };
}

export interface SessionUsage {
  readonly usage: Usage;
  readonly cost: Cost;
  readonly turns: number;
}

export interface HarnessSession {
  /** The harness's session id, once the first turn has reported it. */
  readonly sessionId: string | undefined;
  /** Starts a turn. Fails with `turn_in_progress` or `session_closed` instead of queuing. */
  sendTurn(input: TurnInput): Result<TurnRun>;
  /**
   * Stops the running turn. Resolves once its `turn.completed` (status
   * `interrupted`) has been emitted, within the driver's interrupt bound,
   * even if the harness ignores signals. A no-op when no turn runs.
   */
  interrupt(): Promise<void>;
  /** Cumulative usage and cost over every turn, including turns before a resume. */
  usage(): SessionUsage;
  /** Fails while a turn runs, or before the harness has reported a session id. */
  exportSession(): Result<ResumeBundle>;
  /** Interrupts any running turn and refuses further turns. */
  close(): Promise<void>;
}

export interface HarnessDriver {
  readonly id: string;
  readonly harness: HarnessKind;
  capabilities(): HarnessCapabilities;
  start(spec: SessionSpec): Promise<Result<HarnessSession>>;
  /** Fails with `resume_mismatch` for a bundle from another harness or driver. */
  resume(bundle: ResumeBundle, spec: SessionSpec): Promise<Result<HarnessSession>>;
}

/**
 * The only value a model key may have inside the sandbox. The egress proxy
 * strips it and adds the real key (§5.6).
 */
export const MODEL_PROXY_PLACEHOLDER_KEY = "factory-proxy-placeholder";

/** Env vars that hold credentials. A sandbox env must not set them to anything but the placeholder. */
export const CREDENTIAL_ENV_VARS: readonly string[] = Object.freeze([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "OLLAMA_API_KEY",
  "OPENAI_COMPATIBLE_API_KEY",
  "E2B_API_KEY",
]);

/** Names of env vars that carry a real-looking credential. Values are never returned. */
export function findRawCredentials(env: Readonly<Record<string, string>>): string[] {
  return CREDENTIAL_ENV_VARS.filter((name) => {
    const value = env[name];
    return value !== undefined && value !== "" && value !== MODEL_PROXY_PLACEHOLDER_KEY;
  });
}
