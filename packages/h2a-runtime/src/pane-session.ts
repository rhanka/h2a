import { constants, readdirSync, readFileSync, readlinkSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { defaultListProcProcesses, type ProcProcessInfo } from "./native-terminal/active-writers.js";
import { withTranscriptFile } from "./native-terminal/transcript-store.js";
import { readBootId, readBootTimeMs, readProcessStartTime } from "./proc-identity.js";
import {
  isEntryStoppedByOwner, isManagedLocalKind, loadRegistry, persistReconciledConvIds,
  resolveRegistryPath, tryWithRegistryLock, type RegistryEntry,
} from "./registry.js";

export type NonClaudePaneTool = "codex" | "muse" | "agy" | "vibe";
export const NON_CLAUDE_PANE_TOOLS: ReadonlySet<string> = new Set(["codex", "muse", "agy", "vibe"]);
const UUID = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
const UUID_RE = new RegExp(`^${UUID}$`, "i");
const CODEX_RE = new RegExp(`^rollout-.*-${UUID}\\.jsonl$`, "i");
const AGY_RE = new RegExp(`^${UUID}\\.(?:db(?:-wal|-shm)?|lock)$`, "i");
const VIBE_ACTIVE_RE = new RegExp(`^${UUID}\\.lock(?:\\.json)?$`, "i");
const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

export function isNonClaudePaneTool(tool: string | undefined): tool is NonClaudePaneTool {
  return typeof tool === "string" && NON_CLAUDE_PANE_TOOLS.has(tool);
}

export function sessionStoreRoots(tool: NonClaudePaneTool, home = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  if (tool === "codex") {
    const r = env.CODEX_HOME?.trim() || join(home, ".codex");
    return [join(r, "sessions"), join(r, "archived_sessions")];
  }
  if (tool === "muse") return [join(env.XDG_DATA_HOME?.trim() || join(home, ".local", "share"), "muse", "sessions")];
  if (tool === "agy") return [join(home, ".gemini", "antigravity-cli", "conversations"), join(home, ".gemini", "antigravity-cli", "presence")];
  const r = env.VIBE_HOME?.trim() || join(home, ".vibe");
  return [join(r, "logs", "session", "active"), join(r, "logs", "session", "unified")];
}

/** Extract a conversation UUID from a CLI session-store path (no file content reads). */
export function convIdFromStorePath(tool: NonClaudePaneTool, targetPath: string, roots: readonly string[]): string | undefined {
  if (!targetPath || targetPath.endsWith(" (deleted)")) return undefined;
  const target = resolve(targetPath);
  for (const rawRoot of roots) {
    const root = resolve(rawRoot);
    if (!target.startsWith(root + sep)) continue;
    const rel = target.slice(root.length + 1);
    if (tool === "codex") return CODEX_RE.exec(basename(target))?.[1];
    if (tool === "muse") {
      const p = rel.split(sep);
      return p.length === 5 && p[4] === "session.jsonl" && UUID_RE.test(p[3]!) ? p[3] : undefined;
    }
    if (tool === "agy") return AGY_RE.exec(basename(target))?.[1];
    const base = basename(root);
    if (base === "active") return VIBE_ACTIVE_RE.exec(basename(target))?.[1];
    if (base === "unified") {
      const first = rel.split(sep)[0];
      return first && UUID_RE.test(first) ? first : undefined;
    }
  }
  return undefined;
}

const SCRIPT_INTERPRETERS = new Set(["node", "nodejs", "bun", "sh", "bash", "dash", "zsh", "env"]);
const TOOL_BINARIES: Readonly<Record<NonClaudePaneTool, readonly string[]>> = {
  codex: ["codex"], muse: ["muse"], agy: ["agy", "antigravity"], vibe: ["vibe", "mistral-vibe"],
};

function namesCliBinary(names: readonly string[], path: string): boolean {
  const base = basename(path).toLowerCase();
  return names.some((n) => base === n || base.startsWith(`${n}-`) || new RegExp(`(?:^|/)${n}(?:/|$)`).test(path.toLowerCase()));
}

/** Index of the first CLI argument (after the binary, or after an interpreter + script path). */
function cliArgsStart(tool: NonClaudePaneTool, argv: readonly string[]): number | undefined {
  if (argv.length === 0) return undefined;
  const names = TOOL_BINARIES[tool];
  if (namesCliBinary(names, argv[0]!)) return 1;
  // Interpreter / shell shim (same shape as isClaudeProcessArgv): `node <tool-script> ...`.
  if (SCRIPT_INTERPRETERS.has(basename(argv[0]!).toLowerCase()) && argv.length >= 2 && !argv[1]!.startsWith("-") && namesCliBinary(names, argv[1]!)) return 2;
  return undefined;
}

/** True only when an argv vector belongs to THAT tool's own CLI process (B1 binary gate). */
export function isToolProcessArgv(tool: string, argv: readonly string[]): boolean {
  return isNonClaudePaneTool(tool) && cliArgsStart(tool, argv) !== undefined;
}

/**
 * Extract an explicit conversation id from the pane CLI's OWN argv only:
 * the argv[0] (or interpreter script) must name that tool's binary, and only
 * the per-tool verified resume spellings count (`codex|muse resume <id>`
 * in subcommand position, `agy --resume|--conversation <id>`, `vibe --resume <id>`).
 * Generic tokens (`--session`, `--session-id`, `-r`, `exec resume`) and any
 * other process's argv never bind. Ignores --last/-c/latest.
 */
export function extractCliResumeId(tool: string, argv: readonly string[]): string | undefined {
  if (!isNonClaudePaneTool(tool)) return undefined;
  const start = cliArgsStart(tool, argv);
  if (start === undefined) return undefined;
  const ok = (val: string | undefined): string | undefined =>
    val && SAFE_ID_RE.test(val) && !val.startsWith("-") && val !== "last" && val !== "latest" ? val : undefined;
  if (tool === "muse") {
    const id = argv[start + 1];
    return argv[start] === "resume" && id && UUID_RE.test(id) ? id.toLowerCase() : undefined;
  }
  if (tool === "codex") return argv[start] === "resume" ? ok(argv[start + 1]) : undefined;
  const flags = tool === "agy" ? ["--resume", "--conversation"] : ["--resume"];
  for (let i = start; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === "--") break;
    const eq = tok.indexOf("=");
    if (!flags.includes(eq >= 0 ? tok.slice(0, eq) : tok)) continue;
    const hit = ok(eq >= 0 ? tok.slice(eq + 1) : argv[i + 1]);
    if (hit) return hit;
  }
  return undefined;
}

