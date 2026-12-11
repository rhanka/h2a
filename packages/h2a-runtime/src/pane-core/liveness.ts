/**
 * Pane lane liveness: lane-specific process attribution and reconciliation.
 *
 * Ruling R1 (#797): the process inventory is the only authority on liveness —
 * the lane registry supplies identity, presence only metadata. A row is
 * attributed to a lane on its pid AND its incarnation (`/proc` start ticks) AND,
 * when both sides declare one, its session or worktree identity: never on cwd,
 * which six lanes can share, and never on a bare registry entry, which survives
 * its process.
 *
 * Staging area of `@sentropic/pane-core` (liveness). Pure and browser-safe: no
 * I/O and no import, so the file moves to the library unchanged — the collector
 * injects the inventory, the caller the clock.
 */

/** Reconciliation bound (R1): a confirmed dead lane leaves the active list within this delay. */
export const LANE_RECONCILE_INTERVAL_MS = 2_000;

/** One inventory row: a process the collector resolved from its argv, and its incarnation. */
export type LaneProcessRow = Readonly<{
  pid: number;
  /** `/proc/<pid>/stat` starttime, in clock ticks since boot: the proof of the incarnation. */
  startTimeTicks?: number | undefined;
  /** The agent CLI resolved from argv; absent for a shell, a supervisor or any unrelated process. */
  agent?: string | undefined;
  sessionId?: string | undefined;
  worktree?: string | undefined;
}>;

/** The collector's answer: `complete: false` means rows may be missing, which is never read as death. */
export type LaneProcessInventory = Readonly<{ complete: boolean; rows: readonly LaneProcessRow[] }>;

/**
 * A lane registry row. Identity fields stay `unknown` on purpose: the registry
 * is a durable store, so anything — an older writer, a hand-edited file — can
 * reach this function, and an unverifiable claim must land in `unverified`
 * rather than be trusted or crash the render.
 */
export type LaneClaim = Readonly<{
  id: string;
  pid?: unknown;
  startTimeTicks?: unknown;
  sessionId?: unknown;
  worktree?: unknown;
  closedAt?: unknown;
}>;

export type LaneUnverifiedReason = "incomplete-inventory" | "no-claim" | "no-incarnation" | "ambiguous-claim";

export type ReconciledLanes<T> = Readonly<{
  /** Verified live: the row's own process, same incarnation, still in the inventory. */
  active: T[];
  /** Confirmed dead, or already closed; `closedAt` is set once and never refreshed. */
  closed: (T & { closedAt: number })[];
  /** Attribution unavailable: excluded from the active list, never counted dead. */
  unverified: (T & { reason: LaneUnverifiedReason })[];
}>;

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isName = (value: unknown): value is string => typeof value === "string" && value.length > 0;
/** Declared on both sides and different: the row belongs to another identity, not to this lane. */
const conflicts = (row: unknown, lane: unknown): boolean => isName(row) && isName(lane) && row !== lane;

/** A shell, a supervisor, a `tail -f` or any unrelated process never establishes a lane's liveness. */
const claimsRow = (lane: LaneClaim, row: LaneProcessRow): boolean =>
  isName(row.agent) &&
  row.pid === lane.pid &&
  isCount(row.startTimeTicks) &&
  row.startTimeTicks === lane.startTimeTicks &&
  !conflicts(row.sessionId, lane.sessionId) &&
  !conflicts(row.worktree, lane.worktree);

/** `pid:starttime` — two lanes quoting it are one claim, and one claim attributes to neither. */
const incarnation = (lane: LaneClaim): string | undefined =>
  isCount(lane.pid) && isCount(lane.startTimeTicks) ? `${lane.pid}:${lane.startTimeTicks}` : undefined;

/**
 * Reconcile a lane list against one process inventory: what is provably alive is
 * active, what the inventory proves gone is closed, everything the inventory
 * cannot speak for is unverified. A row proves life even on an incomplete
 * inventory; an incomplete or failed one proves no death at all.
 */
export function reconcileLanes<T extends LaneClaim>(
  lanes: readonly T[],
  inventory: LaneProcessInventory | undefined,
  nowMs: number,
): ReconciledLanes<T> {
  const rows = (inventory?.rows ?? []).filter((row) => isName(row.agent));
  /** Lanes quoting one incarnation: neither of them may claim the row that carries it. */
  const contended = new Map<string, number>();
  for (const lane of lanes) {
    const key = isCount(lane.closedAt) ? undefined : incarnation(lane);
    if (key !== undefined) contended.set(key, (contended.get(key) ?? 0) + 1);
  }
  const reconciled: { active: T[]; closed: (T & { closedAt: number })[]; unverified: (T & { reason: LaneUnverifiedReason })[] } =
    { active: [], closed: [], unverified: [] };
  for (const lane of lanes) {
    const key = incarnation(lane);
    const unverified = (reason: LaneUnverifiedReason): void => void reconciled.unverified.push({ ...lane, reason });
    if (isCount(lane.closedAt)) reconciled.closed.push({ ...lane, closedAt: lane.closedAt });
    else if (!isCount(lane.pid)) unverified("no-claim");
    else if (key === undefined) unverified("no-incarnation");
    else if (rows.some((row) => claimsRow(lane, row))) {
      if ((contended.get(key) ?? 0) > 1) unverified("ambiguous-claim");
      else reconciled.active.push(lane);
    } else if (inventory === undefined || !inventory.complete) unverified("incomplete-inventory");
    else reconciled.closed.push({ ...lane, closedAt: nowMs });
  }
  return reconciled;
}
