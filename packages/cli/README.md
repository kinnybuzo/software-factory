# @agentrail/cli

Author and inspect a repository's `.factory/` with the commands below. From this
source checkout, substitute `bun packages/cli/src/bin.ts` for `factory`.

## `factory init`

Run `factory init --dry-run` to preview the files for this repository. The CLI detects
Node package managers (including Bun), Python and Go projects, their check commands,
and devcontainer settings. `factory init` writes the workflows, gate definitions,
runner, agents and editor support, reports each file, then validates and compiles the
result. Review the runner image and its installed dependencies before running gates or
agents in a sandbox.

By default it sets up the agent workflow, Milestone 1b's path from a labelled issue to a
merged pull request:

- `factory.yaml` gets an issue intake source (`github.issue_labeled`, label `factory`,
  admission `requester_roles: [write]`, bots ignored, a comment when an issue isn't
  admitted), the pull-request source of verify-only mode, the Docker pool, the default
  runner, the `claude-code` harness and the daily budget.
- `workflows/dev.issue-to-pr.yaml` is a small overlay that `extends: dev.issue-to-pr@1`,
  the built-in template: the implement stage's gate list (the static gates, then `tests`,
  `typecheck` and `lint` for the commands it found, then `fail_to_pass`) and the policy
  file added to `protected_paths`, plus the run's limits (a workflow's defaults override
  factory.yaml's, and the template sets them). `required_checks` and `ai_review` are left out with a
  note, since they need the repository's CI check names and a judge model. The overlay is
  version 2, so it doesn't shadow the version 1 it extends and is the one a run picks.
- `agents/triage.md`, `plan.md` and `implement.md`: the default agents, from the copies
  embedded in `@agentrail/agent-stage`, so the compiled binary needs no files on disk.

It prints the next steps: `factory baseline`, `factory simulate`,
`factory github-app create --preset 1b`, then `factory up --agents`, then label an issue.

Use `factory init --verify-only` for PR verification only. Its intake matches a PR with
the `factory:verify` label or a listed bot author and selects a single gate-stage
workflow; it writes no agents. Existing files are never changed unless you supply
`--force`: each is reported as skipped, and the missing ones are still written, so
running `factory init` again restores a deleted agent. Both modes accept a project
directory, `--json` for automation and `--no-editor` to omit workspace settings.

## `factory import-symphony`

`factory import-symphony path/to/WORKFLOW.md` writes `.factory/` from an OpenAI Symphony
`WORKFLOW.md`. It starts from what `factory init` writes for the repository (in `--out <dir>`,
default the current directory), then takes from the file:

| `WORKFLOW.md` | `.factory/` |
| --- | --- |
| Prompt | `agents/implement.md`. `{{ issue.title }}` and similar become `[work item title]` |
| `tracker.required_labels` (the first) | The issue source's `label` in `factory.yaml` |
| `tracker.provider.repo`, for a GitHub tracker | The source's `repos` |
| `agent.max_concurrent_agents` | `max_concurrent_runs` of the pool and the budgets |
| `agent.max_turns` | The implement agent's `max_turns` (200 at most) |
| The model in `codex.command` | The implement agent's `model`; the harness is `codex` |

Everything else that is set, including hooks, tracker states and Linear settings, is printed as a
warning that names the field but not its value. `--dry-run` prints the files and warnings and
writes nothing. If a file exists with other content, nothing is written unless you pass `--force`.

## `factory baseline`

Run `factory baseline` after `factory init`, before the first change. It runs the verify
workflow's `command` gates (tests, lint, type-check, build) once on a commit of the default
branch (`--ref`, default `HEAD`), through the gate engine and the verifier sandbox the real
gates use: the runner's image, no network, a fresh checkout. So it answers two questions
early: can the runner image run the checks at all, and do they already fail? A gate that
fails on the default branch fails on every change too, and a reviewer would read that as
the change's fault.

The gates come from the working tree's `.factory/`, validated as `factory gate run`
validates the base revision's, so it works before `.factory/` is committed. Uncommitted code
is not included. Gates that need a change (`fail_to_pass`, the diff checks), a forge
(`required_checks`) or a model (`llm_judge`) are listed with the reason and not run; when the
workflow has `fail_to_pass`, it also says whether that gate supports the detected test runner.
A gate that doesn't pass prints the end of its logs; `--evidence-dir` keeps every log by
content hash. `--isolation local` runs the commands on this machine instead of the sandbox. It
isn't available on Windows: use Docker isolation there, or run inside WSL.
Exit codes: 0 every command gate passed, 1 one already fails, 2 usage or `.factory/` problems,
3 a gate couldn't run (Docker, the image, a timeout).

## `factory schemas`

