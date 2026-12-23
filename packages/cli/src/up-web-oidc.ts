import { readFile } from "node:fs/promises";
import type { Command } from "@agentrail/core";
import {
  boundUser,
  cognitoAccess,
  DirectoryCommandError,
  type DirectorySnapshot,
  type HostedIdentity,
  sameIdentity,
} from "@agentrail/directory";

type Subject = Extract<HostedIdentity, { kind: "oidc" }>;
export type EnrollOidc = { kind: "enroll_oidc"; identity: Subject };
type Write = (command: Command<EnrollOidc>) => Promise<{ ok: boolean }>;

/** Only a coordinator operator supplies this file. Never read identity mappings from a checkout. */
export async function webOidc(path: string, transport?: Parameters<typeof cognitoAccess>[1]) {
  const config = JSON.parse(await readFile(path, "utf8"));
  const { issuer, clientId, users } = config ?? {};
  if (
    typeof issuer !== "string" ||
    typeof clientId !== "string" ||
    !users ||
    typeof users !== "object" ||
    Array.isArray(users)
  )
    throw Error("Invalid --web-oidc configuration");
  const verify = cognitoAccess({ issuer, clientId }, transport);
  const subjects = new Map<string, string>();
  for (const [id, sub] of Object.entries(users)) {
    if (!id || typeof sub !== "string" || !sub.trim() || subjects.has(sub))
      throw Error("Invalid or duplicate --web-oidc subject");
    subjects.set(sub, id);
  }
  function member(snapshot: DirectorySnapshot, identity: Subject) {
    const id = subjects.get(identity.sub);
    if (
      identity.issuer !== issuer ||
      identity.connectionId !== clientId ||
      !id ||
      !snapshot.users.some((u) => u.id === id && u.status === "active")
    )
      return;
    return id;
  }
  return {
    // Recheck the local enrollment under the directory write lock. Existing or revoked
    // subjects can never be reassigned by editing the file.
    enroll(snapshot: DirectorySnapshot, identity: Subject) {
      const id = member(snapshot, identity);
      if (!id) throw new DirectoryCommandError("role_required");
      if (boundUser(snapshot, identity) === id) return [];
      if (snapshot.bindings.some((b) => sameIdentity(b.identity, identity)))
        throw new DirectoryCommandError("role_required");
      return [
        {
          type: "directory.identity_bound",
          typeVersion: 1,
          payload: { id, identity, provedBy: "oidc" },
        } as const,
      ];
    },
    async authenticate(jwt: string, snapshot: DirectorySnapshot, write: Write) {
      const result = await verify(jwt);
      const { identity } = result;
      const id = member(snapshot, identity);
      if (!id) return;
      const bound = boundUser(snapshot, identity);
      if (bound) return bound === id ? result : undefined;
      const saved = await write({
        key: `web-oidc:${crypto.randomUUID()}`,
        actor: { kind: "system", component: "sso" },
        stream: "directory",
        body: { kind: "enroll_oidc", identity },
      });
      return saved.ok ? result : undefined;
    },
  };
}