export type PaneConvResolution =
  | { readonly state: "found"; readonly convId: string; readonly source: "fd" | "argv" | "store"; readonly pid: number }
  | { readonly state: "ambiguous"; readonly candidates: readonly string[] }
  | { readonly state: "unknown"; readonly reason: string };

/** A session-store file seen by NAME + stat only (never opened or read). */
export type PaneStoreFile = Readonly<{ path: string; mtimeMs: number }>;

export type ResolvePaneConvOpts = Readonly<{
  tool: string; rootPids: Iterable<number>; cwd?: string | undefined;
  expectedPid?: number | undefined; expectedStartTime?: number | undefined; expectedBootId?: string | undefined;
  home?: string | undefined; env?: NodeJS.ProcessEnv | undefined; procs?: readonly ProcProcessInfo[] | undefined;
  readFdLinks?: (pid: number) => readonly string[]; readCwd?: (pid: number) => string | undefined;
  readStartTime?: (pid: number) => number | undefined; currentBootId?: string | undefined;
  listStoreFiles?: (roots: readonly string[]) => readonly PaneStoreFile[]; bootTimeMs?: number | undefined;
  readBirthTime?: (path: string) => number | undefined;
  readMuseIndex?: typeof readMuseIndex;
}>;

const defaultReadFdLinks = (pid: number, writableOnly = false): string[] => {
  const proc = `/proc/${pid}`;
  try {
    return readdirSync(`${proc}/fd`).filter((n) => /^\d+$/.test(n)).flatMap((n) => {
      try {
        if (writableOnly) {
          const flags = /^flags:\s+([0-7]+)$/m.exec(readFileSync(`${proc}/fdinfo/${n}`, "utf8"))?.[1];
          if (!flags || !(Number.parseInt(flags, 8) & (constants.O_WRONLY | constants.O_RDWR))) return [];
        }
        return [readlinkSync(`${proc}/fd/${n}`)];
      } catch { return []; }
    });
  } catch { return []; }
};
const defaultReadCwd = (pid: number): string | undefined => { try { return readlinkSync(`/proc/${pid}/cwd`); } catch { return undefined; } };

