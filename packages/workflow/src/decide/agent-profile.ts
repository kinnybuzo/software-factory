import type { AgentStage, RouterDecisionView } from "@agentrail/contracts";
import { evalCondition, isTemplate, NO_CHANGE, renderTemplate } from "../cel.ts";
import type { CompiledWorkflow } from "../compile.ts";
import { FALLBACK_HARNESS } from "../floors.ts";
import { resolveModelRouterSync } from "../router.ts";
import type { RunView } from "../state.ts";
import type { DomainDeps } from "./commands.ts";
import { runScope } from "./context.ts";

/** The model or router the stage names, and the harness a router target can inherit. */
export function agentModelSelection(
  stage: AgentStage,
  config: CompiledWorkflow,
): { harness: string; model?: string; router?: string } {
  const meta = config.agents[stage.agent ?? stage.id]?.meta;
  const wf = config.definition.spec.defaults;
  const fd = config.factoryDefaults;
  const harness = stage.harness ?? meta?.harness ?? wf?.harness ?? fd.harness ?? FALLBACK_HARNESS;
  for (const layer of [stage, meta, wf, fd]) {
    if (!layer) continue;
    if (layer.model !== undefined) return { harness, model: layer.model };
    if (layer.router !== undefined) return { harness, router: layer.router };
  }
  return { harness };
}

/** What an agent stage runs with, resolved by precedence: stage → agent → workflow → factory. */
export function resolveAgent(
  view: RunView,
  config: CompiledWorkflow,
  deps: DomainDeps,
  stage: AgentStage,
) {
  const agentName = stage.agent ?? stage.id;
  const agent = config.agents[agentName];
  const wf = config.definition.spec.defaults ?? {};
  const fd = config.factoryDefaults;
  const picked = agentModelSelection(stage, config);
  let { harness, model } = picked;
  let effort = agent?.meta.effort ?? wf.effort ?? fd.effort;
  let routerDecision: RouterDecisionView | undefined;
  let routerError: string | undefined;
  const permissions =
    stage.permissions ?? agent?.meta.permissions ?? wf.permissions ?? fd.permissions ?? "read_only";
  const sc = runScope(view, config, deps);
  if (picked.router !== undefined) {
    const routerSpec = config.routers?.[picked.router];
    if (routerSpec === undefined) {
      routerError = `Stage ${stage.id} references unknown model router ${JSON.stringify(picked.router)}.`;
    } else {
      const rawChange = sc.bindings.change as
        | { paths?: string[]; lines_changed?: number; files_changed?: number }
        | undefined;
      const change = rawChange
        ? {
            paths: rawChange.paths ?? [],
            linesChanged: rawChange.lines_changed ?? 0,
            filesChanged: rawChange.files_changed ?? 0,
          }
        : NO_CHANGE;
      const attempt = Math.max(1, (view.attempts[stage.id] ?? 0) + 1);
      const retryCount = Math.max(0, attempt - 1);
      const resolved = resolveModelRouterSync({
        name: picked.router,
        spec: routerSpec,
        defaultHarness: harness,
        ...(config.policy?.allow === undefined ? {} : { policyAllow: config.policy.allow }),
        policyLabel: `team policy v${config.teamPolicy?.version ?? 0}`,
        context: {
          workItem: view.workItem,
          ...(view.risk?.tier === undefined ? {} : { risk: view.risk.tier }),
          change,
          stage: {
            id: stage.id,
            attempt,
            retryCount,
            priorGateFailures: retryCount,
          },
        },
      });
      if (resolved.ok) {
        routerDecision = resolved.value;
        model = resolved.value.resolvedModel;
        effort = resolved.value.resolvedEffort ?? effort;
        if (resolved.value.resolvedHarness !== undefined) harness = resolved.value.resolvedHarness;
      } else {
        routerError = resolved.error;
      }
    }
  }
  const choice = chooseProfile(view, config, stage, sc);
  const profile = choice.profile;
  const runner =
    stage.runner ?? wf.runner ?? fd.runner ?? Object.keys(config.runners)[0] ?? "default";
  let pool = config.runners[runner]?.pool;
  if (pool === undefined) {
    for (const route of config.routing) {
      if ("default" in route) {
        pool ??= route.default;
        continue;
      }
      const r = evalCondition(route.when, sc);
      if (r.ok && r.value) {
        pool = route.pool;
        break;
      }
    }
  }
  pool ??= Object.keys(config.pools)[0] ?? "local";
  const isolation = config.pools[pool]?.providers[0]?.isolation;
  return {
    agentName,
    harness,
    model,
    effort: stage.effort ?? effort,
    ...(routerDecision === undefined ? {} : { routerDecision }),
    ...(routerError === undefined ? {} : { routerError }),
    permissions,
    profile,
    ...(choice.by === undefined ? {} : { profileBy: choice.by }),
    ...(choice.error === undefined ? {} : { profileError: choice.error }),
    runner,
    pool,
    isolation,
  };
}

