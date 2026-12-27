import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const REFRESH_MS = 30_000;
const UNLISTED_RETENTION_MS = 5 * 60_000;
const WORKERS = 4;
const REPO_TIMEOUT_MS = 5_000;
const batchTimeout = (count: number, timeout: number): number =>
  1_000 + Math.ceil(count / WORKERS) * (timeout + 250);

export type ConductorSeat = Readonly<{
  conductor: string | null;
  reason?: string;
  /** Exact native session ID supplied by the seat adapter. */
  terminal?: string;
}>;

type NativeBinding = Readonly<{ instance: string; nativeSession: string }>;
export type ConductorSeatReader = (
  root: string, paths: readonly string[], bindings: readonly NativeBinding[], signal: AbortSignal,
  onResult: (index: number, value: ConductorSeat) => void,
) => Promise<readonly (ConductorSeat | undefined)[]>;

// The worker has its own permission configuration. Keep the current API's
// presence sweep from writing anything, including on versions with different
// worker permission inheritance. The API needs child-process access for Git.
const permissions = ["--permission", "--allow-fs-read=*", "--allow-child-process"];
const seatWorker = `
  import { execFileSync } from "node:child_process";
  import { parentPort, workerData } from "node:worker_threads";

  async function readSeat({ root, checkout, conductorModule, workspaceModule, addressModule, bindings }) {
    const { conductorFor } = await import(conductorModule);
    const { resolveLocalWorkspace } = await import(workspaceModule);
    const { canonicalAddress } = await import(addressModule);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const firstWorktree = execFileSync("git", ["-C", checkout, "worktree", "list", "--porcelain", "-z"], {
      encoding: "utf8", env, timeout: 1500,
    }).split("\\0", 1)[0];
    if (!firstWorktree?.startsWith("worktree ")) throw new Error("Missing main checkout");
    const { id: workspaceId, path: workspacePath } = resolveLocalWorkspace(firstWorktree.slice(9));
    // Replace this adapter with the no-sweep lookup when it ships. The
    // current API only lets us bind the holder to its own native presence.
    const seat = conductorFor({ root, workspacePath, workspaceId });
    if (seat.reason !== undefined) return { conductor: null, reason: seat.reason };
    if (!seat.live || !seat.conductor) return { conductor: null };
    const instance = canonicalAddress(seat.conductor);
    const terminals = new Set(bindings
      .filter(binding => canonicalAddress(binding.instance) === instance)
      .map(binding => binding.nativeSession));
    return { conductor: seat.conductor, terminal: terminals.size === 1 ? [...terminals][0] : undefined };
  }

  if (!process.permission || process.permission.has("fs.write")) {
    throw new Error("Conductor worker requires read-only filesystem permissions");
  }
  parentPort.postMessage(await readSeat(workerData));
`;

export const seatBatch = `
  import { createInterface } from "node:readline";
  import { Worker } from "node:worker_threads";
  const watchdog = setTimeout(() => process.exit(1), Number(process.argv[1]));
  const input = createInterface({ input: process.stdin });
  const parentClosed = () => process.exit(0);
  input.once("close", parentClosed);
  const { paths, source, permissions, workers, timeout, ...inputs } =
    JSON.parse(await new Promise(resolve => input.once("line", resolve)));
  const url = new URL("data:text/javascript," + encodeURIComponent(source));
  let next = 0;
  async function run() {
    while (next < paths.length) {
      const index = next++;
      await new Promise(done => {
        const worker = new Worker(url, {
          execArgv: permissions,
          workerData: { ...inputs, checkout: paths[index] },
          stdout: true,
        });
        worker.stdout.resume();
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          worker.unref();
          void worker.terminate();
          done();
        }, timeout);
        worker.once("message", value => {
          if (timedOut) return;
          process.stdout.write(JSON.stringify({ index, value }) + "\\n");
        });
        worker.on("error", () => {});
        worker.once("exit", () => {
          clearTimeout(timer);
          done();
        });
      });
    }
  }
  await Promise.all(Array.from({ length: Math.min(workers, paths.length) }, run));
  clearTimeout(watchdog);
  input.off("close", parentClosed);
  input.close();
  process.stdin.destroy();
`;

type SeatModules = { conductorModule: string; workspaceModule: string; addressModule: string };

