import { createHash } from "node:crypto";
import { gitPointer, sha, type TokenProvider } from "@agentrail/github";

export function repository(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/.test(value) ||
    value.split("/").some((part) => part === "." || part === "..")
  )
    throw Error("Expected a repository owner/name");
  return value.toLowerCase();
}

export interface Connection {
  identityDescription?: string;
  host: string;
  baseUrl: string;
  tokenProvider: TokenProvider;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
}

export interface Head {
  number: number;
  sha: string;
  fingerprint: string;
  baseSha: string;
  baseRef: string;
}
export interface Page {
  heads: Head[];
  etag: string | null;
  next: string | null;
}
export const maxRateWaitMs = 60 * 60 * 1000;
export interface Throttle {
  until: number;
  failures: number;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw Error("Malformed GitHub response");
  return value as Record<string, unknown>;
}

function string(value: unknown): string {
  if (typeof value !== "string" || !value) throw Error("Malformed GitHub response");
  return value;
}

function parseHead(value: unknown): Head {
  const pr = object(value);
  if (
    typeof pr.number !== "number" ||
    !Number.isSafeInteger(pr.number) ||
    pr.number < 1 ||
    !Array.isArray(pr.labels) ||
    typeof pr.draft !== "boolean"
  )
    throw Error("Invalid pull request");
  const labels = pr.labels.map((label: unknown) => string(object(label).name)).sort();
  const base = object(pr.base);
  const baseSha = sha(base.sha),
    baseRef = string(base.ref);
  const head = sha(object(pr.head).sha);
  return {
    number: pr.number,
    baseSha,
    baseRef,
    sha: head,
    fingerprint: createHash("sha256")
      .update(
        JSON.stringify([
          head,
          baseRef,
          baseSha,
          labels,
          string(object(pr.user).login),
          pr.draft,
          pr.title,
          pr.body,
          pr.updated_at, // also changes on close/reopen between scans
        ]),
      )
      .digest("hex"),
  };
}

