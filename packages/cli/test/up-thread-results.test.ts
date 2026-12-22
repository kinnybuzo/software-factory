import type { SlackWebApi } from "@agentrail/slack";
import { memoryBlobStore, type RunView } from "@agentrail/workflow";
import { expect, it, vi } from "vitest";
import {
  type ResultReceipt,
  resultFiles,
  shareResults,
  threadResult,
} from "../src/up-thread-results.ts";

it("links only the selected attempt's matching files, excluding restricted and corrupt results", async () => {
  const store = memoryBlobStore();
  const hash = await store.put("proof", "text/plain");
  const stage = { id: "respond", attempt: 2 };
  const file = {
    name: "notes",
    stage,
    hash,
    type: "attachment/txt",
    sizeBytes: 5,
    mediaType: "text/plain",
  };
  const view = {
    artifacts: {
      intent: { type: "meta/thread_action", stage },
      notes: file,
      prior: { ...file, name: "prior", stage: { ...stage, attempt: 1 } },
      hidden: { ...file, name: "hidden", sensitivity: "restricted" },
      unsafe: { ...file, name: "../bad" },
      corrupt: { ...file, name: "bad", sizeBytes: 1 },
    },
  } as unknown as RunView;
  const read = () => resultFiles(view, "intent", store, "https://factory.test");
  expect(await read()).toMatchObject([
    { name: "notes.txt", url: `https://factory.test/results/${hash}/notes.txt` },
  ]);
  expect(
    await resultFiles(
      view,
      "intent",
      {
        get: async () => ({ content: new TextEncoder().encode("wrong"), mediaType: "text/plain" }),
      },
      "https://factory.test",
    ),
  ).toEqual([]);
  const intent = view.artifacts.intent;
  if (intent) intent.sensitivity = "restricted";
  expect(await read()).toEqual([]);
});
it("reconciles ambiguous Slack completion without staging the same bytes twice", async () => {
  const client = {
    stageFile: vi.fn(async () => ({ ok: true, value: "F123" })),
    shareFiles: vi.fn(async () => ({ ok: false, error: "network" })),
    thread: async () => ({ ok: true, value: [{ files: ["F123"] }] }),
  };
  let receipt: ResultReceipt = {};
  const save = () => {
    receipt = JSON.parse(JSON.stringify(receipt));
  };
  const post = () =>
    shareResults(
      client as unknown as SlackWebApi,
      { channel: "C1", root: "1.0" },
      [{ name: "a.txt", hash: "test", url: "", bytes: new Uint8Array([1]) }],
      receipt,
      () => {},
    );
  expect(await post()).toBe(true);
  save();
  expect(await post()).toBe(true);
  expect(client.stageFile).toHaveBeenCalledTimes(1);
  expect(client.shareFiles).toHaveBeenCalledTimes(1);
});

it("retains a worker's complete output and shares only the selected artifact, in requested order", async () => {
  const store = memoryBlobStore();
  const stage = { id: "compute", attempt: 1 };
  const artifacts: RunView["artifacts"] = {};
  for (const [i, name] of ["north", "south", "west"].entries()) {
    const bytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, i);
    artifacts[name] = {
      stage,
      name,
      type: "attachment/png",
      hash: await store.put(bytes, "image/png"),
      sizeBytes: bytes.length,
      mediaType: "image/png",
    } as RunView["artifacts"][string];
  }
  artifacts.result = { stage, type: "meta/thread_result" } as RunView["artifacts"][string];
  const view = { artifacts } as RunView;
  const select = (names: string[]) =>
    resultFiles(view, "result", store, "https://factory.test", names);
  expect((await select(["south"])).map((f) => f.name)).toEqual(["south.png"]);
  expect((await select(["west", "north"])).map((f) => f.name)).toEqual(["west.png", "north.png"]);
  expect(await select([])).toEqual([]);
  expect(await select(["south", "unknown"])).toEqual([]);
  expect(await select(["south", "south"])).toEqual([]);
  expect(Object.keys(artifacts)).toHaveLength(4);
});

it("verifies all promised outputs before publishing any and honors a private result", async () => {
  const store = memoryBlobStore();
  const stage = { id: "worker", attempt: 2 };
  const artifacts: RunView["artifacts"] = {};
  for (const name of ["one", "two"]) {
    artifacts[name] = {
      stage,
      name,
      type: "attachment/txt",
      hash: await store.put(name, "text/plain"),
      sizeBytes: 3,
      mediaType: "text/plain",
    } as RunView["artifacts"][string];
  }
  async function resolve(files: string[], share: string[], outcome = "completed") {
    const body = JSON.stringify({ outcome, message: "Done", files, share });
    artifacts.receipt = {
      stage,
      type: "meta/thread_result",
      name: "receipt",
      sizeBytes: body.length,
      hash: await store.put(body, "application/json"),
    } as RunView["artifacts"][string];
    return threadResult({ artifacts } as RunView, "receipt", store, "https://factory.test");
  }
  const files = ["one", "two"];
  expect(await resolve(files, ["two"])).toMatchObject({
    results: [{ name: "two.txt" }],
    refused: false,
  });
  expect(await resolve(files, [])).toMatchObject({ results: [], refused: false });
  const privateResult = () => threadResult({ artifacts } as RunView, "receipt", store);
  expect(await privateResult()).toEqual({ message: "Done", results: [], refused: false });
  await resolve(files, ["one"]);
  expect(await privateResult()).toMatchObject({
    message: expect.stringContaining("File sharing is disabled"),
    results: [],
  });
  await resolve(["one"], []);
  expect(await privateResult()).toBeUndefined();
  expect(await resolve([], [], "blocked")).toMatchObject({ refused: true, results: [] });
  for (const invalid of [["one"], ["one", "one"], [...files, "missing"]])
    expect(await resolve(invalid, ["one"])).toBeUndefined();
  expect(await resolve(files, ["other"])).toBeUndefined();
  const hidden = artifacts.one;
  if (hidden) hidden.sensitivity = "restricted";
  expect(await resolve(files, ["two"])).toBeUndefined();
});
