import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createReplayCache,
  createRunRegistry,
  generateSigningKey,
  keyResolver,
  mintRunToken,
  publicJwks,
  secret,
} from "@agentrail/broker";
import {
  consumeIdJag,
  createIdJagBroker,
  type DelegatedUse,
  ID_JAG_REVISION,
  type IdJagServer,
} from "@agentrail/broker/id-jag";
import type { RunDetailResponse } from "@agentrail/contracts";
import { createScimEngine, directoryView, memoryScimStore } from "@agentrail/directory";
import { factoryMcpHandler, factorySessions } from "@agentrail/factory-mcp";
import { guardedBody } from "@agentrail/model-proxy";
import type { OutboundTransport } from "@agentrail/net/outbound-transport";
import { createPlacementRegistry } from "@agentrail/residency";
import {
  createMacOSProvider,
  createWindowsProvider,
  type NativeDriver,
  type NativeInspection,
} from "@agentrail/runner-native";
import { advanceGeneration } from "@agentrail/server";
import {
  deviceFingerprint,
  deviceVerifier,
  httpsAuthenticator,
  signDeviceRequest,
} from "@agentrail/sync";
import { createBotFrameworkVerifier, type TeamsInstallation } from "@agentrail/teams";
import {
  createModelWithdrawal,
  foldRun,
  type RunView,
  runStream,
  withdrawalCatalog,
} from "@agentrail/workflow";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { simulatedExecutor } from "../src/executor.ts";
import {
  createHostedJiraAdapter,
  createHostedTeamsCallbacks,
  type HostedGovernanceOptions,
  ownerBrokerRuns,
  ownerDeviceMembership,
  ownerMcpSessions,
} from "../src/index.ts";
import { byoExecutor, type Fixture, fixture, model, repo } from "./fixture.ts";

