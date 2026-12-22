/**
 * Intake sources that start agent work (Milestone 1b): issues and schedules.
 *
 * Source types, as `examples/factory.yaml` and the v1beta1 schemas name them:
 * - `github.issue_labeled`, `filter: { label | labels, repos? }`: an open issue carrying any
 *   listed label (case does not matter, as on GitHub).
 * - `github.issue_assigned`, `filter: { assignee?, repos? }`: an open issue assigned to the
 *   assignee, by default the factory's bot login.
 * - `github.issue`, `filter: { label | labels, assignee?, repos? }`: either.
 * - `schedule.cron`, `filter: { cron, title?, body?, repo?, params? }`: a work item at each due
 *   time (five-field cron, UTC).
 *
 * `filter.repos` (or `repo`) lists the repositories to watch; without it, the intake's default
 * repositories. Other source types (`github.pull_request`, …) are not handled here and are
 * skipped. A source with an unknown filter field is a configuration error: fail closed rather
 * than match on a rule this version can't read. A `when` expression or a `{{ }}` dedupe-key
 * template needs a CEL evaluator (`WorkIntakeOptions.cel`); without one it is an error too.
 *
 * Admission is per source, over the `intake.admission` defaults, field by field.
 */
import { createHash } from "node:crypto";
import type { Admission } from "@agentrail/contracts";
import { type Cron, parseCron } from "./cron.ts";
import { repository } from "./github.ts";

export const ISSUE_TYPES = ["github.issue", "github.issue_labeled", "github.issue_assigned"];
export const CRON_TYPE = "schedule.cron";

/** One configured source, as factory.yaml (or a workflow's `intake`, with its name) gives it. */
export type WorkSourceConfig = {
  conversations?: boolean;
  id?: string;
  type: string;
  filter?: Record<string, unknown>;
  when?: string;
  admission?: Admission;
  /** The workflow to run, as a `WorkflowRef` (`name` or `name@version`). */
  workflow: string;
};

export type Role = "read" | "triage" | "write" | "maintain" | "admin";
const ROLES = ["none", "read", "triage", "write", "maintain", "admin"];
/** none 0, read 1, triage 2, write 3, maintain 4, admin 5; `undefined` for anything else. */
export function roleRank(role: unknown): number | undefined {
  const rank = typeof role === "string" ? ROLES.indexOf(role) : -1;
  return rank < 0 ? undefined : rank;
}

export type ResolvedAdmission = {
  /** The lowest rank among `requester_roles`: holding that role or a higher one admits. */
  minRank: number;
  roles: readonly Role[];
  ignoreBots: boolean;
  dedupeKey?: string;
  onRejected: "notify_requester" | "record_only";
};

type Common = {
  /** The configured id, when there is one. Recorded as `sourceId`. */
  id?: string;
  /** Stable across restarts and reordering: the id, or a hash of the source. */
  key: string;
  type: string;
  workflow: string;
  /** `workflow` without `@version`: the `Name` recorded on `intake.event_received`. */
  workflowName: string;
  when?: string;
  admission: ResolvedAdmission;
};
export type IssueSource = Common & {
  kind: "issue";
  repos: readonly string[];
  labels: readonly string[];
  assignee?: string;
};
export type CronSource = Common & {
  kind: "cron";
  cron: Cron;
  title: string;
  body?: string;
  repo?: string;
  params?: Record<string, unknown>;
};
export type WorkSources = { issues: IssueSource[]; cron: CronSource[] };

export type CompileInput = {
  sources: readonly WorkSourceConfig[];
  admission?: Admission;
  /** Repositories for issue sources without `filter.repos`. */
  repos?: readonly string[];
  /** The factory's bot login, the default assignee. */
  botLogin?: string;
  /** Whether a CEL evaluator is available for `when` and `{{ }}` templates. */
  cel: boolean;
};

