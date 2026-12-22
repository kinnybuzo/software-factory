import { compile, evaluate } from "@agentrail/cel";
import { afterEach, expect, it, vi } from "vitest";
import {
  admissionBinding,
  admissionPolicy,
  admitPod,
  CellRelay,
  networkPolicy,
  type WorkloadPod,
  workloadPod,
} from "../src/index.ts";
import type { InMemoryKubernetesApi } from "../src/simulator.ts";
import { canary, fixture, spec, template } from "./fixture.ts";

it("denies all ingress and everything except TCP to the relay ClusterIP, including TCP/UDP DNS", () => {
  const { spec } = networkPolicy(template);
  expect(spec.podSelector).toEqual({});
  expect(spec.policyTypes).toEqual(["Ingress", "Egress"]);
  expect(spec.ingress).toEqual([]);
  expect(spec.egress).toEqual([
    { to: [{ ipBlock: { cidr: "10.96.0.10/32" } }], ports: [{ protocol: "TCP", port: 8443 }] },
  ]);
  expect(() => networkPolicy({ ...template, relayPort: 53 })).toThrow();
  expect(() => networkPolicy({ ...template, relayIp: "relay.svc" })).toThrow();
});
it("binds a fail-closed admission policy and rejects unsafe workloads and sidecars", () => {
  const policy = admissionPolicy(template);
  expect(policy.spec.failurePolicy).toBe("Fail");
  expect(admissionBinding(template).spec).toEqual({
    policyName: policy.metadata.name,
    validationActions: ["Deny"],
  });
  const programs = policy.spec.validations.map(({ expression }) => {
    const result = compile(expression, {
      variables: {
        oldObject: "dyn",
        object: [
          "record",
          { spec: ["record", { containers: ["dyn"], volumes: ["dyn"] }, "dyn"] },
          "dyn",
        ],
      },
    });
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    return result.program;
  });
  function permitted(object: WorkloadPod, oldObject: WorkloadPod | null = null) {
    return programs.every((program) => {
      const result = evaluate(program, { object, oldObject });
      return result.ok && result.value === true;
    });
  }
  const good = workloadPod(template, "test", "test-workspace");
  expect(permitted(good)).toBe(true);
  const scheduled = { ...good, spec: { ...good.spec, nodeName: "node-a" } };
  expect(permitted(scheduled, scheduled)).toBe(true);
  expect(permitted(scheduled, good)).toBe(false);
  expect(
    permitted(
      { ...scheduled, spec: { ...scheduled.spec, nodeName: "node-b" } } as WorkloadPod,
      scheduled,
    ),
  ).toBe(false);
  admitPod(template, good);
  const container = good.spec.containers[0]!;
  const changeContainer = (fields: object) => ({
    containers: [{ ...container, ...fields }, ...good.spec.containers.slice(1)],
  });
  for (const change of [
    { runtimeClassName: undefined },
    { runtimeClassName: "runc" },
    { nodeName: "fixed-node" },
    { activeDeadlineSeconds: undefined },
    { activeDeadlineSeconds: 0 },
    { securityContext: { sysctls: [{ name: "kernel.msgmax", value: "1024" }] } },
    ...["seccompProfile", "appArmorProfile"].flatMap((profile) => [
      { securityContext: { [profile]: { type: "Unconfined" } } },
      changeContainer({
        securityContext: { ...container.securityContext, [profile]: { type: "Unconfined" } },
      }),
    ]),
    changeContainer({ ports: [{ containerPort: 8080 }] }),
    changeContainer({ ports: [{ containerPort: 8080, hostPort: 8080 }] }),
    changeContainer({ securityContext: { ...container.securityContext, procMount: "Unmasked" } }),
    changeContainer({ resources: undefined }),
    changeContainer({ resources: { limits: { cpu: "1" } } }),
    changeContainer({ resources: { limits: { memory: "512Mi" } } }),
    changeContainer({ resources: { limits: { cpu: "1", memory: "512Mi" } } }),
    ...[
      { readOnlyRootFilesystem: false },
      { readOnlyRootFilesystem: undefined },
      { runAsUser: 0 },
      { runAsUser: undefined },
    ].map((fields) =>
      changeContainer({ securityContext: { ...container.securityContext, ...fields } }),
    ),
    { hostNetwork: true },
    { hostPID: true },
    { hostIPC: true },
    { shareProcessNamespace: true },
    { automountServiceAccountToken: true },
    { volumes: [{ name: "credentials", secret: { secretName: "upstream" } }] },
    { volumes: good.spec.volumes.slice(0, 1) },
    ...[{ emptyDir: {} }, { hostPath: { path: "/" } }].map((source) => ({
      volumes: [good.spec.volumes[0], { name: "tmp", ...source }],
    })),
    {
      containers: [
        ...good.spec.containers,
        { name: "helper", envFrom: [{ secretRef: { name: "grant" } }] },
      ],
    },
  ]) {
    const pod = { ...good, spec: { ...good.spec, ...change } } as WorkloadPod;
    expect(permitted(pod)).toBe(false);
    expect(() => admitPod(template, pod)).toThrow();
  }
  const kata = { ...template, runtimeClassName: "kata" as const };
  admitPod(kata, workloadPod(kata, "test", "test-workspace"));
});

const clusters: InMemoryKubernetesApi[] = [];
afterEach(async () => {
  await Promise.all(clusters.splice(0).map((c) => c.close()));
});

