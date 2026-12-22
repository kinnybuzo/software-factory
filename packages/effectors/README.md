# @agentrail/effectors

GitHub App writes for Milestone 1b. The coordinator registers the array returned
by `createEffectors({ client, owner, botLogin, runBaseUrl })` by effector name.
Supply a GitHub client backed by the App installation token provider, the
installation's repository owner, the App's bot login (such as `factory[bot]`),
and the Factory web app base URL. The same GitHub client serves REST and
GraphQL.

| Effector | Parameters | Result |
| --- | --- | --- |
| `github.open_pull_request` | Optional `readinessHeadline`. Requires a git change. | Draft PR, the PR this effect opened earlier in any state, or an existing open PR for the change's head and base branches |
| `github.comment` | Required `body`, optional `number` defaulting to the GitHub issue or PR work item | Comment `id`, target `number`, and comment `url` |
| `github.mark_ready` | Optional PR `number` | Ready PR |
| `github.merge_pull_request` | Optional PR `number` and `method` (`squash` by default, `merge`, or `rebase`). Requires approval of the change. | PR with `status: "queued"` (with `queueEntryId` for a merge queue), or `status: "merged"` and `mergeSha` |
| `github.revert` | Source `pullRequest.number` (preferred) or `number`, and optional `reason` for the body | Draft revert PR for a merged PR |

With `mode: "update_in_place"`, `github.comment` uses a stable marker for the run and a positive integer `revision`. It creates the comment on first delivery and edits the bot's existing comment on subsequent revisions. Redelivering an older revision preserves the newer status.

PR results include `number`, `url` and `headSha`. Successful results set
`externalUrl` to the URL of the PR or comment. PR-number defaults use the
change's branch, then the GitHub PR work item. A queued result means GitHub
accepted the PR into the merge queue. The coordinator waits for the observed
merge before starting post-merge checks.

On a branch without a merge queue, a direct merge refused for pending required
checks returns the retryable code `checks_pending`. The coordinator retries
the direct merge once a minute for up to 60 minutes. The effector reads the
PR's merge and review state and paginates required check results. A required
failure ends the merge attempt. If it finds an existing auto-merge request,
the effector disables it before attempting the merge.

Before a new merge or enqueue, the effector compares the PR's head, base branch
and base SHA with the approved change, marks drafts ready, and passes the
approved head SHA to GitHub. The coordinator checks the head again when it
observes a merge queue result. GitHub's merge endpoints cannot pin the base SHA
atomically. Strict required checks or merge queue checks can cover base movement
after that comparison.

Each delivery reconciles with GitHub before writing. Comment and revert recovery
checks the configured bot's marker. Revert recovery scans PRs created since
the source PR merged. Keep the marker in the GitHub body for
recovery. One factory instance serializes overlapping deliveries of a key.
The outbox should keep one active writer per key across processes because GitHub
does not offer an atomic marker lookup and create for comments and revert PRs.

## Guarantees

Each effector declares what a repeated delivery may do (`Effector.guarantee`, ADR-0018):

| Effector | Guarantee | Why |
| --- | --- | --- |
| `github.open_pull_request` | `lookup` | GitHub refuses a second open PR for a head and base, but not one after the first was closed. The lookup finds the PR carrying this effect's marker in any state, closed included |
| `github.comment` | `lookup` | It looks for its marker before posting; GitHub has no conditional create |
| `github.revert` | `lookup` | It looks for a PR carrying its marker, newest first back to the original merge |
| `github.mark_ready` | `idempotent` | It sets a state |
| `github.merge_pull_request` | `idempotent` | The merge is guarded by the head SHA |

A `lookup` effect can still duplicate when GitHub commits the first call after the lookup of a
redelivery. The coordinator waits `EffectAmbiguityMs` (two minutes) on its own clock before
redelivering one, and an outcome three lookups couldn't settle blocks the run (`outcome_unknown`)
until a person retries it under the same key. An effector that requires approval must be
`idempotent`; the scheduler refuses any other at startup.

The shared [workflow contract](../workflow/src/contract.ts) defines the request,
result, and approval binding.

For a line reply, `github.comment` uses `reviewCommentId` and matches the bot marker on that root. It cannot combine review replies with issue status updates.

The coordinator binds the internal `github.set_draft_state` helper to one authorized conversation. It uses the same registry for owner and key validation and per-key serialization. It looks up the live draft before a change and verifies the response. Workflows cannot request arbitrary draft changes. The coordinator records the request and its disposition through `recordIntake`. Only the engine records workflow effect outcomes.
