import { readdirSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { defaultListProcProcesses, type ProcProcessInfo } from "./native-terminal/active-writers.js";
import { readBootId, readProcessStartTime } from "./proc-identity.js";
import { persistReconciledConvIds, type RegistryEntry } from "./registry.js";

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

/** Extract an explicit conversation id from CLI argv tokens (ignores --last/-c/latest). */
export function extractCliResumeId(tool: string, argv: readonly string[]): string | undefined {
  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === "--") break;
    const eq = tok.indexOf("=");
    const flag = eq >= 0 ? tok.slice(0, eq) : tok;
    const isMatch = flag === "--resume" || flag === "--session-id" || flag === "--session"
      || ((tool === "codex" || tool === "muse") && flag === "resume")
      || ((tool === "claude" || tool === "agy") && flag === "-r")
      || (tool === "agy" && flag === "--conversation");
    if (!isMatch) continue;
    const val = eq >= 0 ? tok.slice(eq + 1) : argv[i + 1];
    if (val && SAFE_ID_RE.test(val) && !val.startsWith("-") && val !== "last" && val !== "latest") return val;
  }
  return undefined;
}

export type PaneConvResolution =
  | { readonly state: "found"; readonly convId: string; readonly source: "fd" | "argv"; readonly pid: number }
  | { readonly state: "ambiguous"; readonly candidates: readonly string[] }
  | { readonly state: "unknown"; readonly reason: string };

export type ResolvePaneConvOpts = Readonly<{
  tool: string; rootPids: Iterable<number>; cwd?: string | undefined;
  expectedPid?: number | undefined; expectedStartTime?: number | undefined; expectedBootId?: string | undefined;
  home?: string | undefined; env?: NodeJS.ProcessEnv | undefined; procs?: readonly ProcProcessInfo[] | undefined;
  readFdLinks?: (pid: number) => readonly string[]; readCwd?: (pid: number) => string | undefined;
  readStartTime?: (pid: number) => number | undefined; currentBootId?: string | undefined;
}>;

const defaultReadFdLinks = (pid: number): string[] => {
  try { return readdirSync(`/proc/${pid}/fd`).filter((n) => /^\d+$/.test(n)).flatMap((n) => { try { return [readlinkSync(`/proc/${pid}/fd/${n}`)]; } catch { return []; } }); } catch { return []; }
};
const defaultReadCwd = (pid: number): string | undefined => { try { return readlinkSync(`/proc/${pid}/cwd`); } catch { return undefined; } };

/** Resolve the unique conversation id bound to one pane's PID tree (never "latest in dir"). */
export function resolvePaneConvId(opts: ResolvePaneConvOpts): PaneConvResolution {
  if (!isNonClaudePaneTool(opts.tool)) return { state: "unknown", reason: `unsupported tool "${opts.tool}"` };
  if (opts.expectedBootId !== undefined && (opts.currentBootId ?? readBootId()) !== undefined && opts.expectedBootId !== (opts.currentBootId ?? readBootId()))
    return { state: "unknown", reason: "boot id mismatch" };
  if (opts.expectedPid !== undefined && opts.expectedStartTime !== undefined && (opts.readStartTime ?? readProcessStartTime)(opts.expectedPid) !== opts.expectedStartTime)
    return { state: "unknown", reason: "pid start time mismatch" };
  const procs = opts.procs ?? defaultListProcProcesses();
  if (!procs) return { state: "unknown", reason: "process table unavailable" };
  const byPid = new Map<number, ProcProcessInfo>(), children = new Map<number, number[]>();
  for (const p of procs) if (p.state !== "Z" && p.state !== "X") { byPid.set(p.pid, p); (children.get(p.ppid) ?? (children.set(p.ppid, []), children.get(p.ppid)!)).push(p.pid); }
  const tree = new Set<number>(), queue = [...opts.rootPids].filter((p) => Number.isSafeInteger(p) && p > 1);
  while (queue.length > 0) { const cur = queue.shift()!; if (!tree.has(cur)) { tree.add(cur); for (const kid of children.get(cur) ?? []) if (!tree.has(kid)) queue.push(kid); } }
  if (tree.size === 0) return { state: "unknown", reason: "pane has no valid root pids" };
  const roots = sessionStoreRoots(opts.tool, opts.home, opts.env);
  const readFds = opts.readFdLinks ?? defaultReadFdLinks, readCwd = opts.readCwd ?? defaultReadCwd;
  const expectedCwd = opts.cwd ? resolve(opts.cwd) : undefined;
  const fdHits = new Map<string, number>(), argvHits = new Map<string, number>();
  for (const pid of tree) {
    const proc = byPid.get(pid);
    if (!proc) continue;
    const actualCwd = expectedCwd !== undefined ? readCwd(pid) : undefined;
    if (expectedCwd !== undefined && (!actualCwd || resolve(actualCwd) !== expectedCwd)) continue;
    for (const link of readFds(pid)) { const id = convIdFromStorePath(opts.tool, link, roots); if (id && !fdHits.has(id)) fdHits.set(id, pid); }
    const argId = extractCliResumeId(opts.tool, proc.argv);
    if (argId && !argvHits.has(argId)) argvHits.set(argId, pid);
  }
  const chosen = fdHits.size > 0 ? { source: "fd" as const, hits: fdHits } : { source: "argv" as const, hits: argvHits };
  if (chosen.hits.size === 1) { const only = chosen.hits.entries().next().value; if (only) return { state: "found", convId: only[0], source: chosen.source, pid: only[1] }; }
  if (chosen.hits.size > 1) return { state: "ambiguous", candidates: [...chosen.hits.keys()].sort() };
  return { state: "unknown", reason: "no unique conversation id bound to pane pid" };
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
