/**
 * P2-F81 (P2-R1b finding 2): the model proxy grants a lease the model its request carries.
 *
 * Under a team policy that restricts models, compile pins each harness's default model in the
 * run's config (`RunConfig.harnessModels`), the decider checks it against the policy, and the
 * attempt's request names it. The proxy's token scope comes from that same pin: never from the
 * harness registry this installation has now, which may have moved since the workflow was
 * compiled (a resumed run after an upgrade), and never a model the pinned policy doesn't allow.
 */
import { defaultHarnessModel } from "@agentrail/agent-stage";
import type { ModelRouterSpec } from "@agentrail/contracts";
import {
  type CompiledFactory,
  type CompiledWorkflow,
  configDigestOf,
  type RunConfig,
} from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import { coordinatorFor, HELLO, implementFactory } from "../../workflow/test/dispatch-harness.ts";
import {
  type ModelProxy,
  startModelProxy,
  workflowModelGrant,
  workflowModels,
} from "../src/up-model-proxy.ts";

/** What this installation's Claude Code runs when nothing names a model. */
const INSTALLED = defaultHarnessModel("claude-code") as string;
/** What it ran when the workflow was compiled, and so what the policy was checked against. */
const PINNED = "anthropic/claude-opus-5-5";
const OTHER = "anthropic/claude-haiku-5-5";
const POLICY = { version: 9, digest: `sha256:${"9".repeat(64)}` };

const opened: ModelProxy[] = [];
afterEach(async () => {
  for (const proxy of opened.splice(0)) await proxy.close();
});

/** The one-stage workflow (`acme.implement`: Claude Code, no model named), with `patch` pinned. */
async function pinned(patch: Partial<RunConfig>): Promise<CompiledFactory> {
  const factory = await implementFactory();
  const base = factory.get("acme.implement") as CompiledWorkflow;
  const { configDigest: _old, ...config } = { ...base, ...patch };
  const workflow: CompiledWorkflow = { ...config, configDigest: configDigestOf(config) };
  return {
    workflows: [workflow],
    intake: factory.intake,
    get: (n) => (n === "acme.implement" ? workflow : undefined),
  };
}

const workflowOf = async (patch: Partial<RunConfig>) =>
  (await pinned(patch)).get("acme.implement") as CompiledWorkflow;

