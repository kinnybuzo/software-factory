/**
 * The Slack app: what each Socket Mode envelope means, and when it may be acknowledged.
 *
 * - `events_api` (an `app_mention`) and `slash_commands` other than `/factory link` and
 *   `/factory help` become `VerifiedDelivery`s with `auth: "connection"`, one per configured
 *   Socket Mode source, and go through intake: `parse`, then `recordAndSubmit`, which persists the
 *   decision and records it (ADR-0016). The envelope is acknowledged only after that; if intake
 *   or the coordinator fails, it isn't, and Slack redelivers it.
 * - `/factory link` issues a one-time link code (ADR-0015) and shows it only to the person who ran
 *   it. An identity already bound gets no code: moving one needs an admin to unbind it first.
 * - `interactive` `block_actions` from an approval card's Approve button: the Slack identity is
 *   resolved through `DirectoryView` as it is now, never from anything on the card. An identity
 *   bound to nobody is refused and offered the link. The approval is read again and the card's
 *   mode re-checked, so a high-tier approval is never decided from Slack. The decision goes to
 *   `Coordinator.act(…, { channel: "slack", authenticatedBy: <the Slack identity> })`, which
 *   re-resolves the proof in its own transaction and applies the policy, eligibility and
 *   separation of duties as the web does. The envelope is acknowledged once the coordinator has
 *   answered, accepted or refused.
 * - An accepted vote is one vote, not the decision. The approval is read again afterwards: while
 *   its quorum is still open the card shows who voted and how many votes are in, and keeps its
 *   button for the next approver; only once the approval no longer waits does it become the final
 *   card, which says how it closed as recorded (`outcomes`): "Approved by" only for a satisfied
 *   approval, the recorded outcome otherwise (a requester's withdrawal is a rejection), and neutral
 *   text when that can't be read (R2d N12). Updates to one card are serialized. A slower read
 *   of an earlier vote can't reopen a final card.
 */
import { createHash } from "node:crypto";
import type { ApprovalInboxItem, Principal, SlackIdentity } from "@agentrail/contracts";
import type {
  IntakeObservation,
  ParseResult,
  PushAdmissionStore,
  PushMatch,
  VerifiedDelivery,
} from "@agentrail/intake";
import type { Coordinator, DirectoryView, Result } from "@agentrail/workflow";
import {
  APPROVE_ACTION_ID,
  type ApprovalStatus,
  approvalCard,
  type Card,
  type CardValue,
  cardMode,
  decidedCard,
  decodeCardValue,
  runUrl,
} from "./cards.ts";
import { type Clock, systemClock } from "./clock.ts";
import { LINK_CODE_TTL_MS, type LinkCodes } from "./link.ts";
import type { AckDecision, Envelope } from "./socket.ts";
import { type MessageRef, type SlackApiResult, type SlackWebApi, slackFileIds } from "./web-api.ts";

type RequesterDirectory = Pick<DirectoryView, "resolve" | "roles">;
type IntakeCoordinator = Pick<Coordinator, "recordIntake" | "submitWorkItem">;

/** The part of `createPushIntake(…).value` the app calls. */
export type SlackIntake = {
  parse(delivery: VerifiedDelivery): ParseResult;
  recordAndSubmit(
    observation: IntakeObservation,
    directory: RequesterDirectory,
    coordinator: IntakeCoordinator,
    store: PushAdmissionStore,
  ): Promise<Result<PushMatch>>;
};

/** The approval as the Inbox shows it now, or undefined when it no longer waits. */
export type ApprovalLookup = (
  runId: string,
  approvalId: string,
) => Promise<ApprovalInboxItem | undefined>;

/**
 * The approval's recorded status, as the run shows it (`ApprovalView.status`), or undefined when
 * there is no such approval.
 */
export type ApprovalOutcomeLookup = (
  runId: string,
  approvalId: string,
) => Promise<{ status: ApprovalStatus } | undefined>;

