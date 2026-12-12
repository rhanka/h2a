import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DISPOSABLE_ALLOWLIST,
  MIN_CLOSED_AGE_MS,
  PROTECTED_IGNORED,
  REAP_DISABLED_SENTINEL,
  type LaneFactsV1,
  type ReapLaneV1,
} from "./wt-reap-types.js";
import { classifyLane, reapEnabled } from "./wt-reap-core.js";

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

describe("reapEnabled (OFF by default, Q5 safeguard 1)", () => {
  it("reap is disabled by default", () => {
    expect(reapEnabled({ env: {}, files: {} })).toEqual({ enabled: false, reason: "gate_absent" });
  });

  it("H2A_REAP_DISABLE=1 disables an otherwise enabled reap", () => {
    expect(reapEnabled({ env: { H2A_REAP_DISABLE: "1" }, files: {} })).toEqual({
      enabled: false,
      reason: "env_disabled",
    });
    expect(reapEnabled({ env: { H2A_REAP_DISABLE: "0" }, files: {}, gate: true })).toEqual({
      enabled: true,
      reason: "gate_open",
    });
  });

  it("REAP-DISABLED file disables an otherwise enabled reap", () => {
    expect(reapEnabled({ env: {}, files: { [REAP_DISABLED_SENTINEL]: true }, gate: true })).toEqual({
      enabled: false,
      reason: "stop_sentinel",
    });
  });

  it("the sentinel name lives in 1a-i and is what reapEnabled keys on", () => {
    expect(REAP_DISABLED_SENTINEL).toBe("REAP-DISABLED");
    expect(reapEnabled({ env: {}, files: { [REAP_DISABLED_SENTINEL]: true }, gate: true })).toEqual({
      enabled: false,
      reason: "stop_sentinel",
    });
    expect(classifyLane(lane({}), facts({ stopSentinel: true })).detail).toBe(
      REAP_DISABLED_SENTINEL,
    );
  });

  it("without a config dir no disk probe happens, so a real sentinel cannot decide the gate", () => {
    // The suite probes `<root>/cfg/<sentinel>`. Were the default config dir ever
    // consulted, a real `REAP-DISABLED` on the machine would flip this to false.
    for (const env of [{}, { H2A_REAP_DISABLE: "0" }]) {
      expect(reapEnabled({ env, files: {}, gate: true })).toEqual({
        enabled: true,
        reason: "gate_open",
      });
    }
  });

  it("REAP-DISABLED present on disk wins over an open gate", () => {
    const root = mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT!, "wt-reap-core-sentinel-"));
    try {
      mkdirSync(join(root, "cfg"), { recursive: true });
      writeFileSync(join(root, "cfg", REAP_DISABLED_SENTINEL), "");
      expect(
        reapEnabled({ env: {}, files: {}, gate: true, configDir: join(root, "cfg") }),
      ).toEqual({ enabled: false, reason: "stop_sentinel" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("classifyLane (fail-closed, ordered)", () => {
  it("an eligible terminated clean lane is the only way to automatic deletion", () => {
    expect(classifyLane(lane({}), facts({}))).toEqual({ verdict: "eligible", manual: false });
  });

  it("a stop sentinel blocks before any other verdict", () => {
    expect(classifyLane(lane({}), facts({ stopSentinel: true }))).toEqual({
      verdict: "blocked_stop_sentinel",
      manual: true,
      detail: "REAP-DISABLED",
    });
    expect(classifyLane(lane({ closedAt: null }), facts({ stopSentinel: true })).verdict).toBe(
      "blocked_stop_sentinel",
    );
  });

  it("a .keep-lane blocks that one lane only", () => {
    expect(classifyLane(lane({ keepLane: true }), facts({})).verdict).toBe("blocked_keep_lane");
    expect(classifyLane(lane({}), facts({ keepLane: true })).verdict).toBe("blocked_keep_lane");
    expect(classifyLane(lane({}), facts({})).verdict).toBe("eligible");
  });

  it("an open, resumable or too-young lane is blocked_crashed or blocked_active", () => {
    expect(classifyLane(lane({ closedAt: null }), facts({})).verdict).toBe("blocked_crashed");
    expect(classifyLane(lane({ resumePossible: true }), facts({})).verdict).toBe("blocked_active");
    expect(
      classifyLane(lane({ closedAt: new Date(NOW - 60_000).toISOString() }), facts({})).verdict,
    ).toBe("blocked_active");
    expect(
      classifyLane(lane({ closedAt: new Date(NOW - MIN_CLOSED_AGE_MS).toISOString() }), facts({}))
        .verdict,
    ).toBe("eligible");
  });

  it("a host process referencing the worktree is blocked_active", () => {
    expect(classifyLane(lane({}), facts({ activeRefs: ["/proc/4242/cwd"] }))).toEqual({
      verdict: "blocked_active",
      manual: true,
      detail: "/proc/4242/cwd",
    });
  });

  it("a git lock or an in-progress operation is blocked_locked", () => {
    expect(classifyLane(lane({}), facts({ gitLockFiles: ["index.lock"] })).verdict).toBe(
      "blocked_locked",
    );
    expect(classifyLane(lane({}), facts({ gitLockFiles: ["MERGE_HEAD"] })).verdict).toBe(
      "blocked_locked",
    );
  });

  it("modified tracked or staged files are blocked_dirty", () => {
    expect(classifyLane(lane({}), facts({ modifiedTracked: ["src/a.ts"] }))).toEqual({
      verdict: "blocked_dirty",
      manual: true,
      detail: "src/a.ts",
    });
  });

  it("non-ignored untracked files are blocked_untracked", () => {
    expect(classifyLane(lane({}), facts({ untracked: ["notes.txt"] }))).toEqual({
      verdict: "blocked_untracked",
      manual: true,
      detail: "notes.txt",
    });
  });

  it("protected ignored files are blocked_protected_ignored", () => {
    for (const protectedPath of [
      ".env.local",
      ".npmrc",
      "nested/.npmrc",
      "certs/private.pem",
      "certs/private.key",
      ".track/events.jsonl",
      ".h2a/overlays/x.json",
      "db/app.sqlite",
      "db/app.sqlite-wal",
      "db/app.db",
      "db/app.db-shm",
    ]) {
      expect(classifyLane(lane({}), facts({ ignored: [protectedPath] }))).toEqual({
        verdict: "blocked_protected_ignored",
        manual: true,
        detail: protectedPath,
      });
    }
  });

  it("an ignored file outside the allowlist is blocked_ignored_unlisted", () => {
    expect(classifyLane(lane({}), facts({ ignored: ["scratch/raw.log"] }))).toEqual({
      verdict: "blocked_ignored_unlisted",
      manual: true,
      detail: "scratch/raw.log",
    });
  });

  it("node_modules dist and tsbuildinfo alone stay eligible on the file axis", () => {
    for (const allowedPath of [
      "node_modules/.bin/x",
      "dist/index.js",
      "build/out.js",
      ".turbo/x",
      "coverage/lcov.info",
      "tsconfig.tsbuildinfo",
    ]) {
      expect(classifyLane(lane({}), facts({ ignored: [allowedPath] })).verdict).toBe("eligible");
    }
  });

  it("every refusal carries manual_review_required and no eligible coexists with a refusal", () => {
    const refusals = [
      facts({ activeRefs: ["/proc/1/cwd"] }),
      facts({ gitLockFiles: ["index.lock"] }),
      facts({ modifiedTracked: ["x"] }),
      facts({ untracked: ["x"] }),
      facts({ ignored: [".npmrc"] }),
      facts({ ignored: ["scratch/raw.log"] }),
    ];
    for (const caseFacts of refusals) {
      const verdict = classifyLane(lane({}), caseFacts);
      expect(verdict.manual).toBe(true);
      expect(verdict.verdict).not.toBe("eligible");
    }
  });

  it("the protected-ignored and allowlist constants are the closed lists of the spec", () => {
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
    expect([...DISPOSABLE_ALLOWLIST]).toEqual([
      "node_modules/",
      "dist/",
      "build/",
      ".turbo/",
      "coverage/",
      "*.tsbuildinfo",
    ]);
  });
});
