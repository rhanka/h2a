import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reduceAccount, type AccountObservationV1 } from "../account.js";
import { agyQuotaFileObservations, mergeAccountObservations, readAccountObservations, recordAccountObservations } from "./account-store.js";

const T0 = Date.parse("2026-03-02T09:00:00.000Z");
const iso = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();
const seen = (minute: number, fields: Partial<AccountObservationV1>): AccountObservationV1 =>
  ({ key: "orchard", signal: "usage", observedAt: iso(minute), source: "fixture", evidenceRef: `fixture:${minute}`, ...fields });
const WEEK = 7 * 24 * 60;
const dirs: string[] = [];
const scratch = (): string => { const dir = mkdtempSync(join(tmpdir(), "account-state-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("pane-core/node account-store", () => {
  it("keeps an observation after the session that saw it, in a private file", () => {
    const path = join(scratch(), "state", "h2a", "account-state.json");
    expect(readAccountObservations(path)).toEqual([]);
    recordAccountObservations(path, [seen(0, { window: "weekly", usedPercent: 100, resetsAt: iso(WEEK) })]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    recordAccountObservations(path, [seen(30, { key: "meadow", signal: "success" })]); // a later session, another account
    const kept = readAccountObservations(path);
    expect(reduceAccount("orchard", kept, T0 + 3 * 24 * 3_600_000)).toMatchObject({ state: "exhausted", nextResetAt: iso(WEEK), observedAt: iso(0) });
    expect(reduceAccount("orchard", kept, T0 + (WEEK + 1) * 60_000)).toMatchObject({ state: "unknown", recheck: true });
    expect(reduceAccount("meadow", kept, T0 + 3_600_000).state).toBe("ok");
  });

  it("holds one slot per account, signal and window, and reduces as the whole history does", () => {
    const history = [seen(0, { signal: "banned" }), seen(1, { window: "weekly", usedPercent: 40 }), seen(2, { window: "weekly", usedPercent: 100, resetsAt: iso(WEEK) }),
      seen(3, { window: "five_hour", usedPercent: 12 }), seen(4, { window: "five_hour", usedPercent: 95, resetsAt: iso(200) }), seen(5, { signal: "limit" })];
    const kept = mergeAccountObservations(history.slice(0, 3), history.slice(3));
    expect(kept.map((reading) => reading.evidenceRef)).toEqual(["fixture:0", "fixture:1", "fixture:2", "fixture:4", "fixture:5"]);
    for (const minute of [6, 201, WEEK + 1]) expect(reduceAccount("orchard", kept, T0 + minute * 60_000)).toEqual(reduceAccount("orchard", history, T0 + minute * 60_000));
  });

  it("drops what is not an observation and treats a foreign file as empty", () => {
    const path = join(scratch(), "account-state.json");
    const valid = seen(0, { signal: "limit", resetsAt: iso(60) });
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, observations: [valid, { ...valid, signal: "full" }, { ...valid, observedAt: "soon" }, { ...valid, resetsAt: "later", usedPercent: "9" }, null] }));
    expect(readAccountObservations(path)).toEqual([valid, { ...seen(0, { signal: "limit" }) }]);
    for (const foreign of [JSON.stringify({ schemaVersion: 2, observations: [valid] }), "{not json"]) { writeFileSync(path, foreign); expect(readAccountObservations(path)).toEqual([]); }
    expect(recordAccountObservations(path, [valid])).toEqual([valid]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ schemaVersion: 1, observations: [valid] });
  });

  it("reads agy's quota file as a source", () => {
    const path = join(scratch(), "agy-claude-quota.json");
    expect(agyQuotaFileObservations(path)).toEqual([]);
    writeFileSync(path, JSON.stringify({ status: "exhausted", observedAt: iso(0), resetsAt: iso(90), signature: "agy-claude:http-429" }));
    const observed = agyQuotaFileObservations(path);
    expect(observed).toEqual([{ key: "unknown", signal: "limit", observedAt: iso(0), resetsAt: iso(90), source: "agy-quota-file", evidenceRef: path }]);
    expect(reduceAccount("unknown", observed, T0 + 60_000)).toMatchObject({ state: "exhausted", nextResetAt: iso(90) });
  });
});
