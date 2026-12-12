import { describe, expect, it } from "vitest";
import {
  DISPOSABLE_ALLOWLIST,
  MIN_CLOSED_AGE_MS,
  PROTECTED_IGNORED,
  type LaneFactsV1,
  type ReapGate,
  type ReapGateInput,
  type ReapLaneV1,
  type ReapVerdict,
  type ReapVerdictName,
} from "./wt-reap-types.js";

const lane: ReapLaneV1 = {
  laneId: "01FIXTURELANE0000000000000",
  worktreePath: "/fixture/repo/tmp/.h2a-tmp/fixture-lane/wt",
  branch: "feat/fixture-lane",
  closedAt: "2027-01-01T00:00:00.000Z",
  resumePossible: false,
  generation: 1,
};

const facts: LaneFactsV1 = {
  nowMs: 1_800_000_000_000,
  stopSentinel: false,
  keepLane: false,
  activeRefs: [],
  gitLockFiles: [],
  modifiedTracked: [],
  untracked: [],
  ignored: [],
};

describe("the shared type surface of the reap", () => {
  it("names every verdict of the closed classification", () => {
    const names: ReapVerdictName[] = [
      "eligible",
      "blocked_active",
      "blocked_locked",
      "blocked_crashed",
      "blocked_dirty",
      "blocked_untracked",
      "blocked_protected_ignored",
      "blocked_ignored_unlisted",
      "blocked_stop_sentinel",
      "blocked_keep_lane",
    ];
    expect(names).toHaveLength(10);
  });

  it("carries the manual flag on a verdict and leaves detail optional", () => {
    const withoutDetail: ReapVerdict = { verdict: "eligible", manual: false };
    const withDetail: ReapVerdict = { verdict: "blocked_dirty", manual: true, detail: "src/a.ts" };
    expect(withoutDetail.detail).toBeUndefined();
    expect(withDetail.detail).toBe("src/a.ts");
  });

  it("records a lane as the journal wrote it, .keep-lane optional", () => {
    expect(lane.generation).toBe(1);
    expect(lane.keepLane).toBeUndefined();
    const observed: ReapLaneV1 = { ...lane, branch: null, closedAt: null, keepLane: true };
    expect(observed.closedAt).toBeNull();
    expect(observed.branch).toBeNull();
  });

  it("records the eight observations the caller makes of a lane", () => {
    expect(Object.keys(facts).sort()).toEqual([
      "activeRefs",
      "gitLockFiles",
      "ignored",
      "keepLane",
      "modifiedTracked",
      "nowMs",
      "stopSentinel",
      "untracked",
    ]);
  });

  it("requires a gate input and allows the readiness gate and config dir to be absent", () => {
    const minimal: ReapGateInput = { env: {}, files: {} };
    expect(minimal.gate).toBeUndefined();
    expect(minimal.configDir).toBeUndefined();
  });

  it("states the four gate reasons, gate_open the only enabled one", () => {
    const open: ReapGate = { enabled: true, reason: "gate_open" };
    const closed: ReapGate[] = [
      { enabled: false, reason: "gate_absent" },
      { enabled: false, reason: "env_disabled" },
      { enabled: false, reason: "stop_sentinel" },
    ];
    expect(open.enabled).toBe(true);
    expect(closed.every((gate) => gate.enabled === false)).toBe(true);
    expect(closed.map((gate) => gate.reason)).toEqual([
      "gate_absent",
      "env_disabled",
      "stop_sentinel",
    ]);
  });
});

describe("the closed constants of the reap", () => {
  it("keeps the protected ignored list verbatim", () => {
    expect([...PROTECTED_IGNORED]).toEqual([
      ".env*",
      ".npmrc",
      "*.npmrc",
      "*.pem",
      "*.key",
      ".track*",
      ".h2a/overlays/*",
      "*.sqlite*",
      "*.db*",
    ]);
  });

  it("keeps the disposable allowlist verbatim", () => {
    expect([...DISPOSABLE_ALLOWLIST]).toEqual([
      "node_modules/",
      "dist/",
      "build/",
      ".turbo/",
      "coverage/",
      "*.tsbuildinfo",
    ]);
  });

  it("holds a closed lane for one hour of quiet", () => {
    expect(MIN_CLOSED_AGE_MS).toBe(3_600_000);
  });

  it("shares no pattern between the protected list and the allowlist", () => {
    const overlap = PROTECTED_IGNORED.filter((pattern) =>
      (DISPOSABLE_ALLOWLIST as readonly string[]).includes(pattern),
    );
    expect(overlap).toEqual([]);
  });
});
