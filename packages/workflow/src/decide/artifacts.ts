import type {
  AgentStage,
  ErrorInfo,
  EvidenceRef,
  StageInstance,
  Usage,
} from "@agentrail/contracts";
import { type ArtifactManifest, validate, validateRef } from "@agentrail/contracts";
import { attachmentBytes, attachmentCount, attachmentFormat, replyFiles } from "../attachments.ts";
import { canonical, gitChangeHash, hashBytes } from "../canonical.ts";
import { artifactProblem } from "../cel.ts";
import type { CompiledWorkflow } from "../compile.ts";
import type { BlobStore, ProducedArtifact, TriageResult } from "../contract.ts";
import { loopOutput } from "../loop.ts";
import { checkTaskList, TASKS_TYPE } from "../spawn.ts";
import { spawnOutputSensitivity } from "../spawn-inputs.ts";
import {
  currentChange,
  latestPull,
  REVIEW_RESPONSE,
  REVIEW_RESPONSE_BYTES,
  type RunView,
  TRANSCRIPT_TYPE,
} from "../state.ts";
import { type DecisionContext, emit, refuse, stageDef } from "./context.ts";

/** Enable only after peers and replay support @2. The transaction-scoped
 * recorder resolves the verified, staged manifest and claims both hashes. */
export const restrictedArtifactId = (
  commandKey: string,
  stage: StageInstance,
  slot: RestrictedArtifact["slot"],
) => `art_${hashBytes(canonical({ commandKey, stage, slot })).slice(7)}`;

export interface RestrictedArtifactRecorder {
  /** Register the public hash and check derivations in the same transaction. */
  registerNormal(manifest: ArtifactManifest): boolean;
  claim(
    manifest: ArtifactManifest,
    slot: RestrictedArtifact["slot"],
  ): RestrictedArtifact | undefined;
}
function emitArtifact(m: DecisionContext, { manifest }: { manifest: ArtifactManifest }) {
  const recorder = m.deps.restrictedRecorder;
  if (!recorder || manifest.sensitivity !== "restricted") {
    if (recorder && !recorder.registerNormal(manifest)) return refuse("conflict", "conflict");
    emit(m, "artifact.recorded", { manifest });
    return;
  }
  const stage = stageDef(m, manifest.producedBy.stage.id);
  const slot =
    manifest.type === TRANSCRIPT_TYPE
      ? "transcript"
      : stage?.kind === "agent"
        ? stage.outputs.indexOf(manifest.name)
        : -1;
  if (slot === -1) refuse("conflict", "conflict");
  const handle = recorder.claim(manifest, slot);
  if (
    !handle ||
    !validRestrictedArtifact(handle) ||
    handle.slot !== slot ||
    handle.blob.sha256 !== manifest.hash ||
    handle.runId !== manifest.producedBy.runId ||
    canonical(handle.stage) !== canonical(manifest.producedBy.stage) ||
    handle.kind !== manifest.type ||
    handle.manifestBlob.sha256 !== hashBytes(manifestBytes(manifest, handle.blob.sizeBytes))
  )
    return refuse("conflict", "conflict");
  // The current decision uses its already verified manifest. Only the handle
  // enters the durable fact list; replay resolves the pinned slot independently.
  emit(m, "artifact.recorded", { manifest });
  const fact = m.facts[m.facts.length - 1]!;
  fact.typeVersion = 2;
  fact.payload = { ...handle };
}

/**
 * An attempt's transcript, as evidence of the stage (never one of the run's named artifacts).
 * The catalog has no transcript field on `stage.completed`, so it is an `artifact.recorded` of
 * type `harness/transcript`, restricted, that the server lists as the stage's transcript.
 */
export function recordTranscript(
  m: DecisionContext,
  stage: StageInstance,
  transcript: EvidenceRef | undefined,
) {
  if (transcript === undefined) return;
  emitArtifact(m, {
    manifest: {
      hash: transcript.hash,
      name: "transcript",
      type: TRANSCRIPT_TYPE,
      schemaVersion: 1,
      producedBy: { runId: m.s.runId, stage },
      derivedFrom: [],
      sizeBytes: 0,
      sensitivity: "restricted",
      mediaType: transcript.mediaType ?? "application/x-ndjson",
      createdAt: m.iso,
    },
  });
}

