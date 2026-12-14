/**
 * Durable, path/machine-independent workspace id derived from git history.
 *
 * DESIGN:
 *  - The pure function `computeDurableWorkspaceId` is I/O-free and unit-testable
 *    with no filesystem dependency.
 *  - The I/O function `durableWorkspaceId` runs git commands (execFileSync) and
 *    returns undefined on any error (git absent / not a repo / command failure).
 *  - The core package (@sentropic/h2a) stays pure — no git/fs is added there.
 *
 * DERIVATION (pinned with track):
 *   workspaceId = "ws:" + sha256hex( rootCommitSHA + "\n" + worktreeRelPath )
 *
 *   rootCommitSHA : all root commits from `git rev-list --max-parents=0 HEAD`,
 *                   sorted ascending, joined with ",". Invariant across
 *                   clones / paths / machines.
 *
 *   worktreeRelPath: "" for the main worktree; the worktree NAME (basename of
 *                   the .git/worktrees/<name> dir) for a linked worktree.
 *                   Contains no absolute path.
 */

import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { deriveWorkspaceId } from "../../identity.js";
export { resolveLocalRepoBinding, type LocalRepoBinding } from "../onboarding-core.js";

function readMachineId(): string {
  for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const id = readFileSync(path, "utf8").trim();
      if (id) return id;
    } catch { /* try the next source */ }
  }
  return hostname() || "unknown-machine";
}

/** Reconstruct the rc.11 id from a canonical local workspace path. */
export function legacyPathWorkspaceId(path: string): string {
  return deriveWorkspaceId({ machineId: readMachineId(), path });
}

/** Resolve the workspace identity used by local presence and path-based governance. */
export function resolveLocalWorkspace(path: string, workspaceHint?: string): { id: string; path: string } {
  try { path = realpathSync(path); } catch { /* retain the supplied path */ }
  const id = durableWorkspaceId(path) ?? workspaceHint ?? legacyPathWorkspaceId(path);
  return { id, path };
}

export async function resolveLocalWorkspaceAsync(path: string, workspaceHint?: string, options?: { timeoutMs?: number }): Promise<{ id: string; path: string }> {
  try { path = realpathSync(path); } catch { /* retain the supplied path */ }
  return { id: (await durableWorkspaceIdAsync(path, options)) ?? workspaceHint ?? legacyPathWorkspaceId(path), path };
}

// ---------------------------------------------------------------------------
// Pure (unit-testable, no I/O)
// ---------------------------------------------------------------------------

/**
 * Compute the durable workspace id from pre-fetched git values.
 *
 * @param rootCommitSHA All root commit SHAs, sorted ascending, joined with ","
 *                      (single root is the single SHA).
 * @param worktreeRelPath "" for the main worktree; the worktree name for a
 *                        linked worktree.
 * @returns "ws:" + sha256hex(rootCommitSHA + "\n" + worktreeRelPath)
 */
export function computeDurableWorkspaceId(
  rootCommitSHA: string,
  worktreeRelPath: string
): string {
  const payload = rootCommitSHA + "\n" + worktreeRelPath;
  const hash = createHash("sha256").update(payload, "utf8").digest("hex");
  return "ws:" + hash;
}

// ---------------------------------------------------------------------------
// I/O (git commands, never throws)
// ---------------------------------------------------------------------------

const DURABLE_GIT_TIMEOUT_MS = 5000, DURABLE_WORKSPACE_CACHE_MAX = 128;
const durableWorkspaceCache = new Map<string, { id: string; stamp: string; expiresAt: number }>();
const durableWorkspaceInflight = new Map<string, Promise<string | undefined>>();

export function clearDurableWorkspaceIdCache(): void { durableWorkspaceCache.clear(); durableWorkspaceInflight.clear(); }

function durableCacheKey(resolvedCwd: string): string { return [resolvedCwd, process.env.GIT_DIR ?? "", process.env.GIT_WORK_TREE ?? "", process.env.GIT_COMMON_DIR ?? ""].join("\n"); }

function durableGitStamp(resolvedCwd: string): string | null { if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_COMMON_DIR) return null;
  try {
    let dir = resolvedCwd, gitDir: string | undefined;
    for (;;) {
      const candidate = join(dir, ".git");
      try {
        gitDir = statSync(candidate).isFile() ? resolvePath(dir, /^gitdir:\s*(.+)$/m.exec(readFileSync(candidate, "utf8"))?.[1]?.trim() ?? "") : candidate;
        if (gitDir === dir) return null;
        break;
      } catch { if (dirname(dir) === dir) break; dir = dirname(dir); }
    }
    if (!gitDir) return "nogit";
    let commonDir = gitDir; try { const common = readFileSync(join(gitDir, "commondir"), "utf8").trim(); if (common) commonDir = resolvePath(gitDir, common); } catch { /* main worktree */ }
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    let refStamp = ""; const ref = head.startsWith("ref:") ? head.slice(4).trim() : "";
    if (ref) for (const base of [commonDir, gitDir]) { try { refStamp = readFileSync(join(base, ref), "utf8").trim(); break; } catch { /* packed or unborn */ } }
    return `${gitDir}\n${commonDir}\n${head}\n${refStamp}`;
  } catch { return null; }
}

