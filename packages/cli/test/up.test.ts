import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  API_ROUTES,
  type FactoryEvent,
  type InboxResponse,
  type RunDetailResponse,
  type RunsResponse,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { run, VERSION } from "../src/main.ts";
import {
  checkoutWebDir,
  defaultStateDir,
  parentAlive,
  startUp,
  type UpRuntime,
  up,
} from "../src/up.ts";
import { DEFAULT_PORT, parseUpArgs } from "../src/up-args.ts";

// The test picks the SQLite driver for its runtime (ADR-0007); each import is lazy.
const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

const bin = join(import.meta.dirname, "..", "src", "bin.ts");
const OWNER = { kind: "user", id: "tester", displayName: "Tester" } as const;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p1-05-up-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function runtime(extra: Partial<UpRuntime> = {}): UpRuntime {
  return {
    serve: serveNode,
    openStore: (path) => openSqlite(sqliteOpen, path),
    cwd: dir,
    out: () => {},
    err: () => {},
    stop: new Promise(() => {}),
    owner: OWNER,
    ...extra,
  };
}

/** Reads SSE events from a fetch body until `count` arrive. */
async function sse(body: ReadableStream<Uint8Array>, count: number, ms = 8000) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const events: FactoryEvent[] = [];
  let buffer = "";
  const deadline = Date.now() + ms;
  while (events.length < count && Date.now() < deadline) {
    const next = await Promise.race([
      reader.read(),
      new Promise<null>((r) => setTimeout(() => r(null), Math.max(1, deadline - Date.now()))),
    ]);
    if (!next || next.done) break;
    buffer += decoder.decode(next.value, { stream: true });
    for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
      const data = buffer
        .slice(0, end)
        .split("\n")
        .find((l) => l.startsWith("data: "));
      buffer = buffer.slice(end + 2);
      if (data) events.push(JSON.parse(data.slice(6)) as FactoryEvent);
    }
  }
  await reader.cancel();
  return events;
}

describe("factory up: installed web app", () => {
  it("follows a symlink to the installed web app even when its assets are missing", () => {
    const bin = join(dir, "prefix", "bin");
    const web = join(dir, "prefix", "share", "factory", "web");
    mkdirSync(bin, { recursive: true });
    const factory = join(bin, "factory");
    writeFileSync(factory, "");
    const symlink = join(dir, "factory");
    symlinkSync(factory, symlink);
    const checkout = resolve(import.meta.dirname, "../../../apps/web/dist");

    expect(checkoutWebDir({ executablePath: symlink })).toBe(
      join(realpathSync(bin), "../share/factory/web"),
    );
    mkdirSync(web, { recursive: true });
    writeFileSync(join(web, "index.html"), "installed");
    expect(checkoutWebDir({ executablePath: symlink })).toBe(realpathSync(web));
    expect(checkoutWebDir({ executablePath: null })).toBe(checkout);
  });
});

