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
 * The planner is pure; the reaper is the only effect, one pid at a time.
 */
import { readdirSync, readFileSync } from "node:fs";

/**
 * The argv path of an h2a identity worker: an h2a `dist` directory must precede
 * it, so a stray `worker.js` never matches.
 */
export const IDENTITY_WORKER_ARGV_PATH = "runtime/identity/worker.js";

/** Not a zombie, not dead: a `/proc/<pid>/stat` state that still costs memory. */
const aliveState = (state: string | undefined): boolean => state !== undefined && !"ZX".includes(state);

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
    if (aliveState(entry.state) && isCentralArgv(entry.argv)) live.add(entry.pid);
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
    if (!aliveState(entry.state)) { refuse("already_exited"); continue; }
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

/** Read the process table from `/proc`, skipping what cannot be read. */
export function readProcTable(readdir = readdirSync, readFile = readFileSync): ProcTableEntry[] {
  let names: string[];
  try { names = readdir("/proc") as unknown as string[]; } catch { return []; }
  const table: ProcTableEntry[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const state = procState(String(readFile(`/proc/${pid}/stat`, "utf8")));
      if (state === undefined) continue;
      const argv = String(readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
      table.push({ pid, state, argv, cgroup: String(readFile(`/proc/${pid}/cgroup`, "utf8")) });
    } catch { continue; }
  }
  return table;
}

/** The `/proc/<pid>/stat` state letter, or undefined when the pid is gone. */
function procState(stat: string): string | undefined {
  const at = stat.lastIndexOf(") ");
  return at < 0 ? undefined : stat.slice(at + 2, at + 3);
}

/** Is a pid still there, and not already exited? */
export function pidAlive(pid: number): boolean {
  try { return aliveState(procState(readFileSync(`/proc/${pid}/stat`, "utf8"))); } catch { return false; }
}

export interface IdentityWorkerReapOutcome {
  /** Pids signalled, in order, and pids whose signal failed. Both reported. */
  readonly reaped: readonly number[];
  readonly failed: readonly number[];
}

/**
 * Reap the workers of DEAD centrals: the plan, then one SIGKILL per planned pid.
 * Failures are logged and counted, never thrown — this runs beside a starting
 * central and must not prevent it from serving.
 */
export function reapOrphanIdentityWorkers(options: {
  readonly liveCentrals?: ReadonlySet<number>;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  readonly log?: (line: string) => void;
  readonly table?: readonly ProcTableEntry[];
  readonly alive?: (pid: number) => boolean;
}): IdentityWorkerReapOutcome {
  const kill = options.kill ?? ((pid, signal) => process.kill(pid, signal));
  const table = options.table ?? readProcTable();
  const plan = planOrphanIdentityWorkerReap(table, {
    // The starting central is always its own live central: never reap our own.
    liveCentrals: new Set([...(options.liveCentrals ?? liveCentralPids(table)), process.pid]),
    isAlive: options.alive ?? pidAlive
  });
  const reaped: number[] = [];
  const failed: number[] = [];
  for (const pid of plan.reap) {
    try {
      kill(pid, "SIGKILL");
      reaped.push(pid);
      options.log?.(`identity worker reap: killed orphaned worker pid ${pid} (its central is dead)`);
    } catch (error) {
      failed.push(pid);
      options.log?.(`identity worker reap: could not kill pid ${pid}: ${(error as Error).message}`);
    }
  }
  return { reaped, failed };
}
