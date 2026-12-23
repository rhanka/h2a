import assert from "node:assert/strict";
import test from "node:test";

import {
  createLeaseDeadlineClock,
  parseTrunkReadyAuthority,
  readTrunkReadyAuthority,
  serializeTrunkReadyAuthority
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// H2A-RA r4 (BRIEF §4 `ready`, §7 deadlines, §10 non-resurrection), tests
// RA-R4-10 and RA-R4-11.
//
// The broker's `ready` record is the only place the workstation learns which
// authority it is serving under. Generations travel as canonical decimal
// strings; the absolute authority deadline is epoch milliseconds. A missing,
// malformed or already-expired required field is a refusal -- there is no
// permissive legacy mode and no coerced default.
//
// Two independent deadlines bound the workstation: the absolute authority
// deadline (`authorityExpiresAtMs`) and the broker generation deadline
// (`stateExpiresAtMs`). The earliest one wins, and neither can be pushed
// later by a later clock reading or a later record.

const READY = {
  brokerGeneration: "18446744073709551617",
  bootId: "7",
  trunkId: "42",
  stateGeneration: "9",
  authorityExpiresAtMs: 1_700_000_060_000,
  stateExpiresAtMs: 1_700_000_030_000
};

// A clock whose three sources the test drives by hand. `serverTime` is the
// broker stamp captured when `auth` was sent, so `estServerNow()` starts there.
function makeClock({ now = 1_700_000_000_000 } = {}) {
  // boot/mono/wall advance together: the fake boottime IS the mapped server
  // clock, so `estServerNow()` equals `state.now` until the test moves it.
  const state = { now };
  const clock = createLeaseDeadlineClock({
    wallNow: () => state.now,
    monoNow: () => state.now,
    bootNow: () => state.now,
    readyServerTimeMs: state.now,
    bootWhenAuthWasSentMs: state.now,
    monoWhenAuthWasSentMs: state.now,
    authorityDeadlines: {
      authorityExpiresAtMs: READY.authorityExpiresAtMs,
      stateExpiresAtMs: READY.stateExpiresAtMs
    },
    initialAuthority: { ...READY }
  });
  return { clock, state };
}

test("RA-R4-10: a ready record must carry the r4 authority fields", () => {
  const parsed = parseTrunkReadyAuthority({ authority: { ...READY } }, { nowMs: 1_700_000_000_000 });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.authority, READY);
});

test("RA-R4-10: generations are canonical decimal strings, never numbers", () => {
  // The whole point of the string form: a generation wider than 2^53 keeps
  // every digit, and `1` and `"1"` are not the same wire value.
  const wire = serializeTrunkReadyAuthority(READY);
  assert.deepEqual(Object.fromEntries(wire), { ...READY });
  for (const field of ["brokerGeneration", "bootId", "trunkId", "stateGeneration"]) {
    assert.equal(typeof Object.fromEntries(wire)[field], "string", `${field} is a string`);
  }
  assert.throws(() => serializeTrunkReadyAuthority({ ...READY, bootId: 7 }), /bootId/);
  assert.throws(() => serializeTrunkReadyAuthority({ ...READY, stateGeneration: "01" }), /stateGeneration/);
});

test("RA-R4-10: missing, malformed or expired fields are refused, field by field", () => {
  const cases = [
    [{ ...READY, brokerGeneration: "007" }, "brokerGeneration"],
    [{ ...READY, brokerGeneration: 7 }, "brokerGeneration"],
    [{ ...READY, bootId: "" }, "bootId"],
    [{ ...READY, trunkId: "1 e3" }, "trunkId"],
    [{ ...READY, stateGeneration: " 9" }, "stateGeneration"],
    [{ ...READY, authorityExpiresAtMs: "1700000060000" }, "authorityExpiresAtMs"],
    [{ ...READY, stateExpiresAtMs: 1.5 }, "stateExpiresAtMs"],
    [{ ...READY, extra: "legacy" }, "unknown-field"]
  ];
  for (const [authority, field] of cases) {
    const parsed = parseTrunkReadyAuthority({ authority });
    assert.equal(parsed.ok, false, `${field} must refuse`);
    assert.equal(parsed.field, field);
  }

  const missing = { ...READY };
  delete missing.trunkId;
  assert.equal(parseTrunkReadyAuthority({ authority: missing }).field, "trunkId");
  assert.equal(parseTrunkReadyAuthority({}).field, "authority-missing");
  assert.equal(parseTrunkReadyAuthority({ authority: "nope" }).field, "not-an-object");

  // Already expired: the broker sent a deadline the workstation is already past.
  const expired = parseTrunkReadyAuthority({ authority: READY }, { nowMs: READY.authorityExpiresAtMs });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, "authority-expired");
  assert.equal(expired.field, "authorityExpiresAtMs");

  // No clock evidence is not evidence of freshness: refuse rather than assume.
  assert.equal(parseTrunkReadyAuthority({ authority: READY }, { nowMs: null }).reason, "authority-expired");
});

