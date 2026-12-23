import { attachmentBytes, matchesAttachment } from "@agentrail/workflow";
import { expect, it } from "vitest";
import type { Attempt } from "../src/executor-attempt.ts";
import { collect } from "../src/executor-outputs.ts";
import { planOutputs } from "../src/outputs.ts";

const primary = { name: "intent", type: "meta/thread_action" };
const image = { name: "screen", type: "attachment/png" };
const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 255, 0]);

it("collects only declared files, preserving bytes alongside redacted text", async () => {
  const outputs = planOutputs([primary, image, { name: "notes", type: "attachment/txt" }]);
  if (!outputs.ok) throw Error("bad outputs");
  const data = new Map([
    [".factory-out/intent.json", new TextEncoder().encode("{}")],
    [".factory-out/other.png", bytes],
    [".factory-out/notes.txt", new TextEncoder().encode("private")],
  ]);
  const read = () =>
    collect.call({
      outputs: outputs.value,
      structuredOutputParser: () => undefined,
      guard: { redact: (s: string) => s.replace("private", "filtered") },
      readOutput: async (path: string) => data.get(path),
    } as unknown as Attempt);
  expect(await read()).toMatchObject({
    ok: true,
    value: { problems: [], contents: [{ content: "{}" }, { content: "filtered" }] },
  });
  data.set(".factory-out/screen.png", bytes);
  expect(await read()).toMatchObject({
    ok: true,
    value: {
      problems: [],
      contents: [{ content: "{}" }, { content: bytes }, { content: "filtered" }],
    },
  });
  data.set(".factory-out/screen.png", new Uint8Array([1]));
  expect(await read()).toMatchObject({
    ok: true,
    value: { problems: [expect.stringContaining("signature")] },
  });
});

it("rejects unsafe names, active formats, large files, missing primary and duplicate names", () => {
  for (const outputs of [
    [primary, { ...image, name: "../bad" }],
    [primary, { ...image, type: "attachment/svg" }],
    [image],
    [primary, ...Array(5).fill(image)],
  ])
    expect(planOutputs(outputs).ok).toBe(false);
  expect(matchesAttachment("attachment/mp4", bytes)).toBe(false);
  expect(matchesAttachment("attachment/txt", bytes)).toBe(false);
  expect(matchesAttachment("attachment/png", new Uint8Array(attachmentBytes + 1))).toBe(false);
});

it("limits actual submissions, so a workflow may offer alternative formats", async () => {
  const outputs = planOutputs([
    primary,
    ...Array.from({ length: 5 }, (_, i) => ({ ...image, name: `screen_${i}` })),
  ]);
  if (!outputs.ok) throw Error("optional formats must be accepted");
  const read = (all: boolean) =>
    collect.call({
      outputs: outputs.value,
      structuredOutputParser: () => undefined,
      guard: { redact: (s: string) => s },
      readOutput: async (path: string) =>
        path.endsWith("intent.json")
          ? new TextEncoder().encode("{}")
          : (all && path.endsWith(".png")) || path.endsWith("screen_1.png")
            ? bytes
            : undefined,
    } as unknown as Attempt);
  expect(await read(false)).toMatchObject({
    ok: true,
    value: { problems: [], contents: [{ content: "{}" }, { content: bytes }] },
  });
  expect(await read(true)).toMatchObject({
    ok: true,
    value: { problems: [expect.stringContaining("supplementary")] },
  });
});

it("collects a reply's own files without reading unrelated or invalid paths", async () => {
  const planned = planOutputs([primary]);
  if (!planned.ok) throw Error("bad outputs");
  const names = ["sales.png", "fees.png", "returns.png"];
  const read = async (files: string[], share: string[]) => {
    const paths: string[] = [];
    const result = await collect.call({
      outputs: planned.value,
      guard: { redact: (s: string) => s },
      structuredOutputParser: () => (s: string) => ({ ok: true, value: JSON.parse(s) }),
      readOutput: async (path: string) => {
        if (path === ".factory-out/intent.json")
          return new TextEncoder().encode(JSON.stringify({ action: "answer", files, share }));
        if (!path.endsWith(".png")) return;
        paths.push(path);
        if (names.some((name) => path === `.factory-out/${name}`)) return bytes;
      },
    } as unknown as Attempt);
    if (!result.ok) throw Error("read");
    return { paths, problems: result.value.problems };
  };
  expect(await read(names, ["fees.png"])).toEqual({
    paths: names.map((n) => `.factory-out/${n}`),
    problems: [],
  });
  for (const files of [
    ["../private.png"],
    ["sales.png", "sales.txt"],
    ["script.svg"],
    ["intent.png"],
    [...names, "d.png", "e.png"],
  ]) {
    expect(await read(files, [])).toMatchObject({ paths: [], problems: [expect.any(String)] });
  }
  expect((await read(names, ["private.png"])).paths).toEqual([]);
  expect((await read(["missing.png"], [])).problems).toHaveLength(1);
});