export function stageCompleted(
  m: DecisionContext,
  stage: StageInstance,
  outcome: "succeeded" | "failed" | "canceled",
  usage?: Usage,
  error?: ErrorInfo,
  resume?: string,
) {
  emit(m, "stage.completed", {
    runId: m.s.runId,
    stage,
    outcome,
    ...(usage === undefined ? {} : { usage }),
    ...(error === undefined ? {} : { error }),
    ...(resume === undefined ? {} : { resume }),
  });
}

const RISK = new Set(["low", "medium", "high"]);

export function triageOf(content: unknown): TriageResult | undefined {
  if (typeof content !== "object" || content === null) return undefined;
  const t = content as Record<string, unknown>;
  if (typeof t.class !== "string" || typeof t.summary !== "string" || !RISK.has(String(t.risk)))
    return undefined;
  return t as unknown as TriageResult;
}

function pushRefFor(runId: string, stageId: string) {
  return `refs/heads/factory/${runId}/${stageId}`;
}

export function reviewOutput(view: RunView, stage: AgentStage, config: CompiledWorkflow) {
  const cur = view.current;
  // A ready attempt persisted by an older coordinator carries the decision on the attempt.
  const legacy =
    cur.kind === "agent" &&
    cur.stage.id === stage.id &&
    cur.feedback?.cause === "changes_requested" &&
    currentChange(view)?.stage.id === stage.id;
  if ((!view.reviewFeedback?.[stage.id] && !legacy) || pullNumberOf(view) === undefined)
    return undefined;
  const declared = config.definition.spec.artifacts ?? {};
  const existing = stage.outputs.find((name) => declared[name]?.type === REVIEW_RESPONSE.type);
  if (existing) return { ...REVIEW_RESPONSE, name: existing };
  let name: string = REVIEW_RESPONSE.name;
  for (let i = 2; Object.hasOwn(declared, name); i++) name = `${REVIEW_RESPONSE.name}_${i}`;
  return { ...REVIEW_RESPONSE, name };
}

/** Checks a submission against the stage's declared outputs. Returns why it is invalid, if it is. */
export function invalidOutputs(
  m: DecisionContext,
  stage: AgentStage,
  artifacts: ProducedArtifact[],
  response: ReturnType<typeof reviewOutput>,
  ref = pushRefFor(m.s.runId, stage.id),
): string | undefined {
  const decls = { ...m.config.definition.spec.artifacts };
  const outputs = [...stage.outputs];
  const names = artifacts.map((a) => a.name);
  const primary = outputs.length === 1 && outputs[0];
  if (primary && decls[primary]?.type === "meta/thread_action") {
    const intent = artifacts.find((a) => a.name === primary);
    const files = intent && replyFiles(m.deps.contents.get(intent.hash));
    if (files === null) return "invalid reply files";
    if (files?.outputs.length) {
      const fields = decls[primary].schema?.properties;
      if (!fields?.files || !fields.share) return "the reply must declare files and share";
      if (spawnOutputSensitivity(m.s.inputs, decls[primary].sensitivity) === "restricted")
        return "restricted replies require declared attachments";
      for (const { name, type } of files.outputs) {
        if (Object.hasOwn(decls, name) || !names.includes(name))
          return "missing or conflicting reply file";
        decls[name] = { type };
        outputs.push(name);
      }
    }
  }
  if (response && !names.includes(response.name)) return "the review needs a written response";
  let count = 0;
  let produced = 0;
  for (const out of outputs) {
    const format = attachmentFormat(decls[out]?.type ?? "");
    if (format) {
      count++;
      const file = artifacts.find((a) => a.name === out);
      if (file && ++produced > attachmentCount) return "too many supplementary files";
      if (
        file &&
        (file.git ||
          file.mediaType !== format.mediaType ||
          !Number.isSafeInteger(file.sizeBytes) ||
          !file.sizeBytes ||
          file.sizeBytes < 1 ||
          file.sizeBytes > attachmentBytes)
      )
        return "invalid supplementary file";
    } else if (!names.includes(out)) return `the stage must submit ${out}`;
  }
  if (count && count === outputs.length) return "supplementary files need a primary output";
  for (const a of artifacts) {
    if (a.name === response?.name) {
      if (
        a.type !== REVIEW_RESPONSE.type ||
        !Number.isSafeInteger(a.sizeBytes) ||
        a.sizeBytes === undefined ||
        a.sizeBytes <= 0 ||
        a.sizeBytes > REVIEW_RESPONSE_BYTES ||
        names.filter((n) => n === a.name).length !== 1
      )
        return "invalid review response";
      continue;
    }
    if (!outputs.includes(a.name)) return `${a.name} isn't one of the stage's outputs`;
    if (names.filter((n) => n === a.name).length > 1) return `${a.name} was submitted twice`;
    const decl = decls[a.name];
    if (decl && decl.type !== a.type) return `${a.name} must be ${decl.type}, not ${a.type}`;
    if (a.type === "git/change") {
      if (!a.git) return `${a.name} has no git pointer`;
      if (gitChangeHash(a.git) !== a.hash) return `${a.name}'s hash doesn't match its commits`;
      if (a.git.ref !== ref)
        return `${a.name} was pushed to ${a.git.ref}, not the stage's own branch`;
      if (m.s.workItem.repo !== undefined && a.git.repo !== m.s.workItem.repo)
        return `${a.name} is in ${a.git.repo}, not ${m.s.workItem.repo}`;
    }
    if (a.type === "factory/triage" && !triageOf(m.deps.contents.get(a.hash)))
      return `${a.name} isn't a readable triage result`;
    if (a.type === TASKS_TYPE) {
      // What a spawn stage will plan from: refused here, while the agent can still fix it.
      const list = checkTaskList(m.deps.contents.get(a.hash));
      if (!list.ok) return `${a.name} isn't a valid task list (${list.problems[0]})`;
    }
    // JSON content CEL couldn't bind as the declared schema says: refused here, at the stage
    // that wrote it, rather than left for the expressions that read it to fail.
    // JSON the engine didn't load (unreadable, or over its size cap) is refused too: unchecked,
    // it would bind nothing and fail every expression that reads it. Other media types aren't
    // read as JSON, so their schema isn't checked here.
    const content = m.deps.contents.get(a.hash);
    if (decl?.schema !== undefined && content === undefined && a.mediaType === "application/json")
      return `${a.name} isn't readable JSON of at most 256 KiB`;
    if (decl?.schema !== undefined && content !== undefined) {
      const problem = artifactProblem(a.name, content, decl.schema);
      if (problem) return problem;
    }
  }
  return undefined;
}

