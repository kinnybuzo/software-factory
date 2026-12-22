/**
 * Inconclusive-gate resolutions on a store written before this projection existed (P2-F76). `run`
 * is `perStream`, so it never gets `projectionStore`'s version-bump fold (`stale`/`install`): a
 * store that recorded a `gate.inconclusive_resolved` event under code before this projection
 * existed would have a stored `RunView` row disagreeing with a full replay of the same log.
 * `resolutions` is a global projection instead, which folds the same way whether its row is
 * missing or current, so a pre-upgrade store both decides and replays correctly.
 */
import type { EventStore, StoreTransaction } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import {
  foldRun,
  type GatePassRunner,
  memoryBlobStore,
  memoryStore,
  type RunView,
} from "../src/index.ts";
import { owner, setup } from "./fixture.ts";

const ROW = JSON.stringify(["resolutions"]);
const MARKER = "projection-version:resolutions";

/** The store as an engine from before this projection existed wrote it: no row, no marker. */
function beforeTheResolutions(store: EventStore): EventStore {
  const hidden = (bucket: string, key: string) =>
    (bucket === "projection" && key === ROW) || (bucket === "clock" && key === MARKER);
  return {
    transaction: (work) =>
      store.transaction((tx) => {
        const old: StoreTransaction = {
          ...tx,
          get: (bucket, key) =>
            hidden(bucket, key) ? Promise.resolve(undefined) : tx.get(bucket, key),
          put: (bucket, key, value) =>
            hidden(bucket, key) ? Promise.resolve() : tx.put(bucket, key, value),
          projectionRows: async () => (await tx.projectionRows()).filter((r) => r.key !== ROW),
        };
        return work(old);
      }),
    close: () => store.close(),
  };
}

describe("resolutions on a pre-upgrade store (P2-F76)", () => {
  it("clears the next pass over the resolved artifact, and replays with no drift", async () => {
    const tRef: { t?: Awaited<ReturnType<typeof setup>> } = {};
    let call = 0;
    const inconclusiveThenSatisfied: GatePassRunner = {
      async run(req) {
        const t = tRef.t;
        if (!t) throw new Error("missing harness");
        call++;
        const artifact = req.change ?? req.artifact;
        const base = { runId: req.runId, stage: req.stage, passId: req.passId };
        const facts: { key: string; type: string; payload: unknown }[] = [
          {
            key: `${req.passId}:1`,
            type: "gate.pass_started",
            payload: {
              ...base,
              trigger: "submit",
              artifactHash: artifact.hash,
              ...(req.change && { baseSha: req.change.git.baseSha }),
              gates: req.gates,
              // A real pass records its plan (P2-R1b): `RunView` must fold it to nothing new, or
              // a store written before the field existed would drift on `factory replay`.
              plan: req.gates.map((gate) => ({
                gate,
                kind: "command",
                enforcement:
                  gate === "ai_review"
                    ? "advisory"
                    : gate === "fail_to_pass"
                      ? "soft_mandatory"
                      : "hard_mandatory",
                tier: gate === "ai_review" ? "judge" : "static",
              })),
            },
          },
        ];
        if (call === 1) {
          // Earlier-tier gate stops inconclusive before remaining gates run.
          facts.push(
            {
              key: `${req.passId}:2`,
              type: "gate.result_recorded",
              payload: {
                ...base,
                gate: "protected_paths",
                kind: "builtin.protected_paths",
                enforcement: "hard_mandatory",
                result: "pass",
                artifactHash: artifact.hash,
                ...(req.change && { baseSha: req.change.git.baseSha }),
                definitionDigest: `sha256:${"0".repeat(64)}`,
                cached: false,
                execution: 1,
                evidence: [],
              },
            },
            {
              key: `${req.passId}:3`,
              type: "gate.result_recorded",
              payload: {
                ...base,
                gate: "diff_limits",
                kind: "builtin.diff_limits",
                enforcement: "soft_mandatory",
                result: "inconclusive",
                artifactHash: artifact.hash,
                ...(req.change && { baseSha: req.change.git.baseSha }),
                definitionDigest: `sha256:${"0".repeat(64)}`,
                cached: false,
                execution: 1,
                evidence: [],
              },
            },
            {
              key: `${req.passId}:4`,
              type: "gate.pass_completed",
              payload: {
                ...base,
                artifactHash: artifact.hash,
                outcome: "inconclusive",
                stoppedAt: "diff_limits",
              },
            },
          );
          await t.engine.recordGateEvents(req.runId, facts);
          return { ok: true, value: { outcome: "inconclusive" } };
        }
        // Second pass re-records raw inconclusive for diff_limits, runs remaining gates, and
        // completes satisfied via the recorded pass resolution.
        for (const gate of req.gates) {
          facts.push({
            key: `${req.passId}:${facts.length + 1}`,
            type: "gate.result_recorded",
            payload: {
              ...base,
              gate,
              kind: "command",
              enforcement: gate === "ai_review" ? "advisory" : "hard_mandatory",
              result: gate === "diff_limits" ? "inconclusive" : "pass",
              artifactHash: artifact.hash,
              ...(req.change && { baseSha: req.change.git.baseSha }),
              definitionDigest: `sha256:${"0".repeat(64)}`,
              cached: gate === "diff_limits",
              execution: 1,
              evidence: [],
            },
          });
        }
        facts.push({
          key: `${req.passId}:${facts.length + 1}`,
          type: "gate.pass_completed",
          payload: { ...base, artifactHash: artifact.hash, outcome: "satisfied" },
        });
        await t.engine.recordGateEvents(req.runId, facts);
        return { ok: true, value: { outcome: "satisfied" } };
      },
    };

    const store = memoryStore();
    const blobs = memoryBlobStore();

    // Before this projection existed: no admission or decision ever reads its row, since every
    // read there is a stale-version fold straight from the log (`projectionStore.readRow`).
    const old = await setup({
      store: beforeTheResolutions(store),
      blobs,
      scheduler: { gates: inconclusiveThenSatisfied },
    });
    tRef.t = old;
    const runId = await old.submit();
    await old.drain();
    const paused = await old.view(runId);
    expect(paused.status).toBe("awaiting_input");
    const hash = paused.artifacts.change?.hash as string;
    expect(
      (
        await old.act(
          runId,
          {
            kind: "resolve_gate",
            gate: "diff_limits",
            artifactHash: hash,
            pass: true,
            reason: "Confirmed by manual review.",
          },
          owner,
        )
      ).ok,
    ).toBe(true);
    await old.drain();
    expect((await old.view(runId)).status).toBe("awaiting_approval");

    // The same store, read fresh: the resolution still clears the gate, and the log replays
    // with no drift even though the `resolutions` row and its version marker were never written.
    const now = await setup({ store, blobs });
    expect((await now.view(runId)).status).toBe("awaiting_approval");
    expect((await now.checkLog()).matches).toBe(true);

    // The plan adds nothing to `RunView`: the log folds to the same view with every
    // `gate.pass_started`'s `plan` stripped, as a pre-upgrade store's stored row holds it.
    const events = await now.events(runId);
    expect(events.some((e) => e.type === "gate.pass_started" && "plan" in e.payload)).toBe(true);
    const unplanned = events.map((e) => {
      if (e.type !== "gate.pass_started") return e;
      const { plan: _plan, ...payload } = e.payload;
      return { ...e, payload } as typeof e;
    });
    expect(unplanned.reduce<RunView | null>(foldRun, null)).toStrictEqual(
      events.reduce<RunView | null>(foldRun, null),
    );
  });
});