export function reader(
  connection: Connection,
  throttle: Throttle,
  now: () => number,
  stop: AbortSignal,
  onError: (message: string) => void,
) {
  const base = new URL(connection.baseUrl.replace(/\/?$/, "/"));
  /** One GET. `allow` lists error statuses returned to the caller instead of thrown. */
  async function get(path: string, etag?: string | null, allow: readonly number[] = []) {
    const url = new URL(path, base);
    if (
      url.origin !== base.origin ||
      !url.pathname.startsWith(base.pathname) ||
      url.username ||
      url.password
    )
      throw Error("Invalid GitHub pagination URL");
    return request(url, allow, etag);
  }
  // Use the same installation, origin, throttle and redirect policy for a
  // fixed read-only query. Enterprise Server exposes it alongside /api/v3.
  function reviewComment(id: string) {
    const url = new URL(base);
    url.pathname = `${base.pathname.replace(/[/]api[/]v3[/]$/, "/api/")}graphql`;
    const query =
      "query($id:ID!){node(id:$id){... on PullRequestReviewComment{id body createdAt updatedAt publishedAt lastEditedAt}}}";
    return request(url, [], null, JSON.stringify({ query, variables: { id } }));
  }
  async function request(url: URL, allow: readonly number[], etag?: string | null, body?: string) {
    if (throttle.until > now()) throw Error("GitHub rate limit in effect");
    const signal = AbortSignal.any([stop, AbortSignal.timeout(30_000)]);
    const token = await connection.tokenProvider.getToken(signal);
    if (!token.ok) {
      if (token.error.status === 429 || token.error.status === 403) {
        throttle.until =
          now() + Math.min(maxRateWaitMs, 60_000 * 2 ** Math.min(throttle.failures++, 6));
      }
      throw Error("Could not get GitHub installation token");
    }
    const response = await (connection.fetch ?? fetch)(url, {
      signal,
      redirect: "error",
      ...(body ? { method: "POST", body } : {}),
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token.value}`,
        "User-Agent": "agentrail-software-factory",
        ...(etag ? { "If-None-Match": etag } : {}),
      },
    });
    const headers = response.headers;
    const reset = Number(headers.get("x-ratelimit-reset")) * 1000;
    const exhausted = headers.get("x-ratelimit-remaining") === "0";
    const limited =
      response.status === 429 ||
      (response.status === 403 &&
        (exhausted ||
          headers.has("retry-after") ||
          /rate limit|abuse detection/i.test(await response.text())));
    if (limited || exhausted) {
      const after = headers.get("retry-after");
      const retry =
        after === null ? 0 : /^\d+$/.test(after) ? now() + Number(after) * 1000 : Date.parse(after);
      const deadline = Math.max(
        exhausted && Number.isFinite(reset) ? reset : 0,
        Number.isFinite(retry) ? retry : 0,
      );
      throttle.until = Math.min(
        now() + maxRateWaitMs,
        deadline > now() ? deadline : now() + 60_000 * 2 ** Math.min(throttle.failures, 6),
      );
      throttle.failures++;
    } else if (response.ok || response.status === 304) throttle.failures = 0;
    if (!response.ok && response.status !== 304 && !(allow.includes(response.status) && !limited))
      throw Error(`GitHub HTTP ${response.status}`);
    return response;
  }
  async function list(repo: string, previous: Record<string, Page>) {
    let path: string | null = `repos/${repo}/pulls?state=open&per_page=100`;
    const pages: Record<string, Page> = {};
    while (path) {
      if (Object.hasOwn(pages, path)) throw Error("Circular GitHub pagination");
      const cached: Page | undefined = previous[path];
      const response = await get(path, cached?.etag);
      const nextLink = response.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
      const next = nextLink ? new URL(nextLink, new URL(path, base)).href : null;
      let page: Page;
      if (response.status === 304) {
        if (!cached) throw Error("Unexpected GitHub 304");
        page = { ...cached, next: response.headers.has("link") ? next : cached.next };
      } else {
        const data: unknown = await response.json();
        if (!Array.isArray(data)) throw Error("Invalid pull request list");
        const heads: Head[] = [];
        for (const pr of data) {
          try {
            heads.push(parseHead(pr));
          } catch {
            const id = Number.isSafeInteger(pr?.number) ? `#${pr.number}` : "";
            onError(`Skipping malformed pull request in ${repo}${id}`);
          }
        }
        page = { heads, next, etag: response.headers.get("etag") };
      }
      pages[path] = page;
      path = page.next;
    }
    return pages;
  }
  async function resolution(repo: string, number: number) {
    const response = await get(`repos/${repo}/pulls/${number}`);
    const pr = object(await response.json());
    if (pr.number !== number) throw Error("Unexpected pull request number");
    if (pr.state === "open") return;
    if (pr.state !== "closed" || typeof pr.merged !== "boolean")
      throw Error("Invalid closed pull request");
    const head = object(pr.head),
      base = object(pr.base),
      baseRepo = object(base.repo);
    const headSha = sha(head.sha);
    const url = string(pr.html_url);
    const pointer = gitPointer({
      repo: { slug: string(baseRepo.full_name), url: string(baseRepo.clone_url) },
      base: { sha: sha(base.sha), ref: string(base.ref) },
      head: { sha: headSha, ref: string(head.ref) },
      pullRequest: { number, url },
    });
    return {
      resolution: pr.merged ? ("merged" as const) : ("closed" as const),
      headSha,
      url,
      artifactHash: `sha256:${createHash("sha256").update(JSON.stringify(pointer)).digest("hex")}`,
      ...(pr.merged ? { mergeSha: sha(pr.merge_commit_sha) } : {}),
      closedAt: string(pr.closed_at),
    };
  }
  return { list, resolution, get, reviewComment };
}