Run `factory schemas` after upgrading the CLI or adding a config file. It refreshes
`.factory/.schemas/`, writes local YAML language-server modelines and maps configuration
paths through `yaml.schemas` in `.vscode/settings.json`. The schema references resolve
to sibling files offline. Existing plain JSON settings are merged. For a commented
settings file the CLI prints the mapping to insert. Use `--no-editor` to rely on
modelines alone. `factory schemas --check` reads without writing and exits 1 if an
update is needed. Both modes support `--json`.

## `factory plan`

`factory plan --base HEAD` compares the last commit with the working tree, including
untracked configuration. Without `--base`, the CLI uses the merge base with the
default branch, or HEAD if it cannot find a default branch. The report groups
effective changes by document and by the file that supplied the value. A change
in an extended template also appears under the workflows that inherit it. The
plan includes changes to policy files and rubrics.

Use `factory plan --base <rev> --head <rev> --json` to compare two Git revisions
without checking either out. The report includes revision IDs, validation problems,
changed documents and their layers. Exit codes are 0 for valid configuration, 1
for invalid configuration, 2 for usage and 3 for Git or publication errors. The
example PR workflow uses `--publish` to attach the validation and diff to the head
commit. [Factory config workflow](../../action/examples/factory-config.yml)

## `factory explain`

`factory explain verify.pull-request` shows the selected workflow version, its
extends chain, and the effective settings with their source file, line and column.
It includes factory defaults, stage overrides, referenced gates and runners, and
engine defaults. Select a specific version with `name@version`. Use `--json`
to read the values and their origins programmatically.

`factory explain <run-id> --state-dir <dir>` reads the run's template pin and
parameters from its local SQLite event store. For a verify-only run it uses the
first pass's recorded base commit when the object is available locally. Otherwise
it identifies the working tree as the source. Compare the reported workflow and
verification configuration digests with the run's pins. Coordinator policy and
uninstalled pack defaults are unavailable offline.

## `factory validate`

```sh
factory validate            # nearest .factory/ at or above the current directory
factory validate path/to/project   # a project directory (uses its .factory/)
factory validate path/to/.factory  # or the .factory directory itself
factory validate --json     # machine-readable report
factory validate file.yaml  # one file on its own, kind from its `kind:` field
factory validate event.yaml --kind Event   # a runtime record, which has no `kind:`
```

Exit code: `0` when there are no errors (**warnings never fail the run**), `1` when there are errors, `2` when the command line is wrong.

Human output, one line per problem, sorted by file then position:

```
.factory/workflows/dev.issue-to-pr.yaml:12:21  error  unknown gate "no_such_gate": not defined in this workflow's `gates` or in .factory/gates/  [unknown-gate]
```

`--json` prints `{ ok, root, files, problems[], summary, seams }`. Each problem has `severity`, `code` (stable, kebab-case), `message`, `file`, `line`, `column` (1-based, `null` for whole-file problems) and `pointer` (JSON pointer). The `hint` suggests an edit. Inapplicable `line`, `column`, `pointer`, `keyword` and `hint` fields are null. A `schema` problem also has `keyword` (the JSON Schema keyword that failed, such as `enum`) and `params` (its details, such as `{ missingProperty: "policy" }`); the human output shows the keyword as `[schema:enum]`. An unknown property's `pointer`, line and column are those of the property's key. `seams` says whether each checker is a stub, so a tool can tell that a pass is weak.

For an agent editing the configuration, follow the [authoring skill](../../skills/factory-config/SKILL.md).

Schema messages say what was expected: the allowed values and the value given, the missing or unknown property (with a "did you mean" for a near miss), the expected and actual type, and what a pattern means when the schema describes it:

```
workflows/x.yaml:9:30  error  must be one of "agent", "gate", …, "loop", not "agnet"  [schema:enum]
workflows/x.yaml:9:56  error  unknown property "output"; did you mean "outputs"?  [schema:unevaluatedProperties]
workflows/x.yaml:9:13  error  "open-pr" doesn't match "^[a-z][a-z0-9_]{0,62}$" (A snake_case identifier that is also a valid CEL identifier)  [schema:pattern]
```

### What it checks

