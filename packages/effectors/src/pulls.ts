import {
  applied,
  array,
  asEffect,
  boolean,
  type Context,
  type EffectFailure,
  fail,
  graphql,
  link,
  number,
  object,
  type PullResult,
  positiveInt,
  string,
  transportError,
  webUrl,
} from "./github.ts";

export const branch = (ref: string) => ref.replace(/^refs\/heads\//, "");
const pullFields = "number url headRefOid";

function restPull(pull: Record<string, unknown>): PullResult {
  return {
    number: number(pull.number),
    url: link(pull.html_url),
    headSha: string(object(pull.head).sha),
  };
}

export function graphPull(pull: Record<string, unknown>): PullResult {
  return { number: number(pull.number), url: link(pull.url), headSha: string(pull.headRefOid) };
}

/**
 * Pull requests from `ref` into `base`. `any`: the one carrying this effect's marker, else an open
 * one, else any. `own` (opening one, ADR-0018): the one carrying this effect's marker in any
 * state, closed included, else an open one; never a closed pull request another effect opened.
 */
async function findByHead(context: Context, ref: string, base: string, mode: "any" | "own") {
  const query = new URLSearchParams({ state: "all", head: `${context.owner}:${ref}` });
  query.set("per_page", "100");
  const result = await context.options.client.pages(
    `${context.path}/pulls?${query}`,
    (value) => array(value).map(object),
    { signal: context.signal },
  );
  if (!result.ok) return transportError(result.error);
  const matches = result.value.filter((pull) => {
    if (object(pull.base).ref !== base) return false;
    const head = object(pull.head);
    if (head.ref !== ref) return false;
    if (head.repo != null)
      return string(object(head.repo).full_name).toLowerCase() === context.slug.toLowerCase();
    const [owner, labelRef] = typeof head.label === "string" ? head.label.split(":") : [];
    return owner?.toLowerCase() === context.owner.toLowerCase() && labelRef === ref;
  });
  const pull =
    matches.find((pull) => hasMarker(pull, context, "end")) ??
    matches.find((pull) => pull.state === "open") ??
    (mode === "any" ? matches[0] : undefined);
  return { ok: true as const, value: pull && restPull(pull) };
}

function sourceNumber(context: Context, kind: "issue" | "pull_request") {
  const { repo, source } = context.request.workItem;
  if (
    (repo && repo.toLowerCase() !== context.slug.toLowerCase()) ||
    !new RegExp(`^github\\.${kind}(?:[._]|$)`).test(source.type)
  )
    return undefined;
  const id = source.externalId?.match(/^#?([1-9]\d*)$/)?.[1];
  const url = source.url ? webUrl(source.url) : undefined;
  const [, owner, name, resource, fromUrl] = url?.pathname.split("/") ?? [];
  const sameRepo = `${owner}/${name}`.toLowerCase() === context.slug.toLowerCase();
  const value = Number(
    id ?? (sameRepo && resource === (kind === "issue" ? "issues" : "pull") ? fromUrl : undefined),
  );
  return positiveInt(value) ? value : undefined;
}

function hasMarker(
  item: Record<string, unknown>,
  { options, marker }: Context,
  position: "start" | "end",
) {
  if (typeof item.body !== "string") return false;
  const body = item.body.trimEnd();
  const marked =
    position === "start" ? body.startsWith(`${marker}\n\n`) : body.endsWith(`\n\n${marker}`);
  return (
    (marked || body === marker) && item.user != null && object(item.user).login === options.botLogin
  );
}

function escapeMarkers(text: string) {
  return text.replaceAll("<!-- factory:effect ", "&lt;!-- factory:effect ");
}

export async function openPull(context: Context) {
  const { request, options, path, signal, marker } = context;
  const git = request.change?.git;
  if (!git) return fail("change_required", "Opening a pull request requires a git change");
  const head = branch(git.ref);
  const base = branch(git.baseRef);
  const runUrl = webUrl(options.runBaseUrl);
  const headline = request.params.readinessHeadline;
  if (!head || !base) return fail("invalid_change", "The change requires head and base refs");
  if (!runUrl || runUrl.search || runUrl.hash)
    return fail("invalid_run_url", "Configure a valid Factory web app URL");
  if (headline !== undefined && typeof headline !== "string")
    return fail("invalid_params", "The readiness headline must be text");

  // A lost reply may have opened it already, and a person may have closed it since: look for it in
  // any state before opening one (ADR-0018).
  const earlier = await findByHead(context, head, base, "own");
  if (!earlier.ok) return earlier;
  if (earlier.value) return applied(earlier.value);

  const issue = sourceNumber(context, "issue");
  const runLink = `${runUrl.href.replace(/\/+$/, "")}/runs/${encodeURIComponent(request.runId)}`;
  const summary = headline
    ?.trim()
    .replace(/[\r\n]+/g, " ")
    .replace(/^[`~]{3,}/, "\\$&");
  const body = [summary, `[Factory run](<${runLink}>)`, issue && `Closes #${issue}`, marker]
    .filter(Boolean)
    .join("\n\n");

  const created = await options.client.request(
    `${path}/pulls`,
    (value) => restPull(object(value)),
    {
      method: "POST",
      body: {
        title: Array.from(request.workItem.title).slice(0, 256).join(""),
        body,
        base,
        head,
        draft: true,
      },
      signal,
    },
  );
  if (!created.ok && created.error.status === 422) {
    // GitHub may have accepted a concurrent create between the lookup and this POST.
    const recovered = await findByHead(context, head, base, "own");
    if (!recovered.ok) return recovered;
    if (recovered.value) return applied(recovered.value);
  }
  return asEffect(created);
}

export async function comment(context: Context) {
  const {
    request,
    options: { client },
    path,
    signal,
  } = context;
  const update = request.params.mode === "update_in_place";
  const revision = request.params.revision;
  if (update && (!positiveInt(revision) || !/^r_[A-Za-z0-9]+$/.test(request.runId)))
    return fail("invalid_params", "Updating a status comment requires a run and positive revision");
  const marker = update ? `<!-- factory:status ${request.runId} -->` : context.marker;
  const target =
    request.params.number ??
    sourceNumber(context, "issue") ??
    sourceNumber(context, "pull_request");
  const text = request.params.body;
  if (!positiveInt(target) || typeof text !== "string" || !text.trim())
    return fail("invalid_params", "A comment requires an issue or PR number and a body");
  const root = request.params.reviewCommentId;
  if (root !== undefined && (update || !positiveInt(root)))
    return fail("invalid_params", "A review reply requires a positive root comment id");
  const endpoint = `${path}/${root ? "pulls" : "issues"}/${target}/comments`;
  const prior = await client.pages(
    `${endpoint}?per_page=100`,
    (value) => array(value).map(object),
    { signal },
  );
  if (!prior.ok) return transportError(prior.error);
  const decode = (value: unknown) => {
    const comment = object(value);
    return { id: number(comment.id), number: target, url: link(comment.html_url) };
  };
  const existing = prior.value.find(
    (item) =>
      (!root || item.in_reply_to_id === root) && hasMarker(item, { ...context, marker }, "start"),
  );
  const body = [
    marker,
    ...(update ? [`<!-- factory:revision ${revision} -->`] : []),
    escapeMarkers(text),
  ].join("\n\n");
  if (existing) {
    if (!update) return applied(decode(existing));
    const previous = Number(
      String(existing.body)
        .split("\n\n")[1]
        ?.match(/^<!-- factory:revision (\d+) -->$/)?.[1] ?? 0,
    );
    if (previous >= Number(revision)) return applied(decode(existing));
    return asEffect(
      await client.request(`${path}/issues/comments/${number(existing.id)}`, decode, {
        method: "PATCH",
        body: { body },
        signal,
      }),
    );
  }
  return asEffect(
    await client.request(root ? `${endpoint}/${root}/replies` : endpoint, decode, {
      method: "POST",
      body: { body },
      signal,
    }),
  );
}

async function resolvePullNumber(context: Context): Promise<number | EffectFailure> {
  const { change, params } = context.request;
  if (params.number !== undefined)
    return positiveInt(params.number)
      ? params.number
      : fail("invalid_params", "The pull request number must be a positive integer");
  if (change) {
    const found = await findByHead(
      context,
      branch(change.git.ref),
      branch(change.git.baseRef),
      "any",
    );
    if (!found.ok) return found;
    if (found.value) return found.value.number;
  }
  return (
    sourceNumber(context, "pull_request") ??
    fail("pull_request_not_found", "Supply a pull request number or a change with a pull request")
  );
}

export async function readPull<T>(
  context: Context,
  fields: string,
  decode: (pull: Record<string, unknown>) => T,
  number?: number,
  after?: string,
) {
  const target = number ?? (await resolvePullNumber(context));
  if (typeof target !== "number") return target;
  const response = await graphql(
    context,
    `query EffectPullRequest($owner: String!, $name: String!, $number: Int!${after === undefined ? "" : ", $after: String"}) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) { ${pullFields} id ${fields} }
      }
    }`,
    {
      owner: context.owner,
      name: context.repo,
      number: target,
      ...(after === undefined ? {} : { after }),
    },
    (data) => {
      const pull = data.repository == null ? null : object(data.repository).pullRequest;
      if (pull == null) return null;
      const record = object(pull);
      if (record.number !== target) throw Error();
      return decode(record);
    },
  );
  if (!response.ok) return response;
  return response.value === null
    ? fail("pull_request_not_found", "GitHub did not return the pull request")
    : { ok: true as const, value: response.value };
}

export function mutationInput(context: Context, pullRequestId: string) {
  return { pullRequestId, clientMutationId: context.request.idempotencyKey };
}

export async function markReady(context: Context) {
  const prior = await readPull(context, "isDraft", (item) => ({
    id: string(item.id),
    draft: boolean(item.isDraft),
    pull: graphPull(item),
  }));
  if (!prior.ok) return prior;
  if (!prior.value.draft) return applied(prior.value.pull);

  const result = await markReadyPull(context, prior.value.id, prior.value.pull.number);
  return result.ok ? applied(result.value) : result;
}

export function markReadyPull(context: Context, id: string, target: number) {
  return graphql(
    context,
    `mutation EffectMarkReady($input: MarkPullRequestReadyForReviewInput!) {
      markPullRequestReadyForReview(input: $input) { pullRequest { ${pullFields} isDraft } }
    }`,
    { input: mutationInput(context, id) },
    (data) => {
      const pull = object(object(data.markPullRequestReadyForReview).pullRequest);
      if (pull.isDraft !== false || pull.number !== target) throw Error();
      return graphPull(pull);
    },
  );
}

async function findRevert(context: Context, mergedAt: number) {
  const perPage = 100;
  for (let page = 1; ; page++) {
    // A revert can only have been opened after the original PR merged. Read newest first
    // so recovery stops at the marker or that date, even if the revert has been closed.
    const result = await context.options.client.request(
      `${context.path}/pulls?state=all&sort=created&direction=desc&per_page=${perPage}&page=${page}`,
      (value) =>
        array(value).map((item) => {
          const pull = object(item);
          const createdAt = Date.parse(string(pull.created_at));
          if (!Number.isFinite(createdAt)) throw Error();
          return { pull, createdAt };
        }),
      { signal: context.signal },
    );
    if (!result.ok) return transportError(result.error);
    for (const { pull, createdAt } of result.value) {
      if (createdAt < mergedAt) return { ok: true as const, value: undefined };
      if (hasMarker(pull, context, "end")) return { ok: true as const, value: restPull(pull) };
    }
    if (result.value.length < perPage) return { ok: true as const, value: undefined };
  }
}

export async function revert(context: Context) {
  const { pullRequest, reason } = context.request.params;
  let target: number | undefined;
  if (pullRequest !== undefined) {
    const number =
      pullRequest !== null && typeof pullRequest === "object" && "number" in pullRequest
        ? pullRequest.number
        : undefined;
    if (!positiveInt(number))
      return fail("invalid_params", "The source pull request must have a positive integer number");
    target = number;
  }
  if (reason !== undefined && typeof reason !== "string")
    return fail("invalid_params", "The revert reason must be text");

  const original = await readPull(
    context,
    "mergedAt",
    (item) => ({
      number: number(item.number),
      id: string(item.id),
      mergedAt: item.mergedAt === null ? undefined : Date.parse(string(item.mergedAt)),
    }),
    target,
  );
  if (!original.ok) return original;
  if (original.value.mergedAt === undefined)
    return fail("not_merged", "Only a merged pull request can be reverted");
  if (!Number.isFinite(original.value.mergedAt))
    return fail("github_response", "GitHub returned an invalid pull request merge date");

  const recovered = await findRevert(context, original.value.mergedAt);
  if (!recovered.ok) return recovered;
  if (recovered.value) return applied(recovered.value);

  const explanation = reason?.trim();
  const body = [
    `Reverts #${original.value.number}.`,
    explanation && escapeMarkers(explanation),
    context.marker,
  ]
    .filter(Boolean)
    .join("\n\n");
  const result = await graphql(
    context,
    `mutation EffectRevert($input: RevertPullRequestInput!) {
      revertPullRequest(input: $input) { revertPullRequest { ${pullFields} isDraft } }
    }`,
    {
      input: {
        ...mutationInput(context, original.value.id),
        draft: true,
        body,
      },
    },
    (data) => {
      const pull = object(object(data.revertPullRequest).revertPullRequest);
      if (pull.isDraft !== true) throw Error();
      return graphPull(pull);
    },
  );
  return result.ok ? applied(result.value) : result;
}
