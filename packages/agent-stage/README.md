# @agentrail/agent-stage

Runs one attempt of one agent stage: an agent written in Markdown, in a sandbox, through a harness (Milestone 1b, P1-19). It implements `AgentStageExecutor` from [packages/workflow/src/contract.ts](../workflow/src/contract.ts). The task board is [docs/phase-1/plan.md](../../docs/phase-1/plan.md).

Agents never hold a forge credential or a model API key. Git goes through a `GitProxy` session URL that works for one repository and pushes only to the stage's ref; models go through the model proxy with a placeholder key.

## What's here

| File | What it does |
| --- | --- |
| `src/agent.ts` | `loadAgent(factoryDir, name)`: reads `.factory/agents/<name>.md`, validates the front matter against `agent.schema.json`, checks the name, returns the instructions and the file's SHA-256. Errors name the file, field and line |
| `agents/` | The default agents: `triage.md` (read-only), `plan.md` (read-only), `implement.md` (workspace write). `factory init` copies them (Wave 7); `defaultAgentsFactoryDir()` points at them |
| `src/executor.ts` | `createAgentStageExecutor(deps)`: one attempt, start to cleanup |
| `src/harnesses.ts` | `execHarness(protocol)` and `defaultHarnesses()`: the Claude Code and Codex exec drivers over the attempt's sandbox |
| `src/skills.ts` | Git-catalog skills: `parseSkillRef`, `createGitSkillFetcher` (host `git`, one pinned commit, no checkout, symlinks refused) |
| `src/git.ts` | Git inside the sandbox: checkout through the session URL, commit, push, and reading path names as exact bytes |
| `src/sign-off.ts` | The DCO rule at the push: every commit signed off by its author, as CI checks it |
| `src/setup.ts` | The runner's `setup` commands in the checkout: failure messages, and keeping what setup leaves out of git |
| `src/outputs.ts`, `src/prompt.ts`, `src/permissions.ts` | The output protocol, the prompts, the tool policy |
| `src/resume-state.ts` | Archives a harness session's state files after export and restores them in a fresh sandbox |
| `src/sandbox-spec.ts` | Provider choice, sandbox spec, TTL and the egress decision |
| `src/secrets.ts` | The credential guard and redaction of the session URL |

## One attempt

