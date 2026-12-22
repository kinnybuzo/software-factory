import type { NodeId, StageInstance } from "@agentrail/contracts";
import type { StoreTransaction } from "@agentrail/store";
import type { Result, WorkerHello, WorkerRefusal, WorkerWelcome } from "../contract.ts";
import { MCP_PROVIDER, poolRunsMcp } from "../decide.ts";
import { agentPool } from "../dispatch-request.ts";
import { branchResources } from "../loop.ts";
import { agentAttempts, type RunView } from "../state.ts";
import { type DispatchContext, kick } from "./context.ts";
import { DEFAULT_DENY, type WorkerGrant } from "./options.ts";
import { ok, refuse } from "./refusals.ts";

/** One admission slot per attempt: a run's, or one of its fanout branches'. */
export const slotOf = (runId: string, stage: StageInstance) =>
  stage.branch === undefined
    ? runId
    : (branchResources(runId, stage)?.leaseKey ?? `${runId}/${stage.branch}`);

export type MatchingGrant = Pick<WorkerGrant, "pools" | "tags" | "trusted">;

function offeredPools(hello: WorkerHello, grant: MatchingGrant) {
  const offered = Array.isArray(hello.pools) ? hello.pools : [];
  return grant.pools === "*" ? offered : offered.filter((p) => grant.pools.includes(p));
}

/**
 * Whether `pool` is one this worker may serve now: the pools it was welcomed for, intersected
 * with the grant the transport proved for this very call (H8), so a pool removed from its grant
 * after hello is never claimed from. An MCP attempt also needs a worker whose hello says `mcp`,
 * or the local worker (`LOCAL_GRANT`, the only trusted grant: it shares the coordinator's
 * process and so its MCP bindings). And MCP runs only in a Docker sandbox behind the egress
 * gateway (P2-R3d M6): the pool must offer Docker, and so must the worker. A worker's `mcp`
 * says its Docker front started; a machine offering SSH as well never runs MCP over SSH.
 */
function mismatch(
  grant: MatchingGrant,
  said: { hello: WorkerHello; pools: readonly string[] },
  pool: ReturnType<typeof agentPool>,
  kind: "review" | "agent" = "agent",
): string | undefined {
  const pools = said.pools;
  if (!pools.includes("*") && !pools.includes(pool.name))
    return `Worker does not offer pool ${pool.name}.`;
  if (grant.pools !== "*" && !grant.pools.includes(pool.name))
    return `Worker grant does not include pool ${pool.name}.`;
  const tags = pool.spec?.worker_tags ?? [];
  if (grant.tags !== "*" && !tags.every((t) => grant.tags.includes(t)))
    return `Pool ${pool.name} requires worker tags: ${tags.join(", ")}.`;
  const providers = said.hello.providers;
  if (
    !providers.includes("*") &&
    !(pool.spec?.providers ?? []).some((p) => providers.includes(p.type))
  )
    return `Pool ${pool.name} needs a provider in common with the worker (${providers.join(", ")}).`;
  const harnesses = said.hello.harnesses;
  if (kind === "agent" && !harnesses.includes("*") && !harnesses.includes(pool.harness))
    return `Worker does not offer harness ${pool.harness}.`;
  if (!pool.mcp) return;
  // An attempt whose profile names MCP servers (Wave 3b): only a worker whose sandboxes reach
  // the coordinator's MCP gateway, as its hello says, or the coordinator's own local worker,
  // and only through Docker, in a pool and on a worker that both offer it (P2-R3d M6).
  const docker = providers.includes("*") || providers.includes(MCP_PROVIDER);
  if (!(poolRunsMcp(pool.spec) && docker && (said.hello.mcp === true || grant.trusted)))
    return "The stage profile names MCP servers and requires an MCP-enabled Docker worker.";
}

export function fits(
  grant: WorkerGrant,
  said: { hello: WorkerHello; pools: readonly string[] },
  pool: ReturnType<typeof agentPool>,
  kind: "review" | "agent" = "agent",
) {
  return mismatch(grant, said, pool, kind) === undefined;
}

