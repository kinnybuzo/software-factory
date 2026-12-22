import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitHubClient } from "@agentrail/github";
import { slackWebApi } from "@agentrail/slack";
import { memoryBlobStore, workItemIdFor } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { downloadUpload, githubUploads, uniqueUploads } from "../src/up-attachment-sources.ts";
import { threadFiles } from "../src/up-thread-files.ts";

const asset = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const image = `https://github.com/user-attachments/assets/${asset}`;
const upload = "https://github.com/user-attachments/files/123/facts.csv";
const comment = "example/repo/issues/comments/123";
const github = createGitHubClient({
  baseUrl: "https://api.github.example",
  tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-fixture" }) },
  fetch: async (url, init) => {
    expect(url.pathname).toBe(`/repos/${comment}`);
    expect(new Headers(init.headers).get("accept")).toBe("application/vnd.github.full+json");
    return Response.json({
      body: `![picture](${image})`,
      body_html: `<img src="https://private-user-images.githubusercontent.com/1/22-${asset}.png?jwt=transient">`,
    });
  },
});
const slack = { appToken: "test-token-app", botToken: "test-token-bot" };
const url = "https://files.slack.com/files-pri/T000-F000/download/report.txt";
const info = (target: string) =>
  Response.json({
    ok: true,
    file: { id: "F000", url_private_download: target, size: 3, name: "report.txt" },
  });

