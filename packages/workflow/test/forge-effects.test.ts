import { describe, expect, it } from "vitest";
import { foreignMerge } from "../src/decide/live-effects.ts";
import {
  compileFactory,
  decideRun,
  devIssueToPrTemplate,
  type Effector,
  type EffectScript,
  type FactoryDocument,
  isForgeEffect,
  latestPull,
  mergeEffectOf,
  pullNumberFor,
  type RunView,
  revertKeyOf,
  runDomain,
  scriptedEffectors,
} from "../src/index.ts";
import { issueStatus } from "../src/issue-status.ts";
import {
  factoryYaml,
  loadAgent,
  requester,
  runnerYaml,
  type SetupOptions,
  setup,
} from "./fixture.ts";

describe("isForgeEffect", () => {
  it("keeps GitHub's names", () => {
    expect(isForgeEffect("github.open_pull_request", "open_change")).toBe(true);
    expect(isForgeEffect("github.merge_pull_request", "merge_change")).toBe(true);
    expect(isForgeEffect("github.merge_pull_request", "open_change")).toBe(false);
  });

  it("matches each forge's own wording", () => {
    expect(isForgeEffect("gitlab.open_merge_request", "open_change")).toBe(true);
    expect(isForgeEffect("gitlab.merge_merge_request", "merge_change")).toBe(true);
    expect(isForgeEffect("bitbucket.open_pull_request", "open_change")).toBe(true);
    expect(isForgeEffect("forgejo.merge_pull_request", "merge_change")).toBe(true);
    expect(isForgeEffect("gitlab.merge_pull_request", "merge_change")).toBe(false);
  });

  it("refuses unknown forges and other effects", () => {
    expect(isForgeEffect("slack.merge_pull_request", "merge_change")).toBe(false);
    expect(isForgeEffect("merge_pull_request", "merge_change")).toBe(false);
    expect(isForgeEffect("github.comment", "open_change")).toBe(false);
    expect(isForgeEffect("github.publish_check", "merge_change")).toBe(false);
    expect(isForgeEffect(undefined, "merge_change")).toBe(false);
  });
});

const GITLAB: Record<string, string> = {
  "github.open_pull_request": "gitlab.open_merge_request",
  "github.merge_pull_request": "gitlab.merge_merge_request",
};

/** The built-in workflow with GitLab's open and merge effectors, run by renamed scripted fakes. */
async function gitlabRun(
  options: Pick<SetupOptions, "observer" | "observerForge"> & {
    docs?: FactoryDocument[];
    /** Scripts by the scripted effectors' own (GitHub) names. */
    effects?: Record<string, EffectScript[]>;
    /** The merge's result names no merge request, as a queue entry may not. */
    unnumberedMerge?: boolean;
  } = {},
) {
  const template = JSON.parse(
    JSON.stringify(devIssueToPrTemplate()).replace(
      /github\.(open|merge)_pull_request/g,
      (name) => GITLAB[name] ?? name,
    ),
  );
  template.metadata.name = "acme.issue-to-mr";
  const compiled = await compileFactory(
    [
      factoryYaml({
        intake: {
          sources: [
            {
              id: "issues",
              type: "github.issue",
              filter: { label: "factory" },
              workflow: "acme.issue-to-mr",
            },
          ],
        },
      }),
      runnerYaml,
      { file: ".factory/workflows/issue-to-mr.yaml", data: template },
      ...(options.docs ?? []),
    ],
    { loadAgent },
  );
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error, null, 2));
  const scripted = scriptedEffectors(options.effects);
  const effectors = Object.assign(
    scripted.map((fx): Effector => {
      const name = GITLAB[fx.name] ?? fx.name;
      if (!options.unnumberedMerge || name !== "gitlab.merge_merge_request") return { ...fx, name };
      return {
        ...fx,
        name,
        async apply(req, signal) {
          const r = await fx.apply(req, signal);
          if (!r.ok) return r;
          const { number: _, ...result } = r.result as Record<string, unknown>;
          return { ...r, result };
        },
      };
    }),
    { calls: scripted.calls, applied: scripted.applied },
  );
  return setup({
    factory: compiled.value,
    effectors,
    ...(options.observer ? { observer: options.observer } : {}),
    ...(options.observerForge ? { observerForge: options.observerForge } : {}),
  });
}

