/**
 * The integrations' settings and secrets (P2-39): the credential store's two backends, what
 * `loadIntegrations` reads from factory.yaml and the store, and `--hooks-port`. Synthetic
 * configuration; every secret is a `test-token-…`.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEncryptedVault, secret } from "@agentrail/broker";
import type { Integrations } from "@agentrail/contracts";
import { compileFactory, type FactoryDocument } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentLoader } from "../src/agent-loader.ts";
import { parseUpArgs } from "../src/up-args.ts";
import { loadIntegrations } from "../src/up-integrations.ts";
import {
  fileSecretStore,
  keychainSecretStore,
  memorySecretStore,
  type SecretStore,
} from "../src/up-secrets.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p2-39-secrets-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const posix = process.platform !== "win32";

describe("the credential store", () => {
  it("keeps one 0600 file per secret in a 0700 directory, and refuses one others can read", async () => {
    const store = fileSecretStore(join(dir, "secrets"));
    expect(await store.get("slack.app_token")).toBeUndefined();
    await store.set("mcp.vault_key", "dGVzdC10b2tlbi12YXVsdA");
    expect(await store.get("mcp.vault_key")).toBe("dGVzdC10b2tlbi12YXVsdA");
    if (posix) {
      expect(statSync(join(dir, "secrets")).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, "secrets", "mcp.vault_key")).mode & 0o777).toBe(0o600);
    }
    // What the owner stored by hand: the value, without its trailing newline.
    writeFileSync(join(dir, "secrets", "slack.app_token"), "test-token-xapp-1\n", { mode: 0o600 });
    expect(await store.get("slack.app_token")).toBe("test-token-xapp-1");
    if (posix) {
      chmodSync(join(dir, "secrets", "slack.app_token"), 0o644);
      await expect(store.get("slack.app_token")).rejects.toThrow(/readable by other users/);
      chmodSync(join(dir, "secrets"), 0o755);
      await expect(store.get("mcp.vault_key")).rejects.toThrow(/open to other users/);
    }
    // Only names, and only what factory up makes, are written.
    await expect(store.get("../escape")).rejects.toThrow(/not a secret name/);
    await expect(store.set("push.vapid_key", "has a space")).rejects.toThrow(/base64url/);
    expect(store.howToStore("slack.bot_token")).toContain(join(dir, "secrets", "slack.bot_token"));
  });

  it("asks the macOS Keychain through security, with every secret written on standard input", async () => {
    const calls: { args: readonly string[]; input?: string }[] = [];
    const store = keychainSecretStore(async (_command, args, input) => {
      calls.push({ args, ...(input === undefined ? {} : { input }) });
      if (args[0] === "find-generic-password")
        return args.includes("slack.app_token")
          ? { code: 0, stdout: "test-token-xapp-1\n", stderr: "" }
          : { code: 44, stdout: "", stderr: "not found" };
      return { code: 0, stdout: "", stderr: "" };
    });
    expect(await store.get("slack.app_token")).toBe("test-token-xapp-1");
    expect(await store.get("slack.bot_token")).toBeUndefined();
    await store.set("mcp.vault_key", "dGVzdC10b2tlbi12YXVsdA");
    const write = calls.at(-1);
    expect(write?.args).toEqual(["-i"]);
    expect(write?.input).toContain("-a mcp.vault_key -w dGVzdC10b2tlbi12YXVsdA");
    expect(calls.every((c) => !c.args.includes("dGVzdC10b2tlbi12YXVsdA"))).toBe(true);
    expect(store.howToStore("slack.bot_token")).toBe(
      "security add-generic-password -U -s agentrail-factory -a slack.bot_token -w",
    );
  });
});

const FACTORY = {
  apiVersion: "factory/v1beta1",
  kind: "Factory",
  metadata: { name: "acme" },
  spec: {
    pools: { workers: { providers: [{ type: "local", isolation: "direct" }] } },
    routing: [{ default: "workers" }],
    defaults: { runner: "default", harness: "claude-code" },
  },
};
const RUNNER = {
  apiVersion: "factory/v1beta1",
  kind: "Runner",
  metadata: { name: "default" },
  spec: { verify_commands: { test: "true" } },
};
const WORKFLOW = (profile?: string) => ({
  apiVersion: "factory/v1beta1",
  kind: "WorkflowTemplate",
  metadata: { name: "acme.triage", version: 1 },
  spec: {
    artifacts: { change: { type: "git/change" } },
    stages: [
      {
        id: "implement",
        kind: "agent",
        agent: "implement",
        ...(profile ? { profile } : {}),
        permissions: "workspace_write",
        outputs: ["change"],
      },
    ],
  },
});
const PROFILE = {
  apiVersion: "factory/v1beta1",
  kind: "TaskProfile",
  metadata: { name: "tracker" },
  spec: { mcp: [{ server: "tracker", tools: ["list_issues"] }], context: { budget_tokens: 10 } },
};

async function factoryWith(profile: boolean) {
  const docs: FactoryDocument[] = [
    { file: ".factory/factory.yaml", data: FACTORY },
    { file: ".factory/runners/default.yaml", data: RUNNER },
    { file: ".factory/workflows/acme.yaml", data: WORKFLOW(profile ? "tracker" : undefined) },
    ...(profile ? [{ file: ".factory/profiles/tracker.yaml", data: PROFILE }] : []),
  ];
  const compiled = await compileFactory(docs, { loadAgent: agentLoader(join(dir, ".factory")) });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  return compiled.value;
}

const tracker: Integrations["mcp"] = {
  servers: {
    tracker: {
      resource: "https://tracker.example/mcp",
      issuer: "https://authorization.example",
      token_endpoint: "https://authorization.example/token",
      client_id: "https://factory.example/client.json",
      scopes: ["read"],
    },
  },
};

describe("loadIntegrations", () => {
  const load = async (
    integrations: Integrations | undefined,
    options: {
      profile?: boolean;
      sources?: { id?: string; type: string; conversations?: boolean; filter?: object }[];
    } = {},
    secrets = memorySecretStore(),
  ) =>
    loadIntegrations({
      integrations,
      sources: (options.sources ?? []).map((s) => ({ ...s, workflow: "acme.triage" })) as never,
      factory: await factoryWith(options.profile === true),
      name: "acme",
      secrets: () => secrets,
      hooks: true,
    });

  it("looks up the optional file grant only for opted-in GitHub conversations and follows rotation", async () => {
    const secrets = memorySecretStore();
    const source = { id: "comments", type: "github.issue_comment" };
    expect(
      (await load(undefined, { sources: [source] }, secrets)).githubAttachmentToken,
    ).toBeUndefined();
    const settings = await load(
      undefined,
      { sources: [{ ...source, conversations: true }] },
      secrets,
    );
    expect(await settings.githubAttachmentToken?.()).toBeUndefined();
    await secrets.set("github.attachments_token", "test-token-files");
    expect(await settings.githubAttachmentToken?.()).toBe("test-token-files");
  });

  it("makes the MCP and VAPID keys once, and reads the same ones at the next start", async () => {
    const secrets = memorySecretStore();
    const config: Integrations = { mcp: tracker, push: { subject: "mailto:owner@example.test" } };
    const first = await load(config, { profile: true }, secrets);
    expect([...secrets.values.keys()].sort()).toEqual([
      "mcp.client_key",
      "mcp.vault_key",
      "push.vapid_key",
    ]);
    expect(first.warnings.join(" ")).toContain("Publish its public key");
    const kept = new Map(secrets.values);
    const second = await load(config, { profile: true }, secrets);
    expect(secrets.values).toEqual(kept);
    expect(second.warnings).toEqual([]);
    expect(second.mcp?.vaultKey).toEqual(first.mcp?.vaultKey);
    expect(second.webPush?.privateKey).toEqual(first.webPush?.privateKey);
    expect(second.mcp).toMatchObject({
      team: "acme",
      grants: [{ server: "tracker", tools: ["list_issues"] }],
      upstreams: [{ server: "tracker", tokenEndpoint: "https://authorization.example/token" }],
    });
  });

  it("says what nothing serves, and refuses what can't be wired", async () => {
    // A profile's MCP servers without integrations.mcp: its agents run without them, as before.
    expect((await load(undefined, { profile: true })).warnings.join(" ")).toContain(
      "integrations.mcp isn't configured",
    );
    // Slack sources without the Slack app receive nothing.
    expect(
      (await load(undefined, { sources: [{ id: "cmd", type: "slack.command" }] })).warnings,
    ).toEqual([expect.stringContaining("need the Slack app")]);
    await expect(load({ mcp: { servers: {} } as never }, { profile: true })).rejects.toThrow(
      /doesn't define: tracker/,
    );
    await expect(
      load({
        linear: {
          source: "linear",
          organization: "00000000-0000-4000-8000-000000000001",
          app_user: "00000000-0000-4000-8000-000000000002",
        },
      }),
    ).rejects.toThrow(/intake source linear, which factory.yaml doesn't define/);
  });

  it("leaves a push source without an id unrouted, as before, and says so", async () => {
    const loaded = await load(undefined, { sources: [{ type: "pagerduty.incident_triggered" }] });
    expect(loaded.push).toBeUndefined();
    expect(loaded.warnings).toEqual([expect.stringContaining("have no id")]);
  });

  it("takes every line of a source's signing secret, for rotation", async () => {
    const secrets = memorySecretStore({
      "intake.alerts.signing_secret": "test-token-new\ntest-token-old\n",
    });
    const loaded = await load(
      undefined,
      { sources: [{ id: "alerts", type: "sentry.issue_alert" }] },
      secrets,
    );
    expect(loaded.push?.sourceSecrets).toEqual([
      { sourceId: "alerts", secrets: ["test-token-new", "test-token-old"] },
    ]);
  });
});

describe("two first starts sharing one credential store (P2-R3a H10)", () => {
  const config: Integrations = { mcp: tracker, push: { subject: "mailto:owner@example.test" } };
  const load = async (secrets: SecretStore) =>
    loadIntegrations({
      integrations: config,
      sources: [],
      factory: await factoryWith(true),
      name: "acme",
      secrets: () => secrets,
      hooks: false,
    });
  /**
   * The race two starts on one machine can run: every read of a key made on first use answers
   * (that there is none) only once both starts have asked, so both make one.
   */
  function bothAskFirst(store: SecretStore): SecretStore {
    const asked = new Map<
      string,
      { count: number; both: { promise: Promise<void>; resolve: () => void } }
    >();
    return {
      ...store,
      async get(name) {
        const value = await store.get(name);
        if (!/^(mcp\.client_key|mcp\.vault_key|push\.vapid_key)$/.test(name)) return value;
        const entry = asked.get(name) ?? { count: 0, both: Promise.withResolvers<void>() };
        asked.set(name, entry);
        if (++entry.count === 2) entry.both.resolve();
        await entry.both.promise;
        return value;
      },
    };
  }
  const KEY = {
    issuer: "https://authorization.example",
    subject: "bot:acme",
    resource: "https://tracker.example/mcp",
  };

  it("gives both the key that was kept, so both vaults reopen afterwards", async () => {
    const shared = fileSecretStore(join(dir, "secrets"));
    const racing = bothAskFirst(shared);
    const [a, b] = await Promise.all([load(racing), load(racing)]);
    expect(a.mcp?.vaultKey).toEqual(b.mcp?.vaultKey);
    expect(a.webPush?.privateKey).toEqual(b.webPush?.privateKey);
    // Only the start whose key was kept says it made the client key.
    const made = [a, b].filter((s) => s.warnings.join(" ").includes("Publish its public key"));
    expect(made).toHaveLength(1);
    // Each start keeps its own vault, in its own state directory, under the key it was given.
    for (const [i, started] of [a, b].entries()) {
      const vaultKey = started.mcp?.vaultKey as Uint8Array;
      mkdirSync(join(dir, `state-${i}`), { mode: 0o700 });
      const vault = await openEncryptedVault(join(dir, `state-${i}`, "vault.bin"), {
        keychain: { getKey: async () => vaultKey },
      });
      await vault.put(KEY, { refreshToken: secret(`test-token-refresh-${i}`), scopes: ["read"] });
    }
    // The next start of each reads the store's keys: both vaults open, and hold their grants.
    for (const i of [0, 1]) {
      const again = await load(shared);
      const vaultKey = again.mcp?.vaultKey as Uint8Array;
      const vault = await openEncryptedVault(join(dir, `state-${i}`, "vault.bin"), {
        keychain: { getKey: async () => vaultKey },
      });
      expect((await vault.get(KEY))?.refreshToken.expose()).toBe(`test-token-refresh-${i}`);
      expect(again.webPush?.privateKey).toEqual(a.webPush?.privateKey);
    }
  });

  it("gives two ordinary concurrent starts the same VAPID and vault keys", async () => {
    const shared = fileSecretStore(join(dir, "secrets"));
    const [a, b] = await Promise.all([load(shared), load(shared)]);
    expect(a.webPush?.privateKey).toEqual(b.webPush?.privateKey);
    expect(a.mcp?.vaultKey).toEqual(b.mcp?.vaultKey);
  });
});

