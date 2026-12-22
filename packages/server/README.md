# @agentrail/server

The coordinator's HTTP API v0 and the server behind `factory up` (P1-05). It implements [`packages/contracts/src/api.ts`](../contracts/src/api.ts) exactly, as a [Hono](https://hono.dev) fetch handler over an injected `ReadModelSource`. It holds no GitHub and no gate-engine code: verify mode (Wave 2) writes events to the store and injects the `rerun_gate` handler.

## Pieces

| File | What it does |
| --- | --- |
| `app.ts` | `createApp(options)`: every API v0 route, Host/Origin checks, security headers, static web app |
| `source.ts` | The `ReadModelSource` interface; `memorySource(events)` for tests and demo data |
| `core-source.ts` | `coreSource(store)`: a source over packages/core's event log in packages/store, plus `append(facts)` |
| `projection.ts` | Folds catalog `FactoryEvent`s into `RunSummary`, `EvidenceCard[]` and `InboxItem[]`; the ledger comes from `@agentrail/ledger`'s reducer over the same events (`source.ts`) |
| `sse.ts` | Server-sent events with resume, keepalives, backpressure and shutdown |
| `static.ts` | Serves a built web app directory with an SPA fallback |
| `serve.ts`, `serve-node.ts`, `serve-bun.ts` | The socket: `@hono/node-server` on Node, `Bun.serve` on Bun. The entry point picks one (ADR-0007) |
| `server.ts` | `startServer(options)`: app plus socket, with clean `close()` |
| `demo.ts` | `demoData(now, owner)`: five open verify-only runs and four weeks of resolved ones, as catalog events, for `factory up --demo`; `simulatePass` keeps every demo pass to the engine's rules |

```ts
import { coreSource, startServer } from "@agentrail/server";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";

const store = await openSqlite(".factory-local/factory.sqlite");
const source = await coreSource(store, { owner });
const server = await startServer({ serve: serveNode, source, version, me: owner, port: 0, webDir });
// ...
await server.close();
await source.close();
await store.close();
```

## `factory up`

`packages/cli/src/up.ts` starts this server over a SQLite event store and keeps it running until SIGINT or SIGTERM.

```sh
bun run web:build                                # once, so there is a web app to serve
bun packages/cli/src/bin.ts up --demo            # Bun; or: node packages/cli/src/bin.ts up --demo
# factory up: serving http://127.0.0.1:7347
```

- `--port <n>`: default **7347** on 127.0.0.1; `--port 0` picks a free one. A taken port exits 1 with a message that says so.
- `--state-dir <dir>`: default **`.factory-local/`** beside the nearest `.factory/` at or above the current directory (else in it). The store is `factory.sqlite` there. The directory is created `0700` with a `.gitignore` of `*`, so it is never committed. A second `factory up` on the same store exits 1 (SQLite holds an exclusive lock).
- `--web-dir <dir>`: default `apps/web/dist` of this checkout. Without a built web app it still starts, says how to build it, and serves the API.
- `--demo`: an **in-memory** store seeded with verify-only runs (`demo.ts`, below); nothing touches the state directory. The in-progress run finishes over the next ~30 s, one event every 4 s, so live updates show over SSE.

The compiled binary (`bun run --cwd packages/cli build`) runs `up` as well; it finds no web app by default (its source path is virtual), so pass `--web-dir`.

## Routes

All under `/api/v0` (`API_ROUTES` in the contract). JSON bodies; errors are `{ ok: false, error }`.

| Route | Answer |
| --- | --- |
| `GET health` | `{ ok: true, version, mode: "local", capabilities }`: `verify` when a `rerun_gate` handler is installed, `agents` when a coordinator is |
| `GET me` | The local owner (`Principal`) |
| `GET runs` | `RunSummary[]`, newest first (by `createdAt`, then log order) |
| `GET runs/:id` | `{ run, evidence, events }`; 404 when unknown or not a run id |
| `GET inbox` | `InboxItem[]`: `blocked` runs and `inconclusive` gate results, oldest first |
| `GET ledger` | `LedgerEntry[]` from `@agentrail/ledger`'s projection of the log, sorted by id. Optional `from` (inclusive) and `to` (exclusive), RFC 3339, keep entries whose run finished in that window (`finishedAt`, else `updatedAt`: the ledger's `inWindow`); anything else is a 400 |
| `GET events` | SSE: every event in log order |
| `GET runs/:id/events` | SSE: that run's events; 404 when unknown |
| `POST runs/:id/actions` | `{ kind: "rerun_gate", gate? }` → 202 `{ ok: true }`; 400 bad body, 404 unknown run, 413 over 16 KiB, 415 not JSON, 501 when no handler is injected (Wave 1) |

