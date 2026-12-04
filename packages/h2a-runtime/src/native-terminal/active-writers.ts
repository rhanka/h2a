import { tmuxSocketEnv } from "../scoped-temp.mjs";
/**
 * Active-writer detection for conversations (`convId`) outside the native host.
 *
 * Prevents concurrent double writers on the same Claude/CLI `.jsonl` transcript
 * before any click-triggered launch or relaunch, and projects externally active
 * sessions as "active ailleurs" in lazy consultation mode.
 *
 * Checks all four local writer sources:
 *  1. `tmux` sessions (`h2a-*`, `remote-*`, `rc-*`) via `tmux list-panes -a`,
 *     matching pane start commands, process-tree ancestry, and registry links.
 *  2. `~/.claude/sessions/*.json` (with PID liveness and PID-reuse checks).
 *  3. `/proc` (`claude --resume <convId>`, `-r <convId>`, `--session-id <convId>`).
 *  4. `registry.json` (live `local-tmux`, live `local` with verified PID, and
 *     fail-closed on unreadable registry / per-row unreadable twin / incomplete
 *     native inventory).
 */

import { execFile as execFileCb } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
} from "node:fs";
import { basename, join } from "node:path";

import {
  loadRegistry,
  type RegistryEntry,
  type RegistryReadResult,
} from "../registry.js";
import { localSessionName, managedSessionCandidates } from "../tmux.js";
import {
  resolveNativeOwner,
  type NativeInventory,
  type NativeInventoryClient,
} from "./fleet.js";

const TMUX_PROBE_TIMEOUT_MS = 2_000;
const BOUNDED_JSON_MAX_BYTES = 64 * 1024;
const CLOCK_TICKS_PER_SECOND = 100;
const PID_REUSE_DRIFT_MS = 12 * 3600 * 1000;

export const EXTERNAL_TMUX_PREFIXES = ["h2a-", "remote-", "rc-"] as const;

export function isTrackedExternalTmuxSessionName(name: string): boolean {
  return EXTERNAL_TMUX_PREFIXES.some(
    (prefix) => name.startsWith(prefix) && name.length > prefix.length,
  );
}

export type ActiveWriterSource =
  | "tmux"
  | "claude-session"
  | "proc"
  | "registry"
  | "unknown";

export type ExternalActiveWriter = Readonly<{
  source: ActiveWriterSource;
  detail: string;
  tmuxSession?: string | undefined;
  pid?: number | undefined;
}>;

export type TrackedTmuxPane = Readonly<{
  sessionName: string;
  panePid?: number | undefined;
  panePath?: string | undefined;
  paneStartCommand?: string | undefined;
}>;

export type TmuxPaneProbeResult =
  | Readonly<{ known: true; panes: readonly TrackedTmuxPane[] }>
  | Readonly<{ known: false; reason: string }>;

export type ProcProcessInfo = Readonly<{
  pid: number;
  ppid: number;
  state: string;
  startTimeTicks?: number | undefined;
  argv: readonly string[];
}>;

export type ClaudeSessionRecord = Readonly<{
  pid: number;
  sessionId: string;
  cwd?: string | undefined;
  startedAt?: number | undefined;
}>;

export type ActiveWriterProbes = Readonly<{
  /** Async probe of tmux panes (filtered to `h2a-*`, `remote-*`, `rc-*`). */
  listTmuxPanes?: (env: NodeJS.ProcessEnv) => Promise<TmuxPaneProbeResult>;
  /** Snapshot of `/proc` processes (`undefined` when `/proc` is unavailable). */
  listProcProcesses?: () => readonly ProcProcessInfo[] | undefined;
  /** Reader for `~/.claude/sessions/*.json`. */
  listClaudeSessions?: (home: string, env: NodeJS.ProcessEnv) => readonly ClaudeSessionRecord[];
  /** Fallback PID liveness check when `/proc` snapshot is unavailable. */
  pidAlive?: (pid: number) => boolean;
  /** Fallback cmdline check when `/proc` snapshot is unavailable. */
  processCmdline?: (pid: number) => string | undefined;
  /** System boot time in epoch ms (override for tests). */
  bootTimeMs?: number | undefined;
}>;

