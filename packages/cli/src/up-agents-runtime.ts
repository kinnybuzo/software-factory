import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RejectionNotice, reader } from "@agentrail/intake";
import { blobPolicies, type TeamOptions } from "@agentrail/server";
import { slackWebApi, type WebSocketLike } from "@agentrail/slack";
import {
  type BlobStore,
  contextReservations,
  type createScheduler,
  type Effector,
  type WorkflowCoordinator,
  type workflowEngine,
} from "@agentrail/workflow";
import { intakeCel, type loadAgentsConfig, workflowsResponse } from "./up-agents-config.ts";
import { runEvents, type wireAgentEffectors } from "./up-agents-effectors.ts";
import {
  DRAIN_MS,
  FactoryUnavailable,
  gated,
  gatedTeam,
  type InputGate,
  notReady,
  routed,
  unavailable,
} from "./up-agents-input.ts";
import type { AgentsInput, AgentsRuntime, AgentsStarted } from "./up-agents-types.ts";
import type { wireContext } from "./up-context.ts";
import type { wireContextPrompt } from "./up-context-prompt.ts";
import { conversations } from "./up-conversations.ts";
import {
  factoryTailnetGitRelay,
  listenRemoteFactoryMcp,
  wireFactoryMcp,
} from "./up-factory-mcp.ts";
import type { CoordinatorTools } from "./up-factory-mcp-tools.ts";
import { wireFindings } from "./up-findings.ts";
import { githubCommentCoordinator } from "./up-intake-github.ts";
import { intakeWithReplies } from "./up-intake-replies.ts";
import type { wireLocalEffectors } from "./up-local-agents.ts";
import { LOCAL_REPO } from "./up-local-git.ts";
import type { wireMcp } from "./up-mcp.ts";
import type { ModelProxy } from "./up-model-proxy.ts";
import { approvalLookup, wirePeople } from "./up-people.ts";
import type { wirePolicy } from "./up-policy.ts";
import { createReviewBridge } from "./up-reviews.ts";
import {
  type directoryNow,
  type ServingWorkers,
  type serveWorkersMcp,
  startServeWorkers,
  teamOptions,
} from "./up-serve-workers.ts";
import { runTelemetry } from "./up-telemetry.ts";
import { threadFiles } from "./up-thread-files.ts";
import { budgetSnapshot, factoryBudgets } from "./up-wave4-budgets.ts";
import type { LiveSessions } from "./up-wave4-sessions.ts";
import { previewRange } from "./up-wave4-wiring.ts";
import type { webOidc } from "./up-web-oidc.ts";
import { wireWebTls } from "./up-web-tls.ts";

const fail = (message: string): never => {
  throw new Error(message);
};

/**
 * Runs `work` now, then again `ms` after each run ends, until the returned function is called.
 * A failed run is reported to `warn` and the loop goes on. One timer handle is held at a time,
 * so a loop that runs for weeks keeps no more than one that ran once.
 */
export function every(
  ms: number,
  work: () => Promise<unknown>,
  warn: (message: string) => void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  const loop = async () => {
    try {
      await work();
    } catch (error) {
      warn(error instanceof Error ? error.message : String(error));
    }
    if (!cancelled) timer = setTimeout(loop, ms);
  };
  void loop();
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}

export function agentSessionOptions(sessions: Pick<LiveSessions, "session">, team: boolean) {
  return {
    session: sessions.session,
    // All agent frames feed restricted transcripts, including buffered frames
    // delivered while a run advances past its agent stage.
    ...(team && { sessionRestricted: async () => true }),
  };
}

const REJECTION: Record<string, string> = {
  requester_not_admitted:
    "The factory didn't start work on this issue: whoever labels or assigns an issue for the factory needs write access to the repository.",
  requester_unknown:
    "The factory didn't start work on this issue: it couldn't tell who labelled or assigned it.",
};

