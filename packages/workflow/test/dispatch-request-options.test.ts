/**
 * What the coordinator adds to an attempt's request when it builds it (P2-46; ADR-0019 §7–§8),
 * through the dispatcher a remote worker claims from:
 *
 * - the attempt's context (pack and briefing) is on the request the worker is handed;
 * - a profile that can't resolve, and that retrying can't fix (`lock_mismatch`), ends the
 *   attempt before anything is handed out, without another attempt; one that may resolve later
 *   (`resource_unavailable`) is retried.
 */
import { describe, expect, it } from "vitest";
import {
  type AttemptContext,
  type AttemptProfileResolution,
  type CompiledFactory,
  type CompiledWorkflow,
  compileFactory,
  configDigestOf,
  type FactoryDocument,
} from "../src/index.ts";
import { coordinatorFor, HELLO, implementFactory, ofType, settle } from "./dispatch-harness.ts";
import { factoryYaml, loadAgent, runnerYaml } from "./fixture.ts";

const flow: FactoryDocument = {
  file: ".factory/workflows/implement.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.implement", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        {
          id: "implement",
          kind: "agent",
          agent: "implementer",
          permissions: "workspace_write",
          outputs: ["change"],
        },
      ],
    },
  },
};

/** Every agent stage picks it. */
const profile: FactoryDocument = {
  file: ".factory/profiles/general.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "TaskProfile",
    metadata: { name: "general" },
    spec: { match: "true", context: { budget_tokens: 4000 } },
  },
};

async function profiled() {
  const compiled = await compileFactory([factoryYaml(), runnerYaml, flow, profile], { loadAgent });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  return compiled.value;
}

const CONTEXT: AttemptContext = {
  briefing: {
    repository: "acme/app",
    entries: [
      { holder: { kind: "run", runId: "r_other" }, paths: ["billing/**"], overlaps: false },
    ],
  },
};

describe("the attempt's context on its request", () => {
  it("is built at the coordinator and handed to the remote worker with the request", async () => {
    const asked: string[] = [];
    const c = await coordinatorFor({
      requestOptions: {
        context: async (request) => {
          asked.push(request.runId);
          return CONTEXT;
        },
      },
    });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    const assigned = await alice.assigned("c-1");
    expect(asked).toEqual([runId]);
    expect(assigned.request.context).toEqual(CONTEXT);
  });

  it("does not silently hand an input-bearing work item to an older worker", async () => {
    const c = await coordinatorFor({
      requestOptions: {
        hasAttachments: () => true,
        attachments: async () => [{ name: "rows.csv", unavailable: "inaccessible" }],
      },
    });
    const old = c.worker("alice-mbp");
    await old.hello();
    await c.submit();
    expect(await old.claim("old")).toMatchObject({ ok: true, value: null });
    const current = c.worker("bob-mbp");
    await current.hello();
    await c.dispatcher.hello(current.node, { ...HELLO, attachments: true });
    expect((await current.assigned("new")).request.attachments?.[0]?.name).toBe("rows.csv");
  });
  it("is absent when the coordinator has no context provider", async () => {
    const c = await coordinatorFor();
    const alice = c.worker("alice-mbp");
    await alice.hello();
    await c.submit();
    const assigned = await alice.assigned("c-1");
    expect("context" in assigned.request).toBe(false);
  });
});

describe("a profile that doesn't resolve", () => {
  const failing = (code: "lock_mismatch" | "resource_unavailable", retryable: boolean) => {
    const calls: string[] = [];
    const profiles: AttemptProfileResolution = {
      async resolve(input) {
        calls.push(input.profile.name);
        return {
          ok: false,
          error: { code, message: `${code} for ${input.profile.name}`, retryable },
        };
      },
    };
    return { calls, profiles };
  };

  /** The run's status changes, in order. */
  const statuses = (events: { type: string; payload: unknown }[]) =>
    ofType(events as never, "run.status_changed").map((e) => (e.payload as { to: string }).to);

  it("ends the attempt without retrying it when retrying can't help (lock_mismatch)", async () => {
    const { calls, profiles } = failing("lock_mismatch", false);
    const c = await coordinatorFor({ factory: await profiled(), requestOptions: { profiles } });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    const first = await alice.claim("c-1");
    expect(first).toMatchObject({ ok: true, value: null });
    await settle();
    expect(calls).toEqual(["general"]);
    const events = await c.t.events(runId);
    expect(ofType(events, "stage.completed").map((e) => e.payload)).toMatchObject([
      { error: { code: "lock_mismatch" } },
    ]);
    expect(ofType(events, "stage.retry_scheduled")).toEqual([]);
    expect(statuses(events).at(-1)).toBe("failed");
    // No second attempt: a claim finds nothing to do, and the profile isn't resolved again.
    expect(await alice.claim("c-2")).toMatchObject({ ok: true, value: null });
    expect(calls).toEqual(["general"]);
  });

  it("retries the attempt when the profile may resolve later (resource_unavailable)", async () => {
    const { calls, profiles } = failing("resource_unavailable", true);
    const c = await coordinatorFor({ factory: await profiled(), requestOptions: { profiles } });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    expect(await alice.claim("c-1")).toMatchObject({ ok: true, value: null });
    await settle();
    expect(calls).toEqual(["general"]);
    const events = await c.t.events(runId);
    expect(ofType(events, "stage.completed").map((e) => e.payload)).toMatchObject([
      { error: { code: "resource_unavailable" } },
    ]);
    expect(ofType(events, "stage.retry_scheduled")).toHaveLength(1);
    expect(statuses(events)).not.toContain("failed");
  });
});

describe("the model on the request (P2-R1 H4)", () => {
  /** The one workflow with `harnessModels` pinned, as compile pins it under a model policy. */
  async function pinned(harnessModels?: Record<string, string>): Promise<CompiledFactory> {
    const factory = await implementFactory();
    const base = factory.get("acme.implement") as CompiledWorkflow;
    const { configDigest: _old, ...config } = {
      ...base,
      ...(harnessModels ? { harnessModels } : {}),
    };
    const workflow: CompiledWorkflow = { ...config, configDigest: configDigestOf(config) };
    return {
      workflows: [workflow],
      intake: factory.intake,
      get: (n) => (n === "acme.implement" ? workflow : undefined),
    };
  }

  it("names the harness default the run's config pinned when the stage names no model", async () => {
    const c = await coordinatorFor({
      factory: await pinned({ "claude-code": "anthropic/claude-sonnet-5-5" }),
    });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    await c.submit();
    const assigned = await alice.assigned("c-1");
    expect(assigned.request.harness).toBe("claude-code");
    expect(assigned.request.model).toBe("anthropic/claude-sonnet-5-5");
  });

  it("names no model when nothing pinned one, as before", async () => {
    const c = await coordinatorFor({ factory: await pinned() });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    await c.submit();
    const assigned = await alice.assigned("c-1");
    expect("model" in assigned.request).toBe(false);
  });
});