/** Check the current attempts (including a pinned pool), or the next agent stage while
 * waiting. A hold is rechecked against the actual attempts as the run advances. */
export async function ineligibleFor(
  context: DispatchContext,
  view: RunView,
  grant: MatchingGrant,
  hello: WorkerHello,
) {
  const { engine } = context;
  if (!(await engine.loadConfig(view.configDigest))) return "Run configuration is unavailable.";
  if (
    !grant.trusted &&
    !hello.attachments &&
    context.options.requestOptions?.hasAttachments?.(view.workItem)
  )
    return "The run has attachments and requires an input-capable worker.";
  const said = { hello, pools: offeredPools(hello, grant) };
  const attempts = agentAttempts(view);
  if (attempts.length === 0) {
    const stages = engine.config(view.configDigest)?.definition.spec.stages ?? [];
    const current = ("stage" in view.current && view.current.stage?.id) || view.cursor;
    const start = Math.max(
      0,
      stages.findIndex((s) => s.id === current),
    );
    const stage = stages.slice(start).find((s) => s.kind === "agent" || s.kind === "fanout");
    if (!stage) return "The run has no remaining agent stage.";
    attempts.push({
      kind: "agent",
      phase: "ready",
      stage: {
        id: stage.id,
        attempt: 1,
        ...(stage.kind === "fanout" && { branch: "b1" }),
      },
    });
  }
  for (const attempt of attempts) {
    const reason = mismatch(grant, said, agentPool(engine, view, attempt));
    if (reason) return reason;
  }
}

/** Serialized admission is shared by attempts and review sandboxes. Durable review slots
 * count after a coordinator restart until the sweep confirms their destruction. */
export function reserve(
  context: DispatchContext,
  key: string,
  pool: ReturnType<typeof agentPool>,
  worker: string,
  exclusive = false,
  priorityAvailable?: () => Promise<boolean>,
): Promise<(() => void) | undefined> {
  const { granting } = context;
  const run = context.admitting.then(async () => {
    if (granting.has(key) || (priorityAvailable && !(await priorityAvailable()))) return;
    const slots = new Map<string, { pool: string; worker?: string; exclusive?: boolean }>(granting);
    for (const r of await context.records.open())
      slots.set(slotOf(r.runId, r.stage), {
        pool: r.pool,
        worker: r.worker,
        exclusive: !!r.request.runner.spec.exclusive,
      });
    const reviews = (await context.core.projections(""))
      .reviewQueue as unknown as import("../decide/review-previews.ts").ReviewRecord[];
    for (const r of reviews)
      if (r.pool && r.fence)
        slots.set(`review:${r.reviewId}`, {
          pool: r.pool,
          worker: r.fence.holder,
          exclusive: !!r.exclusive,
        });
    const occupied = [...slots.values()];
    if (
      pool.limit !== undefined &&
      occupied.filter((x) => x.pool === pool.name).length >= pool.limit
    )
      return;
    const onWorker = occupied.filter((x) => x.worker === worker);
    const mixed =
      key.startsWith("review:") || [...slots.keys()].some((k) => k.startsWith("review:"));
    if (
      (key.startsWith("review:") && slots.has(key)) ||
      onWorker.some((x) => x.exclusive) ||
      (exclusive && onWorker.length) ||
      (mixed && onWorker.length >= (context.welcomed.get(worker)?.hello.capacity.agents ?? 0))
    )
      return;
    const slot = { pool: pool.name, worker, exclusive };
    granting.set(key, slot);
    // Released once, by this reservation only: a later one for the attempt is never dropped.
    return () => {
      if (granting.get(key) === slot) granting.delete(key);
    };
  });
  context.admitting = run.catch(() => {});
  return run;
}

/**
 * The worker's grant as it stands now (H8): asked again through the transport (`GrantCheck`).
 * Only a worker that isn't behind the relay (this process's own, a Unix socket's: the grant is
 * the listener's configuration) may be admitted without one, and keeps the grant its call
 * proved. A tailnet peer's grant is the directory's, which changes with no call of its own, so
 * without a check its claims are refused, never assigned under a cached grant (R1a-H8).
 */
