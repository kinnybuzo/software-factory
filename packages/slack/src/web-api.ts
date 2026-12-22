/**
 * The few Slack Web API methods the app calls, over an injected `fetch`. Tokens are passed per
 * client and never appear in errors: a failure names the method and Slack's error code only.
 *
 * Methods (https://docs.slack.dev/reference/methods/): `apps.connections.open` with the
 * app-level token (`xapp-…`) as a Bearer header; `chat.postMessage`, `chat.postEphemeral` and
 * updates, history, replies, reactions and thread status use the bot token.
 */

export type SlackApiResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      /** Slack's error code (`invalid_auth`, `ratelimited`), or `http_<status>`, or `network`. */
      error: string;
      /** From `Retry-After`, when Slack rate-limited the call. */
      retryAfterMs?: number;
    };

export type MessageRef = { channel: string; ts: string };
const DELIVERY_EVENT = "agentrail_factory_delivery";

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Carry opaque identifiers, never download links or file contents, through intake. */
export function slackFileIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((f) => object(f)?.id)
    .filter((id): id is string => typeof id === "string" && /^F[A-Z0-9]{2,30}$/.test(id))
    .slice(0, 9);
}

type ThreadMessage = {
  ts: string;
  text: string;
  user: string;
  bot: boolean;
  key?: string;
  files?: string[];
};

export interface SlackWebApi {
  /** A fresh Socket Mode WebSocket URL. */
  openConnection(): Promise<SlackApiResult<string>>;
  postMessage(message: {
    channel: string;
    text: string;
    blocks?: unknown[];
    deliveryKey?: string;
    thread_ts?: string;
    unfurl_links?: boolean;
    unfurl_media?: boolean;
  }): Promise<SlackApiResult<MessageRef>>;
  /** Staging a file never shares it. Persist these IDs before completing the batch. */
  stageFile?(filename: string, data: Uint8Array): Promise<SlackApiResult<string>>;
  shareFiles?(
    channel: string,
    root: string,
    files: { id: string; title: string }[],
  ): Promise<SlackApiResult<void>>;
  thread?(channel: string, root: string): Promise<SlackApiResult<ThreadMessage[]>>;
  reaction?(message: MessageRef, name: string, add: boolean): Promise<SlackApiResult<void>>;
  threadStatus?(channel: string, root: string, status: string): Promise<SlackApiResult<void>>;
  openDm(user: string): Promise<SlackApiResult<string>>;
  /** Find a factory delivery in the channel, from `oldest` (Unix milliseconds) onward. */
  findMessage(
    channel: string,
    deliveryKey: string,
    oldest: number,
  ): Promise<SlackApiResult<MessageRef | undefined>>;
  postEphemeral(message: {
    channel: string;
    user: string;
    text: string;
  }): Promise<SlackApiResult<void>>;
  update(message: MessageRef & { text: string; blocks?: unknown[] }): Promise<SlackApiResult<void>>;
}

export type SlackWebApiOptions = {
  /** The app-level token, for `apps.connections.open` only. */
  appToken?: string;
  /** The bot token, for messages. */
  botToken: string;
  /** Default `https://slack.com/api/`. Tests point it at a fake on 127.0.0.1. */
  baseUrl?: string;
  fetch?: (url: URL, request: RequestInit) => Promise<Response>;
  /** Per-call timeout. Default 10 s. */
  timeoutMs?: number;
};

/** Error codes for which retrying with the same token can't help. */
export const PERMANENT_AUTH_ERRORS: ReadonlySet<string> = new Set([
  "invalid_auth",
  "not_authed",
  "not_allowed_token_type",
  "token_revoked",
  "token_expired",
  "account_inactive",
  "missing_args",
]);

