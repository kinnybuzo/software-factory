/**
 * The coordinator's HTTP API v0 (packages/contracts/src/api.ts) as a Hono app.
 *
 * Runtime-neutral: it is a fetch handler. serve-node.ts and serve-bun.ts put it on a socket.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  type AccessAction,
  type ActionRefusal,
  API_PREFIX,
  API_ROUTES,
  type ApiError,
  type ApprovalChannel,
  approverRunEvent,
  type DirectoryAuthentication,
  EVENT_HEAD_HEADER,
  type EventId,
  type FactoryEvent,
  type HealthResponse,
  type InboxResponse,
  type LedgerResponse,
  type MeResponse,
  type NodeForgetResponse,
  type NodeTokenResponse,
  type Principal,
  type RunActionRequest,
  type RunActionResponse,
  type RunDetailResponse,
  type RunsResponse,
  type Sha256,
  TEAM_API_ROUTES,
  type WorkflowsResponse,
  type WorkItemCreated,
  type WorkItemsResponse,
} from "@agentrail/contracts";
import { DeviceRefusal, type TeamCommand } from "@agentrail/directory";
import { REMOTE_ADDR_HEADER } from "@agentrail/net";
import { BlobUnavailable, isNodeId } from "@agentrail/sync";
import {
  type BlobStore,
  type Coordinator,
  hydrateRestrictedArtifact,
  validRestrictedArtifact,
  type WorkItemRequest,
} from "@agentrail/workflow";
import { type Context, Hono } from "hono";
import { artifactView } from "./agent-views.ts";
import {
  type AutonomyOperator,
  autonomyRoutes,
  type createAutonomyControls,
} from "./autonomy/index.ts";
import { type BenchmarkRoutesOptions, benchmarkRoutes } from "./benchmark-routes.ts";
import { type ChangeGroupRoutesOptions, changeGroupRoutes } from "./change-group-routes.ts";
import { type ConfigStudioOptions, configStudioRoutes } from "./config-routes.ts";
import { type ConnectionsOptions, connectionRoutes } from "./connection-routes.ts";
import { type ContextRoutesOptions, contextRoutes } from "./context-routes.ts";
import { controlRoutes } from "./control-routes.ts";
import type { DemoTeam } from "./demo.ts";
import { directoryCommand, nodeGrant } from "./directory-request.ts";
import { MCP_SETUP_ROUTES, type McpSetupOptions, mcpSetupRoutes } from "./mcp-setup-routes.ts";
import { mountPhase4Views, type Phase4ViewsOptions, phase4Viewer } from "./phase4-views/index.ts";
import { blobPolicies } from "./policies.ts";
import { type PolicyRoutesOptions, policyRoutes } from "./policy-routes.ts";
import { type PushOptions, pushRoutes } from "./push-routes.ts";
import { isRecord, isRefusal, parseAction, parseWorkItem, SHA256 } from "./requests.ts";
import { type ResourceRoutesOptions, resourceRoutes } from "./resource-routes.ts";
import { restrictedBlobResponse } from "./restricted-access.ts";
import { reviewPreviewRoutes } from "./review-preview-routes.ts";
import { isEventId, type ReadModelSource } from "./source.ts";
import { type SseOptions, sseHub } from "./sse.ts";
import { type AuditExportHost, type SsoOptions, ssoRoutes } from "./sso-routes.ts";
import { notBuiltPage, serveStatic, signInPage } from "./static.ts";
import { type StatusRoutesOptions, statusRoutes } from "./status-routes.ts";
import {
  actionRefusal,
  authenticate,
  type Caller,
  denied,
  directoryResponse,
  eventAccess,
  eventAccessFromRights,
  type Listener,
  loginSessions,
  meResponse,
  nodeView,
  resolveCaller,
  type ServerEnv,
  servesTls,
  type TeamOptions,
  viewerRights,
} from "./team.ts";

export { parseAction } from "./requests.ts";

export type ActionHandler = (
  runId: string,
  request: RunActionRequest,
  caller?: { actor: Principal; authenticatedBy: DirectoryAuthentication },
) => Promise<{ ok: true } | (ApiError & { status?: number })>;

export interface AppOptions {
  actionChannel?: ApprovalChannel;
  changeGroups?: ChangeGroupRoutesOptions;
  team?: TeamOptions;
  /**
   * Optional restricted-content read-rights check when an outer host (such as `apps/hosted`)
   * performs authentication and role resolution instead of `team`. Returns `null` if access
   * has been revoked, or `{ restricted }` for whether restricted runs/events/blobs are visible.
   */
  readRights?: () => { restricted: boolean } | null | Promise<{ restricted: boolean } | null>;
  /** Sample team data for the local, read-only demo. */
  demo?: DemoTeam;
  sso?: SsoOptions;
  audit?: AuditExportHost;
  status?: StatusRoutesOptions;
  source: ReadModelSource;
  version: string;
  /** The local owner, returned by GET me. */
  me: Principal;
  /** The listening port. Read per request, so port 0 works once the socket is bound. */
  port: () => number;
  /** A built web app directory (with index.html). Undefined serves a "not built" page. */
  webDir?: string | undefined;
  /** Verify-only fallback for rerun_gate when no coordinator is installed. */
  actions?: ActionHandler | undefined;
  coordinator?: Pick<Coordinator, "submitWorkItem" | "act" | "estimate">;
  workflows?: () => WorkflowsResponse | Promise<WorkflowsResponse>;
  blobs?: Pick<BlobStore, "get">;
  sse?: SseOptions;
  /**
   * Phase 2 Wave 3 (P2-38): the team's context records (`TEAM_API_ROUTES.context` and
   * `contextRecord`) over P2-28's service. Served in team mode, and read-only on a replica.
   */
  context?: ContextRoutesOptions;
  wave4?: PolicyRoutesOptions;
  /** P2-38: `TEAM_API_ROUTES.connect` and `connections`, over the running broker (P2-30). */
  connections?: ConnectionsOptions;
  /**
   * MCP server setup (add or update a server and its per-profile tool allowlists in `.factory/`)
   * and the live scoped tool test (`MCP_SETUP_ROUTES`).
   */
  mcpSetup?: McpSetupOptions;
  /** P2-38: web push registrations (`pushKey`, `pushSubscriptions`, `pushSubscription`; P2-31). */
  push?: PushOptions;
  /**
   * P2-39: P2-31's Slack link page, GET and POST `LINK_ROUTE`, on a coordinator's tailnet listener
   * only, for a caller the directory knows (WhoIs). It gets the caller the server authenticated.
   */
  link?: (
    request: Request,
    caller: { actor: Principal; proof: DirectoryAuthentication },
  ) => Promise<Response>;
  /**
   * P2-39: the factory MCP (P2-32) at `MCP_ROUTE`, on the loopback listener only. Its handler
   * checks the origin and its own bearer session on every request, so it is answered before the
   * browser checks (Host, Origin, the directory), which no MCP client passes.
   */
  mcp?: (request: Request) => Promise<Response>;
  /** Issue a run-scoped bearer for the owner on the coordinator host. */
  factoryMcpSessions?: (body: unknown) => Promise<Response>;
  factoryMcpSessionRevoke?: (body: unknown) => Promise<Response>;
  /** Phase 4 Wave 2/3 (P4-10b / P4-15): authenticated team/global autonomy kill switches, demotion and operator views. */
  autonomy?: {
    controls: ReturnType<typeof createAutonomyControls>;
    operator?: (c: Context<ServerEnv>) => Promise<AutonomyOperator | undefined>;
    tenantId?: string;
    teamId?: string;
    /** Installation-wide grant required for global switches; defaults to false in team mode. */
    factoryOperator?: (userId: string) => boolean | Promise<boolean>;
    /** Phase 4 Wave 3 (P4-15): authenticated operator evidence, audit, calibration, replay & opaque ref views. */
    views?: Omit<Phase4ViewsOptions, "source" | "viewer">;
  };
  /** ADR-0028: Turnkey Web Config Studio over `.factory/`. */
  configStudio?: ConfigStudioOptions;
  /** ADR-0028: Multi-variant Benchmark Suites & Pareto Frontier API. */
  benchmarks?: BenchmarkRoutesOptions;
  /** Worktree resource manager, CoW shared caches & repo quick commands. */
  resources?: ResourceRoutesOptions;
}

