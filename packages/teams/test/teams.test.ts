import type { Principal, User } from "@agentrail/contracts";
import { directoryView } from "@agentrail/directory";
import { createPlacementGuard } from "@agentrail/residency";
import { memoryStore } from "@agentrail/workflow";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createBotFrameworkVerifier,
  createTeamsApprovalCallbacks,
  type TeamsApprovalOptions,
  type TeamsApprovalSnapshot,
  type TeamsInstallation,
  type TeamsTransaction,
} from "../src/index.ts";

const issuer = "https://api.botframework.com";
const botAppId = "test-bot-app-id";
const serviceUrl = "https://smba.trafficmanager.net/amer/";
const tenantId = "a0000000-0000-0000-0000-000000000000";
const otherTenant = "b0000000-0000-0000-0000-000000000000";
const aadObjectId = "c0000000-0000-0000-0000-000000000000";
const now = 1_800_000_000_000;
const seconds = now / 1000;

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let otherKeys: typeof keys;
let verify: ReturnType<typeof createBotFrameworkVerifier>;
beforeEach(async () => {
  keys ??= await generateKeyPair("RS256");
  otherKeys ??= await generateKeyPair("RS256");
  verify = createBotFrameworkVerifier({
    appId: botAppId,
    getKey: createLocalJWKSet({ keys: [await exportJWK(keys.publicKey)] }),
    now: () => now,
  });
});

async function token(
  claims: {
    iss?: string;
    aud?: string;
    exp?: number | undefined;
    nbf?: number | undefined;
    serviceurl?: string | undefined;
    serviceUrl?: string | undefined;
  } = {},
  signingKey = keys.privateKey,
) {
  // Shaped like a Bot Connector token: the service URL claim is `serviceurl`, all lowercase.
  const payload: JWTPayload = {
    iss: issuer,
    aud: botAppId,
    exp: seconds + 100,
    nbf: seconds - 100,
    serviceurl: serviceUrl,
  };
  for (const [name, value] of Object.entries(claims)) {
    if (value === undefined) delete payload[name];
    else payload[name] = value;
  }
  return `Bearer ${await new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256" })
    .sign(signingKey)}`;
}

describe("Bot Framework verification", () => {
  it("checks signature, issuer, audience and the validity window", async () => {
    expect(await verify(await token(), serviceUrl)).toBe(true);
    for (const header of [
      await token({}, otherKeys.privateKey),
      await token({ aud: "other-app" }),
      await token({ iss: "https://issuer.example" }),
      await token({ exp: seconds }),
      await token({ nbf: seconds + 1 }),
      await token({ exp: undefined }),
      await token({ nbf: undefined }),
    ]) {
      expect(await verify(header, serviceUrl)).toBe(false);
    }
  });

  it("checks the exact signed serviceUrl and rejects non-Teams endpoints", async () => {
    expect(await verify(await token(), "https://smba.trafficmanager.net/europe/")).toBe(false);
    const substitute = "https://smba.trafficmanager.net.example/amer/";
    expect(await verify(await token({ serviceurl: substitute }), substitute)).toBe(false);
    expect(await verify(await token({ serviceurl: undefined }), serviceUrl)).toBe(false);
  });

  it("reads the service URL only from the lowercase serviceurl claim", async () => {
    // `serviceUrl` is the activity's property name. The Bot Connector never signs it as a claim,
    // so a token that carries only that spelling has no signed service URL.
    const camelCaseOnly = await token({ serviceurl: undefined, serviceUrl });
    expect(await verify(camelCaseOnly, serviceUrl)).toBe(false);
    // An extra camelCase claim is ignored: it can neither break a valid token nor vouch for a
    // different service URL than the one signed in `serviceurl`.
    const other = "https://smba.trafficmanager.net/europe/";
    expect(await verify(await token({ serviceUrl: other }), serviceUrl)).toBe(true);
    expect(await verify(await token({ serviceUrl: other }), other)).toBe(false);
  });
});

const person = (id: string): Principal => ({ kind: "user", id });
const requester = person("requester");
const approver = person("approver");
const foreign = person("foreign-approver");

