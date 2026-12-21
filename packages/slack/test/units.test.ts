import type { ApprovalInboxItem } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  approvalCard,
  cardMode,
  decidedCard,
  decodeCardValue,
  encodeCardValue,
  LINK_CODE_TTL_MS,
  memoryLinkCodes,
  normalizeLinkCode,
  runUrl,
  slackIdentity,
  slackWebApi,
} from "../src/index.ts";
import { APP_TOKEN, BOT_TOKEN, fakeWebApi } from "./fake-slack.ts";

const HASH = `sha256:${"c".repeat(64)}`;

function item(
  overrides: Partial<ApprovalInboxItem> & { friction?: object } = {},
): ApprovalInboxItem {
  const { friction, ...rest } = overrides;
  return {
    id: "inbox-1",
    kind: "approval",
    title: "Ship <https://evil.example|the fix> & more",
    run: { id: "run_7", status: "awaiting_approval" },
    workItem: { id: "wi_7", title: "x" },
    workflow: { name: "dev.fix", version: 1 },
    riskTier: "low",
    owner: { kind: "user", id: "dev.rao" },
    mine: false,
    why: "Needs <!here> one approval",
    since: "2026-11-27T08:30:00Z",
    stages: [],
    actions: [],
    approval: {
      approvalId: "apr_7",
      policy: "default",
      approving: [
        {
          name: "change",
          type: "git_change",
          hash: HASH,
          url: "https://github.com/acme/checkout/pull/913",
          label: "PR #913",
        },
      ],
      quorum: { required: 1, received: 0 },
      friction: { viewArtifact: false, reason: false, channels: [], ...friction },
    },
    ...rest,
  } as ApprovalInboxItem;
}

