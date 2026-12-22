import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Result } from "@agentrail/workflow";
import { type Connection, reader, repository } from "./github.ts";
import { type Get, permissionRank } from "./issues.ts";
import {
  type GitHubCommentObservation,
  type GitHubCommentOptions,
  githubCommentCommandParser,
  githubCommentObservation,
  positiveId,
} from "./push/github-comment.ts";
import type { GitHubCommentPermission } from "./push/matcher.ts";
import { DAY_MS, object } from "./push/signature.ts";

const hourMs = 3_600_000;
const maxResponseBytes = 8 * 1024 * 1024;
const pagesPerPoll = 20;
const pageSize = 30;

/** Use the existing GitHub role lookup and verify the numeric subject on the response. */
export function githubCommentPermission(get: Get): GitHubCommentPermission {
  return (repo, identity) => permissionRank(get, repo, identity.login, identity.id);
}

export type GitHubCommentPollOptions = Connection &
  GitHubCommentOptions & {
    sourceId: string;
    repo: string;
    cursorPath: string;
    /** Match the source's maximum age. Defaults to one day. */
    lookbackMs?: number;
    now?: () => number;
    /** Resolve only after saving the admission. Use createPushIntake().processPolledGitHubComment. */
    receive(event: GitHubCommentObservation, now: number): Promise<Result<unknown>>;
  };

type Page = { etag: string | null; next: boolean };
type Cursor = {
  version: 1;
  scope: string;
  since: number;
  page: number;
  pages: Record<number, Page>;
};

function readCursor(path: string, scope: string): Cursor | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const saved = object(value);
  const since = saved?.since;
  const page = positiveId(saved?.page);
  const pages = object(saved?.pages);
  if (
    saved?.version !== 1 ||
    saved.scope !== scope ||
    typeof since !== "number" ||
    !Number.isSafeInteger(since) ||
    !page ||
    !pages
  )
    throw Error("Incompatible GitHub comment cursor");
  const verified: Record<number, Page> = {};
  for (const [number, value] of Object.entries(pages)) {
    const entry = object(value);
    const index = positiveId(Number(number));
    if (
      !index ||
      !entry ||
      !(entry.etag === null || typeof entry.etag === "string") ||
      typeof entry.next !== "boolean"
    )
      throw Error("Invalid GitHub comment page cursor");
    verified[index] = { etag: entry.etag, next: entry.next };
  }
  return { version: 1, scope, since, page, pages: verified };
}

