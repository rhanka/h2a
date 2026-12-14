import { describe, expect, it } from "vitest";
import { PANE_FIELD_SET, PANE_SCHEMA_VERSION, readPaneSnapshot, type PaneSessionV1, type PaneSnapshotV1 } from "./index.js";

const at = Date.UTC(2026, 1, 5, 12);
const lead: PaneSessionV1 = { ref: "orchard-cond", origin: "h2a-launched", lifecycle: "live", name: { text: "orchard-cond", source: "conforming" },
  role: "cond", activity: "working", lastProgressAt: "2026-02-05T11:59:00.000Z", activitySource: "hook" };
const child: PaneSessionV1 = { ref: "sub-a0994bcaf3", origin: "child", parentRef: "orchard-cond", lifecycle: "closed", closedAt: at - 60_000 };
const snapshot: PaneSnapshotV1 = { schemaVersion: PANE_SCHEMA_VERSION, tier: "named", generatedAt: at, sessions: [lead, child] };
const refusal = (value: unknown) => { const read = readPaneSnapshot(value); return read.ok ? "read" : read.reason; };

describe("pane-core schema", () => {
  it("reads a version 1 snapshot, keeps the fields a later minor adds, and draws a higher version read-only", () => {
    expect(PANE_FIELD_SET).toBe("pane-v1");
    expect(readPaneSnapshot(snapshot)).toEqual({ ok: true, snapshot, readOnly: false });
    const grown = { ...snapshot, fleet: { seats: 3 }, sessions: [{ ...lead, pruningHint: "kept" }] };
    expect(readPaneSnapshot(JSON.parse(JSON.stringify(grown)))).toEqual({ ok: true, snapshot: grown, readOnly: false });
    expect(readPaneSnapshot({ ...snapshot, schemaVersion: 2 })).toMatchObject({ ok: true, readOnly: true });
    expect([0, 1.5, "1", undefined].map((schemaVersion) => refusal({ ...snapshot, schemaVersion }))).toEqual(Array(4).fill("unsupported-version"));
  });

  it("names the refusal of a malformed snapshot", () => {
    expect([null, [snapshot], "pane"].map(refusal)).toEqual(Array(3).fill("not-a-snapshot"));
    expect(refusal({ ...snapshot, tier: "full" })).toBe("unknown-tier");
    expect([{ sessions: undefined }, { generatedAt: "noon" }].map((part) => refusal({ ...snapshot, ...part }))).toEqual(Array(2).fill("malformed-snapshot"));
    const bad = [{ ...lead, origin: "muse" }, { ...lead, ref: "" }, { ...child, closedAt: undefined }, { ...child, parentRef: 7 }, "row"];
    expect(bad.map((row) => refusal({ ...snapshot, sessions: [row] }))).toEqual(Array(bad.length).fill("malformed-session"));
    expect(refusal({ ...snapshot, sessions: [lead, { ...child, ref: lead.ref }] })).toBe("duplicate-ref");
  });
});