/** A fake provider that keeps the model of each call that reaches it. */
function provider() {
  const models: string[] = [];
  const fetch = (async (input: unknown, init?: RequestInit) => {
    const body = await new Request(input as Request, init).text();
    models.push((JSON.parse(body || "{}") as { model?: string }).model ?? "");
    return Response.json({ usage: { input_tokens: 1, output_tokens: 1 } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, models };
}

const ask = (proxy: ModelProxy, token: string, model: string) =>
  fetch(`${proxy.url}/anthropic/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": token },
    body: JSON.stringify({ model: model.split("/")[1], max_tokens: 10, messages: [] }),
  });

describe("model grants for routed attempts", () => {
  const FALLBACK = "openai/gpt-5.5";
  const ROUTED: ModelRouterSpec = {
    strategy: "rules",
    default: { model: PINNED },
    fallbacks: [{ model: FALLBACK, harness: "codex", effort: "xhigh" }],
    rules: [
      { id: "retry", when: "stage.retry_count > 0", target: { model: OTHER } },
      { id: "mismatched", when: "false", target: { model: "openai/gpt-mismatch" } },
    ],
  };

  it("grants only concrete targets of the router selected by stage precedence", async () => {
    const base = await workflowOf({});
    const stage = base.definition.spec.stages[0];
    if (stage?.kind !== "agent") throw new Error("expected an agent stage");
    stage.router = "selected";
    base.definition.spec.defaults = { ...base.definition.spec.defaults, router: "unused" };
    const workflow: CompiledWorkflow = {
      ...base,
      routers: {
        selected: ROUTED,
        unused: { strategy: "rules", default: { model: "anthropic/claude-unused" } },
      },
      factoryDefaults: { ...base.factoryDefaults, model: "anthropic/claude-shadowed" },
    };
    expect(workflowModels(workflow)).toEqual([PINNED, FALLBACK, OTHER]);
    const restricted = workflowModelGrant({
      ...workflow,
      policy: { allow: { models: [PINNED, FALLBACK] } },
    });
    expect(restricted.models).toEqual([PINNED, FALLBACK]);
    expect(restricted.refused).toEqual([expect.stringContaining(`model ${OTHER}`)]);
    delete stage.router;
    stage.model = INSTALLED;
    expect(workflowModels(workflow)).toEqual([INSTALLED]);
  });

  it("authorizes a lease's policy-eligible fallback on its overridden harness route", async () => {
    const base = await workflowOf({});
    const stage = base.definition.spec.stages[0];
    if (stage?.kind !== "agent") throw new Error("expected an agent stage");
    stage.router = "selected";
    const factory = await pinned({
      definition: base.definition,
      routers: { selected: ROUTED },
      teamPolicy: POLICY,
      policy: { allow: { harnesses: ["codex"], models: [PINNED, FALLBACK] } },
    });
    const workflow = factory.get("acme.implement") as CompiledWorkflow;
    expect(workflowModels(workflow)).toEqual([FALLBACK]);
    const c = await coordinatorFor({ factory });
    const worker = c.worker("alice-mbp");
    await worker.live.hello(worker.node, { ...HELLO, harnesses: ["codex"] });
    const runId = await c.submit();
    const assigned = await worker.assigned("c-1");
    expect(assigned.request).toMatchObject({ harness: "codex", model: FALLBACK, effort: "xhigh" });

    const upstream = provider();
    const proxy = await startModelProxy({
      env: { OPENAI_API_KEY: "test-token-openai" },
      fetch: upstream.fetch,
      live: async () => true,
    });
    opened.push(proxy);
    const tokens = proxy.leaseTokens({ runConfig: async () => ({ limits: {}, workflow }) });
    const at = Date.now();
    const minted = await tokens.mint({
      id: `mt:${assigned.lease.leaseId}`,
      runId,
      leaseId: assigned.lease.leaseId,
      expiresAt: at + 60_000,
      cap: at + 600_000,
    });
    if (!minted.ok) throw new Error(minted.error.message);
    const askCodex = (model: string) =>
      fetch(`${proxy.url}/openai/v1/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${minted.value.token}`,
        },
        body: JSON.stringify({ model, input: "test" }),
      });
    expect((await askCodex("gpt-5.5")).status).toBe(200);
    expect((await askCodex("gpt-unrelated")).status).toBe(403);
    expect(upstream.models).toEqual(["gpt-5.5"]);
  });
});

describe("model grants follow the harness's provider route", () => {
  for (const harness of ["opencode", "pi"]) {
    it(`grants ${harness} the selected model even when the pinned default uses another provider`, async () => {
      const workflow = await workflowOf({});
      const stage = workflow.definition.spec.stages[0];
      if (stage?.kind !== "agent") throw new Error("expected an agent stage");
      stage.harness = harness;
      expect(workflowModels(workflow)).toEqual(["anthropic/claude-sonnet-5-5"]);
      const openai = "openai/qwen2.5-coder:7b";
      const pinned = { ...workflow, harnessModels: { [harness]: PINNED } };
      for (const model of [openai, "anthropic/claude-sonnet-5-5", "openai/*"]) {
        stage.model = model;
        expect(workflowModels(pinned)).toEqual([model]);
      }
      stage.model = openai;
      const denied = workflowModelGrant({
        ...pinned,
        policy: { allow: { providers: ["anthropic"] } },
      });
      expect(denied.models).toEqual([]);
      expect(denied.refused[0]).toContain(openai);
    });
  }

  it("does not grant a fixed-provider harness a model on the other route", async () => {
    const workflow = await workflowOf({});
    const stage = workflow.definition.spec.stages[0];
    if (stage?.kind !== "agent") throw new Error("expected an agent stage");
    stage.harness = "claude-code";
    stage.model = "openai/qwen2.5-coder:7b";
    expect(workflowModels(workflow)).toEqual([]);
    stage.harness = "codex";
    stage.model = "anthropic/claude-sonnet-5-5";
    expect(workflowModels(workflow)).toEqual([]);
  });
});

describe("a lease's model token under a pinned model policy", () => {
  it("is scoped to the model its request carries when the pin differs from the installed default", async () => {
    expect(PINNED).not.toBe(INSTALLED);
    // The run starts and its attempt is assigned: the request names the pinned default.
    const c = await coordinatorFor({
      factory: await pinned({
        teamPolicy: POLICY,
        policy: { allow: { models: [PINNED] } },
        harnessModels: { "claude-code": PINNED },
      }),
    });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    const runId = await c.submit();
    const assigned = await alice.assigned("c-1");
    expect(assigned.request.harness).toBe("claude-code");
    expect(assigned.request.model).toBe(PINNED);
    // The coordinator restarts (an upgrade whose registry has another default), and reads the
    // run's pinned config back from its store, as `factory up` does to mint a lease's token.
    await c.restart();
    const lines: string[] = [];
    const upstream = provider();
    const proxy = await startModelProxy({
      env: { ANTHROPIC_API_KEY: "test-token-anthropic" },
      fetch: upstream.fetch,
      live: async () => true,
      log: (line) => lines.push(line),
    });
    opened.push(proxy);
    const tokens = proxy.leaseTokens({
      async runConfig(id) {
        const view = await c.t.engine.view(id);
        if (!view || !(await c.t.engine.loadConfig(view.configDigest)))
          throw new Error("missing pinned workflow");
        const workflow = c.t.engine.config(view.configDigest);
        if (!workflow) throw new Error("missing pinned workflow");
        return { limits: view.limits ?? {}, workflow };
      },
    });
    const at = Date.now();
    const minted = await tokens.mint({
      id: `mt:${assigned.lease.leaseId}`,
      runId,
      leaseId: assigned.lease.leaseId,
      expiresAt: at + 60_000,
      cap: at + 600_000,
    });
    if (!minted.ok) throw new Error(minted.error.message);
    // The token's scope is the request's model, and nothing else.
    expect(proxy.registry.runAccount(runId)?.models).toEqual([assigned.request.model]);
    // The model the request names reaches the provider; the installed default, which the policy
    // never checked, doesn't.
    expect((await ask(proxy, minted.value.token, PINNED)).status).toBe(200);
    expect((await ask(proxy, minted.value.token, INSTALLED)).status).toBe(403);
    expect(upstream.models).toEqual([PINNED.split("/")[1]]);
  });

  it("grants the pinned default, never one recomputed from the installed registry", async () => {
    const workflow = await workflowOf({
      teamPolicy: POLICY,
      policy: { allow: { models: [PINNED] } },
      harnessModels: { "claude-code": PINNED },
    });
    expect(workflowModels(workflow)).toEqual([PINNED]);
    // As a restarted coordinator restores it from its store: the same.
    expect(workflowModels(JSON.parse(JSON.stringify(workflow)) as CompiledWorkflow)).toEqual([
      PINNED,
    ]);
    // A policy that restricts by provider pins the default too.
    expect(
      workflowModels(
        await workflowOf({
          teamPolicy: POLICY,
          policy: { allow: { providers: ["anthropic"] } },
          harnessModels: { "claude-code": PINNED },
        }),
      ),
    ).toEqual([PINNED]);
  });

  it("grants nothing for a stage whose harness has no pinned default under a model policy", async () => {
    // A config pinned before defaults were kept: the stage can't start (the decider refuses it,
    // since what it would run can't be checked), and the proxy grants it no model either, even
    // one the policy would allow.
    for (const models of [[PINNED], [INSTALLED]])
      expect(
        workflowModelGrant(await workflowOf({ teamPolicy: POLICY, policy: { allow: { models } } })),
      ).toEqual({ models: [], refused: [] });
  });

  it("grants a stage's own model over the pinned default", async () => {
    const base = await workflowOf({});
    const workflow = await workflowOf({
      teamPolicy: POLICY,
      policy: { allow: { models: [PINNED, OTHER] } },
      harnessModels: { "claude-code": PINNED },
      factoryDefaults: { ...base.factoryDefaults, model: OTHER },
    });
    expect(workflowModels(workflow)).toEqual([OTHER]);
  });

  it("omits a refused harness's model and an OpenAI judge under an Anthropic-only policy", async () => {
    const workflow = await workflowOf({
      teamPolicy: POLICY,
      policy: { allow: { harnesses: [], providers: ["anthropic"] } },
      harnessModels: { "claude-code": PINNED },
      gates: { review: { kind: "llm_judge", model: "openai/*", enforcement: "advisory" } as never },
    });
    expect(workflowModels(workflow)).toEqual([]);
    expect(workflowModelGrant(workflow).refused).toHaveLength(2);
  });

  it("checks the final grant against the pinned policy", async () => {
    const base = await workflowOf({});
    // The pinned default itself isn't allowed (a config whose policy and pin disagree): refused.
    const pin = await workflowOf({
      teamPolicy: POLICY,
      policy: { allow: { models: [OTHER] } },
      harnessModels: { "claude-code": PINNED },
    });
    expect(workflowModelGrant(pin)).toEqual({
      models: [],
      refused: [`model ${PINNED} isn't allowed by team policy v9 (it allows models ${OTHER})`],
    });
    expect(workflowModels(pin)).toEqual([]);
    // A stage's own model the policy doesn't allow, by model and by provider.
    for (const allow of [{ models: [PINNED] }, { providers: ["openai"] }]) {
      const own = await workflowOf({
        teamPolicy: POLICY,
        policy: { allow },
        harnessModels: { "claude-code": PINNED },
        factoryDefaults: { ...base.factoryDefaults, model: OTHER },
      });
      const grant = workflowModelGrant(own);
      expect(grant.models).toEqual([]);
      expect(grant.refused).toHaveLength(1);
      expect(grant.refused[0]).toContain(`model ${OTHER} isn't allowed by team policy v9`);
    }
    // A judge's model the policy doesn't allow isn't granted beside the stage's.
    const judged = await workflowOf({
      teamPolicy: POLICY,
      policy: { allow: { models: [PINNED] } },
      harnessModels: { "claude-code": PINNED },
      gates: {
        ...base.gates,
        review: { kind: "llm_judge", model: OTHER, enforcement: "advisory" } as never,
      },
    });
    expect(workflowModelGrant(judged)).toMatchObject({ models: [PINNED] });
    expect(workflowModelGrant(judged).refused).toHaveLength(1);
  });

  it("says in the log which models a mint left out, once per run", async () => {
    const workflow = await workflowOf({
      teamPolicy: POLICY,
      policy: { allow: { models: [OTHER] } },
      harnessModels: { "claude-code": PINNED },
    });
    const lines: string[] = [];
    const proxy = await startModelProxy({
      env: { ANTHROPIC_API_KEY: "test-token-anthropic" },
      fetch: provider().fetch,
      live: async () => true,
      log: (line) => lines.push(line),
    });
    opened.push(proxy);
    const tokens = proxy.leaseTokens({ runConfig: async () => ({ limits: {}, workflow }) });
    const at = Date.now();
    for (const n of [1, 2]) {
      const minted = await tokens.mint({
        id: `mt:r_pin:implement:${n}`,
        runId: "r_pin",
        leaseId: `r_pin:implement:${n}`,
        expiresAt: at + 60_000,
        cap: at + 600_000,
      });
      if (!minted.ok) throw new Error(minted.error.message);
      expect((await ask(proxy, minted.value.token, PINNED)).status).toBe(403);
    }
    expect(proxy.registry.runAccount("r_pin")?.models).toEqual([]);
    expect(lines.filter((line) => line.includes("isn't allowed by team policy v9"))).toEqual([
      `model proxy: run r_pin's token leaves out a model its pinned workflow would use: model ${PINNED} isn't allowed by team policy v9 (it allows models ${OTHER})`,
    ]);
  });
});

describe("a lease's model token without a model policy", () => {
  it("is scoped to the harness's installed default, which is what a request that names no model runs", async () => {
    const c = await coordinatorFor({ factory: await pinned({}) });
    const alice = c.worker("alice-mbp");
    await alice.hello();
    await c.submit();
    const assigned = await alice.assigned("c-1");
    expect("model" in assigned.request).toBe(false);
    const workflow = await workflowOf({});
    expect(workflowModelGrant(workflow)).toEqual({ models: [INSTALLED], refused: [] });
    // A policy that restricts something else (harnesses) pins no default, and changes nothing.
    expect(
      workflowModels(
        await workflowOf({ teamPolicy: POLICY, policy: { allow: { harnesses: ["claude-code"] } } }),
      ),
    ).toEqual([INSTALLED]);
  });
});