function runConductorSeatBatch(
  root: string, paths: readonly string[], bindings: readonly NativeBinding[], signal: AbortSignal,
  onResult: Parameters<ConductorSeatReader>[4], modules: SeatModules,
  { timeout = REPO_TIMEOUT_MS, env = process.env }: { timeout?: number; env?: NodeJS.ProcessEnv } = {},
): ReturnType<ConductorSeatReader> {
  const payload = JSON.stringify({
    root, paths, bindings, source: seatWorker, permissions, workers: WORKERS, timeout,
    ...modules,
  });
  return new Promise((done) => {
    const child = execFile(process.execPath, [
      ...permissions, "--allow-worker", "--input-type=module", "--eval", seatBatch, String(batchTimeout(paths.length, timeout)),
    ], {
      env: { ...env, NODE_OPTIONS: "" }, signal,
    }, () => done([]));
    if (child.stdout) {
      createInterface({ input: child.stdout }).on("line", (line) => {
        try {
          const { index, value } = JSON.parse(line) as { index: number; value: ConductorSeat };
          onResult(index, value);
        } catch {
          // The child can be interrupted in the middle of writing a line.
        }
      });
    }
    child.stdin?.on("error", () => {});
    child.stdin?.write(payload + "\n");
  });
}

const readInChild: ConductorSeatReader = async (root, paths, bindings, signal, onResult) =>
  runConductorSeatBatch(root, paths, bindings, signal, onResult, {
    conductorModule: import.meta.resolve("@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/conductor"),
    workspaceModule: import.meta.resolve("@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id"),
    addressModule: import.meta.resolve("@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/index"),
  });

type Repo = Readonly<{ key: string; path: string }>;

function missing(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
}

async function findRepo(path: string): Promise<Repo | undefined> {
  let cursor = await realpath(path);
  for (;;) {
    const dotGit = join(cursor, ".git");
    const entry = await stat(dotGit).catch((error: unknown) => {
      if (!missing(error)) throw error;
      return undefined;
    });
    if (entry?.isDirectory()) return { key: await realpath(dotGit), path: cursor };
    if (entry?.isFile() && entry.size <= 4096) {
      const gitdir = /^gitdir: (.+)$/u.exec((await readFile(dotGit, "utf8")).trim())?.[1];
      if (!gitdir) return undefined;
      const gitDir = resolve(cursor, gitdir);
      const common = await readFile(join(gitDir, "commondir"), "utf8").catch((error: unknown) => {
        if (!missing(error)) throw error;
        return undefined;
      });
      const key = await realpath(common ? resolve(gitDir, common.trim()) : gitDir);
      // Linked worktrees share the main checkout's clone-scoped seat.
      return { key, path: common && basename(key) === ".git" ? dirname(key) : cursor };
    }
    if (entry || cursor === dirname(cursor)) return undefined;
    cursor = dirname(cursor);
  }
}

type Observation = { value: ConductorSeat; readAt: number; stale: boolean };

export class ConductorSeatCache {
  readonly #paths = new Map<string, { repo?: Repo; attemptedAt: number }>();
  readonly #attempts = new Map<string, number>();
  readonly #values = new Map<string, Observation>();
  readonly #unlistedSince = new Map<string, number>();
  #listedPaths: ReadonlySet<string> = new Set();
  #pending = false;

  constructor(private readonly root: string, private readonly read: ConductorSeatReader) {}

  repo(path: string): Repo | undefined {
    return this.#paths.get(path)?.repo;
  }

  observe(key: string): { value: ConductorSeat; stale: boolean } | undefined {
    const observation = this.#values.get(key);
    if (!observation) return undefined;
    return { value: observation.value, stale: observation.stale };
  }

