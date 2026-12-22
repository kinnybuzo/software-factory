import { join } from "node:path";
import { compile as compileCel, evaluate as evaluateCel, fromValue } from "@agentrail/cel";
import type { Admission, FactorySpec, Integrations, WorkflowsResponse } from "@agentrail/contracts";
import { createGitHubClient, type GitHubClient } from "@agentrail/github";
import { repository, type WorkSourceConfig } from "@agentrail/intake";
import { createLinearClient, LINEAR_EFFECTOR_SHAPES } from "@agentrail/linear";
import type { PriceInput } from "@agentrail/model-proxy";
import { outboundTransport } from "@agentrail/net/outbound-transport";
import { slackWebApi } from "@agentrail/slack";
import {
  type CompiledFactory,
  type CompiledWorkflow,
  compileFactory,
  type FactoryDocument,
  readFactoryDir,
} from "@agentrail/workflow";
import { agentLoader } from "./agent-loader.ts";
import { EFFECTOR_SHAPES } from "./up-agents-effectors.ts";
import type { AgentsInput, AgentsRuntime } from "./up-agents-types.ts";
import type { UpArgs } from "./up-args.ts";
import type { wireCoordinatorCredentials } from "./up-context-prompt.ts";
import { type BotIdentity, botIdentity, repositoryOwner } from "./up-github.ts";
import { wireIntake } from "./up-intake.ts";
import { loadIntegrations } from "./up-integrations.ts";
import { LOCAL_BOT, localFactory } from "./up-local-agents.ts";
import { LOCAL_REPO } from "./up-local-git.ts";
import type { wireMcp } from "./up-mcp.ts";
import { agentStagesOf, loadPricesFile, warnUnpricedModels } from "./up-model-proxy.ts";
import { agentSandboxes, poolRefusal } from "./up-sandboxes.ts";
import { platformSecretStore } from "./up-secrets.ts";
import { planServeWorkers } from "./up-serve-workers.ts";
import { upConnection } from "./up-verify.ts";

const fail = (message: string): never => {
  throw new Error(message);
};

/** The workflows view (`GET workflows`) from the compiled factory. */
export function workflowsResponse(factory: CompiledFactory): WorkflowsResponse {
  return factory.workflows.map((w) => ({
    name: w.pin.name,
    version: w.pin.version,
    digest: w.pin.digest,
    ...(w.definition.metadata.description === undefined
      ? {}
      : { description: w.definition.metadata.description }),
    source: { path: w.source.file, ...(w.source.extends ? { extends: w.source.extends } : {}) },
    stages: w.definition.spec.stages.map((s) => ({
      id: s.id,
      kind: s.kind,
      ...(s.when === undefined ? {} : { when: s.when }),
      ...(s.kind === "agent" ? { agent: s.agent ?? s.id } : {}),
      ...((s.kind === "agent" || s.kind === "gate" || s.kind === "verify_live") && s.gates
        ? { gates: s.gates }
        : {}),
      ...(s.kind === "approval" ? { approval: s.policy } : {}),
      ...(s.kind === "effect" ? { effector: s.effector } : {}),
    })),
    intake: factory.intake
      .filter((i) => i.workflow.split("@")[0] === w.pin.name)
      .map((i) => ({
        source: i.type,
        ...(i.filter ? { filter: JSON.stringify(i.filter) } : {}),
      })),
  }));
}

/**
 * The pools of every workflow that runs agents: what a pool check refuses here, and what a worker
 * may serve. A workflow whose agents are all fanout branches runs agents too (P2-R3a H6).
 */
export function agentPools(
  factory: CompiledFactory,
): Map<string, CompiledWorkflow["pools"][string]> {
  const pools = new Map<string, CompiledWorkflow["pools"][string]>();
  for (const w of factory.workflows)
    if (agentStagesOf(w).length > 0)
      for (const [name, spec] of Object.entries(w.pools)) pools.set(name, spec);
  return pools;
}

/** CEL for intake `when` and dedupe-key templates, declaring each binding by its value. */
export function intakeCel(expression: string, bindings: Record<string, unknown>) {
  const variables = Object.fromEntries(Object.entries(bindings).map(([k, v]) => [k, fromValue(v)]));
  const compiled = compileCel(expression, { variables } as never);
  if (!compiled.ok) return { ok: false as const, error: compiled.errors[0]?.message ?? "invalid" };
  const result = evaluateCel(compiled.program, bindings);
  return result.ok
    ? { ok: true as const, value: result.value }
    : { ok: false as const, error: result.error.message };
}

