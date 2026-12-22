import type { StageInstance } from "@agentrail/contracts";
import { passGatesOf } from "../fanout.ts";
import type { GateRecord, PassRecord } from "../state.ts";
import { ownerOf } from "./access.ts";
import { maxGateRetries, retryAgent } from "./agent-attempt.ts";
import { stageCompleted } from "./artifacts.ts";
import type { RunCommand } from "./commands.ts";
import { type DecisionContext, refuse, stageDef, stages } from "./context.ts";
import { block, status, wait } from "./status.ts";

function resolvedPass(m: DecisionContext, hash: string, gate: string): boolean {
  const map = m.resolutions;
  if (!map || !Object.hasOwn(map, hash)) return false;
  const byGate = map[hash];
  return byGate !== undefined && Object.hasOwn(byGate, gate) && byGate[gate] === "pass";
}

/** The first mandatory gate of `pass` with no recorded pass, valid resolution, or valid waiver
 * on its artifact, in the stage's order; undefined once every mandatory gate has cleared. */
function firstUnclearedGate(m: DecisionContext, pass: PassRecord): string | undefined {
  const waived = waivedGates(m, pass.artifactHash);
  const order = [...new Set([...(pass.gates ?? []), ...gatesOf(m, pass.stage)])];
  const cleared = (gate: string, r: GateRecord | undefined, enforcement: string) => {
    if (!mandatory(enforcement)) return true;
    if (r === undefined) return false;
    if (r.result === "pass") return true;
    if (r.result === "inconclusive" && resolvedPass(m, pass.artifactHash, gate)) return true;
    // A waiver clears only a soft_mandatory gate, never a hard_mandatory one (gates engine).
    return enforcement === "soft_mandatory" && (r.result === "waived" || waived.has(gate));
  };
  for (const g of order) {
    if (!cleared(g, pass.results[g], enforcementOf(m, pass, g))) return g;
  }
  for (const [g, r] of Object.entries(pass.results)) {
    if (!cleared(g, r, r.enforcement)) return g;
  }
  return undefined;
}

/**
 * Whether every mandatory gate of `pass` has a recorded pass, valid pass resolution, or valid
 * waiver on its artifact.
 */
export function mandatoryResultsCleared(m: DecisionContext, pass: PassRecord): boolean {
  return firstUnclearedGate(m, pass) === undefined;
}

/** The first mandatory gate of `pass` that hasn't cleared (P2-R1b 1), for a diagnostic: never an
 * already-cleared inconclusive gate, even when a later mandatory gate is missing its result. */
export function unclearedGate(m: DecisionContext, pass: PassRecord): string | undefined {
  return firstUnclearedGate(m, pass);
}

/**
 * Whether a gate pass cleared, as the decider moves on from one: it completed and every
 * mandatory gate passed or was waived on its artifact.
 */
export function passCleared(m: DecisionContext, pass: PassRecord): boolean {
  return pass.outcome !== undefined && mandatoryResultsCleared(m, pass);
}

/** The gate kinds the pinned team policy requires on every applied change. */
const requiredKinds = (m: DecisionContext): string[] =>
  (m.config.policy?.floors?.gates ?? []).filter((f) => f.required === true).map((f) => f.kind);

/**
 * Whether a gate's recorded result shows its kind checked the change (P2-R1b 1), by the
 * enforcement it ran with: a mandatory gate passed, or failed and a person waived it; an advisory
 * one returned a verdict, whatever it was. A gate that never ran, or ran and couldn't decide
 * (`error`, a waived `error`), checked nothing.
 *
 * `waived`: a person waived this gate on the change the result is over (P2-R1c 2). The verifier
 * honours a waiver on every later pass over that change and records the gate's raw result there,
 * so a soft-mandatory gate's raw `fail` or `inconclusive` under a waiver checked the change, as
 * the waiver's own record does; its `error` didn't.
 */
function checkedBy(r: GateRecord | undefined, waived = false): boolean {
  if (r === undefined) return false;
  if (r.result === "waived") return r.previous !== undefined && r.previous !== "error";
  if (r.result === "pass") return true;
  if (mandatory(r.enforcement))
    return (
      waived &&
      r.enforcement === "soft_mandatory" &&
      (r.result === "fail" || r.result === "inconclusive")
    );
  return r.result !== "error";
}

/**
 * The gates a person waived on the change at `hash` (`gate.waived`, which the reducer records on
 * the latest pass over that change): the verifier honours each on every pass over it.
 */
function waivedGates(m: DecisionContext, hash: string): Set<string> {
  const waived = new Set<string>();
  for (const pass of Object.values(m.s.passes)) {
    if (pass.artifactHash !== hash) continue;
    for (const [g, r] of Object.entries(pass.results)) if (r.result === "waived") waived.add(g);
  }
  return waived;
}