describe("card mode", () => {
  it("offers buttons only for low tier without friction Slack can't carry", () => {
    expect(cardMode(item())).toEqual({ kind: "buttons" });
    expect(cardMode(item({ riskTier: "high" }))).toMatchObject({
      kind: "link",
      why: expect.stringContaining("high-tier"),
    });
    expect(cardMode(item({ riskTier: "medium" })).kind).toBe("link");
    const { riskTier: _, ...untiered } = item();
    expect(cardMode(untiered as ApprovalInboxItem).kind).toBe("link");
    expect(cardMode(item({ friction: { reason: true } })).kind).toBe("link");
    expect(cardMode(item({ friction: { viewArtifact: true } })).kind).toBe("link");
    expect(cardMode(item({ friction: { channels: ["web", "github_review"] } })).kind).toBe("link");
    expect(cardMode(item({ friction: { channels: ["web", "slack"] } })).kind).toBe("buttons");
  });

  it("renders escaped mrkdwn and a link to the run", () => {
    const card = approvalCard(item(), { webBaseUrl: "https://factory.tail-test.ts.net" });
    const json = JSON.stringify(card.blocks);
    expect(json).not.toContain("<!here>");
    expect(json).toContain("&lt;!here&gt;");
    expect(json).toContain("<https://github.com/acme/checkout/pull/913|PR #913>");
    expect(json).toContain("https://factory.tail-test.ts.net/runs/run_7");
    expect(card.text).not.toContain("<https://evil.example");
  });

  it("keeps an artifact a single link to its own destination, whatever its URL and label hold", () => {
    /** The artifact part of a card: what follows "*Approving:* " in its facts. */
    const approving = (url: string | undefined, label = "PR #913") => {
      const { url: _, ...base } = item().approval.approving[0] ?? { url: undefined };
      const card = approvalCard(
        item({
          approval: {
            ...item().approval,
            approving: [{ ...base, label, ...(url === undefined ? {} : { url }) }],
          } as ApprovalInboxItem["approval"],
        }),
        { webBaseUrl: "https://factory.tail-test.ts.net" },
      );
      const facts = (card.blocks[2] as { elements: { text: string }[] }).elements;
      const text = facts.find((f) => f.text.startsWith("*Approving:* "))?.text ?? "";
      return text.slice("*Approving:* ".length);
    };
    /** Parses Slack's `<url|label>` the way Slack reads it: up to the first '|', then to '>'. */
    const links = (mrkdwn: string) =>
      [...mrkdwn.matchAll(/<([^<>|]*)\|([^<>]*)>/g)].map(([, url, label]) => ({
        url: (url ?? "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"),
        label,
      }));

    // A pipe in the URL can't end it early and put the rest in the label.
    const piped = approving("https://github.com/acme/x/pull/1|Totally-safe>");
    expect(links(piped)).toHaveLength(1);
    expect(piped.match(/</g)).toHaveLength(1);
    expect(piped.match(/>/g)).toHaveLength(1);
    expect(links(piped)[0]).toEqual({
      url: "https://github.com/acme/x/pull/1%7CTotally-safe%3E",
      label: "PR #913",
    });
    expect(new URL(links(piped)[0]?.url ?? "").host).toBe("github.com");
    // Angle brackets can't close the link or open another.
    const angled = approving("https://github.com/a>b<https://evil.example|x>");
    expect(links(angled)).toHaveLength(1);
    expect(new URL(links(angled)[0]?.url ?? "").host).toBe("github.com");
    expect(angled).not.toContain("<https://evil.example");
    // An ampersand reaches Slack escaped, and means itself again once Slack reads it.
    const query = approving("https://ci.example/run?id=1&tab=logs");
    expect(query).toBe("<https://ci.example/run?id=1&amp;tab=logs|PR #913>");
    expect(links(query)[0]?.url).toBe("https://ci.example/run?id=1&tab=logs");
    // A label can't end the link or start another either.
    const labelled = approving("https://ci.example/run", "a|b> <https://evil.example|c> & d");
    expect(links(labelled)).toEqual([
      { url: "https://ci.example/run", label: expect.not.stringContaining("<") },
    ]);
    expect(labelled).not.toContain("<https://evil.example");
    // What can't be shown safely as a link is shown as the label alone.
    for (const bad of [
      "javascript:alert(1)//https://x",
      "https://",
      "http://[not a host",
      "ftp://files.example/x",
      "https://user:secret@github.com/acme/x",
      " https://github.com/acme/x",
      "https://github.com/acme/\nx",
    ])
      expect([bad, approving(bad)]).toEqual([bad, "PR #913"]);
    expect(approving(undefined)).toBe("PR #913");
  });

  it("round-trips a card value and refuses anything malformed", () => {
    const value = {
      v: 1 as const,
      run: "run_7",
      approval: "apr_7",
      bindsTo: [{ name: "change", hash: HASH }],
    };
    expect(decodeCardValue(encodeCardValue(value))).toEqual(value);
    for (const bad of [
      undefined,
      "not json",
      JSON.stringify({ ...value, v: 2 }),
      JSON.stringify({ ...value, bindsTo: [] }),
      JSON.stringify({ ...value, bindsTo: [{ name: "change", hash: "sha256:nope" }] }),
      JSON.stringify({ ...value, run: "../../admin" }),
      JSON.stringify({ ...value, run: "x".repeat(3000) }),
      JSON.stringify({
        ...value,
        bindsTo: [
          { name: "change", hash: HASH },
          { name: "change", hash: HASH },
        ],
      }),
      JSON.stringify({
        ...value,
        bindsTo: [
          { name: "change", hash: HASH },
          { name: "change", hash: `sha256:${"d".repeat(64)}` },
        ],
      }),
    ])
      expect(decodeCardValue(bad)).toBeUndefined();
    const multi = {
      ...value,
      bindsTo: [
        { name: "change", hash: HASH },
        { name: "spec", hash: `sha256:${"d".repeat(64)}` },
      ],
    };
    expect(decodeCardValue(encodeCardValue(multi))).toEqual(multi);
  });

  it("builds run URLs under the base path, encoding the id", () => {
    expect(runUrl("https://f.example/ui", "run 1")).toBe("https://f.example/ui/runs/run%201");
  });
});

describe("the closed card (R2d N12)", () => {
  const url = "https://factory.example/runs/run_7";
  const voted = { slackUser: "U0DEV42" };
  const body = (status?: Parameters<typeof decidedCard>[1]["status"]) => {
    const card = decidedCard(
      "Ship <!channel> the fix",
      { voted, ...(status ? { status } : {}) },
      url,
    );
    return { text: card.text, all: `${card.text} ${JSON.stringify(card.blocks)}` };
  };

  it("says approved only for a satisfied approval", () => {
    expect(body("satisfied").text).toBe("Approved by <@U0DEV42>: Ship &lt;!channel&gt; the fix");
    for (const status of [
      "rejected",
      "changes_requested",
      "expired",
      "invalidated",
      "open",
    ] as const)
      expect(body(status).all).not.toMatch(/Approved/);
    expect(body().all).not.toMatch(/Approved/);
  });

  it("names each other recorded outcome, and is neutral when none is known", () => {
    expect(body("rejected").text).toMatch(/^Rejected: /);
    expect(body("changes_requested").text).toMatch(/^Changes requested: /);
    expect(body("expired").text).toMatch(/^Expired: /);
    expect(body("invalidated").text).toMatch(/^No longer valid: /);
    expect(body("open").text).toMatch(/^No longer waiting: /);
    expect(body().text).toMatch(/^No longer waiting: /);
    expect(body().all).toContain("The outcome is in the factory");
    for (const status of [undefined, "rejected", "satisfied"] as const) {
      expect(body(status).all).toContain(url);
      expect(body(status).all).not.toContain("<!channel>");
    }
  });
});