describe("factory up: arguments", () => {
  it("accepts only a browser-facing HTTPS origin", () => {
    expect(parseUpArgs(["--web-origin=https://factory.example.test:8443/"])).toMatchObject({
      ok: true,
      args: { webOrigin: "https://factory.example.test:8443" },
    });
    for (const value of [
      "http://factory.example.test",
      "https://user@factory.example.test",
      "https://factory.example.test/path",
      "https://factory.example.test?x=1",
      "https://factory.example.test#x",
      "https://factory.example.test/..",
      "https://factory.example.test\\evil",
      "",
    ]) {
      expect(parseUpArgs(["--web-origin", value])).toMatchObject({ ok: false });
    }
  });
  it("parses flags", () => {
    expect(parseUpArgs([])).toEqual({
      ok: true,
      args: { port: DEFAULT_PORT, stateDir: undefined, webDir: undefined, demo: false },
    });
    expect(
      parseUpArgs(["--port", "0", "--demo", "--state-dir=/tmp/x", "--web-dir", "web"]),
    ).toEqual({ ok: true, args: { port: 0, stateDir: "/tmp/x", webDir: "web", demo: true } });
    expect(parseUpArgs(["--help"])).toBe("help");
    for (const bad of [["--port"], ["--port", "70000"], ["--port", "-1"], ["--nope"], ["x"]])
      expect(parseUpArgs(bad)).toMatchObject({ ok: false });
  });

  it("parses --ready-json and --parent-pid", () => {
    expect(parseUpArgs(["--ready-json", "--parent-pid", "4242"])).toEqual({
      ok: true,
      args: {
        port: DEFAULT_PORT,
        stateDir: undefined,
        webDir: undefined,
        demo: false,
        readyJson: true,
        parentPid: 4242,
      },
    });
    expect(parseUpArgs(["--parent-pid=7"])).toMatchObject({ ok: true, args: { parentPid: 7 } });
    for (const bad of [
      ["--ready-json=yes"],
      ["--parent-pid"],
      ["--parent-pid", "0"],
      ["--parent-pid", "-3"],
      ["--parent-pid", "abc"],
      ["--parent-pid", "99999999999"],
    ])
      expect(parseUpArgs(bad), bad.join(" ")).toMatchObject({ ok: false });
  });

  it("is wired into the CLI", () => {
    expect(parseArgs(["up", "--demo"])).toMatchObject({ command: "up", args: { demo: true } });
    expect(parseArgs(["up", "--bogus"])).toEqual({
      command: "error",
      message: "unknown option: --bogus",
    });
    expect(run(["up", "--bogus"], { cwd: dir }).code).toBe(2);
    expect(run(["--help"], { cwd: dir }).stdout).toContain("factory up [--port <n>]");
  });

  it("puts the state next to the nearest .factory/", () => {
    mkdirSync(join(dir, "repo", ".factory", "gates"), { recursive: true });
    expect(defaultStateDir(join(dir, "repo", ".factory", "gates"))).toBe(
      join(dir, "repo", ".factory-local"),
    );
    expect(defaultStateDir(join(dir, "repo"))).toBe(join(dir, "repo", ".factory-local"));
  });
});

