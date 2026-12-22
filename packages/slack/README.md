# @agentrail/slack

The factory's Slack app over Socket Mode (P2-26; ADR-0015 and ADR-0016). Wiring it into `factory up` is P2-31's (`packages/cli/src/up-people*`).

## Pieces

| Module | What it does |
| --- | --- |
| `socket.ts` (`createSocketModeClient`) | Opens a connection with `apps.connections.open`, waits for `hello`, hands each envelope to `handle`, and acknowledges it only when `handle` says so. Reconnects at once on `disconnect` (`warning`, `refresh_requested`), closing the old socket once the new one says `hello` and its envelopes are answered; stops on `link_disabled` and on auth errors retrying can't fix; reconnects a dropped socket, a failed open or a missing `hello` with exponential backoff and jitter (1 s doubling to 30 s, at least `Retry-After`). Uses the global `WebSocket`; `ws:` URLs only on loopback. |
| `app.ts` (`createSlackApp`) | What each envelope means and when it may be acknowledged (below). `postApproval(channel, item)` posts an approval card. |
| `cards.ts` | Block Kit approval cards. Buttons only for low tier; everything else links to `/runs/<id>` on the web. |
| `link.ts` (`memoryLinkCodes`) | One-time codes for `/factory link`: 10 minutes, single use, kept as SHA-256 digests, one live code per identity. |
| `web-api.ts` (`slackWebApi`) | `apps.connections.open` (app-level token), `chat.postMessage`, `chat.postEphemeral`, `chat.update` (bot token). Errors carry Slack's error code, never a token. |

## Envelopes

- **`events_api` and `slash_commands`** (except `/factory link` and `/factory help`) become a `VerifiedDelivery` with `auth: "connection"` and `transport: "socket_mode"`, one per configured Socket Mode source (`sources`). The event key is the Events API `event_id`, else `sha256:` of the payload. Each goes through intake's `parse` and `recordAndSubmit`, which persists the decision before recording it. The envelope is acknowledged after that; if intake or the coordinator fails, it isn't, and Slack redelivers it, which the durable admission finishes once. A slash command's reply (submitted, not linked, no requester role, nothing configured) goes in the acknowledgement when Slack accepts a response payload, else through `chat.postEphemeral`.
- **`/factory link`** issues a code for the Slack identity that ran it and shows it only to them, with the web page to enter it on (`linkPageUrl`, default `<webBaseUrl>/link`). The coordinator's page shows the Slack user and workspace. The signed-in directory user confirms the binding with a second POST. An identity already bound gets no code: moving it needs an admin to unbind it first. Nothing is recorded through intake.
- **`interactive` `block_actions`** from a card's Approve button:
  1. The Slack identity (team and user ids from the payload) is resolved through `DirectoryView` as it is now. An identity bound to nobody is refused, offered the link, and never reaches the coordinator.
  2. The approval is read again (`approvals`, the Inbox's view) and the card's mode re-checked: a high-tier approval, or one whose friction Slack can't carry, is never decided from Slack, whatever the button says.
  3. `Coordinator.act(run, { kind: "decide", decision: "approve", bindsTo }, actor, key, { channel: "slack", authenticatedBy: <the Slack identity> })`. The coordinator re-resolves the proof in its own transaction and applies policy, eligibility and separation of duties (`samePerson`), as for the web. The actor is always whoever the identity names now, never anything from the card: a rebound identity acts as its new owner, and is excluded from runs its old owner requested.
  4. The envelope is acknowledged once the coordinator has answered. A refusal is shown to the person; an acceptance updates the card. The approval is read again: while its quorum is open the card shows the votes so far and keeps its button. Once it no longer waits, the card closes with its recorded status (`outcomes`, the run's `ApprovalView.status`). It says "Approved by" only for a satisfied approval, and names any other outcome (a requester's withdrawal is recorded as a rejection). When the status can't be read, or `outcomes` isn't given, the card closes with neutral text and a link: being gone from the Inbox doesn't mean approved. A redelivered tap (same action) is acknowledged quietly; the action key makes it land once anyway.
- **Other workspaces** (`teams`, when set) are acknowledged and dropped.

## Cards

`cardMode(item)` gives buttons only when the approval's `riskTier` is `low`, its policy's channels (if any) include `slack`, and it needs neither a written reason nor viewing the artifact. Request changes and reject always need a comment, so they're on the web. Card text is escaped for mrkdwn, so a title can't mention `@channel` or forge a link. The button's value names the run, the approval and the bindings shown; it's validated, not trusted.

## Tests

`test/fake-slack.ts` has a Socket Mode server (a minimal RFC 6455 server over `node:net`, so the client uses the runtime's real `WebSocket`), a fake Web API, both on `127.0.0.1:0`, and a fake clock. Envelope fixtures are synthetic, built from Slack's documentation. `test/app.test.ts` runs the real intake matcher and admission store, the real directory and the real approval policies behind a fake coordinator. Nothing calls Slack.

## Not verified

- Every payload shape against a live workspace (envelopes, `block_actions`, slash commands, Enterprise Grid ids).
- Whether Slack redelivers an unacknowledged envelope under the same `envelope_id`, and whether its payload is byte-identical (the slash command event key is the payload's digest).
- The 3-second limit for Socket Mode acknowledgements: the Socket Mode guide doesn't state it; it is Slack's limit for slash commands and interactions over HTTP.

## Optional thread conversations

An enabled mention source admits a thread before fetching history. Reactions and assistant status have separate retry state. The thread publisher updates its own approval card while the notification outbox manages the Inbox card. See the [configuration and migration guide](../../examples/thread-conversations/README.md).
