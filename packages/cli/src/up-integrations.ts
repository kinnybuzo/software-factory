/**
 * What `factory up --agents` needs to wire Wave 3's integrations (P2-39), read once before
 * anything starts: the names and addresses from `factory.yaml`'s `spec.integrations` and its
 * intake sources, the MCP grants of the task profiles, and every secret from the coordinator's
 * credential store (up-secrets.ts). Nothing is read from the store unless something is
 * configured, so a factory with none of it starts exactly as before.
 *
 * | Configured by | Wires | Secrets |
 * |---|---|---|
 * | `intake.conversations` and opted-in sources | thread workflow, actions, uploads and results | existing provider credentials and optional `github.attachments_token` for private files |
 * | `integrations.slack` (`team`) | the Slack app (up-people.ts) | `slack.app_token`, `slack.bot_token` |
 * | a `sentry.*`, `pagerduty.*` or `linear.*` intake source with an id | push intake (up-intake.ts): the webhook listener (`--hooks-port`), the relay | `intake.<source>.signing_secret` (one per line, for rotation) |
 * | `github.issue_comment` with an id | GitHub polling and signed webhooks | optional `intake.<source>.signing_secret` for webhooks |
 * | `integrations.relay` (`origin`, `endpoints`) | the relay client for those sources | `relay.<source>.private_key` (PEM, or the PEM in base64) |
 * | `integrations.linear` | Linear's sessions, effectors and polling | `linear.token` |
 * | `integrations.mcp` (`servers`), and the profiles' `mcp` grants | the gateway and broker (up-mcp.ts) | made on first use: `mcp.client_key`, `mcp.vault_key` |
 * | `integrations.push` (`subject`) | web push (up-people.ts) | made on first use: `push.vapid_key` |
 * | `integrations.webhooks` (`<id>: { url }`) | outbound webhooks for run state changes (up-people.ts's notifications) | `webhook.<id>.secret`: a Standard Webhooks key, `whsec_` and the key in base64 |
 *
 * A missing secret stops the start, with every missing one named and how to store it.
 */
import { randomBytes, type webcrypto } from "node:crypto";
import {
  exportPrivateJwk,
  generateSigningKey,
  importSigningKey,
  type SigningKey,
} from "@agentrail/broker";
import type { Integrations, McpGrant } from "@agentrail/contracts";
import { GITHUB_ISSUE_COMMENT, type SourceSecrets, type WorkSourceConfig } from "@agentrail/intake";
import { LINEAR_SESSION_CREATED, LINEAR_SESSION_PROMPTED } from "@agentrail/linear";
import type { CompiledFactory } from "@agentrail/workflow";
import type { McpUpstream } from "./up-mcp.ts";
import type { SecretStore } from "./up-secrets.ts";

export type SlackSettings = { team: string; appToken: string; botToken: string };
export type RelaySettings = {
  origin: string;
  sourceId: string;
  endpointId: string;
  privateKey: string;
};
export type LinearSettings = {
  sourceId: string;
  organizationId: string;
  appUserId: string;
  poll: boolean;
  /** The app actor token, read from the store when Linear is called (a refreshed one counts). */
  token: () => Promise<string>;
};
export type McpSettings = {
  /** The team the broker keeps team connections under (`bot:<team>`): the factory's name. */
  team: string;
  upstreams: McpUpstream[];
  grants: McpGrant[];
  clientKey: SigningKey;
  vaultKey: Uint8Array;
  clientUrl?: string;
};
export type WebPushSettings = { subject: string; privateKey: webcrypto.JsonWebKey };
/**
 * One outbound webhook destination (P2-R3a H3), resolved: its id, where deliveries go, and the raw
 * bytes of its Standard Webhooks signing key. The shape `wirePeople`'s `webhooks` option takes.
 */
export type WebhookSettings = { id: string; url: string; secret: Uint8Array };

export type IntegrationSettings = {
  githubAttachmentToken?: () => Promise<string | undefined>;
  slack?: SlackSettings;
  /** The push sources (Sentry, PagerDuty, Linear, GitHub comments) and their signing secrets. */
  push?: {
    sources: WorkSourceConfig[];
    sourceSecrets: SourceSecrets[];
    relays: RelaySettings[];
    linear?: LinearSettings;
  };
  mcp?: McpSettings;
  webPush?: WebPushSettings;
  /** `integrations.webhooks`, each with its signing key: for `wirePeople`'s `webhooks`. */
  webhooks?: WebhookSettings[];
  /** Sources nothing serves, profiles whose servers aren't configured: said, not fatal. */
  warnings: string[];
};

const pushType = (type: string) =>
  type === GITHUB_ISSUE_COMMENT || /^(sentry|pagerduty|linear)\./.test(type);