export type CollectActiveWritersOptions = Readonly<{
  home: string;
  env?: NodeJS.ProcessEnv;
  registryRead?: RegistryReadResult;
  registryPath?: string;
  nativeInventory?: Pick<NativeInventory<NativeInventoryClient>, "complete" | "sessions" | "hosts">;
  /** Optional filter to restrict returned matches to specific conversation ids. */
  convIds?: ReadonlySet<string>;
  probes?: ActiveWriterProbes;
}>;

export type ActiveWritersSnapshot = Readonly<{
  /**
   * Native session ids matched via PID ancestry (e.g. a live Claude process
   * running inside a live native host session even without a registry link).
   */
  nativeByConvId: ReadonlyMap<string, string>;
  /**
   * Active writers outside the native host keyed by exact `convId`.
   */
  externalByConvId: ReadonlyMap<string, ExternalActiveWriter>;
  tmuxKnown: boolean;
  tmuxReason?: string | undefined;
  registryKnown: boolean;
  unreadableConvIds: ReadonlySet<string>;
}>;

const SOURCE_PRIORITY: Record<ActiveWriterSource, number> = {
  tmux: 4,
  "claude-session": 3,
  proc: 2,
  registry: 1,
  unknown: 0,
};

function readBoundedUtf8(filePath: string, maxBytes = BOUNDED_JSON_MAX_BYTES): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    const bytesRead = readSync(fd, buf, 0, maxBytes + 1, 0);
    if (bytesRead > maxBytes) return undefined;
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close failure */
      }
    }
  }
}

function defaultReadBootTimeMs(): number | undefined {
  try {
    const raw = readFileSync("/proc/uptime", "utf8");
    const uptimeSec = Number.parseFloat(raw.split(/\s+/)[0] ?? "");
    if (!Number.isFinite(uptimeSec) || uptimeSec < 0) return undefined;
    return Date.now() - uptimeSec * 1000;
  } catch {
    return undefined;
  }
}

function defaultPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function defaultProcessCmdline(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
  } catch {
    return undefined;
  }
}

const SCRIPT_INTERPRETERS = new Set([
  "node",
  "nodejs",
  "bun",
  "sh",
  "bash",
  "dash",
  "zsh",
  "env",
]);

/** True when an argv vector belongs to a Claude Code CLI process (binary, node/bun, or shell shim). */
export function isClaudeProcessArgv(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  const first = argv[0]!;
  const base0 = basename(first).toLowerCase();
  if (base0 === "claude" || base0.startsWith("claude-") || /(?:^|\/)claude(?:\/|$)/i.test(first)) {
    return true;
  }
  if (SCRIPT_INTERPRETERS.has(base0) && argv.length >= 2) {
    const second = argv[1]!;
    if (!second.startsWith("-")) {
      const base1 = basename(second).toLowerCase();
      if (
        base1 === "claude" ||
        base1.startsWith("claude-") ||
        /(?:^|\/)claude(?:[-/.]|$)/i.test(second)
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Extract a resumed or pinned Claude conversation id from exact process argv tokens. */
export function extractResumedConvIdFromArgv(argv: readonly string[]): string | undefined {
  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === "--") break;
    if (tok === "--resume" || tok === "-r" || tok === "--session-id") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) return next;
    } else if (tok.startsWith("--resume=")) {
      const val = tok.slice("--resume=".length);
      if (val.length > 0 && !val.startsWith("-")) return val;
    } else if (tok.startsWith("-r=")) {
      const val = tok.slice("-r=".length);
      if (val.length > 0 && !val.startsWith("-")) return val;
    } else if (tok.startsWith("--session-id=")) {
      const val = tok.slice("--session-id=".length);
      if (val.length > 0 && !val.startsWith("-")) return val;
    }
  }
  return undefined;
}

