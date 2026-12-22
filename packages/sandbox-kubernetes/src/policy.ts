import { isIPv4 } from "node:net";
import { isDeepStrictEqual } from "node:util";

export interface PoolTemplate {
  namespace: string;
  cellId: string;
  region: string;
  runtimeClassName: "gvisor" | "kata";
  image: string;
  forwarderImage?: string;
  relayIp: string;
  relayPort: number;
}

export function validateTemplate(t: PoolTemplate) {
  if (!t.namespace || !t.cellId || !t.region || !["gvisor", "kata"].includes(t.runtimeClassName))
    throw new Error("Invalid pool identity or runtime class");
  if (
    !isIPv4(t.relayIp) ||
    !Number.isInteger(t.relayPort) ||
    t.relayPort < 1 ||
    t.relayPort > 65535 ||
    t.relayPort === 53
  )
    throw new Error("A non-DNS relay ClusterIP endpoint is required");
  for (const image of [t.image, ...(t.forwarderImage === undefined ? [] : [t.forwarderImage])])
    if (!/^\S+@sha256:[0-9a-f]{64}$/.test(image))
      throw new Error("Require an immutable approved image");
}

// Install in a dedicated workload namespace. Kubernetes policies are additive:
// the deployment must grant no other egress in this namespace. The qualified
// CNI must enforce this ClusterIP before service DNAT and prevent IP spoofing.
export function networkPolicy(t: PoolTemplate) {
  validateTemplate(t);
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: "sandbox-egress", namespace: t.namespace },
    spec: {
      podSelector: {},
      policyTypes: ["Ingress", "Egress"],
      ingress: [],
      egress: [
        {
          to: [{ ipBlock: { cidr: t.relayIp + "/32" } }],
          ports: [{ protocol: "TCP", port: t.relayPort }],
        },
      ],
    },
  };
}

export function workloadPod(t: PoolTemplate, name: string, pvc: string) {
  validateTemplate(t);
  const securityContext = {
    allowPrivilegeEscalation: false,
    privileged: false,
    runAsNonRoot: true,
    runAsUser: 65532,
    runAsGroup: 65532,
    readOnlyRootFilesystem: true,
    capabilities: { drop: ["ALL"] },
  };
  // The read-only root filesystem leaves the writable layer empty; this bounds the rest.
  const resources = { limits: { cpu: "1", memory: "512Mi", "ephemeral-storage": "1Gi" } };
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name, namespace: t.namespace },
    spec: {
      activeDeadlineSeconds: 3600,
      runtimeClassName: t.runtimeClassName,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostNetwork: false,
      hostPID: false,
      hostIPC: false,
      shareProcessNamespace: false,
      volumes: [
        { name: "workspace", persistentVolumeClaim: { claimName: pvc } },
        { name: "tmp", emptyDir: { sizeLimit: "512Mi" } },
      ],
      containers: [
        {
          name: "workload",
          image: t.image,
          resources,
          securityContext,
          volumeMounts: [
            { name: "workspace", mountPath: "/workspace" },
            { name: "tmp", mountPath: "/tmp" },
          ],
        },
        ...(t.forwarderImage
          ? [
              {
                name: "byte-forwarder",
                image: t.forwarderImage,
                resources,
                securityContext,
                args: [t.relayIp, String(t.relayPort)],
              },
            ]
          : []),
      ],
    },
  };
}
/** CSI provisions a separate writable PVC for each pod. A bound PVC's
 * dataSource is immutable, so restore creates a new pod and PVC together. */
export function workspacePvc(t: PoolTemplate, podName: string, snapshotName?: string) {
  return {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: { name: podName + "-workspace", namespace: t.namespace },
    spec: {
      accessModes: ["ReadWriteOncePod"],
      resources: { requests: { storage: "1Gi" } },
      ...(snapshotName && {
        dataSource: {
          apiGroup: "snapshot.storage.k8s.io",
          kind: "VolumeSnapshot",
          name: snapshotName,
        },
      }),
    },
  };
}

export type WorkloadPod = ReturnType<typeof workloadPod>;