/**
 * The bundle a stage's profile pins (ADR-0019 §7, P2-R1 L1): its `resources.arr` digest, which
 * `stage.started.bundleDigest` records. Undefined for no profile, or one with no bundle.
 */
export const bundleOf = (config: CompiledWorkflow, profile: string | undefined) =>
  profile === undefined ? undefined : config.profiles[profile]?.resources?.arr?.digest;

/** How an agent stage's task profile was chosen (ADR-0019 §7), or why it couldn't be. */
export type ProfileChoice = { profile?: string; by?: "named" | "match"; error?: string };

/**
 * The profiles a stage may be given: the pinned config's (already cut to the team policy's
 * `allow.profiles`), cut again to the workflow's `spec.profiles` when it lists them, in that
 * list's order; otherwise by name, which is file-name order for `.factory/profiles/<name>.yaml`
 * and the same before and after a restart (a stored config's keys are sorted).
 */
export function eligibleProfiles(config: CompiledWorkflow): string[] {
  const listed = config.definition.spec.profiles;
  return listed === undefined
    ? Object.keys(config.profiles).sort()
    : listed.filter((name) => name in config.profiles);
}

/**
 * Picks a stage's task profile from the eligible set, with P2-36's rules
 * (`ProfileCatalog.classify` in @agentrail/resources): the stage's or agent's `profile` when it
 * names one, which must be eligible; else the first eligible profile whose `match` holds. A
 * `match` that can't be evaluated, before any that holds, is an error: it might have won, so
 * nothing after it is picked in its place. Before triage has classified the work item (no
 * `work.class` yet, so a match reading it can't be evaluated), such a match ends the choice with
 * no profile instead: the stage gets the fewest resources, and the next stage chooses with the
 * class. Deterministic over the pinned config and the run, so every attempt agrees.
 */
export function chooseProfile(
  view: RunView,
  config: CompiledWorkflow,
  stage: AgentStage,
  /** The run's CEL scope (`runScope`). */
  sc: ReturnType<typeof runScope>,
): ProfileChoice {
  const agent = config.agents[stage.agent ?? stage.id];
  const eligible = eligibleProfiles(config);
  let named = stage.profile ?? agent?.meta.profile;
  if (named !== undefined && isTemplate(named)) {
    // A profile the stage asked for by name is never dropped (P2-R1 M5): an expression that
    // doesn't render to a name blocks the stage, which never runs without it.
    const r = renderTemplate(named, sc);
    const what = `Stage ${stage.id}'s task profile ${named}`;
    if (!r.ok) return { error: `${what} couldn't be rendered: ${r.error}`.slice(0, 500) };
    if (typeof r.value !== "string")
      return {
        error:
          `${what} rendered ${JSON.stringify(r.value) ?? String(r.value)}, which isn't a profile's name.`.slice(
            0,
            500,
          ),
      };
    if (r.value === "") return { error: `${what} rendered an empty name.`.slice(0, 500) };
    named = r.value;
  }
  if (named !== undefined) {
    if (eligible.includes(named)) return { profile: named, by: "named" };
    const policy = config.teamPolicy ? ` (team policy v${config.teamPolicy.version})` : "";
    return {
      error:
        named in config.profiles
          ? `Stage ${stage.id}'s task profile ${named} isn't one this run may be given: ${eligible.join(", ") || "none"}.`
          : `Stage ${stage.id}'s task profile ${named} isn't defined, or isn't allowed${policy}.`,
    };
  }
  for (const name of eligible) {
    const p = config.profiles[name];
    if (p?.match === undefined) continue;
    const r = evalCondition(p.match, sc);
    if (r.ok && r.value) return { profile: name, by: "match" };
    if (r.ok) continue;
    if (view.workItem.class === undefined) return {};
    return {
      error:
        `Task profile ${name}'s match can't be evaluated for this work item (${r.error}); no profile after it is picked in its place.`.slice(
          0,
          500,
        ),
    };
  }
  return {};
}
