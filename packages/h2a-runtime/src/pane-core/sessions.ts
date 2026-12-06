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

/** From this age on the counter states its latest closure in days. */
export const CLOSED_FOLD_AFTER_MS = 24 * 3_600_000;

export type ChildFold<T> = Readonly<{
  /** Default view: the live rows. */
  shown: T[];
  /** Closed rows listed behind the counter, within the cap. */
  folded: T[];
  /** Every closed row, listed or not. */
  closed: number;
  latestClosedAt?: number | undefined;
}>;

/** Fold and age: one counter per parent stands for every closed child, whatever its age. */
export function foldAndAge<T extends SubagentEvidence>(rows: readonly T[], nowMs: number, cap = PANE_CHILD_CAP): ChildFold<T> {
  const aged = (row: T): boolean => subagentLifecycle(row, nowMs).lifecycle === "closed";
  const sorted = orderChildren(rows, nowMs, rows.length);
  const kept = sorted.slice(0, cap);
  const all = sorted.filter(aged);
  return { shown: kept.filter((row) => !aged(row)), folded: kept.filter(aged), closed: all.length, latestClosedAt: all[0]?.lastProgressAt };
}

/** `91 closed · latest 12 d`, the age in minutes under an hour and in hours under a day. */
export function closedFoldSummary(closed: number, latestClosedAt: number, nowMs: number): string {
  const age = Math.max(0, nowMs - latestClosedAt);
  const [unit, name] = age < 3_600_000 ? [60_000, "min"] : age < CLOSED_FOLD_AFTER_MS ? [3_600_000, "h"] : [CLOSED_FOLD_AFTER_MS, "d"];
  return `${closed} closed · latest ${Math.floor(age / unit)} ${name}`;
}

/** The counter row: `▸ 91 closed · latest 12 d`. */
export function foldCounterLabel(closed: number, latestClosedAt: number, nowMs: number): string {
  return `▸ ${closedFoldSummary(closed, latestClosedAt, nowMs)}`;
}

/** Derived display name, never written back: `sub · <description> · <agentType>`. */
export function subagentDisplayName(
  meta: Readonly<{ description?: string | undefined; agentType?: string | undefined }>, id: string,
): string {
  return ["sub", meta.description || id.slice(0, 10), meta.agentType].filter(Boolean).join(" · ");
}
