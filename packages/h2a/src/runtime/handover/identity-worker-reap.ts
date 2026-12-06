/**
 * Reaping ORPHANED identity workers — the ones a DEAD central left behind.
 *
 * Storm 1 makes a worker exit with its parent, but a central killed with SIGKILL
 * can leave one behind: a V8 heap in a systemd scope nobody will tear down. The
 * tempting cleanup is to stop that scope, and that is the disaster this module
 * avoids: an agent lane started from inside a central scope (claude, codex, agy,
 * muse, vibe) lands in that SAME scope, and `systemctl stop` SIGKILLs it. So
 * never signal a scope or a group, and name a pid only when its ARGV is an h2a
 * identity worker AND its cgroup is the scope of a central proved not alive.
 * The planner below is pure: it decides on the table it is given and names the
 * pids. Reading `/proc` and signalling them comes next, in the same module.
 */
/**
 * The argv path that identifies an h2a identity worker, whoever installed it:
 * an h2a `dist` directory must precede it, so a stray `worker.js` never matches.
 */
export const IDENTITY_WORKER_ARGV_PATH = "runtime/identity/worker.js";

/** A central scope unit, as `central-scope.js` names it. */
const CENTRAL_SCOPE = /^h2a-mcp-central-(?:\d+-[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+)\.scope$/;

/** Why a process was kept. Typed because an unauditable rejection is a bug. */
export type KeptReason =
  | "not_identity_worker"
  | "no_central_scope"
  | "central_alive"
  | "unknown_central"
  | "already_exited"
  | "not_alive";

export interface ProcTableEntry {
  readonly pid: number;
  /** `/proc/<pid>/stat` state letter; "Z" means already exited. */
  readonly state: string;
  /** The full argv, `argv[0]` first. */
  readonly argv: readonly string[];
  /** `/proc/<pid>/cgroup`, any controller line. */
  readonly cgroup: string;
}

export interface OrphanReapPlan {
  /** Identity workers of dead centrals, in table order. Nothing else, ever. */
  readonly reap: readonly number[];
  /** Everything refused, with its reason, so an operator can audit the run. */
  readonly kept: ReadonlyArray<{ pid: number; reason: KeptReason }>;
}

/** The central scope named by a cgroup path, and the pid its unit name carries. */
export function centralScopeOf(cgroup: string): string | undefined {
  if (typeof cgroup !== "string") return undefined;
  return cgroup.split("/").find((segment) => segment.endsWith(".scope") && CENTRAL_SCOPE.test(segment));
}

export function centralPidOf(scope: string): number | undefined {
  const match = /^h2a-mcp-central-(\d+)-[A-Za-z0-9_.-]+\.scope$/.exec(scope);
  const pid = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** Is this process an h2a identity worker, by argv? */
export function isIdentityWorkerArgv(argv: readonly string[]): boolean {
  if (!Array.isArray(argv)) return false;
  const marker = `/${IDENTITY_WORKER_ARGV_PATH}`;
  return argv.some((arg) => {
    if (typeof arg !== "string") return false;
    const at = arg.lastIndexOf(marker);
    if (at < 0 || at + marker.length !== arg.length) return false;
    return /\/dist(?:-[1-9][0-9]*)?$/.test(arg.slice(0, at));
  });
}

/** Is this argv an h2a CLI (`bin.js`/`cli.js` or the installed `h2a`)? */
export function isCentralArgv(argv: readonly string[]): boolean {
  if (!Array.isArray(argv)) return false;
  return argv.some((arg) => typeof arg === "string" && (/\/(?:bin|cli)\.js$/.test(arg) || /\/h2a$/.test(arg)));
}

/** The centrals alive right now, from the table itself. */
export function liveCentralPids(table: readonly ProcTableEntry[]): Set<number> {
  const live = new Set<number>();
  for (const entry of table) {
    if (entry.state !== "Z" && entry.state !== "X" && isCentralArgv(entry.argv)) live.add(entry.pid);
  }
  return live;
}

/** Decide what may be reaped. PURE: no signal, no `systemctl`, no clock. */
export function planOrphanIdentityWorkerReap(
  table: readonly ProcTableEntry[],
  options: { readonly liveCentrals: ReadonlySet<number>; readonly isAlive: (pid: number) => boolean }
): OrphanReapPlan {
  const reap: number[] = [];
  const kept: Array<{ pid: number; reason: KeptReason }> = [];
  for (const entry of table) {
    const refuse = (reason: KeptReason): void => { kept.push({ pid: entry.pid, reason }); };
    if (!isIdentityWorkerArgv(entry.argv)) { refuse("not_identity_worker"); continue; }
    if (entry.state === "Z" || entry.state === "X") { refuse("already_exited"); continue; }
    const scope = centralScopeOf(entry.cgroup);
    if (!scope) { refuse("no_central_scope"); continue; }
    // A generation-named scope carries no pid: refuse rather than guess whose it is.
    const centralPid = centralPidOf(scope);
    if (centralPid === undefined) { refuse("unknown_central"); continue; }
    if (options.liveCentrals.has(centralPid)) { refuse("central_alive"); continue; }
    if (!options.isAlive(entry.pid)) { refuse("not_alive"); continue; }
    reap.push(entry.pid);
  }
  return { reap, kept };
}