export type SlackApprovalVote = {
  key: string;
  run: string;
  approval: string;
  bindsTo: CardValue["bindsTo"];
  actor: Principal;
  identity: SlackIdentity;
  card: MessageRef & { title: string; thread?: boolean };
};

/** The same action and receipt key are used when replaying a prepared vote. */
export function submitSlackVote(
  coordinator: Pick<Coordinator, "act">,
  vote: Omit<SlackApprovalVote, "card">,
) {
  return coordinator.act(
    vote.run,
    { kind: "decide", approvalId: vote.approval, decision: "approve", bindsTo: vote.bindsTo },
    vote.actor,
    vote.key,
    { channel: "slack", authenticatedBy: vote.identity },
  );
}

export type SlackAppOptions = {
  /** The Slack intake sources configured for Socket Mode. Every delivery is offered to each. */
  sources: readonly string[];
  /** The workspaces (team ids) the app serves. Absent: any the connection delivers. */
  teams?: readonly string[];
  intake: SlackIntake;
  /** Only previously admitted threads can deliver non-mention messages. */
  threads?: {
    enabled?: (source: string) => boolean;
    bot: string;
    attachments?: boolean;
    bound(team: string, channel: string, root: string): boolean;
  };
  admissions: PushAdmissionStore;
  coordinator: Pick<Coordinator, "recordIntake" | "submitWorkItem" | "act">;
  /** The directory as it stands now. Called per envelope. */
  directory: () => DirectoryView | Promise<DirectoryView>;
  approvals: ApprovalLookup;
  /**
   * Read once an approval a Slack vote went to no longer waits, so its card says how it closed.
   * Absent, refused or not final: the card closes with neutral text and a link, never "Approved".
   */
  outcomes?: ApprovalOutcomeLookup;
  links: Pick<LinkCodes, "issue">;
  web: Pick<SlackWebApi, "postMessage" | "postEphemeral" | "update">;
  /** Persist the card intent and record the vote before acknowledging the envelope. */
  recordVote?: (vote: SlackApprovalVote) => Promise<Result<void>>;
  /** The factory's web UI, for links on cards and replies. */
  webBaseUrl: string;
  /** Where a person enters a link code. Default `<webBaseUrl>/link`. */
  linkPageUrl?: string;
  /** The app's slash command. Default `/factory`. */
  command?: string;
  /** Whether a run carries restricted content (sre.* or restricted child inputs). */
  isRestricted?: (runId: string) => boolean | Promise<boolean>;
  clock?: Clock;
  onError?: (message: string) => void;
};

export interface SlackApp {
  /** For `createSocketModeClient`'s `handle`. */
  handle(envelope: Envelope, receivedAt: number): Promise<AckDecision>;
  /** Posts an approval card: buttons for low tier, a web link otherwise. */
  postApproval(
    channel: string,
    item: ApprovalInboxItem,
    deliveryKey?: string,
    privacy?: { restricted?: boolean; requestRef?: string },
  ): Promise<SlackApiResult<MessageRef>>;
  /** Render from the current approval and refresh the card for a recorded vote. */
  refreshApproval(vote: SlackApprovalVote): Promise<SlackApiResult<void>>;
  /** Resolves when the app's own asynchronous replies and updates have finished. */
  idle(): Promise<void>;
}

const TEAM = /^[TE][A-Z0-9]{2,}$/;
const USER = /^[UW][A-Z0-9]{2,}$/;
const encoder = new TextEncoder();

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length ? value : undefined;
}

function digest(bytes: Uint8Array | string): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export function slackIdentity(team: unknown, user: unknown): SlackIdentity | undefined {
  return typeof team === "string" && TEAM.test(team) && typeof user === "string" && USER.test(user)
    ? { kind: "slack", team, user }
    : undefined;
}

/** The workspace an envelope's payload comes from. */
function teamOf(type: string, payload: Record<string, unknown>): string | undefined {
  if (type === "interactive")
    return text(object(payload.user)?.team_id) ?? text(object(payload.team)?.id);
  return text(payload.team_id);
}

