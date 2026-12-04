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

  it("folds 91 children closed for 12 days into one counter and keeps the last day in view", () => {
    const day = 86_400_000;
    const old = Array.from({ length: 91 }, (_, index) => ({ id: `old${index}`, lastProgressAt: now - 12 * day - index * 1_000 }));
    const fold = foldAndAge([...old, { id: "today", lastProgressAt: minutes(120) }, { id: "live", lastProgressAt: minutes(1) }], now);
    expect(fold.shown.map((row) => row.id)).toEqual(["live", "today"]);
    expect(fold.folded).toHaveLength(62);
    expect(fold.folded[0]!.id).toBe("old0");
    expect(foldCounterLabel(fold.closed, fold.latestClosedAt!, now)).toBe("▸ 91 closed · latest 12 d");
    expect(foldAndAge([{ lastProgressAt: now - day + 1 }], now)).toMatchObject({ closed: 0, folded: [] });
  });

  it("derives a display name from the meta file, or from ten characters of the id", () => {
    expect(subagentDisplayName({ description: "Map the orchard", agentType: "Explore" }, "a0994bcaf3a0e3801")).toBe("sub · Map the orchard · Explore");
    expect(subagentDisplayName({}, "a0994bcaf3a0e3801")).toBe("sub · a0994bcaf3");
  });
});
