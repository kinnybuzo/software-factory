import type {
  DirectoryAuthentication,
  Principal,
  SlackIdentity,
  TailnetIdentity,
} from "@agentrail/contracts";
import type { Command, Domain } from "@agentrail/core";
import {
  type AuthenticatedDirectoryCommand,
  DirectoryCommandError,
  type DirectorySnapshot,
  decideDirectory,
  directoryDomain,
  directoryView,
} from "@agentrail/directory";
import { readLimited } from "@agentrail/server";
import {
  generateLinkCode,
  LINK_CODE_TTL_MS,
  linkCodeDigest,
  type SlackLinkLabels,
} from "@agentrail/slack";
import type { DirectoryView } from "@agentrail/workflow";
import { privateState } from "./up-people-state.ts";
import type { EnrollOidc, webOidc } from "./up-web-oidc.ts";

type LinkCommand = {
  kind: "link_slack";
  identity: SlackIdentity;
  authenticatedBy: TailnetIdentity;
};
type LinkCaller = { actor: Principal; proof: DirectoryAuthentication };
export type LinkWriter = (command: Command<LinkCommand>) => Promise<{ ok: boolean }>;

/** Install in the run engine in place of directoryDomain(). Only trusted local code
 * can submit link_slack after consuming a Slack code. The public directory command
 * parser never accepts it. Recheck the tailnet subject and occupancy inside handle. */
export function peopleDirectoryDomain(
  oidc?: Awaited<ReturnType<typeof webOidc>>,
): Domain<
  AuthenticatedDirectoryCommand | LinkCommand | EnrollOidc,
  { directory: DirectorySnapshot | null }
> {
  const base = directoryDomain();
  return {
    ...base,
    decide(command, state, now) {
      const { body, actor } = command;
      if (body.kind === "enroll_oidc") {
        if (
          !oidc ||
          !state.directory ||
          command.stream !== "directory" ||
          actor.kind !== "system" ||
          actor.component !== "sso"
        )
          throw new DirectoryCommandError("role_required");
        return oidc.enroll(state.directory, body.identity);
      }
      if (body.kind !== "link_slack") return base.decide({ ...command, body }, state, now);
      const snapshot = state.directory;
      if (
        !snapshot ||
        command.stream !== "directory" ||
        body.authenticatedBy.kind !== "tailnet" ||
        actor.kind !== "user" ||
        !directoryView(snapshot).canActAs(body.authenticatedBy, actor, "read") ||
        !snapshot.users.some((u) => u.id === actor.id && u.status === "active")
      )
        throw new DirectoryCommandError("role_required");
      const result = decideDirectory(snapshot, {
        kind: "bind_identity",
        id: actor.id,
        identity: body.identity,
      });
      if (!result.ok) throw new DirectoryCommandError(result.error);
      return [
        {
          type: "user.identity_bound",
          typeVersion: 1,
          payload: { id: actor.id, identity: body.identity, provedBy: "link" },
        },
      ];
    },
  };
}

type LinkState = {
  codes: {
    key: string;
    identity: SlackIdentity;
    expiresAt: number;
    labels?: SlackLinkLabels;
    /** Present once the Slack code has been exchanged for this user's confirmation. */
    confirmFor?: string;
  }[];
  failures: { id: string; count: number; until: number }[];
};

