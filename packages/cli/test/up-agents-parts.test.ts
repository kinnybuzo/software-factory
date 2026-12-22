/** The pieces `factory up --agents` is built from, each on its own. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MODEL_PROXY_PLACEHOLDER_KEY } from "@agentrail/harness";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import type { AgentStageRequest, CompiledWorkflow, RunView } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAsync } from "../src/main.ts";
import { startUp, type UpRuntime } from "../src/up.ts";
import { agentLoader, workerId } from "../src/up-agents.ts";
import { every } from "../src/up-agents-runtime.ts";
import { parseUpArgs, UP_USAGE, UP_USAGE_LINE } from "../src/up-args.ts";
import { laneExecutor } from "../src/up-executor.ts";
import { startModelProxy } from "../src/up-model-proxy.ts";
import { createForgeObserver, createReviewBridge, pullRequestOf } from "../src/up-reviews.ts";
import {
  type AgentSandboxes,
  agentSandboxes,
  DOCKER_REFUSAL,
  keySwapForwarder,
  LOCAL_REFUSAL,
  poolRefusal,
} from "../src/up-sandboxes.ts";
import { memorySecretStore } from "../src/up-secrets.ts";
import { otlpEndpoint, runTelemetry } from "../src/up-telemetry.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sf-p1-32-parts-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("factory up --agents: arguments", () => {
  it("parses --owner-github-id as a positive, safe integer", () => {
    expect(parseUpArgs(["--owner", "alice", "--owner-github-id", "12345"])).toMatchObject({
      ok: true,
      args: { ownerGithubId: 12345 },
    });
    expect(parseUpArgs(["--owner-github-id", "0"])).toMatchObject({ ok: false });
    expect(parseUpArgs(["--owner-github-id", "alice"])).toMatchObject({ ok: false });
    expect(UP_USAGE_LINE).toContain("--owner-github-id");
    expect(UP_USAGE).toContain("--owner-github-id");
  });

  it("parses --agents, --owner and the development sandbox flag", () => {
    expect(
      parseUpArgs([
        "--agents",
        "--owner",
        "octo-cat",
        "--dev-unsafe-local-sandbox",
        "--repo",
        "a/b",
      ]),
    ).toMatchObject({
      ok: true,
      args: { agents: true, owner: "octo-cat", devUnsafeLocalSandbox: true, repos: ["a/b"] },
    });
    expect(parseUpArgs(["--agents", "--verify"])).toMatchObject({
      ok: true,
      args: { agents: true, verify: true },
    });
    for (const bad of [
      ["--dev-unsafe-local-sandbox"],
      ["--agents", "--demo"],
      ["--agents=yes"],
      ["--owner"],
      ["--owner", "not a login"],
      ["--app", "x"],
    ])
      expect(parseUpArgs(bad), bad.join(" ")).toMatchObject({ ok: false });
  });

  it("parses the global agent cap as a positive, safe integer", () => {
    expect(parseUpArgs(["--agents", "--max-agents", "3"])).toMatchObject({
      args: { maxAgents: 3 },
    });
    expect(parseUpArgs(["--max-agents=1"])).toMatchObject({ args: { maxAgents: 1 } });
    for (const n of ["0", "-1", "1.5", "Infinity", "9007199254740992", ""])
      expect(parseUpArgs(["--agents", `--max-agents=${n}`])).toMatchObject({ ok: false });
  });

  it("names a worker id that is a valid node id", () => {
    expect(workerId()).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/);
    expect(workerId()).not.toBe(workerId());
  });
});

describe("model proxy and run tokens", () => {
  it("issues one token per run, revokes it when the run ends, and refuses a new one after", async () => {
    const proxy = await startModelProxy({ env: { ANTHROPIC_API_KEY: "test-token-real-key" } });
    try {
      expect(proxy.providers).toEqual(["anthropic"]);
      const first = await proxy.tokens.tokenFor("r_one", { max_cost_usd: 5 });
      expect(first).toMatch(/^sfrun_[a-f0-9]{64}$/);
      expect(await proxy.tokens.tokenFor("r_one", { max_cost_usd: 5 })).toBe(first);
      await proxy.tokens.tokenFor("r_two", {});
      expect(proxy.tokens.live().sort()).toEqual(["r_one", "r_two"]);
      expect(proxy.tokens.revokeEnded(new Set(["r_two"]))).toEqual(["r_one"]);
      expect(proxy.registry.summary("r_one")?.revoked).toBe(true);
      expect(proxy.registry.summary("r_two")?.revoked).toBe(false);
      await expect(proxy.tokens.tokenFor("r_one", {})).rejects.toThrow(/ended/);
      expect((await proxy.registry.lookup(first)).ok).toBe(false);
    } finally {
      await proxy.close();
    }
  });

  it("logs a namespaced model by name instead of refusing it as invalid", async () => {
    const lines: string[] = [];
    const proxy = await startModelProxy({
      env: { OPENAI_API_KEY: "test-token-real-key" },
      log: (line) => lines.push(line),
      fetch: (async (_input: string | URL | Request, _init?: RequestInit) =>
        Response.json({ usage: { prompt_tokens: 3, completion_tokens: 1 } })) as typeof fetch,
    });
    try {
      const token = await proxy.registry.issue({
        runId: "r_ns",
        providers: ["openai"],
        models: ["openai/Qwen/Qwen2.5-Coder-7B-Instruct"],
        budget: { maxTokens: 100_000 },
        expiresAt: Date.now() + 60_000,
      });
      const res = await fetch(`${proxy.url}/openai/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "Qwen/Qwen2.5-Coder-7B-Instruct",
          max_tokens: 16,
          messages: [],
        }),
      });
      expect(res.status).toBe(200);
      // The audit line has to name the model, or spend cannot be attributed to one.
      expect(lines.at(-1)).toContain("Qwen/Qwen2.5-Coder-7B-Instruct");
      expect(lines.at(-1)).not.toContain("[invalid]");
    } finally {
      await proxy.close();
    }
  });

  it("sets a dollar cap only when a price table covers the models", async () => {
    const issue = vi.fn();
    for (const prices of [
      undefined,
      { "claude-*": { inputUsdPerMTok: 3, outputUsdPerMTok: 15 } },
    ]) {
      const proxy = await startModelProxy({ env: {}, ...(prices ? { prices } : {}) });
      const original = proxy.registry.issue.bind(proxy.registry);
      proxy.registry.issue = (grant) => {
        issue(grant.budget);
        return original(grant);
      };
      await proxy.tokens.tokenFor("r_x", { max_cost_usd: 7 });
      await proxy.close();
    }
    expect(issue.mock.calls.map(([b]) => b)).toEqual([
      { maxTokens: 50_000_000 },
      { maxTokens: 50_000_000, maxUsd: 7 },
    ]);
  });

  it("the lane swaps the placeholder for the run token; the proxy swaps that for the real key", async () => {
    const seen: { key: string | null; auth: string | null; path: string }[] = [];
    const upstream = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({
        key: headers.get("x-api-key"),
        auth: headers.get("authorization"),
        path: new URL(String(input)).pathname,
      });
      return Response.json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [{ type: "text", text: "hi" }],
        usage: { input_tokens: 3, output_tokens: 1 },
      });
    });
    const proxy = await startModelProxy({
      env: { ANTHROPIC_API_KEY: "test-token-real-key" },
      fetch: upstream as unknown as typeof fetch,
    });
    const token = await proxy.tokens.tokenFor("r_lane", {}, ["anthropic/claude-sonnet-5-5"]);
    const lane = await keySwapForwarder(proxy.url, token);
    try {
      const send = (key: string) =>
        fetch(`${lane.url}/anthropic/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": key },
          body: JSON.stringify({
            model: "claude-sonnet-5-5",
            max_tokens: 16,
            messages: [{ role: "user", content: "hi" }],
          }),
        });
      const ok = await send(MODEL_PROXY_PLACEHOLDER_KEY);
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { id: string }).id).toBe("msg_1");
      expect(seen).toEqual([{ key: "test-token-real-key", auth: null, path: "/v1/messages" }]);
      // A box holding any other key is refused before anything reaches the proxy.
      const foreign = await send("test-token-sk-ant-leaked");
      expect(foreign.status).toBe(401);
      expect(seen).toHaveLength(1);
      expect(proxy.registry.summary("r_lane")?.requests).toBe(1);
      // After the run ends, the lane's token stops working.
      proxy.tokens.revokeEnded(new Set());
      expect((await send(MODEL_PROXY_PLACEHOLDER_KEY)).status).toBe(401);
    } finally {
      await lane.close();
      await proxy.close();
    }
  });
});

describe("agent sandboxes: the egress seam", () => {
  const docker = { providers: [{ type: "docker", isolation: "container" as const }] };
  const local = { providers: [{ type: "local", isolation: "direct" as const }] };

  it("refuses Docker without an egress gateway, and local without the development flag", () => {
    const plain = agentSandboxes({ devLocal: false });
    expect(plain.types).toEqual(["ssh"]);
    expect(poolRefusal("box", docker, plain, { devLocal: false })).toBe(
      `pool box ${DOCKER_REFUSAL}`,
    );
    expect(poolRefusal("dev", local, plain, { devLocal: false })).toBe(`pool dev ${LOCAL_REFUSAL}`);
    const dev = agentSandboxes({ devLocal: true });
    expect(dev.types).toEqual(["ssh", "local"]);
    expect(poolRefusal("dev", local, dev, { devLocal: true })).toBeUndefined();
    expect(poolRefusal("box", docker, dev, { devLocal: true })).toMatch(/egress gateway/);
  });

  it("refuses an SSH pool without an egress attestation even with local development enabled", async () => {
    const dev = agentSandboxes({ devLocal: true });
    const pool = {
      name: "remote",
      spec: {
        providers: [{ type: "ssh", isolation: "vm" as const }, ...local.providers],
      },
    };
    expect(poolRefusal(pool.name, pool.spec, dev, { devLocal: true })).toMatch(
      /tunnels-only.*ADR-0012/,
    );
    const outcome = await dev.open(
      {
        runId: "r_ssh",
        stage: { id: "implement", attempt: 1 },
        pool,
        runToken: "test-token-run",
        modelProxyUrl: "http://127.0.0.1:7000",
      },
      new AbortController().signal,
    );
    expect(outcome).toMatchObject({ ok: false, error: { code: "ssh_pool_unsupported" } });
  });

  it("refuses runner egress outside the two SSH proxy destinations", async () => {
    const sandboxes = agentSandboxes({ devLocal: false });
    const outcome = await sandboxes.open(
      {
        runId: "r_ssh",
        stage: { id: "implement", attempt: 1 },
        pool: {
          name: "remote",
          spec: {
            providers: [
              {
                type: "ssh",
                isolation: "vm",
                config: {
                  egress: "tunnels-only",
                  host: "vm.example.test",
                  user: "sandbox",
                  identityFile: "/fixture/id",
                  knownHostsFile: "/fixture/known_hosts",
                },
              },
            ],
          },
        },
        runToken: "test-token-run",
        modelProxyUrl: "http://127.0.0.1:7000",
      },
      new AbortController().signal,
    );
    if (!outcome.ok) throw new Error(outcome.error.message);
    const lane = outcome.value;
    try {
      const entry = lane.sandboxes.ssh;
      if (!entry || !lane.egress) throw new Error("Expected an SSH lane");
      const egress = lane.egress({
        allow: [new URL(lane.modelProxyUrl).host, "127.0.0.1:7001", "example.test"],
        capabilities: entry.provider.capabilities(),
        providerType: "ssh",
        isolation: "vm",
      });
      expect(egress).toMatchObject({ ok: false, error: { code: "egress_unsupported" } });
    } finally {
      await lane.close();
    }
  });

  it("hands Docker pools to an installed gateway, with the run's token", async () => {
    const opened: unknown[] = [];
    const gateway: AgentSandboxes = {
      types: ["docker"],
      async open(context) {
        opened.push(context);
        return {
          ok: true,
          value: { sandboxes: {}, modelProxyUrl: "http://10.0.0.2:8080", close: async () => {} },
        };
      },
    };
    const sandboxes = agentSandboxes({ devLocal: false, gateway });
    expect(poolRefusal("box", docker, sandboxes, { devLocal: false })).toBeUndefined();
    const lane = await sandboxes.open(
      {
        runId: "r_1",
        stage: { id: "implement", attempt: 1 },
        pool: { name: "box", spec: docker },
        runToken: "sfrun_test",
        modelProxyUrl: "http://127.0.0.1:1",
      },
      new AbortController().signal,
    );
    expect(lane).toMatchObject({ ok: true, value: { modelProxyUrl: "http://10.0.0.2:8080" } });
    expect(opened).toMatchObject([{ runId: "r_1", runToken: "sfrun_test" }]);
    const refused = await sandboxes.open(
      {
        runId: "r_1",
        stage: { id: "implement", attempt: 1 },
        pool: { name: "dev", spec: local },
        runToken: "sfrun_test",
        modelProxyUrl: "http://127.0.0.1:1",
      },
      new AbortController().signal,
    );
    expect(refused).toMatchObject({ ok: false, error: { code: "no_sandbox_provider" } });
  });
});

describe("laneExecutor", () => {
  const workflow = {
    definition: { spec: { stages: [] } },
    gates: {},
  } as unknown as CompiledWorkflow;
  const request = {
    runId: "r_lane",
    stage: { id: "triage", attempt: 1 },
    pool: { name: "dev", spec: { providers: [{ type: "local", isolation: "direct" }] } },
  } as unknown as AgentStageRequest;
  const hooks = {
    signal: new AbortController().signal,
    heartbeat: async () => true,
    heartbeatMs: 1000,
  };

  it("reports a refused lane or a missing token as a failure that isn't retried", async () => {
    const tokens = {
      tokenFor: vi.fn(async () => "sfrun_x"),
      revokeEnded: () => [],
      live: () => [],
      revokeAll: () => {},
    };
    const refusing: AgentSandboxes = {
      types: [],
      open: async () => ({ ok: false, error: { code: "no_sandbox_provider", message: "nope" } }),
    };
    const executor = laneExecutor({
      sandboxes: refusing,
      tokens,
      modelProxyUrl: "http://127.0.0.1:1",
      runConfig: async () => ({ limits: { max_cost_usd: 3 }, workflow }),
      deps: {} as never,
    });
    expect(await executor.run(request, hooks)).toMatchObject({
      kind: "failed",
      retryable: false,
      error: { code: "no_sandbox_provider" },
    });
    expect(tokens.tokenFor).toHaveBeenCalledWith("r_lane", { max_cost_usd: 3 }, []);
    tokens.tokenFor.mockRejectedValueOnce(new Error("run r_lane has ended"));
    expect(await executor.run(request, hooks)).toMatchObject({
      kind: "failed",
      error: { code: "model_proxy_token" },
    });
  });

  it("always closes the lane, also when the attempt fails", async () => {
    let closing = false;
    let beatDuringClose = false;
    const closed = vi.fn(async () => {
      closing = true;
      await new Promise((resolve) => setTimeout(resolve, 100));
      closing = false;
      throw new Error("fixture close failure");
    });
    const sandboxes: AgentSandboxes = {
      types: ["local"],
      open: async () => ({
        ok: true,
        value: { sandboxes: {}, modelProxyUrl: "http://127.0.0.1:2", close: closed },
      }),
    };
    const executor = laneExecutor({
      sandboxes,
      tokens: {
        tokenFor: async () => "sfrun_x",
        revokeEnded: () => [],
        live: () => [],
        revokeAll: () => {},
      },
      modelProxyUrl: "http://127.0.0.1:1",
      runConfig: async () => ({ limits: {}, workflow }),
      deps: {} as never,
      harnesses: () => ({}),
    });
    // No sandbox provider for the pool: the executor fails, and the lane is still closed.
    const outcome = await executor.run(
      {
        ...request,
        repo: { slug: "a/b", cloneUrl: "", baseRef: "main", baseSha: "a".repeat(40) },
        outputs: [],
        agent: { meta: { name: "triage" } },
        permissions: "read_only",
        runner: { name: "r", spec: {} },
        limits: {},
      } as unknown as AgentStageRequest,
      {
        ...hooks,
        heartbeatMs: 10,
        heartbeat: async () => {
          if (closing) beatDuringClose = true;
          return true;
        },
      },
    );
    expect(outcome.kind).toBe("failed");
    expect(closed).toHaveBeenCalledTimes(1);
    expect(beatDuringClose).toBe(true);
    expect(outcome.notes).toContain("The sandbox network lane could not be closed.");
  });
});

describe("GitHub reviews into approvals", () => {
  const head = "c".repeat(40);
  const change = {
    name: "change",
    type: "git/change",
    hash: `sha256:${"9".repeat(64)}`,
    git: {
      repo: "acme/widget",
      commit: head,
      branch: "factory/r_1/implement",
      baseRef: "main",
      baseCommit: "b".repeat(40),
    },
  };
  const view = {
    runId: "r_1",
    current: { kind: "approval", stage: { id: "review", attempt: 1 }, approvalId: "ap_1" },
    approvals: {
      ap_1: {
        approvalId: "ap_1",
        status: "open",
        decisions: [],
        bindsTo: [{ name: "change", hash: change.hash }],
      },
    },
    artifacts: { change },
    versions: [change],
    effects: {
      k: {
        effect: "github.open_pull_request",
        status: "succeeded",
        result: { number: 8, url: "https://github.example/acme/widget/pull/8", headSha: head },
      },
    },
  } as unknown as RunView;
  const reviews = [
    {
      id: 1,
      user: { login: "reviewer", type: "User" },
      state: "APPROVED",
      commit_id: "d".repeat(40),
    },
    { id: 2, user: { login: "helper[bot]", type: "Bot" }, state: "APPROVED", commit_id: head },
    { id: 3, user: { login: "someone" }, state: "COMMENTED", commit_id: head },
    {
      id: 4,
      user: { login: "reviewer", type: "User" },
      state: "APPROVED",
      commit_id: head,
      body: "LGTM",
    },
  ];

  it("finds the PR from the run's effects", () => {
    expect(pullRequestOf(view)).toEqual({
      number: 8,
      url: "https://github.example/acme/widget/pull/8",
    });
  });

  it("acts on the approval for a person's review of the bound head, once, with the github_review channel", async () => {
    const calls: unknown[][] = [];
    const warnings: string[] = [];
    let etag: string | null | undefined;
    const bridge = createReviewBridge({
      get: async (_path, tag) => {
        etag = tag;
        return tag === '"v1"'
          ? new Response(null, { status: 304 })
          : Response.json(reviews, { headers: { etag: '"v1"' } });
      },
      runs: { active: async () => ["r_1"], view: async () => view },
      coordinator: {
        dismissReview: async () => {},
        finishReviews: async () => {},
        act: async (...args: unknown[]) => {
          calls.push(args);
          return { ok: true, value: undefined };
        },
      },
      onWarning: (m) => warnings.push(m),
    });
    expect(await bridge.poll()).toBe(1);
    expect(calls).toEqual([
      [
        "r_1",
        {
          kind: "decide",
          approvalId: "ap_1",
          decision: "approve",
          bindsTo: [{ name: "change", hash: change.hash }],
          comment: "LGTM",
        },
        { kind: "user", id: "reviewer" },
        "github-review:acme/widget#8:4",
        { channel: "github_review", githubReviewId: 4 },
      ],
    ]);
    // Seen reviews aren't sent again, and a quiet PR costs a 304.
    expect(await bridge.poll()).toBe(0);
    expect(etag).toBe('"v1"');
    expect(calls).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it("reports a refused decision once, and retries a transient failure", async () => {
    const warnings: string[] = [];
    const act = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: { code: "act_failed", message: "busy" } })
      .mockResolvedValue({
        ok: false,
        error: { code: "not_eligible", message: "not an approver" },
      });
    const bridge = createReviewBridge({
      get: async () => Response.json([reviews[3]]),
      runs: { active: async () => ["r_1"], view: async () => view },
      coordinator: { dismissReview: async () => {}, finishReviews: async () => {}, act },
      onWarning: (m) => warnings.push(m),
    });
    await bridge.poll();
    await bridge.poll();
    await bridge.poll();
    expect(act).toHaveBeenCalledTimes(2);
    expect(warnings).toEqual([expect.stringMatching(/review 4 by reviewer .* not an approver/)]);
  });
});

describe("the forge observer: GitHub after the merge", () => {
  const head = "c".repeat(40);
  const merge = "d".repeat(40);
  /** A `get` over a table of paths; `null` is a 404. */
  function forge(routes: Record<string, unknown>) {
    const asked: string[] = [];
    const get = async (path: string, _etag?: string | null, allow: readonly number[] = []) => {
      asked.push(path);
      const body = routes[path.replace(/^https:\/\/api\.github\.example\//, "")];
      if (body === undefined || body === null) {
        if (allow.includes(404)) return new Response("{}", { status: 404 });
        throw new Error(`GitHub HTTP 404 for ${path}`);
      }
      if (isPaged(body))
        return Response.json(body.items, {
          headers: { link: `<https://api.github.example/${body.next}>; rel="next"` },
        });
      return Response.json(body);
    };
    return { get, asked };
  }
  const isPaged = (b: unknown): b is { items: unknown; next: string } =>
    typeof b === "object" && b !== null && "next" in b;
  const pull = (fields: Record<string, unknown>) => ({
    number: 8,
    html_url: "https://github.example/acme/widget/pull/8",
    state: "open",
    merged: false,
    head: { sha: head },
    ...fields,
  });

  it("reads a pull request: merged with its merge commit, closed, or open in or out of the queue", async () => {
    const merged = forge({
      "repos/acme/widget/pulls/8": pull({
        state: "closed",
        merged: true,
        merge_commit_sha: merge,
        merged_by: { login: "github-merge-queue[bot]", type: "Bot" },
      }),
    });
    expect(
      await createForgeObserver({ get: merged.get }).pullRequest(
        { repo: "acme/widget", number: 8 },
        new AbortController().signal,
      ),
    ).toEqual({
      ok: true,
      value: {
        state: "merged",
        headSha: head,
        mergeSha: merge,
        url: "https://github.example/acme/widget/pull/8",
        by: { kind: "bot", id: "github-merge-queue[bot]" },
      },
    });
    const events = (list: string[]) => list.map((event, i) => ({ id: i + 1, event }));
    const observe = async (routes: Record<string, unknown>) =>
      (
        await createForgeObserver({ get: forge(routes).get }).pullRequest(
          { repo: "acme/widget", number: 8 },
          new AbortController().signal,
        )
      ).ok;
    const open = (list: string[]) =>
      createForgeObserver({
        get: forge({
          "repos/acme/widget/pulls/8": pull({}),
          "repos/acme/widget/issues/8/events?per_page=100": events(list),
        }).get,
      }).pullRequest({ repo: "acme/widget", number: 8 }, new AbortController().signal);
    expect(await open(["labeled", "added_to_merge_queue"])).toMatchObject({
      value: { state: "open", queued: true },
    });
    expect(
      await open(["added_to_merge_queue", "removed_from_merge_queue", "labeled"]),
    ).toMatchObject({ value: { state: "open", queued: false } });
    const unknown = await open(["labeled"]);
    expect(unknown.ok && "queued" in unknown.value).toBe(false);
    expect(await observe({ "repos/acme/widget/pulls/8": pull({ state: "closed" }) })).toBe(true);
    // A read that fails is an error value, never a throw.
    expect(await observe({})).toBe(false);
  });

  const live = (spec: Record<string, unknown>, since = 0) => ({
    runId: "r_1",
    stage: { id: "verify_live", attempt: 1 },
    gate: "post_merge_ci",
    spec: { enforcement: "advisory", ...spec } as never,
    repo: "acme/widget",
    baseRef: "main",
    sha: merge,
    since,
    until: since + 1_800_000,
  });
  const runs = (list: Record<string, unknown>[]) => ({
    total_count: list.length,
    check_runs: list,
  });
  const checksAt = `repos/acme/widget/commits/${merge}/check-runs?per_page=100`;
  const statusAt = `repos/acme/widget/commits/${merge}/status`;

  it("passes named checks once each is green, fails on a red one, and waits for the rest", async () => {
    const at = (list: Record<string, unknown>[], statuses: Record<string, unknown>[] = []) =>
      createForgeObserver({
        get: forge({ [checksAt]: runs(list), [statusAt]: { statuses } }).get,
      }).liveCheck(
        live({ kind: "builtin.required_checks", checks: ["ci", "deploy"] }),
        new AbortController().signal,
      );
    const green = { status: "completed", conclusion: "success" };
    expect(await at([{ name: "ci", ...green }], [{ context: "deploy", state: "success" }])).toEqual(
      {
        ok: true,
        value: { result: "pass", summary: "ci, deploy passed on ddddddd." },
      },
    );
    expect(await at([{ name: "ci", ...green }])).toEqual({
      ok: true,
      value: { result: "pending", summary: "Waiting for deploy." },
    });
    expect(
      await at([
        { name: "ci", status: "completed", conclusion: "failure" },
        { name: "deploy", status: "in_progress" },
      ]),
    ).toEqual({ ok: true, value: { result: "fail", summary: "ci failed on ddddddd." } });
  });

  it("combines overlapping check runs and statuses and refuses truncated lists", async () => {
    const green = { name: "ci", status: "completed", conclusion: "success" };
    const at = (state: string, maxPages = 10) =>
      createForgeObserver({
        get: forge({
          [checksAt]: runs([green]),
          [statusAt]: { items: { statuses: [{ context: "ci", state }] }, next: "page2" },
          page2: { statuses: [{ context: "deploy", state: "failure" }] },
        }).get,
        maxPages,
      });
    const signal = new AbortController().signal;
    const named = live({ kind: "builtin.required_checks", checks: ["ci"] });
    expect(await at("failure").liveCheck(named, signal)).toMatchObject({
      value: { result: "fail" },
    });
    expect(await at("pending").liveCheck(named, signal)).toMatchObject({
      value: { result: "pending" },
    });
    expect(
      await at("success").liveCheck(live({ kind: "builtin.required_checks" }), signal),
    ).toMatchObject({ value: { result: "fail" } });
    expect(await at("success", 1).liveCheck(named, signal)).toMatchObject({ ok: false });
  });

  it("with no checks named, needs every check that ran to pass, and passes an empty commit after the grace", async () => {
    const at = (list: Record<string, unknown>[], since: number) =>
      createForgeObserver({
        get: forge({ [checksAt]: runs(list), [statusAt]: null }).get,
        graceMs: 60_000,
        now: () => 100_000,
      }).liveCheck(live({ kind: "builtin.required_checks" }, since), new AbortController().signal);
    // The factory's own check run is never CI.
    const own = { name: "Factory gates", status: "completed", conclusion: "failure" };
    expect((await at([own], 90_000)).ok && (await at([own], 90_000))).toMatchObject({
      value: { result: "pending" },
    });
    expect(await at([own], 0)).toMatchObject({
      value: { result: "pass", summary: expect.stringMatching(/^No checks ran on ddddddd/) },
    });
    expect(
      await at([{ name: "lint", status: "completed", conclusion: "skipped" }], 0),
    ).toMatchObject({ value: { result: "pass", summary: "1 check passed on ddddddd." } });
    expect(await at([{ name: "lint", status: "queued" }], 0)).toMatchObject({
      value: { result: "pending" },
    });
    // A gate kind GitHub can't report is an error, and a failed read a value to retry.
    const observer = createForgeObserver({ get: forge({}).get });
    expect(
      await observer.liveCheck(
        live({ kind: "command", run: "make" }),
        new AbortController().signal,
      ),
    ).toMatchObject({ ok: true, value: { result: "error" } });
    expect(
      (
        await observer.liveCheck(
          live({ kind: "external_check", name: "ci" }),
          new AbortController().signal,
        )
      ).ok,
    ).toBe(false);
  });

  it("finds the first commit on the base that reverts the change, across pages", async () => {
    const commit = (id: string, message: string) => ({
      sha: id.repeat(40),
      html_url: `https://github.example/acme/widget/commit/${id}`,
      commit: { message },
      author: { login: "carol", type: "User" },
    });
    const search = {
      repo: "acme/widget",
      baseRef: "refs/heads/main",
      mergeSha: merge,
      headSha: head,
      pullRequest: 8,
      since: Date.parse("2026-11-25T12:00:00Z"),
      until: Date.parse("2026-12-09T12:00:00Z"),
    };
    const first =
      "repos/acme/widget/commits?sha=main&since=2026-11-25T12%3A00%3A00.000Z&until=2026-12-09T12%3A00%3A00.000Z&per_page=100";
    // Newest first, as GitHub lists them; the revert is on the second page.
    const found = forge({
      [first]: { items: [commit("1", "Fix #80 (#81)"), commit("2", "Revert #18")], next: "page2" },
      page2: [
        commit("3", 'Revert "Fix add() (#8)" (#9)\n\nReverts acme/widget#8'),
        commit("d", "merge"),
      ],
    });
    expect(
      await createForgeObserver({ get: found.get }).findRevert(
        search,
        new AbortController().signal,
      ),
    ).toEqual({
      ok: true,
      value: {
        sha: "3".repeat(40),
        url: "https://github.example/acme/widget/commit/3",
        by: { kind: "user", id: "carol" },
      },
    });
    const byMessage = forge({
      [first]: [commit("4", `Revert "x"\n\nThis reverts commit ${merge}.`)],
    });
    expect(
      (
        await createForgeObserver({ get: byMessage.get }).findRevert(
          search,
          new AbortController().signal,
        )
      ).ok,
    ).toBe(true);
    const none = forge({
      [first]: [commit("5", "Revert #18"), commit("6", "Reverts acme/widget#80")],
    });
    expect(
      await createForgeObserver({ get: none.get }).findRevert(search, new AbortController().signal),
    ).toEqual({ ok: true, value: null });
  });
});

