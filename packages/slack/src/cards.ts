/**
 * Block Kit approval cards (https://docs.slack.dev/block-kit/).
 *
 * A card offers an Approve button only for a low-tier approval whose policy accepts Slack and asks
 * for no written reason and no viewing of the artifact first. Every other approval, high tier
 * above all, gets a card with a link to the run on the web, where the friction the policy asks for
 * is enforced. Requesting changes and rejecting need a comment, so they are always on the web.
 *
 * The button's value names the run, the approval and the exact artifacts shown (`bindsTo`). It
 * isn't trusted: an interaction re-reads the approval, re-checks this mode, and the coordinator
 * refuses a decision whose bindings differ from the approval's.
 */
import type { ApprovalInboxItem, ApprovalView, Binding } from "@agentrail/contracts";

export const APPROVE_ACTION_ID = "factory.approve";
/** Slack's limit on a button's value. */
const MAX_VALUE = 2000;

export type CardMode = { kind: "buttons" } | { kind: "link"; why: string };

export type CardValue = { v: 1; run: string; approval: string; bindsTo: Binding[] };

const sha256 = /^sha256:[0-9a-f]{64}$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,199}$/;

export function encodeCardValue(value: CardValue): string {
  return JSON.stringify(value);
}

export function decodeCardValue(text: unknown): CardValue | undefined {
  if (typeof text !== "string" || text.length > MAX_VALUE) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (v.v !== 1 || typeof v.run !== "string" || typeof v.approval !== "string") return undefined;
  if (!identifier.test(v.run) || !identifier.test(v.approval)) return undefined;
  if (!Array.isArray(v.bindsTo) || !v.bindsTo.length || v.bindsTo.length > 16) return undefined;
  const bindsTo: Binding[] = [];
  const names = new Set<string>();
  for (const b of v.bindsTo) {
    if (!b || typeof b !== "object") return undefined;
    const { name, hash } = b as Record<string, unknown>;
    if (typeof name !== "string" || !identifier.test(name)) return undefined;
    if (typeof hash !== "string" || !sha256.test(hash)) return undefined;
    if (names.has(name)) return undefined;
    names.add(name);
    bindsTo.push({ name, hash });
  }
  return { v: 1, run: v.run, approval: v.approval, bindsTo };
}

function valueFor(item: ApprovalInboxItem): CardValue {
  return {
    v: 1,
    run: item.run.id,
    approval: item.approval.approvalId,
    bindsTo: item.approval.approving.map(({ name, hash }) => ({ name, hash })),
  };
}

/** Whether a card for this approval may carry buttons. Fails closed to the web link. */
export function cardMode(item: ApprovalInboxItem): CardMode {
  const { friction, approving } = item.approval;
  if (item.riskTier !== "low")
    return {
      kind: "link",
      why: `${item.riskTier ?? "unknown"}-tier approvals are decided on the web`,
    };
  if (friction.channels.length && !friction.channels.includes("slack"))
    return { kind: "link", why: "this approval's policy doesn't accept decisions from Slack" };
  if (friction.reason) return { kind: "link", why: "this approval needs a written reason" };
  if (friction.viewArtifact)
    return { kind: "link", why: "this approval needs you to open what you're approving" };
  if (!approving.length) return { kind: "link", why: "this approval names no artifact" };
  if (!decodeCardValue(encodeCardValue(valueFor(item))))
    return { kind: "link", why: "this approval doesn't fit on a card" };
  return { kind: "buttons" };
}

/** Escapes text for mrkdwn so a title can't mention @channel or forge a link. */
export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const control = (c: string) => {
  const code = c.charCodeAt(0);
  return code < 0x20 || code === 0x7f;
};

/**
 * A URL as it may stand in Slack's `<url|label>` link, or undefined when it can't be shown safely.
 * It must be an absolute http(s) URL with a host and no credentials, written without whitespace or
 * control characters. Slack's delimiters are then encoded: `|` (which would end the URL and start
 * the label), `<` and `>` (which would end the link or start another) as percent escapes, and `&`
 * as `&amp;`, which Slack reads back as `&`.
 */