export function slackWebApi(options: SlackWebApiOptions): SlackWebApi & {
  identity(): Promise<SlackApiResult<Record<string, unknown>>>;
  fileInfo(id: string): Promise<SlackApiResult<Record<string, unknown>>>;
} {
  const base = new URL(options.baseUrl ?? "https://slack.com/api/");
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const call = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function request(
    method: string,
    token: string,
    input: {
      form?: URLSearchParams;
      body?: Record<string, unknown>;
      query?: Record<string, string>;
    } = {},
  ): Promise<SlackApiResult<Record<string, unknown>>> {
    const { body, query } = input;
    const url = new URL(method, base);
    if (query) url.search = new URLSearchParams(query).toString();
    let response: Response;
    try {
      response = await call(url, {
        method: query ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": body
            ? "application/json; charset=utf-8"
            : "application/x-www-form-urlencoded",
        },
        ...(body
          ? { body: JSON.stringify(body) }
          : input.form
            ? { body: input.form.toString() }
            : {}),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { ok: false, error: "network" };
    }
    const retryAfter = Number(response.headers.get("retry-after"));
    const retryAfterMs =
      Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 3600) * 1000 : undefined;
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      json = undefined;
    }
    const data = object(json);
    if (response.status === 429)
      return { ok: false, error: "ratelimited", ...(retryAfterMs ? { retryAfterMs } : {}) };
    if (!response.ok)
      return {
        ok: false,
        error: `http_${response.status}`,
        ...(retryAfterMs ? { retryAfterMs } : {}),
      };
    if (!data) return { ok: false, error: "invalid_response" };
    if (data.ok !== true)
      return {
        ok: false,
        error:
          typeof data.error === "string" && /^[a-z_]{1,64}$/.test(data.error)
            ? data.error
            : "unknown",
      };
    return { ok: true, value: data };
  }

  return {
    identity: () => request("auth.test", options.botToken),
    fileInfo: (file: string) => request("files.info", options.botToken, { query: { file } }),
    async openConnection() {
      if (!options.appToken) return { ok: false, error: "not_authed" };
      const result = await request("apps.connections.open", options.appToken);
      if (!result.ok) return result;
      const url = result.value.url;
      return typeof url === "string" ? { ok: true, value: url } : { ok: false, error: "no_url" };
    },
    async postMessage({ deliveryKey = crypto.randomUUID(), ...message }) {
      const result = await request("chat.postMessage", options.botToken, {
        body: {
          ...message,
          metadata: { event_type: DELIVERY_EVENT, event_payload: { delivery_key: deliveryKey } },
        },
      });
      if (!result.ok) return result;
      const { channel, ts } = result.value;
      return typeof channel === "string" && typeof ts === "string"
        ? { ok: true, value: { channel, ts } }
        : { ok: false, error: "no_ts" };
    },
    async stageFile(filename, data) {
      const ticket = await request("files.getUploadURLExternal", options.botToken, {
        form: new URLSearchParams({ filename, length: String(data.byteLength) }),
      });
      if (!ticket.ok) return ticket;
      const { file_id: id, upload_url: raw } = ticket.value;
      if (
        typeof id !== "string" ||
        !/^F[A-Z0-9]{2,30}$/.test(id) ||
        typeof raw !== "string" ||
        !URL.canParse(raw)
      )
        return { ok: false, error: "invalid_response" };
      const url = new URL(raw);
      if (
        url.origin !== "https://files.slack.com" ||
        url.username ||
        url.password ||
        !url.pathname.startsWith("/upload/")
      )
        return { ok: false, error: "invalid_upload_url" };
      // Only the signed URL authorizes this leg. Never forward the bot token or follow a redirect.
      try {
        const response = await call(url, {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/octet-stream" },
          body: new Uint8Array(data),
          signal: AbortSignal.timeout(timeoutMs),
        });
        await response.body?.cancel();
        if (!response.ok) return { ok: false, error: "upload_failed" };
      } catch {
        return { ok: false, error: "network" };
      }
      return { ok: true, value: id };
    },
    async shareFiles(channel, root, files) {
      const r = await request("files.completeUploadExternal", options.botToken, {
        body: { channel_id: channel, thread_ts: root, files },
      });
      return r.ok ? { ok: true, value: undefined } : r;
    },
    async thread(channel, root) {
      const messages: ThreadMessage[] = [];
      let cursor = "";
      for (let page = 0; page < 5; page++) {
        const r = await request("conversations.replies", options.botToken, {
          query: {
            channel,
            ts: root,
            include_all_metadata: "true",
            limit: "100",
            ...(cursor ? { cursor } : {}),
          },
        });
        if (!r.ok) return r;
        if (!Array.isArray(r.value.messages)) return { ok: false, error: "invalid_response" };
        for (const raw of r.value.messages) {
          const m = object(raw);
          const files = slackFileIds(m?.files);
          if (
            !m ||
            typeof m.ts !== "string" ||
            (typeof m.text !== "string" && !files.length) ||
            (m.ts !== root && m.thread_ts !== root) ||
            (m.subtype && m.subtype !== "bot_message" && m.subtype !== "file_share")
          )
            continue;
          const metadata = object(m.metadata);
          const key =
            metadata?.event_type === DELIVERY_EVENT
              ? object(metadata?.event_payload)?.delivery_key
              : undefined;
          messages.push({
            ts: m.ts,
            text: typeof m.text === "string" ? m.text : "",
            ...(files.length ? { files } : {}),
            user: String(m.user ?? ""),
            bot: !!m.bot_id || !!m.app_id,
            ...(typeof key === "string" ? { key } : {}),
          });
        }
        cursor = String(object(r.value.response_metadata)?.next_cursor ?? "");
        if (!cursor) break;
      }
      if (cursor) return { ok: false, error: "incomplete_history" };
      return { ok: true, value: messages };
    },
    async reaction({ channel, ts }, name, add) {
      const r = await request(add ? "reactions.add" : "reactions.remove", options.botToken, {
        body: { channel, timestamp: ts, name },
      });
      if (!r.ok && r.error !== (add ? "already_reacted" : "no_reaction")) return r;
      return { ok: true, value: undefined };
    },
    async threadStatus(channel, root, status) {
      const r = await request("assistant.threads.setStatus", options.botToken, {
        body: { channel_id: channel, thread_ts: root, status },
      });
      return r.ok ? { ok: true, value: undefined } : r;
    },
    async openDm(user) {
      const result = await request("conversations.open", options.botToken, {
        body: { users: user },
      });
      if (!result.ok) return result;
      const channel = object(result.value.channel)?.id;
      return typeof channel === "string" && /^D[A-Z0-9]+$/.test(channel)
        ? { ok: true, value: channel }
        : { ok: false, error: "no_dm_channel" };
    },
    async findMessage(channel, deliveryKey, oldest) {
      const query = {
        channel,
        oldest: (oldest / 1000).toFixed(3),
        include_all_metadata: "true",
      };
      let boundary: { cursor?: string; latest?: string } = {};
      // Never treat a partial history as proof of absence.
      for (let page = 0; page < 100; page++) {
        const result = await request("conversations.history", options.botToken, {
          query: { ...query, ...boundary, inclusive: boundary.latest ? "false" : "true" },
        });
        if (!result.ok) return result;
        const { messages, has_more } = result.value;
        if (!Array.isArray(messages)) break;
        let last: string | undefined;
        for (const raw of messages) {
          const message = object(raw);
          const ts = message?.ts;
          if (typeof ts !== "string" || !/^\d+(?:\.\d+)?$/.test(ts))
            return { ok: false, error: "incomplete_history" };
          last = ts;
          const metadata = object(message?.metadata);
          if (metadata?.event_type !== DELIVERY_EVENT) continue;
          const key = object(metadata.event_payload)?.delivery_key;
          if (key === deliveryKey) return { ok: true, value: { channel, ts } };
          if (typeof key !== "string") return { ok: false, error: "incomplete_history" };
        }
        const cursor = object(result.value.response_metadata)?.next_cursor;
        if (typeof cursor === "string" && cursor) {
          if (cursor === boundary.cursor) break;
          boundary = { ...boundary, cursor };
        } else if (has_more === true) {
          if (!last || (boundary.latest && Number(last) >= Number(boundary.latest))) break;
          boundary = { latest: last };
        } else {
          return { ok: true, value: undefined };
        }
      }
      return { ok: false, error: "incomplete_history" };
    },
    async postEphemeral(message) {
      const result = await request("chat.postEphemeral", options.botToken, { body: message });
      return result.ok ? { ok: true, value: undefined } : result;
    },
    async update(message) {
      const result = await request("chat.update", options.botToken, { body: message });
      return result.ok ? { ok: true, value: undefined } : result;
    },
  };
}
