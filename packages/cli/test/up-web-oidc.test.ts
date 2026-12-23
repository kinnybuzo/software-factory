import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engine } from "@agentrail/core";
import type { TeamCommand } from "@agentrail/directory";
import { createApp, memorySource } from "@agentrail/server";
import { memoryStore } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { parseUpArgs } from "../src/up-args.ts";
import { peopleDirectoryDomain } from "../src/up-people-links.ts";
import { webOidc } from "../src/up-web-oidc.ts";

const issuer = "https://issuer.example.test/pool",
  clientId = "web-client";
const owner = "sam.owner";
const users = { "alice.dev": "user-1", [owner]: "user-2" };

it("requires an explicit team and trusted web origin for proxy SSO", () => {
  const args = ["--agents", "--serve-workers", "--web-oidc", "team.json"];
  expect(parseUpArgs(args)).toMatchObject({ ok: false });
  expect(parseUpArgs([...args, "--web-origin", "https://factory.test"])).toMatchObject({
    ok: true,
    args: { webOidc: "team.json" },
  });
});

it("checks signed access tokens against the roster and the live team directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-team-oidc-"));
  const file = join(dir, "web.json");
  const now = Math.floor(Date.now() / 1000);
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  function token(change: object = {}) {
    const claims = {
      iss: issuer,
      sub: "user-1",
      client_id: clientId,
      token_use: "access",
      iat: now,
      exp: now + 300,
      scope: "openid email",
      ...change,
    };
    const input = `${encode({ kid: "key", alg: "RS256" })}.${encode(claims)}`;
    return `${input}.${sign("sha256", Buffer.from(input), privateKey).toString("base64url")}`;
  }
  try {
    await writeFile(
      file,
      JSON.stringify({ issuer, clientId, users: { ...users, "bob.dev": "user-1" } }),
    );
    await expect(webOidc(file)).rejects.toThrow();
    await writeFile(file, JSON.stringify({ issuer, clientId, users }));
    let keys = 0;
    const login = await webOidc(file, async (url) => {
      if (url === `${issuer}/.well-known/openid-configuration`)
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`,
        });
      if (url !== `${issuer}/keys`) throw Error("unexpected URL");
      keys++;
      return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key" }] });
    });
    const core = engine(memoryStore(), "test", peopleDirectoryDomain(login), Date.now);
    const directory = async () => (await core.projections("directory")).directory;
    const issue = async (body: TeamCommand) => {
      const saved = await core.handle({
        key: crypto.randomUUID(),
        stream: "directory",
        actor: { kind: "user", id: owner },
        body: { ...body, authenticatedBy: { kind: "owner_socket" } },
      });
      expect(saved.ok).toBe(true);
    };
    const app = createApp({
      source: memorySource([]),
      me: { kind: "user", id: owner },
      port: () => 7347,
      version: "test",
      team: {
        node: "test",
        directory,
        oidc: (jwt, view) => login.authenticate(jwt, view, (command) => core.handle(command)),
      },
    });
    const get = (jwt: string) =>
      app.fetch(
        new Request("http://127.0.0.1:7347/api/v0/me", {
          headers: { host: "127.0.0.1:7347", "x-factory-oidc": jwt },
        }),
      );
    try {
      expect((await get(token())).status).toBe(401);
      await issue({
        kind: "initialize",
        id: owner,
        github: { kind: "github", id: 123, login: "sam" },
      });
      await issue({ kind: "set_default_role", role: "viewer" });
      await issue({
        kind: "add_user",
        user: {
          id: "alice.dev",
          roles: ["requester"],
          identities: [{ kind: "slack", team: "T111", user: "U222" }],
        },
      });
      const bindings = async () =>
        (await directory())?.bindings.filter((b) => b.identity.kind === "oidc");
      for (const bad of [
        { iss: "https://other.test" },
        { client_id: "another" },
        { token_use: "id" },
        { aud: "another-resource" },
        { scope: "email" },
        { exp: now - 1 },
        { sub: "unknown" },
      ])
        expect((await get(token(bad))).status).toBe(401);
      expect((await get(`${token()}broken`)).status).toBe(401);
      expect(await bindings()).toHaveLength(0);
      const jwt = token();
      const response = await get(jwt);
      expect(await response.json()).toMatchObject({
        id: "alice.dev",
        via: "oidc",
        roles: ["requester"],
      });
      expect(response.headers.has("set-cookie")).toBe(false);
      expect((await get(jwt)).status).toBe(200);
      expect(keys).toBe(1);
      expect(await bindings()).toHaveLength(1);
      await issue({ kind: "deactivate_user", id: "alice.dev", reason: "test" });
      expect((await get(jwt)).status).toBe(401);
      const admin = token({ sub: "user-2" });
      expect((await get(admin)).status).toBe(200);
      await issue({
        kind: "unbind_hosted_identity",
        id: owner,
        identity: { kind: "oidc", connectionId: clientId, issuer, sub: "user-2" },
      });
      expect((await get(admin)).status).toBe(401);
      expect((await core.replay()).matches).toBe(true);
    } finally {
      app.closeStreams();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
