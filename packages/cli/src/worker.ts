/**
 * `factory worker --coordinator <addr>` (ADR-0014): runs agent attempts for a team's coordinator.
 *
 * | Piece | From |
 * |---|---|
 * | the worker loop | `createWorkerRunner` (@agentrail/workflow): claims with its own ids, its own deadline on two clocks, renewals as heartbeats, reports through a local outbox, attempts handed back at shutdown |
 * | the coordinator | `workerClient` and `leaseBlobs` (@agentrail/sync) over `PeerTransport`: a Unix socket on the coordinator's machine, or the tailnet through factory-net |
 * | its outbox | `fileOutbox` in the state directory: a report waits there while the coordinator is unreachable, and is sent again byte for byte |
 * | agent stages | the same lane executor as `factory up --agents` (up-executor.ts), with the lease's model token from the assignment, and the lease's git session through the runner |
 * | sandboxes | Docker through the egress gateway, SSH pools, or the local provider behind `--dev-unsafe-local-sandbox` (up-sandboxes.ts) |
 * | MCP | worker-mcp.ts (P2-F48): each lease's run token for the coordinator's MCP gateway, from its assignment, added outside the Docker sandbox by this host's front, which forwards through the relay (or, on the coordinator's host, to the gateway's own front) |
 * | previews | up-previews.ts (ADR-0020, P2-41): over the tailnet, each attempt's preview gate on a private socket factory-net publishes on a port of `--preview-ports`; orphans of a dead worker process reaped at startup. Over a Unix socket (team mode without a tailnet) no preview |
 *
 * **Per-lease access** (Wave 3c, P2-R3d H2 and M5). With several slots, a fanout's sibling branches
 * can run here at once under one stage id and attempt number. Each lease's model token and MCP hold
 * are kept by the exact lease id and fence its claim returned, and an attempt reaches them only
 * through the lease the runner assigned it (`AgentStageHooks.lease`), so one branch never gets
 * another's, and one ending or renewing leaves the others alone. Their deadline is the runner's own
 * (`leaseDeadline`, worker-deadline.ts): from each claim's and renewal's send time, less the
 * margin, on both of the clocks the runner is given, so neither outlives the lease the runner
 * works under. An MCP lane also ends with its attempt's signal.
 *
 * It holds no forge credential and no model key: each lease's git session and model token are
 * minted by the coordinator and lapse with the lease, on the clocks of the processes that enforce
 * them. A worker on the coordinator's machine reaches the model proxy directly (its address is in
 * `coordinator.json` beside the socket, read at each attempt, since a restarted coordinator's
 * proxy has a new port); over the tailnet, its sandboxes' git and model traffic goes through
 * factory-net's relay to the coordinator's data plane (`--relay`).
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import {
  type AgentStageDeps,
  createGitSkillFetcher,
  type HarnessFactory,
  runControlPolls,
  runReviewLease,
  type SkillFetcher,
} from "@agentrail/agent-stage";
import type { NodeId } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import { createNetClient, type NetClient, relayGitRemote } from "@agentrail/net";
import type { SandboxProvider } from "@agentrail/sandbox";
import {
  deviceKey,
  type HttpsRelayAccess,
  httpsTransport,
  leaseBlobs,
  type PeerAddress,
  type PeerTransport,
  tailnetTransport,
  unixTransport,
  type WorkerAttemptAccess,
  workerClient,
} from "@agentrail/sync";
import { directoryBlobStore } from "@agentrail/verify";
import {
  type AgentStageExecutor,
  type AgentStageHooks,
  type AgentStageRequest,
  type AttemptAssignment,
  type BlobStore,
  createWorkerRunner,
  fileOutbox,
  type GitProxy,
  instant,
  type LeaseDeadline,
  leaseDeadline,
  type WorkerClocks,
  type WorkerRunner,
  type WorkerService,
  type WorkerWelcome,
} from "@agentrail/workflow";
import { coordinatorInfoBeside, nodeIdFromHost } from "./coordinator-identity.ts";
import { VERSION } from "./main.ts";
import { readDeviceProfile } from "./node.ts";
import { defaultStateDir } from "./up.ts";
import { laneExecutor } from "./up-executor.ts";
import { findFactoryNet } from "./up-git-proxy.ts";
import { startHttpsLeaseRelay } from "./up-https-relay.ts";
import { loadPricesFile } from "./up-model-proxy.ts";
import { wirePreviews } from "./up-previews.ts";
import { type AgentSandboxes, agentSandboxes } from "./up-sandboxes.ts";
import { showAddress } from "./up-serve-workers.ts";
import { mcpScoped } from "./up-wave4-resources.ts";
import type { WorkerArgs } from "./worker-args.ts";
import {
  leaseKey,
  openWorkerMcp,
  type WorkerMcp,
  type WorkerMcpLane,
  type WorkerMcpRoute,
} from "./worker-mcp.ts";

/** The lease the runner assigned an attempt (`AgentStageHooks.lease`). */
export type WorkerLease = AgentStageHooks["lease"];

