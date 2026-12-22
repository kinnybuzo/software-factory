import { createHash } from "node:crypto";
import { join } from "node:path";
import type { IntakeEventReceivedPayload } from "@agentrail/contracts";
import {
  type Connection,
  createGitHubCommentAdapter,
  createGitHubCommentPoller,
  createPushIntake,
  GITHUB_ISSUE_COMMENT,
  type GitHubCommentCoordinator,
  githubCommentPermission,
  type InboundDelivery,
  openPushAdmissionStore,
  type PushAdapter,
  type PushIntakeOptions,
  reader,
  repository,
  type WorkSourceConfig,
} from "@agentrail/intake";
import {
  createLinearEffectors,
  createLinearSessionAdapter,
  LINEAR_SESSION_CREATED,
  LINEAR_SESSION_PROMPTED,
  type LinearClient,
  type LinearInstallation,
  pollLinearSinceCursor,
} from "@agentrail/linear";
import { type RelayConnection, type RelayEndpoint, relayClient } from "@agentrail/relay/client";
import type { Serve } from "@agentrail/server";
import { serveHooks } from "@agentrail/server";
import { type Coordinator, type DirectoryView, durationMs } from "@agentrail/workflow";
import { intakeCursor } from "./up-intake-cursor.ts";

type IntakeOptions = Omit<PushIntakeOptions, "adapters"> & {
  stateDir: string;
  hooks?: { serve: Serve; port: number; hostname?: string };
  relays?: readonly { connection: RelayConnection; endpoint: RelayEndpoint }[];
  linear?: LinearInstallation & { sourceId: string; client: LinearClient; poll?: boolean };
  github?: Connection & { repos: readonly string[]; botLogin?: string };
  now?: () => number;
  onWarning?: (message: string) => void;
};

type IntakeCoordinator = Pick<Coordinator, "recordIntake" | "submitWorkItem"> &
  Partial<GitHubCommentCoordinator>;

type IntakeRuntime = {
  /** What new deliveries go to: factory up's gated coordinator, refused while it starts or drains. */
  coordinator: IntakeCoordinator;
  /**
   * What startup's replay of pending admissions goes to (P2-R3f H1). Startup has checked the
   * store's authority, and no listener is open yet, so this is the coordinator itself: the gated
   * one is closed until startup ends, and a pending admission (a delivery refused during the last
   * shutdown, say) would otherwise stop every start. Deferred thread work runs after startup
   * and always goes through the live coordinator. Default: `coordinator`.
   */
  replay?: IntakeCoordinator;
  directory: () => RequesterDirectory | Promise<RequesterDirectory>;
};

type RequesterDirectory = Pick<DirectoryView, "resolve" | "roles"> &
  Partial<Pick<DirectoryView, "mode" | "user">>;

const linearSessionTypes = new Set<string>([LINEAR_SESSION_CREATED, LINEAR_SESSION_PROMPTED]);
// Allow for both provider clock skew and delayed visibility of sessions and prompts.
const linearOverlapMs = 300_000;
const linearInitialLookbackMs = 300_000;
const refusalWarningIntervalMs = 60_000;

function auditRecord(
  sourceType: string,
  delivery: InboundDelivery,
  reason?: string,
): IntakeEventReceivedPayload {
  const { sourceId, body } = delivery;
  // Keep audit ids separate from work admission ids and keep unverified headers out of the log.
  const digest = createHash("sha256")
    .update(JSON.stringify([sourceId, sourceType, reason ?? null]))
    .update(body)
    .digest("hex");
  return {
    deliveryId: `push-audit:${digest}`,
    sourceId,
    sourceType,
    outcome: reason ? "rejected" : "ignored",
    reason: reason ?? "unsupported_event",
  };
}

/** Prepare the effectors before constructing the engine, then start intake with its coordinator.
 * Signing secrets and endpoint keys are supplied by the coordinator's private configuration. */
