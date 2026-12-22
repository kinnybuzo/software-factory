/**
 * The outputs a stage asks for, where the agent writes them, and how they
 * are checked. Content outputs are files in `.factory-out/` in the checkout
 * (excluded from git); a `git/change` is the checkout itself.
 *
 * Precedence when several files exist after a turn:
 * 1. `.factory-out/question.json` wins over `.factory-out/no-op.md` and stage
 *    outputs (outputs written alongside a question are ignored; the next
 *    attempt redoes them with the answer).
 * 2. `.factory-out/no-op.md` wins over stage outputs.
 * 3. The stage's declared outputs.
 *
 * Wave 4 (P2-40b): a `factory/tasks` output is a task list for a `spawn` stage (`SpawnTaskList`
 * in work-item.schema.json), written as one JSON object to `.factory-out/<name>.json`. It is
 * collected like a text output (the file's bytes, redacted), marked `format: "tasks"`;
 * `checkTasks` says what is wrong with a parsed list in sentences the agent can act on, and
 * `tasksJson` is the list as the artifact stores it. The coordinator checks the list again when
 * the attempt reports and when the spawn stage plans from it, so a list nobody checked here still
 * creates nothing it shouldn't.
 *
 * The coordinator reads at most `TASKS_BYTES` of a task list, and that limit is on the bytes the
 * artifact stores, not only on the file the agent wrote (P2-F81): `storedTasks` is the list as
 * stored, or the sentence that says it is too large, so no list is submitted that the coordinator
 * would then find unreadable.
 */
import type { Identifier, RiskTier, SpawnTask } from "@agentrail/contracts";
import {
  attachmentBytes,
  attachmentFormat,
  checkTaskList,
  REVIEW_RESPONSE,
  REVIEW_RESPONSE_BYTES,
  SPAWN_LIMITS,
  TASKS_BYTES,
  TASKS_MEDIA_TYPE,
  TASKS_TYPE,
  type TriageResult,
  taskListJson,
} from "@agentrail/workflow";
import { fail, ok, type Step } from "./errors.ts";
import { OUTPUT_DIR } from "./git.ts";

export type OutputKind = "triage" | "text" | "change" | "attachment";

export type PlannedOutput = {
  name: Identifier;
  type: string;
  kind: OutputKind;
  /** Relative to the checkout. Absent for `git/change`. */
  file?: string;
  mediaType?: string;
  maxBytes?: number;
  /**
   * What a content output holds when it isn't Markdown: `tasks`, a `factory/tasks` list as JSON
   * (`checkTasks`). Absent for every other output.
   */
  format?: "tasks";
};

/** Written by the agent when it needs an answer from the requester before continuing. */
export const QUESTION_FILE = `${OUTPUT_DIR}/question.json`;

/** Written by the agent when it decides nothing needs doing. Its content is the reason. */
export const NO_OP_FILE = `${OUTPUT_DIR}/no-op.md`;

export const TRIAGE_MEDIA_TYPE = "application/json";
export const TEXT_MEDIA_TYPE = "text/markdown; charset=utf-8";
/** The most bytes a content output may have. */
export const MAX_OUTPUT_BYTES = 1024 * 1024;
/** Limits for `.factory-out/question.json`. */
export const MAX_QUESTION_CHARS = 2000;
export const MAX_QUESTION_OPTIONS = 6;
export const MAX_OPTION_CHARS = 200;

export type QuestionOutput = {
  question: string;
  options?: string[];
};

