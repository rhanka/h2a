/**
 * Lot 4 (RULING session-proxy R6-R8, §7) — schedule inventory and persistence.
 *
 * RED contract: the CLI scheduler is session-only in memory (P5: CronCreate
 * tasks disappear when the session closes), so h2a keeps its own durable
 * inventory keyed by canonical session ID, captured BEFORE exit from a
 * verified scheduler observation — never reconstructed from conversation
 * prose. An unobservable or incomplete observation fails closed with
 * `schedule_state_unverified` and persists nothing; expiry and cancellation
 * are preserved as tombstones so a later lot never restores them. Inventory
 * only: no restoration, no input to any live session. Fictitious data only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  cancelScheduleTask,
  captureScheduleInventory,
  loadScheduleInventory,
  type ScheduleObservation,
} from "./schedule-inventory.js";

const NOW = 1_700_000_000_000;
const LOOP_PROMPT = "fictitious tick, reply TICK only";

const loopTask = {
  taskId: "task-loop-20m",
  schedule: "*/20 * * * *",
  timezone: "Europe/Paris",
  prompt: LOOP_PROMPT,
  expiresAt: NOW + 30 * 86_400_000,
  nextRunAt: NOW + 1_200_000,
};

const observation = (tasks: unknown[], extra: object = {}): ScheduleObservation => ({
  sessionId: "sess-1",
  complete: true,
  tasks,
  ...extra,
});

describe("Lot 4 — capture from a verified scheduler observation", () => {
  let dir: string;
  let registry: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "h2a-schedule-inventory-"));
    registry = join(dir, "schedules.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("persists the R7 fields keyed by canonical session ID and reloads them", () => {
    const captured = captureScheduleInventory(registry, observation([loopTask]), NOW);
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;
    expect(captured.inventory.sessionId).toBe("sess-1");
    expect(captured.inventory.revision).toBe(1);
    expect(captured.inventory.capturedAt).toBe(NOW);
    expect(captured.inventory.tasks).toEqual([
      {
        taskId: "task-loop-20m",
        sessionId: "sess-1",
        schedule: "*/20 * * * *",
        timezone: "Europe/Paris",
        prompt: LOOP_PROMPT,
        enabled: true,
        state: "active",
        expiresAt: NOW + 30 * 86_400_000,
        nextRunAt: NOW + 1_200_000,
        revision: 1,
      },
    ]);
    expect(loadScheduleInventory(registry, "sess-1", NOW)).toEqual(captured);
  });

  it("stores the registry owner-only (prompts are conversation data)", () => {
    captureScheduleInventory(registry, observation([loopTask]), NOW);
    expect(statSync(registry).mode & 0o777).toBe(0o600);
  });

  it("defaults absent timezone and dates to null, never to a guess", () => {
    const captured = captureScheduleInventory(
      registry,
      observation([{ taskId: "t1", schedule: "0 9 * * *", prompt: LOOP_PROMPT }]),
      NOW,
    );
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;
    expect(captured.inventory.tasks[0]).toMatchObject({
      timezone: null, expiresAt: null, nextRunAt: null, state: "active", enabled: true,
    });
  });

  it("an identical recapture is idempotent: same revision, entry unchanged", () => {
    const first = captureScheduleInventory(registry, observation([loopTask]), NOW);
    const again = captureScheduleInventory(registry, observation([loopTask]), NOW + 1000);
    expect(again.ok).toBe(true);
    if (!first.ok || !again.ok) return;
    expect(again.inventory.revision).toBe(first.inventory.revision);
    expect(again.inventory.tasks).toEqual(first.inventory.tasks);
    expect(again.inventory.capturedAt).toBe(NOW + 1000);
  });

  it("a changed task alone advances revision; untouched entries keep theirs", () => {
    const other = { ...loopTask, taskId: "task-other", schedule: "0 9 * * *" };
    captureScheduleInventory(registry, observation([loopTask, other]), NOW);
    const moved = captureScheduleInventory(
      registry,
      observation([{ ...loopTask, nextRunAt: NOW + 2_400_000 }, other]),
      NOW + 60_000,
    );
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    expect(moved.inventory.revision).toBe(2);
    const byId = new Map(moved.inventory.tasks.map((t) => [t.taskId, t]));
    expect(byId.get("task-loop-20m")?.revision).toBe(2);
    expect(byId.get("task-other")?.revision).toBe(1);
  });

  it("keeps sessions isolated inside one registry file", () => {
    captureScheduleInventory(registry, observation([loopTask]), NOW);
    captureScheduleInventory(
      registry,
      observation([{ ...loopTask, prompt: "fictitious other-session tick" }], { sessionId: "sess-2" }),
      NOW,
    );
    const one = loadScheduleInventory(registry, "sess-1", NOW);
    const two = loadScheduleInventory(registry, "sess-2", NOW);
    expect(one.ok && two.ok).toBe(true);
    if (!one.ok || !two.ok) return;
    expect(one.inventory.tasks[0]?.prompt).toBe(LOOP_PROMPT);
    expect(two.inventory.tasks[0]?.prompt).toBe("fictitious other-session tick");
  });

  it("a missing registry loads as an empty revision-0 inventory, not an error", () => {
    expect(loadScheduleInventory(registry, "sess-1", NOW)).toEqual({
      ok: true,
      inventory: { sessionId: "sess-1", revision: 0, capturedAt: null, tasks: [] },
    });
  });
});

