/**
 * The pane host of the recurring expiry sweep (RULING QA-5 §2, r2 §5.1.3,
 * r3 §3.3). Every five seconds, while the pane lives, one locked sweep persists
 * the absorbing `stale` events of jobs whose process died — a pane refresh
 * itself never mutates disk, and a sweep that cannot run is silent.
 */
import { readBootId } from "../proc-identity.js";
import { sweepExpiredWebjobs } from "../subcontractors/webjobs-proc.js";
import type { SweepResult } from "../subcontractors/webjobs-proc.js";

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
    this.#timer.unref?.();
  }

  /** Stop the timer. `#inFlight` settles in its own `.finally`. */
  dispose(): void {
    clearInterval(this.#timer);
    this.#disposed = true;
  }
}