/** Post-merge CI named and mandatory, as in after-merge.test.ts, on the GitLab workflow. */
const strictGitLab: FactoryDocument = {
  file: ".factory/workflows/issue-to-mr-v2.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.issue-to-mr", version: 2 },
    extends: "acme.issue-to-mr@1",
    spec: {
      gates: {
        post_merge_ci: {
          kind: "builtin.required_checks",
          checks: ["ci"],
          enforcement: "hard_mandatory",
        },
      },
      stages: [{ id: "verify_live", on_fail: "rollback" }],
    },
  },
};

describe("a run on GitLab's effectors", () => {
  it("records the merge request it opened and the merge that landed", async () => {
    const t = await gitlabRun({ observerForge: "gitlab" });
    const id = await t.submit();
    await t.drain();
    expect((await t.decide(id, "approve")).ok).toBe(true);
    await t.drain();
    const view = await t.view(id);
    const effects = Object.values(view.effects).map((fx) => fx.effect);
    expect(effects).toContain("gitlab.open_merge_request");
    expect(effects).toContain("gitlab.merge_merge_request");
    expect(latestPull(view, "gitlab")?.number).toBe(100);
    // GitHub's readers (its review bridge, intake, comments, issue links) never see it.
    expect(latestPull(view)).toBeUndefined();
    expect(mergeEffectOf(view)?.effect).toBe("gitlab.merge_merge_request");
    expect(view.merged).toMatchObject({
      number: 100,
      sha: expect.stringMatching(/^[0-9a-f]{40}$/),
    });
    expect(view.status).toBe("succeeded");
  });

  it("refuses to revert a GitLab merge through github.revert", async () => {
    const t = await gitlabRun();
    const id = await t.submit();
    await t.drain();
    await t.decide(id, "approve");
    await t.drain();
    expect((await t.view(id)).merged).toBeDefined();
    expect(
      await t.act(id, { kind: "revert", reason: "It broke the nightly build." }, requester),
    ).toMatchObject({
      ok: false,
      error: { code: "not_applicable", message: "Reverting a gitlab merge isn't supported yet." },
    });
    await t.drain();
    expect(t.effectors.calls.some((c) => c.effect === "github.revert")).toBe(false);
  });

  it("blocks instead of rolling back a GitLab merge through github.revert", async () => {
    const t = await gitlabRun({
      docs: [strictGitLab],
      observer: { live: { post_merge_ci: ["fail"] } },
      observerForge: "gitlab",
    });
    const id = await t.submit();
    await t.drain();
    await t.decide(id, "approve");
    await t.drain();
    const view = await t.view(id);
    expect(view.merged).toBeDefined();
    expect(view).toMatchObject({ status: "blocked", reason: "gate_failed" });
    expect(t.effectors.calls.some((c) => c.effect === "github.revert")).toBe(false);
  });

  it("blocks a GitLab rollback even when the run reverted an earlier GitHub landing", async () => {
    const t = await gitlabRun({
      docs: [strictGitLab],
      observer: { live: { post_merge_ci: ["pending"] } },
      observerForge: "gitlab",
    });
    const id = await t.submit();
    await t.drain();
    await t.decide(id, "approve");
    await t.drain();
    const view = await t.view(id);
    if (view.current.kind !== "live") throw new Error(`not live: ${view.current.kind}`);
    // The run's one revert was already requested, for a GitHub landing before this one.
    const key = revertKeyOf(id);
    const earlier = {
      key,
      stage: { id: "revert", attempt: 1 },
      effect: "github.revert",
      kind: "outbox",
      status: "succeeded",
      result: { number: 9 },
    };
    const decision = decideRun(
      {
        type: "live_result",
        passId: view.current.passId,
        gate: "post_merge_ci",
        result: "fail",
        summary: "ci failed",
      },
      { ...view, effects: { ...view.effects, [key]: earlier } } as unknown as RunView,
      `run:${id}`,
      { kind: "system", component: "verifier" },
      t.clock.now,
      t.engine.deps,
    );
    if (!("facts" in decision)) throw new Error(decision.refusal.message);
    expect(decision.facts.map((f) => f.payload)).toContainEqual(
      expect.objectContaining({
        to: "blocked",
        reason: "gate_failed",
        detail: expect.stringContaining("reverting a gitlab merge isn't supported yet"),
      }),
    );
  });
  it("doesn't check a GitLab landing through GitHub's observer: its gates error, never pass", async () => {
    const t = await gitlabRun({ docs: [strictGitLab] });
    const id = await t.submit();
    await t.drain();
    await t.decide(id, "approve");
    await t.drain();
    const view = await t.view(id);
    expect(view.merged).toBeDefined();
    expect(view).toMatchObject({ status: "blocked", reason: "gate_error" });
    const live = (await t.events(id)).filter(
      (e) => e.type === "gate.result_recorded" && e.payload.gate === "post_merge_ci",
    );
    expect(live.map((e) => e.payload)).toEqual([
      expect.objectContaining({
        result: "error",
        summary: expect.stringContaining("the change landed on gitlab"),
      }),
    ]);
    expect(t.effectors.calls.some((c) => c.effect === "github.revert")).toBe(false);
  });

  it("doesn't let GitHub's observer complete a queued GitLab merge", async () => {
    const t = await gitlabRun({ effects: { "github.merge_pull_request": ["queued"] } });
    const id = await t.submit();
    await t.drain();
    await t.decide(id, "approve");
    await t.drain();
    t.clock.now += 120_000;
    await t.drain();
    const view = await t.view(id);
    expect(view.current).toMatchObject({ kind: "effect", queued: {} });
    expect(view.merged).toBeUndefined();
  });

  it("polls a queued GitLab merge naming no number through its own merge request", async () => {
    const t = await gitlabRun({
      effects: { "github.merge_pull_request": ["queued"] },
      observerForge: "gitlab",
      unnumberedMerge: true,
    });
    const id = await t.submit();
    await t.drain();
    await t.decide(id, "approve");
    await t.drain();
    t.clock.now += 120_000;
    await t.drain();
    expect(t.observer.calls.filter((c) => c.kind === "pull").map((c) => c.subject)).toContain(
      "acme/app#100",
    );
    const view = await t.view(id);
    // The queue's verdict names the merge it landed, so its forge is never guessed from a SHA.
    expect(view.merged?.effectKey).toBeDefined();
    expect(view.effects[view.merged?.effectKey ?? ""]?.effect).toBe("gitlab.merge_merge_request");
  });

  it("keeps a confirmed GitLab queue entry's own number for the revert watch", async () => {
    const t = await gitlabRun({
      effects: { "github.merge_pull_request": ["queued"] },
      observerForge: "gitlab",
    });
    const id = await t.submit();
    await t.drain();
    await t.decide(id, "approve");
    await t.drain();
    t.clock.now += 120_000;
    await t.drain();
    const view = await t.view(id);
    expect(view.merged).toMatchObject({ number: 100 });
    expect(view.effects[view.merged?.effectKey ?? ""]?.effect).toBe("gitlab.merge_merge_request");
  });

  it("doesn't bind a landing of another head to the queued GitLab merge", async () => {
    // The queue's verdict names a merge of a different head: not the approved change landing.
    const t = await gitlabRun({
      effects: { "github.merge_pull_request": ["queued"] },
      observer: { pulls: { 100: ["merged_elsewhere"] } },
      observerForge: "gitlab",
    });
    const id = await t.submit();
    await t.drain();
    await t.decide(id, "approve");
    await t.drain();
    t.clock.now += 120_000;
    await t.drain();
    const view = await t.view(id);
    expect(view.merged).toBeDefined();
    expect(view.merged?.effectKey).toBeUndefined();
    expect(view.merged?.number).toBeUndefined();
    expect(view).toMatchObject({ status: "blocked", reason: "policy_denied" });
  });

  it("wakes the runs waiting on it when a GitLab merge lands", async () => {
    const t = await gitlabRun({ observerForge: "gitlab" });
    const id = await t.submit();
    await t.drain();
    await t.decide(id, "approve");
    await t.drain();
    const merge = (await t.events(id)).find(
      (e) => e.type === "effect.succeeded" && e.payload.effect === "gitlab.merge_merge_request",
    );
    if (!merge) throw new Error("no GitLab merge recorded");
    const domain = runDomain(t.engine.deps);
    const woken = [{ key: `merged@${merge.id}`, request: { spawn: "merged", runId: id } }];
    expect(domain.intents?.(merge as never).effects).toEqual(woken);
    // An event that names the effect only in its key lands it too.
    const { effect: _, ...keyed } = merge.payload as Record<string, unknown>;
    expect(domain.intents?.({ ...merge, payload: keyed } as never).effects).toEqual(woken);
  });

  it("doesn't search GitHub's history for a revert of a GitLab landing", async () => {
    const found = { sha: "f".repeat(40), by: { kind: "user" as const, id: "carol" } };
    // The default observer is GitHub's: it would report this revert if it were asked.
    const t = await gitlabRun({ observer: { reverts: [found] } });
    const id = await t.submit();
    await t.drain();
    await t.decide(id, "approve");
    await t.drain();
    t.clock.now += 14 * 86_400_000;
    await t.drain();
    const events = await t.events(id);
    expect(events.some((e) => e.type === "change.reverted")).toBe(false);
    expect(t.observer.calls.some((c) => c.kind === "revert")).toBe(false);
  });

  it("tells a GitHub issue a GitLab change is ready without its link", async () => {
    const t = await gitlabRun({ observerForge: "gitlab" });
    const id = await t.submit();
    await t.drain();
    const view = await t.view(id);
    const opened = (await t.events(id)).find(
      (e) => e.type === "effect.succeeded" && e.payload.effect === "gitlab.open_merge_request",
    );
    expect(opened).toBeDefined();
    expect(issueStatus(view, opened as never)).toBe("The change is ready for review.");
  });
});