const CLOCK_TICKS_PER_SECOND = 100, MAX_STORE_ENTRIES = 10000, MAX_STORE_DEPTH = 5;
const CLOCK_TICK_MS = 1000 / CLOCK_TICKS_PER_SECOND;

function readMuseIndex(
  path: string, cwd: string, createdAfterUs: number, heldPaths: readonly string[],
): readonly { convId: string; path: string }[] {
  const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
  if (!sqlite) return [];
  const roots = [dirname(path)];
  return withTranscriptFile(path, roots, (fd, _stat, openedPath) => {
    const header = Buffer.alloc(20);
    if (readSync(fd, header, 0, header.length, 0) !== header.length ||
        header.toString("ascii", 0, 16) !== "SQLite format 3\0") return [];
    // Let the writer initialize WAL. An index without its sidecars is not
    // worth a query that might create them or read an old checkpoint.
    if (header[18] === 2 &&
        (!withTranscriptFile(openedPath + "-wal", roots, () => true) ||
         !withTranscriptFile(openedPath + "-shm", roots, () => true))) return [];
    const db = new sqlite.DatabaseSync(openedPath, { readOnly: true });
    try {
      db.exec("PRAGMA trusted_schema=OFF");
      // The unique log-path index bounds each read. SQLite's default busy
      // timeout is zero, so a locked index can be retried on the next refresh.
      const lookup = db.prepare(`
        SELECT session_id AS convId, session_log_path AS path FROM sessions
        WHERE session_log_path = ? AND workspace_root = ? AND created_at_us > ?
      `);
      return heldPaths.flatMap((held) => {
        const row = lookup.get(held, cwd, createdAfterUs);
        return typeof row?.convId === "string" && typeof row.path === "string"
          ? [{ convId: row.convId, path: row.path }] : [];
      });
    } finally {
      db.close();
    }
  }) ?? [];
}