/**
 * The kinds that checked the change at `hash`: results recorded on a cleared pass over it. A
 * result's kind is the one it recorded, and must be its gate's configured one (a waiver recorded
 * without an earlier result carries a placeholder kind, which checked nothing). A gate's raw
 * failure counts when a person waived that gate on this change (P2-R1c 2).
 */
function checkedKinds(m: DecisionContext, hash: string): Set<string> {
  const checked = new Set<string>();
  const waived = waivedGates(m, hash);
  for (const pass of Object.values(m.s.passes)) {
    if (pass.artifactHash !== hash || !passCleared(m, pass)) continue;
    for (const [g, r] of Object.entries(pass.results)) {
      const configured = m.config.gates[g]?.kind;
      if (checkedBy(r, waived.has(g)) && (configured === undefined || configured === r.kind))
        checked.add(r.kind);
    }
  }
  return checked;
}

/**
 * The first gate kind the pinned team policy requires (`floors.gates[].required`) that no cleared
 * pass over the change at `hash` recorded a result of (P2-R1 H1), or undefined. Compile refuses a
 * workflow where none could; this checks the change actually applied, whichever stage's pass
 * checked it. Only a gate's own result counts, never the kind it is configured with: a pass can
 * stop, or be waived through, before one ran (P2-R1b 1).
 */
export function uncheckedKind(m: DecisionContext, hash: string): string | undefined {
  const required = requiredKinds(m);
  if (required.length === 0) return undefined;
  const checked = checkedKinds(m, hash);
  return required.find((k) => !checked.has(k));
}

/**
 * A gate of `pass` with no result whose kind the team policy requires and nothing has checked on
 * the pass's change yet (P2-R1b 1): a waiver cleared the pass before it ran, so it must still run.
 */
function requiredNotRun(
  m: DecisionContext,
  pass: PassRecord,
  order: readonly string[],
): string | undefined {
  const required = requiredKinds(m);
  if (required.length === 0) return undefined;
  const unrun = order.filter((g) => {
    const kind = m.config.gates[g]?.kind;
    return pass.results[g] === undefined && kind !== undefined && required.includes(kind);
  });
  if (unrun.length === 0) return undefined;
  const checked = checkedKinds(m, pass.artifactHash);
  return unrun.find((g) => !checked.has(m.config.gates[g]?.kind as string));
}

const mandatory = (enforcement: string) =>
  enforcement === "soft_mandatory" || enforcement === "hard_mandatory";

/** The gates of a pass over `stage`'s change: a fanout's branches and merge have their own. */
export function gatesOf(m: DecisionContext, stage: StageInstance): string[] {
  return passGatesOf(stages(m), stage);
}

export function enforcementOf(m: DecisionContext, pass: PassRecord, gate: string): string {
  return pass.results[gate]?.enforcement ?? m.config.gates[gate]?.enforcement ?? "hard_mandatory";
}

/** The first mandatory gate of a pass with one of `results`, in the stage's order. */
export function firstGate(
  m: DecisionContext,
  pass: PassRecord,
  results: readonly string[],
): string | undefined {
  const order = pass.gates ?? gatesOf(m, pass.stage);
  if (pass.stoppedAt && results.includes(pass.results[pass.stoppedAt]?.result ?? ""))
    return pass.stoppedAt;
  return order.find(
    (g) => mandatory(enforcementOf(m, pass, g)) && results.includes(pass.results[g]?.result ?? ""),
  );
}

function passSatisfied(m: DecisionContext, pass: PassRecord) {
  const st = stageDef(m, pass.stage.id);
  // A fanout's merge passed its gates again: the fanout is done (P2-37).
  if (st?.kind === "gate" || st?.kind === "verify_live" || st?.kind === "fanout")
    stageCompleted(m, pass.stage, "succeeded");
  m.advance(m, pass.stage.id);
}