function setup() {
  const store = memoryStore();
  const conversationId = "conversation-1";
  const installation: TeamsInstallation = {
    id: "install-1",
    scope: { tenantId: "factory-tenant" },
  };
  let scope = installation;
  let time = now;
  const users: (User & { email: string })[] = [approver, foreign, requester].map(({ id }) => ({
    id,
    displayName: id,
    identities: [],
    status: "active",
    roles: ["approver"],
    email: "same@example.test",
  }));
  const primary = users[0];
  if (!primary) throw new Error("Missing test approver");
  const snapshot: TeamsApprovalSnapshot = {
    artifactHash: "artifact-current",
    open: true,
    risk: "low",
    webRequired: false,
    channels: ["teams"],
    requester,
    contributors: [],
    evidenceUrl: "https://factory.example/evidence/opaque_ref",
    bindings: [{ name: "change", hash: "artifact-current" }],
  };
  const fence = {
    tenantId: installation.scope.tenantId,
    cellId: "home",
    region: "eu",
    generation: 1,
  };
  let generation = 1;
  const apply = vi.fn(
    async (tx: TeamsTransaction, _input: unknown): ReturnType<TeamsApprovalOptions["apply"]> => {
      await tx.put("checkpoint", "test-workflow-decision", "committed");
      return { ok: true, value: { decisionId: "decision-1" } } as const;
    },
  );
  const resolve = vi.fn(async (_tx: unknown, subject: { tenantId: string; aadObjectId: string }) =>
    subject.aadObjectId === aadObjectId
      ? { ...subject, userId: subject.tenantId === tenantId ? approver.id : foreign.id }
      : undefined,
  );
  const options: Parameters<typeof createTeamsApprovalCallbacks>[0] = {
    store,
    verify,
    now: () => time,
    placement: {
      fence,
      registry: createPlacementGuard({
        lookup: () => ({
          ...fence,
          generation,
          status: "active",
          allowedRegions: ["eu"],
          updatedAt: new Date(now).toISOString(),
        }),
      }),
    },
    installation: async () => scope,
    identity: resolve,
    directory: async () => directoryView({ owner: requester.id, users, groups: [], bindings: [] }),
    approval: async () => snapshot,
    apply,
  };
  const binding = {
    approvalId: "approval-1",
    artifactHash: snapshot.artifactHash,
    installationId: installation.id,
    tenantId,
    conversationId,
    expiresAt: now + 1000,
  };
  return {
    callbacks: createTeamsApprovalCallbacks(options),
    options,
    store,
    snapshot,
    primary,
    apply,
    resolve,
    binding,
    setTime: (value: number) => {
      time = value;
    },
    moveInstallation: () => {
      scope = { ...installation, id: "replacement" };
    },
    movePlacement: () => {
      generation++;
    },
    activity: (nonce: string, tenant = tenantId, conversation = conversationId) => ({
      type: "invoke",
      name: "adaptiveCard/action",
      channelId: "msteams",
      serviceUrl,
      from: { aadObjectId, email: "same@example.test" },
      conversation: { id: conversation, tenantId: tenant },
      channelData: { tenant: { id: tenant } },
      value: {
        action: { type: "Action.Execute", verb: "approve", data: { nonce, channel: "web" } },
      },
    }),
  };
}

