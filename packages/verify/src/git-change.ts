/**
 * From a pushed `GitChange` (packages/workflow/src/contract.ts) to the gate engine's `Change` and
 * `ChangeReader`, with the host's `git`.
 *
 * The base and head commits are fetched by id, shallow, into a private object cache (one bare
 * repository per repository slug), with Git's ambient configuration, prompts and redirects off
 * and the forge credential in an `Authorization` header that never reaches the command line, as
 * `readFactoryTree` does. Objects are content-addressed, so a commit id names exactly the code
 * that was pushed whatever else the cache holds; this is as trustworthy as the forge's compare
 * API and has no 300-file limit.
 *
 * The file list and the patch are the tree diff between base and head (renames detected). For a
 * factory branch, whose commits sit on top of the base the agent was given, that is the
 * merge-base diff the gates expect; for a head that doesn't descend from its base it shows every
 * difference between the two trees, the cautious reading.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { WorkItem } from "@agentrail/contracts";
import type { Change, ChangeAuthor, ChangeFile, ChangeReader } from "@agentrail/gates";
import type { ChangeStats, GitChange, Result } from "@agentrail/workflow";
import { readBlobs } from "./git-blobs.ts";
import { isolatedGitEnv } from "./git-env.ts";
import type { GitAuth } from "./git-tree.ts";

const run = promisify(execFile);
const GIT_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SLUG = /^[\w.-]+\/[\w.-]+$/;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_OUTPUT = 256 * 1024 * 1024;
/** Most bytes of changed files read ahead in one batch; the rest are read when asked for. */
const PREFETCH_BYTES = 16 * 1024 * 1024;
const BLOB = /^([a-f0-9]{40}|[a-f0-9]{64}) blob (\d+)$/;
/** How long `stats` may take when its caller gives no signal. */
const STATS_TIMEOUT_MS = 120_000;

export type GitChangeSourceOptions = {
  /**
   * Where a repository is fetched from: an HTTPS clone URL or a local path. It is also the
   * `Change.repo.url` the verifier fetches its checkouts from.
   */
  cloneUrl(repo: string): string;
  /** Authorization for HTTPS fetches. Never put on a command line or in an error. */
  gitAuth?: GitAuth;
  /** A private directory for the object cache. Default: a temporary directory. */
  cacheDir?: string;
  /** Who authored factory changes (the gates' `Change.author`). Default `factory[bot]`. */
  author?: ChangeAuthor;
};

export type ChangeReadRequest = {
  git: GitChange;
  /** The artifact's hash (`GitChange`'s hash): gate results bind to it. */
  hash: string;
  workItem?: Pick<WorkItem, "id" | "title" | "body" | "labels"> & {
    source?: Pick<WorkItem["source"], "type">;
  };
  author?: ChangeAuthor;
};

export interface ChangeSource {
  read(
    request: ChangeReadRequest,
    signal: AbortSignal,
  ): Promise<Result<{ change: Change; reader: ChangeReader }>>;
  /** Paths and size, for the risk rules and approval resolvers (`describeChange`). */
  stats(git: GitChange, signal?: AbortSignal): Promise<ChangeStats | undefined>;
}

