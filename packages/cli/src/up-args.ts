import { parseHttpsOrigin } from "./https-origin.ts";

/** Command-line options of `factory up`. */

export const DEFAULT_PORT = 7347;

export interface UpArgs {
  verify?: boolean;
  /** Run agent work (issues, schedules, the New work item form) through the workflow engine. */
  agents?: boolean;
  /** Use the local Git checkout as the repository and publish approved changes to local branches. */
  local?: boolean;
  maxAgents?: number;
  /** Allow the local sandbox provider: agents run on this machine without isolation. */
  devUnsafeLocalSandbox?: boolean;
  sandbox?: "e2b";
  backfill?: boolean;
  /** Path to a JSON price table (USD per million tokens by model id or vendor/prefix*). */
  prices?: string;
  /** The owner's GitHub login: their web-app actions, labels and reviews are one person. */
  owner?: string;
  /** The owner's verified numeric GitHub user id for solo-mode review attribution. */
  ownerGithubId?: number;
  repos?: string[];
  app?: string;
  githubToken?: boolean;
  port: number;
  stateDir: string | undefined;
  webDir: string | undefined;
  /** Browser-facing HTTPS origin for links behind a reverse proxy. */
  webOrigin?: string;
  webOidc?: string;
  demo: boolean;
  /** Print one JSON line on stdout once the server listens (`--ready-json`). */
  readyJson?: boolean;
  /** Packaging smoke diagnostic. */
  printPaths?: boolean;
  /** Stop when this process exits (`--parent-pid`). */
  parentPid?: number;
  /**
   * Serve remote workers and replicas (`--serve-workers`, ADR-0014): the sync and worker routes
   * on `<state dir>/sync.sock`, and on the tailnet with `--tailnet-socket`. Agents run only on
   * workers then (`factory worker`), never in this process.
   */
  serveWorkers?: boolean;
  /** This coordinator's node id, the first time it serves workers (default: the host name). */
  node?: string;
  /** Where the sync socket is (default `<state dir>/sync.sock`). */
  syncSocket?: string;
  /** factory-net's API socket (`factory-net node`): serve workers and replicas over the tailnet. */
  tailnetSocket?: string;
  /** The tailnet port of the sync and worker routes (default 7350). */
  syncPort?: number;
  /** The tailnet port of the data plane, the workers' relays' git and model traffic (default 7351). */
  dataPlanePort?: number;
  /** Serve the web app on the tailnet on this port too, with WhoIs identity (`--web-port`). */
  webPort?: number;
  /**
   * Serve workers and replicas over HTTPS with device keys too (P2-23, no tailnet needed): the
   * listener's port, address, certificate and key, and the origin peers are told to use.
   */
  httpsPort?: number;
  httpsHost?: string;
  tlsCert?: string;
  tlsKey?: string;
  httpsOrigin?: string;
  httpsDataOrigin?: string;
  factoryMcpOrigin?: string;
  httpsDataSocket?: string;
  /**
   * Listen for the intake sources' webhooks (Sentry, PagerDuty, Linear) on this port of 127.0.0.1
   * (`--hooks-port`, P2-39): only `/hooks/v1/<source>`, each delivery checked against its signing
   * secret. 0 picks a free port.
   */
  hooksPort?: number;
  /**
   * The ports previews are served on (`--preview-ports`, ADR-0020): an inclusive range such as
   * `7400-7449`, the default. Loopback for a solo factory's own agents.
   */
  previewPorts?: string;
}

/** The default `--preview-ports` (ADR-0020). */
export const DEFAULT_PREVIEW_PORTS = "7400-7449";

export const PREVIEW_PORTS_MESSAGE =
  "--preview-ports needs a port range <from>-<to>, from 1024 to 65535 (for example 7400-7449)";

/** `--preview-ports`'s value, `<from>-<to>` (or one port), as `<from>-<to>`; undefined if invalid. */
export function parsePreviewPorts(v: string | undefined): string | undefined {
  const match = v === undefined ? null : /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(v);
  if (!match) return undefined;
  const from = Number(match[1]);
  const to = Number(match[2] ?? match[1]);
  if (from < 1024 || to > 65535 || to < from) return undefined;
  return `${from}-${to}`;
}

export const DEFAULT_SYNC_PORT = 7350;
export const DEFAULT_DATA_PLANE_PORT = 7351;

const PORT = /^\d{1,5}$/;
const tailnetPort = (v: string | undefined) =>
  v !== undefined && PORT.test(v) && Number(v) >= 1 && Number(v) <= 65535 ? Number(v) : undefined;

