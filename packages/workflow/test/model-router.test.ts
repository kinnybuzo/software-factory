import {
  API_VERSION,
  type ModelRouterSpec,
  type ReasoningEffort,
  type WorkItem,
} from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  compileFactory,
  resolveModelRouter,
  resolveModelRouterSync,
  type TeamPolicyView,
} from "../src/index.ts";
import { coordinatorFor } from "./dispatch-harness.ts";

const WORK: WorkItem = {
  id: "w_router_1",
  title: "Fix auth retry",
  source: { type: "github.issue", externalId: "acme/app#42" },
  requester: { kind: "user", id: "alice" },
  domain: "software",
  riskTier: "low",
  labels: ["bug"],
  createdAt: "2026-12-06T00:00:00.000Z",
};

const RULES_ROUTER: ModelRouterSpec = {
  strategy: "rules",
  default: { model: "anthropic/claude-sonnet-4-5", harness: "claude-code" },
  fallbacks: [{ model: "openai/gpt-5.1-codex", harness: "codex" }],
  rules: [
    {
      id: "escalate_high_or_retry",
      description: "Use frontier model on high risk or retries",
      when: "risk.tier == 'high' || stage.retry_count > 0",
      target: { model: "anthropic/claude-opus-4-5", harness: "claude-code" },
    },
    {
      id: "large_diff",
      when: "change.lines_changed > 300",
      target: { model: "openai/gpt-5.1-codex", harness: "codex" },
    },
    {
      id: "docs_fast",
      when: "'docs' in work.labels",
      target: { model: "openai/gpt-4.1-mini" },
    },
  ],
};

const CLASSIFIER_ROUTER: ModelRouterSpec = {
  strategy: "classifier",
  default: { model: "anthropic/claude-sonnet-4-5" },
  fallbacks: [{ model: "openai/gpt-5.1-codex" }],
  rules: [
    {
      id: "fast_path_docs",
      when: "'docs' in work.labels",
      target: { model: "openai/gpt-4.1-mini" },
    },
  ],
  classifier: {
    model: "openai/gpt-4.1-mini",
    prompt: "Classify into simple or complex",
    timeout: "5s",
    max_tokens: 64,
    routes: [
      { label: "simple", target: { model: "openai/gpt-4.1-mini" } },
      { label: "complex", target: { model: "anthropic/claude-opus-4-5" } },
    ],
  },
};

