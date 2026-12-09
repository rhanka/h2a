/**
 * Lot 2a — H-WT-REAP: the DECISION half of the « Fusionnés seulement » worktree reaper.
 *
 * This module is pure. It classifies one lane against the facts the caller
 * gathered and returns a verdict; it never renames, never writes a ref and
 * never removes anything. The destructive half (quarantine, archive, restore,
 * ledger) consumes these verdicts and refuses to act on anything that is not
 * `eligible`.
 *
 * Two rules carried from the binding plan (`PLAN-local-validation.md`,
 * Table 4 row 2 and §(b).3):
 *   - the reap is OFF by default: without an explicit gate the caller renders a
 *     dry-run report only, and `applied` is false by construction;
 *   - the stop sentinels (`H2A_REAP_DISABLE=1`, `<h2aConfigDir>/REAP-DISABLED`,
 *     `<worktree>/.keep-lane`) are polled at several points of the state
 *     machine, so the decision is re-asked, never cached.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

/** Ignored paths that are local state, not build output: never detached, never purged. */
export const PROTECTED_IGNORED = [
  ".env*",
  ".npmrc",
  "*.npmrc",
  "*.pem",
  "*.key",
  ".track*",
  ".h2a/overlays/*",
  "*.sqlite*",
  "*.db*",
] as const;

/** The ONLY ignored paths a reap may detach then purge, and only after the proof succeeds. */
export const DISPOSABLE_ALLOWLIST = [
  "node_modules/",
  "dist/",
  "build/",
  ".turbo/",
  "coverage/",
  "*.tsbuildinfo",
] as const;

/** A closed lane younger than this is still settling: an hour of quiet before any deletion. */
export const MIN_CLOSED_AGE_MS = 3_600_000;

export type ReapVerdictName =
  | "eligible"
  | "blocked_active"
  | "blocked_locked"
  | "blocked_crashed"
  | "blocked_dirty"
  | "blocked_untracked"
  | "blocked_protected_ignored"
  | "blocked_ignored_unlisted"
  | "blocked_stop_sentinel"
  | "blocked_keep_lane";

/** One candidate lane, as the journal recorded it. */
export type ReapLaneV1 = Readonly<{
  laneId: string;
  worktreePath: string;
  branch: string | null;
  closedAt: string | null;
  resumePossible: boolean;
  generation: number;
  /** Per-lane `.keep-lane` observed by the caller; absent means not observed. */
  keepLane?: boolean;
}>;

/** Everything the caller observed about the host, the checkout and its files. */
export type LaneFactsV1 = Readonly<{
  nowMs: number;
  /** `<h2aConfigDir>/REAP-DISABLED` present at poll time. */
  stopSentinel: boolean;
  /** `.keep-lane` present in this worktree at poll time. */
  keepLane: boolean;
  /** Host processes whose cwd or open fd resolves inside the worktree (`/proc/<pid>/...`). */
  activeRefs: readonly string[];
  /** Git lock or in-progress markers found in the worktree gitdir. */
  gitLockFiles: readonly string[];
  /** `git status --porcelain=v1 --untracked-files=no` entries. */
  modifiedTracked: readonly string[];
  /** `git ls-files --others --exclude-standard` entries. */
  untracked: readonly string[];
  /** `git ls-files --others -i --exclude-standard` entries. */
  ignored: readonly string[];
}>;

export type ReapVerdict = Readonly<{
  verdict: ReapVerdictName;
  /** A refusal always routes to the conductor; only `eligible` is mechanical. */
  manual: boolean;
  detail?: string;
}>;

export type ReapGateInput = Readonly<{
  env: Readonly<Record<string, string | undefined>>;
  /** Probe results for the sentinel files, keyed by sentinel name. */
  files: Readonly<Record<string, boolean>>;
  /** The readiness gate. Absent or false keeps the reaper in dry-run. */
  gate?: boolean;
  /** Config directory holding `REAP-DISABLED`; probed on disk when given. */
  configDir?: string;
}>;

export type ReapGate = Readonly<{ enabled: boolean; reason: "gate_open" | "gate_absent" | "env_disabled" | "stop_sentinel" }>;

const SENTINEL = "REAP-DISABLED";

/**
 * Resolve the gate. The env kill switch wins over everything, then the
 * filesystem sentinel, then the readiness gate; without the gate the reaper
 * stays in dry-run.
 */
export function reapEnabled(input: ReapGateInput): ReapGate {
  if (input.env.H2A_REAP_DISABLE === "1") return { enabled: false, reason: "env_disabled" };
  const onDisk = input.configDir !== undefined && existsSync(join(input.configDir, SENTINEL));
  if (input.files[SENTINEL] === true || onDisk) return { enabled: false, reason: "stop_sentinel" };
  return input.gate === true ? { enabled: true, reason: "gate_open" } : { enabled: false, reason: "gate_absent" };
}