/** Recover leases, open listeners, and return the controls for the coordinator's loops. */
export async function startAgentsRuntime(
  input: AgentsInput,
  config: Awaited<ReturnType<typeof loadAgentsConfig>>,
  runtime: {
    directory: ReturnType<typeof directoryNow>;
    oidc?: Awaited<ReturnType<typeof webOidc>>;
    env: NonNullable<AgentsRuntime["env"]>;
    now: () => number;
    engine: ReturnType<typeof workflowEngine>;
    coordinator: WorkflowCoordinator;
    scheduler: ReturnType<typeof createScheduler>;
    intakeStop: AbortController;
    readBack: ReturnType<typeof reader> | undefined;
    soloIdentities?: Record<string, AgentsInput["owner"]>;
    ensureSoloIdentities?: () => Promise<boolean>;
    gate: InputGate;
    blobs: BlobStore;
    modelProxy: ModelProxy;
    stopProxies: () => Promise<void>;
    mcp: Awaited<ReturnType<typeof wireMcp>> | undefined;
    workerMcp: ReturnType<typeof serveWorkersMcp> | undefined;
    mcpTools: CoordinatorTools;
    contextService: ReturnType<ReturnType<typeof wireContext>["attach"]>;
    policyService: ReturnType<ReturnType<typeof wirePolicy>["attach"]>;
    policyImpact: NonNullable<NonNullable<AgentsStarted["server"]["wave4"]>["policyImpact"]>;
    contextPrompt: ReturnType<typeof wireContextPrompt>;
    sessions: LiveSessions;
    effectors: ReturnType<typeof wireAgentEffectors> | ReturnType<typeof wireLocalEffectors>;
  },
): Promise<AgentsStarted> {
  let factoryMcp: ReturnType<typeof wireFactoryMcp> | undefined;
  const { args, rt, source, owner, warn } = input;
  const {
    factory,
    factoryDir,
    factoryDoc,
    configured,
    intakeSources,
    integrations,
    transport,
    plan,
    sandboxes,
    pools,
    connection,
    host,
    bot,
    repos,
    pushWiring,
  } = config;
  const {
    directory,
    oidc,
    env,
    now,
    engine,
    coordinator,
    scheduler,
    intakeStop,
    readBack,
    soloIdentities: providedSoloIdentities,
    ensureSoloIdentities,
    gate,
    blobs,
    modelProxy,
    stopProxies,
    mcp,
    workerMcp,
    contextService,
    policyService,
    policyImpact,
    contextPrompt,
    sessions,
    effectors: { effectors, checks, setBaseUrl },
  } = runtime;

  // 9. Intake: issues and schedules into the coordinator; rejections as a comment.
  const comment = effectors.find((e) => e.name === "github.comment") as Effector;
  let intake: ReturnType<typeof intakeWithReplies> | undefined;
  try {
    if (connection)
      intake = intakeWithReplies({
        ...connection,
        repliesPath: join(input.stateDir, `intake-replies-${encodeURIComponent(host)}.json`),
        monotonic: rt.coreMonotonic ?? (() => performance.now()),
        cursorPath: join(input.stateDir, `work-intake-${encodeURIComponent(host)}.json`),
        now,
        onError: warn,
        coordinator,
        // A team's issue requester is the directory user their GitHub id is bound to (P2-F64,
        // R3d H1), so their own MCP grants and Slack's separation of duties find them.
        ...(plan ? { requesterDirectory: directory } : {}),
        sources: intakeSources,
        ...(factoryDoc?.spec?.intake?.admission
          ? { admission: factoryDoc.spec.intake.admission }
          : {}),
        repos,
        botLogin: bot.login,
        cel: intakeCel,
        async notifyRejected(notice: RejectionNotice) {
          const result = await comment.apply(
            {
              runId: "intake",
              stage: { id: "intake", attempt: 1 },
              idempotencyKey: `intake:${notice.deliveryId}`
                .replace(/[\s<>]/g, "_")
                .replace(/-{2,}/g, "-"),
              effect: "github.comment",
              workItem: {
                id: "w_intake",
                title: `Issue #${notice.number}`,
                source: { type: "github.issue", externalId: `#${notice.number}`, url: notice.url },
                requester: { kind: "user", id: notice.requester ?? "unknown" },
                domain: "software",
                repo: notice.repo,
                createdAt: new Date(now()).toISOString(),
              },
              params: {
                number: notice.number,
                body:
                  REJECTION[notice.reason] ??
                  `The factory didn't start work on this issue (${notice.reason}).`,
              },
            },
            intakeStop.signal,
          );
          if (!result.ok) throw new Error(result.error.message);
        },
      });
  } catch (error) {
    // An intake source the poller can't use: stop what already started, then report it.
    await stopProxies();
    return fail(`intake: ${error instanceof Error ? error.message : String(error)}`);
  }

  // 10. GitHub reviews into approvals: a team's through its directory, the lookup Slack uses too.
  const soloIdentities = providedSoloIdentities ?? { [owner.id.toLowerCase()]: owner };
  const reviews =
    readBack &&
    createReviewBridge({
      get: readBack.get,
      host,
      runs: engine,
      coordinator,
      identities: soloIdentities,
      ...(!plan && ensureSoloIdentities ? { ensureIdentities: ensureSoloIdentities } : {}),
      ...(plan ? { directory } : {}),
      now,
      onWarning: warn,
    });

  const telemetry = runTelemetry({
    env,
    runEvents: (runId) => runEvents(source, runId),
    version: input.version,
    ...(rt.telemetryFetch ? { fetch: rt.telemetryFetch } : {}),
    onWarning: warn,
  });
  // Path reservations (P2-40b): a partitioned fanout's branch takes its partition's paths in the
  // context domain before its lease is recorded, and holds them with the lease. Given before the
  // startup sweep, so the sweep releases what a lease that ended while this process was down held.
  scheduler.workers.reserveThrough(contextReservations(contextService, { clock: now }));
  // The preview range (`--preview-ports`), in solo mode too: a preview's URL is recorded only on a
  // port of it. The default range is the dispatcher's own.
  const previewPorts = previewRange(args.previewPorts);
  if (previewPorts) scheduler.workers.previewsOn(previewPorts);

  // 11. `--serve-workers`: sweep the lease table, then open the data plane and the listeners
  // (ADR-0018's startup steps 2 and 3). The loops start after them, in `start`.
  let serving: ServingWorkers | undefined;
  if (plan) {
    try {
      if (rt.reviews) scheduler.workers.reviews.configure(rt.reviews);
      if (rt.control) {
        scheduler.workers.control.configure(rt.control);
        modelProxy.useCredentialLane?.(scheduler.workers.control.enterCredentialLane);
        mcp?.useCredentialLane(scheduler.workers.control.enterCredentialLane);
      }
      serving = await startServeWorkers({
        plan,
        stateDir: input.stateDir,
        engine,
        scheduler,
        store: input.store,
        source,
        blobs,
        owner,
        ...(args.factoryMcpOrigin && {
          remoteLeaseExpiry: async (id, peer) => factoryMcp?.remoteLeaseExpiry(id, peer),
        }),
        pools: [...pools.keys()],
        modelProxyUrl: modelProxy.url,
        heartbeatMs: Math.max(1000, rt.heartbeatMs ?? Math.floor((rt.leaseTtlMs ?? 60_000) / 3)),
        log: (line) => warn(line),
        warn,
        ...(workerMcp ? { mcp: workerMcp } : {}),
      });
    } catch (error) {
      intakeStop.abort();
      await intake?.close().catch(() => undefined);
      await stopProxies();
      await telemetry.close();
      return fail(`can't serve workers: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    // Solo mode's startup sweep (P2-R3a M7), as a team's coordinator sweeps before its listeners:
    // a lease that ran out while this factory was down is reclaimed, and every lease no longer
    // live loses its access, before any input (webhooks, the web app, /mcp) is admitted.
    try {
      const sweep = () => scheduler.workers.sweep();
      await (rt.startupSweep ? rt.startupSweep(sweep) : sweep());
    } catch (error) {
      intakeStop.abort();
      await intake?.close().catch(() => undefined);
      await stopProxies();
      await telemetry.close();
      return fail(
        `can't recover the leases: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // The web app on the tailnet (`--web-port`), behind factory-net, answering only its own names.
  // Over HTTPS when `integrations.web.https` says where its certificate comes from (P2-F55): web
  // push on phones needs a secure origin.
  let webTailnet: NonNullable<TeamOptions["tailnet"]> | undefined;
  let webOrigin: string | undefined;
  if (plan?.tailnet && args.webPort !== undefined) {
    try {
      const web = await wireWebTls({
        net: plan.tailnet.net,
        stateDir: input.stateDir,
        port: args.webPort,
        configDir: factoryDir,
        ...(configured?.web?.https ? { https: configured.web.https } : {}),
      });
      webTailnet = web.listener;
      webOrigin = web.origin;
    } catch (error) {
      await serving?.close();
      intakeStop.abort();
      await intake?.close().catch(() => undefined);
      await stopProxies();
      await telemetry.close();
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  // 11b. People (P2-31) and push intake (P2-34), once the coordinator and the team's listeners
  // exist. Browser links use the external origin when configured, otherwise the listener origin.
  const listenerOrigin = webOrigin ?? `http://127.0.0.1:${args.port}`;
  const webBaseUrl = args.webOrigin ?? listenerOrigin;
  // HTTPS is for the tailnet web app only: say so rather than leave mobile push off unexplained.
  if (configured?.web?.https && !webTailnet)
    warn(
      plan?.tailnet
        ? "integrations.web.https: no tailnet web app to serve over HTTPS; pass --web-port so phones can use web push"
        : "integrations.web.https: only a team's coordinator on the tailnet (--serve-workers with --web-port) serves the web app over HTTPS; this factory's stays on loopback HTTP, so phones can't use web push",
    );
  if (integrations.slack && !plan)
    warn(
      "Slack: a solo factory's Slack app knows nobody (only a team's directory links Slack accounts, after factory team init on a --serve-workers coordinator), so its cards, commands and mentions come from people it doesn't admit",
    );
  if (integrations.slack && plan && !webTailnet && !args.webOrigin)
    warn(
      "Slack: its cards and the link page point at this machine's loopback web app; pass --web-port so teammates can open them over the tailnet",
    );
  const channelCoordinator = routed(coordinator, engine, gate);
  const { threads, botUser, optedIn } = config;
  const acceptFiles = threads?.attachments && threads.attachments !== "off";
  if (acceptFiles && plan && optedIn.size)
    warn(
      "Thread uploads require workers that advertise attachment support. Jobs with files wait until a compatible worker connects.",
    );
  if (acceptFiles && config.web !== "https://github.com")
    warn("GitHub attachments require github.com. Enterprise image origins are not configured.");
  const chats = threads?.workflow
    ? conversations({
        ...(threads.results && threads.results !== "off" ? { resultsUrl: webBaseUrl } : {}),
        previews: threads.results === "previews",
        threadCards: threads.approval_cards ?? true,
        earlierUploads: threads.attachments === "thread",
        enabled: (id) => optedIn.has(id),
        recordIntake: channelCoordinator.recordIntake,
        comment,
        githubUploads: config.web === "https://github.com",
        sync: () => source.sync(),
        ...(acceptFiles ? { uploads: threadFiles(input.stateDir) } : {}),
        stateDir: input.stateDir,
        now,
        workflow: threads.workflow,
        ...(plan && threads.actions
          ? {
              actions: {
                directory,
                sender: channelCoordinator,
                ...(pushWiring && { admitsGitHub: pushWiring.admitsGitHub }),
                webBaseUrl,
                ...(reviews ? { collectReviews: reviews.pollRun } : {}),
              },
            }
          : {}),
        noChangeReason: async (id) => {
          const last = (await runEvents(source, id)).findLast(
            (e) => e.type === "run.status_changed",
          );
          return last?.type === "run.status_changed" &&
            last.payload.to === "no_op" &&
            last.payload.reason === "no_op"
            ? last.payload.detail
            : undefined;
        },
        web: config.web,
        github: config.github,
        login: bot.login,
        repoOwner: config.repoOwner,
        runs: engine,
        blobs: {
          async get(hash) {
            async function visible() {
              if (
                !(await source.referencesBlob(hash)) ||
                ((await source.restrictedBlob?.(hash)) ?? true)
              )
                return false;
              const state = await source.blobAvailability?.(hash, false);
              return !state || state.state === "live";
            }
            if (!(await visible())) return null;
            const blob = await blobs.get(hash);
            return (await visible()) ? blob : null;
          },
        },
        ...(integrations.slack && botUser
          ? {
              slack: {
                bot: botUser,
                webBaseUrl,
                approvals: approvalLookup(source),
                subject: async (run) => (await source.getRun(run))?.run.workItem.title,
                triage: threads.triage === "source",
                team: integrations.slack.team,
                web: slackWebApi({ ...integrations.slack, fetch: transport }),
              },
            }
          : {}),
        restricted: async (id, synced) => {
          if (!synced) await source.sync();
          return source.restrictedRun ? await source.restrictedRun(id) : true;
        },
        warn,
      })
    : undefined;
  const live = chats
    ? { ...channelCoordinator, threads: chats.handler(channelCoordinator) }
    : channelCoordinator;
  let people: Awaited<ReturnType<typeof wirePeople>> | undefined;
  let pushIntake: Awaited<ReturnType<NonNullable<typeof pushWiring>["start"]>> | undefined;
  try {
    // Outbound webhooks alone start notifications too (P2-R3a H3, P2-F50).
    if (integrations.slack || integrations.webPush || integrations.webhooks?.length) {
      const slack = integrations.slack;
      people = await wirePeople({
        ...(args.backfill && { backfill: true }),
        stateDir: input.stateDir,
        webhooks: integrations.webhooks ?? [],
        owner,
        webBaseUrl,
        linkAuthOrigin: listenerOrigin,
        source,
        policies: blobPolicies(blobs),
        directory,
        // Through the input gate (P2-R3d M2): Slack's intake and taps are refused, to be retried,
        // while factory up starts or drains, as the web's are.
        coordinator: live,
        transport,
        ...(slack
          ? {
              slack: {
                team: slack.team,
                ...(chats?.slack ? { threads: chats.slack } : {}),
                appToken: slack.appToken,
                botToken: slack.botToken,
                intake: {
                  sources: intakeSources,
                  ...(factoryDoc?.spec?.intake?.admission
                    ? { admission: factoryDoc.spec.intake.admission }
                    : {}),
                  cel: intakeCel,
                },
                webSocket:
                  rt.slackWebSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike),
                writeLink: (command) =>
                  engine.core.handle(command as Parameters<typeof engine.core.handle>[0]),
              },
            }
          : {}),
        ...(integrations.webPush
          ? {
              push: {
                subject: integrations.webPush.subject,
                privateKey: integrations.webPush.privateKey,
              },
            }
          : {}),
        now,
        ...(rt.coreMonotonic && { monotonic: rt.coreMonotonic }),
        onWarning: (message) => warn(`people: ${message}`),
      });
    }
    // Webhooks and the relay too: a delivery while factory up starts or drains is refused, and the
    // sender retries it (P2-R3d M2).
    if (pushWiring)
      pushIntake = await pushWiring.start({
        coordinator: {
          ...githubCommentCoordinator(channelCoordinator, engine),
          ...(chats ? { threads: chats.handler(channelCoordinator) } : {}),
        },
        // Startup's replay of pending admissions isn't new input: the gate is still closed, and
        // the store's authority was checked before this (P2-R3f H1).
        replay: githubCommentCoordinator(coordinator, engine),
        directory,
      });
  } catch (error) {
    await people?.stop().catch(() => undefined);
    await serving?.close();
    intakeStop.abort();
    await intake?.close().catch(() => undefined);
    await stopProxies();
    await telemetry.close();
    return fail(`can't start: ${error instanceof Error ? error.message : String(error)}`);
  }

  // The factory MCP (P2-32), at `/mcp` once the server's origin is known.
  let remoteMcp: Awaited<ReturnType<typeof listenRemoteFactoryMcp>> | undefined;

  // 12. Loops.
  const stop = new AbortController();
  let schedulerRun: Promise<void> | undefined;
  const loops: (() => void)[] = [];
  let previous = new Set<string>();
  async function watchRuns() {
    const active = new Set(await engine.active());
    const ended = [...previous].filter((r) => !active.has(r));
    previous = active;
    modelProxy.tokens.revokeEnded(active);
    await telemetry.runsEnded(ended);
  }
  async function pollAll() {
    await intake?.poll();
    await reviews?.poll();
    await pushIntake?.poll();
  }
  /** A scan that starts now: one already in flight is waited for first. */
  async function pollOnce() {
    await intake?.poll();
    await pushIntake?.poll();
    await pollAll();
  }
  let closing: Promise<void> | undefined;
  // Recovery is done and every listener this process opens is open: input is admitted from now
  // until shutdown begins (P2-R3a M7).
  gate.open();
  // The weekly findings report (P2-44), on this coordinator only: it writes the store, which a
  // replica never runs. It starts with the loops (`start`): its first tick records the last whole
  // week's report unless one is there, without holding up the listeners' startup.
  const findings = wireFindings({ source, blobs, onWarning: warn, now });
  const drainMs = rt.drainMs ?? DRAIN_MS;
  const stopInput = () =>
    (stopping ??= gate.drain(drainMs).then((all) => {
      if (!all)
        warn(
          `${gate.inFlight()} request(s) still running after ${Math.round(drainMs / 1000)} s; stopping anyway`,
        );
    }));
  let stopping: Promise<void> | undefined;
  const link = people?.link;

  return {
    coordinator: routed(coordinator, engine, gate, args.local ? LOCAL_REPO : undefined),
    blobs,
    workflows: () => workflowsResponse(factory),
    factory,
    modelProxy,
    engine,
    scheduler,
    pollOnce,
    serving,
    team:
      plan && serving
        ? {
            ...gatedTeam(
              gate,
              teamOptions({
                node: plan.identity.coordinator,
                engine,
                nodes: () => (serving as ServingWorkers).nodes(),
              }),
            ),
            ...(serving.nodeAdmin ? { nodeAdmin: gated(gate, serving.nodeAdmin) } : {}),
            ...(webTailnet ? { tailnet: webTailnet } : {}),
            ...(oidc && {
              oidc: (jwt, snapshot) =>
                oidc.authenticate(jwt, snapshot, (command) =>
                  gate.run(
                    () => engine.core.handle(command as Parameters<typeof engine.core.handle>[0]),
                    () => Promise.reject(new FactoryUnavailable()),
                  ),
                ),
            }),
          }
        : undefined,
    // Everything the server calls passes the input gate (P2-R3a M7): the connection routes too,
    // in solo mode as in a team's (P2-R3a H1), whenever MCP runs.
    server: {
      context: { service: gated(gate, contextService) },
      wave4: {
        reviews: gated(gate, scheduler.workers.reviews),
        ...(plan && {
          control: gated(gate, scheduler.workers.control),
          sandbox: gated(gate, scheduler.workers.control).sandbox,
        }),
        policy: gated(gate, {
          ...policyService,
          async set(put, actor, proof) {
            const result = await policyService.set(put, actor, proof);
            if ("version" in result) await serving?.retentionChanged?.();
            return result;
          },
        }),
        policyImpact: gated(gate, { policyImpact }).policyImpact,
        // The budget book and the configured limits now (ADR-0019 §6), for `TEAM_API_ROUTES.budgets`.
        budgets: () =>
          gate.run(
            () =>
              budgetSnapshot({
                engine,
                budgets: factoryBudgets(factory),
                repos,
                team: plan !== undefined,
              }),
            () => Promise.reject(new FactoryUnavailable()),
          ),
        ...agentSessionOptions(sessions, plan !== undefined),
        now,
      },
      ...(mcp
        ? {
            connections: {
              host: gated(gate, mcp.connectionHost),
              broker: gated(gate, mcp.broker),
              teamSubject: mcp.teamSubject,
              // wireMcp tells the engine itself once a grant is stored (connectionsChanged).
            },
            // The Connections screen's live test; up.ts adds the .factory/ directory.
            mcpSetup: {
              deployed: mcp.deployedServers,
              probe: gated(gate, { probe: mcp.probe }).probe,
            },
          }
        : {}),
      ...(people?.push
        ? {
            push: {
              publicKey: people.push.publicKey,
              subscriptions: gated(gate, people.push.subscriptions),
            },
          }
        : {}),
      ...(link
        ? {
            link: (request, caller) =>
              gate.run(
                () => link(request, caller),
                () => unavailable(request),
              ),
          }
        : {}),
      // The factory MCP (P2-32), from `start` on, when the server's origin is known.
      mcp: (request) =>
        gate.run(
          () => (factoryMcp ? factoryMcp.handle(request) : unavailable(request)),
          () => unavailable(request),
        ),
      // Its sessions, for the owner's own MCP client (`factory mcp session`, P2-F49): the server
      // takes them on the owner socket (a team) or loopback (solo) only.
      factoryMcpSessions: (body) =>
        gate.run(
          () => (factoryMcp ? factoryMcp.issueSession(body) : notReady()),
          () => notReady(),
        ),
      // And their revocation (`factory mcp session --revoke`, P2-F60, R3e N5): the same channels.
      factoryMcpSessionRevoke: (body) =>
        gate.run(
          () => (factoryMcp ? factoryMcp.revokeSession(body) : notReady()),
          () => notReady(),
        ),
    },
    integrations,
    findings,
    sessions,
    contextPrompt,
    hooks: pushIntake?.hooks ? { port: pushIntake.hooks.port } : undefined,
    factoryMcp: () => factoryMcp,
    async start(url) {
      setBaseUrl(args.webOrigin ?? url);
      // A session claims its own run's attempt through the dispatcher (`claimRun`, P2-32b).
      if (args.factoryMcpOrigin && plan?.tailnet && !plan.httpsData) {
        plan.tailnetMcp = factoryTailnetGitRelay({
          socketPath: plan.tailnet.socketPath,
          port: plan.tailnet.dataPlanePort,
          leaseExpiry: async (id, peer) => factoryMcp?.remoteLeaseExpiry(id, peer),
        });
      }
      const remoteRelay = plan?.devicePlane?.sessionRelay ?? plan?.tailnetMcp?.sessionRelay;
      factoryMcp = wireFactoryMcp({
        teamControl: !!plan,
        origin: url,
        ...(args.factoryMcpOrigin &&
          remoteRelay && {
            publicOrigin: args.factoryMcpOrigin,
            sessionRelay: remoteRelay,
          }),
        engine,
        context: contextService,
        coordinator: runtime.mcpTools,
        dispatcher: scheduler.workers,
      });
      schedulerRun = scheduler.run(stop.signal);
      if (intake || reviews || pushIntake)
        loops.push(every(rt.intervalMs ?? 30_000, pollAll, warn));
      loops.push(every(rt.pollMs ?? 1000, watchRuns, warn));
      // An earlier opt-in may have left bytes to expire after disabling uploads.
      if (acceptFiles || existsSync(join(input.stateDir, "thread-inputs"))) {
        const pruneInputs = async () => threadFiles(input.stateDir).prune(now());
        await pruneInputs().catch(() => warn("Thread input cleanup deferred"));
        loops.push(every(86400_000, pruneInputs, warn));
      }
      if (chats) {
        for (const kind of ["github", "slack"] as const)
          loops.push(every(2000, () => chats.pollProvider(kind), warn));
      }
      if (args.factoryMcpOrigin && plan?.httpsData && plan.https) {
        await factoryMcp.invalidateRemote();
        remoteMcp = await listenRemoteFactoryMcp({
          origin: args.factoryMcpOrigin,
          transport: "https",
          wire: factoryMcp,
          host: plan.https.host,
          port: Number(new URL(args.factoryMcpOrigin).port || 443),
          cert: plan.https.cert,
          key: plan.https.key,
          async roleFor(d) {
            const snapshot = (
              (await engine.core.projections("directory")) as unknown as {
                directory?: import("@agentrail/directory").DirectorySnapshot;
              }
            ).directory;
            return snapshot?.nodes?.find((n) => n.node === d.node && n.key === d.key && !n.inactive)
              ?.role;
          },
        });
      }
      if (args.factoryMcpOrigin && plan?.tailnetMcp && plan.tailnet && factoryMcp) {
        await factoryMcp.invalidateRemote();
        remoteMcp = await listenRemoteFactoryMcp({
          origin: args.factoryMcpOrigin,
          wire: factoryMcp,
          transport: "tailnet",
          net: plan.tailnet.net,
          stateDir: input.stateDir,
          port: Number(new URL(args.factoryMcpOrigin).port || 443),
          owner: plan.tailnet.owner,
        });
      }
      checks?.start(rt.pollMs ?? 1000);
      // Its failures are warnings, and the next tick retries the window.
      void findings.start();
      // Slack's Socket Mode connection and the notification outbox, now the server listens.
      void people
        ?.start()
        .catch((error: unknown) =>
          warn(`people: ${error instanceof Error ? error.message : String(error)}`),
        );
    },
    stopInput,
    input: gate,
    close() {
      closing ??= (async () => {
        // Nothing the server or a listener hands in is admitted any more, and what was admitted
        // has finished, before anything it may use is closed (P2-R3a M7).
        await stopInput();
        // No worker claims anything more once the coordinator is stopping.
        await remoteMcp?.close();
        await factoryMcp?.invalidateRemote();
        await serving?.close();
        // Then nothing more comes in: Slack, the webhook listener and the relay.
        await people?.stop().catch(() => undefined);
        await pushIntake?.close().catch(() => undefined);
        stop.abort();
        intakeStop.abort();
        for (const cancel of loops) cancel();
        await intake?.close().catch(() => undefined);
        await checks?.close();
        await schedulerRun;
        await findings.close();
        await watchRuns().catch(() => undefined);
        await sandboxes.close?.();
        await stopProxies();
        await telemetry.close();
      })();
      return closing;
    },
  };
}
