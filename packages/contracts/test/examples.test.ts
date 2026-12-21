import { describe, expect, it } from "vitest";
import {
  documentKind,
  type FactoryEvent,
  type InboxItem,
  type SchemaKind,
  type Stage,
  validate,
  type WorkflowDefinition,
} from "../src/index.ts";
import { examplesDir, isObject, type Json, listFiles, readYaml, schemaEnum } from "./support.ts";

/** Runtime records have no `kind` field, so their location says which schema applies. */
const RECORD_KINDS: ReadonlyArray<[prefix: string, kind: SchemaKind]> = [
  ["events/", "Event"],
  ["read-models/inbox-items.yaml", "InboxItem"],
  ["read-models/run-summaries.yaml", "RunSummary"],
  ["read-models/evidence-card.yaml", "EvidenceCard"],
];

interface Example {
  readonly file: string;
  readonly index: number;
  readonly kind: SchemaKind | undefined;
  readonly doc: unknown;
}

const examples: Example[] = listFiles(examplesDir, ".yaml").flatMap((file) =>
  readYaml(`${examplesDir}/${file}`).map((doc, index) => ({
    file,
    index,
    doc,
    kind: RECORD_KINDS.find(([prefix]) => file.startsWith(prefix))?.[1] ?? documentKind(doc),
  })),
);
const ofKind = <T>(kind: SchemaKind): T[] =>
  examples.filter((example) => example.kind === kind).map((example) => example.doc as T);
const named = (kind: SchemaKind): string[] =>
  ofKind<{ metadata: { name: string } }>(kind).map((doc) => doc.metadata.name);

describe("examples", () => {
  it("all validate against the schema for their kind", () => {
    expect(examples.length).toBeGreaterThan(100);
    for (const example of examples) {
      const where = `${example.file}#${example.index}`;
      expect(example.kind, `${where} has no recognizable kind`).toBeDefined();
      const result = validate(example.kind as SchemaKind, example.doc);
      expect(result.ok ? [] : result.errors, where).toEqual([]);
    }
  });

  it("include every example the Phase 0 plan asks for", () => {
    expect(named("Factory")).toEqual(["acme-web"]);
    expect(named("WorkflowTemplate").sort()).toEqual([
      "conversation.reply",
      "dev.issue-to-pr",
      "dev.split-feature",
      "devops.plan-apply",
      "meta.improve",
      "perf.optimize",
      "sre.investigate",
      "verify.pull-request",
      "web.issue-to-pr",
    ]);
    expect(named("TaskProfile")).toContain("bugfix-small");
    expect(named("Runner")).toEqual(expect.arrayContaining(["default", "bench"]));
    expect(named("Pool")).toEqual(["vpc-prod-readonly"]);
    expect(named("Gate").length).toBeGreaterThan(0);
    expect(named("ApprovalPolicy").length).toBeGreaterThan(0);
    const overlay = examples.find((example) => example.file.startsWith("overlay/.factory/"));
    expect(overlay?.doc).toMatchObject({ extends: "dev.issue-to-pr@7" });
  });

  it("cover every stage kind, event type and Inbox item kind", () => {
    const stageKinds = new Set<string>();
    const visit = (stages: readonly Stage[]): void => {
      for (const stage of stages) {
        stageKinds.add(stage.kind);
        if (stage.kind === "loop") {
          visit(stage.body);
        }
      }
    };
    for (const workflow of ofKind<WorkflowDefinition>("WorkflowTemplate")) {
      if (!("extends" in workflow)) {
        visit(workflow.spec.stages);
      }
    }
    expect([...stageKinds].sort()).toEqual([...schemaEnum("stage", "StageKind")].sort());
    const eventTypes = new Set(ofKind<FactoryEvent>("Event").map((event) => event.type));
    expect([...eventTypes].sort()).toEqual([...schemaEnum("events", "EventType")].sort());
    const inboxKinds = new Set(ofKind<InboxItem>("InboxItem").map((item) => item.kind));
    expect([...inboxKinds].sort()).toEqual([...schemaEnum("inbox-item", "InboxItemKind")].sort());
  });
});

