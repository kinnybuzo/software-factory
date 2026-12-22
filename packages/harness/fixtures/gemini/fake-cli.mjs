import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const lines = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "tools.jsonl"), "utf8")
  .trim()
  .split("\n");
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
if (
  flag("--include-directories") !== join(process.env.EXPECT_HOME, "inputs") ||
  flag("--output-format") !== "stream-json" ||
  !readFileSync(flag("--policy"), "utf8").includes('decision = "deny"') ||
  process.env.HOME !== process.env.EXPECT_HOME
)
  process.exit(64);
if (prompt === "again" && flag("--resume") !== "session-fixture") process.exit(65);
const scenario = process.env.SCENARIO;
if (scenario === "hang_ignoring_signals")
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => {});
console.log(lines[0]);
if (["hang", "hang_ignoring_signals", "stall"].includes(scenario))
  await new Promise(() => setInterval(() => {}, 10000));
if (scenario === "crash") process.exit(1);
if (scenario === "malformed") console.log("{");
if (scenario === "error_result")
  console.log(
    JSON.stringify({ type: "result", status: "error", error: { message: "fixture failure" } }),
  );
else for (const line of lines.slice(1)) console.log(line);
