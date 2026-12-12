/**
 * Live agent CLI sessions running OUTSIDE h2a (a `claude` in a bare tmux, a
 * `codex` in a plain terminal...), found by process and cwd so the pane can
 * list them under their workspace. Strictly read-only: they are marked
 * unmanaged, never attached, never driven, never relaunched.
 *
 * A process is listed when its argv names an agent CLI, no ancestor is an h2a
 * managed session (a native PTY leader or a pid recorded in the registry), no
 * ancestor is itself an agent CLI (the CLI's own children are not sessions).
 */
import { readFileSync, readlinkSync } from "node:fs";
import { basename } from "node:path";

import { readBootTimeMs } from "../proc-identity.js";
import {
  defaultListProcProcesses,
  extractResumedConvIdFromArgv,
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
  readUid: (pid: number) => number | undefined;
  readCwd: (pid: number) => string | undefined;
  bootTimeMs?: () => number | undefined;
}>;

export const defaultUnmanagedSessionProbe: UnmanagedSessionProbe = {
  listProcesses: defaultListProcProcesses,
  bootTimeMs: readBootTimeMs,
  readUid: (pid) => {
    try {
      // The first of the four Linux UIDs is the real UID, as returned by getuid().
      const uid = /^Uid:[\t ]+(\d+)\b/mu.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
      return uid === undefined ? undefined : Number(uid);
    } catch {
      return undefined;
    }
  },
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
  cwd?: string;
  startTimeTicks?: number | undefined;
  model?: string;
  startedAt?: number;
  /** Conversation UUID parsed from `--resume` / `-r` / `--session-id` when present. */
  resumeSessionId?: string;
  remoteControlName?: string;
}>;

export type UnmanagedScanResult = Readonly<{
  known: boolean;
  sessions: readonly UnmanagedLiveSession[];
}>;

/**
 * Scan the process table for unmanaged agent CLI sessions.
 * `managedRootPids` are the PTY leaders and registry pids of h2a sessions: a
 * process below one of them belongs to a managed session and is skipped.
 */
export function scanUnmanagedLiveSessions(args: {
  managedRootPids: ReadonlySet<number>;
  probe?: UnmanagedSessionProbe;
  /** Pids never listed (this process and its ancestors run the pane itself). */
  excludePids?: ReadonlySet<number>;
}): UnmanagedScanResult {
  const probe = args.probe ?? defaultUnmanagedSessionProbe;
  const uid = process.getuid?.();
  if (uid === undefined) return { known: false, sessions: [] };
  const procs = probe.listProcesses();
  if (procs === undefined) return { known: false, sessions: [] };
  const byPid = new Map<number, ProcProcessInfo>(procs.map((p) => [p.pid, p]));
  const toolByPid = new Map<number, string>();
  for (const p of procs) {
    const tool = agentCliOfArgv(p.argv);
    if (tool !== undefined) toolByPid.set(p.pid, tool);
  }
  const bootTimeMs = probe.bootTimeMs?.();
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
    if (probe.readUid(pid) !== uid) continue;
    const cwd = probe.readCwd(pid);
    const proc = byPid.get(pid)!;
    if (proc.state === "Z" || proc.state === "X" || proc.state === "x") continue;
    const { startTimeTicks } = proc;
    const model = modelFromArgv(proc.argv, tool);
    const rawResume = extractResumedConvIdFromArgv(proc.argv);
    const resumeSessionId = rawResume && /^[0-9a-f-]{36}$/i.test(rawResume) ? rawResume : undefined;
    const remoteControlName = tool === "claude" ? namedRemoteControl(proc.argv) : undefined;
    // Linux reports /proc start times in units of 1/100 second.
    const startedAt = bootTimeMs !== undefined && startTimeTicks !== undefined
      ? bootTimeMs + startTimeTicks * 10
      : undefined;
    sessions.push({
      id: `${UNMANAGED_SESSION_ID_PREFIX}${pid}`, pid, tool,
      ...(cwd ? { cwd } : {}),
      ...(startTimeTicks !== undefined ? { startTimeTicks } : {}),
      ...(model ? { model } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(remoteControlName !== undefined ? { remoteControlName } : {}),
    });
  }
  sessions.sort((a, b) => a.pid - b.pid);
  return { known: true, sessions };
}

function namedRemoteControl(argv: readonly string[]): string | undefined {
  const end = argv.indexOf("--");
  const args = end === -1 ? argv : argv.slice(0, end);
  const index = args.findIndex((arg) => arg === "--remote-control" || arg.startsWith("--remote-control="));
  const flag = args[index];
  const name = flag === "--remote-control" ? args[index + 1] : flag?.slice("--remote-control=".length);
  return name && !name.startsWith("-") ? name : undefined;
}

function modelFromArgv(argv: readonly string[], tool: string): string | undefined {
  const short = tool === "codex" || tool === "gemini" || tool === "opencode";
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") break;
    const model = arg === "--model" || (short && arg === "-m") ? argv[i + 1]
      : arg.startsWith("--model=") ? arg.slice("--model=".length)
      : short && arg.startsWith("-m=") ? arg.slice(3)
      : undefined;
    if (model && /^[\w][\w:/.-]{0,95}$/u.test(model)) return model;
  }
  return undefined;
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
