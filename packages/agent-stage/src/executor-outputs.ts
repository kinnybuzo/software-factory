import type { AgentStageOutcome, ProducedArtifact } from "@agentrail/workflow";
import { attachmentCount, matchesAttachment, replyFiles } from "@agentrail/workflow";
import { fail, messageOf, ok, type Step } from "./errors.ts";
import type { Attempt } from "./executor-attempt.ts";
import { changedPaths, head, REPO_DIR } from "./git.ts";
import { gitChangeHash, sha256Ref } from "./hash.ts";
import {
  checkQuestion,
  checkTasks,
  checkTriage,
  MAX_OUTPUT_BYTES,
  NO_OP_FILE,
  type PlannedOutput,
  planOutputs,
  QUESTION_FILE,
  type QuestionOutput,
  storedTasks,
  triageJson,
} from "./outputs.ts";
import { commitMessage } from "./prompt.ts";

export async function readOutput(
  this: Attempt,
  path: string,
  maxBytes = MAX_OUTPUT_BYTES,
): Promise<Uint8Array | undefined> {
  const sandbox = this.sandbox;
  if (!sandbox) return undefined;
  try {
    return await this.forWork(sandbox).files.read(`${REPO_DIR}/${path}`, maxBytes + 1);
  } catch {
    return undefined;
  }
}

export async function collect(this: Attempt): Promise<Step<Collected>> {
  const problems: string[] = [];
  const contents: Collected["contents"] = [];
  const parseStructured = this.structuredOutputParser();
  // Precedence: question.json > no-op.md > stage outputs.
  const questionBytes = await this.readOutput(QUESTION_FILE);
  if (questionBytes !== undefined) {
    if (questionBytes.byteLength > MAX_OUTPUT_BYTES) {
      return ok({
        problems: [],
        contents: [],
        questionProblems: [`\`${QUESTION_FILE}\` is larger than ${MAX_OUTPUT_BYTES} bytes.`],
      });
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(questionBytes);
    } catch {
      return ok({
        problems: [],
        contents: [],
        questionProblems: [`\`${QUESTION_FILE}\` is not UTF-8 text.`],
      });
    }
    const parsed = parseStructured(text, "question");
    if (!parsed.ok) {
      return ok({
        problems: [],
        contents: [],
        questionProblems: [`\`${QUESTION_FILE}\` ${parsed.problem}.`],
      });
    }
    const checked = checkQuestion(parsed.value);
    if (!checked.ok) {
      return ok({
        problems: [],
        contents: [],
        questionProblems: checked.problems.map((p) => `\`${QUESTION_FILE}\`: ${p}.`),
      });
    }
    return ok({ problems: [], contents: [], question: checked.value });
  }
  const noOpBytes = await this.readOutput(NO_OP_FILE);
  if (noOpBytes && noOpBytes.byteLength > MAX_OUTPUT_BYTES) {
    return ok({
      problems: [`\`${NO_OP_FILE}\` is larger than ${MAX_OUTPUT_BYTES} bytes.`],
      contents,
    });
  }
  const noOp = noOpBytes ? this.guard.redact(new TextDecoder().decode(noOpBytes)).trim() : "";
  const responding = this.outputs.some((o) => o.type === "text/review_response");
  if (noOp && !responding) return ok({ problems: [], contents: [], noOp: noOp.slice(0, 4000) });
  let count = 0;
  const outputs = [...this.outputs];
  for (const output of outputs) {
    if (output.kind === "change") {
      const git = this.git;
      if (!git) return fail("internal_error", "no checkout", false);
      const changed = await changedPaths(git, this.setupDirectories);
      if (!changed.ok) return changed;
      const current = await head(git);
      if (!current.ok) return current;
      // A redelivery can find the first attempt's completed change already at its ref.
      // Feedback and answered questions still require work beyond that checkpoint.
      const baseline =
        this.request.resume || this.request.feedback || this.request.answer
          ? this.checkedOut?.start
          : this.request.repo.baseSha;
      if (
        changed.value.length === 0 &&
        current.value === baseline &&
        !(responding && current.value !== this.request.repo.baseSha)
      ) {
        problems.push(
          `\`${output.name}\`: you made no changes to the repository. Make the change, or write why nothing needs doing to \`${NO_OP_FILE}\`.`,
        );
      }
      continue;
    }
    const file = output.file as string;
    const maxBytes = output.maxBytes ?? MAX_OUTPUT_BYTES;
    const bytes = await this.readOutput(file, maxBytes);
    if (output.kind === "attachment") {
      if (!bytes) {
        if (!this.outputs.includes(output))
          problems.push(`Missing file ${file} listed in the answer.`);
        continue;
      }
      if (++count > attachmentCount) {
        problems.push(`Return at most ${attachmentCount} supplementary files.`);
        break;
      }
      if (!matchesAttachment(output.type, bytes)) {
        problems.push(`${file} is too large, empty or has the wrong file signature.`);
        continue;
      }
      const content = output.mediaType?.startsWith("text/")
        ? this.guard.redact(new TextDecoder().decode(bytes))
        : bytes;
      contents.push({ output, content });
      continue;
    }
    if (!bytes) {
      problems.push(`\`${output.name}\`: \`${file}\` is missing.`);
      continue;
    }
    if (bytes.byteLength > maxBytes) {
      problems.push(`\`${output.name}\`: \`${file}\` is larger than ${maxBytes} bytes.`);
      continue;
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      problems.push(`\`${output.name}\`: \`${file}\` is not UTF-8 text.`);
      continue;
    }
    if (output.kind !== "triage" && output.format !== "tasks") {
      let redacted = this.guard.redact(text);
      if (redacted.trim() === "") {
        problems.push(`\`${output.name}\`: \`${file}\` is empty.`);
        continue;
      }
      if (output.type === "meta/thread_action" && this.outputs.length === 1) {
        const parsed = parseStructured(text, "reply");
        if (!parsed.ok) {
          problems.push(`${file} ${parsed.problem}.`);
          continue;
        }
        redacted = JSON.stringify(parsed.value);
        const files = replyFiles(parsed.value);
        if (files === null)
          problems.push(
            "Return a JSON answer with unique filenames and a share list drawn from those files.",
          );
        else if (files) {
          const plan = planOutputs([output, ...files.outputs]);
          if (!plan.ok) problems.push("Use filenames distinct from the answer.");
          else outputs.push(...plan.value.slice(1));
        }
      }
      contents.push({ output, content: redacted });
      continue;
    }
    const parsed = parseStructured(text, output.kind === "triage" ? "triage" : "tasks");
    if (!parsed.ok) {
      problems.push(`\`${output.name}\`: \`${file}\` ${parsed.problem}.`);
      continue;
    }
    if (output.kind === "triage") {
      const checked = checkTriage(parsed.value);
      if (!checked.ok) {
        problems.push(...checked.problems.map((p) => `\`${output.name}\`: ${p}.`));
        continue;
      }
      contents.push({ output, content: triageJson(checked.value) });
    } else {
      // A spawn stage's task list (P2-40b, P2-49): checked whole before it is submitted, so a
      // list the coordinator would refuse is fixed in the follow-up turn instead.
      const checked = checkTasks(parsed.value);
      if (!checked.ok) {
        problems.push(...checked.problems.map((p) => `\`${output.name}\`: ${p}.`));
        continue;
      }
      // The limit holds for the bytes the artifact stores, which the coordinator reads, not
      // only for the file as written (P2-F81): a list too large as stored is fixed in the
      // follow-up turn, never submitted for the coordinator to find unreadable.
      const stored = storedTasks(checked.value);
      if (!stored.ok) {
        problems.push(...stored.problems.map((p) => `\`${output.name}\`: ${p}.`));
        continue;
      }
      contents.push({ output, content: stored.value });
    }
  }
  return ok({ problems, contents });
}