describe("integrations.linear's source (P2-R3a M8)", () => {
  const LINEAR = {
    source: "alerts",
    organization: "00000000-0000-4000-8000-000000000001",
    app_user: "00000000-0000-4000-8000-000000000002",
    poll: true,
  };
  const load = async (
    type: string,
    secrets = memorySecretStore({ "linear.token": "test-token-linear" }),
  ) =>
    loadIntegrations({
      integrations: { linear: LINEAR },
      sources: [{ id: "alerts", type, workflow: "acme.triage" }] as never,
      factory: await factoryWith(false),
      name: "acme",
      secrets: () => secrets,
      hooks: true,
    });

  it("refuses a Sentry or a PagerDuty source's id, before the Linear adapter or its exemption", async () => {
    // Without the check, a polled "Linear" source skipped the Sentry source's signing secret.
    await expect(load("sentry.issue_alert")).rejects.toThrow(
      /intake source alerts, which is a sentry\.issue_alert source: it must be a Linear agent session source/,
    );
    await expect(load("pagerduty.incident_triggered")).rejects.toThrow(
      /which is a pagerduty\.incident_triggered source/,
    );
    await expect(load("linear.issue_assigned")).rejects.toThrow(
      /must be a Linear agent session source/,
    );
  });

  it("keeps a polled Linear session source, which needs no signing secret", async () => {
    const loaded = await load("linear.agent_session_created");
    expect(loaded.push?.linear).toMatchObject({ sourceId: "alerts", poll: true });
    expect(loaded.push?.sourceSecrets).toEqual([]);
  });
});