// Keep the CEL policy and simulator checks paired. The namespace's controller
// is the only principal permitted to create pods, PVCs, and policies.
export function admissionPolicy(t: PoolTemplate) {
  validateTemplate(t);
  const workload = JSON.stringify(t.image);
  const forwarder = t.forwarderImage
    ? ` || (c.name == 'byte-forwarder' && c.image == ${JSON.stringify(t.forwarderImage)} && c.args == ${JSON.stringify([t.relayIp, String(t.relayPort)])} && (!has(c.volumeMounts) || size(c.volumeMounts) == 0))`
    : "";
  const requirements = [
    `has(object.spec.runtimeClassName) && object.spec.runtimeClassName == ${JSON.stringify(t.runtimeClassName)}`,
    "has(object.spec.automountServiceAccountToken) && !object.spec.automountServiceAccountToken",
    // Scheduler binding uses the binding subresource. Ordinary updates may
    // preserve its existing assignment, but cannot choose a node.
    "!has(object.spec.nodeName) || (oldObject != null && has(oldObject.spec.nodeName) && object.spec.nodeName == oldObject.spec.nodeName)",
    "has(object.spec.activeDeadlineSeconds) && object.spec.activeDeadlineSeconds > 0",
    "!has(object.spec.securityContext) || !has(object.spec.securityContext.sysctls) || size(object.spec.securityContext.sysctls) == 0",
    ...["seccompProfile", "appArmorProfile"].flatMap((profile) => [
      `!has(object.spec.securityContext) || !has(object.spec.securityContext.${profile}) || object.spec.securityContext.${profile}.type != 'Unconfined'`,
      `object.spec.containers.all(c, !has(c.securityContext.${profile}) || c.securityContext.${profile}.type != 'Unconfined')`,
    ]),
    "object.spec.containers.all(c, !has(c.ports) || size(c.ports) == 0)",
    "object.spec.containers.all(c, !has(c.securityContext.procMount) || c.securityContext.procMount == 'Default')",
    "object.spec.containers.all(c, has(c.resources) && has(c.resources.limits) && 'cpu' in c.resources.limits && 'memory' in c.resources.limits && 'ephemeral-storage' in c.resources.limits)",
    ...["hostNetwork", "hostPID", "hostIPC", "shareProcessNamespace"].map(
      (k) => `!has(object.spec.${k}) || !object.spec.${k}`,
    ),
    ...["initContainers", "ephemeralContainers", "imagePullSecrets"].map(
      (k) => `!has(object.spec.${k}) || size(object.spec.${k}) == 0`,
    ),
    "has(object.spec.volumes) && size(object.spec.volumes) == 2 && object.spec.volumes.exists(v, v.name == 'workspace') && object.spec.volumes.all(v, (v.name == 'workspace' && has(v.persistentVolumeClaim) && v.persistentVolumeClaim.claimName == object.metadata.name + '-workspace') || (v.name == 'tmp' && has(v.emptyDir) && has(v.emptyDir.sizeLimit)))",
    `object.spec.containers.exists(c, c.name == 'workload') && object.spec.containers.all(c, (c.name == 'workload' && c.image == ${workload} && !has(c.args))${forwarder})`,
    "object.spec.enableServiceLinks == false && object.spec.containers.all(c, !has(c.command) && !has(c.lifecycle))",
    "object.spec.containers.all(c, !has(c.env) && !has(c.envFrom) && !has(c.volumeDevices) && has(c.securityContext) && has(c.securityContext.allowPrivilegeEscalation) && !c.securityContext.allowPrivilegeEscalation && (!has(c.securityContext.privileged) || !c.securityContext.privileged) && c.securityContext.runAsNonRoot == true && has(c.securityContext.runAsUser) && c.securityContext.runAsUser > 0 && has(c.securityContext.readOnlyRootFilesystem) && c.securityContext.readOnlyRootFilesystem && 'ALL' in c.securityContext.capabilities.drop && !has(c.securityContext.capabilities.add))",
  ];
  return {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicy",
    metadata: { name: "sandbox-" + t.namespace },
    spec: {
      failurePolicy: "Fail",
      matchConstraints: {
        resourceRules: [
          {
            apiGroups: [""],
            apiVersions: ["v1"],
            operations: ["CREATE", "UPDATE"],
            resources: ["pods", "pods/ephemeralcontainers"],
          },
        ],
      },
      matchConditions: [
        {
          name: "workload-namespace",
          expression: `request.namespace == ${JSON.stringify(t.namespace)}`,
        },
      ],
      validations: requirements.map((expression) => ({ expression })),
    },
  };
}

export function admissionBinding(t: PoolTemplate) {
  const name = admissionPolicy(t).metadata.name;
  return {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicyBinding",
    metadata: { name },
    spec: { policyName: name, validationActions: ["Deny"] },
  };
}

// The simulator accepts the exact generated spec, with no injection points.
export function admitPod(t: PoolTemplate, pod: WorkloadPod) {
  const expected = workloadPod(t, pod.metadata.name, pod.metadata.name + "-workspace");
  if (pod.metadata.namespace !== t.namespace || !isDeepStrictEqual(pod.spec, expected.spec))
    throw new Error("Pod fails sandbox admission");
}
