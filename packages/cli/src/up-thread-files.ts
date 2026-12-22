import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  type AgentStageRequest,
  type BlobStore,
  type WorkItemRequest,
  workItemIdFor,
} from "@agentrail/workflow";
import {
  budget,
  type Connections,
  downloadUpload,
  maxFiles,
  type Upload,
  uniqueUploads,
} from "./up-attachment-sources.ts";
import { privateState } from "./up-people-state.ts";

type Files = NonNullable<AgentStageRequest["attachments"]>;
type Binding = { sources: Upload[]; files?: (Files[number] | null)[] };
const idOf = (u: Upload) => ("slack" in u ? `slack:${u.slack}` : `github:${u.asset}`);
type Item = AgentStageRequest["workItem"];

// Coordinator-private attachment bindings. Only the authenticated intake path can mint one.
// Work text, params, generated tasks and model output cannot grant access to a blob.
export function threadFiles(stateDir: string) {
  function binding(id: string, item: Pick<WorkItemRequest, "repo" | "requester">) {
    const scope = JSON.stringify([id, item.repo, item.requester.kind, item.requester.id]);
    const key = createHash("sha256").update(scope).digest("hex");
    return privateState<Binding>(join(stateDir, `thread-files-${key}.json`), () => ({
      sources: [],
    }));
  }

  function merge(ref: ReturnType<typeof binding>, incoming: Binding) {
    if (!incoming.sources.length) return;
    const previous = ref.read();
    const sources = uniqueUploads([...incoming.sources, ...previous.sources]);
    if (JSON.stringify(sources) === JSON.stringify(previous.sources)) return;
    // Pin successful downloads even when a follow-up adds files in a different order.
    const prior = new Map<string, Files[number]>();
    for (const group of [incoming, previous]) {
      for (const [i, u] of group.sources.entries()) {
        const f = group.files?.[i];
        if (f && "hash" in f) prior.set(idOf(u), f);
      }
    }
    ref.write({ sources, files: sources.map((u) => prior.get(idOf(u)) ?? null) });
  }
  function bind(work: WorkItemRequest, sources: Upload[], target?: string) {
    merge(binding(target ?? workItemIdFor(work.dedupeKey), work), { sources });
  }
  function inherit(from: Item, key: string, target?: string) {
    merge(binding(target ?? workItemIdFor(key), from), binding(from.id, from).read());
  }

  // Fetch after acknowledgment, during lease preparation. Later stages and retries
  // read the pinned blob, never a mutable thread or an expiring CDN URL.
  function resolver(c: Connections, blobs: BlobStore) {
    return async (item: Item, signal: AbortSignal): Promise<Files | undefined> => {
      const ref = binding(item.id, item);
      const saved = ref.read();
      if (!saved.sources.length) return;

      let remaining = budget;
      const files: Files = [];
      for (const [i, source] of saved.sources.slice(0, maxFiles).entries()) {
        signal.throwIfAborted();
        const cached = saved.files?.[i];
        if (cached && "hash" in cached) {
          if (cached.sizeBytes > remaining) files.push({ name: cached.name, unavailable: "limit" });
          else {
            remaining -= cached.sizeBytes;
            files.push({ ...cached, ...(source.origin ? { origin: source.origin } : {}) });
          }
          continue;
        }
        const result = await downloadUpload(c, source, remaining, signal);
        const meta = { name: result.name, ...(source.origin ? { origin: source.origin } : {}) };
        if ("unavailable" in result) {
          files.push({ ...meta, unavailable: result.unavailable });
          continue;
        }
        remaining -= result.bytes.length;
        const hash = await blobs.put(result.bytes, "application/octet-stream");
        files.push({ ...meta, hash, sizeBytes: result.bytes.length });
      }
      if (saved.sources.length > maxFiles)
        files.push({ name: "additional-files", unavailable: "limit" });
      signal.throwIfAborted();
      const current = ref.read();
      if (
        JSON.stringify(saved.sources) === JSON.stringify(current.sources) &&
        JSON.stringify(current.files) !== JSON.stringify(files)
      ) {
        // A concurrent lease may already have pinned a successful download.
        for (const [i, prior] of current.files?.entries() ?? []) {
          if (prior && "hash" in prior && (!saved.files?.[i] || !("hash" in saved.files[i])))
            return resolver(c, blobs)(item, signal);
        }
        ref.write({ ...saved, files });
      }
      return files;
    };
  }
  return { bind, inherit, resolver };
}
export type ThreadFiles = ReturnType<typeof threadFiles>;