export async function grantNow(
  context: DispatchContext,
  worker: NodeId,
): Promise<Result<WorkerGrant, WorkerRefusal>> {
  const { heartbeatMs, onError, grants } = context;
  const admitted = grants.get(worker);
  if (!admitted) return refuse("not_allowed", `${worker} holds no worker grant here.`);
  const { check } = admitted;
  if (!check) {
    if (!admitted.grant.relay) return ok(admitted.grant);
    return refuse(
      "not_allowed",
      `${worker} reaches this coordinator over the tailnet, and its grant can't be proved again here, so it is assigned nothing.`,
    );
  }
  let now: WorkerGrant | undefined | "unavailable";
  try {
    now = await check.ask(check.proof);
  } catch (error) {
    onError(error);
    now = "unavailable";
  }
  if (now === "unavailable")
    return refuse("unavailable", `${worker}'s grant can't be checked now.`, {
      retryAfterMs: heartbeatMs,
    });
  if (now === undefined) return refuse("not_allowed", `${worker} no longer holds a worker grant.`);
  return ok(now);
}

/**
 * The worker `runId` is held for (`heldFor`, R3e N1), read in `tx` when one is given: undefined
 * when none, `null` when the lookup failed, which holds it for nobody.
 */
export async function holderOf(
  context: DispatchContext,
  runId: string,
  tx?: StoreTransaction,
): Promise<NodeId | null | undefined> {
  const { options, onError } = context;
  if (!options.heldFor) return undefined;
  try {
    return (await (tx ? options.heldFor(runId, tx) : options.heldFor(runId))) ?? undefined;
  } catch (error) {
    onError(error);
    return null;
  }
}

/**
 * Whether a hold keeps `worker`'s claim (cut to `target`, or for any run) from `runId`'s
 * attempts (R3e N1): only the held worker's `claimRun` for that run takes them.
 */
export const heldAway = (
  holder: NodeId | null | undefined,
  runId: string,
  worker: NodeId,
  target: string | null | undefined,
) => holder !== undefined && (holder === null || target !== runId || worker !== holder);

export async function welcomeWorker(
  context: DispatchContext,
  worker: NodeId,
  hello: WorkerHello,
): Promise<Result<WorkerWelcome, WorkerRefusal>> {
  const { options, engine, core, clock, ttl, heartbeatMs, grants, welcomed } = context;
  const grant = grants.get(worker)?.grant;
  if (!grant) return refuse("not_allowed", `${worker} holds no worker grant here.`);
  if (hello.protocol !== 1)
    return refuse(
      "not_allowed",
      `This coordinator speaks worker protocol 1, not ${hello.protocol}.`,
    );
  const authority = await core.authority();
  if (authority.state !== "coordinator")
    return refuse("not_coordinator", "This node is a replica.", {
      ...(authority.following ? { coordinator: authority.following.coordinator } : {}),
    });
  // A person's machine runs nothing whose sandbox could reach the browser API as its owner.
  const providers = Array.isArray(hello.providers) ? hello.providers : [];
  const open = providers.filter((p) => !DEFAULT_DENY.has(p));
  if (grant.person && open.length > 0)
    return refuse(
      "not_allowed",
      `A person's own machine may offer only default-deny sandbox providers (docker, ssh), not ${open.join(", ")}; use a tagged node.`,
    );
  // Pools and tags come from the grant, never from hello (H8).
  const pools = offeredPools(hello, grant);
  if (pools.length === 0)
    return refuse("not_allowed", `${worker}'s grant allows none of the pools it offers.`);
  welcomed.set(worker, { hello, pools });
  kick(context);
  const welcome: WorkerWelcome = {
    coordinator: options.node ?? engine.options.node,
    epoch: authority.authority.epoch,
    pools,
    tags: grant.tags === "*" ? [] : [...grant.tags],
    leaseTtlMs: ttl,
    heartbeatMs,
    serverTime: clock(),
  };
  return ok(welcome);
}
