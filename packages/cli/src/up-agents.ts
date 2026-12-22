/**
 * `factory up --agents`: the Milestone 1b pieces in one process, so a labelled issue becomes a
 * run of `dev.issue-to-pr` (triage, a plan approved for medium and high risk, an implementation
 * in a sandbox, the 1a gates with failures fed back, a draft pull request, review, merge), with
 * the owner deciding in the web app.
 *
 * | Piece | From |
 * |---|---|
 * | workflows, from `.factory/` | `compileFactory` (@agentrail/workflow), agents from `.factory/agents/` or the defaults |
 * | engine, scheduler, coordinator | @agentrail/workflow over the event store `factory up` already opened |
 * | approvals, budget, estimate | `approvalPolicies` (@agentrail/approvals), `budgetPolicy`, `costEstimator` (@agentrail/budgets) |
 * | agent stages | `createAgentStageExecutor` per attempt (up-executor.ts) over an egress lane (up-sandboxes.ts) |
 * | `intake.conversations` | up-conversations.ts and the native Slack and GitHub publishers |
 * | model proxy | @agentrail/model-proxy on 127.0.0.1, one `sfrun_` token per run (up-model-proxy.ts) |
 * | git proxy | `factory-net git-proxy`, supervised (up-git-proxy.ts) |
 * | gate passes, blobs, check runs | `createGatePassRunner`, `directoryBlobStore`, `createAgentCheckPublisher` (@agentrail/verify) |
 * | effectors | `createEffectors` (@agentrail/effectors), with the App's bot login and the web app's URL |
 * | intake | `createWorkIntake` (@agentrail/intake): issue and schedule sources |
 * | GitHub reviews | up-reviews.ts, into `Coordinator.act` |
 * | after the merge | up-reviews.ts's forge observer: the merge queue, `verify_live`'s checks, the revert PR, the revert watch |
 * | telemetry | up-telemetry.ts, when an OTLP endpoint is set |
 * | workers and replicas (`--serve-workers`) | up-serve-workers.ts: the store bound to this coordinator, the sync and worker routes, lease access |
 * | context | up-context.ts: the context domain in the engine (solo mode too), and its service for the server |
 * | settings and secrets of the integrations | up-integrations.ts: `spec.integrations` and the push sources in factory.yaml, secrets from up-secrets.ts |
 * | MCP | up-mcp.ts: the broker, the supervised gateway, preflight, each local attempt's binding, the connection routes |
 * | push intake | up-intake.ts: webhooks (`--hooks-port`), the relay, GitHub comments and Linear |
 * | people | up-people.ts: the Slack app, the link page, web push, the notification outbox |
 * | factory MCP | up-factory-mcp.ts at `/mcp`: a session claims its own run's attempt (`Dispatcher.claimRun`) |
 * | findings | up-findings.ts: the weekly findings report on this coordinator's timer (P2-44) |
 * | previews | up-previews.ts: the in-process worker's preview gate, on 127.0.0.1 in solo mode (ADR-0020, P2-41) |
 * | team policy | up-policy.ts: the `team_policy` domain in the engine; its read and set for the server (P2-47) |
 * | live sessions | up-wave4-sessions.ts: one ring of each lease's harness events, `runSession`'s stream (ADR-0020 §5) |
 * | task profiles' resources | up-wave4-resources.ts over up-resources.ts: resolved from `.factory/resources` at HEAD when the request is built (ADR-0019 §7, P2-46) |
 * | path reservations | `contextReservations` (@agentrail/workflow) over the context service, given to the dispatcher (`reserveThrough`, P2-40b, P2-49) |
 * | the context prompt's paths, the preview range | up-wave4-wiring.ts: a branch's partition paths (`pathsFor`), `--preview-ports` for the dispatcher (`previewsOn`) |
 *
 * `prepareAgents` builds everything and checks what can be checked before anything starts (the
 * configuration compiles, every secret it names is stored, a pool can run agents, a GitHub
 * identity, factory-net, the store's authority). It sweeps the lease table (in solo mode too)
 * before any listener opens, and only then opens the input gate that everything the server calls
 * passes (P2-R3a M7). `start(url)` starts the loops once the server listens. `close()` first stops
 * input (`stopInput`: the gate admits nothing more, and what it admitted finishes; `factory up`
 * calls it before closing the server), then stops the rest in reverse order: the worker
 * listeners, Slack and the webhook listener, intake and reviews, then the scheduler (which hands
 * running attempts back), then the MCP gateway and the proxies.
 *
 * With `--serve-workers` (ADR-0014) this process is a team's coordinator: no agent runs here, and
 * every attempt is claimed by a worker (`factory worker`) through the worker routes, with a git
 * session, a model-proxy token and (over the tailnet) a data-plane grant per lease. The startup
 * follows ADR-0018: the store is migrated and bound first, the lease table is swept, the listeners
 * open, and only then do the loops start. Without it nothing here changes.
 */