const branchOf = (ref: string) => ref.replace(/^refs\/heads\//, "");

function safeRelative(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\\") || path.includes("\0"))
    return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

const STATUS: Record<string, ChangeFile["status"]> = {
  A: "added",
  M: "modified",
  T: "modified",
  D: "removed",
  R: "renamed",
  C: "added",
};

/** `git diff -z --raw --numstat`: the raw records, then the numstat records. */
export function parseDiff(output: string): ChangeFile[] {
  const fields = output.split("\0");
  const files: ChangeFile[] = [];
  const byPath = new Map<string, ChangeFile>();
  let i = 0;
  // Raw records: ":<modes> <shas> <status>" then one path (two for renames and copies).
  while (i < fields.length && fields[i]?.startsWith(":")) {
    const meta = fields[i++] as string;
    const letter = meta.trim().split(/\s+/).at(-1)?.charAt(0) ?? "M";
    const status = STATUS[letter] ?? "modified";
    const first = fields[i++] ?? "";
    const renamed = letter === "R" || letter === "C";
    const path = renamed ? (fields[i++] ?? "") : first;
    const file: ChangeFile = {
      path,
      status,
      added: 0,
      removed: 0,
      binary: false,
      ...(letter === "R" ? { previousPath: first } : {}),
    };
    files.push(file);
    byPath.set(path, file);
  }
  // Numstat records: "<added>\t<removed>\t<path>" or, for a rename, "<added>\t<removed>\t" then
  // the old and new paths as their own fields. Binary files count "-". Only the first two tabs
  // separate columns: with -z a path is written as it is, tabs included.
  while (i < fields.length) {
    const record = fields[i++] as string;
    if (record === "") continue;
    const first = record.indexOf("\t");
    const second = first < 0 ? -1 : record.indexOf("\t", first + 1);
    if (second < 0) continue;
    const added = record.slice(0, first);
    const removed = record.slice(first + 1, second);
    let path = record.slice(second + 1);
    if (path === "") {
      i++; // the old path
      path = fields[i++] ?? "";
    }
    const file = byPath.get(path);
    if (!file) continue;
    if (added === "-" || removed === "-") file.binary = true;
    else {
      file.added = Number(added) || 0;
      file.removed = Number(removed) || 0;
    }
  }
  return files;
}

async function origin(url: string): Promise<string | URL> {
  if (/^https:\/\//i.test(url)) {
    const https = new URL(url);
    if (https.username || https.password || https.search || https.hash)
      throw new Error("use a clean HTTPS clone URL and supply Git authentication separately");
    return https;
  }
  if (url.includes("://") || url.includes("::"))
    throw new Error("only local paths and HTTPS clone URLs are fetched");
  return realpath(url);
}

export function gitChangeSource(options: GitChangeSourceOptions): ChangeSource {
  let root: Promise<string> | undefined;
  const home = () =>
    (root ??= options.cacheDir
      ? mkdir(options.cacheDir, { recursive: true, mode: 0o700 }).then(
          () => options.cacheDir as string,
        )
      : mkdtemp(join(tmpdir(), "factory-changes-")));
  // One fetch per repository at a time: concurrent fetches into one object store race.
  const chains = new Map<string, Promise<unknown>>();
  const author: ChangeAuthor = options.author ?? { login: "factory[bot]", kind: "bot" };

  async function git(args: string[], signal: AbortSignal | undefined, extra = {}) {
    const dir = await home();
    return run("git", args, {
      env: { ...isolatedGitEnv(dir), ...extra },
      maxBuffer: MAX_OUTPUT,
      ...(signal ? { signal } : {}),
    });
  }

  async function gitBytes(args: string[], signal: AbortSignal | undefined): Promise<Uint8Array> {
    const dir = await home();
    const { stdout } = await run("git", args, {
      env: isolatedGitEnv(dir),
      encoding: "buffer",
      maxBuffer: MAX_FILE_BYTES + 1,
      ...(signal ? { signal } : {}),
    });
    return Uint8Array.from(stdout);
  }

  async function has(gitDir: string, sha: string, signal?: AbortSignal) {
    try {
      const { stdout } = await git(["-C", gitDir, "cat-file", "-t", sha], signal);
      return stdout.trim() === "commit";
    } catch {
      return false;
    }
  }

  /** The cache repository for `repo`, holding `shas` (fetched when missing). */
  async function objects(repo: string, shas: string[], signal?: AbortSignal): Promise<string> {
    const dir = await home();
    const gitDir = join(dir, `${repo.toLowerCase().replace("/", "__")}.git`);
    const previous = chains.get(gitDir) ?? Promise.resolve();
    const work = previous
      .catch(() => undefined)
      .then(async () => {
        const missing: string[] = [];
        for (const sha of shas) if (!(await has(gitDir, sha, signal))) missing.push(sha);
        if (missing.length === 0) return;
        await mkdir(gitDir, { recursive: true, mode: 0o700 });
        const format = (shas[0] as string).length === 64 ? "sha256" : "sha1";
        await git(
          ["init", "--bare", "--quiet", "--template=", `--object-format=${format}`, gitDir],
          signal,
        );
        const from = await origin(options.cloneUrl(repo));
        const credential =
          typeof from === "string" || !signal ? undefined : await options.gitAuth?.(from, signal);
        if (credential && !/^[ -~]+$/.test(credential.authorization))
          throw new Error("invalid Git Authorization header");
        const auth = credential
          ? {
              GIT_CONFIG_COUNT: "1",
              GIT_CONFIG_KEY_0: "http.extraHeader",
              GIT_CONFIG_VALUE_0: `Authorization: ${credential.authorization}`,
            }
          : {};
        const protocol = typeof from === "string" ? "file" : "https";
        await git(
          [
            "-C",
            gitDir,
            "-c",
            "protocol.allow=never",
            "-c",
            `protocol.${protocol}.allow=always`,
            "-c",
            "http.followRedirects=false",
            "-c",
            "uploadpack.allowAnySHA1InWant=true",
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-recurse-submodules",
            "--depth=1",
            "--",
            from.toString(),
            ...missing,
          ],
          signal,
          auth,
        );
        for (const sha of missing)
          if (!(await has(gitDir, sha, signal)))
            throw new Error(`${sha.slice(0, 12)} is not a commit`);
      });
    chains.set(gitDir, work);
    await work;
    return gitDir;
  }

  async function files(change: GitChange, signal?: AbortSignal): Promise<ChangeFile[]> {
    return diff(
      await objects(change.repo, [change.baseSha, change.headSha], signal),
      change,
      signal,
    );
  }

  async function diff(gitDir: string, change: GitChange, signal?: AbortSignal) {
    const { stdout } = await git(
      [
        "-C",
        gitDir,
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "-z",
        "-M",
        "--raw",
        "--numstat",
        change.baseSha,
        change.headSha,
      ],
      signal,
    );
    return parseDiff(stdout);
  }

  function check(change: GitChange): string | undefined {
    if (!SLUG.test(change.repo)) return `repo must be owner/name, not ${change.repo}`;
    if (!GIT_SHA.test(change.baseSha) || !GIT_SHA.test(change.headSha))
      return "the change's base and head must be full commit ids";
    return undefined;
  }

  function failure<T>(code: string, message: string): Result<T> {
    return { ok: false, error: { code, message } };
  }

  return {
    async read(request, signal) {
      const g = request.git;
      const invalid = check(g);
      if (invalid) return failure("invalid_change", invalid);
      let list: ChangeFile[];
      let gitDir: string;
      try {
        gitDir = await objects(g.repo, [g.baseSha, g.headSha], signal);
        list = await diff(gitDir, g, signal);
      } catch (error) {
        signal.throwIfAborted();
        // Git's messages can echo the URL or headers; say only what failed.
        const why = error instanceof Error && !("code" in error) ? `: ${error.message}` : "";
        return failure(
          "change_unreadable",
          `could not fetch ${g.repo} at ${g.baseSha.slice(0, 12)}..${g.headSha.slice(0, 12)}${why}`,
        );
      }
      const work = request.workItem;
      const change: Change = {
        artifactHash: request.hash,
        repo: { slug: g.repo, url: options.cloneUrl(g.repo) },
        base: { ref: branchOf(g.baseRef), sha: g.baseSha },
        head: { ref: branchOf(g.ref), sha: g.headSha },
        files: list,
        author: request.author ?? author,
        labels: [...(work?.labels ?? [])],
        ...(work
          ? {
              workItem: {
                id: work.id,
                title: work.title,
                ...(work.body === undefined ? {} : { body: work.body }),
                ...(work.source?.type === undefined ? {} : { sourceType: work.source.type }),
              },
            }
          : {}),
      };
      let patch: string | undefined;
      const cache = new Map<string, Uint8Array | null>();
      // The paths the change touches at each revision. Gates read these in bulk (the secret scan
      // reads every added or modified file), so the first read fetches them all at once (#263).
      const changed = {
        base: new Set(
          list.filter((f) => f.status !== "added").map((f) => f.previousPath ?? f.path),
        ),
        head: new Set(list.filter((f) => f.status !== "removed").map((f) => f.path)),
      };
      const prefetched: { base?: Promise<void>; head?: Promise<void> } = {};
      /** Reads the changed files at `rev` into the cache: two git processes, not two per file. */
      async function prefetch(rev: "base" | "head") {
        const sha = rev === "head" ? g.headSha : g.baseSha;
        // Standard input names one object per line, and git drops a carriage return that ends
        // one: `<sha>:foo\r` would be answered with `foo`. Such a path is read on its own.
        const paths = [...changed[rev]].filter((p) => safeRelative(p) && !/[\r\n]/.test(p));
        const env = isolatedGitEnv(await home());
        const checking = run("git", ["-C", gitDir, "cat-file", "--batch-check"], {
          env,
          maxBuffer: MAX_OUTPUT,
          signal,
        });
        checking.child.stdin?.on("error", () => {});
        checking.child.stdin?.end(paths.map((p) => `${sha}:${p}\n`).join(""));
        const lines = (await checking).stdout.split("\n");
        const wanted: { path: string; oid: string; size: number }[] = [];
        let total = 0;
        for (const [i, path] of paths.entries()) {
          // Anything but a blob that fits (missing, a directory, too large) is read when asked for.
          const blob = BLOB.exec(lines[i] ?? "");
          const size = Number(blob?.[2]);
          if (!blob || size > MAX_FILE_BYTES || total + size > PREFETCH_BYTES) continue;
          total += size;
          wanted.push({ path, oid: blob[1] as string, size });
        }
        const blobs = await readBlobs(gitDir, wanted, { env, signal });
        for (const [i, { path }] of wanted.entries())
          cache.set(`${rev}/${path}`, Uint8Array.from(blobs[i] as Buffer));
      }
      const reader: ChangeReader = {
        async patch() {
          if (patch !== undefined) return patch;
          const { stdout } = await git(
            ["-C", gitDir, "diff", "--no-ext-diff", "--no-textconv", "-M", g.baseSha, g.headSha],
            signal,
          );
          patch = stdout;
          return patch;
        },
        async readFile(rev, path) {
          if (!safeRelative(path)) throw new Error("Invalid repository path");
          const key = `${rev}/${path}`;
          if (cache.has(key)) return cache.get(key)?.slice() ?? null;
          if (changed[rev].has(path)) {
            // A failed batch caches nothing: the read below then fails or succeeds on its own.
            prefetched[rev] ??= prefetch(rev).catch(() => {});
            await prefetched[rev];
            if (cache.has(key)) return cache.get(key)?.slice() ?? null;
          }
          const sha = rev === "head" ? g.headSha : g.baseSha;
          let bytes: Uint8Array | null = null;
          const listed = await git(
            ["-C", gitDir, "ls-tree", "-z", "--long", sha, "--", path],
            signal,
          );
          const entry = listed.stdout.split("\0").find((line) => line.endsWith(`\t${path}`));
          if (entry) {
            const [, type, object, size] = entry.slice(0, entry.indexOf("\t")).split(/\s+/);
            if (type === "blob" && object) {
              if (Number(size) > MAX_FILE_BYTES) throw new Error(`${path} is larger than 16 MiB`);
              bytes = await gitBytes(["-C", gitDir, "cat-file", "blob", object], signal);
            }
          }
          cache.set(key, bytes);
          return bytes?.slice() ?? null;
        },
      };
      return { ok: true, value: { change, reader } };
    },

    async stats(g, signal) {
      if (check(g)) return undefined;
      try {
        // Authentication is looked up only under a signal, so a caller without one gets a
        // bounded one: an unauthenticated fetch of a private repository can't read the change.
        const list = await files(g, signal ?? AbortSignal.timeout(STATS_TIMEOUT_MS));
        // A rename changes both paths: risk rules and CODEOWNERS see where the file came from too.
        const paths = new Set<string>();
        for (const f of list) {
          if (f.previousPath !== undefined) paths.add(f.previousPath);
          paths.add(f.path);
        }
        return {
          paths: [...paths],
          linesChanged: list.reduce((n, f) => n + f.added + f.removed, 0),
          filesChanged: list.length,
        };
      } catch {
        return undefined;
      }
    },
  };
}
