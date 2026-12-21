import assert from "node:assert/strict";
import test from "node:test";

import {
  buildAuthorityRenewRecord,
  checkAuthorityRenewal,
  createDeadlineFloor,
  parseReadyGenerationAuthority
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// H2A-RA r4 (BRIEF §4 `ready` fields and authority renewal, §7 deadlines; RED
// tests RA-R4-09, RA-R4-10, RA-R4-11): the generation authority is required,
// canonical and already-dated, three deadlines are independent, and an
// earliest-wins floor means no later sample or renewal can move a deadline out.

const SERVER_NOW = 1_700_000_000_000;

function ready(overrides = {}) {
  return {
    v: 1,
    t: "ready",
    ch: 0,
    s: 1,
    linkGeneration: 1,
    serverTime: String(SERVER_NOW),
    bindNonce: "nonce",
    syncGeneration: 1,
    stateSync: "full",
    brokerGeneration: "18446744073709551617",
    bootId: "7",
    stateGeneration: "9",
    trunkId: "42",
    authorityExpiresAtMs: SERVER_NOW + 900_000,
    hardExpiresAt: new Date(SERVER_NOW + 7_200_000).toISOString(),
    ...overrides
  };
}

test("a complete ready record yields the generation authority and the hard deadline", () => {
  const parsed = parseReadyGenerationAuthority(ready(), SERVER_NOW);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.authority, {
    brokerGeneration: "18446744073709551617",
    bootId: "7",
    stateGeneration: "9",
    trunkId: "42",
    authorityExpiresAtMs: SERVER_NOW + 900_000
  });
  assert.equal(parsed.hardExpiresAtMs, SERVER_NOW + 7_200_000);
});

test("a missing or non-canonical authority field is a refusal, never a permissive mode", () => {
  for (const field of ["brokerGeneration", "bootId", "stateGeneration", "trunkId", "authorityExpiresAtMs"]) {
    const incomplete = ready();
    delete incomplete[field];
    const parsed = parseReadyGenerationAuthority(incomplete, SERVER_NOW);
    assert.equal(parsed.ok, false, `${field} must be required`);
    assert.equal(parsed.reason, "generation-field-missing");
    assert.equal(parsed.field, field);
  }
  for (const [field, value] of [
    ["brokerGeneration", 17],
    ["brokerGeneration", "017"],
    ["bootId", "7 "],
    ["stateGeneration", "-9"],
    ["trunkId", "4 e2"],
    ["authorityExpiresAtMs", "1700000000000"],
    ["authorityExpiresAtMs", 0]
  ]) {
    const parsed = parseReadyGenerationAuthority(ready({ [field]: value }), SERVER_NOW);
    assert.equal(parsed.ok, false, `${field}=${String(value)} must be refused`);
    assert.equal(parsed.reason, "generation-field-malformed");
    assert.equal(parsed.field, field);
  }
});

test("the hard deadline is required and cannot already have passed", () => {
  const missing = ready();
  delete missing.hardExpiresAt;
  assert.deepEqual(parseReadyGenerationAuthority(missing, SERVER_NOW), {
    ok: false,
    reason: "hard-deadline-missing",
    field: "hardExpiresAt"
  });
  assert.deepEqual(parseReadyGenerationAuthority(ready({ hardExpiresAt: "soon" }), SERVER_NOW), {
    ok: false,
    reason: "hard-deadline-malformed",
    field: "hardExpiresAt"
  });
  assert.deepEqual(parseReadyGenerationAuthority(ready({ hardExpiresAt: SERVER_NOW + 7_200_000 }), SERVER_NOW), {
    ok: false,
    reason: "hard-deadline-malformed",
    field: "hardExpiresAt"
  });
  assert.deepEqual(parseReadyGenerationAuthority(ready({ hardExpiresAt: new Date(SERVER_NOW - 1).toISOString() }), SERVER_NOW), {
    ok: false,
    reason: "hard-deadline-passed",
    field: "hardExpiresAt"
  });
});

test("an authority whose deadline already passed is refused at handshake", () => {
  const parsed = parseReadyGenerationAuthority(ready({ authorityExpiresAtMs: SERVER_NOW }), SERVER_NOW);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.reason, "authority-already-expired");
});

