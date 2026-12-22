/**
 * The `AgentStageExecutor` `factory up --agents` hands the scheduler: P1-19's executor, built per
 * attempt over that attempt's egress lane.
 *
 * For each attempt it takes the run's model-proxy token (issued once per run, with the run's
 * limits), opens a lane from the `AgentSandboxes` seam (the sandbox providers, the model proxy as
 * those boxes see it, the egress decision), runs the attempt, and always closes the lane. The
 * token goes to the lane only, never into a request, an event or the sandbox.
 *
 * `factory worker` runs the same executor with the lease's token instead (`token`): the one the
 * coordinator minted for the lease and sent with its assignment (ADR-0014), and the model proxy
 * as it is reached from the worker's host (`modelProxyUrl`, the relay's `/model` on the tailnet).
 */
import {
  type AgentStageDeps,
  defaultHarnesses,
  defaultHarnessModel,
  type HarnessFactory,
  harnessModel,
  leasedExecutor,
  runAgentAttempt,
} from "@agentrail/agent-stage";
import type { Limits } from "@agentrail/contracts";
import type { CatalogEntry } from "@agentrail/judge";
import { type PriceTable, priceFor } from "@agentrail/model-proxy";
import type {
  AgentStageExecutor,
  AgentStageHooks,
  AgentStageOutcome,
  AgentStageRequest,
  CompiledWorkflow,
} from "@agentrail/workflow";
import { type RunTokens, workflowModels } from "./up-model-proxy.ts";
import type { AgentSandboxes } from "./up-sandboxes.ts";

export type LaneExecutorOptions = {
  sandboxes: AgentSandboxes;
  /** The model proxy on loopback, or how to find it when an attempt starts. */
  modelProxyUrl: string | (() => string | undefined);
  judgeCatalog?: readonly CatalogEntry[];
  authorLogin?: string;
  /** Everything the executor needs that doesn't depend on the lane. */
  deps: Omit<AgentStageDeps, "sandboxes" | "modelProxyUrl" | "egress" | "harnesses">;
  /** Solo waits for a saturated Git registry before the sandbox Git-open I/O deadline starts. */
  gitAtCapacity?: () => boolean;
  /** Harness drivers for an attempt. Default: Claude Code and Codex (`defaultHarnesses`). */
  harnesses?: (request: AgentStageRequest) => Readonly<Record<string, HarnessFactory>>;
  /**
   * The attempt's MCP servers (P2-30, wired by P2-39): given the lane's sandboxes, the MCP
   * gateway's servers and the sandboxes bound to the lease's token, or undefined when the
   * attempt's profile names none. `close` ends the binding; it is called whatever happens.
   */
  mcp?: (
    request: AgentStageRequest,
    sandboxes: AgentStageDeps["sandboxes"],
    signal: AbortSignal,
    /** The lease the worker assigned the attempt (`AgentStageHooks.lease`). */
    assignment?: AgentStageHooks["lease"],
  ) => Promise<
    { deps: Pick<AgentStageDeps, "mcpServers" | "sandboxes">; close(): void } | undefined
  >;
} & (
  | {
      tokens: RunTokens;
      /** The run's own limits (the workflow's and the factory's defaults), for its token's budget. */
      runConfig(runId: string): Promise<{ limits: Limits; workflow: CompiledWorkflow }>;
    }
  | {
      /** The attempt's own token (a worker's: its lease's, from the assignment). */
      token(request: AgentStageRequest): Promise<string>;
    }
);

const failed = (code: string, message: string, retryable: boolean): AgentStageOutcome => ({
  kind: "failed",
  error: { code, message },
  retryable,
  usage: { costUsd: 0 },
});