/** What the executor is built from, for a runtime that replaces it (tests). */
export type WorkerExecutorContext = {
  node: NodeId;
  /** The lease's git session, through the runner (`open` returns the assignment's session). */
  git: GitProxy;
  /** Local first, then the coordinator, under the lease whose request names the blob. */
  blobs: BlobStore;
  /**
   * The model token of exactly `lease` (the attempt's `hooks.lease`), from its assignment, while
   * the lease is live on this host; undefined without one.
   */
  token(lease: WorkerLease): string | undefined;
  /** The model proxy as this host reaches it, when an attempt starts. */
  modelProxyUrl(): string | undefined;
  /**
   * The MCP lane of exactly `lease` (P2-F48), when this worker offers MCP: the binding its
   * sandbox gets on this host's front, closed when `signal` (the attempt's) aborts. Throws when
   * the lease holds no MCP access, or no longer. Close it when the attempt ends.
   */
  mcp?(lease: WorkerLease, signal: AbortSignal): WorkerMcpLane;
};

/** What tests replace. Everything has a production default. */
export type WorkerRuntime = {
  cwd: string;
  out: (text: string) => void;
  err: (text: string) => void;
  /** Resolves with a signal name when the worker should stop. */
  stop: Promise<string>;
  env?: Record<string, string | undefined>;
  /** Replaces the agent stage (tests: a scripted executor). */
  executor?: (context: WorkerExecutorContext) => AgentStageExecutor;
  /** The sandbox providers this worker offers, when `executor` replaces the agent stage. */
  providers?: string[];
  /**
   * Whether this worker offers MCP (P2-F48). Default: when its Docker egress gateway's sandboxes
   * are among its providers (`AgentSandboxes.useMcp`), with a route to the coordinator's gateway
   * (its Unix socket, or `--relay`). Tests with a scripted executor pass `true`.
   */
  mcp?: boolean;
  /** The Docker egress gateway's sandboxes (bin.ts passes `dockerGatewaySandboxes()`). */
  gateway?: AgentSandboxes;
  localProvider?: SandboxProvider;
  harnesses?: (request: AgentStageRequest) => Readonly<Record<string, HarnessFactory>>;
  skills?: SkillFetcher;
  /** Capabilities are advertised only for providers that own these isolated lifecycles. */
  reviewSandbox?(
    assignment: Parameters<typeof runReviewLease>[0],
    signal: AbortSignal,
  ): Promise<Parameters<typeof runReviewLease>[1]>;
  controlDriver?(
    assignment: AttemptAssignment,
    signal: AbortSignal,
  ): Promise<
    Pick<Parameters<typeof runControlPolls>[0], "driver" | "guard" | "remaining"> | undefined
  >;
  /** Replaces the transport to the coordinator. */
  transport?: PeerTransport;
  /**
   * factory-net's API (tests). Default: a client on `--tailnet-socket`. Previews use `whois`,
   * `expose` and `unexpose` too.
   */
  net?: Pick<NetClient, "fetch" | "status" | "whois" | "expose" | "unexpose">;
  /**
   * The clocks the runner times each lease on, and this host's per-lease access with it (its model
   * token and MCP front). Default `Date.now` and `performance.now`.
   */
  clocks?: WorkerClocks;
  /** How long a claim waits at the coordinator (default 25 s). */
  claimWaitMs?: number;
  /** The first backoff after a refused hello or claim (default 1 s). */
  retryMs?: number;
  host?: () => string;
};