export function recordArtifact(
  m: DecisionContext,
  a: ProducedArtifact,
  stage: StageInstance,
  derivedFrom: string[],
) {
  const prev = m.s.artifacts[a.name];
  if (prev?.hash === a.hash) {
    // A reviewer may receive an explanation with the same code. The new submission
    // supersedes the previous review round even when the two head hashes match.
    for (const approval of Object.values(m.s.approvals)) {
      if (approval.status !== "open" || !approval.guidance?.length) continue;
      const stale = approval.bindsTo.find((b) => b.name === a.name && b.hash === a.hash);
      if (stale)
        emit(m, "approval.invalidated", {
          runId: m.s.runId,
          approvalId: approval.approvalId,
          cause: "new_artifact_version",
          stale,
          currentHash: a.hash,
        });
    }
    return;
  }
  const decl = m.config.definition.spec.artifacts?.[a.name];
  emitArtifact(m, {
    manifest: {
      hash: a.hash,
      name: a.name,
      type: a.type,
      schemaVersion: 1,
      producedBy: { runId: m.s.runId, stage },
      derivedFrom,
      ...(prev ? { supersedes: prev.hash } : {}),
      sizeBytes: a.sizeBytes ?? 0,
      sensitivity: spawnOutputSensitivity(m.s.inputs, decl?.sensitivity),
      ...(a.mediaType === undefined ? {} : { mediaType: a.mediaType }),
      ...(a.git
        ? {
            git: {
              repo: a.git.repo,
              commit: a.git.headSha,
              branch: a.git.ref.replace(/^refs\/heads\//, ""),
              baseRef: a.git.baseRef,
              baseCommit: a.git.baseSha,
            },
          }
        : {}),
      createdAt: m.iso,
    },
  });
  if (!prev) return;
  // A new version strikes out the decisions made on the old one.
  for (const approval of Object.values(m.s.approvals)) {
    if (approval.status !== "open" && approval.status !== "satisfied") continue;
    const stale = approval.bindsTo.find((b) => b.name === a.name && b.hash === prev.hash);
    if (!stale) continue;
    emit(m, "approval.invalidated", {
      runId: m.s.runId,
      approvalId: approval.approvalId,
      cause: "new_artifact_version",
      stale,
      currentHash: a.hash,
    });
  }
}

export function inputHashes(m: DecisionContext, stage: AgentStage): string[] {
  const out: string[] = [...(m.s.loop?.inputHashes ?? [])];
  for (const ref of stage.inputs ?? []) {
    const a = loopOutput(m.s, ref);
    if (a) out.push(a.hash);
  }
  return [...new Set(out)];
}

/** The pull request the run opened, from its effects. */
export function pullNumberOf(view: RunView): number | undefined {
  return latestPull(view)?.number;
}

function manifestBytes(manifest: ArtifactManifest, sizeBytes: number) {
  return canonical(
    manifest.type === TRANSCRIPT_TYPE && manifest.sizeBytes === 0
      ? { ...manifest, sizeBytes }
      : manifest,
  );
}

/** Stage both immutable blobs under the publisher's hash reservations. The
 * coordinator calls this before append and checks the pinned output slot again
 * in the command transaction. Legacy transcripts recorded size zero. */
export async function prepareRestrictedArtifact(
  blobs: BlobStore,
  manifest: ArtifactManifest,
  binding: {
    artifactId: string;
    runId: string;
    stage: StageInstance;
    kind: string;
    slot: number | "transcript" | "control_transcript";
  },
) {
  const { artifactId, runId, stage, kind, slot } = binding;
  if (
    !validate("ArtifactManifest", manifest).ok ||
    manifest.sensitivity !== "restricted" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(artifactId) ||
    runId !== manifest.producedBy.runId ||
    canonical(stage) !== canonical(manifest.producedBy.stage) ||
    kind !== manifest.type ||
    !(typeof slot === "number"
      ? Number.isSafeInteger(slot) && slot >= 0
      : slot === "control_transcript" || (slot === "transcript" && kind === TRANSCRIPT_TYPE))
  )
    throw new Error("invalid artifact binding");
  const mediaType = manifest.git
    ? "application/json"
    : kind === TRANSCRIPT_TYPE
      ? "application/x-ndjson"
      : "application/octet-stream";
  if (!/^[a-z0-9][a-z0-9.+_-]*\/[a-z0-9][a-z0-9.+_-]*$/i.test(mediaType))
    throw new Error("invalid artifact media type");
  if (manifest.git) {
    const { repo, commit, baseCommit } = manifest.git;
    const pointer = canonical({ repo, commit, baseCommit });
    if (
      hashBytes(pointer) !== manifest.hash ||
      (await blobs.put(pointer, mediaType)) !== manifest.hash
    )
      throw new Error("invalid git pointer");
  }
  const body = await blobs.get(manifest.hash);
  if (
    !body ||
    hashBytes(body.content) !== manifest.hash ||
    body.content.length > 256 * 1024 * 1024 ||
    (!manifest.git &&
      body.content.length !== manifest.sizeBytes &&
      !(kind === TRANSCRIPT_TYPE && manifest.sizeBytes === 0))
  )
    throw new Error("invalid artifact content");
  const bytes = new TextEncoder().encode(manifestBytes(manifest, body.content.length));
  const sha256 = await blobs.put(bytes, "application/json");
  const stored = await blobs.get(sha256);
  if (
    hashBytes(bytes) !== sha256 ||
    !stored ||
    stored.mediaType !== "application/json" ||
    hashBytes(stored.content) !== sha256
  )
    throw new Error("invalid manifest blob");
  return {
    type: "artifact.recorded",
    typeVersion: 2,
    payload: {
      artifactId,
      runId,
      stage,
      kind,
      slot,
      sensitivity: "restricted",
      blob: { sha256: manifest.hash, sizeBytes: body.content.length, mediaType },
      manifestBlob: { sha256, sizeBytes: bytes.length, mediaType: "application/json" },
    },
  } as const;
}

export type RestrictedArtifact = Awaited<ReturnType<typeof prepareRestrictedArtifact>>["payload"];
/** Validate the handle independently of the private manifest, including on
 * replay after deletion. The recorder additionally verifies the staged bytes. */
export function validRestrictedArtifact(value: unknown): value is RestrictedArtifact {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const closed = (o: Record<string, unknown>, required: string[]) =>
    Object.keys(o).length === required.length && required.every((k) => Object.hasOwn(o, k));
  function blob(value: unknown, manifest: boolean) {
    if (!value || typeof value !== "object") return false;
    const b = value as Record<string, unknown>;
    return (
      closed(b, ["sha256", "sizeBytes", "mediaType"]) &&
      typeof b.sha256 === "string" &&
      /^sha256:[a-f0-9]{64}$/.test(b.sha256) &&
      Number.isSafeInteger(b.sizeBytes) &&
      Number(b.sizeBytes) >= 0 &&
      Number(b.sizeBytes) <= 256 * 1024 * 1024 &&
      typeof b.mediaType === "string" &&
      (manifest
        ? b.mediaType === "application/json"
        : /^[a-z0-9][a-z0-9.+_-]*\/[a-z0-9][a-z0-9.+_-]*$/i.test(b.mediaType))
    );
  }
  return (
    closed(v, [
      "artifactId",
      "runId",
      "stage",
      "kind",
      "slot",
      "sensitivity",
      "blob",
      "manifestBlob",
    ]) &&
    typeof v.artifactId === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v.artifactId) &&
    typeof v.runId === "string" &&
    /^r_[A-Za-z0-9]{1,40}$/.test(v.runId) &&
    validateRef(
      "https://schemas.agentrail.co/factory/v1beta1/artifact-manifest.schema.json#/$defs/StageInstance",
      v.stage,
    ).ok &&
    typeof v.kind === "string" &&
    /^[a-z][a-z0-9_]*\/[a-z][a-z0-9_]*$/.test(v.kind) &&
    v.sensitivity === "restricted" &&
    ((Number.isSafeInteger(v.slot) && Number(v.slot) >= 0) ||
      (v.kind === TRANSCRIPT_TYPE && v.slot === "transcript") ||
      v.slot === "control_transcript") &&
    blob(v.blob, false) &&
    blob(v.manifestBlob, true)
  );
}

