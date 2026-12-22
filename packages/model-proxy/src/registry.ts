import {
  estimateReserveUsd,
  type ModelPrice,
  normalizePriceTable,
  type PriceInput,
  type PriceTable,
  priceFor,
  usageCostUsd,
} from "./prices.ts";
import type { Provider, RunGrant, RunUsageSummary, Usage } from "./types.ts";
import { totalTokens } from "./usage.ts";

export { priceFor } from "./prices.ts";

export const DEFAULT_RUN_MAX_TOKENS = 50_000_000;

/** At issuance the token cap can be omitted. Stored accounts always have an explicit cap. */
export type RunGrantInput = Omit<RunGrant, "budget"> & { budget: Partial<RunGrant["budget"]> };

export interface Reservation {
  runId: string;
  stageLeaseId?: string;
  /** `estInputTokens + maxOutputTokens`: the worst case set aside for the request. */
  tokens: number;
  usd: number;
  /** The input estimated from the request's size. */
  estInputTokens: number;
  /** The most output the request allows. */
  maxOutputTokens: number;
}

export type ReserveResult =
  | { ok: true; reservation: Reservation }
  | {
      ok: false;
      /**
       * `budget`: the run is alive but may not spend this. `unavailable`: for now it may not
       * spend at all, and asking again later may succeed: the reservation couldn't be recorded
       * where the run's spend is kept (`onAccount`), so nothing was set aside, or the run is held
       * (`holdRun`); `reason` says which. The rest: the run may not spend at all.
       */
      code: "unknown_run" | "revoked" | "expired" | "budget" | "unavailable";
      reason: string;
    };

type StageSpend = { tokens: number; reservedTokens: number };

interface RunState {
  stageSpend: Map<string, StageSpend>;
  grant: RunGrant;
  requests: number;
  tokens: number;
  usd: number;
  refusals: number;
  reservedTokens: number;
  reservedUsd: number;
  revoked: boolean;
  /** Its tokens are per lease (`issueLease`), not the run's one token (`issue`). */
  leases: boolean;
  /** Why its spending is held (`holdRun`), until `releaseRun`. */
  held?: string;
}

/** One lease's token (ADR-0018): it lapses with the lease, and its spend counts for the run. */
interface LeaseState {
  stageMaxTokens?: number;
  id: string;
  leaseId: string;
  runId: string;
  expiresAt: number;
  /** The latest a renewal may move it to: the lease's hard cap. */
  cap: number;
  revoked: boolean;
  hash?: string;
}

type Entry = { state: RunState; lease?: LeaseState };

/** What a lease token is minted with (`LeaseAccess.model.mint` in `@agentrail/workflow`). */
export interface LeaseTokenGrant {
  /** The token's id, chosen by the coordinator and scoped to the lease: `mt:<leaseId>`. */
  id: string;
  leaseId: string;
  runId: string;
  providers: Provider[];
  models: string[];
  /**
   * The run's budget, used when this is the first lease token of the run this registry holds.
   * A later lease of the same run shares the run's counters: a reclaimed attempt never starts
   * over at the full limit.
   */
  budget: RunGrantInput["budget"];
  /** Optional cap for this stage attempt, independent of the run's shared budget. */
  stageMaxTokens?: number;
  /** Epoch milliseconds: the lease's expiry when it was minted. */
  expiresAt: number;
  /** Epoch milliseconds: the latest any renewal may move it to. */
  cap: number;
}

/**
 * A lease token as it can be kept across a restart of the proxy's process (ADR-0018: the access
 * records survive a coordinator restart, never the secrets). It holds the token's SHA-256, which
 * is what the registry keeps anyway: enough to recognize the token again, useless to present.
 * Its run's scope and spend are the run's account (`RunAccountRecord`), restored first.
 */
export interface LeaseTokenRecord {
  stageMaxTokens?: number;
  id: string;
  leaseId: string;
  runId: string;
  expiresAt: number;
  cap: number;
  /** Hex SHA-256 of the token. */
  hash: string;
}

