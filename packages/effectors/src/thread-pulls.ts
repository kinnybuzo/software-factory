import type { Effector } from "@agentrail/workflow";
import { gitChangeOf, pullNumberOf, type RunView } from "@agentrail/workflow";
import { type Context, type EffectorsOptions, fail, transportError } from "./github.ts";

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object";
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);

/** Only the coordinator can supply this binding. No URL, ref or SHA comes from model output. */
export function threadPull(run: RunView) {
  const number = pullNumberOf(run);
  const git = gitChangeOf(run)?.git;
  if (
    !number ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    !git ||
    !sha(git.baseSha) ||
    !sha(git.headSha) ||
    !git.baseRef ||
    git.repo.toLowerCase() !== run.workItem.repo?.toLowerCase() ||
    !/^[\w.-]+\/[\w.-]+$/.test(git.repo) ||
    !git.ref.startsWith(`refs/heads/factory/${run.runId}/`)
  )
    return;
  return { number, ...git };
}

export type ThreadPull = NonNullable<ReturnType<typeof threadPull>>;

/** The API does not condition state updates on the head. Check both before and after.
 * Only a factory-created, still unmerged draft in the same repository may change state. */
export function bindThreadPulls(
  { client, botLogin: login }: EffectorsOptions,
  register: (
    name: string,
    approval: boolean,
    guarantee: "lookup",
    run: (context: Context) => ReturnType<Effector["apply"]>,
  ) => Effector,
) {
  async function request(p: ThreadPull, signal: AbortSignal, state?: "open" | "closed") {
    const result = await client.request(`repos/${p.repo}/pulls/${p.number}`, (v) => v, {
      ...(state ? { method: "PATCH", body: { state } } : {}),
      signal,
    });
    if (!result.ok) {
      const failed = transportError(result.error);
      if (failed.retryable) throw Error(failed.error.code);
      return;
    }
    const v = result.value;
    if (
      !object(v) ||
      v.number !== p.number ||
      !object(v.user) ||
      v.user.login !== login ||
      !object(v.head) ||
      !object(v.base) ||
      !object(v.head.repo) ||
      !object(v.base.repo) ||
      String(v.head.repo.full_name).toLowerCase() !== p.repo.toLowerCase() ||
      String(v.base.repo.full_name).toLowerCase() !== p.repo.toLowerCase() ||
      v.head.sha !== p.headSha ||
      v.head.ref !== p.ref.slice("refs/heads/".length) ||
      v.base.ref !== p.baseRef.replace(/^refs\/heads\//, "") ||
      v.merged !== false ||
      v.draft !== true ||
      (v.state !== "open" && v.state !== "closed")
    )
      return;
    return { state: v.state, files: v.changed_files, base: v.base.sha };
  }
  const read = (p: ThreadPull, signal = AbortSignal.timeout(12000)) => request(p, signal);
  // Scoped to a coordinator-verified binding. Do not expose arbitrary PATCH
  // parameters or a generic state-changing stage to workflow authors.
  function setState(
    p: ThreadPull,
    state: "open" | "closed",
    authorized: () => Promise<boolean>,
  ): Effector {
    return register("github.set_draft_state", false, "lookup", async ({ slug, signal }) => {
      if (slug.toLowerCase() !== p.repo.toLowerCase())
        return fail("invalid_effect", "Wrong draft repository");
      try {
        const before = await read(p, signal);
        if (
          before &&
          (await authorized()) &&
          (before.state === state || (await request(p, signal, state))?.state === state)
        )
          return { ok: true, result: { number: p.number, state, headSha: p.headSha } };
        return fail("stale_binding", "Draft binding or authority changed");
      } catch {
        return fail("github_unavailable", "Draft lookup or update could not be confirmed", true);
      }
    });
  }
  // Compare every changed path, mode and blob on both bases. A truncated tree, conflict,
  // extra file, unrelated edit or a changed base never retires the first draft.
  async function delta(p: ThreadPull) {
    async function tree(commit: string) {
      const r = await client.request(`repos/${p.repo}/git/trees/${commit}?recursive=1`, (v) => v, {
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) {
        if (transportError(r.error).retryable) throw Error("Cannot read the committed tree");
        return;
      }
      const t = r.value;
      if (!object(t) || t.truncated !== false || !Array.isArray(t.tree)) return;
      const rows = new Map<string, string>();
      for (const f of t.tree) {
        if (!object(f) || typeof f.path !== "string" || !sha(f.sha) || typeof f.mode !== "string")
          return;
        if (f.type !== "tree") rows.set(f.path, `${f.mode}:${f.sha}`);
      }
      return rows;
    }
    const [base, head] = await Promise.all([tree(p.baseSha), tree(p.headSha)]);
    if (!base || !head) return;
    const paths = [...new Set([...base.keys(), ...head.keys()])]
      .filter((k) => base.get(k) !== head.get(k))
      .sort();
    if (paths.length) return JSON.stringify(paths.map((k) => [k, base.get(k), head.get(k)]));
  }
  async function equivalent(old: ThreadPull, next: ThreadPull) {
    if (
      old.repo.toLowerCase() !== next.repo.toLowerCase() ||
      old.number === next.number ||
      old.baseRef !== next.baseRef
    )
      return false;
    const [first, second] = await Promise.all([read(old), read(next)]);
    if (!first || second?.state !== "open" || second.base !== next.baseSha) return false;
    const a = await delta(old);
    return !!a && a === (await delta(next));
  }
  return { read, setState, equivalent };
}
