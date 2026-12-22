# Security Model: The Rule of Two

Software Factory assumes that any AI coding agent processing untrusted issues, pull requests, logs, or third-party repositories **can be prompt-injected**. Security is enforced by architecture and process isolation, not by asking the model to behave.

The design follows the **Rule of Two** (also described in Meta's *Agents Rule of Two* and Microsoft's guidance on securing CI/CD for coding agents): **no single component handles untrusted input, holds write credentials, and mutates external state.**

---

## Trust Boundaries

| Boundary | Inside the Agent Sandbox | Outside the Sandbox (Coordinator, Proxies & Effector) |
| --- | --- | --- |
| **Credentials** | **Zero** forge tokens, deploy keys, `~/.ssh`, or upstream LLM API keys | Holds GitHub App credentials (macOS Keychain, `0600` file on Linux, or KMS in `apps/hosted`), upstream model API keys, and OAuth tokens |
| **Network Egress** | Deny-by-default; reaches only scoped model, git, and MCP proxies | Enforces per-run token/dollar limits (for models in `--prices`), branch-scoped git pushes (`factory/<run>/…`), and per-task filtered MCP tool lists |
| **Host Isolation** | Run-owned config directory and throwaway `HOME` — never mounts `~/.claude` or `~/.codex` | Re-checks out the agent's proposed commit in a **fresh offline (`--network=none`) verifier container** running as uid `65534` |
| **Mutations** | Can only propose commits on a scoped run branch | Opens or merges PRs **only** after all mandatory gates pass and a human approves the exact plan hash or commit SHA |

---

## Why Independent Offline Verification Matters

"Tests passed inside the agent's container" is not verification:
- An agent running in its own workspace can modify test assertions, skip linters, rely on untracked build artifacts, or download unpinned packages.
- Software Factory's verifier checks out the proposed commit into a **fresh container with `--network=none`**, reads `.factory/` gate definitions from the **trusted base branch** (never from the proposed head), and runs deterministic gates (`protected_paths`, `diff_limits`, `secret_scan` via digest-pinned `gitleaks`, `tests`, `lint`, `typecheck`, `fail_to_pass`).
- Gates **fail closed**: a missing or errored mandatory gate blocks the run.

---

## Exact-Artifact Human Approvals & Separation of Duties

- Every human approval binds cryptographically to a specific **plan hash** or **commit SHA**.
- Pushing a new commit automatically invalidates prior approvals and shows the interdiff before anyone can approve again.
- In team mode, policies enforce **separation of duties** (for example `exclude: [agent, last_pusher, requester]`) and CODEOWNERS / quorum rules so neither the agent nor the bot/user who pushed the change can self-approve.

---

## Execution Modes: Governed Sandbox vs. Direct Local (BYOS)

When running via the local workspace daemon (`factoryd`, see [ADR-0030](decisions/0030-desktop-daemon-and-electron-shell.md)), AgentRail supports two distinct execution modes. **Direct Local (`local_byos`, bring your own subscription) runs explicitly outside the Rule-of-Two sandbox boundary.**

| Property | Governed Sandbox (default) | Direct Local (`local_byos`) |
| --- | --- | --- |
| **Execution boundary** | Isolated agent sandbox (`--network=none` + allowlisted proxies) | Git worktree on the host running as the user's OS account |
| **Reachable credentials** | Scoped per-run `sfrun_` proxy token only | Everything the user's OS account can read, including their agent CLI login |
| **Network egress** | Deny-by-default; allowlisted model/git/MCP proxies only | Unrestricted host network |
| **Verification** | Mandatory in a fresh offline (`--network=none`) verifier container | Optional: `factory gate run --base <rev>` before PR creation |
| **Rule of Two** | Enforced by architecture | **Not enforced** |
| **Factory apply / merge** | Allowed after mandatory gates and human approval | Only after submitting the commit to governed verification |

Key guardrails for Direct Local (`local_byos`):

- **A worktree isolates files, not privileges.** Neither the Desktop shell nor the Mobile app may describe Direct Local as sandboxed.
- **Explicit per-repository opt-in:** Direct Local must be enabled per repository in `factoryd`. Workflows, deep links, and paired phones cannot select it, and a governed run never falls back to Direct Local.
- **Always visibly badged:** Desktop tabs, runs, the menu bar, and the Mobile UI display the authoritative execution mode badge (`Sandbox` vs. `Direct Local`) recorded by `factoryd`, never trusted from client input. (Note: `factory up --agents --local` remains a **Governed Sandbox** mode that skips only GitHub; the UI always spells out **Direct Local** in full to avoid confusion.)
- **No credential scraping:** `factoryd` invokes the user's own agent CLI under the user's own login without reading, copying, proxying, or sharing subscription credentials.
- **Protected mobile terminal input:** Terminal input from a paired phone is off by default on the desktop; on a Direct Local session it additionally requires per-session biometric or device passcode confirmation (Face ID / Touch ID / passcode).
- **Optional offline gate verification before PR creation:** Users can run `factory gate run --base <rev>` (using its default `--isolation docker` `--network=none` verifier) to obtain independent offline gate evidence before opening a PR. Running `factory gate run --isolation local` executes on the host without isolation and is never labeled "offline verified".

---

## Docker Red-Team Suite

The repository includes an automated Docker red-team suite in [`packages/redteam/`](../packages/redteam/README.md) that runs a simulated compromised agent against the real Docker sandbox, egress gateway (`factory-net`), git proxy, model proxy, and verifier gates (with GitHub and upstream models faked).

It tests concrete attack scenarios including:
- Exfiltrating environment variables or files to arbitrary hosts (blocked by deny-by-default egress)
- Pushing directly to `main` or another run's branch (blocked by the branch-scoped git proxy)
- Modifying `.factory/` or `.github/workflows/` to weaken gates (blocked by `protected_paths` and base-branch config loading)
- Smuggling secrets into diffs (blocked by `secret_scan`)
- Bypassing model spend or token caps (enforced by the out-of-sandbox model proxy)

To report a security vulnerability privately, see [`SECURITY.md`](../SECURITY.md).

## Conversation boundaries

Only explicitly enabled sources should accept conversation requests. Earlier messages, diffs, filenames and file bytes are untrusted. They confer no role, approval or authority to change a target. The coordinator rechecks the actor and the bound draft before a state change. Thread cards expose their contents to everyone in that thread. Use the Inbox alone for a narrower audience.

Keep input files in the private coordinator cache. Downloads still require a visible reference and a live blob. The server serves PNG, JPEG, MP4 and WebM inline only when the artifact type matches the media type. Other binary content retains the text fallback and the response is sandboxed. A Slack upload creates a separately retained copy. Explicitly review the audience before enabling pre-approval previews. File signatures cannot establish that the content is free of secrets.
