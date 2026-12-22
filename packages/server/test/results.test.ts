import { API_ROUTES } from "@agentrail/contracts";
import { hashBytes } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { memorySource, toEvents } from "../src/index.ts";
import { demoEvents, ORIGIN } from "./helpers.ts";
import { teamApp } from "./team-app.ts";

it("serves a data-free cross-site landing page and keeps all downloads behind team authentication", async () => {
  const bytes = new TextEncoder().encode("private fixture");
  const hash = hashBytes(bytes);
  const source = memorySource(demoEvents());
  const fact = demoEvents().find(
    (event) => event.type === "artifact.recorded" && event.typeVersion === 1,
  );
  if (fact?.type !== "artifact.recorded" || fact.typeVersion !== 1)
    throw Error("missing demo artifact");
  const { git: _git, ...manifest } = fact.payload.manifest;
  source.append(
    toEvents(
      [{ ...fact, payload: { manifest: { ...manifest, hash, type: "attachment/mp4" } } }],
      "video",
    ),
  );
  const other = new TextEncoder().encode("ordinary");
  const normalHash = hashBytes(other);
  source.append(
    toEvents(
      [
        {
          ...fact,
          payload: { manifest: { ...manifest, hash: normalHash, type: "text/markdown" } },
        },
      ],
      "ordinary",
    ),
  );
  const h = await teamApp({
    source,
    blobs: {
      get: async (key) => ({ content: key === normalHash ? other : bytes, mediaType: "video/mp4" }),
    },
  });
  const path = API_ROUTES.blob.replace(":hash", hash);
  try {
    const anon = (p: string) =>
      h.app.fetch(new Request(ORIGIN + p, { headers: { host: new URL(ORIGIN).host } }));
    const html = await (await anon(`/results/${hash}/demo.mp4`)).text();
    expect(html).toContain("<video");
    expect(html).toContain(path);
    expect(html).not.toContain("private fixture");
    expect((await anon(path)).status).toBe(401);
    const download = await h.peer(path);
    expect(download.headers.get("content-type")).toBe("video/mp4");
    expect(download.headers.get("content-security-policy")).toBe("sandbox");
    expect(await download.text()).toBe("private fixture");
    const ordinary = API_ROUTES.blob.replace(":hash", normalHash);
    expect((await h.peer(ordinary)).headers.get("content-type")).toBe("text/plain; charset=utf-8");
  } finally {
    h.close();
  }
});
