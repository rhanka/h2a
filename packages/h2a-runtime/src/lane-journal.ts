import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { resolveConfigPath } from "./config.js";
import { guardTestStateWrite } from "./test-state-guard.js";
type LaneEvent = { id: string; cwd: string | null } & Partial<Record<"conductor" | "scope" | "created_at" | "close_reason", string | undefined>>;
export function recordLane(event: LaneEvent, root?: string): void {
  try {
    const path = join(root ?? dirname(resolveConfigPath()), "lanes.jsonl");
    guardTestStateWrite(path);
    const git = event.cwd && existsSync(event.cwd) && spawnSync("git", ["rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"],
      { cwd: event.cwd, encoding: "utf8", windowsHide: true, timeout: 1_000 });
    const [top, branch] = git && git.status === 0 ? git.stdout.trimEnd().split("\n") : [];
    const now = new Date().toISOString();
    const row = { id: event.id, owner: { conductor: event.conductor ?? process.env.H2A_LANE_CONDUCTOR ?? null,
      scope: event.scope ?? top ?? event.cwd }, worktree: top ?? event.cwd, branch: branch === "HEAD" ? null : branch ?? null,
      pr: process.env.H2A_LANE_PR ?? null, created_at: event.created_at ?? now,
      closed_at: event.close_reason !== undefined ? now : null, close_reason: event.close_reason ?? null, resume_possible: true };
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch (error) {
    process.stderr.write(`[h2a] lane journal append failed: ${(error as Error).message}\n`);
  }
}
type LaneRow = { id: string; owner: { conductor: string | null; scope: string | null };
  worktree: string | null; branch: string | null; pr: string | null; created_at: string; closed_at: string | null; close_reason: string | null; resume_possible: boolean };
export function queryLanes(workspace?: string, root = dirname(resolveConfigPath())) {
  let contents: string;
  try { contents = readFileSync(join(root, "lanes.jsonl"), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; contents = ""; }
  const byLane = new Map<string, LaneRow>();
  for (const line of contents.split("\n").slice(0, -1)) {
    const row: LaneRow = JSON.parse(line);
    const key = JSON.stringify([row.id, row.worktree]);
    const prior = byLane.get(key);
    byLane.set(key, prior && row.closed_at ? { ...row, owner: prior.owner, branch: row.branch ?? prior.branch, pr: row.pr ?? prior.pr, created_at: prior.created_at } : row);
  }
  const installs = new Set<string>();
  const lanes = [...byLane.values()].flatMap(row => {
    const path = row.worktree ?? row.owner.scope;
    const rel = workspace && path ? relative(workspace, path) : "";
    if ((workspace && !path) || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return [];
    let collected = false;
    if (row.worktree) try {
      collected = !statSync(row.worktree, { throwIfNoEntry: false });
      if (!collected) installs.add(realpathSync(join(row.worktree, "node_modules")));
    } catch { /* Missing or inaccessible installation. */ }
    return [{ ...row, state: row.closed_at ? collected ? "closed" : "closed-uncollected" : "open", disposable: false }];
  });
  return { installations: installs.size, lanes };
}
