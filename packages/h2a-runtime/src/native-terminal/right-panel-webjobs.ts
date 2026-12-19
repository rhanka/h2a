/**
 * The pane host of the recurring expiry sweep (RULING QA-5 §2, r2 §5.1.3,
 * r3 §3.3). Every five seconds, while the pane lives, one locked sweep persists
 * the absorbing `stale` events of jobs whose process died — a pane refresh
 * itself never mutates disk, and a sweep that cannot run is silent.
 */
import { readBootId } from "../proc-identity.js";
import { sweepExpiredWebjobs } from "../subcontractors/webjobs-proc.js";
import type { SweepResult } from "../subcontractors/webjobs-proc.js";
import type { ExternalJobState } from "../subcontractors/webjobs-schema.js";
import type { WebLaneRow, WebLaneUsage } from "../subcontractors/webjobs-lanes.js";
import { panelDisplayColumns } from "./right-panel.js";

/** The ruling's cadence: five seconds, not a test constant to drift. */
export const PANE_WEBJOB_SWEEP_INTERVAL_MS = 5_000;

export type PaneWebjobSweep = (root: string, options: { nowMs: number; bootId: string | undefined }) => unknown;
/** The refresher the pane already runs; only its forced pass is used here. */
export interface PaneWebjobRefresher { maybeRefresh(force?: boolean): Promise<unknown> | undefined }

function staleCount(swept: unknown): number {
  const count = (swept as Partial<SweepResult> | undefined)?.stale;
  return typeof count === "number" ? count : 0;
}

/**
 * One timer for the pane's life: a tick is a no-op while a sweep is in flight,
 * and an appended `stale` is the only thing that forces a refresh. Nothing runs
 * before the first interval (the pane is built on the attach path), and the boot
 * id is re-read per tick: a pane outlives the value it was built with.
 */
export class PaneWebjobSweeper {
  readonly #timer: ReturnType<typeof setInterval>;
  #inFlight = false;
  #disposed = false;