/** The output types this executor produces. Anything else is refused before the sandbox starts. */
export function planOutputs(
  outputs: readonly { name: Identifier; type: string }[],
): Step<PlannedOutput[]> {
  const planned: PlannedOutput[] = [];
  for (const { name, type } of outputs) {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(name)) {
      return fail(
        "invalid_request",
        `output name ${JSON.stringify(name)} is not an identifier`,
        false,
      );
    }
    const format = attachmentFormat(type);
    if (format) {
      planned.push({
        name,
        type,
        kind: "attachment",
        file: `${OUTPUT_DIR}/${name}.${format.extension}`,
        mediaType: format.mediaType,
        maxBytes: attachmentBytes,
      });
    } else if (type === "factory/triage") {
      planned.push({
        name,
        type,
        kind: "triage",
        file: `${OUTPUT_DIR}/${name}.json`,
        mediaType: TRIAGE_MEDIA_TYPE,
      });
    } else if (type === TASKS_TYPE) {
      planned.push({
        name,
        type,
        kind: "text",
        format: "tasks",
        file: `${OUTPUT_DIR}/${name}.json`,
        mediaType: TASKS_MEDIA_TYPE,
        maxBytes: TASKS_BYTES,
      });
    } else if (type === "git/change") {
      planned.push({ name, type, kind: "change" });
    } else if (type.startsWith("text/")) {
      planned.push({
        name,
        type,
        kind: "text",
        file:
          type === REVIEW_RESPONSE.type
            ? `${OUTPUT_DIR}/review-response.md`
            : `${OUTPUT_DIR}/${name}.md`,
        ...(type === REVIEW_RESPONSE.type ? { maxBytes: REVIEW_RESPONSE_BYTES } : {}),
        mediaType: TEXT_MEDIA_TYPE,
      });
    } else if (/^(?:sre|perf|devops|pm|design|meta)\/[a-z0-9_.-]+$/.test(type)) {
      planned.push({
        name,
        type,
        kind: "text",
        file: `${OUTPUT_DIR}/${name}.json`,
        mediaType: TRIAGE_MEDIA_TYPE,
      });
    } else {
      return fail(
        "unsupported_output",
        `output ${name} has type ${type}; an agent stage produces factory/triage, factory/tasks, attachment/*, text/*, git/change or a domain JSON artifact`,
        false,
      );
    }
  }
  if (planned.filter((o) => o.kind === "change").length > 1) {
    return fail("unsupported_output", "an agent stage produces at most one git/change", false);
  }
  const count = planned.filter((o) => o.kind === "attachment").length;
  if (
    count &&
    (count === planned.length || new Set(planned.map((o) => o.name)).size !== planned.length)
  )
    return fail("unsupported_output", "Declare a primary output and unique output names", false);
  return ok(planned);
}

const RISKS: readonly RiskTier[] = ["low", "medium", "high"];
const TRIAGE_KEYS = new Set(["class", "risk", "summary", "profile", "duplicateOf", "question"]);

/** Checks a parsed triage result. Problems are sentences the agent can act on. */
export function checkTriage(
  value: unknown,
): { ok: true; value: TriageResult } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, problems: ["the file must hold one JSON object"] };
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!TRIAGE_KEYS.has(key)) problems.push(`"${key}" is not a triage field`);
  }
  const text = (key: string, required: boolean, max: number) => {
    const v = record[key];
    if (v === undefined) {
      if (required) problems.push(`"${key}" is required`);
      return;
    }
    if (typeof v !== "string" || v.trim() === "")
      problems.push(`"${key}" must be a non-empty string`);
    else if (v.length > max) problems.push(`"${key}" must be at most ${max} characters`);
  };
  text("class", true, 40);
  if (typeof record.class === "string" && !/^[a-z][a-z0-9_-]*$/.test(record.class)) {
    problems.push(`"class" must be a lowercase word such as bugfix, feature or docs`);
  }
  if (!RISKS.includes(record.risk as RiskTier))
    problems.push(`"risk" must be "low", "medium" or "high"`);
  text("summary", true, 4000);
  text("profile", false, 200);
  text("duplicateOf", false, 500);
  text("question", false, 2000);
  if (problems.length > 0) return { ok: false, problems };
  const result: TriageResult = {
    class: record.class as string,
    risk: record.risk as RiskTier,
    summary: (record.summary as string).trim(),
  };
  for (const key of ["profile", "duplicateOf", "question"] as const) {
    const v = record[key];
    if (typeof v === "string") result[key] = v.trim();
  }
  return { ok: true, value: result };
}

