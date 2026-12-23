// Synthetic Slack and GitHub deliveries following Slack Socket Mode and GitHub REST pull reviews.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TeamCommand } from "@agentrail/directory";
import { type NotificationTransport, runWebhookDelivery } from "@agentrail/notify";
import { blobPolicies, coreSource } from "@agentrail/server";
import { encodeCardValue } from "@agentrail/slack";
import { afterEach, expect, it } from "vitest";
import { receiver } from "../../notify/test/push-fixture.ts";
import { fakeSocketModeServer, until } from "../../slack/test/fake-slack.ts";
import {
  appMention,
  approveClick,
  DEV,
  PRIYA,
  slashCommand,
  TEAM,
} from "../../slack/test/fixtures.ts";
import { setup } from "../../workflow/test/fixture.ts";
import { type PeopleOptions, peopleDirectoryDomain, wirePeople } from "../src/up-people.ts";
import { createReviewBridge } from "../src/up-reviews.ts";
import { directoryNow, teamDirectory } from "../src/up-serve-workers.ts";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { force: true, recursive: true });
});
const author = { kind: "user", id: "priya.user" } as const;
const reviewer = { kind: "user", id: "dev.user" } as const;
const github = { kind: "github", login: "reviewer", id: 98 } as const;
const tailnet = { kind: "tailnet", login: "priya@example.test", id: "123" } as const;
const slackId = { kind: "slack", team: TEAM, user: PRIYA } as const;
const admin = { kind: "user", id: "admin.user" } as const;
const origin = "https://factory.example.test";

async function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), "sf-p2-31-"));
  directories.push(stateDir);
  const t = await setup({
    engine: { directory: { ...teamDirectory, domain: peopleDirectoryDomain() } },
    docs: [
      {
        file: ".factory/workflows/people.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "WorkflowTemplate",
          metadata: { name: "people", version: 1 },
          extends: "dev.issue-to-pr@1",
          spec: {
            approvals: {
              review: {
                approvers: { resolver: "codeowners", fallback: "role:approver" },
              },
            },
          },
        },
      },
    ],
  });
  // CoreSource reads approval expiry against Date.now(), so anchor the fixture clock to now.
  t.clock.now = Date.now();
  let n = 0;
  async function manage(body: TeamCommand) {
    expect(
      (
        await t.engine.core.handle({
          key: `dir${++n}`,
          stream: "directory",
          actor: admin,
          body: { ...body, authenticatedBy: { kind: "owner_socket" } },
        })
      ).ok,
    ).toBe(true);
  }
  await manage({
    kind: "initialize",
    id: admin.id,
    github: { kind: "github", login: "admin", id: 1 },
  });
  await manage({
    kind: "add_user",
    user: { id: author.id, roles: ["approver", "requester"], identities: [tailnet] },
  });
  await manage({
    kind: "add_user",
    user: { id: reviewer.id, roles: ["approver"], identities: [github, { ...slackId, user: DEV }] },
  });
  const policies = blobPolicies(t.blobs);
  const source = await coreSource(t.store, { owner: admin, policies });
  const directory = directoryNow(t.store, admin);
  const posts: { url: URL; request: RequestInit }[] = [];
  const transport: NotificationTransport = async (url, request) => {
    posts.push({ url, request });
    if (url.pathname.endsWith("conversations.open"))
      return Response.json({ ok: true, channel: { id: "D001" } });
    return Response.json({ ok: true, ts: "1.1", channel: "D001" });
  };
  const opts: PeopleOptions = {
    stateDir,
    webBaseUrl: origin,
    owner: admin,
    source,
    policies,
    directory,
    coordinator: t.coordinator,
    slack: {
      appToken: "test-token-app",
      botToken: "test-token-bot",
      team: TEAM,
      intake: { sources: [] },
      webSocket: () => {
        throw Error("Unexpected socket");
      },
      writeLink: (cmd) => t.engine.core.handle(cmd),
    },
    now: () => t.clock.now,
    transport,
    onWarning: () => {},
  };
  const submit = async (dedupeKey?: string) => {
    const id = await t.submit({
      workflow: "people",
      requester: author,
      ...(dedupeKey && { dedupeKey }),
    });
    await t.drain();
    await source.sync();
    return id;
  };
  return { opts, t, manage, source, directory, posts, submit };
}
function linkPost(
  people: Awaited<ReturnType<typeof wirePeople>>,
  form: Record<string, string>,
  caller: Parameters<NonNullable<typeof people.link>>[1] = { actor: author, proof: tailnet },
) {
  if (!people.link) throw Error("missing link route");
  return people.link(
    new Request(`${origin}/link`, {
      method: "POST",
      headers: { origin },
      body: new URLSearchParams(form),
    }),
    caller,
  );
}
async function redeem(people: Awaited<ReturnType<typeof wirePeople>>, code: string) {
  const preview = await linkPost(people, { code });
  if (!preview.ok) return preview;
  const confirm = (await preview.text()).match(/name="confirm" value="([^"]+)"/)?.[1];
  if (!confirm) throw Error("missing confirmation");
  return linkPost(people, { confirm });
}
async function issue(people: Awaited<ReturnType<typeof wirePeople>>, now: number) {
  const answer = await people.slack?.handle(slashCommand(PRIYA, "link"), now);
  const code =
    answer?.ack && String(answer.payload?.text).match(/\*([A-Z0-9]{5}-[A-Z0-9]{5})\*/)?.[1];
  if (!code) throw Error("missing Slack code");
  return code;
}