/** The bot: the App's `<slug>[bot]`, or, for a token, its user. */
async function defaultBot(
  github: GitHubClient,
  args: UpArgs,
  rt: AgentsRuntime,
): Promise<BotIdentity> {
  const signal = AbortSignal.timeout(30_000);
  if (!args.githubToken) {
    const store =
      rt.credentials ?? (await import("@agentrail/github-app")).platformCredentialStore();
    const listed = await store.list();
    if (listed.ok) {
      const apps = listed.value.apps.filter((a) => args.app === undefined || a.slug === args.app);
      if (apps.length === 1 && apps[0]) return botIdentity(github, apps[0].slug, signal);
    }
  }
  const user = await github.request(
    "user",
    (v) => {
      const login = (v as { login?: unknown } | null)?.login;
      if (typeof login !== "string") throw Error("not a user");
      return login;
    },
    { signal },
  );
  if (!user.ok) return fail(`cannot tell who the factory acts as: ${user.error.message}`);
  return {
    login: user.value,
    principal: { kind: "bot", id: user.value, displayName: user.value },
    git: { name: user.value, email: `${user.value}@users.noreply.github.com` },
  };
}

export async function loadAgentsConfig(
  input: AgentsInput,
  env: NonNullable<AgentsRuntime["env"]>,
  now: () => number,
  textCredentials: ReturnType<typeof wireCoordinatorCredentials>,
) {
  const { args, rt, warn } = input;
  // 1. Configuration: .factory/ compiled, with its agents.
  const factoryDir = join(input.root, ".factory");
  const docs = readFactoryDir(factoryDir);
  if (!docs.ok)
    return fail(
      `cannot read ${factoryDir}: ${docs.error.map((e) => `${e.file}: ${e.message}`).join("; ")}`,
    );
  // `.factory/resources`, the resource catalog, isn't read as configuration (`readFactoryDir`).
  const documents: FactoryDocument[] = docs.value;
  const factoryDoc = documents.find(
    (d) => (d.data as { kind?: unknown } | null)?.kind === "Factory",
  )?.data as
    | {
        metadata?: { name?: string };
        spec?: {
          intake?: {
            sources?: WorkSourceConfig[];
            admission?: Admission;
            conversations?: NonNullable<FactorySpec["intake"]>["conversations"];
          };
          integrations?: Integrations;
        };
      }
    | undefined;
  const configured = factoryDoc?.spec?.integrations;
  // Linear's effectors exist only where Linear is configured (P2-34).
  const extraShapes = configured?.linear ? LINEAR_EFFECTOR_SHAPES : [];
  const effectorNames = [...EFFECTOR_SHAPES, ...extraShapes].map((e) => e.name);
  const compiled = await compileFactory(documents, {
    loadAgent: agentLoader(factoryDir),
    effectors: effectorNames,
  });
  if (!compiled.ok)
    return fail(
      `.factory/ doesn't compile:\n${compiled.error.map((e) => `  ${e.file}${e.path ? ` ${e.path}` : ""}: ${e.message}`).join("\n")}`,
    );
  const factory = args.local ? localFactory(compiled.value, input.owner) : compiled.value;

  // Prices: `--prices <file>` lets the model proxy enforce each run's dollar cap. Without a
  // price a model keeps only the token cap, and the warning says which workflows that affects.
  let prices: PriceInput | undefined = rt.prices;
  if (args.prices) {
    const loaded = loadPricesFile(args.prices, input.cwd ?? process.cwd());
    if (!loaded.ok)
      return fail(
        `--prices ${args.prices}: ${loaded.error.message}${loaded.error.problems.map((p) => `\n  ${p}`).join("")}`,
      );
    prices = loaded.value;
  }
  warnUnpricedModels(factory, prices, warn);
  const intakeSources: WorkSourceConfig[] = [
    ...(factoryDoc?.spec?.intake?.sources ?? []),
    ...factory.workflows.flatMap((w) =>
      (w.definition.spec.intake?.sources ?? []).map((s) => ({
        ...(s as WorkSourceConfig),
        workflow: w.pin.name,
      })),
    ),
  ].filter((source) => !args.local || !source.type.startsWith("github."));

  // The integrations' settings and secrets (P2-39), all checked before anything starts. Nothing
  // is read from the credential store unless something is configured.
  const integrations = await loadIntegrations({
    integrations: configured,
    sources: intakeSources,
    factory,
    name: factoryDoc?.metadata?.name ?? "factory",
    secrets: () => textCredentials.secretStore(rt.secrets ?? platformSecretStore()),
    hooks: args.hooksPort !== undefined,
  });
  for (const w of integrations.warnings) warn(w);
  const transport = rt.transport ?? outboundTransport;
  const transportFetch = ((input: string | URL | Request, init?: RequestInit) =>
    transport(
      new URL(input instanceof Request ? input.url : String(input)),
      init ?? {},
    )) as typeof fetch;

  /** The MCP wiring, once it runs (after the store's authority is settled, step 7). */
  let _mcp: Awaited<ReturnType<typeof wireMcp>> | undefined;

  // `--serve-workers`: who this coordinator is, and where it listens. Checked before anything
  // starts; the store is bound to it by the engine's first transaction (below).
  const plan =
    input.plan ??
    (args.serveWorkers
      ? planServeWorkers(args, input.stateDir, input.cwd ?? process.cwd(), rt.serveWorkers)
      : undefined);

  const declared = factoryDoc?.spec?.intake?.conversations;
  const workflow = declared?.workflow ?? env.FACTORY_THREAD_WORKFLOW;
  const optedIn = new Set(
    intakeSources.filter((s) => s.conversations ?? !declared).map((s) => s.id),
  );
  for (const s of intakeSources) {
    if (
      s.conversations &&
      (!workflow || !s.id || !["github.issue_comment", "slack.app_mention"].includes(s.type))
    )
      return fail(
        "conversations requires a named Slack mention or GitHub comment source and a thread workflow",
      );
    if (
      s.conversations &&
      s.type === "github.issue_comment" &&
      !s.filter?.repo &&
      !Array.isArray(s.filter?.labels)
    )
      return fail("GitHub conversations require a repository or label filter");
  }
  if (declared && !optedIn.size) warn("No intake source enables conversations.");
  const threads = declared ?? {
    workflow,
    actions: env.FACTORY_THREAD_ACTIONS === "1",
    attachments: env.FACTORY_THREAD_ATTACHMENTS === "1" ? "thread" : "off",
    results: env.FACTORY_THREAD_RESULTS === "1" ? "answers" : "off",
    triage:
      env.FACTORY_SLACK_THREAD_TRIAGE === "1"
        ? "source"
        : env.FACTORY_SLACK_THREAD_TRIAGE === "after_intent"
          ? "after_intent"
          : "off",
    approval_cards: true,
  };
  let botUser = env.FACTORY_SLACK_BOT_USER_ID;
  if (workflow) {
    const w = factory.workflows.find((w) => w.pin.name === workflow);
    if (!w) return fail(`Unknown thread workflow: ${workflow}`);
    for (const stage of w.definition.spec.stages) {
      if (stage.kind === "agent") {
        const permission =
          stage.permissions ??
          w.agents[stage.agent ?? stage.id]?.meta.permissions ??
          w.definition.spec.defaults?.permissions ??
          w.factoryDefaults.permissions ??
          "read_only";
        if (permission === "read_only") continue;
      } else if (["gate", "approval", "verify_live"].includes(stage.kind)) continue;
      return fail(`Thread workflow ${workflow} must be read-only (stage ${stage.id})`);
    }
    if (threads.actions && !plan) warn("Thread actions require a team coordinator.");
    if (threads.actions && threads.triage === "source")
      warn("Thread actions take precedence over source triage.");
    if (
      integrations.slack &&
      intakeSources.some((s) => s.type === "slack.app_mention" && optedIn.has(s.id))
    ) {
      const auth = await slackWebApi({ ...integrations.slack, fetch: transport }).identity();
      if (
        !auth.ok ||
        auth.value.team_id !== integrations.slack.team ||
        typeof auth.value.user_id !== "string" ||
        (botUser && botUser !== auth.value.user_id)
      )
        return fail(
          "Slack auth.test must confirm the configured team and bot user for conversations",
        );
      botUser = auth.value.user_id;
    }
  } else if (
    threads.actions ||
    threads.attachments !== "off" ||
    threads.results !== "off" ||
    threads.triage !== "off"
  )
    warn("Thread options require a conversation workflow.");
  // 2. Where agents may run.
  const sandboxes = agentSandboxes({
    devLocal: args.devUnsafeLocalSandbox === true,
    ...(args.sandbox && { sandbox: args.sandbox }),
    ...(rt.gateway ? { gateway: rt.gateway } : {}),
    env,
    ...(rt.localProvider ? { localProvider: rt.localProvider } : {}),
  });
  const pools = agentPools(factory);
  // A coordinator serving workers runs no agent itself: each worker checks its own sandboxes.
  const refusals = plan
    ? []
    : [...pools].map(([name, spec]) =>
        poolRefusal(name, spec, sandboxes, { devLocal: args.devUnsafeLocalSandbox === true }),
      );
  if (pools.size > 0 && refusals.length > 0 && refusals.every((r) => r !== undefined))
    fail(`no pool can run agents here:\n${refusals.map((r) => `  ${r}`).join("\n")}`);
  for (const r of refusals) if (r) warn(r);
  // Docker and the gateway image, checked now rather than at the first agent stage.
  if (
    !plan &&
    rt.gateway?.preflight &&
    [...pools.values()].some((spec) =>
      spec.providers.some((p) => rt.gateway?.types.includes(p.type)),
    )
  )
    for (const problem of rt.gateway.preflight()) warn(problem);
  if (args.devUnsafeLocalSandbox)
    warn(
      "--dev-unsafe-local-sandbox: agents run on this machine without isolation, as you, with your files and network. Use it only for development.",
    );

  // 3. GitHub: the connection, the bot, the repositories.
  const connection = args.local
    ? undefined
    : (rt.connection ??
      (await upConnection(args.app, rt.credentials, env.GITHUB_TOKEN, args.githubToken)));
  const github: GitHubClient = createGitHubClient({
    baseUrl: connection?.baseUrl ?? "https://github.invalid",
    tokenProvider: connection?.tokenProvider ?? {
      readOnly: true,
      getToken: async () => ({
        ok: false,
        error: { status: 0, message: "--local has no GitHub connection" },
      }),
    },
    ...(connection?.fetch ? { fetch: connection.fetch } : {}),
  });
  const host = connection?.host ?? "local";
  const web = host === "github.com" ? "https://github.com" : `https://${host}`;
  const bot = args.local ? LOCAL_BOT : (rt.bot ?? (await defaultBot(github, args, rt)));
  const repos = args.local
    ? [LOCAL_REPO]
    : [
        ...new Set(
          [
            ...(args.repos ?? []),
            // An issue source's repositories, and the one a push source (Sentry, Linear) works on.
            ...intakeSources.flatMap((s) => {
              const listed = s.filter?.repos;
              const one = s.filter?.repo;
              return [
                ...(Array.isArray(listed) ? listed : []),
                ...(typeof one === "string" ? [one] : []),
              ];
            }),
          ].map(repository),
        ),
      ];
  const owned = repositoryOwner(repos);
  if (!owned.ok) fail(owned.error.message);
  const repoOwner = (owned as { value: string }).value;

  // Push intake (P2-34): built now, started once the coordinator exists. Its effectors (Linear's)
  // join the engine's and the scheduler's.
  const pushSettings = integrations.push;
  const linearSettings = pushSettings?.linear;
  const pushWiring =
    pushSettings && connection
      ? wireIntake({
          stateDir: input.stateDir,
          sources: pushSettings.sources,
          github: { ...connection, repos, botLogin: bot.login },
          conversations: !!workflow && !declared,
          sourceSecrets: pushSettings.sourceSecrets,
          ...(factoryDoc?.spec?.intake?.admission
            ? { admission: factoryDoc.spec.intake.admission }
            : {}),
          cel: intakeCel,
          ...(args.hooksPort !== undefined && input.serve
            ? { hooks: { serve: input.serve, port: args.hooksPort } }
            : {}),
          relays: pushSettings.relays.map((r) => ({
            connection: { origin: r.origin, ...(rt.relayFetch ? { fetch: rt.relayFetch } : {}) },
            endpoint: { sourceId: r.sourceId, endpointId: r.endpointId, privateKey: r.privateKey },
          })),
          ...(linearSettings
            ? {
                linear: {
                  sourceId: linearSettings.sourceId,
                  organizationId: linearSettings.organizationId,
                  appUserId: linearSettings.appUserId,
                  poll: linearSettings.poll,
                  client: createLinearClient({
                    token: () => linearSettings.token(),
                    fetch: transportFetch,
                    now,
                    ...(rt.linearEndpoint
                      ? {
                          endpoint: rt.linearEndpoint,
                          loopbackTest: rt.linearEndpoint.startsWith("http://127.0.0.1"),
                        }
                      : {}),
                  }),
                },
              }
            : {}),
          now,
          onWarning: warn,
        })
      : undefined;

  return {
    documents,
    threads,
    optedIn,
    botUser,
    effectorNames,
    factoryDir,
    factoryDoc,
    configured,
    factory,
    prices,
    intakeSources,
    integrations,
    transport,
    plan,
    sandboxes,
    pools,
    connection,
    github,
    host,
    web,
    bot,
    repos,
    repoOwner,
    pushWiring,
  };
}
