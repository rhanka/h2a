import { describe, expect, it } from "vitest";
import { reduceAccount } from "./account.js";
import { agyAccountObservations, agyResetOf } from "./account-agy.js";

// Fictitious agy output in the shapes the provider prints; no real account, error id or delay.
const T0 = Date.parse("2026-03-02T09:00:00.000Z");
const after = (ms: number): string => new Date(T0 + ms).toISOString();
const HOUR = 3_600_000;
const agyError = (short: string, code: number, status: string): string =>
  JSON.stringify({ short_error: short, status, error_code: code, code_kind: "http", retryable: false, error_id: "orchard-0001" });
const individual = agyError("RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3d2h.", 429, "RESOURCE_EXHAUSTED");
const thirdParty = agyError("RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Please switch to Gemini models. Resets in 156h32m24s.", 429, "RESOURCE_EXHAUSTED");
const disabled = agyError("PERMISSION_DENIED (code 403): This service has been disabled in this account for violation of Terms of Service.", 403, "PERMISSION_DENIED");
const read = (output: string) => agyAccountObservations(output, T0, "runs/orchard/output.log");

describe("pane-core account-agy", () => {
  it("reads both AGY_ERROR spellings, one limit per pool with its reset", () => {
    const observed = read(`thinking\nAGY_ERROR ${individual}\nmore output\nAGY_ERROR: ${thirdParty}\n`);
    expect(observed).toEqual([
      { key: "unknown", signal: "limit", window: "individual", resetsAt: after(74 * HOUR), observedAt: after(0), source: "agy-output", evidenceRef: "runs/orchard/output.log#L2" },
      { key: "unknown", signal: "limit", window: "third_party", resetsAt: after(156 * HOUR + 32 * 60_000 + 24_000), observedAt: after(0), source: "agy-output", evidenceRef: "runs/orchard/output.log#L4" },
    ]);
    expect(reduceAccount("unknown", observed, T0 + HOUR)).toMatchObject({ state: "exhausted", nextResetAt: after(74 * HOUR) });
    expect(reduceAccount("unknown", observed, T0 + 157 * HOUR)).toMatchObject({ state: "unknown", recheck: true });
  });

  it("reads the individual quota line that carries no 429, with an unknown reset", () => {
    const observed = read("error: Individual quota reached\n");
    expect(observed).toEqual([{ key: "unknown", signal: "limit", window: "individual", observedAt: after(0), source: "agy-output", evidenceRef: "runs/orchard/output.log#L1" }]);
    expect(reduceAccount("unknown", observed, T0 + 400 * HOUR)).toMatchObject({ state: "exhausted", nextResetAt: null });
    expect(read("API error: 429 quota exceeded. Resets in 90m.")[0]).toMatchObject({ signal: "limit", resetsAt: after(90 * 60_000) });
    expect(read("API error: 429 quota exceeded. Resets in 90m.")[0]).not.toHaveProperty("window");
  });

  it("reads the 403 disablement line as banned, above an exhausted pool", () => {
    const observed = read(`AGY_ERROR ${individual}\nAGY_ERROR: ${disabled}\n`);
    expect(observed.map((reading) => reading.signal)).toEqual(["limit", "banned"]);
    expect(reduceAccount("unknown", observed, T0 + 400 * HOUR).state).toBe("banned");
    const denied = agyError("PERMISSION_DENIED (code 403): The caller does not have permission on project orchard.", 403, "PERMISSION_DENIED");
    expect(read(`AGY_ERROR: ${denied}`)).toEqual([]);
  });

  it("rejoins a diagnostic wrapped by the terminal and reads nothing from prose or a partial chunk", () => {
    const wrapped = `AGY_ERROR ${individual}`.replace(/(.{80})/g, "$1\n");
    expect(wrapped.split("\n").length).toBeGreaterThan(2);
    expect(read(`${wrapped}\nAGY_ERROR: ${disabled}`).map((reading) => [reading.signal, reading.resetsAt])).toEqual([["limit", after(74 * HOUR)], ["banned", undefined]]);
    expect(read("The model said: error 429, RESOURCE_EXHAUSTED, Individual quota reached. Resets in 2h.")).toEqual([]);
    expect(read('AGY_ERROR {"short_error":"RESOURCE_EXHAUSTED (code 429): Resets in 2\nerror: unrelated failure')).toEqual([]);
    expect(agyResetOf("Individual quota reached.", T0)).toBeUndefined();
    expect(agyResetOf("Resets in 1.5h", T0)).toBe(after(1.5 * HOUR));
  });
});