/** Execution linkage after collection: the slot refers to the pinned workflow's
 * declaration. All byte-dependent git or manifest details require hydration. */
export function restrictedArtifactReplay(
  handle: RestrictedArtifact,
  config: CompiledWorkflow,
  occurredAt: string,
) {
  const stage = config.definition.spec.stages.find((s) => s.id === handle.stage.id);
  const name =
    typeof handle.slot === "number"
      ? stage?.kind === "agent"
        ? stage.outputs[handle.slot]
        : undefined
      : handle.slot;
  if (!name) throw new Error("invalid restricted artifact slot");
  return {
    name,
    type: handle.kind,
    hash: handle.blob.sha256,
    sizeBytes: handle.blob.sizeBytes,
    mediaType: handle.blob.mediaType,
    stage: handle.stage,
    recordedAt: occurredAt,
  };
}

/** Resolve a private manifest only after checking both exact references. A
 * live hash on another reference cannot make this object's expired link live. */
export async function hydrateRestrictedArtifact(
  handle: RestrictedArtifact,
  blobs: Pick<BlobStore, "get">,
  allowed: (handle: RestrictedArtifact) => Promise<boolean>,
) {
  if (!validRestrictedArtifact(handle) || !(await allowed(handle))) return;
  const [body, stored] = await Promise.all([
    blobs.get(handle.blob.sha256),
    blobs.get(handle.manifestBlob.sha256),
  ]);
  if (
    !body ||
    !stored ||
    stored.mediaType !== "application/json" ||
    body.content.length !== handle.blob.sizeBytes ||
    stored.content.length !== handle.manifestBlob.sizeBytes ||
    hashBytes(body.content) !== handle.blob.sha256 ||
    hashBytes(stored.content) !== handle.manifestBlob.sha256
  )
    throw new Error("restricted artifact unavailable");
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stored.content));
  } catch {
    throw new Error("restricted artifact unavailable");
  }
  const checked = validate("ArtifactManifest", parsed);
  if (!checked.ok) throw new Error("invalid restricted manifest");
  const m = checked.value;
  if (
    m.sensitivity !== "restricted" ||
    m.hash !== handle.blob.sha256 ||
    m.type !== handle.kind ||
    m.producedBy.runId !== handle.runId ||
    canonical(m.producedBy.stage) !== canonical(handle.stage) ||
    hashBytes(canonical(m)) !== handle.manifestBlob.sha256 ||
    (m.git
      ? hashBytes(
          canonical({ repo: m.git.repo, commit: m.git.commit, baseCommit: m.git.baseCommit }),
        ) !== m.hash
      : m.sizeBytes !== body.content.length)
  )
    throw new Error("invalid restricted manifest");
  return (await allowed(handle)) ? { content: body.content, manifest: m } : undefined;
}