describe("integrations.webhooks (P2-R3a H3)", () => {
  /** A Standard Webhooks secret for `bytes` of key (fake, a repeated letter). */
  const whsec = (bytes: number, letter = "k") =>
    `whsec_${Buffer.alloc(bytes, letter).toString("base64")}`;
  const load = async (secrets: SecretStore) =>
    loadIntegrations({
      integrations: {
        webhooks: {
          ops: { url: "https://hooks.example/ops" },
          audit: { url: "https://audit.example/in" },
        },
      },
      sources: [],
      factory: await factoryWith(false),
      name: "acme",
      secrets: () => secrets,
      hooks: false,
    });

  it("resolves each destination with its signing key's bytes", async () => {
    const loaded = await load(
      memorySecretStore({
        "webhook.ops.secret": whsec(32),
        "webhook.audit.secret": whsec(24, "a"),
      }),
    );
    expect(loaded.webhooks).toEqual([
      {
        id: "ops",
        url: "https://hooks.example/ops",
        secret: new Uint8Array(Buffer.alloc(32, "k")),
      },
      {
        id: "audit",
        url: "https://audit.example/in",
        secret: new Uint8Array(Buffer.alloc(24, "a")),
      },
    ]);
  });

  it("names a missing key with the other missing secrets", async () => {
    await expect(load(memorySecretStore({ "webhook.ops.secret": whsec(32) }))).rejects.toThrow(
      /needs these secrets[\s\S]*webhook\.audit\.secret: set webhook\.audit\.secret/,
    );
  });

  it("refuses a key that isn't whsec_ and base64, or is shorter than 24 bytes, without quoting it", async () => {
    for (const bad of [
      whsec(23),
      Buffer.alloc(32, "k").toString("base64"),
      "whsec_not base64!",
      "whsec_",
      "test-token-plain-text",
    ]) {
      const failure = await load(
        memorySecretStore({ "webhook.ops.secret": bad, "webhook.audit.secret": whsec(32) }),
      ).catch((error: Error) => error.message);
      expect(failure).toMatch(
        /the secret webhook\.ops\.secret in memory isn't a Standard Webhooks signing secret/,
      );
      // Never the value: the key part of a whsec_ secret, or all of anything else.
      const value = bad.replace(/^whsec_/, "");
      if (value) expect(failure).not.toContain(value);
    }
  });
});

describe("--hooks-port", () => {
  it("needs --agents, and a port of its own", () => {
    expect(parseUpArgs(["--hooks-port", "7400"])).toEqual({
      ok: false,
      message: "--hooks-port requires --agents",
    });
    expect(parseUpArgs(["--agents", "--hooks-port", "7347"])).toMatchObject({
      ok: false,
      message: "--hooks-port must differ from --port",
    });
    expect(parseUpArgs(["--agents", "--hooks-port", "x"])).toMatchObject({ ok: false });
    expect(parseUpArgs(["--agents", "--hooks-port=0"])).toMatchObject({
      ok: true,
      args: { hooksPort: 0 },
    });
  });
});

it("keeps the store's directory private when it makes it", () => {
  const nested = join(dir, "a", "secrets");
  mkdirSync(join(dir, "a"), { recursive: true });
  const store = fileSecretStore(nested);
  return store.set("mcp.vault_key", "dGVzdA").then(() => {
    if (posix) expect(statSync(nested).mode & 0o777).toBe(0o700);
  });
});