describe("Lot 4 — unobservable schedules fail closed (§7 mandatory)", () => {
  let dir: string;
  let registry: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "h2a-schedule-inventory-"));
    registry = join(dir, "schedules.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("a null or absent observation is schedule_state_unverified and writes nothing", () => {
    expect(captureScheduleInventory(registry, null, NOW)).toEqual({
      ok: false, reason: "schedule_state_unverified",
    });
    expect(captureScheduleInventory(registry, undefined, NOW).ok).toBe(false);
    expect(existsSync(registry)).toBe(false);
  });

  it("an incomplete observation never persists a partial or empty inventory", () => {
    captureScheduleInventory(registry, observation([loopTask]), NOW);
    const partial = captureScheduleInventory(
      registry,
      observation([loopTask], { complete: false }),
      NOW + 1000,
    );
    expect(partial).toEqual({ ok: false, reason: "schedule_state_unverified" });
    const loaded = loadScheduleInventory(registry, "sess-1", NOW + 1000);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.inventory.revision).toBe(1);
    expect(loaded.inventory.tasks.map((t) => t.taskId)).toEqual(["task-loop-20m"]);
  });

  it("a missing task list or session id is unverified, never an empty capture", () => {
    for (const bad of [
      { sessionId: "sess-1", complete: true },
      { complete: true, tasks: [] },
      { sessionId: "  ", complete: true, tasks: [] },
      observation("not-an-array"),
    ]) {
      expect(captureScheduleInventory(registry, bad, NOW)).toEqual({
        ok: false, reason: "schedule_state_unverified",
      });
    }
    expect(existsSync(registry)).toBe(false);
  });

  it("a malformed task (no prompt, duplicate id, bad date) refuses the whole capture", () => {
    for (const tasks of [
      [{ taskId: "t1", schedule: "*/5 * * * *" }],
      [{ ...loopTask }, { ...loopTask }],
      [{ ...loopTask, expiresAt: "tomorrow" }],
      [{ ...loopTask, taskId: "" }],
      [{ ...loopTask, schedule: " " }],
    ]) {
      expect(captureScheduleInventory(registry, observation(tasks), NOW)).toEqual({
        ok: false, reason: "schedule_state_unverified",
      });
    }
    expect(existsSync(registry)).toBe(false);
  });

  it("a corrupt registry fails closed on load and is never overwritten by a capture", () => {
    writeFileSync(registry, "{not json", { mode: 0o600 });
    expect(loadScheduleInventory(registry, "sess-1", NOW)).toEqual({
      ok: false, reason: "schedule_state_unverified",
    });
    expect(captureScheduleInventory(registry, observation([loopTask]), NOW).ok).toBe(false);
    expect(loadScheduleInventory(registry, "sess-1", NOW).ok).toBe(false);
  });
});