  constructor(opts: {
    root: string;
    nowMs: () => number;
    /** The boot id reader; absent means read the host's own. */
    bootId?: (() => string | undefined) | undefined;
    sweep?: PaneWebjobSweep | undefined;
    refresh?: PaneWebjobRefresher | undefined;
    onSweep?: ((root: string) => void) | undefined;
  }) {
    const sweep = opts.sweep ?? sweepExpiredWebjobs, refresh = opts.refresh;
    const tick = (): void => {
      if (this.#inFlight) return;
      this.#inFlight = true;
      opts.onSweep?.(opts.root);
      /* Best effort: a refused lock or an I/O fault never reaches the attach loop. */
      void Promise.resolve()
        .then(() => sweep(opts.root, { nowMs: opts.nowMs(), bootId: opts.bootId?.() ?? readBootId() }))
        .then(async (swept) => {
          if (this.#disposed || staleCount(swept) === 0) return;
          await refresh?.maybeRefresh(true);
        })
        .catch(() => undefined)
        .finally(() => { this.#inFlight = false; });
    };
    this.#timer = setInterval(tick, PANE_WEBJOB_SWEEP_INTERVAL_MS);
    /* An idle pane is never a reason for the host process to stay alive. */
    this.#timer.unref();
  }

  /** Stop the timer. `#inFlight` settles in its own `.finally`. */
  dispose(): void {
    clearInterval(this.#timer);
    this.#disposed = true;
  }
}

/* Inc 9 (QA-4 row 9): the SUBCONTRACTED row. Display only — no PTY binds. */
export const isWebjobOrigin = (origin: string | undefined): boolean => origin === "web-queue" || origin === "llm-mesh";
/** Activity reads the external state alone (r2 §4.1): `quota` is terminal. */
export const webjobIsActive = (state: ExternalJobState): boolean => state === "queued" || state === "running";
const CODED_BADGES: ReadonlySet<string> = new Set(["quota", "no-browser", "signin"]);
/** Status token, with its exit code where the ruling codes one (`quota (75)`). */
export function webjobStatusBadge(state: ExternalJobState, exitCode?: number): string {
  return CODED_BADGES.has(state) && exitCode !== undefined ? `${state} (${exitCode})` : state;
}
export type RightPanelWebjobMappedState = "pending" | "running" | "done" | "failed" | "unavailable";
const WEBJOB_MAPPED: Readonly<Record<ExternalJobState, RightPanelWebjobMappedState>> = {
  queued: "pending", running: "running", done: "done", quota: "failed", "no-browser": "unavailable",
  signin: "failed", incomplete: "failed", failed: "failed", stale: "unavailable",
  "no-model": "failed", "browser-down": "unavailable", "done-degraded": "done", "wrong-model": "failed",
};
/** r2 §4.1 presentation mapping onto the delegated-child state union. */
export const webjobMappedState = (state: ExternalJobState): RightPanelWebjobMappedState => WEBJOB_MAPPED[state];
/** The row's display slice of a delegated child (r1 §4, r2 §4.1). */
export interface WebjobRowChild {
  label: string; conductor?: string | undefined; model?: string | undefined; order?: string | undefined;
  externalState?: ExternalJobState | undefined; exitCode?: number | undefined; durationMs?: number | undefined;
}
/** `01m14s` clock: total minutes, seconds last; junk reads as zero. */
export function formatWebjobDuration(durationMs: number | undefined): string {
  const seconds = Math.max(0, Math.floor((Number.isFinite(durationMs) ? durationMs! : 0) / 1_000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}m${String(seconds % 60).padStart(2, "0")}s`;
}
/* Ruling order, fitted in display columns to `budgetCols`: model/conductor/duration/marker drop first, the label truncates, then order drops before the badge. Each incompressible token (order, badge) wider than the budget drops whole before the label budget is computed. Total fallback, so the row is never empty for budget >= 1: label alone truncated, then order alone ellipsized, then badge alone ellipsized, then the glyph "…"; the ellipsis marks the only slicing of an incompressible token. Budget 0 stays "". */
function truncateDisplayCols(text: string, cols: number): string {
  let out = "", used = 0;
  for (const ch of text) { const w = panelDisplayColumns(ch); if (used + w > cols) break; if (w === 0 && out === "") continue; out += ch; used += w; }
  return cols > 0 ? out : "";
}
function ellipsizeDisplayCols(text: string, cols: number): string {
  if (panelDisplayColumns(text) <= cols) return text;
  const head = cols > 1 ? truncateDisplayCols(text, cols - 1) : "";
  return head === "" ? "\u2026" : `${head}\u2026`;
}
export function formatSubcontractedRow(child: WebjobRowChild, budgetCols: number): string {
  if (!(budgetCols > 0)) return "";
  const rawBadge = child.externalState === undefined ? undefined : webjobStatusBadge(child.externalState, child.exitCode);
  const rawOrder = child.order === undefined ? undefined : `#${child.order}`;
  const badge = rawBadge !== undefined && panelDisplayColumns(rawBadge) > budgetCols ? undefined : rawBadge;
  const order = rawOrder !== undefined && panelDisplayColumns(rawOrder) > budgetCols ? undefined : rawOrder;
  const labelToken = { text: truncateDisplayCols(child.label, budgetCols - (order === undefined ? 0 : panelDisplayColumns(order) + 1) - (badge === undefined ? 0 : panelDisplayColumns(badge) + 1)), drop: 5 };
  const orderToken = order === undefined ? undefined : { text: order, drop: 6 };
  const kept: Array<{ text: string; drop: number }> = [
    { text: "SUBCONTRACTED", drop: 4 },
    ...(orderToken === undefined ? [] : [orderToken]),
    labelToken,
    ...(child.conductor === undefined ? [] : [{ text: `from:${child.conductor}`, drop: 2 }]),
    ...(child.model === undefined ? [] : [{ text: child.model, drop: 1 }]),
    ...(badge === undefined ? [] : [{ text: badge, drop: 7 }]),
    ...(child.durationMs === undefined ? [] : [{ text: formatWebjobDuration(child.durationMs), drop: 3 }]),
  ];
  const width = (): number => kept.reduce((sum, token) => sum + panelDisplayColumns(token.text), 0) + Math.max(0, kept.length - 1);
  while (kept.length > 1 && width() > budgetCols) {
    const worst = kept.reduce((min, token, i) => token.drop < kept[min]!.drop ? i : min, 0);
    const [dropped] = kept.splice(worst, 1);
    if (dropped === orderToken && !kept.includes(labelToken)) {
      /* The dropped order frees its columns: recompute the label into the space left, in its ruling place. */
      const labelText = truncateDisplayCols(child.label, budgetCols - kept.reduce((sum, token) => sum + panelDisplayColumns(token.text), 0) - kept.length);
      if (labelText.trim() !== "") kept.splice(worst, 0, { text: labelText, drop: 5 });
    }
  }
  const text = kept.map((token) => token.text).join(" ");
  const fitted = panelDisplayColumns(text) <= budgetCols ? text : kept[0]!.drop === 5 ? truncateDisplayCols(text, budgetCols) : "";
  if (fitted.trim() !== "") return fitted;
  for (const candidate of [truncateDisplayCols(child.label, budgetCols), ...(rawOrder === undefined ? [] : [ellipsizeDisplayCols(rawOrder, budgetCols)]), ...(rawBadge === undefined ? [] : [ellipsizeDisplayCols(rawBadge, budgetCols)])]) if (candidate.trim() !== "") return candidate;
  return truncateDisplayCols("\u2026", budgetCols);
}
/** Web lanes H2: the pane's lane block, one line per lane then one per (model, alias); empty ledger, no block. */
export function webLaneLines(projection: { lanes: readonly WebLaneRow[]; usage: readonly WebLaneUsage[] }): string[] {
  if (projection.lanes.length === 0 && projection.usage.length === 0) return [];
  return ["WEB LANES",
    ...projection.lanes.map(row => [row.lane, row.account, row.state, formatWebjobDuration(row.elapsedMs),
      ...(row.holdReason === null ? [] : [`hold:${row.holdReason}`])].join(" ")),
    ...projection.usage.map(item => `${item.model} ${item.account} 3h:${item.last3h} 24h:${item.last24h} cost:${item.cost}`)];
}
