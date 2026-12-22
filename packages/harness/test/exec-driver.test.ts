import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claudeCodeProtocol,
  codexProtocol,
  createExecDriver,
  createLocalProcessRunner,
  DEFAULT_PERMISSION_POLICY,
  type ExecProtocol,
  MODEL_PROXY_PLACEHOLDER_KEY,
  opencodeProtocol,
  type ProcessRunner,
  type ProcessSignal,
  piProtocol,
  type SessionSpec,
} from "../src/index.ts";
import {
  checkEventInvariants,
  FAKE_HARNESS_PATH,
  fixtureScenario,
  runOneTurn,
} from "../src/testkit/index.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p0-03-driver-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function spec(overrides: Partial<SessionSpec> = {}): SessionSpec {
  return {
    runId: "r_test",
    stageId: "implement",
    cwd: dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
    permissions: DEFAULT_PERMISSION_POLICY,
    modelProxy: { baseUrl: "http://127.0.0.1:55500/model-proxy" },
    isolation: { configDir: join(dir, "config") },
    ...overrides,
  };
}

function fakeDriver(
  protocol: ExecProtocol,
  scenario: string,
  knobs: Record<string, string> = {},
  exitGraceMs = 1000,
) {
  return createExecDriver({
    protocol,
    runner: createLocalProcessRunner(),
    command: { path: process.execPath, prefixArgs: [FAKE_HARNESS_PATH] },
    extraEnv: { FAKE_HARNESS_SCENARIO: scenario, ...knobs },
    timing: { signalGraceMs: 200, exitGraceMs },
  });
}

function recorded(path: string): { args: string[]; prompt: string; env: Record<string, string> }[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
}