Unknown `/api/...` paths answer a JSON 404; a known path with the wrong method answers 405 with `Allow`. `GET runs`, `GET runs/:id`, `GET inbox` and `GET ledger` carry `x-factory-event-head`: the newest event id when the read began. Resuming a stream from it never skips an event, though it may replay one the body already reflects.

## Server-sent events

- `id:` is the event id (`<node>:<seq>`), `data:` the `FactoryEvent` JSON on one line. The stream starts with `retry: 2000` and sends `: keepalive` every 15 s.
- **No `Last-Event-ID`: the stream starts at the beginning of the log** (or of the run). With one, it starts strictly after that event. The header wins over a `lastEventId` query parameter, which exists because `EventSource` cannot set headers on its first connection.
- A malformed id is a 400; an id that is not in the log is a 410 (the client should reload its snapshot and reconnect without an id).
- Each stream is a cursor into the log. It reads a page after its cursor, sends it, and when caught up waits for the source's append notification. Events appended while a client is away or reconnecting are read from the log, so a resume has no gaps and no duplicates. A fast-check property test checks this with appends before, during and after each connection, for the whole log and per run.
- Backpressure: the body is a pull stream with a 64 KiB high-water mark, so the server reads more of the log only once the socket has taken what it had. A client whose queue stays full for 30 s is dropped (an error ends the response); it can resume. Memory per client is bounded by the high-water mark plus one page. Tests drive a raw TCP client that stops reading through both `node:http` and `Bun.serve`.
- `close()` ends every stream cleanly, then closes the socket.

## Security

- `startServer` binds `127.0.0.1` by default (`localhost` is the only alternative).
- Every request's `Host` must be exactly `127.0.0.1:<port>` or `localhost:<port>`; anything else is a 403 (DNS rebinding).
- Every request other than GET, HEAD and OPTIONS must carry `Origin` equal to `http://<its Host>`; a missing or different Origin is a 403 (CSRF). There are no CORS headers.
- Every response carries `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy: same-origin`, and a `Permissions-Policy`. API responses are `Cache-Control: no-store`. Styles need `'unsafe-inline'` because the UI components render React 19 `<style>` elements; scripts never do.

## Static web app

With `webDir` set (a directory holding `index.html`, such as `apps/web/dist`): files get their content type and `content-length`; Vite's hashed `assets/name-<hash>.ext` get `Cache-Control: public, max-age=31536000, immutable`, everything else `no-cache`. A path whose last segment has no extension (a client route such as `/runs/r_1`) falls back to `index.html`; a missing file with an extension is a plain-text 404. The path is decoded once and anything with `..`, `.`, a backslash or NUL is refused, so nothing outside the directory is served. Without a web app, non-API paths answer a 404 page that says to run `bun run web:build`.

## Read models: what core has and what is derived here

The API pages committed events through `engine.historyPage` and checks the schema branch selected by each event type. It restores its run, evidence, inbox and ledger fold from a versioned local checkpoint, then folds the tail. Coordinators checkpoint at startup, on close, and as history grows by 1/16 of its current length (at least 256 new events). Replicas and read-only handles keep the fold in memory. Engines sharing the store handle wake the source after commit. Set `pollMs` for writers using another handle or process. Writes through the API use `engine.handle` and validate each catalog fact before commit. A repeated command key is idempotent.

How the fold derives each read model, and its gaps:

