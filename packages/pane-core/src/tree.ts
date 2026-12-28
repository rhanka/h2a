/**
 * Session tree: parent links, fold and age, and the tier a viewer is granted.
 *
 * Pure and browser-safe. Nothing is deleted: an aged row stays reachable behind its parent's counter.
 */
import type { PaneAgeBucket, PaneLifecycle, PaneSessionV1, PaneSnapshotV1, PaneTier } from "./schema.js";

/** Closed children leave the default view this long after closing. */
export const CLOSED_FOLD_AFTER_MS = 24 * 3_600_000;
/** Rows kept per parent, applied after the sort. */
export const PANE_CHILD_CAP = 64;

export const ageBucketOf = (state: PaneLifecycle, now: number): PaneAgeBucket =>
  state.lifecycle === "live" ? "live" : now - state.closedAt >= CLOSED_FOLD_AFTER_MS ? "aged" : "day";

/** `shown`: live rows, then rows closed for less than 24 h. `folded`: aged rows within the cap. `closed`: every aged row, listed or not. */
export type ChildFold<T> = Readonly<{ shown: T[]; folded: T[]; closed: number; latestClosedAt?: number | undefined }>;

/** Fold and age for one parent: live first, then by recency, cap after the sort; one counter stands for the aged rows. */
export function foldChildren<T>(
  rows: readonly T[], stateOf: (row: T) => PaneLifecycle, recencyOf: (row: T) => number, now: number, cap = PANE_CHILD_CAP,
): ChildFold<T> {
  const live = (row: T): number => (stateOf(row).lifecycle === "live" ? 1 : 0);
  const aged = (row: T): boolean => ageBucketOf(stateOf(row), now) === "aged";
  const sorted = [...rows].sort((a, b) => live(b) - live(a) || recencyOf(b) - recencyOf(a));
  const kept = sorted.slice(0, cap), all = sorted.filter(aged), latest = all[0] === undefined ? undefined : stateOf(all[0]);
  return { shown: kept.filter((row) => !aged(row)), folded: kept.filter(aged), closed: all.length, latestClosedAt: latest?.lifecycle === "closed" ? latest.closedAt : undefined };
}

/** `children`: the default view. `folded`, `closed`, `latestClosedAt`: the counter row, `▸ 91 closed · latest 12 d`. */
export type PaneTreeNodeV1 = Readonly<{
  row: PaneSessionV1; children: readonly PaneTreeNodeV1[]; folded: readonly PaneTreeNodeV1[]; closed: number; latestClosedAt?: number | undefined;
}>;

const recencyOf = (row: PaneSessionV1): number => (row.lifecycle === "closed" ? row.closedAt : Date.parse(row.lastProgressAt ?? "") || 0);

/** The tree of a snapshot, on the snapshot's own clock. A row is a root when its parent is absent or its parent chain comes back to it. */
export function buildPaneTree(snapshot: PaneSnapshotV1, cap = PANE_CHILD_CAP): PaneTreeNodeV1[] {
  const byRef = new Map(snapshot.sessions.map((row) => [row.ref, row]));
  const parentOf = (row: PaneSessionV1): string | undefined => {
    const seen = new Set<string>();
    for (let up = row.parentRef; up !== undefined && !seen.has(up); up = byRef.get(up)?.parentRef) {
      if (up === row.ref) return undefined;
      seen.add(up);
    }
    return row.parentRef !== undefined && byRef.has(row.parentRef) ? row.parentRef : undefined;
  };
  const childrenOf = new Map<string | undefined, PaneSessionV1[]>();
  for (const row of snapshot.sessions) childrenOf.set(parentOf(row), [...(childrenOf.get(parentOf(row)) ?? []), row]);
  const fold = (parent: string | undefined, limit: number) => foldChildren(childrenOf.get(parent) ?? [], (row) => row, recencyOf, snapshot.generatedAt, limit);
  const node = (row: PaneSessionV1): PaneTreeNodeV1 => {
    const { shown, folded, closed, latestClosedAt } = fold(row.ref, cap);
    return { row, children: shown.map(node), folded: folded.map(node), closed, latestClosedAt };
  };
  const roots = fold(undefined, Infinity);
  return [...roots.shown, ...roots.folded].map(node);
}

/**
 * The snapshot a viewer is granted. `coarse` keeps origin, parent, lifecycle and age bucket and drops every other
 * field, added ones included; `named` is served only from a named snapshot. `ref` crosses in both tiers: a host
 * gives it no meaning (an opaque id, never a name).
 */
export function projectTier(snapshot: PaneSnapshotV1, tier: PaneTier): PaneSnapshotV1 {
  const bucket = (row: PaneSessionV1): PaneAgeBucket => ageBucketOf(row, snapshot.generatedAt);
  if (tier === "named" && snapshot.tier === "named") return { ...snapshot, sessions: snapshot.sessions.map((row) => ({ ...row, ageBucket: bucket(row) })) };
  const coarse = (row: PaneSessionV1): PaneSessionV1 => {
    const state: PaneLifecycle = row.lifecycle === "closed" ? { lifecycle: "closed", closedAt: row.closedAt } : { lifecycle: "live" };
    return { ref: row.ref, origin: row.origin, ...(row.parentRef !== undefined ? { parentRef: row.parentRef } : {}), ...state, ageBucket: bucket(row) };
  };
  return { schemaVersion: snapshot.schemaVersion, tier: "coarse", generatedAt: snapshot.generatedAt, sessions: snapshot.sessions.map(coarse) };
}
