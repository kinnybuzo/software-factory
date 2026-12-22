import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FactoryEvent, type GateSpec, validateRef } from "@agentrail/contracts";
import {
  type BenchLease,
  digestOfSync,
  type ExecResult,
  type VerifierPass,
  type VerifierProvider,
} from "@agentrail/gates";
import { createGitHubClient } from "@agentrail/github";
import { createFakeGitHub } from "@agentrail/github/testing";
import { createBenchRunner, createPerfEvaluator, interleavedOrder } from "@agentrail/verifier";
import {
  devIssueToPrTemplate,
  dispatchGatePass,
  exclusiveBenchPlacement,
  gitChangeHash,
  memoryStore,
} from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agentRunFacts,
  blobEvidenceSink,
  buildEvaluators,
  createAgentCheckPublisher,
  createGatePassRunner,
  directoryBlobStore,
  gitChangeSource,
  parseDiff,
  UNKNOWN_MEDIA_TYPE,
} from "../src/index.ts";
import { type FixtureRepo, fixtureRepo } from "./support.ts";

const SLUG = "acme/widgets";
const RUN = "r_0123456789abcdef0123456789abcdef";
const STAGE = { id: "implement", attempt: 1 };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sf-p1-32-verify-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("directoryBlobStore", () => {
  it("is content-addressed and idempotent, and keeps the first media type", async () => {
    const blobs = directoryBlobStore(join(dir, "blobs"));
    const hash = await blobs.put("# Plan\n", "text/markdown");
    expect(hash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(await blobs.put(new TextEncoder().encode("# Plan\n"), "text/plain")).toBe(hash);
    const got = await blobs.get(hash);
    expect(new TextDecoder().decode(got?.content)).toBe("# Plan\n");
    expect(got?.mediaType).toBe("text/markdown");
    // One content file and one type file, under the evidence directory's names.
    const names = (await readdir(join(dir, "blobs"))).sort();
    expect(names).toEqual([`sha256-${hash.slice(7)}`, `sha256-${hash.slice(7)}.type`]);
  });

  it("reads a damaged or unknown blob as missing, and evidence without a type as octet-stream", async () => {
    const blobs = directoryBlobStore(join(dir, "blobs"));
    expect(await blobs.get("sha256:nope")).toBeNull();
    expect(await blobs.get(`sha256:${"0".repeat(64)}`)).toBeNull();
    const hash = await blobs.put("log line\n", "text/plain");
    await writeFile(join(dir, "blobs", `sha256-${hash.slice(7)}`), "tampered\n");
    expect(await blobs.get(hash)).toBeNull();
    // The evidence sink's files have no type file.
    const bytes = new TextEncoder().encode("junit");
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    await writeFile(join(dir, "blobs", `sha256-${hex}`), bytes);
    expect((await blobs.get(`sha256:${hex}`))?.mediaType).toBe(UNKNOWN_MEDIA_TYPE);
  });

  it("refuses a value that isn't a media type, and stores evidence with its type", async () => {
    const blobs = directoryBlobStore(join(dir, "blobs"));
    await expect(blobs.put("x", "not a type")).rejects.toThrow(/media type/);
    const link = await blobEvidenceSink(blobs).put({
      kind: "log",
      label: "tests",
      mediaType: "text/plain; charset=utf-8",
      content: "ok\n",
    });
    expect((await blobs.get(link.hash))?.mediaType).toBe("text/plain; charset=utf-8");
  });
});

/** A bare forge, and a change pushed onto a factory branch on top of `main`. */
async function forge(repo: FixtureRepo) {
  const base = await repo.commit(
    {
      "README.md": "# widgets\n",
      "src/math.js": "export const add = (a, b) => a - b;\n",
      "docs/old.md": "old name\n",
      "logo.bin": "\u0000\u0001binary",
    },
    "base",
  );
  await repo.git(["mv", "docs/old.md", "docs/new.md"]);
  const head = await repo.commit(
    {
      "src/math.js": "export const add = (a, b) => a + b;\n",
      "src/new.js": "export const two = 2;\n",
      "README.md": null,
      "logo.bin": "\u0000\u0002binary!",
    },
    "fix",
  );
  const git = {
    repo: SLUG,
    ref: `refs/heads/factory/${RUN}/implement`,
    baseRef: "main",
    baseSha: base,
    headSha: head,
  };
  return { base, head, git, hash: gitChangeHash(git) };
}

describe("gitChangeSource", () => {
  let repo: FixtureRepo;
  beforeEach(async () => {
    repo = await fixtureRepo("sf-p1-32-repo-");
  });
  afterEach(() => repo.dispose());

  it("reads files, the patch and both revisions from a local clone URL", async () => {
    const f = await forge(repo);
    const source = gitChangeSource({ cloneUrl: () => repo.dir, cacheDir: join(dir, "cache") });
    const read = await source.read(
      { git: f.git, hash: f.hash, workItem: { id: "w_1", title: "Fix add", labels: ["factory"] } },
      new AbortController().signal,
    );
    if (!read.ok) throw new Error(read.error.message);
    const { change, reader } = read.value;
    expect(change.artifactHash).toBe(f.hash);
    expect(change.head).toEqual({ ref: `factory/${RUN}/implement`, sha: f.head });
    expect(change.base).toEqual({ ref: "main", sha: f.base });
    expect(change.labels).toEqual(["factory"]);
    expect(change.author).toEqual({ login: "factory[bot]", kind: "bot" });
    const byPath = Object.fromEntries(change.files.map((file) => [file.path, file]));
    expect(byPath["src/math.js"]).toMatchObject({ status: "modified", added: 1, removed: 1 });
    expect(byPath["src/new.js"]).toMatchObject({ status: "added", added: 1, removed: 0 });
    expect(byPath["README.md"]).toMatchObject({ status: "removed", removed: 1 });
    expect(byPath["docs/new.md"]).toMatchObject({ status: "renamed", previousPath: "docs/old.md" });
    expect(byPath["logo.bin"]).toMatchObject({ binary: true });
    expect(await reader.patch()).toContain("+export const add = (a, b) => a + b;");
    const text = (b: Uint8Array | null) => (b === null ? null : new TextDecoder().decode(b));
    expect(text(await reader.readFile("base", "src/math.js"))).toContain("a - b");
    expect(text(await reader.readFile("head", "src/math.js"))).toContain("a + b");
    expect(await reader.readFile("head", "README.md")).toBeNull();
    expect(await reader.readFile("head", "src")).toBeNull();
    await expect(reader.readFile("head", "../x")).rejects.toThrow(/path/);
    // The first read of a changed file fetched them all (#263): with the object cache gone, the
    // other changed files still read, and a file outside the change has to go back to git.
    await rm(join(dir, "cache"), { recursive: true, force: true });
    expect(text(await reader.readFile("head", "src/new.js"))).toContain("export");
    expect(text(await reader.readFile("head", "docs/new.md"))).not.toBeNull();
    expect((await reader.readFile("head", "logo.bin"))?.length).toBeGreaterThan(0);
    expect(text(await reader.readFile("base", "docs/old.md"))).not.toBeNull();
    expect(text(await reader.readFile("base", "README.md"))).not.toBeNull();
    await expect(reader.readFile("head", "package.json")).rejects.toThrow();
    expect(await source.stats(f.git)).toEqual({
      // A rename names both its paths, for the risk rules and CODEOWNERS (PATH-01).
      paths: change.files.flatMap((file) =>
        file.previousPath === undefined ? [file.path] : [file.previousPath, file.path],
      ),
      linesChanged: change.files.reduce((n, file) => n + file.added + file.removed, 0),
      filesChanged: change.files.length,
    });
  });

  it("reads a changed file whose name ends in a carriage return as itself, not its sibling", async () => {
    const base = await repo.commit({ foo: "plain\n" }, "base");
    // Git for Windows won't check such a name out, so the head commit is made from objects.
    const run = (args: string[], input = "") =>
      execFileSync("git", args, {
        cwd: repo.dir,
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
        input,
      })
        .toString()
        .trim();
    const sibling = run(["rev-parse", `${base}:foo`]);
    const named = run(["hash-object", "-w", "--stdin"], "the file named foo CR\n");
    const tree = run(
      ["mktree", "-z"],
      `100644 blob ${sibling}\tfoo\x00100644 blob ${named}\tfoo\r\x00`,
    );
    const head = run([
      ...["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"],
      ...["commit-tree", "-p", base, "-m", "head", tree],
    ]);
    run(["update-ref", "refs/heads/cr", head]);
    const git = { repo: SLUG, ref: "refs/heads/cr", baseRef: "main", baseSha: base, headSha: head };
    const source = gitChangeSource({ cloneUrl: () => repo.dir, cacheDir: join(dir, "cache") });
    const read = await source.read({ git, hash: gitChangeHash(git) }, new AbortController().signal);
    if (!read.ok) throw new Error(read.error.message);
    expect(read.value.change.files.map((file) => file.path)).toEqual(["foo\r"]);
    // `cat-file --batch-check` reads `<sha>:foo\r` as `<sha>:foo`: the batch must leave it alone.
    const bytes = await read.value.reader.readFile("head", "foo\r");
    expect(bytes && new TextDecoder().decode(bytes)).toBe("the file named foo CR\n");
  });

  it("refuses ids that aren't full commits, and says what failed without the URL", async () => {
    const f = await forge(repo);
    const source = gitChangeSource({ cloneUrl: () => repo.dir, cacheDir: join(dir, "cache") });
    const short = await source.read(
      { git: { ...f.git, headSha: "abc" }, hash: f.hash },
      new AbortController().signal,
    );
    expect(short).toMatchObject({ ok: false, error: { code: "invalid_change" } });
    const missing = await source.read(
      { git: { ...f.git, headSha: "f".repeat(40) }, hash: f.hash },
      new AbortController().signal,
    );
    expect(missing).toMatchObject({ ok: false, error: { code: "change_unreadable" } });
    expect(await source.stats({ ...f.git, baseSha: "nope" })).toBeUndefined();
  });

  it("parses renames and binary files in -z output", () => {
    const raw = [
      ":100644 100644 aaa bbb M",
      "a.txt",
      ":100644 100644 aaa bbb R087",
      "old.txt",
      "new.txt",
      "2\t1\ta.txt",
      "0\t0\t",
      "old.txt",
      "new.txt",
      "",
    ].join("\0");
    expect(parseDiff(raw)).toEqual([
      { path: "a.txt", status: "modified", added: 2, removed: 1, binary: false },
      {
        path: "new.txt",
        previousPath: "old.txt",
        status: "renamed",
        added: 0,
        removed: 0,
        binary: false,
      },
    ]);
  });
});

/** A verifier whose `tests` command passes when the head's add() adds. */
function fakeVerifier(repo: FixtureRepo): VerifierProvider & { passes: number } {
  const counter = { passes: 0 };
  const provider: VerifierProvider = async (change) => {
    counter.passes++;
    const exec = async (rev: "base" | "head"): Promise<ExecResult> => {
      const sha = rev === "head" ? change.head.sha : change.base.sha;
      const source = await repo.git(["show", `${sha}:src/math.js`]);
      const ok = source.includes("a + b");
      return {
        code: ok ? 0 : 1,
        reason: "exit",
        stdout: ok ? "1 passed\n" : "not ok 1 - add(2, 3) returns 5\n",
        stderr: "",
        durationMs: 5,
      };
    };
    const pass: VerifierPass & { verifyCommands: Record<string, string> } = {
      verifyCommands: { test: "node --test" },
      exec: (rev) => exec(rev),
      readFile: async () => null,
      dispose: async () => {},
    };
    return pass;
  };
  return Object.defineProperty(provider, "passes", {
    get: () => counter.passes,
  }) as VerifierProvider & {
    passes: number;
  };
}

const GATES: Record<string, GateSpec> = {
  protected_paths: {
    kind: "builtin.protected_paths",
    paths: [".factory/**"],
    enforcement: "hard_mandatory",
  },
  diff_limits: {
    kind: "builtin.diff_limits",
    max_files: 2,
    max_lines: 1000,
    enforcement: "soft_mandatory",
  },
  tests: {
    kind: "command",
    run: "{{ runner.verify_commands.test }}",
    enforcement: "hard_mandatory",
  },
} as unknown as Record<string, GateSpec>;

type Fact = { key: string; type: string; payload: unknown };

function harness(
  repo: FixtureRepo,
  gates: Record<string, GateSpec> = GATES,
  extra: Partial<Parameters<typeof createGatePassRunner>[0]> = {},
) {
  const blobs = directoryBlobStore(join(dir, "blobs"));
  const recorded: Fact[] = [];
  const events: FactoryEvent[] = [];
  const verifier = fakeVerifier(repo);
  const github = createGitHubClient({
    baseUrl: "https://github.invalid",
    tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-gates" }) },
  });
  const runner = createGatePassRunner({
    changes: gitChangeSource({ cloneUrl: () => repo.dir, cacheDir: join(dir, "cache") }),
    plan: async () => ({ ok: true, value: { gates, runners: {} } }),
    runEvents: async () => events,
    record: async (_runId, facts) => {
      recorded.push(...facts);
      return { ok: true, value: undefined };
    },
    blobs,
    evaluators: buildEvaluators({ github }),
    verifier: { provider: verifier },
    ...extra,
  });
  return { blobs, recorded, events, verifier, runner };
}

function request(
  f: Awaited<ReturnType<typeof forge>>,
  gates: string[],
  passId = `${RUN}:implement:1:pass1`,
) {
  return {
    runId: RUN,
    stage: STAGE,
    passId,
    change: { name: "change", type: "git/change", hash: f.hash, git: f.git },
    gates,
    workItem: {
      id: "w_1",
      title: "Fix add",
      source: { type: "github.issue_labeled", externalId: `${SLUG}#7` },
      requester: { kind: "user" as const, id: "alice" },
      domain: "software",
      repo: SLUG,
      createdAt: "2026-11-25T00:00:00.000Z",
    },
  };
}

const payloadRef: Record<string, string> = {
  "gate.pass_started": "GatePassStartedPayload",
  "gate.result_recorded": "GateResultRecordedPayload",
  "gate.pass_completed": "GatePassCompletedPayload",
};

describe("createGatePassRunner", () => {
  let repo: FixtureRepo;
  beforeEach(async () => {
    repo = await fixtureRepo("sf-p1-32-repo-");
  });
  afterEach(() => repo.dispose());

  it("dispatches a fresh performance gate with a store-issued bench lease and domain reader", async () => {
    const f = await forge(repo);
    const req = request(f, ["confirm"]);
    const artifacts = { read: async () => null };
    const hash = digestOfSync;
    const seed = 3,
      reps = 2;
    const inputs = {
      harnessHash: hash("harness"),
      oracleHash: hash("oracle"),
      inputHash: hash("dataset"),
      baselineHash: hash(f.base),
      candidateHash: hash(f.head),
      seed,
      measurementOrder: interleavedOrder(seed, reps),
    };
    const plan = {
      mode: "confirm" as const,
      passId: req.passId,
      artifactHash: f.hash,
      baselineHash: inputs.baselineHash,
      candidateHash: inputs.candidateHash,
      datasetHash: inputs.inputHash,
      inputs: [hash("a"), hash("b")],
      reps,
      seed,
      minimumEffect: { numerator: 1, denominator: 10 },
      guards: { peak_rss: { numerator: 1, denominator: 10 } },
      holdout: {
        version: "v1",
        selectionInputs: [hash("c")],
        selectionDatasetHash: hash("selection"),
      },
    };
    let reservation: Pick<BenchLease, "passId" | "hostId" | "expiresAt" | "leaseId"> | undefined;
    let active: BenchLease | undefined;
    let released = false;
    const bench = createBenchRunner({
      signingKey: generateKeyPairSync("ed25519").privateKey,
      keyId: "test-lab",
      ttlMs: 60_000,
      host: {
        pool: "lab",
        hostId: "metal",
        cores: [1],
        claim: async () => ({
          reservation: reservation!,
          release: async () => {
            released = true;
          },
        }),
        observe: async () => ({
          hardware: "test-host",
          cpu: "test-cpu",
          cores: [1],
          governor: "performance",
          os: "Linux",
          kernel: "test",
          imageDigest: hash("image"),
          toolchainDigest: hash("tools"),
        }),
      },
      open: async () => ({
        inputs,
        measurement: async () => inputs,
        workspace: {
          exec: async () => ({ reason: "exit", code: 0, durationMs: 1, stdout: "", stderr: "" }),
          readFile: async () => null,
          dispose: async () => {},
        },
      }),
    });
    const placement = exclusiveBenchPlacement(memoryStore(), [
      {
        pool: "lab",
        hostId: "metal",
        cpuGovernor: "performance",
        async prepare(request, signal) {
          reservation = { ...request, hostId: "metal" };
          const claim = await bench.placement.acquire(request, signal);
          if (!claim.ok) throw Error(claim.reason);
          active = claim.lease;
        },
        async clean() {
          await active?.release();
        },
      },
    ]);
    const perf = createPerfEvaluator(plan, {
      verify: async (proof, ctx) =>
        ctx.artifacts === artifacts && !!active && bench.verify(proof, active, inputs),
      claim: async () => true,
      measure: async () =>
        plan.inputs.map((inputHash, rep) => ({
          passId: req.passId,
          inputHash,
          rep,
          baseOutput: hash("equal"),
          headOutput: hash("equal"),
          ticks: { base: 2, head: 1 },
          guards: { peak_rss: { base: 100, head: 100 } },
        })),
    });
    const gates = {
      confirm: {
        kind: "builtin.bench_compare",
        enforcement: "hard_mandatory",
        inputs: "holdout",
        reps,
      },
    } as const;
    const h = harness(repo, gates, {
      evaluators: [perf],
      verifier: {
        provider: async (change, pass) => {
          expect(pass.fresh).toBe(true);
          const workspace = await bench.provider(change, pass);
          await workspace.exec("head", { argv: ["trusted-benchmark"] }, pass.signal);
          return workspace;
        },
      },
    });
    const definition = devIssueToPrTemplate();
    definition.spec.stages = [{ id: STAGE.id, kind: "gate", runner: "bench", gates: ["confirm"] }];
    const config = {
      definition,
      pin: { name: "bench", version: 1, digest: hash("template") },
      configDigest: hash("config"),
      source: { file: "bench.yaml" },
      factoryDefaults: {},
      routing: [],
      pools: {},
      profiles: {},
      approvals: {},
      gates,
      agents: {},
      runners: {
        bench: {
          exclusive: true,
          pool: "lab",
          cpu_pinning: true,
          cpu_governor: "performance" as const,
          lifetime: { idle_timeout: "1m" },
        },
      },
    };
    const result = await dispatchGatePass(
      config,
      h.runner,
      placement,
      { ...req, fresh: true, artifacts },
      new AbortController().signal,
    );
    expect(result, JSON.stringify(h.recorded)).toMatchObject({
      ok: true,
      value: { outcome: "satisfied" },
    });
    expect(released).toBe(true);
  });

  it("records a satisfied pass event by event, each one a valid catalog payload", async () => {
    const f = await forge(repo);
    const h = harness(repo, {
      ...GATES,
      diff_limits: { ...GATES.diff_limits, max_files: 40 } as GateSpec,
    });
    const result = await h.runner.run(
      request(f, ["protected_paths", "diff_limits", "tests"]),
      new AbortController().signal,
    );
    expect(result).toEqual({ ok: true, value: { outcome: "satisfied" } });
    expect(h.recorded.map((r) => r.type)).toEqual([
      "gate.pass_started",
      "gate.result_recorded",
      "gate.result_recorded",
      "gate.result_recorded",
      "gate.pass_completed",
    ]);
    expect(h.recorded.map((r) => r.key)).toEqual(
      [1, 2, 3, 4, 5].map((n) => `${RUN}:implement:1:pass1:${n}`),
    );
    for (const fact of h.recorded) {
      const ref = `events.schema.json#/$defs/${payloadRef[fact.type]}`;
      const checked = validateRef(ref, fact.payload);
      expect(checked.ok, `${fact.type}: ${JSON.stringify(checked)}`).toBe(true);
      expect((fact.payload as { artifactHash?: string }).artifactHash).toBe(f.hash);
    }
    expect(h.recorded[0]?.payload).toMatchObject({ trigger: "submit" });
    expect(h.verifier.passes).toBe(1);
  });

  it("returns structured feedback for a failed pass, stored as a blob", async () => {
    const repoBug = await forge(repo);
    // A head that still subtracts.
    const head = await repo.commit({ "src/math.js": "export const add = (a, b) => a - b; //\n" });
    const git = { ...repoBug.git, headSha: head };
    const f = { ...repoBug, head, git, hash: gitChangeHash(git) };
    const h = harness(repo, {
      ...GATES,
      diff_limits: { ...GATES.diff_limits, max_files: 40 } as GateSpec,
    });
    const result = await h.runner.run(
      request(f, ["protected_paths", "diff_limits", "tests"]),
      new AbortController().signal,
    );
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.outcome).toBe("failed");
    expect(result.value.feedback?.text).toContain("tests");
    const stored = await h.blobs.get(result.value.feedback?.hash as string);
    expect(stored?.mediaType).toBe("application/json");
    expect(JSON.parse(new TextDecoder().decode(stored?.content))).toMatchObject({
      outcome: "failed",
    });
    const failed = h.recorded.find(
      (r) => r.type === "gate.result_recorded" && (r.payload as { gate: string }).gate === "tests",
    );
    expect(failed?.payload).toMatchObject({ result: "fail", fingerprint: expect.any(String) });
  });

  it("honours a waiver of a soft_mandatory gate recorded in the run's log", async () => {
    const f = await forge(repo);
    const h = harness(repo);
    // diff_limits allows 2 files; the change has 5.
    const first = await h.runner.run(request(f, ["diff_limits"]), new AbortController().signal);
    expect(first).toMatchObject({ ok: true, value: { outcome: "failed" } });
    h.events.push({
      type: "gate.waived",
      typeVersion: 1,
      stream: `run:${RUN}`,
      actor: { kind: "user", id: "owner" },
      occurredAt: "2026-11-25T01:00:00.000Z",
      payload: {
        runId: RUN,
        stage: STAGE,
        gate: "diff_limits",
        artifactHash: f.hash,
        reason: "A wide but mechanical rename.",
      },
    } as unknown as FactoryEvent);
    const second = await h.runner.run(
      request(f, ["diff_limits"], `${RUN}:implement:1:pass2`),
      new AbortController().signal,
    );
    expect(second).toEqual({ ok: true, value: { outcome: "satisfied" } });
  });

  it("keeps the pass's outcome when publishing its check run fails or throws", async () => {
    const f = await forge(repo);
    const warnings: string[] = [];
    const h = harness(
      repo,
      { ...GATES, diff_limits: { ...GATES.diff_limits, max_files: 40 } as GateSpec },
      {
        checks: {
          publish: async () => {
            throw new Error("GitHub is down");
          },
        },
        onWarning: (m) => warnings.push(m),
      },
    );
    const result = await h.runner.run(
      request(f, ["protected_paths", "tests"]),
      new AbortController().signal,
    );
    expect(result).toEqual({ ok: true, value: { outcome: "satisfied" } });
    expect(warnings).toEqual([expect.stringContaining("GitHub is down")]);
  });

  it("answers an unknown gate, an unreadable change and a cancel with errors", async () => {
    const f = await forge(repo);
    const h = harness(repo);
    expect(await h.runner.run(request(f, ["nope"]), new AbortController().signal)).toMatchObject({
      ok: false,
      error: { code: "gate_config" },
    });
    const gone = { ...f, git: { ...f.git, headSha: "e".repeat(40) } };
    expect(
      await h.runner.run(request(gone, ["tests"]), new AbortController().signal),
    ).toMatchObject({
      ok: false,
      error: { code: "change_unreadable" },
    });
    const controller = new AbortController();
    controller.abort();
    const canceled = await h.runner.run(request(f, ["tests"]), controller.signal);
    expect(canceled.ok).toBe(false);
  });
});