function resolveMusePane(
  opts: ResolvePaneConvOpts, tree: ReadonlySet<number>, procs: ReadonlyMap<number, ProcProcessInfo>,
): PaneConvResolution {
  const unknown = { state: "unknown", reason: "no provable Muse conversation for this pane" } as const;
  if (!opts.cwd) return unknown;
  const cwd = resolve(opts.cwd);
  const readFds = opts.readFdLinks ?? ((pid: number) => defaultReadFdLinks(pid, true));
  const readCwd = opts.readCwd ?? defaultReadCwd;
  const readStart = opts.readStartTime ?? readProcessStartTime;
  const museProcs = [...procs.values()].filter((proc) => isToolProcessArgv("muse", proc.argv));
  const paneProcs = museProcs.filter((proc) => tree.has(proc.pid) && readCwd(proc.pid) === cwd);
  const proc = paneProcs[0];
  if (paneProcs.length !== 1 || proc?.startTimeTicks === undefined ||
      readStart(proc.pid) !== proc.startTimeTicks) return unknown;

  const roots = sessionStoreRoots("muse", opts.home, opts.env);
  const dataDir = dirname(resolve(roots[0]!));
  const held = new Set(readFds(proc.pid).filter((path) =>
    isAbsolute(path) && resolve(path) === path && path.startsWith(dataDir + sep) && !path.endsWith(" (deleted)")));
  const resumeId = extractCliResumeId("muse", proc.argv);
  const boot = opts.bootTimeMs ?? readBootTimeMs();
  // /proc uptime and process start ticks are quantized. Round the lower
  // bound forward so a file from just before the launch cannot qualify.
  const started = boot === undefined ? undefined : boot + (proc.startTimeTicks + 1) * CLOCK_TICK_MS;
  const readBirthTime = opts.readBirthTime ?? ((path: string) => {
    try { return statSync(path).birthtimeMs; } catch { return undefined; }
  });
  const hits = new Map<string, { path: string; source: "fd" | "store" }>();
  const unrecognized: string[] = [];
  for (const path of held) {
    const id = convIdFromStorePath("muse", path, roots)?.toLowerCase();
    if (id === undefined) {
      // Skip the shared index itself. Holding it gives no session identity.
      if (!basename(path).startsWith("session-index.db")) unrecognized.push(path);
      continue;
    }
    const created = readBirthTime(dirname(path));
    if (id === resumeId || (started !== undefined && created !== undefined && created > started)) {
      hits.set(id, { path, source: "fd" });
    } else {
      unrecognized.push(path);
    }
  }
  if (unrecognized.length > 64) return unknown;
  if (started !== undefined && unrecognized.length > 0) {
    try {
      for (const row of (opts.readMuseIndex ?? readMuseIndex)(
        join(dataDir, "session-index.db"), cwd, Math.ceil(started * 1000), unrecognized,
      )) {
        const id = row.convId.toLowerCase();
        const pathId = convIdFromStorePath("muse", row.path, roots)?.toLowerCase();
        if (UUID_RE.test(id) && unrecognized.includes(row.path) &&
            (pathId === undefined || pathId === id) && !hits.has(id)) {
          hits.set(id, { path: row.path, source: "store" });
        }
      }
    } catch { /* An unavailable index provides no identity evidence. */ }
  }
  if (hits.size > 1) return { state: "ambiguous", candidates: [...hits.keys()].sort() };
  const hit = hits.entries().next().value;
  const id = hit?.[0] ?? resumeId;
  if (id === undefined) return unknown;
  // A competing Muse process holding the same conversation or explicitly
  // resuming it makes this observation unsuitable for a registry binding.
  for (const other of museProcs) {
    if (other.pid === proc.pid) continue;
    if (extractCliResumeId("muse", other.argv) === id || readFds(other.pid).some((path) =>
      path === hit?.[1].path || convIdFromStorePath("muse", path, roots)?.toLowerCase() === id)) return unknown;
  }
  if (readStart(proc.pid) !== proc.startTimeTicks || readCwd(proc.pid) !== cwd ||
      (hit !== undefined && !readFds(proc.pid).includes(hit[1].path))) return unknown;
  return { state: "found", convId: id, source: hit?.[1].source ?? "argv", pid: proc.pid };
}
/** Bounded name+mtime walk of the store roots for the no-held-fd fallback (contents never read). */
function defaultListStoreFiles(roots: readonly string[]): { files: PaneStoreFile[]; complete: boolean } {
  const files: PaneStoreFile[] = [];
  let seen = 0;
  const stack = roots.map((dir) => ({ dir, depth: 0 }));
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if ((seen += 1) > MAX_STORE_ENTRIES) return { files, complete: false };
      const full = join(dir, ent.name);
      if (ent.isDirectory()) { if (depth < MAX_STORE_DEPTH) stack.push({ dir: full, depth: depth + 1 }); }
      else if (ent.isFile()) { try { files.push({ path: full, mtimeMs: statSync(full).mtimeMs }); } catch { /* unreadable name only */ } }
    }
  }
  return { files, complete: true };
}

/**
 * Resolve the unique conversation id bound to one pane's PID tree (never
 * "latest in dir"). Order: held-open fd, then identity-verified argv
 * (that pid + its live start time + that tool's binary), then — for a CLI
 * that does not hold its session file open — the single store file whose
 * mtime follows the one identity-verified CLI pid's start, matched by cwd
 * and pid only when unambiguous; otherwise unknown (refuse at resume).
 */