it("uses a shared custom slash command for help, account linking and the link form", async () => {
  const { opts, t } = await fixture();
  if (!opts.slack) throw Error("Missing Slack fixture");
  opts.slack.intake = {
    sources: ["one", "two"].map((id) => ({
      id,
      type: "slack.command",
      workflow: "people",
      filter: { repo: `acme/${id}`, command: "/helper" },
    })),
  };
  const people = await wirePeople(opts);
  const send = async (text: string) => {
    const envelope = slashCommand(PRIYA, text);
    envelope.payload.command = "/helper";
    const ack = await people.slack?.handle(envelope, t.clock.now);
    return ack?.ack && String(ack.payload?.text);
  };
  expect(await send("help")).toContain("/helper link");
  const page = await people.link?.(new Request(`${origin}/link`), {
    actor: author,
    proof: tailnet,
  });
  expect(await page?.text()).toContain("Code from /helper link");
  const code = String(await send("link")).match(/\*([A-Z0-9]{5}-[A-Z0-9]{5})\*/)?.[1];
  if (!code) throw Error("Missing Slack code");
  expect((await redeem(people, code)).status).toBe(200);
});

it("advertises the external origin while checking link forms against the listener origin", async () => {
  const { opts, t } = await fixture();
  const listenerOrigin = "https://listener.example.test";
  opts.linkAuthOrigin = listenerOrigin;
  const people = await wirePeople(opts);
  const answer = await people.slack?.handle(slashCommand(PRIYA, "link"), t.clock.now);
  const text = String(answer?.ack && answer.payload?.text);
  expect(text).toContain(`${origin}/link`);
  const code = text.match(/\*([A-Z0-9]{5}-[A-Z0-9]{5})\*/)?.[1];
  if (!code || !people.link) throw Error("missing link code or route");
  const post = (requestOrigin: string) =>
    people.link?.(
      new Request(`${listenerOrigin}/link`, {
        method: "POST",
        headers: { origin: requestOrigin },
        body: new URLSearchParams({ code }),
      }),
      { actor: author, proof: tailnet },
    );
  expect((await post(origin))?.status).toBe(403);
  expect((await post(listenerOrigin))?.status).toBe(200);
});

it("persists single-use Slack codes and failed redemptions, and records a self-binding", async () => {
  const { opts, t, directory } = await fixture();
  const p = await wirePeople(opts);
  const code = await issue(p, t.clock.now);
  expect(readFileSync(join(opts.stateDir, "slack-links.json"), "utf8")).not.toContain(code);
  const reopened = await wirePeople(opts);
  for (let i = 0; i < 5; i++) expect((await redeem(reopened, "invalid")).status).toBe(400);
  expect((await redeem(await wirePeople(opts), code)).status).toBe(429);
  t.clock.now += 601000;
  const next = await issue(reopened, t.clock.now);
  const recovered = await wirePeople(opts);
  expect((await redeem(recovered, code)).status).toBe(400);
  expect((await redeem(recovered, next)).status).toBe(200);
  expect((await directory()).resolve(slackId)).toEqual(author);
  expect((await redeem(recovered, next)).status).toBe(400);
  expect(
    (await t.events()).filter((e) => e.type === "user.identity_bound").at(-1)?.payload,
  ).toMatchObject({ id: author.id, provedBy: "link", identity: slackId });
});