import { existsSync, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  type AgentStageDeps,
  createGitSkillFetcher,
  gatewayMcpServers,
} from "@agentrail/agent-stage";
import { approvalPolicies } from "@agentrail/approvals";
import { openEncryptedVault } from "@agentrail/broker";
import { budgetPolicy, costEstimator } from "@agentrail/budgets";
import type { Limits } from "@agentrail/contracts";
import { factorySessions, sessionMismatch } from "@agentrail/factory-mcp";
import { reader } from "@agentrail/intake";
import { createGitProxyClient, createNetClient } from "@agentrail/net";
import type { EventStore } from "@agentrail/store";
import { FILTERED_BOOTSTRAP_STREAM } from "@agentrail/sync";
import {
  buildEvaluators,
  createGatePassRunner,
  createGitBranchIntegrator,
  directoryBlobStore,
  gitChangeSource,
  sweepGitIntegrationScratch,
} from "@agentrail/verify";
import {
  type AgentStageRequest,
  accessIn,
  type CompiledWorkflow,
  createCoordinator,
  createScheduler,
  type GitProxy,
  isTerminal,
  leaseState,
  type PreflightOptions,
  passRunner,
  sameFence,
  workflowEngine,
} from "@agentrail/workflow";
import { agentLoader } from "./agent-loader.ts";
import { gitAuthFor, judgeFrom } from "./gate.ts";
import { previewPolicy, wireAdmission } from "./up-admission.ts";
import { loadAgentsConfig } from "./up-agents-config.ts";
import { runEvents, wireAgentEffectors } from "./up-agents-effectors.ts";
import { inputGate } from "./up-agents-input.ts";
import { startAgentsRuntime } from "./up-agents-runtime.ts";
import type { AgentsInput, AgentsStarted } from "./up-agents-types.ts";
import { wireContext, workItemContextSeeds } from "./up-context.ts";
import { wireContextPrompt, wireCoordinatorCredentials } from "./up-context-prompt.ts";
import { slackTriageTitle } from "./up-conversations.ts";
import { laneExecutor } from "./up-executor.ts";
import { factoryMcpGitAccess } from "./up-factory-mcp.ts";
import { coordinatorFilteredDomain } from "./up-filtered.ts";
import { FACTORY_NET_MISSING, findFactoryNet, superviseGitProxy } from "./up-git-proxy.ts";
import { repoResolver, resolverInputs } from "./up-github.ts";
import { wireLocalEffectors } from "./up-local-agents.ts";
import { openLocalGit } from "./up-local-git.ts";
import { localMcpHook, remoteMcpAccess, wireMcp } from "./up-mcp.ts";
import { spendOf, startModelProxy } from "./up-model-proxy.ts";
import { peopleDirectoryDomain } from "./up-people.ts";
import { wirePolicy } from "./up-policy.ts";
import { wirePreviews } from "./up-previews.ts";
import { createForgeObserver, createSoloOwnerResolver, mergeReviewCheck } from "./up-reviews.ts";
import {
  checkAuthority,
  directoryNow,
  liveLease,
  serveWorkersAccess,
  serveWorkersMcp,
  teamDirectory,
} from "./up-serve-workers.ts";
import { threadFiles } from "./up-thread-files.ts";
import { teamPolicyView } from "./up-wave4-budgets.ts";
import { mcpScoped, wireProfileResources } from "./up-wave4-resources.ts";
import { liveSessions } from "./up-wave4-sessions.ts";
import { partitionPaths } from "./up-wave4-wiring.ts";

export { agentLoader } from "./agent-loader.ts";
export { agentPools, workflowsResponse } from "./up-agents-config.ts";
export { EFFECTOR_SHAPES, runEvents } from "./up-agents-effectors.ts";
export {
  DRAIN_MS,
  FactoryUnavailable,
  gated,
  type InputGate,
  inputGate,
} from "./up-agents-input.ts";
export type {
  AgentsRuntime,
  AgentsServerOptions,
  AgentsStarted,
  RoutedCoordinator,
} from "./up-agents-types.ts";

