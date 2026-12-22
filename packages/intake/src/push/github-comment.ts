import type { Identity } from "@agentrail/contracts";
import { redact } from "@agentrail/github";
import type { IntakeObservation } from "../contract.ts";
import { repository } from "../github.ts";
import type { WorkSourceConfig } from "../sources.ts";
import { DAY_MS, date, ignored, malformed, object, refuse, signedAdapter } from "./signature.ts";

export const GITHUB_ISSUE_COMMENT = "github.issue_comment";
const maxWebhookBytes = 1024 * 1024;
const maxCommentLength = 65_536;
const maxFutureMs = 300_000;

export type GitHubCommentOptions = {
  conversations?: boolean;
  inline?: boolean;
  /** Replaces /factory. A configured bot mention is also accepted. */
  prefix?: string;
  botLogin?: string;
};

/** Use the same parser settings for a source's signed deliveries and polling. */
export function githubCommentOptions(source: WorkSourceConfig, botLogin?: string) {
  const { prefix, repo, labels } = source.filter ?? {};
  if (prefix !== undefined && typeof prefix !== "string")
    throw Error("Expected a GitHub comment command prefix string");
  return {
    ...(prefix !== undefined && { prefix }),
    ...(botLogin && { botLogin }),
    // Keep unscoped installations command-only.
    conversations:
      source.conversations === true && (typeof repo === "string" || Array.isArray(labels)),
  };
}

export type GitHubCommentAction =
  | { kind: "guide"; mode: "next_turn" | "interrupt"; message: string }
  | { kind: "retry" }
  | { kind: "cancel" };

export type GitHubCommentCommand = { kind: "run"; instructions?: string } | GitHubCommentAction;

export type ParsedGitHubComment =
  | GitHubCommentCommand
  | { kind: "reply"; text: string; tagged: boolean }
  | { kind: "ignored"; reason: "not_a_command" | "comment_edited" }
  | {
      kind: "rejected";
      reason: "unknown_command" | "missing_message" | "message_too_long" | "unexpected_arguments";
    };

export type GitHubCommentTarget = { repo: string; number: number; kind: "issue" | "pull_request" };
export type GitHubCommentIdentity = Extract<Identity, { kind: "github" }>;
export type GitHubCommentObservation = IntakeObservation & {
  target: GitHubCommentTarget;
  command: ParsedGitHubComment;
};

function commandPrefixes({ prefix = "/factory", botLogin }: GitHubCommentOptions) {
  if (!/^\S{1,64}$/.test(prefix)) throw Error("Expected a single GitHub comment command prefix");
  if (botLogin !== undefined && !validLogin(botLogin))
    throw Error("Invalid GitHub comment bot login");
  const prefixes = [prefix.toLowerCase()];
  if (botLogin !== undefined) {
    const mention = `@${botLogin.toLowerCase()}`;
    prefixes.push(mention);
    if (mention.endsWith("[bot]")) prefixes.push(mention.slice(0, -5));
  }
  return prefixes;
}

