/**
 * Declarative model routers (ADR-0028): `.factory/routers/<name>.yaml`.
 *
 * Evaluates ordered CEL rules deterministically offline, or runs a bounded classifier callback
 * with fail-closed fallback to `spec.default`. Enforces team-policy allowlists and model
 * withdrawal by falling back through `spec.fallbacks` → `spec.default` or failing closed when no
 * eligible concrete target remains.
 */
import {
  builtinVariables,
  type CelShape,
  fromJsonSchema,
  fromValue,
  type SchemaDocument,
} from "@agentrail/cel";
import {
  loadSchemas,
  type ModelRouterSpec,
  type ModelRouteTarget,
  type PolicyAllow,
  type ReasoningEffort,
  type RiskTier,
  type RouterDecisionView,
  type Sha256,
  type WorkItem,
} from "@agentrail/contracts";
import { canonical, hashBytes } from "./canonical.ts";
import { type CelScope, type ChangeStats, checkCel, evalCondition, NO_CHANGE } from "./cel.ts";
import type { Result } from "./contract.ts";
import { harnessRefusal, modelRefusal } from "./floors.ts";

export interface RouterStageContext {
  id: string;
  attempt: number;
  retryCount: number;
  priorGateFailures: number;
}

export interface RouterEvalContext {
  workItem: WorkItem;
  risk?: RiskTier;
  change?: ChangeStats;
  stage?: Partial<RouterStageContext>;
}

export interface ClassifierRequest {
  routerName: string;
  model: string;
  prompt: string;
  labels: readonly string[];
  timeout?: string;
  maxTokens?: number;
  context: RouterEvalContext;
}

export type ClassifierFn = (
  req: ClassifierRequest,
) => Promise<Result<string, string>> | Result<string, string>;

export interface ResolveRouterOptions {
  name: string;
  spec: ModelRouterSpec;
  context: RouterEvalContext;
  /** Inherited harness when a route target does not override it. */
  defaultHarness?: string;
  /** Optional team policy allowlist; disallowed targets fall back to the next eligible candidate. */
  policyAllow?: PolicyAllow;
  policyLabel?: string;
  /** Optional live model withdrawal check; withdrawn targets trigger fallback. */
  isWithdrawn?: (model: string) => boolean;
}

export interface AsyncResolveRouterOptions extends ResolveRouterOptions {
  classify?: ClassifierFn;
}

let cachedWorkShape: CelShape | undefined;
function workShape(): CelShape {
  if (cachedWorkShape === undefined) {
    const docs: SchemaDocument[] = loadSchemas().map((s) => ({ id: s.id, schema: s.schema }));
    const entry = docs.find((d) => d.id.endsWith("/work-item.schema.json"));
    cachedWorkShape = entry
      ? fromJsonSchema(entry.schema, { base: entry.id, schemas: docs })
      : "dyn";
  }
  return cachedWorkShape;
}

export const ROUTER_STAGE_SHAPE: CelShape = fromValue({
  id: "",
  attempt: 1,
  retry_count: 0,
  prior_gate_failures: 0,
});

export function routerScope(context: RouterEvalContext): CelScope {
  const change = context.change ?? NO_CHANGE;
  const stage: RouterStageContext = {
    id: context.stage?.id ?? "",
    attempt: context.stage?.attempt ?? 1,
    retryCount: context.stage?.retryCount ?? 0,
    priorGateFailures: context.stage?.priorGateFailures ?? 0,
  };
  return {
    shapes: {
      work: workShape(),
      change: builtinVariables.change,
      risk: builtinVariables.risk,
      stage: ROUTER_STAGE_SHAPE,
    },
    bindings: {
      work: context.workItem,
      change: {
        paths: change.paths,
        lines_changed: change.linesChanged,
        files_changed: change.filesChanged,
      },
      risk: { tier: context.risk ?? "low" },
      stage: {
        id: stage.id,
        attempt: stage.attempt,
        retry_count: stage.retryCount,
        prior_gate_failures: stage.priorGateFailures,
      },
    },
  };
}

export function routerDigest(spec: ModelRouterSpec): Sha256 {
  return hashBytes(canonical(spec)) as Sha256;
}

export interface ReachableRouterTarget {
  readonly location: readonly (string | number)[];
  readonly label: string;
  readonly target: ModelRouteTarget;
}

/** Every concrete target referenced by a router spec, in deterministic declaration order. */
export function routerTargets(spec: ModelRouterSpec): ReachableRouterTarget[] {
  const out: ReachableRouterTarget[] = [
    { location: ["spec", "default"], label: "default", target: spec.default },
  ];
  for (const [i, fb] of (spec.fallbacks ?? []).entries()) {
    out.push({ location: ["spec", "fallbacks", i], label: `fallback:${i}`, target: fb });
  }
  for (const [i, rule] of (spec.rules ?? []).entries()) {
    out.push({
      location: ["spec", "rules", i, "target"],
      label: `rule:${rule.id}`,
      target: rule.target,
    });
  }
  if (spec.classifier) {
    out.push({
      location: ["spec", "classifier", "model"],
      label: "classifier",
      target: { model: spec.classifier.model },
    });
    for (const [i, route] of spec.classifier.routes.entries()) {
      out.push({
        location: ["spec", "classifier", "routes", i, "target"],
        label: `classifier:${route.label}`,
        target: route.target,
      });
    }
  }
  return out;
}