/** Where the Slack link page is (P2-31): `<web app>/link`. */
export const LINK_ROUTE = "/link";
/** Where the factory MCP is (P2-32). */
export const MCP_ROUTE = "/mcp";

/** Content Security Policy for the built web app. React 19 hoists `<style>` elements, so styles
 * need 'unsafe-inline'; scripts never do. */
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": CSP,
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

/** Emitted only on HTTPS/TLS responses (RFC 6797). */
export const HSTS_HEADER = "max-age=31536000; includeSubDomains";

/** A transaction-consistent diagnostic snapshot, available on the owner socket. */
export const OWNER_SNAPSHOT_ROUTE = `${API_PREFIX}/owner/snapshot`;

export const HEAD_HEADER = EVENT_HEAD_HEADER;

const RUN_ID = /^r_[A-Za-z0-9]{1,40}$/;
const MAX_JSON_BYTES = 16 * 1024;

/**
 * Reads a request body as UTF-8, stopping (and cancelling the body) as soon as it passes `max`
 * bytes, so an oversized request costs at most `max` bytes of memory. Undefined when too large.
 */
export async function readLimited(request: Request, max: number): Promise<string | undefined> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > max) {
    await request.body?.cancel().catch(() => {});
    return undefined;
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

export function error(
  c: Context,
  status: number,
  message: string,
  headers: Record<string, string> = {},
  code?: ActionRefusal,
) {
  const body: ApiError = { ok: false, error: message, ...(code ? { code } : {}) };
  return c.json(body, status as 400, headers);
}

export function createApp(options: AppOptions) {
  const { source } = options;
  // Approval policies come from the pinned configurations the engine stored as blobs.
  const demo = options.team ? undefined : options.demo;
  const team = options.team ?? demo?.team;
  const context = options.context ?? demo?.context;
  const blobs = team?.replica?.blobs ?? options.blobs;
  if (blobs) source.usePolicies?.(blobPolicies(blobs));
  const hub = sseHub(source, options.sse);
  const app = new Hono<ServerEnv>();
  const sessions = loginSessions(team?.now);

  async function contextProvenance(events: readonly FactoryEvent[]) {
    const grants = events.flatMap((event) =>
      event.type === "lease.granted" ? [event.payload] : [],
    );
    const attempts = await source.contextProvenance?.(grants);
    return attempts?.length ? { contextProvenance: attempts } : {};
  }

  /** `disclosed` false: what the node is, and nothing about its log (ADR-0015's `GET health`). */
  async function health(c: Context<ServerEnv>, disclosed = true) {
    if (disclosed) {
      const head = await source.head();
      if (head) c.header(HEAD_HEADER, head);
    }
    // What this server handles beyond reading runs, so a client needn't probe the action routes.
    const capabilities: NonNullable<HealthResponse["capabilities"]> = [
      ...(options.actions ? (["verify"] as const) : []),
      ...(options.coordinator ? (["agents"] as const) : []),
    ];
    const body: HealthResponse = {
      ok: true,
      version: options.version,
      mode: "local",
      capabilities: team?.replica ? [] : capabilities,
      ...(team && (team.replica || !disclosed || c.get("caller"))
        ? { node: c.get("node") ?? (await nodeView(team)) }
        : {}),
    };
    return c.json(body);
  }

  /** The built web app's files. They hold no factory data. */
  async function webApp(c: Context<ServerEnv>) {
    // A cross-site link cannot send a Strict session cookie. Serve a data-free page
    // that requests the bytes from the existing authenticated, retention-aware API.
    const resultPage =
      /^\/results\/(sha256:[a-f0-9]{64})\/([a-z][a-z0-9_]{0,62}\.(png|jpeg|mp4|webm|txt|md|csv))$/.exec(
        c.req.path,
      );
    if (resultPage) {
      const [, hash, filename, extension] = resultPage;
      const src = API_ROUTES.blob.replace(":hash", hash as string);
      const preview =
        extension === "png" || extension === "jpeg"
          ? `<img style="max-width:100%" alt="Screenshot" src="${src}">`
          : extension === "mp4" || extension === "webm"
            ? `<video controls playsinline style="max-width:100%" src="${src}"></video>`
            : "";
      return c.html(
        '<!doctype html><meta name="viewport" content="width=device-width"><title>AgentRail result</title>' +
          '<main style="font:1rem system-ui;max-width:76rem;margin:3rem auto"><h1>' +
          filename +
          "</h1>" +
          preview +
          '<p><a download="' +
          filename +
          '" href="' +
          src +
          '">Download file</a> · <a href="/">Open AgentRail</a></p>' +
          "<p>Use a signed-in factory session. Expired files are unavailable.</p></main>",
        200,
        { "cache-control": "no-store" },
      );
    }
    if (!options.webDir)
      return c.html(notBuiltPage(undefined), 404, { "cache-control": "no-cache" });
    // The raw (still percent-encoded) path: serveStatic decodes it exactly once.
    const result = await serveStatic(options.webDir, new URL(c.req.url).pathname);
    if (result.status === 404 && c.req.path === "/")
      return c.html(notBuiltPage(options.webDir), 404, { "cache-control": "no-cache" });
    return new Response(
      c.req.method === "HEAD" ? null : (result.body as Uint8Array<ArrayBuffer> | null),
      {
        status: result.status,
        headers: result.headers,
      },
    );
  }

  const enforceReadRights = Boolean(team || options.readRights);
  async function readRights(c: Context<ServerEnv>): Promise<{ restricted: boolean } | null> {
    if (team) return viewerRights(team, c.get("caller"));
    if (options.readRights) return options.readRights();
    return { restricted: true };
  }

  function accessFor(c: Context<ServerEnv>) {
    if (team) {
      const cookie = c.req.header("cookie") ?? "";
      return eventAccess(
        team,
        c.get("caller"),
        () => sessions.valid(cookie),
        source.restrictedEvent,
      );
    }
    if (options.readRights)
      return eventAccessFromRights(options.readRights, source.restrictedEvent);
    return;
  }

  app.use("*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
      if (name !== "content-security-policy" || !c.res.headers.has(name))
        c.res.headers.set(name, value);
    if (
      servesTls(team, c.env?.listener ?? "loopback") &&
      !c.res.headers.has("strict-transport-security")
    )
      c.res.headers.set("strict-transport-security", HSTS_HEADER);
    if (
      (c.req.path.startsWith(`${API_PREFIX}/`) || c.req.path === "/healthz") &&
      !c.res.headers.has("cache-control")
    )
      c.res.headers.set("cache-control", "no-store");
  });

  // The factory MCP authenticates every request itself (a bearer per session), on loopback only.
  if (options.mcp) {
    const mcp = options.mcp;
    app.all(MCP_ROUTE, async (c, next) => {
      if ((c.env?.listener ?? "loopback") !== "loopback") return next();
      const response = await mcp(c.req.raw);
      const headers = new Headers(response.headers);
      if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
      return new Response(response.body, { status: response.status, headers });
    });
  }

  // Check Host and Origin against the listener that actually accepted the connection.
  app.use("*", async (c, next) => {
    const host = c.req.header("host");
    const port = options.port();
    const listener = c.env?.listener ?? "loopback";
    const allowed =
      listener === "tailnet"
        ? team?.tailnet?.hosts.includes(host ?? "")
        : host === `127.0.0.1:${port}` ||
          host === `localhost:${port}` ||
          (listener === "owner_socket" && host === "localhost");
    if (!allowed) return error(c, 403, `host not allowed: ${host ?? "(none)"}`);
    // CSRF: state-changing requests must come from our own origin.
    // The SAML assertion consumer receives a cross-site POST from the identity provider.
    // Its adapter verifies the signed assertion and binds it to the browser request.
    const samlCallback =
      options.sso &&
      !team?.replica &&
      c.req.path === "/api/v0/sso/saml/acs" &&
      c.req.method === "POST";
    if (!SAFE.has(c.req.method) && !samlCallback) {
      const origin = c.req.header("origin");
      if (origin !== `${servesTls(team, listener) ? "https" : "http"}://${host}`)
        return error(c, 403, `origin not allowed: ${origin ?? "(none)"}`);
    }
    await next();
  });

  if (options.status && !team?.replica) statusRoutes(app, options.status);
  const hosted =
    (options.sso || options.audit) && !team?.replica
      ? ssoRoutes(options.sso, options.audit ?? options.sso?.audit)
      : undefined;
  if (hosted)
    app.use("/api/v0/sso/*", async (c, next) => {
      // factory-net supplies the peer socket address only on the tailnet listener.
      const addr = c.env?.listener === "tailnet" ? c.req.header(REMOTE_ADDR_HEADER) : undefined;
      const ip = addr?.match(/^\[([^\]]+)\]:\d+$|^([\d.]+):\d+$/);
      return (await hosted(c.req.raw, undefined, ip?.[1] ?? ip?.[2] ?? addr)) ?? next();
    });

  for (const [route, handle] of [
    [TEAM_API_ROUTES.factoryMcpSessions, options.factoryMcpSessions],
    [TEAM_API_ROUTES.factoryMcpSessionRevoke, options.factoryMcpSessionRevoke],
  ] as const) {
    app.post(route, async (c) => {
      const listener = c.env?.listener ?? "loopback";
      if (team?.replica) return denied(c, "read_only_replica");
      const allowed = async () =>
        listener === ((await team?.directory()) ? "owner_socket" : "loopback");
      if (listener === "tailnet" || !(await allowed())) return denied(c, "role_required");
      if (!handle) return error(c, 404, "Factory MCP is unavailable");
      const body = await jsonBody(c);
      if (!body.ok) return body.response;
      // A solo coordinator can initialize its team while a loopback request is uploading.
      if (team && !(await allowed())) return denied(c, "role_required");
      return handle(body.value);
    });
  }

  if (team) {
    async function changeDirectory(
      c: Context,
      command: TeamCommand,
      actor: Principal,
      authenticatedBy: DirectoryAuthentication,
    ) {
      if (!team?.changeDirectory) return error(c, 501, "directory changes unavailable");
      const result = await team.changeDirectory(
        { ...command, authenticatedBy },
        actor,
        c.req.header("idempotency-key") ?? randomUUID(),
      );
      if (!result.ok)
        return result.error === "role_required"
          ? denied(c, "role_required", "directory.manage")
          : c.json(
              {
                ok: false,
                error:
                  command.kind === "reactivate_user" && result.error === "duplicate"
                    ? "user is already active"
                    : result.error,
                code: result.error,
              },
              409,
            );
      return c.json({ ok: true }, 202);
    }
    app.use("*", async (c, next) => {
      const listener = c.env?.listener ?? "loopback";
      const directoryPost = c.req.path === TEAM_API_ROUTES.users && c.req.method === "POST";
      const input = directoryPost ? await jsonBody(c) : undefined;
      const initializing = input?.ok && isRecord(input.value) && input.value.kind === "initialize";
      if (team.replica && listener === "tailnet") return denied(c, "unauthenticated");
      const snapshot = team.replica ? undefined : await team.directory();
      const teamMode = Boolean(team.replica || snapshot);
      // A proxy must never reach the bootstrap coordinator as a solo owner.
      if (team.oidc && !teamMode && listener === "loopback" && c.req.path !== "/healthz")
        return denied(c, "unauthenticated");
      // Only the coordinator host's owner creates the directory. Once it exists, a caller is
      // authenticated first like any other (401 without an identity) and then told it exists.
      if (initializing && !teamMode) {
        if (listener !== "owner_socket") return denied(c, "role_required");
        const command = directoryCommand(input.value);
        if (command?.kind !== "initialize")
          return error(c, 400, "invalid directory initialization");
        return changeDirectory(
          c,
          command,
          { kind: "user", id: command.id },
          { kind: "owner_socket" },
        );
      }
      if (directoryPost && !teamMode) return error(c, 404, "no team directory");
      if (c.req.path === TEAM_API_ROUTES.loginCode && c.req.method === "POST") {
        if (!teamMode) return error(c, 404, "no team directory");
        if (listener !== "owner_socket") return denied(c, "role_required");
        return c.json(sessions.issue(options.port()));
      }
      if (c.req.path === TEAM_API_ROUTES.login && c.req.method === "GET") {
        if (!teamMode) return error(c, 404, "no team directory");
        c.header("cache-control", "no-store");
        // ADR-0015: a `factory login` session is for a browser on this host. Over the tailnet
        // WhoIs is the only proof, so the code isn't even looked at there.
        if (listener !== "loopback")
          return error(c, 404, "factory login opens a session only in a browser on this host");
        const cookie = sessions.exchange(c.req.query("code") ?? "", servesTls(team, listener));
        if (!cookie) return denied(c, "unauthenticated");
        c.header("set-cookie", cookie);
        return c.redirect("/", 303);
      }
      if (!teamMode) {
        if (team.hostedScope || listener === "tailnet") return denied(c, "unauthenticated");
        return next();
      }
      const read = c.req.method === "GET" || c.req.method === "HEAD";
      const isHealthz = c.req.path === "/healthz";
      const api = c.req.path === "/api" || c.req.path.startsWith("/api/");
      const session = sessions.valid(c.req.header("cookie") ?? "");
      // The Slack link page is a person's own, on the tailnet: authenticated like the API.
      const link =
        options.link !== undefined &&
        !team.replica &&
        listener === "tailnet" &&
        c.req.path === LINK_ROUTE;
      // The web app's files hold no factory data. Each is answered here, never routed onward
      // without a caller.
      if (read && !api && !link && !isHealthz) {
        // On a coordinator they need nothing, so a browser without a session loads the app, asks
        // health and is told to run `factory login`.
        if (!team.replica) return webApp(c);
        // A replica answers only its owner (ADR-0013 problem 9). Anyone else gets a page saying
        // how to sign in; the owner gets the app even while history still copies, so it can say so.
        const owner = await authenticate(c, team, session, false);
        return owner instanceof Response
          ? c.html(signInPage(), 401, { "cache-control": "no-store" })
          : webApp(c);
      }
      // On a coordinator, health needs nothing (ADR-0015): it says only what the node is.
      const openHealth = !team.replica && read && (c.req.path === API_ROUTES.health || isHealthz);
      // The demo's only listener is loopback and its directory grants the local viewer read access.
      const auth =
        demo && listener === "loopback"
          ? ({ via: "owner_socket", proof: { kind: "owner_socket" } } as const)
          : await authenticate(c, team, session);
      if (auth instanceof Response) return openHealth ? health(c, false) : auth;
      if (team.replica && (c.req.path === API_ROUTES.health || isHealthz)) {
        const node = await team.replica.reads.node();
        c.set("node", node);
        // The directory itself may still be missing while the baseline copies.
        if (node.baseline === "copying") return next();
      }
      const current = await team.directory();
      const caller = await resolveCaller(team, current, auth, c.req.raw);
      if (!caller?.view.can(caller.actor, "read"))
        return openHealth ? health(c, false) : denied(c, "unauthenticated");
      if (!read && team.authorityView) {
        const node = await team.authorityView();
        if (node.authority && node.authority !== "active")
          return c.json(
            {
              ok: false,
              code: "not_coordinator",
              reason: node.authority,
              ...(node.successor && { coordinator: node.successor.node }),
            },
            503,
          );
      }
      if (input) {
        if (!caller.view.can(caller.actor, "directory.manage"))
          return denied(c, "role_required", "directory.manage");
        if (initializing)
          return c.json(
            { ok: false, error: "directory already initialized", code: "duplicate" },
            409,
          );
        if (!input.ok) return input.response;
        const command = directoryCommand(input.value);
        if (!command || command.kind === "initialize")
          return error(c, 400, "invalid directory command");
        return changeDirectory(c, command, caller.actor, caller.proof);
      }
      c.set("caller", caller);
      return next();
    });

    app.get(TEAM_API_ROUTES.users, async (c) => {
      const caller = c.get("caller");
      if (!caller?.snapshot) return error(c, 404, "no team directory");
      const head = await source.head();
      if (head) c.header(HEAD_HEADER, head);
      return c.json(directoryResponse(caller, caller.snapshot));
    });
    app.get(TEAM_API_ROUTES.nodes, async (c) => {
      const caller = c.get("caller");
      if (!caller?.snapshot) return error(c, 404, "no team directory");
      if (!caller.view.can(caller.actor, "runs.act_any"))
        return denied(c, "role_required", "runs.act_any");
      const head = await source.head();
      if (head) c.header(HEAD_HEADER, head);
      return c.json({ nodes: (await team.nodes?.()) ?? [] });
    });
    app.post(TEAM_API_ROUTES.nodeTokens, async (c) => {
      const caller = c.get("caller");
      if (team.replica) return denied(c, "read_only_replica");
      if (!caller?.snapshot) return error(c, 404, "no team directory");
      if (caller.actor.kind !== "user" || !caller.view.can(caller.actor, "nodes.manage"))
        return denied(c, "role_required", "nodes.manage");
      if (!team.nodeAdmin) return error(c, 503, "node enrollment unavailable");
      const parsed = await jsonBody(c);
      if (!parsed.ok) return parsed.response;
      const grant = nodeGrant(parsed.value);
      if (!grant) return error(c, 400, "expected a node grant with pools and optional tags");
      if (grant.role === "worker" && !(await team.nodeAdmin.workerReady?.()))
        return error(c, 400, "HTTPS worker data plane unavailable");
      try {
        const token = await team.nodeAdmin.mint(
          { actor: { kind: "user", id: caller.actor.id }, authenticatedBy: caller.proof },
          grant,
        );
        return c.json({ token } satisfies NodeTokenResponse);
      } catch (e) {
        if (e instanceof DeviceRefusal) return denied(c, "role_required", "nodes.manage");
        throw e;
      }
    });
    app.post(TEAM_API_ROUTES.nodeForget, async (c) => {
      const caller = c.get("caller");
      if (team.replica) return denied(c, "read_only_replica");
      if (!caller?.snapshot) return error(c, 404, "no team directory");
      if (caller.actor.kind !== "user" || !caller.view.can(caller.actor, "nodes.manage"))
        return denied(c, "role_required", "nodes.manage");
      if (!team.nodeAdmin) return error(c, 503, "node administration unavailable");
      const node = c.req.param("id");
      if (!isNodeId(node)) return error(c, 400, "invalid node id");
      try {
        await team.nodeAdmin.forget(
          { actor: { kind: "user", id: caller.actor.id }, authenticatedBy: caller.proof },
          node,
        );
        return c.json({ ok: true } satisfies NodeForgetResponse);
      } catch (e) {
        if (!(e instanceof DeviceRefusal)) throw e;
        return e.message === "nodes.manage required"
          ? denied(c, "role_required", "nodes.manage")
          : error(c, 409, e.message);
      }
    });
  }

  app.get(OWNER_SNAPSHOT_ROUTE, async (c) => {
    if (c.env?.listener !== "owner_socket") return error(c, 404, "unknown route");
    const caller = c.get("caller");
    if (caller && !caller.view.can(caller.actor, "read_restricted")) return denied(c, "restricted");
    if (!source.snapshot) return error(c, 501, "store snapshot unavailable");
    const snapshot = await source.snapshot();
    if (team && !(await viewerRights(team, caller))?.restricted) return denied(c, "restricted");
    return c.json(snapshot);
  });

  if (hosted) {
    for (const route of ["/api/v0/org", "/api/v0/audit/export"]) {
      app.get(route, async (c, next) => {
        const caller = c.get("caller");
        if (team && !caller) return denied(c, "unauthenticated");
        return (await hosted(c.req.raw, caller)) ?? next();
      });
    }
  }
  app.get("/healthz", (c) => health(c, false));
  app.get(API_ROUTES.health, (c) => health(c));

  app.get(API_ROUTES.me, async (c) => {
    const head = await source.head();
    if (head) c.header(HEAD_HEADER, head);
    const caller = c.get("caller");
    return c.json(
      caller ? meResponse(caller, Boolean(team?.replica)) : (options.me satisfies MeResponse),
    );
  });

  app.get(API_ROUTES.runs, async (c) => {
    if (enforceReadRights && !(await readRights(c))) return denied(c, "unauthenticated");
    const [head, body]: [EventId | undefined, RunsResponse] = await Promise.all([
      source.head(),
      source.listRuns(),
    ]);
    if (head) c.header(HEAD_HEADER, head);
    if (enforceReadRights) {
      const publicRuns = [];
      for (const run of body)
        if (
          !run.workflow.name.startsWith("sre.") &&
          !((await source.restrictedRun?.(run.id)) ?? true)
        )
          publicRuns.push(run);
      const rights = await readRights(c);
      if (!rights) return denied(c, "unauthenticated");
      return c.json(rights.restricted ? body : publicRuns);
    }
    return c.json(body);
  });

  app.get(API_ROUTES.run, async (c) => {
    if (enforceReadRights && !(await readRights(c))) return denied(c, "unauthenticated");
    const id = c.req.param("id");
    const [head, body]: [EventId | undefined, RunDetailResponse | undefined] = await Promise.all([
      source.head(),
      RUN_ID.test(id) ? source.getRun(id, c.get("caller")?.actor ?? options.me) : undefined,
    ]);
    if (head) c.header(HEAD_HEADER, head);
    if (!body) return error(c, 404, `unknown run: ${id}`);
    const access = accessFor(c);
    if (access) {
      const events = [];
      let disclosedRestricted = false;
      for (const event of body.events) {
        const shown = await access.disclose(event);
        if (shown === null) return denied(c, "unauthenticated");
        if (shown) {
          if (source.restrictedEvent?.(event)) disclosedRestricted = true;
          events.push(approverRunEvent(shown));
        }
      }
      const who = c.get("caller");
      const sandbox =
        who?.snapshot &&
        !team?.replica &&
        who.actor.kind === "user" &&
        (await options.wave4?.sandbox?.(id, { actor: who.actor, proof: who.proof }));
      const rights = await readRights(c);
      if (!rights) return denied(c, "unauthenticated");
      const artifacts = [...(body.artifacts ?? [])];
      const transcripts = [...(body.transcripts ?? [])];
      if (!rights.restricted) {
        for (const list of [artifacts, transcripts]) {
          for (let i = list.length - 1; i >= 0; i--)
            if ((await source.restrictedBlob?.(list[i]!.hash)) ?? true) list.splice(i, 1);
        }
      }
      if (rights.restricted && options.blobs && source.blobAvailability) {
        for (const event of body.events) {
          if (event.type !== "artifact.recorded" || event.typeVersion !== 2) continue;
          const h = event.payload;
          if (!validRestrictedArtifact(h) || h.kind === "harness/resume") continue;
          const allowed = async () =>
            enforceReadRights &&
            !!(await readRights(c))?.restricted &&
            (await source.blobAvailability?.(h.blob.sha256, true, event.id))?.state === "live" &&
            (await source.blobAvailability?.(h.manifestBlob.sha256, true, event.id))?.state ===
              "live";
          const availability = await source.blobAvailability(h.blob.sha256, true, event.id);
          if (availability?.state === "tombstoned") {
            artifacts.push({
              name: h.artifactId,
              type: h.kind,
              hash: h.blob.sha256,
              stage: h.stage,
              createdAt: event.occurredAt,
              availability,
            });
          } else if (await allowed()) {
            const record = await hydrateRestrictedArtifact(h, options.blobs, allowed);
            if (!record) continue;
            if (h.slot === "transcript" || h.slot === "control_transcript")
              transcripts.push({ stage: h.stage, hash: h.blob.sha256 });
            else
              artifacts.push({ ...artifactView(record.manifest), availability: { state: "live" } });
          }
        }
      }
      const classified =
        body.run.workflow.name.startsWith("sre.") || ((await source.restrictedRun?.(id)) ?? true);
      if (classified && !rights.restricted) return error(c, 404, `unknown run: ${id}`);
      const provenance = await contextProvenance(events);
      if (!(await access.mayRead())) return denied(c, "unauthenticated");
      const finalRights = await readRights(c);
      if (!finalRights) return denied(c, "unauthenticated");
      if (!finalRights.restricted && (classified || rights.restricted || disclosedRestricted))
        return error(c, 404, `unknown run: ${id}`);
      return c.json({
        ...body,
        ...provenance,
        events,
        ...(body.artifacts || artifacts.length ? { artifacts } : {}),
        ...(body.transcripts || transcripts.length ? { transcripts } : {}),
        ...(sandbox && { sandbox }),
      });
    }
    return c.json({
      ...body,
      ...(await contextProvenance(body.events)),
      events: body.events.map(approverRunEvent),
    });
  });

  app.get(API_ROUTES.inbox, async (c) => {
    if (enforceReadRights && !(await readRights(c))) return denied(c, "unauthenticated");
    const caller = c.get("caller");
    const [head, body]: [EventId | undefined, InboxResponse] = await Promise.all([
      source.head(),
      source.inbox(caller?.actor ?? options.me),
    ]);
    if (head) c.header(HEAD_HEADER, head);
    if (enforceReadRights) {
      const rights = await readRights(c);
      if (!rights) return denied(c, "unauthenticated");
      const visible: InboxResponse = [];
      for (const item of body) {
        if (
          item.workflow.name.startsWith("sre.") ||
          ((await source.restrictedRun?.(item.run.id)) ?? true)
        )
          continue;
        let hasRestricted = false;
        if (item.kind === "approval") {
          for (const bound of item.approval.approving) {
            if (
              bound.type.startsWith("sre/") ||
              ((await source.restrictedBlob?.(bound.hash)) ?? true)
            ) {
              hasRestricted = true;
              break;
            }
          }
        } else if (item.kind === "stale_approval") {
          if (
            ((await source.restrictedBlob?.(item.stale.currentHash)) ?? true) ||
            ((await source.restrictedBlob?.(item.stale.previousHash)) ?? true)
          ) {
            hasRestricted = true;
          }
        }
        if (!hasRestricted) visible.push(item);
      }
      const after = await readRights(c);
      if (!after) return denied(c, "unauthenticated");
      return c.json(after.restricted ? body : visible);
    }
    return c.json(body);
  });

  app.get(API_ROUTES.ledger, async (c) => {
    const window: { from?: string; to?: string } = {};
    for (const name of ["from", "to"] as const) {
      const value = c.req.query(name);
      if (value === undefined) continue;
      if (!isTimestamp(value)) return error(c, 400, `${name} must be an RFC 3339 timestamp`);
      window[name] = value;
    }
    const groups = c.req.queries("group") ?? [];
    if (groups.some((g) => !/^[a-z0-9](?:[a-z0-9._/-]{0,126}[a-z0-9])?$/.test(g)))
      return error(c, 400, "invalid group id");
    const [head, body]: [EventId | undefined, LedgerResponse] = await Promise.all([
      source.head(),
      source.ledger(window),
    ]);
    if (head) c.header(HEAD_HEADER, head);
    const filtered = groups.length
      ? body.filter((e) => e.groups?.some((g) => groups.includes(g)))
      : body;
    if (enforceReadRights) {
      const rights = await readRights(c);
      if (!rights) return denied(c, "unauthenticated");
      const visible: LedgerResponse = [];
      if (!rights.restricted) {
        for (const entry of filtered) {
          const isRestricted = (await source.restrictedRun?.(entry.runId)) ?? true;
          if (!isRestricted) visible.push(entry);
        }
      }
      const after = await readRights(c);
      if (!after) return denied(c, "unauthenticated");
      return c.json(after.restricted ? filtered : visible);
    }
    return c.json(filtered);
  });

  async function events(c: Context<ServerEnv>, runId?: string) {
    const raw = c.req.header("last-event-id") ?? c.req.query("lastEventId");
    let after: EventId | undefined;
    if (raw !== undefined && raw !== "") {
      if (!isEventId(raw)) return error(c, 400, `malformed Last-Event-ID: ${raw}`);
      const known = await source.events({ after: raw, limit: 0 });
      if (!known.ok) return error(c, 410, `unknown Last-Event-ID: ${raw}; reload and reconnect`);
      after = raw;
    }
    const body = hub.stream(
      { ...(after === undefined ? {} : { after }), ...(runId === undefined ? {} : { runId }) },
      c.req.raw.signal,
      accessFor(c),
    );
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    });
  }

  app.get(API_ROUTES.events, (c) => events(c));

  app.get(API_ROUTES.runEvents, async (c) => {
    const id = c.req.param("id");
    if (!RUN_ID.test(id) || !(await source.hasRun(id))) return error(c, 404, `unknown run: ${id}`);
    if (enforceReadRights) {
      const rights = await readRights(c);
      if (!rights) return denied(c, "unauthenticated");
      if (!rights.restricted && ((await source.restrictedRun?.(id)) ?? true))
        return error(c, 404, `unknown run: ${id}`);
    }
    return events(c, id);
  });

  app.post(API_ROUTES.runActions, async (c) => {
    const id = c.req.param("id");
    if (!RUN_ID.test(id) || !(await source.hasRun(id))) return error(c, 404, `unknown run: ${id}`);
    const parsed = await jsonBody(c);
    if (!parsed.ok) return parsed.response;
    const request = parseAction(parsed.value);
    if (typeof request === "string") return error(c, 400, request);
    const caller = c.get("caller");
    if (caller) {
      const run = await source.getRun(id, caller.actor);
      const refused = actionRefusal(c, caller, request, run);
      if (refused) return refused;
    }
    if (options.coordinator) {
      const key = c.req.header("idempotency-key") ?? randomUUID();
      const result = caller
        ? await options.coordinator.act(id, request, caller.actor, key, {
            channel: options.actionChannel ?? "web",
            authenticatedBy: caller.proof,
          })
        : options.actionChannel === undefined
          ? await options.coordinator.act(id, request, options.me, key)
          : await options.coordinator.act(id, request, options.me, key, {
              channel: options.actionChannel,
            });
      if (!result.ok) {
        const code = result.error.code;
        if (code === "channel_not_allowed")
          return c.json({ ok: false, code, error: result.error.message }, 409);
        if (
          caller &&
          (code === "role_required" || code === "not_own_run" || code === "unauthenticated")
        )
          return denied(c, code);
        return error(
          c,
          isRefusal(code) ? 409 : 500,
          result.error.message,
          {},
          isRefusal(code) ? code : undefined,
        );
      }
    } else {
      if (!options.actions || request.kind !== "rerun_gate")
        return error(c, 501, "this run action is not available in this mode");
      const result = caller
        ? await options.actions(id, request, { actor: caller.actor, authenticatedBy: caller.proof })
        : await options.actions(id, request);
      if (!result.ok)
        return error(c, result.code ? 409 : (result.status ?? 409), result.error, {}, result.code);
    }
    return c.json({ ok: true } satisfies RunActionResponse, 202);
  });

  app.get(API_ROUTES.workItems, async (c) => {
    if (!options.coordinator && !team?.replica)
      return error(c, 501, "work item handling is not available in this mode");
    // Both projection reads run in the same turn before a writer can append.
    const [head, body] = await Promise.all([source.head(), source.listWorkItems()]);
    if (head) c.header(HEAD_HEADER, head);
    if (enforceReadRights) {
      const rights = await readRights(c);
      if (!rights) return denied(c, "unauthenticated");
      const visible: WorkItemsResponse = [];
      if (!rights.restricted) {
        for (const row of body) {
          const srcType = row.workItem.source?.type ?? "";
          if (srcType === "pagerduty.incident_triggered" || srcType === "sentry.issue_alert")
            continue;
          let hasRestricted = false;
          for (const runId of row.runIds) {
            if ((await source.restrictedRun?.(runId)) ?? true) {
              hasRestricted = true;
              break;
            }
          }
          if (!hasRestricted) visible.push(row);
        }
      }
      const after = await readRights(c);
      if (!after) return denied(c, "unauthenticated");
      return c.json(after.restricted ? body : visible);
    }
    return c.json(body);
  });

  async function workItem(c: Context<ServerEnv>, estimate: boolean) {
    const caller = c.get("caller");
    if (caller && !caller.view.can(caller.actor, "work_items.create"))
      return denied(c, "role_required", "work_items.create");
    const parsed = await jsonBody(c);
    if (!parsed.ok) return parsed.response;
    const form = parseWorkItem(parsed.value);
    if (typeof form === "string") return error(c, 400, form);
    if (!options.coordinator)
      return error(c, 501, "work item handling is not available in this mode");
    const requester = caller?.actor ?? options.me;
    const key = estimate ? undefined : c.req.header("idempotency-key");
    const dedupeInput = key
      ? ["web-key", requester.kind, requester.id, key]
      : ["web", form.repo?.toLowerCase() ?? "", form.title.trim().toLowerCase()];
    const dedupeKey = createHash("sha256").update(JSON.stringify(dedupeInput)).digest("hex");
    const request: WorkItemRequest = {
      ...form,
      source: { type: "factory.web", deliveryId: randomUUID() },
      requester,
      dedupeKey: `${dedupeInput[0]}:${dedupeKey}`,
    };
    if (estimate) {
      const result = await options.coordinator.estimate(request);
      return result.ok ? c.json(result.value) : error(c, 400, result.error.message);
    }
    const result = await options.coordinator.submitWorkItem(request);
    return result.ok
      ? c.json({ ...result.value, ok: true } satisfies WorkItemCreated, 202)
      : error(c, 400, result.error.message);
  }

  app.post(API_ROUTES.workItems, (c) => workItem(c, false));
  app.post(API_ROUTES.estimate, (c) => workItem(c, true));

  app.get(API_ROUTES.workflows, async (c) => {
    const head = await source.head();
    if (head) c.header(HEAD_HEADER, head);
    if (!options.workflows) return error(c, 501, "workflows are not available in this mode");
    const body = await options.workflows();
    return c.json(body);
  });

  app.get(API_ROUTES.blob, async (c) => {
    const hash = c.req.param("hash");
    const [head, referenced] = await Promise.all([
      source.head(),
      SHA256.exec(hash)?.[0] === hash && source.referencesBlob(hash),
    ]);
    if (head) c.header(HEAD_HEADER, head);
    if (!blobs) return error(c, 501, "blobs are not available in this mode");
    const respond = async (resolve: Parameters<typeof restrictedBlobResponse>[2]) => {
      const res = await restrictedBlobResponse(
        hash as Sha256,
        c.req.method === "HEAD" ? "HEAD" : "GET",
        resolve,
        (key) => blobs.get(key),
      );
      res.headers.set("content-security-policy", "sandbox");
      if (res.ok)
        res.headers.set(
          "content-type",
          blobMediaType(res.headers.get("content-type") ?? "", source.attachmentType?.(hash)),
        );
      if (head) res.headers.set(HEAD_HEADER, head);
      return res;
    };
    const missing = () => respond(async () => ({ state: "missing" }));
    const caller = c.get("caller");
    const availability = source.blobAvailability;
    if (availability && SHA256.exec(hash)?.[0] === hash) {
      const resolve = async () => {
        const grant = enforceReadRights ? await readRights(c) : { restricted: true };
        if (
          !grant ||
          (caller?.via === "owner_session" && !sessions.valid(c.req.header("cookie") ?? ""))
        )
          return { state: "missing" } as const;
        return availability(hash, grant.restricted);
      };
      const state = await resolve();
      if (state && (state.state !== "live" || referenced))
        return state.state === "missing"
          ? missing()
          : respond(async () => (await resolve()) ?? { state: "missing" });
    }
    if (!referenced) return missing();
    async function refusal() {
      if (!enforceReadRights) return;
      const rights = await readRights(c);
      if (!rights) return denied(c, "unauthenticated");
      if (!rights.restricted && ((await source.restrictedBlob?.(hash)) ?? true)) return missing();
    }
    const before = await refusal();
    if (before) return before;
    const blob = await blobs.get(hash);
    if (!blob || !(await source.referencesBlob(hash))) return missing();
    const after = await refusal();
    if (after) return after;
    const headers = new Headers({
      "content-type": blobMediaType(blob.mediaType, source.attachmentType?.(hash)),
      "content-security-policy": "sandbox",
    });
    if (head) headers.set(HEAD_HEADER, head);
    return new Response(new Uint8Array(blob.content), { headers });
  });

  /** The caller in team mode: a coordinator with a directory, or a replica's owner. */
  function teamCaller(c: Context<ServerEnv>): Caller | undefined {
    const caller = c.get("caller");
    return caller && (caller.snapshot || team?.replica) ? caller : undefined;
  }
  /** The caller on a team's coordinator: what holds grants and push registrations. */
  const coordinatorCaller = (c: Context<ServerEnv>) => (team?.replica ? undefined : teamCaller(c));
  /** Whether the caller, against the directory as it stands now, may still do `action`. */
  async function stillMay(c: Context<ServerEnv>, caller: Caller, action: AccessAction) {
    if (!team) return false;
    if (caller.via === "owner_session" && !sessions.valid(c.req.header("cookie") ?? ""))
      return false;
    const snapshot = await team.directory();
    if (!snapshot) return false;
    const now = await resolveCaller(team, snapshot, caller, c.req.raw);
    return Boolean(
      now &&
        now.actor.kind === caller.actor.kind &&
        now.actor.id === caller.actor.id &&
        now.view.can(now.actor, "read") &&
        now.view.can(now.actor, action),
    );
  }
  if (!team?.replica && options.wave4?.reviews)
    reviewPreviewRoutes(
      app,
      options.wave4.reviews,
      (c) =>
        c.get("caller") ??
        (!team ? { actor: options.me, proof: { kind: "owner_socket" } } : undefined),
    );
  if (team && !team.replica && options.wave4?.control)
    controlRoutes(app, options.wave4.control, coordinatorCaller);
  if (!team?.replica && options.changeGroups && !demo)
    changeGroupRoutes(app, options.changeGroups, {
      error,
      jsonBody,
      async authorize(c, action) {
        const caller = coordinatorCaller(c);
        if (caller) {
          const org = caller.snapshot?.org;
          const scope = options.changeGroups!.coordinator.scope;
          if (
            team?.hostedScope &&
            (org?.tenantId !== scope.tenantId || org.teamId !== scope.teamId)
          )
            return;
          return (await stillMay(c, caller, action))
            ? { actor: caller.actor, proof: caller.proof }
            : undefined;
        }
        const listener = c.env?.listener ?? "loopback";
        if (
          !team &&
          (listener === "owner_socket" || (listener === "loopback" && action === "read"))
        )
          return { actor: options.me, proof: { kind: "owner_socket" } };
      },
    });
  if (!team?.replica && options.autonomy) {
    const autonomy = options.autonomy;
    const resolveOperator =
      autonomy.operator ??
      (async (c: Context<ServerEnv>): Promise<AutonomyOperator | undefined> => {
        if (!team) {
          if (c.env?.listener === "tailnet" || options.me.kind !== "user") return undefined;
          const isOp = autonomy.factoryOperator
            ? Boolean(await autonomy.factoryOperator(options.me.id))
            : true;
          return {
            userId: options.me.id,
            roles: ["admin"],
            tenantId: autonomy.tenantId ?? "local",
            teamId: autonomy.teamId ?? "local",
            factoryOperator: isOp,
          };
        }
        const caller = coordinatorCaller(c);
        if (!caller || caller.actor.kind !== "user") return undefined;
        if (caller.via === "owner_session" && !sessions.valid(c.req.header("cookie") ?? ""))
          return undefined;
        const snapshot = await team.directory();
        if (!snapshot) return undefined;
        const current = await resolveCaller(team, snapshot, caller, c.req.raw);
        if (
          !current ||
          current.actor.kind !== "user" ||
          current.actor.id !== caller.actor.id ||
          !current.view.can(current.actor, "read")
        )
          return undefined;
        const user = current.view.user(current.actor.id);
        if (!user || user.status !== "active") return undefined;
        const isOp = autonomy.factoryOperator
          ? Boolean(await autonomy.factoryOperator(current.actor.id))
          : false;
        return {
          userId: current.actor.id,
          roles: user.roles,
          tenantId: autonomy.tenantId ?? "default",
          teamId: autonomy.teamId ?? "default",
          factoryOperator: isOp,
        };
      });
    autonomyRoutes(app, autonomy.controls, resolveOperator);
    if (autonomy.views) {
      mountPhase4Views(app, {
        ...autonomy.views,
        source,
        viewer: async (c) => phase4Viewer(await resolveOperator(c), team, coordinatorCaller(c)),
      });
    }
  }
  const closeSessions = policyRoutes(app, options.wave4 ?? demo?.wave4, source, {
    error,
    jsonBody,
    replica: !!team?.replica,
    mayReadRestricted: async (c) => !enforceReadRights || !!(await readRights(c))?.restricted,
    mayRead: async (c) => (await accessFor(c)?.mayRead()) ?? true,
  });
  contextRoutes(
    app,
    context && {
      ...context,
      restrictedAccess:
        context.restrictedAccess ??
        ((c) => async (h, event) =>
          !!(await accessFor(c)?.mayRead()) &&
          !!(team && (await viewerRights(team, c.get("caller")))?.restricted) &&
          (await source.blobAvailability?.(h.blob.sha256, true, event))?.state === "live"),
      expired:
        context.expired ??
        (async (c, h, event) => {
          if (
            !team ||
            !(await accessFor(c)?.mayRead()) ||
            !(await viewerRights(team, c.get("caller")))?.restricted
          )
            return;
          const state = await source.blobAvailability?.(h.blob.sha256, true, event);
          return state?.state === "tombstoned" ? state.tombstone : undefined;
        }),
    },
    { error, jsonBody, caller: teamCaller },
  );
  connectionRoutes(app, options.connections, {
    error,
    caller: coordinatorCaller,
    // In team mode the middleware sets the caller on every request that reaches these routes.
    solo: (c) => !team?.replica && !c.get("caller") && c.env?.listener !== "tailnet",
    stillMay,
  });
  mcpSetupRoutes(app, options.mcpSetup, {
    error,
    jsonBody,
    caller: coordinatorCaller,
    solo: (c) => !team?.replica && !c.get("caller") && c.env?.listener !== "tailnet",
    replica: Boolean(team?.replica),
    me: options.me,
  });
  pushRoutes(app, options.push, { error, jsonBody, caller: coordinatorCaller });
  configStudioRoutes(app, options.configStudio, {
    error,
    jsonBody,
    replica: Boolean(team?.replica),
    me: options.me,
  });
  benchmarkRoutes(app, options.benchmarks, {
    error,
    jsonBody,
    replica: Boolean(team?.replica),
    loadRun: async (id) => {
      if (!RUN_ID.test(id)) return undefined;
      const detail = await source.getRun(id, options.me);
      // Benchmark reports are shared. Keep restricted runs and their events out of replay inputs.
      if (
        team &&
        detail &&
        (detail.run.workflow.name.startsWith("sre.") ||
          (await source.restrictedRun?.(id)) !== false ||
          detail.events.some((event) => source.restrictedEvent?.(event) === true))
      )
        return undefined;
      return detail;
    },
  });
  resourceRoutes(app, options.resources, {
    error,
    jsonBody,
    replica: Boolean(team?.replica),
  });

  if (options.link) {
    const link = options.link;
    app.on(["GET", "POST"], LINK_ROUTE, async (c, next) => {
      const caller = coordinatorCaller(c);
      if (!caller || c.env?.listener !== "tailnet") return next();
      return link(c.req.raw, { actor: caller.actor, proof: caller.proof });
    });
  }

  // Known API paths with the wrong method.
  const allowed: [string, string][] = [
    [TEAM_API_ROUTES.connections, "GET, HEAD"],
    [TEAM_API_ROUTES.connect, "POST"],
    [TEAM_API_ROUTES.factoryMcpSessions, "POST"],
    [TEAM_API_ROUTES.factoryMcpSessionRevoke, "POST"],
    [TEAM_API_ROUTES.teamPolicy, "GET, HEAD, PUT"],
    [TEAM_API_ROUTES.budgets, "GET, HEAD"],
    [TEAM_API_ROUTES.runPreviews, "GET, HEAD"],
    [TEAM_API_ROUTES.runSession, "GET, HEAD"],
    [TEAM_API_ROUTES.findingsReports, "GET, HEAD"],
    ["/healthz", "GET, HEAD"],
    [API_ROUTES.health, "GET, HEAD"],
    [API_ROUTES.me, "GET, HEAD"],
    [API_ROUTES.runs, "GET, HEAD"],
    [API_ROUTES.run, "GET, HEAD"],
    [API_ROUTES.inbox, "GET, HEAD"],
    [API_ROUTES.ledger, "GET, HEAD"],
    [API_ROUTES.events, "GET, HEAD"],
    [API_ROUTES.runEvents, "GET, HEAD"],
    [API_ROUTES.runActions, "POST"],
    [API_ROUTES.workItems, "GET, HEAD, POST"],
    [API_ROUTES.estimate, "POST"],
    [API_ROUTES.workflows, "GET, HEAD"],
    [API_ROUTES.blob, "GET, HEAD"],
  ];
  if (options.configStudio)
    allowed.push(
      [API_ROUTES.configTree, "GET, HEAD"],
      [API_ROUTES.configFile, "GET, HEAD"],
      [API_ROUTES.configValidate, "POST"],
      [API_ROUTES.configTestFilter, "POST"],
      [API_ROUTES.configApply, "POST"],
    );
  if (options.mcpSetup)
    allowed.push(
      [MCP_SETUP_ROUTES.servers, "GET, HEAD"],
      [MCP_SETUP_ROUTES.server, "PUT"],
      [MCP_SETUP_ROUTES.test, "POST"],
    );
  if (options.benchmarks)
    allowed.push(
      [API_ROUTES.benchmarks, "GET, HEAD"],
      [API_ROUTES.benchmarkSuite, "GET, HEAD"],
      [API_ROUTES.benchmarkRun, "POST"],
      [API_ROUTES.benchmarkCases, "POST"],
    );
  if (options.resources)
    allowed.push(
      [API_ROUTES.resources, "GET, HEAD"],
      [API_ROUTES.resourcesPrune, "POST"],
      [API_ROUTES.quickCommands, "GET, HEAD"],
    );
  if (team)
    allowed.push(
      [TEAM_API_ROUTES.users, "GET, HEAD, POST"],
      [TEAM_API_ROUTES.nodes, "GET, HEAD"],
      [TEAM_API_ROUTES.nodeTokens, "POST"],
      [TEAM_API_ROUTES.nodeForget, "POST"],
      [TEAM_API_ROUTES.loginCode, "POST"],
      [TEAM_API_ROUTES.login, "GET"],
      [TEAM_API_ROUTES.context, "GET, HEAD, POST"],
      [TEAM_API_ROUTES.contextRecord, "GET, HEAD, POST"],
      [TEAM_API_ROUTES.pushKey, "GET, HEAD"],
      [TEAM_API_ROUTES.pushSubscriptions, "POST"],
      [TEAM_API_ROUTES.pushSubscription, "DELETE"],
    );
  for (const [route, allow] of allowed)
    app.all(route, (c) => error(c, 405, `method not allowed: ${c.req.method}`, { allow }));

  app.all("/api", (c) => error(c, 404, `no such route: ${c.req.method} ${c.req.path}`));
  app.all(`${API_PREFIX}/*`, (c) => error(c, 404, `no such route: ${c.req.method} ${c.req.path}`));
  app.all("/api/*", (c) => error(c, 404, `no such route: ${c.req.method} ${c.req.path}`));

  app.on(["GET", "HEAD"], "*", (c) => webApp(c));

  app.all("*", (c) => error(c, 405, `method not allowed: ${c.req.method}`, { allow: "GET, HEAD" }));

  app.onError((err, c) => {
    if (err instanceof BlobUnavailable) return error(c, 503, "blob unavailable from coordinator");
    console.error("factory server: unhandled error");
    return error(c, 500, "internal error");
  });

  return {
    app,
    fetch: (request: Request) => app.fetch(request, { listener: "loopback" }),
    fetchOn: (listener: Listener) => (request: Request) => app.fetch(request, { listener }),
    /** Open SSE streams. */
    streams: () => hub.size(),
    /** Ends every SSE stream; call before closing the socket. */
    closeStreams: () => {
      closeSessions();
      hub.closeAll();
    },
  };
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:[Zz]|[+-]\d{2}:\d{2})$/;

/** True for an RFC 3339 date-time that names a real instant. */
export function isTimestamp(value: string): boolean {
  return RFC3339.test(value) && Number.isFinite(Date.parse(value));
}

const BLOB_MEDIA_TYPE =
  /^(?:text\/(?:plain|markdown)|application\/json)(?: *; *charset=(?:utf-8|us-ascii))?$/i;

function blobMediaType(mediaType: string, type?: string): string {
  if (
    type === `attachment/${mediaType.split("/")[1]}` &&
    ["video/mp4", "video/webm", "image/png", "image/jpeg"].includes(mediaType)
  )
    return mediaType;
  return BLOB_MEDIA_TYPE.test(mediaType) ? mediaType : "text/plain; charset=utf-8";
}

export async function jsonBody(
  c: Context,
  max = MAX_JSON_BYTES,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const type = c.req.header("content-type") ?? "";
  if (!/^application\/json(?:\s*;|\s*$)/i.test(type))
    return { ok: false, response: error(c, 415, "content-type must be application/json") };
  const text = await readLimited(c.req.raw, max);
  if (text === undefined) return { ok: false, response: error(c, 413, "request body too large") };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, response: error(c, 400, "request body is not JSON") };
  }
}