export function passFailed(
  m: DecisionContext,
  pass: PassRecord,
  gate: string,
  fingerprint: string,
  feedback?: string,
) {
  const st = stageDef(m, pass.stage.id);
  // The merged branches failed a gate: no agent wrote the merge, so nothing takes the feedback.
  if (st?.kind === "fanout") {
    stageCompleted(m, pass.stage, "failed", undefined, {
      code: "gate_failed",
      message: `${gate} failed on the merged branches.`,
    });
    return block(m, "gate_failed", `${gate} failed on the merged branches of ${st.id}.`, {
      stage: pass.stage,
      blocked: { gate, retriesUsed: 0 },
    });
  }
  if (st?.kind === "gate") {
    stageCompleted(m, pass.stage, "failed", undefined, {
      code: "gate_failed",
      message: `${gate} failed.`,
    });
    if (st.on_fail === "no_op")
      return status(m, "no_op", {
        reason: "gate_failed",
        detail: `${gate} failed.`,
        stage: pass.stage,
      });
    if (st.on_fail === "fail")
      return status(m, "failed", {
        reason: "gate_failed",
        detail: `${gate} failed.`,
        stage: pass.stage,
      });
    return block(m, "gate_failed", `${gate} failed.`, {
      stage: pass.stage,
      blocked: { gate, retriesUsed: 0 },
    });
  }
  const targetId = st?.kind === "agent" ? st.on_gate_fail?.feedback_to : undefined;
  const target = targetId === undefined ? undefined : stageDef(m, targetId);
  const used = target ? (m.s.gateRetries[target.id]?.used ?? 0) : 0;
  if (target?.kind !== "agent") {
    return block(m, "gate_failed", `${gate} failed and the stage feeds failures back nowhere.`, {
      stage: pass.stage,
      blocked: { gate, retriesUsed: 0 },
    });
  }
  const max = maxGateRetries(m, target);
  const repeated = m.s.gateRetries[target.id]?.last === fingerprint;
  if (repeated || used >= max) {
    return block(
      m,
      "gate_failed",
      repeated
        ? `${gate} failed the same way twice in a row.`
        : `${gate} still fails after ${used} ${used === 1 ? "retry" : "retries"}.`,
      { stage: pass.stage, blocked: { gate, retriesUsed: used } },
    );
  }
  retryAgent(m, target, "gate_failed", {
    gate,
    fingerprint,
    ...(feedback === undefined ? {} : { feedback }),
    retriesUsed: used + 1,
  });
}

export function onPassFinished(
  m: DecisionContext,
  cmd: Extract<RunCommand, { type: "gate_pass_finished" }>,
) {
  const cur = m.s.current;
  if (cur.kind !== "gates" || cur.passId !== cmd.passId) return;
  const pass = m.s.passes[cmd.passId] as PassRecord;
  const order = pass.gates ?? gatesOf(m, pass.stage);
  switch (cmd.outcome) {
    case "satisfied": {
      const gate = unclearedGate(m, pass);
      if (gate === undefined) return passSatisfied(m, pass);
      return block(
        m,
        "gate_error",
        `${gate} did not clear: the pass outcome did not match the recorded gate results.`,
        { stage: pass.stage, blocked: { gate } },
      );
    }
    case "failed": {
      const gate =
        firstGate(m, pass, ["fail"]) ?? firstGate(m, pass, ["error"]) ?? order[0] ?? "gates";
      const fingerprint =
        pass.results[gate]?.fingerprint ?? `${gate}:${cmd.feedback?.hash ?? "fail"}`;
      return passFailed(m, pass, gate, fingerprint, cmd.feedback?.hash);
    }
    case "error": {
      const gate = firstGate(m, pass, ["error"]) ?? order[0] ?? "gates";
      return block(m, "gate_error", `${gate} could not run: the gate itself kept failing.`, {
        stage: pass.stage,
        blocked: { gate },
      });
    }
    case "inconclusive": {
      const gate = firstGate(m, pass, ["inconclusive"]);
      return wait(m, "awaiting_input", ownerOf(m), {
        reason: "gate_inconclusive",
        detail: `${gate ?? "A gate"} could not decide; a person settles it.`,
        stage: pass.stage,
      });
    }
  }
}

/** After a waiver or a resolution: continue, start a new pass, or stay put. */
export function reconsider(m: DecisionContext, pass: PassRecord) {
  const order = pass.gates ?? gatesOf(m, pass.stage);
  const blocking = order.filter((g) => mandatory(enforcementOf(m, pass, g)));
  const results = blocking.map((g) => pass.results[g]?.result);
  if (results.some((r) => r === undefined)) {
    // The pass stopped before some gates ran; a new pass runs them (cached results stay).
    return status(m, "verifying", { reason: "waived", stage: pass.stage });
  }
  if (results.every((r) => r === "pass" || r === "waived")) {
    // Every mandatory gate passed or was waived, but the pass stopped before a gate the team
    // policy requires ran (an advisory one, which the pass didn't wait on): a new pass runs it,
    // and what applies the change waits for its result (P2-R1b 1).
    if (requiredNotRun(m, pass, order) !== undefined)
      return status(m, "verifying", { reason: "waived", stage: pass.stage });
    return passSatisfied(m, pass);
  }
  if (results.some((r) => r === "inconclusive")) return;
  const gate = firstGate(m, pass, ["fail", "error"]) ?? order[0] ?? "gates";
  if (m.s.status !== "blocked") passFailed(m, pass, gate, `resolved:${gate}`);
}

export function startPassAgain(m: DecisionContext, reason: string) {
  const pass = m.s.lastPassId === undefined ? undefined : m.s.passes[m.s.lastPassId];
  if (!pass) refuse("not_applicable", "There is no gate pass to run again.");
  status(m, "verifying", { reason, stage: (pass as PassRecord).stage });
}