test("a three-second handshake delay only makes the deadline nearer", () => {
  const authorityExpiresAtMs = SERVER_NOW + 5_000;
  const parseAt = (delayMs) =>
    parseReadyGenerationAuthority(
      ready({ authorityExpiresAtMs, hardExpiresAt: new Date(SERVER_NOW + 600_000).toISOString() }),
      SERVER_NOW + delayMs
    );
  assert.equal(parseAt(0).ok, true);
  assert.equal(parseAt(3_000).ok, true, "still inside the authority");
  assert.equal(parseAt(5_000).ok, false, "the same absolute deadline, reached later");
  assert.equal(parseAt(5_000).reason, "authority-already-expired");
});

test("three deadlines stay independent and the earliest wins", () => {
  const floor = createDeadlineFloor();
  const lease = SERVER_NOW + 30_000;
  const generation = SERVER_NOW + 300_000;
  const hard = SERVER_NOW + 7_200_000;
  floor.observe(hard);
  floor.observe(generation);
  assert.equal(floor.current(), generation, "a longer lease does not move the floor out");
  floor.observe(lease);
  assert.equal(floor.current(), lease, "the lease is the earliest live deadline");
  assert.deepEqual(floor.all(), [lease, generation, hard]);
});

test("a later sample or renewal cannot extend an existing deadline", () => {
  const floor = createDeadlineFloor(SERVER_NOW + 100_000);
  floor.observe(SERVER_NOW + 200_000);
  assert.equal(floor.current(), SERVER_NOW + 100_000, "observe only tightens");
  // A renewal that tries to shorten the authority is refused too: it would
  // silently expire effects the broker still authorizes.
  const current = {
    brokerGeneration: "1",
    bootId: "2",
    stateGeneration: "3",
    trunkId: "4",
    authorityExpiresAtMs: SERVER_NOW + 100_000
  };
  const hard = SERVER_NOW + 7_200_000;
  const renewal = buildAuthorityRenewRecord(current, 9, SERVER_NOW + 50_000);
  assert.deepEqual(checkAuthorityRenewal(current, renewal, SERVER_NOW, hard), {
    ok: false,
    reason: "generation-field-malformed"
  });
});

test("only the exact live identity may renew, bounded by hardExpiresAtMs", () => {
  const current = {
    brokerGeneration: "18446744073709551617",
    bootId: "7",
    stateGeneration: "9",
    trunkId: "42",
    authorityExpiresAtMs: SERVER_NOW + 900_000
  };
  const hard = SERVER_NOW + 1_800_000;
  const renewed = SERVER_NOW + 1_800_000;
  const record = buildAuthorityRenewRecord(current, 12, renewed);
  const ok = checkAuthorityRenewal(current, record, SERVER_NOW + 1_000, hard);
  assert.equal(ok.ok, true, "the matching identity renews up to hardExpiresAtMs");
  assert.equal(ok.authority.authorityExpiresAtMs, renewed);

  // Exceeding hardExpiresAtMs or renewing after hardExpiresAtMs must refuse.
  const pastHard = buildAuthorityRenewRecord(current, 13, hard + 1);
  assert.deepEqual(checkAuthorityRenewal(current, pastHard, SERVER_NOW + 1_000, hard), {
    ok: false,
    reason: "hard-deadline-passed"
  });
  assert.deepEqual(checkAuthorityRenewal(current, record, hard, hard), {
    ok: false,
    reason: "hard-deadline-passed"
  });
  assert.deepEqual(checkAuthorityRenewal(current, record, SERVER_NOW + 1_000, 0), {
    ok: false,
    reason: "hard-deadline-malformed"
  });

  for (const field of ["brokerGeneration", "bootId", "stateGeneration", "trunkId"]) {
    const tampered = { ...record, [field]: field === "authorityExpiresAtMs" ? renewed : "43" };
    assert.deepEqual(checkAuthorityRenewal(current, tampered, SERVER_NOW + 1_000, hard), {
      ok: false,
      reason: "generation-mismatch"
    }, `${field} must match exactly`);
  }

  // A delayed renewal that arrives after the local authority expired cannot
  // revive it, and there is no reason to accept a stale sequence either.
  assert.deepEqual(checkAuthorityRenewal(current, record, current.authorityExpiresAtMs, hard), {
    ok: false,
    reason: "authority-already-expired"
  });
  assert.deepEqual(checkAuthorityRenewal(current, { ...record, t: "pong" }, SERVER_NOW, hard), {
    ok: false,
    reason: "generation-field-malformed"
  });
});
