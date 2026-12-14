/**
 * Durable, path/machine-independent workspace id derived from git history.
 *
 * DESIGN:
 *  - The pure function `computeDurableWorkspaceId` is I/O-free and unit-testable
 *    with no filesystem dependency.
 *  - The I/O function `durableWorkspaceId` runs git commands (execFileSync) and
 *    returns undefined on any error (git absent / not a repo / command failure).
 *  - `durableWorkspaceIdAsync` is every central path (async git, one deadline, fail-closed).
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
// I/O (git commands; the synchronous path never throws)
// ---------------------------------------------------------------------------

const DURABLE_GIT_TIMEOUT_MS = 5000;
const durableWorkspaceInflight = new Map<string, Promise<string | undefined>>();

/** A readable repository we could not read: answer an error, never a path-derived id
 * no peer, conductor or election ever reads (review #947 B4). */
export class DurableWorkspaceIdError extends Error {
  constructor(path: string, cause: unknown) { super(`durable workspace id unavailable for ${path}: ${cause instanceof Error ? cause.message : String(cause)}`); this.name = "DurableWorkspaceIdError"; }
}

/** `GIT_*` environment that moves the repository out of the plain-directory model. */
const gitEnv = (): string => ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES"].map((name) => process.env[name] ?? "").filter(Boolean).join("\n");

/** HEAD's ref as a SHA, from the loose file or `packed-refs`; "" while unborn. */
function readRef(commonDir: string, gitDir: string, ref: string): string {
  for (const base of [commonDir, gitDir]) {
    try { return readFileSync(join(base, ref), "utf8").trim(); } catch { /* packed or unborn */ }
    try { const hit = readFileSync(join(base, "packed-refs"), "utf8").split("\n").find((line) => line.startsWith(`${ref} `)); if (hit) return hit.slice(ref.length + 1).trim(); } catch { /* no packed-refs */ }
  }
  return "";
}

/** What a failed derivation may fall back on: `nogit` (no repository), `unborn` (HEAD
 * does not resolve yet), null (`GIT_*` out of reach). Commits get no exemption (B4). */
function repoState(resolvedCwd: string): string | null { if (gitEnv() !== "") return null;
  try {
    let dir = resolvedCwd, gitDir: string | undefined;
    // Git stops discovery at a filesystem boundary (CI sandbox mounts its workspaces),
    // so a walk that climbs past one disagrees with git about being in a repository.
    const dev = statSync(resolvedCwd).dev;
    for (;;) {
      const candidate = join(dir, ".git");
      try { gitDir = statSync(candidate).isFile() ? resolvePath(dir, /^gitdir:\s*(.+)$/m.exec(readFileSync(candidate, "utf8"))?.[1]?.trim() ?? "") : candidate; break; }
      catch { const up = dirname(dir); if (up === dir || statSync(up).dev !== dev) break; dir = up; }
    }
    if (!gitDir) return "nogit";
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim(), ref = head.startsWith("ref:") ? head.slice(4).trim() : "";
    let commonDir = gitDir; try { const common = readFileSync(join(gitDir, "commondir"), "utf8").trim(); if (common) commonDir = resolvePath(gitDir, common); } catch { /* main worktree */ }
    return ref !== "" && readRef(commonDir, gitDir, ref) === "" ? "unborn" : "commits";
  } catch { return null; }
}

function rootCommitSha(raw: string): string | undefined { const lines = raw.trim().split(/\r?\n/).filter(Boolean).sort(); return lines.length > 0 ? lines.join(",") : undefined; }