1. **Check the request** without I/O: output types (`factory/triage`, `text/*`, at most one `git/change`), the push ref (`refs/heads/factory/<runId>/…`, only with `workspace_write`), the harness, the pool's provider, the sandbox env (no credentials by name or by shape). A failure here is `failed`, not retryable, and nothing is created.
2. **Read the inputs** from the `BlobStore` and **fetch the skills**, outside the sandbox.
3. **Open the git session** (`pushRefs: [pushRef]`, or none), then **create the sandbox**: image or devcontainer and resources from the runner, labels with run, stage and attempt, a TTL of the wall-clock limit plus 15 minutes (capped by the runner's `lifetime.ttl`; 2 h without either), and egress (below).
4. **Prepare the workspace** (paths relative to the sandbox's workspace root):

   ```text
   repo/                  the checkout; the harness's cwd
   repo/.factory-out/     the agent's outputs; excluded from git, never committed
   run/home/              a throwaway HOME, with a .gitconfig (bot identity, no hooks)
   run/tmp/               TMPDIR
   run/claude/ or run/codex/   the run-owned harness config dir (CLAUDE_CONFIG_DIR, CODEX_HOME)
   run/mcp.json           Claude Code's strict MCP config
   ```

   The checkout fetches `baseSha` through the session URL (falling back to `baseRef`) and checks out a branch named after the push ref. A retry with feedback or a resume starts from the previous attempt's push when there is one.
5. **Run the runner's `setup`** (`spec.setup`, the commands the verifier also runs before its gates), so the agent can run the repository's tests, lint and typecheck before it pushes. See [Runner setup](#runner-setup).
6. **Configure the harness** with `isolatedLayout` (ADR-0002), render the skills into its skills dir, and start the session, or resume it from `request.resume` after restoring its state files. A bundle from another harness starts a fresh session with the whole prompt.
7. **Run turns** with the limits: `maxTurns` (the smaller of the request's and the agent's `max_turns`) and `maxCostUsd` go to the harness; the wall clock is a timer that interrupts the turn; idle turns are killed by the driver. Events go to `hooks.onEvent` and the transcript. The lease is renewed every `heartbeatMs`; `false` (or a rejection) stops at once with `canceled`, as does `hooks.signal`.
8. **Collect the outputs.** A missing or invalid output gets a follow-up turn (two at most) that lists the problems. Then content outputs are stored in the `BlobStore` (hash = SHA-256 of the bytes), and a `git/change` is committed (bot identity, the summary as the message), checked for sign-offs (see [Sign-offs](#sign-offs)), pushed to the push ref through the session URL, and confirmed with `GitProxy.pushes`. Its hash is the contract's: SHA-256 of the canonical JSON of `{ baseCommit, commit, repo }`.
9. **Always** close the harness session, destroy the sandbox and close the git session, including after a failure, a cancel or a throw.

## Runner setup

Each command in the runner's `spec.setup` runs in order with `/bin/sh -c`, in `repo/`, in the environment the harness is started from (the sandbox's, with the throwaway `HOME` and `TMPDIR`), after the checkout and before anything of the harness exists. A runner without `setup` changes nothing.

- **Limits.** The sandbox stops a command after `timeouts.setupMs` (600 s by default). If the sandbox can't stop it, the attempt ends up to 10 s later. The wall-clock limit and a cancel stop a running command too. Setup time counts towards `maxMinutes`.
- **Failures** end the attempt with `runner_setup_failed` before a harness driver is built. The message names the runner, the command's place (`command 2 of 3`), its exit code, and the last lines of its stderr and stdout, redacted. Only the end of each stream is kept (64 KiB), and only whole lines of it: the piece of a line that the cut left is dropped before redaction, because it could be half a secret that no pattern matches. A stream that ends in one line longer than that shows as `[output dropped: a line longer than the kept end of the stream]`.

  | What happened | Retryable |
  | --- | --- |
  | Exit 126 or 127: the image lacks the tool. The message says to configure a runner image with the repository's tools | no |
  | Any other exit code: usually transient in a runner that worked before (a registry, a disk) | yes |
  | A timeout, a kill, or a command the sandbox could not start | yes |
  | Setup changed a tracked file, staged or committed something, left more untracked paths than can be listed (16 MiB of names), or left a path with a line break in its name | no |

- **Setup's files are not part of the change.** After the last command, every untracked path (`git ls-files --others --exclude-standard`) is appended to `repo/.git/info/exclude`, so the agent's `git status` starts clean and the factory's commit leaves them out. Ignored paths, such as `node_modules/`, need no line. A file the agent adds next to setup's files is still committed; a file the agent force-adds (`git add -f`) is the agent's own change.
- **The exclusions are exact.** A file name is bytes, so it is read in git's quoted form and written to the exclude file as the same bytes, whether or not they are UTF-8. Each path gets a pattern that matches that path and no other. A pattern can't hold a line break, so a path with one in its name fails setup instead of getting a pattern that also hides other files.
- **Too many files for a pattern each** (over 1 MiB of names): untracked directories are excluded whole, and the attempt keeps the list of what setup left. The agent's `git status` does not show what it adds under those directories, but the factory's commit takes it: it lists them with only the repository's `.gitignore` files applied, takes setup's own files away, and stages the rest by name.
- **The record.** The outcome's `notes` say how many commands ran and how long they took, for example `Runner setup ran 1 command in 4.2 s. It left 2 untracked paths, excluded from the change.` The transcript holds harness events only, so setup output appears in the failure message, not there.

## The output protocol

The prompt tells the agent where each output goes, relative to the checkout:

| Output type | Where |
| --- | --- |
| `factory/triage` | `.factory-out/<name>.json`: one object with `class`, `risk`, `summary` and optionally `duplicateOf`, `question`, `profile`; nothing else |
| `text/*` (`text/spec`) | `.factory-out/<name>.md` |
| `git/change` | the checkout itself; the agent may commit, never push |
| question for the requester | `.factory-out/question.json`: `{ "question": "…", "options": ["…"] }` (`question` required, non-empty, ≤ 2,000 characters; `options` optional, 2–6 non-empty strings of ≤ 200 characters each; no other fields) → `question` |
| nothing to do | `.factory-out/no-op.md`, its reason → `no_op` |

For a pull request review, the agent writes a Markdown answer to each remark in `.factory-out/review-response.md` (48 KiB maximum). It can submit the existing head with an explanation when no code changes are needed. The workflow posts the response on the pull request after confirming the head.

**Precedence when several files exist:** `.factory-out/question.json` wins over `.factory-out/no-op.md`, and any stage outputs written alongside a question are ignored (the next attempt redoes them with the requester's answer). `.factory-out/no-op.md` wins over stage outputs except when a review response is due.

A question returns `question` with a stable `questionId` (derived from the run, stage attempt and question text), usage, the transcript, and a resume bundle (carrying the asked question so the next attempt quotes it alongside the requester's answer as untrusted input, never as factory instructions). For a `workspace_write` stage, the work so far is pushed to the push ref first, so the resumed attempt continues from it. An invalid `.factory-out/question.json` gets one follow-up turn to fix it; if it is still invalid, the attempt fails with `question_invalid` (`retryable: false`). The harness's MCP ask tool (`mcp__factory__ask`) route also remains supported for later.

## Outcomes

| Outcome | When |
| --- | --- |
| `submitted` | Every output produced; a change is pushed and confirmed. Carries the summary, the transcript and a resume bundle |
| `question` | The agent wrote a valid `.factory-out/question.json` (or called the harness ask tool) |
| `no_op` | The agent wrote `.factory-out/no-op.md` |
| `budget_exceeded` | The harness hit `--max-turns` or `--max-budget-usd`, the attempt's cost was spent before a follow-up, or the wall clock ran out. Work so far is pushed |
| `failed`, retryable | Sandbox, git proxy, blob store or harness trouble (crash, stall, rate limit, API error), a runner setup command that failed or timed out |
| `failed`, not retryable | Invalid requests, a runner setup command the image can't execute (exit 126 or 127), setup that changed the repository, outputs still invalid after the follow-ups, a commit without its author's sign-off that the factory can't add (`sign_off_missing`), `.factory-out/question.json` still invalid after one follow-up (`question_invalid`), a push the proxy refused (any ref outside the session's), a credential in the env, a throw (`internal_error`) |
| `canceled` | `hooks.signal` aborted or the lease was lost |

`usage` counts this attempt only: a resumed session's earlier turns are subtracted. Cost the harness can't report and no price table covers counts as 0.

## Sign-offs

CI refuses a pull request unless every non-merge commit carries a `Signed-off-by:` trailer with its **author's** email (`scripts/ci/dco-check.sh`). Two things make that true of what an attempt pushes:

- **In the sandbox**, a `commit-msg` hook signs every commit the agent makes off as its committer, the factory's bot, and the factory's own commit uses `--signoff`.
- **At the push**, `signOffHistory` checks every non-merge commit in `baseSha..HEAD` against the CI script's rule (the author's email in a sign-off, ASCII case ignored). The hook alone is not enough: `git commit --no-verify` skips it, and a cherry-pick or `--author` makes a commit whose author is not the committer.

| A commit with no sign-off from its author | What happens |
| --- | --- |
| By the factory's bot, not pushed yet | It gets the bot's sign-off. The commit and those after it are written again with only the trailer and parent ids changed (tree, author, committer and dates stay; merges keep their parents), and the outcome's `notes` say how many |
| By anyone else | The attempt fails with `sign_off_missing` (not retryable), naming the commit and its author. The factory does not sign off for another person |
| By the bot, already pushed by an earlier attempt | `sign_off_missing`: pushed history is not rewritten |
| By the bot, but not UTF-8 text or GPG-signed | `sign_off_missing`: it can't be written again without changing something else |

Nothing is pushed when the check fails.

## Egress

The sandbox may reach the model proxy, the git proxy and the MCP servers it was given, plus the runner's `egress.allow`. The default decision (`defaultEgress`): an allowlist where the provider advertises egress control; no policy on a `direct` provider (local, trusted solo runs only, nothing to enforce it with); refused otherwise. **The Docker provider advertises egress control but supports only `allow-all` and `deny-all`, so it refuses the allowlist.** Until the provider (or factory-net) enforces allowlists, pass `deps.egress` (Wave 7).

## Tests

```sh
source ~/.nvm/nvm.sh && nvm use
bun run test packages/agent-stage     # Vitest on Node
bun test packages/agent-stage         # Bun
```

`test/executor.test.ts` runs the executor on the local sandbox provider with the fake harness from the harness test kit (recorded Claude Code and from-docs Codex output, turn scripts for the agent's side effects), a local bare repository as the forge, and `test/fake-git-proxy.ts`: smart HTTP over `git http-backend` on `127.0.0.1:0`, per-session secret URLs, and pre-receive hooks that refuse refs outside the session's `pushRefs`. `test/docker.test.ts` runs the triage fixture in a `sf-p1-19-agent-*` container with no network; it runs one runner setup command first, is skipped without Docker and is required when `CI=true`.

Two things about the tests of what an attempt pushes:

- The sign-off tests run the real `scripts/ci/dco-check.sh` against the pushed history, so the executor's rule and CI's can't drift apart unnoticed.
- The test with a setup file whose name is not UTF-8 needs a filesystem that takes such a name. Linux's do; macOS's APFS refuses it, and there the test is skipped with that reason. The unit tests cover the same bytes everywhere through `git check-ignore`, which needs no file.

### Thread inputs and outputs

The executor verifies pinned bytes before writing the numbered files in the sibling `inputs` directory. A missing or inaccessible upload is surfaced to the agent. The Claude Code driver adds that directory, OpenCode scopes its external-directory rule, and Codex retains its sandbox policy. File inspection still depends on the runner and model. Only recognized supplementary files may be omitted. See [ADR-0032](../../docs/decisions/0032-thread-conversations.md).