/** Type-checks every CEL rule expression on a ModelRouterSpec against the router scope. */
export function checkRouterExpressions(
  spec: ModelRouterSpec,
  sampleWork: WorkItem,
): Array<{ path: readonly (string | number)[]; message: string }> {
  const issues: Array<{ path: readonly (string | number)[]; message: string }> = [];
  const scope = routerScope({ workItem: sampleWork });
  const seenRuleIds = new Set<string>();
  for (const [i, rule] of (spec.rules ?? []).entries()) {
    if (seenRuleIds.has(rule.id)) {
      issues.push({
        path: ["spec", "rules", i, "id"],
        message: `duplicate router rule id ${JSON.stringify(rule.id)}`,
      });
    }
    seenRuleIds.add(rule.id);
    const checked = checkCel(rule.when, scope, "bool");
    if (!checked.ok) {
      issues.push({ path: ["spec", "rules", i, "when"], message: checked.error });
    }
  }
  if (spec.classifier) {
    const seenLabels = new Set<string>();
    for (const [i, route] of spec.classifier.routes.entries()) {
      if (seenLabels.has(route.label)) {
        issues.push({
          path: ["spec", "classifier", "routes", i, "label"],
          message: `duplicate classifier route label ${JSON.stringify(route.label)}`,
        });
      }
      seenLabels.add(route.label);
    }
  }
  return issues;
}

/** Checks every target declared in a router against team-policy model/harness allowlists. */
export function checkRouterPolicy(
  routerName: string,
  spec: ModelRouterSpec,
  allow: PolicyAllow,
  policyLabel: string,
): Array<{ path: readonly (string | number)[]; code: string; message: string }> {
  const errors: Array<{ path: readonly (string | number)[]; code: string; message: string }> = [];
  for (const item of routerTargets(spec)) {
    const mErr = modelRefusal(allow, item.target.model, policyLabel);
    if (mErr !== undefined) {
      errors.push({
        path: item.location,
        code: "team_policy_model",
        message: `Router ${routerName} (${item.label}): ${mErr}.`,
      });
    }
    if (item.target.harness !== undefined) {
      const hErr = harnessRefusal(allow, item.target.harness, policyLabel);
      if (hErr !== undefined) {
        errors.push({
          path: item.location,
          code: "team_policy_harness",
          message: `Router ${routerName} (${item.label}): ${hErr}.`,
        });
      }
    }
  }
  return errors;
}

function targetRefusal(
  target: ModelRouteTarget,
  defaultHarness: string | undefined,
  allow: PolicyAllow | undefined,
  policyLabel: string,
  isWithdrawn: ((model: string) => boolean) | undefined,
): string | undefined {
  if (isWithdrawn?.(target.model)) return `model ${target.model} is withdrawn`;
  if (allow === undefined) return undefined;
  const m = modelRefusal(allow, target.model, policyLabel);
  if (m !== undefined) return m;
  const harness = target.harness ?? defaultHarness;
  if (harness !== undefined) {
    const h = harnessRefusal(allow, harness, policyLabel);
    if (h !== undefined) return h;
  }
  return undefined;
}

type RouterDecision = RouterDecisionView & { resolvedEffort?: ReasoningEffort };

