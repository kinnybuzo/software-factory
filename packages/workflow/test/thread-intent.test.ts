import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { invalidOutputs } from "../src/decide/artifacts.ts";
import { memoryBlobStore, scriptedExecutor } from "../src/index.ts";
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
      docs: [
        {
          file,
          data:
            action === "answer"
              ? {
                  ...data,
                  spec: {
                    ...data.spec,
                    artifacts: {
                      ...data.spec.artifacts,
                      screen: { type: "attachment/png" },
                      clip: { type: "attachment/mp4" },
                    },
                    stages: [{ ...data.spec.stages[0], outputs: ["intent", "screen", "clip"] }],
                  },
                }
              : data,
        },
      ],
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
                ...(action === "answer"
                  ? [
                      {
                        name: "screen",
                        type: "attachment/png",
                        mediaType: "image/png",
                        sizeBytes: 8,
                        hash: await blobs.put(
                          new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
                          "image/png",
                        ),
                      },
                    ]
                  : []),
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
    if (action === "answer") {
      const view = await t.view(id);
      expect(view.artifacts.screen?.mediaType).toBe("image/png");
      expect(view.artifacts.clip).toBeUndefined();
    }
    expect(t.effectors.calls).toHaveLength(0);
  });
}

for (const capture of [false, true]) {
  it(
    "keeps the review bound to the pushed change " +
      (capture ? "with a screenshot" : "when simulating without files"),
    async () => {
      const blobs = memoryBlobStore();
      const executor = scriptedExecutor({ blobs });
      const t = await setup({
        blobs,
        docs: [
          {
            file: ".factory/workflows/results.yaml",
            data: {
              apiVersion: "factory/v1beta1",
              kind: "WorkflowTemplate",
              metadata: { name: "change.results", version: 1 },
              extends: "dev.issue-to-pr@1",
              spec: {
                artifacts: { screen: { type: "attachment/png" } },
                stages: [{ id: "implement", outputs: ["change", "screen"] }],
              },
            },
          },
        ],
        scheduler: {
          executor: {
            async run(request, hooks) {
              const result = await executor.run(request, hooks);
              if (capture && request.stage.id === "implement" && result.kind === "submitted") {
                const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
                result.artifacts.push({
                  name: "screen",
                  type: "attachment/png",
                  mediaType: "image/png",
                  sizeBytes: bytes.length,
                  hash: await blobs.put(bytes, "image/png"),
                });
              }
              return result;
            },
          },
        },
      });
      const run = await t.submit({ workflow: "change.results" });
      await t.drain();
      const view = await t.view(run);
      expect(view.status).toBe("awaiting_approval");
      expect(!!view.artifacts.screen).toBe(capture);
      expect(view.artifacts.change?.git).toBeDefined();
      if (view.current.kind !== "approval" || !view.current.approvalId)
        throw Error("expected review");
      expect(view.approvals[view.current.approvalId]?.bindsTo).toMatchObject([
        { name: "change", hash: view.artifacts.change?.hash },
      ]);
      expect(view.merged).toBeFalsy();
      await t.checkLog();
    },
  );
}

it("requires the ordinary output even alongside optional attachments", () => {
  const decision = {
    config: {
      definition: {
        spec: {
          artifacts: { answer: { type: "text/markdown" }, proof: { type: "attachment/png" } },
        },
      },
    },
  } as unknown as Parameters<typeof invalidOutputs>[0];
  const stage = { outputs: ["proof", "answer"] } as Parameters<typeof invalidOutputs>[1];
  expect(invalidOutputs(decision, stage, [], undefined, "ref")).toBe(
    "the stage must submit answer",
  );
});
