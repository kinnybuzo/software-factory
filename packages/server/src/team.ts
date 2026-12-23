import { randomBytes } from "node:crypto";
import {
  type AccessAction,
  type AccessError,
  API_ROUTES,
  type AuthChannel,
  type DirectoryAuthentication,
  type DirectoryRefusal,
  type DirectoryResponse,
  type EventDisclosureRule,
  type FactoryEvent,
  type LoginCodeResponse,
  type MeResponse,
  type NodeSummary,
  type NodeView,
  type Principal,
  type RunActionRequest,
  type RunDetailResponse,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import {
  type AuthenticatedDirectoryCommand,
  type AuthorizationScope,
  boundUser,
  type DirectorySnapshot,
  type deviceDirectory,
  directoryView,
  permissionTable,
  soloDirectory,
  type TeamDirectoryView,
} from "@agentrail/directory";
import { type NetClient, REMOTE_ADDR_HEADER } from "@agentrail/net";
import type { ReplicaBlobs } from "@agentrail/sync";
import { discloseEvent, type ReplicaReads } from "@agentrail/sync";
import type { DirectoryView } from "@agentrail/workflow";
import type { Context } from "hono";
import { restrictedEventVisible } from "./restricted-access.ts";

export const eventDisclosure = [
  { type: "team_policy.set", withoutRestricted: "as_stored" },
  { type: "user.identity_bound", withoutRestricted: "omitted" },
  { type: "user.identity_unbound", withoutRestricted: "omitted" },
  { type: "directory.identity_bound", withoutRestricted: "omitted" },
  { type: "directory.identity_unbound", withoutRestricted: "omitted" },
  { type: "directory.users_merged", withoutRestricted: "omitted" },
  { type: "directory.sso_provisioned", withoutRestricted: "omitted" },
  { type: "directory.org_materialized", withoutRestricted: "omitted" },
  { type: "directory.forge_group_set", withoutRestricted: "omitted" },
  { type: "directory.initialized", withoutRestricted: "identities_removed" },
  { type: "user.added", withoutRestricted: "identities_removed" },
] as const satisfies readonly EventDisclosureRule[];

type MaybeAsync<T> = T | Promise<T>;
export interface TeamOptions {
  /** Read the authoritative projection on each request and before disclosing each event.
   * Null is a coordinator that has not initialized its directory yet. */
  directory(): MaybeAsync<DirectorySnapshot | null>;
  /** Optional signed access-token verifier for a reverse proxy on the coordinator. */
  oidc?(
    jwt: string,
    snapshot: DirectorySnapshot,
  ): Promise<
    | {
        identity: Extract<DirectoryAuthentication, { kind: "oidc" }>;
        expiresAt: number;
      }
    | undefined
  >;
  changeDirectory?(
    command: AuthenticatedDirectoryCommand,
    actor: Principal,
    key: string,
  ): Promise<{ ok: true } | { ok: false; error: DirectoryRefusal | "role_required" }>;
  node: string;
  authorityView?(): Promise<NodeView>;
  nodes?(): MaybeAsync<NodeSummary[]>;
  nodeAdmin?: Pick<ReturnType<typeof deviceDirectory>, "mint" | "forget"> & {
    workerReady?(): Promise<boolean>;
  };
  replica?: { owner: Principal; reads: ReplicaReads; blobs: Pick<ReplicaBlobs, "get"> };
  tailnet?: {
    net: Pick<NetClient, "whois" | "expose" | "unexpose">;
    stateDir: string;
    port: number;
    /** Matches factory-net expose: by default HTTP inside the encrypted tailnet. */
    tls?: "none" | "tailnet-cert";
    /** Exact external Host headers, including non-default ports. */
    hosts: readonly string[];
  };
  /** Resolve tenant, target project/forge and its authoritative team revision from trusted routing. */
  hostedScope?(
    request: Request,
  ): MaybeAsync<AuthorizationScope & { contributors?: readonly (Principal | null)[] }>;
  now?: () => number;
}

export type Listener = "loopback" | "owner_socket" | "tailnet";
export type Caller = {
  actor: Principal;
  via: AuthChannel;
  expiresAt?: number;
  proof: DirectoryAuthentication;
  snapshot: DirectorySnapshot | null;
  view: DirectoryView;
  hosted?: {
    view: TeamDirectoryView;
    request: Request;
    contributors: readonly (Principal | null)[];
  };
};
export type ServerEnv = {
  Bindings: { listener: Listener };
  Variables: { caller?: Caller; node?: NodeView };
};

export function denied(c: Context, code: AccessError["code"], action?: AccessAction) {
  const status = code === "unauthenticated" ? 401 : 403;
  const body: AccessError = {
    ok: false,
    code,
    error: code.replaceAll("_", " "),
    ...(action ? { needs: [permissionTable[action]] } : {}),
  };
  return c.json(body, status);
}

const sessionName = "factory_owner";
export function loginSessions(clock?: () => number) {
  const wallTime = clock ?? Date.now;
  const elapsed = clock ?? (() => performance.now());
  // Only the local owner can allocate a code. Keep expiring sessions off disk.
  const codes = new Map<string, number>();
  const sessions = new Map<string, number>();
  function mint(map: Map<string, number>, ttl: number) {
    const time = elapsed();
    for (const [id, end] of map) if (end <= time) map.delete(id);
    const token = randomBytes(32).toString("base64url");
    map.set(token, time + ttl);
    return { token, expiresAt: new Date(wallTime() + ttl).toISOString() };
  }
  return {
    issue(port: number): LoginCodeResponse {
      const { token: code, expiresAt } = mint(codes, 120_000);
      return {
        code,
        expiresAt,
        url: `http://127.0.0.1:${port}${TEAM_API_ROUTES.login}?code=${code}`,
      };
    },
    exchange(code: string, secure: boolean) {
      const until = codes.get(code);
      codes.delete(code);
      if (until === undefined || until <= elapsed()) return;
      const { token } = mint(sessions, 12 * 60 * 60 * 1000);
      return `${sessionName}=${token}; Path=/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
    },
    valid(cookie: string) {
      const now = elapsed();
      const prefix = `${sessionName}=`;
      return cookie.split(";").some((part) => {
        const value = part.trim();
        return value.startsWith(prefix) && (sessions.get(value.slice(prefix.length)) ?? 0) > now;
      });
    },
  };
}

/** `admit` false checks only who is asking, for files that hold no part of a replica's copy. */
export async function authenticate(
  c: Context<ServerEnv>,
  team: TeamOptions,
  session: boolean,
  admit = true,
) {
  const listener = c.env?.listener ?? "loopback";
  let proof: DirectoryAuthentication;
  let via: AuthChannel;
  if (listener === "loopback" && team.oidc && !team.replica) {
    const jwt = c.req.header("x-factory-oidc");
    if (jwt !== undefined) {
      const snapshot = await team.directory();
      if (!snapshot) return denied(c, "unauthenticated");
      // A failed assertion must never fall through to an owner cookie.
      const result = await team.oidc(jwt, snapshot).catch(() => undefined);
      if (!result) return denied(c, "unauthenticated");
      return { via: "oidc" as const, proof: result.identity, expiresAt: result.expiresAt };
    }
  }
  if (listener === "owner_socket" || (session && listener === "loopback")) {
    via = listener === "owner_socket" ? "owner_socket" : "owner_session";
    proof = { kind: via };
  } else if (listener === "tailnet" && team.tailnet && !team.replica) {
    const addr = c.req.header(REMOTE_ADDR_HEADER);
    if (!addr) return denied(c, "unauthenticated");
    const who = await team.tailnet.net.whois(addr);
    if (!who.ok) return denied(c, "unauthenticated");
    if (who.value.kind !== "user") return denied(c, "not_a_person");
    // WhoIs is the only proof on the tailnet (ADR-0015): a session cookie is for the host's own
    // browser, so one replayed here is ignored, never a way to become the owner.
    via = "tailnet";
    proof = { kind: "tailnet", id: who.value.user.id, login: who.value.user.loginName };
  } else return denied(c, "unauthenticated");
  if (team.replica && admit) {
    const admission = await team.replica.reads.admit({
      via,
      method: c.req.method,
      health: c.req.path === API_ROUTES.health,
    });
    if (!admission.ok) return c.json(admission.body, admission.status);
  }
  return { via, proof };
}

export async function resolveCaller(
  team: TeamOptions,
  snapshot: DirectorySnapshot | null,
  { proof, via, expiresAt }: Pick<Caller, "proof" | "via" | "expiresAt">,
  request?: Request,
): Promise<Caller | undefined> {
  if (via === "oidc") {
    if (!snapshot || proof.kind !== "oidc" || !expiresAt || expiresAt <= (team.now ?? Date.now)())
      return;
    const id = boundUser(snapshot, proof);
    if (!id || !snapshot.users.some((user) => user.id === id && user.status === "active")) return;
  }
  if (!snapshot) {
    const actor = team.replica?.owner;
    return actor ? { view: soloDirectory(actor), actor, proof, snapshot, via } : undefined;
  }
  if (team.hostedScope && !request) return;
  const scope = request && (await team.hostedScope?.(request));
  const now = team.now ?? scope?.now ?? Date.now;
  const view = directoryView(snapshot, scope && { ...scope, now }, now);
  const actor = team.replica?.owner ?? view.authenticatedPrincipal(proof);
  return {
    view,
    actor,
    proof,
    ...(expiresAt !== undefined && { expiresAt }),
    snapshot,
    via,
    ...(scope && request && { hosted: { view, request, contributors: scope.contributors ?? [] } }),
  };
}

export function directoryResponse(caller: Caller, snapshot: DirectorySnapshot): DirectoryResponse {
  const { owner, users, groups, defaultRole } = snapshot;
  const base = { owner, groups, ...(defaultRole ? { defaultRole } : {}) };
  return caller.view.can(caller.actor, "read_restricted")
    ? { ...base, view: "full", users }
    : { ...base, view: "public", users: users.map(({ identities: _, ...user }) => user) };
}

export function meResponse(caller: Caller, replica: boolean): MeResponse {
  const { actor, view, proof, via } = caller;
  const can = (Object.keys(permissionTable) as AccessAction[]).filter(
    (action) =>
      (!replica || action === "read" || action === "read_restricted") &&
      view.can(actor, action, { requester: actor }),
  );
  return {
    ...actor,
    mode: view.mode,
    via,
    roles: view.mode === "solo" ? ["admin"] : (view.user(actor.id)?.roles ?? ["viewer"]),
    can,
    ...(proof.kind === "tailnet" ? { identity: proof } : {}),
  };
}

export function nodeView(team: TeamOptions): MaybeAsync<NodeView> {
  return (
    team.replica?.reads.node() ?? team.authorityView?.() ?? { id: team.node, role: "coordinator" }
  );
}

/** Whether a listener serves TLS, so the browser's origin is https and a cookie may be Secure. */
export function servesTls(team: TeamOptions | undefined, listener: Listener) {
  return listener === "tailnet" && team?.tailnet?.tls === "tailnet-cert";
}

export function actionRefusal(
  c: Context,
  caller: Caller,
  request: RunActionRequest,
  run?: RunDetailResponse,
) {
  const requester = run?.run.requester;
  let action: AccessAction;
  switch (request.kind) {
    case "waive_gate":
    case "resolve_gate":
    case "rerun_gate":
      action = "gates.operate";
      break;
    case "decide":
      // ADR-0015: a requester may still reject their own request with a reason (withdraw). The
      // decider applies the withdraw rule (runs.act_own on exactly the recorded requester).
      if (
        request.decision === "reject" &&
        requester &&
        caller.view.can(caller.actor, "runs.act_own", { requester })
      )
        return;
      if (caller.hosted) {
        const parties = [
          ...caller.hosted.contributors,
          run?.run.requester ?? null,
          ...(run?.run.initiator ? [run.run.initiator] : []),
          ...(run?.run.lastPusher ? [run.run.lastPusher] : []),
          ...(run?.events.flatMap((e) =>
            e.type === "session.control_taken" ? [e.payload.holder] : [],
          ) ?? []),
        ];
        if (!caller.hosted.view.canVoteOnChange(caller.actor, parties))
          return denied(c, "role_required", "approvals.decide");
      }
      action = "approvals.decide";
      break;
    case "revert":
      action = "runs.revert";
      break;
    case "answer":
    case "guide":
    case "retry":
    case "cancel":
      if (caller.view.can(caller.actor, "runs.act_any")) return;
      if (requester && caller.view.can(caller.actor, "runs.act_own", { requester })) return;
      if (caller.view.can(caller.actor, "runs.act_own", { requester: caller.actor }))
        return denied(c, "not_own_run");
      action = "runs.act_own";
      break;
  }
  if (!caller.view.can(caller.actor, action)) return denied(c, "role_required", action);
}

export async function viewerRights(team: TeamOptions, caller: Caller | undefined) {
  const snapshot = await team.directory();
  if (!caller) return !snapshot && !team.replica ? { restricted: true } : null;
  if (!snapshot && caller.snapshot) return null;
  const current = await resolveCaller(team, snapshot, caller, caller.hosted?.request);
  if (!current || current.actor.id !== caller.actor.id || !current.view.can(current.actor, "read"))
    return null;
  return { restricted: current.view.can(current.actor, "read_restricted") };
}

/** Recheck caller rights on every disclosure, including cached reads and SSE streams. */
export function eventAccessFromRights(
  rights: () => MaybeAsync<{ restricted: boolean } | null>,
  restricted?: (event: FactoryEvent) => boolean,
) {
  return {
    mayRead: async () => Boolean(await rights()),
    async visible(event: FactoryEvent) {
      const grant = await rights();
      return (
        !!grant &&
        restrictedEventVisible(event, { read: true, restricted: grant.restricted }, () =>
          restricted?.(event) ? "restricted" : "normal",
        )
      );
    },
    async disclose(event: FactoryEvent) {
      const now = await rights();
      if (!now) return null;
      if (
        !restrictedEventVisible(event, { read: true, restricted: now.restricted }, () =>
          restricted?.(event) ? "restricted" : "normal",
        )
      )
        return undefined;
      return discloseEvent(event, eventDisclosure, now.restricted) as FactoryEvent | undefined;
    },
  };
}

/** Recheck the session and the live directory on every disclosure, including cached reads. */
export function eventAccess(
  team: TeamOptions,
  caller: Caller | undefined,
  sessionValid: () => boolean,
  restricted?: (event: FactoryEvent) => boolean,
) {
  return eventAccessFromRights(async () => {
    if (caller?.via === "owner_session" && !sessionValid()) return null;
    return viewerRights(team, caller);
  }, restricted);
}
