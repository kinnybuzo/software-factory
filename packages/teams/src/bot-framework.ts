import { allowedOutboundUrl } from "@agentrail/net/outbound";
import { type JWTVerifyGetKey, jwtVerify } from "jose";

// Keep in sync with the outbound delivery allowlist in packages/notify/src/teams/index.ts.
const serviceHosts = new Set([
  "smba.trafficmanager.net",
  "smba.infra.gcc.teams.microsoft.com",
  "smba.infra.gov.teams.microsoft.us",
  "smba.infra.dod.teams.microsoft.us",
]);

const botFrameworkIssuer = "https://api.botframework.com";
const governmentIssuer = "https://api.botframework.us";

/**
 * The Bot Connector signs the activity's service URL into a claim named `serviceurl`, all
 * lowercase. Claim names are case-sensitive, and the Bot Framework SDKs read exactly this name
 * (`AuthenticationConstants.ServiceUrlClaim` in botbuilder-js, `SERVICE_URL_CLAIM` in
 * botbuilder-python). `serviceUrl` is the activity's property, not the claim.
 */
const serviceUrlClaim = "serviceurl";

export const guidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function microsoftIssuer(issuer: string): boolean {
  if (issuer === botFrameworkIssuer || issuer === governmentIssuer) return true;
  const match =
    /^https:\/\/(?:login\.microsoftonline\.(?:com|us)\/([^/]+)\/v2\.0|sts\.windows\.net\/([^/]+)\/)$/.exec(
      issuer,
    );
  return !!match && guidPattern.test(match[1] ?? match[2] ?? "");
}

function allowedServiceUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return allowedOutboundUrl(url) && serviceHosts.has(url.hostname) && !url.port && !url.search;
  } catch {
    return false;
  }
}

export interface BotFrameworkVerifierOptions {
  appId: string;
  /** Configure a concrete Microsoft issuer when using a different connector or Entra tenant. */
  issuer?: string;
  /** Issuer-pinned connector keys, e.g. jose's createRemoteJWKSet with trusted metadata. */
  getKey: JWTVerifyGetKey;
  now?: () => number;
}

export type BotFrameworkVerifier = (
  authorization: string | undefined,
  serviceUrl: string,
) => Promise<boolean>;

export function createBotFrameworkVerifier(
  options: BotFrameworkVerifierOptions,
): BotFrameworkVerifier {
  const { appId, issuer = botFrameworkIssuer, getKey, now = Date.now } = options;
  if (!appId.trim() || !microsoftIssuer(issuer))
    throw new TypeError("Invalid Teams connector configuration");
  return async (authorization, serviceUrl) => {
    if (!allowedServiceUrl(serviceUrl) || !authorization || authorization.length > 16_384)
      return false;
    const bearer = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorization);
    if (!bearer?.[1]) return false;
    try {
      const { payload } = await jwtVerify(bearer[1], getKey, {
        issuer,
        audience: appId,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "nbf", serviceUrlClaim],
        currentDate: new Date(now()),
      });
      return payload.aud === appId && payload[serviceUrlClaim] === serviceUrl;
    } catch {
      return false;
    }
  };
}