it("uses the authenticated rendered upload, never persists a signed URL and reuses blobs on restart", async () => {
  const d = mkdtempSync(join(tmpdir(), "sf-uploads-"));
  try {
    const files = threadFiles(d);
    const work = {
      dedupeKey: "first",
      title: "Help",
      source: { type: "github.issue_comment", deliveryId: "event" },
      requester: { kind: "user" as const, id: "person" },
      repo: "example/repo",
    };
    const item = { ...work, id: workItemIdFor(work.dedupeKey), createdAt: "", domain: "software" };
    const store = memoryBlobStore();
    const controller = new AbortController();
    const seen: string[] = [];
    const connections = {
      github,
      slack,
      transport: async (u: URL, init: RequestInit) => {
        seen.push(u.hostname);
        const auth = new Headers(init.headers).get("authorization");
        if (u.hostname === "slack.com")
          return seen.length > 6
            ? Response.json({
                ok: true,
                file: {
                  id: "F111",
                  url_private_download: url.replace("F000", "F111"),
                  size: 3,
                  name: "report.txt",
                },
              })
            : info(url);
        if (u.hostname === "files.slack.com") {
          expect(auth).toBe("Bearer test-token-bot");
          return new Response("abc");
        }
        expect(auth).toBeNull();
        if (u.hostname === "private-user-images.githubusercontent.com")
          return new Response(new Uint8Array([137, 80, 78, 71]));
        return new Response(null, { status: 404 });
      },
    };
    const refs = githubUploads(
      comment,
      `<img src="${image}" /> [csv](${upload}) [other](https://other.invalid/test)`,
    );
    expect(uniqueUploads([...refs, ...refs])).toHaveLength(2);
    files.bind(work, [...refs, { slack: "F000" }]);
    const first = await files.resolver(connections, store)(item, controller.signal);
    expect(first?.map((f) => f.name)).toEqual(["image.png", "facts.csv", "report.txt"]);
    expect(first?.[1]).toMatchObject({ unavailable: "inaccessible" });
    expect(seen).toEqual([
      "private-user-images.githubusercontent.com",
      "github.com",
      "slack.com",
      "files.slack.com",
    ]);
    const resolve = threadFiles(d).resolver(connections, store);
    expect(await resolve(item, controller.signal)).toEqual(first);
    expect(await resolve({ ...item, repo: "example/other" }, controller.signal)).toBeUndefined();
    expect(
      await resolve({ ...item, requester: { kind: "user", id: "another" } }, controller.signal),
    ).toBeUndefined();
    files.inherit(item, "child");
    expect(await resolve({ ...item, id: workItemIdFor("child") }, controller.signal)).toEqual(
      first,
    );
    // Only the inaccessible upload gets another chance. Already staged bytes stay pinned.
    expect(seen.slice(4)).toEqual(["github.com", "github.com"]);
    files.bind(work, [{ slack: "F111" }]);
    expect((await resolve(item, controller.signal))?.map((f) => f.name)).toEqual([
      "report.txt",
      "image.png",
      "facts.csv",
      "report.txt",
    ]);
    expect(seen.slice(6)).toEqual(["slack.com", "files.slack.com", "github.com"]);
    for (const file of readdirSync(d))
      expect(readFileSync(join(d, file), "utf8")).not.toMatch(/transient|Bearer|files\.slack\.com/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

it("rejects Slack credential redirects, oversized files and HTML sign-ins", async () => {
  for (const bad of [
    "https://other.invalid/file",
    "https://files.slack.com/api/auth.test",
    url.replace("F000", "F999"),
  ]) {
    let count = 0;
    const res = await downloadUpload(
      {
        github,
        slack,
        transport: async () => {
          count++;
          return info(bad);
        },
      },
      { slack: "F000" },
      50,
      new AbortController().signal,
    );
    expect(res).toMatchObject({ unavailable: "inaccessible" });
    expect(count).toBe(1);
  }
  for (const r of [
    new Response("abc", { headers: { "content-type": "text/html" } }),
    Response.redirect("https://evil.invalid"),
    new Response("abcd"),
  ]) {
    const res = await downloadUpload(
      { github, slack, transport: async (u) => (u.hostname === "slack.com" ? info(url) : r) },
      { slack: "F000" },
      3,
      new AbortController().signal,
    );
    expect(res).toHaveProperty("unavailable");
  }
});

it("preserves file shares without captions and omits provider URLs from thread history", async () => {
  const web = slackWebApi({
    ...slack,
    fetch: async () =>
      Response.json({
        ok: true,
        messages: [
          {
            ts: "1",
            subtype: "file_share",
            user: "U001",
            files: [{ id: "F000", url_private: url }],
          },
          { ts: "2", thread_ts: "3", text: "wrong", files: [{ id: "F001" }] },
        ],
      }),
  });
  expect(await web.thread?.("C001", "1")).toEqual({
    ok: true,
    value: [{ ts: "1", text: "", user: "U001", bot: false, files: ["F000"] }],
  });
});

it("pins files to the target owner and expires only the private input cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-inputs-"));
  try {
    const f = threadFiles(dir);
    const work = {
      dedupeKey: "question",
      source: { type: "slack.app_mention", deliveryId: "mention" },
      repo: "example/repo",
      requester: { kind: "user" as const, id: "helper" },
      title: "Reply",
    };
    const from = { ...work, id: workItemIdFor("question"), createdAt: "", domain: "software" };
    const target = { ...from, id: "other", requester: { kind: "user" as const, id: "owner" } };
    let downloads = 0;
    const resolve = f.resolver({
      slack,
      github,
      transport: async (u) => {
        if (u.hostname === "slack.com") return info(url);
        downloads++;
        return new Response("abc");
      },
    });
    f.bind(work, [{ slack: "F000" }]);
    const signal = new AbortController().signal;
    const files = await resolve(from, signal);
    const first = files?.[0];
    if (!first || !("hash" in first)) throw Error("missing hash");
    f.inherit(from, "clarification", target);
    expect(await resolve(target, signal)).toEqual(files);
    expect(await resolve({ ...target, requester: from.requester }, signal)).toBeUndefined();
    expect(downloads).toBe(1);
    const shared = memoryBlobStore();
    await shared.put("abc", "text/plain");
    f.prune(Date.now() + 8 * 86400000);
    expect(await f.inputs.get(first.hash)).toBeNull();
    expect(await shared.get(first.hash)).toBeTruthy();
    expect(await resolve(target, signal)).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reports inaccessible GitHub files without forwarding installation credentials", async () => {
  const [file] = githubUploads(comment, `[facts](${upload})`);
  if (!file) throw Error("missing file");
  const requests: unknown[] = [];
  const result = await downloadUpload(
    {
      github,
      transport: async (url, init) => {
        requests.push([url.href, new Headers(init?.headers).has("authorization"), init?.redirect]);
        return new Response(null, { status: 404 });
      },
    },
    file,
    500,
    new AbortController().signal,
  );
  expect(requests).toEqual([[upload, false, "manual"]]);
  expect(result).toMatchObject({ unavailable: "inaccessible" });
});