/**
 * A run's spend as it can be kept across a restart of the proxy's process (P2-R2a H6): the scope
 * and the allowance its first lease token was minted with, what its requests have settled, and
 * what was set aside for requests still in flight. Every lease token of the run spends from it,
 * so a restored token, or one minted later, has only what the run has left.
 */
export interface RunAccountRecord {
  /** Spend for live capped leases, saved atomically with the run's spend. */
  stageSpend?: ({ leaseId: string } & StageSpend)[];
  runId: string;
  providers: Provider[];
  models: string[];
  budget: RunGrant["budget"];
  requests: number;
  /** Settled spend. */
  tokens: number;
  usd: number;
  /**
   * Set aside for requests in flight when the record was taken. A restore charges it in full: a
   * request the process never saw answered may have been served and billed (`restoreRun`).
   */
  reservedTokens: number;
  reservedUsd: number;
}

/** How long a revoked lease token's id is remembered, so a mint that arrives late mints nothing. */
const TOMBSTONE_MS = 24 * 3_600_000;

export type LookupResult =
  | {
      ok: true;
      runId: string;
      grant: RunGrant;
      /** A lease token: its id (`mt:<leaseId>`) and its lease. */
      lease?: { id: string; leaseId: string };
    }
  | { ok: false; reason: "unknown"; runId?: undefined }
  | { ok: false; reason: "expired" | "revoked"; runId: string };