describe("telemetry", () => {
  const at = "2026-11-25T12:00:00.000Z";
  const events = [
    {
      id: "local:1",
      type: "run.created",
      typeVersion: 1,
      stream: "run:r_t",
      actor: { kind: "system", component: "intake" },
      occurredAt: at,
      payload: {
        runId: "r_t",
        workItemId: "w_t",
        template: { name: "dev.issue-to-pr", version: 1, digest: `sha256:${"1".repeat(64)}` },
        initiator: { kind: "user", id: "owner" },
      },
    },
    {
      id: "local:2",
      type: "run.status_changed",
      typeVersion: 1,
      stream: "run:r_t",
      actor: { kind: "system", component: "coordinator" },
      occurredAt: at,
      payload: { runId: "r_t", from: "queued", to: "canceled", reason: "cancel" },
    },
  ];

  it("exports a run's spans when it ends, only when an OTLP endpoint is set", async () => {
    expect(otlpEndpoint({})).toBeUndefined();
    expect(otlpEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318/" })).toBe(
      "http://127.0.0.1:4318/v1/traces",
    );
    const posted: string[] = [];
    const acknowledged = Promise.withResolvers<void>();
    const fetch = vi.fn(async (url: string, init?: { body?: string }) => {
      await acknowledged.promise;
      posted.push(`${url} ${init?.body?.includes("r_t") ? "has the run" : ""}`);
      return { ok: true, status: 200 };
    });
    const off = runTelemetry({
      env: {},
      runEvents: async () => events as never,
      version: "0",
      fetch: fetch as never,
    });
    await off.runsEnded(["r_t"]);
    expect(off.enabled).toBe(false);
    const on = runTelemetry({
      env: { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:4318/v1/traces" },
      runEvents: async () => events as never,
      version: "0",
      fetch: fetch as never,
    });
    await on.runsEnded(["r_t"]);
    await on.runsEnded(["r_t"]);
    const closing = on.close();
    expect(on.exporter.stats().exported).toBe(0);
    acknowledged.resolve();
    await closing;
    expect(posted).toEqual(["http://127.0.0.1:4318/v1/traces has the run"]);
    expect(on.exporter.stats()).toMatchObject({ exported: 1, dropped: 0, queued: 0 });
  });

  it("finishes the final run scan and counts pending spans when the collector hangs", async () => {
    const end = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    let signal: AbortSignal | null | undefined;
    const telemetry = runTelemetry({
      env: { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector.test/v1/traces" },
      version: "0",
      runEvents: async () => events as never,
      fetch: Object.assign(
        (_input: Request | string | URL, init?: RequestInit) => {
          signal = init?.signal;
          started.resolve();
          return end.promise;
        },
        { preconnect: () => {} },
      ),
    });
    try {
      await telemetry.runsEnded(["r_t"]);
      await started.promise;
      await telemetry.close();
      expect(signal?.aborted).toBe(true);
      expect(telemetry.exporter.stats()).toMatchObject({ exported: 0, dropped: 1, queued: 0 });
    } finally {
      end.resolve(new Response());
    }
  }, 8_000);
});

describe("factory up --agents: what it refuses before starting anything", () => {
  async function factory(files: Record<string, string>) {
    const root = join(dir, "repo");
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, ".factory", path)), { recursive: true });
      await writeFile(join(root, ".factory", path), text);
    }
    return root;
  }
  const yaml = (pools: string) => `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - { id: issues, type: github.issue_labeled, filter: { label: factory, repos: [acme/widget] }, workflow: dev.issue-to-pr }
  pools:
${pools}
  routing: [{ default: main }]
  defaults: { runner: default, harness: claude-code }
`;
  const runner =
    "apiVersion: factory/v1beta1\nkind: Runner\nmetadata: { name: default }\nspec: {}\n";
  const rt = (cwd: string): UpRuntime => ({
    serve: serveNode,
    openStore: (path) => openSqlite(sqliteOpen, path),
    cwd,
    out: () => {},
    err: () => {},
    stop: new Promise(() => {}),
  });
  const args = {
    port: 0,
    stateDir: "state",
    webDir: undefined,
    demo: false,
    agents: true,
  } as const;

  async function threadFactory(workflow: string, type = "slack.app_mention", opted = true) {
    const name = workflow === "write" ? "write" : "ask";
    const doc = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  integrations: { slack: { team: T012345 } }
  intake:
    conversations: { workflow: ${workflow} }
    sources:
      - id: questions
        type: ${type}
        conversations: ${opted}
        filter: { channel: C012345, repo: acme/widget }
        workflow: ${name}
  pools:
    main: { providers: [{ type: docker, isolation: container }] }
  routing: [{ default: main }]
  defaults: { runner: default, harness: claude-code }
`;
    return factory({
      "factory.yaml": doc,
      "runners/default.yaml": runner,
      "workflows/ask.yaml": `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: {name: ${name}, version: 1, domain: software}
spec:
  artifacts: { plan: { type: text/markdown } }
  stages:
    - {id: plan, kind: agent, agent: plan, permissions: ${workflow === "write" ? "workspace_write" : "read_only"}, outputs: [plan]}
`,
    });
  }
  function slackRuntime(cwd: string, team: string, bot = "U012345") {
    const calls: string[] = [];
    const runtime: UpRuntime = {
      ...rt(cwd),
      agents: {
        env: { FACTORY_SLACK_BOT_USER_ID: "U012345" },
        secrets: memorySecretStore({
          "slack.app_token": "test-token-app",
          "slack.bot_token": "test-token-bot",
        }),
        transport: async (url) => {
          calls.push(url.pathname);
          return Response.json({ ok: true, team_id: team, user_id: bot });
        },
      },
    };
    return { runtime, calls };
  }

  it("checks the conversation workflow during validation and startup", async () => {
    const cwd = await threadFactory("missing");
    const report = await runAsync(["validate", "--json"], { cwd });
    expect(JSON.parse(report.stdout).problems).toContainEqual(
      expect.objectContaining({
        code: "unknown-workflow",
        pointer: "/spec/intake/conversations/workflow",
      }),
    );
    const { runtime, calls } = slackRuntime(cwd, "T012345");
    expect(await startUp(args, runtime)).toMatchObject({
      ok: false,
      message: expect.stringMatching(/Unknown thread workflow: missing/),
    });
    expect(calls).toEqual([]);
  });
  it("rejects a write-capable conversation workflow and unsupported sources", async () => {
    for (const [workflow, type, reason] of [
      ["write", "slack.app_mention", /must be read-only/],
      ["ask", "slack.command", /named Slack mention or GitHub comment/],
    ] as const) {
      const { runtime, calls } = slackRuntime(await threadFactory(workflow, type), "T012345");
      expect(await startUp(args, runtime)).toMatchObject({
        ok: false,
        message: expect.stringMatching(reason),
      });
      expect(calls).toEqual([]);
    }
  });
  it("authenticates only opted-in Slack sources and checks both team and bot", async () => {
    for (const [team, bot, opted, reason] of [
      ["T099999", "U012345", true, /Slack auth.test/],
      ["T012345", "U099999", true, /Slack auth.test/],
      ["T012345", "U012345", true, /egress gateway/],
      ["T099999", "U099999", false, /egress gateway/],
    ] as const) {
      const { runtime, calls } = slackRuntime(
        await threadFactory("ask", "slack.app_mention", opted),
        team,
        bot,
      );
      expect(await startUp(args, runtime)).toMatchObject({
        ok: false,
        message: expect.stringMatching(reason),
      });
      expect(calls).toEqual(opted ? ["/api/auth.test"] : []);
      if (team === "T012345" && bot === "U012345") {
        const check = await runAsync(["validate", "--json"], { cwd: runtime.cwd });
        expect(
          JSON.parse(check.stdout).problems.filter(
            (p: { severity: string }) => p.severity === "error",
          ),
        ).toEqual([]);
      }
    }
  });

  it("refuses Docker sandboxes until the egress gateway exists", async () => {
    const root = await factory({
      "factory.yaml": yaml("    main: { providers: [{ type: docker, isolation: container }] }"),
      "runners/default.yaml": runner,
    });
    const result = await startUp({ ...args }, rt(root));
    expect(result).toEqual({
      ok: false,
      message: expect.stringMatching(
        /no pool can run agents here:\n {2}pool main runs agents in Docker.*egress gateway/s,
      ),
    });
  });

  it("refuses the local provider without the development flag", async () => {
    const root = await factory({
      "factory.yaml": yaml("    main: { providers: [{ type: local, isolation: direct }] }"),
      "runners/default.yaml": runner,
    });
    const refused = await startUp({ ...args }, rt(root));
    expect(refused).toMatchObject({
      ok: false,
      message: expect.stringContaining("--dev-unsafe-local-sandbox"),
    });
  });

  it("refuses an unattested SSH pool at startup", async () => {
    const root = await factory({
      "factory.yaml": yaml("    main: { providers: [{ type: ssh, isolation: vm }] }"),
      "runners/default.yaml": runner,
    });
    const refused = await startUp(args, rt(root));
    expect(refused).toMatchObject({
      ok: false,
      message: expect.stringMatching(/no pool can run agents here:.*tunnels-only.*ADR-0012/s),
    });
  });

  it("needs a .factory/ directory and a configuration that compiles", async () => {
    expect(await startUp({ ...args }, rt(dir))).toMatchObject({
      ok: false,
      message: expect.stringMatching(/needs a \.factory\/ directory/),
    });
    const root = await factory({ "factory.yaml": "apiVersion: factory/v1beta1\nkind: Factory\n" });
    expect(await startUp({ ...args }, rt(root))).toMatchObject({
      ok: false,
      message: expect.stringMatching(/doesn't compile/),
    });
  });

  it("loads agents from .factory/agents/, else the defaults the factory ships", async () => {
    const root = await factory({
      "agents/plan.md":
        "---\nname: plan\ndescription: Our own planner.\npermissions: read_only\n---\n\nPlan it.\n",
    });
    const load = agentLoader(join(root, ".factory"));
    const own = await load("plan");
    expect(own.ok && own.value.meta.description).toBe("Our own planner.");
    const shipped = await load("triage");
    expect(shipped.ok && shipped.value.meta.name).toBe("triage");
    expect((await load("reviewer")).ok).toBe(false);
  });
});

it("refuses a model forwarder target outside loopback", async () => {
  await expect(
    keySwapForwarder("http://coord.lan:7310/model", "test-token-model").then(async (lane) =>
      lane.close(),
    ),
  ).rejects.toThrow(/loopback/);
});

describe("every: the coordinator's loops", () => {
  const MS = 2;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("holds one timer handle however long it runs, and cancelling clears it", async () => {
    const real = globalThis.setTimeout;
    const handles: unknown[] = [];
    let twentieth = () => {};
    const scheduled = new Promise<void>((resolve) => {
      twentieth = resolve;
    });
    const set = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms?: number,
    ) => {
      const handle = real(run, ms);
      if (ms === MS && handles.push(handle) === 20) twentieth();
      return handle;
    }) as never);
    const clear = vi.spyOn(globalThis, "clearTimeout");
    try {
      let runs = 0;
      const cancel = every(
        MS,
        async () => void runs++,
        () => {},
      );
      await scheduled;
      cancel();
      const cleared = clear.mock.calls.map(([handle]) => handle).filter((h) => handles.includes(h));
      expect(cleared).toEqual([handles[19]]);
      await wait(MS * 10);
      expect(runs).toBe(20);
      expect(handles).toHaveLength(20);
    } finally {
      set.mockRestore();
      clear.mockRestore();
    }
  });

  it("reports a failed run and goes on, and schedules nothing once cancelled mid-run", async () => {
    const warned: string[] = [];
    let runs = 0;
    let release = () => {};
    let started = () => {};
    const second = new Promise<void>((resolve) => {
      started = resolve;
    });
    const cancel = every(
      MS,
      async () => {
        if (++runs === 1) throw new Error("poll failed");
        started();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      (message) => warned.push(message),
    );
    await second;
    expect(warned).toEqual(["poll failed"]);
    cancel();
    release();
    await wait(MS * 10);
    expect(runs).toBe(2);
  });
});
