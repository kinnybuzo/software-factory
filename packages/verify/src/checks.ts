/**
 * The "Factory gates" check run that carries a pass's evidence card.
 *
 * Each check run's `external_id` is the pass id, which starts with the run id (contract.ts: two
 * PRs that share a head commit each publish a check run there, and `external_id` names the run).
 * That lets a later verification find the check run a pass opened and finish it, instead of
 * leaving it in progress when the forge failed once (VER-01, GHR-04): publishing is idempotent
 * and resumable.
 *
 * The summary and annotations are `renderEvidenceCard`'s. The conclusion is `conclusionOf`'s,
 * from the pass outcome and each gate's enforcement (CARD-02).
 */
import type { EvidenceCard } from "@agentrail/contracts";
import { type GitHubClient, renderEvidenceCard } from "@agentrail/github";
import type { CheckConclusion } from "./card.ts";

export const CHECK_NAME = "Factory gates";

export type CheckRef = {
  id: number;
  status: string;
  externalId: string | undefined;
  /** The conclusion a completed check run shows; undefined while it is not completed. */
  conclusion: string | undefined;
};

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function checkRef(value: unknown): CheckRef {
  if (!isRecord(value) || typeof value.id !== "number" || typeof value.status !== "string")
    throw new Error("not a check run");
  return {
    id: value.id,
    status: value.status,
    externalId: typeof value.external_id === "string" ? value.external_id : undefined,
    conclusion: typeof value.conclusion === "string" ? value.conclusion : undefined,
  };
}

/** This name's check runs on a commit, oldest first. */
export async function listChecks(
  github: GitHubClient,
  slug: string,
  headSha: string,
  signal: AbortSignal,
): Promise<Result<CheckRef[]>> {
  const name = encodeURIComponent(CHECK_NAME);
  const listed = await github.pages(
    `repos/${slug}/commits/${headSha}/check-runs?check_name=${name}&filter=all&per_page=100`,
    (data) => {
      if (!isRecord(data) || !Array.isArray(data.check_runs)) throw new Error("not a list");
      return data.check_runs
        .filter((c) => isRecord(c) && c.name === CHECK_NAME && c.head_sha === headSha)
        .map(checkRef);
    },
    { signal },
  );
  if (!listed.ok) return { ok: false, error: listed.error.message };
  return { ok: true, value: listed.value.sort((a, b) => a.id - b.id) };
}

export async function createCheck(
  github: GitHubClient,
  slug: string,
  input: { headSha: string; externalId: string; detailsUrl?: string },
  signal: AbortSignal,
): Promise<Result<number>> {
  const created = await github.request(`repos/${slug}/check-runs`, (v) => checkRef(v).id, {
    method: "POST",
    signal,
    body: {
      name: CHECK_NAME,
      head_sha: input.headSha,
      status: "in_progress",
      external_id: input.externalId,
      ...(input.detailsUrl ? { details_url: input.detailsUrl } : {}),
    },
  });
  return created.ok ? created : { ok: false, error: created.error.message };
}

/**
 * Completes a check run with the card. GitHub appends annotations, so this first reads how many
 * the check run already has and sends only the rest: calling it again after a lost response
 * neither duplicates nor drops any.
 */
export async function completeCheck(
  github: GitHubClient,
  slug: string,
  id: number,
  card: EvidenceCard,
  conclusion: CheckConclusion,
  signal: AbortSignal,
): Promise<Result<number>> {
  const { annotations, summary, title: headline } = renderEvidenceCard(card);
  const title = card.readiness ? headline : `${CHECK_NAME} — ${conclusion}`;
  const path = `repos/${slug}/check-runs/${id}`;
  const existing = await github.request(
    path,
    (value) => {
      if (!isRecord(value)) throw new Error("not a check run");
      const output = isRecord(value.output) ? value.output : {};
      const count = output.annotations_count;
      return {
        name: value.name,
        head: value.head_sha,
        offset: typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : 0,
      };
    },
    { signal },
  );
  if (!existing.ok) return { ok: false, error: existing.error.message };
  const commit = card.approving.find((a) => a.type === "git/pull_request")?.git?.commit;
  if (existing.value.name !== CHECK_NAME || (commit && existing.value.head !== commit))
    return { ok: false, error: "the evidence card does not match this check run" };
  if (existing.value.offset > annotations.length)
    return { ok: false, error: "the check run has more annotations than the evidence card" };
  for (let i = existing.value.offset; ; i += 50) {
    const last = i + 50 >= annotations.length;
    const patched = await github.request(path, () => id, {
      method: "PATCH",
      signal,
      body: {
        ...(last ? { status: "completed", conclusion } : {}),
        output: { title, summary, annotations: annotations.slice(i, i + 50) },
      },
    });
    if (!patched.ok) return { ok: false, error: patched.error.message };
    if (last) return { ok: true, value: id };
  }
}

/** Ends a check run whose pass stopped. */
export async function cancelCheck(
  github: GitHubClient,
  slug: string,
  id: number,
  why: string,
  signal: AbortSignal,
): Promise<void> {
  await github.request(`repos/${slug}/check-runs/${id}`, () => undefined, {
    method: "PATCH",
    signal,
    body: {
      status: "completed",
      conclusion: "cancelled",
      output: { title: `${CHECK_NAME} — cancelled`, summary: why.slice(0, 1000) || "Stopped." },
    },
  });
}