/** Extract `--resume` / `-r` / `--session-id` conversation ids from a shell command string. */
export function extractConvIdsFromCommandString(command: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const re =
    /(?:^|[\s"'`(=;])(?:--resume|-r|--session-id)(?:=|\s+)["']?([A-Za-z0-9][A-Za-z0-9._:-]{0,127})["']?(?=$|[\s"'`);,&|])/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(command)) !== null) {
    const convId = match[1];
    if (convId && !seen.has(convId)) {
      seen.add(convId);
      found.push(convId);
    }
  }
  return found;
}

/**
 * Single non-blocking `tmux list-panes -a` probe filtered to tracked session
 * prefixes (`h2a-*`, `remote-*`, `rc-*`). Unrefs the child process so station
 * exit on `Ctrl-\` is never delayed.
 */
export function defaultListTmuxPanes(env: NodeJS.ProcessEnv = process.env): Promise<TmuxPaneProbeResult> {
  // An explicitly empty env without PATH/TMUX/TMUX_TMPDIR (isolated test doubles)
  // must not fall through glibc's _PATH_DEFPATH onto the workstation's live tmux socket.
  if (env !== process.env && !env.PATH && !env.TMUX && !env.TMUX_TMPDIR) {
    return Promise.resolve({ known: true, panes: [] });
  }
  return new Promise((resolveResult) => {
    let settled = false;
    const finish = (res: TmuxPaneProbeResult): void => {
      if (settled) return;
      settled = true;
      resolveResult(res);
    };
    try {
      const child = execFileCb(
        "tmux",
        [
          "list-panes",
          "-a",
          "-F",
          "#{session_name}\t#{pane_pid}\t#{pane_current_path}\t#{pane_start_command}",
        ],
        {
          timeout: TMUX_PROBE_TIMEOUT_MS,
          env: tmuxSocketEnv(env),
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (!error) {
            const panes: TrackedTmuxPane[] = [];
            for (const line of String(stdout ?? "").split("\n")) {
              if (!line) continue;
              const parts = line.split("\t");
              const sessionName = parts[0];
              if (!sessionName || !isTrackedExternalTmuxSessionName(sessionName)) continue;
              const rawPid = Number.parseInt(parts[1] ?? "", 10);
              const panePid = Number.isSafeInteger(rawPid) && rawPid > 0 ? rawPid : undefined;
              const panePath = parts[2] ? parts[2] : undefined;
              const startCmd = parts.slice(3).join("\t").trim();
              panes.push({
                sessionName,
                ...(panePid !== undefined ? { panePid } : {}),
                ...(panePath !== undefined ? { panePath } : {}),
                ...(startCmd.length > 0 ? { paneStartCommand: startCmd } : {}),
              });
            }
            finish({ known: true, panes });
            return;
          }
          const err = error as NodeJS.ErrnoException & { code?: string | number };
          if (err.code === "ENOENT") {
            finish({ known: true, panes: [] });
            return;
          }
          const detail = String(stderr || err.message || "").trim();
          if (
            /no server running|failed to connect to server|error connecting to .*\(No such file or directory\)|can't find/i.test(
              detail,
            )
          ) {
            finish({ known: true, panes: [] });
            return;
          }
          finish({ known: false, reason: detail || "tmux probe failed" });
        },
      );
      child.unref();
      (child.stdout as { unref?: () => void } | null)?.unref?.();
      (child.stderr as { unref?: () => void } | null)?.unref?.();
    } catch (error) {
      finish({
        known: false,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

/** Read a single Linux `/proc` process table snapshot (or `undefined` when `/proc` is absent). */
export function defaultListProcProcesses(): readonly ProcProcessInfo[] | undefined {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return undefined;
  }
  const procs: ProcProcessInfo[] = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number.parseInt(name, 10);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    try {
      const statRaw = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = statRaw.lastIndexOf(")");
      if (close < 0) continue;
      const fields = statRaw.slice(close + 1).trim().split(/\s+/);
      const state = fields[0] ?? "";
      if (state === "Z" || state === "X") continue;
      const ppid = Number.parseInt(fields[1] ?? "", 10);
      if (!Number.isSafeInteger(ppid)) continue;
      const startTimeTicks = Number.parseInt(fields[19] ?? "", 10);
      const cmdRaw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (cmdRaw.length === 0) continue;
      const argv = cmdRaw.split("\0").filter((tok) => tok.length > 0);
      if (argv.length === 0) continue;
      procs.push({
        pid,
        ppid,
        state,
        ...(Number.isFinite(startTimeTicks) ? { startTimeTicks } : {}),
        argv,
      });
    } catch {
      // Process exited or unreadable between readdir and readFile; skip.
    }
  }
  return procs;
}

/** Read `~/.claude/sessions/*.json` (respecting `CLAUDE_CONFIG_DIR`). */
export function defaultListClaudeSessions(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): readonly ClaudeSessionRecord[] {
  const claudeConfigDir = env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
  const sessionsDir = join(claudeConfigDir, "sessions");
  if (!existsSync(sessionsDir)) return [];
  let files: string[];
  try {
    files = readdirSync(sessionsDir);
  } catch {
    return [];
  }
  const records: ClaudeSessionRecord[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const raw = readBoundedUtf8(join(sessionsDir, file));
    if (raw === undefined) continue;
    try {
      const parsed = JSON.parse(raw) as {
        pid?: unknown;
        sessionId?: unknown;
        cwd?: unknown;
        startedAt?: unknown;
      };
      const pidFromName = Number.parseInt(basename(file, ".json"), 10);
      const pid =
        typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0
          ? parsed.pid
          : pidFromName;
      const sessionId =
        typeof parsed.sessionId === "string" && parsed.sessionId.trim().length > 0
          ? parsed.sessionId.trim()
          : undefined;
      if (!sessionId || !Number.isSafeInteger(pid) || pid <= 0) continue;
      const cwd = typeof parsed.cwd === "string" ? parsed.cwd : undefined;
      const startedAt =
        typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt)
          ? parsed.startedAt
          : undefined;
      records.push({
        pid,
        sessionId,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
      });
    } catch {
      // Ignore malformed session json file.
    }
  }
  return records;
}

/**
 * Collect all live writers across `tmux` (`h2a-*`, `remote-*`, `rc-*`),
 * `~/.claude/sessions/*.json`, `/proc`, and `registry.json`.
 */
export async function collectActiveWriters(
  opts: CollectActiveWritersOptions,
): Promise<ActiveWritersSnapshot> {
  const env = opts.env ?? process.env;
  const probes = opts.probes ?? {};
  const registryRead = opts.registryRead ?? loadRegistry(opts.registryPath);
  const registryKnown = registryRead.state === "ok";
  const registryEntries: readonly RegistryEntry[] = registryKnown ? registryRead.entries : [];
  const unreadableConvIds = new Set<string>();
  if (registryKnown) {
    for (const row of registryRead.unreadable) {
      if (typeof row.convId === "string" && row.convId.length > 0) {
        unreadableConvIds.add(row.convId);
      }
    }
  }

  const tmuxResult = await (probes.listTmuxPanes ?? defaultListTmuxPanes)(env);
  const procList =
    probes.listProcProcesses !== undefined
      ? probes.listProcProcesses()
      : defaultListProcProcesses();
  const claudeSessions = (probes.listClaudeSessions ?? defaultListClaudeSessions)(opts.home, env);
  const bootTimeMs =
    probes.bootTimeMs !== undefined ? probes.bootTimeMs : defaultReadBootTimeMs();

  const nativeByConvId = new Map<string, string>();
  const externalByConvId = new Map<string, ExternalActiveWriter>();

  const wantsConvId = (convId: string): boolean =>
    opts.convIds === undefined || opts.convIds.has(convId);

  const recordExternal = (convId: string, writer: ExternalActiveWriter): void => {
    if (!wantsConvId(convId)) return;
    const prev = externalByConvId.get(convId);
    if (prev && SOURCE_PRIORITY[prev.source] >= SOURCE_PRIORITY[writer.source]) {
      return;
    }
    externalByConvId.set(convId, writer);
  };

  // Build PID lookup tables from `/proc`, native inventory, and tmux panes.
  const procByPid = new Map<number, ProcProcessInfo>();
  if (procList !== undefined) {
    for (const p of procList) {
      if (p.state === "Z" || p.state === "X") continue;
      procByPid.set(p.pid, p);
    }
  }

  const nativePidToSession = new Map<number, string>();
  for (const s of opts.nativeInventory?.sessions ?? []) {
    if (s.status === "running" && typeof s.pid === "number" && Number.isSafeInteger(s.pid) && s.pid > 0) {
      nativePidToSession.set(s.pid, s.id);
    }
  }

  const trackedPanes = tmuxResult.known ? tmuxResult.panes : [];
  const liveTmuxSessions = new Set<string>();
  const tmuxPanePidToSession = new Map<number, string>();
  for (const pane of trackedPanes) {
    if (!isTrackedExternalTmuxSessionName(pane.sessionName)) continue;
    liveTmuxSessions.add(pane.sessionName);
    if (pane.panePid !== undefined && pane.panePid > 0) {
      tmuxPanePidToSession.set(pane.panePid, pane.sessionName);
    }
  }

  const findAncestorOwner = (
    pid: number,
  ):
    | { readonly kind: "native"; readonly sessionId: string }
    | { readonly kind: "tmux"; readonly sessionName: string }
    | undefined => {
    let cur: number | undefined = pid;
    const visited = new Set<number>();
    for (let depth = 0; depth < 64 && cur !== undefined && cur > 1; depth += 1) {
      if (visited.has(cur)) break;
      visited.add(cur);
      const nativeSession = nativePidToSession.get(cur);
      if (nativeSession !== undefined) {
        return { kind: "native", sessionId: nativeSession };
      }
      const tmuxSession = tmuxPanePidToSession.get(cur);
      if (tmuxSession !== undefined) {
        return { kind: "tmux", sessionName: tmuxSession };
      }
      const proc = procByPid.get(cur);
      if (!proc || proc.ppid === cur) break;
      cur = proc.ppid;
    }
    return undefined;
  };

  const isClaudePidAlive = (pid: number, startedAt?: number): boolean => {
    if (!Number.isSafeInteger(pid) || pid <= 1) return false;
    if (procList !== undefined) {
      const p = procByPid.get(pid);
      if (!p) return false;
      if (
        startedAt !== undefined &&
        bootTimeMs !== undefined &&
        p.startTimeTicks !== undefined
      ) {
        const procStartMs = bootTimeMs + (p.startTimeTicks / CLOCK_TICKS_PER_SECOND) * 1000;
        if (Math.abs(procStartMs - startedAt) > PID_REUSE_DRIFT_MS) {
          return false;
        }
      }
      if (p.argv.length > 0 && !isClaudeProcessArgv(p.argv)) {
        return false;
      }
      return true;
    }
    if (!(probes.pidAlive ?? defaultPidAlive)(pid)) return false;
    const cmd = (probes.processCmdline ?? defaultProcessCmdline)(pid);
    if (cmd !== undefined && cmd.length > 0 && !/claude/i.test(cmd)) {
      return false;
    }
    return true;
  };

  // Source 1a: tracked tmux panes (`h2a-*`, `remote-*`, `rc-*`) whose start command carries a convId.
  for (const pane of trackedPanes) {
    if (!isTrackedExternalTmuxSessionName(pane.sessionName)) continue;
    if (pane.paneStartCommand) {
      for (const convId of extractConvIdsFromCommandString(pane.paneStartCommand)) {
        recordExternal(convId, {
          source: "tmux",
          tmuxSession: pane.sessionName,
          ...(pane.panePid !== undefined ? { pid: pane.panePid } : {}),
          detail: `tmux ${pane.sessionName}`,
        });
      }
    }
  }

  // Source 1b: registry entries linked to a currently live tracked tmux session.
  for (const entry of registryEntries) {
    if (!entry.convId || !wantsConvId(entry.convId)) continue;
    const candidates: string[] = [];
    if (entry.tmuxSession && isTrackedExternalTmuxSessionName(entry.tmuxSession)) {
      candidates.push(entry.tmuxSession);
    }
    if (entry.kind === "local-tmux") {
      if (isTrackedExternalTmuxSessionName(entry.id) && !candidates.includes(entry.id)) {
        candidates.push(entry.id);
      }
      const bareSlug = entry.id.startsWith("h2a-")
        ? entry.id.slice(4)
        : entry.id.startsWith("remote-")
          ? entry.id.slice(7)
          : entry.id.startsWith("rc-")
            ? entry.id.slice(3)
            : entry.id;
      for (const name of [...managedSessionCandidates(bareSlug), `rc-${bareSlug}`]) {
        if (!candidates.includes(name)) candidates.push(name);
      }
    }
    const liveMatch = candidates.find((name) => liveTmuxSessions.has(name));
    if (liveMatch !== undefined && (entry.endedAt === undefined || entry.kind === "local-tmux")) {
      recordExternal(entry.convId, {
        source: "tmux",
        tmuxSession: liveMatch,
        detail: `tmux ${liveMatch}`,
      });
    }
  }

  // Source 2: `~/.claude/sessions/*.json` (verified live Claude PIDs).
  for (const rec of claudeSessions) {
    if (!wantsConvId(rec.sessionId)) continue;
    if (!isClaudePidAlive(rec.pid, rec.startedAt)) continue;
    const owner = findAncestorOwner(rec.pid);
    if (owner?.kind === "native") {
      nativeByConvId.set(rec.sessionId, owner.sessionId);
      continue;
    }
    if (owner?.kind === "tmux") {
      recordExternal(rec.sessionId, {
        source: "tmux",
        tmuxSession: owner.sessionName,
        pid: rec.pid,
        detail: `tmux ${owner.sessionName} (pid ${rec.pid})`,
      });
      continue;
    }
    recordExternal(rec.sessionId, {
      source: "claude-session",
      pid: rec.pid,
      detail: `claude pid ${rec.pid}`,
    });
  }

  // Source 3: `/proc` (`claude --resume <convId>` / `-r <convId>` / `--session-id <convId>`).
  if (procList !== undefined) {
    for (const proc of procList) {
      if (proc.pid === process.pid) continue;
      if (proc.state === "Z" || proc.state === "X") continue;
      if (!isClaudeProcessArgv(proc.argv)) continue;
      const convId = extractResumedConvIdFromArgv(proc.argv);
      if (!convId || !wantsConvId(convId)) continue;
      const owner = findAncestorOwner(proc.pid);
      if (owner?.kind === "native") {
        nativeByConvId.set(convId, owner.sessionId);
        continue;
      }
      if (owner?.kind === "tmux") {
        recordExternal(convId, {
          source: "tmux",
          tmuxSession: owner.sessionName,
          pid: proc.pid,
          detail: `tmux ${owner.sessionName} (pid ${proc.pid})`,
        });
        continue;
      }
      recordExternal(convId, {
        source: "proc",
        pid: proc.pid,
        detail: `claude --resume (pid ${proc.pid})`,
      });
    }
  }

  // Source 4: `registry.json` (live `local` with PID, fail-closed on unreadable row / unknown tmux / unknown native).
  for (const convId of unreadableConvIds) {
    recordExternal(convId, {
      source: "unknown",
      detail: "entrée de registre illisible",
    });
  }

  for (const entry of registryEntries) {
    if (!entry.convId || !wantsConvId(entry.convId)) continue;
    if (entry.endedAt !== undefined) continue;

    if (entry.kind === "local" && entry.pid !== undefined) {
      if (bootTimeMs !== undefined && bootTimeMs > 0) {
        const lastSeen = Date.parse(entry.lastSeenAt);
        if (Number.isFinite(lastSeen) && lastSeen < bootTimeMs) continue;
      }
      let alive = false;
      if (procList !== undefined) {
        const proc = procByPid.get(entry.pid);
        if (proc) {
          const cmd = proc.argv.join(" ");
          alive = cmd.length === 0 || cmd.toLowerCase().includes(entry.tool.toLowerCase());
        }
      } else if ((probes.pidAlive ?? defaultPidAlive)(entry.pid)) {
        const cmd = (probes.processCmdline ?? defaultProcessCmdline)(entry.pid);
        alive = cmd === undefined || cmd.length === 0 || cmd.toLowerCase().includes(entry.tool.toLowerCase());
      }
      if (!alive) continue;
      const owner = findAncestorOwner(entry.pid);
      if (owner?.kind === "native") {
        nativeByConvId.set(entry.convId, owner.sessionId);
        continue;
      }
      if (owner?.kind === "tmux") {
        recordExternal(entry.convId, {
          source: "tmux",
          tmuxSession: owner.sessionName,
          pid: entry.pid,
          detail: `tmux ${owner.sessionName} (pid ${entry.pid})`,
        });
        continue;
      }
      recordExternal(entry.convId, {
        source: "registry",
        pid: entry.pid,
        detail: `${entry.tool} pid ${entry.pid}`,
      });
      continue;
    }

    if (entry.kind === "local-tmux" && !tmuxResult.known) {
      recordExternal(entry.convId, {
        source: "unknown",
        detail: `tmux indisponible (${tmuxResult.reason})`,
      });
      continue;
    }

    if (entry.kind === "local-native" && opts.nativeInventory !== undefined) {
      const managedName =
        entry.tmuxSession ??
        (entry.id.startsWith("h2a-") ? entry.id : localSessionName(entry.id));
      const owner = resolveNativeOwner(managedName, opts.nativeInventory);
      if (owner.state === "ambiguous-owner") {
        recordExternal(entry.convId, {
          source: "unknown",
          detail: `hôte natif ambigu (${managedName})`,
        });
      } else if (owner.state === "unknown") {
        recordExternal(entry.convId, {
          source: "unknown",
          detail: `inventaire natif incomplet (${managedName})`,
        });
      }
    }
  }

  return {
    nativeByConvId,
    externalByConvId,
    tmuxKnown: tmuxResult.known,
    ...(tmuxResult.known ? {} : { tmuxReason: tmuxResult.reason }),
    registryKnown,
    unreadableConvIds,
  };
}