it("shows the Slack account and workspace before a single-use confirmation binds it", async () => {
  const { opts, t, directory, manage } = await fixture();
  const second = { ...tailnet, id: "124", login: "dev@example.test" };
  await manage({ kind: "bind_identity", id: reviewer.id, identity: second });
  const people = await wirePeople(opts);
  const code = await issue(people, t.clock.now);
  const response = await linkPost(people, { code });
  expect(response.status).toBe(200);
  expect((await directory()).resolve(slackId)).not.toEqual(author);
  const page = await response.text();
  for (const label of [PRIYA, PRIYA.toLowerCase(), TEAM, "acme-test"])
    expect(page).toContain(label);
  const confirm = page.match(/name="confirm" value="([^"]+)"/)?.[1];
  if (!confirm) throw Error("missing confirmation");
  const reopened = await wirePeople(opts);
  expect((await linkPost(reopened, { code })).status).toBe(400);
  expect((await linkPost(reopened, { confirm }, { actor: reviewer, proof: second })).status).toBe(
    400,
  );
  expect((await directory()).resolve(slackId)).not.toEqual(author);
  expect((await linkPost(reopened, { confirm })).status).toBe(200);
  expect((await directory()).resolve(slackId)).toEqual(author);
  expect((await linkPost(reopened, { confirm })).status).toBe(400);
});

it("excludes the web requester on all three channels after their Slack identity moves", async () => {
  const { opts, t, manage, submit, source, directory, posts } = await fixture();
  const people = await wirePeople(opts);
  expect((await redeem(people, await issue(people, t.clock.now))).status).toBe(200);
  const run = await submit();
  const detail = await source.getRun(run);
  const approval = detail?.approvals?.at(-1);
  if (!approval) throw Error("missing approval");
  const { approvalId, bindsTo } = approval;
  const action = { kind: "decide", decision: "approve", approvalId, bindsTo } as const;
  const own = await t.coordinator.act(run, action, author, "own-web", {
    channel: "web",
    authenticatedBy: tailnet,
  });
  expect(own).toMatchObject({ ok: false, error: { code: "separation_of_duties" } });
  await manage({ kind: "unbind_identity", id: author.id, identity: slackId });
  await manage({ kind: "bind_identity", id: reviewer.id, identity: slackId });
  const head = (await t.view(run)).artifacts.change?.git?.commit;
  const warnings: string[] = [];
  const review = {
    id: 42,
    state: "APPROVED",
    commit_id: head,
    user: { login: github.login, id: github.id, type: "User" },
  };
  const poller = createReviewBridge({
    runs: t.engine,
    get: async (path) => Response.json(path.includes("/comments?") ? [] : [review]),
    coordinator: t.coordinator,
    directory,
    onWarning: (msg) => warnings.push(msg),
  });
  expect(await poller.poll()).toBe(0);
  expect(warnings.join(" ")).toMatch(/separation of duties|excluded/i);
  const value = encodeCardValue({ v: 1, run, approval: approvalId, bindsTo });
  await people.slack?.handle(approveClick(PRIYA, value), t.clock.now);
  await people.slack?.idle();
  expect(posts.at(-1)?.request.body).toMatch(/separation of duties|excluded/i);
  expect((await t.view(run)).approvals[approvalId]?.decisions).toHaveLength(0);
  // An independent approver's tap can close the same approval.
  await manage({ kind: "bind_identity", id: admin.id, identity: { ...slackId, user: "UADMIN" } });
  await people.slack?.handle(approveClick("UADMIN", value), t.clock.now);
  await people.poll();
  expect(posts.at(-1)?.url.pathname).toBe("/api/chat.update");
  expect(posts.at(-1)?.request.body).toContain("Approved by");
});

