/**
 * A person's verdict on an inconclusive gate (P2-F76, mirrors `budget-book.ts`): kept as a global
 * projection (`resolutions`), not a field on `RunView`'s row. `run` is `perStream`, and
 * `projectionStore` only gives its version-bump fold (`stale`/`install`, P2-R1 H6) to projections
 * that aren't: a store written before this field existed would otherwise have a stored `RunView`
 * row missing it, which `factory replay`'s full refold of the log would then disagree with. A
 * global projection folds the same way on every read, stored row or replay, so they never diverge.
 */
import type { EventEnvelope, GateInconclusiveResolvedPayload } from "@agentrail/contracts";
import type { Json } from "@agentrail/core";

/** The projection's name, beside the run domain's `run` and `budget`. */
export const RESOLUTIONS = "resolutions";
/** The version of the book's fold. Raise it when `reduceResolutions` changes what it keeps. */
export const RESOLUTIONS_VERSION = 1;

/** Verdicts by run id, then artifact hash, then gate name. */
export type ResolutionsState = Record<string, Record<string, Record<string, "pass" | "fail">>>;

export const EMPTY_RESOLUTIONS: ResolutionsState = {};

/** Folds one event into the book. Returns `state` itself when nothing changed. */
export function reduceResolutions(state: ResolutionsState, e: EventEnvelope): ResolutionsState {
  if (e.type !== "gate.inconclusive_resolved") return state;
  const p = e.payload as GateInconclusiveResolvedPayload;
  const byArtifact = state[p.runId] ?? {};
  const current = byArtifact[p.artifactHash] ?? {};
  return {
    ...state,
    [p.runId]: { ...byArtifact, [p.artifactHash]: { ...current, [p.gate]: p.resolution } },
  };
}

/** The run domain's `resolutions` projection. */
export const resolutionsProjection = {
  appliesTo: (e: EventEnvelope) => e.type === "gate.inconclusive_resolved",
  version: RESOLUTIONS_VERSION,
  initial: EMPTY_RESOLUTIONS as unknown as Json,
  reduce: (state: Json, e: EventEnvelope) =>
    reduceResolutions(state as unknown as ResolutionsState, e) as unknown as Json,
};

/** `runId`'s resolutions, by artifact hash then gate, over the projection's row (`views.resolutions`). */
export function resolutionsOf(
  state: unknown,
  runId: string,
): Record<string, Record<string, "pass" | "fail">> | undefined {
  return (state as ResolutionsState | undefined)?.[runId];
}