describe("closed objects", () => {
  /** The only places a document may carry fields the schema does not name. */
  const FREE_FORM = [
    /\/with$/, // arguments for a pack's gate, resolver or effector
    /\/filter$/, // source-specific intake match fields
    /\/config$/, // sandbox adapter settings
    /\/metrics$/, // numbers a gate measured
    /^\/payload\/result$/, // what an effect returned
    /^\/spec\/params(\/|$)/, // a workflow's own parameters
  ];
  /** A gate patch in an overlay is open: its fields are checked after the merge. */
  const isGatePatch = (example: Example, pointer: string, node: Json): boolean =>
    isObject(example.doc) &&
    "extends" in example.doc &&
    /^\/spec\/gates\/[^/]+$/.test(pointer) &&
    !("kind" in node);

  it("reject an unknown field everywhere else, in every example", () => {
    let probed = 0;
    for (const example of examples) {
      const doc = structuredClone(example.doc);
      const probe = (node: unknown, pointer: string): void => {
        if (Array.isArray(node)) {
          node.forEach((item, index) => {
            probe(item, `${pointer}/${index}`);
          });
          return;
        }
        if (!isObject(node)) {
          return;
        }
        const open =
          FREE_FORM.some((pattern) => pattern.test(pointer)) || isGatePatch(example, pointer, node);
        const target = node as Record<string, unknown>;
        target.zz_unknown = 1;
        const accepted = validate(example.kind as SchemaKind, doc).ok;
        delete target.zz_unknown;
        expect(accepted, `${example.file}#${example.index}${pointer}`).toBe(open);
        probed += 1;
        for (const [key, child] of Object.entries(node)) {
          probe(child, `${pointer}/${key}`);
        }
      };
      probe(doc, "");
    }
    expect(probed).toBeGreaterThan(500);
  });

  it("reject a config document that lacks any of its four top-level fields", () => {
    for (const example of examples) {
      if (!isObject(example.doc) || !("apiVersion" in example.doc)) {
        continue;
      }
      for (const key of ["apiVersion", "kind", "metadata", "spec"]) {
        const { [key]: _removed, ...rest } = example.doc;
        const result = validate(example.kind as SchemaKind, rest);
        expect(result.ok, `${example.file} without ${key}`).toBe(false);
      }
    }
  });
});

describe("references between examples", () => {
  const sharedGates = new Set(named("Gate"));
  const sharedApprovals = new Set(named("ApprovalPolicy"));
  const profiles = new Set(named("TaskProfile"));
  const runners = new Set(named("Runner"));
  const workflows = new Set(named("WorkflowTemplate"));
  const isTemplate = (value: string): boolean => value.startsWith("{{");

  for (const workflow of ofKind<WorkflowDefinition>("WorkflowTemplate")) {
    if ("extends" in workflow) {
      continue;
    }
    it(`resolve in ${workflow.metadata.name}`, () => {
      const spec = workflow.spec;
      const gates = new Set([...Object.keys(spec.gates ?? {}), ...sharedGates]);
      const approvals = new Set([...Object.keys(spec.approvals ?? {}), ...sharedApprovals]);
      const artifacts = new Set(Object.keys(spec.artifacts ?? {}));
      const stageIds: string[] = [];
      const check = (
        set: ReadonlySet<string>,
        refs: readonly string[] | undefined,
        what: string,
      ): void => {
        for (const ref of refs ?? []) {
          expect(set.has(ref), `${what} '${ref}'`).toBe(true);
        }
      };
      const literal = (ref: string | undefined): string[] => (ref && !isTemplate(ref) ? [ref] : []);
      const visit = (stages: readonly Stage[]): void => {
        for (const stage of stages) {
          stageIds.push(stage.id);
          if ("gates" in stage) {
            check(gates, stage.gates, "gate");
          }
          if ("runner" in stage) {
            check(runners, literal(stage.runner), "runner");
          }
          switch (stage.kind) {
            case "agent":
              check(artifacts, stage.outputs, "artifact");
              check(profiles, literal(stage.profile), "profile");
              check(approvals, literal(stage.approval), "approval");
              break;
            case "gate":
              check(artifacts, stage.outputs, "artifact");
              break;
            case "approval":
              check(approvals, literal(stage.policy), "approval");
              break;
            case "effect":
              check(gates, stage.preconditions, "gate");
              break;
            case "spawn":
              check(workflows, [stage.template.split("@")[0] as string], "workflow");
              break;
            case "fanout":
              check(artifacts, stage.stage.outputs, "artifact");
              check(profiles, literal(stage.stage.profile), "profile");
              check(gates, stage.integrate?.gates, "gate");
              break;
            case "loop":
              visit(stage.body);
              break;
            default:
              break;
          }
        }
      };
      visit(spec.stages);
      expect(new Set(stageIds).size).toBe(stageIds.length);
      for (const [name, policy] of Object.entries(spec.approvals ?? {})) {
        check(artifacts, [policy.binds_to].flat(), `approval ${name} binds_to`);
      }
      for (const stage of spec.stages) {
        if (stage.kind === "agent" && stage.on_gate_fail) {
          expect(stageIds).toContain(stage.on_gate_fail.feedback_to);
        }
      }
    });
  }

  it("resolve in factory.yaml", () => {
    const factory = ofKind<Json>("Factory")[0] as Json;
    const spec = factory.spec as Json;
    const pools = new Set(Object.keys(spec.pools as Json));
    for (const rule of spec.routing as Json[]) {
      expect(pools.has((rule.pool ?? rule.default) as string)).toBe(true);
    }
    for (const source of (spec.intake as Json).sources as Json[]) {
      expect(workflows.has(source.workflow as string)).toBe(true);
    }
    expect(runners.has((spec.defaults as Json).runner as string)).toBe(true);
    expect(isObject(spec.retention)).toBe(true);
    for (const name of Object.keys((spec.budgets as Json).workflows as Json)) {
      expect(workflows.has(name), `budget for workflow '${name}'`).toBe(true);
    }
  });
});
