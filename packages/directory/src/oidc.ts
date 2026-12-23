import { createHash, createPublicKey, type JsonWebKey, verify } from "node:crypto";
import { outboundTransport } from "@agentrail/net/outbound-transport";
import { type LoginContext, type LoginResult, requireSso, token, transactions } from "./sso.ts";

type SigningJwk = JsonWebKey & { kid?: string; alg?: string; use?: string; key_ops?: string[] };
export type OidcConnection = {
  issuer: string;
  clientId: string;
  redirectUri: string;
  authorizationEndpoint: string;
  tenantClaim?: { name: "hd" | "tid"; value: string };
  // Both providers are configured by the operator. Token headers never select a URL.
  jwks: () => Promise<readonly SigningJwk[]>;
  exchange: (input: {
    code: string;
    verifier: string;
    redirectUri: string;
    clientId: string;
  }) => Promise<string>;
};
function decode(part: string) {
  requireSso(/^[A-Za-z0-9_-]+$/.test(part));
  const bytes = Buffer.from(part, "base64url");
  requireSso(bytes.toString("base64url") === part);
  return JSON.parse(bytes.toString("utf8"));
}
/** Shared signature and issuer checks. The caller must enforce its own token type and audience. */
async function verifiedClaims(
  jwt: string,
  issuer: string,
  jwks: OidcConnection["jwks"],
  now: () => number,
) {
  const [header, payload, sig, ...rest] = jwt.split(".");
  requireSso(header && payload && sig && !rest.length && jwt.length <= 131072);
  requireSso(Buffer.from(sig, "base64url").toString("base64url") === sig);
  const h = decode(header);
  requireSso((h.alg === "RS256" || h.alg === "ES256") && !h.crit && typeof h.kid === "string");
  const keys = (await jwks()).filter(
    (k) =>
      k.kid === h.kid &&
      (!k.use || k.use === "sig") &&
      (!k.alg || k.alg === h.alg) &&
      (!k.key_ops || k.key_ops.includes("verify")) &&
      (h.alg === "RS256" ? k.kty === "RSA" : k.kty === "EC" && k.crv === "P-256"),
  );
  requireSso(keys.length === 1 && keys[0]);
  const key = createPublicKey({ format: "jwk", key: keys[0] });
  requireSso(
    verify(
      "sha256",
      Buffer.from(`${header}.${payload}`),
      { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(sig, "base64url"),
    ),
  );
  const c = decode(payload);
  const time = now();
  requireSso(
    c.iss === issuer &&
      typeof c.sub === "string" &&
      c.sub.length > 0 &&
      Number.isFinite(c.exp) &&
      c.exp * 1000 > time &&
      Number.isFinite(c.iat) &&
      c.iat * 1000 <= time + 60_000 &&
      (c.nbf === undefined || (Number.isFinite(c.nbf) && c.nbf * 1000 <= time + 60_000)),
  );
  return { claims: c, time };
}

export function oidcAdapter(config: OidcConnection, now = Date.now) {
  const issuer = new URL(config.issuer);
  requireSso(
    issuer.protocol === "https:" &&
      !issuer.search &&
      !issuer.hash &&
      new URL(config.redirectUri).protocol === "https:" &&
      new URL(config.authorizationEndpoint).protocol === "https:",
  );
  if (issuer.hostname === "accounts.google.com")
    requireSso(config.tenantClaim?.name === "hd" && config.tenantClaim.value);
  if (
    [
      "login.microsoftonline.com",
      "login.microsoftonline.us",
      "login.chinacloudapi.cn",
      "sts.windows.net",
      "login.microsoftonline.de",
    ].includes(issuer.hostname)
  ) {
    requireSso(
      config.tenantClaim?.name === "tid" &&
        config.tenantClaim.value &&
        issuer.pathname.split("/")[1] === config.tenantClaim.value,
    );
  }
  const states = transactions<{
    context: LoginContext;
    nonce: string;
    verifier: string;
    started: number;
  }>(now);
  return {
    start(context: LoginContext) {
      const nonce = token(),
        verifier = token();
      const state = states.put({ context, nonce, verifier, started: now() });
      const url = new URL(config.authorizationEndpoint);
      for (const [k, v] of Object.entries({
        response_type: "code",
        scope: "openid",
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        state,
        nonce,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        ...(context.link && { prompt: "login", max_age: "0" }),
      }))
        url.searchParams.set(k, v);
      return url.href;
    },
    async complete(callback: string, browserId: string): Promise<LoginResult> {
      const url = new URL(callback),
        redirect = new URL(config.redirectUri);
      requireSso(
        url.origin === redirect.origin &&
          url.pathname === redirect.pathname &&
          !redirect.search &&
          !url.hash,
      );
      const single = (key: string) => {
        const v = url.searchParams.getAll(key);
        requireSso(v.length === 1 && v[0]);
        return v[0];
      };
      const { context, nonce, verifier, started } = states.consume(single("state"), browserId);
      const jwt = await config.exchange({
        code: single("code"),
        verifier,
        redirectUri: config.redirectUri,
        clientId: config.clientId,
      });
      const { claims: c, time } = await verifiedClaims(
        jwt,
        config.issuer,
        () => config.jwks(),
        now,
      );
      const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
      requireSso(
        aud.includes(config.clientId) &&
          ((aud.length === 1 && c.azp === undefined) || c.azp === config.clientId) &&
          c.nonce === nonce,
      );
      if (context.link)
        requireSso(
          Number.isFinite(c.auth_time) &&
            c.auth_time >= Math.floor(started / 1000) &&
            c.auth_time * 1000 <= time,
        );
      if (config.tenantClaim)
        requireSso(
          config.tenantClaim.value && c[config.tenantClaim.name] === config.tenantClaim.value,
        );
      const groups = c.groups ?? [];
      requireSso(Array.isArray(groups) && groups.every((g) => typeof g === "string"));
      return {
        context,
        proof: {
          identity: { kind: "oidc", issuer: c.iss, sub: c.sub },
          groups,
          expiresAt: c.exp * 1000,
          checkedAt: Math.min(time, c.iat * 1000),
        },
      };
    },
  };
}

/** Load metadata only from the configured HTTPS issuer. A connection pins all returned
 * endpoints for its lifetime. Authorization codes and credentials never follow redirects. */
export async function discoverOidcConnection(
  settings: Pick<OidcConnection, "issuer" | "clientId" | "redirectUri" | "tenantClaim">,
  transport: (url: string, init?: RequestInit) => Promise<Response> = (url, init) =>
    outboundTransport(new URL(url), init ?? {}),
  clientAuthorization?: () => Promise<string>,
): Promise<OidcConnection> {
  function https(endpoint: unknown) {
    requireSso(typeof endpoint === "string");
    const url = new URL(endpoint);
    requireSso(url.protocol === "https:" && !url.username && !url.password && !url.hash);
    return url.href;
  }
  const get = async (url: string, init?: RequestInit) => {
    const response = await transport(https(url), { ...init, redirect: "error" });
    requireSso(response.ok);
    const json: unknown = await response.json();
    requireSso(json && typeof json === "object" && !Array.isArray(json));
    return json as Record<string, unknown>;
  };
  const metadata = await get(
    `${settings.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
  );
  const tenant = settings.tenantClaim;
  const issuer =
    tenant?.name === "tid" && typeof metadata.issuer === "string"
      ? metadata.issuer.replace("{tenantid}", tenant.value)
      : metadata.issuer;
  requireSso(issuer === settings.issuer);
  const jwksUri = https(metadata.jwks_uri),
    tokenEndpoint = https(metadata.token_endpoint);
  return {
    ...settings,
    authorizationEndpoint: https(metadata.authorization_endpoint),
    jwks: async () => {
      const jwks = await get(jwksUri);
      requireSso(Array.isArray(jwks.keys));
      return jwks.keys;
    },
    exchange: async ({ code, verifier, clientId, redirectUri }) => {
      const headers = new Headers();
      if (clientAuthorization) headers.set("authorization", await clientAuthorization());
      const tokens = await get(tokenEndpoint, {
        method: "POST",
        headers,
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id: clientId,
          redirect_uri: redirectUri,
        }),
      });
      requireSso(typeof tokens.id_token === "string");
      return tokens.id_token;
    },
  };
}

/** Cognito's authorization-code flow can already be handled by an authenticating proxy.
 * Verify the original, signed user access token. It is not an ID token and has no nonce. */
export function cognitoAccess(
  settings: Pick<OidcConnection, "issuer" | "clientId">,
  transport?: Parameters<typeof discoverOidcConnection>[1],
  now = Date.now,
) {
  const { issuer, clientId } = settings;
  const url = new URL(issuer);
  requireSso(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.href.replace(/\/$/, "") === issuer &&
      !!clientId.trim(),
  );
  // Cache public keys only. Coalesce the initial requests from a dashboard load.
  let cached: ReturnType<OidcConnection["jwks"]> | undefined;
  let refresh = 0;
  function jwks() {
    if (!cached || now() >= refresh) {
      refresh = now() + 5 * 60_000;
      cached = discoverOidcConnection({ issuer, clientId, redirectUri: issuer }, transport)
        .then((connection) => connection.jwks())
        .catch((error) => {
          cached = undefined;
          throw error;
        });
    }
    return cached;
  }
  return async (jwt: string) => {
    const { claims: c } = await verifiedClaims(jwt, issuer, jwks, now);
    requireSso(
      c.token_use === "access" &&
        c.client_id === clientId &&
        c.aud === undefined &&
        typeof c.scope === "string" &&
        c.scope.split(" ").includes("openid"),
    );
    return {
      identity: { kind: "oidc" as const, connectionId: clientId, issuer, sub: String(c.sub) },
      expiresAt: Number(c.exp) * 1000,
    };
  };
}
