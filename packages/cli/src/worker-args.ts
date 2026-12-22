/** Command-line options of `factory worker` (ADR-0014). */

import { loopbackHttpOrigin } from "@agentrail/net";
import { httpsOrigin, type PeerAddress } from "@agentrail/sync";
import {
  DEFAULT_PREVIEW_PORTS,
  DEFAULT_SYNC_PORT,
  PREVIEW_PORTS_MESSAGE,
  parsePreviewPorts,
} from "./up-args.ts";

export interface WorkerArgs {
  /** The one coordinator this worker follows: `unix:<socket>`, or a tailnet `host[:port]`. */
  coordinator: PeerAddress;
  /** The pools this worker offers to serve. The coordinator cuts them down to its grant. */
  pools: string[];
  /** Agent attempts at once (default 1). */
  capacity: number;
  /** Local price table for harnesses reporting usage without a dollar cost. */
  prices?: string;
  /** Where its outbox and blob cache live (default `.factory-local/worker`). */
  stateDir?: string;
  /** Its node id over a Unix socket (default: kept in the state directory, from the host name). */
  node?: string;
  /** factory-net's API socket (`factory-net node`): reach a tailnet coordinator through it. */
  tailnetSocket?: string;
  /** The relay's loopback origin (`factory-net relay`), for a tailnet coordinator's data plane. */
  relay?: string;
  httpsDataOrigin?: string;
  caFile?: string;
  /** The coordinator's model proxy, for a worker on its machine (default: from `coordinator.json`). */
  modelProxy?: string;
  /** Allow the local sandbox provider: agents run on this machine without isolation. */
  devUnsafeLocalSandbox?: boolean;
  sandbox?: "e2b";
  /** Print one JSON line on stdout once the coordinator has welcomed it. */
  readyJson?: boolean;
  /** The tailnet ports its previews are published on (`--preview-ports`, default 7400-7449). */
  previewPorts?: string;
}

export type WorkerParsed = { ok: true; args: WorkerArgs } | { ok: false; message: string } | "help";

const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const HOST =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}))*|\[[0-9A-Fa-f:.]+\]|\d{1,3}(?:\.\d{1,3}){3})$/;

/** `unix:<path>`, an HTTPS origin, or a tailnet `host[:port]` (default port 7350). */
export function parseCoordinator(text: string): PeerAddress | undefined {
  if (text.startsWith("https://")) {
    try {
      return { transport: "https", origin: httpsOrigin(text.endsWith("/") ? text : `${text}/`) };
    } catch {
      return undefined;
    }
  }
  if (text.startsWith("unix:")) {
    const socketPath = text.slice("unix:".length);
    return socketPath ? { transport: "unix", socketPath } : undefined;
  }
  const match = /^(.+?)(?::(\d{1,5}))?$/.exec(text);
  if (!match) return undefined;
  const host = match[1] as string;
  const port = match[2] === undefined ? DEFAULT_SYNC_PORT : Number(match[2]);
  if (!HOST.test(host) || port < 1 || port > 65535) return undefined;
  return { transport: "tailnet", host: host.replace(/^\[|\]$/g, ""), port };
}

/** The options both `worker` and `replica` take, and their values. */
export function commonFlag(
  flag: string,
  value: () => string | undefined,
  into: {
    coordinator?: PeerAddress;
    stateDir?: string;
    node?: string;
    tailnetSocket?: string;
  },
): string | undefined | "unknown" {
  switch (flag) {
    case "--coordinator": {
      const v = value();
      const address = v ? parseCoordinator(v) : undefined;
      if (!address)
        return "--coordinator needs unix:<socket>, a tailnet host name with an optional :port, or an https:// origin";
      into.coordinator = address;
      return undefined;
    }
    case "--state-dir": {
      const v = value();
      if (!v) return "--state-dir needs a directory";
      into.stateDir = v;
      return undefined;
    }
    case "--node": {
      const v = value();
      if (!v || !NODE_ID.test(v))
        return "--node needs a node id (letters, digits, _ . -, at most 63)";
      into.node = v;
      return undefined;
    }
    case "--tailnet-socket": {
      const v = value();
      if (!v || v.startsWith("-")) return "--tailnet-socket needs factory-net's API socket";
      into.tailnetSocket = v;
      return undefined;
    }
    default:
      return "unknown";
  }
}