describe("the merge a run's merged state records", () => {
  const sha = (c: string) => c.repeat(40);
  const merge = (effect: string, landed: string) => ({
    effect,
    status: "succeeded",
    result: { number: 7, status: "merged", mergeSha: landed },
  });
  const view = (effects: Record<string, unknown>, landed: string) =>
    ({ effects, merged: { sha: landed, headSha: landed, at: "" } }) as unknown as RunView;

  it("is the landing merged records, so mixed forges classify the right one", () => {
    const githubThenGitlab = view(
      {
        a: merge("github.merge_pull_request", sha("a")),
        b: merge("gitlab.merge_merge_request", sha("b")),
      },
      sha("b"),
    );
    expect(mergeEffectOf(githubThenGitlab)?.effect).toBe("gitlab.merge_merge_request");
    expect(foreignMerge(githubThenGitlab)).toBe("gitlab");
    const gitlabThenGithub = view(
      {
        a: merge("gitlab.merge_merge_request", sha("a")),
        b: merge("github.merge_pull_request", sha("b")),
      },
      sha("b"),
    );
    expect(mergeEffectOf(gitlabThenGithub)?.effect).toBe("github.merge_pull_request");
    expect(foreignMerge(gitlabThenGithub)).toBeUndefined();
  });

  it("is the merge it names when two forges landed the same commit", () => {
    const queued = (effect: string) => ({ effect, status: "succeeded", result: { number: 9 } });
    const named = (effects: Record<string, unknown>, key: string) =>
      ({
        effects,
        merged: { sha: sha("a"), headSha: sha("a"), at: "", effectKey: key },
      }) as unknown as RunView;
    const githubThenGitlab = named(
      {
        a: merge("github.merge_pull_request", sha("a")),
        b: queued("gitlab.merge_merge_request"),
      },
      "b",
    );
    expect(mergeEffectOf(githubThenGitlab)?.effect).toBe("gitlab.merge_merge_request");
    expect(foreignMerge(githubThenGitlab)).toBe("gitlab");
    const gitlabThenGithub = named(
      {
        a: merge("gitlab.merge_merge_request", sha("a")),
        b: queued("github.merge_pull_request"),
      },
      "b",
    );
    expect(mergeEffectOf(gitlabThenGithub)?.effect).toBe("github.merge_pull_request");
    expect(foreignMerge(gitlabThenGithub)).toBeUndefined();
  });

  it("never takes another forge's queued receipt for a landing it doesn't name", () => {
    // A GitHub landing recorded by its verdict alone, while a GitLab merge sits in the queue.
    const queuedGitlab = {
      effect: "gitlab.merge_merge_request",
      status: "succeeded",
      result: { number: 100, status: "queued" },
    };
    const landed = view({ q: queuedGitlab }, sha("e"));
    expect(mergeEffectOf(landed)).toBeUndefined();
    expect(foreignMerge(landed)).toBeUndefined();
    // GitHub's own queued receipt is still the fallback, as before #94.
    const queuedGithub = { ...queuedGitlab, effect: "github.merge_pull_request" };
    expect(mergeEffectOf(view({ q: queuedGithub }, sha("e")))?.effect).toBe(
      "github.merge_pull_request",
    );
  });

  it("reads a merge's pull request number on the merge's own forge", () => {
    const opened = (effect: string, number: number) => ({
      effect,
      status: "succeeded",
      result: { number },
    });
    const mixed = view(
      {
        a: opened("gitlab.open_merge_request", 100),
        b: opened("github.open_pull_request", 7),
      },
      sha("a"),
    );
    expect(pullNumberFor(mixed, "gitlab.merge_merge_request")).toBe(100);
    expect(pullNumberFor(mixed, "github.merge_pull_request")).toBe(7);
    expect(pullNumberFor(mixed, "bitbucket.merge_pull_request")).toBeUndefined();
    expect(pullNumberFor(mixed, undefined)).toBeUndefined();
  });
});

