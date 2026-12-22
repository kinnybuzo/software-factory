import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ROOT } from "./layout.ts";

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const dockerfile = read("Dockerfile.runner");
const SECRET_PATTERN = /(?:sfr_|sfe_|ghp_|sk-|xox[bp]-|AKIA)[A-Za-z0-9_-]{8,}/;

function stage(name: string): string {
  const parts = dockerfile.split(/^FROM /m).slice(1);
  const found = parts.find((p) => new RegExp(`\\bAS ${name}\\b`).test(p.split("\n")[0] ?? ""));
  if (!found) throw new Error(`missing stage ${name}`);
  return found;
}

describe("Dockerfile.runner", () => {
  it("defines builder, runtime and with-agents stages with runtime as the default target", () => {
    const names = [...dockerfile.matchAll(/^FROM .* AS (\S+)/gm)].map((m) => m[1]);
    expect(names).toContain("runtime");
    expect(names).toContain("with-agents");
    expect(names.indexOf("runtime")).toBeLessThan(names.indexOf("with-agents"));
    // The unnamed last stage is the default target; it must be the slim runtime, not with-agents.
    expect(dockerfile.trimEnd().split("\n").at(-1)).toBe("FROM runtime");
  });

  it("is multi-arch and compiles a standalone factory binary", () => {
    expect(dockerfile).toContain("TARGETARCH");
    expect(dockerfile).toContain("bun-linux-x64");
    expect(dockerfile).toContain("bun-linux-arm64");
    expect(dockerfile).toContain("bun build --compile");
    expect(dockerfile).toContain("factory-net");
  });

  it("runs the runtime stage as non-root uid 10001 with a workspace dir and preisolated mode", () => {
    const runtime = stage("runtime");
    expect(runtime).toMatch(/--uid 10001/);
    expect(runtime).toMatch(/^USER runner$/m);
    expect(runtime).toContain("/var/lib/agentrail/workspaces");
    expect(runtime).toContain("FACTORY_WORKSPACE_DIR=/var/lib/agentrail/workspaces");
    expect(runtime).toContain("FACTORY_PREISOLATED=1");
    expect(runtime).toMatch(/^STOPSIGNAL SIGTERM$/m);
    expect(runtime).toContain('ENTRYPOINT ["factory", "runner", "run"]');
    expect(runtime).toMatch(/^HEALTHCHECK /m);
    for (const pkg of ["git", "ca-certificates", "curl"]) expect(runtime).toContain(pkg);
  });

  it("drops back to the runner user after with-agents installs Node 24", () => {
    const agents = stage("with-agents");
    expect(dockerfile).toMatch(/^FROM runtime AS with-agents$/m);
    expect(dockerfile).toMatch(/^FROM node:24-bookworm-slim@sha256:[0-9a-f]{64} AS node$/m);
    expect(agents).toMatch(/^COPY --from=node \/usr\/local\/bin\/node \/usr\/local\/bin\/node$/m);
    expect(agents).toMatch(/COPY --from=node \/usr\/local\/lib\/node_modules\/npm/);
    expect(agents).toMatch(/^USER root$/m);
    expect(agents).toMatch(/^USER runner$/m);
    expect(agents.lastIndexOf("USER runner")).toBeGreaterThan(agents.lastIndexOf("USER root"));
  });

  it("bakes in no secrets", () => {
    expect(dockerfile).not.toMatch(SECRET_PATTERN);
    for (const line of dockerfile.split("\n")) {
      if (/^\s*(ENV|ARG)\b/.test(line)) {
        expect(line).not.toMatch(/FACTORY_(RUNNER|ENROLL)_TOKEN\s*=/);
      }
    }
    expect(dockerfile).not.toMatch(/^\s*(?:ENV|ARG)\s+FACTORY_(?:RUNNER|ENROLL)_TOKEN/m);
  });
});

