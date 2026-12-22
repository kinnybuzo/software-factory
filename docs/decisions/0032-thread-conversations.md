# ADR-0032: Inputs and supplementary outputs on conversation turns

- **Status:** proposed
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

## Decision

**Proposed with conditions.** Use optional `AgentStageRequest.attachments` entries carrying a name, origin and either a digest with size or an unavailable reason. A remote worker advertises `WorkerHello.attachments`. Older workers can take ordinary attempts. Deploy capable workers before enabling file inputs. Attachment staging follows sandbox setup. Treat the bytes and filenames as untrusted.

An agent must still produce its ordinary declared outputs. Only recognized supplementary file types may be absent. A file cannot satisfy a missing primary artifact. The stage may submit up to four supported files of at most 8 MiB each. A producing workflow can choose a subset by output name in a typed receipt. The coordinator validates the attempt, names, visibility, bytes and destination. A result cannot grant authority or approve a change.

## Consequences

The coordinator pins source files in a separate cache with a seven-day idle interval. Upload credentials stay outside the worker. Conversation policy explicitly opts sources in. Only `results: previews` permits pre-approval exports from coding attempts. Slack copies follow workspace retention. GitHub links still require factory access. Interpreted actions record request and outcome in a dedicated catalog stream. Lookup retries wait through the ambiguity interval.

## Not verified

Live tests cover one local worker. The protocol tests inspect Claude Code, Codex and OpenCode configuration. Each sandbox and model combination still needs a file-read smoke test before rollout. Independent human approval and GitHub Enterprise media delivery remain unverified.

## Open questions

The shared contract and workflow invariant need maintainer review. Is a deployment-configurable cache interval needed before enabling longer-running jobs?
