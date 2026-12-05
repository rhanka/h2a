import { describe, expect, it } from "vitest";
import { foldAndAge, foldCounterLabel, orderChildren, subagentDisplayName, subagentLifecycle } from "./sessions.js";

const now = Date.UTC(2026, 1, 5, 12);
const minutes = (count: number) => now - count * 60_000;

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

  it("folds every closed child into one counter, whatever its age, and keeps the live rows in view", () => {
    const day = 86_400_000;
    const old = Array.from({ length: 91 }, (_, index) => ({ id: `old${index}`, lastProgressAt: now - 12 * day - index * 1_000 }));
    const fold = foldAndAge([...old, { id: "today", lastProgressAt: minutes(120) }, { id: "live", lastProgressAt: minutes(1) }], now);
    expect(fold.shown.map((row) => row.id)).toEqual(["live"]);
    expect(fold.folded).toHaveLength(63);
    expect(fold.folded.slice(0, 2).map((row) => row.id)).toEqual(["today", "old0"]);
    expect(foldCounterLabel(fold.closed, fold.latestClosedAt!, now)).toBe("▸ 92 closed · latest 2 h");
    expect(foldAndAge(old, now)).toMatchObject({ shown: [], closed: 91, latestClosedAt: now - 12 * day });
    expect(foldAndAge([{ lastProgressAt: minutes(9) }], now)).toMatchObject({ closed: 0, folded: [], latestClosedAt: undefined });
    const label = (ageMs: number) => foldCounterLabel(3, now - ageMs, now);
    expect([label(10 * 60_000), label(3_599_999), label(3_600_000), label(day - 1), label(day), label(12 * day)]).toEqual([
      "▸ 3 closed · latest 10 min", "▸ 3 closed · latest 59 min", "▸ 3 closed · latest 1 h",
      "▸ 3 closed · latest 23 h", "▸ 3 closed · latest 1 d", "▸ 3 closed · latest 12 d",
    ]);
  });

  it("derives a display name from the meta file, or from ten characters of the id", () => {
    expect(subagentDisplayName({ description: "Map the orchard", agentType: "Explore" }, "a0994bcaf3a0e3801")).toBe("sub · Map the orchard · Explore");
    expect(subagentDisplayName({}, "a0994bcaf3a0e3801")).toBe("sub · a0994bcaf3");
  });
});