describe("Teams approval callbacks", () => {
  it("derives teams server-side and returns a persisted receipt for concurrent and restarted retries", async () => {
    const s = setup();
    const nonce = await s.callbacks.issue(s.binding);
    const header = await token();
    const results = await Promise.all([
      s.callbacks.handle(header, s.activity(nonce)),
      s.callbacks.handle(header, s.activity(nonce)),
      createTeamsApprovalCallbacks(s.options).handle(header, s.activity(nonce)),
    ]);
    expect(results).toEqual(Array(3).fill({ kind: "recorded", decisionId: "decision-1" }));
    expect(s.apply).toHaveBeenCalledTimes(1);
    expect(s.apply.mock.calls[0]?.[1]).toMatchObject({ channel: "teams", actor: approver });
  });

  it("uses the tenant and object ID despite identical emails, and refuses forwarded cards", async () => {
    const s = setup();
    const nonce = await s.callbacks.issue(s.binding);
    const header = await token();
    expect(await s.callbacks.handle(header, s.activity(nonce, otherTenant))).toEqual({
      kind: "refused",
    });
    expect(await s.callbacks.handle(header, s.activity(nonce, tenantId, "forwarded"))).toEqual({
      kind: "refused",
    });
    expect(s.apply).not.toHaveBeenCalled();
    const other = await s.callbacks.issue({ ...s.binding, tenantId: otherTenant });
    expect(await s.callbacks.handle(header, s.activity(other, otherTenant))).toMatchObject({
      kind: "recorded",
    });
    expect(s.resolve).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: otherTenant, aadObjectId },
      expect.anything(),
    );
    expect(s.apply.mock.calls[0]?.[1]).toMatchObject({ actor: foreign });
    s.moveInstallation();
    expect(await s.callbacks.handle(header, s.activity(nonce))).toEqual({ kind: "refused" });
  });

  it("rejects serviceUrl substitution, a mismatched identity link, and a remapped receipt", async () => {
    const s = setup();
    const nonce = await s.callbacks.issue(s.binding);
    const header = await token();
    const invoke = s.activity(nonce);
    expect(
      await s.callbacks.handle(header, {
        ...invoke,
        serviceUrl: "https://smba.trafficmanager.net/other/",
      }),
    ).toEqual({ kind: "unauthenticated" });
    expect(s.resolve).not.toHaveBeenCalled();
    s.resolve.mockResolvedValueOnce({ tenantId: otherTenant, aadObjectId, userId: foreign.id });
    expect(await s.callbacks.handle(header, invoke)).toEqual({ kind: "refused" });
    expect(s.apply).not.toHaveBeenCalled();
    expect(await s.callbacks.handle(header, invoke)).toMatchObject({ kind: "recorded" });
    s.resolve.mockResolvedValueOnce({ tenantId, aadObjectId, userId: foreign.id });
    expect(await s.callbacks.handle(header, invoke)).toEqual({ kind: "refused" });
    s.setTime(s.binding.expiresAt);
    expect(await s.callbacks.handle(header, invoke)).toEqual({ kind: "refused" });
    expect(s.apply).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the live workflow policy denies an otherwise permitted actor", async () => {
    const s = setup();
    const nonce = await s.callbacks.issue(s.binding);
    s.apply.mockImplementationOnce(async (tx) => {
      await tx.put("checkpoint", "test-workflow-decision", "partial");
      return { ok: false, error: { code: "not_eligible", message: "Not in the live quorum" } };
    });
    expect(await s.callbacks.handle(await token(), s.activity(nonce))).toEqual({ kind: "refused" });
    expect(
      await s.store.transaction((tx) => tx.get("checkpoint", "test-workflow-decision")),
    ).toBeUndefined();
  });

  it("hands off stale, high-risk, and web-only approvals without applying", async () => {
    for (const change of [
      { artifactHash: "new-head" },
      { expiresAt: now },
      { risk: "high" },
      { webRequired: true },
      { channels: ["web"] },
    ]) {
      const s = setup();
      const nonce = await s.callbacks.issue(s.binding);
      Object.assign(s.snapshot, change);
      expect(await s.callbacks.handle(await token(), s.activity(nonce))).toEqual({
        kind: "web_handoff",
        evidenceUrl: s.snapshot.evidenceUrl,
      });
      expect(s.apply).not.toHaveBeenCalled();
    }
  });

  it("rechecks live permissions, deprovisioning, requester and contributor separation", async () => {
    for (const update of [
      (s: ReturnType<typeof setup>) => {
        s.primary.status = "deactivated";
      },
      (s: ReturnType<typeof setup>) => {
        s.primary.roles = ["viewer"];
      },
      (s: ReturnType<typeof setup>) => {
        s.snapshot.requester = approver;
      },
      (s: ReturnType<typeof setup>) => {
        s.snapshot.contributors = [approver];
      },
    ]) {
      const s = setup();
      const nonce = await s.callbacks.issue(s.binding);
      update(s);
      expect(await s.callbacks.handle(await token(), s.activity(nonce))).toEqual({
        kind: "refused",
      });
      expect(s.apply).not.toHaveBeenCalled();
    }
  });

  it("rejects expired nonces and stale cell placement", async () => {
    const s = setup();
    const nonce = await s.callbacks.issue(s.binding);
    s.setTime(s.binding.expiresAt);
    expect(await s.callbacks.handle(await token(), s.activity(nonce))).toEqual({ kind: "refused" });
    s.setTime(now);
    s.movePlacement();
    expect(await s.callbacks.handle(await token(), s.activity(nonce))).toEqual({ kind: "refused" });
    expect(s.apply).not.toHaveBeenCalled();
  });

  it("rolls back the workflow write and nonce together after a failure", async () => {
    const s = setup();
    const nonce = await s.callbacks.issue(s.binding);
    const header = await token();
    s.apply.mockImplementationOnce(async (tx) => {
      await tx.put("checkpoint", "test-workflow-decision", "partial");
      throw new Error("test write failure");
    });
    await expect(s.callbacks.handle(header, s.activity(nonce))).rejects.toThrow(
      "test write failure",
    );
    expect(
      await s.store.transaction((tx) => tx.get("checkpoint", "test-workflow-decision")),
    ).toBeUndefined();
    expect(await s.callbacks.handle(header, s.activity(nonce))).toMatchObject({ kind: "recorded" });
    expect(s.apply).toHaveBeenCalledTimes(2);
  });
});
