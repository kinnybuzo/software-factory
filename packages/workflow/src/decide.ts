// Public entry point for the run decider.

export type { GateStage } from "@agentrail/contracts";
export { connectionNeeds, MCP_PROVIDER, poolRunsMcp } from "./decide/agent-attempt.ts";
export type { ProfileChoice } from "./decide/agent-profile.ts";
export {
  agentModelSelection,
  chooseProfile,
  eligibleProfiles,
  resolveAgent,
} from "./decide/agent-profile.ts";
export {
  hydrateRestrictedArtifact,
  pullNumberOf,
  reviewOutput,
  validRestrictedArtifact,
} from "./decide/artifacts.ts";
export { limitsOf, runBudget } from "./decide/budget.ts";
export type {
  Decision,
  DomainDeps,
  EffectResultBody,
  EngineApprovalPolicies,
  IntegrateResultBody,
  LeaseRows,
  OutcomeBody,
  Refusal,
  RunCommand,
  RunTier,
} from "./decide/commands.ts";
export {
  CONFIG_UNAVAILABLE,
  ConfigUnavailable,
  LEASE_LAPSED,
  LeaseLapsed,
  STALE_POLICY,
  StalePolicy,
} from "./decide/commands.ts";
export { changeStats, runScope } from "./decide/context.ts";
export { EFFECT_AMBIGUITY_MS, guaranteeOf, OUTCOME_UNKNOWN } from "./decide/effects.ts";
export { MERGE_STATS_BYTES, MERGE_STATS_PATHS, recordableStats } from "./decide/integration.ts";
export { questionOptions } from "./decide/questions.ts";
export { decideRun } from "./decide/run.ts";
export type { GuidanceOutcome } from "./decide/session.ts";
export { LEASE_PREVIEWS, LIVE_GUIDANCE_CHARS, LIVE_GUIDANCE_PENDING } from "./decide/session.ts";
