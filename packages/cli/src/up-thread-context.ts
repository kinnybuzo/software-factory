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
    .replace(/\p{Cc}/gu, (c) => (c === "\n" || c === "\t" ? c : " "))
    .trim();
// Keep inline and fenced code copyable. Slack decodes its three control
// entities even in code. GitHub preserves literal entities in code.
export function threadText(kind: Target["kind"], message: string) {
  const slack = kind === "slack";
  const prose = (s: string) => {
    const safe = s.replace(/@/g, "@\u200b");
    return slack
      ? safe.replace(/\*\*([^*\n]+)\*\*/g, "*$1*")
      : safe.replace(/<(?=[a-zA-Z/!?])/g, "&lt;");
  };
  let fence: string | undefined;
  const text = clean(message)
    .split("\n")
    .map((line) => {
      const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        if (mark?.[1]?.startsWith(fence) && !mark[2]?.trim()) fence = undefined;
        return line;
      }
      // A backtick fence cannot have a backtick in its info string.
      if (mark?.[1] && (mark[1][0] === "`" ? !mark[2]?.includes("`") : !slack)) {
        fence = mark[1];
        return line;
      }
      let start = 0,
        out = "";
      for (const match of line.matchAll(/(?<![\\`])(`+)(?!`).*?(?<!`)\1(?!`)/g)) {
        out += prose(line.slice(start, match.index)) + match[0];
        start = match.index + match[0].length;
      }
      return out + prose(line.slice(start));
    })
    .join("\n");
  return slack
    ? text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    : text;
}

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
export class HistoryUnavailable extends Error {}
export function threadContext(o: {
  github: GitHubClient;
  login: string;
  slack?: { bot: string; web: SlackWebApi };
  uploads?: Pick<ThreadFiles, "bind" | "inherit">;
  githubUploads?: boolean;
}) {
  async function gh(path: string) {
    const result = await o.github.request(`repos/${path}`, (v) => v);
    if (!result.ok) {
      const status = result.error.status;
      if (status === 403 || status === 404 || status === 410 || status === 422)
        throw new HistoryUnavailable("GitHub history is inaccessible");
      throw Error("GitHub history lookup failed");
    }
    return result.value;
  }
  // GitHub lists comments oldest first. Never repeat an ambiguous send after
  // looking at only the first page. Refuse incomplete or excessive histories.
  async function* comments(path: string) {
    for (let page = 1; page <= 10; page++) {
      const batch = await gh(`${path}?per_page=100&page=${page}`);
      if (!Array.isArray(batch) || batch.length > 100 || !batch.every(human))
        throw new HistoryUnavailable("Incomplete GitHub comment history");
      yield* batch;
      if (batch.length < 100) return;
    }
    throw new HistoryUnavailable("GitHub comment history exceeds the reconciliation limit");
  }
  function currentUploads(
    t: Target,
    event: Pick<IntakeObservation, "fields" | "deliveryId" | "body">,
  ): Upload[] {
    if (!o.uploads) return [];
    if (t.kind === "slack") {
      const ids = event.fields.files;
      return Array.isArray(ids)
        ? ids.flatMap((id) =>
            typeof id === "string" ? [{ slack: id, origin: "current message" as const }] : [],
          )
        : [];
    }
    if (o.githubUploads === false) return [];
    const id = Number(event.deliveryId.split(":").at(-1));
    if (!Number.isSafeInteger(id)) return [];
    const kind = t.line ? "pulls" : "issues";
    const cmd = (event as GitHubCommentObservation).command;
    return githubUploads(
      `${t.repo}/${kind}/comments/${id}`,
      // For a bare command event.body falls back to the issue description.
      // Its uploads belong to the issue and are admitted by history() only.
      cmd?.kind === "run"
        ? (cmd.instructions ?? "")
        : cmd?.kind === "reply"
          ? cmd.text
          : (event.body ?? ""),
    );
  }
  async function history(
    t: Target,
    event: Pick<IntakeObservation, "fields" | "deliveryId">,
    uploads: Upload[],
  ) {
    if (t.kind === "slack") {
      if (event.fields.ts === t.root) return "";
      const res = await o.slack?.web.thread?.(t.channel, t.root);
      if (!res?.ok) {
        if (
          res &&
          ["network", "ratelimited", "internal_error", "service_unavailable"].includes(res.error)
        )
          throw Error("Slack history lookup failed");
        throw new HistoryUnavailable("Slack history is inaccessible or incomplete");
      }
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
    if (!human(issue) || issue.number !== t.subject)
      throw new HistoryUnavailable("GitHub subject mismatch");
    const current = Number(event.deliveryId.split(":").at(-1));
    const earlier = comments(`${t.line ? `${t.repo}/pulls/${t.subject}` : path}/comments`);
    const prior: Upload[][] = [];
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
      if (o.uploads && o.githubUploads !== false && c.user.type !== "Bot")
        prior.push(
          githubUploads(
            `${t.repo}/${t.line ? "pulls" : "issues"}/comments/${c.id}`,
            string(c.body),
            "earlier reply",
          ),
        );
      lines.push(`${string(c.user.login)}: ${string(c.body).replace(/<!--.*?-->/gs, "")}`);
    }
    if (o.uploads && o.githubUploads !== false)
      uploads.push(
        ...prior.reverse().flat(),
        ...githubUploads(path, string(issue.body), "issue or PR description"),
      );
    return boundedContext(lines, evidence);
  }
  return { currentUploads, history, comments };
}
