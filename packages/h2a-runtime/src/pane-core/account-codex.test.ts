import { describe, expect, it } from "vitest";
import { reduceAccount } from "./account.js";
import { codexAccountObservations, codexLimitResetOf, windowKindOfMinutes } from "./account-codex.js";

// Fictitious rollout lines in the shape Codex 0.171.0 writes; no real account, id or usage figure.
const RESET = Date.parse("2026-12-10T11:06:00.000Z") / 1000; // 10 December 06:06 EST
const tokenCount = (at: string, primary: unknown, secondary: unknown = null): string => JSON.stringify({
  timestamp: at, type: "event_msg",
  payload: { type: "token_count", info: { total_token_usage: { total_tokens: 1200 } }, rate_limits: { limit_id: "codex", limit_name: null, primary, secondary, plan_type: "orchard" } },
});
const weekly = (used: number): unknown => ({ used_percent: used, window_minutes: 10_080, resets_at: RESET });
const SENTENCE = "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 10th, 2026 6:06 AM.";
const closing = (at: string, message = SENTENCE): string => JSON.stringify({
  timestamp: at, type: "event_msg", payload: { type: "task_complete", turn_id: "turn-orchard", error: { message, codex_error_info: "usage_limit_exceeded" } },
});
// The station that ran Codex; the sentence's wall clock is read in this zone, and read in no other.
const STATION = "America/New_York";
const clock = (iso: string | undefined): string | undefined => iso === undefined ? undefined : new Intl.DateTimeFormat("en-US", { timeZone: STATION, hourCycle: "h23", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).format(new Date(iso));

describe("pane-core account-codex", () => {
  it("reads the station sample: weekly window at 100 %, reset 10 December 06:06, said once", () => {
    const rollout = [tokenCount("2026-12-04T22:58:00.000Z", weekly(62)), '{"timestamp":"2026-12-04T23:00:00.000Z","type":"response_item","payload":{"type":"message"}}',
      tokenCount("2026-12-04T23:05:00.000Z", weekly(100)), closing("2026-12-04T23:05:01.000Z")].join("\n");
    const observed = codexAccountObservations(rollout, "sessions/rollout-orchard.jsonl");
    expect(observed).toEqual([{ key: "codex", signal: "usage", window: "weekly", usedPercent: 100, resetsAt: "2026-12-10T11:06:00.000Z",
      observedAt: "2026-12-04T23:05:00.000Z", source: "codex-rollout", evidenceRef: "sessions/rollout-orchard.jsonl#2026-12-04T23:05:00.000Z" }]);
    const state = reduceAccount("codex", observed, Date.parse("2026-12-05T02:00:00.000Z"));
    expect(state).toMatchObject({ state: "exhausted", nextResetAt: "2026-12-10T11:06:00.000Z", windows: [{ kind: "weekly", usedPercent: 100 }] });
    expect(reduceAccount("codex", observed, Date.parse("2026-12-10T11:07:00.000Z"))).toMatchObject({ state: "unknown", recheck: true });
  });

  it("falls back to the limit sentence when no window says 100 %, with the reset it gives", () => {
    const bare = codexAccountObservations([tokenCount("2026-12-04T23:05:00.000Z", null), closing("2026-12-04T23:05:01.000Z")].join("\n"), "r", { timeZone: STATION });
    expect(bare).toHaveLength(1);
    expect(bare[0]).toMatchObject({ key: "unknown", signal: "limit", observedAt: "2026-12-04T23:05:01.000Z" });
    expect(bare[0]?.resetsAt).toBe("2026-12-10T11:06:00.000Z"); // 06:06 in New York is 11:06 UTC.
    const zoneless = codexAccountObservations([tokenCount("2026-12-04T23:05:00.000Z", null), closing("2026-12-04T23:05:01.000Z")].join("\n"), "r");
    expect(zoneless[0]).not.toHaveProperty("resetsAt"); // Without the station's timezone, no reset is invented.
    const late = codexAccountObservations([tokenCount("2026-12-04T23:00:00.000Z", weekly(96)), closing("2026-12-04T23:05:01.000Z")].join("\n"), "r", { timeZone: STATION });
    expect(late.map((reading) => [reading.key, reading.signal])).toEqual([["codex", "usage"], ["codex", "limit"]]);
    expect(reduceAccount("codex", late, Date.parse("2026-12-05T02:00:00.000Z")).state).toBe("exhausted");
    expect(late[1]?.resetsAt).toBe("2026-12-10T11:06:00.000Z"); // The sentence's reset, read in the station's zone.
    const earlier = [closing("2026-12-04T22:00:00.000Z"), tokenCount("2026-12-04T23:00:00.000Z", weekly(4))].join("\n");
    expect(reduceAccount("codex", codexAccountObservations(earlier, "r"), Date.parse("2026-12-05T02:00:00.000Z")).state).toBe("ok");
  });

  it("keeps the measured resets_at over the sentence, and dates the sentence only in the station's timezone", () => {
    const measured = codexAccountObservations([tokenCount("2026-12-04T23:00:00.000Z", weekly(96)), tokenCount("2026-12-04T23:05:00.000Z", { used_percent: 100, window_minutes: 300, resets_at: RESET }),
      closing("2026-12-04T23:05:01.000Z", "You’ve hit your usage limit. Try again at Dec 9th, 2026 6:06 AM.")].join("\n"), "r", { timeZone: STATION });
    expect(measured.map((reading) => reading.resetsAt)).toEqual(["2026-12-10T11:06:00.000Z"]);
    const zoneless = codexAccountObservations([tokenCount("2026-12-04T23:05:00.000Z", null), closing("2026-12-04T23:05:01.000Z")].join("\n"), "r");
    expect(zoneless[0]).not.toHaveProperty("resetsAt");
    const paris = codexAccountObservations([tokenCount("2026-12-04T23:05:00.000Z", null), closing("2026-12-04T23:05:01.000Z")].join("\n"), "r", { timeZone: "Europe/Paris" });
    expect(paris[0]?.resetsAt).toBe("2026-12-10T05:06:00.000Z");
    const unknownZone = codexAccountObservations([tokenCount("2026-12-04T23:05:00.000Z", null), closing("2026-12-04T23:05:01.000Z")].join("\n"), "r", { timeZone: "Mars/Olympus" });
    expect(unknownZone[0]).not.toHaveProperty("resetsAt");
  });

  it("names both windows, parses afternoon resets and keeps an unknown reset unknown", () => {
    const five = { used_percent: 93, window_minutes: 300, resets_at: RESET };
    const both = codexAccountObservations(`_minutes":10080},"secondary":null,"note":"rate_limits"}}}\n${tokenCount("2026-12-04T23:05:00.000Z", five, weekly(40))}\n`, "r");
    expect(both.map((reading) => [reading.window, reading.usedPercent])).toEqual([["five_hour", 93], ["weekly", 40]]);
    expect(reduceAccount("codex", both, Date.parse("2026-12-05T02:00:00.000Z")).state).toBe("near_limit");
    expect(windowKindOfMinutes(1440)).toBe("1440m");
    expect(clock(codexLimitResetOf("try again at Dec 9th, 2026 12:30 PM.", STATION))).toBe("12/9, 12:30");
    expect(codexLimitResetOf("try again at Dec 9th, 2026 12:30 PM.")).toBeUndefined();
    expect(clock(codexLimitResetOf("try again at Jan 1st, 2027 12:05 AM.", STATION))).toBe("1/1, 00:05");
    expect(codexLimitResetOf("Try again later.", STATION)).toBeUndefined();
    expect(codexAccountObservations(closing("2026-12-04T23:05:01.000Z", "You’ve hit your usage limit."), "r")[0]).not.toHaveProperty("resetsAt");
  });
});