  #pruneRepos(now: number): void {
    // A newly listed path may be another worktree of a cached repository.
    const allPathsResolved = this.#paths.size === this.#listedPaths.size;
    const keys = new Set([...this.#paths.values()].map(entry => entry.repo?.key));
    for (const key of this.#attempts.keys()) {
      if (keys.has(key)) {
        this.#unlistedSince.delete(key);
        continue;
      }
      const unlistedSince = this.#unlistedSince.get(key);
      if (unlistedSince === undefined) {
        if (allPathsResolved) this.#unlistedSince.set(key, now);
        continue;
      }
      if (now - unlistedSince < UNLISTED_RETENTION_MS) continue;
      this.#attempts.delete(key);
      this.#values.delete(key);
      this.#unlistedSince.delete(key);
    }
  }

  refresh(
    paths: ReadonlySet<string>, bindings: readonly NativeBinding[],
    now: () => number = () => performance.now(), signal?: AbortSignal,
  ): void {
    if (signal?.aborted) return;
    this.#listedPaths = paths;
    for (const path of this.#paths.keys()) if (!paths.has(path)) this.#paths.delete(path);
    this.#pruneRepos(now());
    if (this.#pending) return;
    if (![...paths].some(path => {
      const entry = this.#paths.get(path);
      return !entry || now() - entry.attemptedAt >= REFRESH_MS ||
        (entry.repo && now() - (this.#attempts.get(entry.repo.key) ?? -Infinity) >= REFRESH_MS);
    })) return;

    this.#pending = true;
    setImmediate(() => {
      void this.#refresh(paths, bindings, now, signal).finally(() => {
        this.#pruneRepos(now());
        this.#pending = false;
      });
    });
  }

  async #refresh(
    paths: ReadonlySet<string>, bindings: readonly NativeBinding[], now: () => number, signal?: AbortSignal,
  ): Promise<void> {
    await Promise.all([...paths].map(async (path) => {
      if (!this.#listedPaths.has(path) || signal?.aborted) return;
      const previous = this.#paths.get(path);
      let repo = previous?.repo;
      if (!previous || now() - previous.attemptedAt >= REFRESH_MS) {
        const attemptedAt = now();
        let timer: NodeJS.Timeout | undefined;
        try {
          repo = await Promise.race([
            findRepo(path),
            new Promise<never>((_, reject) => { timer = setTimeout(reject, 1_000); }),
          ]);
        } catch {
          // Even an inaccessible checkout keeps its last resolved identity.
        } finally {
          clearTimeout(timer);
        }
        if (this.#listedPaths.has(path)) this.#paths.set(path, { ...(repo ? { repo } : {}), attemptedAt });
      }
    }));

    const repos = new Map<string, Repo>();
    for (const { repo } of this.#paths.values()) if (repo) repos.set(repo.key, repo);
    this.#pruneRepos(now());
    const due = [...repos.values()].filter(({ key }) => now() - (this.#attempts.get(key) ?? -Infinity) >= REFRESH_MS);
    if (due.length === 0 || signal?.aborted) return;
    for (const { key } of due) this.#attempts.set(key, now());
    const stored = new Set<string>();

    const abort = new AbortController();
    const timeout = batchTimeout(due.length, REPO_TIMEOUT_MS);
    const readSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    let finished = false;
    const store = (index: number, value: ConductorSeat): void => {
      const repo = due[index];
      if (finished || signal?.aborted || !repo) return;
      stored.add(repo.key);
      this.#values.set(repo.key, { value, readAt: now(), stale: false });
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      const results = await Promise.race([
        this.read(this.root, due.map(repo => repo.path), bindings, readSignal, store),
        new Promise<undefined>(done => {
          timer = setTimeout(() => {
            abort.abort();
            // Give execFile a chance to drain its final output.
            timer = setTimeout(() => done(undefined), 250);
          }, timeout);
          timer.unref();
        }),
      ]);
      results?.forEach((value, index) => { if (value !== undefined) store(index, value); });
    } catch {
      // A batch failure leaves the previous observations available.
    } finally {
      finished = true;
      // A worker may have started late in the batch. Use completion as the
      // lower bound for its next attempt.
      const completedAt = now();
      for (const { key } of due) {
        this.#attempts.set(key, completedAt);
        const previous = this.#values.get(key);
        if (previous && !signal?.aborted) {
          previous.stale = !stored.has(key) || completedAt - previous.readAt >= 2 * REFRESH_MS;
        }
      }
      clearTimeout(timer);
    }
  }
}

const caches = new WeakMap<ConductorSeatReader, Map<string, ConductorSeatCache>>();

export function conductorSeatCache(root: string, reader = readInChild): ConductorSeatCache {
  let byRoot = caches.get(reader);
  if (!byRoot) caches.set(reader, byRoot = new Map());
  let cache = byRoot.get(root);
  if (!cache) byRoot.set(root, cache = new ConductorSeatCache(root, reader));
  return cache;
}