export async function finish(this: Attempt, collected: Collected): Promise<AgentStageOutcome> {
  const { request } = this;
  if (this.reason) return this.stopped();
  const refused = await this.refusedPushes();
  if (!refused.ok) return this.failedWithEvidence(refused.error);
  if (collected.noOp !== undefined) {
    const transcript = await this.transcript();
    return {
      kind: "no_op",
      reason: collected.noOp,
      usage: this.usage(),
      ...(transcript ? { transcript } : {}),
    };
  }
  this.setStep("store outputs");
  const artifacts: ProducedArtifact[] = [];
  for (const { output, content } of collected.contents) {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    let hash: string;
    try {
      hash = await this.blobs.put(bytes, output.mediaType as string);
    } catch (error) {
      return this.failedWithEvidence({
        code: "blob_store_failed",
        message: `can't store ${output.name}: ${messageOf(error)}`,
        retryable: true,
      });
    }
    if (hash !== sha256Ref(bytes)) {
      return this.failedWithEvidence({
        code: "blob_store_failed",
        message: `the blob store returned ${hash} for ${output.name}, not its SHA-256`,
        retryable: false,
      });
    }
    artifacts.push({
      name: output.name,
      type: output.type,
      hash,
      ...(output.mediaType ? { mediaType: output.mediaType } : {}),
      sizeBytes: bytes.byteLength,
    });
  }
  const change = this.outputs.find((o) => o.kind === "change");
  if (change && request.pushRef) {
    const pushed = await this.pushChange(commitMessage(request, this.summary, this.guard.redact));
    if (this.halt.signal.aborted) return { kind: "canceled", usage: this.usage() };
    if (!pushed.ok) return this.failedWithEvidence(pushed.error, true);
    if (!pushed.value) {
      return this.failedWithEvidence({
        code: "output_invalid",
        message: "the change has no commits",
        retryable: false,
      });
    }
    const git = {
      repo: request.repo.slug,
      ref: request.pushRef,
      baseRef: request.repo.baseRef,
      baseSha: request.repo.baseSha,
      headSha: pushed.value.headSha,
    };
    artifacts.push({ name: change.name, type: change.type, hash: gitChangeHash(git), git });
  }
  // Ordered as the stage listed its outputs.
  if (change)
    artifacts.sort(
      (a, b) =>
        this.outputs.findIndex((o) => o.name === a.name) -
        this.outputs.findIndex((o) => o.name === b.name),
    );
  const resume = await this.resumeBundle();
  const transcript = await this.transcript();
  return {
    kind: "submitted",
    artifacts,
    usage: this.usage(),
    ...(this.summary ? { summary: this.summary } : {}),
    ...(transcript ? { transcript } : {}),
    ...(resume ? { resume } : {}),
  };
}

export type Collected = {
  problems: string[];
  contents: { output: PlannedOutput; content: string | Uint8Array }[];
  noOp?: string;
  question?: QuestionOutput;
  questionProblems?: string[];
};