describe("exec driver: what the harness process receives", () => {
  it("Claude Code: stream-json flags, dontAsk allowlist, prompt on stdin, resume id on turn 2, proxy env", async () => {
    const record = join(dir, "record.jsonl");
    const driver = fakeDriver(claudeCodeProtocol(), "claude/multi_turn", {
      FAKE_HARNESS_RECORD: record,
      FAKE_HARNESS_RECORD_ENV: "ANTHROPIC_BASE_URL,ANTHROPIC_API_KEY,CLAUDE_CONFIG_DIR,HOME",
    });
    const scenario = fixtureScenario("claude/multi_turn");
    const started = await driver.start(spec({ model: "claude-sonnet-4-6", effort: "high" }));
    if (!started.ok) throw new Error(started.error.message);
    const session = started.value;
    for (const t of scenario.turns)
      expect((await runOneTurn(session, t.prompt)).result.status).toBe("completed");
    const [one, two] = recorded(record);
    expect(one?.args.slice(0, 5)).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
    ]);
    expect(one?.args).toEqual(
      expect.arrayContaining(["--model", "claude-sonnet-4-6", "--permission-mode", "dontAsk"]),
    );
    const allowed = one?.args.indexOf("--allowedTools") ?? -1;
    expect(one?.args.slice(allowed + 1, allowed + 5)).toEqual([
      "Read",
      "Glob",
      "Grep",
      "mcp__factory__*",
    ]);
    expect(one?.args).not.toContain("--resume");
    for (const turn of [one, two]) {
      const effort = turn?.args.indexOf("--effort") ?? -1;
      expect(turn?.args.slice(effort, effort + 2)).toEqual(["--effort", "high"]);
    }
    expect(one?.prompt).toBe(scenario.turns[0]?.prompt);
    expect(two?.args.slice(-2)).toEqual(["--resume", scenario.sessionId]);
    expect(one?.env).toEqual({
      ANTHROPIC_BASE_URL: "http://127.0.0.1:55500/model-proxy",
      ANTHROPIC_API_KEY: MODEL_PROXY_PLACEHOLDER_KEY,
      CLAUDE_CONFIG_DIR: join(dir, "config"),
      HOME: dir,
    });
    await session.close();
  });

  it("Codex: exec --json, never-approve, own sandbox, resume subcommand, prompt on stdin", async () => {
    const record = join(dir, "record.jsonl");
    const driver = fakeDriver(codexProtocol(), "codex/multi_turn", {
      FAKE_HARNESS_RECORD: record,
      FAKE_HARNESS_RECORD_ENV: "CODEX_HOME,OPENAI_API_KEY",
    });
    const scenario = fixtureScenario("codex/multi_turn");
    const started = await driver.start(spec({ effort: "xhigh" }));
    if (!started.ok) throw new Error(started.error.message);
    for (const t of scenario.turns)
      expect((await runOneTurn(started.value, t.prompt)).result.status).toBe("completed");
    const [one, two] = recorded(record);
    expect(one?.args.slice(0, 3)).toEqual(["exec", "--json", "--skip-git-repo-check"]);
    expect(one?.args).toEqual(
      expect.arrayContaining(["--sandbox", "workspace-write", "-c", 'approval_policy="never"']),
    );
    expect(one?.args.at(-1)).toBe("-");
    expect(one?.args).not.toContain("resume");
    expect(two?.args.slice(-3)).toEqual(["resume", scenario.sessionId, "-"]);
    for (const turn of [one, two]) {
      const effort = turn?.args.indexOf('model_reasoning_effort="xhigh"') ?? -1;
      expect(turn?.args.slice(effort - 1, effort + 1)).toEqual([
        "-c",
        'model_reasoning_effort="xhigh"',
      ]);
    }
    expect(one?.env).toEqual({
      CODEX_HOME: join(dir, "config"),
      OPENAI_API_KEY: MODEL_PROXY_PLACEHOLDER_KEY,
    });
    await started.value.close();
  });

  it("rejects reasoning effort the harness cannot apply", async () => {
    const claude = fakeDriver(claudeCodeProtocol(), "claude/multi_turn");
    expect(await claude.start(spec({ effort: "none" }))).toMatchObject({
      ok: false,
      error: { code: "invalid_spec", message: expect.stringContaining("claude-code") },
    });
    const opencode = fakeDriver(opencodeProtocol(), "opencode/multi_turn");
    expect(await opencode.start(spec({ effort: "high" }))).toMatchObject({
      ok: false,
      error: { code: "invalid_spec", message: expect.stringContaining("opencode") },
    });
  });

  it("OpenCode: run --format json, isolated config env, resume --session on turn 2, proxy env", async () => {
    const record = join(dir, "record.jsonl");
    const driver = fakeDriver(opencodeProtocol(), "opencode/multi_turn", {
      FAKE_HARNESS_RECORD: record,
      FAKE_HARNESS_RECORD_ENV:
        "OPENCODE_CONFIG_DIR,XDG_DATA_HOME,OPENCODE_DISABLE_PROJECT_CONFIG,ANTHROPIC_BASE_URL,ANTHROPIC_API_KEY",
    });
    const scenario = fixtureScenario("opencode/multi_turn");
    const started = await driver.start(spec({ model: "claude-sonnet-4-6" }));
    if (!started.ok) throw new Error(started.error.message);
    for (const t of scenario.turns)
      expect((await runOneTurn(started.value, t.prompt)).result.status).toBe("completed");
    const [one, two] = recorded(record);
    expect(one?.args).toEqual([
      "run",
      "--format",
      "json",
      "--model",
      "anthropic/claude-sonnet-4-6",
    ]);
    expect(two?.args.slice(-2)).toEqual(["--session", scenario.sessionId]);
    expect(one?.env).toEqual({
      OPENCODE_CONFIG_DIR: join(dir, "config"),
      XDG_DATA_HOME: `${join(dir, "config")}/data`,
      OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:55500/model-proxy",
      ANTHROPIC_API_KEY: MODEL_PROXY_PLACEHOLDER_KEY,
    });
    await started.value.close();
  });

  it("Pi: --mode json -p, isolated agent dir, --session-dir, --session on turn 2, proxy env", async () => {
    const record = join(dir, "record.jsonl");
    const driver = fakeDriver(piProtocol(), "pi/multi_turn", {
      FAKE_HARNESS_RECORD: record,
      FAKE_HARNESS_RECORD_ENV:
        "PI_CODING_AGENT_DIR,PI_SKIP_VERSION_CHECK,PI_OFFLINE,ANTHROPIC_BASE_URL,ANTHROPIC_API_KEY",
    });
    const scenario = fixtureScenario("pi/multi_turn");
    const started = await driver.start(spec({ model: "claude-sonnet-4-6" }));
    if (!started.ok) throw new Error(started.error.message);
    for (const t of scenario.turns)
      expect((await runOneTurn(started.value, t.prompt)).result.status).toBe("completed");
    const [one, two] = recorded(record);
    expect(one?.args.slice(0, 5)).toEqual([
      "--mode",
      "json",
      "-p",
      "--no-extensions",
      "--no-skills",
    ]);
    expect(one?.args).toEqual(
      expect.arrayContaining([
        "--model",
        "claude-sonnet-4-6",
        "--session-dir",
        `${join(dir, "config")}/sessions`,
      ]),
    );
    expect(one?.args).not.toContain("--session");
    expect(two?.args.slice(-2)).toEqual(["--session", scenario.sessionId]);
    expect(one?.env).toEqual({
      PI_CODING_AGENT_DIR: join(dir, "config"),
      PI_SKIP_VERSION_CHECK: "1",
      PI_OFFLINE: "1",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:55500/model-proxy",
      ANTHROPIC_API_KEY: MODEL_PROXY_PLACEHOLDER_KEY,
    });
    await started.value.close();
  });
});