export function githubCommentCommandParser(options: GitHubCommentOptions) {
  const prefixes = commandPrefixes(options);
  function discussion(text: string, trigger?: string): ParsedGitHubComment {
    const mentions = prefixes.slice(1);
    const bodyText = text.replace(/^(?:>[^\n]*(?:\n|$)\s*)+/, "").trim();
    const visible = bodyText.replace(
      /<!--[\s\S]*?(?:-->|$)|\x60{3}[\s\S]*?(?:\x60{3}|$)|~~~[\s\S]*?(?:~~~|$)|\x60[^\x60\n]*\x60/g,
      " ",
    );
    const addressed = visible.match(/(?:^|\s)@[\w-]+(?:\[bot\])?(?=\s|[,:.!?]|$)/gi) ?? [];
    const tagged = addressed.some((m) => mentions.includes(m.trim().toLowerCase()));
    if (!visible.trim() || bodyText.startsWith("/") || (!tagged && bodyText.startsWith("@")))
      return { kind: "ignored", reason: "not_a_command" };
    const question =
      trigger && mentions.includes(trigger) ? bodyText.slice(trigger.length).trim() : bodyText;
    return question
      ? { kind: "reply", tagged, text: redact(question) }
      : { kind: "ignored", reason: "not_a_command" };
  }
  return (body: string): ParsedGitHubComment => {
    const text = body.trimStart();
    const head = /^(\S+)(?:[^\S\r\n]+(\S+))?/.exec(text);
    const trigger = head?.[1]?.toLowerCase();
    const prose = options.conversations && trigger !== prefixes[0];
    if (prose && options.inline) return discussion(text, trigger);
    if (!head || !trigger || !prefixes.includes(trigger))
      return prose ? discussion(text, trigger) : { kind: "ignored", reason: "not_a_command" };
    const args = redact(text.slice(head[0].length).trim());
    const command = head[2]?.toLowerCase();
    switch (command) {
      case "start":
      case "run":
        return args ? { kind: "run", instructions: args.slice(0, 20_000) } : { kind: "run" };
      case "guide":
      case "interrupt":
        if (!args) return { kind: "rejected", reason: "missing_message" };
        if (args.length > 4000) return { kind: "rejected", reason: "message_too_long" };
        return {
          kind: "guide",
          mode: command === "interrupt" ? "interrupt" : "next_turn",
          message: args,
        };
      case "retry":
      case "cancel":
        if (!args) return { kind: command };
        return prose
          ? discussion(text, trigger)
          : { kind: "rejected", reason: "unexpected_arguments" };
      default:
        if (options.conversations && command === "ask" && args)
          return { kind: "reply", tagged: true, text: args };
        return prose ? discussion(text, trigger) : { kind: "rejected", reason: "unknown_command" };
    }
  };
}

/** Parses the leading command line and redacts credentials from any command text. */
export function parseGitHubCommentCommand(body: string, options: GitHubCommentOptions = {}) {
  return githubCommentCommandParser(options)(body);
}

export function positiveId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function validLogin(login: unknown): login is string {
  return typeof login === "string" && /^[a-z0-9](?:[a-z0-9-]{0,62})(?:\[bot\])?$/i.test(login);
}

function subjectUrl(value: unknown, { repo, number, kind }: GitHubCommentTarget) {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    const path = `/${repo}/${kind === "issue" ? "issues" : "pull"}/${number}`;
    if (url.pathname.toLowerCase() !== path) return undefined;
    return url.origin + path;
  } catch {
    return undefined;
  }
}

/** Normalize a signed webhook or a comment and subject fetched over the trusted GitHub API. */
export function githubCommentObservation(
  sourceId: string,
  auth: "signature" | "poll",
  repo: string,
  rawIssue: unknown,
  rawComment: unknown,
  parseCommand: (body: string) => ParsedGitHubComment,
): GitHubCommentObservation | undefined {
  const issue = object(rawIssue);
  const comment = object(rawComment);
  const number = positiveId(issue?.number);
  const id = positiveId(comment?.id);
  const occurredAt = date(comment?.created_at);
  const body = comment?.body;
  const title = issue?.title;
  if (
    !number ||
    !id ||
    occurredAt === undefined ||
    typeof body !== "string" ||
    body.length > maxCommentLength ||
    typeof title !== "string" ||
    !title.trim()
  )
    return undefined;
  if (issue?.pull_request !== undefined && !object(issue.pull_request)) return undefined;
  const target: GitHubCommentTarget = {
    repo,
    number,
    kind: issue?.pull_request === undefined ? "issue" : "pull_request",
  };
  const url = subjectUrl(issue?.html_url, target);
  const author = object(comment?.user);
  const login = author?.login;
  const userId = positiveId(author?.id);
  const actor = {
    bot: author?.type === "Bot" || (typeof login === "string" && /\[bot\]$/i.test(login)),
    ...(validLogin(login) && {
      identity: {
        kind: "github" as const,
        login: login.toLowerCase(),
        ...(userId && { id: userId }),
      },
    }),
  };
  const labels: string[] = [];
  if (Array.isArray(issue?.labels)) {
    for (const label of issue.labels.slice(0, 100)) {
      const name = object(label)?.name;
      if (typeof name === "string" && name.length && name.length <= 100) labels.push(redact(name));
    }
  }
  // The API exposes the current revision only. An edit cannot turn an old comment into a command.
  const command =
    auth === "poll" && date(comment?.updated_at) !== occurredAt
      ? { kind: "ignored" as const, reason: "comment_edited" as const }
      : parseCommand(body);
  const instructions =
    command.kind === "run"
      ? (command.instructions ??
        (typeof issue?.body === "string" ? redact(issue.body).slice(0, 20_000) : undefined))
      : undefined;
  return {
    source: { id: sourceId, provider: "github", auth },
    type: GITHUB_ISSUE_COMMENT,
    deliveryId: `${sourceId}:${id}`,
    externalId: `${repo}#${number}`,
    title: redact(title).slice(0, 200),
    ...(instructions ? { body: instructions } : {}),
    ...(url && { url }),
    actor,
    repo,
    labels,
    fields: { action: "created", command: command.kind, number, subject: target.kind },
    occurredAt: new Date(occurredAt).toISOString(),
    target,
    command,
  };
}