/**
 * Match one ignored path against a closed pattern list. Directory patterns
 * (`dist/`) match anywhere below that directory; `*.ext` matches the basename;
 * a literal or `prefix*` pattern matches the whole relative path.
 */
function matchesIgnored(relativePath: string, pattern: string): boolean {
  if (pattern.endsWith("/")) {
    const dir = pattern.slice(0, -1);
    return relativePath === dir || relativePath.startsWith(`${dir}/`) || relativePath.includes(`/${dir}/`);
  }
  const name = relativePath.slice(relativePath.lastIndexOf("/") + 1);
  // The only leading-star forms are `*.ext` and `*.ext*`: match the basename, so `*.db*` also
  // catches SQLite sidecars (`app.db-wal`) while `nested/.npmrc` still matches `*.npmrc`.
  if (pattern.startsWith("*.")) {
    const bare = pattern.endsWith("*") ? pattern.slice(1, -1) : pattern.slice(1);
    return name.endsWith(bare) || (pattern.endsWith("*") && name.includes(bare));
  }
  if (pattern.endsWith("*")) return relativePath.startsWith(pattern.slice(0, -1));
  return relativePath === pattern;
}

/** The first ignored path that is protected local state, or undefined. */
const protectedIgnored = (ignored: readonly string[]): string | undefined =>
  ignored.find((path) => PROTECTED_IGNORED.some((pattern) => matchesIgnored(path, pattern)));

/** The first ignored path outside the disposable allowlist, or undefined. */
const unlistedIgnored = (ignored: readonly string[]): string | undefined =>
  ignored.find((path) => !DISPOSABLE_ALLOWLIST.some((pattern) => matchesIgnored(path, pattern)));

const refuse = (verdict: ReapVerdictName, detail?: string): ReapVerdict =>
  detail === undefined ? { verdict, manual: true } : { verdict, manual: true, detail };

/**
 * Classify one lane. The order is the fail-closed order of §(b).3: lifecycle
 * first (nothing below can reopen a live lane), then host activity and locks,
 * then the closed three-class file rule. Every refusal is manual.
 */
export function classifyLane(lane: ReapLaneV1, facts: LaneFactsV1): ReapVerdict {
  if (facts.stopSentinel) return refuse("blocked_stop_sentinel", SENTINEL);
  if (facts.keepLane || lane.keepLane === true) return refuse("blocked_keep_lane", ".keep-lane");
  if (lane.closedAt === null) return refuse("blocked_crashed", "lane_not_closed");
  if (lane.resumePossible) return refuse("blocked_active", "lane_resumable");
  if (!(facts.nowMs - Date.parse(lane.closedAt) >= MIN_CLOSED_AGE_MS)) return refuse("blocked_active", "lane_too_young");
  const active = facts.activeRefs[0];
  if (active !== undefined) return refuse("blocked_active", active);
  const lock = facts.gitLockFiles[0];
  if (lock !== undefined) return refuse("blocked_locked", lock);
  const dirty = facts.modifiedTracked[0];
  if (dirty !== undefined) return refuse("blocked_dirty", dirty);
  const untracked = facts.untracked[0];
  if (untracked !== undefined) return refuse("blocked_untracked", untracked);
  const protectedPath = protectedIgnored(facts.ignored);
  if (protectedPath !== undefined) return refuse("blocked_protected_ignored", protectedPath);
  const unlisted = unlistedIgnored(facts.ignored);
  if (unlisted !== undefined) return refuse("blocked_ignored_unlisted", unlisted);
  return { verdict: "eligible", manual: false };
}

export type ReapReportRow = Readonly<{ laneId: string; worktreePath: string; verdict: ReapVerdictName; manual: boolean; detail?: string; action: "dry_run" }>;

export type ReapReport = Readonly<{
  enabled: boolean;
  reason: ReapGate["reason"];
  /** Always false here: this module never acts, an enabled gate only authorizes the caller. */
  applied: false;
  rows: readonly ReapReportRow[];
}>;

/**
 * Build the report for a batch. `applied` is the literal false because this
 * module owns no mutation: an enabled gate is permission, not an act.
 */
export function reapCandidateReport(
  lanes: readonly ReapLaneV1[],
  facts: LaneFactsV1,
  input: ReapGateInput,
): ReapReport {
  const gate = reapEnabled(input);
  return {
    enabled: gate.enabled,
    reason: gate.reason,
    applied: false,
    rows: lanes.map((lane) => {
      const verdict = classifyLane(lane, facts);
      return { laneId: lane.laneId, worktreePath: lane.worktreePath, ...verdict, action: "dry_run" as const };
    }),
  };
}