function durableCacheGet(key: string, stamp: string | null): string | undefined {
  const entry = stamp === null ? undefined : durableWorkspaceCache.get(key);
  if (!entry || entry.stamp !== stamp || Date.now() >= entry.expiresAt) { if (entry) durableWorkspaceCache.delete(key); return undefined; }
  durableWorkspaceCache.delete(key); durableWorkspaceCache.set(key, entry);
  return entry.id;
}

function durableCacheSet(key: string, resolvedCwd: string, id: string): void {
  const stamp = durableGitStamp(resolvedCwd);
  if (stamp === null) return;
  durableWorkspaceCache.delete(key);
  durableWorkspaceCache.set(key, { id, stamp, expiresAt: Date.now() + 30_000 });
  while (durableWorkspaceCache.size > DURABLE_WORKSPACE_CACHE_MAX) durableWorkspaceCache.delete(durableWorkspaceCache.keys().next().value as string);
}

function rootCommitSha(raw: string): string | undefined { const lines = raw.trim().split(/\r?\n/).filter(Boolean).sort(); return lines.length > 0 ? lines.join(",") : undefined; }

function worktreeRelPath(resolvedCwd: string, gitDir: string, gitCommonDir: string): string {
  const resolveOne = (raw: string): string => { const value = raw.trim(); try { return realpathSync(value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) ? value : `${resolvedCwd}/${value}`); } catch { return value; } };
  const resolvedGitDir = resolveOne(gitDir);
  return resolvedGitDir === resolveOne(gitCommonDir) ? "" : basename(resolvedGitDir);
}

/**
 * Run git commands to derive the durable workspace id for `cwd`.
 *
 * Returns `undefined` if:
 * - git is unavailable (git not installed, PATH issue, Windows no-git)
 * - `cwd` is not inside a git repository
 * - any git command fails for any reason
 *
 * On success returns `computeDurableWorkspaceId(rootCommitSHA, worktreeRelPath)`.
 */
export function durableWorkspaceId(cwd: string): string | undefined {
  // Resolve the real path for the git -C argument, but don't propagate errors.
  let resolvedCwd: string;
  try {
    resolvedCwd = realpathSync(cwd);
  } catch {
    resolvedCwd = cwd;
  }

  // Git spawn options: inherit nothing from the calling process's I/O,
  // never hang on stdin, and use a generous but finite timeout (5 s).
  const spawnOpts = {
    cwd: resolvedCwd,
    stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
    timeout: DURABLE_GIT_TIMEOUT_MS,
    windowsHide: true
  };

  let rootCommitSHA: string;
  try {
    const root = rootCommitSha(execFileSync("git", ["-C", resolvedCwd, "rev-list", "--max-parents=0", "HEAD"], spawnOpts).toString("utf8"));
    if (!root) return undefined;
    rootCommitSHA = root;
  } catch { return undefined; }

  let relPath: string;
  try {
    relPath = worktreeRelPath(resolvedCwd, execFileSync("git", ["-C", resolvedCwd, "rev-parse", "--git-dir"], spawnOpts).toString("utf8"), execFileSync("git", ["-C", resolvedCwd, "rev-parse", "--git-common-dir"], spawnOpts).toString("utf8"));
  } catch { return undefined; }
  return computeDurableWorkspaceId(rootCommitSHA, relPath);
}

function execGitAsync(resolvedCwd: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise, reject) => execFile("git", [...args], { cwd: resolvedCwd, encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
    (error, stdout) => error ? reject(error) : resolvePromise(stdout)));
}
export async function durableWorkspaceIdAsync(cwd: string, options?: { timeoutMs?: number }): Promise<string | undefined> {
  let resolvedCwd: string;
  try { resolvedCwd = realpathSync(cwd); } catch { resolvedCwd = cwd; }
  const cacheKey = durableCacheKey(resolvedCwd);
  const cachedId = durableCacheGet(cacheKey, durableGitStamp(resolvedCwd)); if (cachedId !== undefined) return cachedId;
  const inflight = durableWorkspaceInflight.get(cacheKey);
  if (inflight) return inflight;
  const timeoutMs = options?.timeoutMs ?? DURABLE_GIT_TIMEOUT_MS;
  const task = (async (): Promise<string | undefined> => {
    try {
      const root = rootCommitSha(await execGitAsync(resolvedCwd, ["-C", resolvedCwd, "rev-list", "--max-parents=0", "HEAD"], timeoutMs));
      if (!root) return undefined;
      const relPath = worktreeRelPath(resolvedCwd, await execGitAsync(resolvedCwd, ["-C", resolvedCwd, "rev-parse", "--git-dir"], timeoutMs), await execGitAsync(resolvedCwd, ["-C", resolvedCwd, "rev-parse", "--git-common-dir"], timeoutMs));
      const id = computeDurableWorkspaceId(root, relPath);
      durableCacheSet(cacheKey, resolvedCwd, id);
      return id;
    } catch { return undefined; }
  })();
  durableWorkspaceInflight.set(cacheKey, task); void task.finally(() => { durableWorkspaceInflight.delete(cacheKey); });
  return task;
}
