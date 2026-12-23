import { createHmac } from "node:crypto";
import type { Admission, IntakeEventReceivedPayload, Principal } from "@agentrail/contracts";
import { redact } from "@agentrail/github";
import {
  type Coordinator,
  type DirectoryView,
  durationMs,
  type Result,
  type WorkItemRequest,
  workItemIdFor,
} from "@agentrail/workflow";
import type {
  AdapterReply,
  InboundDelivery,
  IntakeObservation,
  ParseResult,
  SourceSecrets,
  VerifiedDelivery,
  VerifyResult,
} from "../contract.ts";
import { renderDedupeKey } from "../dedupe.ts";
import { repository } from "../github.ts";
import { roleRank, type WorkSourceConfig } from "../sources.ts";
import type { CelEvaluator } from "../work.ts";
import type { PushAdmission, PushAdmissionStore } from "./admission.ts";
import {
  createGitHubCommentAdapter,
  GITHUB_ISSUE_COMMENT,
  type GitHubCommentAction,
  type GitHubCommentIdentity,
  type GitHubCommentObservation,
  type GitHubCommentTarget,
  gitHubCommentFreshness,
  githubCommentAdapter,
  githubCommentOptions,
  isGitHubComment,
} from "./github-comment.ts";
import { linearAdapter } from "./linear.ts";
import { pagerDutyAdapter } from "./pagerduty.ts";
import { sentryAdapter } from "./sentry.ts";
import { type AuthenticationResult, type PushAdapter, refuse, string } from "./signature.ts";
import { slackAdapter } from "./slack.ts";

type RequesterDirectory = Pick<DirectoryView, "resolve" | "roles"> &
  Partial<Pick<DirectoryView, "mode" | "user">>;
export type ThreadTurn = {
  address: string;
  identity: import("@agentrail/contracts").Identity;
  mode: "ask" | "run" | "answer" | "guide";
  /** Exact inbound Slack message, distinct from the thread root. */
  messageTs?: string;
  /** Only the fields required for history, after durable admission. */
  context?: { files?: string[]; line?: string; hunk?: string; snapshot?: string };
  /** Bound before admission so replay cannot retarget a later run. */
  followUp?: { workflow: string; sourceId?: string; target?: { id: string; version: string } };
  runId?: string;
  questionId?: string;
  leaseId?: string;
  sourceId?: string;
  workItemId?: string;
  text: string;
};
export type ThreadHandler = {
  enabled?(sourceId: string): boolean;
  interested?(event: GitHubCommentObservation): Promise<boolean>;
  defer?(
    id: string,
    deliver: () => Promise<boolean>,
    provider: "slack" | "github",
    binding: { address: string; owner: string; repo?: string },
  ): void;
  prepare(event: IntakeObservation, work: WorkItemRequest): Promise<ThreadTurn | false | undefined>;
  apply(turn: ThreadTurn, work: WorkItemRequest): Promise<Result<void>>;
};
type PushCoordinator = { threads?: ThreadHandler } & Pick<
  Coordinator,
  "recordIntake" | "submitWorkItem"
> &
  Partial<GitHubCommentCoordinator>;