export function resolvePaneConvId(opts: ResolvePaneConvOpts): PaneConvResolution {
  if (!isNonClaudePaneTool(opts.tool)) return { state: "unknown", reason: `unsupported tool "${opts.tool}"` };
  const readStart = opts.readStartTime ?? readProcessStartTime;
  const currentBoot = opts.currentBootId ?? readBootId();
  if (opts.expectedBootId !== undefined && currentBoot !== undefined && opts.expectedBootId !== currentBoot)
    return { state: "unknown", reason: "boot id mismatch" };
  if (opts.expectedPid !== undefined && opts.expectedStartTime !== undefined && readStart(opts.expectedPid) !== opts.expectedStartTime)
    return { state: "unknown", reason: "pid start time mismatch" };
  const procs = opts.procs ?? defaultListProcProcesses();
  if (!procs) return { state: "unknown", reason: "process table unavailable" };
  const byPid = new Map<number, ProcProcessInfo>(), children = new Map<number, number[]>();
  for (const p of procs) if (p.state !== "Z" && p.state !== "X") { byPid.set(p.pid, p); (children.get(p.ppid) ?? (children.set(p.ppid, []), children.get(p.ppid)!)).push(p.pid); }
  const tree = new Set<number>(), queue = [...opts.rootPids].filter((p) => Number.isSafeInteger(p) && p > 1);
  while (queue.length > 0) { const cur = queue.shift()!; if (!tree.has(cur)) { tree.add(cur); for (const kid of children.get(cur) ?? []) if (!tree.has(kid)) queue.push(kid); } }
  if (tree.size === 0) return { state: "unknown", reason: "pane has no valid root pids" };
  if (opts.tool === "muse") return resolveMusePane(opts, tree, byPid);
  const roots = sessionStoreRoots(opts.tool, opts.home, opts.env);
  const readFds = opts.readFdLinks ?? defaultReadFdLinks, readCwd = opts.readCwd ?? defaultReadCwd;
  const expectedCwd = opts.cwd ? resolve(opts.cwd) : undefined;
  // Per-candidate pid identity for the fallbacks: snapshot start ticks must
  // exist and must not contradict a live re-read (a mismatch proves reuse).
  const startMatches = (pid: number, proc: ProcProcessInfo): boolean => {
    if (proc.startTimeTicks === undefined) return false;
    const live = readStart(pid);
    return live === undefined || live === proc.startTimeTicks;
  };
  const fdHits = new Map<string, number>(), argvHits = new Map<string, number>(), cliPids: number[] = [];
  for (const pid of tree) {
    const proc = byPid.get(pid);
    if (!proc) continue;
    const actualCwd = expectedCwd !== undefined ? readCwd(pid) : undefined;
    if (expectedCwd !== undefined && (!actualCwd || resolve(actualCwd) !== expectedCwd)) continue;
    for (const link of readFds(pid)) { const id = convIdFromStorePath(opts.tool, link, roots); if (id && !fdHits.has(id)) fdHits.set(id, pid); }
    if (isToolProcessArgv(opts.tool, proc.argv) && startMatches(pid, proc)) {
      cliPids.push(pid);
      const argId = extractCliResumeId(opts.tool, proc.argv);
      if (argId && !argvHits.has(argId)) argvHits.set(argId, pid);
    }
  }
  const one = (hits: Map<string, number>, source: "fd" | "argv"): PaneConvResolution | undefined => {
    if (hits.size === 1) { const only = hits.entries().next().value; if (only) return { state: "found", convId: only[0], source, pid: only[1] }; }
    if (hits.size > 1) return { state: "ambiguous", candidates: [...hits.keys()].sort() };
    return undefined;
  };
  return one(fdHits, "fd") ?? one(argvHits, "argv") ?? storeFallback() ?? { state: "unknown", reason: "no unique conversation id bound to pane pid" };

  function storeFallback(): PaneConvResolution | undefined {
    if (expectedCwd === undefined || cliPids.length !== 1) return undefined;
    const pid = cliPids[0]!, boot = opts.bootTimeMs ?? readBootTimeMs(), ticks = byPid.get(pid)?.startTimeTicks;
    if (boot === undefined || ticks === undefined) return undefined;
    const startMs = boot + (ticks / CLOCK_TICKS_PER_SECOND) * 1000;
    const { files, complete } = opts.listStoreFiles ? { files: opts.listStoreFiles(roots), complete: true } : defaultListStoreFiles(roots);
    if (!complete) return undefined;
    const ids = new Set<string>();
    for (const f of files) if (f.mtimeMs >= startMs) { const id = convIdFromStorePath(opts.tool as NonClaudePaneTool, f.path, roots); if (id) ids.add(id); }
    return ids.size === 1 ? { state: "found", convId: [...ids][0]!, source: "store", pid } : undefined;
  }
}

