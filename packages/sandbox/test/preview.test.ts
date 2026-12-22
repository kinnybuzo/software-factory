import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createDockerProvider } from "@agentrail/sandbox/docker";
import { expect, it } from "vitest";
import { previewBytes } from "./preview-fixture.ts";

const image = process.env.SF_P2_41_PREVIEW_IMAGE;
(image ? it : it.skip)(
  "opens a Docker preview without adding a sandbox network",
  async () => {
    if (!image) throw new Error("missing cached runner image");
    const box = await createDockerProvider({
      image,
      containerNamePrefix: "sf-p2-f73-preview",
      untrusted: true,
      previewGatewayImage: image,
    }).create({ ttlMs: 60_000, ports: [38101], network: { mode: "deny-all" } });
    try {
      await previewBytes(box, 38101);
      await expect(box.expose(38102)).rejects.toMatchObject({ code: "invalid" });
    } finally {
      await box.destroy();
    }
  },
  90_000,
);

(image ? it : it.skip)(
  "creates a usable sandbox when its Docker Desktop preview image is unavailable",
  async () => {
    if (!image) throw new Error("missing cached runner image");
    const docker = promisify(execFile);
    const { stdout } = await docker("docker", ["info", "--format", "{{.OperatingSystem}}"]);
    if (!stdout.includes("Docker Desktop") && process.platform === "linux") return;
    const box = await createDockerProvider({
      image,
      containerNamePrefix: "sf-p2-f73-missing-preview",
      untrusted: true,
      previewGatewayImage: "sf-p2-f73-missing-preview:fixture",
    }).create({ ttlMs: 60_000, ports: [38101], network: { mode: "deny-all" } });
    try {
      await expect(box.expose(38101)).rejects.toThrow(/no preview/i);
      const proc = await box.exec([
        "python3",
        "-c",
        "import os; assert not os.path.exists('/preview')",
      ]);
      expect(await proc.exit).toMatchObject({ code: 0 });
    } finally {
      await box.destroy();
    }
  },
  90_000,
);

(image ? it : it.skip)(
  "runs the Docker Desktop preview gateway as non-root on a volume it can share",
  async () => {
    if (!image) throw new Error("missing cached runner image");
    const { prepareDockerPreview } = await import("@agentrail/sandbox/preview");
    const docker = promisify(execFile);
    const name = `sf-p2-133-preview-${process.pid}`;
    const preview = await prepareDockerPreview({
      name,
      ports: [38101],
      desktop: true,
      seconds: 60,
      labels: {},
      gatewayImage: image,
      remove: async (container) => void (await docker("docker", ["rm", "--force", container])),
      removeVolume: async (volume) =>
        void (await docker("docker", ["volume", "rm", "--force", volume])),
    });
    try {
      const { stdout } = await docker("docker", [
        "exec",
        name,
        "node",
        "-e",
        'const s = require("node:fs").statSync("/preview"); console.log(process.getuid(), s.uid, (s.mode & 0o7777).toString(8))',
      ]);
      expect(stdout.trim()).toBe("65532 65532 1777");
    } finally {
      await preview.close();
    }
  },
  90_000,
);

it("only interprets a Linux preview PID inside its owner's namespace", async () => {
  const { previewOwnerPid } = await import("@agentrail/sandbox/preview");
  const owner = "1234567890abcdef";
  const name = "sf-pv-42-v3-" + owner + "-AbCdEf";
  expect(previewOwnerPid(name, owner)).toBe(42);
  expect(previewOwnerPid(name, "0000000000000000")).toBeUndefined();
  expect(previewOwnerPid("sf-pv-42-v2-AbCdEf", owner)).toBeUndefined();
});

(image ? it : it.skip)(
  "removes a detached preview workload and sidecar on stop",
  async () => {
    if (!image) throw new Error("missing fixture image");
    const prefix = "sf-p3-26a-preview";
    const box = await createDockerProvider({
      image,
      containerNamePrefix: prefix,
      previewGatewayImage: image,
    }).create({ ttlMs: 60000, ports: [38101] });
    try {
      const proc = await box.exec([
        "python3",
        "-c",
        'import subprocess; subprocess.Popen(["sleep","60"], start_new_session=True,stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)',
      ]);
      expect(await proc.exit).toEqual({ reason: "exit", code: 0 });
      await box.stop();
      const docker = promisify(execFile);
      const containers = await docker("docker", [
        "ps",
        "-q",
        "--filter",
        "name=" + prefix + "-" + box.id,
      ]);
      expect(containers.stdout.trim()).toBe("");
    } finally {
      await box.destroy();
    }
  },
  90000,
);