/** The intake source types a Linear agent session arrives as: what `integrations.linear` serves. */
const LINEAR_SESSION_TYPES: ReadonlySet<string> = new Set([
  LINEAR_SESSION_CREATED,
  LINEAR_SESSION_PROMPTED,
]);
/** The fewest key bytes a webhook's signing secret may have (Standard Webhooks: 24 to 64). */
const WEBHOOK_KEY_MIN_BYTES = 24;

/**
 * A Standard Webhooks signing secret's key: `whsec_` and the key in base64 (canonical, so what
 * decodes is what was written), at least 24 bytes. Undefined for anything else.
 */
function webhookKey(text: string): Uint8Array | undefined {
  const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(text.trim());
  const encoded = match?.[1];
  if (encoded === undefined) return undefined;
  const key = Buffer.from(encoded, "base64");
  if (key.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) return undefined;
  return key.length >= WEBHOOK_KEY_MIN_BYTES ? new Uint8Array(key) : undefined;
}

/** Every MCP grant of every task profile of every workflow. */
export function profileGrants(factory: CompiledFactory): McpGrant[] {
  const out: McpGrant[] = [];
  const seen = new Set<string>();
  for (const w of factory.workflows)
    for (const [name, profile] of Object.entries(w.profiles))
      for (const grant of profile.mcp ?? []) {
        const key = JSON.stringify([name, grant.server, grant.tools]);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(grant);
      }
  return out;
}

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const fromB64url = (text: string) => Buffer.from(text, "base64url");

/**
 * A JWK kept as base64url JSON (what `factory up` writes), made on first use. A start that finds
 * none makes one and `create`s it; if another start (sharing the store) kept its own first, that
 * one is used instead (P2-R3a H10).
 */
async function keptJwk<T>(
  secrets: SecretStore,
  name: string,
  make: () => Promise<{ jwk: webcrypto.JsonWebKey; value: T }>,
  read: (jwk: webcrypto.JsonWebKey) => Promise<T>,
): Promise<{ value: T; made: boolean }> {
  const parse = async (stored: string) => {
    let jwk: webcrypto.JsonWebKey;
    try {
      jwk = JSON.parse(fromB64url(stored).toString("utf8")) as webcrypto.JsonWebKey;
    } catch {
      throw new Error(`the secret ${name} in ${secrets.where} isn't a key factory up made`);
    }
    return read(jwk);
  };
  const stored = await secrets.get(name);
  if (stored !== undefined) return { value: await parse(stored), made: false };
  const made = await make();
  const kept = await secrets.create(
    name,
    b64url(new TextEncoder().encode(JSON.stringify(made.jwk))),
  );
  return kept.made
    ? { value: made.value, made: true }
    : { value: await parse(kept.value), made: false };
}

/** A 256-bit key kept as base64url, made on first use, the same way (P2-R3a H10). */
async function keptKey(secrets: SecretStore, name: string): Promise<Uint8Array> {
  const parse = (stored: string) => {
    const key = new Uint8Array(fromB64url(stored));
    if (key.length !== 32)
      throw new Error(`the secret ${name} in ${secrets.where} isn't a 256-bit key`);
    return key;
  };
  const stored = await secrets.get(name);
  if (stored !== undefined) return parse(stored);
  const made = new Uint8Array(randomBytes(32));
  const kept = await secrets.create(name, b64url(made));
  return kept.made ? made : parse(kept.value);
}

/** A relay endpoint's key: the PEM, or the PEM in base64 on one line (a Keychain prompt). */
function relayKey(text: string): string | undefined {
  if (text.startsWith("-----BEGIN ")) return text;
  const decoded = Buffer.from(text.replace(/\s+/g, ""), "base64").toString("utf8");
  return decoded.startsWith("-----BEGIN ") ? decoded : undefined;
}

