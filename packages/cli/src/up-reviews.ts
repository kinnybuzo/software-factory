/**
 * What `factory up --agents` reads back from GitHub about its runs, with the intake's reader
 * (ETags where they help, and the connection's shared rate-limit backoff): reviews as approval
 * decisions (`createReviewBridge`), and, after the merge, the forge observer the scheduler asks
 * (`createForgeObserver`).
 *
 * GitHub reviews as approval decisions: a PR review on the bound head reaches `Coordinator.act`
 * with channel `github_review` (architecture plan: review in the web app or as a GitHub review).
 *
 * Each `poll()` looks at the active runs waiting on an approval bound to a git change whose pull
 * request the factory opened. For each, it reads the PR's reviews with the intake's GitHub reader
 * (ETags, so a quiet PR costs one 304, and the connection's shared rate-limit backoff), maps every
 * new review with P1-22's `decisionFromGitHubReview` (only `APPROVED` or `CHANGES_REQUESTED`, by a
 * person, on the approval's exact head commit), and hands the decision to the coordinator, whose
 * decider checks eligibility, separation of duties and the bindings like any other decision.
 *
 * - Only each reviewer's current position counts: their latest review that took one (approved,
 *   changes requested or dismissed; a comment takes none). An approval the same person has since
 *   replaced with a changes request, or that was dismissed, is never forwarded. Within one poll
 *   changes requests go first, so a stale approval can't close the quorum over them.
 * - Every page of the review list is read on every poll, each with its own ETag: an unchanged
 *   first page doesn't hide a review on a later one.
 * - The act key is `github-review:<repo>#<pr>:<review id>`, so a review seen again (after a
 *   restart) lands once. A dismissed vote retires the round, allowing the next round to
 *   collect the remaining votes with fresh receipts.
 * - Eligible comment-only reviews contribute guidance. The bridge finishes collecting same-head
 *   remarks before scheduling one implementation retry. Each contribution has its own receipt.
 * - A refused decision (not an approver, excluded, stale) is reported once and not retried; a
 *   transient failure is retried on the next poll.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  decisionFromGitHubReview,
  type GitHubReview,
  quorumMet,
  samePrincipal,
} from "@agentrail/approvals";
import type { PlanComment, Principal, RunActionRequest } from "@agentrail/contracts";
import type { EffectorsOptions } from "@agentrail/effectors";
import type { GitHubClient } from "@agentrail/github";
import type { reader as intakeReader } from "@agentrail/intake";
import {
  type DirectoryView,
  dismissedPredecessor,
  type ForgeObserver,
  feedbackText,
  gitChangeOf,
  type LiveCheckResult,
  latestPull,
  type PullRequestQuery,
  type PullState,
  type Result,
  type RevertFound,
  type ReviewDelivery,
  type RunView,
  type WorkflowCoordinator,
} from "@agentrail/workflow";

export type ActWithChannel = WorkflowCoordinator["act"];

export type ReviewBridgeOptions = {
  get: ReturnType<typeof intakeReader>["get"];
  runs: { active(): Promise<string[]>; view(runId: string): Promise<RunView | null> };
  coordinator: Pick<WorkflowCoordinator, "act" | "finishReviews" | "dismissReview">;
  /** Active GitHub host used to scope numeric solo identities (`github:<host>:<id>`). */
  host?: string;
  /** Solo-mode mapping: `github:<host>:<id>` (or `github:<id>` without host) for numeric ids, or lowercased login when absent. */
  identities?: Record<string, Principal>;
  /** Resolves/pins solo identities before processing reviews; returning false keeps reviews pending. */
  ensureIdentities?: () => Promise<boolean>;
  directory?: () => DirectoryView | Promise<DirectoryView>;
  now?: () => number;
  onWarning(message: string): void;
};

/** The pull request the factory opened for a run, from its recorded effects. */
export function pullRequestOf(view: RunView): { number: number; url: string } | undefined {
  const pull = latestPull(view);
  return pull?.url ? { number: pull.number, url: pull.url } : undefined;
}

/** The `rel="next"` page of a paged GitHub list, from its Link header. */
const nextLink = (response: Response) =>
  response.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];

function parseReviews(data: unknown): GitHubReview[] {
  if (!Array.isArray(data)) throw Error("Invalid review list");
  const reviews = data.filter(
    (r): r is GitHubReview =>
      typeof r === "object" &&
      r !== null &&
      Number.isSafeInteger(r.id) &&
      typeof r.state === "string" &&
      (r.user === null || typeof r.user?.login === "string") &&
      (r.commit_id === null || typeof r.commit_id === "string"),
  );
  if (reviews.length !== data.length) throw Error("Invalid GitHub review");
  return reviews;
}

const SUBSTANTIVE = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