export function slackLinkUrl(url: unknown): string | undefined {
  if (typeof url !== "string" || url.length > 2000) return undefined;
  if (!/^https?:\/\//i.test(url) || /\s/.test(url) || [...url].some(control)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  if (!parsed.hostname || parsed.username || parsed.password) return undefined;
  return parsed.href
    .replace(/\|/g, "%7C")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E")
    .replace(/&/g, "&amp;");
}

/**
 * A mrkdwn link, or the label alone when the URL can't be shown safely. The label is escaped and
 * its `|` replaced, so it can't end the link or start another.
 */
export function mrkdwnLink(url: unknown, label: string): string {
  const text = escapeMrkdwn(label);
  const target = slackLinkUrl(url);
  return target ? `<${target}|${text.replace(/\|/g, "\u2223")}>` : text;
}

function clip(text: string, max: number) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function runUrl(webBaseUrl: string, runId: string): string {
  const base = webBaseUrl.endsWith("/") ? webBaseUrl : `${webBaseUrl}/`;
  return new URL(`runs/${encodeURIComponent(runId)}`, base).toString();
}

export type Card = { text: string; blocks: unknown[] };

/**
 * The card for an approval still waiting. `voted`: the Slack user whose vote was just accepted,
 * while the quorum is still open; the card says so and how many votes are in, and keeps the
 * button, so the next eligible person can vote from the same card.
 */
export function approvalCard(
  item: ApprovalInboxItem,
  options: {
    restricted?: boolean;
    requestRef?: string;
    webBaseUrl: string;
    voted?: { slackUser: string };
  },
): Card {
  if (
    options.restricted ||
    item.workflow.name.startsWith("sre.") ||
    item.approval.approving.some((a) => a.type.startsWith("sre/"))
  ) {
    const text = `Restricted approval: ${options.requestRef ?? item.id}`;
    return { text, blocks: [{ type: "section", text: { type: "plain_text", text } }] };
  }
  const mode = cardMode(item);
  const url = runUrl(options.webBaseUrl, item.run.id);
  const title = clip(item.title, 140);
  const artifacts = item.approval.approving
    .map((a) => {
      const label = clip(a.label ?? `${a.name} v${a.version ?? 1}`, 80);
      return mrkdwnLink(a.url, label);
    })
    .join(", ");
  const facts = [
    `*Risk:* ${item.riskTier ?? "unknown"}`,
    `*Quorum:* ${item.approval.quorum.received} of ${item.approval.quorum.required}`,
    ...(artifacts ? [`*Approving:* ${artifacts}`] : []),
  ];
  const { received, required } = item.approval.quorum;
  const progress = options.voted && {
    text: `Approved by <@${options.voted.slackUser}>: ${received} of ${required} approvals in, waiting for more.`,
  };
  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: clip(`Approval: ${title}`, 150) } },
    ...(progress ? [{ type: "section", text: { type: "mrkdwn", text: progress.text } }] : []),
    {
      type: "section",
      text: { type: "mrkdwn", text: clip(escapeMrkdwn(item.why), 2900) },
    },
    {
      type: "context",
      elements: facts.map((text) => ({ type: "mrkdwn", text: clip(text, 2900) })),
    },
  ];
  if (mode.kind === "buttons") {
    blocks.push({
      type: "actions",
      block_id: "factory.approval",
      elements: [
        {
          type: "button",
          action_id: APPROVE_ACTION_ID,
          style: "primary",
          text: { type: "plain_text", text: "Approve" },
          value: encodeCardValue(valueFor(item)),
        },
        {
          type: "button",
          action_id: "factory.open",
          text: { type: "plain_text", text: "Open in the factory" },
          url,
        },
      ],
    });
  } else {
    blocks.push(
      {
        type: "section",
        text: { type: "mrkdwn", text: `Decide on the web: ${escapeMrkdwn(mode.why)}.` },
      },
      {
        type: "actions",
        block_id: "factory.approval",
        elements: [
          {
            type: "button",
            action_id: "factory.open",
            text: { type: "plain_text", text: "Open in the factory" },
            url,
          },
        ],
      },
    );
  }
  const text = progress
    ? `Approval in progress (${received} of ${required}): ${escapeMrkdwn(title)}`
    : `Approval needed: ${escapeMrkdwn(title)}`;
  return { text, blocks };
}

/** An approval's recorded status (`ApprovalView.status`). */
export type ApprovalStatus = ApprovalView["status"];

/** How a closed card names the approval's recorded outcome; absent: not known, or not final. */
const CLOSED: Partial<Record<ApprovalStatus, string>> = {
  rejected: "Rejected",
  changes_requested: "Changes requested",
  expired: "Expired",
  invalidated: "No longer valid",
};

/**
 * What a card becomes once the approval no longer waits, after a Slack vote that was accepted
 * (`voted`: that vote's Slack user). `status` is the approval's recorded outcome, when it could be
 * read. Only a `satisfied` approval is "Approved by" the voter (the vote that closed it, or the
 * last one before it closed). Any other outcome is named as recorded (a requester's withdrawal is
 * recorded as a rejection), and when only the approval's disappearance from the Inbox is known the
 * card closes with neutral text and a link to the outcome: it never says "Approved" for an
 * approval that wasn't (R2d N12).
 */
export function decidedCard(
  title: string,
  closure: { voted?: { slackUser: string }; status?: ApprovalStatus | undefined },
  url: string,
): Card {
  const { voted, status } = closure;
  const name = escapeMrkdwn(clip(title, 140));
  const outcome = status === undefined ? undefined : CLOSED[status];
  // A decision on the web, GitHub or a different card has no Slack voter to attribute here.
  const [text, note] = !voted
    ? [status === "satisfied" ? "Approved" : (outcome ?? "No longer waiting"), undefined]
    : status === "satisfied"
      ? [`Approved by <@${voted.slackUser}>`, undefined]
      : outcome !== undefined
        ? [outcome, `<@${voted.slackUser}>'s vote was recorded before it closed.`]
        : [
            "No longer waiting",
            `<@${voted.slackUser}>'s vote was recorded. The outcome is in the factory.`,
          ];
  return {
    text: `${text}: ${name}`,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `${text}: *${name}*${note ? `\n${note}` : ""}\n${mrkdwnLink(url, "Open in the factory")}`,
        },
      },
    ],
  };
}
