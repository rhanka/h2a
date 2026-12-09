/**
 * Lot 2a — H-WT-REAP, increment 1a-i: the SHARED TYPE SURFACE and the closed CONSTANTS.
 *
 * This module is the vocabulary the two halves of the reaper's decision speak:
 * increment 1a-ii owns the sentinels and the fail-closed classification,
 * increment 1b owns the batch report. Both import these types, so they live
 * here rather than in either half, and neither half depends on the other.
 *
 * It declares no behaviour and touches no file: only the verdict vocabulary,
 * the shapes the caller hands over, and the two closed pattern lists of the
 * spec (§(b).3 step 4) plus the quiet period a closed lane must serve.
 */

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

/** File name of the filesystem stop sentinel under `<h2aConfigDir>`. */
export const REAP_DISABLED_SENTINEL = "REAP-DISABLED";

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
