import type { SlackWebApi } from "@agentrail/slack";
import {
  attachmentBytes,
  attachmentCount,
  attachmentFormat,
  type BlobStore,
  hashBytes,
  matchesAttachment,
  type RunView,
  sameStageInstance,
} from "@agentrail/workflow";

type ResultFile = { name: string; hash: string; bytes: Uint8Array; url: string };
type Batch = { key: string; files: { id: string; title: string }[]; sent?: boolean };

/** Only publish siblings of this turn's answer or the reviewed change. Never resolve
 * paths, URLs, or hashes supplied in a message. Ignore superseded output attempts. */
export async function resultFiles(
  view: RunView,
  primary: string,
  store: Pick<BlobStore, "get">,
  base: string | undefined,
  selected?: readonly string[],
) {
  const main = view.artifacts[primary];
  const results: ResultFile[] = [];
  if (!main || main.sensitivity === "restricted") return results;
  if (selected && (selected.length > attachmentCount || new Set(selected).size !== selected.length))
    return [];
  const candidates = selected
    ? selected.map((name) =>
        Object.hasOwn(view.artifacts, name) ? view.artifacts[name] : undefined,
      )
    : Object.values(view.artifacts);
  for (const a of candidates) {
    if (!a) return [];
    const format = attachmentFormat(a.type);
    if (
      !format ||
      a.sensitivity === "restricted" ||
      !sameStageInstance(a.stage, main.stage) ||
      a.mediaType !== format.mediaType ||
      !/^[a-z][a-z0-9_]{0,62}$/.test(a.name) ||
      a.sizeBytes > attachmentBytes ||
      results.length >= attachmentCount
    )
      continue;
    const blob = await store.get(a.hash as Parameters<BlobStore["get"]>[0]);
    if (
      !blob ||
      blob.content.byteLength !== a.sizeBytes ||
      hashBytes(blob.content) !== a.hash ||
      !matchesAttachment(a.type, blob.content)
    )
      continue;
    const name = `${a.name}.${format.extension}`;
    results.push({
      name,
      hash: a.hash,
      bytes: blob.content,
      url: base ? new URL(`/results/${a.hash}/${name}`, base).href : "",
    });
  }
  return selected && selected.length !== results.length ? [] : results;
}

// A workflow can finish with a worker-produced receipt rather than a coordinator
// command. Resolve only names from that attempt. A bad receipt publishes nothing.
export async function threadResult(
  view: RunView,
  name: string,
  store: Pick<BlobStore, "get">,
  base?: string,
) {
  const primary = view.artifacts[name];
  if (
    primary?.type !== "meta/thread_result" ||
    primary.sensitivity === "restricted" ||
    primary.sizeBytes > 65536
  )
    return;
  const blob = await store.get(primary.hash);
  if (
    !blob ||
    blob.content.length !== primary.sizeBytes ||
    hashBytes(blob.content) !== primary.hash
  )
    return;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(blob.content));
  } catch {
    return;
  }
  if (!value || typeof value !== "object") return;
  const { message, files, share, outcome } = value as Record<string, unknown>;
  const names = (xs: unknown): xs is string[] =>
    Array.isArray(xs) &&
    xs.length <= attachmentCount &&
    xs.every((x) => typeof x === "string") &&
    new Set(xs).size === xs.length;
  if (
    typeof message !== "string" ||
    !message.trim() ||
    !names(files) ||
    !names(share) ||
    share.some((n) => !files.includes(n))
  )
    return;
  if (outcome === "blocked" && share.length === 0) return { message, refused: true, results: [] };
  if (outcome !== "completed") return;
  return selectedResults(view, name, store, base, message, files, share);
}

export async function selectedResults(
  view: RunView,
  name: string,
  store: Pick<BlobStore, "get">,
  base: string | undefined,
  message: string,
  files: string[],
  share: string[],
) {
  const primary = view.artifacts[name];
  if (!primary) return;
  const actual = Object.values(view.artifacts).filter(
    (a) => attachmentFormat(a.type) && sameStageInstance(a.stage, primary.stage),
  );
  if (actual.length !== files.length || actual.some((a) => !files.includes(a.name))) return;
  // Verify the whole claimed set, including private intermediates, before acknowledging it.
  const all = await resultFiles(view, name, store, base, files);
  if (all.length !== files.length) return;
  if (!base)
    return {
      message: share.length
        ? `${message}\nFile sharing is disabled. The files remain in the run.`
        : message,
      refused: false,
      results: [],
    };
  const results = share.map((key) => all[files.indexOf(key)] as ResultFile);
  return { message, refused: false, results };
}

export type ResultReceipt = { results?: Batch };

/** Keep a single set of Slack file IDs across retries. Never mint a second
 * batch after an ambiguous completion. Fall back to private artifact links. */
export async function shareResults(
  client: SlackWebApi,
  target: { channel: string; root: string },
  results: ResultFile[],
  entry: ResultReceipt,
  save: () => void,
) {
  if (!client.stageFile || !client.shareFiles) return false;
  const key = results.map((f) => `${f.name}=${f.hash}`).join(",");
  let batch = entry.results;
  if (batch?.key !== key) {
    batch = { key, files: [] };
    for (const file of results) {
      const staged = await client.stageFile(file.name, file.bytes);
      if (!staged.ok) return false;
      batch.files.push({ id: staged.value, title: file.name });
    }
    entry.results = batch;
    save();
  }
  if (batch.sent) return true;
  const res = await client.shareFiles(target.channel, target.root, batch.files);
  if (!res.ok) {
    const thread = await client.thread?.(target.channel, target.root);
    if (!thread?.ok || !batch.files.every((f) => thread.value.some((m) => m.files?.includes(f.id))))
      return false;
  }
  batch.sent = true;
  save();
  return true;
}