function selectEligibleTarget(
  options: ResolveRouterOptions,
  primary: { route: string; target: ModelRouteTarget; reason: string; classifierLabel?: string },
): Result<RouterDecision, string> {
  const policyLabel = options.policyLabel ?? "team policy";
  const digest = routerDigest(options.spec);
  const candidates: Array<{ route: string; target: ModelRouteTarget; isFallback: boolean }> = [
    { route: primary.route, target: primary.target, isFallback: false },
    ...(options.spec.fallbacks ?? []).map((target, idx) => ({
      route: `fallback:${idx}`,
      target,
      isFallback: true,
    })),
    { route: "default", target: options.spec.default, isFallback: primary.route !== "default" },
  ];

  const refusals: string[] = [];
  const seen = new Set<string>();
  for (const cand of candidates) {
    const key = `${cand.target.model}\u0000${cand.target.harness ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const refused = targetRefusal(
      cand.target,
      options.defaultHarness,
      options.policyAllow,
      policyLabel,
      options.isWithdrawn,
    );
    if (refused === undefined) {
      const resolvedHarness = cand.target.harness ?? options.defaultHarness;
      return {
        ok: true,
        value: {
          routerName: options.name,
          routerDigest: digest,
          strategy: options.spec.strategy,
          matchedRoute: cand.route,
          resolvedModel: cand.target.model,
          ...(resolvedHarness === undefined ? {} : { resolvedHarness }),
          ...(cand.target.effort === undefined ? {} : { resolvedEffort: cand.target.effort }),
          fallbackUsed: cand.isFallback,
          reason: cand.isFallback
            ? `${primary.reason}; fell back to ${cand.route} (${refusals.join("; ")})`
            : primary.reason,
          ...(primary.classifierLabel === undefined
            ? {}
            : { classifierLabel: primary.classifierLabel }),
        },
      };
    }
    refusals.push(`${cand.route}: ${refused}`);
  }

  return {
    ok: false,
    error: `ModelRouter ${options.name} has no eligible target (${refusals.join("; ")}).`,
  };
}

function matchRules(
  spec: ModelRouterSpec,
  context: RouterEvalContext,
): Result<{ route: string; target: ModelRouteTarget; reason: string } | null, string> {
  const rules = spec.rules ?? [];
  if (rules.length === 0) return { ok: true, value: null };
  const scope = routerScope(context);
  for (const rule of rules) {
    const res = evalCondition(rule.when, scope);
    if (!res.ok) {
      return {
        ok: false,
        error: `Router rule ${rule.id} failed to evaluate: ${res.error}`,
      };
    }
    if (res.value) {
      return {
        ok: true,
        value: {
          route: `rule:${rule.id}`,
          target: rule.target,
          reason: rule.description
            ? `Matched rule ${rule.id} (${rule.description})`
            : `Matched rule ${rule.id}`,
        },
      };
    }
  }
  return { ok: true, value: null };
}

/**
 * Pure synchronous router resolution for deterministic `rules` evaluation (and default fallback
 * when a `classifier` router is evaluated synchronously without a classifier callback).
 */
export function resolveModelRouterSync(
  options: ResolveRouterOptions,
): Result<RouterDecision, string> {
  const matched = matchRules(options.spec, options.context);
  if (!matched.ok) return matched;
  if (matched.value !== null) {
    return selectEligibleTarget(options, matched.value);
  }
  return selectEligibleTarget(options, {
    route: "default",
    target: options.spec.default,
    reason:
      options.spec.strategy === "classifier"
        ? "No pre-rule matched; defaulted synchronously without classifier invocation"
        : "No rule matched; using router default target",
  });
}

/**
 * Full async router resolution supporting both `rules` and bounded `classifier` strategies.
 * Any classifier failure, timeout, or unknown label fails closed to `spec.default`.
 */
export async function resolveModelRouter(
  options: AsyncResolveRouterOptions,
): Promise<Result<RouterDecision, string>> {
  const matched = matchRules(options.spec, options.context);
  if (!matched.ok) return matched;
  if (matched.value !== null) {
    return selectEligibleTarget(options, matched.value);
  }

  if (options.spec.strategy === "classifier" && options.spec.classifier) {
    const clf = options.spec.classifier;
    const labels = clf.routes.map((r) => r.label);
    if (!options.classify) {
      const res = selectEligibleTarget(options, {
        route: "default",
        target: options.spec.default,
        reason: "Classifier unavailable; failed closed to default target",
      });
      if (res.ok) return { ok: true, value: { ...res.value, fallbackUsed: true } };
      return res;
    }
    const classifierBlocked = targetRefusal(
      { model: clf.model },
      undefined,
      options.policyAllow,
      options.policyLabel ?? "team policy",
      options.isWithdrawn,
    );
    if (classifierBlocked !== undefined) {
      const res = selectEligibleTarget(options, {
        route: "default",
        target: options.spec.default,
        reason: `Classifier model unavailable (${classifierBlocked}); failed closed to default target`,
      });
      if (res.ok) return { ok: true, value: { ...res.value, fallbackUsed: true } };
      return res;
    }
    let classified: Result<string, string>;
    try {
      classified = await options.classify({
        routerName: options.name,
        model: clf.model,
        prompt: clf.prompt,
        labels,
        ...(clf.timeout === undefined ? {} : { timeout: clf.timeout }),
        ...(clf.max_tokens === undefined ? {} : { maxTokens: clf.max_tokens }),
        context: options.context,
      });
    } catch (err) {
      classified = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!classified.ok) {
      const res = selectEligibleTarget(options, {
        route: "default",
        target: options.spec.default,
        reason: `Classifier failed (${classified.error}); failed closed to default target`,
      });
      if (res.ok) return { ok: true, value: { ...res.value, fallbackUsed: true } };
      return res;
    }
    const picked = clf.routes.find((r) => r.label === classified.value.trim());
    if (!picked) {
      const res = selectEligibleTarget(options, {
        route: "default",
        target: options.spec.default,
        reason: `Classifier returned unrecognized label ${JSON.stringify(classified.value)}; failed closed to default target`,
        classifierLabel: classified.value,
      });
      if (res.ok) return { ok: true, value: { ...res.value, fallbackUsed: true } };
      return res;
    }
    return selectEligibleTarget(options, {
      route: `classifier:${picked.label}`,
      target: picked.target,
      reason: picked.description
        ? `Classifier selected ${picked.label} (${picked.description})`
        : `Classifier selected ${picked.label}`,
      classifierLabel: picked.label,
    });
  }

  return selectEligibleTarget(options, {
    route: "default",
    target: options.spec.default,
    reason: "No rule matched; using router default target",
  });
}
