import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../src/main.ts";
import type { ValidationReport } from "../src/validate.ts";

/** End-to-end check step 4, first half: every example validates, with no warnings either. */
const examples = join(import.meta.dirname, "..", "..", "..", "examples");

describe("factory validate examples", () => {
  it("exits 0 with no problems, using the real schema and CEL checkers", () => {
    const out = run(["validate", examples, "--json"], { cwd: examples });
    const report = JSON.parse(out.stdout) as ValidationReport;
    expect(report.problems).toEqual([]);
    expect(out.code).toBe(0);
    expect(report.seams).toEqual({
      schemas: { name: "contracts v1beta1", stub: false },
      cel: { name: "cel-go Wasm", stub: false },
    });
  });

  it("reads every YAML file: config, the overlay, pools, events and read models", () => {
    const out = run(["validate", examples, "--json"], { cwd: examples });
    const { files } = JSON.parse(out.stdout) as ValidationReport;
    expect(files).toHaveLength(40);
    expect(files).toEqual(
      expect.arrayContaining([
        "examples/factory.yaml",
        "examples/gates/license_check.yaml",
        "examples/thread-conversations/.factory/workflows/conversation.reply.yaml",
        "examples/overlay/.factory/workflows/web.issue-to-pr.yaml",
        "examples/pools/vpc-prod-readonly.yaml",
        "examples/events/run-lifecycle.yaml",
        "examples/events/hosted-directory.yaml",
        "examples/events/domains-and-autonomy.yaml",
        "examples/events/scim.yaml",
        "examples/read-models/inbox-items.yaml",
      ]),
    );
  });
});
