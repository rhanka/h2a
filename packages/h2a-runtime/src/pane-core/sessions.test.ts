import { describe, expect, it } from "vitest";
import {
  CLOSED_FOLD_AFTER_MS,
  SUBAGENT_HIDE_AFTER_MS,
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
    expect(subagentLifecycle({ lastProgressAt: minutes(10) }, now)).toEqual({ lifecycle: "closed", closedAt: minutes(10) });
    expect(subagentLifecycle({ lastProgressAt: minutes(1), resultSeen: true }, now).lifecycle).toBe("closed");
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

  it("stands one counter line for the closed children it no longer lists", () => {
    const rows = [
      { id: "live", lastProgressAt: minutes(1) },
      { id: "closed-45m", lastProgressAt: minutes(45) },
      { id: "closed-3h", lastProgressAt: hours(3) },
    ];
    const fold = foldAndAge(rows, now);
    expect(fold.shown.map((row) => row.id)).toEqual(["live"]);
    expect(fold.folded).toEqual([]);
    expect(foldCounterLabel(fold.closed, fold.latestClosedAt!, now)).toBe("▸ 2 closed · latest 45 min");
  });

  it("purges a closed child from the projection six hours after its closure", () => {
    const recent = minutes(6 * 60 - 1);
    const rows = [
      { id: "recent", lastProgressAt: recent },
      { id: "edge", lastProgressAt: hours(6) },
      { id: "old", lastProgressAt: hours(7) },
    ];
    expect(foldAndAge(rows, now)).toMatchObject({ shown: [], folded: [], closed: 1, latestClosedAt: recent });
    expect(foldAndAge([{ id: "old", lastProgressAt: hours(7) }], now))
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
