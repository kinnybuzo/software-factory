# Contributing

Thanks for your interest in contributing to Software Factory. The project is under active pre-1.0 development (current version `0.3.0`), and we welcome bug reports, design feedback, documentation improvements, and pull requests.

Join our [Discord community](https://discord.gg/8jQhK2pZE) to ask questions, share ideas, and meet other contributors.

Please read our [Code of Conduct](CODE_OF_CONDUCT.md) before participating, and report security vulnerabilities privately via [SECURITY.md](SECURITY.md).

## Before you open a pull request

To keep review bandwidth focused and avoid merge conflicts in active areas of the codebase, **every pull request must justify its place before code is written**:

1. **Start from a maintainer-accepted issue.** Pick up an existing open issue labeled `good first issue`, `help wanted`, or `accepted`, or an issue where a maintainer has explicitly confirmed the scope in the comments.
2. **Wait for triage on new issues.** If you find a bug or want to propose a change, open an issue first and wait for a maintainer to confirm it before opening a PR. **Opening an issue and immediately submitting a PR for it without maintainer triage does not satisfy this requirement** and may be closed.
3. **Narrow exceptions (no pre-existing issue required):**
   - Small, clear documentation typo or broken-link fixes.
   - High-impact crashes, regressions, or data-loss bugs with a concrete, real-world reproduction on `main` (please still report security vulnerabilities privately via [SECURITY.md](SECURITY.md), not as public PRs).
4. **No drive-by audit bursts or speculative micro-PRs.** Automated/AI-generated sweeps of theoretical edge cases, unrequested refactors, or micro-optimizations without demonstrated user impact create merge conflicts for everyone and will be closed without review.
5. **Limit concurrent open PRs.** Please keep at most **2 open pull requests** at a time unless a maintainer has approved a stacked series, and batch closely related fixes in the same package into a single PR once the issue is accepted.
6. **Keep branches current.** Rebase onto `main` before requesting review; PRs with merge conflicts will not be reviewed until resolved.

Pull requests that do not follow these guidelines—including unlinked PRs, PRs linked only to untriaged self-filed issues, or out-of-scope changes—may be blocked or closed with a link back to this policy.

## Good first areas

- **Sandbox adapters.** Implement `SandboxProvider` for a new provider in `packages/sandbox/adapters/<name>`, and make it pass the shared conformance suite. The adapter guide lives in `packages/sandbox/README.md`.
- **Domain packs.** New workflow templates, gates and artifact renderers.
- **Harness drivers.** Drivers for more agent CLIs behind the `HarnessDriver` interface.

## Your first pull request

You need git, [Bun](https://bun.sh) 1.4.5 or newer, and Node.js 24. The commands below select Node with [nvm](https://github.com/nvm-sh/nvm#installing-and-updating); if you already have Node 24 another way, skip the nvm line. This path needs no Docker, API keys or agent CLIs.

1. Pick an open [`good first issue`](https://github.com/agentrail-co/software-factory/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) or [`help wanted`](https://github.com/agentrail-co/software-factory/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22) issue. Read its comments to see whether someone has claimed it, and search the [open pull requests](https://github.com/agentrail-co/software-factory/pulls) for its number. If it's free, comment that you're taking it.
2. Fork the repository on GitHub, then clone your fork and create a branch:

   ```sh
   git clone https://github.com/<your-username>/software-factory.git
   cd software-factory
   git switch -c my-change
   ```

3. Install the dependencies and run one small test file on both runtimes. nvm reads the Node version from `.nvmrc`; run `nvm use` again in each new shell.

   ```sh
   source ~/.nvm/nvm.sh && nvm install && nvm use
   bun install --frozen-lockfile
   bun run test packages/harness/test/jsonl.test.ts   # Vitest on Node 24
   bun test packages/harness/test/jsonl.test.ts       # Bun's own test runner
   ```

   Both commands should report no failures.
4. Make your change. While you work, run the test files next to it with the same two commands.
5. Run the full check. The focused tests are only for quick feedback; a pull request needs this to pass.

   The full check runs more of the system than the first test did, so it needs a few more tools on your `PATH`:

   - **Python 3.12 or later** (`python3`): the sandbox's process wrapper and egress relay, used by harness and sandbox tests.
   - **Go** 1.24 or later: tests that build `go/factory-net`. Each `go.mod` pins its Go version, and Go downloads that toolchain automatically.
   - **OpenSSL** (`openssl`): tests that create TLS certificates for HTTPS workers and nodes.

   Docker is optional: the Docker suites skip when no Docker daemon is reachable.

   ```sh
   bun run check
   ```

   Before you open the pull request, also run the checks CI runs on every pull request:

   ```sh
   bun run secrets:scan                          # gitleaks over the history; skips with a hint if gitleaks is missing
   bash scripts/ci/dco-check.sh origin/main HEAD # every commit carries a matching Signed-off-by
   ```

   `bash scripts/ci/install-gitleaks.sh` installs the pinned gitleaks.

6. Commit with a [DCO sign-off](#sign-off-your-commits) and push to your fork:

   ```sh
   git add <files-you-changed>
   git commit -s -m "Describe your change"
   git push -u origin my-change
   ```

7. Open a pull request against `main`. Fill in the [template](.github/PULL_REQUEST_TEMPLATE.md) with what changed, why, and the commands you ran.

## Ground rules

- Read [AGENTS.md](AGENTS.md); its toolchain and code-style rules apply to humans too.
- `bun run check`, `bun run secrets:scan` and the DCO check must pass.
- Copied third-party code needs an entry in [THIRD_PARTY.md](THIRD_PARTY.md).
- Open a pull request against `main` referencing the maintainer-accepted issue (`Closes #<number>`). It merges once reviewed and the `CI passed` check is green.

## Checklist by area

Contracts each area relies on. Check the ones your change touches.

- **Harness drivers** (`packages/harness`): implement the `HarnessDriver` interface and parse the agent CLI's event stream from recorded, sanitized fixtures. Never start a real agent CLI or call a model API in tests. The sandbox never receives upstream model keys, forge write tokens or SSH keys.
- **Gates** (`packages/gates`, `packages/verify`): gates run offline and deterministically in the verifier, and read their policy from `.factory/` at the trusted base commit, never from the change under test. Every result produces an evidence card a reviewer can rerun. `packages/gates/src/contract.ts` and `packages/verify/src/contract.ts` are shared contracts: propose changes to them in an issue first.
- **CLI** (`packages/cli`): each command's help lives in its `*-args.ts` (`*_USAGE` and `*_USAGE_LINE`) and is listed in `USAGE` in `src/args.ts`, so `factory --help` stays complete. Keep exit codes consistent (0 success, 1 the checked thing failed, 2 usage) and update `packages/cli/README.md` for user-visible changes.
- **Persistence** (`packages/store` and callers): the event log is append-only. Code must run on both Bun and Node, so runtime-specific APIs (`bun:sqlite`, `node:sqlite`) stay in adapter files with a twin for the other runtime (`@agentrail/store/sqlite-bun`, `@agentrail/store/sqlite-node`). A schema change must keep a store written by the previous release readable (as the 0.1 to 0.2 upgrade in `CHANGELOG.md` does), with a test that opens such a store.
- **Tests**: put them in `test/` next to `src/`, named `*.test.ts`. They must pass under Vitest on Node 24 and under `bun test`, so import from `vitest` and use only `describe`, `it`, `expect`, `beforeEach`/`afterEach`, `vi.fn` and `vi.spyOn`. No `vi.mock`: inject dependencies instead. Use fixtures and fakes for forges and models, and obviously fake secrets (`test-token-…`).

## License

The project is licensed under the [Apache License 2.0](LICENSE). By contributing, you agree that your contribution is licensed under it too (section 5 of the license). You keep the copyright on your work.

## Sign off your commits

We use the [Developer Certificate of Origin](https://developercertificate.org/) (DCO) instead of a contributor license agreement. Signing off a commit certifies that you wrote it, or otherwise have the right to submit it under the project's license. Add the sign-off with `-s`:

```sh
git commit -s -m "Fix the lease renewal race"
```

That appends a line with the name and email from your git config, which must match the commit's author:

```text
Signed-off-by: Your Name <you@example.com>
```

The `DCO sign-off` CI job checks every commit in a pull request. If it fails, add the missing sign-offs and force-push:

```sh
git rebase --signoff origin/main
git push --force-with-lease
```
