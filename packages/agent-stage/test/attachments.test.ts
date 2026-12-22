import { createLocalProvider } from "@agentrail/sandbox/local";
import { type AgentStageRequest, memoryBlobStore, requestBlobs } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { attachmentSection, stageAttachments } from "../src/attachments.ts";

it("restores the same verified bytes outside the checkout on fresh and resumed attempts", async () => {
  const provider = createLocalProvider();
  const store = memoryBlobStore();
  const bytes = new Uint8Array([0, 255, 80, 1, 10]);
  const hash = await store.put(bytes, "application/octet-stream");
  const files = [
    { name: "../../bad\nname.PNG", hash, sizeBytes: 5 },
    { name: "../../bad\nname.PNG", hash, sizeBytes: 5 },
  ];
  expect([
    ...requestBlobs({ inputs: [], attachments: files } as unknown as AgentStageRequest),
  ]).toEqual([hash]);
  const prompt = attachmentSection(files);
  expect(prompt).toContain("../inputs/1-.._.._bad_name.PNG");
  expect(prompt).not.toContain(hash);
  expect(attachmentSection(undefined)).toBeUndefined();
  for (let i = 0; i < 2; i++) {
    const box = await provider.create({ ttlMs: 20000 });
    try {
      expect((await stageAttachments(files, store, box)).ok).toBe(true);
      expect(await box.files.list()).toEqual(["inputs"]);
      expect(await box.files.list("inputs")).toHaveLength(2);
      expect([...(await box.files.read("inputs/2-.._.._bad_name.PNG"))]).toEqual([...bytes]);
      const invalid = [{ name: "corrupt.txt", hash, sizeBytes: 10 }];
      expect((await stageAttachments(invalid, store, box)).ok).toBe(false);
      expect(await box.files.list("inputs")).toHaveLength(2);
    } finally {
      await box.destroy();
    }
  }
}, 20000);
