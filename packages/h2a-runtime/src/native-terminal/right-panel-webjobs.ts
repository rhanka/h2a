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
export const isWebjobOrigin = (origin: string | undefined): boolean =>
  origin === "web-queue" || origin === "llm-mesh";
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

/* Ruling order, fitted to `budgetCols`: model/conductor/duration/marker drop first, the
   label truncates, then order drops before the badge; badge and order are never sliced. */
export function formatSubcontractedRow(child: WebjobRowChild, budgetCols: number): string {
  if (!(budgetCols > 0)) return "";
  const badge = child.externalState === undefined ? undefined : webjobStatusBadge(child.externalState, child.exitCode);
  const kept: Array<{ text: string; drop: number }> = [
    { text: "SUBCONTRACTED", drop: 4 },
    ...(child.order === undefined ? [] : [{ text: `#${child.order}`, drop: 6 }]),
    { text: child.label.slice(0, Math.max(0, budgetCols - (child.order === undefined ? 0 : child.order.length + 2) - (badge === undefined ? 0 : badge.length + 1))), drop: 5 },
    ...(child.conductor === undefined ? [] : [{ text: `from:${child.conductor}`, drop: 2 }]),
    ...(child.model === undefined ? [] : [{ text: child.model, drop: 1 }]),
    ...(badge === undefined ? [] : [{ text: badge, drop: 7 }]),
    ...(child.durationMs === undefined ? [] : [{ text: formatWebjobDuration(child.durationMs), drop: 3 }]),
  ];
  const width = (): number => kept.reduce((sum, token) => sum + token.text.length, 0) + Math.max(0, kept.length - 1);
  while (kept.length > 1 && width() > budgetCols) {
    let worst = 0;
    for (let i = 1; i < kept.length; i += 1) if (kept[i]!.drop < kept[worst]!.drop) worst = i;
    kept.splice(worst, 1);
  }
  const text = kept.map((token) => token.text).join(" ");
  return text.length <= budgetCols ? text : kept[0]!.drop === 5 ? text.slice(0, budgetCols) : "";
}