describe("exec driver: credentials stay out of the box (§5.6)", () => {
  it("refuses a session env that carries a raw key, without echoing the value", async () => {
    const driver = fakeDriver(claudeCodeProtocol(), "claude/simple");
    const secret = "test-token-not-a-real-key";
    const started = await driver.start(
      spec({ env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: secret } }),
    );
    expect(started.ok).toBe(false);
    if (started.ok) return;
    expect(started.error.code).toBe("secret_in_env");
    expect(started.error.message).toContain("ANTHROPIC_API_KEY");
    expect(started.error.message).not.toContain(secret);
  });

  it("allows the proxy placeholder", async () => {
    const driver = fakeDriver(claudeCodeProtocol(), "claude/simple");
    const started = await driver.start(
      spec({ env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: MODEL_PROXY_PLACEHOLDER_KEY } }),
    );
    expect(started.ok).toBe(true);
  });
});

describe("exec driver: process lifecycle", () => {
  it("a missing binary is a failed turn, not an exception", async () => {
    const driver = createExecDriver({
      protocol: claudeCodeProtocol(),
      runner: createLocalProcessRunner(),
      command: { path: join(dir, "no-such-claude") },
    });
    const started = await driver.start(spec());
    if (!started.ok) throw new Error(started.error.message);
    const { events, result } = await runOneTurn(started.value, "hi");
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("spawn_failed");
    expect(checkEventInvariants(events)).toEqual([]);
  });

  it("emits turn.completed on the terminal record, then stops a process that lingers", async () => {
    const driver = fakeDriver(
      claudeCodeProtocol(),
      "claude/simple",
      { FAKE_HARNESS_LINGER_MS: "20000" },
      300,
    );
    const started = await driver.start(spec());
    if (!started.ok) throw new Error(started.error.message);
    const { result } = await runOneTurn(
      started.value,
      fixtureScenario("claude/simple").turns[0]?.prompt ?? "",
    );
    expect(result.status).toBe("completed");
    expect(result.durationMs).toBeLessThan(5000);
    expect(result.diagnostics.exitCode).toBe(143);
  });

  it("enforces the turn timeout", async () => {
    const driver = fakeDriver(codexProtocol(), "codex/tools", { FAKE_HARNESS_HANG_AFTER: "4" });
    const started = await driver.start(spec({ limits: { turnTimeoutMs: 300 } }));
    if (!started.ok) throw new Error(started.error.message);
    const { events, result } = await runOneTurn(
      started.value,
      fixtureScenario("codex/tools").turns[0]?.prompt ?? "",
    );
    expect(result.error?.code).toBe("turn_timeout");
    expect(checkEventInvariants(events)).toEqual([]);
  });

  it("a fail-turn policy stops the process on the first denial", async () => {
    const driver = fakeDriver(codexProtocol(), "codex/declined_command", {
      FAKE_HARNESS_DELAY_MS: "50",
    });
    const started = await driver.start(
      spec({ permissions: { ...DEFAULT_PERMISSION_POLICY, onDenied: "fail-turn" } }),
    );
    if (!started.ok) throw new Error(started.error.message);
    const { events, result } = await runOneTurn(
      started.value,
      fixtureScenario("codex/declined_command").turns[0]?.prompt ?? "",
    );
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("permission_denied");
    expect(events.some((e) => e.type === "message.completed")).toBe(false);
  });

  it("keeps unknown vendor events raw end-to-end without crashing the turn", async () => {
    const encoder = new TextEncoder();
    for (const [protocol, lines] of [
      [
        opencodeProtocol(),
        [
          '{"type":"step_start","sessionID":"ses_raw"}',
          '{"type":"opencode_vendor_ext","sessionID":"ses_raw","extra":{"k":1}}',
          '{"type":"text","sessionID":"ses_raw","part":{"id":"p1","text":"ok"}}',
          '{"type":"step_finish","sessionID":"ses_raw","part":{"reason":"stop","tokens":{"input":10,"output":2},"cost":0.001}}',
        ],
      ],
      [
        piProtocol(),
        [
          '{"type":"session","version":3,"id":"pi_raw","cwd":"/w"}',
          '{"type":"pi_vendor_ext","detail":"hello"}',
          '{"type":"message_end","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"ok"}],"stopReason":"end_turn","usage":{"input":10,"output":2,"cost":{"total":0.001}}}}',
          '{"type":"agent_end","messages":[]}',
        ],
      ],
    ] as const) {
      const runner: ProcessRunner = {
        async spawn() {
          return {
            ok: true,
            process: {
              stdout: (async function* () {
                for (const line of lines) yield encoder.encode(`${line}\n`);
              })(),
              stderr: (async function* () {})(),
              exit: Promise.resolve({ code: 0, signal: null }),
              kill() {},
            },
          };
        },
      };
      const driver = createExecDriver({ protocol, runner });
      const started = await driver.start(spec());
      if (!started.ok) throw new Error(started.error.message);
      const { events, result } = await runOneTurn(started.value, "hi");
      expect(checkEventInvariants(events)).toEqual([]);
      expect(result.status).toBe("completed");
      expect(result.result).toBe("ok");
      expect(result.diagnostics.unknownLines).toBe(1);
      expect(events.filter((e) => e.type === "raw")).toHaveLength(1);
      await started.value.close();
    }
  });
});

