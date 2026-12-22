# Examples

Valid documents for every `factory/v1beta1` schema. `packages/contracts/test/examples.test.ts`
checks that each one validates and that the references between them resolve.

This directory is laid out like a repo's `.factory/` directory (architecture plan §3.1):

| Path | Kind | What it shows |
| --- | --- | --- |
| `factory.yaml` | `Factory` | Intake, pools, routing, defaults, budgets, retention |
| `workflows/dev.issue-to-pr.yaml` | `WorkflowTemplate` | The default workflow (§3.2) |
| `workflows/dev.split-feature.yaml` | `WorkflowTemplate` | A `fanout` with `partitions` and `integrate` (§5.8) |
| `workflows/sre.investigate.yaml` | `WorkflowTemplate` | Read-only investigation, a `spawn` stage (§4) |
| `workflows/devops.plan-apply.yaml` | `WorkflowTemplate` | Policy gates, a quorum approval, a `wait` stage (§4) |
| `workflows/perf.optimize.yaml` | `WorkflowTemplate` | A `loop` of `fanout` generations with Pareto selection (§4.1) |
| `workflows/meta.improve.yaml` | `WorkflowTemplate` | The self-improvement loop (§5.12) |
| `workflows/verify.pull-request.yaml` | `WorkflowTemplate` | Verify-only mode (§5.5): one `gate` stage with the Milestone 1a gates, for PRs the `verify_prs` intake source in `factory.yaml` matches by label or author |
| `overlay/.factory/workflows/web.issue-to-pr.yaml` | `WorkflowTemplate` | A repo overlay using `extends:` with `add` (§3.3) |
| `gates/*.yaml` | `Gate` | Reusable gate definitions |
| `gates/semgrep.yaml` | `Gate` | Offline static analysis: a `command` gate running Semgrep with rules baked into the verifier image |
| `gates/trivy.yaml` | `Gate` | Offline vulnerability and secret scan: a `command` gate running Trivy with its database baked into the verifier image |
| `gates/license_check.yaml` | `Gate` | Offline dependency license check: a `command` gate running cargo-deny with its allowlist baked into the verifier image |
| `approvals/*.yaml` | `ApprovalPolicy` | A reusable approval policy |
| `profiles/*.yaml` | `TaskProfile` | `bugfix-small` is the one from §5.7 |
| `runners/*.yaml` | `Runner` | `bench` is the measurement runner from §4.1; `factory-ci` (Bun and Node, built from `action/runner/Dockerfile`) verifies this repository |
| `pools/*.yaml` | `Pool` | A pool defined outside `factory.yaml` |
| `rubrics/`, `policy/` | — | Files the gates above refer to |

Four directories hold runtime records, which a repo never contains. They have no `kind` field,
so the file's location says which schema applies:

| Path | Schema | What it shows |
| --- | --- | --- |
| `events/*.yaml` | `events.schema.json` | One event per YAML document. Between them the two files cover every event type |
| `read-models/inbox-items.yaml` | `inbox-item.schema.json` | The Inbox rows of `docs/ui/mockups-v0.html`, one per document |
| `read-models/run-summaries.yaml` | `run-summary.schema.json` | A run header, and a run with a live fanout |
| `read-models/evidence-card.yaml` | `evidence-card.schema.json` | The decision view |
| `ledger/ledger.jsonl` | `ledger-entry.schema.json` | Run ledger entries as `factory gate run` exports them: one JSON object per line, from a laptop coordinator and a GitHub Action. `factory validate` skips it (not YAML); `packages/ledger` tests it |
| `directory/directory.json` | `user.schema.json` (`Directory`) | A team-mode directory: users with every role and identity kind, ids with `.` and with `_`, GitHub identities with and without their numeric id, and two groups (one mirrors a GitHub team). It lives on a coordinator, never in a repo. `factory validate` skips it (not YAML); `packages/contracts/test/directory.test.ts` tests it |

`factory validate examples` checks all of it: every file against its schema, the references,
the overlay against `workflows/dev.issue-to-pr.yaml`, and every CEL expression and `{{ }}`
template, type-checked against the variables in scope where it sits (packages/cli's README,
"CEL scopes"). It exits 0 with no warnings. The expressions use the names the architecture plan
uses: `work`, `change`, `risk`, `run`, `params`, `runner`, a loop's id (`search`), and artifact
names such as `triage` and `plan`. An artifact that an expression reads declares a `schema`.
A file's name is its `metadata.name` (`gates/protected_paths.yaml`).

Every hash, digest and commit id in these files is made up.

[Thread conversations](thread-conversations/README.md) is a standalone team example with two agent definitions and one workflow. Copy its three files together into an existing working factory.
