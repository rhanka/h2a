/**
 * Live agent CLI sessions running OUTSIDE h2a (a `claude` in a bare tmux, a
 * `codex` in a plain terminal...), found by process and cwd so the pane can
 * list them under their workspace. Strictly read-only: they are marked
 * unmanaged, never attached, never driven, never relaunched.
 *
 * A process is listed when its argv names an agent CLI, no ancestor is an h2a
 * managed session (a native PTY leader or a pid recorded in the registry), no
 * ancestor is itself an agent CLI (the CLI's own children are not sessions),
 * and its cwd lies under `<home>/src`.
 */
import { readlinkSync } from "node:fs";
import { basename } from "node:path";

import {
  defaultListProcProcesses,
  isClaudeProcessArgv,
  type ProcProcessInfo,
} from "./active-writers.js";

/** Session id prefix of an unmanaged row: never a native or tmux session name. */
export const UNMANAGED_SESSION_ID_PREFIX = "unmanaged:";

export function isUnmanagedSessionId(id: string | undefined): boolean {
  return typeof id === "string" && id.startsWith(UNMANAGED_SESSION_ID_PREFIX);
}

const AGENT_CLI_NAMES = new Set(["claude", "codex", "gemini", "opencode", "vibe", "agy", "muse"]);
const INTERPRETERS = new Set(["node", "nodejs", "bun", "deno"]);

function cliName(token: string): string | undefined {
  const base = basename(token).toLowerCase().replace(/\.(?:c|m)?js$/, "");
  if (/^muse-bin-\d/.test(base)) return "muse";
  if (base === "antigravity") return "agy";
  return AGENT_CLI_NAMES.has(base) ? base : undefined;
}

/** The agent CLI an argv runs (`claude`, `codex`, ...), or undefined. */
export function agentCliOfArgv(argv: readonly string[]): string | undefined {
  if (argv.length === 0) return undefined;
  if (isClaudeProcessArgv(argv)) return "claude";
  const direct = cliName(argv[0]!);
  if (direct !== undefined) return direct;
  const base0 = basename(argv[0]!).toLowerCase();
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(base0)) {
    const script = argv[1] === "-m" ? argv[2] : argv[1];
    if (script && /^(?:vibe|vibe\.cli)$/.test(basename(script))) return "vibe";
  }
  if (INTERPRETERS.has(base0)) {
    const script = argv.slice(1).find((tok) => !tok.startsWith("-"));
    if (script !== undefined) return cliName(script);
  }
  return undefined;
}

export type UnmanagedSessionProbe = Readonly<{
  listProcesses: () => readonly ProcProcessInfo[] | undefined;
  readCwd: (pid: number) => string | undefined;
}>;

export const defaultUnmanagedSessionProbe: UnmanagedSessionProbe = {
  listProcesses: defaultListProcProcesses,
  readCwd: (pid) => {
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      return undefined;
    }
  },
};

export type UnmanagedLiveSession = Readonly<{
  id: string;
  pid: number;
  tool: string;
  cwd: string;
  startTimeTicks?: number | undefined;
}>;

export type UnmanagedScanResult = Readonly<{
  known: boolean;
  sessions: readonly UnmanagedLiveSession[];
}>;

/**
 * Scan the process table for unmanaged agent CLI sessions under `srcRoot`.
 * `managedRootPids` are the PTY leaders and registry pids of h2a sessions: a
 * process below one of them belongs to a managed session and is skipped.
 */
export function scanUnmanagedLiveSessions(args: {
  srcRoot: string;
  managedRootPids: ReadonlySet<number>;
  probe?: UnmanagedSessionProbe;
  /** Pids never listed (this process and its ancestors run the pane itself). */
  excludePids?: ReadonlySet<number>;
}): UnmanagedScanResult {
  const probe = args.probe ?? defaultUnmanagedSessionProbe;
  const procs = probe.listProcesses();
  if (procs === undefined) return { known: false, sessions: [] };
  const byPid = new Map<number, ProcProcessInfo>(procs.map((p) => [p.pid, p]));
  const toolByPid = new Map<number, string>();
  for (const p of procs) {
    const tool = agentCliOfArgv(p.argv);
    if (tool !== undefined) toolByPid.set(p.pid, tool);
  }
  const prefix = `${args.srcRoot.replace(/\/+$/, "")}/`;
  const sessions: UnmanagedLiveSession[] = [];
  for (const [pid, tool] of toolByPid) {
    if (args.excludePids?.has(pid) || args.managedRootPids.has(pid)) continue;
    let managedOrNested = false;
    const seen = new Set<number>([pid]);
    let cursor = byPid.get(pid)?.ppid;
    while (cursor !== undefined && cursor > 1 && !seen.has(cursor)) {
      seen.add(cursor);
      if (args.managedRootPids.has(cursor) || toolByPid.has(cursor)) {
        managedOrNested = true;
        break;
      }
      cursor = byPid.get(cursor)?.ppid;
    }
    if (managedOrNested) continue;
    const cwd = probe.readCwd(pid);
    if (cwd === undefined || !`${cwd}/`.startsWith(prefix) || `${cwd}/` === prefix) continue;
    const startTimeTicks = byPid.get(pid)?.startTimeTicks;
    sessions.push({
      id: `${UNMANAGED_SESSION_ID_PREFIX}${pid}`, pid, tool, cwd,
      ...(startTimeTicks !== undefined ? { startTimeTicks } : {}),
    });
  }
  sessions.sort((a, b) => a.pid - b.pid);
  return { known: true, sessions };
}

/**
 * Bounded cache of the default scan: the process table is read at most once
 * per `ttlMs`, whatever the pane refresh rate.
 */
export class UnmanagedScanCache {
  #at: number | undefined;
  #key = "";
  #value: UnmanagedScanResult | undefined;
  constructor(readonly ttlMs = 5_000) {}
  get(
    nowMs: number,
    key: string,
    compute: () => UnmanagedScanResult,
  ): UnmanagedScanResult {
    if (this.#value !== undefined && this.#at !== undefined && this.#key === key && nowMs - this.#at < this.ttlMs) {
      return this.#value;
    }
    this.#value = compute();
    this.#at = nowMs;
    this.#key = key;
    return this.#value;
  }
}

export const sharedUnmanagedScanCache = new UnmanagedScanCache();