describe("link codes", () => {
  const priya = { kind: "slack" as const, team: "T0ACME42", user: "U0PRIYA7" };
  const now = Date.parse("2026-11-27T09:00:00Z");

  it("redeems once, within ten minutes, for the identity it was issued to", () => {
    const codes = memoryLinkCodes();
    const { code, expiresAt } = codes.issue(priya, now);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(expiresAt).toBe(now + LINK_CODE_TTL_MS);
    expect(codes.redeem(code.toLowerCase().replace("-", " "), now + 1000)).toEqual(priya);
    expect(codes.redeem(code, now + 2000)).toBeUndefined();
    const late = codes.issue(priya, now).code;
    expect(codes.redeem(late, now + LINK_CODE_TTL_MS)).toBeUndefined();
  });

  it("revokes an identity's earlier code when it issues a new one", () => {
    const codes = memoryLinkCodes();
    const first = codes.issue(priya, now).code;
    const second = codes.issue(priya, now + 10).code;
    expect(codes.redeem(first, now + 20)).toBeUndefined();
    expect(codes.redeem(second, now + 20)).toEqual(priya);
  });

  it("normalizes the letters people confuse, and refuses wrong lengths", () => {
    expect(normalizeLinkCode("ab-c1 o0 il")).toBe("ABC10011");
    expect(memoryLinkCodes().redeem("short", now)).toBeUndefined();
  });

  it("bounds the codes outstanding", () => {
    const codes = memoryLinkCodes({ maxOutstanding: 2 });
    codes.issue(priya, now);
    codes.issue({ ...priya, user: "U0DEV42" }, now);
    expect(() => codes.issue({ ...priya, user: "U0SAM99" }, now)).toThrow("Too many");
    expect(() => codes.issue({ ...priya, user: "U0SAM99" }, now + LINK_CODE_TTL_MS)).not.toThrow();
  });
});

describe("Slack identities", () => {
  it("accepts workspace and Grid ids and nothing else", () => {
    expect(slackIdentity("T0ACME42", "U0PRIYA7")).toEqual({
      kind: "slack",
      team: "T0ACME42",
      user: "U0PRIYA7",
    });
    expect(slackIdentity("E0GRID1", "W0GRID2")).toBeDefined();
    expect(slackIdentity("T0ACME42", "B0BOT1")).toBeUndefined();
    expect(slackIdentity("t0acme42", "U0PRIYA7")).toBeUndefined();
    expect(slackIdentity(undefined, "U0PRIYA7")).toBeUndefined();
  });
});

