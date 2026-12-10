import { describe, expect, it } from "vitest";
import {
  CLOSED_FOLD_AFTER_MS,
  PANE_CHILD_CAP,
  SUBAGENT_HIDE_AFTER_MS,
  SUBAGENT_IDLE_CLOSE_MS,
  SUBAGENT_PURGE_AFTER_MS,
  foldAndAge,
  foldCounterLabel,
  orderChildren,
  subagentDisplayName,
  subagentLifecycle,
} from "./sessions.js";

const now = Date.UTC(2026, 1, 5, 12);
const minutes = (count: number) => now - count * 60_000;
const hours = (count: number) => now - count * 3_600_000;

describe("pane-core sessions", () => {
  it("closes a subagent on its result or after ten idle minutes", () => {
    expect(subagentLifecycle({ lastProgressAt: minutes(9) }, now)).toEqual({ lifecycle: "live" });
    expect(subagentLifecycle({ lastProgressAt: minutes(10) }, now)).toEqual({ lifecycle: "closed", closedAt: now });
    expect(subagentLifecycle({ lastProgressAt: minutes(1), resultSeen: true }, now)).toEqual({ lifecycle: "closed", closedAt: minutes(1) });
    expect(SUBAGENT_IDLE_CLOSE_MS).toBe(10 * 60_000);
  });

  it("orders live rows first, then by recency, and caps after the sort", () => {
    const rows = [
      { id: "closed-recent", lastProgressAt: minutes(1), resultSeen: true },
      { id: "closed-old", lastProgressAt: minutes(900) },
      { id: "live-slow", lastProgressAt: minutes(8) },
      { id: "live-fresh", lastProgressAt: minutes(2) },
    ];
    expect(orderChildren(rows, now).map((row) => row.id)).toEqual(["live-fresh", "live-slow", "closed-recent", "closed-old"]);
    expect(orderChildren(rows, now, 2).map((row) => row.id)).toEqual(["live-fresh", "live-slow"]);
  });

  it("orders closed rows by closure time, not by last progress", () => {
    const rows = [
      { id: "result", lastProgressAt: minutes(20), resultSeen: true },
      { id: "idle", lastProgressAt: minutes(25) },
    ];
    expect(orderChildren(rows, now).map((row) => row.id)).toEqual(["idle", "result"]);
  });

  it("hides a closed child from the tree thirty minutes after its closure", () => {
    const rows = [
      { id: "live", lastProgressAt: minutes(2) },
      { id: "young", lastProgressAt: minutes(29), resultSeen: true },
      { id: "edge", lastProgressAt: minutes(30), resultSeen: true },
    ];
    const fold = foldAndAge(rows, now);
    expect(fold.shown.map((row) => row.id)).toEqual(["live"]);
    expect(fold.folded.map((row) => row.id)).toEqual(["young"]);
    expect(fold.closed).toBe(2);
    expect(fold.latestClosedAt).toBe(minutes(29));
    expect(SUBAGENT_HIDE_AFTER_MS).toBe(30 * 60_000);
  });

  it("hides an idle-closed child thirty minutes after its closure, not after its last progress", () => {
    const young = foldAndAge([{ id: "idle-39m", lastProgressAt: minutes(39) }], now);
    expect(young.folded.map((row) => row.id)).toEqual(["idle-39m"]);
    expect(young.closed).toBe(1);
    expect(young.latestClosedAt).toBe(minutes(29));
    const edge = foldAndAge([{ id: "idle-40m", lastProgressAt: minutes(40) }], now);
    expect(edge.folded).toEqual([]);
    expect(edge.closed).toBe(1);
    expect(edge.latestClosedAt).toBe(minutes(30));
  });

  it("bases the latest closure on closedAt across result and idle closures", () => {
    const rows = [
      { id: "result", lastProgressAt: minutes(20), resultSeen: true },
      { id: "idle", lastProgressAt: minutes(25) },
    ];
    const fold = foldAndAge(rows, now);
    expect(fold.closed).toBe(2);
    expect(fold.latestClosedAt).toBe(minutes(15));
    expect(foldCounterLabel(fold.closed, fold.latestClosedAt!, now)).toBe("▸ 2 closed · latest 15 min");
  });

  it("stands one counter line for the closed children it no longer lists", () => {
    const rows = [
      { id: "live", lastProgressAt: minutes(1) },
      { id: "closed-45m", lastProgressAt: minutes(45) },
      { id: "closed-3h", lastProgressAt: hours(3) },
    ];
    const fold = foldAndAge(rows, now);
    expect(fold.shown.map((row) => row.id)).toEqual(["live"]);
    expect(fold.folded).toEqual([]);
    expect(foldCounterLabel(fold.closed, fold.latestClosedAt!, now)).toBe("▸ 2 closed · latest 35 min");
  });

  it("purges a closed child from the projection six hours after its closure", () => {
    const recent = minutes(6 * 60 - 1);
    const kept = { id: "kept", lastProgressAt: minutes(6 * 60 - 1 + 10) };
    const edge = { id: "edge", lastProgressAt: minutes(6 * 60 + 10) };
    const old = { id: "old", lastProgressAt: hours(7) };
    expect(foldAndAge([kept, edge, old], now)).toMatchObject({ shown: [], folded: [], closed: 1, latestClosedAt: recent });
    expect(foldAndAge([old], now))
      .toMatchObject({ shown: [], folded: [], closed: 0, latestClosedAt: undefined });
    expect(foldAndAge([{ id: "kept-result", lastProgressAt: recent, resultSeen: true }], now))
      .toMatchObject({ shown: [], folded: [], closed: 1, latestClosedAt: recent });
    expect(foldAndAge([{ id: "edge-result", lastProgressAt: hours(6), resultSeen: true }], now))
      .toMatchObject({ shown: [], folded: [], closed: 0, latestClosedAt: undefined });
    expect(SUBAGENT_PURGE_AFTER_MS).toBe(6 * 3_600_000);
  });

  it("never hides a live child, whatever the age of its neighbours", () => {
    const young = Array.from({ length: 63 }, (_, index) => ({ id: `young${index}`, lastProgressAt: minutes(11) + index }));
    const purged = Array.from({ length: 63 }, (_, index) => ({ id: `purged${index}`, lastProgressAt: hours(7) + index }));
    const live = { id: "live", lastProgressAt: minutes(1) };
    const fold = foldAndAge([...purged, ...young, live], now);
    expect(fold.shown.map((row) => row.id)).toEqual(["live"]);
    expect(fold.folded).toHaveLength(63);
    expect(fold.closed).toBe(63);
    expect(foldAndAge([{ id: "fresh", lastProgressAt: minutes(9) }], now)).toMatchObject({ shown: [{ id: "fresh" }], closed: 0 });
  });

  it("never caps a live child out, even past the per-parent cap", () => {
    const liveCount = PANE_CHILD_CAP + 5;
    const live = Array.from({ length: liveCount }, (_, index) => ({ id: `live${index}`, lastProgressAt: minutes(1) - index * 1000 }));
    const fold = foldAndAge(live, now);
    expect(fold.shown).toHaveLength(liveCount);
    expect(fold.closed).toBe(0);
    const small = foldAndAge([...live.slice(0, 3), { id: "young", lastProgressAt: minutes(20) }], now, 2);
    expect(small.shown.map((row) => row.id)).toEqual(["live0", "live1", "live2"]);
    expect(small.folded).toEqual([]);
    expect(small.closed).toBe(1);
  });

  it("names the counter in minutes, hours or days by its latest closure", () => {
    const day = 86_400_000;
    const label = (ageMs: number) => foldCounterLabel(3, now - ageMs, now);
    expect([label(10 * 60_000), label(3_599_999), label(3_600_000), label(day - 1), label(day), label(12 * day)]).toEqual([
      "▸ 3 closed · latest 10 min", "▸ 3 closed · latest 59 min", "▸ 3 closed · latest 1 h",
      "▸ 3 closed · latest 23 h", "▸ 3 closed · latest 1 d", "▸ 3 closed · latest 12 d",
    ]);
    expect(CLOSED_FOLD_AFTER_MS).toBe(day);
  });

  it("derives a display name from the meta file, or from ten characters of the id", () => {
    expect(subagentDisplayName({ description: "Map the orchard", agentType: "Explore" }, "a0994bcaf3a0e3801")).toBe("sub · Map the orchard · Explore");
    expect(subagentDisplayName({}, "a0994bcaf3a0e3801")).toBe("sub · a0994bcaf3");
  });
});
