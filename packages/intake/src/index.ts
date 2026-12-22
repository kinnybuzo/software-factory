import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { redact } from "@agentrail/github";
import type { CatalogFact, CoreSource } from "@agentrail/server";
import { FINAL, type VerifyPullRequest, verifyRunIdFor, workItemIdFor } from "@agentrail/verify";
import {
  type Connection,
  type Head,
  maxRateWaitMs,
  type Page,
  reader,
  repository,
  type Throttle,
} from "./github.ts";
import {
  emptyWorkCursor,
  type WorkCursor,
  type WorkIntakeOptions,
  workIntake,
  workSources,
} from "./work.ts";

export {
  createGitHubCommentPoller,
  type GitHubCommentPollOptions,
  githubCommentPermission,
} from "./comments.ts";
export type * from "./contract.ts";
export { type Cron, nextDue, parseCron, previousDue } from "./cron.ts";
export { type Connection, reader, repository, type Throttle } from "./github.ts";
export { openPushAdmissionStore, type PushAdmissionStore } from "./push/admission.ts";
export {
  createGitHubCommentAdapter,
  GITHUB_ISSUE_COMMENT,
  type GitHubCommentAction,
  type GitHubCommentCommand,
  type GitHubCommentIdentity,
  type GitHubCommentObservation,
  type GitHubCommentOptions,
  type GitHubCommentTarget,
  githubCommentAdapter,
  githubCommentOptions,
  type ParsedGitHubComment,
  parseGitHubCommentCommand,
} from "./push/github-comment.ts";
export { linearAdapter } from "./push/linear.ts";
export {
  createPushIntake,
  type GitHubCommentCoordinator,
  type GitHubCommentPermission,
  type GitHubCommentRun,
  type GitHubCommentRunCommand,
  type PushIntakeOptions,
  type PushMatch,
  type ThreadHandler,
  type ThreadTurn,
} from "./push/matcher.ts";
export { pagerDutyAdapter } from "./push/pagerduty.ts";
export { sentryAdapter } from "./push/sentry.ts";
export type { PushAdapter } from "./push/signature.ts";
export { slackAdapter } from "./push/slack.ts";
export {
  CRON_TYPE,
  compileWorkSources,
  ISSUE_TYPES,
  type WorkSourceConfig,
  type WorkSources,
} from "./sources.ts";
export type {
  CelEvaluator,
  RejectionNotice,
  WorkCursor,
  WorkIntakeOptions,
} from "./work.ts";

const maxFailures = 3;
interface Tracked {
  head: Head;
  runId: string;
  verifiedSha?: string;
  lastError?: string;
  artifact?: { sha: string; hash: string };
  done: boolean;
  open: boolean;
  failures: number;
  retryAt: number;
}
interface RepoCursor {
  pages: Record<string, Page>;
  pulls: Record<number, Tracked>;
  resolutions: Record<string, CatalogFact & { key: string }>;
}
interface Cursor {
  version: 1;
  host: string;
  repos: Record<string, RepoCursor>;
  throttle: Throttle;
  /** Issue and schedule intake (1b). Absent in cursors written before it. */
  work?: WorkCursor;
}
export interface PollOptions extends Connection {
  repos: readonly string[];
  cursorPath: string;
  verify: VerifyPullRequest;
  source: Pick<CoreSource, "append" | "hasRun"> & Partial<Pick<CoreSource, "listRuns">>;
  /**
   * Records a merge or close and ends the run (`@agentrail/verify`'s `resolveRun`). Without it,
   * the poller appends `change.resolved` alone and the run keeps its status.
   */
  resolveRun?: (runId: string, payload: Record<string, unknown>) => Promise<void>;
  /**
   * The verifier publishes a "Factory gates" check run. When set, a verification that returns
   * no check run (a forge outage while publishing) counts as a failed attempt: it is retried
   * with backoff, up to the per-head limit, and the next attempt finishes the owed check run.
   */
  expectCheckRuns?: boolean;
  concurrency?: number;
  now?: () => number;
  onError: (message: string) => void;
  /**
   * Issue and schedule intake (Milestone 1b): sources that start agent work through the
   * coordinator. Scanned on every `poll()`, beside the pull requests and independently of them;
   * its progress is kept in the same cursor file.
   */
  work?: WorkIntakeOptions;
}