it("recovers a Slack vote when the coordinator committed before the outbox could checkpoint it", async () => {
  const { opts, source, submit, posts, t } = await fixture();
  const run = await submit();
  const approval = (await source.getRun(run))?.approvals?.at(-1);
  if (!approval) throw Error("Missing approval");
  let crash = true;
  const options: PeopleOptions = {
    ...opts,
    coordinator: {
      ...opts.coordinator,
      async act(...args) {
        const result = await opts.coordinator.act(...args);
        if (crash) {
          expect(result.ok).toBe(true);
          return { ok: false, error: { code: "act_failed", message: "synthetic lost receipt" } };
        }
        return result;
      },
    },
  };
  const people = await wirePeople(options);
  const click = approveClick(
    DEV,
    encodeCardValue({
      v: 1,
      run,
      approval: approval.approvalId,
      bindsTo: approval.bindsTo,
    }),
  );
  expect(await people.slack?.handle(click, t.clock.now)).toMatchObject({ ack: false });
  // No replay before the simulated process dies.
  await people.stop();
  expect(posts.filter(({ url }) => url.pathname.endsWith("chat.update"))).toHaveLength(0);
  crash = false;
  t.clock.now += 10_000;
  const restarted = await wirePeople(options);
  await restarted.poll();
  expect((await t.events(run)).filter((e) => e.type === "approval.decided")).toHaveLength(1);
  const updates = posts.filter(({ url }) => url.pathname.endsWith("chat.update"));
  expect(updates).toHaveLength(1);
  expect(updates[0]?.request.body).toContain("Approved by");
  await restarted.stop();
});

for (const recovery of [
  "found",
  "missing",
  "missing_scope",
  "network_failure",
  "unsent",
] as const) {
  it(`handles a ${recovery} Slack post reservation across restart`, async () => {
    const { opts, t, submit } = await fixture();
    const calls: string[] = [];
    const posts: Record<string, unknown>[] = [];
    const warnings: string[] = [];
    let mono = 100;
    let crashed = false;
    const options: PeopleOptions = {
      ...opts,
      monotonic: () => mono,
      onWarning: (message) => warnings.push(message),
      async transport(url, request) {
        const method = url.pathname.split("/").at(-1) as string;
        calls.push(method);
        switch (method) {
          case "conversations.open":
            return recovery === "unsent" && !crashed
              ? new Response(null, { status: 503 })
              : Response.json({ ok: true, channel: { id: "D001" } });
          case "conversations.history":
            expect(url.searchParams.get("channel")).toBe("D001");
            if (recovery === "missing_scope") return Response.json({ ok: false, error: recovery });
            if (recovery === "network_failure") throw Error("synthetic network failure");
            return Response.json({
              ok: true,
              messages: recovery === "found" ? [{ ...posts[0], ts: "1.1" }] : [],
            });
          case "chat.postMessage":
            posts.push(JSON.parse(String(request.body)));
            return crashed
              ? Response.json({ ok: true, channel: "D001", ts: "1.1" })
              : new Response(null, { status: 503 });
          default:
            throw Error(`Unexpected Slack method ${method}`);
        }
      },
    };
    const first = await wirePeople(options);
    await submit();
    await first.poll();
    expect(posts).toHaveLength(recovery === "unsent" ? 0 : 1);
    await first.stop();

    const before = calls.length;
    t.clock.now += 600_000;
    mono += 100;
    crashed = true;
    let restored = await wirePeople(options);
    if (recovery === "unsent") {
      await restored.poll();
      expect(calls.slice(before)).toEqual(["conversations.open", "chat.postMessage"]);
      expect(posts).toHaveLength(1);
      await restored.stop();
      return;
    }
    mono += 119_999;
    await restored.poll();
    expect(calls).toHaveLength(before);
    mono++;
    await restored.poll();
    expect(calls[before]).toBe("conversations.history");
    if (recovery === "missing") {
      expect(posts).toHaveLength(2);
      expect(posts[1]).toEqual(posts[0]);
    } else {
      expect(posts).toHaveLength(1);
    }
    if (recovery === "network_failure") {
      t.clock.now += 60_000;
      await restored.poll();
      // A restart must preserve the two failed lookups and start another ambiguity hold.
      await restored.stop();
      restored = await wirePeople(options);
      mono += 120_000;
      t.clock.now += 60_000;
      await restored.poll();
      expect(calls.slice(before)).toEqual(Array(3).fill("conversations.history"));
    }
    if (recovery === "network_failure" || recovery === "missing_scope") {
      const read = () =>
        JSON.parse(readFileSync(join(opts.stateDir, "people-outbox.json"), "utf8"));
      expect(read().pending).toEqual([
        expect.objectContaining({
          lookupFailures: recovery === "network_failure" ? 3 : 1,
          unsettled: expect.objectContaining({
            code: "outcome_unknown",
            error: recovery === "network_failure" ? "network" : "missing_scope",
          }),
        }),
      ]);
      expect(warnings.join(" ")).toContain("needs review");
      const checked = calls.length;
      t.clock.now += 600_000;
      mono += 120_000;
      await restored.stop();
      restored = await wirePeople(options);
      mono += 120_000;
      await restored.poll();
      expect(calls).toHaveLength(checked);
    }
    await restored.stop();
  });
}

