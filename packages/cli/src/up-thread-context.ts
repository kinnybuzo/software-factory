import { type GitHubClient, redact } from "@agentrail/github";
import type { GitHubCommentObservation, IntakeObservation } from "@agentrail/intake";
import type { SlackWebApi } from "@agentrail/slack";
import { githubUploads, type Upload } from "./up-attachment-sources.ts";
import type { ThreadFiles } from "./up-thread-files.ts";
export type Target =
  | { kind: "slack"; team: string; channel: string; root: string }
  | { kind: "github"; repo: string; subject: number; line?: number };
export const clean = (s: string) =>
  redact(s)
    .replace(/\b(?:xox[baprs]|xapp)-[\w-]+/gi, "[redacted]")
    .replace(/\p{Cc}/gu, (c) => (c === "\n" ? c : " "))
    .trim();
export const human = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const asRows = (v: unknown) =>
  Array.isArray(v) ? (v.filter(human) as Record<string, unknown>[]) : [];
export const string = (x: unknown) => (typeof x === "string" ? x : "");
// Reserve space for the diff while retaining the thread root and recent replies.
const PATCH_BUDGET = 6000;
export function excerpt(text: string, budget: number) {
  if (text.length <= budget) return text;
  const marker = "\n[excerpt omitted]\n";
  const half = Math.floor((budget - marker.length) / 2);
  return text.slice(0, half) + marker + text.slice(-half);
}
export function boundedContext(rows: string[], evidence = "") {
  const [root, ...turns] = rows.map((s) => excerpt(clean(s), 1800)).filter(Boolean);
  const patch = excerpt(clean(evidence), PATCH_BUDGET);
  const rest = turns.join("\n");
  const limit = 9000 - patch.length;
  const recent = rest.length <= limit ? rest : `[older replies omitted]\n${rest.slice(24 - limit)}`;
  return [root, patch, recent].filter(Boolean).join("\n");
}

export function patchContext(changes: Record<string, unknown>[]) {
  const files = changes.slice(0, 15);
  if (!files.length) return "";
  const header = "PR patch excerpts (at most 15 files, may be partial):";
  const perFile = Math.floor((PATCH_BUDGET - header.length) / files.length) - 1;
  const excerpts = files.map((file) => {
    const name = string(file.filename).slice(0, 250);
    const patch = clean(string(file.patch));
    const room = perFile - name.length - 1;
    return `${name}\n${excerpt(patch, room)}`;
  });
  return [header, ...excerpts].join("\n");
}

// The address comes from authenticated intake. Use full pagination for both
// history and reconciliation so a partial read cannot duplicate a send.
export function threadContext(o: {
  github: GitHubClient;
  login: string;
  slack?: { bot: string; web: SlackWebApi };
  uploads?: ThreadFiles;
}) {
  async function gh(path: string) {
    const result = await o.github.request(`repos/${path}`, (v) => v);
    if (!result.ok) throw Error(`GitHub conversation lookup failed (${result.error.status})`);
    return result.value;
  }
  // GitHub lists comments oldest first. Never repeat an ambiguous send after
  // looking at only the first page. Refuse incomplete or excessive histories.
  async function* comments(path: string) {
    for (let page = 1; page <= 10; page++) {
      const batch = await gh(`${path}?per_page=100&page=${page}`);
      if (!Array.isArray(batch) || batch.length > 100 || !batch.every(human))
        throw Error("Incomplete GitHub comment history");
      yield* batch;
      if (batch.length < 100) return;
    }
    throw Error("GitHub comment history exceeds the reconciliation limit");
  }
  function currentUploads(t: Target, event: IntakeObservation): Upload[] {
    if (!o.uploads) return [];
    if (t.kind === "slack") {
      const ids = event.fields.files;
      return Array.isArray(ids)
        ? ids.flatMap((id) =>
            typeof id === "string" ? [{ slack: id, origin: "current message" as const }] : [],
          )
        : [];
    }
    const id = Number(event.deliveryId.split(":").at(-1));
    if (!Number.isSafeInteger(id)) return [];
    const kind = t.line ? "pulls" : "issues";
    const cmd = (event as GitHubCommentObservation).command;
    return githubUploads(
      `${t.repo}/${kind}/comments/${id}`,
      cmd.kind === "reply" ? cmd.text : (event.body ?? ""),
    );
  }
  async function history(t: Target, event: IntakeObservation, uploads: Upload[]) {
    if (t.kind === "slack") {
      if (event.fields.ts === t.root) return "";
      const res = await o.slack?.web.thread?.(t.channel, t.root);
      if (!res?.ok) throw Error("Slack thread lookup unavailable");
      if (o.uploads) {
        for (const m of res.value.slice().reverse()) {
          if (m.ts < String(event.fields.ts) && !m.bot)
            for (const slack of m.files ?? [])
              uploads.push({ slack, origin: m.ts === t.root ? "thread root" : "earlier reply" });
        }
      }
      return boundedContext(
        res.value
          .filter((m) => m.ts < String(event.fields.ts) && (!m.bot || m.user === o.slack?.bot))
          .map((m) => `${m.bot ? "Assistant" : m.user}: ${m.text}`),
      );
    }
    const path = `${t.repo}/issues/${t.subject}`;
    const issue = await gh(path);
    if (!human(issue) || issue.number !== t.subject) throw Error("GitHub subject mismatch");
    const current = Number(event.deliveryId.split(":").at(-1));
    const earlier = comments(`${t.line ? `${t.repo}/pulls/${t.subject}` : path}/comments`);
    if (o.uploads)
      uploads.push(...githubUploads(path, string(issue.body), "issue or PR description"));
    const lines = [`${string(issue.title)}\n${string(issue.body)}`];
    // The sandbox checkout is the base branch. Give discussion turns the actual proposed diff.
    let evidence = "";
    if (issue.pull_request && !t.line && event.fields.command === "reply") {
      const changes = asRows(await gh(`${t.repo}/pulls/${t.subject}/files?per_page=15`));
      evidence = patchContext(changes);
    }
    if (t.line)
      evidence = `Review location: ${string(event.fields.line)}\n${string(event.fields.hunk)}`;
    for await (const c of earlier) {
      if (!Number.isSafeInteger(c.id) || Number(c.id) >= current || !human(c.user)) continue;
      if (t.line && (c.in_reply_to_id ?? c.id) !== t.line) continue;
      if (c.user.type === "Bot" && c.user.login !== o.login) continue;
      if (o.uploads && c.user.type !== "Bot")
        uploads.push(
          ...githubUploads(
            `${t.repo}/${t.line ? "pulls" : "issues"}/comments/${c.id}`,
            string(c.body),
            "earlier reply",
          ),
        );
      lines.push(`${string(c.user.login)}: ${string(c.body).replace(/<!--.*?-->/gs, "")}`);
    }
    return boundedContext(lines, evidence);
  }
  return { currentUploads, history, comments };
}