const email = "owner@example.test";
const scimPrefix = "/api/hosted/scim/v2";
const scimToken = "test-token-scim-p5i2";
const scimHeaders = { authorization: `Bearer ${scimToken}` };
type WorkspaceSummary = { id: string; tenantId: string; teamId: string };
async function workspaceFor(f: Fixture, name: string) {
  const c = f.client();
  const account = (await c.register(email)) as { user: { id: string } };
  const workspace = (await c.workspace(name)) as WorkspaceSummary;
  const root = "/api/hosted/workspaces/" + workspace.id;
  await c.json("PUT", root + "/model-keys", model);
  await c.json("POST", root + "/repos", repo, 201);
  return { workspace, root, c, userId: account.user.id };
}
async function submit(c: ReturnType<Fixture["client"]>, title: string) {
  return (await c.json<{ runId: string }>("POST", "/api/v0/work-items", { title }, 202)).runId;
}
async function waitRun(c: ReturnType<Fixture["client"]>, id: string, status: string) {
  for (let i = 0; i < 200; i++) {
    const run = await c.json<RunDetailResponse>("GET", "/api/v0/runs/" + id);
    if (run.run.status === status) return run;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw Error("Run did not reach " + status);
}
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function openHosted(options?: Parameters<typeof fixture>[0]): Promise<Fixture> {
  const f = await fixture(options);
  cleanups.push(() => f.close());
  return f;
}

function makeNativeDriver(): NativeDriver {
  let locked = false;
  return {
    async inspect(policy): Promise<NativeInspection> {
      return {
        policy,
        versions: { backend: "fixture-v1" },
        gatewayOnlyEgress: true,
        ...(policy.backend === "dedicated_account" && { perUidEgressDenied: true }),
      };
    },
    async lockHostAccount() {
      if (locked) throw new Error("host account busy");
      locked = true;
      return async () => {
        locked = false;
      };
    },
    async shutdownWsl() {
      return true;
    },
    async start(launch) {
      return {
        inspect: () =>
          Promise.resolve({
            policy: launch.policy,
            versions: { backend: "fixture-v1" },
            gatewayOnlyEgress: true,
            ...(launch.policy.backend === "dedicated_account" && { perUidEgressDenied: true }),
          }),
        withWorkspace: async (run) =>
          run({
            read: async () => new Uint8Array(),
            write: async () => {},
            mkdir: async () => {},
            list: async () => [],
          }),
        async spawn() {
          return {
            stdout: (async function* () {})(),
            stderr: (async function* () {})(),
            exit: Promise.resolve({ reason: "exit" as const, code: 0 }),
            async killTree() {},
          };
        },
        async stop() {},
        async destroy() {},
      };
    },
  };
}

describe("Phase 5 Wave 2 hosted governance integration (P5-I2)", () => {
  it("keeps governance routes disabled (404) when enterprise integrations are absent", async () => {
    const f = await openHosted();
    const c = f.client();
    await c.register(email);
    const workspace = await c.workspace("Solo Hosted");

    const jiraRes = await c.request("POST", "/api/hosted/integrations/jira/conn-1/webhook", {});
    expect(jiraRes.status).toBe(404);

    const teamsRes = await c.request("POST", "/api/hosted/integrations/teams/callback", {});
    expect(teamsRes.status).toBe(404);

    await c.json(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/model-withdrawal`,
      {},
      404,
    );
  });

  it("wires Jira webhook intake (HMAC + canonical re-read), loop-safe return bridge and zero approval authority", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-p5-i2-jira-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const hmacSecret = "test-token-jira-hmac";
    const governance: HostedGovernanceOptions = {};
    const f = await openHosted({ governance, executor: byoExecutor, executorMode: "byo_worker" });
    const { workspace, root, c, userId } = await workspaceFor(f, "Jira Org");
    const rt = await f.app.governanceWorkspace(workspace);
    const runs = () =>
      rt.worker.store.transaction((tx) => rt.worker.withWriter(tx, (w) => w.listRuns()));
    const transitionsApplied: string[] = [];
    let currentStatus = "10";
    let currentMarker: string | undefined;

    const bridge = createHostedJiraAdapter(
      workspace,
      "jira-1",
      { kind: "user", id: userId },
      () => f.app.governanceWorkspace(workspace),
      {
        binding: {
          siteId: "site-acme-1",
          projectId: "10001",
          origin: "https://acme.atlassian.net",
        },
        auth: { hmacSecret },
        directory: dir,
        transitions: {
          running: { jiraTransitionId: "31", fromStatusId: "10", targetStatusId: "30" },
        },
        transport: {
          kind: "byo_worker_relay",
          async send(req) {
            if (req.method === "GET") {
              if (req.path.endsWith("/transitions")) {
                return Response.json({
                  transitions: [{ id: "31", to: { id: "30" }, isAvailable: true, isGlobal: false }],
                });
              }
              return new Response(
                JSON.stringify({
                  id: "55501",
                  key: "ACME-42",
                  fields: {
                    project: { id: "10001" },
                    summary: "Fix billing timeout",
                    description: "Details",
                    status: { id: currentStatus, name: currentStatus === "30" ? "Done" : "Open" },
                    updated: "2026-01-01T00:00:01.000+0000",
                    labels: ["factory"],
                  },
                  properties: currentMarker ? { "agentrail.transition": currentMarker } : {},
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            transitionsApplied.push(req.body?.transition.id ?? "");
            currentStatus = "30";
            currentMarker = req.body?.properties.find(
              (p) => p.key === "agentrail.transition",
            )?.value;
            return new Response(null, { status: 204 });
          },
        },
      },
    );
    governance.jira = { "jira-1": bridge };
    const webhookBody = JSON.stringify({
      webhookEvent: "jira:issue_updated",
      timestamp: 1_700_000_000_000,
      issue: {
        id: "55501",
        self: "https://acme.atlassian.net/rest/api/3/issue/55501",
        key: "ACME-42",
        fields: { project: { id: "10001" }, summary: "Fix billing timeout", status: { id: "10" } },
      },
      approval: { decision: "approve" },
    });
    const url = `${f.origin}/api/hosted/integrations/jira/jira-1/webhook`;

    // Bad HMAC rejected with 401.
    const badRes = await f.app.fetch(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature": "sha256=deadbeef",
        },
        body: webhookBody,
      }),
    );
    expect(badRes.status).toBe(401);
    expect(await runs()).toHaveLength(0);

    // Valid HMAC admits exactly once even on duplicate delivery.
    const sig = `sha256=${createHmac("sha256", hmacSecret).update(webhookBody).digest("hex")}`;
    const okRes = await f.app.fetch(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature": sig,
          "x-atlassian-webhook-identifier": "deliv-1",
        },
        body: webhookBody,
      }),
    );
    expect(okRes.status).toBe(202);
    expect(await runs()).toHaveLength(1);
    const runId = (await runs())[0]!.id;

    const dupRes = await f.app.fetch(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature": sig,
          "x-atlassian-webhook-identifier": "deliv-1",
        },
        body: webhookBody,
      }),
    );
    expect(dupRes.status).toBe(202);
    expect(await dupRes.json()).toEqual({ ok: true, outcome: "duplicate" });
    expect(await runs()).toHaveLength(1);

    // Return bridge applies permitted transition and persists receipt.
    const route = root + "/governance/jira/jira-1/transition";
    await c.json(
      "POST",
      route,
      { runId, issueId: "55501", status: "succeeded", transitionId: "forged" },
      400,
    );
    await c.json("POST", route, { runId: "r_unknown" }, 404);
    const other = await c.workspace("Other org");
    await c.json(
      "POST",
      "/api/hosted/workspaces/" + other.id + "/governance/jira/jira-1/transition",
      { runId },
      404,
    );
    const transRes = await c.json("POST", route, { runId });
    expect(transRes).toEqual({ ok: true, outcome: "applied" });
    expect(transitionsApplied).toEqual(["31"]);

    // Echo webhook from factory's own transition is suppressed (no loop, no second admission).
    const echoBody = JSON.stringify({
      webhookEvent: "jira:issue_updated",
      timestamp: 1_700_000_001_000,
      issue: {
        id: "55501",
        self: "https://acme.atlassian.net/rest/api/3/issue/55501",
        key: "ACME-42",
        fields: { project: { id: "10001" }, summary: "Fix billing timeout", status: { id: "30" } },
      },
    });
    const echoSig = `sha256=${createHmac("sha256", hmacSecret).update(echoBody).digest("hex")}`;
    const echoRes = await f.app.fetch(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature": echoSig,
          "x-atlassian-webhook-identifier": "deliv-echo",
        },
        body: echoBody,
      }),
    );
    expect(echoRes.status).toBe(202);
    expect(await runs()).toHaveLength(1);
  });

  it("wires Teams Bot Framework JWT callbacks with (tenantId, aadObjectId) resolution, atomic nonce receipt and high-risk web handoff", async () => {
    const keys = await generateKeyPair("RS256");
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const botAppId = "test-bot-app-id";
    const serviceUrl = "https://smba.trafficmanager.net/amer/";
    const teamsTenant = "a0000000-0000-0000-0000-000000000000";
    const aadObj = "c0000000-0000-0000-0000-000000000000";
    const conversationId = "19:conv@thread.tacv2";
    const governance: HostedGovernanceOptions = {};
    const base = simulatedExecutor();
    const scimStore = memoryScimStore();
    let linked: { userId: string; scimId: string } | undefined;
    const f = await openHosted({
      governance,
      executor: {
        ...base,
        async prepare(task) {
          return {
            ...(await base.prepare(task)),
            riskTier: task.title === "high" ? "high" : "low",
          };
        },
      },
      scim: {
        store: scimStore,
        authenticate: (token) =>
          token === scimToken ? { tenantId: teamsTenant, connectionId: "scim" } : undefined,
        principalFor: (id) =>
          linked?.userId === id ? { tenantId: teamsTenant, scimId: linked.scimId } : undefined,
      },
    });
    const { workspace, c, root, userId: requester } = await workspaceFor(f, "Teams Org");
    let linkedActor: string;
    const other = f.client(),
      reviewerEmail = "reviewer@example.test";
    const reviewer = ((await other.register(reviewerEmail)) as { user: { id: string } }).user;
    await c.json("POST", root + "/members", { role: "reviewer", email: reviewerEmail }, 201);
    const scimCreated = await c.request(
      "POST",
      scimPrefix + "/Users",
      { userName: reviewerEmail },
      scimHeaders,
    );
    linked = { userId: reviewer.id, scimId: ((await scimCreated.json()) as { id: string }).id };
    const installation: TeamsInstallation = { id: "inst-1", scope: workspace };
    linkedActor = reviewer.id;
    const teams = createHostedTeamsCallbacks(
      await f.app.governanceWorkspace(workspace),
      {
        now: () => nowMs,
        verify: createBotFrameworkVerifier({
          appId: botAppId,
          getKey: createLocalJWKSet({ keys: [await exportJWK(keys.publicKey)] }),
          now: () => nowMs,
        }),
        installation: async (_tx, conv) =>
          conv.tenantId === teamsTenant && conv.conversationId === conversationId
            ? installation
            : undefined,
        identity: async (_tx, subject) =>
          subject.tenantId === teamsTenant && subject.aadObjectId === aadObj
            ? { ...subject, userId: linkedActor }
            : undefined,
      },
      f.origin,
    );
    governance.teams = teams;
    async function card(title: string) {
      const id = await submit(c, title);
      const a = (await waitRun(c, id, "awaiting_approval")).approvals!.at(-1)!;
      const nonce = await teams.issue({
        approvalId: a.approvalId,
        artifactHash: a.bindsTo.find((b) => b.name === "change")!.hash,
        installationId: installation.id,
        tenantId: teamsTenant,
        conversationId,
        expiresAt: nowMs + 60000,
      });
      return { nonce, id };
    }
    const { nonce: lowNonce, id: lowId } = await card("low");
    const { nonce: highNonce, id: highId } = await card("high");
    const jwt = await new SignJWT({
      iss: "https://api.botframework.com",
      aud: botAppId,
      exp: nowSec + 120,
      nbf: nowSec - 60,
      serviceurl: serviceUrl,
    })
      .setProtectedHeader({ alg: "RS256" })
      .sign(keys.privateKey);

    const invoke = (nonce: string, convId = conversationId, svc = serviceUrl) =>
      f.app.fetch(
        new Request(`${f.origin}/api/hosted/integrations/teams/callback`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({
            type: "invoke",
            name: "adaptiveCard/action",
            channelId: "msteams",
            serviceUrl: svc,
            channelData: { tenant: { id: teamsTenant } },
            conversation: { id: convId, tenantId: teamsTenant },
            from: { aadObjectId: aadObj, email: "reviewer@example.test" },
            value: {
              action: {
                type: "Action.Execute",
                verb: "approve",
                data: { nonce, channel: "web" },
              },
            },
          }),
        }),
      );

    expect((await invoke(lowNonce, "19:other@thread.tacv2")).status).toBe(403);
    expect((await invoke(lowNonce, conversationId, "https://evil.example.test/")).status).toBe(401);

    linkedActor = requester;
    expect((await invoke(lowNonce)).status).toBe(403);
    linkedActor = reviewer.id;
    const ok = await invoke(lowNonce);
    expect(ok.status).toBe(200);
    const receipt = await ok.json();
    expect(receipt).toMatchObject({ kind: "recorded" });
    const dup = await invoke(lowNonce);
    expect(await dup.json()).toEqual(receipt);
    const detail = await waitRun(c, lowId, "succeeded");
    expect(detail.approvals?.[0]?.decisions).toMatchObject([
      { actor: { id: reviewer.id }, channel: "teams" },
    ]);
    expect(await (await invoke(highNonce)).json()).toEqual({
      kind: "web_handoff",
      evidenceUrl: f.origin + "/runs/" + highId,
    });
    expect(
      (await c.request("DELETE", scimPrefix + "/Users/" + linked.scimId, undefined, scimHeaders))
        .status,
    ).toBe(204);
    expect((await invoke(lowNonce)).status).toBe(403);
  });

  it("wires ID-JAG delegated MCP, SCIM deprovision-at-use (broker, peer keys, MCP holds) and native runner admission", async () => {
    const idpSigning = await generateSigningKey();
    const asSigning = await generateSigningKey();
    const clientSigning = await generateSigningKey();
    const idpJwks = publicJwks(idpSigning);
    const asJwks = publicJwks(asSigning);
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const asReplay = createReplayCache();

    const scimStore = memoryScimStore();
    const scimEngine = createScimEngine({
      store: scimStore,
      authenticate: (bearer) =>
        bearer === scimToken ? { tenantId: "tenant-1", connectionId: "scim-1" } : undefined,
    });

    let scimId = "";
    let hostedUserId = "";
    const runSigning = await generateSigningKey();
    const governance: HostedGovernanceOptions = {
      factoryOperator: (id) => id === hostedUserId,
      runTokenVerifier: {
        issuer: "factory",
        audience: "gateway",
        keys: keyResolver({ jwks: publicJwks(runSigning) }),
      },
    };
    const f = await openHosted({
      scim: {
        store: scimStore,
        authenticate: (bearer) =>
          bearer === scimToken ? { tenantId: "tenant-1", connectionId: "scim-1" } : undefined,
        principalFor: (userId) =>
          userId === hostedUserId && scimId ? { tenantId: "tenant-1", scimId } : undefined,
      },
      governance,
      executor: byoExecutor,
      executorMode: "byo_worker",
    });
    const { c, workspace, userId, root } = await workspaceFor(f, "Gov Org");
    hostedUserId = userId;
    const { tenantId, teamId } = workspace;
    const registry = createPlacementRegistry();
    registry.set({
      tenantId,
      teamId,
      cellId: "us-east-1",
      region: "us-east",
      generation: 1,
      status: "active",
      allowedRegions: ["us-east"],
      updatedAt: new Date(nowMs).toISOString(),
    });
    const fence = {
      tenantId,
      cellId: "us-east-1",
      region: "us-east",
      generation: 1,
    };

    const idpServer: IdJagServer = {
      issuer: "https://idp.example.test",
      keys: idpJwks,
      endpoint: { url: "https://idp.example.test/token", fence },
      clientId: "factory-broker",
      clientKey: clientSigning,
    };
    const asServer: IdJagServer = {
      issuer: "https://as.example.test",
      keys: asJwks,
      endpoint: { url: "https://as.example.test/token", fence },
      clientId: "factory-broker",
      clientKey: clientSigning,
    };

    const runs = createRunRegistry();
    let ownerBinding: { userId: string; generation?: string | undefined };
    let runId = "";
    const transport: OutboundTransport = async (url, init) => {
      const target = typeof url === "string" ? url : url.href;
      const params = new URLSearchParams(String(init?.body ?? ""));
      if (target === "https://idp.example.test/token") {
        const jag = await new SignJWT({
          sub: "sub-owner-1",
          client_id: "factory-broker",
          resource: "https://mcp.example.test/tools",
          scope: params.get("scope") ?? "mcp:read",
          jti: `jti-${Math.random().toString(36).slice(2)}`,
        })
          .setProtectedHeader({ alg: idpSigning.alg, typ: "oauth-id-jag+jwt", kid: idpSigning.kid })
          .setIssuer("https://idp.example.test")
          .setAudience("https://as.example.test")
          .setIssuedAt(nowSec)
          .setExpirationTime(nowSec + 60)
          .sign(idpSigning.privateKey);
        return new Response(
          JSON.stringify({
            access_token: jag,
            issued_token_type: "urn:ietf:params:oauth:token-type:id-jag",
            token_type: "N_A",
            expires_in: 60,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const assertion = params.get("assertion") ?? "";
      const checked = await consumeIdJag(
        assertion,
        {
          issuer: "https://idp.example.test",
          audience: "https://as.example.test",
          subject: "sub-owner-1",
          clientId: "factory-broker",
          resource: "https://mcp.example.test/tools",
          keys: idpJwks,
          allowedScopes: ["mcp:read"],
        },
        asReplay,
        () => nowSec,
      );
      if (!checked.ok) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      const access = await new SignJWT({
        sub: "sub-owner-1",
        client_id: "factory-broker",
        resource: "https://mcp.example.test/tools",
        scope: checked.value.scopes.join(" "),
      })
        .setProtectedHeader({ alg: asSigning.alg, typ: "at+jwt", kid: asSigning.kid })
        .setIssuer("https://as.example.test")
        .setAudience("https://mcp.example.test/tools")
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + 120)
        .sign(asSigning.privateKey);
      return new Response(
        JSON.stringify({
          access_token: access,
          token_type: "Bearer",
          expires_in: 120,
          scope: checked.value.scopes.join(" "),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const idJagBroker = createIdJagBroker<{ tool: string }, { output: string }>(
      {
        tenantId,
        teamId,
        connectionId: "mcp-1",
        revision: ID_JAG_REVISION,
        idpIssuer: "https://idp.example.test",
        oidcConnectionId: "oidc-1",
        resourceAS: asServer,
        resource: { url: "https://mcp.example.test/tools", fence },
      },
      {
        idps: new Map([["https://idp.example.test", idpServer]]),
        placements: registry,
        directory: () =>
          directoryView({
            owner: hostedUserId,
            users: [
              {
                id: hostedUserId,
                displayName: "Owner",
                roles: ["admin"],
                status: "active",
                identities: [],
              },
            ],
            groups: [],
            bindings: [
              {
                id: hostedUserId,
                from: "2026-12-05",
                identity: {
                  kind: "oidc",
                  issuer: "https://idp.example.test",
                  sub: "sub-owner-1",
                  connectionId: "oidc-1",
                },
              },
            ],
          }),
        scim: {
          isUserRevoked: (t, uid) =>
            scimEngine.isUserRevoked("tenant-1", uid === hostedUserId ? scimId : uid),
          revocationGenerationFor: (t, uid) =>
            scimEngine.revocationGenerationFor("tenant-1", uid === hostedUserId ? scimId : uid),
          onUserRevoked: (fn) =>
            scimEngine.onUserRevoked((ev) =>
              fn(ev.userId === scimId ? { ...ev, userId: hostedUserId } : ev),
            ),
        },
        runs: ownerBrokerRuns(runs, f.app.directory!, (id, jti) =>
          id === runId && jti === "rt-jti-1" ? ownerBinding : undefined,
        ),
        policy: () => ({
          directory: ["mcp:read"],
          lease: ["mcp:read"],
          allowed: ["mcp:read"],
          required: ["mcp:read"],
        }),
        identityAssertion: async () =>
          secret(
            await new SignJWT({
              sub: "sub-owner-1",
            })
              .setProtectedHeader({ alg: idpSigning.alg, typ: "JWT", kid: idpSigning.kid })
              .setIssuer("https://idp.example.test")
              .setAudience("factory-broker")
              .setIssuedAt(nowSec)
              .setExpirationTime(nowSec + 120)
              .sign(idpSigning.privateKey),
          ),
        replay: createReplayCache(),
        transport,
        now: () => nowSec,
        async dispatch(_ctx, input, accessToken) {
          expect(accessToken.expose().split(".")).toHaveLength(3);
          return { output: `ok:${input.tool}` };
        },
      },
    );

    const macVm = createMacOSProvider({
      backend: "vm",
      arch: "arm64",
      capacity: 2,
      driver: makeNativeDriver(),
    });
    const macDedicated = createMacOSProvider({
      backend: "dedicated_account",
      arch: "arm64",
      capacity: 1,
      driver: makeNativeDriver(),
      dedicatedAccount: { enabled: true, uid: 502, egress: "pf" },
    });
    const winWsl = createWindowsProvider({
      backend: "wsl2",
      arch: "x64",
      capacity: 1,
      driver: makeNativeDriver(),
    });

    governance.idJag = {
      "mcp-1": {
        ...workspace,
        cellId: "us-east-1",
        resource: "https://mcp.example.test/tools",
        broker: idJagBroker,
      },
    };
    governance.nativeProviders = { "mac-vm": macVm, "mac-ded": macDedicated, "win-wsl": winWsl };
    const scimCreate = await f.app.fetch(
      new Request(`${f.origin}${scimPrefix}/Users`, {
        method: "POST",
        headers: { ...scimHeaders, "content-type": "application/scim+json" },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
          externalId: hostedUserId,
          userName: email,
          active: true,
        }),
      }),
    );
    expect(scimCreate.status).toBe(201);
    scimId = ((await scimCreate.json()) as { id: string }).id;
    // Re-authenticate after SCIM activation so the hosted session captures the live SCIM generation.
    await c.json("POST", "/api/hosted/auth/login", { email, password: "test-password" }, 200);
    await c.json("POST", `/api/hosted/workspaces/${workspace.id}/select`, {}, 200);

    // 1. Native runner admission: macOS VM + Windows WSL2 admit; hosted multi-tenant dedicated_account refused.
    const macOk = await c.json<{ ok: boolean; isolation: string }>(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/native-runners/admit`,
      {
        providerId: "mac-vm",
        claim: {
          tenantId: "client-tenant-is-ignored",
          os: "darwin",
          arch: "arm64",
          isolation: "vm",
          tenancy: "hosted-multi-tenant",
        },
      },
      200,
    );
    expect(macOk.ok).toBe(true);
    expect(macOk.isolation).toBe("vm");

    const dedDenied = await c.json<{ ok: boolean }>(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/native-runners/admit`,
      {
        providerId: "mac-ded",
        claim: {
          tenantId: "client-tenant-is-ignored",
          os: "darwin",
          arch: "arm64",
          isolation: "dedicated_account",
          tenancy: "trusted-single-tenant",
        },
      },
      403,
    );
    expect(dedDenied.ok).toBe(false);

    const wslOk = await c.json<{ ok: boolean }>(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/native-runners/admit`,
      {
        providerId: "win-wsl",
        claim: {
          tenantId,
          os: "win32",
          arch: "x64",
          isolation: "wsl2",
          tenancy: "trusted-single-tenant",
        },
      },
      200,
    );
    expect(wslOk.ok).toBe(true);

    ownerBinding = { userId, generation: f.app.directory!.capture(userId) };
    runId = await submit(c, "Delegated MCP work");
    const lease = { id: "lease_1", startedAt: nowSec, expiresAt: nowSec + 120 };
    const tokenInput = {
      issuer: "factory",
      audience: "gateway",
      runId,
      team: teamId,
      lease,
      onBehalfOf: userId,
      profile: "worker",
      ttlSeconds: 120,
      now: nowSec,
      jti: "rt-jti-1",
      allowed: {
        "mcp-1": {
          resource: "https://mcp.example.test/tools",
          subject: "sub-owner-1",
          tools: ["search"],
          scopes: ["mcp:read"],
        },
      },
    };
    const { token: runToken } = await mintRunToken(runSigning, tokenInput);
    runs.register({ runId, jti: "rt-jti-1", exp: nowSec + 120, lease });
    const route = root + "/governance/mcp/authorize";
    const use = { connectionId: "mcp-1", runToken, tool: "search", input: { tool: "search" } };
    const viewer = f.client();
    await viewer.register("viewer@example.test");
    await c.json("POST", root + "/members", { email: "viewer@example.test", role: "viewer" }, 201);
    await viewer.json("POST", route, use, 403);
    await c.json("POST", route, { ...use, runToken: undefined }, 401);
    await c.json("POST", route, { ...use, runToken: "test-token-invalid" }, 401);
    const expired = await mintRunToken(runSigning, {
      ...tokenInput,
      now: nowSec - 300,
      lease: { ...lease, startedAt: nowSec - 300, expiresAt: nowSec - 180 },
    });
    await c.json("POST", route, { ...use, runToken: expired.token }, 401);
    const another = await c.workspace("Other MCP Workspace");
    await c.json(
      "POST",
      "/api/hosted/workspaces/" + another.id + "/governance/mcp/authorize",
      use,
      404,
    );
    const mcpCtx: DelegatedUse = {
      tenantId,
      teamId,
      cellId: "us-east-1",
      connectionId: "mcp-1",
      userId: hostedUserId,
      subject: "sub-owner-1",
      revocationGen: JSON.parse(ownerBinding.generation!)[2],
      runId,
      runTokenJti: "rt-jti-1",
      runTokenExpiresAt: nowSec + 120,
      leaseId: "lease_1",
      resource: "https://mcp.example.test/tools",
      tool: "search",
    };
    const mcpOk = await c.json<{ ok: boolean; value: { output: string } }>(
      "POST",
      `/api/hosted/workspaces/${workspace.id}/governance/mcp/authorize`,
      {
        ...use,
        context: { tenantId: "wrong", teamId: "wrong", runId: "r_forged", subject: "forged" },
      },
      200,
    );
    expect(mcpOk).toEqual({ ok: true, value: { output: "ok:search" } });
    expect(JSON.stringify(mcpOk)).not.toContain("eyJ");

    const directory = f.app.directory!;
    const key = generateKeyPairSync("ed25519").privateKey;
    const auth = httpsAuthenticator(
      ownerDeviceMembership(directory, async (binding) =>
        binding.node === "worker" && binding.key === deviceFingerprint(key)
          ? { owner: ownerBinding, grant: { role: "worker" } }
          : undefined,
      ),
    );
    const verifier = deviceVerifier();
    const peer = async () => {
      const req = { method: "GET" as const, path: "/sync" };
      const proof = verifier.verifyHeaders({
        ...req,
        headers: signDeviceRequest(key, "worker", verifier.challenge, req),
      });
      if (!proof?.acceptNonce()) throw Error("Invalid proof");
      return auth.authenticate(proof.caller);
    };
    expect((await peer()).ok).toBe(true);
    const store = (await f.app.governanceWorkspace(workspace)).worker.store;
    await c.json("POST", root + "/select", {});
    const detail = await c.json<RunDetailResponse>("GET", "/api/v0/runs/" + runId);
    await store.transaction(async (tx) => {
      const events = (await tx.history()).filter(
        (e) => e.stream === runStream(runId) || e.stream === "work_item:" + detail.workItem!.id,
      );
      await tx.put(
        "projection",
        JSON.stringify(["run", runStream(runId)]),
        // Factory MCP consumes the workflow projection, where intake belongs to
        // the run stream. Hosted journals the same work item on its own stream.
        JSON.stringify(
          events.reduce<RunView | null>(
            (v, e) => foldRun(v, { ...e, stream: runStream(runId) }),
            null,
          ),
        ),
      );
    });
    const sessions = ownerMcpSessions(
      factorySessions(store, Date.now, async () => undefined),
      directory,
      (id) => (id === runId ? ownerBinding : undefined),
    );
    const hold = await sessions.issueHeld({
      runId,
      expiresAt: Date.now() + 60000,
      scopes: ["work.claim"],
    });
    if (!hold.ok) throw Error("Missing hold");
    const session = await sessions.authenticate(hold.token);
    expect(await sessions.heldFor(runId)).toBe(session!.worker);
    // 3. SCIM tombstone immediately revokes broker grant, peer key, and owner MCP holds at use time.
    const scimDel = await f.app.fetch(
      new Request(`${f.origin}${scimPrefix}/Users/${scimId}`, {
        method: "DELETE",
        headers: scimHeaders,
      }),
    );
    expect(scimDel.status).toBe(204);

    // Direct ID-JAG call with cached token fails immediately after SCIM tombstone.
    const deniedBroker = await idJagBroker.use(mcpCtx, { tool: "search" });
    expect(deniedBroker).toEqual({ ok: false, error: "delegated_access_denied" });
    await c.json("POST", route, use, 401);
    expect((await peer()).ok).toBe(false);
    expect(await sessions.heldFor(runId)).toBeUndefined();
    expect(await sessions.authenticate(hold.token)).toBeUndefined();
    const origin = "http://127.0.0.1";
    const handle = factoryMcpHandler({
      origin,
      sessions,
      get context(): never {
        throw Error("Unauthorized context");
      },
      get engine(): never {
        throw Error("Unauthorized engine");
      },
      get dispatcher(): never {
        throw Error("Unauthorized claim");
      },
    });
    expect(
      (
        await handle(
          new Request(origin + "/mcp", {
            method: "POST",
            headers: { authorization: "Bearer " + hold.token, "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "work.claim", arguments: { key: "retry" } },
            }),
          }),
        )
      ).status,
    ).toBe(401);
  });

  for (const os of ["darwin", "win32"] as const) {
    it("executes real hosted preparation through the " + os + " native reservation", async () => {
      const claims: Parameters<NativeDriver["start"]>[0]["claim"][] = [];
      const backend = makeNativeDriver();
      const driver: NativeDriver = {
        ...backend,
        start: (launch) => {
          claims.push(launch.claim);
          return backend.start(launch);
        },
      };
      const provider =
        os === "darwin"
          ? createMacOSProvider({ driver, arch: "arm64", capacity: 1, backend: "vm" })
          : createWindowsProvider({ driver, arch: "x64", capacity: 1, backend: "wsl2" });
      const base = simulatedExecutor();
      const f = await openHosted({
        governance: { nativeProviders: { native: provider }, nativeProviderFor: () => "native" },
        poolDriver: {
          apply: base.apply,
          async prepare(task, sandbox) {
            expect(sandbox.id).toBeTruthy();
            return base.prepare(task);
          },
        },
      });
      const { c, workspace } = await workspaceFor(f, "Native " + os);
      await waitRun(c, await submit(c, "Run native job"), "awaiting_approval");
      expect(claims).toMatchObject([
        { os, tenantId: workspace.tenantId, tenancy: "hosted-multi-tenant" },
      ]);
      expect(await provider.list()).toHaveLength(0);
    });
  }
  it("fences worker claims, reports and proxy traffic until durable cancellation is settled on restart", async () => {
    const modelId = { providerId: "anthropic", modelId: "claude-sonnet-4" };
    const withdrawal = createModelWithdrawal({
      advanceGeneration,
      resolve: withdrawalCatalog([modelId]),
    });
    let partitioned = true;
    const governance: HostedGovernanceOptions = {
      modelWithdrawal: {
        withdrawal,
        models: () => [modelId],
        reconcile: {
          async revokeGrants() {},
          async terminateWorker() {
            if (partitioned) throw Error("Worker offline");
          },
        },
      },
    };
    const f = await openHosted({ governance, executor: byoExecutor, executorMode: "byo_worker" });
    const { root, workspace, c, userId } = await workspaceFor(f, "Withdraw Org");
    const rt = await f.app.governanceWorkspace(workspace);
    const proxy = rt.proxy!;
    const runId = await submit(c, "Withdraw this run");
    const { token } = await c.json<{ token: string }>(
      "POST",
      root + "/runners",
      { name: "worker" },
      201,
    );
    const worker = (path: string, data: unknown) =>
      c.request("POST", "/api/hosted/runner/" + path, data, { authorization: "Bearer " + token });
    const claim = await worker("claim", {});
    expect(await claim.json()).toMatchObject({ job: { runId, revision: 1 } });
    const unclaimed = await submit(c, "Queued but unclaimed");
    const sel = { runId, ...modelId };
    await expect(proxy.mint(sel, async (b) => b)).rejects.toThrow();
    proxy.heartbeat();
    const grant = await proxy.mint(sel, async (b) => b);
    proxy.disconnect();
    await expect(proxy.mint(sel, async (b) => b)).rejects.toThrow();
    proxy.heartbeat();
    const stream = proxy.open(grant, sel);
    const reader = guardedBody(
      new ReadableStream<Uint8Array>({
        start(s) {
          s.enqueue(new Uint8Array([1]));
        },
      }),
      stream,
    ).getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([1]));
    const route = root + "/governance/model-withdrawal";
    const cmd = {
      model: modelId,
      reason: "Recall",
      target: {
        kind: "workflow",
        tenantId: workspace.tenantId,
        teamId: workspace.teamId,
        workflow: "dev.issue-to-pr",
      },
      expectedGeneration: 0,
    };
    const global = { ...cmd, target: { kind: "global" } };
    await c.json("POST", route, global, 403);
    await c.json("POST", route + "/lift", global, 403);
    await c.json("POST", route, { ...cmd, target: { ...cmd.target, teamId: workspace.id } }, 403);
    const pending = await c.json("POST", route, cmd, 202);
    expect(pending).toMatchObject({
      runIds: [runId, unclaimed],
      pending: [runId, unclaimed],
      reconcileResults: [
        { runId, ok: false },
        { runId: unclaimed, ok: false },
      ],
    });
    expect(stream.signal.aborted).toBe(true);
    proxy.disconnect();
    await expect(proxy.mint(sel, async (b) => b)).rejects.toThrow();
    expect((await worker("report", { runId, revision: 1, outcome: "failed" })).status).toBe(409);
    expect(await (await worker("claim", {})).json()).toEqual({ job: null });
    const refused = await c.request("POST", "/api/v0/work-items", { title: "Blocked submission" });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(await refused.json()).toMatchObject({ error: "model_withdrawn" });
    await f.stop();
    partitioned = false;
    const restarted = await openHosted({
      dataDir: f.dir,
      governance,
      executor: byoExecutor,
      executorMode: "byo_worker",
    });
    const client = restarted.client();
    await client.json("POST", "/api/hosted/auth/login", { email, password: "test-password" });
    await client.json("POST", root + "/select", {});
    const recovered = await waitRun(client, runId, "canceled");
    expect(
      recovered.events.filter(
        (e) => e.type === "run.status_changed" && e.payload.reason === "model_withdrawn",
      ),
    ).toHaveLength(1);
    const recoveredRt = await restarted.app.governanceWorkspace(workspace);
    const settled = () =>
      recoveredRt.worker.store.transaction((tx) => tx.get("checkpoint", "budget.settled/" + runId));
    const receipt = await settled();
    expect(JSON.parse(receipt!)).toMatchObject({ runId, reason: "model_withdrawn" });
    await client.json("POST", route + "/lift", { ...cmd, expectedGeneration: 1 });
    const fresh = await submit(client, "Fresh after lift");
    expect(fresh).not.toBe(runId);
    const other = (await client.workspace("Other governed tenant")) as WorkspaceSummary;
    const otherRoot = "/api/hosted/workspaces/" + other.id;
    await client.json("PUT", otherRoot + "/model-keys", model);
    await client.json("POST", otherRoot + "/repos", repo, 201);
    const otherRun = await submit(client, "Other workspace active run");
    governance.modelWithdrawal!.factoryOperator = (id) => id === userId;
    await client.json("POST", route, global);
    await waitRun(client, otherRun, "canceled");
    expect(
      (await client.request("POST", "/api/v0/work-items", { title: "Other blocked submission" }))
        .status,
    ).toBe(400);
    await client.json("POST", route + "/lift", { ...global, expectedGeneration: 1 });
    await client.json("POST", root + "/select", {});
    expect((await waitRun(client, runId, "canceled")).run.status).toBe("canceled");
    await client.json("POST", route + "/reconcile", {});
    expect(await settled()).toBe(receipt);
    expect(
      (await waitRun(client, runId, "canceled")).events.filter((e) => e.type === "budget.released"),
    ).toHaveLength(1);
  });
});
