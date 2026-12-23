import { join } from "node:path";
import type { ApprovalInboxItem, Principal } from "@agentrail/contracts";
import {
  createPushIntake,
  openPushAdmissionStore,
  type PushIntakeOptions,
} from "@agentrail/intake";
import {
  createFilePushSubscriptions,
  createVapidSigner,
  createWebhookSender,
  createWebPushNotifier,
  type NotificationChannel,
  type NotificationRoute,
  type NotificationTransport,
  type PushSubscriptions,
  type VapidSigner,
  type WebhookSender,
} from "@agentrail/notify";
import type { PolicyBook, ReadModelSource } from "@agentrail/server";
import {
  type ApprovalLookup,
  createSlackApp,
  createSocketModeClient,
  runUrl,
  type SlackApprovalVote,
  slackWebApi,
  submitSlackVote,
  systemClock,
  type WebSocketLike,
} from "@agentrail/slack";
import type { Coordinator, DirectoryView, Result } from "@agentrail/workflow";
import { type LinkWriter, peopleLinks } from "./up-people-links.ts";
import { peopleOutbox } from "./up-people-outbox.ts";

export { peopleDirectoryDomain } from "./up-people-links.ts";
export type PeoplePush = {
  publicKey: string;
  vapid: VapidSigner;
  subscriptions: PushSubscriptions;
};
export type PeopleOptions = {
  stateDir: string;
  owner: Principal;
  webBaseUrl: string;
  /** Listener origin used to check Slack account-link form submissions. */
  linkAuthOrigin?: string;
  source: ReadModelSource & { sync?: () => Promise<number> };
  policies?: PolicyBook;
  directory: () => DirectoryView | Promise<DirectoryView>;
  coordinator: Pick<Coordinator, "act" | "recordIntake" | "submitWorkItem">;
  transport: NotificationTransport;
  slack?: {
    team: string;
    threads?: NonNullable<Parameters<typeof createSlackApp>[0]["threads"]>;
    appToken: string;
    botToken: string;
    intake: PushIntakeOptions;
    webSocket: (url: string) => WebSocketLike;
    writeLink: LinkWriter;
  };
  push?: Parameters<typeof createVapidSigner>[0];
  /** Replay history for newly configured notification destinations. Defaults to false. */
  backfill?: boolean;
  routes?: readonly NotificationRoute[];
  webhooks?: readonly ({ id: string; secret: Uint8Array } & (
    | { url: string }
    | { endpoint: string }
  ))[];
  now?: () => number;
  monotonic?: () => number;
  onWarning: (message: string) => void;
};

/** Interactions, DMs and thread cards must all use the same live Inbox projection. */
export function approvalLookup(source: PeopleOptions["source"]): ApprovalLookup {
  return async (run, id) => {
    await source.sync?.();
    return (await source.inbox()).find(
      (i): i is ApprovalInboxItem =>
        i.kind === "approval" && i.run.id === run && i.approval.approvalId === id,
    );
  };
}