export type WorkerStarted = {
  node: NodeId;
  coordinator: PeerAddress;
  runner: WorkerRunner;
  /** What the runner calls: the coordinator's client, with this host's lease bookkeeping. */
  service: WorkerService;
  /** The coordinator's welcome, once it has answered. */
  welcome(): WorkerWelcome | undefined;
  /** Resolves when the loop has stopped (after `close`). */
  done: Promise<void>;
  close(): Promise<void>;
};

const WORKER_FILE = "worker.json";
const HARNESSES = ["claude-code", "codex", "opencode", "pi", "acp", "gemini"];

/** The state directory, private and ignored by git. */
function prepareDir(dir: string) {
  const fresh = !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ignore = join(dir, ".gitignore");
  if (fresh || !existsSync(ignore))
    writeFileSync(ignore, "# A worker's local state (its outbox). Never commit it.\n*\n");
}

/** Its node id on a Unix socket: chosen once per state directory, so two workers never share one. */
function unixNode(stateDir: string, node: string | undefined, host: () => string): NodeId {
  const file = join(stateDir, WORKER_FILE);
  let kept: string | undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { node?: unknown };
    if (typeof parsed.node === "string") kept = parsed.node;
  } catch {
    // First start.
  }
  const chosen =
    node ??
    kept ??
    `${nodeIdFromHost(host()).slice(0, 50)}-w${randomBytes(3).toString("hex")}`.replace(/^-/, "");
  if (chosen !== kept)
    writeFileSync(file, `${JSON.stringify({ node: chosen })}\n`, { mode: 0o600 });
  return chosen;
}

/** What this host keeps for one lease, by its exact id and fence, until the lease ends here. */
type LeaseHeld = {
  leaseId: string;
  fence: Fence;
  /** The runner's deadline for it, from its claim's send and its renewals'. */
  deadline: LeaseDeadline;
  model?: string;
  httpsRelay?: HttpsRelayAccess;
};

const sameFence = (a: Fence, b: Fence) =>
  a.stream === b.stream &&
  a.holder === b.holder &&
  a.epoch === b.epoch &&
  a.generation === b.generation;