| Check                                                                                                                                                                                    | Codes                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| YAML syntax, duplicate keys, one document per file                                                                                                                                       | `yaml-syntax`, `duplicate-key`                                                                                                                                               |
| Each file against its schema (via the seam)                                                                                                                                              | `schema`, `unknown-kind`, `kind-mismatch`                                                                                                                                    |
| `metadata.name` unique per kind (workflows: name@version); the file name is exactly `metadata.name` (warning)                                                                            | `duplicate-name`, `name-filename-mismatch`                                                                                                                                   |
| Stage ids unique within a workflow                                                                                                                                                       | `duplicate-stage-id`                                                                                                                                                         |
| `extends:` resolves to a template in `.factory/workflows` or a built-in one (`dev.issue-to-pr@1`), with no cycle                                                                         | `extends-invalid`, `extends-cycle`, `extends-unresolved` (warning)                                                                                                           |
| Overlays apply cleanly: new gates and stages carry a `kind`; `{ add, remove }` list edits only remove what exists and add what doesn't                                                   | `overlay-incomplete`, `overlay-remove-missing`, `overlay-add-duplicate`                                                                                                      |
| References resolve: stage → gate / approval policy / profile / runner / `feedback_to` stage, gate → rubric file, runner and routing → pool, `factory.yaml` → workflow / profile / runner | `unknown-gate`, `unknown-approval`, `unknown-profile`, `unknown-runner`, `unknown-stage`, `unknown-workflow`, `unknown-pool`, `missing-rubric`, `unknown-artifact` (warning) |
| Every CEL expression, type-checked against the variables in scope where it sits (see "CEL scopes")                                                                                       | `cel-error`, `cel-not-type-checked` (warning, stub only)                                                                                                                     |
| Agents (a factory with `agents/` or a workflow extending a built-in): every `agents/*.md` parses with the engine's loader (front matter against `agent.schema.json`, `name` equal to the file name, instructions present), and every agent stage's agent (`agent:`, or the stage id) exists | `agent-front-matter`, `agent-invalid`, `agent-name-mismatch`, `agent-unreadable`, `unknown-agent` |
| Then, with no errors so far, the workflows compile with the engine's `compileFactory`, so what the engine would refuse is reported too (an agent's task profile, a stage kind 1b doesn't run, an `extends:` it can't resolve) | `compile-<code>`, such as `compile-unknown-profile`, `compile-extends-unresolved`                                                                                            |
| YAML in a directory the validator doesn't read                                                                                                                                           | `unrecognized-file` (warning)                                                                                                                                                |
| No `.factory/`, no `factory.yaml`                                                                                                                                                        | `no-factory-dir`, `missing-factory-yaml`                                                                                                                                     |

Files are read from `factory.yaml` and `workflows/`, `gates/`, `approvals/`, `profiles/`, `runners/` and `pools/` (any depth), and agents from `agents/*.md`. Gates and approval policies can also be defined inline in a workflow's `spec.gates` and `spec.approvals`, as in the plan's §3.2 sketch. References resolve against the workflow's effective (merged) definition plus the standalone files.

Two more layouts are read, because `examples/` uses them:

- **A nested `.factory/`** (such as `examples/overlay/.factory/`) is a repo overlay on the templates around it. Its files are read as if they sat at the top, so its `extends:` resolves against the enclosing `workflows/`.
- **Runtime records**, which a repo never holds: `events/` (`Event`), `work-items/` (`WorkItem`), `manifests/` (`ArtifactManifest`) and `read-models/inbox-items.yaml`, `run-summaries.yaml`, `evidence-card.yaml`. They have no `kind:`, so the location picks the schema, and a file may hold several documents separated by `---`. They get schema checks only.

**One file** (`factory validate file.yaml`) gets the schema, stage-id, overlay and CEL checks. Names that can live in other files (gates, approval policies, profiles, runners, pools, workflows, rubrics, a base template) can't be resolved, so those checks are skipped, as is the file-name check. In CEL, what only other files can give is typed `dyn`: `runner`, and the `params` of a gate or approval policy file. Runtime records need `--kind`.

**Naming convention.** A file's name is exactly its `metadata.name`: `gates/protected_paths.yaml` holds `protected_paths`. Gate and approval names are CEL identifiers (`^[a-z][a-z0-9_]*$`), so their files use underscores; workflows, profiles and runners use hyphens and dots, and so do their files.

Values containing `{{ ... }}` are templates: their references can only be resolved at run time, so they are skipped, but the expression inside is type-checked.

Where each reference and CEL field lives is one table apiece: `SITES` in `src/checks/references.ts` and `FIELDS` in `src/checks/cel.ts`.

## `factory doctor`

```sh
factory doctor                # this repository, before `factory up`
factory doctor --verify-only  # only what `factory gate run` needs
factory doctor --json         # { ok, verifyOnly, checks[], summary }
```

A preflight check for what otherwise fails in the middle of a run. Each check is `pass`, `warn` or `fail`, with a hint on what to do. It changes nothing and makes no network request.

| Check | Fails when | Warns when |
| --- | --- | --- |
| `git`, `git-remote` | the directory isn't a Git repository | the tree has uncommitted changes; no remote is configured |
| `config` | `.factory/` is missing or doesn't pass `factory validate` | it validates with warnings |
| `docker`, `runner-image` | `docker info` fails | an image a `.factory/runners/` file names isn't present locally |
| `forge-credentials`, `model-credentials` | never | `GITHUB_TOKEN` or a model API key isn't in the environment |

The credential checks look at the environment only (a stored GitHub App or an agent CLI's own login isn't seen), never print a value, and are left out with `--verify-only`. Exit code: 0 when no check failed, 1 when one did, 2 for a wrong command line.

## `factory simulate`

