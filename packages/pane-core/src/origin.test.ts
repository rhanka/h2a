import { describe, expect, it } from "vitest";
import { classifySessions, readPaneSnapshot, type OriginEvidenceV1 } from "./index.js";

const at = Date.UTC(2026, 1, 5, 12);
const processes = new Map([[300, 250], [250, 200], [400, 300], [510, 500], [700, 701], [701, 700]]);
const classify = (evidence: readonly OriginEvidenceV1[]) => classifySessions(evidence, (pid) => processes.get(pid));
const one = (row: OriginEvidenceV1) => classify([row])[0];

describe("pane-core origin classifier", () => {
  it("classifies a registry row by its attestation and its delegator link", () => {
    expect(one({ ref: "orchard-cond", registry: { attested: true } })).toEqual({ ref: "orchard-cond", origin: "h2a-launched", lifecycle: "live" });
    expect(one({ ref: "orchard-build", registry: { attested: true, delegatorRef: "orchard-cond" } }))
      .toEqual({ ref: "orchard-build", origin: "child", parentRef: "orchard-cond", lifecycle: "live" });
    expect(one({ ref: "enrolled", registry: { attested: false } })).toMatchObject({ origin: "external" });
    expect(one({ ref: "loop", registry: { attested: true, delegatorRef: "loop" } })).toEqual({ ref: "loop", origin: "h2a-launched", lifecycle: "live" });
  });

  it("hangs a subagent under its conversation, or under its parent agent when nested", () => {
    expect(one({ ref: "sub-a09", subagent: { conversationRef: "orchard-cond" } })).toMatchObject({ origin: "child", parentRef: "orchard-cond" });
    expect(one({ ref: "sub-b17", subagent: { conversationRef: "orchard-cond", parentAgentRef: "sub-a09" }, closedAt: at }))
      .toEqual({ ref: "sub-b17", origin: "child", parentRef: "sub-a09", lifecycle: "closed", closedAt: at });
  });

  it("hangs a lane under the nearest row above its process and leaves the rest external", () => {
    const rows = classify([
      { ref: "orchard-cond", registry: { attested: true }, pid: 200 },
      { ref: "lane-prune", pid: 300 },
      { ref: "lane-graft", pid: 400 },
      { ref: "walk-in", pid: 500 },
      { ref: "walk-in-helper", pid: 510 },
      { ref: "stray", pid: 900 },
      { ref: "cycle", pid: 700 },
      { ref: "no-process" },
    ]);
    expect(rows.map((row) => [row.ref, row.origin, row.parentRef])).toEqual([
      ["orchard-cond", "h2a-launched", undefined], ["lane-prune", "child", "orchard-cond"], ["lane-graft", "child", "lane-prune"],
      ["walk-in", "external", undefined], ["walk-in-helper", "child", "walk-in"], ["stray", "external", undefined],
      ["cycle", "external", undefined], ["no-process", "external", undefined],
    ]);
    expect(readPaneSnapshot({ schemaVersion: 1, tier: "coarse", generatedAt: at, sessions: rows })).toMatchObject({ ok: true, readOnly: false });
  });

  it("reads no process link for a row that has exited: its pid may belong to another process by now", () => {
    const rows = classify([{ ref: "ended-cond", registry: { attested: true }, pid: 200, closedAt: at }, { ref: "lane-prune", pid: 300 },
      { ref: "ended-lane", pid: 400, closedAt: at }]);
    expect(rows.map((row) => [row.ref, row.origin, row.parentRef])).toEqual([["ended-cond", "h2a-launched", undefined],
      ["lane-prune", "external", undefined], ["ended-lane", "external", undefined]]);
    expect(rows[2]).toEqual({ ref: "ended-lane", origin: "external", lifecycle: "closed", closedAt: at });
  });
});