export function isGitHubComment(event: IntakeObservation): event is GitHubCommentObservation {
  return (
    event.type === GITHUB_ISSUE_COMMENT &&
    event.source.provider === "github" &&
    "target" in event &&
    "command" in event
  );
}

export function gitHubCommentFreshness(at: number, now: number, maxAge = DAY_MS) {
  if (!Number.isFinite(at) || !Number.isFinite(now) || now - at > maxAge || at - now > maxFutureMs)
    return refuse("stale", "GitHub comment is outside the source age window");
}

export function createGitHubCommentAdapter(options: GitHubCommentOptions = {}) {
  const parseCommand = githubCommentCommandParser(options);
  const adapter = signedAdapter({
    provider: "github",
    types: [GITHUB_ISSUE_COMMENT],
    signatureHeader: "x-hub-signature-256",
    signaturePrefix: "sha256=",
    eventHeader: "x-github-event",
    maxBodyBytes: maxWebhookBytes,
    maxAgeMs: DAY_MS,
    relay: true,
    inspect(body) {
      const comment = object(body.comment);
      const eventKey = positiveId(comment?.id);
      const occurredAt = date(comment?.created_at);
      if (
        !eventKey ||
        !object(body.repository) ||
        !object(body.issue) ||
        (body.action !== "created" && body.action !== "edited" && body.action !== "deleted") ||
        (body.action === "created" && occurredAt === undefined)
      )
        return refuse("unsupported", "Expected a GitHub issue comment event");
      return {
        resource: "issue_comment",
        eventKey: String(eventKey),
        ...(body.action === "created" && occurredAt !== undefined ? { occurredAt } : {}),
      };
    },
    parse(body, delivery) {
      if (body.action !== "created") return ignored();
      let repo: string;
      try {
        repo = repository(object(body.repository)?.full_name);
      } catch {
        return malformed("Invalid GitHub comment repository");
      }
      if (repo.length > 140) return malformed("Invalid GitHub comment repository");
      const event = githubCommentObservation(
        delivery.sourceId,
        "signature",
        repo,
        body.issue,
        body.comment,
        parseCommand,
      );
      return event
        ? { ok: true, observations: [event] }
        : malformed("Invalid GitHub comment or issue");
    },
  });
  const freshness: typeof adapter.freshness = (delivery, now, maxAge) =>
    delivery.occurredAt === undefined
      ? undefined
      : gitHubCommentFreshness(delivery.occurredAt, now, maxAge);
  return {
    ...adapter,
    freshness,
    verify: ((inbound, secrets, now) => {
      const result = adapter.authenticate(inbound, secrets);
      return result.ok ? (freshness(result.delivery, now) ?? result) : result;
    }) satisfies typeof adapter.verify,
  };
}

export const githubCommentAdapter = createGitHubCommentAdapter();
