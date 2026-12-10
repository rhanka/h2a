/**
 * Increment 8 red-first suite: the pane hosts the recurring 5,000 ms expiry
 * sweep (RULING QA-5 §2, r2 §5.1.3, r3 §3.3).
 *
 * Every fixture is fictitious and every clock is a fake timer: nothing here
 * waits five real seconds, and no test writes outside its own scratch root.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PANE_WEBJOB_SWEEP_INTERVAL_MS,
  RightPanelController,
  type RightPanelSnapshot,
} from "./right-panel.js";
import {
  commitWebjob,
  jobIdFor,
  scopedKeyFor,
  webjobPaths,
  type ProcessIdentity,
} from "../subcontractors/webjobs.js";
import { createJournal } from "../subcontractors/webjobs-journal.js";

/* Scratch dir inside the package (never /tmp, never an overlay). */
const SCRATCH_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", ".test-scratch", "pane-webjobs-sweep");

const BOOT = "11111111-2222-4333-8444-555555555555";
const CONDUCTOR = "aaaaaaaa-1111-4111-8111-111111111111";
const T0 = Date.parse("2027-03-01T00:00:00.000Z");
const PROC: ProcessIdentity = { bootId: BOOT, pid: 48_000, pidStartTime: "91000" };

let root: string;

const at = (ms: number) => new Date(ms).toISOString();
const key = (offset = 0) => `${T0 + offset}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`;
const scoped = (value: string) => scopedKeyFor(CONDUCTOR, value);
/** The journal's events, parsed: assertions read fields, never byte order. */
const events = (): Record<string, unknown>[] =>
  readFileSync(webjobPaths(root).journal, "utf8").split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>);
const staleEvents = () => events().filter(event => event.event === "stale");

/**
 * One fictitious `enqueue`, written through the real locked commit path, which
 * also creates the journal (line-1 watermark) exactly as the CLI does. The
 * reporter is the fixture conductor itself, so the pane's read side needs no
 * enrolled key.
 */
function plantQueued(offset = 0): string {
  const keyValue = key(offset), jobId = jobIdFor(scoped(keyValue));
  const written = commitWebjob(root, { kind: "enqueue", key: keyValue, reporterUuid: CONDUCTOR,
    reporterKeyId: "fixture-key", authScope: "webjob.report", conductorUuid: CONDUCTOR, source: "web-queue",
    queue: "gemini-carbon", model: "gemini-carbon", label: "carbon-review", order: "0.07", proc: PROC },
  { nowMs: T0 + offset, clockMs: T0 + offset, bootId: BOOT,
    keyOwner: agentUuid => (agentUuid === CONDUCTOR ? "fixture-key" : undefined) });
  if (written.code !== 0) throw new Error(`fixture enqueue refused with ${written.code}`);
  return jobId;
}

/** A journal that exists but holds nothing to expire. */
function plantEmptyJournal(): void {
  const created = createJournal(root, T0);
  if (created.code !== 0 || !created.created) throw new Error("fixture journal refused");
}

const emptySnapshot = (): RightPanelSnapshot =>
  ({ workspaces: [], decisions: [], degraded: false }) as unknown as RightPanelSnapshot;

class FakeOut {
  columns = 100;
  rows = 30;
  readonly chunks: string[] = [];
  write(chunk: string): boolean {
    this.chunks.push(String(chunk));
    return true;
  }
}