test("RA-R4-10: readTrunkReadyAuthority validates the retained ready fields too", () => {
  // `serverTime` (retained `ready.serverTime`) anchors every deadline estimate,
  // so a ready record without it is unqualified.
  const record = {
    v: 1,
    t: "ready",
    ch: 0,
    s: 2,
    linkGeneration: 3,
    serverTime: "2023-11-14T22:13:20.000Z",
    bindNonce: "AAECAwQFBgcICQoLDA0ODw",
    syncGeneration: 4,
    stateSync: "full",
    hardExpiresAt: new Date(READY.authorityExpiresAtMs).toISOString(),
    authority: { ...READY }
  };
  const ok = readTrunkReadyAuthority(record, { nowMs: 1_700_000_000_001 });
  assert.equal(ok.ok, true);
  assert.equal(ok.authority.brokerGeneration, READY.brokerGeneration);
  assert.equal(ok.hardExpiresAt, READY.authorityExpiresAtMs);
  assert.equal(ok.serverTimeMs, Date.parse("2023-11-14T22:13:20.000Z"));

  for (const bad of [
    [{ ...record, serverTime: "2023-11-14 22:13:20" }, "serverTime"],
    [{ ...record, hardExpiresAt: undefined }, "hardExpiresAt"],
    [{ ...record, hardExpiresAt: 1.5 }, "hardExpiresAt"]
  ]) {
    const parsed = readTrunkReadyAuthority(bad[0], { nowMs: 1_700_000_000_001 });
    assert.equal(parsed.ok, false);
    assert.equal(parsed.field, bad[1]);
  }

  // A ready whose retained hard expiry already passed authorizes nothing.
  assert.equal(readTrunkReadyAuthority(record, { nowMs: READY.authorityExpiresAtMs + 1 }).reason, "authority-expired");
});

test("RA-R4-10: the earliest deadline wins and cannot be extended", () => {
  const { clock, state } = makeClock();

  // The generation deadline (30 s out) precedes the absolute one (60 s out).
  assert.equal(clock.expired(READY.authorityExpiresAtMs), false);
  assert.equal(clock.expired(READY.stateExpiresAtMs), false);
  assert.equal(clock.earliestExpired(), null);

  state.now += 30_000;
  assert.equal(clock.expired(READY.stateExpiresAtMs), true);
  assert.equal(clock.earliestExpired(), READY.stateExpiresAtMs);

  // A later reading never buys the expired generation back.
  state.now += 1_000;
  assert.equal(clock.expired(READY.stateExpiresAtMs), true);
  assert.equal(clock.earliestExpired(), READY.stateExpiresAtMs);
});

test("RA-R4-11: a renewal arriving after local expiry cannot revive authority", () => {
  const { clock, state } = makeClock();

  // Local authority expires at 60 s. The extension would push it to 120 s.
  state.now += 61_000;
  assert.equal(clock.expired(READY.authorityExpiresAtMs), true);

  const renewed = clock.renewAuthority({
    brokerGeneration: READY.brokerGeneration,
    bootId: READY.bootId,
    trunkId: READY.trunkId,
    stateGeneration: READY.stateGeneration,
    authorityExpiresAtMs: 1_700_000_120_000,
    stateExpiresAtMs: 1_700_000_090_000
  });
  assert.equal(renewed.ok, false);
  assert.equal(renewed.reason, "authority-expired");
  assert.equal(clock.expired(READY.authorityExpiresAtMs), true);

  // A refused renewal leaves a latched refusal: nothing comes back later, and
  // the clock it was refused on stays qualified -- the latch is the reason.
  state.now += 1_000;
  assert.equal(clock.certain(), true);
  assert.equal(clock.expired(READY.authorityExpiresAtMs), true);
});

