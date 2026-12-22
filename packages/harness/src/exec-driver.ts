/**
 * The thin exec driver: one harness CLI process per turn, run through a
 * `ProcessRunner`, its JSONL stdout mapped line by line.
 *
 * Process lifecycle for a turn:
 * 1. Spawn with the protocol's argv, `spec.env` plus the protocol's env, and
 *    the prompt on stdin.
 * 2. Read stdout through the line splitter and the turn tracker; keep the
 *    last few KiB of stderr for diagnostics.
 * 3. On the harness's terminal record, emit `turn.completed` at once and give
 *    the process `exitGraceMs` to exit before stopping it.
 * 4. To stop a process (interrupt, stall, timeout, policy): SIGINT for an
 *    interrupt or SIGTERM otherwise, then SIGTERM and SIGKILL `signalGraceMs`
 *    apart. If it still has not exited `signalGraceMs` after SIGKILL, the
 *    turn ends anyway and the process is abandoned to the sandbox teardown.
 *    So an interrupt always completes within about 3 × `signalGraceMs`.
 */

import type { HarnessCapabilities } from "./capabilities.ts";
import {
  err,
  findRawCredentials,
  type HarnessDriver,
  type HarnessSession,
  ok,
  type Result,
  type ResumeBundle,
  type SessionSpec,
  type SessionUsage,
  type TurnInput,
  type TurnResult,
  type TurnRun,
} from "./driver.ts";
import {
  addCost,
  addUsage,
  type Cost,
  type HarnessError,
  type HarnessEvent,
  harnessError,
  type Usage,
  ZERO_USAGE,
} from "./events.ts";
import { createLineSplitter } from "./jsonl.ts";
import type {
  ProcessExit,
  ProcessRunner,
  ProcessSignal,
  RunningProcess,
  SpawnResult,
} from "./process.ts";
import type { ExecProtocol } from "./protocols.ts";
import { createAsyncQueue } from "./queue.ts";
import { redactDeep, type SecretGuard } from "./secrets.ts";
import { createTurnTracker, type TurnOutcome } from "./turn.ts";

export interface ExecDriverOptions {
  readonly secretGuard?: SecretGuard;
  readonly protocol: ExecProtocol;
  readonly runner: ProcessRunner;
  /**
   * The executable to run. Default: the protocol's binary (`claude`, `codex`).
   * Tests point it at the fake harness: `{ path: process.execPath, prefixArgs: [fakeHarnessPath] }`.
   */
  readonly command?: { readonly path: string; readonly prefixArgs?: readonly string[] };
  /** Extra env for every spawn. Test knobs only; checked for credentials like `spec.env`. */
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly timing?: {
    /** Gap between escalating signals. Default 1000 ms. */
    readonly signalGraceMs?: number;
    /** How long a process may linger after its terminal record. Default 2000 ms. */
    readonly exitGraceMs?: number;
  };
  readonly clock?: () => number;
}

const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const STDERR_TAIL_BYTES = 8 * 1024;
const ZERO_COST: Cost = { usd: 0, source: "reported" };

