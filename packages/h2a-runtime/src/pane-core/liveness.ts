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
  /** Boot identity: start ticks are relative to the boot, so they prove an incarnation only within one. */
  bootId?: string | undefined;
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
  bootId?: unknown;
  startTimeTicks?: unknown;
  sessionId?: unknown;
  worktree?: unknown;
  closedAt?: unknown;
  /** The incarnation (`boot:pid:starttime`) `closedAt` was recorded for. */
  closedIncarnation?: unknown;
}>;

export type LaneUnverifiedReason =
  | "incomplete-inventory" | "no-claim" | "no-incarnation" | "ambiguous-claim"
  | "no-association" | "unassociated" | "unproven-death";

export type ReconciledLanes<T> = Readonly<{
  /** Verified live: the row's own process, same incarnation, positively associated, still in the inventory. */
  active: Omit<T, "closedAt" | "closedIncarnation">[];
  /** Confirmed dead; `closedAt` is set once per incarnation and never refreshed. */
  closed: (Omit<T, "closedAt" | "closedIncarnation"> & { closedAt: number; closedIncarnation: string })[];
  /** Attribution unavailable: excluded from the active list, never counted dead. */
  unverified: (T & { reason: LaneUnverifiedReason })[];
}>;

const isPid = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isTicks = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isName = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** `boot:pid:starttime` — two lanes quoting it are one claim, and one claim attributes to neither. */
const incarnation = (lane: { pid?: unknown; bootId?: unknown; startTimeTicks?: unknown }): string | undefined =>
  isPid(lane.pid) && isTicks(lane.startTimeTicks) && isName(lane.bootId)
    ? `${lane.bootId}:${lane.pid}:${lane.startTimeTicks}`
    : undefined;

/** Positive association: every identity the lane declares is declared by the row too, and at least one is declared. */
const associated = (lane: LaneClaim, row: LaneProcessRow): boolean => {
  const declared = [[lane.sessionId, row.sessionId], [lane.worktree, row.worktree]].filter(([mine]) => isName(mine));
  return declared.length > 0 && declared.every(([mine, theirs]) => mine === theirs);
};

/**
 * Reconcile a lane list against one process inventory: what is provably alive is
 * active, what the inventory proves gone is closed, everything the inventory
 * cannot speak for is unverified. A verified live process wins over a recorded
 * `closedAt`; an incomplete or failed inventory proves no death at all, and
 * neither does a row of the lane's pid whose start information is unusable.
 */
export function reconcileLanes<T extends LaneClaim>(
  lanes: readonly T[],
  inventory: LaneProcessInventory | undefined,
  nowMs: number,
): ReconciledLanes<T> {
  const rows = inventory?.rows ?? [];
  /** Lanes quoting one incarnation: neither of them may claim the row that carries it. */
  const contended = new Map<string, number>();
  for (const lane of lanes) {
    const key = incarnation(lane);
    if (key !== undefined) contended.set(key, (contended.get(key) ?? 0) + 1);
  }
  const reconciled: { -readonly [K in keyof ReconciledLanes<T>]: ReconciledLanes<T>[K] } =
    { active: [], closed: [], unverified: [] };
  for (const lane of lanes) {
    const key = incarnation(lane);
    const unverified = (reason: LaneUnverifiedReason): void => void reconciled.unverified.push({ ...lane, reason });
    const samePid = rows.filter((row) => row.pid === lane.pid);
    const same = samePid.filter((row) => isName(row.agent) && incarnation(row) === key);
    if (key !== undefined && same.some((row) => associated(lane, row))) {
      if ((contended.get(key) ?? 0) > 1) unverified("ambiguous-claim");
      else {
        // Readmission: a stale closedAt must not outlive the proof of life.
        const { closedAt: _at, closedIncarnation: _inc, ...live } = lane;
        reconciled.active.push(live);
      }
    } else if (!isPid(lane.pid)) unverified("no-claim");
    else if (key === undefined) unverified("no-incarnation");
    else if (!isName(lane.sessionId) && !isName(lane.worktree)) unverified("no-association");
    else if (same.length > 0) unverified("unassociated");
    else if (samePid.some((row) => incarnation(row) === undefined && (isName(row.agent) || !isTicks(row.startTimeTicks)))) {
      // A non-agent row (shell, supervisor) that carries its start ticks is a settled fact: the pid is no agent CLI.
      unverified("unproven-death");
    }
    else if (inventory === undefined || !inventory.complete) unverified("incomplete-inventory");
    else {
      // A closedAt is reused only for the very incarnation it was recorded for.
      const kept = isCount(lane.closedAt) && lane.closedIncarnation === key;
      reconciled.closed.push({ ...lane, closedAt: kept ? lane.closedAt as number : nowMs, closedIncarnation: key });
    }
  }
  return reconciled;
}