/**
 * Each reviewer's current position on the pull request: their latest review that took one
 * (`APPROVED`, `CHANGES_REQUESTED` or `DISMISSED`; a comment or a pending review takes none), as
 * GitHub itself counts them. Changes requests come first, then by review id.
 */
export function currentPositions(reviews: readonly GitHubReview[]): GitHubReview[] {
  const latest = new Map<string, GitHubReview>();
  for (const review of [...reviews].sort((a, b) => a.id - b.id)) {
    if (!SUBSTANTIVE.has(review.state.toUpperCase())) continue;
    if (!review.user) {
      latest.set(`review:${review.id}`, review);
      continue;
    }
    const loginKey = review.user.login.toLowerCase();
    const hasNumericId =
      typeof review.user.id === "number" &&
      Number.isSafeInteger(review.user.id) &&
      review.user.id > 0;
    if (hasNumericId) {
      // Supersede any earlier login-only review for the same login, while keeping distinct numeric IDs separate.
      latest.delete(`user:${loginKey}`);
      latest.set(`github:${review.user.id}`, review);
    } else {
      // A newer login-only review conservatively supersedes earlier positions under the same login.
      for (const [key, prev] of latest) {
        if (prev.user?.login.toLowerCase() === loginKey) latest.delete(key);
      }
      latest.set(`user:${loginKey}`, review);
    }
  }
  const rank = (r: GitHubReview) => (r.state.toUpperCase() === "CHANGES_REQUESTED" ? 0 : 1);
  return [...latest.values()].sort((a, b) => rank(a) - rank(b) || a.id - b.id);
}

const SOLO_OWNER_PIN_FILE = "solo-owner-github.json";

type HostPinBindings = Record<string, number>;
type SoloOwnerPinStore = { hosts: Record<string, HostPinBindings> };

function emptyRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase();
}

function readSoloOwnerPins(path: string): { ok: true; store: SoloOwnerPinStore } | { ok: false } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR")
      return { ok: true, store: { hosts: emptyRecord() } };
    return { ok: false };
  }
  try {
    const raw = JSON.parse(text) as { hosts?: unknown };
    const hosts = emptyRecord<HostPinBindings>();
    if (raw && typeof raw === "object" && raw.hosts && typeof raw.hosts === "object") {
      for (const [host, map] of Object.entries(raw.hosts)) {
        const hostKey = normalizeHost(host);
        if (!hostKey || !map || typeof map !== "object") continue;
        const bindings = emptyRecord<number>();
        for (const [login, id] of Object.entries(map)) {
          if (isPositiveSafeInt(id)) bindings[login.toLowerCase()] = id;
        }
        hosts[hostKey] = bindings;
      }
    }
    // Legacy hostless `{ bindings: ... }` entries are intentionally ignored so pins re-resolve per host.
    return { ok: true, store: { hosts } };
  } catch {
    return { ok: true, store: { hosts: emptyRecord() } };
  }
}

function readPinnedId(path: string, hostKey: string, loginKey: string): number | undefined {
  const loaded = readSoloOwnerPins(path);
  if (!loaded.ok) return undefined;
  if (!Object.hasOwn(loaded.store.hosts, hostKey)) return undefined;
  const bindings = loaded.store.hosts[hostKey];
  if (!bindings || !Object.hasOwn(bindings, loginKey)) return undefined;
  const pinned = bindings[loginKey];
  return isPositiveSafeInt(pinned) ? pinned : undefined;
}

