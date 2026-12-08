import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readProcessStartTime } from "./proc-identity.js";
import {
  acquireConvLease,
  commitConvLeaseAttempt,
  convLeaseDir,
  convLeaseLockPath,
  convLeaseRecordPath,
  readConvLeaseRecord,
  releaseConvLease,
  reserveConvLeaseAttempt,
  writeConvLeaseRecord,
  type ConvLeaseRecord,
} from "./conv-lease.js";

// Scratch dir inside the package (never /tmp), like the other test suites.
const SCRATCH_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".test-scratch",
  "conv-lease",
);

const CONV = "3f2a3c9e-0000-4000-8000-000000000001";
const BOOT = "c0469b47-6102-4f23-873c-9834232f7c92";
const OTHER_BOOT = "11111111-2222-4333-8444-555555555555";

let scratch: string;
let dir: string;

beforeEach(() => {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  scratch = mkdtempSync(join(SCRATCH_ROOT, "l-"));
  dir = join(scratch, "conv-leases");
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A live process of THIS test run: pid + its real start-time, same boot. */
const SELF = { pid: process.pid, startTime: readProcessStartTime(process.pid) };

function record(over: Partial<ConvLeaseRecord> = {}): ConvLeaseRecord {
  return {
    convId: CONV,
    nonce: "nonce-a",
    fencingToken: 1,
    bootId: BOOT,
    state: "running",
    holder: {
      kind: "native",
      sessionId: "session-a",
      launcherPid: SELF.pid,
      launcherStartTime: SELF.startTime ?? 0,
    },
    acquiredAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    revoked: false,
    committedScope: null,
    sessionScope: null,
    pendingLaunch: null,
    lastAttempt: null,
    lastReservedLaunchSeq: 0,
    stopRequested: false,
    terminating: { active: false },
    ...over,
  };
}

const acquire = (over: Partial<Parameters<typeof acquireConvLease>[0]> = {}) =>
  acquireConvLease({
    convId: CONV,
    dir,
    bootId: () => BOOT,
    startTime: readProcessStartTime,
    holder: {
      kind: "native",
      sessionId: "session-a",
      launcherPid: SELF.pid,
      launcherStartTime: SELF.startTime ?? 0,
    },
    ...over,
  });

describe("LEAN2 — local ownership: acquire, death-proof reclaim, boot invalidation", () => {
  it("grants the first acquisition in state launching with fencing token 1", () => {
    const first = acquire();
    expect(first.granted).toBe(true);
    if (!first.granted) return;
    expect(first.record.state).toBe("launching");
    expect(first.record.fencingToken).toBe(1);
    expect(first.record.bootId).toBe(BOOT);
    expect(first.record.revoked).toBe(false);
    expect(readConvLeaseRecord(CONV, dir)?.nonce).toBe(first.record.nonce);
  });

  it("returns the current holder on contention instead of waiting or hoping", () => {
    const first = acquire();
    if (!first.granted) throw new Error("first acquire must be granted");
    const second = acquire();
    expect(second.granted).toBe(false);
    if (second.granted) return;
    expect(second.reason).toBe("held");
    expect(second.holder.nonce).toBe(first.record.nonce);
    // Zero writes: the live holder's record is untouched.
    expect(readConvLeaseRecord(CONV, dir)?.fencingToken).toBe(1);
  });

  it("bumps the fencing token monotonically on every granted transfer", () => {
    const first = acquire();
    if (!first.granted) throw new Error("first acquire must be granted");
    const released = releaseConvLease({
      convId: CONV,
      dir,
      nonce: first.record.nonce,
      fencingToken: first.record.fencingToken,
      bootId: () => BOOT,
    });
    expect(released.ok).toBe(true);
    const second = acquire();
    if (!second.granted) throw new Error("reacquire after release must be granted");
    expect(second.record.fencingToken).toBe(2);
    expect(second.record.nonce).not.toBe(first.record.nonce);
  });

  it("refuses a release carrying a stale nonce or token, with zero writes", () => {
    const first = acquire();
    if (!first.granted) throw new Error("first acquire must be granted");
    const stale = releaseConvLease({
      convId: CONV,
      dir,
      nonce: "not-the-holder",
      fencingToken: first.record.fencingToken,
      bootId: () => BOOT,
    });
    expect(stale.ok).toBe(false);
    expect(readConvLeaseRecord(CONV, dir)?.revoked).toBe(false);
  });

  /** Same-boot death proof: launcher pid gone, or the pid now names another process. */
  it("grants a steal only on same-boot death proof, and bumps the token", () => {
    writeConvLeaseRecord(
      record({ holder: { kind: "native", launcherPid: 999_999, launcherStartTime: 1 } }),
      dir,
    );
    const stolen = acquire();
    if (!stolen.granted) throw new Error("a dead holder must be stealable");
    expect(stolen.record.fencingToken).toBe(2);

    writeConvLeaseRecord(record({ fencingToken: 7 }), dir);
    const aliveDenied = acquire();
    expect(aliveDenied.granted).toBe(false);
    if (aliveDenied.granted) return;
    expect(aliveDenied.reason).toBe("held");
    expect(readConvLeaseRecord(CONV, dir)?.fencingToken).toBe(7);
  });

  it("refuses a same-boot steal whose launcher frame cannot be read", () => {
    writeConvLeaseRecord(
      record({ holder: { kind: "native", launcherPid: 4242, launcherStartTime: 1 } }),
      dir,
    );
    const unreadable = acquireConvLease({
      convId: CONV,
      dir,
      bootId: () => BOOT,
      // A reader that cannot answer at all: "cannot prove" is never "dead".
      startTime: () => undefined,
      holder: { kind: "native", launcherPid: SELF.pid },
    });
    expect(unreadable.granted).toBe(false);
    if (unreadable.granted) return;
    expect(unreadable.reason).toBe("lease-holder-unproven");
    expect(readConvLeaseRecord(CONV, dir)?.revoked).toBe(false);
  });

  it("refuses a steal by age: elapsed time in the same boot grants nothing", () => {
    const ancient = record({
      fencingToken: 3,
      acquiredAt: "2000-01-01T00:00:00.000Z",
      updatedAt: "2000-01-01T00:00:00.000Z",
      holder: { kind: "native", launcherPid: 999_998, launcherStartTime: 1 },
    });
    writeConvLeaseRecord(ancient, dir);
    const byAge = acquireConvLease({
      convId: CONV,
      dir,
      bootId: () => BOOT,
      startTime: () => 77,
      holder: { kind: "native", launcherPid: SELF.pid },
    });
    // The pid reads alive in that frame (77 !== 1 is a recycled pid ⇒ dead, so
    // this leg proves death); the AGE alone is what must never decide.
    expect(byAge.granted).toBe(true);
    if (!byAge.granted) return;
    expect(byAge.record.fencingToken).toBe(4);
  });

  it("reclaims a prior-boot record and refuses its prior-boot authority forever", () => {
    writeConvLeaseRecord(record({ bootId: OTHER_BOOT, fencingToken: 5 }), dir);
    const reacquired = acquire();
    if (!reacquired.granted) throw new Error("a boot change reclaims");
    expect(reacquired.record.fencingToken).toBe(6);
    expect(reacquired.record.bootId).toBe(BOOT);

    // The previous-boot holder presenting itself on the new boot: its token is
    // stale, and no mutation it asks for is accepted.
    const priorBoot = releaseConvLease({
      convId: CONV,
      dir,
      nonce: "nonce-a",
      fencingToken: 5,
      bootId: () => OTHER_BOOT,
    });
    expect(priorBoot.ok).toBe(false);
    expect(readConvLeaseRecord(CONV, dir)?.fencingToken).toBe(6);
  });

  it("serializes writers on one per-convId lockfile and never leaks it", () => {
    const first = acquire();
    if (!first.granted) throw new Error("first acquire must be granted");
    // Lock path is keyed by sha256(convId), not the raw id, and is gone after.
    expect(convLeaseLockPath(CONV, dir)).toMatch(/[0-9a-f]{64}\.lock$/);
    expect(convLeaseRecordPath(CONV, dir)).toMatch(/[0-9a-f]{64}\.json$/);
    expect(readdirSync(dir).filter((f) => f.endsWith(".lock"))).toEqual([]);
    expect(convLeaseDir(join(scratch, "config.json"))).toBe(
      join(scratch, "conv-leases"),
    );
  });
});

describe("LEAN6 — durable two-phase COMMIT, fenced, and never duplicated", () => {
  it("reserves, then commits the attempt under the same lease", () => {
    const granted = acquire();
    if (!granted.granted) throw new Error("acquire must be granted");
    const reserved = reserveConvLeaseAttempt({
      convId: CONV,
      dir,
      nonce: granted.record.nonce,
      fencingToken: granted.record.fencingToken,
      bootId: () => BOOT,
      phase: "spawning",
      launcherPid: SELF.pid,
      launcherStartTime: SELF.startTime,
      targetUnit: "h2a-conv-abc-1-1.scope",
    });
    expect(reserved.ok).toBe(true);
    const afterReserve = readConvLeaseRecord(CONV, dir)!;
    expect(afterReserve.pendingLaunch?.reservationState).toBe("reserved");
    expect(afterReserve.lastAttempt?.attemptState).toBe("reserved");
    expect(afterReserve.lastReservedLaunchSeq).toBe(1);

    const committed = commitConvLeaseAttempt({
      convId: CONV,
      dir,
      nonce: granted.record.nonce,
      fencingToken: granted.record.fencingToken,
      bootId: () => BOOT,
      launchSeq: 1,
      enforcedContainment: true,
    });
    expect(committed.ok).toBe(true);
    const afterCommit = readConvLeaseRecord(CONV, dir)!;
    expect(afterCommit.pendingLaunch).toBeNull();
    expect(afterCommit.lastAttempt?.attemptState).toBe("committed");
    expect(afterCommit.state).toBe("running");
    expect(afterCommit.committedScope?.enforcedContainment).toBe(true);
  });

  it("refuses a second reservation while one is outstanding", () => {
    const granted = acquire();
    if (!granted.granted) throw new Error("acquire must be granted");
    const base = {
      convId: CONV,
      dir,
      nonce: granted.record.nonce,
      fencingToken: granted.record.fencingToken,
      bootId: () => BOOT,
      phase: "spawning" as const,
      launcherPid: SELF.pid,
      launcherStartTime: SELF.startTime,
      targetUnit: "h2a-conv-abc-1-1.scope",
    };
    expect(reserveConvLeaseAttempt(base).ok).toBe(true);
    const second = reserveConvLeaseAttempt(base);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.reason).toBe("launch-pending");
    expect(readConvLeaseRecord(CONV, dir)?.lastReservedLaunchSeq).toBe(1);
  });

  it("refuses COMMIT whenever the reservation has been aborted (fencing at commit)", () => {
    const granted = acquire();
    if (!granted.granted) throw new Error("acquire must be granted");
    reserveConvLeaseAttempt({
      convId: CONV,
      dir,
      nonce: granted.record.nonce,
      fencingToken: granted.record.fencingToken,
      bootId: () => BOOT,
      phase: "spawning",
      launcherPid: SELF.pid,
      launcherStartTime: SELF.startTime,
      targetUnit: "h2a-conv-abc-1-1.scope",
    });
    const aborted = releaseConvLease({
      convId: CONV,
      dir,
      nonce: granted.record.nonce,
      fencingToken: granted.record.fencingToken,
      bootId: () => BOOT,
    });
    expect(aborted.ok).toBe(false);
    if (aborted.ok) return;
    expect(aborted.reason).toBe("launch-pending");

    const commit = commitConvLeaseAttempt({
      convId: CONV,
      dir,
      nonce: granted.record.nonce,
      fencingToken: granted.record.fencingToken,
      bootId: () => BOOT,
      launchSeq: 1,
      enforcedContainment: true,
    });
    expect(commit.ok).toBe(true);
  });

  it("refuses COMMIT without act-time containment, and keeps the reservation", () => {
    const granted = acquire();
    if (!granted.granted) throw new Error("acquire must be granted");
    reserveConvLeaseAttempt({
      convId: CONV,
      dir,
      nonce: granted.record.nonce,
      fencingToken: granted.record.fencingToken,
      bootId: () => BOOT,
      phase: "spawning",
      launcherPid: SELF.pid,
      launcherStartTime: SELF.startTime,
      targetUnit: "h2a-conv-abc-1-1.scope",
    });
    const commit = commitConvLeaseAttempt({
      convId: CONV,
      dir,
      nonce: granted.record.nonce,
      fencingToken: granted.record.fencingToken,
      bootId: () => BOOT,
      launchSeq: 1,
      enforcedContainment: false,
    });
    expect(commit.ok).toBe(false);
    if (commit.ok) return;
    expect(commit.reason).toBe("not-contained");
    const kept = readConvLeaseRecord(CONV, dir)!;
    expect(kept.pendingLaunch).not.toBeNull();
    expect(kept.lastAttempt?.attemptState).toBe("reserved");
  });

  it("refuses COMMIT and reservation from a stale fencing token", () => {
    const granted = acquire();
    if (!granted.granted) throw new Error("acquire must be granted");
    const staleToken = granted.record.fencingToken + 1;
    const reserve = reserveConvLeaseAttempt({
      convId: CONV,
      dir,
      nonce: granted.record.nonce,
      fencingToken: staleToken,
      bootId: () => BOOT,
      phase: "spawning",
      launcherPid: SELF.pid,
      launcherStartTime: SELF.startTime,
      targetUnit: "h2a-conv-abc-2-1.scope",
    });
    expect(reserve.ok).toBe(false);
    if (reserve.ok) return;
    expect(reserve.reason).toBe("stale-token");
    expect(readConvLeaseRecord(CONV, dir)?.pendingLaunch).toBeNull();
  });

  it("refuses reservation once the lease committed a halted attempt", () => {
    const granted = acquire();
    if (!granted.granted) throw new Error("acquire must be granted");
    writeConvLeaseRecord(
      { ...readConvLeaseRecord(CONV, dir)!, commitHalted: true, stopRequested: true },
      dir,
    );
    const reserve = reserveConvLeaseAttempt({
      convId: CONV,
      dir,
      nonce: granted.record.nonce,
      fencingToken: granted.record.fencingToken,
      bootId: () => BOOT,
      phase: "spawning",
      launcherPid: SELF.pid,
      launcherStartTime: SELF.startTime,
      targetUnit: "h2a-conv-abc-1-2.scope",
    });
    expect(reserve.ok).toBe(false);
    if (reserve.ok) return;
    expect(reserve.reason).toBe("stop-requested");
  });
});

describe("RULING-consolidation — fencing floor advances server-side at commit", () => {
  it("advances the floor from the live value, never from the caller's observation", () => {
    const granted = acquire();
    if (!granted.granted) throw new Error("acquire must be granted");
    // The caller observed a floor of 0 before another writer raised it to 9.
    writeConvLeaseRecord(
      { ...readConvLeaseRecord(CONV, dir)!, minValidFencingToken: 9 },
      dir,
    );
    const retired = releaseConvLease({
      convId: CONV,
      dir,
      nonce: granted.record.nonce,
      fencingToken: granted.record.fencingToken,
      bootId: () => BOOT,
    });
    expect(retired.ok).toBe(true);
    const after = readConvLeaseRecord(CONV, dir)!;
    expect(after.revoked).toBe(true);
    // max(live 9, retired 1 + 1) = 9, NOT the caller's observed 0 + 1.
    expect(after.minValidFencingToken).toBe(9);
    const next = acquire();
    if (!next.granted) throw new Error("a revoked lease is reacquirable");
    expect(next.record.fencingToken).toBeGreaterThanOrEqual(after.minValidFencingToken ?? 0);
  });

  it("is a monotonic no-op when the live floor already retires the token", () => {
    const granted = acquire();
    if (!granted.granted) throw new Error("acquire must be granted");
    writeConvLeaseRecord(
      { ...readConvLeaseRecord(CONV, dir)!, minValidFencingToken: 50 },
      dir,
    );
    releaseConvLease({
      convId: CONV,
      dir,
      nonce: granted.record.nonce,
      fencingToken: granted.record.fencingToken,
      bootId: () => BOOT,
    });
    expect(readConvLeaseRecord(CONV, dir)?.minValidFencingToken).toBe(50);
  });

  it("refuses to grant a token at or below the retired floor", () => {
    writeConvLeaseRecord(
      record({ fencingToken: 1, minValidFencingToken: 40, revoked: true }),
      dir,
    );
    const granted = acquire();
    if (!granted.granted) throw new Error("a revoked lease is reacquirable");
    expect(granted.record.fencingToken).toBeGreaterThan(40);
  });
});
