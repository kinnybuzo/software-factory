# Team quickstart

Set up one repository for 3–15 engineers. Plan on 45–60 minutes *(est.)*, plus the first run. The setup times and expected results below are estimates. The owner's live checks are still ahead.

- An always-on Mac mini or small VM is the **coordinator**. It holds the team's history, runs the gates and makes changes on GitHub.
- Engineers' laptops are **workers**. They run agent attempts in Docker. Start with two laptops in the same pool so work has somewhere to go if one closes.
- Maintainers' laptops can also hold **replicas**. A replica lets its owner browse a copy of the team history offline.
- Tailscale or Headscale connects the machines. Slack brings approvals and requests into the team's workspace.

## Current team-mode limits (0.3.0)

**A lost coordinator machine stops the team until it is back with its original store.** Nothing takes over automatically in 0.3.0. Replicas can still show their last copy. Coordinator promotion and backup-based recovery are planned for the next release. [Backup runbook](runbooks/backups.md)

- A process restart on the same machine with the same store is supported. A PR or comment can still duplicate if the provider completes the original call more than two minutes after the factory lost track of it. Notifications can arrive more than once. [Restart runbook](runbooks/coordinator-restart.md)
- A full replica contains restricted data. Keep it on an admin's or maintainer's own machine. Other roles browse the coordinator while online.
- A webhook relay can read the deliveries it carries. Self-host it or accept the hosted relay's terms. The coordinator checks the provider's signature and does not trust the relay's timestamps. It records deliveries the relay evicted before it could fetch them as lost.
- Slack and Linear requests need a linked directory user with the requester role. An unbound person is offered a link. If a GitHub requester is unbound, use GitHub for approvals that exclude the requester.
- Admins, maintainers and approvers need the provider's stable numeric account ID on each GitHub and tailnet binding.

## Questions between agents