export function peopleLinks(
  path: string,
  write: LinkWriter,
  now: () => number,
  origin: string,
  directory: () => DirectoryView | Promise<DirectoryView>,
  command: string,
) {
  const store = privateState<LinkState>(path, () => ({ codes: [], failures: [] }));
  function current(time: number) {
    const s = store.read();
    s.codes = s.codes.filter((c) => c.expiresAt > time);
    s.failures = s.failures.filter((f) => f.until > time);
    return s;
  }
  function issue(identity: SlackIdentity, time: number, labels?: SlackLinkLabels) {
    const s = current(time);
    s.codes = s.codes.filter(
      (c) => c.identity.team !== identity.team || c.identity.user !== identity.user,
    );
    if (s.codes.length >= 10_000) throw Error("Too many outstanding link codes");
    const code = generateLinkCode();
    const key = linkCodeDigest(code);
    if (s.codes.some((c) => c.key === key)) throw Error("Could not issue a unique code");
    const expiresAt = time + LINK_CODE_TTL_MS;
    s.codes.push({ key, identity, expiresAt, ...(labels && { labels }) });
    store.write(s);
    return { code, expiresAt };
  }

  function page(form: string) {
    return new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><title>Link Slack</title><h1>Link your Slack account</h1><form method="post">${form}</form></html>`,
      {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy":
            "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
        },
      },
    );
  }
  function label(id: string, name?: string) {
    return (name ? `${name} (${id})` : id)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
  }

  /** Mount at /link on the authenticated coordinator listener. Caller comes from WhoIs. */
  async function handle(request: Request, { actor, proof }: LinkCaller): Promise<Response> {
    const reply = (message: string, status: number) =>
      new Response(message, { status, headers: { "cache-control": "no-store" } });
    const view = await directory();
    if (
      proof.kind !== "tailnet" ||
      actor.kind !== "user" ||
      view.mode !== "team" ||
      view.user(actor.id)?.status !== "active" ||
      view.resolve(proof).id !== actor.id
    )
      return reply("Sign in over the tailnet to link your Slack account.", 403);
    if (request.method === "GET")
      return page(
        `<label>Code from ${label(command)} link <input name="code" maxlength="32" required></label><button>Review account</button>`,
      );
    if (request.method !== "POST") return reply("Use GET or POST.", 405);
    if (request.headers.get("origin") !== origin) return reply("Invalid origin.", 403);
    if (request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded")
      return reply("Expected a link code form.", 415);
    const body = await readLimited(request, 256);
    if (body === undefined) return reply("Link form is too large.", 413);
    const form = new URLSearchParams(body);
    const confirm = form.get("confirm");
    const token = confirm ?? form.get("code") ?? "";
    const time = now();
    const s = current(time);
    let fails = s.failures.find((f) => f.id === actor.id);
    if (fails && fails.count >= 5) return reply("Too many attempts. Try again later.", 429);
    const key = token.length <= (confirm === null ? 32 : 36) ? linkCodeDigest(token) : "";
    const entry = s.codes.find(
      (c) => c.key === key && c.confirmFor === (confirm === null ? undefined : actor.id),
    );
    if (!entry) {
      if (!fails) {
        fails = { id: actor.id, count: 0, until: time + LINK_CODE_TTL_MS };
        s.failures.push(fails);
      }
      fails.count++;
      store.write(s);
      return reply("Invalid or expired link code.", 400);
    }
    s.failures = s.failures.filter((f) => f !== fails);
    if (confirm === null) {
      const confirmation = crypto.randomUUID();
      entry.key = linkCodeDigest(confirmation);
      entry.confirmFor = actor.id;
      store.write(s);
      const user = label(entry.identity.user, entry.labels?.user);
      const workspace = label(entry.identity.team, entry.labels?.workspace);
      return page(
        `<p>Link Slack user <strong>${user}</strong> in workspace <strong>${workspace}</strong> to your factory account?</p><input type="hidden" name="confirm" value="${confirmation}"><button>Link account</button>`,
      );
    }
    s.codes = s.codes.filter((c) => c !== entry);
    store.write(s);
    try {
      const result = await write({
        stream: "directory",
        key: `link-slack:${crypto.randomUUID()}`,
        actor: { kind: "user", id: actor.id },
        body: { kind: "link_slack", identity: entry.identity, authenticatedBy: proof },
      });
      if (result.ok) return reply("Slack account linked.", 200);
    } catch (error) {
      if (!(error instanceof DirectoryCommandError)) throw error;
    }
    return reply("The binding was refused. Request a new code to try again.", 409);
  }
  return { issue, handle };
}