function writeSoloOwnerPin(
  stateDir: string,
  hostKey: string,
  loginKey: string,
  id: number,
): boolean {
  const path = join(stateDir, SOLO_OWNER_PIN_FILE);
  const loaded = readSoloOwnerPins(path);
  if (!loaded.ok) return false;
  const hosts = loaded.store.hosts;
  const hostBindings = Object.hasOwn(hosts, hostKey) ? hosts[hostKey] : emptyRecord<number>();
  if (!hostBindings) return false;
  hostBindings[loginKey] = id;
  hosts[hostKey] = hostBindings;
  const payload = `${JSON.stringify({ version: 2, hosts }, null, 2)}\n`;
  const tmpPath = join(
    stateDir,
    `${SOLO_OWNER_PIN_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let fd: number | undefined;
  try {
    mkdirSync(stateDir, { recursive: true });
    fd = openSync(tmpPath, "wx", 0o600);
    writeFileSync(fd, payload, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, path);
    return true;
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      unlinkSync(tmpPath);
    } catch {}
    return false;
  }
}

/**
 * Resolves and durably pins the solo owner's numeric GitHub user ID in `stateDir` scoped to `host` so:
 * - explicit `--owner-github-id` binds without network calls once persisted,
 * - restarts reuse the host-scoped pin and cannot be hijacked by a recycled login or another host, and
 * - transient GitHub or persistence failures keep reviews pending until resolution and persistence succeed.
 */
export function createSoloOwnerResolver(options: {
  owner: Principal;
  host: string;
  ownerGithubId?: number;
  stateDir: string;
  get?: (
    path: string,
    etag?: string | null,
    allow?: readonly number[],
  ) => Promise<Response> | undefined;
  warn?: (message: string) => void;
}) {
  const hostKey = normalizeHost(options.host);
  const loginKey = options.owner.id.toLowerCase();
  const identities: Record<string, Principal> = { [loginKey]: options.owner };
  let resolved = false;
  let pendingId: number | undefined = options.ownerGithubId;
  let inFlight: Promise<boolean> | undefined;
  let warnedTransient = false;

  const identityKey = (id: number) => `github:${hostKey}:${id}`;

  const warnOnce = (detail: string) => {
    if (warnedTransient) return;
    warnedTransient = true;
    options.warn?.(
      `Could not resolve or persist solo owner GitHub user ID for ${options.owner.id} on ${hostKey}; keeping GitHub reviews pending until it succeeds (${detail}). Pass --owner-github-id <id> to bind it explicitly.`,
    );
  };

  const persistAndBind = (id: number): boolean => {
    if (!writeSoloOwnerPin(options.stateDir, hostKey, loginKey, id)) {
      warnOnce("failed to persist solo-owner-github.json");
      return false;
    }
    identities[identityKey(id)] = options.owner;
    pendingId = undefined;
    resolved = true;
    return true;
  };

  if (options.ownerGithubId !== undefined) {
    persistAndBind(options.ownerGithubId);
  } else {
    const pinned = readPinnedId(join(options.stateDir, SOLO_OWNER_PIN_FILE), hostKey, loginKey);
    if (pinned !== undefined) {
      identities[identityKey(pinned)] = options.owner;
      resolved = true;
    }
  }

  async function ensure(): Promise<boolean> {
    if (resolved) return true;
    if (pendingId !== undefined) return persistAndBind(pendingId);
    if (!options.get) {
      resolved = true;
      return true;
    }
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const res = await options.get?.(
          `users/${encodeURIComponent(options.owner.id)}`,
          null,
          [404],
        );
        if (!res) return false;
        if (res.status === 404) {
          resolved = true;
          return true;
        }
        if (!res.ok) {
          warnOnce(`GitHub HTTP ${res.status}`);
          return false;
        }
        const profile = (await res.json()) as { id?: unknown; login?: unknown };
        if (
          isPositiveSafeInt(profile.id) &&
          typeof profile.login === "string" &&
          profile.login.toLowerCase() === loginKey
        ) {
          pendingId = profile.id;
          return persistAndBind(profile.id);
        }
        resolved = true;
        return true;
      } catch (error) {
        warnOnce(error instanceof Error ? error.message : String(error));
        return false;
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  }

  return { identities, ensure };
}
/** Only decisions accepted by the workflow may fill seats. A new review must go through act. */
export function mergeReviewCheck(
  options: Pick<ReviewBridgeOptions, "host" | "identities" | "ensureIdentities" | "directory"> & {
    view: ReviewBridgeOptions["runs"]["view"];
    github: Pick<GitHubClient, "pages">;
  },
): NonNullable<EffectorsOptions["verifyMergeApproval"]> {
  return async (request, number, signal) => {
    const view = await options.view(request.runId);
    const approval = request.approval && view?.approvals[request.approval.approvalId];
    const change = request.change;
    if (!view || approval?.status !== "satisfied" || !change)
      return {
        ok: false,
        retryable: false,
        error: { code: "stale_approval", message: "The merge approval is no longer satisfied." },
      };
    if (!approval.decisions.some((d) => d.channel === "github_review" && d.decision === "approve"))
      return;
    if (latestPull(view)?.number !== number)
      return {
        ok: false,
        retryable: false,
        error: {
          code: "stale_approval",
          message: "The merge targets a different pull request from the review.",
        },
      };

    const directory = await options.directory?.();
    if (!directory && options.ensureIdentities && !(await options.ensureIdentities()))
      return {
        ok: false,
        retryable: true,
        error: {
          code: "review_read_failed",
          message: "Could not resolve the solo owner's GitHub user ID before verifying reviews.",
        },
      };
    // Read every page without the poller's cache, including on retries after a CI wait.
    const reviews = await options.github.pages(
      `repos/${change.git.repo}/pulls/${number}/reviews?per_page=100`,
      parseReviews,
      { signal },
    );
    if (!reviews.ok)
      return {
        ok: false,
        retryable: true,
        error: {
          code: "review_read_failed",
          message: "Could not verify GitHub reviews before merging.",
        },
      };
    const live = currentPositions(reviews.value).flatMap((review) => {
      const mapped = decisionFromGitHubReview(review, {
        approvalId: approval.approvalId,
        bindsTo: approval.bindsTo,
        change: change.git,
        ...(options.host && { host: options.host }),
        ...(directory && { directory }),
        ...(options.identities && { identities: options.identities }),
        receivedAt: Date.now(),
      });
      return mapped.kind === "decision" && mapped.decision.decision === "approve"
        ? [{ id: review.id, actor: mapped.decision.actor }]
        : [];
    });
    // As in the poller, an older vote without a review ID cannot be distinguished from
    // a dismissal on this head. Let the bridge record any replacement in a fresh round.
    const dismissedOnHead = reviews.value.some(
      (r) =>
        r.state.toUpperCase() === "DISMISSED" &&
        r.commit_id?.toLowerCase() === change.git.headSha.toLowerCase(),
    );
    const contributors = view.contributors ?? [];
    const decisions = approval.decisions.filter(
      (vote) =>
        vote.channel !== "github_review" ||
        ((vote.githubLogin === undefined ||
          !contributors.some((c) =>
            directory
              ? directory.samePerson(c, { kind: "user", id: vote.githubLogin as string })
              : c.id.toLowerCase() === vote.githubLogin?.toLowerCase(),
          )) &&
          live.some(
            ({ id, actor }) =>
              (vote.githubReviewId === undefined ? !dismissedOnHead : vote.githubReviewId === id) &&
              samePrincipal(actor, vote.actor),
          )),
    );
    if (
      !quorumMet(
        {
          ...approval,
          opened: {
            quorum: approval.quorum.map((q) => ({ ...q, eligible: q.eligible ?? [] })),
            excluded: [...approval.excluded, ...(view.contributors ?? [])],
            timers: [],
          },
          decisions: decisions.map((d) => ({ ...d, at: Date.parse(d.at) })),
        },
        directory,
      )
    )
      return {
        ok: false,
        retryable: false,
        error: {
          code: "review_quorum_lost",
          message: "Current GitHub reviews no longer satisfy the approval on this head.",
        },
      };
  };
}

export function createReviewBridge(options: ReviewBridgeOptions) {
  const now = options.now ?? Date.now;
  /** Reviews decided or ignored, by act key. */
  const done = new Set<string>();
  /** Each page of a review list as last read: its ETag, its reviews and the next page's link. */
  const cache = new Map<
    string,
    { etag: string | null; reviews: GitHubReview[]; next: string | undefined }
  >();

  async function page(path: string) {
    const cached = cache.get(path);
    const response = await options.get(path, cached?.etag);
    if (response.status === 304 && cached) return cached;
    const entry = {
      etag: response.headers.get("etag"),
      reviews: parseReviews(await response.json()),
      next: nextLink(response),
    };
    cache.set(path, entry);
    return entry;
  }

  /** Every review on the pull request: each page validated on its own, through the last. */
  async function reviewsOf(slug: string, number: number): Promise<GitHubReview[]> {
    const reviews: GitHubReview[] = [];
    let next: string | undefined = `repos/${slug}/pulls/${number}/reviews?per_page=100`;
    const seen = new Set<string>();
    while (next) {
      if (seen.has(next)) throw Error("Repeated GitHub review page");
      seen.add(next);
      const read = await page(next);
      reviews.push(...read.reviews);
      next = read.next;
    }
    return reviews;
  }

  async function inlineRemarks(
    slug: string,
    pull: number,
    review: GitHubReview,
  ): Promise<PlanComment[]> {
    const remarks: PlanComment[] = [];
    let next: string | undefined =
      `repos/${slug}/pulls/${pull}/reviews/${review.id}/comments?per_page=100`;
    const seen = new Set<string>();
    while (next) {
      if (seen.has(next)) throw Error("Repeated GitHub review comment page");
      seen.add(next);
      const response = await options.get(next);
      const page: unknown = await response.json();
      if (!Array.isArray(page)) throw Error("Invalid review comment list");
      for (const item of page) {
        if (
          !isObject(item) ||
          !isObject(item.user) ||
          item.user.type === "Bot" ||
          typeof item.user.login !== "string" ||
          item.user.login.toLowerCase() !== review.user?.login.toLowerCase() ||
          (item.commit_id !== review.commit_id && item.original_commit_id !== review.commit_id) ||
          typeof item.body !== "string" ||
          !item.body.trim() ||
          typeof item.path !== "string"
        )
          continue;
        const at = item.line ?? item.original_line;
        const line = typeof at === "number" && Number.isSafeInteger(at) && at > 0 ? at : undefined;
        // The v1beta1 comment has line and quote. Preserve long paths verbatim in the text.
        const quote = `File: ${item.path}`;
        remarks.push(
          quote.length <= 500
            ? { text: item.body, quote, ...(line === undefined ? {} : { line }) }
            : { text: `${item.path}${line === undefined ? "" : `:${line}`} — ${item.body}` },
        );
      }
      next = nextLink(response);
    }
    return remarks;
  }

  async function pollRun(runId: string): Promise<number> {
    const view = await options.runs.view(runId);
    if (view?.current.kind !== "approval" || view.current.approvalId === undefined) return 0;
    const approval = view.approvals[view.current.approvalId];
    if (!approval || !["open", "changes_requested"].includes(approval.status)) return 0;
    const bound = approval.bindsTo.find((b) => view.artifacts[b.name]?.type === "git/change");
    const change = bound ? gitChangeOf(view, bound.hash) : undefined;
    const pull = pullRequestOf(view);
    if (!change || !pull) return 0;
    if (options.ensureIdentities && !(await options.ensureIdentities())) return 0;
    const slug = change.git.repo;
    const reviews = await reviewsOf(slug, pull.number);
    // Invalidate before delivering any new vote. Older records lack the GitHub ID, so
    // conservatively refresh their round once when we see a dismissal on this head.
    if (approval.status === "open") {
      const votes = approval.decisions.filter(
        (d) => d.channel === "github_review" && d.decision === "approve",
      );
      const dismissed = reviews.find(
        (r) =>
          r.state.toUpperCase() === "DISMISSED" &&
          votes.some(
            (d) =>
              d.githubReviewId === r.id ||
              (d.githubReviewId === undefined && r.commit_id === change.git.headSha),
          ),
      );
      if (dismissed) {
        await options.coordinator.dismissReview(runId, approval.approvalId, dismissed.id);
        return 0;
      }
    }
    const previousVotes = dismissedPredecessor(view, view.current.stage)?.decisions.filter(
      (d) => d.channel === "github_review" && d.decision === "approve",
    );
    const positions = currentPositions(reviews);
    const requests = positions.filter((r) => r.state.toUpperCase() === "CHANGES_REQUESTED");
    const requestIds = new Set(requests.map((r) => r.id));
    // A later vote replaces this reviewer's position, but its earlier remarks still need answers.
    const comments = reviews.filter((r) => {
      const state = r.state.toUpperCase();
      return state === "COMMENTED" || (state === "CHANGES_REQUESTED" && !requestIds.has(r.id));
    });
    const approvingReviews = reviews.filter((r) => r.state.toUpperCase() === "APPROVED");
    const approvals = positions.filter((r) => r.state.toUpperCase() === "APPROVED");
    let decided = 0;
    let needsRetry = approval.status === "changes_requested" || !!approval.guidance?.length;
    // Read inline remarks on approving reviews before any vote can close the quorum.
    // On an unchanged head the vote can still be taken after the agent answers.
    const contributions = [
      ...requests.map((review) => ({ review, kind: "changes" as const })),
      ...comments.map((review) => ({ review, kind: "guidance" as const })),
      ...approvingReviews.map((review) => ({ review, kind: "inline" as const })),
      ...approvals.map((review) => ({ review, kind: "vote" as const })),
    ];
    for (const { review, kind } of contributions) {
      // Only a dismissal reopens the same round for still-valid votes. Other approval
      // stages and implementation retries must not consume the same review twice.
      const suffix =
        kind === "inline"
          ? ":remarks"
          : kind === "vote" &&
              previousVotes?.some(
                (d) => d.githubReviewId === undefined || d.githubReviewId === review.id,
              )
            ? `:${approval.approvalId}`
            : "";
      const key = `github-review:${slug}#${pull.number}:${review.id}${suffix}`;
      if (done.has(key)) continue;
      if (kind === "vote" && needsRetry) break;
      const guidance = kind === "guidance" || kind === "inline";
      // Validate a comment-only review's author and exact head through the same mapping.
      const directory = await options.directory?.();
      const mapped = decisionFromGitHubReview(
        guidance ? { ...review, state: "CHANGES_REQUESTED" } : review,
        {
          approvalId: approval.approvalId,
          bindsTo: approval.bindsTo,
          change: { headSha: change.git.headSha },
          ...(options.host ? { host: options.host } : {}),
          ...(options.identities ? { identities: options.identities } : {}),
          ...(directory && { directory }),
          receivedAt: now(),
        },
      );
      if (mapped.kind === "ignored") {
        // A push can reach the forge before its approval is opened. Re-evaluate stale heads.
        if (mapped.reason !== "stale_commit") done.add(key);
        continue;
      }
      const d = mapped.decision;
      if (d.decision !== "approve" && d.decision !== "request_changes") continue;
      const collect = kind !== "vote";
      const inline = collect ? await inlineRemarks(slug, pull.number, review) : [];
      if (kind === "inline" && !inline.length) {
        done.add(key);
        continue;
      }
      let action: RunActionRequest;
      if (guidance) {
        const message = feedbackText(review.body ?? undefined, inline, "github_review");
        if (!message) {
          done.add(key);
          continue;
        }
        action = { kind: "guide", message };
      } else {
        // Keep remarks beyond the catalog's structured-comment limits in the unbounded body.
        const structured: PlanComment[] = [];
        const overflow: PlanComment[] = [];
        for (const c of inline)
          (structured.length < 200 && c.text.length <= 4000 ? structured : overflow).push(c);
        const comment = feedbackText(d.comment, overflow, "github_review");
        action = {
          kind: "decide",
          approvalId: d.approvalId,
          decision: d.decision,
          bindsTo: d.bindsTo,
          ...(comment ? { comment } : {}),
          ...(structured.length ? { comments: structured } : {}),
        };
      }
      const via: ReviewDelivery = {
        channel: "github_review",
        ...(d.authenticatedBy && { authenticatedBy: d.authenticatedBy }),
        ...(collect ? { reviewApprovalId: approval.approvalId } : { githubReviewId: review.id }),
      };
      const result = await options.coordinator.act(runId, action, d.actor, key, via);
      if (result.ok) {
        done.add(key);
        decided++;
        if (!collect) break;
        needsRetry = true;
      } else {
        if (result.error.code === "act_failed") return decided;
        done.add(key);
        options.onWarning(
          `GitHub review ${review.id} by ${review.user?.login ?? "?"} on ${slug}#${pull.number} was not counted: ${result.error.message}`,
        );
      }
    }
    if (needsRetry) await options.coordinator.finishReviews(runId, approval.approvalId);
    return decided;
  }

  return {
    pollRun,
    /** One pass over the active runs. Returns how many decisions were recorded. */
    async poll(): Promise<number> {
      let decided = 0;
      for (const runId of await options.runs.active()) {
        try {
          decided += await pollRun(runId);
        } catch (error) {
          options.onWarning(
            `Could not read GitHub reviews for run ${runId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return decided;
    },
  };
}

// ─── After the merge: the forge observer ──────────────────────────────────────────────────────

export type ForgeObserverOptions = {
  get: ReturnType<typeof intakeReader>["get"];
  /** The persisted merge receipt distinguishes a legacy auto-merge from a merge-queue entry. */
  runs?: ReviewBridgeOptions["runs"];
  /** Check runs the factory publishes itself, never counted as CI. Default: "Factory gates". */
  ownChecks?: readonly string[];
  /**
   * A live gate that names no checks passes when none ran on the merge commit, once this long
   * has passed since the merge (CI may not have started yet). Default 2 minutes.
   */
  graceMs?: number;
  /** Pages read per list (check runs, events, commits). Default 10 of 100. */
  maxPages?: number;
  /**
   * Optional non-git live verifiers keyed by gate name or spec kind (e.g. `slo_recovered`,
   * P4-R2C H2). Invoked before GitHub check-run lookup when the gate spec is not a forge check.
   */
  liveVerifiers?: Readonly<
    Record<
      string,
      (
        request: Parameters<ForgeObserver["liveCheck"]>[0],
        signal: AbortSignal,
      ) => Promise<Result<LiveCheckResult>>
    >
  >;
  now?: () => number;
};

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const sha = (v: unknown) => (typeof v === "string" && SHA.test(v) ? v : undefined);
const failure = (message: string): Result<never> => ({
  ok: false,
  error: { code: "forge_read_failed", message },
});
const why = (error: unknown) => (error instanceof Error ? error.message : String(error));

function principal(user: unknown): Principal | undefined {
  if (!isObject(user) || typeof user.login !== "string" || user.login === "") return undefined;
  return { kind: user.type === "Bot" ? "bot" : "user", id: user.login };
}

/** One check's state, from a check run or a commit status. */
type CheckState = "pass" | "fail" | "pending";
const PASSING = new Set(["success", "neutral", "skipped"]);

/**
 * A `ForgeObserver` over GitHub's REST API:
 *
 * - **Pull requests** (`pulls/<n>`): merged (with the merge commit and the head it merged), closed,
 *   or open. An open one is in the merge queue when its latest `added_to_merge_queue` /
 *   `removed_from_merge_queue` issue event is the first. Older Factory versions requested
 *   auto-merge instead and recorded no queue entry ID. An explicit null auto_merge means that
 *   legacy wait has been cancelled.
 * - **Live gates** on the merge commit: its check runs and commit statuses, the factory's own
 *   check left out. `builtin.required_checks` with `checks:` (or `external_check`'s `name`) needs
 *   each named one present and passing; without names, every check that ran must pass, and a
 *   commit with none passes after `graceMs`. A failing conclusion fails; an unfinished one is
 *   pending.
 * - **Reverts**: commits on the base branch in the watch's window whose message says
 *   `This reverts commit <merge or head>`, `Reverts <owner/name>#<n>` or `Reverts #<n>` (GitHub's
 *   revert), or that come from a `revert-<n>-` branch.
 */
export function createForgeObserver(options: ForgeObserverOptions): ForgeObserver {
  const now = options.now ?? Date.now;
  const own = new Set(options.ownChecks ?? ["Factory gates"]);
  const grace = options.graceMs ?? 120_000;
  const maxPages = options.maxPages ?? 10;

  async function json(path: string, allow: readonly number[] = []) {
    const response = await options.get(path, null, allow);
    return { response, body: response.ok ? ((await response.json()) as unknown) : undefined };
  }
  /** Every item of a paged list, up to `maxPages`. */
  async function pages(
    path: string,
    items: (body: unknown) => unknown[],
    allow: readonly number[] = [],
  ): Promise<unknown[]> {
    const out: unknown[] = [];
    let next: string | undefined = path;
    for (let n = 0; next && n < maxPages; n++) {
      const { response, body } = await json(next, n === 0 ? allow : []);
      if (!response.ok && n === 0 && allow.includes(response.status)) return [];
      out.push(...items(body));
      next = nextLink(response);
    }
    if (next) throw Error("Incomplete GitHub pagination");
    return out;
  }

  async function mergeWait({ repo, number, headSha }: PullRequestQuery) {
    const { runs } = options;
    if (!runs || !headSha) return undefined;
    for (const runId of await runs.active()) {
      const run = await runs.view(runId);
      const current = run?.current;
      if (!run || current?.kind !== "effect" || !current.queued || !current.key) continue;
      if ((current.queued.number ?? latestPull(run)?.number) !== number) continue;
      const merge = run.effects[current.key];
      if (merge?.effect !== "github.merge_pull_request" || merge.result?.status !== "queued")
        continue;
      const change = gitChangeOf(run, merge.artifactHash);
      if (change?.git.repo.toLowerCase() === repo.toLowerCase() && change.git.headSha === headSha)
        return merge.result.queueEntryId === undefined ? "auto_merge" : "merge_queue";
    }
    return undefined;
  }

  async function queued(query: PullRequestQuery, autoMerge: unknown): Promise<boolean | undefined> {
    const { repo, number } = query;
    const events = await pages(`repos/${repo}/issues/${number}/events?per_page=100`, (b) =>
      Array.isArray(b) ? b : [],
    );
    const last = events
      .filter(
        (e) =>
          isObject(e) &&
          (e.event === "added_to_merge_queue" || e.event === "removed_from_merge_queue"),
      )
      .at(-1) as Json | undefined;
    if (last?.event === "added_to_merge_queue") return true;
    if (last?.event === "removed_from_merge_queue") return false;
    const wait = await mergeWait(query);
    // Missing queue events leave membership unknown while GitHub's timeline catches up.
    if (wait === "merge_queue") return undefined;
    if (isObject(autoMerge)) return true;
    if (autoMerge === null && wait === "auto_merge") return false;
    return undefined;
  }

  async function checks(repo: string, commit: string): Promise<Map<string, CheckState>> {
    const found = new Map<string, CheckState>();
    // A successful check run cannot mask a pending or failed commit status of the same name.
    function observe(name: string, state: CheckState) {
      const before = found.get(name);
      if (before !== "fail" && !(before === "pending" && state === "pass")) found.set(name, state);
    }
    const readAll = async (endpoint: string, field: string, allow: readonly number[] = []) => {
      let expected: number | undefined;
      const rows = await pages(
        `repos/${repo}/commits/${commit}/${endpoint}`,
        (b) => {
          if (!isObject(b) || !Array.isArray(b[field])) throw Error("Invalid GitHub check list");
          if (typeof b.total_count === "number") expected = b.total_count;
          return b[field];
        },
        allow,
      );
      if (expected !== undefined && expected !== rows.length)
        throw Error("Incomplete GitHub check list");
      return rows;
    };
    const runs = await readAll("check-runs?per_page=100", "check_runs");
    for (const run of runs) {
      if (!isObject(run) || typeof run.name !== "string") throw Error("Invalid GitHub check run");
      if (own.has(run.name)) continue;
      const state: CheckState =
        run.status !== "completed"
          ? "pending"
          : PASSING.has(String(run.conclusion))
            ? "pass"
            : "fail";
      observe(run.name, state);
    }
    const statuses = await readAll("status", "statuses", [404]);
    for (const status of statuses) {
      if (!isObject(status) || typeof status.context !== "string")
        throw Error("Invalid GitHub commit status");
      if (own.has(status.context)) continue;
      observe(
        status.context,
        status.state === "success" ? "pass" : status.state === "pending" ? "pending" : "fail",
      );
    }
    return found;
  }

  return {
    async pullRequest(query) {
      const { repo, number } = query;
      try {
        const { body } = await json(`repos/${repo}/pulls/${number}`);
        if (!isObject(body) || body.number !== number) return failure("unexpected pull request");
        const head = isObject(body.head) ? sha(body.head.sha) : undefined;
        if (!head) return failure("the pull request has no head commit");
        const url = text(body.html_url);
        const base = { headSha: head, ...(url ? { url } : {}) };
        let state: PullState;
        if (body.merged === true) {
          const mergeSha = sha(body.merge_commit_sha);
          const by = principal(body.merged_by);
          state = {
            state: "merged",
            ...base,
            ...(mergeSha ? { mergeSha } : {}),
            ...(by ? { by } : {}),
          };
        } else if (body.state === "closed") state = { state: "closed", ...base };
        else {
          const inQueue = await queued(query, body.auto_merge);
          state = { state: "open", ...base, ...(inQueue === undefined ? {} : { queued: inQueue }) };
        }
        return { ok: true, value: state };
      } catch (error) {
        return failure(`could not read ${repo}#${number}: ${why(error)}`);
      }
    },

    async liveCheck(request, signal) {
      const short = request.sha.slice(0, 7);
      const spec = request.spec as { kind: string; checks?: string[]; name?: string };
      const custom = options.liveVerifiers?.[request.gate] ?? options.liveVerifiers?.[spec.kind];
      if (custom) return custom(request, signal);
      const named =
        spec.kind === "external_check"
          ? [spec.name ?? request.gate]
          : spec.kind === "builtin.required_checks"
            ? spec.checks
            : undefined;
      if (spec.kind !== "external_check" && spec.kind !== "builtin.required_checks")
        return {
          ok: true,
          value: { result: "error", summary: `${spec.kind} gates can't be watched after a merge.` },
        };
      let found: Map<string, CheckState>;
      try {
        found = await checks(request.repo, request.sha);
      } catch (error) {
        return failure(`could not read the checks on ${short}: ${why(error)}`);
      }
      const done = (result: LiveCheckResult): Result<LiveCheckResult> => ({
        ok: true,
        value: result,
      });
      const failed = (names: string[]) =>
        done({ result: "fail", summary: `${names.join(", ")} failed on ${short}.` });
      if (named && named.length > 0) {
        const states = named.map((n) => [n, found.get(n)] as const);
        const bad = states.filter(([, s]) => s === "fail").map(([n]) => n);
        if (bad.length > 0) return failed(bad);
        const waiting = states.filter(([, s]) => s !== "pass").map(([n]) => n);
        if (waiting.length > 0)
          return done({ result: "pending", summary: `Waiting for ${waiting.join(", ")}.` });
        return done({ result: "pass", summary: `${named.join(", ")} passed on ${short}.` });
      }
      const all = [...found];
      const bad = all.filter(([, s]) => s === "fail").map(([n]) => n);
      if (bad.length > 0) return failed(bad);
      if (all.some(([, s]) => s === "pending")) return done({ result: "pending" });
      if (all.length > 0)
        return done({
          result: "pass",
          summary: `${all.length} ${all.length === 1 ? "check" : "checks"} passed on ${short}.`,
        });
      if (now() - request.since < grace) return done({ result: "pending" });
      return done({
        result: "pass",
        summary: `No checks ran on ${short}, and the gate names none to wait for.`,
      });
    },

    async findRevert(search) {
      const branch = search.baseRef.replace(/^refs\/heads\//, "");
      const params = new URLSearchParams({
        sha: branch,
        since: new Date(search.since).toISOString(),
        until: new Date(search.until).toISOString(),
        per_page: "100",
      });
      let commits: unknown[];
      try {
        commits = await pages(`repos/${search.repo}/commits?${params}`, (b) =>
          Array.isArray(b) ? b : [],
        );
      } catch (error) {
        return failure(`could not read ${search.repo}'s ${branch} history: ${why(error)}`);
      }
      const named = [search.mergeSha, search.headSha].filter((s): s is string => !!s);
      const pr = search.pullRequest;
      const escaped = search.repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const reverts = (message: string) =>
        named.some((s) => message.includes(`This reverts commit ${s}`)) ||
        (pr !== undefined &&
          (new RegExp(`\\bReverts (?:${escaped})?#${pr}\\b`, "i").test(message) ||
            new RegExp(`\\brevert-${pr}-`).test(message)));
      // Oldest first: GitHub lists newest first.
      for (const c of [...commits].reverse()) {
        if (!isObject(c) || !isObject(c.commit)) continue;
        const id = sha(c.sha);
        const message = text(c.commit.message);
        if (!id || !message || named.includes(id) || !reverts(message)) continue;
        const url = text(c.html_url);
        const by = principal(c.author);
        const found: RevertFound = { sha: id, ...(url ? { url } : {}), ...(by ? { by } : {}) };
        return { ok: true, value: found };
      }
      return { ok: true, value: null };
    },
  };
}