describe("Lot 4 — expiry (§7 mandatory)", () => {
  let dir: string;
  let registry: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "h2a-schedule-inventory-"));
    registry = join(dir, "schedules.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("a task already expired at capture is stored expired and disabled", () => {
    const captured = captureScheduleInventory(
      registry,
      observation([{ ...loopTask, expiresAt: NOW - 1 }]),
      NOW,
    );
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;
    expect(captured.inventory.tasks[0]).toMatchObject({ state: "expired", enabled: false });
  });

  it("expiry is effective on load even when no new capture happens", () => {
    captureScheduleInventory(
      registry,
      observation([{ ...loopTask, expiresAt: NOW + 60_000 }]),
      NOW,
    );
    const later = loadScheduleInventory(registry, "sess-1", NOW + 60_000);
    expect(later.ok).toBe(true);
    if (!later.ok) return;
    expect(later.inventory.tasks[0]).toMatchObject({ state: "expired", enabled: false });
  });

  it("a still-listed task whose expiry passed becomes expired, per entry", () => {
    captureScheduleInventory(
      registry,
      observation([
        { ...loopTask, expiresAt: NOW + 1000 },
        { ...loopTask, taskId: "task-long", expiresAt: NOW + 86_400_000 },
      ]),
      NOW,
    );
    const after = captureScheduleInventory(
      registry,
      observation([
        { ...loopTask, expiresAt: NOW + 1000 },
        { ...loopTask, taskId: "task-long", expiresAt: NOW + 86_400_000 },
      ]),
      NOW + 2000,
    );
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    const byId = new Map(after.inventory.tasks.map((t) => [t.taskId, t]));
    expect(byId.get("task-loop-20m")).toMatchObject({ state: "expired", enabled: false });
    expect(byId.get("task-long")).toMatchObject({ state: "active", enabled: true });
  });
});

describe("Lot 4 — cancellation (§7 mandatory)", () => {
  let dir: string;
  let registry: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "h2a-schedule-inventory-"));
    registry = join(dir, "schedules.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("explicit cancellation tombstones the task and survives later captures", () => {
    captureScheduleInventory(registry, observation([loopTask]), NOW);
    const cancelled = cancelScheduleTask(registry, "sess-1", "task-loop-20m", NOW + 1000);
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.inventory.revision).toBe(2);
    expect(cancelled.inventory.tasks[0]).toMatchObject({
      state: "cancelled", enabled: false, revision: 2,
    });
    const recaptured = captureScheduleInventory(registry, observation([]), NOW + 2000);
    expect(recaptured.ok).toBe(true);
    if (!recaptured.ok) return;
    expect(recaptured.inventory.tasks).toHaveLength(1);
    expect(recaptured.inventory.tasks[0]).toMatchObject({ state: "cancelled", enabled: false });
  });

  it("cancelling an unknown task is refused without touching the registry", () => {
    captureScheduleInventory(registry, observation([loopTask]), NOW);
    expect(cancelScheduleTask(registry, "sess-1", "task-absent", NOW)).toEqual({
      ok: false, reason: "task-not-found",
    });
    const loaded = loadScheduleInventory(registry, "sess-1", NOW);
    expect(loaded.ok && loaded.inventory.revision === 1).toBe(true);
  });

  it("a task vanishing from a complete observation is cancelled, not dropped", () => {
    const other = { ...loopTask, taskId: "task-other", schedule: "0 9 * * *" };
    captureScheduleInventory(registry, observation([loopTask, other]), NOW);
    const shrunk = captureScheduleInventory(registry, observation([other]), NOW + 1000);
    expect(shrunk.ok).toBe(true);
    if (!shrunk.ok) return;
    const byId = new Map(shrunk.inventory.tasks.map((t) => [t.taskId, t]));
    expect(byId.get("task-loop-20m")).toMatchObject({ state: "cancelled", enabled: false });
    expect(byId.get("task-other")).toMatchObject({ state: "active", enabled: true });
  });

  it("a vanished task past its known expiry is expired, not cancelled", () => {
    captureScheduleInventory(
      registry,
      observation([{ ...loopTask, expiresAt: NOW + 1000 }]),
      NOW,
    );
    const after = captureScheduleInventory(registry, observation([]), NOW + 2000);
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.inventory.tasks[0]).toMatchObject({ state: "expired", enabled: false });
  });

  it("a disabled task is inventoried disabled, distinct from cancelled", () => {
    const captured = captureScheduleInventory(
      registry,
      observation([{ ...loopTask, enabled: false }]),
      NOW,
    );
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;
    expect(captured.inventory.tasks[0]).toMatchObject({ state: "disabled", enabled: false });
  });

  it("a natively cancelled task in the observation stays cancelled", () => {
    const captured = captureScheduleInventory(
      registry,
      observation([{ ...loopTask, cancelled: true }]),
      NOW,
    );
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;
    expect(captured.inventory.tasks[0]).toMatchObject({ state: "cancelled", enabled: false });
  });
});
