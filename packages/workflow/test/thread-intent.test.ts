import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { memoryBlobStore } from "../src/index.ts";
import { setup } from "./fixture.ts";

const file = "examples/thread-conversations/.factory/workflows/conversation.reply.yaml";
const data = parse(readFileSync(join(import.meta.dirname, "../../..", file), "utf8"));
for (const action of [
  "answer",
  "retry",
  "guide",
  "replace",
  "close",
  "reopen",
  "cancel",
  "change",
  "merge",
]) {
  it(`routes ${action} without extra approvals or direct forge calls`, async () => {
    const blobs = memoryBlobStore();
    const content = JSON.stringify({ action, message: "Check the draft", pull: 42 });
    const mediaType = "application/json";
    const hash = await blobs.put(content, mediaType);
    const t = await setup({
      docs: [{ file, data }],
      blobs,
      scheduler: {
        executor: {
          async run(req) {
            expect(req.permissions).toBe("read_only");
            expect(req.pushRef).toBeUndefined();
            return {
              kind: "submitted",
              usage: { inputTokens: 10, outputTokens: 10, costUsd: 0.01, activeMs: 1000 },
              artifacts: [
                {
                  name: "intent",
                  type: "meta/thread_action",
                  mediaType,
                  hash,
                  sizeBytes: content.length,
                },
              ],
            };
          },
        },
      },
    });
    const id = await t.submit({
      workflow: "conversation.reply",
      source: { type: "github.thread_reply", deliveryId: "comment" },
    });
    await t.drain();
    expect(Object.keys((await t.view(id)).approvals)).toEqual([]);
    expect((await t.view(id)).status).toBe("succeeded");
    expect(t.effectors.calls).toHaveLength(0);
  });
}