/** A panel whose boot id is planted, so the fixture journal is this boot's. */
function panel(opts: {
  onSweep?: (root: string) => void;
  sweep?: (root: string, options: { nowMs: number; bootId: string | undefined }) => unknown;
  refresher?: { maybeRefresh(force?: boolean): Promise<RightPanelSnapshot> | undefined };
  webjobs?: boolean;
  /** A live boot id, so a test can prove the sweeper re-reads it per tick. */
  bootId?: () => string | undefined;
} = {}): RightPanelController {
  return new RightPanelController({
    stdout: new FakeOut(),
    snapshot: emptySnapshot(),
    bootId: opts.bootId ?? BOOT,
    ...(opts.webjobs === false ? {} : { webjobsRoot: root }),
    ...(opts.onSweep === undefined ? {} : { onWebjobSweep: opts.onSweep }),
    ...(opts.sweep === undefined ? {} : { sweepWebjobs: opts.sweep as never }),
    ...(opts.refresher === undefined ? {} : { refreshWebjobs: opts.refresher as never }),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  root = mkdtempSync(join(SCRATCH_ROOT, "s-"));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe("the pane hosts the 5,000 ms expiry sweep", () => {
  it("should expose the ruling's 5,000 ms cadence as the panel constant", () => {
    expect(PANE_WEBJOB_SWEEP_INTERVAL_MS).toBe(5_000);
  });

  it("should run one sweep after 5,000 ms of panel life, not before", async () => {
    const swept: number[] = [];
    const controller = panel({ onSweep: () => swept.push(Date.now()) });
    await Promise.resolve();
    expect(swept).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS - 1);
    expect(swept).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(swept).toHaveLength(1);
    controller.dispose();
  });

  it("should persist an absorbing stale for a dead pid on that first tick", async () => {
    const jobId = plantQueued();
    expect(staleEvents()).toHaveLength(0);

    const controller = panel();
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS);

    /* pid 48,000 does not exist on the fixture host and this boot is the
       journal's boot, so the sweep must have written exactly one `stale`. */
    const stale = staleEvents();
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({ scopedKey: scoped(key()), jobId, reason: "pid-dead" });
    controller.dispose();
  });

  it("should leave the journal untouched when nothing expired", async () => {
    plantEmptyJournal();
    const journal = webjobPaths(root).journal;
    const before = statSync(journal);
    const chunks: string[] = [];
    const controller = panel({
      sweep: (_root, options) => { chunks.push(JSON.stringify(options.nowMs)); return { code: 0, stale: 0 }; },
    });
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS * 3);
    const after = statSync(journal);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(chunks).toHaveLength(3);
    controller.dispose();
  });

  it("should refresh the projection incrementally only when stale was appended", async () => {
    const refreshes: (boolean | undefined)[] = [];
    const refresher = { maybeRefresh: (force?: boolean) => { refreshes.push(force); return undefined; } };
    plantQueued();

    const controller = panel({ refresher });
    /* The first tick appends the `stale` and forces exactly one refresh. */
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS);
    expect(refreshes).toEqual([true]);

    /* The `stale` is now on disk, so the next tick has nothing new to append
       and must not force another refresh. */
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS);
    expect(refreshes).toEqual([true]);
    controller.dispose();
  });

  it("should not refresh when the sweep appends nothing, even on a quiet journal", async () => {
    const refreshes: unknown[] = [];
    const refresher = { maybeRefresh: (force?: boolean) => { refreshes.push(force); return undefined; } };
    const controller = panel({ refresher });
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS * 2);
    expect(refreshes).toEqual([]);
    controller.dispose();
  });

  it("should keep a single sweep in flight when a tick outlives 5,000 ms", async () => {
    let peak = 0, started = 0;
    const controller = panel({
      sweep: () => {
        started += 1;
        peak = Math.max(peak, started);
        /* A sweep that never settles within the tick: the guard must skip. */
        return new Promise(() => undefined);
      },
    });
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS * 4);
    expect(started).toBe(1);
    expect(peak).toBe(1);
    controller.dispose();
  });

  it("should re-arm the guard once a sweep settles", async () => {
    let started = 0;
    const controller = panel({
      sweep: async () => { started += 1; },
    });
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS * 3);
    expect(started).toBe(3);
    controller.dispose();
  });

  it("should survive a throwing sweep and keep sweeping", async () => {
    let started = 0;
    const controller = panel({
      sweep: () => { started += 1; throw new Error("fictitious lock fault"); },
    });
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS * 2);
    expect(started).toBe(2);
    controller.dispose();
  });

  it("should unref its timer so an idle pane never holds the host open", () => {
    /* Real timers here on purpose: a fake timer has no `unref` to observe, so
       the assertion would only measure whatever this test injected itself. */
    vi.useRealTimers();
    const intervals: number[] = [];
    const realSetInterval = globalThis.setInterval;
    const timers: ReturnType<typeof setInterval>[] = [];
    const spy = vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
      intervals.push(ms ?? 0);
      const timer = realSetInterval(fn, ms);
      timers.push(timer);
      return timer;
    }) as never);
    try {
      const controller = panel();
      expect(intervals).toEqual([PANE_WEBJOB_SWEEP_INTERVAL_MS]);
      const timer = timers[0] as unknown as { hasRef(): boolean };
      expect(timer.hasRef(), "a live pane timer would hold the host process open").toBe(false);
      controller.dispose();
    } finally {
      spy.mockRestore();
    }
  });

  it("should clear the interval on dispose, stop and close", async () => {
    const swept: number[] = [];
    const controller = panel({ onSweep: () => swept.push(Date.now()) });
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    controller.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS * 2);
    expect(swept).toHaveLength(0);

    controller.start();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    controller.close();
    expect(vi.getTimerCount()).toBe(0);

    /* Re-start really sweeps again, then `dispose` stops it for good. */
    controller.start();
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS);
    expect(swept).toHaveLength(1);
    controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS * 2);
    expect(swept).toHaveLength(1);
  });

  it("should reopen the sweep when the pane is toggled back open", async () => {
    const swept: number[] = [];
    const controller = panel({ onSweep: () => swept.push(Date.now()) });
    expect(controller.isOpen(), "the fixture pane starts collapsed").toBe(false);

    /* Open, then collapse: the sweep stops with the pane. */
    controller.toggle();
    expect(controller.isOpen()).toBe(true);
    controller.toggle();
    expect(controller.isOpen()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    /* Reopen: it must come back, or a Ctrl toggle would kill it for good. */
    controller.toggle();
    expect(controller.isOpen()).toBe(true);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS);
    expect(swept).toHaveLength(1);
    controller.dispose();
  });

  it("should never refresh a pane after it was disposed, even with a sweep in flight", async () => {
    const refreshes: unknown[] = [];
    const refresher = { maybeRefresh: (force?: boolean) => { refreshes.push(force); return undefined; } };
    let settle: (value: { code: number; stale: number }) => void = () => undefined;
    const controller = panel({
      refresher,
      sweep: () => new Promise<{ code: number; stale: number }>(resolve => { settle = resolve; }),
    });

    /* One tick starts a sweep that is still in flight when the pane goes. */
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS);
    controller.dispose();
    /* The sweep settles AFTER the stop: it appended a `stale`, and the pane it
       belonged to is gone. A phantom refresh here repaints a dead pane. */
    settle({ code: 0, stale: 1 });
    await Promise.resolve();
    await Promise.resolve();

    expect(refreshes, "a disposed pane must never refresh").toEqual([]);
  });

  it("should read the boot id on every tick, not once at construction", async () => {
    const seen: (string | undefined)[] = [];
    let boot = BOOT as string | undefined;
    const controller = panel({
      bootId: () => boot,
      sweep: (_root, options) => { seen.push(options.bootId); return { code: 0, stale: 0 }; },
    });
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS * 2);
    /* A pane outlives a boot id revision: the next tick must see the new one,
       or every job is judged against a stale boot and misclassified. */
    boot = "99999999-8888-4777-8666-555555555555";
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS);
    expect(seen).toEqual([BOOT, BOOT, "99999999-8888-4777-8666-555555555555"]);
    controller.dispose();
  });

  it("should not sweep at all when the panel has no webjobs root", async () => {
    const swept: number[] = [];
    const controller = panel({ webjobs: false, onSweep: () => swept.push(Date.now()) });
    await vi.advanceTimersByTimeAsync(PANE_WEBJOB_SWEEP_INTERVAL_MS * 2);
    expect(swept).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    controller.dispose();
  });
});