/** The JSON the triage artifact stores: fixed key order, two-space indent. */
export function triageJson(result: TriageResult): string {
  const ordered: Record<string, string> = {
    class: result.class,
    risk: result.risk,
    summary: result.summary,
  };
  if (result.profile !== undefined) ordered.profile = result.profile;
  if (result.duplicateOf !== undefined) ordered.duplicateOf = result.duplicateOf;
  if (result.question !== undefined) ordered.question = result.question;
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/**
 * Checks a parsed `factory/tasks` list whole: its fields, each task's id used once, every
 * `dependsOn` naming another task, no cycle, and no more tasks than a spawn stage may ever
 * create. Problems are sentences the agent can act on. The spawn stage's own cap and the child
 * workflow's params are checked by the coordinator, which knows them.
 */
export function checkTasks(
  value: unknown,
): { ok: true; value: SpawnTask[] } | { ok: false; problems: string[] } {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return { ok: false, problems: ['the file must hold one JSON object with a "tasks" array'] };
  const checked = checkTaskList(value, SPAWN_LIMITS.maxChildren);
  return checked.ok ? { ok: true, value: checked.tasks } : checked;
}

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/**
 * The JSON the task list artifact stores: the schema's fields in a fixed order. Indented with two
 * spaces, for a reader, wherever that is within what the coordinator reads of a task list
 * (`TASKS_BYTES`, in UTF-8 bytes). A list the indentation alone would take past that limit is
 * stored on one line instead (P2-F81): the same fields in the same order, which is about what
 * the agent's own file took. One too large even so is refused where it is collected
 * (`storedTasks`).
 */
export function tasksJson(tasks: readonly SpawnTask[]): string {
  const indented = taskListJson(tasks);
  if (utf8Bytes(indented) <= TASKS_BYTES) return indented;
  return `${JSON.stringify(JSON.parse(indented))}\n`;
}

/**
 * A checked task list as its artifact stores it (`tasksJson`), when the coordinator can read it:
 * at most `TASKS_BYTES` UTF-8 bytes of the stored JSON. The file's own size is no proof of that:
 * indentation adds to it, and so does a number written shorter than JSON stores it (`1e20`). The
 * problem is a sentence the agent can act on.
 */
export function storedTasks(
  tasks: readonly SpawnTask[],
): { ok: true; value: string } | { ok: false; problems: string[] } {
  const value = tasksJson(tasks);
  const size = utf8Bytes(value);
  if (size <= TASKS_BYTES) return { ok: true, value };
  return {
    ok: false,
    problems: [
      `the task list is ${size} bytes as it is stored (JSON on one line), and at most ${TASKS_BYTES} are read: shorten it (fewer tasks, or shorter titles, bodies and params)`,
    ],
  };
}

const QUESTION_KEYS = new Set(["question", "options"]);

/** Checks a parsed `.factory-out/question.json`. Problems are sentences the agent can act on. */
export function checkQuestion(
  value: unknown,
): { ok: true; value: QuestionOutput } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, problems: ["the file must hold one JSON object"] };
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!QUESTION_KEYS.has(key)) problems.push(`"${key}" is not a question field`);
  }
  const q = record.question;
  if (q === undefined) {
    problems.push('"question" is required');
  } else if (typeof q !== "string" || q.trim() === "") {
    problems.push('"question" must be a non-empty string');
  } else if (q.length > MAX_QUESTION_CHARS) {
    problems.push(`"question" must be at most ${MAX_QUESTION_CHARS} characters`);
  }
  let options: string[] | undefined;
  if (record.options !== undefined) {
    if (!Array.isArray(record.options)) {
      problems.push('"options" must be an array of strings');
    } else if (record.options.length > 0) {
      if (record.options.length < 2) {
        problems.push('"options" must have at least 2 items when provided');
      } else if (record.options.length > MAX_QUESTION_OPTIONS) {
        problems.push(`"options" must have at most ${MAX_QUESTION_OPTIONS} items`);
      }
      const trimmed: string[] = [];
      for (let i = 0; i < record.options.length; i++) {
        const item = record.options[i];
        if (typeof item !== "string" || item.trim() === "") {
          problems.push(`"options[${i}]" must be a non-empty string`);
        } else if (item.length > MAX_OPTION_CHARS) {
          problems.push(`"options[${i}]" must be at most ${MAX_OPTION_CHARS} characters`);
        } else {
          trimmed.push(item.trim());
        }
      }
      if (trimmed.length === record.options.length) options = trimmed;
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    value: {
      question: (q as string).trim(),
      ...(options ? { options } : {}),
    },
  };
}