const ISSUE_KEYS = new Set(["label", "labels", "assignee", "repo", "repos"]);
const CRON_KEYS = new Set(["cron", "title", "body", "repo", "params"]);
const WORKFLOW = /^([a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?)(?:@[1-9][0-9]*)?$/;
const IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;

function strings(value: unknown): string[] | undefined {
  if (typeof value === "string" && value) return [value];
  return Array.isArray(value) && value.every((v) => typeof v === "string" && v)
    ? (value as string[])
    : undefined;
}

function resolveAdmission(own?: Admission, defaults?: Admission): ResolvedAdmission {
  const roles = (own?.requester_roles ?? defaults?.requester_roles ?? ["write"]) as Role[];
  const dedupeKey = own?.dedupe_key ?? defaults?.dedupe_key;
  return {
    roles,
    minRank: Math.min(...roles.map((r) => roleRank(r) || Number.POSITIVE_INFINITY)),
    ignoreBots: own?.ignore_bots ?? defaults?.ignore_bots ?? true,
    onRejected: own?.on_rejected ?? defaults?.on_rejected ?? "record_only",
    ...(dedupeKey === undefined ? {} : { dedupeKey }),
  };
}

/** Compiles the issue and schedule sources. Errors name each bad source; nothing is dropped. */
export function compileWorkSources(
  input: CompileInput,
): { ok: true; value: WorkSources } | { ok: false; error: string[] } {
  const errors: string[] = [];
  const out: WorkSources = { issues: [], cron: [] };
  const seen = new Set<string>();
  for (const [index, source] of input.sources.entries()) {
    const isIssue = ISSUE_TYPES.includes(source.type);
    if (!isIssue && source.type !== CRON_TYPE) continue;
    const name = source.id ? `source ${source.id}` : `source #${index + 1} (${source.type})`;
    const fail = (why: string) => errors.push(`${name}: ${why}`);
    if (source.id !== undefined && !IDENTIFIER.test(source.id)) {
      fail("id must be a snake_case identifier");
      continue;
    }
    const workflowName = WORKFLOW.exec(source.workflow ?? "")?.[1];
    if (!workflowName) {
      fail("needs a workflow (name or name@version)");
      continue;
    }
    const filter = (source.filter ?? {}) as Record<string, unknown>;
    const allowed = isIssue ? ISSUE_KEYS : CRON_KEYS;
    const unknown = Object.keys(filter).filter((k) => !allowed.has(k));
    if (unknown.length) {
      fail(`unknown filter fields (${unknown.join(", ")})`);
      continue;
    }
    const admission = resolveAdmission(source.admission, input.admission);
    if (!input.cel && source.when !== undefined) {
      fail("has a `when` expression, and no CEL evaluator is configured");
      continue;
    }
    if (!input.cel && admission.dedupeKey?.includes("{{")) {
      fail("has a dedupe_key template, and no CEL evaluator is configured");
      continue;
    }
    if (!Number.isFinite(admission.minRank)) {
      fail("requester_roles has an unknown role");
      continue;
    }
    const key =
      source.id ??
      `s_${createHash("sha256")
        .update(JSON.stringify([source.type, filter, source.workflow, source.when ?? null]))
        .digest("hex")
        .slice(0, 16)}`;
    if (seen.has(key)) {
      fail(source.id ? "duplicate id" : "duplicate source");
      continue;
    }
    seen.add(key);
    const common: Common = {
      key,
      type: source.type,
      workflow: source.workflow,
      workflowName,
      admission,
      ...(source.id ? { id: source.id } : {}),
      ...(source.when === undefined ? {} : { when: source.when }),
    };
    try {
      if (isIssue) {
        const labels = filter.label ?? filter.labels;
        if (filter.label !== undefined && filter.labels !== undefined)
          throw Error("set label or labels, not both");
        const labelList = labels === undefined ? [] : strings(labels);
        if (!labelList) throw Error("label(s) must be strings");
        if (
          filter.assignee !== undefined &&
          (typeof filter.assignee !== "string" || !filter.assignee)
        )
          throw Error("assignee must be a login");
        const assignee =
          (filter.assignee as string | undefined) ??
          (source.type === "github.issue_labeled" ? undefined : input.botLogin);
        if (source.type === "github.issue_labeled" && labelList.length === 0)
          throw Error("needs filter.label or filter.labels");
        if (source.type === "github.issue_labeled" && filter.assignee !== undefined)
          throw Error("github.issue_labeled does not take an assignee; use github.issue");
        if (source.type === "github.issue_assigned" && labelList.length > 0)
          throw Error("github.issue_assigned does not take labels; use github.issue");
        if (source.type === "github.issue_assigned" && !assignee)
          throw Error("needs filter.assignee or the factory's bot login");
        if (source.type === "github.issue" && labelList.length === 0 && !assignee)
          throw Error("needs filter.labels or an assignee");
        const listed = filter.repos ?? filter.repo;
        const repoList = listed === undefined ? [...(input.repos ?? [])] : strings(listed);
        if (!repoList) throw Error("repos must be owner/name strings");
        if (repoList.length === 0) throw Error("needs filter.repos (owner/name)");
        out.issues.push({
          ...common,
          kind: "issue",
          repos: [...new Set(repoList.map(repository))],
          labels: labelList,
          ...(assignee ? { assignee } : {}),
        });
      } else {
        const cron = parseCron(filter.cron as string);
        if (!cron.ok) throw Error(cron.error);
        if (filter.title !== undefined && (typeof filter.title !== "string" || !filter.title))
          throw Error("title must be a string");
        if (filter.body !== undefined && typeof filter.body !== "string")
          throw Error("body must be a string");
        if (
          filter.params !== undefined &&
          (typeof filter.params !== "object" ||
            filter.params === null ||
            Array.isArray(filter.params))
        )
          throw Error("params must be a map");
        out.cron.push({
          ...common,
          kind: "cron",
          cron: cron.value,
          title: (filter.title as string | undefined) ?? `Scheduled run of ${workflowName}`,
          ...(filter.body === undefined ? {} : { body: filter.body as string }),
          ...(filter.repo === undefined ? {} : { repo: repository(filter.repo) }),
          ...(filter.params === undefined
            ? {}
            : { params: filter.params as Record<string, unknown> }),
        });
      }
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }
  return errors.length ? { ok: false, error: errors } : { ok: true, value: out };
}