/** When the event happened, from the payload Slack sent (Events API only). */
function occurredAt(payload: Record<string, unknown>): number | undefined {
  const ts = text(object(payload.event)?.ts);
  const seconds = ts && /^\d+(?:\.\d+)?$/.test(ts) ? Number(ts) : payload.event_time;
  return typeof seconds === "number" && seconds > 0 && seconds < 1e11
    ? Math.round(seconds * 1000)
    : undefined;
}

export function threadEvent(
  event: Record<string, unknown>,
  team: string,
  options: NonNullable<SlackAppOptions["threads"]>,
) {
  const channel = text(event.channel),
    ts = text(event.ts),
    root = text(event.thread_ts) ?? ts,
    files = options.attachments ? slackFileIds(event.files) : [],
    body = text(event.text) ?? (files.length ? " " : undefined);
  if (
    !channel ||
    !ts ||
    !root ||
    !/^\d+(?:\.\d+)?$/.test(ts) ||
    !/^\d+(?:\.\d+)?$/.test(root) ||
    !body ||
    event.bot_id ||
    event.app_id ||
    (event.subtype && event.subtype !== "file_share" && event.subtype !== "thread_broadcast") ||
    event.edited ||
    !text(event.user) ||
    event.user === options.bot
  )
    return;
  const plain = event.type === "message";
  if (plain) {
    if (
      ts === root ||
      body.includes(`<@${options.bot}>`) ||
      /^\s*<@[UW][A-Z0-9]+>/.test(body) ||
      !options.bound(team, channel, root)
    )
      return;
  } else if (event.type !== "app_mention" || !body.includes(`<@${options.bot}>`)) return;
  return { root, ts, plain, ...(files.length ? { files } : {}) };
}

const OUTCOME_RANK = { matched: 3, rejected: 2, duplicate: 1, ignored: 0 } as const;

