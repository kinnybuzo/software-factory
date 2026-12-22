import type { GitHubClient } from "@agentrail/github";
import { slackWebApi } from "@agentrail/slack";

import type { AttachmentOrigin } from "@agentrail/workflow";
export type Upload = ({ slack: string } | { path: string; asset: string; name: string }) & {
  origin?: AttachmentOrigin;
};

export type Connections = {
  github: GitHubClient;
  slack?: { botToken: string };
  transport: (url: URL, init: RequestInit) => Promise<Response>;
};

export const maxFiles = 8;
const maxBytes = 10 * 1024 * 1024;
export const budget = 24 * 1024 * 1024;

/** Only GitHub's upload formats. Never turn a Markdown link into an arbitrary fetch. */
export function githubUploads(
  path: string,
  body: string,
  origin: AttachmentOrigin = "current message",
): Upload[] {
  const uploads: Upload[] = [];
  const pattern =
    /https:\/\/github\.com\/user-attachments\/(assets\/[a-f0-9-]{36}|files\/\d+\/[\w.%+-]+)(?=[\s)>"']|$)/gi;
  for (const m of body.matchAll(pattern)) {
    const asset = m[1] as string;
    const name = asset.startsWith("files/") ? asset.split("/")[2] : undefined;
    uploads.push({ path, asset, name: name || "image", origin });
    if (uploads.length > maxFiles) break;
  }
  return uploads;
}

export function uniqueUploads(rows: Upload[]) {
  const seen = new Set<string>();
  const files: Upload[] = [];
  for (const f of rows) {
    const key = "slack" in f ? f.slack : f.asset;
    if (seen.has(key)) continue;
    seen.add(key);
    files.push(f);
    if (files.length > maxFiles) break;
  }
  return files;
}

type RecordValue = Record<string, unknown>;
const record = (x: unknown): RecordValue =>
  x && typeof x === "object" && !Array.isArray(x) ? (x as RecordValue) : {};

async function slackFile(c: Connections, id: string, signal: AbortSignal) {
  if (!c.slack || !/^F[A-Z0-9]{2,30}$/.test(id)) throw Error();
  const headers = { Authorization: `Bearer ${c.slack.botToken}` };
  signal.throwIfAborted();
  const info = await slackWebApi({ botToken: c.slack.botToken, fetch: c.transport }).fileInfo(id);
  if (!info.ok) throw Error();
  const data = info.value;
  const f = record(data.file);
  if (!data.ok || f.id !== id || f.is_external || typeof f.name !== "string") throw Error();
  const url = new URL(String(f.url_private_download ?? f.url_private));
  // Never send credentials to a redirect, an API route, or an arbitrary host.
  if (
    url.origin !== "https://files.slack.com" ||
    url.username ||
    url.password ||
    !url.pathname.startsWith("/files-pri/") ||
    !url.pathname.split("/")[2]?.endsWith(`-${id}`) ||
    /%2f|%5c|%2e/i.test(url.pathname)
  )
    throw Error();
  return { url, headers, name: f.name, size: Number(f.size) };
}

async function githubFile(
  c: Connections,
  file: Extract<Upload, { path: string }>,
  signal: AbortSignal,
) {
  const { path, asset, name } = file;
  const upload = new URL(`https://github.com/user-attachments/${asset}`);
  if (upload.pathname !== `/user-attachments/${asset}` || /%2f|%5c|%2e/i.test(asset)) throw Error();
  if (asset.startsWith("files/")) return { url: upload, name };
  // The authenticated rendered representation has a fresh, short-lived private image URL.
  // Match the same upload UUID in both representations; never persist the signed URL.
  const res = await c.github.request(`repos/${path}`, record, {
    accept: "application/vnd.github.full+json",
    signal,
  });
  if (!res.ok || !String(res.value.body).includes(upload.href)) throw Error();
  const uuid = asset.slice(7);
  for (const m of String(res.value.body_html).matchAll(/<img\b[^>]*?\bsrc="([^"]+)"/gi)) {
    const raw = m[1];
    if (!raw?.startsWith("https://private-user-images.githubusercontent.com/")) continue;
    const url = new URL(raw.replaceAll("&amp;", "&"));
    const parsed = /^\/\d+\/\d+-([a-f0-9-]{36})\.(png|jpg|jpeg|webp|gif)$/i.exec(url.pathname);
    if (parsed?.[1] === uuid) return { url, name: `image.${parsed[2]}` };
  }
  return { url: upload, name };
}

export async function downloadUpload(
  c: Connections,
  file: Upload,
  remaining: number,
  cancel: AbortSignal,
) {
  let name = "slack" in file ? file.slack : file.name;
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(12_000)]);
  const limited = () => ({ name, unavailable: "limit" as const });
  try {
    const source: { url: URL; name: string; headers?: Record<string, string>; size?: number } =
      "slack" in file ? await slackFile(c, file.slack, signal) : await githubFile(c, file, signal);
    name = source.name;
    const limit = Math.min(remaining, maxBytes);
    if (
      source.size !== undefined &&
      (!Number.isSafeInteger(source.size) || source.size <= 0 || source.size > limit)
    )
      return limited();
    let res = await c.transport(source.url, {
      ...(source.headers ? { headers: source.headers } : {}),
      signal,
      redirect: "manual",
    });
    if (
      source.url.origin === "https://github.com" &&
      [301, 302, 303, 307, 308].includes(res.status)
    ) {
      await res.body?.cancel();
      const next = new URL(res.headers.get("location") ?? "");
      if (
        ![
          "https://objects.githubusercontent.com",
          "https://github-production-user-asset-6210df.s3.amazonaws.com",
          "https://user-images.githubusercontent.com",
        ].includes(next.origin) ||
        next.username ||
        next.password
      )
        throw Error();
      res = await c.transport(next, { signal, redirect: "error" });
    }
    const mime = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (res.status !== 200 || !res.body || mime === "text/html") {
      await res.body?.cancel();
      throw Error();
    }
    if (Number(res.headers.get("content-length")) > limit) {
      await res.body.cancel();
      return limited();
    }
    const reader = res.body.getReader();
    const blocks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > limit) {
        await reader.cancel();
        return limited();
      }
      blocks.push(part.value);
    }
    if (!length || (source.size !== undefined && length !== source.size)) throw Error();
    if (name === "image" && /^image\/(png|jpeg|webp|gif)$/.test(mime)) name += `.${mime.slice(6)}`;
    return { name, bytes: Buffer.concat(blocks) };
  } catch {
    cancel.throwIfAborted();
    return { name, unavailable: "inaccessible" as const };
  }
}
