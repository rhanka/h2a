/**
 * Pane session rules: classify · lifecycle · fold and age · naming.
 *
 * Staging area of `@sentropic/pane-core` (sessions). Pure and browser-safe:
 * no I/O and no import, so the file moves to the library unchanged.
 */

/** A subagent with no transcript write for this long is closed. */
export const SUBAGENT_IDLE_CLOSE_MS = 10 * 60_000;
/** Rows kept per parent, applied after the sort. */
export const PANE_CHILD_CAP = 64;

export type SubagentEvidence = Readonly<{
  /** Last transcript write, epoch milliseconds. */
  lastProgressAt: number;
  /** The parent transcript holds the result of this child's `toolUseId`. */
  resultSeen?: boolean | undefined;
}>;

export type PaneLifecycle = Readonly<{ lifecycle: "live" } | { lifecycle: "closed"; closedAt: number }>;

export function subagentLifecycle(evidence: SubagentEvidence, nowMs: number): PaneLifecycle {
  return evidence.resultSeen === true || nowMs - evidence.lastProgressAt >= SUBAGENT_IDLE_CLOSE_MS
    ? { lifecycle: "closed", closedAt: evidence.lastProgressAt }
    : { lifecycle: "live" };
}

/** Live rows first, then by recency; the cap never drops a live row for an older closed one. */
export function orderChildren<T extends SubagentEvidence>(rows: readonly T[], nowMs: number, cap = PANE_CHILD_CAP): T[] {
  const live = (row: T): number => (subagentLifecycle(row, nowMs).lifecycle === "live" ? 1 : 0);
  return [...rows].sort((a, b) => live(b) - live(a) || b.lastProgressAt - a.lastProgressAt).slice(0, cap);
}

/** Closed children leave the default view this long after closing. */
export const CLOSED_FOLD_AFTER_MS = 24 * 3_600_000;

export type ChildFold<T> = Readonly<{
  /** Default view: live rows, then rows closed for less than 24 h. */
  shown: T[];
  /** Aged closed rows listed behind the counter, within the cap. */
  folded: T[];
  /** Every aged closed row, listed or not. */
  closed: number;
  latestClosedAt?: number | undefined;
}>;

/** Fold and age: one counter per parent stands for its children closed more than 24 h ago. */
export function foldAndAge<T extends SubagentEvidence>(rows: readonly T[], nowMs: number, cap = PANE_CHILD_CAP): ChildFold<T> {
  const aged = (row: T): boolean => {
    const state = subagentLifecycle(row, nowMs);
    return state.lifecycle === "closed" && nowMs - state.closedAt >= CLOSED_FOLD_AFTER_MS;
  };
  const sorted = orderChildren(rows, nowMs, rows.length);
  const kept = sorted.slice(0, cap);
  const all = sorted.filter(aged);
  return { shown: kept.filter((row) => !aged(row)), folded: kept.filter(aged), closed: all.length, latestClosedAt: all[0]?.lastProgressAt };
}

/** The counter row: `▸ 91 closed · latest 12 d`. */
export function foldCounterLabel(closed: number, latestClosedAt: number, nowMs: number): string {
  return `▸ ${closed} closed · latest ${Math.floor((nowMs - latestClosedAt) / 86_400_000)} d`;
}

/** Derived display name, never written back: `sub · <description> · <agentType>`. */
export function subagentDisplayName(
  meta: Readonly<{ description?: string | undefined; agentType?: string | undefined }>, id: string,
): string {
  return ["sub", meta.description || id.slice(0, 10), meta.agentType].filter(Boolean).join(" · ");
}
