import { describe, expect, it } from "vitest";
import { reduceAccount, type AccountObservationV1 } from "./account.js";

const T0 = Date.parse("2026-03-02T09:00:00.000Z");
const iso = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();
const seen = (minute: number, fields: Partial<AccountObservationV1>): AccountObservationV1 =>
  ({ key: "orchard", signal: "usage", observedAt: iso(minute), source: "fixture", evidenceRef: `fixture:${minute}`, ...fields });
const WEEK = 7 * 24 * 60;
const weeklyFull = seen(0, { window: "weekly", usedPercent: 100, resetsAt: iso(WEEK) });

describe("pane-core account", () => {
  it("reads a 100 % weekly window as exhausted, then unknown with a recheck once it has reset", () => {
    expect(reduceAccount("orchard", [weeklyFull], T0 + 60_000)).toEqual({
      key: "orchard", state: "exhausted", recheck: false, windows: [{ kind: "weekly", usedPercent: 100, resetsAt: iso(WEEK) }],
      nextResetAt: iso(WEEK), resetSoon: false, observedAt: iso(0), source: "fixture",
    });
    const afterReset = reduceAccount("orchard", [weeklyFull], T0 + (WEEK + 1) * 60_000);
    expect(afterReset).toMatchObject({ state: "unknown", recheck: true, nextResetAt: null });
    const fresh = [weeklyFull, seen(WEEK + 5, { window: "weekly", usedPercent: 3, resetsAt: iso(2 * WEEK) })];
    expect(reduceAccount("orchard", fresh, T0 + (WEEK + 6) * 60_000)).toMatchObject({ state: "ok", recheck: false, nextResetAt: iso(2 * WEEK) });
  });

  it("marks an exhausted account that resets within the station delay, and a window under 10 % left", () => {
    expect(reduceAccount("orchard", [weeklyFull], T0 + (WEEK - 20) * 60_000)).toMatchObject({ state: "exhausted", resetSoon: true });
    expect(reduceAccount("orchard", [weeklyFull], T0 + (WEEK - 20) * 60_000, { resetSoonMinutes: 10 }).resetSoon).toBe(false);
    const near = [seen(0, { window: "five_hour", usedPercent: 93, resetsAt: iso(120) }), seen(0, { window: "weekly", usedPercent: 40, resetsAt: iso(WEEK) })];
    expect(reduceAccount("orchard", near, T0 + 60_000)).toMatchObject({ state: "near_limit", nextResetAt: iso(120), resetSoon: false });
    expect(reduceAccount("orchard", [...near, weeklyFull], T0 + 60_000).state).toBe("exhausted");
  });

  it("holds a ban until a later success or an owner clear, above every other state", () => {
    const banned = [weeklyFull, seen(1, { signal: "banned" }), seen(2, { signal: "reauth_required" })];
    expect(reduceAccount("orchard", banned, T0 + WEEK * 2 * 60_000).state).toBe("banned");
    expect(reduceAccount("orchard", [...banned, seen(3, { signal: "cleared" })], T0 + 240_000).state).toBe("reauth_required");
    expect(reduceAccount("orchard", [weeklyFull, banned[1]!, seen(3, { signal: "cleared" })], T0 + 240_000).state).toBe("exhausted");
    expect(reduceAccount("orchard", [banned[1]!, seen(3, { signal: "cleared" })], T0 + 240_000)).toMatchObject({ state: "unknown", recheck: false });
    expect(reduceAccount("orchard", [banned[2]!], T0 + 240_000).state).toBe("reauth_required");
    expect(reduceAccount("orchard", [...banned, seen(5, { signal: "success" })], T0 + 360_000).state).toBe("ok");
  });

  it("keeps a limit message or a cooldown whose end is unknown, and unknown for an account never observed", () => {
    const limit = seen(0, { signal: "limit" });
    expect(reduceAccount("orchard", [limit], T0 + WEEK * 60_000)).toMatchObject({ state: "exhausted", nextResetAt: null, windows: [] });
    expect(reduceAccount("orchard", [limit, seen(9, { signal: "success" })], T0 + 600_000).state).toBe("ok");
    expect(reduceAccount("orchard", [seen(0, { signal: "cooldown" })], T0 + 60_000)).toMatchObject({ state: "cooldown", nextResetAt: null });
    const timed = [seen(0, { signal: "cooldown", resetsAt: iso(1) })];
    expect(reduceAccount("orchard", timed, T0 + 30_000)).toMatchObject({ state: "cooldown", nextResetAt: iso(1) });
    expect(reduceAccount("orchard", timed, T0 + 90_000)).toMatchObject({ state: "unknown", recheck: true });
    expect(reduceAccount("meadow", timed, T0)).toEqual({
      key: "meadow", state: "unknown", recheck: false, windows: [], nextResetAt: null, resetSoon: false, observedAt: null, source: null,
    });
  });
});