it("restarts pending Slack, encrypted push and signed webhook deliveries with the same webhook ids", async () => {
  const { opts, t, submit } = await fixture();
  await submit("historical-approval");
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const calls: { host: string; method: string; id: string | null; body: RequestInit["body"] }[] =
    [];
  let healthy = false;
  const options: PeopleOptions = {
    ...opts,
    push: {
      subject: "mailto:test@example.test",
      privateKey: await crypto.subtle.exportKey("jwk", keys.privateKey),
    },
    routes: [{ kinds: ["approval"], channels: ["web_push", "slack"] }],
    webhooks: [
      { id: "test", endpoint: "https://hook.example.test/run", secret: new Uint8Array(32).fill(1) },
    ],
    transport: async (url, init) => {
      calls.push({
        host: url.host,
        method: url.pathname,
        id: new Headers(init.headers).get("webhook-id"),
        body: init.body,
      });
      if (healthy && url.pathname.endsWith("conversations.open"))
        return Response.json({ ok: true, channel: { id: "D001" } });
      return healthy
        ? Response.json({ ok: true, channel: "D001", ts: "1.1" })
        : new Response(null, { status: 503 });
    },
  };
  const first = await wirePeople(options);
  await first.push?.subscriptions.put(reviewer.id, {
    endpoint: "https://push.example.test/sub",
    keys: receiver,
  });
  await first.poll();
  expect(calls).toHaveLength(0);
  const run = await submit();
  await Promise.all([first.poll(), first.poll()]);
  const before = calls.splice(0);
  expect(new Set(before.map((c) => c.host))).toEqual(
    new Set(["slack.com", "push.example.test", "hook.example.test"]),
  );
  const webhooks = before.filter((c) => c.id);
  const events = await t.events(run);
  expect(webhooks).toHaveLength(
    events.filter((e) => e.type === "run.created" || e.type === "run.status_changed").length,
  );
  const reopened = await wirePeople(options);
  expect(reopened.push?.vapid.publicKey).toBe(first.push?.vapid.publicKey);
  await reopened.poll();
  expect(calls).toHaveLength(0);
  t.clock.now += 1001;
  healthy = true;
  await reopened.poll();
  expect(calls.filter((c) => c.id)).toEqual(webhooks);
  expect(calls.find((c) => c.method.endsWith("chat.postMessage"))?.body).toContain(
    "factory.approve",
  );
  expect(calls.find((c) => c.host === "push.example.test")?.body).toBeInstanceOf(Uint8Array);
  calls.length = 0;
  await (await wirePeople(options)).poll();
  expect(calls).toHaveLength(0);
});

const destination = {
  id: "state",
  url: "https://hook.example.test/run",
  secret: new TextEncoder().encode("test-token-state-webhook"),
};

it("accepts configured webhook URLs as the only destination", async () => {
  const { opts, submit, posts } = await fixture();
  const { slack: _slack, ...base } = opts;
  const people = await wirePeople({ ...base, webhooks: [destination] });
  try {
    await people.start();
    await submit();
    await until(
      () => posts.some((p) => p.url.href === destination.url),
      "configured webhook",
      5000,
    );
  } finally {
    await people.stop();
  }
});