test("RA-R4-11: a mismatched, stale or shorter renewal is refused", () => {
  const base = {
    brokerGeneration: READY.brokerGeneration,
    bootId: READY.bootId,
    trunkId: READY.trunkId,
    stateGeneration: "10",
    authorityExpiresAtMs: READY.authorityExpiresAtMs + 60_000,
    stateExpiresAtMs: READY.stateExpiresAtMs + 30_000
  };
  // One clock per case: the first refusal latches, which is the property the
  // next test proves, so a shared clock would hide the refusal under test.
  for (const [patch, reason] of [
    [{ brokerGeneration: "18446744073709551618", stateGeneration: "10" }, "authority-identity-mismatch"],
    [{ bootId: "8", stateGeneration: "10" }, "authority-identity-mismatch"],
    [{ trunkId: "43", stateGeneration: "10" }, "authority-identity-mismatch"],
    // Only a REGRESSION is stale. The broker's heartbeats never increment
    // `state_generation` (`broker-generation.ts:54`), so a renewal that restates
    // the generation `ready` shipped IS the steady renewal: refusing it latched
    // every real link closed on its first heartbeat (REVIEW amendment 6).
    [{ stateGeneration: "8" }, "authority-generation-stale"],
    // No bound may move earlier, and a malformed one is not a deadline at all.
    [{ stateGeneration: "10", authorityExpiresAtMs: READY.authorityExpiresAtMs - 1 }, "authority-deadline-shortened"],
    [{ stateGeneration: "10", stateExpiresAtMs: READY.stateExpiresAtMs - 1 }, "authority-deadline-shortened"],
    [{ stateGeneration: "10", stateExpiresAtMs: 1.5 }, "authority-deadline-malformed"],
    [{ stateGeneration: "1e1" }, "authority-deadline-malformed"]
  ]) {
    const result = makeClock().clock.renewAuthority({ ...base, ...patch });
    assert.equal(result.ok, false, `${JSON.stringify(patch)} must refuse`);
    assert.equal(result.reason, reason);
  }

  // The steady renewal, and the reason the alignment cannot wait for H11: the
  // same `stateGeneration` with later bounds is what a real 2 s heartbeat
  // carries, so it must be applied rather than latched into a refusal.
  {
    const steady = makeClock();
    const equal = steady.clock.renewAuthority({
      ...base,
      stateGeneration: READY.stateGeneration,
      authorityExpiresAtMs: READY.authorityExpiresAtMs + 5_800,
      stateExpiresAtMs: READY.stateExpiresAtMs + 5_800
    });
    assert.equal(equal.ok, true, JSON.stringify(equal));
    assert.equal(equal.authority.stateGeneration, READY.stateGeneration);
  }

  // The accepted case: every bound kept, the generation moved forward.
  const { clock, state } = makeClock();
  const applied = clock.renewAuthority(base);
  assert.equal(applied.ok, true);
  assert.equal(applied.authority.stateGeneration, "10");
  assert.equal(clock.expired(READY.authorityExpiresAtMs), false);
  // The next check uses the bounds it carried, not the ones `ready` shipped:
  // the renewed generation deadline is the one that expires first.
  state.now += 60_001;
  assert.equal(clock.earliestExpired(), base.stateExpiresAtMs);
});

test("RA-R4-11: ping/pong and an unqualified clock never renew authority", () => {
  // The clock only renews on an explicit authority record: a reading alone
  // proves nothing about the broker's generation.
  const { clock, state } = makeClock();
  state.now += 5_000;
  assert.equal(clock.expired(READY.authorityExpiresAtMs), false);
  assert.equal(clock.earliestExpired(), null);

  // An unreadable source is uncertainty, and uncertainty on a renewal is a
  // refusal that latches.
  const mute = createLeaseDeadlineClock({
    wallNow: () => 0,
    monoNow: () => Number.NaN,
    bootNow: () => {
      throw new Error("clock-unavailable");
    },
    readyServerTimeMs: 1_700_000_000_000,
    bootWhenAuthWasSentMs: 1_000,
    monoWhenAuthWasSentMs: 1_000,
    authorityDeadlines: {
      authorityExpiresAtMs: READY.authorityExpiresAtMs,
      stateExpiresAtMs: READY.stateExpiresAtMs
    }
  });
  assert.equal(mute.certain(), false);
  assert.equal(mute.expired(READY.authorityExpiresAtMs), true);
  assert.equal(
    mute.renewAuthority({
      brokerGeneration: READY.brokerGeneration,
      bootId: READY.bootId,
      trunkId: READY.trunkId,
      stateGeneration: "10",
      authorityExpiresAtMs: READY.authorityExpiresAtMs + 60_000,
      stateExpiresAtMs: READY.stateExpiresAtMs + 30_000
    }).reason,
    "clock-uncertain"
  );
});