export type UpParsed = { ok: true; args: UpArgs } | { ok: false; message: string } | "help";

export function parseUpArgs(argv: readonly string[]): UpParsed {
  const args: UpArgs = { port: DEFAULT_PORT, stateDir: undefined, webDir: undefined, demo: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? a.split(/=(.*)/s) : [a];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    switch (flag) {
      case "-h":
      case "--help":
        return "help";
      case "--verify":
        if (inline !== undefined) return { ok: false, message: "--verify takes no value" };
        args.verify = true;
        break;
      case "--backfill":
        if (inline !== undefined) return { ok: false, message: "--backfill takes no value" };
        args.backfill = true;
        break;
      case "--agents":
        if (inline !== undefined) return { ok: false, message: "--agents takes no value" };
        args.agents = true;
        break;
      case "--local":
        if (inline !== undefined) return { ok: false, message: "--local takes no value" };
        args.local = true;
        break;
      case "--max-agents": {
        const v = value();
        if (!v || !/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(Number(v)))
          return { ok: false, message: "--max-agents needs a positive whole number" };
        args.maxAgents = Number(v);
        break;
      }
      case "--sandbox":
        if (value() !== "e2b") return { ok: false, message: "--sandbox expects e2b" };
        args.sandbox = "e2b";
        break;
      case "--dev-unsafe-local-sandbox":
        if (inline !== undefined)
          return { ok: false, message: "--dev-unsafe-local-sandbox takes no value" };
        args.devUnsafeLocalSandbox = true;
        break;
      case "--prices": {
        const v = value();
        if (!v || v.startsWith("-"))
          return { ok: false, message: "--prices needs a JSON file path" };
        args.prices = v;
        break;
      }
      case "--owner": {
        const v = value();
        if (!v || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(v))
          return { ok: false, message: "--owner needs a GitHub login" };
        args.owner = v;
        break;
      }
      case "--owner-github-id": {
        const v = value();
        if (!v || !/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(Number(v)))
          return { ok: false, message: "--owner-github-id needs a positive whole number" };
        args.ownerGithubId = Number(v);
        break;
      }
      case "--repo": {
        const v = value();
        if (!v || !/^[\w.-]+\/[\w.-]+$/.test(v))
          return { ok: false, message: "--repo needs owner/name" };
        args.repos ??= [];
        args.repos.push(v);
        break;
      }
      case "--github-token":
        if (inline !== undefined) return { ok: false, message: "--github-token takes no value" };
        args.githubToken = true;
        break;
      case "--app": {
        const v = value();
        if (!v || v.startsWith("-")) return { ok: false, message: "--app needs a slug" };
        args.app = v;
        break;
      }
      case "--demo":
        if (inline !== undefined) return { ok: false, message: "--demo takes no value" };
        args.demo = true;
        break;
      case "--print-paths":
        if (inline !== undefined) return { ok: false, message: "--print-paths takes no value" };
        args.printPaths = true;
        break;
      case "--ready-json":
        if (inline !== undefined) return { ok: false, message: "--ready-json takes no value" };
        args.readyJson = true;
        break;
      case "--parent-pid": {
        const v = value();
        if (v === undefined || !/^[1-9]\d{0,9}$/.test(v) || Number(v) > 2 ** 31 - 1)
          return { ok: false, message: "--parent-pid needs a process id (a positive number)" };
        args.parentPid = Number(v);
        break;
      }
      case "--port": {
        const v = value();
        if (v === undefined || !/^\d{1,5}$/.test(v) || Number(v) > 65535)
          return {
            ok: false,
            message: "--port needs a number from 0 to 65535 (0 picks a free port)",
          };
        args.port = Number(v);
        break;
      }
      case "--state-dir": {
        const v = value();
        if (!v) return { ok: false, message: "--state-dir needs a directory" };
        args.stateDir = v;
        break;
      }
      case "--web-oidc": {
        const file = value();
        if (!file || file.startsWith("-"))
          return { ok: false, message: "--web-oidc needs a JSON file path" };
        args.webOidc = file;
        break;
      }
      case "--web-origin": {
        const origin = parseHttpsOrigin(value());
        if (!origin)
          return {
            ok: false,
            message:
              "--web-origin needs an HTTPS origin without credentials, path, query or fragment",
          };
        args.webOrigin = origin;
        break;
      }
      case "--web-dir": {
        const v = value();
        if (!v) return { ok: false, message: "--web-dir needs a directory" };
        args.webDir = v;
        break;
      }
      case "--serve-workers":
        if (inline !== undefined) return { ok: false, message: "--serve-workers takes no value" };
        args.serveWorkers = true;
        break;
      case "--node": {
        const v = value();
        if (!v || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(v))
          return {
            ok: false,
            message: "--node needs a node id (letters, digits, _ . -, at most 63)",
          };
        args.node = v;
        break;
      }
      case "--sync-socket": {
        const v = value();
        if (!v || v.startsWith("-")) return { ok: false, message: "--sync-socket needs a path" };
        args.syncSocket = v;
        break;
      }
      case "--tailnet-socket": {
        const v = value();
        if (!v || v.startsWith("-"))
          return { ok: false, message: "--tailnet-socket needs factory-net's API socket" };
        args.tailnetSocket = v;
        break;
      }
      case "--sync-port":
      case "--data-plane-port":
      case "--web-port":
      case "--https-port": {
        const port = tailnetPort(value());
        if (port === undefined)
          return { ok: false, message: `${flag} needs a port from 1 to 65535` };
        if (flag === "--sync-port") args.syncPort = port;
        else if (flag === "--data-plane-port") args.dataPlanePort = port;
        else if (flag === "--web-port") args.webPort = port;
        else args.httpsPort = port;
        break;
      }
      case "--preview-ports": {
        const ports = parsePreviewPorts(value());
        if (!ports) return { ok: false, message: PREVIEW_PORTS_MESSAGE };
        args.previewPorts = ports;
        break;
      }
      case "--hooks-port": {
        const v = value();
        if (v === undefined || !/^\d{1,5}$/.test(v) || Number(v) > 65535)
          return { ok: false, message: "--hooks-port needs a number from 0 to 65535" };
        args.hooksPort = Number(v);
        break;
      }
      case "--https-data-socket": {
        const path = value();
        if (!path || path.startsWith("-"))
          return { ok: false, message: "--https-data-socket needs a factory-net socket" };
        args.httpsDataSocket = path;
        break;
      }
      case "--factory-mcp-origin":
      case "--https-data-origin":
      case "--https-host":
      case "--tls-cert":
      case "--tls-key":
      case "--https-origin": {
        const v = value();
        if (!v || v.startsWith("-")) return { ok: false, message: `${flag} needs a value` };
        if (flag === "--https-host") args.httpsHost = v;
        else if (flag === "--tls-cert") args.tlsCert = v;
        else if (flag === "--tls-key") args.tlsKey = v;
        else if (!URL.canParse(v) || !/^https:\/\/[^/?#@]+\/?$/.test(v))
          return { ok: false, message: "--https-origin needs an https:// origin" };
        else if (flag === "--factory-mcp-origin") args.factoryMcpOrigin = v.replace(/\/$/, "");
        else if (flag === "--https-data-origin") args.httpsDataOrigin = v.replace(/\/$/, "");
        else args.httpsOrigin = v.replace(/\/$/, "");
        break;
      }
      default:
        return {
          ok: false,
          message: a.startsWith("-") ? `unknown option: ${a}` : `unexpected argument: ${a}`,
        };
    }
  }
  const localError = localModeError(args);
  if (localError) return { ok: false, message: localError };
  if (args.githubToken && args.app) return { ok: false, message: "Choose --app or --github-token" };
  if ((args.repos || args.app || args.githubToken) && !args.verify && !args.agents)
    return { ok: false, message: "--repo, --app and --github-token require --verify or --agents" };
  if (args.devUnsafeLocalSandbox && !args.agents)
    return { ok: false, message: "--dev-unsafe-local-sandbox requires --agents" };
  if (args.prices && !args.agents) return { ok: false, message: "--prices requires --agents" };
  if (args.hooksPort !== undefined && !args.agents)
    return { ok: false, message: "--hooks-port requires --agents" };
  if (args.previewPorts !== undefined && !args.agents)
    return { ok: false, message: "--preview-ports requires --agents" };
  if (args.hooksPort !== undefined && args.hooksPort !== 0 && args.hooksPort === args.port)
    return { ok: false, message: "--hooks-port must differ from --port" };
  if (args.demo && args.verify) return { ok: false, message: "Choose --demo or --verify" };
  if (args.demo && args.agents) return { ok: false, message: "Choose --demo or --agents" };
  if (
    (args.httpsDataOrigin || args.httpsDataSocket) &&
    !(args.httpsPort && args.httpsDataOrigin && args.httpsDataSocket)
  )
    return {
      ok: false,
      message: "HTTPS workers require --https-port, --https-data-origin and --https-data-socket",
    };
  if (args.factoryMcpOrigin) {
    if (!args.serveWorkers || (!args.httpsDataOrigin && !args.tailnetSocket))
      return {
        ok: false,
        message: "--factory-mcp-origin requires a team HTTPS worker or tailnet data plane",
      };
    const mcp = new URL(args.factoryMcpOrigin);
    const ports = args.httpsDataOrigin
      ? [args.httpsPort, Number(new URL(args.httpsDataOrigin).port || 443)]
      : [
          args.syncPort ?? DEFAULT_SYNC_PORT,
          args.dataPlanePort ?? DEFAULT_DATA_PLANE_PORT,
          args.webPort,
        ];
    if (
      mcp.origin !== args.factoryMcpOrigin ||
      mcp.protocol !== "https:" ||
      ports.includes(Number(mcp.port || 443))
    )
      return { ok: false, message: "Factory MCP needs a distinct HTTPS origin and listener port" };
  }
  if (args.httpsDataSocket && args.httpsDataSocket === args.tailnetSocket)
    return { ok: false, message: "Use a dedicated factory-net socket for the HTTPS worker plane" };
  if (args.webOidc && (!args.serveWorkers || !args.webOrigin))
    return { ok: false, message: "--web-oidc requires --serve-workers and --web-origin" };
  if (args.serveWorkers && !args.agents)
    return { ok: false, message: "--serve-workers requires --agents" };
  if (args.serveWorkers && args.devUnsafeLocalSandbox)
    return {
      ok: false,
      message:
        "--dev-unsafe-local-sandbox runs agents in this process; with --serve-workers they run on workers (pass it to factory worker instead)",
    };
  if (
    !args.serveWorkers &&
    (args.node ||
      args.syncSocket ||
      args.tailnetSocket ||
      args.syncPort ||
      args.dataPlanePort ||
      args.webPort ||
      args.httpsPort ||
      args.httpsHost ||
      args.tlsCert ||
      args.tlsKey ||
      args.httpsOrigin)
  )
    return {
      ok: false,
      message:
        "--node, --sync-socket, --tailnet-socket, --sync-port, --data-plane-port, --web-port and the --https and --tls options require --serve-workers",
    };
  if ((args.syncPort || args.dataPlanePort || args.webPort) && !args.tailnetSocket)
    return {
      ok: false,
      message: "--sync-port, --data-plane-port and --web-port require --tailnet-socket",
    };
  const ports = [
    args.syncPort ?? DEFAULT_SYNC_PORT,
    args.dataPlanePort ?? DEFAULT_DATA_PLANE_PORT,
    ...(args.webPort === undefined ? [] : [args.webPort]),
  ];
  const https = [args.httpsPort, args.tlsCert, args.tlsKey];
  if (https.some((v) => v !== undefined) && https.some((v) => v === undefined))
    return {
      ok: false,
      message: "serving over HTTPS takes --https-port, --tls-cert and --tls-key together",
    };
  if ((args.httpsHost || args.httpsOrigin) && args.httpsPort === undefined)
    return { ok: false, message: "--https-host and --https-origin require --https-port" };
  if (args.tailnetSocket && new Set(ports).size !== ports.length)
    return { ok: false, message: "--sync-port, --data-plane-port and --web-port must differ" };

  return { ok: true, args };
}

export const UP_USAGE_LINE =
  "factory up [--port <n>] [--state-dir <dir>] [--web-dir <dir>] [--web-origin <url>] [--web-oidc <file>] [--ready-json] [--parent-pid <pid>] [--demo | [--verify] [--agents [--local] [--max-agents <n>] [--owner <login>] [--owner-github-id <id>] [--prices <file>] [--hooks-port <n>] [--preview-ports <from-to>] [--dev-unsafe-local-sandbox] [--serve-workers [--node <id>] [--sync-socket <path>] [--tailnet-socket <path> [--sync-port <n>] [--data-plane-port <n>] [--web-port <n>]] [--https-port <n> --tls-cert <file> --tls-key <file> [--https-host <addr>] [--https-origin <url>]]]] [--repo owner/name]... [--app slug | --github-token]]";

export function localModeError(args: UpArgs): string | undefined {
  if (!args.local) return undefined;
  if (!args.agents) return "--local requires --agents";
  if (args.verify) return "--local runs offline gates and cannot be combined with --verify";
  if (args.serveWorkers) return "--local runs on this coordinator and cannot serve remote workers";
  if (args.repos?.length) return "--local uses the current checkout. Omit --repo";
}

export const UP_USAGE = `up        Start the local factory: the coordinator's HTTP API and the web app on
          http://127.0.0.1:<port>, over the event store in the state directory.
          Stop it with Ctrl+C.

up options:
  --port <n>         Port on 127.0.0.1 (default ${DEFAULT_PORT}; 0 picks a free port).
  --state-dir <dir>  Where the event store lives (default: .factory-local/ next to the
                     nearest .factory/ at or above the current directory, else in it).
  --web-dir <dir>    The built web app (default: the installed web app or apps/web/dist).
  --verify           Poll pull requests. --repo owner/name is repeatable; --app selects a stored App.
  --agents           Run agent work: labelled issues, schedules and the New work item form become
                     runs of the factory's workflows (dev.issue-to-pr). Starts the workflow engine,
                     the model proxy (keys from ANTHROPIC_API_KEY / OPENAI_API_KEY) and the git
                     proxy (factory-net). Combines with --verify.
  --local            With --agents, use the local Git checkout and offline gates, without GitHub.
                     Submit from the web app or with factory run. Human-approved commits are
                     published to factory/approved/<run-id>.
  --max-agents <n>   Maximum concurrent agent runs across pools (default 2).
  --prices <file>    JSON price table mapping model ids or vendor/prefix* to USD per million
                     tokens (enables max_cost_usd caps in the model proxy and list-price
                     estimates). Without a price for a model, runs keep the token cap.
  --owner <login>    Your GitHub login, so your labels, reviews and web-app actions are one person.
  --owner-github-id <id>
                     Your numeric GitHub user id for solo-mode PR review attribution (optional;
                     otherwise resolved once and pinned in the state directory).
  --hooks-port <n>   Listen for intake webhooks (Sentry, PagerDuty, Linear) on 127.0.0.1:<n>, at
                     /hooks/v1/<source id>. Each source's signing secret is in the credential
                     store as intake.<source id>.signing_secret (see factory.yaml's
                     spec.integrations for Slack, Linear, the relay, MCP servers and web push).
  --preview-ports <from-to>
                     The ports a run's preview is served on while its attempt runs here (default
                     ${DEFAULT_PREVIEW_PORTS}): on 127.0.0.1 for a solo factory. A team's coordinator
                     runs no agents; its workers serve previews (factory worker --preview-ports).
  --dev-unsafe-local-sandbox
                     Development only: run agents on this machine WITHOUT a sandbox, as you, with
                     your files and network. Without it, agents run only in Docker (through the
                     egress gateway image) or SSH pools.
  --serve-workers    Be a team's coordinator (with --agents): serve workers (factory worker) and
                     replicas (factory replica) on <state dir>/sync.sock, and on the tailnet
                     with --tailnet-socket. Agents then run only on workers. The store is bound
                     to this machine from the first start.
  --node <id>        This coordinator's node id, on its first --serve-workers start (default:
                     the host name). It is kept in <state dir>/coordinator.json.
  --sync-socket <path>
                     The sync socket (default <state dir>/sync.sock).
  --tailnet-socket <path>
                     factory-net's API socket (a running \`factory-net node\`): serve workers and
                     replicas on the tailnet, with WhoIs, and the workers' data plane.
  --sync-port <n>    The tailnet port of the sync and worker routes (default ${DEFAULT_SYNC_PORT}).
  --data-plane-port <n>
                     The tailnet port of the data plane (default ${DEFAULT_DATA_PLANE_PORT}).
  --web-oidc <file>  Verify proxy-forwarded Cognito access tokens for enrolled team members.
  --web-origin <url> Browser-facing HTTPS origin for links behind a reverse proxy.
  --web-port <n>     Also serve the web app on this tailnet port, knowing each person by WhoIs.
                     On the coordinator's own machine the browser needs factory login.
  --https-port <n> --tls-cert <file> --tls-key <file>
                     Also serve replicas (and their node joins) over HTTPS with device keys, for
                     a team without a tailnet (factory node token, factory node join).
  --https-host <addr>  The address the HTTPS listener binds (default 127.0.0.1).
  --factory-mcp-origin <url>  Dedicated HTTPS origin for enrolled Factory MCP clients.
  --https-data-origin <url>  Public origin of the HTTPS worker relay.
  --https-data-socket <path>  Private factory-net management socket for this relay.
  --https-origin <url> The origin peers use, when it isn't https://<host>:<port>.
  --github-token     Use GITHUB_TOKEN even when an App is stored. Requires checks:write.
  --demo             Serve demo verification runs from an in-memory store. Nothing is
                     written to the state directory.
  --ready-json       Once listening, also print one JSON line on stdout for programs that
                     start the factory: {"event":"ready","url":…,"port":…,"version":…}.
  --parent-pid <pid> Shut down when process <pid> exits (for an app that supervises it).
`;