export async function startWorker(
  args: WorkerArgs,
  rt: WorkerRuntime,
): Promise<{ ok: true; started: WorkerStarted } | { ok: false; message: string }> {
  const loaded = args.prices ? loadPricesFile(args.prices, rt.cwd) : undefined;
  if (loaded && !loaded.ok)
    return { ok: false, message: `--prices ${args.prices}: ${loaded.error.message}` };
  const env = rt.env ?? process.env;
  const host = rt.host ?? hostname;
  const stateDir = args.stateDir
    ? resolve(rt.cwd, args.stateDir)
    : join(defaultStateDir(rt.cwd), "worker");
  try {
    prepareDir(stateDir);
  } catch (error) {
    return {
      ok: false,
      message: `cannot create the state directory ${stateDir}: ${String(error)}`,
    };
  }
  const coordinator: PeerAddress =
    args.coordinator.transport === "unix"
      ? { transport: "unix", socketPath: resolve(rt.cwd, args.coordinator.socketPath) }
      : args.coordinator;

  // Who this worker is, and how it reaches its coordinator.
  let node: NodeId;
  let transport: PeerTransport;
  let net: Pick<NetClient, "fetch" | "status" | "whois" | "expose" | "unexpose"> | undefined;
  if (coordinator.transport === "unix") {
    node = unixNode(stateDir, args.node, host);
    transport = rt.transport ?? unixTransport({ node });
  } else if (coordinator.transport === "tailnet") {
    net = rt.net ?? createNetClient({ socketPath: resolve(rt.cwd, args.tailnetSocket as string) });
    const status = await net.status();
    const self = status.ok ? status.value.self : undefined;
    if (!self)
      return {
        ok: false,
        message: `factory-net isn't on the tailnet${status.ok ? "" : ` (${status.error.message})`}: start factory-net node first`,
      };
    node = self.hostName;
    transport =
      rt.transport ??
      tailnetTransport({ net, node, ...(coordinator.port ? { port: coordinator.port } : {}) });
  } else {
    try {
      const profile = await readDeviceProfile(stateDir);
      if (profile.origin !== coordinator.origin)
        throw Error("device enrollment belongs to another coordinator");
      node = profile.node;
      transport =
        rt.transport ??
        httpsTransport({
          node,
          key: await deviceKey(stateDir),
          ...(args.caFile && { ca: readFileSync(resolve(rt.cwd, args.caFile)) }),
        });
    } catch (e) {
      return { ok: false, message: `HTTPS worker enrollment: ${String(e)}` };
    }
  }

  // The worker protocol, with each lease's access kept for its attempt, by the exact lease.
  const client = workerClient({ transport, coordinator });
  // The runner's clocks, which this host's lease deadlines are on too.
  const clocks: WorkerClocks = rt.clocks ?? {
    wall: () => Date.now(),
    monotonic: () => performance.now(),
  };
  const at = () => instant(clocks);
  const leases = new Map<string, LeaseHeld>();
  const heldBy = (fence: Fence) => [...leases.values()].filter((h) => sameFence(h.fence, fence));
  /** The lease the runner assigned, while it is live on this host. */
  const liveLease = (lease: WorkerLease) => {
    const held = lease ? leases.get(leaseKey(lease)) : undefined;
    return held && !held.deadline.passed(at()) ? held : undefined;
  };
  let welcomed: WorkerWelcome | undefined;
  /** The runner (built below, once its executor is). */
  let runner: WorkerRunner | undefined;
  /** This host's MCP front, when it offers MCP (opened below, before the first hello). */
  let mcp: WorkerMcp | undefined;
  const forget = (fence: Fence) => {
    for (const held of heldBy(fence)) leases.delete(leaseKey(held));
    mcp?.forget(fence);
  };
  const service: WorkerService = {
    // Everything the client speaks (the preview, session and guidance routes, ADR-0020) reaches
    // the runner; what this host keeps per lease is added below.
    ...client,
    async hello(worker, hello) {
      const r = await client.hello(worker, hello);
      if (r.ok) {
        const first = welcomed === undefined;
        welcomed = r.value;
        if (first) {
          if (args.readyJson)
            rt.out(
              `${JSON.stringify({ event: "ready", node, coordinator: r.value.coordinator, pools: r.value.pools, version: VERSION, ...(mcp ? { mcp: true } : {}) })}\n`,
            );
          rt.out(
            `factory worker: ${node} follows ${r.value.coordinator} at ${showAddress(coordinator)}, serving ${r.value.pools.join(", ")}${r.value.tags.length ? ` (tags ${r.value.tags.join(", ")})` : ""}\n`,
          );
        }
      }
      return r;
    },
    async claim(worker, claim, signal) {
      // The runner reads its clocks just before it calls this, in the same synchronous step: this
      // reading is its send time to within microseconds, so the deadline below is the runner's.
      const sent = at();
      const r = await client.claim(worker, claim, signal);
      // A lease that lapsed here and runs no attempt (a claim never confirmed) is of no use any
      // more. One still running keeps its record until its report, so it says it lapsed.
      const running = new Set(runner?.running().map((a) => a.leaseId));
      for (const [key, held] of leases)
        if (!running.has(held.leaseId) && held.deadline.passed(sent)) leases.delete(key);
      if (r.ok && r.value) {
        const { request, lease } = r.value;
        const access: WorkerAttemptAccess = r.value.access;
        // The runner's deadline for this assignment: the send plus the smaller of what the lease
        // has and its TTL, less the margin, on both clocks. A replayed claim (its first reply came
        // late) replaces it, as the runner's does.
        const deadline = leaseDeadline(lease, sent, sent);
        const relay = (access as WorkerAttemptAccess & { httpsRelay?: HttpsRelayAccess })
          .httpsRelay;
        if (
          coordinator.transport === "https" &&
          (!relay ||
            relay.origin !== args.httpsDataOrigin ||
            relay.grantId !== "dp:" + lease.leaseId)
        ) {
          await client.release(worker, lease.fence, "shutdown");
          return {
            ok: false,
            error: { code: "unavailable", message: "invalid HTTPS relay assignment" },
          };
        }
        const held: LeaseHeld = {
          ...(relay && { httpsRelay: relay }),
          leaseId: lease.leaseId,
          fence: { ...lease.fence },
          deadline,
          ...(access.model ? { model: access.model.token } : {}),
        };
        leases.set(leaseKey(held), held);
        if (access.mcp) mcp?.hold(held, access.mcp, deadline);
        rt.out(
          `factory worker: running ${request.runId} ${request.stage.id} attempt ${request.stage.attempt} (lease ${lease.leaseId})\n`,
        );
      }
      return r;
    },
    async renew(worker, fence) {
      // As the runner does: a reply to this renewal moves the deadline from its send time.
      const sentAt = at();
      const sent = heldBy(fence).map((held) => ({ held, n: held.deadline.sent(sentAt) }));
      const r = await client.renew(worker, fence);
      if (r.ok) {
        const answered = at();
        for (const { held, n } of sent) held.deadline.renewed(n, answered, r.value.ttlMs);
      } else if (r.error.code === "stale_fence" || r.error.code === "not_allowed") forget(fence);
      return r;
    },
    pushes: (worker, fence) => client.pushes(worker, fence),
    async report(worker, fence, report) {
      // The attempt is over: its MCP token isn't needed for its report, or ever again.
      mcp?.forget(fence);
      const r = await client.report(worker, fence, report);
      if (r.ok || r.error.code !== "unavailable") forget(fence);
      if (r.ok)
        rt.out(
          `factory worker: reported ${r.value.leaseId} (${report.outcome.kind}${r.value.duplicate ? ", already recorded" : ""})\n`,
        );
      return r;
    },
    async release(worker, fence, reason) {
      const r = await client.release(worker, fence, reason);
      forget(fence);
      return r;
    },
  };

  // Where this host reaches the model proxy: the relay's `/model`, or the coordinator's own.
  const modelProxyUrl = () => {
    if (args.relay) return `${args.relay}/model`;
    if (args.modelProxy) return args.modelProxy;
    return coordinator.transport === "unix"
      ? coordinatorInfoBeside(coordinator.socketPath)?.modelProxy
      : undefined;
  };

  const local = directoryBlobStore(join(stateDir, "blobs"));
  const remote = leaseBlobs({ transport, coordinator });
  const runnerOf = () => {
    if (!runner) throw new Error("the worker runner isn't built yet");
    return runner;
  };
  // The runner's own adapters: the lease's session, and blobs under the lease.
  const git: GitProxy = {
    open: (request) => runnerOf().gitProxy.open(request),
    pushes: (sessionId) => runnerOf().gitProxy.pushes(sessionId),
    close: (sessionId) => runnerOf().gitProxy.close(sessionId),
  };
  const blobs: BlobStore = {
    put: (content, mediaType) => (runnerOf().blobs() ?? local).put(content, mediaType),
    get: (hash) => (runnerOf().blobs() ?? local).get(hash),
  };
  const sandboxes = agentSandboxes({
    devLocal: args.devUnsafeLocalSandbox === true,
    ...(args.sandbox && { sandbox: args.sandbox }),
    ...(rt.gateway ? { gateway: rt.gateway } : {}),
    env,
    ...(rt.localProvider ? { localProvider: rt.localProvider } : {}),
  });
  const context: WorkerExecutorContext = {
    node,
    git,
    blobs,
    token: (lease) => liveLease(lease)?.model,
    modelProxyUrl,
    mcp(lease, signal) {
      if (!mcp) throw new Error("this worker doesn't offer MCP");
      if (!lease) throw new Error("the attempt names no lease");
      if (!liveLease(lease)) {
        if (leases.has(leaseKey(lease)))
          throw new Error("the lease's MCP access has lapsed on this host");
        throw new Error("the coordinator granted this lease no MCP access");
      }
      return mcp.lane(lease, signal);
    },
  };
  /** The production executor for one attempt, its access bound to the lease the runner assigned. */
  const relays = new Map<string, string>();
  const leaseExecutor = (lease: WorkerLease): AgentStageExecutor =>
    laneExecutor({
      sandboxes,
      modelProxyUrl: () =>
        lease && relays.has(lease.leaseId) ? relays.get(lease.leaseId) + "/model" : modelProxyUrl(),
      async token() {
        const token = context.token(lease);
        if (!token) throw new Error("the coordinator granted this lease no model token");
        return token;
      },
      deps: {
        gitProxy: git,
        ...(loaded ? { priceTable: loaded.value } : {}),
        // The coordinator's git proxy adds the forge credential: a worker never holds one.
        gitCredential: async () => ({
          ok: false,
          error: { code: "credential_unavailable", message: "a worker holds no forge credential" },
        }),
        blobs,
        skills: rt.skills ?? createGitSkillFetcher(),
      } satisfies Omit<AgentStageDeps, "sandboxes" | "modelProxyUrl" | "egress" | "harnesses">,
      ...(rt.harnesses ? { harnesses: rt.harnesses } : {}),
      // An attempt whose profile names MCP servers gets its lease's lane, or fails: it never runs
      // without the tools its profile names (P2-R3a H1). The lane ends with the attempt's signal.
      async mcp(request, laneSandboxes, signal) {
        // With a resolved bundle, as the coordinator scoped the lease's token (ADR-0019 §7).
        if (!mcpScoped(request).profile?.spec.mcp?.length) return undefined;
        const lane = context.mcp?.(lease, signal);
        if (!lane) return undefined;
        try {
          return { deps: lane.sandboxDeps(laneSandboxes), close: () => lane.close() };
        } catch (error) {
          lane.close();
          throw error;
        }
      },
    });
  const execute = rt.executor?.(context);
  const executor: AgentStageExecutor = {
    async run(request, hooks) {
      const lease = hooks.lease;
      const invoke = () => (execute ?? leaseExecutor(lease)).run(request, hooks);
      if (coordinator.transport !== "https") return invoke();
      const access = liveLease(lease)?.httpsRelay;
      const binary = findFactoryNet(env);
      if (!lease || !access || !binary || !args.httpsDataOrigin)
        throw Error("HTTPS lease relay unavailable");
      const relay = await startHttpsLeaseRelay({
        binary,
        deviceKeyFile: join(stateDir, "device-key.pem"),
        node,
        access,
        expectedOrigin: args.httpsDataOrigin,
        signal: hooks.signal,
        ...(args.caFile && { caFile: resolve(rt.cwd, args.caFile) }),
      });
      relays.set(lease.leaseId, relay.loopback);
      try {
        return await invoke();
      } finally {
        relays.delete(lease.leaseId);
        await relay.close();
      }
    },
  };
  const providers = [...(rt.executor ? (rt.providers ?? sandboxes.types) : sandboxes.types)];
  if (providers.length === 0) {
    await sandboxes.close?.();
    return {
      ok: false,
      message:
        "this worker has no sandbox provider: install Docker with the egress gateway image, configure an SSH pool, or (development only) pass --dev-unsafe-local-sandbox",
    };
  }
  // Docker and its gateway images, checked now rather than at the first attempt, as `factory up`
  // does (P2-F73: a missing preview gateway image is named here, not at the first preview).
  if (rt.gateway?.preflight && providers.some((p) => rt.gateway?.types.includes(p)))
    for (const problem of rt.gateway.preflight()) rt.err(`factory worker: ${problem}\n`);
  if (args.devUnsafeLocalSandbox)
    rt.err(
      "factory worker: --dev-unsafe-local-sandbox: agents run on this machine without isolation, as you, with your files and network. Use it only for development.\n",
    );

  // MCP (P2-F48): this host's front, before the first hello, which says so, and before any lane.
  const route: WorkerMcpRoute | undefined =
    coordinator.transport === "unix"
      ? { loopback: true }
      : args.relay
        ? { relay: args.relay }
        : undefined;
  if (route && (rt.mcp ?? sandboxes.useMcp !== undefined))
    try {
      mcp = await openWorkerMcp({ stateDir, route, clocks });
      sandboxes.useMcp?.({ gateway: mcp.gateway, resolveSecret: mcp.resolveSecret });
    } catch (error) {
      mcp = undefined;
      rt.err(
        `factory worker: MCP is off on this worker: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }

  // Previews (ADR-0020): served to the team over the tailnet only. A worker on a Unix socket is
  // team mode without a tailnet, where loopback isn't the owner, so it serves none. What a dead
  // worker process of this node left published goes first.
  let previews: ReturnType<typeof wirePreviews>;
  try {
    previews = wirePreviews({
      mode: coordinator.transport === "tailnet" ? "tailnet" : "team",
      ...(args.previewPorts ? { previewPorts: args.previewPorts } : {}),
      ...(net ? { net } : {}),
      node,
      configDir: rt.cwd,
    });
  } catch (error) {
    await Promise.allSettled([sandboxes.close?.(), mcp?.close()]);
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  await previews
    ?.reapOrphans()
    .catch((error: unknown) =>
      rt.err(
        `factory worker: couldn't unpublish an old preview: ${error instanceof Error ? error.message : String(error)}\n`,
      ),
    );

  runner = createWorkerRunner({
    service,
    worker: node,
    executor,
    hello: {
      protocol: 1,
      attachments: true,
      version: VERSION,
      pools: args.pools,
      providers,
      harnesses: HARNESSES,
      ...(coordinator.transport === "https" && { httpsRelay: 1 as const }),
      capacity: { agents: args.capacity },
      ...(rt.reviewSandbox && previews && { reviewPreview: true }),
      ...(rt.controlDriver && { commandControl: true }),
      ...(mcp ? { mcp: true } : {}),
    },
    ...(rt.reviewSandbox &&
      previews && {
        runReview: async (assignment, firstSend, answerSend, signal) => {
          const box = await rt.reviewSandbox!(assignment, signal);
          await runReviewLease(assignment, box, {
            firstSend,
            answerSend,
            clocks,
            signal,
            service,
            publish: previews!.publish,
            onError: (e) => rt.err(String(e) + "\n"),
          });
        },
      }),
    ...(rt.controlDriver && {
      controlAttempt: async (assignment, signal) => {
        const lane = await rt.controlDriver!(assignment, signal);
        if (!lane) return;
        const fence = assignment.lease.fence;
        await runControlPolls({
          ...lane,
          signal,
          async poll(after, waitMs, signal) {
            const r = await client.controlPoll!(node, fence, after, waitMs, signal);
            if (!r.ok) throw Error(r.error.code);
            return r.value;
          },
          async reply(message) {
            const r = await client.controlReply!(node, fence, message);
            if (!r.ok) throw Error(r.error.code);
          },
        });
      },
    }),
    outbox: fileOutbox(join(stateDir, "outbox")),
    leaseBlobs: { local, remote },
    ...(coordinator.transport === "https"
      ? {
          gitRemote: (url: string, leaseId: string) => {
            const relay = relays.get(leaseId);
            if (!relay) throw Error("HTTPS lease relay unavailable");
            return relayGitRemote(url, relay);
          },
        }
      : args.relay
        ? { gitRemote: (url: string) => relayGitRemote(url, args.relay as string) }
        : {}),
    clocks,
    ...(previews ? { previews: previews.publish } : {}),
    ...(rt.claimWaitMs === undefined ? {} : { claimWaitMs: rt.claimWaitMs }),
    ...(rt.retryMs === undefined ? {} : { retryMs: rt.retryMs }),
    onError: (error) =>
      rt.err(`factory worker: ${error instanceof Error ? error.message : String(error)}\n`),
  });
  const stop = new AbortController();
  const done = runner
    .run(stop.signal)
    .finally(() => Promise.allSettled([sandboxes.close?.(), mcp?.close()]));
  let closing: Promise<void> | undefined;
  return {
    ok: true,
    started: {
      node,
      coordinator,
      runner,
      service,
      welcome: () => welcomed,
      done,
      close() {
        closing ??= (async () => {
          stop.abort();
          await done;
        })();
        return closing;
      },
    },
  };
}

/** Runs `factory worker` until `rt.stop` resolves. Returns the exit code. */
export async function worker(args: WorkerArgs, rt: WorkerRuntime): Promise<number> {
  const result = await startWorker(args, rt);
  if (!result.ok) {
    rt.err(`factory worker: ${result.message}\n`);
    return 1;
  }
  const s = result.started;
  rt.out(
    `factory worker: ${s.node} connecting to ${showAddress(s.coordinator)}. Press Ctrl+C to stop.\n`,
  );
  const signal = await Promise.race([rt.stop, s.done.then(() => "stopped")]);
  rt.out(`factory worker: ${signal}, handing running attempts back\n`);
  await s.close();
  rt.out("factory worker: stopped\n");
  return 0;
}