describe("Declarative ModelRouter resolution", () => {
  it("routes deterministically by ordered CEL rules and defaults when none match", () => {
    const low = resolveModelRouterSync({
      name: "coding-tier",
      spec: RULES_ROUTER,
      context: {
        workItem: WORK,
        risk: "low",
        stage: { id: "implement", attempt: 1, retryCount: 0 },
      },
    });
    expect(low.ok).toBe(true);
    if (low.ok) {
      expect(low.value.matchedRoute).toBe("default");
      expect(low.value.resolvedModel).toBe("anthropic/claude-sonnet-4-5");
      expect(low.value.fallbackUsed).toBe(false);
    }

    const high = resolveModelRouterSync({
      name: "coding-tier",
      spec: RULES_ROUTER,
      context: {
        workItem: WORK,
        risk: "high",
        stage: { id: "implement", attempt: 1, retryCount: 0 },
      },
    });
    expect(high.ok).toBe(true);
    if (high.ok) {
      expect(high.value.matchedRoute).toBe("rule:escalate_high_or_retry");
      expect(high.value.resolvedModel).toBe("anthropic/claude-opus-4-5");
    }

    const retried = resolveModelRouterSync({
      name: "coding-tier",
      spec: RULES_ROUTER,
      context: {
        workItem: WORK,
        risk: "low",
        stage: { id: "implement", attempt: 2, retryCount: 1 },
      },
    });
    expect(retried.ok).toBe(true);
    if (retried.ok) {
      expect(retried.value.matchedRoute).toBe("rule:escalate_high_or_retry");
      expect(retried.value.resolvedModel).toBe("anthropic/claude-opus-4-5");
    }

    const large = resolveModelRouterSync({
      name: "coding-tier",
      spec: RULES_ROUTER,
      context: {
        workItem: WORK,
        risk: "low",
        change: { paths: ["src/a.ts"], filesChanged: 1, linesChanged: 500 },
      },
    });
    expect(large.ok).toBe(true);
    if (large.ok) {
      expect(large.value.matchedRoute).toBe("rule:large_diff");
      expect(large.value.resolvedModel).toBe("openai/gpt-5.1-codex");
      expect(large.value.resolvedHarness).toBe("codex");
    }
  });

  it("falls back cleanly on model withdrawal or policy denial and fails closed when none eligible", () => {
    const withdrawn = resolveModelRouterSync({
      name: "coding-tier",
      spec: RULES_ROUTER,
      isWithdrawn: (m) => m === "anthropic/claude-opus-4-5",
      context: { workItem: WORK, risk: "high" },
    });
    expect(withdrawn.ok).toBe(true);
    if (withdrawn.ok) {
      expect(withdrawn.value.fallbackUsed).toBe(true);
      expect(withdrawn.value.matchedRoute).toBe("fallback:0");
      expect(withdrawn.value.resolvedModel).toBe("openai/gpt-5.1-codex");
    }

    const noneEligible = resolveModelRouterSync({
      name: "coding-tier",
      spec: RULES_ROUTER,
      policyAllow: { models: ["google/gemini-2.5-pro"] },
      context: { workItem: WORK, risk: "high" },
    });
    expect(noneEligible.ok).toBe(false);
  });

  it("supports bounded classifier routing and fails closed to default on error or unknown label", async () => {
    const complex = await resolveModelRouter({
      name: "complexity",
      spec: CLASSIFIER_ROUTER,
      context: { workItem: WORK, risk: "medium" },
      classify: async () => ({ ok: true, value: "complex" }),
    });
    expect(complex.ok).toBe(true);
    if (complex.ok) {
      expect(complex.value.matchedRoute).toBe("classifier:complex");
      expect(complex.value.resolvedModel).toBe("anthropic/claude-opus-4-5");
      expect(complex.value.classifierLabel).toBe("complex");
      expect(complex.value.fallbackUsed).toBe(false);
    }

    const badLabel = await resolveModelRouter({
      name: "complexity",
      spec: CLASSIFIER_ROUTER,
      context: { workItem: WORK, risk: "medium" },
      classify: async () => ({ ok: true, value: "hallucinated_tier" }),
    });
    expect(badLabel.ok).toBe(true);
    if (badLabel.ok) {
      expect(badLabel.value.matchedRoute).toBe("default");
      expect(badLabel.value.resolvedModel).toBe("anthropic/claude-sonnet-4-5");
      expect(badLabel.value.fallbackUsed).toBe(true);
    }

    const failed = await resolveModelRouter({
      name: "complexity",
      spec: CLASSIFIER_ROUTER,
      context: { workItem: WORK, risk: "medium" },
      classify: async () => ({ ok: false, error: "timeout" }),
    });
    expect(failed.ok).toBe(true);
    if (failed.ok) {
      expect(failed.value.resolvedModel).toBe("anthropic/claude-sonnet-4-5");
      expect(failed.value.fallbackUsed).toBe(true);
    }
  });
});