/** A ProcessRunner with no OS process: proves the seam can be met by anything, and covers a stuck sandbox. */
function stuckRunner(lines: string[]): { runner: ProcessRunner; signals: ProcessSignal[] } {
  const signals: ProcessSignal[] = [];
  const runner: ProcessRunner = {
    async spawn() {
      const encoder = new TextEncoder();
      return {
        ok: true,
        process: {
          stdout: (async function* () {
            for (const line of lines) yield encoder.encode(`${line}\n`);
            await new Promise(() => {});
          })(),
          stderr: (async function* () {})(),
          exit: new Promise(() => {}),
          kill(signal) {
            signals.push(signal);
          },
        },
      };
    },
  };
  return { runner, signals };
}

describe("exec driver: a sandbox that never reports exit", () => {
  it("interrupt escalates SIGINT, SIGTERM, SIGKILL, then abandons within the bound", async () => {
    const { runner, signals } = stuckRunner(['{"type":"thread.started","thread_id":"t1"}']);
    const driver = createExecDriver({
      protocol: codexProtocol(),
      runner,
      timing: { signalGraceMs: 100 },
    });
    const started = await driver.start(spec());
    if (!started.ok) throw new Error(started.error.message);
    const run = started.value.sendTurn({ prompt: "x" });
    if (!run.ok) throw new Error(run.error.message);
    const iterator = run.value.events[Symbol.asyncIterator]();
    while ((await iterator.next()).value?.type !== "session.started") {}
    const t0 = Date.now();
    await started.value.interrupt();
    expect(Date.now() - t0).toBeLessThan(1000);
    const result = await run.value.result;
    expect(result.status).toBe("interrupted");
    expect(result.diagnostics.exitSignal).toBe("abandoned");
    expect(signals).toEqual(["SIGINT", "SIGTERM", "SIGKILL"]);
    expect(started.value.sessionId).toBe("t1");
  });
});

describe("exec driver: a sandbox whose spawn never returns", () => {
  it("interrupt still ends the turn within the bound", async () => {
    const runner: ProcessRunner = { spawn: () => new Promise(() => {}) };
    const driver = createExecDriver({
      protocol: claudeCodeProtocol(),
      runner,
      timing: { signalGraceMs: 100 },
    });
    const started = await driver.start(spec());
    if (!started.ok) throw new Error(started.error.message);
    const run = started.value.sendTurn({ prompt: "x" });
    if (!run.ok) throw new Error(run.error.message);
    const t0 = Date.now();
    await started.value.interrupt();
    expect(Date.now() - t0).toBeLessThan(1000);
    const result = await run.value.result;
    expect(result.status).toBe("interrupted");
    expect(result.diagnostics.exitSignal).toBe("abandoned");
  });
});

describe("exec driver: a sandbox whose spawn throws", () => {
  it("a rejecting spawn is a failed turn, and the next turn still runs", async () => {
    const runner: ProcessRunner = {
      spawn: () => Promise.reject(new Error("sandbox exploded")),
    };
    const driver = createExecDriver({ protocol: claudeCodeProtocol(), runner });
    const started = await driver.start(spec());
    if (!started.ok) throw new Error(started.error.message);
    const first = await runOneTurn(started.value, "hi");
    expect(first.result.status).toBe("failed");
    expect(first.result.error?.code).toBe("spawn_failed");
    expect(first.result.error?.message).toContain("sandbox exploded");
    expect(checkEventInvariants(first.events)).toEqual([]);
    // The session is not wedged: a later turn is accepted, not turn_in_progress.
    const second = await runOneTurn(started.value, "again");
    expect(second.result.turn).toBe(2);
    expect(second.result.error?.code).toBe("spawn_failed");
    await started.value.close();
  });

  it("a synchronously throwing spawn is a failed turn too", async () => {
    const runner: ProcessRunner = {
      spawn: () => {
        throw new Error("sandbox exploded");
      },
    };
    const driver = createExecDriver({ protocol: claudeCodeProtocol(), runner });
    const started = await driver.start(spec());
    if (!started.ok) throw new Error(started.error.message);
    const { events, result } = await runOneTurn(started.value, "hi");
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("spawn_failed");
    expect(result.error?.message).toContain("sandbox exploded");
    expect(checkEventInvariants(events)).toEqual([]);
    await started.value.close();
  });
});
