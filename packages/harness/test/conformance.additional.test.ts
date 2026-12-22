import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createLocalProcessRunner,
  DEFAULT_PERMISSION_POLICY,
  harnessDriverFactories,
} from "../src/index.ts";
import { createSecretGuard } from "../src/secrets.ts";
import {
  type ConformanceScenario,
  runHarnessConformance,
  runOneTurn,
} from "../src/testkit/index.ts";

function subject(harness: "acp" | "gemini") {
  return {
    name: harness,
    async setup(scenario: ConformanceScenario) {
      const home = await mkdtemp("/tmp/sf-p3-26a-");
      const path = harness === "acp" ? "acp/fake-server.mjs" : "gemini/fake-cli.mjs";
      const secretGuard = createSecretGuard();
      secretGuard.addRedaction("test-only-redaction");
      const options = {
        runner: createLocalProcessRunner(),
        command: {
          path: process.execPath,
          prefixArgs: [fileURLToPath(new URL("../fixtures/" + path, import.meta.url))],
        },
        timing: { signalGraceMs: 300, exitGraceMs: 300 },
        secretGuard,
      };
      return {
        driver: harnessDriverFactories[harness](options),
        spec: {
          runId: "run",
          stageId: "stage",
          cwd: home,
          env: {
            HOME: "/must-not-be-used",
            PATH: process.env.PATH ?? "",
            SCENARIO: scenario,
            EXPECT_HOME: home,
          },
          permissions: DEFAULT_PERMISSION_POLICY,
          isolation: {
            configDir: home,
            ...(harness === "gemini" && { inputDir: join(home, "inputs") }),
          },
          limits: { idleTimeoutMs: scenario === "stall" ? 400 : 6000 },
        },
        prompts: ["hello", "again"],
        expectedResults: ["hello", "hello"],
        cleanup: () => rm(home, { force: true, recursive: true }),
      };
    },
  };
}
for (const harness of ["acp", "gemini"] as const)
  runHarnessConformance(subject(harness), { describe, it, expect });
it("sends protocol cancel and redacts ACP thinking before recording", async () => {
  const setup = await subject("acp").setup("hang");
  try {
    const start = await setup.driver.start(setup.spec);
    if (!start.ok) throw new Error(start.error.message);
    const run = start.value.sendTurn({ prompt: "hello" });
    if (!run.ok) throw new Error(run.error.message);
    for await (const event of run.value.events)
      if (event.type === "session.started") await start.value.interrupt();
    expect(await readFile(join(setup.spec.cwd, "cancel"), "utf8")).toBe("ok");
    await start.value.close();
    const next = await setup.driver.start({
      ...setup.spec,
      env: { ...setup.spec.env, SCENARIO: "simple" },
    });
    if (!next.ok) throw new Error(next.error.message);
    const { events } = await runOneTurn(next.value, "hello");
    expect(JSON.stringify(events)).not.toContain("test-only-redaction");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message.completed",
        channel: "reasoning",
        text: "[redacted]",
      }),
    );
    await next.value.close();
  } finally {
    await setup.cleanup();
  }
});