- **RunSummary**: from `run.created` (+ the `work_item.created` it names), `run.status_changed` (status, reason, detail, waiting, blocked, completedAt), `run.risk_classified`, `stage.*` (the rail, in order first seen, since the workflow definition is not in the log), `stage.completed` usage (cost, active time), `artifact.recorded` and the gate events. `gates` counts the current artifact's latest results; `advisory` counts advisory and shadow gates that did not pass.
- **EvidenceCard**: one per artifact hash, newest first. Rows come from `gate.pass_started` (pending) and `gate.result_recorded`, then `gate.waived` and `gate.inconclusive_resolved`. A pending row's `kind` and `enforcement` come from `gate.pass_started.plan`; for a pass without a plan (events from before Wave 2), from the gate's last known result in the run, else a guess (`command`, `hard_mandatory`). When `gate.pass_completed` arrives, rows still without a result were **not run**: the engine stopped after a tier with a mandatory failure, or the judge waited for mandatory gates. They keep `state: "pending"` (the schema has no "not run" state) with `summary: "Not run"` and the engine's reason in `detail` ("Not run: the pass stopped at protected_paths."), and count toward `total` but not `pending`. A new pass on the same version clears the marks. `history` summarizes earlier versions. `evidenceHash` is the SHA-256 of the card's canonical rows (there is no evidence bundle yet). `claims`, `files` and `diffStat` stay empty: no catalog event carries them.
- **InboxItem**: v0 only: `blocked` for a blocked run, `inconclusive` for each non-shadow inconclusive result on the current artifact. The owner is the run's `waiting.owner`, else the local owner.
- **Ledger**: `projectionSource` also folds every event with `@agentrail/ledger`'s `reduceLedger` and serves `entriesOf` (cached until the next event). The server reimplements nothing of the ledger.
- **Agent runs (Wave 8 fields)**: `RunDetailResponse.limits` from `run.created.limits` (`max_hours` as minutes); `transcripts` from `artifact.recorded` of type `harness/transcript` (listed per stage attempt, served from `blob`, never among `artifacts`); line comments of `approval.decided.comments` in `ApprovalView.decisions[].comments`. Resume bundles, whether `stage.completed.resume` or an old log's `harness/resume` artifact, are neither listed nor served.
- **A run's own events** (`RunDetailResponse.events` and `GET runs/:id/events`) include the events on its stream before `run.created`: the engine writes `work_item.created` first, in the same transaction, and its payload names no run.
- A live pass (`gate.pass_started` with trigger `post_effect`, from `verify_live`) adds its gates to the merged change's card, and its rail item keeps the kind `verify_live`.
- A skipped stage's `kind` comes from `stage.skipped.kind`, else an earlier `stage.started`, else `agent`.

## Demo data

`demoData(now, owner)` follows the gate engine (`packages/gates`, `runGatePass`) and the verify-only lifecycle (docs/phase-1/plan.md, Wave 2 decisions):

- Gates run in tiers (static → execution → external → judge); a started tier finishes; the pass stops after the first tier with a mandatory gate that did not pass, so no later tier records a result. `simulatePass` decides which gates run, the outcome and `stoppedAt`, the way `decideOutcome` does (fail before error before inconclusive). An error is retried once and recorded once (`execution: 2`); every result that is not a pass has a fingerprint; every `gate.pass_started` has a `plan`.
- `queued` → `verifying` → `awaiting_approval` (satisfied: waiting for a person to merge on GitHub) | `blocked` (`gate_failed`, `gate_error`) | `awaiting_input` (an inconclusive mandatory gate). A new head SHA is a new artifact version, a new stage attempt and back to `verifying`. `change.resolved` (merged or closed, `observedVia: "poll"`) ends the run: `succeeded` with reason `change_merged`, `rejected` with `change_closed`.
- Open runs: #913 (failed `fail_to_pass`, then passed: awaiting a merge), #917 (protected path: blocked), #921 (soft-mandatory judge inconclusive: awaiting input), #902 (verifier image missing: blocked, `gate_error`), #925 (verifying; finishes live).
- History: 28 resolved PRs over four weeks across five task kinds (labels `bug`, `dependencies`, `documentation`, `enhancement`, `refactor`), from Claude Code, Codex, Renovate and two people: merges untouched and after more pushes, closed PRs, two reverts (`change.reverted`), a flaky checkout test, and failures that recur (`tests:billing/ratelimit.test.ts:resets_window` in four runs). Judge spend is the stage's `usage.costUsd`.

`test/demo.test.ts` checks these rules against the events themselves (not against `simulatePass`), plus a fast-check property of `simulatePass` against the rules restated.

## Tests

```sh
bun run test packages/server packages/cli/test/up.test.ts   # Vitest on Node
bun test packages/server packages/cli/test/up.test.ts       # Bun
```

Route-by-route contract tests type bodies against `api.ts`; `GET ledger` must equal `projectLedger` over the same events and every entry validates as `LedgerEntry`; every demo event and every read model the demo produces validates against the v1beta1 schemas.

### Thread results

A result landing page contains no file bytes. Its download uses the normal authenticated blob route. Raster image and video types are preserved only for matching `attachment/*` manifests. Other claimed media use the original text fallback. See the [security model](../../docs/security-model.md#conversation-boundaries).
