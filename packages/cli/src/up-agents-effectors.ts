import { join } from "node:path";
import type { FactoryEvent } from "@agentrail/contracts";
import { createEffectors, type EffectorsOptions } from "@agentrail/effectors";
import { createGitHubClient, type GitHubClient } from "@agentrail/github";
import type { CoreSource } from "@agentrail/server";
import type { gitChangeSource } from "@agentrail/verify";
import type { Effector } from "@agentrail/workflow";
import type { AgentsRuntime } from "./up-agents-types.ts";
import { wireChecks } from "./up-checks.ts";
import type { BotIdentity } from "./up-github.ts";
import type { wireIntake } from "./up-intake.ts";

/**
 * The effectors' names, approval needs and guarantees, without a client (for compile and the
 * engine). Every guarantee is carried (M6): the engine reads an undeclared one as `lookup`, and
 * the scheduler refuses an approval effector (the merge) that doesn't declare `idempotent`.
 */
export const EFFECTOR_SHAPES: readonly Pick<Effector, "name" | "requiresApproval" | "guarantee">[] =
  createEffectors({
    client: createGitHubClient({
      baseUrl: "https://github.invalid",
      tokenProvider: { readOnly: true, getToken: async () => ({ ok: true, value: "" }) },
    }),
    owner: "none",
    botLogin: "none",
    runBaseUrl: "http://127.0.0.1",
  }).map((e) => {
    // ADR-0018: how each effect may be replayed. Without it mark_ready would count as `lookup`,
    // and the merge (which requires approval) wouldn't start at all.
    if (e.guarantee === undefined) throw new Error(`${e.name} declares no delivery guarantee`);
    return { name: e.name, requiresApproval: e.requiresApproval, guarantee: e.guarantee };
  });

/** Every event of a run, in log order. */
export async function runEvents(source: CoreSource, runId: string): Promise<FactoryEvent[]> {
  await source.sync();
  const out: FactoryEvent[] = [];
  let after: FactoryEvent["id"] | undefined;
  for (;;) {
    const page = await source.events({ runId, limit: 500, ...(after ? { after } : {}) });
    if (!page.ok) return out;
    out.push(...page.events);
    if (page.events.length < 500) return out;
    after = page.events.at(-1)?.id;
  }
}

export function wireAgentEffectors(input: {
  stateDir: string;
  rt: AgentsRuntime;
  github: GitHubClient;
  verifyMergeApproval: NonNullable<EffectorsOptions["verifyMergeApproval"]>;
  repoOwner: string;
  bot: BotIdentity;
  source: CoreSource;
  triageTitle?: (runId: string) => Promise<string | undefined>;
  now: () => number;
  warn: (message: string) => void;
  changes: ReturnType<typeof gitChangeSource>;
  pushWiring: ReturnType<typeof wireIntake> | undefined;
}) {
  const { stateDir, rt, github, repoOwner, bot, source, now, warn, changes, pushWiring } = input;
  // 6. Effectors, built once the web app's URL is known.
  let baseUrl = "http://127.0.0.1";
  let built: Effector[] | undefined;
  const real = () =>
    (built ??= createEffectors({
      client: github,
      verifyMergeApproval: input.verifyMergeApproval,
      owner: repoOwner,
      botLogin: bot.login,
      runBaseUrl: baseUrl,
    }));
  const checks = wireChecks({
    path: join(stateDir, "check-publications.json"),
    source,
    now,
    warn,
    github,
    runEvents: (runId) => runEvents(source, runId),
    changes,
    detailsUrl: (runId) => `${baseUrl}/runs/${encodeURIComponent(runId)}`,
    isolation: rt.verifier?.isolation === "local" ? "direct" : "container",
  });
  const effectors: Effector[] = EFFECTOR_SHAPES.map((shape) => ({
    ...shape,
    async apply(request, signal) {
      const effector = real().find((e) => e.name === shape.name);
      if (!effector)
        return {
          ok: false,
          error: { code: "unknown_effector", message: shape.name },
          retryable: false,
        };
      // Render the same subject as the dashboard while preserving the original work item,
      // idempotency key and all approval bindings.
      if (
        shape.name === "github.open_pull_request" &&
        input.triageTitle &&
        request.workItem.source.type.startsWith("slack.")
      ) {
        const read = input.triageTitle;
        const title = await source
          .sync()
          .then(() => read(request.runId))
          .catch(() => {
            warn("Triage title unavailable. Using the recorded work item title.");
            return undefined;
          });
        if (title) request = { ...request, workItem: { ...request.workItem, title } };
      }
      const result = await effector.apply(request, signal);
      // The 1a check run attaches to the PR once it exists.
      if (shape.name === "github.open_pull_request" && result.ok) {
        const r = result.result as { number?: unknown; url?: unknown };
        // The PR is open whatever happens to the check run: never let it fail the effect.
        if (typeof r.number === "number" && typeof r.url === "string") {
          const published = await checks
            .publish(
              request.runId,
              { pull: { number: r.number, url: r.url }, workItem: request.workItem },
              AbortSignal.timeout(120_000),
            )
            .catch((error: unknown) => ({
              ok: false as const,
              error: { message: error instanceof Error ? error.message : String(error) },
            }));
          if (!published.ok) warn(`check run for ${request.runId}: ${published.error.message}`);
        }
      }
      return result;
    },
  }));
  effectors.push(...(pushWiring?.effectors ?? []));

  return {
    effectors,
    checks,
    setBaseUrl: (url: string) => {
      baseUrl = url;
    },
  };
}
