import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

/** Typed code carried by every MCP startup-workspace containment refusal. */
export const WORKSPACE_OUTSIDE_STARTUP_CODE = "workspace-outside-startup";

function gitDirs(dir: string): { gitDir: string; commonDir: string } | undefined {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  env.LC_ALL = "C";
  const r = spawnSync(
    "git",
    ["-C", dir, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
    { encoding: "utf8", timeout: 5000, windowsHide: true, env },
  );
  if (r.error || r.signal || r.status !== 0) return undefined;
  const [gitRaw, commonRaw] = String(r.stdout ?? "").replace(/\r?\n$/, "").split(/\r?\n/);
  const canon = (raw?: string): string | undefined => {
    if (!raw) return undefined;
    const abs = isAbsolute(raw) ? raw : resolve(dir, raw);
    try { return realpathSync(abs); } catch { return abs; }
  };
  const gitDir = canon(gitRaw);
  const commonDir = canon(commonRaw);
  return gitDir && commonDir ? { gitDir, commonDir } : undefined;
}

function probeDir(path: string): string {
  let cur = resolve(path);
  for (let i = 0; i < 64; i++) {
    try { if (statSync(cur).isDirectory()) return cur; } catch { /* walk up */ }
    const parent = dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
  return cur;
}

/**
 * Message-only same-repository probe: "linked" when the target is a linked
 * worktree sharing the startup workspace's git common dir, "same" when both
 * resolve to the same common dir without a linked target git dir. A failed
 * probe (no git, no repository) claims nothing. This never widens scope:
 * callers refuse before — and regardless of — this answer.
 */
export function sameRepositoryRelation(target: string, startup: string): "linked" | "same" | undefined {
  const t = gitDirs(probeDir(target));
  if (!t) return undefined;
  const s = gitDirs(probeDir(startup));
  if (!s || s.commonDir !== t.commonDir) return undefined;
  return t.gitDir === t.commonDir ? "same" : "linked";
}

export function workspaceOutsideStartupMessage(prefix: string, target: string, startup: string): string {
  const home = `${startup}/tmp/worktrees/<slug>`;
  const base = `${prefix} must stay within the MCP startup workspace (code: ${WORKSPACE_OUTSIDE_STARTUP_CODE}): ` +
    `target ${target} is outside startup workspace ${startup}. ` +
    `Remediation: create the worktree under ${home} (git worktree add ${home} <branch>).`;
  const relation = sameRepositoryRelation(target, startup);
  if (!relation) return base;
  const what = relation === "linked"
    ? `target ${target} is a linked worktree of the same repository as startup workspace ${startup} (same git common dir)`
    : `target ${target} belongs to the same repository as startup workspace ${startup} (same git common dir)`;
  return `${base} Note: ${what} — the location is refused, not the repository.`;
}