export function laneExecutor(options: LaneExecutorOptions): AgentStageExecutor {
  const harnesses = options.harnesses ?? (() => defaultHarnesses(process.env.FACTORY_ACP_COMMAND));
  return leasedExecutor(async (request, hooks) => {
    let gitCredential = options.deps.gitCredential;
    if (options.gitAtCapacity?.()) {
      const repo = request.repo.slug;
      const registered = await gitCredential(repo, hooks.signal);
      if (!registered.ok)
        return failed("credential_unavailable", "Could not obtain a current git credential", true);
      // Use the credential whose slot we just obtained for the first open. Refreshes
      // continue through the registry, including if setup outlives this token.
      let first = true;
      gitCredential = async (slug, signal) => {
        if (
          first &&
          slug === repo &&
          registered.value.expiresAt > (options.deps.clock ?? Date.now)()
        ) {
          first = false;
          return registered;
        }
        return options.deps.gitCredential(slug, signal);
      };
    }
    let token: string;
    try {
      if ("token" in options) token = await options.token(request);
      else {
        const { limits, workflow } = await options.runConfig(request.runId);
        token = await options.tokens.tokenFor(
          request.runId,
          limits,
          workflowModels(workflow, options.judgeCatalog, options.authorLogin),
        );
      }
    } catch (error) {
      return failed(
        "model_proxy_token",
        `no model proxy token for the run: ${error instanceof Error ? error.message : String(error)}`,
        false,
      );
    }
    const modelProxyUrl =
      typeof options.modelProxyUrl === "string" ? options.modelProxyUrl : options.modelProxyUrl();
    if (!modelProxyUrl)
      return failed("model_proxy_unknown", "the coordinator's model proxy can't be found", true);
    let lane: Awaited<ReturnType<AgentSandboxes["open"]>>;
    try {
      lane = await options.sandboxes.open(
        {
          runId: request.runId,
          stage: request.stage,
          pool: request.pool,
          runToken: token,
          modelProxyUrl,
        },
        hooks.signal,
      );
    } catch (error) {
      return failed(
        "sandbox_lane_failed",
        `can't prepare the sandbox network: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }
    if (!lane.ok) return failed(lane.error.code, lane.error.message, false);
    const { value } = lane;
    let mcp: Awaited<ReturnType<NonNullable<LaneExecutorOptions["mcp"]>>>;
    try {
      mcp = await options.mcp?.(request, value.sandboxes, hooks.signal, hooks.lease);
    } catch (error) {
      await value.close().catch(() => undefined);
      const unsupported = (error as { code?: unknown } | null)?.code === "unsupported";
      return failed(
        "mcp_unavailable",
        `the attempt's MCP servers can't be reached: ${error instanceof Error ? error.message : String(error)}`,
        !unsupported,
      );
    }
    let outcome: AgentStageOutcome;
    let closeFailed = false;
    try {
      const { priceTable, ...deps } = options.deps;
      outcome = await runAgentAttempt(
        {
          ...deps,
          ...attemptPrices(request, priceTable),
          gitCredential,
          sandboxes: mcp?.deps.sandboxes ?? value.sandboxes,
          ...(mcp?.deps.mcpServers ? { mcpServers: mcp.deps.mcpServers } : {}),
          modelProxyUrl: value.modelProxyUrl,
          ...(value.egress ? { egress: value.egress } : {}),
          harnesses: harnesses(request),
        },
        request,
        hooks,
      );
    } finally {
      mcp?.close();
      // A teardown error must not replace the result (or expose provider diagnostics).
      try {
        await value.close();
      } catch {
        closeFailed = true;
      }
    }
    if (closeFailed) {
      return {
        ...outcome,
        notes: [...(outcome.notes ?? []), "The sandbox network lane could not be closed."],
      };
    }
    return outcome;
  });
}

/** Resolve the provider-qualified selector before the harness strips its prefix.
 * Never persist a bare alias across attempts: vendors can reuse the same model id. */
export function attemptPrices(
  request: Pick<AgentStageRequest, "model" | "harness">,
  prices?: PriceTable,
): Pick<AgentStageDeps, "priceTable"> {
  if (!prices) return {};
  const selector = request.model ?? defaultHarnessModel(request.harness);
  const model = harnessModel(selector);
  if (!selector || !model) return {};
  const price = priceFor(prices, selector);
  return price ? { priceTable: { [model]: price } } : {};
}