describe("deploy/runner/docker-compose.yml", () => {
  const compose = parse(read("deploy/runner/docker-compose.yml"));
  const runner = compose.services.runner;

  it("uses the published image with env-sourced credentials", () => {
    expect(runner.image).toBe("ghcr.io/agentrail-co/factory-runner:0.3.0");
    expect(runner.environment.FACTORY_URL).toMatch(/^\$\{FACTORY_URL:\?/);
    expect(runner.environment.FACTORY_RUNNER_TOKEN).toMatch(/^\$\{FACTORY_RUNNER_TOKEN:\?/);
    expect(runner.environment.FACTORY_PREISOLATED).toBe("1");
  });

  it("is hardened and restarts gracefully", () => {
    expect(runner.restart).toBe("unless-stopped");
    expect(runner.stop_grace_period).toBe("30s");
    expect(runner.read_only).toBe(true);
    expect(runner.cap_drop).toEqual(["ALL"]);
    expect(runner.security_opt).toContain("no-new-privileges:true");
    expect(runner.tmpfs.length).toBeGreaterThan(0);
    expect(runner.volumes).toContain("runner-workspaces:/var/lib/agentrail/workspaces");
    expect(compose.volumes).toHaveProperty("runner-workspaces");
  });

  it("puts the runner on its own bridge for the documented egress rules", () => {
    expect(runner.networks).toEqual(["runner"]);
    expect(compose.networks.runner.driver).toBe("bridge");
    expect(compose.networks.runner.enable_ipv6).toBe(false);
    expect(compose.networks.runner.driver_opts["com.docker.network.bridge.name"]).toBe(
      "sf-runner0",
    );
    expect(read("deploy/runner/sandboxes/README.md")).toContain("-i sf-runner0 -j DROP");
  });

  it("embeds no secrets", () => {
    expect(read("deploy/runner/docker-compose.yml")).not.toMatch(SECRET_PATTERN);
  });
});

describe("deploy/runner/kubernetes/deployment.yaml", () => {
  const source = read("deploy/runner/kubernetes/deployment.yaml");
  const docs = source
    .split(/^---$/m)
    .map((doc) => parse(doc))
    .filter(Boolean);
  const deployment = docs.find((d) => d.kind === "Deployment");
  const secret = docs.find((d) => d.kind === "Secret");
  const pod = deployment.spec.template.spec;
  const container = pod.containers[0];

  it("parses a Deployment and an example Secret with placeholder values", () => {
    expect(deployment).toBeDefined();
    expect(secret.stringData.FACTORY_RUNNER_TOKEN).toMatch(/^replace-with/);
    expect(source).not.toMatch(SECRET_PATTERN);
  });

  it("is hardened", () => {
    expect(container.image).toMatch(/^ghcr\.io\/agentrail-co\/factory-runner:/);
    expect(pod.securityContext.runAsNonRoot).toBe(true);
    expect(container.securityContext.allowPrivilegeEscalation).toBe(false);
    expect(container.securityContext.capabilities.drop).toEqual(["ALL"]);
    expect(container.securityContext.readOnlyRootFilesystem).toBe(true);
    expect(pod.terminationGracePeriodSeconds).toBe(60);
  });

  it("selects preisolated mode, sets resources and uses emptyDir workspaces", () => {
    expect(container.env).toContainEqual({ name: "FACTORY_PREISOLATED", value: "1" });
    expect(container.resources.requests).toBeDefined();
    expect(container.resources.limits).toBeDefined();
    const workspaces = pod.volumes.find((v: { name: string }) => v.name === "workspaces");
    expect(workspaces.emptyDir).toBeDefined();
  });

  it("ships a default-deny NetworkPolicy that allows only DNS and FACTORY_URL", () => {
    const policy = docs.find((d) => d.kind === "NetworkPolicy");
    expect(policy).toBeDefined();
    expect(policy.spec.podSelector.matchLabels).toEqual(deployment.spec.template.metadata.labels);
    expect(policy.spec.policyTypes).toEqual(expect.arrayContaining(["Ingress", "Egress"]));
    expect(policy.spec.ingress).toEqual([]);
    // Exact match: an empty peer, empty selector or missing `ports` would allow everything.
    expect(policy.spec.egress).toEqual([
      {
        to: [
          {
            namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
            podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
          },
        ],
        ports: [
          { protocol: "UDP", port: 53 },
          { protocol: "TCP", port: 53 },
        ],
      },
      { to: [{ ipBlock: { cidr: "203.0.113.10/32" } }], ports: [{ protocol: "TCP", port: 443 }] },
    ]);
  });

  it("creates the NetworkPolicy before the Deployment", () => {
    const kinds = docs.map((d) => d.kind);
    expect(kinds.indexOf("NetworkPolicy")).toBeLessThan(kinds.indexOf("Deployment"));
  });
});