it("keeps the H1 relay canary outside the workspace, process environments, procfs and loopback responses", async () => {
  const f = await fixture(1);
  clusters.push(f.api);
  expect(
    () =>
      new CellRelay({
        antiSpoofing: false,
        placement: f.options.placement,
        endpoints: { model: template, mcp: template },
        authority: { live: () => true, permits: () => true },
        scopedGrant: () => undefined,
        upstream: () => {},
      }),
  ).toThrow();
  const box = await f.provider.create({
    ...spec,
    network: { mode: "allow-all" },
    env: { MARKER: "workload-readable" },
  });
  const pod = f.api.inventory().claims[0];
  if (!pod) throw new Error("Missing pod");
  const workload = pod.manifest.spec;
  expect(workload.automountServiceAccountToken).toBe(false);
  expect(workload.volumes).toEqual([
    { name: "workspace", persistentVolumeClaim: { claimName: pod.pvc.metadata.name } },
    { name: "tmp", emptyDir: { sizeLimit: "512Mi" } },
  ]);
  for (const container of workload.containers) {
    expect(container.securityContext).toMatchObject({
      readOnlyRootFilesystem: true,
      runAsUser: 65532,
      runAsGroup: 65532,
    });
    expect(container.resources.limits["ephemeral-storage"]).toBe("1Gi");
    expect(container).not.toHaveProperty("env");
    expect(container).not.toHaveProperty("envFrom");
    if (container.name === "byte-forwarder") expect(container).not.toHaveProperty("volumeMounts");
  }
  const marker = "ordinary workspace bytes";
  await box.files.write("visible", Buffer.from(marker));
  const paths = await box.files.list(".");
  expect(paths).toEqual(["visible"]);
  for (const path of paths) expect(Buffer.from(await box.files.read(path)).toString()).toBe(marker);
  const proc = await box.exec(["env"]);
  const chunks = [];
  for await (const bytes of proc.stdout) chunks.push(bytes);
  expect((await proc.exit).code).toBe(0);
  const environment = Buffer.concat(chunks).toString();
  expect(environment).toContain("MARKER=workload-readable");
  expect(environment).not.toContain(canary);

  // Simulated pod PID and network namespaces include both container init
  // processes. The optional forwarder has one loopback service and delegates
  // to the separate relay. Inspect all modeled process entries and listeners.
  const sleeper = await box.exec(["sleep", "20"]);
  const ns = f.api.namespace(pod.podUid);
  expect(ns.processes.map((p) => p.name)).toEqual(["workload", "byte-forwarder", "sleep"]);
  expect(ns.processes.at(-1)?.environ).toContain("MARKER=workload-readable");
  await sleeper.kill();
  expect(ns.processes.flatMap((p) => [p.cmdline, p.environ]).join("\n")).not.toContain(canary);
  expect(ns.loopbackPorts).toHaveLength(1);
  for (const port of ns.loopbackPorts) {
    expect(await ns.request(port, "git")).toBe("forwarded");
    expect(await ns.request(port, "model")).toBe("denied");
  }
  expect(f.received).toEqual([canary]);
  expect(await f.relay.forward({ ...pod, podUid: "unknown" }, "git")).toBe(false);
  f.live.clear();
  expect(await ns.request(ns.loopbackPorts[0] ?? 0, "git")).toBe("denied");
  await f.api.reap();
  await f.api.warm(1);
  await f.provider.create({ ...spec, network: { mode: "allow-all" } });
  expect(f.api.inventory().claims[0]?.podIp).toBe(pod.podIp);
  expect(await ns.request(ns.loopbackPorts[0] ?? 0, "git")).toBe("denied");
  expect(f.received).toHaveLength(1);
});

for (const service of ["model", "mcp"] as const) {
  it(`checks live placement before issuing a ${service} grant or forwarding`, async () => {
    const f = await fixture(0);
    clusters.push(f.api);
    const placement = f.options.placement;
    const verify = vi.spyOn(placement, "verify");
    const scopedGrant = vi.fn(() => canary);
    const upstream = vi.fn();
    const relay = new CellRelay({
      antiSpoofing: true,
      authority: { live: () => true, permits: () => true },
      placement,
      endpoints: { model: template, mcp: template },
      scopedGrant,
      upstream,
    });
    const source = { podIp: "10.0.0.1", podUid: "test-uid" };
    const lease = f.issue();
    relay.bind(source, lease, Date.now() + 60000);
    const home = f.current.value!;
    for (const placement of [
      undefined,
      { ...home, status: "suspended" as const },
      { ...home, cellId: "other" },
      { ...home, generation: home.generation + 1 },
    ]) {
      f.current.value = placement;
      expect(await relay.forward(source, service)).toBe(false);
    }
    expect(scopedGrant).toHaveBeenCalledTimes(0);
    expect(upstream).toHaveBeenCalledTimes(0);
    f.current.value = home;
    expect(await relay.forward(source, service)).toBe(true);
    expect(verify).toHaveBeenCalledWith({
      scope: { tenantId: lease.tenantId },
      sink: service === "model" ? "model_proxy_upstream" : "mcp_upstream",
      targetCellId: home.cellId,
      targetRegion: home.region,
      expectedGeneration: home.generation,
    });
    expect(upstream).toHaveBeenCalledTimes(1);
  });
}