```sh
factory simulate --title "Fix the parser"                 # the default: low risk, everything passes
factory simulate --title "Add a flag" --scenario s.yaml   # what happens, scripted
factory simulate --title "Rotate keys" --labels factory:high-risk --json
```

Compiles `.factory/`, builds a work item from `--title`, `--body`, `--labels` and `--repo`,
and walks the workflow with the engine's `simulate` (`@agentrail/workflow`): the real
engine, scheduler and coordinator over an in-memory log with a fake clock. A scenario
stands in for everything outside the engine. It prints the stages in the order they would
run (skipped ones in parentheses, with the reason), what each scripted person did, the
outcome and every catalog event a real run would record, then whether the log replays to
the same run. Nothing runs and nothing is written. The workflow is `--workflow`, else the
one `factory.yaml`'s issue intake source starts, else `dev.issue-to-pr`.

A scenario file is YAML; every part is optional:

```yaml
triage: { risk: medium, class: feature, summary: "Adds a flag." }   # what the triage agent answers
gates:                       # one entry per gate pass, in order (each implement attempt runs one)
  - { outcome: failed, gate: tests, fingerprint: test-a }
  - satisfied                # or failed, error, inconclusive, broken
approvals:                   # per approval stage id, one decision per time it opens
  plan_review: [approve]
  review: [{ decision: request_changes, comment: "Add a test." }, approve]
agents: { implement: [submit, { question: "Which file?" }] }   # per agent stage, per attempt
answers: ["src/cli.ts"]      # answers to the agents' questions, in order
effects: { github.merge_pull_request: [retryable, ok] }        # per effector, per try
change: { paths: [src/cli.ts], lines_changed: 40, files_changed: 1 }  # what risk rules see
```