describe("factory up: in process", () => {
  it("creates the store in the state directory, private and git-ignored", async () => {
    const r = await startUp(
      { port: 0, stateDir: "state", webDir: undefined, demo: false },
      runtime(),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    try {
      expect(r.started.storePath).toBe(join(dir, "state", "factory.sqlite"));
      expect(existsSync(r.started.storePath)).toBe(true);
      expect(readFileSync(join(dir, "state", ".gitignore"), "utf8")).toContain("*");
      const runs = (await (
        await fetch(`${r.started.url}${API_ROUTES.runs}`)
      ).json()) as RunsResponse;
      expect(runs).toEqual([]);
    } finally {
      await r.started.close();
    }
  });

  it("refuses a second instance on the same store, and a port in use", async () => {
    const args = { port: 0, stateDir: "state", webDir: undefined, demo: false };
    const first = await startUp(args, runtime());
    if (!first.ok) throw new Error(first.message);
    try {
      const second = await startUp(args, runtime());
      expect(second).toEqual({
        ok: false,
        message: expect.stringMatching(/in use by another process/),
      });
      const port = await startUp({ ...args, demo: true, port: first.started.port }, runtime());
      expect(port).toEqual({ ok: false, message: expect.stringMatching(/already in use.*--port/) });
    } finally {
      await first.started.close();
    }
  });

  it("--demo serves demo runs from memory and appends the live events", async () => {
    const r = await startUp(
      { port: 0, stateDir: undefined, webDir: undefined, demo: true },
      runtime({ demoLiveMs: 10 }),
    );
    if (!r.ok) throw new Error(r.message);
    try {
      expect(r.started.storePath).toBe(":memory:");
      expect(existsSync(join(dir, ".factory-local"))).toBe(false);
      for (const route of [
        TEAM_API_ROUTES.context,
        TEAM_API_ROUTES.teamPolicy,
        TEAM_API_ROUTES.budgets,
      ]) {
        expect((await fetch(`${r.started.url}${route}`)).status).toBe(200);
      }
      const runs = (await (
        await fetch(`${r.started.url}${API_ROUTES.runs}`)
      ).json()) as RunsResponse;
      expect(runs.slice(0, 5).map((r) => r.id)).toEqual([
        "r_demo925",
        "r_demo902",
        "r_demo921",
        "r_demo917",
        "r_demo913",
      ]);
      const inbox = (await (
        await fetch(`${r.started.url}${API_ROUTES.inbox}`)
      ).json()) as InboxResponse;
      // Everything in the demo inbox is the viewer's to act on. One row is the viewer's own
      // request: another reviewer decides it, and the viewer may withdraw it (P1-F10b).
      expect(inbox.every((i) => i.mine)).toBe(true);
      expect(inbox.filter((i) => i.owner.id !== "tester").map((i) => i.run.id)).toEqual([
        "r_demomine",
      ]);
      await r.started.demoDone;
      const detail = (await (
        await fetch(`${r.started.url}${API_ROUTES.run.replace(":id", "r_demo925")}`)
      ).json()) as RunDetailResponse;
      expect(detail.run.status).toBe("awaiting_approval");
    } finally {
      await r.started.close();
    }
  });

  it("serves the web app when --web-dir has one, and rejects one without index.html", async () => {
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>web</title>");
    const installed = join(dir, "installed");
    mkdirSync(installed);
    writeFileSync(join(installed, "index.html"), "<!doctype html><title>installed</title>");
    const r = await startUp(
      { port: 0, stateDir: undefined, webDir: ".", demo: true },
      runtime({ defaultWebDir: installed }),
    );
    if (!r.ok) throw new Error(r.message);
    try {
      const page = await fetch(`${r.started.url}/runs/r_demo913`);
      expect(await page.text()).toContain("<title>web</title>");
    } finally {
      await r.started.close();
    }
    mkdirSync(join(dir, "empty"));
    const bad = await startUp(
      { port: 0, stateDir: undefined, webDir: "empty", demo: true },
      runtime(),
    );
    expect(bad).toEqual({ ok: false, message: expect.stringMatching(/no index\.html/) });
  });
});

describe("factory up: --ready-json and --parent-pid, in process", () => {
  it("prints the ready line first, as one JSON line, then the human lines", async () => {
    const out: string[] = [];
    let stop: (s: string) => void = () => {};
    const done = up(
      { port: 0, stateDir: undefined, webDir: undefined, demo: true, readyJson: true },
      runtime({ out: (t) => out.push(t), stop: new Promise((r) => (stop = r)) }),
    );
    const deadline = Date.now() + 10_000;
    while (out.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    stop("SIGTERM");
    expect(await done).toBe(0);
    const first = out[0] ?? "";
    expect(first.endsWith("\n")).toBe(true);
    expect(first.slice(0, -1)).not.toContain("\n");
    const ready = JSON.parse(first) as Record<string, unknown>;
    expect(Object.keys(ready).sort()).toEqual(["event", "port", "url", "version"]);
    expect(ready).toMatchObject({ event: "ready", version: VERSION });
    expect(ready.url).toBe(`http://127.0.0.1:${ready.port}`);
    expect(out[1]).toContain(`factory up: serving ${ready.url}`);
  });

  it("without --ready-json there is no JSON line", async () => {
    const out: string[] = [];
    const r = await up(
      { port: 0, stateDir: undefined, webDir: undefined, demo: true },
      runtime({ out: (t) => out.push(t), stop: Promise.resolve("SIGTERM") }),
    );
    expect(r).toBe(0);
    expect(out.join("")).not.toContain('"event"');
  });

  it("shuts down when the parent is gone, and refuses a parent that is already gone", async () => {
    let alive = true;
    const out: string[] = [];
    const code = up(
      { port: 0, stateDir: undefined, webDir: undefined, demo: true, parentPid: 4242 },
      runtime({
        out: (t) => out.push(t),
        isAlive: (pid) => pid === 4242 && alive,
        parentPollMs: 5,
      }),
    );
    await new Promise((r) => setTimeout(r, 100));
    expect(out.join("")).toContain("serving");
    expect(out.join("")).not.toContain("shutting down");
    alive = false;
    expect(await code).toBe(0);
    expect(out.join("")).toContain("factory up: parent process 4242 exited, shutting down");
    expect(out.join("")).toContain("factory up: stopped");

    const err: string[] = [];
    const refused = await up(
      { port: 0, stateDir: undefined, webDir: undefined, demo: true, parentPid: 4242 },
      runtime({ err: (t) => err.push(t), isAlive: () => false }),
    );
    expect(refused).toBe(1);
    expect(err.join("")).toContain("parent process 4242 is not running");
  });

  it("parentAlive: this process is alive, a re-parented child's old parent is not", () => {
    expect(parentAlive(process.pid, undefined)).toBe(true);
    // Started under a parent that is no longer process.ppid: re-parented, so gone.
    expect(parentAlive(process.ppid + 1, process.ppid + 1)).toBe(false);
    // An id no process has (beyond pid_max on macOS and Linux).
    expect(parentAlive(2 ** 31 - 2, undefined)).toBe(false);
  });
});

describe("factory up --demo, end to end", () => {
  it("--parent-pid: the server exits when the process that started it is killed", async () => {
    // A parent that starts `factory up --parent-pid <its own pid>` with stdout inherited, so
    // the test reads the engine's ready line, then the parent is SIGKILLed (no cleanup runs).
    const parentScript = `
      const { spawn } = require("node:child_process");
      const c = spawn(process.execPath, [${JSON.stringify(bin)}, "up", "--demo", "--port", "0",
        "--ready-json", "--parent-pid", String(process.pid)], { stdio: ["ignore", "inherit", "inherit"] });
      process.stderr.write("child " + c.pid + "\\n");
      setInterval(() => {}, 1000);`;
    const parent = spawn(process.execPath, ["-e", parentScript], {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    parent.stdout.on("data", (d) => {
      out += d;
    });
    parent.stderr.on("data", (d) => {
      err += d;
    });
    // stdout closes only when the engine, which shares it, has exited too.
    const closed = new Promise<void>((r) => parent.stdout.on("close", () => r()));
    let enginePid: number | undefined;
    try {
      const deadline = Date.now() + 15_000;
      while (!out.includes('"event":"ready"') && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 50));
      const first = out.split("\n")[0] ?? "";
      expect(JSON.parse(first), `stdout: ${out}\nstderr: ${err}`).toMatchObject({
        event: "ready",
        version: VERSION,
      });
      enginePid = Number(/child (\d+)/.exec(err)?.[1]);
      expect(enginePid).toBeGreaterThan(0);
      parent.kill("SIGKILL");
      await Promise.race([
        closed,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`engine still running\n${out}`)), 10_000),
        ),
      ]);
      expect(out).toContain(`parent process ${parent.pid} exited, shutting down`);
      expect(out).toContain("factory up: stopped");
    } finally {
      parent.kill("SIGKILL");
      if (enginePid)
        try {
          process.kill(enginePid, "SIGKILL");
        } catch {}
    }
  }, 30_000);

  it("starts on port 0, serves runs and an SSE stream, and stops on SIGTERM", async () => {
    // The same runtime as the test runner: Node under Vitest, Bun under bun test.
    const child = spawn(process.execPath, [bin, "up", "--demo", "--port", "0"], {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    try {
      const deadline = Date.now() + 10_000;
      while (!/serving (http:\/\/127\.0\.0\.1:\d+)/.test(out) && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 50));
      const url = /serving (http:\/\/127\.0\.0\.1:\d+)/.exec(out)?.[1];
      expect(url, `stdout: ${out}\nstderr: ${err}`).toBeDefined();
      expect(out).toContain("in memory");

      const listed = await fetch(`${url}${API_ROUTES.runs}`);
      const runs = (await listed.json()) as RunsResponse;
      expect(runs.map((r) => r.id)).toContain("r_demo913");
      // The newest event id when the list was read: demo:<number of seeded events>.
      const head = listed.headers.get("x-factory-event-head") ?? "";
      const seeded = Number(/^demo:(\d+)$/.exec(head)?.[1]);
      expect(seeded).toBeGreaterThan(50);

      // The stream replays the log in order, then the demo's first live event arrives (~4 s).
      const res = await fetch(`${url}${API_ROUTES.events}`);
      expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
      const events = await sse(res.body as ReadableStream<Uint8Array>, seeded + 1, 9000);
      expect(events.slice(0, seeded + 1).map((e) => e.id)).toEqual(
        Array.from({ length: seeded + 1 }, (_, i) => `demo:${i + 1}`),
      );
      expect(events[0]?.type).toBe("work_item.created");
      expect(events[seeded]).toMatchObject({
        type: "gate.result_recorded",
        stream: "run:r_demo925",
      });

      // Resuming from the head skips everything already seen.
      const resumed = await fetch(`${url}${API_ROUTES.events}`, {
        headers: { "last-event-id": head },
      });
      const after = await sse(resumed.body as ReadableStream<Uint8Array>, 1, 9000);
      expect(after[0]?.id).toBe(`demo:${seeded + 1}`);
    } finally {
      child.kill("SIGTERM");
    }
    expect(await exited).toBe(0);
    expect(out).toContain("factory up: stopped");
    expect(existsSync(join(dir, ".factory-local"))).toBe(false);
  }, 20_000);
});