function worktreeRelPath(resolvedCwd: string, gitDir: string, gitCommonDir: string): string {
  const resolveOne = (raw: string): string => { const value = raw.trim(); try { return realpathSync(value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) ? value : `${resolvedCwd}/${value}`); } catch { return value; } };
  return resolveOne(gitDir) === resolveOne(gitCommonDir) ? "" : basename(resolveOne(gitDir));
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
    timeout: 5000,
    windowsHide: true
  };

  // --- rootCommitSHA -------------------------------------------------------
  let rootCommitSHA: string;
  try {
    const raw = execFileSync(
      "git",
      ["-C", resolvedCwd, "rev-list", "--max-parents=0", "HEAD"],
      spawnOpts
    )
      .toString("utf8")
      .trim();
    if (!raw) return undefined;
    // Sort ascending so multiple root commits (shallow octopus merges) are
    // deterministic regardless of the output order.
    const lines = raw.split(/\r?\n/).filter(Boolean).sort();
    rootCommitSHA = lines.join(",");
  } catch {
    return undefined;
  }

  // --- worktreeRelPath -----------------------------------------------------
  let worktreeRelPath: string;
  try {
    // git-dir is the effective .git directory (or .git/worktrees/<name> for a
    // linked worktree).
    const gitDir = execFileSync(
      "git",
      ["-C", resolvedCwd, "rev-parse", "--git-dir"],
      spawnOpts
    )
      .toString("utf8")
      .trim();

    // git-common-dir is always the top-level .git directory (same as git-dir
    // for the main worktree).
    const gitCommonDir = execFileSync(
      "git",
      ["-C", resolvedCwd, "rev-parse", "--git-common-dir"],
      spawnOpts
    )
      .toString("utf8")
      .trim();

    // Resolve both to real (absolute) paths before comparing; git may return
    // relative paths such as ".git".
    let resolvedGitDir: string;
    let resolvedCommonDir: string;
    try {
      resolvedGitDir = realpathSync(
        gitDir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(gitDir)
          ? gitDir
          : `${resolvedCwd}/${gitDir}`
      );
    } catch {
      resolvedGitDir = gitDir;
    }
    try {
      resolvedCommonDir = realpathSync(
        gitCommonDir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(gitCommonDir)
          ? gitCommonDir
          : `${resolvedCwd}/${gitCommonDir}`
      );
    } catch {
      resolvedCommonDir = gitCommonDir;
    }

    if (resolvedGitDir === resolvedCommonDir) {
      // Main worktree — no relative path embedded.
      worktreeRelPath = "";
    } else {
      // Linked worktree: .git/worktrees/<name>
      // basename of resolvedGitDir is the worktree name, which is stable and
      // contains no absolute path.
      worktreeRelPath = basename(resolvedGitDir);
    }
  } catch {
    return undefined;
  }

  return computeDurableWorkspaceId(rootCommitSHA, worktreeRelPath);
}

/** One git command under `timeoutMs`; the deadline kills it AND drops the pipes a
 * wrapper can hold open forever, which is what execFile waits on (B3). */
function execGitAsync(resolvedCwd: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = execFile("git", [...args], { cwd: resolvedCwd, encoding: "utf8", windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => error ? reject(Object.assign(error, { stderr })) : resolvePromise(stdout));
    setTimeout(() => { child.kill("SIGKILL"); child.stdout?.destroy(); child.stderr?.destroy(); }, timeoutMs).unref();
  });
}

/** No durable id to fail closed TO (unborn, no repo, git's own verdict): legacy (B4). */
function failClosed(state: string | null, resolvedCwd: string, error: unknown): undefined {
  const stderr = String((error as { stderr?: string } | null)?.stderr ?? "");
  if (state !== "commits" || /not a git repository/i.test(stderr)) return undefined;
  throw new DurableWorkspaceIdError(resolvedCwd, error);
}

/** `durableWorkspaceId` async: ONE deadline for the whole derivation, coalesced callers,
 * throws instead of degrading to a path id (B3/B4). */
export async function durableWorkspaceIdAsync(cwd: string, options?: { timeoutMs?: number }): Promise<string | undefined> {
  let resolvedCwd: string;
  try { resolvedCwd = realpathSync(cwd); } catch { resolvedCwd = cwd; }
  const requested = options?.timeoutMs, timeoutMs = typeof requested === "number" && Number.isFinite(requested) && requested > 0 ? requested : DURABLE_GIT_TIMEOUT_MS;
  const inflightKey = `${resolvedCwd}\0${gitEnv()}\0${timeoutMs}`, inflight = durableWorkspaceInflight.get(inflightKey);
  if (inflight) return inflight;
  const state = repoState(resolvedCwd), deadline = Date.now() + timeoutMs, remaining = (): number => Math.max(1, deadline - Date.now());
  const task = (async (): Promise<string | undefined> => {
    try {
      const root = rootCommitSha(await execGitAsync(resolvedCwd, ["-C", resolvedCwd, "rev-list", "--max-parents=0", "HEAD"], remaining()));
      if (!root) return undefined;
      const dirs = (await execGitAsync(resolvedCwd, ["-C", resolvedCwd, "rev-parse", "--git-dir", "--git-common-dir"], remaining())).trim().split(/\r?\n/);
      return computeDurableWorkspaceId(root, worktreeRelPath(resolvedCwd, dirs[0] ?? "", dirs[1] ?? dirs[0] ?? ""));
    } catch (error) { return failClosed(state, resolvedCwd, error); }
  })();
  const settle = (): void => { if (durableWorkspaceInflight.get(inflightKey) === task) durableWorkspaceInflight.delete(inflightKey); };
  durableWorkspaceInflight.set(inflightKey, task); void task.then(settle, settle);
  return task;
}