export function parseWorkerArgs(argv: readonly string[]): WorkerParsed {
  const args: Partial<WorkerArgs> & { pools: string[] } = { pools: [], capacity: 1 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? a.split(/=(.*)/s) : [a];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    const flagName = flag as string;
    const common = commonFlag(flagName, value, args);
    if (common !== "unknown") {
      if (common) return { ok: false, message: common };
      continue;
    }
    switch (flagName) {
      case "-h":
      case "--help":
        return "help";
      case "--https-data-origin": {
        const raw = value();
        try {
          args.httpsDataOrigin = httpsOrigin(raw ?? "");
        } catch {
          return { ok: false, message: "--https-data-origin requires an HTTPS origin" };
        }
        break;
      }
      case "--ca-file": {
        const raw = value();
        if (!raw || raw.startsWith("-")) return { ok: false, message: "--ca-file requires a path" };
        args.caFile = raw;
        break;
      }
      case "--prices": {
        const path = value();
        if (!path || path.startsWith("-"))
          return { ok: false, message: "--prices requires a path" };
        args.prices = path;
        break;
      }
      case "--pool": {
        const v = value();
        if (!v || !/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(v))
          return { ok: false, message: "--pool needs a pool name" };
        if (!args.pools.includes(v)) args.pools.push(v);
        break;
      }
      case "--capacity": {
        const v = value();
        if (!v || !/^[1-9]\d{0,2}$/.test(v))
          return { ok: false, message: "--capacity needs a whole number from 1 to 999" };
        args.capacity = Number(v);
        break;
      }
      case "--relay":
      case "--model-proxy": {
        const v = value();
        if (!v || !loopbackHttpOrigin(v))
          return {
            ok: false,
            message: `${flagName} needs a loopback HTTP origin with a port, such as http://127.0.0.1:7310`,
          };
        const key = flagName === "--relay" ? "relay" : "modelProxy";
        args[key] = v.replace(/\/$/, "");
        break;
      }
      case "--preview-ports": {
        const ports = parsePreviewPorts(value());
        if (!ports) return { ok: false, message: PREVIEW_PORTS_MESSAGE };
        args.previewPorts = ports;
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
      case "--ready-json":
        if (inline !== undefined) return { ok: false, message: "--ready-json takes no value" };
        args.readyJson = true;
        break;
      default:
        return {
          ok: false,
          message: a.startsWith("-") ? `unknown option: ${a}` : `unexpected argument: ${a}`,
        };
    }
  }
  if (!args.coordinator)
    return { ok: false, message: "name the coordinator: --coordinator unix:<socket> or <host>" };
  if (args.coordinator.transport === "https" && !args.httpsDataOrigin)
    return {
      ok: false,
      message:
        "an HTTPS worker needs the coordinator's data plane: pass --https-data-origin with the separately configured HTTPS relay origin",
    };
  if (args.coordinator.transport !== "https" && (args.httpsDataOrigin || args.caFile))
    return { ok: false, message: "HTTPS relay options require an HTTPS coordinator" };
  if (args.pools.length === 0)
    return { ok: false, message: "name the pools this worker serves: --pool <name>" };
  const tailnet = args.coordinator.transport === "tailnet";
  if (args.coordinator.transport === "tailnet" && !args.tailnetSocket)
    return {
      ok: false,
      message: `--coordinator ${args.coordinator.host} is a tailnet host: pass --tailnet-socket <factory-net's API socket>`,
    };
  if (tailnet && !args.relay)
    return {
      ok: false,
      message:
        "a worker of a tailnet coordinator sends its sandboxes' git and model traffic through factory-net relay: pass --relay http://127.0.0.1:<port>",
    };
  if (!tailnet && (args.relay || args.tailnetSocket))
    return { ok: false, message: "--relay and --tailnet-socket are for a tailnet coordinator" };
  if (tailnet && args.node)
    return {
      ok: false,
      message: "on the tailnet a worker's node id is its tailnet host name; --node is for unix:",
    };
  if (tailnet && args.modelProxy)
    return { ok: false, message: "on the tailnet the model proxy is reached through --relay" };
  return { ok: true, args: args as WorkerArgs };
}

export const WORKER_USAGE_LINE =
  "factory worker --coordinator <unix:<socket> | host[:port]> --pool <name>... [--capacity <n>] [--prices <file>] [--state-dir <dir>] [--node <id>] [--tailnet-socket <path> --relay <origin>] [--model-proxy <origin>] [--preview-ports <from-to>] [--dev-unsafe-local-sandbox] [--ready-json]";

export const WORKER_USAGE = `worker    Run agent attempts for a team's coordinator (factory up --serve-workers). It claims
          attempts in its pools, runs each in a sandbox here, renews its lease, and reports
          the outcome; nothing it does counts until the coordinator records it. Reports wait
          in its outbox while the coordinator is unreachable. Stop it with Ctrl+C: running
          attempts are handed back and run again at once.

worker options:
  --coordinator <addr>  The coordinator: unix:<state dir>/sync.sock on the same machine, or
                     its tailnet host name (with --tailnet-socket).
  --pool <name>      A pool this worker serves (repeatable). The coordinator grants only the
                     pools its configuration (or the tailnet grant) allows.
  --prices <file>    Use the coordinator's price table format to estimate cost from token usage.
  --capacity <n>     Agent attempts at once (default 1).
  --state-dir <dir>  Its outbox and blob cache (default .factory-local/worker).
  --node <id>        Its node id on a Unix socket (default: from the host name, kept in the
                     state directory). On the tailnet it is the tailnet host name.
  --tailnet-socket <path>
                     factory-net's API socket, to reach a tailnet coordinator.
  --relay <origin>   factory-net relay's loopback origin: the sandboxes' git and model
                     traffic goes to the coordinator's data plane through it.
  --model-proxy <origin>
                     The coordinator's model proxy, on its machine (default: read from
                     coordinator.json beside its socket).
  --preview-ports <from-to>
                     The tailnet ports this worker publishes a run's preview on while its
                     attempt runs here (default ${DEFAULT_PREVIEW_PORTS}). Over a Unix socket a
                     worker serves no previews.
  --dev-unsafe-local-sandbox
                     Development only: run agents on this machine WITHOUT a sandbox, as you.
  --ready-json       Once welcomed, print {"event":"ready","node":…,"coordinator":…} on stdout.
`;