Exit codes: 0 simulated (whatever the run's outcome), 1 `.factory/` doesn't validate or
compile or the workflow doesn't exist, 2 usage or an invalid scenario.

## `factory run`

Submit a work item from the terminal to a running coordinator with agent workflows enabled,
such as `factory up --agents`.

```sh
factory run "Fix invoice export" --body "Keep the original column order" --label bug
factory run --title "Add CSV export" --workflow dev.issue-to-pr --label feature --label billing -f
factory run "Update the billing docs" --dedupe-key billing-docs-v2 --json
```

Pass the title as a single argument or with `--title`. `--body` adds a description and each
`--label` adds a label. Omit `--workflow` to use the coordinator's default workflow for work
item submissions.

`--url` overrides `FACTORY_URL`, which defaults to `http://127.0.0.1:7347`. `--token` overrides
`FACTORY_TOKEN` and sends a bearer token to endpoints that accept one. The coordinator's
team-mode authentication still applies. Use `--dedupe-key` to find the same submission on a
retry by the same requester. Without a key, the coordinator uses its normal title and
repository deduplication. A duplicate returns the existing work item and run IDs.

By default the command prints those IDs and exits. Add `--follow` (`-f`) to print stage
transitions and status changes until the run ends or awaits approval. When approval is
required it prints a link to the run's Decision tab. Ctrl+C stops the CLI and leaves the run
with the coordinator.

`--json` prints one object with `ok`, `workItemId`, `runId` and `duplicate`. With `--follow`,
each line is a JSON object tagged with `type`. `submitted` has the submission fields, `stage`
has `runId`, `stage` and `status`, and `status` has `runId`, `status` and `approvalUrl` when
approval is required. Errors go to stderr.

The exit code is 0 after submission, when following reaches approval, or when a followed run
ends as `succeeded` or `no_op`. It is 1 for a request error or other terminal run outcome,
2 for invalid usage, and 130 when interrupted. Use `factory run --help` for the option list.

## `factory change-group`

Use Change Groups to approve and apply exact revisions from several repositories in dependency
order. The coordinator must have Change Groups enabled with a scoped directory, revision-policy
reader, and forge adapter. A local host embedding `factory up` can supply these through
`UpRuntime.changeGroups`. The packaged CLI does not supply a default forge adapter today.

Save the group ID, run IDs, and dependency order in `release.json`. The coordinator reads the
proposed Git changes from its own run store and resolves each repository's approval policy.

```json
{
  "groupId": "acme-release",
  "runs": [
    { "runId": "r_Api1", "forgeId": "acme-forge", "dependsOn": [] },
    { "runId": "r_Web1", "forgeId": "acme-forge", "dependsOn": ["r_Api1"] }
  ]
}
```

```sh
factory change-group create release.json
factory change-group list
factory change-group show acme-release
factory change-group approve acme-release acme/api medium <manifest-digest>
factory change-group approve acme-release acme/web medium <manifest-digest>
factory change-group apply acme-release
```

`show` displays the dependency order, target ref, expected base, proposed head, artifact hash,
and risk tier for each repository. Review those pins before voting on the displayed digest.
Each repository's required approvers must vote separately. The coordinator rechecks policy,
the exact revisions, and authority before writes. Use `--json` for the stored group and
receipts. The command uses the local owner socket when it finds one. Pass `--state-dir` if
the coordinator uses a different state directory, or `--url` for an authenticated HTTP coordinator.

If a group partially applies, `show` prints the partial digest. An administrator can record
`apply acme-release stop <partial-digest>` or `apply acme-release compensate <partial-digest>`.
For compensation, use the revert hash and live base printed by `show` to vote with
`approve acme-release acme/api medium <revert-artifact-hash> --revert-base <live-base-sha>`.
Then run `apply acme-release execute-reverts`. The coordinator applies independently approved
reverts in reverse dependency order.

## `factory replay`

`factory replay [dir] [--state-dir <dir>] [--json]` folds the event log of a state
directory (default: the `factory up` one, `.factory-local/` next to the nearest
`.factory/`) from scratch with the engine's `replayStore`, and compares every run's
projection with the stored one. A run that differs is reported with the first value that
does (`r_…  differs at /status: stored "failed", replayed "succeeded"`), as is a stored row
with no events behind it and the list of active runs.

It never writes the store: it opens `factory.sqlite` read-only, and every read sees one
state of it. A store that a running `factory up` holds is refused (exit 3): `factory up`
keeps SQLite's exclusive lock until it stops, so no other process can read a consistent
state. Stop `factory up` first. A run stream with no stored projection at all was written
without the workflow engine (verify-only runs keep none); it is listed and doesn't fail the
check.

Exit codes: 0 every projection matches, 1 one or more differ, 2 usage, 3 the store is
missing, held or can't be read.

## `factory findings`

`factory findings [--since 7d] [--until <time>] [--ledger <file.jsonl> | --state-dir <dir>] [--json]`
prints the weekly findings report (`@agentrail/ledger`'s `mineFindings`) for the ledger in
the event store `factory up` writes, or in a ledger JSONL file (`--ledger`).

The store is opened read-only, the same way as `factory replay`. A store a running
`factory up` holds is refused, with exit 1 and no report: stop `factory up`, or pass
`--ledger <file>` with an exported ledger (`factory gate run --ledger-out`).

Exit codes: 0 the report was printed, 1 the ledger can't be read (or a running `factory up`
holds the store), 2 usage.

## `factory up`

Starts the local coordinator: the event store, HTTP API v0 (`packages/contracts/src/api.ts`) and the web app, on `127.0.0.1`.

```sh
bun run web:build                          # once, so there is a web app to serve
bun packages/cli/src/bin.ts up             # http://127.0.0.1:7347
bun packages/cli/src/bin.ts up --demo      # in-memory store with five sample verification runs
```

| Flag | Default | |
|---|---|---|
| `--port <n>` | `7347` | `0` picks a free port. A port in use exits 1 |
| `--state-dir <dir>` | `.factory-local/` next to the nearest `.factory/` | Created `0700`, with a `.gitignore` of `*`. A second `up` on the same store exits 1 |
| `--web-dir <dir>` | The installed web app (`share/factory/web/` beside the binary), else `apps/web/dist` in this checkout | Without a built web app the API still runs |
| `--web-origin <url>` | unset | HTTPS origin used in browser-facing links when the web app is behind a reverse proxy |
| `--web-oidc <file>` | unset | Verify signed Cognito access tokens from a trusted proxy. Requires `--agents --serve-workers --web-origin <url>` |
| `--demo` | off | In-memory store, seeded; the last run finishes live |

The reverse proxy must preserve the listener’s native authentication and translate trusted Host and Origin headers to the listener’s expected values. `--web-origin` does not configure the proxy or change the listening address.

Details (routes, SSE resume, Host/Origin checks, static serving): [packages/server/README.md](../server/README.md).

#### Team sign-in behind a Cognito proxy

If the proxy already completes the Cognito authorization code flow, pass `--web-oidc` a coordinator-owned JSON file outside the repository. Use the user pool issuer and the proxy’s app client ID. Map each existing team member’s ID to their stable Cognito `sub`.

```json
{
  "issuer": "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example",
  "clientId": "exampleclient",
  "users": { "alex.dev": "11111111-2222-3333-4444-555555555555" }
}
```

Keep the listener private. On the authenticated route, replace any incoming `X-Factory-OIDC` with the original signed user access token (on an AWS Application Load Balancer, `x-amzn-oidc-accesstoken`). Request the `openid` scope without a resource audience. Strip owner cookies, block `/login` and the owner login API, and keep tokens out of logs. No extra callback or client secret is needed.

The coordinator verifies each token and records the subject binding on first use. Existing directory roles apply. An unlisted subject, deactivated member or revoked binding cannot sign in. Editing the file cannot reassign an existing binding. Restart the coordinator to reload mappings. Local owner access remains available for recovery.

### `factory up --verify`

Starts the local server and polls pull requests every 30 seconds, verifying each new head (`@agentrail/intake`, `@agentrail/verify`). Repeat `--repo owner/name` to choose repositories; without `--repo` it reads `filter.repos` from the `github.pull_request` intake sources in the nearest `.factory/factory.yaml`. It authenticates as a stored GitHub App when one exists (`--app <slug>` picks one when there are several); `--github-token` uses `GITHUB_TOKEN` instead. At startup it prints which identity it uses and whether that identity can write the "Factory gates" check run. The poller resumes from the state directory after a restart. The web app's "Re-run" button re-verifies through the same pipeline.

### `factory up --agents`

Runs agent work in the same process: a labelled issue, a `schedule.cron` source, the web app's New work item form or `factory run` can start a run of the factory's workflows (the built-in `dev.issue-to-pr`, or the repository's overlay of it). The wiring is `src/up-agents.ts` and its header lists each piece.

The supported path runs each agent in a Docker sandbox whose only network is the egress gateway (it reaches just the model proxy and the git proxy). Build the gateway image and an agent runner image for your repository first, as the [Solo Quickstart](../../docs/quickstart.md) shows:

```sh
docker build -t agentrail-egress-gateway:local "$FACTORY_HOME/share/factory/gateway"
export ANTHROPIC_API_KEY=…        # read by the model proxy only; never written or passed to a sandbox
factory up --agents --owner <your-github-login>
```

To try agents without GitHub at all, use [`factory up --agents --local`](#factory-up---agents---local) below.

| Flag | |
|---|---|
| `--agents` | Starts the workflow engine, scheduler and coordinator over the event store; the model proxy on `127.0.0.1` (one `sfrun_` token per run, with the run's budget, revoked when the run ends); `factory-net git-proxy` as a supervised subprocess (`FACTORY_NET_BIN`, else `go/factory-net/bin/factory-net`, else `PATH`); the agent stage executor (Claude Code and Codex); the GitHub effectors with the App's bot login; issue and schedule intake (rejections answered with a comment); GitHub reviews on the bound head as approval decisions; OTLP spans when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Combines with `--verify` |
| `--owner <login>` | Your GitHub login, so the labels you apply, your GitHub reviews and your web-app decisions are one person. Without it the owner is your OS user name |
| `--dev-unsafe-local-sandbox` | Development of the factory itself only. Agents run on this machine **without isolation**, as you, with your files and network. Without it, agents run only in Docker (through the egress gateway image) or SSH pools |
| `--repo`, `--app`, `--github-token` | As for `--verify`. Repositories default to `filter.repos` of the issue intake sources; all must belong to the App installation's owner |

Gates run in the 1a verifier (`@agentrail/verify`'s `createGatePassRunner`): the pushed change is read with local git, each `gate.*` event is recorded through the engine, waivers and resolutions in the run's log count, and a failed pass goes back to the agent as structured feedback. The pass is published as the "Factory gates" check run once the draft pull request exists. Blobs (plans, triage results, transcripts, gate evidence) live in `<state-dir>/evidence/`.

### `factory up --agents --local`

Run real agents against the Git checkout containing `.factory/`. Run `factory init` if you need
that configuration. The checkout needs a commit at `HEAD`. Use the usual agent sandbox, verifier,
`factory-net` and model credentials for your workflow. A GitHub remote, App and token are optional.

```sh
factory up --agents --local
```

In a second terminal, or from **New work item** in the web app, submit a task.

```sh
factory run "Fix bug" --follow
```

The coordinator uses the committed `HEAD` as the base and agents push their work to run refs in
a private bare repository under the state directory (default `.factory-local/local/`). The
configured offline gates still run on the pushed commit. Local mode skips GitHub intake, check
gates backed by the forge, and post-merge verification. The standard review policies ask the
local factory owner to approve the exact change, including on a checkout with GitHub CODEOWNERS.

When `--follow` prints an approval URL, open its **Decision** tab to review and approve. If the
workflow asks for plan approval first, run the same command again after that decision to follow
the existing run to change review. To inspect the patch before approving, use the base and head
SHAs from the run with `git --git-dir=.factory-local/local/local-checkout.git diff <base-sha> <head-sha>`.

After change approval, the coordinator creates `factory/approved/<run-id>` in your checkout's Git
repository at the approved SHA. The checkout stays on its current branch and keeps any staged or
unstaged edits. Inspect the result with `git show factory/approved/<run-id>` and apply it with
`git merge factory/approved/<run-id>` when ready.

## `factory github-app`

- `factory github-app create [--org <org>] [--preset 1a|1b] [--webhook-url <url>] [--ghes <host>] [--name <name>] [--no-wait]` opens GitHub's App registration page, saves the credentials locally (`@agentrail/github-app`), and prints the install link. By default it then waits for the installation and saves its id; `--no-wait` returns after printing the link.
- `factory github-app list` shows the stored apps and their installation ids.
- `factory github-app delete <slug>` removes the local credentials and prints the GitHub settings page where you delete the App itself.

## The two seams

Both are interfaces in [`src/seams.ts`](src/seams.ts), selected in [`src/defaults.ts`](src/defaults.ts).

```ts
interface SchemaValidator {
  name: string;
  stub: boolean;
  validate(kind: Kind, doc: unknown): SchemaIssue[]; // [] = valid
}
interface SchemaIssue {
  path: string /* JSON pointer */;
  message: string;
  at?: "key" | "value";
  keyword?: string;
  params?: Record<string, unknown>;
}

interface CelChecker {
  name: string;
  stub: boolean;
  check(req: {
    expression: string;
    site: CelSite;
    expect: "bool" | "string" | "any";
    variables?: CelVariables; // the declarations in scope, built by checks/cel-scope.ts
  }): CelCheckResult;
}
type CelCheckResult =
  | { ok: true; typeChecked: boolean; type?: string }
  | { ok: false; message: string; offset?: number };
```

`defaultSeams()` returns the real implementations:

- **`src/real/schema-validator.ts`**: `validate(kind, doc)` from `@agentrail/contracts` (P0-01's v1beta1 schemas, ADR-0009), with Ajv's messages rewritten from each error's `params`. Errors that only restate another one are dropped: a property name's `pattern` (the `propertyNames` error says it), the per-item errors inside `contains`, and a `oneOf` of required-key branches that "matched" a value of the wrong type.
- **`src/real/cel-checker.ts`**: `checkExpression` from `@agentrail/cel` (P0-10's cel-go Wasm build, ADR-0008), given the exact variables in scope.

The stubs in `src/stubs/` stay for tests (`test/seams.test.ts`). Whenever a stub is in use, the human output ends with a note saying so.

## CEL scopes

The checker sees exactly the variables an expression can read where it sits. `src/checks/cel-scope.ts` builds them from the document and what it references; `@agentrail/cel` maps schemas and values to CEL types (see its README, "Where declarations come from").

| Where                                       | In scope                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every workflow site                         | `work` (from the WorkItem schema), `change`, `risk`, `run`, `params` (from the workflow's `params` defaults)                                                                                                                                                                                                     |
| `risk.classify[].when`                      | `work`, `change`, `params` and every declared artifact (classification is redone as artifacts arrive)                                                                                                                                                                                                            |
| A stage's `when` and templates              | the artifacts written by stages before it, in list order; `runner` (the stage's runner, else the workflow's, else factory.yaml's `defaults.runner`); each enclosing loop by its id                                                                                                                               |
| A `loop` stage's `until`                    | as above, plus the body's outputs and the loop itself by its id (`search.generation`). `loop` is a reserved word in CEL                                                                                                                                                                                          |
| A `wait` stage's `event.when`               | as a stage, plus `event`                                                                                                                                                                                                                                                                                         |
| A gate's `pass_when` and `run`              | the artifacts written before (and by) every stage that uses the gate, the params of every workflow that uses it, and the fields every one of those stages' runners has. `pass_when` also sees the gate kind's result: `ci95` for `builtin.bench_compare`, `verdict`, `confidence` and `findings` for `llm_judge` |
| An approval policy                          | the artifacts it `binds_to`; `approver` in `approvers.policy`                                                                                                                                                                                                                                                    |
| Intake `when` and `dedupe_key`              | `event` and `work`                                                                                                                                                                                                                                                                                               |
| `factory.yaml` routing, a profile's `match` | `work`                                                                                                                                                                                                                                                                                                           |

An artifact is readable only if its declaration has a `schema` (a closed subset of JSON Schema, `ArtifactSchema` in `workflow-template.schema.json`). When an expression fails because of scope, the error says why:

```
… CEL expression "review.approved": undeclared reference to 'review' (at character 0). Note: artifact "review" isn't written by a stage that runs before this expression  [cel-error]
… template expression "runner.verify_commands.build": undefined field 'build' (at character 22). Note: runner.verify_commands.build isn't defined by every runner this runs on (default, gpu)  [cel-error]
```

A whole-value template in a reference (`profile: "{{ triage.profile }}"`) must yield a `string`. Other templates may yield anything.

Which fields hold CEL is the `FIELDS` table in `src/checks/cel.ts`. `test/cel-fields.test.ts` fails if the schemas mark a property as CEL that the table doesn't cover, or the other way round.

## Tests

- `test/golden.test.ts`: every directory in `test/fixtures/` is a project. `expected.txt` and `expected.json` beside its `.factory/` are the exact output. Fixtures listed in the `clean` set at the top of the file must exit 0; every other must exit 1. `broken-cel-scopes` covers the CEL scope rules. Regenerate with `UPDATE_GOLDEN=1 bun run test`, then read the diff.
- `test/examples.test.ts`: `factory validate examples` exits 0 with no problems, using the real checkers.
- `test/invalid-fixtures.test.ts`: every fixture in `schemas/v1beta1/fixtures/invalid` is rejected, and the output has its `.expect.json` keyword at the position of its pointer (`file:line:col`, worked out independently from the YAML). The logic is in `test/invalid-fixtures.ts`, shared with the smoke script.
- `test/seams.test.ts`: swapping the seams, the stubs, single-file mode, JSON-pointer-to-line mapping, exit codes, upward search of `.factory`.
- `test/schema-messages.test.ts`, `test/cel-fields.test.ts`: message rewriting, and the CEL field table against the schemas.
- `test/import-symphony.test.ts`: `factory import-symphony` on fixture `WORKFLOW.md` files: the mapping, the warnings, and that the result validates and compiles.
- `test/init.test.ts`: `factory init` on Bun, npm, Python, Go and empty repositories, both modes; the agent workflow also compiles with `compileFactory`.
- `test/agents.test.ts`: agent files and agent stages in `validate`, and the compile pass.
- `test/simulate.test.ts`, `test/replay.test.ts`: `simulate` with and without a scenario; `replay` on SQLite and in-memory stores the engine wrote, as written and tampered, and refused while another connection holds the store.
- `test/findings.test.ts`: `findings` on the example ledger, from a file and from the event store (golden reports), and the stores it refuses: held by `factory up`, left with an unfinished write, or written by an older `factory up`.
- Both run under Vitest (Node 24) and `bun test`, via the root `bun run check`.

Fixtures are excluded from Biome by `packages/cli/biome.json`, since some are broken YAML on purpose.

## The compiled binary

```sh
cd packages/cli
bun run build    # dist/factory: one executable for this platform (dist/ is git-ignored)
bun run smoke    # builds it and runs it: golden fixtures, examples/, every invalid fixture
```

`smoke` checks that the compiled binary validates every example and rejects every invalid fixture with the expected keyword and position: exit criterion 3 and end-to-end check step 4. It is a script, not a test, so `bun run check` stays fast. `bun run ci` runs it as the factory-binary hook.

On macOS the build script signs the binary again with an ad-hoc signature (`codesign --sign -`). Bun's own linker signature gets the binary killed on exec (exit 137) on the macOS build this was developed on. Release archives for the other platforms are built by `scripts/release/`; see [docs/release.md](../../docs/release.md).

## Design notes

Choices this package made where the plan was silent, and what `validate` does not check yet.

1. **Approval policies in `.factory/approvals/*.yaml`.** The plan's §3.1 layout has no such directory (its approvals are inline under `spec.approvals`), but P0-01's schemas and examples have both. Both are supported.
2. **Pack templates are invisible offline.** `extends: dev.issue-to-pr@7` resolves only against `.factory/workflows/` (and, for a nested overlay `.factory/`, the one around it), plus the templates built into the engine (`dev.issue-to-pr@1`, unless the repository defines that name and version). `factory explain` attributes a built-in value to `builtin:dev.issue-to-pr@1` with a line in the embedded copy, not the template's YAML source. Packs are pinned in `factory.lock` and installed elsewhere. An unresolved base is a warning (`extends-unresolved`), and for that workflow the references that could come from the base (gates, approvals, stages, artifacts) are not checked. Profile and runner references still are.
3. **Overlay edits.** An overlay stage with the same `id` as a base stage patches it (maps merge, scalars and plain lists replace). `{ add: [...], remove: [...] }` edits a list. A stage with a new `id` is appended. There is no syntax to delete a whole stage or gate.
4. **CEL scopes are this package's reading of the plan** (table above). In particular: risk rules see every declared artifact; a shared gate or approval policy sees only what every workflow and stage that uses it provides; `run`, `change`, `event` and `approver` are hand-declared in `@agentrail/cel`'s `builtinVariables`, since no schema describes them; the gate result shapes (`gateResultVariables`) cover `builtin.bench_compare` and `llm_judge` only.
5. **Open schema fields are `dyn`.** Where a schema leaves a type open, the field is declared `dyn` (or a map or list of `dyn`). Expressions can read it; type errors on it surface when the expression runs, not in `validate`. See `@agentrail/cel`'s README.
6. **`spec.approvals.*.binds_to` → `spec.artifacts`** is a warning, because the plan's own sketch binds to outputs its `artifacts` block doesn't declare.
7. **Positions inside templates and CEL.** Problems point at the start of the YAML value, not at the character inside the expression. A CEL offset is quoted in the message.
8. **Not read by `validate` yet:** `factory.lock`, `policy/protected-paths.txt` and rubric contents. Only the rubric's existence is checked.
9. **Dependency:** `yaml` 2.8.1 (ISC, by Eemeli Aro) for parsing with source positions, from npm, so `THIRD_PARTY.md` has no entry.