Two teammates running Factory MCP sessions on the same coordinator and repository can opt into [direct questions and replies](../packages/factory-mcp/README.md#questions-between-teammates-agents). The coordinator owner grants the peer scopes separately for each run. The receiving agent checks its inbox during heartbeats. Both attempts must be active for an exchange. Use [team context](team-context.md) for information that should outlive an attempt.

## 1. Before you start

- [ ] **Machines.** Set aside the coordinator and at least one worker. Install Git and the factory on each machine, and Docker on the coordinator and workers. A second worker lets you try the [worker-offline runbook](runbooks/worker-offline.md).
- [ ] **GitHub and model access.** The repository owner can install a write-capable GitHub App on one test repository and supply a model API key and a spending limit. Complete the [solo guide](quickstart.md) through the first live run before inviting the team. Use its install, repository setup, image build and GitHub App instructions. Build the repository's runner and the egress gateway on the coordinator and each worker. Keep the App and model credentials on the coordinator.
- [ ] **People.** Pick a requester and at least two other people who can review high-risk changes. Collect their GitHub logins and numeric user IDs, and their tailnet logins and numeric user IDs as reported by WhoIs. Each teammate can get their own GitHub ID with `gh api user --jq .id`. Use `user.id` from the [factory-net WhoIs response](../go/factory-net/README.md#api) for the tailnet ID. Make sure your reviewers are eligible under the repository's CODEOWNERS rules.
- [ ] **Tailnet.** Have a tailnet admin apply the grants below. For Tailscale, use an OAuth client allowed to enroll nodes with the coordinator and worker tags *(not yet tried live)*. For Headscale, have a server with TLS and pre-auth keys for the two tags. Keep enrollment credentials out of the repository.
- [ ] **Slack.** Have a workspace admin install a Slack app with Socket Mode enabled and provide its workspace ID, app-level token, bot token and signing secret. The factory's Socket Mode path uses the two tokens.
- [ ] **Optional services.** Linear needs a workspace and an OAuth app with `actor=app`. Sentry and PagerDuty need accounts and webhook integrations. If you use a relay, arrange its HTTPS domain, hosting, budget, abuse policy and privacy terms before pointing providers at it. Mobile web push needs a secure web origin. Decide whether to enable Tailscale HTTPS certificates, which publish the certificate names in Certificate Transparency logs.

If you built from source, add the directory holding the compiled sidecar to your PATH in the terminals that run it. The source build in the solo guide sets `FACTORY_CHECKOUT_DIR`.

```sh
export PATH="$FACTORY_CHECKOUT_DIR/go/factory-net/bin:$PATH"
```

## 2. Set up the tailnet (about 10 minutes, est.)

In this example the coordinator's tailnet name is `mini`. Substitute your names and account IDs throughout. Run the shell commands on the named machine, from its own clone of the repository. Use a short clone path. macOS limits the full Unix socket pathname to 103 bytes. Keep each long-running process in its own terminal. Keep `.factory-net/` and `.factory-local/` out of Git.

Merge this example into your tailnet policy. Replace the example people and limit the preview grant to people who need to see previews. Review any existing broad grants so they do not give workers extra access.

```json
{
  "groups": {
    "group:factory-team": ["alice@example.com", "dev@example.com", "priya@example.com"]
  },
  "tagOwners": {
    "tag:factory-coordinator": ["alice@example.com"],
    "tag:factory-worker": ["alice@example.com"]
  },
  "grants": [
    {
      "src": ["tag:factory-worker"],
      "dst": ["tag:factory-coordinator"],
      "ip": ["tcp:7350", "tcp:7351"],
      "app": {
        "agentrail.dev/cap/factory": [{ "role": "worker", "pools": ["local"] }]
      }
    },
    {
      "src": ["group:factory-team"],
      "dst": ["tag:factory-coordinator"],
      "ip": ["tcp:7347", "tcp:7350"]
    },
    {
      "src": ["group:factory-team"],
      "dst": ["tag:factory-worker"],
      "ip": ["tcp:7400-7449"]
    }
  ]
}
```

Port 7350 serves worker and replica sync. Port 7351 is for the workers' Docker relays. Port 7347 is the web app in this guide. Preview URLs use worker ports 7400–7449 by default, while the attempt runs. Keep the preview grant in step with any port range you change. Browsers use the engineer's own tailnet login.

On the coordinator, provide the OAuth client secret in the environment of the node process for first enrollment. Start the node as the same OS user who will run the coordinator.

```sh
read -rs FACTORY_NET_OAUTH_CLIENT_SECRET
export FACTORY_NET_OAUTH_CLIENT_SECRET
factory-net node --state-dir "$PWD/.factory-net/mini" --hostname mini --tag tag:factory-coordinator --git-port 7353
```

The tailnet coordinator refuses to start unless its factory-net node has a fixed, nonzero Git proxy port. The data plane on 7351 forwards workers’ Git traffic to that loopback port. Keep `--git-port 7353` on every start and use a different port for the optional hooks listener.

On Headscale, set `FACTORY_NET_CONTROL_URL` to the server's HTTPS URL and use the tagged pre-auth key in `FACTORY_NET_AUTHKEY` instead of the OAuth secret. Omit the tag flag. Use the same change for workers. Save the policy with your control server and confirm the node is enrolled with its intended tag. Keep each node's state directory for its next start.

## 3. Start the coordinator and add people (about 5 minutes, est.)

1. In the coordinator's clone, remove the solo `spec.approvals` block from `.factory/workflows/dev.issue-to-pr.yaml`. The built-in change review excludes the requester and the person who started the run. High-risk review needs two people. Commit the repo setup and push it to the default branch. Leave test issues unlabelled until the directory and budgets are set up.
2. Save a price table at `.factory-local/prices.json` using the format in the [solo guide](quickstart.md#7-start-the-factory-under-a-minute). The placeholder rates below illustrate the format in USD per million tokens. Copy the relevant rates from the solo guide and confirm current pricing for your models before admitting work. The factory can enforce the run's dollar cap only for priced models.

   ```json
   {
     "*": { "inputPerMTok": 2, "outputPerMTok": 10 }
   }
   ```

3. Start the coordinator. Enter the key when the shell waits for input. Replace the example GitHub login and repository with your own. Use the same state directory, coordinator node name, owner, tailnet socket and ports on every start.

   ```sh
   factory validate
   read -rs ANTHROPIC_API_KEY
   export ANTHROPIC_API_KEY
   factory up --agents --serve-workers --node mini --repo acme/app --owner alicechen --prices .factory-local/prices.json --tailnet-socket .factory-net/mini/factory-net.sock --web-port 7347 --state-dir .factory-local
   ```

   The first coordinator start creates an installation ID if this OS account has none. Back it up now in private storage apart from the state directory. [Find the installation ID](runbooks/backups.md#back-up-the-installation-id)

4. In another terminal on the coordinator, initialize the directory once. Bind the first admin's person-owned tailnet login. Replace every example GitHub login and numeric ID with the intended person's own values before running these commands. Use your own tailnet identities too.

   ```sh
   factory team init --id alice.chen --github alicechen:12345
   factory team bind alice.chen --tailnet alice@example.com:23456
   factory team add dev.patel --role requester,approver --github devpatel:34567 --tailnet dev@example.com:45678
   factory team add priya.shah --role maintainer --github priyashah:56789 --tailnet priya@example.com:67890
   ```

   An admin can manage the directory and team policy. A maintainer can handle runs, approve and hold a replica. An approver can decide reviews they are eligible for, a requester can submit work, and a viewer can browse allowed runs. Give requesters the approver role as well if they should review plans for their own requests. The change review still excludes them from approving the result.

5. If the coordinator has a browser, get a one-time owner link there and open it before the printed expiry, within two minutes. Keep the link private.

   ```sh
   factory login --state-dir .factory-local
   ```

   On a headless coordinator, skip the link. Admins and teammates can open `http://mini:7347` from their own tailnet nodes. Use the tailnet DNS name if the short name does not resolve in a browser. You should see your own directory identity *(est.)*.

## 4. Start a worker on each laptop (about 5 minutes each, est.)

Use a distinct tailnet name for each worker. This example keeps the pool name `local` created by the repository setup, so routing and the worker grant agree. The name denotes a pool. Its Docker agents run on the laptops.

```sh
read -rs FACTORY_NET_OAUTH_CLIENT_SECRET
export FACTORY_NET_OAUTH_CLIENT_SECRET
factory-net node --state-dir "$PWD/.factory-net/worker" --hostname worker-dev --tag tag:factory-worker
```

In a second terminal, start the relay. It sends sandbox Git and model traffic to the coordinator's data plane. Keep the relay and node running.

```sh
factory-net relay --socket "$PWD/.factory-net/worker/factory-net.sock" --coordinator http://mini:7351 --port 7310
```

In a third terminal, start the worker.

```sh
factory worker --coordinator mini --pool local --tailnet-socket .factory-net/worker/factory-net.sock --relay http://127.0.0.1:7310 --state-dir .factory-local/worker --ready-json
```

Expect a `ready` JSON line with the node name and `local` in the granted pools *(est.)*. If `local` is missing, check the worker's tag, the app capability and the pool name. If you use Linux, check that the relay can bind the Docker bridge. On a second laptop, repeat with a different host name.

## 5. Start a maintainer's replica (about 3 minutes, est.)

Use a **person-owned** tailnet node, separate from any tagged worker on the same laptop. Open a fresh terminal for the replica’s node and clear any inherited worker enrollment settings.

```sh
unset FACTORY_NET_OAUTH_CLIENT_SECRET TS_CLIENT_SECRET FACTORY_NET_AUTHKEY TS_AUTHKEY TS_AUTH_KEY FACTORY_NET_CONTROL_URL TS_CONTROL_URL
```

For a reachable local `tailscaled` LocalAPI, start the system backend below after signing into Tailscale or Headscale as the maintainer.

```sh
factory-net node --backend system --state-dir "$PWD/.factory-net/person"
```

If the local API is unavailable, enroll an embedded node using an untagged auth key for that maintainer. For this embedded option on Headscale, set `FACTORY_NET_CONTROL_URL` to the same HTTPS URL as for the worker. Pick one node command and keep the state directory that it enrolled.

```sh
read -rs FACTORY_NET_AUTHKEY
export FACTORY_NET_AUTHKEY
factory-net node --state-dir "$PWD/.factory-net/person" --hostname replica-priya
```

As the maintainer, in a second terminal:

```sh
factory replica --coordinator mini --tailnet-socket .factory-net/person/factory-net.sock --owner priya.shah --state-dir .factory-local/replica
```

Wait for `up to date with mini` *(est.)*. In a third terminal, get the local login link.

```sh
factory login --state-dir .factory-local/replica
```

Open the link on that laptop. Once it has copied the history, take the laptop offline and refresh the page. You can browse the copy and the replica banner shows its sync state *(est.)*. Use the coordinator for approvals and other writes.

## 6. Set team policy and budgets (about 5 minutes, est.)

Save this example as `.factory-local/team-policy.yaml`. It requires a passing secret scan before a change can be applied and sets a team-wide monthly admission limit. Keep the secret scan in the repository workflow. A repository can make the gate stricter.

```yaml
apiVersion: factory/v1beta1
kind: TeamPolicy
spec:
  floors:
    gates:
      - { kind: builtin.secret_scan, enforcement: hard_mandatory, required: true }
  budgets:
    monthly: { max_cost_usd: 200 }
```

On the coordinator, read the policy first. Use version 0 for the first write. If there is already a policy, use the version you read, and keep the rules your team still needs.

```sh
factory validate .factory-local/team-policy.yaml --kind TeamPolicy
factory validate --team-policy .factory-local/team-policy.yaml
factory team policy show
factory team policy set .factory-local/team-policy.yaml --expect 0
factory team group platform --member dev.patel --repo acme/app --daily-usd 20 --monthly-usd 100
```

A group command replaces that group's membership, repository list and budget. The coordinator checks applicable team, group and repository limits when it admits a run and reserves its estimated cost. Set repository limits in `.factory/factory.yaml` and per-run dollar and time limits in the workflow. A run keeps the workflow and policy it started with. Confirm the prices and limits before your first labelled issue.

## 7. Connect Slack (about 10 minutes, est.)

1. Enable Socket Mode and Interactivity. Add the `/factory` slash command. Give the app-level token `connections:write` and the bot `commands`, `chat:write` and `im:write` for commands, messages and opening DMs. Grant the bot `channels:history` for public channels, `groups:history` for private channels and `im:history` for DMs so the coordinator can find a post after a crash. If a restart needs to reconcile a post and the bot cannot read its history, the delivery stays marked `outcome_unknown` in the coordinator's `people-outbox.json` for a person to review. Reinstall an existing app after adding scopes. For mentions, also subscribe to `app_mention` with `app_mentions:read`, invite the bot to the channel and add a `slack.app_mention` intake source.
2. Store `slack.app_token` and `slack.bot_token` on the coordinator. On macOS add generic-password entries in Keychain Access with service `agentrail-factory` and the secret names as accounts. On Linux use one owner-only file (0600) per secret name in `~/.config/agentrail/secrets` (0700), or under `$XDG_CONFIG_HOME/agentrail/secrets`.
3. In the generated `.factory/factory.yaml`, add `spec.integrations.slack` and append the `slack_cmd` source to `spec.intake.sources`. Use the example to place those two entries in your existing file. Keep the `verify_prs` source and the other sources, pools, defaults and budgets the repository already uses. Replace the example workspace, channel and repository.

   ```yaml
   apiVersion: factory/v1beta1
   kind: Factory
   metadata: { name: app }
   spec:
     intake:
       sources:
         - id: issues
           type: github.issue_labeled
           filter: { label: factory, repos: [acme/app] }
           admission: { requester_roles: [write], ignore_bots: true, on_rejected: notify_requester }
           workflow: dev.issue-to-pr
         - id: slack_cmd
           type: slack.command
           filter: { repo: acme/app, command: /factory, channel: C0FACTORY }
           workflow: dev.issue-to-pr
     pools:
       local: { providers: [{ type: docker, isolation: container }], max_concurrent_runs: 2 }
     routing: [{ default: local }]
     defaults: { runner: default, permissions: read_only, harness: claude-code }
     budgets:
       daily: { max_cost_usd: 50 }
       max_concurrent_runs: 2
     integrations:
       slack: { team: T0ACME42 }
   ```

4. Validate and [restart the coordinator](runbooks/coordinator-restart.md) with the same startup command.

   ```sh
   factory validate --team-policy .factory-local/team-policy.yaml
   ```

5. Have each person run `/factory link` in Slack. Open the link page while signed into the coordinator as that person, enter the private code and confirm. In the configured channel, `/factory Fix the parser's empty-input bug and add a regression test` submits a separate work item *(est.)*. Try that after the first GitHub run.

### Choose a command prefix

For Slack, register the slash command in your app and use the same `filter.command` on every Socket Mode `slack.command` source. With one distinct command, for example `/helper`, the app uses it for work, `/helper help`, `/helper link` and account-linking prompts. With multiple commands or no command filter, help and linking retain `/factory`. Slack mentions use the authenticated bot's user ID, so changing its display name does not affect routing.

For GitHub, set `filter.prefix` on a `github.issue_comment` source to replace `/factory` for that source. For example, `filter: { repo: acme/app, prefix: /build }` accepts `/build run` and `/build retry` over signed webhooks and polling. The prefix is one token of up to 64 characters. The installed app's mention remains valid independently, and the same repository permissions apply.

**Optional intake.** Add each source to `spec.intake.sources` with its own ID, a target workflow and a repository filter. Choose a workflow suitable for what the source sends.

- **Linear:** use `linear.agent_session_created` and set `spec.integrations.linear` with the source ID, organization UUID and app user UUID. Set `poll` to true for polling. Store the OAuth app actor token as `linear.token`, and bind each requester's Linear organization/user UUID pair in the directory. Assign a test issue to the app from a linked account. For webhook delivery, also store the source signing secret.
- **Sentry and PagerDuty:** start with `sentry.issue_alert` or `pagerduty.incident_triggered`. Store the signing secret as `intake.<source_id>.signing_secret`. A direct webhook needs HTTPS ingress to the coordinator's loopback hooks listener. Use the startup command below for direct delivery and route only the provider's `/hooks/v1/<source_id>` endpoint to the loopback listener. For a webhook relay, register one endpoint per source, set `spec.integrations.relay.origin` and its source-to-endpoint mapping under `endpoints`, and store the endpoint's private key as `relay.<source_id>.private_key`. Give the provider the relay's endpoint URL. Confirm the delivery and admission in **Intake**.

For direct Sentry or PagerDuty webhooks, use this in place of the startup command in step 3. Use the same repository, GitHub login and model key as in step 3.

```sh
factory up --agents --serve-workers --node mini --repo acme/app --owner alicechen --prices .factory-local/prices.json --tailnet-socket .factory-net/mini/factory-net.sock --web-port 7347 --state-dir .factory-local --hooks-port 7352
```

## 8. Run one small issue (about 10 minutes, est.)

1. As the requester, label an open GitHub issue `factory`. Pick a small fix with a regression test. The person adding the label needs write access to the repository.
2. Open **Runs** on the coordinator. Check the worker terminal for the run and stage as the laptop takes its first attempt *(est.)*. Answer any questions in **Needs you**. For medium or high risk the requester reviews the plan before implementation.
3. After the gates pass, a different, eligible reviewer checks the draft PR and the change in the factory. A low-risk approval can use Slack if the linked reviewer receives an actionable card. For medium and high risk, follow the card to the web app and inspect the diff. An approval is for the exact change shown.
4. Check GitHub for the merge and the run for its final status *(est.)*. If something blocks, read the run's **Timeline** or the **Intake** entry before sending the request again.

When you have a run you can interrupt, try the [worker-offline](runbooks/worker-offline.md) and [coordinator-restart](runbooks/coordinator-restart.md) runbooks. For maintenance, see [upgrade](runbooks/upgrade.md) and [backups](runbooks/backups.md).