export async function loadIntegrations(input: {
  integrations: Integrations | undefined;
  sources: readonly WorkSourceConfig[];
  factory: CompiledFactory;
  /** The factory's name (`metadata.name`): the MCP team. */
  name: string;
  /** Opened only when something needs a secret. */
  secrets: () => SecretStore;
  /** Listens for webhooks (`--hooks-port`). */
  hooks: boolean;
}): Promise<IntegrationSettings> {
  const config = input.integrations ?? {};
  const warnings: string[] = [];
  const missing: string[] = [];
  let store: SecretStore | undefined;
  const secrets = () => {
    store ??= input.secrets();
    return store;
  };
  const need = async (name: string) => {
    const value = await secrets().get(name);
    if (value === undefined) missing.push(name);
    return value ?? "";
  };
  const out: IntegrationSettings = { warnings };

  // Slack: the app's own two tokens. Its sources ride the one Socket Mode connection.
  const slackSources = input.sources.filter((s) => s.type.startsWith("slack."));
  if (config.slack) {
    out.slack = {
      team: config.slack.team,
      appToken: await need("slack.app_token"),
      botToken: await need("slack.bot_token"),
    };
    for (const s of slackSources)
      if (s.filter?.transport === "webhook")
        warnings.push(
          `intake source ${s.id ?? s.type} asks for Slack webhooks; factory up takes Slack over Socket Mode only, so it receives nothing`,
        );
  } else if (slackSources.length)
    warnings.push(
      `intake sources ${slackSources.map((s) => s.id ?? s.type).join(", ")} need the Slack app (integrations.slack in factory.yaml); they receive nothing`,
    );

  // Push intake sources need an id. One without an id has no
  // route to receive deliveries on, so it stays as it was before Wave 3: said, and ignored.
  const unrouted = input.sources.filter((s) => pushType(s.type) && !s.id);
  if (unrouted.length)
    warnings.push(
      `intake sources ${[...new Set(unrouted.map((s) => s.type))].join(", ")} have no id, so they have no webhook route and receive nothing: give each an id`,
    );
  const push = input.sources.filter((s) => pushType(s.type) && s.id);
  const linear = config.linear;
  if (linear && !push.some((s) => s.id === linear.source))
    throw new Error(
      `integrations.linear names the intake source ${linear.source}, which factory.yaml doesn't define`,
    );
  // The Linear adapter and the poll-only exemption from a signing secret are for a Linear agent
  // session source only: never a Sentry or PagerDuty source's id (P2-R3a M8).
  const notSession = linear
    ? push.filter((s) => s.id === linear.source && !LINEAR_SESSION_TYPES.has(s.type))
    : [];
  if (linear && notSession.length)
    throw new Error(
      `integrations.linear names the intake source ${linear.source}, which is a ${[...new Set(notSession.map((s) => s.type))].join(" and ")} source: it must be a Linear agent session source (${[...LINEAR_SESSION_TYPES].join(" or ")})`,
    );
  const relayEndpoints = Object.entries(config.relay?.endpoints ?? {});
  for (const [id] of relayEndpoints)
    if (!push.some((s) => s.id === id && /^(sentry|pagerduty)\./.test(s.type)))
      throw new Error(
        `integrations.relay names the intake source ${id}, which isn't a Sentry or PagerDuty source in factory.yaml`,
      );
  // Read the separate user credential only on a private file lookup. Never
  // replace the GitHub App used for intake, review or repository writes.
  if (push.some((s) => s.type === GITHUB_ISSUE_COMMENT && s.conversations))
    out.githubAttachmentToken = () => secrets().get("github.attachments_token");
  if (push.length) {
    const ids = [...new Set(push.map((s) => s.id).filter((id): id is string => !!id))];
    const sourceSecrets: SourceSecrets[] = [];
    for (const id of ids) {
      // GitHub comments are polled even when no webhook is configured.
      const github = push.some((s) => s.id === id && s.type === GITHUB_ISSUE_COMMENT);
      if (github && !input.hooks) continue;
      const polledOnly = github || (linear?.source === id && linear.poll === true);
      const value = await secrets().get(`intake.${id}.signing_secret`);
      if (value === undefined) {
        if (!polledOnly) missing.push(`intake.${id}.signing_secret`);
        continue;
      }
      const lines = value
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      sourceSecrets.push({ sourceId: id, secrets: lines });
    }
    const relays: RelaySettings[] = [];
    for (const [sourceId, endpointId] of relayEndpoints) {
      const name = `relay.${sourceId}.private_key`;
      const text = await need(name);
      if (!text) continue;
      const privateKey = relayKey(text);
      if (!privateKey)
        throw new Error(`the secret ${name} in ${secrets().where} isn't a PEM private key`);
      relays.push({ origin: config.relay?.origin as string, sourceId, endpointId, privateKey });
    }
    const webhookIds = ids.filter(
      (id) => !push.some((s) => s.id === id && s.type === GITHUB_ISSUE_COMMENT),
    );
    if (!input.hooks && webhookIds.length && relays.length === 0 && !(linear?.poll === true))
      warnings.push(
        `intake sources ${webhookIds.join(", ")} take webhooks, and factory up listens for none: pass --hooks-port <n> (or configure integrations.relay)`,
      );
    let linearSettings: LinearSettings | undefined;
    if (linear) {
      const name = "linear.token";
      await need(name);
      let cached: { value: string; at: number } | undefined;
      linearSettings = {
        sourceId: linear.source,
        organizationId: linear.organization,
        appUserId: linear.app_user,
        poll: linear.poll === true,
        async token() {
          // Read again at most every 5 minutes, so a token the owner refreshed counts.
          if (cached && Date.now() - cached.at < 300_000) return cached.value;
          const value = await secrets().get(name);
          if (value === undefined) throw new Error(`${name} is gone from ${secrets().where}`);
          cached = { value, at: Date.now() };
          return value;
        },
      };
    }
    out.push = {
      sources: [...push],
      sourceSecrets,
      relays,
      ...(linearSettings ? { linear: linearSettings } : {}),
    };
  }

  // MCP: the servers, and what the profiles grant. Without integrations.mcp, as before, a
  // profile's MCP servers are not given to its agents.
  const grants = profileGrants(input.factory);
  if (config.mcp) {
    const servers = config.mcp.servers;
    const unknown = [...new Set(grants.map((g) => g.server))].filter((s) => !servers[s]);
    if (unknown.length)
      throw new Error(
        `task profiles name MCP servers integrations.mcp.servers doesn't define: ${unknown.join(", ")}`,
      );
    if (grants.length === 0)
      warnings.push(
        "integrations.mcp: no task profile names an MCP server, so the MCP gateway isn't started",
      );
    else {
      const clientKey = await keptJwk(
        secrets(),
        "mcp.client_key",
        async () => {
          const key = await generateSigningKey();
          return { jwk: (await exportPrivateJwk(key)) as webcrypto.JsonWebKey, value: key };
        },
        (jwk) => importSigningKey(jwk as never),
      );
      if (clientKey.made)
        warnings.push(
          `made the factory's MCP OAuth client key (mcp.client_key in ${secrets().where}). Publish its public key in the client's metadata document before connecting a server.`,
        );
      const vaultKey = await keptKey(secrets(), "mcp.vault_key");
      out.mcp = {
        team: input.name,
        upstreams: Object.entries(servers).map(([server, s]) => ({
          server,
          resource: s.resource,
          ...(s.endpoint ? { endpoint: s.endpoint } : {}),
          issuer: s.issuer,
          tokenEndpoint: s.token_endpoint,
          ...(s.revocation_endpoint ? { revocationEndpoint: s.revocation_endpoint } : {}),
          clientId: s.client_id,
          scopes: [...s.scopes],
          ...(s.revocation_cascades === undefined
            ? {}
            : { revocationCascadesToRefreshToken: s.revocation_cascades }),
          // Whose grant a run uses there (architecture plan 5.6): the team's unless `requester`.
          ...(s.grant ? { grant: s.grant } : {}),
        })),
        grants,
        clientKey: clientKey.value,
        vaultKey,
        ...(config.mcp.client_id_url ? { clientUrl: config.mcp.client_id_url } : {}),
      };
    }
  } else if (grants.length)
    warnings.push(
      `task profiles name MCP servers (${[...new Set(grants.map((g) => g.server))].join(", ")}), and integrations.mcp isn't configured: their agents run without them`,
    );

  // Web push: a VAPID key, made once.
  if (config.push) {
    const key = await keptJwk(
      secrets(),
      "push.vapid_key",
      async () => {
        const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
          "sign",
          "verify",
        ]);
        const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as webcrypto.JsonWebKey;
        return { jwk, value: jwk };
      },
      async (jwk) => jwk,
    );
    out.webPush = { subject: config.push.subject, privateKey: key.value };
  }

  // Outbound webhooks (P2-R3a H3): each destination's signing key, from the store.
  const destinations = Object.entries(config.webhooks ?? {});
  if (destinations.length) {
    const webhooks: WebhookSettings[] = [];
    for (const [id, destination] of destinations) {
      const name = `webhook.${id}.secret`;
      const text = await secrets().get(name);
      if (text === undefined) {
        missing.push(name);
        continue;
      }
      const secret = webhookKey(text);
      if (!secret)
        throw new Error(
          `the secret ${name} in ${secrets().where} isn't a Standard Webhooks signing secret: it must be whsec_ followed by the key in base64, at least ${WEBHOOK_KEY_MIN_BYTES} bytes`,
        );
      webhooks.push({ id, url: destination.url, secret });
    }
    out.webhooks = webhooks;
  }

  if (missing.length)
    throw new Error(
      `factory up needs these secrets, and ${secrets().where} doesn't have them:\n${missing
        .map((name) => `  ${name}: ${secrets().howToStore(name)}`)
        .join("\n")}`,
    );
  return out;
}

/** Whether anything Wave 3 wires (beyond the context service) is configured. */
export const anyIntegration = (s: IntegrationSettings) =>
  Boolean(s.slack || s.push || s.mcp || s.webPush || s.webhooks?.length);
