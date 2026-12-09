import { describe, expect, it } from "vitest";
import { reapCandidateReport } from "./wt-reap.js";
import type { LaneFactsV1, ReapLaneV1 } from "./wt-reap-types.js";

const NOW = 1_800_000_000_000;
const CLOSED = new Date(NOW - 7_200_000).toISOString();

const lane = (over: Partial<ReapLaneV1> = {}): ReapLaneV1 => ({
  laneId: "01FIXTURELANE0000000000000",
  worktreePath: "/fixture/repo/tmp/.h2a-tmp/fixture-lane/wt",
  branch: "feat/fixture-lane",
  closedAt: CLOSED,
  resumePossible: false,
  generation: 1,
  ...over,
});

const facts = (over: Partial<LaneFactsV1> = {}): LaneFactsV1 => ({
  nowMs: NOW,
  stopSentinel: false,
  keepLane: false,
  activeRefs: [],
  gitLockFiles: [],
  modifiedTracked: [],
  untracked: [],
  ignored: [],
  ...over,
});

describe("reapCandidateReport (dry-run only)", () => {
  it("reap is disabled by default and the report deletes nothing", () => {
    const report = reapCandidateReport([lane({})], facts({}), { env: {}, files: {} });
    expect(report.enabled).toBe(false);
    expect(report.reason).toBe("gate_absent");
    expect(report.applied).toBe(false);
    expect(report.rows).toEqual([
      {
        laneId: "01FIXTURELANE0000000000000",
        worktreePath: "/fixture/repo/tmp/.h2a-tmp/fixture-lane/wt",
        verdict: "eligible",
        manual: false,
        action: "dry_run",
      },
    ]);
  });

  it("an enabled gate still reports applied:false and every row is a dry_run", () => {
    const report = reapCandidateReport([lane({ laneId: "A" }), lane({ laneId: "B" })], facts({}), {
      env: {},
      files: {},
      gate: true,
    });
    expect(report.enabled).toBe(true);
    expect(report.reason).toBe("gate_open");
    expect(report.applied).toBe(false);
    expect(report.rows.every((row) => row.action === "dry_run")).toBe(true);
  });

  it("a .keep-lane blocks one lane and leaves the other lanes eligible", () => {
    const rows = reapCandidateReport([lane({ laneId: "A" }), lane({ laneId: "B", keepLane: true })], facts({}), {
      env: {},
      files: {},
      gate: true,
    }).rows;
    expect(rows.find((row) => row.laneId === "A")?.verdict).toBe("eligible");
    expect(rows.find((row) => row.laneId === "B")?.verdict).toBe("blocked_keep_lane");
  });

  it("the report carries the gate reason and the verdict detail of each refusal", () => {
    const report = reapCandidateReport([lane({})], facts({ modifiedTracked: ["src/a.ts"] }), {
      env: { H2A_REAP_DISABLE: "1" },
      files: {},
      gate: true,
    });
    expect(report.enabled).toBe(false);
    expect(report.reason).toBe("env_disabled");
    expect(report.rows[0]).toMatchObject({
      verdict: "blocked_dirty",
      manual: true,
      detail: "src/a.ts",
      action: "dry_run",
    });
  });

  it("a closed gate withholds authorization even from a row that is otherwise eligible", () => {
    const report = reapCandidateReport([lane({})], facts({}), { env: {}, files: {} });
    expect(report.enabled).toBe(false);
    expect(report.authorized).toBe(false);
    // The row is still rendered, but its verdict alone must never read as a green light.
    expect(report.rows[0]?.verdict).toBe("eligible");
  });

  it("only an open gate authorizes a reap, and each closed reason withholds it", () => {
    expect(reapCandidateReport([lane({})], facts({}), { env: {}, files: {}, gate: true }).authorized).toBe(
      true,
    );
    for (const closedInput of [
      { env: {}, files: {} },
      { env: { H2A_REAP_DISABLE: "1" }, files: {}, gate: true },
      { env: {}, files: { "REAP-DISABLED": true }, gate: true },
    ]) {
      const report = reapCandidateReport([lane({})], facts({}), closedInput);
      expect(report.authorized).toBe(false);
      expect(report.authorized).toBe(report.enabled);
    }
  });

  it("an empty batch is an empty report, never a null", () => {
    const report = reapCandidateReport([], facts({}), { env: {}, files: {}, gate: true });
    expect(report.rows).toEqual([]);
    expect(report.applied).toBe(false);
  });
});