describe("createAgentCheckPublisher", () => {
  let repo: FixtureRepo;
  beforeEach(async () => {
    repo = await fixtureRepo("sf-p1-32-repo-");
  });
  afterEach(() => repo.dispose());

  it("waits for a pull request, then publishes the pass once, as the Factory gates check run", async () => {
    const f = await forge(repo);
    const h = harness(repo, {
      ...GATES,
      diff_limits: { ...GATES.diff_limits, max_files: 40 } as GateSpec,
    });
    const req = request(f, ["protected_paths", "diff_limits", "tests"]);
    await h.runner.run(req, new AbortController().signal);
    // The run's log as the engine writes it: the work item, the run, the change, the pass.
    const at = "2026-11-25T02:00:00.000Z";
    const envelope = (type: string, payload: unknown) =>
      ({
        type,
        typeVersion: 1,
        stream: `run:${RUN}`,
        occurredAt: at,
        payload,
      }) as unknown as FactoryEvent;
    const events: FactoryEvent[] = [
      envelope("work_item.created", { workItem: req.workItem }),
      envelope("run.created", {
        runId: RUN,
        workItemId: "w_1",
        template: { name: "dev.issue-to-pr", version: 1, digest: `sha256:${"1".repeat(64)}` },
      }),
      envelope("artifact.recorded", {
        manifest: {
          hash: f.hash,
          name: "change",
          type: "git/change",
          git: {
            repo: SLUG,
            commit: f.head,
            baseCommit: f.base,
            baseRef: "main",
            branch: `factory/${RUN}/implement`,
          },
        },
      }),
      ...(["transcript", "control_transcript"] as const).map(
        (slot) =>
          ({
            ...envelope("artifact.recorded", { runId: RUN, slot }),
            typeVersion: 2,
          }) as FactoryEvent,
      ),
      ...h.recorded.map((r) => envelope(r.type, r.payload)),
    ];
    const fake = await createFakeGitHub({ repos: [{ slug: SLUG, checks: [] }] });
    try {
      const github = createGitHubClient({
        baseUrl: fake.baseUrl,
        tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-checks" }) },
        maxRetries: 0,
      });
      const publisher = createAgentCheckPublisher({
        github,
        runEvents: async () => events,
        changes: gitChangeSource({ cloneUrl: () => repo.dir, cacheDir: join(dir, "cache") }),
        detailsUrl: (runId) => `http://127.0.0.1:7347/runs/${runId}`,
      });
      const signal = new AbortController().signal;
      expect(await publisher.publish(RUN, {}, signal)).toEqual({ ok: true, value: {} });
      expect(fake.repos.get(SLUG)?.checks).toEqual([]);
      const pull = { number: 8, url: `https://github.example/${SLUG}/pull/8` };
      const first = await publisher.publish(RUN, { pull }, signal);
      expect(first).toEqual({ ok: true, value: { checkRunId: 1 } });
      events.push(
        envelope("effect.succeeded", {
          runId: RUN,
          idempotencyKey: `${RUN}:open_pr:1:github.open_pull_request`,
          effect: "github.open_pull_request",
          kind: "outbox",
          result: { ...pull, headSha: f.head },
        }),
      );
      expect(agentRunFacts(events).pull).toEqual(pull);
      const newer = [
        ...events,
        {
          ...envelope("artifact.recorded", { runId: RUN, kind: "git/change" }),
          typeVersion: 2,
        } as FactoryEvent,
      ];
      expect(agentRunFacts(newer).current).toBeUndefined();
      expect(agentRunFacts(newer).pass).toBeUndefined();
      expect(await publisher.publish(RUN, {}, signal)).toEqual({
        ok: true,
        value: { checkRunId: 1 },
      });
      const checks = fake.repos.get(SLUG)?.checks ?? [];
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({
        name: "Factory gates",
        head_sha: f.head,
        status: "completed",
        conclusion: "success",
        external_id: `${RUN}:implement:1:pass1`,
        details_url: `http://127.0.0.1:7347/runs/${RUN}`,
      });
      expect(String(checks[0]?.output?.title)).toMatch(
        /^Ready for review: 3 of 3 required checks passed/,
      );
    } finally {
      await fake.close();
    }
  });
});