export function wireIntake(options: IntakeOptions) {
  const { linear, stateDir, now = Date.now, onWarning = () => {} } = options;
  const { github } = options;
  const stopPermissions = new AbortController();
  const sources = options.sources.filter(
    ({ type }) => type === GITHUB_ISSUE_COMMENT || /^(sentry|pagerduty|linear)\./.test(type),
  );
  const commentSources = sources.filter(({ type }) => type === GITHUB_ISSUE_COMMENT);
  if (commentSources.length && !github)
    throw Error("GitHub comment sources need a GitHub connection");
  const commentOptions = github?.botLogin ? { botLogin: github.botLogin } : {};
  const enabled = (s: WorkSourceConfig) =>
    s.conversations === true &&
    (typeof s.filter?.repo === "string" || Array.isArray(s.filter?.labels));
  const adapters: Record<string, PushAdapter> = Object.create(null);
  if (linear) adapters[linear.sourceId] = createLinearSessionAdapter(linear);
  for (const source of commentSources)
    if (source.id)
      adapters[source.id] = createGitHubCommentAdapter({
        ...commentOptions,
        conversations: enabled(source),
      });
  for (const source of sources) {
    if (linearSessionTypes.has(source.type) && (!linear || source.id !== linear.sourceId))
      throw Error("Linear session sources need a configured app installation");
  }

  const compiled = createPushIntake({
    ...options,
    sources,
    adapters,
    ...(github && {
      githubCommentPermission:
        options.githubCommentPermission ??
        githubCommentPermission(
          reader(github, { until: 0, failures: 0 }, now, stopPermissions.signal, onWarning).get,
        ),
    }),
  });
  if (!compiled.ok) throw Error(compiled.error.join("\n"));
  const intake = compiled.value;
  const routeTypes = new Map<string, string>();
  for (const { id, type } of sources) {
    if (id && !routeTypes.has(id)) routeTypes.set(id, type);
  }
  const hookSources = new Set(options.sourceSecrets?.map(({ sourceId }) => sourceId));
  for (const [id, type] of routeTypes) {
    if (
      !hookSources.has(id) &&
      type !== GITHUB_ISSUE_COMMENT &&
      !(linear?.sourceId === id && linear.poll)
    )
      throw Error(`No signing credentials for intake source ${id}`);
  }
  const effectors = linear ? createLinearEffectors(linear.client, linear) : [];
  const relaySources = new Set<string>();
  const relayEndpoints = new Set<string>();
  const relays = (options.relays ?? []).map(({ connection, endpoint }) => {
    const id = endpoint.sourceId;
    const sourceType = routeTypes.get(id);
    if (!sourceType || !/^(sentry|pagerduty)\./.test(sourceType) || !hookSources.has(id))
      throw Error("Relay endpoints require a configured Sentry or PagerDuty source");
    if (relaySources.has(id)) throw Error(`Intake source ${id} has multiple relay endpoints`);
    if (!/^[0-9a-f]{32}$/.test(endpoint.endpointId))
      throw Error(`Invalid relay endpoint for intake source ${id}`);
    if (relayEndpoints.has(endpoint.endpointId))
      throw Error("A relay endpoint cannot serve more than one intake source");
    relaySources.add(id);
    relayEndpoints.add(endpoint.endpointId);
    return { connection, endpoint, sourceType };
  });

  let started = false;
  return {
    effectors,
    admitsGitHub: intake.admitsGitHub,
    async start(runtime: IntakeRuntime) {
      if (started) throw Error("Push intake is already started");
      started = true;
      try {
        return await start(runtime);
      } catch (error) {
        started = false;
        throw error;
      }
    },
  };

  async function start({ coordinator, replay, directory }: IntakeRuntime) {
    const stop = new AbortController();
    const store = openPushAdmissionStore(join(stateDir, "push-admission"));
    const replayed = await intake.resumePending(replay ?? coordinator, store, coordinator);
    if (!replayed.ok) throw Error("Could not replay pending push intake");

    // One entry per configured source. Keep diagnostics local to this process.
    const refusals = new Map<string, { count: number; reported: number; reportedAt: number }>();

    function reportRefusals() {
      const at = now();
      for (const [sourceId, stats] of refusals) {
        if (stats.count === stats.reported || at - stats.reportedAt < refusalWarningIntervalMs)
          continue;
        stats.reported = stats.count;
        stats.reportedAt = at;
        onWarning(`Intake source ${sourceId}: ${stats.count} unauthenticated deliveries refused`);
      }
    }

    async function receive(delivery: InboundDelivery) {
      const sourceType = routeTypes.get(delivery.sourceId);
      if (!sourceType) return "rejected" as const;
      const at = now();
      const result = await intake.processDelivery(delivery, at, directory, coordinator, store);
      if (!result.ok && !("authenticated" in result)) return "unavailable" as const;
      if (!result.ok && !result.authenticated) {
        const { sourceId } = delivery;
        const stats = refusals.get(sourceId) ?? { count: 0, reported: 0, reportedAt: -Infinity };
        stats.count = Math.min(stats.count + 1, Number.MAX_SAFE_INTEGER);
        refusals.set(sourceId, stats);
        return "unauthorized" as const;
      }
      if (result.ok && result.value.matches.length) return "accepted" as const;
      const written = await coordinator.recordIntake(
        auditRecord(sourceType, delivery, result.ok ? undefined : result.error.code),
      );
      if (!written.ok) return "unavailable" as const;
      return result.ok ? ("accepted" as const) : ("rejected" as const);
    }

    const polls: { sourceId: string; run(): Promise<void> }[] = relays.map(
      ({ connection, endpoint, sourceType }) => {
        const cursor = intakeCursor(
          join(stateDir, `relay-intake-${endpoint.sourceId}-${endpoint.endpointId}.json`),
        );
        const relay = relayClient(
          {
            ...connection,
            fetch(request) {
              const signal = AbortSignal.any([
                request.signal,
                stop.signal,
                AbortSignal.timeout(30_000),
              ]);
              return (connection.fetch ?? fetch)(new Request(request, { signal }));
            },
          },
          endpoint,
        );
        let acked = 0;
        async function run() {
          const after = cursor.value ?? 0;
          if (after > acked) {
            await relay.ack(after);
            acked = after;
          }
          const result = await relay.process(
            after,
            async (delivery, seq) => {
              if ((await receive(delivery)) === "unavailable")
                throw Error("Relay intake unavailable");
              cursor.save(seq);
              return true;
            },
            {
              signal: stop.signal,
              async commitLoss({ from, through, sourceId }) {
                const result = await coordinator.recordIntake({
                  deliveryId: `${sourceId}:relay-lost:${from}-${through}`,
                  sourceId,
                  sourceType,
                  outcome: "rejected",
                  reason: "relay_lost",
                });
                if (!result.ok) throw Error("Relay loss was not recorded");
                cursor.save(through);
                return true;
              },
            },
          );
          acked = result.through;
          if (result.gap !== undefined)
            onWarning(
              `Intake source ${endpoint.sourceId}: unreported relay gap at sequence ${result.gap}`,
            );
        }
        return { sourceId: endpoint.sourceId, run };
      },
    );

    const commentPollers = github
      ? commentSources.flatMap((source) => {
          const sourceId = source.id as string; // createPushIntake validated every source ID.
          const filterRepo = source.filter?.repo;
          const lookbackMs = durationMs(
            typeof source.filter?.maxAge === "string" ? source.filter.maxAge : undefined,
          );
          const repos = typeof filterRepo === "string" ? [filterRepo] : github.repos;
          // Explicit repo scoping is sufficient for opt-in threads. Keep label filters
          // in the normal admission path and unscoped installations command-only.
          const conversations = enabled(source);
          return [...new Set(repos.map(repository))].flatMap((repo) =>
            (conversations ? [false, true] : [false]).map((inline) => {
              const poller = createGitHubCommentPoller({
                ...github,
                ...commentOptions,
                inline,
                conversations,
                sourceId,
                repo,
                ...(lookbackMs === undefined ? {} : { lookbackMs }),
                cursorPath: join(
                  stateDir,
                  `github-comments-${inline ? "inline-" : ""}${sourceId}-${encodeURIComponent(`${github.host}/${repo}`)}.json`,
                ),
                now,
                receive: async (event, at) =>
                  intake.processPolledGitHubComment(
                    event,
                    at,
                    await directory(),
                    coordinator,
                    store,
                  ),
              });
              polls.push({
                sourceId,
                async run() {
                  const result = await poller.poll();
                  if (!result.ok) throw Error(result.error.message);
                },
              });
              return poller;
            }),
          );
        })
      : [];

    if (linear?.poll) {
      const { client, sourceId, organizationId, appUserId } = linear;
      const cursor = intakeCursor(
        join(stateDir, `linear-server-cursor-${sourceId}-${organizationId}-${appUserId}.json`),
      );
      let retryAt = 0;
      async function run() {
        const time = now();
        if (time < retryAt) return;
        const result = await pollLinearSinceCursor(
          client,
          {
            sourceId,
            organizationId,
            appUserId,
            now: time,
            initialLookbackMs: linearInitialLookbackMs,
            overlapMs: linearOverlapMs,
            ...(cursor.value === undefined ? {} : { serverCursor: cursor.value }),
          },
          stop.signal,
        );
        if (!result.ok) {
          retryAt = result.error.retryAt ?? 0;
          throw Error("Linear polling failed");
        }
        for (const observation of result.value.observations) {
          const admitted = await intake.recordAndSubmit(
            observation,
            await directory(),
            coordinator,
            store,
          );
          if (!admitted.ok) throw Error("Linear admission failed");
        }
        if (result.value.serverCursor !== undefined && result.value.serverCursor !== cursor.value)
          cursor.save(result.value.serverCursor);
      }
      polls.push({ sourceId, run });
    }

    const hooks =
      options.hooks && hookSources.size
        ? await serveHooks({ ...options.hooks, sources: hookSources, now, receive })
        : undefined;
    let polling: Promise<void> | undefined;
    let closing: Promise<void> | undefined;
    return {
      hooks,
      diagnostics() {
        return Array.from(refusals, ([sourceId, { count }]) => ({
          sourceId,
          unauthenticatedRefusals: count,
        }));
      },
      poll() {
        if (stop.signal.aborted) return Promise.resolve();
        polling ??= Promise.all(
          polls.map(async ({ sourceId, run }) => {
            try {
              await run();
            } catch {
              if (!stop.signal.aborted)
                onWarning(`Intake source ${sourceId}: poll failed; will retry`);
            }
          }),
        )
          .then(reportRefusals)
          .finally(() => {
            polling = undefined;
          });
        return polling;
      },
      close() {
        closing ??= (async () => {
          stop.abort();
          stopPermissions.abort();
          for (const poller of commentPollers) poller.stop();
          try {
            await hooks?.close();
          } finally {
            await polling;
          }
        })();
        return closing;
      },
    };
  }
}