export function createSlackApp(options: SlackAppOptions): SlackApp {
  const clock = options.clock ?? systemClock;
  const command = options.command ?? "/factory";
  const linkPage = options.linkPageUrl ?? new URL("link", withSlash(options.webBaseUrl)).toString();
  const report = (message: string) => options.onError?.(message);
  const after = new Set<Promise<unknown>>();
  /**
   * Taps the coordinator has answered, by action key, so Slack's redelivery of one (a new envelope
   * id after a late acknowledgement) is acknowledged quietly instead of replying twice. The
   * coordinator's action key already makes it land once; this only keeps the channel quiet.
   */
  const answered = new Set<string>();
  const MAX_ANSWERED = 1000;
  /** Per approval card (`channel ts`): whether it shows the final card, and its last update. */
  const cards = new Map<string, { final: boolean; last: Promise<unknown> }>();

  function withSlash(url: string) {
    return url.endsWith("/") ? url : `${url}/`;
  }

  /** Runs a reply or card update after the acknowledgement, without holding it up. */
  function later(task: () => Promise<SlackApiResult<unknown>>, what: string) {
    const p = task()
      .then((r) => {
        if (!r.ok) report(`Slack ${what} failed: ${r.error}`);
      })
      .catch(() => report(`Slack ${what} failed`))
      .finally(() => after.delete(p));
    after.add(p);
  }

  /** Replaces a card, after the updates already sent for it. A final card is never replaced. */
  function updateCard(channel: string, ts: string, card: Card, final: boolean) {
    const key = `${channel} ${ts}`;
    const earlier = cards.get(key);
    if (earlier?.final) return;
    const sent = (earlier?.last ?? Promise.resolve()).then(() =>
      options.web.update({ channel, ts, ...card }),
    );
    cards.delete(key);
    cards.set(key, { final, last: sent.catch(() => undefined) });
    if (cards.size > MAX_ANSWERED) cards.delete(cards.keys().next().value as string);
    later(() => sent, "card update");
  }

  async function linked(identity: SlackIdentity): Promise<Principal | undefined> {
    const directory = await options.directory();
    const principal = directory.resolve(identity);
    return principal.kind === "user" && directory.user(principal.id) ? principal : undefined;
  }

  function otherWorkspace(envelope: Envelope) {
    const team = teamOf(envelope.type, envelope.payload);
    return options.teams !== undefined && (!team || !options.teams.includes(team));
  }

  /** Sends the delivery through intake for each Socket Mode source. */
  async function toIntake(
    envelope: Envelope,
    receivedAt: number,
  ): Promise<{ ok: true; matches: PushMatch[] } | { ok: false; reason: string }> {
    const incoming =
      envelope.type === "events_api" && options.threads
        ? object(envelope.payload.event)
        : undefined;
    const thread =
      incoming && options.threads
        ? threadEvent(incoming, String(envelope.payload.team_id), options.threads)
        : undefined;
    if (incoming && !thread && incoming.type !== "app_mention") return { ok: true, matches: [] };
    // Reuse the configured mention source and all its normal directory and channel checks.
    const payload = thread?.plain
      ? { ...envelope.payload, event: { ...incoming, type: "app_mention" } }
      : envelope.payload;
    const body = encoder.encode(JSON.stringify(payload));
    const eventId = text(envelope.payload.event_id);
    const eventKey =
      envelope.type === "events_api" && eventId && /^Ev[A-Za-z0-9]{2,}$/.test(eventId)
        ? eventId
        : digest(body);
    const at = envelope.type === "events_api" ? occurredAt(envelope.payload) : undefined;
    const matches: PushMatch[] = [];
    for (const sourceId of options.sources) {
      if (incoming && options.threads) {
        const enabled = options.threads.enabled?.(sourceId) ?? true;
        if (enabled && !thread) {
          report("Slack mention excluded by thread filters");
          continue;
        }
        if (!enabled && thread?.plain) continue;
      }
      const delivery: VerifiedDelivery = {
        sourceId,
        provider: "slack",
        auth: "connection",
        transport: "socket_mode",
        eventKey,
        receivedAt,
        headers: {},
        body,
        ...(at === undefined ? {} : { occurredAt: at }),
      };
      const parsed = options.intake.parse(delivery);
      if (!parsed.ok) {
        report(`Slack delivery not parsed for source ${sourceId}: ${parsed.code}`);
        continue;
      }
      for (const observation of parsed.observations) {
        if (thread && (options.threads?.enabled?.(sourceId) ?? true)) {
          Object.assign(observation.fields, thread);
          if (thread.files && !text(incoming?.text))
            observation.title = "Inspect the attached files.";
        }
        const result = await options.intake.recordAndSubmit(
          observation,
          await options.directory(),
          options.coordinator,
          options.admissions,
        );
        if (!result.ok) return { ok: false, reason: `intake: ${result.error.code}` };
        matches.push(result.value);
      }
    }
    return { ok: true, matches };
  }

  async function intakeReply(
    matches: PushMatch[],
    identity: SlackIdentity | undefined,
  ): Promise<string> {
    const best = [...matches].sort(
      (a, b) => OUTCOME_RANK[b.record.outcome] - OUTCOME_RANK[a.record.outcome],
    )[0];
    if (!best) return "Nothing in this factory starts work from this command.";
    const { outcome, reason, workItemId } = best.record;
    if (outcome === "matched")
      return `Got it: submitted as work item ${workItemId ?? ""}. Follow it at ${options.webBaseUrl}`;
    if (outcome === "rejected" && reason === "requester_not_admitted")
      return identity && (await linked(identity))
        ? "Your factory account doesn't have the requester role, so this can't start work."
        : `Your Slack account isn't linked to a factory user. Run \`${command} link\` to link it.`;
    if (outcome === "rejected") return `The factory refused this (${reason}).`;
    return `Nothing in this factory starts work from this command (${reason}).`;
  }

  function reply(envelope: Envelope, message: string): AckDecision {
    if (envelope.accepts_response_payload)
      return { ack: true, payload: { response_type: "ephemeral", text: message } };
    const channel = text(envelope.payload.channel_id);
    const user = text(envelope.payload.user_id);
    if (channel && user)
      later(() => options.web.postEphemeral({ channel, user, text: message }), "reply");
    return { ack: true };
  }

  async function link(envelope: Envelope): Promise<AckDecision> {
    const identity = slackIdentity(envelope.payload.team_id, envelope.payload.user_id);
    if (!identity) return reply(envelope, "This Slack account can't be linked.");
    const bound = await linked(identity);
    if (bound)
      return reply(
        envelope,
        `This Slack account is already linked to ${bound.id}. To move it, an admin unbinds it first.`,
      );
    const user = text(envelope.payload.user_name);
    const workspace = text(envelope.payload.team_domain);
    const { code } = options.links.issue(identity, clock.now(), {
      ...(user && { user }),
      ...(workspace && { workspace }),
    });
    const minutes = Math.round(LINK_CODE_TTL_MS / 60_000);
    return reply(
      envelope,
      `Your link code is *${code}*. Open ${linkPage}, signed in to the factory as yourself, and enter it within ${minutes} minutes. It works once; don't share it.`,
    );
  }

  async function slashCommand(envelope: Envelope, receivedAt: number): Promise<AckDecision> {
    const p = envelope.payload;
    if (p.command === command) {
      const sub = (typeof p.text === "string" ? p.text : "").trim().split(/\s+/)[0]?.toLowerCase();
      if (sub === "link") return link(envelope);
      if (!sub || sub === "help")
        return reply(
          envelope,
          `\`${command} <what to do>\` asks the factory for work. \`${command} link\` links your Slack account to your factory user.`,
        );
    }
    const result = await toIntake(envelope, receivedAt);
    if (!result.ok) return { ack: false, reason: result.reason };
    return reply(envelope, await intakeReply(result.matches, slackIdentity(p.team_id, p.user_id)));
  }

  /** An approval's recorded status once it no longer waits; undefined when it can't be read. */
  async function outcomeOf(runId: string, approvalId: string) {
    if (!options.outcomes) return undefined;
    try {
      return (await options.outcomes(runId, approvalId))?.status;
    } catch {
      report("Slack card closed without its outcome: the approval's status couldn't be read");
      return undefined;
    }
  }

  async function renderVote(vote: SlackApprovalVote) {
    const { run, approval, identity, card } = vote;
    const restricted = (await options.isRestricted?.(run)) === true;
    const current = await options.approvals(run, approval);
    const voted = { slackUser: identity.user };
    if (current && current.run.id === run && current.approval.approvalId === approval)
      return {
        body: approvalCard(current, {
          webBaseUrl: options.webBaseUrl,
          voted,
          ...(restricted && { restricted: true }),
        }),
        final: false,
      };
    // The Inbox says an approval no longer waits. Read its outcome to say how it closed.
    const status = await outcomeOf(run, approval);
    return {
      body: decidedCard(
        restricted ? "Restricted approval" : card.title,
        { voted, status },
        restricted ? options.webBaseUrl : runUrl(options.webBaseUrl, run),
      ),
      final: true,
    };
  }

  async function interaction(envelope: Envelope): Promise<AckDecision> {
    const p = envelope.payload;
    if (p.type !== "block_actions") return { ack: true };
    const actions = Array.isArray(p.actions) ? p.actions.map(object) : [];
    const action = actions.find((a) => a?.action_id === APPROVE_ACTION_ID);
    if (!action) return { ack: true };
    const user = object(p.user);
    const identity = slackIdentity(text(user?.team_id) ?? text(object(p.team)?.id), user?.id);
    const channel = text(object(p.channel)?.id) ?? text(object(p.container)?.channel_id);
    const messageTs = text(object(p.container)?.message_ts) ?? text(object(p.message)?.ts);
    const say = (message: string) => {
      if (channel && identity)
        later(
          () => options.web.postEphemeral({ channel, user: identity.user, text: message }),
          "reply",
        );
    };
    const value = decodeCardValue(action.value);
    if (!identity || !value) {
      report("Slack approval interaction with an invalid identity or card");
      return { ack: true };
    }
    const actor = await linked(identity);
    if (!actor) {
      say(
        `Your Slack account isn't linked to a factory user, so it can't approve. Run \`${command} link\` to link it.`,
      );
      return { ack: true };
    }
    const actionTs = text(action.action_ts) ?? envelope.envelope_id;
    const key = `slack.${digest(`${identity.team}:${identity.user}:${value.approval}:${actionTs}`).slice(7, 47)}`;
    if (answered.has(key)) return { ack: true };
    const url = runUrl(options.webBaseUrl, value.run);
    const item = await options.approvals(value.run, value.approval);
    if (!item || item.run.id !== value.run || item.approval.approvalId !== value.approval) {
      say("This approval is no longer waiting.");
      return { ack: true };
    }
    const mode = cardMode(item);
    if (mode.kind !== "buttons") {
      say(`Decide this one on the web (${mode.why}): ${url}`);
      return { ack: true };
    }
    const actionVote = {
      run: value.run,
      approval: value.approval,
      bindsTo: value.bindsTo,
      actor,
      key,
      identity,
    };
    const thread = text(object(p.message)?.thread_ts) ?? text(object(p.container)?.thread_ts);
    const vote =
      channel && messageTs
        ? {
            ...actionVote,
            card: {
              channel,
              ts: messageTs,
              title: item.title,
              ...(thread && thread !== messageTs && options.threads && { thread: true }),
            },
          }
        : undefined;
    const result =
      vote && options.recordVote
        ? await options.recordVote(vote)
        : await submitSlackVote(options.coordinator, actionVote);
    // Not taken yet (factory up starting or stopping, P2-R3f M4): leave it unacknowledged and not
    // answered, so Slack's redelivery tries again. Every other answer is final.
    if (!result.ok && ["unavailable", "act_failed"].includes(result.error.code))
      return { ack: false, reason: `coordinator: ${result.error.code}` };
    answered.add(key);
    if (answered.size > MAX_ANSWERED) answered.delete(answered.values().next().value as string);
    if (!result.ok) {
      say(`The factory didn't accept your approval: ${result.error.message}`);
      return { ack: true };
    }
    if (vote && !options.recordVote) {
      try {
        const { body, final } = await renderVote(vote);
        updateCard(vote.card.channel, vote.card.ts, body, final);
      } catch {
        report("Slack card update skipped: the approval couldn't be read after a vote");
      }
    }
    return { ack: true };
  }

  return {
    async handle(envelope, receivedAt) {
      if (otherWorkspace(envelope)) {
        report("Slack envelope from a workspace this factory doesn't serve");
        return { ack: true };
      }
      switch (envelope.type) {
        case "events_api": {
          const result = await toIntake(envelope, receivedAt);
          return result.ok ? { ack: true } : { ack: false, reason: result.reason };
        }
        case "slash_commands":
          return slashCommand(envelope, receivedAt);
        case "interactive":
          return interaction(envelope);
        default:
          return { ack: true };
      }
    },
    postApproval(channel, item, deliveryKey, privacy) {
      const card = approvalCard(item, { webBaseUrl: options.webBaseUrl, ...privacy });
      return options.web.postMessage({ channel, ...card, ...(deliveryKey && { deliveryKey }) });
    },
    async refreshApproval(vote) {
      // Only the thread publisher edits its card. An outbox retry must never
      // overwrite a later quorum or put buttons back after a decision.
      if (vote.card.thread && options.threads) return { ok: true, value: undefined };
      const { body } = await renderVote(vote);
      return options.web.update({ channel: vote.card.channel, ts: vote.card.ts, ...body });
    },
    async idle() {
      while (after.size) await Promise.allSettled([...after]);
    },
  };
}