export function createExecDriver(options: ExecDriverOptions): HarnessDriver {
  const { protocol } = options;
  const guard = options.secretGuard;
  const driverId = protocol.driverId;

  const validate = (spec: SessionSpec): HarnessError | undefined => {
    if (!spec.cwd) return harnessError("invalid_spec", "spec.cwd is required");
    if (!spec.runId || !spec.stageId) {
      return harnessError("invalid_spec", "spec.runId and spec.stageId are required");
    }
    if (spec.effort !== undefined && !protocol.efforts?.includes(spec.effort)) {
      return harnessError(
        "invalid_spec",
        `Reasoning effort ${JSON.stringify(spec.effort)} is unsupported by harness ${protocol.harness}`,
      );
    }
    if (protocol.requiresIsolatedHome && !spec.isolation?.configDir?.startsWith("/"))
      return harnessError("invalid_spec", "An absolute run-owned configDir is required");
    const checkEnv = guard?.checkEnv ?? findRawCredentials;
    const leaked = [...checkEnv(spec.env), ...checkEnv(options.extraEnv ?? {})];
    if (leaked.length > 0) {
      return harnessError(
        "secret_in_env",
        `the sandbox env sets ${leaked.join(", ")}; credentials must stay outside the box and reach the harness through the egress proxy`,
      );
    }
    return undefined;
  };

  return {
    id: driverId,
    harness: protocol.harness,
    capabilities: (): HarnessCapabilities => protocol.capabilities,
    async start(spec) {
      const invalid = validate(spec);
      if (invalid) return err(invalid);
      return ok(
        createExecSession(options, spec, {
          sessionId: undefined,
          turns: 0,
          usage: ZERO_USAGE,
          cost: ZERO_COST,
        }),
      );
    },
    async resume(bundle: ResumeBundle, spec) {
      if (
        bundle.version !== 1 ||
        bundle.harness !== protocol.harness ||
        bundle.driver !== driverId
      ) {
        return err(
          harnessError(
            "resume_mismatch",
            `bundle is for ${bundle.harness}/${bundle.driver} v${bundle.version}; this driver is ${protocol.harness}/${driverId} v1`,
          ),
        );
      }
      if (!bundle.sessionId)
        return err(harnessError("resume_mismatch", "bundle has no session id"));
      const invalid = validate(spec);
      if (invalid) return err(invalid);
      return ok(
        createExecSession(options, spec, {
          sessionId: bundle.sessionId,
          turns: bundle.turns,
          usage: bundle.usage,
          cost: bundle.cost,
        }),
      );
    },
  };
}

interface SessionStart {
  readonly sessionId: string | undefined;
  readonly turns: number;
  readonly usage: Usage;
  readonly cost: Cost;
}

interface ActiveTurn {
  interrupt(): void;
  readonly done: Promise<TurnResult>;
}