/** The workflow engine's node id: every Phase 1 store's writer (ADR-0018), and a team's. */
export const WORKFLOW_NODE = "workflow";

const fail = (message: string): never => {
  throw new Error(message);
};

/** The run's own limits: the workflow's defaults over the factory's. */
function limitsOf(config: CompiledWorkflow | undefined): Limits {
  return {
    ...(config?.factoryDefaults.limits ?? {}),
    ...(config?.definition.spec.defaults?.limits ?? {}),
  };
}

/** This process as a lease holder: a valid node id (`NodeId`), unique per process. */
export function workerId(): string {
  const host =
    hostname()
      .replace(/[^A-Za-z0-9_.-]/g, "-")
      .replace(/^[^A-Za-z0-9]+/, "") || "host";
  return `${host.slice(0, 40)}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
}

export async function prepareAgents(input: AgentsInput): Promise<AgentsStarted> {
  const { args, rt, source, owner, warn } = input;
  const env = rt.env ?? process.env;
  const now = rt.now ?? Date.now;
  const textCredentials = wireCoordinatorCredentials(env, now, warn);
  /** Closed until recovery is done, and again from the start of shutdown (P2-R3a M7). */
  const gate = inputGate();

  const config = await loadAgentsConfig(input, env, now, textCredentials);
  const {
    factory,
    factoryDir,
    configured,
    documents,
    effectorNames,
    transport,
    prices,
    integrations,
    plan,
    sandboxes,
    connection,
    github,
    host,
    web,
    bot,
    repoOwner,
    pushWiring,
  } = config;

  // The team's current directory for MCP, requesters, reviews and Slack.
  const directory = directoryNow(input.store, owner);
  let mcp: Awaited<ReturnType<typeof wireMcp>> | undefined;

  // 4. Storage and the change source.
  const blobs = directoryBlobStore(
    join(input.stateDir, existsSync(join(input.stateDir, "replica.sqlite")) ? "blobs" : "evidence"),
  );
  let triageTitle: ((runId: string) => Promise<string | undefined>) | undefined;
  if (config.threads?.workflow && config.threads.triage && config.threads.triage !== "off") {
    triageTitle = source.useTriageTitles?.(async (hash) => {
      const blob = await blobs.get(hash);
      return blob ? slackTriageTitle(blob.content) : undefined;
    });
  }
  const gitAuth = connection && (rt.gitAuth ?? gitAuthFor(connection.tokenProvider, web));

  // 5. The proxies. factory-net first: without it no agent can clone.
  let gitProxy = rt.gitProxy;
  let supervised: Awaited<ReturnType<typeof superviseGitProxy>> | undefined;
  // On the tailnet the git sessions are factory-net node's own: its data plane forwards a
  // relayed worker's git traffic to them.
  if (!gitProxy && plan?.tailnet)
    gitProxy = createGitProxyClient({ socketPath: plan.tailnet.socketPath });
  if (!gitProxy) {
    const binary = findFactoryNet(env);
    if (!binary) fail(FACTORY_NET_MISSING);
    // A coordinator (`--serve-workers`) keeps its git proxy across its own restart, for as long
    // as a session lives, so a running attempt keeps its session (P2-R2a H4, P2-F35).
    supervised = await superviseGitProxy({
      binary: binary as string,
      onLog: warn,
      ...(plan ? { keepFor: input.stateDir } : {}),
    });
    if (!supervised.ok) fail(`the git proxy didn't start: ${supervised.error.message}`);
    gitProxy = (supervised as Extract<typeof supervised, { ok: true }>).value.proxy;
  }
  let local: Awaited<ReturnType<typeof openLocalGit>> | undefined;
  const stopGit = async () => {
    if (supervised?.ok) await supervised.value.close();
    await local?.close();
  };
  if (args.local) {
    try {
      local = await openLocalGit(input.root, input.stateDir, now);
    } catch (error) {
      await stopGit();
      throw error;
    }
  }
  const cloneUrl = local
    ? () => local.bare
    : (rt.cloneUrl ?? ((slug: string) => `${web}/${slug}.git`));
  const changes = gitChangeSource({
    cloneUrl,
    ...(gitAuth && { gitAuth }),
    cacheDir: join(input.stateDir, "changes"),
    author: { login: bot.login, kind: "bot" },
  });
  const modelProxy = await startModelProxy({
    env,
    log: warn,
    ...(prices ? { prices } : {}),
    // A run active before a restart keeps only what is left of its caps: the engine's log
    // remembers its spend, so the proxy's ceiling doesn't start over at the full limit.
    async spentBy(runId) {
      const view = await engine.view(runId);
      return view ? spendOf(view.usage) : undefined;
    },
    ...(rt.modelFetch ? { fetch: rt.modelFetch } : {}),
    // A lease's token works only while its lease is live in this store (ADR-0018).
    ...(plan
      ? {
          live: ({ leaseId }) => liveLease(input.store, leaseId, now()),
          leaseFile: join(input.stateDir, "model-leases.json"),
        }
      : {}),
    now,
  }).catch(async (error: unknown) => {
    await stopGit();
    throw error;
  });
  const stopProxies = async () => {
    await mcp?.close().catch((error: unknown) => warn(`MCP: ${String(error)}`));
    await modelProxy.close();
    await stopGit();
  };
  if (modelProxy.providers.length === 0)
    warn(
      "no model API key in the environment (ANTHROPIC_API_KEY or OPENAI_API_KEY): agent stages will fail at their first model call",
    );

  let readBack: ReturnType<typeof reader> | undefined;
  const soloOwner = createSoloOwnerResolver({
    owner,
    host,
    ...(args.ownerGithubId !== undefined ? { ownerGithubId: args.ownerGithubId } : {}),
    stateDir: input.stateDir,
    ...(!plan && connection
      ? { get: (path, etag, allow) => readBack?.get(path, etag, allow) }
      : {}),
    warn,
  });
  const wiredEffectors = local
    ? wireLocalEffectors(local)
    : wireAgentEffectors({
        ...(triageTitle && { triageTitle }),
        stateDir: input.stateDir,
        rt,
        github,
        verifyMergeApproval: mergeReviewCheck({
          github,
          host,
          view: (runId) => engine.view(runId),
          identities: soloOwner.identities,
          ...(!plan && connection ? { ensureIdentities: soloOwner.ensure } : {}),
          ...(plan && { directory }),
        }),
        repoOwner,
        bot,
        source,
        now,
        warn,
        changes,
        pushWiring,
      });
  const { effectors, checks } = wiredEffectors;

  // 7. The engine, with the context domain (solo mode too) and, with MCP, the connection check.
  const context = wireContext({
    store: input.store,
    clock: now,
    ...(plan && { restricted: { blobs, directory, credentials: textCredentials.credentials } }),
  });
  // The team policy (P2-47, ADR-0019 §2): its domain on the `team_policy` stream, solo mode too
  // (the server answers 404 there).
  const policy = wirePolicy();
  const mcpSettings = integrations.mcp;
  // The servers are known now; the check is the broker's once it runs (below, after the store's
  // authority is settled). A check asked before that is one that couldn't run, never an empty one.
  const preflight: PreflightOptions | undefined = mcpSettings && {
    actor: `bot:${mcpSettings.team}`,
    server(name) {
      const upstream = mcpSettings.upstreams.find((u) => u.server === name);
      return upstream && { resource: upstream.resource, scopes: [...upstream.scopes] };
    },
    check: {
      check: (request, signal) =>
        mcp
          ? mcp.preflight.check.check(request, signal)
          : Promise.resolve({
              ok: false as const,
              error: {
                code: "mcp_preflight_unavailable",
                message: "MCP connection check unavailable",
              },
            }),
    },
  };

  // 7. The engine.
  const notify = () => void source.sync().catch(() => undefined);
  const store: EventStore = {
    async transaction(work) {
      const result = await input.store.transaction(work);
      notify();
      return result;
    },
    close: () => input.store.close(),
  };
  const engine = workflowEngine({
    store,
    restrictedArtifacts: !!plan,
    node: WORKFLOW_NODE,
    blobs,
    ...(rt.handoffs && { handoffs: rt.handoffs }),
    approvals: approvalPolicies(),
    budget: budgetPolicy(),
    effectors,
    identity: { owner, agent: bot.principal, overrideActors: [owner] },
    describeChange: (git) => changes.stats(git),
    clock: now,
    domains: [
      ...context.domains,
      ...policy.domains,
      ...(plan
        ? [{ prefix: FILTERED_BOOTSTRAP_STREAM, domain: coordinatorFilteredDomain(store) }]
        : []),
    ],
    // A team's policy (ADR-0019 §3), read from the policy domain's projection: a run's pin is
    // checked against it when it starts. Solo mode has none.
    ...(plan ? { teamPolicy: { view: teamPolicyView } } : {}),
    ...(preflight ? { preflight } : {}),
    // A team's coordinator runs the directory in the same engine as the runs (P2-24), with the
    // Slack link command only trusted local code submits (P2-31).
    ...(plan ? { directory: { ...teamDirectory, domain: peopleDirectoryDomain() } } : {}),
    ...(plan || rt.coreMonotonic
      ? {
          core: {
            ...(plan ? { identity: plan.identity } : {}),
            ...(rt.coreMonotonic ? { monotonic: rt.coreMonotonic } : {}),
          },
        }
      : {}),
  });
  // Startup step 1 (ADR-0018): migrate and bind the store, or say plainly why it can't be.
  try {
    await checkAuthority(engine, plan?.identity);
  } catch (error) {
    await stopProxies();
    throw error;
  }
  const contextService = context.attach(engine.core.handle);
  const policyService = policy.attach(engine.core);
  // Live sessions (ADR-0020 §5): one ring for this coordinator.
  const sessions = liveSessions(now);
  // P2-42, P2-46 (ADR-0019 §8): each attempt's context pack and intent briefing, built when the
  // coordinator builds its request, so a remote worker's prompt has them too. Another run's title
  // isn't passed (`runTitle`): its requester may not be allowed to see it. A fanout branch's
  // paths are its partition's (P2-F74, P2-49). The work item can link records from its body.
  const contextPrompt = wireContextPrompt({
    service: contextService,
    credentials: textCredentials.credentials,
    clock: now,
    pathsFor: partitionPaths(engine),
    seedsFor: workItemContextSeeds,
    onWarning: warn,
  });

  // MCP (P2-30): the broker over the durable vault, and the supervised gateway. Its connection
  // routes are mounted once, by the server (`connections`), behind its authentication.
  if (mcpSettings)
    try {
      const vaultDir = join(input.stateDir, "mcp");
      mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
      mcp = await wireMcp({
        stateDir: input.stateDir,
        team: mcpSettings.team,
        clientKey: mcpSettings.clientKey,
        // The grants are encrypted in the state directory; the key never is (up-secrets.ts).
        vault: await openEncryptedVault(join(vaultDir, "vault.bin"), {
          keychain: { getKey: async () => mcpSettings.vaultKey },
        }),
        grants: mcpSettings.grants,
        upstreams: mcpSettings.upstreams,
        ...(mcpSettings.clientUrl ? { clientUrl: mcpSettings.clientUrl } : {}),
        connectionsChanged: () => engine.connectionsChanged(),
        // A team's coordinator: its stable id, and the run's requester where the directory knows
        // them, for a server whose `grant` is `requester` (P2-F47, R3c H2). Solo: the team's grant.
        ...(plan
          ? {
              coordinatorId: plan.identity.coordinator,
              // The requester as recorded, and only while a current directory user with a role:
              // `aliases` reach past bindings, which may exclude but never grant (ADR-0015).
              requester: async (runId: string) => {
                const who = (await engine.view(runId))?.workItem?.requester;
                if (who?.kind !== "user") return undefined;
                const view = await directory();
                return view.user(who.id) && view.roles(who).length > 0 ? who : undefined;
              },
            }
          : {}),
        onError: (error) => warn(`MCP: ${error.message}`),
        ...(rt.mcpGateway ? { gateway: rt.mcpGateway } : {}),
        transport,
        now,
      });
      sandboxes.useMcp?.({ gateway: mcp.gateway, resolveSecret: mcp.resolveSecret });
    } catch (error) {
      await stopProxies();
      return fail(`MCP: ${error instanceof Error ? error.message : String(error)}`);
    }
  // MCP on a team's workers (P2-F48): each lease's run token rides its handover, and factory-net's
  // data plane forwards the worker's `/mcp` to the gateway's TLS front. `lease` runs at claim time,
  // after the scheduler exists.
  // With a resolved bundle, the run token allows the bundle's servers only (ADR-0019 §7).
  const mintMcp = mcp && remoteMcpAccess(mcp);
  const workerMcp =
    plan && mcp && mintMcp
      ? serveWorkersMcp({
          mint: (lease) => mintMcp({ ...lease, request: mcpScoped(lease.request) }),
          lease: (id) => scheduler.workers.lease(id),
          gateway: mcp.gateway,
        })
      : undefined;

  // Task profiles' resources (P2-46, ADR-0019 §7): resolved from the git catalog at HEAD when an
  // attempt's request is built, only when some profile names resources.
  let profiles: Awaited<ReturnType<typeof wireProfileResources>>;
  try {
    const gateway = mcp?.gateway;
    profiles = await wireProfileResources({
      factory,
      root: input.root,
      stateDir: input.stateDir,
      blobs,
      // The deployment's credential-free gateway URL for a server it deploys (P2-30).
      ...(gateway && mcpSettings
        ? {
            mcpGateway: (server: string) =>
              mcpSettings.upstreams.some((u) => u.server === server)
                ? gatewayMcpServers(`${gateway.serverName}:${gateway.port}`).gateway
                : undefined,
          }
        : {}),
      warn,
    });
  } catch (error) {
    await stopProxies();
    return fail(error instanceof Error ? error.message : String(error));
  }
  const threadInputs = threadFiles(input.stateDir);
  const attachments =
    config.threads?.workflow && config.threads.attachments && config.threads.attachments !== "off"
      ? threadInputs.resolver({
          github,
          ...(host === "github.com" &&
            integrations.githubAttachmentToken && {
              githubAttachmentToken: integrations.githubAttachmentToken,
            }),
          transport,
          ...(integrations.slack ? { slack: integrations.slack } : {}),
        })
      : undefined;
  const requestOptions = {
    ...(attachments
      ? {
          attachments,
          attachmentStore: threadInputs.inputs,
          hasAttachments: threadInputs.hasAttachments,
        }
      : {}),
    ...(contextPrompt ? { context: contextPrompt } : {}),
    ...(profiles ? { profiles } : {}),
  };

  // Previews (ADR-0020, P2-41): the in-process worker's, on 127.0.0.1 from `--preview-ports` in
  // solo mode. A team's coordinator runs no agent of its own, so its publisher is never used; on
  // the tailnet it still unpublishes what a dead process of this node left behind.
  let previews: ReturnType<typeof wirePreviews>;
  try {
    previews = wirePreviews({
      mode: plan ? (plan.tailnet ? "tailnet" : "team") : "solo",
      ...(args.previewPorts ? { previewPorts: args.previewPorts } : {}),
      // factory-net's own client: the plan's adds the coordinator's owner to every exposure,
      // where a preview's owner is its process's.
      ...(plan?.tailnet
        ? {
            net: rt.serveWorkers?.net ?? createNetClient({ socketPath: plan.tailnet.socketPath }),
          }
        : {}),
      node: plan?.identity.coordinator ?? WORKFLOW_NODE,
      ...(configured?.web?.https ? { https: configured.web.https } : {}),
      configDir: factoryDir,
    });
  } catch (error) {
    await stopProxies();
    return fail(error instanceof Error ? error.message : String(error));
  }
  await previews
    ?.reapOrphans()
    .catch((error: unknown) =>
      warn(
        `couldn't unpublish an old preview: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );

  // 8. Gate passes, agent stages, the scheduler, the coordinator.
  const judge = rt.judge ?? judgeFrom(env);
  if (typeof judge === "string") warn(`${judge}; gate passes run without the judge`);
  const gates = createGatePassRunner({
    agentrail: { apiKey: env.AGENTRAIL_API_KEY, launchDir: join(input.stateDir, "agentrail") },
    changes,
    async plan(runId, stage) {
      const view = await engine.view(runId);
      if (!view || !(await engine.loadConfig(view.configDigest)))
        return {
          ok: false,
          error: { code: "config_missing", message: "the run's configuration isn't stored" },
        };
      const config = engine.config(view.configDigest) as CompiledWorkflow;
      // A fanout branch's pass uses its own stage's runner, the merge pass the fanout's (P2-R3a M5).
      const runner = passRunner(config, stage);
      return {
        ok: true,
        value: { gates: config.gates, runners: config.runners, ...(runner ? { runner } : {}) },
      };
    },
    runEvents: (runId) => runEvents(source, runId),
    record: (runId, facts) => engine.recordGateEvents(runId, facts),
    blobs,
    evaluators: buildEvaluators({
      github,
      ...(judge && typeof judge !== "string" ? { judge } : {}),
    }),
    verifier: rt.verifier ?? { isolation: "docker", ...(gitAuth && { gitAuth }) },
    ...(checks && { checks }),
    now,
    onWarning: warn,
  });
  const judgeCatalog = judge && typeof judge !== "string" ? judge.catalog : [];
  async function runConfig(runId: string) {
    const view = await engine.view(runId);
    // What run.created recorded; a run from before Wave 8 reads its pinned configuration.
    if (!view || !(await engine.loadConfig(view.configDigest)))
      throw new Error("missing pinned workflow");
    const workflow = engine.config(view.configDigest);
    if (!workflow) throw new Error("missing pinned workflow");
    return { limits: view.limits ?? limitsOf(workflow), workflow };
  }
  const resolveGitCredential: AgentStageDeps["gitCredential"] =
    local?.credential ??
    rt.gitCredential ??
    (async (_repo, signal) => {
      const provider = connection?.tokenProvider;
      if (provider?.getTokenWithExpiry) {
        const result = await provider.getTokenWithExpiry(signal);
        if (result.ok) return result;
      } else if (provider) {
        // Static and legacy providers have no expiry metadata. Re-read them periodically.
        const result = await provider.getToken(signal);
        if (result.ok)
          return { ok: true, value: { token: result.value, expiresAt: now() + 30 * 60_000 } };
      }
      return {
        ok: false,
        error: { code: "credential_unavailable", message: "no installation token" },
      };
    });
  const gitCredential = textCredentials.gitCredential(resolveGitCredential);
  const soloCredential = textCredentials.gitCredential(resolveGitCredential, true);
  const executor = laneExecutor({
    gitAtCapacity: textCredentials.gitAtCapacity,
    sandboxes,
    tokens: modelProxy.tokens,
    modelProxyUrl: modelProxy.url,
    judgeCatalog,
    authorLogin: bot.login,
    runConfig,
    deps: {
      gitProxy: gitProxy as GitProxy,
      gitCredential: soloCredential,
      blobs: attachments
        ? {
            ...blobs,
            async get(hash) {
              return (await blobs.get(hash)) ?? threadInputs.inputs.get(hash);
            },
          }
        : blobs,
      skills: rt.skills ?? createGitSkillFetcher(),
      botIdentity: bot.git,
      clock: now,
    },
    ...(rt.harnesses ? { harnesses: rt.harnesses } : {}),
    // Each local attempt whose profile names MCP servers gets its own binding to the gateway,
    // for the lease the worker assigned it, checked against core's live lease before and during
    // setup, and closed when the attempt ends (P2-30; P2-F47 for P2-R3a M1).
    ...(mcpSettings
      ? {
          mcp: scopedMcpHook(
            localMcpHook(mcp, {
              record: (id) => scheduler.workers.lease(id),
              expiresAt: (fence, leaseId) =>
                input.store.transaction(async (tx) => {
                  const record = await accessIn(tx, leaseId);
                  if (!record || record.closed || !sameFence(record.fence, fence)) return undefined;
                  const state = await leaseState(tx, fence, now());
                  return state.live ? state.expires : undefined;
                }),
            }),
          ),
        }
      : {}),
  });
  // One reader for everything read back from GitHub (reviews, the merge queue, checks after the
  // merge, reverts), so they share its rate-limit backoff.
  const intakeStop = new AbortController();
  readBack =
    connection && reader(connection, { until: 0, failures: 0 }, now, intakeStop.signal, warn);
  if (readBack && !plan) await soloOwner.ensure();
  const observer =
    readBack &&
    createForgeObserver({
      get: readBack.get,
      runs: engine,
      now,
      ...(rt.liveGraceMs === undefined ? {} : { graceMs: rt.liveGraceMs }),
    });
  // The integrator's bare caches and scratch clones live under the state directory; a crash's
  // leftover scratch goes before anything integrates (P2-R3b L14).
  // Factory MCP holds (P2-F58, F60, F69; R3e N1), read from the engine's store, so they apply from
  // the first claim on: a team's worker listener opens before `start`, and a restarted
  // coordinator's persisted hold must already count then (P2-R3h M2). A hold its session's worker
  // can no longer claim holds nothing (P2-F69). `scheduler` is read when a claim asks.
  const holds = factorySessions(engine.options.store, engine.clock, (view) =>
    sessionMismatch(scheduler.workers, view),
  );
  const integrateDir = join(input.stateDir, "integrate");
  // Stale git locks go, and the cached refs of runs that have finished (P2-F63, R3e N4).
  await sweepGitIntegrationScratch(integrateDir, async (runId) => {
    const view = await engine.view(runId);
    return view !== null && isTerminal(view);
  });
  const scheduler = createScheduler({
    engine,
    executor,
    gates,
    effectors,
    ...(observer && { observer }),
    ...(rt.observeMs === undefined ? {} : { observeMs: rt.observeMs }),
    resolveRepo: local?.resolveRepo ?? rt.resolveRepo ?? repoResolver(github, host),
    ...(contextPrompt || profiles || attachments ? { requestOptions } : {}),
    ...(previews ? { previews: previews.publish } : {}),
    // The one live-session ring (ADR-0020 §5): the dispatcher's `sessionEvents` writes it, and
    // `runSession` reads it.
    sessions: sessions.ring,
    resolverInputs: resolverInputs(changes),
    workerId: workerId(),
    // A team's coordinator leaves every attempt to its workers, each lease with its own access.
    // With MCP the broker's lease deadline moves with each lease (P2-30, ADR-0018).
    ...(plan
      ? {
          localWorker: false,
          node: plan.identity.coordinator,
          access: {
            credentials: textCredentials.credentials,
            ...serveWorkersAccess({
              plan,
              store,
              gitProxy: gitProxy as GitProxy,
              gitCredential,
              model: modelProxy.leaseTokens({ runConfig, judgeCatalog, authorLogin: bot.login }),
              ...(workerMcp ? { mcp: workerMcp } : {}),
            }),
            ...(mcp ? { broker: mcp.leaseAccess } : {}),
          },
        }
      : {
          // Solo: the in-process executor opens its own git session; a Factory MCP session, the
          // one untrusted worker here, gets a loopback one from the dispatcher (P2-F49, R3b H3).
          access: {
            credentials: textCredentials.credentials,
            git: factoryMcpGitAccess(gitProxy as GitProxy, gitCredential),
            ...(mcp ? { broker: mcp.leaseAccess } : {}),
          },
        }),
    ...(rt.leaseTtlMs === undefined ? {} : { leaseTtlMs: rt.leaseTtlMs }),
    ...(rt.effectVisibilityMs === undefined ? {} : { effectVisibilityMs: rt.effectVisibilityMs }),
    // lease.granted records whole seconds, at least one.
    ...(rt.heartbeatMs === undefined ? {} : { heartbeatMs: Math.max(1000, rt.heartbeatMs) }),
    maxConcurrent: args.maxAgents ?? rt.maxConcurrent ?? 2,
    pollMs: rt.pollMs ?? 1000,
    // A held run is its session's to claim; the dispatcher reads the hold in its own admission
    // transaction.
    heldFor: (runId, tx) => holds.heldFor(runId, tx),
    // A partitioned fanout's branches merge on the coordinator, through a loopback git session
    // that may push only the stage's integration ref (P2-37b).
    integrator: createGitBranchIntegrator({
      proxy: gitProxy as GitProxy,
      cloneUrl: local ? () => local.url : cloneUrl,
      gitCredential: plan ? gitCredential : soloCredential,
      cacheDir: integrateDir,
    }),
    onError: (error) =>
      warn(`scheduler: ${error instanceof Error ? error.message : String(error)}`),
  });
  const admission = { documents, loadAgent: agentLoader(factoryDir), effectors: effectorNames };
  const coordinator = createCoordinator({
    engine,
    factory,
    // The same normalised table the proxy enforces, so a cold estimate (no history yet) prices
    // its stages instead of saying $0.
    estimator: costEstimator({ prices: modelProxy.prices }),
    history: () => source.ledger(),
    scheduler,
    // P2-40a (ADR-0019 §3): `.factory/` compiled again under the team policy whenever it
    // changes, as it was compiled at start. Wired with the engine's `teamPolicy`: without it, every
    // submit after the first `team_policy.set` would be refused `stale_policy`.
    // A built-in the team policy refuses is left out with a warning, not a failed compile (P2-F82).
    ...(local ? {} : wireAdmission({ ...admission, warn })),
  });

  return startAgentsRuntime(input, config, {
    directory,
    env,
    now,
    engine,
    coordinator,
    scheduler,
    intakeStop,
    readBack,
    soloIdentities: soloOwner.identities,
    ...(!plan && readBack ? { ensureSoloIdentities: soloOwner.ensure } : {}),
    gate,
    blobs,
    modelProxy,
    stopProxies,
    mcp,
    workerMcp,
    mcpTools: {
      credentials: textCredentials.credentials,
      ...(profiles && { searchSkills: profiles.searchSkills }),
    },
    contextService,
    policyService,
    policyImpact: (candidate) => previewPolicy(admission, config.repos, candidate),
    contextPrompt,
    sessions,
    effectors: wiredEffectors,
  });
}

/** An attempt's MCP hook, given the request its gateway binding is scoped by (`mcpScoped`). */
function scopedMcpHook<A extends unknown[], T>(
  hook: (request: AgentStageRequest, ...rest: A) => T,
): (request: AgentStageRequest, ...rest: A) => T {
  return (request, ...rest) => hook(mcpScoped(request), ...rest);
}