it("starts webhook-only notifications and retries every transition across a ten-minute outage and restart", async () => {
  const { opts, t, submit } = await fixture();
  const { slack: _slack, ...base } = opts;
  const attempts = new Map<string, { at: number; body: string }[]>();
  const accepted: string[] = [];
  const begin = t.clock.now;
  const options: PeopleOptions = {
    ...base,
    webhooks: [destination],
    transport: async (url, request) => {
      expect(url.href).toBe(destination.url);
      const id = new Headers(request.headers).get("webhook-id");
      if (!id || !(request.body instanceof Uint8Array)) throw Error("missing webhook");
      const seen = attempts.get(id) ?? [];
      seen.push({ at: t.clock.now, body: new TextDecoder().decode(request.body) });
      attempts.set(id, seen);
      const up = t.clock.now >= begin + 600_000;
      if (up) accepted.push(id);
      return new Response(null, { status: up ? 204 : 503 });
    },
  };
  let people = await wirePeople(options);
  try {
    await people.start();
    const run = await submit();
    await until(() => attempts.size > 0, "automatic webhook delivery", 10_000);
    for (let seconds = 0; seconds <= 660; seconds++) {
      t.clock.now = begin + seconds * 1000;
      if (seconds === 300) {
        await people.stop();
        people = await wirePeople(options);
      }
      await people.poll();
    }
    const events = (await t.events(run)).filter(
      (e) => e.type === "run.created" || e.type === "run.status_changed",
    );
    const deliveries = events.map((e) => runWebhookDelivery(destination.id, e));
    for (const delivery of deliveries) {
      if (!delivery) throw Error("missing expected state change");
      expect(attempts.get(delivery.id)?.[0]?.body).toBe(delivery.body);
    }
    expect(attempts.size).toBe(events.length);
    expect(accepted.toSorted()).toEqual([...attempts.keys()].sort());
    for (const calls of attempts.values()) {
      expect(calls.length).toBeGreaterThan(5);
      expect(new Set(calls.map((c) => c.body)).size).toBe(1);
      let previous = begin;
      for (const call of calls) {
        expect(call.at - previous).toBeLessThanOrEqual(60_000);
        previous = call.at;
      }
    }
  } finally {
    await people.stop();
  }
}, 30_000);

it("retains failed webhook rows and their delivery ids for the operator after a day", async () => {
  const { opts, t, submit } = await fixture();
  const { slack: _slack, ...base } = opts;
  const options = {
    ...base,
    webhooks: [destination],
    transport: async () => new Response(null, { status: 503 }),
  };
  const first = await wirePeople(options);
  await submit();
  await first.poll();
  const read = () => JSON.parse(readFileSync(join(opts.stateDir, "people-outbox.json"), "utf8"));
  const ids = read().pending.map((r: { job: { delivery: { id: string } } }) => r.job.delivery.id);
  expect(ids.length).toBeGreaterThan(0);
  t.clock.now += 86_399_000;
  await first.poll();
  expect(read().pending).toHaveLength(ids.length);
  t.clock.now += 60_000;
  await (await wirePeople(options)).poll();
  expect(read().pending).toHaveLength(0);
  const dead = read().deadLetters;
  expect(dead.map((row: { delivery: { id: string } }) => row.delivery.id)).toEqual(ids);
  expect(dead[0]).toMatchObject({
    destination: destination.id,
    error: { code: "webhook_http", status: 503 },
  });
});

it("delivers a new approval while a destination with 100 pending rows is still waiting", async () => {
  const { opts, submit, posts } = await fixture();
  const path = join(opts.stateDir, "people-outbox.json");
  const backlog = Array.from({ length: 100 }, (_, i) => ({
    job: {
      kind: "webhook",
      destination: destination.id,
      delivery: { id: `msg_backlog_${i}`, body: "{}" },
    },
    attempt: 0,
    due: 0,
  }));
  writeFileSync(path, JSON.stringify({ active: {}, pending: backlog }));
  const wait = Promise.withResolvers<void>();
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const checkpoints = new Set<string>();
  const people = await wirePeople({
    ...opts,
    webhooks: [destination],
    transport: async (url, request) => {
      if (url.href !== destination.url) return opts.transport(url, request);
      calls++;
      maxActive = Math.max(maxActive, ++active);
      checkpoints.add(readFileSync(path, "utf8"));
      await wait.promise;
      active--;
      return new Response(null, { status: 204 });
    },
  });
  const pending = people.poll();
  let next: Promise<void> | undefined;
  try {
    await until(() => calls > 0, "first webhook attempt", 5000);
    await submit();
    next = people.poll();
    await until(
      () => posts.some((p) => String(p.request.body).includes("factory.approve")),
      "Slack approval",
      3000,
    );
  } finally {
    wait.resolve();
    await Promise.all([pending, next]);
  }
  expect(calls).toBeGreaterThanOrEqual(100);
  expect(maxActive).toBe(1);
  expect(checkpoints.size).toBeLessThan(12);
}, 20_000);