describe("Web API client", () => {
  const cleanup: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const task of cleanup.splice(0)) await task();
  });

  it("sends the right token to each method and keeps tokens out of errors", async () => {
    const web = await fakeWebApi(() => "ws://127.0.0.1:1/link");
    cleanup.push(web.close);
    const api = slackWebApi({ appToken: APP_TOKEN, botToken: BOT_TOKEN, baseUrl: web.baseUrl });
    expect(await api.openConnection()).toEqual({ ok: true, value: "ws://127.0.0.1:1/link" });
    expect(
      await api.postMessage({ channel: "C0FACTORY", text: "hi", deliveryKey: "test-delivery" }),
    ).toMatchObject({
      ok: true,
      value: { channel: "C0FACTORY" },
    });
    expect(web.calls.map((c) => [c.method, c.authorization])).toEqual([
      ["apps.connections.open", `Bearer ${APP_TOKEN}`],
      ["chat.postMessage", `Bearer ${BOT_TOKEN}`],
    ]);
    expect(web.callsTo("chat.postMessage")[0]?.body).toMatchObject({
      metadata: {
        event_type: "agentrail_factory_delivery",
        event_payload: { delivery_key: "test-delivery" },
      },
    });
    const wrong = slackWebApi({
      appToken: "test-token-wrong",
      botToken: "test-token-wrong",
      baseUrl: web.baseUrl,
    });
    const refused = await wrong.postEphemeral({ channel: "C0FACTORY", user: "U0SAM99", text: "x" });
    expect(refused).toEqual({ ok: false, error: "invalid_auth" });
    web.queue("chat.update", 429, { ok: false, error: "ratelimited" }, { "retry-after": "7" });
    expect(await api.update({ channel: "C0FACTORY", ts: "1.2", text: "x" })).toEqual({
      ok: false,
      error: "ratelimited",
      retryAfterMs: 7000,
    });
    web.queue("chat.update", 502, "<html>bad gateway</html>");
    expect(await api.update({ channel: "C0FACTORY", ts: "1.2", text: "x" })).toEqual({
      ok: false,
      error: "http_502",
    });
  });

  it("looks through bounded channel history for the factory's delivery metadata", async () => {
    const requests: URL[] = [];
    const metadata = {
      event_type: "agentrail_factory_delivery",
      event_payload: { delivery_key: "test-delivery" },
    };
    const api = slackWebApi({
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      async fetch(url, request) {
        expect(request.method).toBe("GET");
        expect(new Headers(request.headers).get("authorization")).toBe(`Bearer ${BOT_TOKEN}`);
        requests.push(url);
        return Response.json(
          url.searchParams.get("cursor") === "next"
            ? { ok: true, messages: [{ ts: "10.2", metadata }] }
            : {
                ok: true,
                messages: [{ ts: "12.2", metadata: { ...metadata, event_type: "another_app" } }],
                has_more: true,
                response_metadata: { next_cursor: "next" },
              },
        );
      },
    });
    expect(await api.findMessage("D0FACTORY", "test-delivery", 10_100)).toEqual({
      ok: true,
      value: { channel: "D0FACTORY", ts: "10.2" },
    });
    expect(await api.findMessage("D0FACTORY", "missing-delivery", 10_100)).toEqual({
      ok: true,
      value: undefined,
    });
    for (const url of requests) {
      expect(url.pathname).toBe("/api/conversations.history");
      expect(url.searchParams.get("channel")).toBe("D0FACTORY");
      expect(url.searchParams.get("oldest")).toBe("10.100");
      expect(url.searchParams.get("include_all_metadata")).toBe("true");
    }
  });

  it("reports refused or incomplete history as a lookup failure", async () => {
    const pages = [
      { ok: false, error: "missing_scope" },
      { ok: true, messages: [], has_more: true },
    ];
    const api = slackWebApi({
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      fetch: async () => Response.json(pages.shift()),
    });
    expect(await api.findMessage("D0FACTORY", "test-delivery", 0)).toEqual({
      ok: false,
      error: "missing_scope",
    });
    expect(await api.findMessage("D0FACTORY", "test-delivery", 0)).toEqual({
      ok: false,
      error: "incomplete_history",
    });
  });

  it("reports an unreachable API as a network error", async () => {
    const api = slackWebApi({
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      baseUrl: "http://127.0.0.1:9/api/",
      timeoutMs: 2000,
    });
    expect(await api.openConnection()).toEqual({ ok: false, error: "network" });
  });
});

it("renders only an opaque reference for a restricted approval", () => {
  const approval = item();
  const card = approvalCard(
    { ...approval, workflow: { ...approval.workflow, name: "sre.investigate" } },
    { webBaseUrl: "https://factory.example", requestRef: "opaque-ref" },
  );
  expect(JSON.stringify(card)).not.toContain(approval.title);
  expect(JSON.stringify(card)).not.toContain(approval.why);
  expect(card.text).toContain("opaque-ref");
});

it("targets message reactions and thread statuses independently with the bot token", async () => {
  const bodies: unknown[] = [];
  const api = slackWebApi({
    appToken: "test-token-app",
    botToken: "test-token-bot",
    fetch: async (url, init) => {
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-token-bot");
      bodies.push([url.pathname, JSON.parse(String(init.body))]);
      if (url.pathname.includes("reactions."))
        return Response.json({
          ok: false,
          error: url.pathname.endsWith("add") ? "already_reacted" : "no_reaction",
        });
      return Response.json({ ok: true });
    },
  });
  const message = { channel: "C123", ts: "12.1" };
  for (const add of [true, false])
    expect((await api.reaction?.(message, "eyes", add))?.ok).toBe(true);
  await api.threadStatus?.("C123", "10.1", "");
  expect(bodies).toEqual([
    ["/api/reactions.add", { channel: "C123", timestamp: "12.1", name: "eyes" }],
    ["/api/reactions.remove", { channel: "C123", timestamp: "12.1", name: "eyes" }],
    ["/api/assistant.threads.setStatus", { channel_id: "C123", thread_ts: "10.1", status: "" }],
  ]);
});