function createExecSession(
  options: ExecDriverOptions,
  spec: SessionSpec,
  initial: SessionStart,
): HarnessSession {
  const { protocol, runner } = options;
  const guard = options.secretGuard;
  const clock = options.clock ?? Date.now;
  const signalGraceMs = options.timing?.signalGraceMs ?? 1000;
  const exitGraceMs = options.timing?.exitGraceMs ?? 2000;
  const command = options.command?.path ?? protocol.binary;
  const prefixArgs = options.command?.prefixArgs ?? [];

  let sessionId = initial.sessionId;
  let turnCounter = initial.turns;
  let completedTurns = initial.turns;
  let seq = 1;
  let usage = initial.usage;
  let cost = initial.cost;
  let active: ActiveTurn | undefined;
  let closed = false;

  const runTurn = (turn: number, input: TurnInput, emit: (e: readonly HarnessEvent[]) => void) => {
    const startedAt = clock();
    const tracker = createTurnTracker({
      turn,
      firstSeq: seq,
      mapper: protocol.createMapper(spec),
      permissions: spec.permissions,
      ...(sessionId !== undefined ? { resumeSessionId: sessionId } : {}),
      ...(spec.priceTable ? { priceTable: spec.priceTable } : {}),
      ...(spec.model ? { model: spec.model } : {}),
    });

    let proc: RunningProcess | undefined;
    let interrupted = false;
    let stopReason: HarnessError | undefined;
    let stopping = false;
    let exited = false;
    let stderrTail = "";
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let abandon: (() => void) | undefined;
    const abandoned = new Promise<ProcessExit>((resolve) => {
      abandon = () => resolve({ code: null, signal: "abandoned" });
    });

    const later = (ms: number, fn: () => void) => {
      const t = setTimeout(() => {
        timers.delete(t);
        fn();
      }, ms);
      timers.add(t);
      return t;
    };
    const clearTimers = () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
    };

    /** Escalates SIGINT/SIGTERM → SIGTERM → SIGKILL → abandon. Idempotent. */
    const stop = (first: ProcessSignal) => {
      if (stopping) return;
      stopping = true;
      const steps: ProcessSignal[] =
        first === "SIGINT" ? ["SIGINT", "SIGTERM", "SIGKILL"] : ["SIGTERM", "SIGKILL"];
      steps.forEach((signal, i) => {
        later(i * signalGraceMs, () => proc?.kill(signal));
      });
      later(steps.length * signalGraceMs, () => abandon?.());
    };

    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const idleMs = spec.limits?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const resetIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        timers.delete(idleTimer);
      }
      if (stopping || exited || tracker.state.done) return;
      idleTimer = later(idleMs, () => {
        if (exited) return;
        stopReason ??= harnessError(
          "harness_stalled",
          `no output from the harness for ${idleMs} ms`,
          {
            retryable: true,
          },
        );
        stop("SIGTERM");
      });
    };

    const handleLine = (line: string) => {
      const wasDone = tracker.state.done;
      const outcome = tracker.line(guard ? guard.redact(line) : line);
      emit(outcome.events);
      if (outcome.stop && !stopping) {
        stopReason ??= outcome.stop;
        stop("SIGTERM");
      }
      if (!wasDone && tracker.state.done) {
        // Terminal record seen: the turn is over; the process gets a grace period to exit.
        if (idleTimer) clearTimeout(idleTimer);
        later(exitGraceMs, () => {
          if (!stopping) stop("SIGTERM");
        });
      }
    };

    const interrupt = () => {
      if (interrupted || tracker.state.done) return;
      interrupted = true;
      tracker.markInterrupted();
      if (proc) stop("SIGINT");
      // A sandbox whose spawn never returns must not hold the interrupt open either.
      else later(3 * signalGraceMs, () => abandon?.());
    };

    const done = (async (): Promise<TurnResult> => {
      emit(tracker.start());
      const turnInput = {
        spec,
        prompt: input.prompt,
        ...(sessionId !== undefined ? { resumeSessionId: sessionId } : {}),
      };
      const invocation = protocol.invocation(turnInput);
      const spawn = {
        command,
        args: [...prefixArgs, ...invocation.args],
        cwd: spec.cwd,
        env: protocol.requiresIsolatedHome
          ? { ...spec.env, ...options.extraEnv, ...invocation.env }
          : { ...spec.env, ...invocation.env, ...options.extraEnv },
        stdin: invocation.stdin,
      };
      // A runner that throws or rejects instead of returning `{ ok: false }`
      // is still just a failed spawn: `result` must never reject.
      const spawning = (async (): Promise<SpawnResult> => {
        try {
          return await (protocol.spawn
            ? protocol.spawn(runner, spawn, turnInput)
            : runner.spawn(spawn));
        } catch (error) {
          return {
            ok: false,
            error: { message: error instanceof Error ? error.message : String(error) },
          };
        }
      })();
      let gaveUp = false;
      const spawned = await Promise.race([
        spawning,
        abandoned.then((): SpawnResult => {
          gaveUp = true;
          return { ok: false, error: { message: "the sandbox did not start the process in time" } };
        }),
      ]);
      if (gaveUp) {
        // If the process starts after all, nobody is reading it: kill it.
        void spawning.then((late) => {
          if (late.ok) late.process.kill("SIGKILL");
        });
      }

      let exit: ProcessExit = { code: null, signal: null };
      let outcome: TurnOutcome;
      if (!spawned.ok) {
        outcome = interrupted
          ? { kind: "interrupted", exit: { code: null, signal: "abandoned" } }
          : {
              kind: "spawn_failed",
              message: guard ? guard.redact(spawned.error.message) : spawned.error.message,
            };
        if (gaveUp) exit = { code: null, signal: "abandoned" };
      } else {
        proc = spawned.process;
        if (interrupted) stop("SIGINT");
        const turnMs = spec.limits?.turnTimeoutMs;
        if (turnMs !== undefined) {
          later(turnMs, () => {
            if (tracker.state.done) return;
            stopReason ??= harnessError("turn_timeout", `turn ran longer than ${turnMs} ms`, {
              retryable: true,
            });
            stop("SIGTERM");
          });
        }
        resetIdle();
        const running = proc;
        const stdoutDone = (async () => {
          const splitter = createLineSplitter();
          for await (const chunk of running.stdout) {
            resetIdle();
            for (const line of splitter.push(chunk)) handleLine(line);
          }
          for (const line of splitter.end()) handleLine(line);
        })().catch(() => {});
        const stderrDone = (async () => {
          const decoder = new TextDecoder();
          for await (const chunk of running.stderr) {
            stderrTail = (stderrTail + decoder.decode(chunk, { stream: true })).slice(
              -STDERR_TAIL_BYTES,
            );
          }
        })().catch(() => {});

        exit = await Promise.race([running.exit, abandoned]);
        exited = true;
        // Output already written is still worth reading, but a grandchild holding the
        // pipe open must not hold the turn open: give the streams a grace period.
        later(exitGraceMs, () => abandon?.());
        await Promise.race([Promise.all([stdoutDone, stderrDone]), abandoned]);
        if (interrupted) outcome = { kind: "interrupted", exit };
        else if (stopReason) outcome = { kind: "killed", error: stopReason, exit };
        else outcome = { kind: "exited", exit };
      }
      clearTimers();
      emit(tracker.finish(outcome));

      const state = tracker.state;
      seq = state.nextSeq;
      if (state.sessionId !== undefined) sessionId = state.sessionId;
      usage = addUsage(usage, state.usage);
      cost = addCost(cost, state.cost);
      completedTurns = turn;
      return {
        turn,
        status: state.status ?? "failed",
        ...(state.result !== undefined ? { result: state.result } : {}),
        ...(state.sessionId !== undefined ? { sessionId: state.sessionId } : {}),
        usage: state.usage,
        cost: state.cost,
        ...(state.error ? { error: state.error } : {}),
        ...(state.question ? { question: state.question } : {}),
        durationMs: clock() - startedAt,
        eventCount: state.eventCount,
        diagnostics: {
          exitCode: exit.code,
          exitSignal: exit.signal,
          malformedLines: state.malformedLines,
          unknownLines: state.unknownLines,
          stderrTail: guard ? guard.redact(stderrTail) : stderrTail,
        },
      };
    })();

    return { interrupt, done };
  };

  return {
    get sessionId() {
      return sessionId;
    },
    sendTurn(input): Result<TurnRun> {
      if (closed) return err(harnessError("session_closed", "the session is closed"));
      if (active) {
        return err(
          harnessError(
            "turn_in_progress",
            "a turn is already running; this driver does not queue turns",
          ),
        );
      }
      const turn = ++turnCounter;
      const queue = createAsyncQueue<HarnessEvent>();
      const running = runTurn(turn, input, (events) => {
        for (const e of events) queue.push(guard ? redactDeep(e, guard.redact) : e);
      });
      active = running;
      const result = running.done
        .then((r) => (guard ? redactDeep(r, guard.redact) : r))
        .finally(() => {
          queue.close();
          active = undefined;
        });
      return ok({ turn, events: queue.iterable, result });
    },
    async interrupt() {
      const current = active;
      if (!current) return;
      current.interrupt();
      await current.done;
    },
    usage(): SessionUsage {
      return { usage, cost, turns: completedTurns };
    },
    exportSession(): Result<ResumeBundle> {
      if (active) return err(harnessError("turn_in_progress", "cannot export while a turn runs"));
      if (sessionId === undefined) {
        return err(harnessError("resume_mismatch", "no session id yet: run a turn first"));
      }
      return ok({
        version: 1,
        harness: protocol.harness,
        driver: protocol.driverId,
        runId: spec.runId,
        stageId: spec.stageId,
        sessionId,
        turns: completedTurns,
        cwd: spec.cwd,
        stateFiles: protocol.stateFiles(sessionId, spec),
        usage,
        cost,
      });
    },
    async close() {
      closed = true;
      const current = active;
      if (current) {
        current.interrupt();
        await current.done;
      }
    },
  };
}