export function createPoller(options: PollOptions) {
  const repos = [...new Set(options.repos.map(repository))];
  const max = options.concurrency ?? 2;
  if (!Number.isSafeInteger(max) || max < 1) throw Error("Invalid verification concurrency");
  const compiled = options.work ? workSources(options.work) : undefined;
  let state: Cursor = {
    version: 1,
    host: options.host,
    repos: {},
    throttle: { until: 0, failures: 0 },
  };
  try {
    state = JSON.parse(readFileSync(options.cursorPath, "utf8"));
    if (state.version !== 1 || state.host !== options.host)
      throw Error("Incompatible intake cursor");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  function save() {
    const path = options.cursorPath;
    writeFileSync(`${path}.tmp`, JSON.stringify(state), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
  const now = options.now ?? Date.now;
  state.throttle.until = Math.min(state.throttle.until, now() + maxRateWaitMs);
  // Old cached pages do not include the base in their fingerprints. Refresh them once.
  for (const cursor of Object.values(state.repos)) {
    for (const page of Object.values(cursor.pages)) {
      if (page.heads.some((h) => !h.baseSha)) page.etag = null;
    }
  }
  const controller = new AbortController();
  const signal = controller.signal;
  const github = reader(options, state.throttle, now, signal, options.onError);
  const busy = new Map<Tracked, Promise<void>>();
  let scanning: Promise<void> | undefined;
  let working: Promise<void> | undefined;
  if (options.work) state.work ??= emptyWorkCursor();
  const work =
    options.work && compiled
      ? workIntake({
          options: options.work,
          sources: compiled,
          host: options.host,
          get: github.get,
          cursor: state.work ?? emptyWorkCursor(),
          save,
          throttled: () => state.throttle.until > now(),
          now,
          signal,
          onError: options.onError,
        })
      : undefined;
  async function knownRunId(repo: string, pr: Tracked) {
    if (!options.source.listRuns)
      return (await options.source.hasRun(pr.runId)) ? pr.runId : undefined;
    // The cached outcome has no run ID. Recover the current open period from the ledger
    // when another observer verified first, or the process exited before saving its cursor.
    const item = await workItemIdFor(options.host, repo, pr.head.number);
    return (await options.source.listRuns()).find(
      (run) =>
        run.workItem.id === item &&
        run.workflow.name.startsWith("verify.") &&
        !FINAL.has(run.status),
    )?.id;
  }
  function start(repo: string, pr: Tracked, rerun?: string[]) {
    const head = pr.head;
    const work = (async () => {
      try {
        const result = await options.verify(
          { repo, number: head.number, headSha: head.sha },
          { signal, ...(rerun ? { rerun } : {}) },
        );
        if (!result.ok) throw Error(result.error);
        if (result.value.status === "skipped" && result.value.reason === "already_verified") {
          pr.runId = (await knownRunId(repo, pr)) ?? pr.runId;
          pr.verifiedSha = head.sha;
        }
        if (result.value.status === "verified") {
          pr.verifiedSha = head.sha;
          pr.runId = result.value.runId;
          pr.artifact = { sha: result.value.headSha, hash: result.value.artifactHash };
          if (options.expectCheckRuns && result.value.checkRunId === undefined)
            throw Error("verified, but the Factory gates check run was not published; retrying");
        }
        if (head === pr.head) {
          delete pr.lastError;
          pr.done = true;
          pr.failures = 0;
        }
        if (rerun && result.value.status === "skipped")
          options.onError(`Re-run skipped for ${repo}#${head.number}: ${result.value.reason}`);
      } catch (error) {
        if (head === pr.head && !signal.aborted) {
          pr.lastError = redact(error instanceof Error ? error.message : "Unknown verifier failure")
            .replace(/[\p{Cc}\p{Cf}]/gu, " ")
            .slice(0, 500);
          pr.retryAt = now() + 1000 * 2 ** Math.min(pr.failures++, 4);
          pr.done = pr.failures >= maxFailures;
          options.onError(
            `Verification failed for ${repo}#${head.number}: ${pr.lastError}${pr.done ? " (automatic retries stopped)" : ""}`,
          );
        }
      }
    })().finally(() => {
      busy.delete(pr);
      try {
        save();
      } catch {
        options.onError("Could not save intake cursor");
      }
      pump();
    });
    busy.set(pr, work);
    return work;
  }
  function pump() {
    if (scanning || signal.aborted || state.throttle.until > now()) return;
    for (const repo of repos) {
      for (const pr of Object.values(state.repos[repo]?.pulls ?? {})) {
        if (busy.size >= max) return;
        if (pr.open && !pr.done && !busy.has(pr) && pr.retryAt <= now()) start(repo, pr);
      }
    }
  }
  async function observe(repo: string, cursor: RepoCursor, pages: Record<string, Page>) {
    const open = new Set<number>();
    for (const page of Object.values(pages)) {
      for (const head of page.heads) {
        open.add(head.number);
        const pr = cursor.pulls[head.number];
        if (!pr) {
          cursor.pulls[head.number] = {
            head,
            runId: await verifyRunIdFor(options.host, repo, head.number),
            done: false,
            open: true,
            failures: 0,
            retryAt: 0,
          };
        } else if (!pr.open || pr.head.fingerprint !== head.fingerprint) {
          const versionChanged =
            !pr.open ||
            pr.head.sha !== head.sha ||
            pr.head.baseRef !== head.baseRef ||
            pr.head.baseSha !== head.baseSha;
          pr.head = head;
          if (!versionChanged && pr.failures > 0) continue;
          pr.done = false;
          delete pr.lastError;
          pr.failures = 0;
          pr.retryAt = 0;
        }
      }
    }
    cursor.pages = pages;
    for (const pr of Object.values(cursor.pulls)) pr.open = open.has(pr.head.number);
  }

  async function resolveMissing(repo: string, cursor: RepoCursor, pr: Tracked) {
    const runId = pr.verifiedSha ? pr.runId : await knownRunId(repo, pr);
    if (runId) {
      const resolved = await github.resolution(repo, pr.head.number);
      if (!resolved) return; // The PR reopened during pagination.
      const { closedAt, ...payload } = resolved;
      const key = `resolve:${runId}:${closedAt}:${payload.resolution}:${payload.headSha}`;
      cursor.resolutions[key] = {
        type: "change.resolved",
        typeVersion: 1,
        stream: `run:${runId}`,
        actor: { kind: "system", component: "intake" },
        key,
        payload: {
          ...payload,
          artifactHash:
            pr.artifact?.sha === payload.headSha ? pr.artifact.hash : payload.artifactHash,
          runId,
          observedVia: "poll",
        },
      };
    }
    delete cursor.pulls[pr.head.number];
  }

  async function scan() {
    for (const repo of repos) {
      if (signal.aborted || state.throttle.until > now()) break;
      state.repos[repo] ??= { pages: {}, pulls: {}, resolutions: {} };
      const cursor = state.repos[repo];
      try {
        // Reconcile only complete listings. A partial page walk cannot establish a closure.
        await observe(repo, cursor, await github.list(repo, cursor.pages));
      } catch {
        if (!signal.aborted) options.onError(`Could not list open PRs for ${repo}`);
        continue;
      }
      for (const pr of Object.values(cursor.pulls)) {
        if (signal.aborted || state.throttle.until > now()) break;
        if (pr.open || busy.has(pr)) continue;
        try {
          await resolveMissing(repo, cursor, pr);
        } catch {
          options.onError(`Could not resolve ${repo}#${pr.head.number}; will retry`);
        }
      }
    }
    // Record the exact command before appending. A crash after append replays the same receipt
    // even if GitHub's base revision or other PR metadata changes before the next scan.
    save();
    let delivered = false;
    for (const repo of repos) {
      const pending = state.repos[repo]?.resolutions;
      if (!pending) continue;
      for (const fact of Object.values(pending)) {
        if (signal.aborted) break;
        try {
          const payload = fact.payload as Record<string, unknown> & { runId: string };
          if (options.resolveRun) await options.resolveRun(payload.runId, payload);
          else await options.source.append([fact]);
          delete pending[fact.key];
          delivered = true;
        } catch {
          options.onError(`Could not append resolution for ${fact.stream}; will retry`);
        }
      }
    }
    if (delivered) save();
  }
  function poll() {
    scanning ??= scan().finally(() => {
      scanning = undefined;
      pump();
    });
    if (!work) return scanning;
    // Its own promise, so issue and schedule intake never delays starting PR verifications.
    working ??= work
      .scan()
      .catch(() => {
        if (!signal.aborted) options.onError("Could not save intake cursor");
      })
      .finally(() => {
        working = undefined;
      });
    return Promise.all([scanning, working]).then(() => {});
  }
  async function idle() {
    while (busy.size) await Promise.all(busy.values());
  }
  return {
    poll,
    idle,
    async close() {
      controller.abort();
      await scanning?.catch(() => options.onError("Could not save intake cursor"));
      await working;
      await idle();
    },
    async rerun(id: string, gates: string[]) {
      for (const repo of repos) {
        const pr = Object.values(state.repos[repo]?.pulls ?? {}).find(
          (p) => p.runId === id && p.open,
        );
        if (!pr) continue;
        if (signal.aborted || busy.size >= max || busy.has(pr) || state.throttle.until > now())
          return { ok: false as const, error: "Verifier is busy; retry later" };
        void start(repo, pr, gates);
        return { ok: true as const };
      }
      return { ok: false as const, error: "No open pull request for this run" };
    },
  };
}

export interface WorkIntakePollOptions extends Connection, WorkIntakeOptions {
  cursorPath: string;
  now?: () => number;
  onError: (message: string) => void;
}

/**
 * Issue and schedule intake on its own, for a factory that watches no pull requests: the same
 * lifecycle as `createPoller` (`poll()` per interval, `close()`), with its own cursor file.
 */
export function createWorkIntake(options: WorkIntakePollOptions) {
  const { cursorPath, now, onError, host, baseUrl, tokenProvider, fetch, identityDescription } =
    options;
  const poller = createPoller({
    host,
    baseUrl,
    tokenProvider,
    ...(fetch ? { fetch } : {}),
    ...(identityDescription ? { identityDescription } : {}),
    ...(now ? { now } : {}),
    cursorPath,
    onError,
    repos: [],
    verify: async () => ({ ok: false, error: "no pull request intake" }),
    source: { append: async () => [], hasRun: async () => false },
    work: options,
  });
  return { poll: poller.poll, close: poller.close };
}

export {
  type AzureDevOpsPollCursor,
  type AzureDevOpsVerifiedDelivery,
  type AzureDevOpsWebhookOptions,
  createAzureDevOpsForge,
  createAzureDevOpsWebhook,
} from "./azure-devops/index.ts";
export { createBitbucketForge, createBitbucketWebhook } from "./bitbucket.ts";
export { createForgejoIntake } from "./forgejo/intake.ts";
export {
  createGitLabForge,
  createGitLabWebhook,
  type ForgeIntakeObservation,
  type ForgeIntakeResult,
  type ForgePollCursor,
  type VerifiedDelivery as ForgeVerifiedDelivery,
  type VerifyResult as ForgeVerifyResult,
} from "./gitlab.ts";
export * from "./jira/index.ts";