const identifier = /^[a-z][a-z0-9_]{0,62}$/;
const workflowRef = /^([a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?)(?:@[1-9][0-9]*)?$/;

const providers = [
  { adapter: githubCommentAdapter, fields: ["labels", "prefix"] },
  { adapter: sentryAdapter, fields: ["project"] },
  { adapter: pagerDutyAdapter, fields: ["service"] },
  { adapter: linearAdapter, fields: ["assignee", "team", "labels"] },
  { adapter: slackAdapter, fields: ["team", "channel", "command", "transport"] },
];
type Provider = { adapter: PushAdapter; fields: readonly string[] };
const providerFor = (type: string): Provider | undefined =>
  providers.find(({ adapter }) => adapter.types.includes(type));
/** An injected adapter keeps the filter fields of the built-in adapter for its provider. */
const injectedProvider = (adapter: PushAdapter): Provider => ({
  adapter,
  fields: providers.find((entry) => entry.adapter.provider === adapter.provider)?.fields ?? [],
});

type Source = {
  type: string;
  adapter: PushAdapter;
  workflow: string;
  workflowName: string;
  socket: boolean;
  repo: string | undefined;
  maxAgeMs: number | undefined;
  when: string | undefined;
  predicates: [string, string][];
  labels: string[];
  dedupeKey: string | undefined;
  ignoreBots: boolean;
  onRejected: NonNullable<Admission["on_rejected"]>;
  githubMinRank?: number;
};

export type GitHubCommentRun = {
  runId: string;
  workItemId: string;
  workflow: string;
  guideOnGateFailure?: boolean;
};

export type GitHubCommentRunCommand = {
  deliveryId: string;
  target: GitHubCommentTarget;
  runId: string;
  actor: Principal;
  authenticatedBy: GitHubCommentIdentity;
  action: GitHubCommentAction;
  /** For next-turn guidance, capture the target's mode before persisting the command. */
  guideOnGateFailure?: boolean;
};

export type GitHubCommentCoordinator = {
  /** Find the open run linked to this exact repository and issue or PR. */
  resolveGitHubCommentRun(
    target: GitHubCommentTarget,
  ): Promise<Result<GitHubCommentRun | undefined>>;
  /**
   * Dispatch with deliveryId as the idempotency key. Re-check authenticatedBy, actor and the
   * run's permissions in the action transaction. A durably recorded terminal refusal is handled
   * and returns ok. Retryable failures leave the intent pending.
   */
  actOnGitHubComment(command: GitHubCommentRunCommand): Promise<Result<void>>;
};

export type GitHubCommentPermission = (
  repo: string,
  identity: GitHubCommentIdentity,
) => Promise<number>;

export type PushIntakeOptions = {
  sources: readonly WorkSourceConfig[];
  sourceSecrets?: readonly SourceSecrets[];
  admission?: Admission;
  cel?: CelEvaluator;
  /** Repository role rank (0 for no access), from GitHub using this authenticated identity. */
  githubCommentPermission?: GitHubCommentPermission;
  /** Authenticated GitHub login accepted alongside the configured command prefix. */
  githubBotLogin?: string;
  /**
   * Adapters by source id, in place of the built-in adapter for that source's type. Without
   * one, a source uses the built-in adapter, as before. Sources whose adapter is injected may
   * share an id, one per event type: one signed route and signing secret then carries all of
   * the adapter's events, each type with its own workflow and filters. A Linear app source uses
   * `createLinearSessionAdapter` from `@agentrail/linear`, for `linear.agent_session_created`
   * and `linear.agent_session_prompted`, so webhook and polled sessions share delivery ids and
   * the session is the work item's external id.
   */
  adapters?: Readonly<Record<string, PushAdapter>>;
};

export type PushMatch =
  | {
      record: IntakeEventReceivedPayload;
      request?: never;
      action?: never;
      onRejected?: Admission["on_rejected"];
    }
  | {
      record: IntakeEventReceivedPayload;
      request: WorkItemRequest;
      turn?: ThreadTurn;
      action?: never;
      onRejected?: never;
    }
  | {
      record: IntakeEventReceivedPayload;
      request?: never;
      action: GitHubCommentRunCommand;
      onRejected?: never;
    };

type GitHubCandidate = {
  comment: GitHubCommentObservation;
  identity: GitHubCommentIdentity;
  requester: Principal;
  source: Source;
  request: Extract<PushMatch, { request: WorkItemRequest }>;
};

type DeliveryResult =
  | Result<{ matches: PushMatch[]; reply?: AdapterReply }>
  | { ok: false; error: { code: string; message: string }; authenticated: boolean };

function refusedDelivery(
  { code, message }: { code: string; message: string },
  authenticated: boolean,
): DeliveryResult {
  return { ok: false, error: { code, message }, authenticated };
}

function compile(source: WorkSourceConfig, provider: Provider, options: PushIntakeOptions): Source {
  const workflowName = workflowRef.exec(source.workflow)?.[1];
  if (!workflowName) throw Error("needs a workflow (name or name@version)");
  const filter = source.filter ?? {};
  const { adapter, fields } = provider;
  const unknown = Object.keys(filter).filter((key) => !["repo", "maxAge", ...fields].includes(key));
  if (unknown.length) throw Error(`unknown filter fields (${unknown.join(", ")})`);
  const { repo, maxAge, transport, labels, prefix, ...select } = filter;
  if (prefix !== undefined && adapter !== githubCommentAdapter)
    throw Error("configure the prefix on the injected GitHub adapter");
  const socket = adapter.provider === "slack" && transport !== "webhook";
  if (transport !== undefined && transport !== "socket_mode" && transport !== "webhook")
    throw Error("transport must be socket_mode or webhook");
  const maxAgeMs = durationMs(string(maxAge));
  if (maxAge !== undefined && !Number.isSafeInteger(maxAgeMs))
    throw Error("maxAge must be a positive duration such as 10m or 24h");
  if (socket && maxAge !== undefined) throw Error("maxAge requires webhook delivery");
  if (source.type === "linear.issue_assigned" && !string(select.assignee))
    throw Error("linear.issue_assigned needs the app user ID in filter.assignee");
  if (labels !== undefined && (!Array.isArray(labels) || !labels.length || !labels.every(string)))
    throw Error("labels must be a nonempty list of strings");
  const predicates: [string, string][] = [];
  for (const [key, value] of Object.entries(select)) {
    const expected = string(value);
    if (expected === undefined) throw Error(`${key} must be a nonempty string`);
    predicates.push([key, expected]);
  }

  const admission = { ...options.admission, ...source.admission };
  const github = source.type === GITHUB_ISSUE_COMMENT;
  // Each comment is an independent command, including when several concern the same issue.
  const dedupeKey = github ? undefined : admission.dedupe_key;
  const githubMinRank = github
    ? Math.min(
        ...(admission.requester_roles ?? ["write"]).map((role) => roleRank(role) || Infinity),
      )
    : undefined;
  if (github && !Number.isFinite(githubMinRank)) throw Error("needs a GitHub requester role");
  if (!options.cel && (source.when !== undefined || dedupeKey?.includes("{{")))
    throw Error("when and dedupe_key templates need a CEL evaluator");
  return {
    type: source.type,
    adapter:
      adapter === githubCommentAdapter
        ? createGitHubCommentAdapter(githubCommentOptions(source, options.githubBotLogin))
        : adapter,
    workflow: source.workflow,
    workflowName,
    socket,
    repo: repo === undefined ? undefined : repository(repo),
    maxAgeMs: maxAgeMs ?? adapter.defaultMaxAgeMs,
    when: source.when,
    predicates,
    labels: (labels as string[] | undefined)?.map((label) => label.toLowerCase()) ?? [],
    dedupeKey,
    ignoreBots: admission.ignore_bots ?? true,
    onRejected: admission.on_rejected ?? "record_only",
    ...(githubMinRank === undefined ? {} : { githubMinRank }),
  };
}

function requesterFor(
  observation: IntakeObservation,
  directory: RequesterDirectory,
): Principal | undefined {
  const { provider } = observation.source;
  if (provider === "sentry" || provider === "pagerduty") return { kind: "system", id: provider };
  const actor = observation.actor;
  if (actor?.bot || actor?.identity?.kind !== provider) return undefined;
  const principal = directory.resolve(actor.identity);
  return principal.kind === "user" ? principal : undefined;
}

function githubRequesterFor(identity: GitHubCommentIdentity, directory: RequesterDirectory) {
  if (directory.mode === "solo") return directory.resolve(identity);
  if (directory.mode !== "team" || identity.id === undefined) return undefined;
  const requester = directory.resolve(identity);
  // A legacy GitHub login can equal an unrelated directory user's id. Check the binding itself.
  const user = directory.user?.(requester.id);
  if (
    user?.status === "active" &&
    user.identities.some((bound) => bound.kind === "github" && bound.id === identity.id)
  )
    return requester;
}

function acceptsProof(source: Source, auth: IntakeObservation["source"]["auth"]): boolean {
  if (source.socket) return auth === "connection";
  return (
    auth === "signature" ||
    (auth === "poll" &&
      (source.adapter.provider === "linear" || source.type === GITHUB_ISSUE_COMMENT))
  );
}

function compileSecrets(
  configs: readonly SourceSecrets[],
  byId: ReadonlyMap<string, Source>,
  errors: string[],
) {
  const byRoute = new Map<string, SourceSecrets>();
  const used = new Map<string, string>();
  for (const { sourceId, secrets } of configs) {
    if (!byId.has(sourceId)) {
      errors.push(`source ${sourceId}: signing secrets need a configured push source`);
      continue;
    }
    if (byRoute.has(sourceId) || !secrets.length || secrets.some((secret) => !secret.length)) {
      errors.push(`source ${sourceId}: expected one nonempty signing secret set`);
      continue;
    }
    for (const secret of secrets) {
      // Equivalent HMAC keys can have different byte representations (for example zero padding).
      const credential = createHmac("sha256", secret)
        .update("agentrail.push.source-credential")
        .digest("hex");
      const previous = used.get(credential);
      if (previous !== undefined && previous !== sourceId)
        errors.push(`sources ${previous} and ${sourceId} share a signing secret`);
      else used.set(credential, sourceId);
    }
    byRoute.set(sourceId, { sourceId, secrets: [...new Set(secrets)] });
  }
  return byRoute;
}

/** Compiles the push sources in factory.yaml for the webhook, relay and Socket Mode transports. */
export function createPushIntake(options: PushIntakeOptions) {
  /** The route's transport facts: the first source compiled for each id. */
  const byId = new Map<string, Source>();
  /** Each source by id and type. Only an injected adapter's id has more than one. */
  const byType = new Map<string, Source>();
  const typeKey = (id: string, type: string) => JSON.stringify([id, type]);
  const errors: string[] = [];
  const seen = new Set<string>();
  const adapters = options.adapters ?? {};
  for (const id of Object.keys(adapters))
    if (!options.sources.some((config) => config.id === id))
      errors.push(`source ${id}: an injected adapter needs a configured push source`);
  for (const config of options.sources) {
    const injected =
      config.id !== undefined && Object.hasOwn(adapters, config.id)
        ? adapters[config.id]
        : undefined;
    const provider = injected
      ? injected.types.includes(config.type)
        ? injectedProvider(injected)
        : undefined
      : providerFor(config.type);
    const sharesRoute =
      injected !== undefined &&
      config.id !== undefined &&
      byId.has(config.id) &&
      !byType.has(typeKey(config.id, config.type));
    if (config.id && seen.has(config.id) && !sharesRoute && (provider || byId.has(config.id))) {
      errors.push(`source ${config.id}: duplicate id`);
      continue;
    }
    if (config.id) seen.add(config.id);
    if (!provider) {
      if (
        injected ||
        providers.some(
          ({ adapter }) =>
            adapter.provider !== "github" && config.type.startsWith(`${adapter.provider}.`),
        )
      )
        errors.push(
          `source ${config.id ?? config.type}: unsupported push source type ${config.type}`,
        );
      continue;
    }
    if (!config.id || !identifier.test(config.id)) {
      errors.push(`source ${config.id ?? config.type}: push sources need a snake_case id`);
      continue;
    }
    try {
      const source = compile(config, provider, options);
      const route = byId.get(config.id);
      if (route && (route.maxAgeMs !== source.maxAgeMs || route.socket !== source.socket))
        throw Error("sources sharing an id need the same maxAge and transport");
      if (!route) byId.set(config.id, source);
      byType.set(typeKey(config.id, config.type), source);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      errors.push(`source ${config.id}: ${error.message}`);
    }
  }
  const sourceSecrets = compileSecrets(options.sourceSecrets ?? [], byId, errors);
  if (errors.length) return { ok: false as const, error: errors };

  function authenticate(delivery: InboundDelivery): AuthenticationResult {
    const source = byId.get(delivery.sourceId);
    const secrets = sourceSecrets.get(delivery.sourceId);
    if (!source || source.socket || !secrets)
      return refuse("unsupported", "No webhook signing credentials for this route");
    return source.adapter.authenticate(delivery, secrets);
  }

  function freshness(delivery: VerifiedDelivery, now: number) {
    const source = byId.get(delivery.sourceId);
    return source?.adapter.freshness(delivery, now, source.maxAgeMs);
  }

  function verify(delivery: InboundDelivery, now: number): VerifyResult {
    const verified = authenticate(delivery);
    return verified.ok ? (freshness(verified.delivery, now) ?? verified) : verified;
  }

  function parse(delivery: VerifiedDelivery): ParseResult {
    const source = byId.get(delivery.sourceId);
    if (!source || !acceptsProof(source, delivery.auth))
      return { ok: false, code: "unsupported_event", message: "No source for this delivery proof" };
    return source.adapter.parse(delivery);
  }

  function select(
    observation: IntakeObservation,
    directory: RequesterDirectory,
  ): PushMatch | GitHubCandidate {
    const { id, provider, auth } = observation.source;
    const { deliveryId, type, externalId, title, body, url, labels } = observation;
    const base = { deliveryId, sourceId: id, sourceType: type, externalId };
    const route = byId.get(id);
    const source = byType.get(typeKey(id, type));
    const ignore = (reason: string): PushMatch => ({
      record: { ...base, outcome: "ignored", reason },
    });
    const reject = (reason: string): PushMatch => ({
      record: { ...base, outcome: "rejected", reason },
      ...(route ? { onRejected: (source ?? route).onRejected } : {}),
    });
    if (!route) return ignore("no_source_matched");
    if (route.adapter.provider !== provider || !deliveryId.startsWith(`${id}:`))
      return reject("source_mismatch");
    if (!acceptsProof(route, auth)) return reject("transport_mismatch");
    if (!source) return ignore("type_mismatch");

    const fields = observation.fields;
    const github = type === GITHUB_ISSUE_COMMENT;
    const comment = isGitHubComment(observation) ? observation : undefined;
    if (github && !comment) return reject("invalid_comment");
    if (comment?.command.kind === "ignored") return ignore(comment.command.reason);
    if (comment?.command.kind === "rejected") return reject(comment.command.reason);
    if (
      (comment && source.repo !== undefined && source.repo !== comment.target.repo) ||
      source.predicates.some(([key, expected]) => fields[key] !== expected) ||
      (source.labels.length &&
        !labels?.some((label) => source.labels.includes(label.toLowerCase())))
    )
      return ignore("filter_mismatch");

    const identity = comment?.actor?.identity;
    if (comment?.actor?.bot && source.ignoreBots) return ignore("requester_is_bot");
    const githubRequester =
      identity?.kind === "github" ? githubRequesterFor(identity, directory) : undefined;
    const requester = github ? githubRequester : requesterFor(observation, directory);
    const repo = source.repo ?? observation.repo;
    const bindings = {
      event: { ...fields, type, source: id, externalId },
      work: {
        source: type,
        requester: requester?.id ?? "",
        repo: repo ?? "",
        labels: labels ?? [],
        params: {},
      },
    };
    const evaluate = (expression: string) => {
      const result = options.cel?.(expression, bindings);
      if (!result?.ok) throw Error("Intake CEL evaluation failed");
      return result.value;
    };
    try {
      if (source.when !== undefined && evaluate(source.when) !== true) return ignore("when_false");
    } catch {
      return reject("when_error");
    }

    if (observation.actor?.bot && source.ignoreBots) return ignore("requester_is_bot");
    if (
      !requester ||
      (github && requester.kind !== "user") ||
      (requester.kind === "user" &&
        !(github && directory.mode === "solo") &&
        !directory.roles(requester).includes("requester"))
    )
      return reject("requester_not_admitted");

    let dedupeKey = deliveryId;
    try {
      if (source.dedupeKey !== undefined)
        dedupeKey = `${id}:_template:${renderDedupeKey(source.dedupeKey, evaluate)}`;
    } catch {
      return reject("dedupe_key_error");
    }
    const request: GitHubCandidate["request"] = {
      record: {
        ...base,
        outcome: "matched",
        reason: "source_matched",
        workflow: source.workflowName,
        workItemId: workItemIdFor(dedupeKey),
      },
      request: {
        source: { type, externalId, deliveryId, ...(url === undefined ? {} : { url }) },
        title,
        ...(body === undefined ? {} : { body }),
        requester,
        ...(repo === undefined ? {} : { repo }),
        ...(labels === undefined ? {} : { labels }),
        workflow: source.workflow,
        dedupeKey,
      },
    };
    return comment && identity?.kind === "github"
      ? { comment, identity, requester, source, request }
      : request;
  }

  function match(observation: IntakeObservation, directory: RequesterDirectory): PushMatch {
    const selected = select(observation, directory);
    if (!("comment" in selected)) return selected;
    return rejectGitHubComment(selected, "comment_requires_processing");
  }

  function rejectGitHubComment({ comment, source }: GitHubCandidate, reason: string): PushMatch {
    const { deliveryId, type: sourceType, externalId } = comment;
    return {
      record: {
        deliveryId,
        sourceId: comment.source.id,
        sourceType,
        externalId,
        outcome: "rejected",
        reason,
      },
      onRejected: source.onRejected,
    };
  }

  function unavailable(message: string): Result<never> {
    return { ok: false, error: { code: "unavailable", message } };
  }

  async function admitsGitHub(sourceId: string, repo: string, identity: GitHubCommentIdentity) {
    const source = byId.get(sourceId);
    if (!source?.githubMinRank || (source.repo && source.repo !== repo)) return false;
    const rank = await options.githubCommentPermission?.(repo, identity);
    return rank !== undefined && Number.isSafeInteger(rank) && rank >= source.githubMinRank;
  }

  async function prepareGitHubComment(
    candidate: GitHubCandidate,
    coordinator: PushCoordinator,
  ): Promise<Result<PushMatch>> {
    const { comment, identity, requester, request } = candidate;
    const permission = options.githubCommentPermission;
    if (!permission) return unavailable("GitHub comment permission lookup is unavailable");
    let admitted: boolean;
    try {
      admitted = await admitsGitHub(comment.source.id, comment.target.repo, identity);
    } catch {
      return unavailable("Could not verify the GitHub repository permission");
    }
    if (!admitted)
      return { ok: true, value: rejectGitHubComment(candidate, "requester_not_admitted") };

    const secrets = sourceSecrets.get(comment.source.id)?.secrets ?? [];
    const command = comment.command;
    if (command.kind === "reply" && !coordinator.threads)
      return { ok: true, value: rejectGitHubComment(candidate, "thread_handler_required") };
    if (command.kind === "run" || command.kind === "reply") {
      const work = request.request;
      if (command.kind === "reply") work.body = command.text;
      work.title = redact(work.title, secrets).slice(0, 200);
      if (work.body !== undefined) work.body = redact(work.body, secrets).slice(0, 20_000);
      if (work.labels) work.labels = work.labels.map((label) => redact(label, secrets));
      return { ok: true, value: request };
    }
    if (command.kind === "ignored" || command.kind === "rejected")
      throw Error("GitHub comment refusal passed selection");
    if (!coordinator.resolveGitHubCommentRun || !coordinator.actOnGitHubComment)
      return unavailable("GitHub comment run actions are unavailable");
    const resolved = await coordinator.resolveGitHubCommentRun(comment.target);
    if (!resolved.ok) return resolved;
    const run = resolved.value;
    if (!run) return { ok: true, value: rejectGitHubComment(candidate, "no_open_run") };
    const action =
      command.kind === "guide"
        ? { ...command, message: redact(command.message, secrets).slice(0, 4000) }
        : command;
    return {
      ok: true,
      value: {
        record: {
          ...request.record,
          reason: "run_action_matched",
          workflow: run.workflow,
          workItemId: run.workItemId,
        },
        action: {
          deliveryId: comment.deliveryId,
          target: comment.target,
          runId: run.runId,
          actor: requester,
          authenticatedBy: identity,
          action,
          ...(action.kind === "guide" &&
            action.mode === "next_turn" &&
            run.guideOnGateFailure !== undefined && { guideOnGateFailure: run.guideOnGateFailure }),
        },
      },
    };
  }

  async function apply(
    admission: PushAdmission,
    coordinator: PushCoordinator,
    store: PushAdmissionStore,
    deferred = false,
  ): Promise<Result<PushMatch>> {
    const { match, completed } = admission;
    if (completed) return { ok: true, value: match };
    const threads =
      match.record.sourceId && coordinator.threads?.enabled?.(match.record.sourceId) === false
        ? undefined
        : coordinator.threads;
    if (match.request && match.turn && threads?.defer && !deferred) {
      // The admission is durable. Provider reads and submissions can outlive the socket ack.
      threads.defer(
        match.record.deliveryId,
        async () => (await apply(admission, coordinator, store, true)).ok,
        match.turn.identity.kind === "slack" ? "slack" : "github",
        {
          address: match.turn.address,
          owner: match.request.requester.id,
          ...(match.request.repo && { repo: match.request.repo }),
        },
      );
      return { ok: true, value: match };
    }
    if (match.action && !coordinator.actOnGitHubComment)
      return unavailable("GitHub comment run actions are unavailable");
    const recorded = await coordinator.recordIntake(match.record);
    if (!recorded.ok) return recorded;
    if (match.request && match.turn) {
      if (!threads) {
        const rejected = await coordinator.recordIntake({
          deliveryId: `${match.record.deliveryId}:disabled`,
          sourceType: match.record.sourceType,
          outcome: "rejected",
          reason: "thread_handler_disabled",
        });
        if (!rejected.ok) return rejected;
        store.complete(match.record.deliveryId);
        return { ok: true, value: match };
      }
      const sent = await threads.apply(match.turn, match.request);
      if (!sent.ok) return sent;
    } else if (match.request) {
      const submitted = await coordinator.submitWorkItem(match.request);
      if (!submitted.ok) return submitted;
    }
    if (match.action && coordinator.actOnGitHubComment) {
      const dispatched = await coordinator.actOnGitHubComment(match.action);
      if (!dispatched.ok) return dispatched;
    }
    store.complete(match.record.deliveryId);
    return { ok: true, value: match };
  }

  /** Persists the decision before publishing it, including observations from Socket Mode. */
  async function recordAndSubmit(
    observation: IntakeObservation,
    directory: RequesterDirectory,
    coordinator: PushCoordinator,
    store: PushAdmissionStore,
    eventTime = observation.occurredAt ? Date.parse(observation.occurredAt) : undefined,
  ): Promise<Result<PushMatch>> {
    const existing = store.get(observation.deliveryId);
    if (existing) {
      const { id, provider, auth } = observation.source;
      const source = byId.get(id);
      if (
        !source ||
        source.adapter.provider !== provider ||
        !acceptsProof(source, auth) ||
        existing.match.record.sourceId !== id ||
        existing.match.record.sourceType !== observation.type
      ) {
        return {
          ok: false,
          error: {
            code: "source_mismatch",
            message: "Delivery proof does not match the persisted admission",
          },
        };
      }
      return apply(existing, coordinator, store);
    }
    if (
      isGitHubComment(observation) &&
      observation.command.kind === "reply" &&
      !observation.command.tagged &&
      coordinator.threads?.interested &&
      !(await coordinator.threads.interested(observation))
    ) {
      return apply(
        store.commit(
          {
            record: {
              deliveryId: observation.deliveryId,
              sourceId: observation.source.id,
              sourceType: observation.type,
              externalId: observation.externalId,
              outcome: "ignored",
              reason: "not_a_command",
            },
          },
          eventTime,
        ),
        coordinator,
        store,
      );
    }
    const selected = select(observation, directory);
    const decision =
      "comment" in selected
        ? await prepareGitHubComment(selected, coordinator)
        : { ok: true as const, value: selected };
    if (!decision.ok) return decision;
    if (decision.value.request && coordinator.threads) {
      const { request, record } = decision.value;
      let turn: ThreadTurn | false | undefined;
      try {
        turn = await coordinator.threads.prepare(observation, request);
      } catch {
        return unavailable("Could not prepare the thread binding");
      }
      if (turn === false) {
        const { workItemId: _id, workflow: _workflow, ...rest } = record;
        return apply(
          store.commit(
            { record: { ...rest, outcome: "ignored", reason: "outside_conversation" } },
            eventTime,
          ),
          coordinator,
          store,
        );
      }
      if (turn) {
        decision.value.turn = turn;
        if (request.workflow) record.workflow = request.workflow.split("@")[0] as string;
        if (turn.runId && turn.workItemId) {
          record.reason = "run_action_matched";
          record.workItemId = turn.workItemId;
        }
      }
    }
    // Preserve run action bindings across redelivery, even if the maximum age changes later.
    return apply(
      store.commit(decision.value, decision.value.action ? undefined : eventTime),
      coordinator,
      store,
    );
  }

  async function processPolledGitHubComment(
    observation: GitHubCommentObservation,
    now: number,
    directory: RequesterDirectory,
    coordinator: PushCoordinator,
    store: PushAdmissionStore,
  ): Promise<Result<PushMatch | undefined>> {
    const route = byId.get(observation.source.id);
    if (observation.source.auth !== "poll" || !route || route.type !== GITHUB_ISSUE_COMMENT)
      return {
        ok: false,
        error: { code: "source_mismatch", message: "No GitHub comment poll source" },
      };
    store.prune(now, (id) => byId.get(id)?.maxAgeMs);
    if (
      !store.get(observation.deliveryId) &&
      gitHubCommentFreshness(Date.parse(observation.occurredAt ?? ""), now, route.maxAgeMs)
    )
      return { ok: true, value: undefined };
    return recordAndSubmit(observation, directory, coordinator, store);
  }

  /** Replays durable decisions without a provider retry, directory lookup or clock check. */
  async function resumePending(
    coordinator: PushCoordinator,
    store: PushAdmissionStore,
    // Replayed turns run after startup and must observe the live input gate.
    live = coordinator,
  ): Promise<Result<void>> {
    let result: Result<void> = { ok: true, value: undefined };
    for (const match of store.pending()) {
      const resumed = await apply(
        { match, completed: false },
        match.request && match.turn && live.threads?.defer ? live : coordinator,
        store,
      );
      if (!resumed.ok) result = resumed;
    }
    return result;
  }

  /** A signed retry can finish a saved decision after the freshness window. */
  async function processDelivery(
    delivery: InboundDelivery,
    now: number,
    directory: RequesterDirectory | (() => RequesterDirectory | Promise<RequesterDirectory>),
    coordinator: PushCoordinator,
    store: PushAdmissionStore,
  ): Promise<DeliveryResult> {
    const verified = authenticate(delivery);
    if (!verified.ok) return refusedDelivery(verified, verified.authenticated === true);
    store.prune(now, (id) => byId.get(id)?.maxAgeMs);
    const parsed = parse(verified.delivery);
    if (!parsed.ok) return refusedDelivery(parsed, true);

    if (
      !parsed.observations.length ||
      parsed.observations.some((event) => !store.get(event.deliveryId))
    ) {
      const stale = freshness(verified.delivery, now);
      if (stale) return refusedDelivery(stale, true);
    }
    const matches: PushMatch[] = [];
    let resolved: RequesterDirectory | undefined;
    for (const observation of parsed.observations) {
      resolved ??= typeof directory === "function" ? await directory() : directory;
      const result = await recordAndSubmit(
        observation,
        resolved,
        coordinator,
        store,
        verified.delivery.occurredAt ?? verified.delivery.signedAt,
      );
      if (!result.ok) return result;
      matches.push(result.value);
    }
    return { ok: true, value: { matches, ...(parsed.reply ? { reply: parsed.reply } : {}) } };
  }

  return {
    ok: true as const,
    value: {
      verify,
      parse,
      match,
      recordAndSubmit,
      processDelivery,
      processPolledGitHubComment,
      admitsGitHub,
      resumePending,
    },
  };
}
