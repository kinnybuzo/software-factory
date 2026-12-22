/**
 * What the engine reads back from the forge after it acts (P1-33): a merge it queued, until the
 * queue merges or drops it; the checks on the merge commit while `verify_live` watches them; its
 * own revert pull request, until someone merges or closes it; and, when the 14-day revert watch
 * ends, the base branch's history. The scheduler asks; the decider only sees what was reported,
 * so a run replays without the forge.
 *
 * `factory up` implements it over GitHub (packages/cli/src/up-reviews.ts, with the intake's
 * reader). `scriptedObserver` follows a script, for `simulate` and tests.
 *
 * Errors are values. A failed read is retried at the next observation; only a result is
 * recorded.
 */
import type { GateSpec, Principal, StageInstance } from "@agentrail/contracts";
import { sha256Hex } from "./canonical.ts";
import type { Result } from "./contract.ts";

/** A pull request as the forge has it now. */
export type PullState = {
  state: "open" | "merged" | "closed";
  /** For an open pull request: whether it is in the merge queue. Undefined when unknown. */
  queued?: boolean;
  /** The head commit (for a merged one, the head it merged at). */
  headSha: string;
  /** For a merged one: the commit it landed as on the base branch. */
  mergeSha?: string;
  url?: string;
  /** Who merged or closed it, when the forge says. */
  by?: Principal;
};

export type PullRequestQuery = {
  /** "owner/name". */
  repo: string;
  number: number;
  /** The head the factory approved. The engine compares it itself; a scripted observer uses it. */
  headSha?: string;
};

/** One live gate of a `verify_live` stage, on the commit that landed. */
export type LiveCheckRequest = {
  artifactHash?: string;
  effect?: string;
  runId: string;
  stage: StageInstance;
  gate: string;
  spec: GateSpec;
  repo: string;
  baseRef: string;
  /** The merge commit for Git checks, or the applied artifact digest for an effect check. */
  sha: string;
  /** When the window opened and when it closes (ms since the epoch). */
  since: number;
  until: number;
};

/**
 * `pending` until the gate knows; the engine records the first final result. At the window's end
 * a gate still pending is recorded as a `fail` (a check that never arrives fails).
 */
export type LiveCheckResult =
  | { result: "pending"; summary?: string }
  | { result: "pass" | "fail" | "error"; summary: string };

/** What the revert watch looks for: a commit on the base, in its window, that reverts the change. */
export type RevertSearch = {
  repo: string;
  baseRef: string;
  /** The merge commit, and the change's own head: a revert names one of them. */
  mergeSha: string;
  headSha?: string;
  /** The pull request that merged it, which GitHub's revert names (`Reverts owner/name#12`). */
  pullRequest?: number;
  since: number;
  until: number;
};

export type RevertFound = { sha: string; url?: string; by?: Principal };

export interface ForgeObserver {
  /**
   * The forge it reads (default `github`). The scheduler gives it only changes that went to that
   * forge (#94): a merge or a landing on another forge is treated as having no observer.
   */
  readonly forge?: string;
  pullRequest(query: PullRequestQuery, signal: AbortSignal): Promise<Result<PullState>>;
  liveCheck(request: LiveCheckRequest, signal: AbortSignal): Promise<Result<LiveCheckResult>>;
  /** The first commit that reverts the change, or null when there is none. */
  findRevert(search: RevertSearch, signal: AbortSignal): Promise<Result<RevertFound | null>>;
}

/** One observation of a pull request, as a script names it. */
export type PullScript =
  /** Still in the merge queue. */
  | "queued"
  /** Merged at the head the factory approved. */
  | "merged"
  /** Merged at another head (someone pushed after the approval). */
  | "merged_elsewhere"
  /** Taken out of the merge queue without merging (a failing merge-group check, a conflict). */
  | "dropped"
  | "closed"
  /** Open, and not in a merge queue (a revert pull request waiting for review). */
  | "open"
  /** The read failed. */
  | "error";

export type ObserverScript = {
  /** Per pull request number, one entry per observation; the last one repeats. Default: merged. */
  pulls?: Record<number, PullScript[]>;
  /** Per gate, one entry per observation; the last one repeats. Default: pass. */
  live?: Record<string, (LiveCheckResult["result"] | "unreadable")[]>;
  /** What the revert watch finds, one entry per search; the last one repeats. Default: nothing. */
  reverts?: (RevertFound | null | "error")[];
};

export type ScriptedObserver = ForgeObserver & {
  /** Every call, in order, with what it asked. */
  calls: { kind: "pull" | "live" | "revert"; subject: string; request: unknown }[];
};

const fake = (seed: string) => sha256Hex(seed).slice(0, 40);

/** A `ForgeObserver` that follows a script instead of reading a forge. */
export function scriptedObserver(script: ObserverScript = {}): ScriptedObserver {
  const counts = new Map<string, number>();
  const calls: ScriptedObserver["calls"] = [];
  function next<T>(key: string, list: readonly T[] | undefined, fallback: T): T {
    const n = counts.get(key) ?? 0;
    counts.set(key, n + 1);
    if (!list || list.length === 0) return fallback;
    return list[Math.min(n, list.length - 1)] as T;
  }
  const unreadable = { ok: false as const, error: { code: "forge_unavailable", message: "502" } };
  return {
    calls,
    async pullRequest(query) {
      calls.push({ kind: "pull", subject: `${query.repo}#${query.number}`, request: query });
      const step = next(`pull:${query.number}`, script.pulls?.[query.number], "merged");
      if (step === "error") return unreadable;
      const headSha = query.headSha ?? fake(`head:${query.number}`);
      const url = `https://github.example/${query.repo}/pull/${query.number}`;
      const by: Principal = { kind: "user", id: "merger" };
      const state: PullState =
        step === "merged"
          ? { state: "merged", headSha, mergeSha: fake(`merge:${query.number}`), url, by }
          : step === "merged_elsewhere"
            ? {
                state: "merged",
                headSha: fake(`moved:${query.number}`),
                mergeSha: fake(`merge:${query.number}`),
                url,
                by,
              }
            : step === "closed"
              ? { state: "closed", headSha, url, by }
              : { state: "open", queued: step === "queued", headSha, url };
      return { ok: true, value: state };
    },
    async liveCheck(request) {
      calls.push({ kind: "live", subject: `${request.gate}@${request.sha.slice(0, 7)}`, request });
      const step = next(`live:${request.gate}`, script.live?.[request.gate], "pass");
      if (step === "unreadable") return unreadable;
      if (step === "pending") return { ok: true, value: { result: "pending" } };
      const summary =
        step === "pass"
          ? `Checks passed on ${request.sha.slice(0, 7)}.`
          : step === "fail"
            ? `ci failed on ${request.sha.slice(0, 7)}.`
            : `Could not read the checks on ${request.sha.slice(0, 7)}.`;
      return { ok: true, value: { result: step, summary } };
    },
    async findRevert(search) {
      calls.push({ kind: "revert", subject: search.mergeSha.slice(0, 7), request: search });
      const step = next("revert", script.reverts, null);
      if (step === "error") return unreadable;
      return { ok: true, value: step };
    },
  };
}
