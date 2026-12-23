# ADR-0032: Inputs and supplementary outputs on conversation turns

- **Status:** accepted for this fork
- **Date:** 2026-12-22
- **Task:** Thread conversations · **Author:** Codex
- **Related decisions:** ADR-0009, ADR-0014, ADR-0018

## Question

How can a worker read thread uploads and return selected files without receiving connector credentials or taking over workflow decisions?

## Options considered

| Option | Benefit | Cost |
| --- | --- | --- |
| Put text extracts in the prompt | No worker change | Loses binary and visual evidence |
| Let the agent fetch links | Simple for public files | Gives the sandbox network access and private credentials |
| Pin inputs on the coordinator and name them in the lease | Preserves bytes and reuses worker authorization | Requires an input-capable worker and bounded retention |

## Evidence

`bun test packages/workflow/test/{dispatch-request-options,thread-intent}.test.ts packages/agent-stage/test/{attachments,result-files}.test.ts packages/cli/test/up-thread-files.test.ts` covers a legacy worker, file staging, pins, expiry, supplementary files and a missing primary output. A local team worker read the original PNG and CSV from a prior Slack message. Its byte counts and digest prefixes matched the coordinator's files.

## Accepted contract

The fork adopts the schema and worker changes together.

- `schemas/v1beta1/factory.schema.json` adds `spec.intake.conversations` and the `conversations` opt-in on each supported source. `packages/contracts/src/generated/factory.ts` is regenerated from it. The block chooses the workflow, actions, triage, input scope, result delivery and approval cards. Absent configuration preserves ordinary intake. Upgrade validators and coordinators before publishing the block to a deployment.
- The conversation workflow uses a plain name. The reference check already resolves `**.workflow`, including this field. The loader selects a compiled workflow by name and checks stage permissions. A pinned reference would require corresponding loader support.
- `packages/workflow/src/contract.ts` carries the attachment descriptors and worker capability. No attachment bytes, download URLs or connector secrets belong in the shared event log.

Use optional `AgentStageRequest.attachments` entries carrying a name, origin and either a digest with size or an unavailable reason. A remote worker advertises `WorkerHello.attachments`. Older workers can take ordinary attempts. Deploy capable workers before enabling file inputs. Team coordinators warn at startup about this requirement. An input-bearing attempt waits for a matching worker under the existing scheduler rules. There is no separate timeout. Attachment staging follows sandbox setup. Treat the bytes and filenames as untrusted.

An agent must still produce its ordinary declared outputs. Only recognized supplementary file types may be absent. The worker can check their format, size and content before publication. Making arbitrary artifacts optional would let a successful attempt omit a dependency, gate input or approval target. A file cannot satisfy a missing primary artifact. The stage may submit up to four supported files of at most 8 MiB each. A single-output `meta/thread_action` stage may opt in with `files` and `share` string arrays in its schema. An answer names local files with their extensions and lists the subset to publish. The worker collects only those files, and the coordinator rejects missing files, conflicting names and attempts to attach files to operations. Workflows with a separate `meta/thread_result` receipt keep selecting declared outputs by name. The coordinator validates the attempt, names, visibility, bytes and destination. A result cannot grant authority or approve a change.

## Consequences

The coordinator pins source files in a separate cache with a seven-day idle interval. Upload credentials stay outside the worker. Conversation policy explicitly opts sources in. Only `results: previews` permits pre-approval exports from coding attempts. Slack copies follow workspace retention. GitHub links still require factory access. Lookup retries wait through the ambiguity interval.

## Audit and draft changes

A separate `thread-actions` stream with a catalog writer exception would let a connector assert engine effect outcomes. It would also require store-specific handling on other replicas. Instead the coordinator uses `recordIntake` on the existing intake stream, with separate idempotency keys for the request and its disposition. The audit records identify the actor, originating turn, action and linked run without copying user prose. The workflow engine remains the writer of its own effect outcomes.

Closing or reopening a draft needs a verified run binding and a fresh actor check. The coordinator uses the GitHub effector registry with that binding. A general workflow operation would accept stage parameters that cannot prove the requester or the target. The helper rechecks the draft on retry. GitHub cannot atomically require the observed head for that state change.

## Verification and limits

Earlier live tests covered one local worker. The protocol tests exercise driver configuration. A local Codex sandbox and the Pi read tool could read staged files. Each deployed sandbox and model combination still needs a smoke test. ACP depends on the external agent. Independent human approval and GitHub Enterprise media delivery remain unverified.

Private GitHub uploads are supported only for images with a signed URL in the rendered message. In a private repository the App could read a PNG, while TXT, CSV and PDF downloads returned 404 and were reported as inaccessible.

## Decision

**Go for this fork.** The fork owner accepts the configuration schema, generated types, worker capability and supplementary output rules as described above. Upstream adoption requires a separate decision by the AgentRail contract owner.
