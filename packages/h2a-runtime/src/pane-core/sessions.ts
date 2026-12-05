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

/** Derived display name, never written back: `sub · <description> · <agentType>`. */
export function subagentDisplayName(
  meta: Readonly<{ description?: string | undefined; agentType?: string | undefined }>, id: string,
): string {
  return ["sub", meta.description || id.slice(0, 10), meta.agentType].filter(Boolean).join(" · ");
}
