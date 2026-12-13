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
  if (evidence.resultSeen === true) return { lifecycle: "closed", closedAt: evidence.lastProgressAt };
  return nowMs - evidence.lastProgressAt >= SUBAGENT_IDLE_CLOSE_MS
    ? { lifecycle: "closed", closedAt: evidence.lastProgressAt + SUBAGENT_IDLE_CLOSE_MS }
    : { lifecycle: "live" };
}

/** Live rows first, then by recency — closure time for closed rows; the cap never drops a live row for an older closed one. */
export function orderChildren<T extends SubagentEvidence>(rows: readonly T[], nowMs: number, cap = PANE_CHILD_CAP): T[] {
  const live = (row: T): number => (subagentLifecycle(row, nowMs).lifecycle === "live" ? 1 : 0);
  const recency = (row: T): number => {
    const lifecycle = subagentLifecycle(row, nowMs);
    return lifecycle.lifecycle === "closed" ? lifecycle.closedAt : row.lastProgressAt;
  };
  return [...rows].sort((a, b) => live(b) - live(a) || recency(b) - recency(a)).slice(0, cap);
}

/** From this age on the counter states its latest closure in days. */
export const CLOSED_FOLD_AFTER_MS = 24 * 3_600_000;
/** A child closed for this long leaves the tree: only the counter still stands for it. */
export const SUBAGENT_HIDE_AFTER_MS = 30 * 60_000;
/** A child closed for this long leaves the projection: it is no longer even counted. */
export const SUBAGENT_PURGE_AFTER_MS = 6 * 3_600_000;

export type ChildFold<T> = Readonly<{
  /** Default view: the live rows. */
  shown: T[];
  /** Closed rows still young enough to be listed behind the counter, within the cap. */
  folded: T[];
  /** Every closed row still in the projection, listed or not. */
  closed: number;
  latestClosedAt?: number | undefined;
}>;

/**
 * Fold and age: one counter per parent stands for every closed child. A closed
 * child is listed for its first half hour, then hidden behind the counter, then
 * purged from the projection altogether — a parent never grows rows for hours.
 */
export function foldAndAge<T extends SubagentEvidence>(rows: readonly T[], nowMs: number, cap = PANE_CHILD_CAP): ChildFold<T> {
  const closedAtOf = (row: T): number | undefined => {
    const lifecycle = subagentLifecycle(row, nowMs);
    return lifecycle.lifecycle === "closed" ? lifecycle.closedAt : undefined;
  };
  /** Closed age in ms, `undefined` while live: a live row is never hidden, purged, nor counted closed. */
  const closedAge = (row: T): number | undefined => {
    const closedAt = closedAtOf(row);
    return closedAt === undefined ? undefined : nowMs - closedAt;
  };
  const projected = rows.filter((row) => {
    const age = closedAge(row);
    return age === undefined || age < SUBAGENT_PURGE_AFTER_MS;
  });
  const sorted = orderChildren(projected, nowMs, projected.length);
  const liveRows = sorted.filter((row) => closedAge(row) === undefined);
  const kept = sorted.slice(0, Math.max(cap, liveRows.length));
  const listed = kept.filter((row) => {
    const age = closedAge(row);
    return age !== undefined && age < SUBAGENT_HIDE_AFTER_MS;
  });
  const closedRows = sorted.filter((row) => closedAtOf(row) !== undefined);
  return {
    shown: liveRows,
    folded: listed,
    closed: closedRows.length,
    latestClosedAt: closedRows.length === 0 ? undefined : Math.max(...closedRows.map((row) => closedAtOf(row)!)),
  };
}

/** The counter row: `▸ 91 closed · latest 12 d`, the age in minutes under an hour and in hours under a day. */
export function foldCounterLabel(closed: number, latestClosedAt: number, nowMs: number): string {
  const age = Math.max(0, nowMs - latestClosedAt);
  const [unit, name] = age < 3_600_000 ? [60_000, "min"] : age < CLOSED_FOLD_AFTER_MS ? [3_600_000, "h"] : [CLOSED_FOLD_AFTER_MS, "d"];
  return `▸ ${closed} closed · latest ${Math.floor(age / unit)} ${name}`;
}

/** Derived display name, never written back: `sub · <description> · <agentType>`. */
export function subagentDisplayName(
  meta: Readonly<{ description?: string | undefined; agentType?: string | undefined }>, id: string,
): string {
  return ["sub", meta.description || id.slice(0, 10), meta.agentType].filter(Boolean).join(" · ");
}

function laneIdNumber(id: string): number {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  return (hash >>> 0) % 36 ** 6;
}

const laneIdText = (value: number): string => value.toString(36).padStart(6, "0");

export const paneLaneIdentifier = (id: string): string => laneIdText(laneIdNumber(id));

/** Short, display-only identifiers. An id in `allocated` keeps its value across refreshes; new ids take the next free one. */
export function paneLaneIdentifiers(ids: Iterable<string>, allocated = new Map<string, string>()): Map<string, string> {
  const used = new Set([...allocated.values()]);
  const result = new Map<string, string>();
  for (const id of [...new Set(ids)].sort()) {
    if (!allocated.has(id)) {
      let value = laneIdNumber(id);
      while (used.has(laneIdText(value))) value = (value + 1) % 36 ** 6;
      allocated.set(id, laneIdText(value));
      used.add(laneIdText(value));
    }
    result.set(id, allocated.get(id)!);
  }
  return result;
}