export interface RegistryOptions {
  now?: () => number;
  /**
   * Prices by exact model id or prefix ending in `*` (for example `anthropic/claude-sonnet-*`).
   * Accepts the unified `PriceTable` or legacy `Record<string, Price>`. Needed for `maxUsd`.
   */
  prices?: PriceInput;
  /**
   * What to do when a run sets `maxUsd` and a requested model has no price in `prices`:
   * - `"refuse"` (default): refuse the request with a budget error (402).
   * - `"allow"`: fail open on dollars for that model while keeping `maxTokens` and `maxRequests`.
   *
   * Note: unpriced models on local / self-hosted providers (`ollama`, `openai-compatible`)
   * default to $0 in `priceFor`, so they do not fail `maxUsd` checks unless an explicit
   * non-zero price is configured.
   */
  unpricedModel?: "refuse" | "allow";
  /** Called once per distinct unpriced model when `unpricedModel: "allow"` skips dollar checks. */
  onUnpricedModel?: (model: string, provider?: Provider) => void;
  /**
   * Called synchronously whenever a lease run's account changes (`runAccount`): a reservation set
   * aside, before its request is sent, and a request settled. The caller keeps the account where
   * a restarted process finds it. False (or a throw) on a reservation: it couldn't be kept, so the
   * reservation is undone and refused (`unavailable`), and nothing is spent unrecorded.
   */
  onAccount?: (runId: string) => boolean;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function modelMatches(patterns: string[], model: string, provider?: Provider): boolean {
  return patterns.some((pattern) => {
    const slash = pattern.indexOf("/");
    if (slash === -1 || provider === undefined) {
      // Original proxy grants use bare IDs or trailing prefix wildcards.
      return pattern.endsWith("*") ? model.startsWith(pattern.slice(0, -1)) : pattern === model;
    }
    if (
      pattern.slice(0, slash) !== provider ||
      !/^[A-Za-z0-9][A-Za-z0-9.:_-]*(?:\/[A-Za-z0-9][A-Za-z0-9.:_-]*)*$/.test(model)
    )
      return false;
    // ModelSelector permits '*' anywhere in the model segments. Match literal pieces in order.
    const [first, ...parts] = pattern.slice(slash + 1).split("*");
    if (!parts.length) return model === first;
    const last = parts.pop() ?? "";
    if (!model.startsWith(first ?? "") || !model.endsWith(last)) return false;
    let pos = first?.length ?? 0;
    for (const piece of parts) {
      const at = model.indexOf(piece, pos);
      if (at < 0) return false;
      pos = at + piece.length;
    }
    return pos <= model.length - last.length;
  });
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `sfrun_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function validStageCap(cap: number | undefined): boolean {
  return cap === undefined || (Number.isSafeInteger(cap) && cap >= 0);
}

function runState(grant: RunGrantInput, leases: boolean): RunState {
  const maxTokens = grant.budget.maxTokens ?? DEFAULT_RUN_MAX_TOKENS;
  if (!Number.isFinite(maxTokens) || maxTokens < 0)
    throw new RangeError("invalid run token budget");
  return {
    stageSpend: new Map(),
    grant: { ...grant, budget: { ...grant.budget, maxTokens } },
    requests: 0,
    tokens: 0,
    usd: 0,
    refusals: 0,
    reservedTokens: 0,
    reservedUsd: 0,
    revoked: false,
    leases,
  };
}

/**
 * Holds the run tokens. Only a SHA-256 of each token is kept, so a memory dump of the proxy
 * does not give out working tokens, and lookups don't compare secrets byte by byte.
 *
 * Two kinds, one per run: Phase 1's one token per run (`issue`), and Phase 2's one token per
 * lease (`issueLease`, ADR-0018), named by the coordinator's id for it (`mt:<leaseId>`), which
 * lapses at the lease's expiry, moves later only with the lease (`renewLease`), and is revoked by
 * that id (`revokeLease`), whether or not its mint has answered yet. A run's lease tokens share
 * the run's budget.
 */
export class RunRegistry {
  #byHash = new Map<string, Entry>();
  #byRun = new Map<string, { state: RunState }>();
  #leases = new Map<string, LeaseState>();
  /** Revoked lease token ids, until when each is remembered. */
  #tombstones = new Map<string, number>();
  #now: () => number;
  #prices: PriceTable;
  #unpricedModel: "refuse" | "allow";
  #onUnpricedModel?: (model: string, provider?: Provider) => void;
  #onAccount?: (runId: string) => boolean;
  #warnedUnpriced = new Set<string>();

  constructor(opts: RegistryOptions = {}) {
    this.#now = opts.now ?? (() => Date.now());
    this.#prices = normalizePriceTable(opts.prices);
    this.#unpricedModel = opts.unpricedModel ?? "refuse";
    if (opts.onUnpricedModel) this.#onUnpricedModel = opts.onUnpricedModel;
    if (opts.onAccount) this.#onAccount = opts.onAccount;
  }

  /** Tells `onAccount` a lease run's account changed. False: it couldn't be kept. */
  #account(state: RunState): boolean {
    if (!state.leases || !this.#onAccount) return true;
    try {
      return this.#onAccount(state.grant.runId) !== false;
    } catch {
      return false;
    }
  }

  /**
   * Issues a token for a run. The token is returned once and is not stored in clear.
   *
   * A run has at most one token, also when two calls for it race: the run id is
   * claimed before the first `await`, so the second call is refused instead of
   * minting a credential that `revoke` could not reach.
   */
  async issue(grant: RunGrantInput): Promise<string> {
    if (this.#byRun.has(grant.runId)) throw new Error(`run ${grant.runId} already has a token`);
    const state = runState(grant, false);
    // Nothing above this line awaits. From here the run is taken, and a
    // `revoke` that arrives while the hash is computed marks this same state.
    this.#byRun.set(grant.runId, { state });
    const token = newToken();
    let hash: string;
    try {
      hash = await sha256Hex(token);
    } catch (cause) {
      this.#byRun.delete(grant.runId);
      throw cause;
    }
    this.#byHash.set(hash, { state });
    return token;
  }

  /**
   * Issues one lease's token (ADR-0018). The token is returned once and is not stored in clear,
   * so a second mint under the same id is refused, never answered with a new secret; so is an id
   * already revoked (a mint that arrives after its lease's revocation mints nothing). The token
   * lapses at `expiresAt` unless `renewLease` moves it, never past `cap`.
   */
  async issueLease(grant: LeaseTokenGrant): Promise<string> {
    this.#prune();
    if (this.#tombstones.has(grant.id)) throw new Error(`lease token ${grant.id} was revoked`);
    if (this.#leases.has(grant.id)) throw new Error(`lease token ${grant.id} was already minted`);
    if (!(grant.expiresAt <= grant.cap)) throw new Error("a lease token expires within its cap");
    const { stageMaxTokens } = grant;
    if (!validStageCap(stageMaxTokens)) throw Error("stageMaxTokens must be a nonnegative integer");
    const existing = this.#byRun.get(grant.runId)?.state;
    if (existing && !existing.leases)
      throw new Error(`run ${grant.runId} has a run token, not lease tokens`);
    if (existing?.revoked) throw new Error(`run ${grant.runId} was revoked`);
    if (existing?.held !== undefined) throw new Error(existing.held);
    const state =
      existing ??
      runState(
        {
          runId: grant.runId,
          providers: grant.providers,
          models: grant.models,
          budget: grant.budget,
          // The run itself never lapses here: each lease token does.
          expiresAt: Number.MAX_SAFE_INTEGER,
        },
        true,
      );
    if (existing) this.rescopeLeaseRun(grant.runId, grant);
    const lease: LeaseState = {
      ...(stageMaxTokens === undefined ? {} : { stageMaxTokens }),
      id: grant.id,
      leaseId: grant.leaseId,
      runId: grant.runId,
      expiresAt: grant.expiresAt,
      cap: grant.cap,
      revoked: false,
    };
    // Nothing above this line awaits: the id is taken, and a `revokeLease` that arrives while
    // the hash is computed marks this same lease.
    if (!existing) this.#byRun.set(grant.runId, { state });
    this.#leases.set(grant.id, lease);
    const token = newToken();
    let hash: string;
    try {
      hash = await sha256Hex(token);
    } catch (cause) {
      this.#leases.delete(grant.id);
      throw cause;
    }
    if (!lease.revoked && stageMaxTokens !== undefined)
      state.stageSpend.set(lease.id, { tokens: 0, reservedTokens: 0 });
    if (lease.revoked) throw new Error(`lease token ${grant.id} was revoked`);
    lease.hash = hash;
    this.#byHash.set(hash, { state, lease });
    return token;
  }

  /**
   * Moves a lease token's expiry later, never past its cap. False: no such token, or it was
   * revoked, or it has lapsed already (a renewal never revives one).
   */
  renewLease(id: string, expiresAt: number, at = this.#now()): boolean {
    const lease = this.#leases.get(id);
    if (!lease || lease.revoked || at >= lease.expiresAt) return false;
    lease.expiresAt = Math.min(Math.max(lease.expiresAt, expiresAt), lease.cap);
    return true;
  }

  /**
   * What a live lease token's record would be once `renewLease(id, expiresAt)` moved it, without
   * moving it: a caller that keeps the record keeps this one first, and renews only once it is
   * kept. Undefined where `renewLease` would refuse. `at`: the instant the renewal was admitted;
   * a caller passes the same one to every step of one renewal (P2-R2e E1).
   */
  leaseRenewal(id: string, expiresAt: number, at = this.#now()): LeaseTokenRecord | undefined {
    const record = this.leaseRecord(id);
    if (!record || at >= record.expiresAt) return undefined;
    return { ...record, expiresAt: Math.min(Math.max(record.expiresAt, expiresAt), record.cap) };
  }

  /**
   * Revokes a lease token by its id. An id not minted yet is remembered, so a mint that arrives
   * later is refused. Returns whether a token was live.
   */
  revokeLease(id: string): boolean {
    this.#prune();
    const lease = this.#leases.get(id);
    this.#tombstones.set(id, this.#now() + TOMBSTONE_MS);
    if (!lease) return false;
    const live = !lease.revoked;
    lease.revoked = true;
    this.#leases.delete(id);
    this.#byRun.get(lease.runId)?.state.stageSpend.delete(id);
    if (lease.hash) this.#byHash.delete(lease.hash);
    return live;
  }

  /** What a live lease token can be kept as across a restart (`restoreLease`). */
  leaseRecord(id: string): LeaseTokenRecord | undefined {
    const lease = this.#leases.get(id);
    const state = lease && this.#byRun.get(lease.runId)?.state;
    if (!lease?.hash || lease.revoked || !state) return undefined;
    return {
      id: lease.id,
      leaseId: lease.leaseId,
      runId: lease.runId,
      expiresAt: lease.expiresAt,
      cap: lease.cap,
      hash: lease.hash,
      ...(lease.stageMaxTokens === undefined ? {} : { stageMaxTokens: lease.stageMaxTokens }),
    };
  }

  /**
   * A lease run's account as it stands (`restoreRun`): undefined for a run with a Phase 1 token,
   * a revoked run, or one this registry doesn't hold.
   */
  runAccount(runId: string): RunAccountRecord | undefined {
    const state = this.#byRun.get(runId)?.state;
    if (!state?.leases || state.revoked) return undefined;
    const { providers, models, budget } = state.grant;
    const stageSpend = [...state.stageSpend].map(([leaseId, spend]) => ({ leaseId, ...spend }));
    return {
      runId,
      providers: [...providers],
      models: [...models],
      budget: { ...budget },
      ...(stageSpend.length ? { stageSpend } : {}),
      requests: state.requests,
      tokens: state.tokens,
      usd: state.usd,
      reservedTokens: state.reservedTokens,
      reservedUsd: state.reservedUsd,
    };
  }

  /** The runs whose tokens are per lease, live (not revoked): what `runAccount` describes. */
  leaseRuns(): string[] {
    return [...this.#byRun]
      .filter(([, { state }]) => state.leases && !state.revoked)
      .map(([runId]) => runId);
  }

  /**
   * Takes back a lease run's account a process kept before it restarted, before any of its lease
   * tokens (`restoreLease`). Its requests in flight then can't be settled now, and their
   * reservations are charged in full: a reply the process never saw may still have been served
   * and billed. Refused (false) for a run this registry has already, or a record that doesn't add
   * up.
   */
  restoreRun(record: RunAccountRecord): boolean {
    if (this.#byRun.has(record.runId)) return false;
    const count = (v: unknown): v is number =>
      typeof v === "number" && Number.isFinite(v) && v >= 0;
    const b = record.budget;
    if (
      typeof record.runId !== "string" ||
      !Array.isArray(record.providers) ||
      !Array.isArray(record.models) ||
      !b ||
      !count(b.maxTokens) ||
      (b.maxUsd !== undefined && !count(b.maxUsd)) ||
      (b.maxRequests !== undefined && !count(b.maxRequests)) ||
      ![
        record.requests,
        record.tokens,
        record.usd,
        record.reservedTokens,
        record.reservedUsd,
      ].every(count)
    )
      return false;
    const state = runState(
      {
        runId: record.runId,
        providers: [...record.providers],
        models: [...record.models],
        budget: { ...b },
        expiresAt: Number.MAX_SAFE_INTEGER,
      },
      true,
    );
    if (record.stageSpend !== undefined && !Array.isArray(record.stageSpend)) return false;
    for (const spend of record.stageSpend ?? []) {
      if (
        !spend ||
        typeof spend.leaseId !== "string" ||
        state.stageSpend.has(spend.leaseId) ||
        !count(spend.tokens) ||
        !count(spend.reservedTokens) ||
        !Number.isFinite(spend.tokens + spend.reservedTokens)
      )
        return false;
      state.stageSpend.set(spend.leaseId, {
        tokens: spend.tokens + spend.reservedTokens,
        reservedTokens: 0,
      });
    }
    state.requests = record.requests;
    state.tokens = record.tokens + record.reservedTokens;
    state.usd = record.usd + record.reservedUsd;
    this.#byRun.set(record.runId, { state });
    return true;
  }

  /**
   * Holds a lease run's spending (P2-R2d N2): its requests are refused (`unavailable`, with
   * `reason`) and no lease token is minted for it, until `releaseRun`. `factory up
   * --serve-workers` holds each run it restores until its account has been checked against what
   * the run's recorded events say it spent. False: no such lease run.
   */
  holdRun(runId: string, reason: string): boolean {
    const state = this.#byRun.get(runId)?.state;
    if (!state?.leases) return false;
    state.held = reason;
    return true;
  }

  /** Update the shared grant in place so a lookup waiting on the restore check sees the new scope. */
  rescopeLeaseRun(runId: string, scope: Pick<RunGrant, "providers" | "models">): void {
    const state = this.#byRun.get(runId)?.state;
    if (!state?.leases) return;
    state.grant.providers = [...scope.providers];
    state.grant.models = [...scope.models];
  }

  /** Lets a held run spend again (`holdRun`). */
  releaseRun(runId: string): void {
    const state = this.#byRun.get(runId)?.state;
    if (state) delete state.held;
  }

  /** Why a run's spending is held, if it is (`holdRun`). */
  heldRun(runId: string): string | undefined {
    return this.#byRun.get(runId)?.state.held;
  }

  /**
   * Lowers a lease run's allowance to at most `remaining` from now: what the run's recorded events
   * say is left of its caps, checked again after a restart. Never raises it.
   */
  tightenRun(runId: string, remaining: { maxTokens: number; maxUsd?: number }): void {
    const state = this.#byRun.get(runId)?.state;
    if (!state?.leases) return;
    const b = state.grant.budget;
    const spentTokens = state.tokens + state.reservedTokens;
    const tokens = Math.min(b.maxTokens, spentTokens + Math.max(0, remaining.maxTokens));
    const spentUsd = state.usd + state.reservedUsd;
    const usd =
      remaining.maxUsd === undefined
        ? b.maxUsd
        : Math.min(b.maxUsd ?? Number.POSITIVE_INFINITY, spentUsd + Math.max(0, remaining.maxUsd));
    if (tokens === b.maxTokens && usd === b.maxUsd) return;
    state.grant.budget = { ...b, maxTokens: tokens, ...(usd === undefined ? {} : { maxUsd: usd }) };
    this.#account(state);
  }

  /**
   * Recognizes a lease token this registry's process minted before it restarted. Refused (false)
   * for an id revoked or already present, a record past its expiry, or a run whose account wasn't
   * restored first (`restoreRun`): every lease of a run spends from the run's one account.
   */
  restoreLease(record: LeaseTokenRecord): boolean {
    this.#prune();
    if (this.#tombstones.has(record.id) || this.#leases.has(record.id)) return false;
    if (this.#now() >= record.expiresAt || !/^[a-f0-9]{64}$/.test(record.hash)) return false;
    const state = this.#byRun.get(record.runId)?.state;
    if (!state?.leases || state.revoked || !validStageCap(record.stageMaxTokens)) return false;
    const { stageMaxTokens } = record;
    if (stageMaxTokens !== undefined && !state.stageSpend.has(record.id)) {
      // A newly issued token can be persisted before it has any recorded requests.
      state.stageSpend.set(record.id, { tokens: 0, reservedTokens: 0 });
    }
    const lease: LeaseState = {
      ...(stageMaxTokens === undefined ? {} : { stageMaxTokens }),
      id: record.id,
      leaseId: record.leaseId,
      runId: record.runId,
      expiresAt: Math.min(record.expiresAt, record.cap),
      cap: record.cap,
      revoked: false,
      hash: record.hash,
    };
    this.#leases.set(record.id, lease);
    this.#byHash.set(record.hash, { state, lease });
    return true;
  }

  /** The registry's clock: one reading, for a caller that needs one instant for several steps. */
  now(): number {
    return this.#now();
  }

  /** The lease tokens that are neither revoked nor lapsed (at `at`, default now), by id. */
  liveLeases(at = this.#now()): string[] {
    const now = at;
    return [...this.#leases.values()]
      .filter((l) => !l.revoked && now < l.expiresAt)
      .map((l) => l.id);
  }

  #prune() {
    const now = this.#now();
    for (const [id, until] of this.#tombstones) if (until <= now) this.#tombstones.delete(id);
  }

  async lookup(token: string): Promise<LookupResult> {
    const entry = this.#byHash.get(await sha256Hex(token));
    if (!entry) return { ok: false, reason: "unknown" };
    const { state, lease } = entry;
    if (state.revoked || lease?.revoked)
      return { ok: false, reason: "revoked", runId: state.grant.runId };
    const now = this.#now();
    if (now >= state.grant.expiresAt || (lease && now >= lease.expiresAt))
      return { ok: false, reason: "expired", runId: state.grant.runId };
    return {
      ok: true,
      runId: state.grant.runId,
      grant: state.grant,
      ...(lease ? { lease: { id: lease.id, leaseId: lease.leaseId } } : {}),
    };
  }

  revoke(runId: string): boolean {
    const entry = this.#byRun.get(runId);
    if (!entry) return false;
    entry.state.revoked = true;
    this.#account(entry.state);
    return true;
  }

  countRefusal(runId: string): void {
    const state = this.#byRun.get(runId)?.state;
    if (state) state.refusals += 1;
  }

  summary(runId: string): RunUsageSummary | undefined {
    const entry = this.#byRun.get(runId);
    if (!entry) return undefined;
    const s = entry.state;
    return {
      runId,
      requests: s.requests,
      refusals: s.refusals,
      tokens: s.tokens,
      usd: s.usd,
      revoked: s.revoked,
      expiresAt: s.grant.expiresAt,
    };
  }

  /**
   * Sets aside the worst case for one request before it is sent: the estimated input plus the
   * output the request allows. The reservation is replaced by the real usage when the response
   * ends, so concurrent requests cannot overspend together.
   *
   * This is also the last liveness check before a request is dispatched. It is synchronous, and
   * the caller sends the request without awaiting anything in between, so a run that was revoked
   * or expired while its request body was still arriving cannot start a new paid request. For a
   * lease token, `lease` is its id (`LookupResult.lease.id`), and the lease is checked too.
   */
  reserve(
    runId: string,
    model: string,
    estInputTokens: number,
    maxOutputTokens: number,
    provider?: Provider,
    lease?: string,
  ): ReserveResult {
    const s = this.#byRun.get(runId)?.state;
    if (!s) return { ok: false, code: "unknown_run", reason: "unknown run" };
    if (s.revoked) return { ok: false, code: "revoked", reason: "run revoked" };
    if (this.#now() >= s.grant.expiresAt) {
      return { ok: false, code: "expired", reason: "run expired" };
    }
    const l = lease === undefined ? undefined : this.#leases.get(lease);
    if (lease !== undefined || s.leases) {
      if (!l || l.revoked || l.runId !== runId)
        return { ok: false, code: "revoked", reason: "lease token revoked" };
      if (this.#now() >= l.expiresAt)
        return { ok: false, code: "expired", reason: "lease token expired" };
    }
    if (s.held !== undefined) return { ok: false, code: "unavailable", reason: s.held };
    const b = s.grant.budget;
    if (b.maxRequests !== undefined && s.requests >= b.maxRequests) {
      return { ok: false, code: "budget", reason: "run request budget used up" };
    }
    const tokens = estInputTokens + maxOutputTokens;
    const stage = l?.stageMaxTokens === undefined ? undefined : s.stageSpend.get(l.id);
    const runRemaining = b.maxTokens - s.tokens - s.reservedTokens;
    const stageRemaining =
      stage && l?.stageMaxTokens !== undefined
        ? l.stageMaxTokens - stage.tokens - stage.reservedTokens
        : Infinity;
    if (tokens > Math.min(runRemaining, stageRemaining)) {
      const scope = stageRemaining < runRemaining ? "stage" : "run";
      return { ok: false, code: "budget", reason: `${scope} token budget would be exceeded` };
    }
    let usd = 0;
    if (b.maxUsd !== undefined) {
      const price = priceFor(this.#prices, model, provider);
      if (!price) {
        if (this.#unpricedModel === "allow") {
          const key = provider && !model.includes("/") ? `${provider}/${model}` : model;
          if (!this.#warnedUnpriced.has(key)) {
            this.#warnedUnpriced.add(key);
            this.#onUnpricedModel?.(model, provider);
          }
        } else {
          return { ok: false, code: "budget", reason: `no price for model ${model}` };
        }
      } else {
        usd = estimateReserveUsd(price, estInputTokens, maxOutputTokens);
        if (s.usd + s.reservedUsd + usd > b.maxUsd) {
          return { ok: false, code: "budget", reason: "run dollar budget would be exceeded" };
        }
      }
    }
    s.requests += 1;
    s.reservedTokens += tokens;
    s.reservedUsd += usd;
    if (stage) stage.reservedTokens += tokens;
    // Kept before the request is sent (H6): a restart charges what was set aside here.
    if (!this.#account(s)) {
      s.requests -= 1;
      s.reservedTokens -= tokens;
      s.reservedUsd -= usd;
      if (stage) stage.reservedTokens -= tokens;
      return {
        ok: false,
        code: "unavailable",
        reason: "the proxy can't record this request's spend",
      };
    }
    return {
      ok: true,
      reservation: {
        runId,
        tokens,
        usd,
        estInputTokens,
        maxOutputTokens,
        ...(stage && l ? { stageLeaseId: l.id } : {}),
      },
    };
  }

  /**
   * Replaces a reservation with what the request is charged: the usage the provider reported,
   * or, where it reported none, the reserved worst case (see `chargeFor` in proxy.ts).
   */
  settle(reservation: Reservation, model: string | null, usage: Usage, provider?: Provider): void {
    const s = this.#byRun.get(reservation.runId)?.state;
    if (!s) return;
    s.reservedTokens = Math.max(0, s.reservedTokens - reservation.tokens);
    s.reservedUsd = Math.max(0, s.reservedUsd - reservation.usd);
    const tokens = totalTokens(usage);
    s.tokens += tokens;
    const stage =
      reservation.stageLeaseId === undefined
        ? undefined
        : s.stageSpend.get(reservation.stageLeaseId);
    if (stage) {
      stage.reservedTokens = Math.max(0, stage.reservedTokens - reservation.tokens);
      stage.tokens += tokens;
    }
    const price = model ? priceFor(this.#prices, model, provider) : undefined;
    if (price) {
      s.usd += usageCostUsd(price, usage);
    }
    this.#account(s);
  }

  /** Stage allowance after settled usage, for the proxy's streaming cutoff. */
  stageTokensRemaining(runId: string, leaseId: string): number | undefined {
    const cap = this.#leases.get(leaseId)?.stageMaxTokens;
    const stage = this.#byRun.get(runId)?.state.stageSpend.get(leaseId);
    return cap === undefined || !stage ? undefined : cap - stage.tokens;
  }

  /** Tokens already settled for the run (not counting other requests in flight). */
  settledTokens(runId: string): number {
    return this.#byRun.get(runId)?.state.tokens ?? 0;
  }

  maxTokens(runId: string): number {
    return this.#byRun.get(runId)?.state.grant.budget.maxTokens ?? 0;
  }

  /** USD already settled for the run (not counting other requests in flight). */
  settledUsd(runId: string): number {
    return this.#byRun.get(runId)?.state.usd ?? 0;
  }

  maxUsd(runId: string): number | undefined {
    return this.#byRun.get(runId)?.state.grant.budget.maxUsd;
  }

  /** Looks up a model's normalized price in this registry's table. */
  priceOf(model: string, provider?: Provider): ModelPrice | undefined {
    return priceFor(this.#prices, model, provider);
  }
}
