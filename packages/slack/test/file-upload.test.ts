import { expect, it } from "vitest";
import { slackWebApi } from "../src/web-api.ts";

it("stages bytes without bearer credentials and completes only in the requested thread", async () => {
  const calls: { url: URL; init: RequestInit }[] = [];
  const api = slackWebApi({
    appToken: "app",
    botToken: "bot",
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url.host === "files.slack.com") return new Response("OK");
      return Response.json({
        ok: true,
        file_id: "F012",
        upload_url: "https://files.slack.com/upload/v1/example",
      });
    },
  });
  const data = new Uint8Array([1, 255, 0]);
  expect(await api.stageFile?.("screen.png", data)).toEqual({ ok: true, value: "F012" });
  expect(calls[0]?.init.body).toContain("length=3");
  expect(calls[1]?.init.body).toEqual(data);
  expect(new Headers(calls[1]?.init.headers).has("authorization")).toBe(false);
  expect(calls.every((c) => c.init.redirect === "error")).toBe(true);
  const files = [{ id: "F012", title: "screen.png" }];
  await api.shareFiles?.("C012", "123.456", files);
  expect(calls[2]?.url.pathname).toBe("/api/files.completeUploadExternal");
  expect(JSON.parse(String(calls[2]?.init.body))).toEqual({
    channel_id: "C012",
    thread_ts: "123.456",
    files,
  });
});
it("does not follow an untrusted upload URL", async () => {
  let n = 0;
  const api = slackWebApi({
    appToken: "app",
    botToken: "bot",
    fetch: async () => {
      n++;
      return Response.json({
        ok: true,
        file_id: "F012",
        upload_url: "https://files.slack.com.invalid/upload/test",
      });
    },
  });
  expect((await api.stageFile?.("a.txt", new Uint8Array([7])))?.ok).toBe(false);
  expect(n).toBe(1);
});
