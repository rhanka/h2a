import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { resolveConfigPath } from "./config.js";
import { guardTestStateWrite } from "./test-state-guard.js";
/** Lifecycle facts: the create intent precedes the checkout; ownership, the lane generation and the store lease outlive it. */
type LaneFacts = { intent?: "create" | undefined; ownership?: "managed" | "caller" | undefined; generation?: number | undefined; resume_possible?: boolean | undefined;
  lease?: { id: string; generation: number; tree: string; mount: unknown } | undefined;
  /** Host confirmations: `<leaseId>:<generation>` per detached reader, and the merge of the lane's last PR. */
  detached?: string[] | undefined; pr_merged?: boolean | undefined };
export type LaneEvent = { id: string; cwd: string | null } & Partial<Record<"conductor" | "scope" | "created_at" | "close_reason", string | undefined>> & LaneFacts;
/** Journal key of a checkout that may not exist yet, spelled as Git will report it once created. */
const plannedWorktree = (cwd: string) => { try { return join(realpathSync(dirname(cwd)), basename(cwd)); } catch { return cwd; } };
export function recordLane(event: LaneEvent, root?: string): void {
  try {
    const path = join(root ?? dirname(resolveConfigPath()), "lanes.jsonl");
    guardTestStateWrite(path);
    const git = event.cwd && existsSync(event.cwd) && spawnSync("git", ["rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"],
      { cwd: event.cwd, encoding: "utf8", windowsHide: true, timeout: 1_000 });
    const [top, branch] = git && git.status === 0 ? git.stdout.trimEnd().split("\n") : [];
    const now = new Date().toISOString();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify({ id: event.id, owner: { conductor: event.conductor ?? process.env.H2A_LANE_CONDUCTOR ?? null,
      scope: event.scope ?? top ?? event.cwd }, worktree: top ?? (event.cwd && plannedWorktree(event.cwd)), branch: branch === "HEAD" ? null : branch ?? null,
      pr: process.env.H2A_LANE_PR ?? null, created_at: event.created_at ?? now,
      closed_at: event.close_reason !== undefined ? now : null, close_reason: event.close_reason ?? null, resume_possible: event.resume_possible ?? true, intent: event.intent,
      ownership: event.ownership, generation: event.generation, lease: event.lease, detached: event.detached, pr_merged: event.pr_merged })}\n`, { mode: 0o600 });
  } catch (error) {
    process.stderr.write(`[h2a] lane journal append failed: ${(error as Error).message}\n`);
  }
}
type LaneRow = { id: string; owner: { conductor: string | null; scope: string | null };
  worktree: string | null; branch: string | null; pr: string | null; created_at: string; closed_at: string | null; close_reason: string | null; resume_possible: boolean } & LaneFacts;
/** Journal the create intent BEFORE the checkout. True when a journaled managed checkout is still on disk: a replay adopts it. */
export function journalLaneIntent(lane: LaneEvent & { cwd: string }, root?: string): boolean {
  let prior: LaneRow | undefined;
  try {
    prior = queryLanes(undefined, root).lanes.find(row => row.id === lane.id && row.ownership === "managed" && row.worktree === plannedWorktree(lane.cwd));
  } catch { /* An unreadable journal adopts nothing. */ }
  if (!prior) recordLane({ ...lane, intent: "create", ownership: "managed", generation: 1 }, root);
  return prior !== undefined && existsSync(join(lane.cwd, ".git"));
}
function parseLane(line: string): LaneRow | undefined {
  try {
    const row = JSON.parse(line);
    if (typeof row?.id === "string" && row.owner && typeof row.owner === "object") return row;
  } catch { /* Cut or foreign line. */ }
  return undefined;
}
export function queryLanes(workspace?: string, root = dirname(resolveConfigPath())) {
  let contents: string;
  try { contents = readFileSync(join(root, "lanes.jsonl"), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; contents = ""; }
  const byLane = new Map<string, LaneRow>();
  let unknown = 0;
  for (const line of contents.split("\n")) {
    if (!line) continue;
    let row = parseLane(line);
    if (!row) {
      // An interrupted append leaves a cut line and the next record lands right after it: count the cut, keep that record.
      unknown++;
      const next = line.lastIndexOf('{"id":');
      if (next > 0) row = parseLane(line.slice(next));
      if (!row) continue;
    }
    const key = JSON.stringify([row.id, row.worktree]), prior = byLane.get(key);
    // The first close is the lane's closing record: a later one (session end after the job outcome, final close) keeps
    // closed_at and close_reason and can only end resumability.
    const first = prior?.closed_at && row.closed_at ? prior : undefined;
    // A lease, a confirmation or a bare generation adds a fact to the lane without reopening or closing it.
    const fact = first ?? (prior && (row.lease ?? row.detached ?? row.pr_merged ?? (row.intent || row.closed_at ? undefined : row.generation)) !== undefined ? prior : undefined);
    byLane.set(key, { ...(fact ?? (prior && row.closed_at ? { ...row, owner: prior.owner, branch: row.branch ?? prior.branch, pr: row.pr ?? prior.pr, created_at: prior.created_at } : row)),
      ownership: row.ownership ?? prior?.ownership, generation: row.generation ?? prior?.generation, lease: row.lease ?? prior?.lease,
      detached: [...(prior?.detached ?? []), ...(row.detached ?? [])], pr_merged: row.pr_merged ?? prior?.pr_merged,
      ...(first && { resume_possible: first.resume_possible && row.resume_possible }) });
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
    return [{ ...row, state: row.closed_at ? collected ? "closed" : "closed-uncollected" : row.intent ? "intent" : "open", disposable: false }];
  });
  return { installations: installs.size, lanes, unknown };
}
