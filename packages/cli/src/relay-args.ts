import { isIP } from "node:net";
import { parseHttpsOrigin } from "./https-origin.ts";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8080;
const DEFAULT_TOKEN_ENV = "FACTORY_RELAY_TOKEN";

type RelayDatabase = { kind: "memory" } | { kind: "sqlite"; path: string };

export interface RelayArgs {
  host: string;
  port: number;
  database: RelayDatabase;
  tokenEnv: string;
  readyJson: boolean;
  publicOrigin?: string;
}

type ParseError = { ok: false; message: string };
type RelayParsed = { ok: true; args: RelayArgs } | ParseError | "help";

function invalid(message: string): ParseError {
  return { ok: false, message: `relay: ${message}` };
}

function parseHost(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const bare = /^\[(.+)\]$/.exec(value)?.[1];
  if (bare !== undefined) return isIP(bare) === 6 && !bare.includes("%") ? bare : undefined;
  if (isIP(value) && !value.includes("%")) return value;
  const labels = value.replace(/\.$/, "").split(".");
  if (
    value.length > 253 ||
    !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  )
    return undefined;
  // Exclude shorthand IPv4 names that URLs would resolve differently from the bind address.
  return URL.parse(`http://${value}`)?.hostname === value.toLowerCase() ? value : undefined;
}

export function parseRelayArgs(argv: readonly string[]): RelayParsed {
  if (argv[0] === "-h" || argv[0] === "--help") return "help";
  if (argv[0] !== "serve") return invalid("expected `factory relay serve`");

  let host = DEFAULT_HOST;
  let port = DEFAULT_PORT;
  let tokenEnv = DEFAULT_TOKEN_ENV;
  let readyJson = false;
  let publicOrigin: string | undefined;
  let dbPath: string | undefined;
  let memory = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i] as string;
    const eq = arg.indexOf("=");
    const flag = eq < 0 ? arg : arg.slice(0, eq);
    const inline = eq < 0 ? undefined : arg.slice(eq + 1);
    const value = () => inline ?? argv[++i];
    switch (flag) {
      case "-h":
      case "--help":
        if (inline !== undefined) return invalid(`${flag} takes no value`);
        return "help";
      case "--host": {
        const addr = parseHost(value());
        if (!addr) return invalid("--host needs a hostname or IP address");
        host = addr;
        break;
      }
      case "--port": {
        const raw = value();
        if (!raw || !/^\d{1,5}$/.test(raw) || Number(raw) > 65535)
          return invalid("--port needs an integer from 0 to 65535 (0 picks a free port)");
        port = Number(raw);
        break;
      }
      case "--db": {
        const path = value();
        if (!path?.trim() || path.startsWith("-") || path === ":memory:")
          return invalid("--db needs a SQLite file path (use --memory for an in-memory relay)");
        dbPath = path;
        break;
      }
      case "--memory":
        if (inline !== undefined) return invalid("--memory takes no value");
        memory = true;
        break;
      case "--token-env": {
        const name = value();
        if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
          return invalid("--token-env needs an environment variable name");
        tokenEnv = name;
        break;
      }
      case "--token":
        return invalid(
          "set the registration token in the environment and use --token-env to name it",
        );
      case "--ready-json":
        if (inline !== undefined) return invalid("--ready-json takes no value");
        readyJson = true;
        break;
      case "--public-origin":
        publicOrigin = parseHttpsOrigin(value());
        if (!publicOrigin) return invalid("--public-origin needs an HTTPS origin");
        break;
      default:
        return invalid(
          arg.startsWith("-")
            ? "unknown option (see `factory relay --help`)"
            : "unexpected argument",
        );
    }
  }
  if (
    !publicOrigin &&
    (host === "0.0.0.0" || (isIP(host) === 6 && new URL(`http://[${host}]`).hostname === "[::]"))
  )
    return invalid("--public-origin is required with a wildcard --host");
  if (memory && dbPath) return invalid("choose either --db <path> or --memory");
  if (!memory && !dbPath)
    return invalid("pass --db <path> to persist deliveries or --memory for testing");
  const database: RelayDatabase = dbPath ? { kind: "sqlite", path: dbPath } : { kind: "memory" };
  return {
    ok: true,
    args: { host, port, database, tokenEnv, readyJson, ...(publicOrigin ? { publicOrigin } : {}) },
  };
}

export const RELAY_USAGE_LINE =
  "factory relay serve (--db <path> | --memory) [--host <addr>] [--port <port>] [--token-env <VAR>] [--public-origin <https://origin>] [--ready-json]";

export const RELAY_USAGE = `relay serve   Receive provider webhooks and queue them for the coordinator to pull (ADR-0017).

  ${RELAY_USAGE_LINE}

  --host <addr>           HTTP bind address (default ${DEFAULT_HOST}).
  --port <port>           HTTP port (default ${DEFAULT_PORT}; 0 picks a free port).
  --db <path>             SQLite file for queued deliveries and registrations.
  --memory                Discard deliveries and registrations on exit. For tests and development.
  --token-env <VAR>       Read the registration token from this variable (default ${DEFAULT_TOKEN_ENV}).
  --public-origin <url>   HTTPS origin of the reverse proxy, advertised in registered webhook URLs.
                          Required for a wildcard bind address. Otherwise defaults to the local HTTP listener URL.
  --ready-json            Print {"ready":true,"url":…, "host":…, "port":…} once the relay is listening.
  -h, --help              Show this help.
`;
