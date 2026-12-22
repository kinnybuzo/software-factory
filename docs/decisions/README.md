# Decision records

One ADR per open technical question. Copy [0000-template.md](0000-template.md).

| ADR  | Question                                                  | Task                | Status |
| ---- | --------------------------------------------------------- | ------------------- | ------ |
| 0001 | Harness driver: Rivet Sandbox Agent or a thin exec driver | P0-03 | provisional: go with conditions (thin exec driver), pending live checks |
| 0002 | Harness isolation from the developer's own config | P0-04 | provisional: go with conditions, pending one live run |
| 0003 | ARR: self-host footprint, locks, multi-tenancy | P0-05 | proposed: optional backend go with conditions; default/hosted no-go |
| 0004 | Sandbox interface and adapter model | P0-06 | accepted: go |
| 0005 | Networking: `factory-net` with `tsnet` and Headscale | P0-07 | proposed: go with conditions |
| 0006 | MCP gateway and credential broker | P0-08 | proposed: go with conditions |
| 0007 | Runtime: Bun compile and Node 24 | P0-09 | accepted: go with conditions |
| 0008 | CEL implementation | P0-10 | accepted: go with conditions |
| 0009 | Schema versioning and compatibility | P0-01 | accepted: go (freeze at end of Phase 0) |
| 0010 | Mac app shell: Electrobun | P1-16 | proposed: go with conditions; prototype shell superseded for v2 by [0030](0030-desktop-daemon-and-electron-shell.md) |
| 0011 | Docker sandbox egress: no network, one socket per proxy, the run token added outside | P1-30 | accepted: go |
| 0012 | SSH sandbox egress: attested tunnels-only VMs, reverse tunnels to the proxies | P1-29 | accepted: go with conditions |
| 0013 | Peer sync: trusted replicas pull the one coordinator's log as chained commits | P2-00, P2-00b, P2-00c | proposed: go with conditions |
| 0014 | Coordinator and worker processes, leases across processes, the coordinator relay | P2-00, P2-00b, P2-00c | proposed: go with conditions |
| 0015 | Users, roles and identity across channels | P2-00, P2-00b, P2-00c | proposed: go with conditions |
| 0016 | Intake adapters for push sources (Sentry, PagerDuty, Linear, Slack) | P2-00, P2-00b, P2-00c | proposed: go |
| 0017 | Webhook relay: trusted store-and-forward, signed pulls and acks, recorded losses | P2-00, P2-00b, P2-00c | proposed: go (hosting waits for the owner) |
| 0018 | Coordinator identity and restart: one writer, the migration, effect guarantees (promotion deferred to Phase 3) | P2-00b, P2-00c | proposed: go with conditions |
| 0019 | Team policy floors and group budgets: a versioned policy on the coordinator, floors raised or refused at compile, admission reserved at run start | P2-00d | proposed: go with conditions |
| 0020 | Previews and joining a running session: a preview gate on the worker per attempt, guidance as a new turn on the session; take control deferred to Phase 3 | P2-00d | proposed: go with conditions |
| [0021](0021-coordinator-promotion-recovery-backup.md) | Coordinator promotion, recovery and backup | P3-D21 | accepted: go with conditions |
| [0022](0022-review-previews-take-control-https-workers.md) | On-demand review previews, take control/release and HTTPS worker transport | P3-D22 | accepted: go with conditions |
| [0023](0023-restricted-artifacts-retention-filtered-replicas.md) | Restricted artifacts, retention and filtered replicas | P3-D23 | accepted: go with conditions |
| [0024](0024-hosted-beta-architecture.md) | Hosted Beta architecture | P3-D24 | accepted: go with conditions |
| [0025](0025-mobile-apps.md) | Native mobile review, device sessions, approval channels and push privacy | PR-M0 | accepted: go with conditions |
| [0026](0026-phase-4-domains-and-autonomy.md) | Phase 4: Domain packs, replayable control stages, earned autonomy and self-improvement | P4-D26 | accepted: go with conditions |
| [0027](0027-phase-5-scale-and-enterprise.md) | Phase 5: Scale & enterprise adapters (NATS, Kubernetes, native runners, forges, governance, Temporal) | P5-D27 | accepted: go with conditions |
| [0028](0028-runner-distribution.md) | Unified cross-platform CLI and 1-click runner distribution (`agentrail-factory`, `get.agentrail.co`, 8 targets, OCI, enrollment) | DIST-PR1 | accepted: go with conditions |
| [0029](0029-routers-config-studio-benchmarks.md) | Declarative model routers, Web Config Studio, and Benchmark Pareto UI | Parity-29 | accepted |
| [0030](0030-desktop-daemon-and-electron-shell.md) | Local workspace daemon (`factoryd`) and Electron desktop shell; supersedes the ADR-0010 prototype shell for v2 | Desktop v2 | accepted: go with conditions |
| [0031](0031-mobile-platform-v2-pairing-and-widgets.md) | Mobile platform v2: design system, wider Bearer scope, encrypted QR pairing, iOS widgets and App Store compliance; revises the ADR-0025 allowlist | Mobile v2 | accepted: go with conditions |
| [0032](0032-thread-conversations.md) | Input-capable workers and supplementary file outputs | Conversations | accepted for this fork |
