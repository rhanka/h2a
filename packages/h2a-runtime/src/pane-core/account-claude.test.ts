import { describe, expect, it } from "vitest";
import { reduceAccount } from "./account.js";
import { claudeAccountObservations, claudeWindowKind } from "./account-claude.js";

// Fictitious transcript lines in the shape Claude 2.1.337 writes; no real session, account or reset.
const at = (minute: number): string => new Date(Date.parse("2026-03-02T09:00:00.000Z") + minute * 60_000).toISOString();
const epoch = (minute: number): number => Date.parse(at(minute)) / 1000;
const turn = (minute: number, stop = "end_turn"): string => JSON.stringify({
  type: "assistant", timestamp: at(minute), sessionId: "session-orchard", message: { role: "assistant", model: "claude-orchard", stop_reason: stop, content: [] },
});
const refused = (minute: number, rateLimitType: string, resetMinute: number, status = "rejected"): string => JSON.stringify({
  type: "assistant", timestamp: at(minute), sessionId: "session-orchard", error: "rate_limit", isApiErrorMessage: true, apiErrorStatus: 429,
  message: { role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "You've hit your limit" }] },
  quotaLimits: { status, resetsAt: epoch(resetMinute), rateLimitType, overageStatus: "rejected", overageDisabledReason: "org_level_disabled", upgradePaths: ["orchard"] },
});
const now = (minute: number): number => Date.parse(at(minute));
const read = (...lines: string[]) => claudeAccountObservations(lines.join("\n"), "projects/orchard/session.jsonl");

describe("pane-core account-claude", () => {
  it("reads the window kind and the reset from quotaLimits", () => {
    const observed = read(turn(0), '{"type":"user","timestamp":"2026-03-02T09:01:00.000Z","message":{"role":"user","content":"assistant"}}', refused(2, "five_hour", 180));
    expect(observed).toEqual([
      { key: "unknown", signal: "limit", window: "five_hour", resetsAt: at(180), observedAt: at(2), source: "claude-transcript", evidenceRef: `projects/orchard/session.jsonl#${at(2)}` },
      { key: "unknown", signal: "success", observedAt: at(0), source: "claude-transcript", evidenceRef: `projects/orchard/session.jsonl#${at(0)}` },
    ]);
    expect(reduceAccount("unknown", observed, now(3))).toMatchObject({ state: "exhausted", nextResetAt: at(180), windows: [{ kind: "five_hour", resetsAt: at(180) }] });
    expect(reduceAccount("unknown", observed, now(181))).toMatchObject({ state: "unknown", recheck: true });
  });

  it("keeps the latest refusal per window and maps seven_day to weekly", () => {
    const observed = read(refused(1, "five_hour", 100), refused(2, "seven_day", 9000), refused(3, "five_hour", 200), refused(4, "seven_day_overage_included", 9000));
    expect(observed.map((reading) => [reading.window, reading.resetsAt])).toEqual([["five_hour", at(200)], ["weekly", at(9000)], ["seven_day_overage_included", at(9000)]]);
    expect(reduceAccount("unknown", observed, now(5))).toMatchObject({ state: "exhausted", nextResetAt: at(200) });
    expect(reduceAccount("unknown", observed, now(201))).toMatchObject({ state: "exhausted", nextResetAt: at(9000) });
    expect(claudeWindowKind("seven_day_opus")).toBe("seven_day_opus");
  });

  it("lets a later completed turn lift the refusal, and ignores what is not a refusal", () => {
    expect(reduceAccount("unknown", read(refused(1, "five_hour", 100), turn(7, "tool_use")), now(8)).state).toBe("ok");
    expect(reduceAccount("unknown", read(turn(0), refused(1, "five_hour", 100)), now(8)).state).toBe("exhausted");
    expect(read(refused(1, "five_hour", 100, "allowed_warning"))).toEqual([]);
    const noQuota = JSON.stringify({ type: "assistant", timestamp: at(1), error: "rate_limit", isApiErrorMessage: true, message: { stop_reason: "stop_sequence" } });
    const failed = JSON.stringify({ type: "assistant", timestamp: at(2), error: "server_error", isApiErrorMessage: true, message: { stop_reason: "tool_use" } });
    expect(read(noQuota, failed, `on":"assistant"}`, JSON.stringify({ type: "assistant", message: { stop_reason: "end_turn" } }))).toEqual([]);
    const bare = JSON.stringify({ type: "assistant", timestamp: at(3), error: "rate_limit", quotaLimits: { status: "rejected" } });
    expect(read(bare)).toEqual([{ key: "unknown", signal: "limit", observedAt: at(3), source: "claude-transcript", evidenceRef: `projects/orchard/session.jsonl#${at(3)}` }]);
  });
});