it("checkpoints a batch of webhook rows without rewriting state for each attempt", async () => {
  const { opts, submit } = await fixture();
  const snapshots = new Set<string>();
  const people = await wirePeople({
    ...opts,
    routes: [],
    webhooks: [destination],
    transport: async () => {
      snapshots.add(readFileSync(join(opts.stateDir, "people-outbox.json"), "utf8"));
      return new Response(null, { status: 204 });
    },
  });
  await submit();
  await people.poll();
  expect(snapshots.size).toBe(1);
});

it("uses one Socket Mode connection for mentions, slash commands and card taps", async () => {
  const { opts, manage, t, posts } = await fixture();
  await manage({ kind: "bind_identity", id: author.id, identity: slackId });
  const socket = await fakeSocketModeServer();
  if (!opts.slack) throw Error("missing Slack configuration");
  const people = await wirePeople({
    ...opts,
    slack: {
      ...opts.slack,
      webSocket: (url) => new WebSocket(url),
      intake: {
        sources: [
          {
            id: "cmd",
            type: "slack.command",
            workflow: "people",
            filter: { repo: "acme/app", command: "/helper" },
          },
          {
            id: "mention",
            type: "slack.app_mention",
            workflow: "people",
            filter: { repo: "acme/app" },
          },
        ],
      },
    },
    transport: (url, request) =>
      url.pathname.endsWith("apps.connections.open")
        ? Promise.resolve(Response.json({ ok: true, url: socket.url() }))
        : opts.transport(url, request),
  });
  try {
    await people.start();
    await until(() => socket.connections.length === 1, "Socket Mode connection", 15_000);
    const connection = socket.connections[0];
    if (!connection) throw Error("missing socket");
    const tap = approveClick(
      PRIYA,
      encodeCardValue({
        v: 1,
        run: "closed",
        approval: "approval",
        bindsTo: [{ name: "change", hash: `sha256:${"0".repeat(64)}` }],
      }),
    );
    const task = slashCommand(PRIYA, "fix the wrapper");
    task.payload.command = "/helper";
    for (const envelope of [appMention(PRIYA, "fix the parser"), task, tap]) {
      connection.send(envelope);
      await until(
        () => connection.received.some((r) => r.envelope_id === envelope.envelope_id),
        "acknowledgement",
        15_000,
      );
    }
    expect(socket.connections).toHaveLength(1);
    expect(posts.at(-1)?.request.body).toContain("no longer waiting");
    const records = (await t.events())
      .filter((e) => e.type === "intake.event_received")
      .map((e) => [e.payload.sourceId, e.payload.outcome]);
    expect(records).toEqual([
      ["cmd", "ignored"],
      ["mention", "matched"],
      ["cmd", "matched"],
      ["mention", "ignored"],
    ]);
  } finally {
    await people.stop();
    await socket.close();
  }
}, 60_000);

it("uses the current Slack triage subject in an approval DM without rewriting intake", async () => {
  const { opts, t, posts, source } = await fixture();
  if (!opts.slack) throw Error("Missing Slack fixture");
  opts.slack.threads = { bot: "U100", bound: () => false };
  const title = "Check the batch total";
  const people = await wirePeople(opts);
  await people.poll();
  const id = await t.submit({
    workflow: "people",
    requester: author,
    source: { type: "slack.app_mention", externalId: "Ev100", deliveryId: "slack:Ev100" },
    title: "Can you do that?",
  });
  await t.drain();
  await source.sync();
  const inbox = source.inbox.bind(source);
  source.inbox = async () => (await inbox()).map((item) => ({ ...item, title }));
  await people.poll();
  await people.stop();
  const dm = posts.find((p) => p.url.pathname.endsWith("chat.postMessage"));
  expect(String(dm?.request.body)).toContain(title);
  expect(String(dm?.request.body)).toContain("factory.approve");
  expect((await t.view(id)).workItem.title).toBe("Can you do that?");
});