function saveCursor(path: string, cursor: Cursor) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(cursor), { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw Error("Missing GitHub comment response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) throw Error("GitHub comment response is too large");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function issueNumber(value: unknown, repo: string, api: URL, inline = false) {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  const url = new URL(value);
  if (url.origin !== api.origin || url.username || url.password) return undefined;
  const path = `${api.pathname}repos/${repo}/${inline ? "pulls" : "issues"}/`;
  if (!url.pathname.toLowerCase().startsWith(path.toLowerCase())) return undefined;
  const number = url.pathname.slice(path.length);
  return /^\d+$/.test(number) ? positiveId(Number(number)) : undefined;
}

/** Polls repository conversation comments with conditional requests and a private cursor. */
export function createGitHubCommentPoller(options: GitHubCommentPollOptions) {
  const { sourceId, cursorPath, receive, now = Date.now, lookbackMs = DAY_MS } = options;
  const repo = repository(options.repo);
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(sourceId)) throw Error("Invalid GitHub comment source id");
  if (!Number.isSafeInteger(lookbackMs) || lookbackMs <= 0) throw Error("Invalid comment lookback");
  const api = new URL(options.baseUrl.replace(/\/?$/, "/"));
  const scope = JSON.stringify([options.host, api.href, sourceId, repo]);
  let cursor = readCursor(cursorPath, scope);
  const stop = new AbortController();
  const { get, reviewComment } = reader(
    options,
    { until: 0, failures: 0 },
    now,
    stop.signal,
    () => {},
  );
  const parse = githubCommentCommandParser(options);
  let polling: Promise<Result<void>> | undefined;

  async function scan(): Promise<Result<void>> {
    const at = now();
    const since = Math.floor(at / hourMs) * hourMs - lookbackMs;
    let current: Cursor =
      !cursor || (cursor.page === 1 && cursor.since !== since)
        ? { version: 1 as const, scope, since, page: 1, pages: {} }
        : cursor;
    const subjects = new Map<number, unknown>();
    for (let count = 0; count < pagesPerPoll; count++) {
      const page = current.page;
      const query = new URLSearchParams({
        sort: "created",
        direction: "asc",
        since: new Date(current.since).toISOString(),
        per_page: String(pageSize),
        page: String(page),
      });
      const cached: Page | undefined = current.pages[page];
      const response = await get(
        `repos/${repo}/${options.inline ? "pulls" : "issues"}/comments?${query}`,
        cached?.etag,
      );
      let result: Page;
      if (response.status === 304) {
        if (!cached?.etag) throw Error("Unexpected GitHub comment 304 response");
        result = cached;
      } else {
        const comments = await boundedJson(response);
        if (!Array.isArray(comments) || comments.length > pageSize)
          throw Error("Invalid GitHub comment page");
        for (const value of comments) {
          const comment = object(value);
          const number = issueNumber(
            options.inline ? comment?.pull_request_url : comment?.issue_url,
            repo,
            api,
            options.inline,
          );
          if (!number) throw Error("Invalid GitHub comment issue reference");
          if (!subjects.has(number)) {
            const issue = await get(`repos/${repo}/issues/${number}`, null, [404, 410]);
            subjects.set(
              number,
              issue.status === 404 || issue.status === 410 ? null : await boundedJson(issue),
            );
          }
          const subject = subjects.get(number);
          if (subject === null) continue;
          if (object(subject)?.number !== number)
            throw Error("GitHub comment subject did not match");
          const observation = githubCommentObservation(
            sourceId,
            "poll",
            repo,
            subject,
            comment,
            options.inline
              ? (raw) => {
                  const parsed = parse(raw);
                  // Review text cannot execute commands or vote on a change.
                  return parsed.kind === "reply"
                    ? parsed
                    : { kind: "ignored", reason: "not_a_command" };
                }
              : parse,
          );
          if (!observation) throw Error("Invalid GitHub comment observation");
          if (options.inline) {
            if (observation.target.kind !== "pull_request") continue;
            const id = positiveId(comment?.id);
            const root = positiveId(comment?.in_reply_to_id ?? id);
            if (!id || !root) continue;
            // GitHub can publish a new review comment after creating it.
            // REST reports this like an edit. Only restore read-only replies
            // when GitHub confirms the exact original, unedited revision.
            if (
              observation.command.kind === "ignored" &&
              observation.command.reason === "comment_edited" &&
              typeof comment?.node_id === "string" &&
              comment.node_id.length <= 256 &&
              typeof comment.body === "string" &&
              typeof comment.updated_at === "string" &&
              !observation.actor?.bot &&
              at - Date.parse(observation.occurredAt ?? "") <= lookbackMs
            ) {
              const parsed = parse(comment.body);
              if (parsed.kind === "reply") {
                const result = object(await boundedJson(await reviewComment(comment.node_id)));
                const node = object(object(result?.data)?.node);
                if (
                  !result?.errors &&
                  node &&
                  node.id === comment.node_id &&
                  node.body === comment.body &&
                  node.lastEditedAt === null &&
                  node.createdAt === comment.created_at &&
                  // An inline reply can publish at creation and then receive a
                  // metadata-only update. Require a published, unedited revision
                  // with the same body and REST timestamps in either case.
                  (node.publishedAt === comment.created_at ||
                    node.publishedAt === comment.updated_at) &&
                  node.updatedAt === comment.updated_at
                ) {
                  observation.command = parsed;
                  observation.fields.command = parsed.kind;
                }
              }
            }
            observation.deliveryId = `${sourceId}:line:${id}`;
            observation.fields.root = root;
            observation.fields.line =
              String(comment?.path ?? "").slice(0, 250) +
              ":" +
              String(comment?.line ?? comment?.original_line ?? "");
            observation.fields.hunk = String(comment?.diff_hunk ?? "").slice(-3000);
          }
          const result = await receive(observation, at);
          if (!result.ok) return result;
        }
        // GitHub may use the numeric repository route in Link. Never forward that URL.
        // Probe past a full page even without Link: a later append can leave its ETag unchanged.
        result = {
          etag: response.headers.get("etag"),
          next:
            comments.length === pageSize ||
            /;\s*rel="next"/.test(response.headers.get("link") ?? ""),
        };
      }
      const pages = { ...current.pages, [page]: result };
      if (!result.next)
        for (const key of Object.keys(pages)) {
          if (Number(key) > page) delete pages[Number(key)];
        }
      const saved = { ...current, pages, page: result.next ? page + 1 : 1 };
      saveCursor(cursorPath, saved);
      cursor = saved;
      if (!result.next) break;
      current = saved;
    }
    return { ok: true, value: undefined };
  }

  return {
    poll() {
      polling ??= scan()
        .catch(() => ({
          ok: false as const,
          error: { code: "unavailable", message: "Could not poll GitHub comments" },
        }))
        .finally(() => {
          polling = undefined;
        });
      return polling;
    },
    stop: () => stop.abort(),
  };
}