/** Recheck unresolved launches on each live panel refresh, after launch returns. */
export function refreshPendingMuseConvIds(
  opts: Pick<ResolvePaneConvOpts, "home" | "env" | "procs" | "readFdLinks" | "readCwd" |
    "readStartTime" | "currentBootId" | "bootTimeMs" | "readBirthTime" | "readMuseIndex"> &
    { registryPath?: string | undefined },
): void {
  const path = opts.registryPath ?? resolveRegistryPath();
  const registry = loadRegistry(path);
  if (registry.state !== "ok") return;
  const boot = opts.currentBootId ?? readBootId();
  if (boot === undefined) return;
  const pending = registry.entries.filter((entry) =>
    entry.tool === "muse" && entry.source === "run" && isManagedLocalKind(entry.kind) &&
    entry.sessionClass === "human" && entry.endedAt === undefined && entry.convId === undefined &&
    entry.pid !== undefined && entry.pidStartTime !== undefined && entry.pidBootId === boot &&
    !isEntryStoppedByOwner(entry, { currentBootId: boot }));
  if (pending.length === 0) return;
  const procs = opts.procs ?? defaultListProcProcesses();
  if (!procs) return;
  const bindings = pending.flatMap((entry) => {
    const result = resolvePaneConvId({
      ...opts, tool: "muse", cwd: entry.cwd, rootPids: [entry.pid!], expectedPid: entry.pid,
      expectedStartTime: entry.pidStartTime, expectedBootId: boot, currentBootId: boot, procs,
    });
    return result.state === "found" ? [{ entry, result }] : [];
  });
  if (bindings.length === 0) return;
  try {
    tryWithRegistryLock(path, (entries) => {
      let changed = false;
      for (const { entry, result } of bindings) {
        if (bindings.some((other) => other.entry !== entry &&
            (other.result.pid === result.pid || other.result.convId === result.convId))) continue;
        const row = entries.find((item) => item.id === entry.id);
        if (!row || row.tool !== entry.tool || row.kind !== entry.kind || row.source !== entry.source ||
            row.sessionClass !== entry.sessionClass || row.cwd !== entry.cwd || row.pid !== entry.pid ||
            row.pidStartTime !== entry.pidStartTime || row.pidBootId !== boot ||
            row.endedAt !== undefined || row.convId !== undefined ||
            isEntryStoppedByOwner(row, { currentBootId: boot }) ||
            (opts.readStartTime ?? readProcessStartTime)(row.pid!) !== row.pidStartTime ||
            entries.some((item) => item !== row && item.endedAt === undefined &&
              (item.convId?.toLowerCase() === result.convId ||
               (item.pid === row.pid && item.pidStartTime === row.pidStartTime && item.pidBootId === boot)))) continue;
        row.convId = result.convId;
        changed = true;
      }
      return { result: undefined, entries, save: changed };
    });
  } catch { /* The next panel refresh can retry. */ }
}

/** Refresh a registry row's convId from its live pane PID tree (no-op on unknown/ambiguous). */
export function refreshPaneConvId(
  entry: Pick<RegistryEntry, "id" | "tool" | "cwd" | "convId" | "pid" | "pidStartTime" | "pidBootId">,
  rootPids: Iterable<number>,
  opts: Omit<ResolvePaneConvOpts, "tool" | "rootPids" | "cwd" | "expectedPid" | "expectedStartTime" | "expectedBootId"> & { readonly registryPath?: string } = {},
): PaneConvResolution {
  const res = resolvePaneConvId({
    ...opts, tool: entry.tool, rootPids, cwd: entry.cwd,
    ...(entry.pid !== undefined ? { expectedPid: entry.pid } : {}),
    ...(entry.pidStartTime !== undefined ? { expectedStartTime: entry.pidStartTime } : {}),
    ...(entry.pidBootId !== undefined ? { expectedBootId: entry.pidBootId } : {}),
  });
  if (res.state === "found" && res.convId !== entry.convId) {
    try { persistReconciledConvIds(new Map([[entry.id, res.convId]]), opts.registryPath); } catch { /* best-effort */ }
  }
  return res;
}