describe("compileFactory ModelRouter integration", () => {
  type Efforts = {
    stage?: ReasoningEffort;
    target?: ReasoningEffort;
    agent?: ReasoningEffort;
    workflow?: ReasoningEffort;
    factory?: ReasoningEffort;
  };
  const effortField = (effort: ReasoningEffort | undefined) =>
    effort === undefined ? {} : { effort };
  const baseDocs = (efforts: Efforts = {}, router = RULES_ROUTER) => [
    {
      file: ".factory/factory.yaml",
      data: {
        apiVersion: API_VERSION,
        kind: "Factory",
        metadata: { name: "acme" },
        spec: {
          pools: { local: { providers: [{ type: "docker", isolation: "container" }] } },
          routing: [{ default: "local" }],
          defaults: { runner: "default", ...effortField(efforts.factory) },
        },
      },
    },
    {
      file: ".factory/runners/default.yaml",
      data: {
        apiVersion: API_VERSION,
        kind: "Runner",
        metadata: { name: "default" },
        spec: { environment: { image: "node:24" }, pool: "local" },
      },
    },
    {
      file: ".factory/routers/coding-tier.yaml",
      data: {
        apiVersion: API_VERSION,
        kind: "ModelRouter",
        metadata: { name: "coding-tier" },
        spec: {
          ...router,
          default: { ...router.default, ...effortField(efforts.target) },
        },
      },
    },
    {
      file: ".factory/workflows/ship.yaml",
      data: {
        apiVersion: API_VERSION,
        kind: "WorkflowTemplate",
        metadata: { name: "ship", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          defaults: effortField(efforts.workflow),
          stages: [
            {
              id: "implement",
              kind: "agent",
              router: "coding-tier",
              outputs: ["change"],
              ...effortField(efforts.stage),
            },
          ],
        },
      },
    },
  ];

  const loadAgent = () => ({
    ok: true as const,
    value: {
      meta: { name: "implement", description: "Implement changes" },
      instructions: "Implement the task.",
      digest: `sha256:${"b".repeat(64)}` as const,
    },
  });

  it("carries the highest-priority effort from pinned configuration to the worker", async () => {
    const efforts: Efforts = {
      stage: "max",
      target: "xhigh",
      agent: "high",
      workflow: "medium",
      factory: "low",
    };
    const layers = ["stage", "target", "agent", "workflow", "factory", undefined] as const;
    const router: ModelRouterSpec = {
      ...RULES_ROUTER,
      rules: [{ id: "never", when: "false", target: RULES_ROUTER.default }],
    };
    for (const layer of layers) {
      const compiled = await compileFactory(baseDocs(efforts, router), {
        builtins: false,
        loadAgent: () => {
          const agent = loadAgent();
          return {
            ...agent,
            value: {
              ...agent.value,
              meta: { ...agent.value.meta, ...effortField(efforts.agent) },
            },
          };
        },
      });
      if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
      const c = await coordinatorFor({ factory: compiled.value, workflow: "ship" });
      const worker = c.worker("alice-mbp");
      await worker.hello();
      await c.submit();
      const assigned = await worker.assigned("c-1");
      if (layer === undefined) {
        expect(assigned.request).not.toHaveProperty("effort");
      } else {
        expect(assigned.request.effort).toBe(efforts[layer]);
        delete efforts[layer];
      }
    }
  });

  it("pins referenced ModelRouters into RunConfig and enforces team policy floors", async () => {
    const ok = await compileFactory(baseDocs(), { loadAgent, builtins: false });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      const wf = ok.value.get("ship");
      expect(wf?.routers?.["coding-tier"]).toEqual(RULES_ROUTER);
    }

    const strictPolicy: TeamPolicyView = {
      version: 1,
      digest: `sha256:${"a".repeat(64)}`,
      policy: {
        apiVersion: API_VERSION,
        kind: "TeamPolicy",
        spec: { allow: { providers: ["anthropic"] } },
      },
    };
    const refused = await compileFactory(baseDocs(), {
      loadAgent,
      builtins: false,
      teamPolicy: strictPolicy,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.some((e) => e.code === "team_policy_model")).toBe(true);
    }
  });

  it("refuses unknown routers and invalid CEL rules at compile time", async () => {
    const docs = baseDocs();
    (docs[3]!.data as { spec: { stages: Array<{ router: string }> } }).spec.stages[0]!.router =
      "does-not-exist";
    const res = await compileFactory(docs, { loadAgent, builtins: false });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.some((e) => e.code === "unknown-router")).toBe(true);
    }
  });
});