describe("a GitHub issue's updates on a run that used two forges", () => {
  const url = "https://github.example/acme/app/pull/7";
  const view = {
    effects: {
      a: {
        key: "a",
        effect: "github.open_pull_request",
        status: "succeeded",
        result: { number: 7, url },
      },
      b: {
        key: "b",
        effect: "gitlab.open_merge_request",
        status: "succeeded",
        result: { number: 100 },
      },
      c: {
        key: "c",
        effect: "gitlab.merge_merge_request",
        status: "succeeded",
        result: { number: 100, status: "merged", mergeSha: "c".repeat(40) },
      },
    },
    merged: { sha: "c".repeat(40), headSha: "c".repeat(40), at: "", effectKey: "c" },
  } as unknown as RunView;
  const landing = { number: 100, status: "merged", mergeSha: "c".repeat(40) };
  const succeeded = (effect: string, result: unknown = landing) =>
    ({ type: "effect.succeeded", payload: { effect, result } }) as never;
  const reverted = { type: "change.reverted", payload: { detectedBy: "poll" } } as never;

  it("never gives the GitHub pull request's link for the GitLab change", () => {
    expect(issueStatus(view, succeeded("gitlab.open_merge_request"))).toBe(
      "The change is ready for review.",
    );
    expect(issueStatus(view, succeeded("github.open_pull_request"))).toBe(
      `The change is ready for review in [pull request #7](<${url}>).`,
    );
    expect(issueStatus(view, succeeded("gitlab.merge_merge_request"))).toBe(
      "The change was merged.",
    );
    expect(
      issueStatus(view, { type: "change.resolved", payload: { resolution: "merged" } } as never),
    ).toBe("The change was merged.");
    expect(issueStatus(view, reverted)).toBe("The change from this run was reverted.");
  });

  it("doesn't announce a queued merge as landed after an earlier landing", () => {
    // The run already landed (view.merged); this merge only joined a queue, or names no commit.
    const queued = { number: 101, status: "queued", queueEntryId: "MQE_101" };
    expect(issueStatus(view, succeeded("gitlab.merge_merge_request", queued))).toBeUndefined();
    expect(issueStatus(view, succeeded("github.merge_pull_request", queued))).toBeUndefined();
    expect(
      issueStatus(view, succeeded("github.merge_pull_request", { number: 7, status: "merged" })),
    ).toBeUndefined();
    // A direct landing, and the queue's verdict when it lands, are still announced.
    expect(issueStatus(view, succeeded("gitlab.merge_merge_request"))).toBe(
      "The change was merged.",
    );
    expect(
      issueStatus(view, { type: "change.resolved", payload: { resolution: "merged" } } as never),
    ).toBe("The change was merged.");
  });

  it("links a merge that landed on GitHub", () => {
    const github = {
      ...view,
      merged: { ...view.merged, effectKey: undefined },
      effects: {
        a: view.effects.a,
        c: { ...view.effects.c, effect: "github.merge_pull_request" },
      },
    } as unknown as RunView;
    expect(issueStatus(github, succeeded("github.merge_pull_request"))).toBe(
      `The change was merged in [pull request #7](<${url}>).`,
    );
    expect(issueStatus(github, reverted)).toBe(
      `The change from [pull request #7](<${url}>) was reverted.`,
    );
  });
});