/** Construct after coordinator admission. Start once listeners are ready and await stop before releasing the store. */
export async function wirePeople(options: PeopleOptions) {
  const { stateDir, source, transport, slack } = options;
  const approvals = approvalLookup(source);
  const now = options.now ?? Date.now;
  const vapid = options.push && (await createVapidSigner(options.push));
  const push: PeoplePush | undefined = vapid && {
    vapid,
    publicKey: vapid.publicKey,
    subscriptions: createFilePushSubscriptions(join(stateDir, "push-subscriptions.json")),
  };
  const notifier = push && createWebPushNotifier({ ...push, transport });
  const webhooks = new Map<string, WebhookSender>();
  for (const hook of options.webhooks ?? []) {
    if (webhooks.has(hook.id)) throw Error("Duplicate webhook destination");
    webhooks.set(
      hook.id,
      await createWebhookSender({
        endpoint: "url" in hook ? hook.url : hook.endpoint,
        secret: hook.secret,
        transport,
      }),
    );
  }
  function slackApp(config: NonNullable<PeopleOptions["slack"]>) {
    const sources = config.intake.sources.filter(
      (s) => s.type.startsWith("slack.") && s.filter?.transport !== "webhook",
    );
    const intake = createPushIntake({ ...config.intake, sources });
    if (!intake.ok) throw Error(intake.error.join(", "));
    // One app owns help and linking across all repository routes. Preserve
    // the default for mention-only apps and apps with several slash commands.
    const commands = new Set(
      sources.filter((s) => s.type === "slack.command").map((s) => s.filter?.command),
    );
    const [configured] = commands;
    const command = commands.size === 1 && typeof configured === "string" ? configured : "/factory";
    if (!/^\/[^\s<>`]{1,31}$/u.test(command))
      throw Error("Expected a Slack slash command of up to 32 characters");
    const admissions = openPushAdmissionStore(join(stateDir, "slack-admissions"));
    const links = peopleLinks(
      join(stateDir, "slack-links.json"),
      config.writeLink,
      now,
      new URL(options.linkAuthOrigin ?? options.webBaseUrl).origin,
      options.directory,
      command,
    );
    const web = slackWebApi({
      appToken: config.appToken,
      botToken: config.botToken,
      fetch: transport,
    });
    const app = createSlackApp({
      command,
      sources: sources.map((s) => s.id as string),
      teams: [config.team],
      ...(config.threads ? { threads: config.threads } : {}),
      clock: { ...systemClock, now },
      intake: intake.value,
      admissions,
      directory: options.directory,
      coordinator: options.coordinator,
      async recordVote(vote: SlackApprovalVote): Promise<Result<void>> {
        const result = await outbox.recordVote(vote);
        wake();
        return result;
      },
      links,
      web,
      webBaseUrl: options.webBaseUrl,
      onError: options.onWarning,
      approvals,
      async outcomes(run, id) {
        await source.sync?.();
        return (await source.getRun(run))?.approvals?.find((a) => a.approvalId === id);
      },
      isRestricted: (run) => (source.restrictedRun ? source.restrictedRun(run) : true),
    });
    const socket = createSocketModeClient({
      openConnection: web.openConnection,
      handle: app.handle,
      webSocket: config.webSocket,
      onEvent: (event) => {
        if (event.kind === "stopped" && event.reason !== "stopped") options.onWarning(event.reason);
      },
    });
    return {
      app,
      links,
      socket,
      web,
      async resume() {
        const result = await intake.value.resumePending(options.coordinator, admissions);
        if (!result.ok) throw Error(result.error.code);
      },
    };
  }
  const channel = slack && slackApp(slack);
  const channels: NotificationChannel[] = [
    ...(channel ? ["slack" as const] : []),
    ...(notifier ? ["web_push" as const] : []),
  ];
  const routes = options.routes ?? (channels.length ? [{ channels }] : []);
  if (routes.some((route) => route.channels.some((c) => !channels.includes(c))))
    throw Error("Notification route uses an unconfigured channel");
  const outbox = await peopleOutbox({
    path: join(stateDir, "people-outbox.json"),
    ...(options.backfill && { backfill: true }),
    source,
    owner: options.owner,
    directory: options.directory,
    ...(options.policies && { policies: options.policies }),
    routes,
    webhooks,
    now,
    ...(options.monotonic && { monotonic: options.monotonic }),
    warn: options.onWarning,
    async notify({ channel: kind, notification }) {
      const directory = await options.directory();
      const user = directory.user(notification.userId);
      if (directory.mode === "team" && user?.status !== "active") return { ok: true };
      if (kind === "web_push" && notifier) return notifier.deliver(notification);
      return { ok: false, error: { code: "channel_unconfigured" }, retryable: false };
    },
    ...(channel &&
      slack && {
        slack: {
          async resolve({ notification }) {
            const directory = await options.directory();
            const user = directory.user(notification.userId);
            const identity = user?.identities.find(
              (i) => i.kind === "slack" && i.team === slack.team,
            );
            if (
              (directory.mode === "team" && user?.status !== "active") ||
              identity?.kind !== "slack"
            )
              return { ok: true, value: undefined };
            return channel.web.openDm(identity.user);
          },
          lookup: channel.web.findMessage,
          async post({ item, notification }, conversation, key) {
            if (notification.ref) {
              return item.kind === "approval"
                ? channel.app.postApproval(conversation, item, key, {
                    restricted: true,
                    requestRef: notification.ref,
                  })
                : channel.web.postMessage({
                    channel: conversation,
                    deliveryKey: key,
                    text: `Restricted Inbox item: ${notification.ref}`,
                  });
            }
            if (item.kind === "approval") {
              // The outbox replays events without reading blobs. Use the current Inbox title
              // for this exact approval, retaining the queued bindings and delivery key.
              if (slack.threads && item.workItem.sourceType?.startsWith("slack.")) {
                const current = await approvals(item.run.id, item.approval.approvalId);
                if (current) item = { ...item, title: current.title };
              }
              return channel.app.postApproval(conversation, item, key);
            }
            return channel.web.postMessage({
              channel: conversation,
              deliveryKey: key,
              text: `Your factory Inbox has a ${item.kind.replaceAll("_", " ")} item: ${runUrl(options.webBaseUrl, item.run.id)}`,
            });
          },
          recordVote: (vote) => submitSlackVote(options.coordinator, vote),
          updateVote: channel.app.refreshApproval,
        },
      }),
  });
  if (channel) source.enableSlack?.();
  // Without the run configurations' approval policies the Inbox has no approval items to post
  // or push (P2-35): said once, at startup.
  if (!options.policies && routes.length)
    options.onWarning(
      "no approval policies were given, so approvals are neither posted to Slack nor pushed",
    );
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  const wake = () =>
    void outbox.wake().catch(() => options.onWarning("Could not process notification outbox"));
  let starting: Promise<void> | undefined;
  let stopped = false;
  async function start() {
    await channel?.resume();
    if (stopped) return;
    channel?.socket.start();
    if (!channel && !routes.length && !webhooks.size) return;
    unsubscribe = source.subscribe(wake);
    timer = setInterval(wake, 1000);
    timer.unref();
    wake();
  }
  return {
    push,
    slack: channel?.app,
    link: channel?.links.handle,
    resolveOpaqueRef: outbox.resolveOpaqueRef,
    poll: outbox.poll,
    start: () =>
      (starting ??= start().catch((error) => {
        starting = undefined;
        throw error;
      })),
    async stop() {
      stopped = true;
      unsubscribe?.();
      clearInterval(timer);
      await starting?.catch(() => {});
      await channel?.socket.stop();
      await channel?.app.idle();
      await outbox.stop();
    },
  };
}
