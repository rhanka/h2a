import assert from "node:assert/strict";
import test from "node:test";

import {
  H2A_ARTIFACT_KINDS,
  H2A_DEFAULT_MAX_SKEW_MS,
  H2A_POLICY_ADOPTION_MODES,
  isAmendment,
  isAuthority,
  isContract,
  isEnforcementPlan,
  isEngagement,
  isMandate,
  isPolicy,
  isSignature,
  validateMandate
} from "../dist/index.js";

test("H2A_ARTIFACT_KINDS contains the eight canonical kinds", () => {
  assert.deepEqual([...H2A_ARTIFACT_KINDS].sort(), [
    "AMENDMENT",
    "AUTHORITY",
    "CONTRACT",
    "ENFORCEMENT_PLAN",
    "ENGAGEMENT",
    "MANDATE",
    "POLICY",
    "SIGNATURE"
  ]);
});

test("H2A_POLICY_ADOPTION_MODES exposes the four canonical adoption modes", () => {
  assert.deepEqual([...H2A_POLICY_ADOPTION_MODES].sort(), [
    "acknowledged",
    "contractual",
    "imposed",
    "ratified"
  ]);
});

test("isContract accepts a minimal valid contract", () => {
  const contract = {
    kind: "CONTRACT",
    id: "contract:001",
    parties: ["party:alice", "party:bob"],
    scope: "scope:engagement/ship-v1",
    clauses: [],
    policies: [],
    engagements: [],
    signatures: []
  };

  assert.equal(isContract(contract), true);
});

test("isContract rejects when kind is wrong", () => {
  assert.equal(isContract({ kind: "POLICY", id: "x" }), false);
});

test("isPolicy accepts a minimal valid policy", () => {
  const policy = {
    kind: "POLICY",
    id: "policy:001",
    scope: "scope:org/antoine",
    rule: "no-secrets-in-logs",
    sourceAuthority: "authority:cyber",
    adoptionMode: "ratified"
  };

  assert.equal(isPolicy(policy), true);
});

test("isPolicy rejects unknown adoption modes", () => {
  assert.equal(
    isPolicy({
      kind: "POLICY",
      id: "policy:002",
      scope: "scope:x",
      rule: "r",
      sourceAuthority: "a",
      adoptionMode: "forced"
    }),
    false
  );
});

test("isEngagement accepts a minimal valid engagement", () => {
  const engagement = {
    kind: "ENGAGEMENT",
    id: "engagement:001",
    scope: "scope:engagement/ship-v1",
    charter: { goal: "ship v1" },
    roleBindings: [],
    controls: [],
    policies: [],
    successCriteria: []
  };

  assert.equal(isEngagement(engagement), true);
});

test("isAmendment accepts a minimal valid amendment", () => {
  const amendment = {
    kind: "AMENDMENT",
    id: "amendment:001",
    targetKind: "ENGAGEMENT",
    targetId: "engagement:001",
    baseArtifactHash: "sha256:aaa",
    changes: [{ op: "set", path: "/charter/goal", value: "ship v1.1" }],
    signatures: []
  };

  assert.equal(isAmendment(amendment), true);
});

test("isAmendment rejects when targetKind is not a canonical artifact kind", () => {
  assert.equal(
    isAmendment({
      kind: "AMENDMENT",
      id: "amendment:002",
      targetKind: "NOTHING",
      targetId: "x",
      baseArtifactHash: "sha256:a",
      changes: [],
      signatures: []
    }),
    false
  );
});

test("isMandate accepts a minimal valid mandate", () => {
  const mandate = {
    kind: "MANDATE",
    id: "mandate:001",
    instance: "alice@org",
    role: "CONDUCTOR",
    scope: "scope:engagement/ship-v1",
    rights: ["sign", "amend"]
  };

  assert.equal(isMandate(mandate), true);
});

test("isMandate rejects unknown roles", () => {
  assert.equal(
    isMandate({
      kind: "MANDATE",
      id: "mandate:002",
      instance: "x",
      role: "GHOST",
      scope: "s",
      rights: []
    }),
    false
  );
});

const MANDATE_BASE = {
  kind: "MANDATE",
  id: "mandate:exp-1",
  instance: "alice@org",
  role: "CONDUCTOR",
  scope: "scope:engagement/ship-v1",
  rights: ["sign"]
};
const T0 = Date.parse("2026-12-05T12:00:00.000Z");

test("validateMandate accepts valid future RFC 3339 expiresAt (UTC and offset)", () => {
  const futureUtc = { ...MANDATE_BASE, expiresAt: "2026-12-05T12:05:00.000Z" };
  const futureOffset = { ...MANDATE_BASE, expiresAt: "2026-12-05T14:05:00+02:00" };
  assert.deepEqual(validateMandate(futureUtc, { now: T0 }), { ok: true });
  assert.equal(isMandate(futureUtc, { now: T0 }), true);
  assert.deepEqual(validateMandate(futureOffset, { now: T0 }), { ok: true });
  // Each boundary is far enough from `now` to discriminate ANY of the rejections
  // this validator can emit, so a pass here means "accepted", not "accepted by
  // accident": the merge-base (which ignored expiresAt) passed them too.
  for (const accepted of [
    { expiresAt: new Date(T0 + H2A_DEFAULT_MAX_SKEW_MS + 1).toISOString(), options: { now: T0 } },
    { expiresAt: new Date(T0 + 1).toISOString(), options: { now: T0, maxSkewMs: 0 } }
  ]) {
    assert.deepEqual(
      validateMandate({ ...MANDATE_BASE, expiresAt: accepted.expiresAt }, accepted.options),
      { ok: true }
    );
  }
});

test("validateMandate accepts RFC 3339 lowercase separators (section 5.6: t and z)", () => {
  for (const expiresAt of [
    "2026-12-05t12:05:00z",
    "2026-12-05t12:05:00.000z",
    "2026-12-05T12:05:00z",
    "2026-12-05t14:05:00+02:00"
  ]) {
    assert.deepEqual(validateMandate({ ...MANDATE_BASE, expiresAt }, { now: T0 }), { ok: true });
  }
});

test("validateMandate refuses at expiry boundary (now >= expiresAt) and within clock skew", () => {
  const atExpiry = { ...MANDATE_BASE, expiresAt: new Date(T0).toISOString() };
  assert.deepEqual(validateMandate(atExpiry, { now: T0, maxSkewMs: 0 }), { ok: false, reason: "expired" });
  assert.deepEqual(validateMandate(atExpiry, { now: T0 }), { ok: false, reason: "expired" });
  assert.equal(isMandate(atExpiry, { now: T0 }), false);
  const atSkew = { ...MANDATE_BASE, expiresAt: new Date(T0 + H2A_DEFAULT_MAX_SKEW_MS).toISOString() };
  assert.deepEqual(validateMandate(atSkew, { now: T0 }), { ok: false, reason: "expired" });
});

test("validateMandate refuses after expiry", () => {
  const past = { ...MANDATE_BASE, expiresAt: "2026-12-05T11:59:59.000Z" };
  assert.deepEqual(validateMandate(past, { now: T0 }), { ok: false, reason: "expired" });
  assert.equal(isMandate(past, { now: T0 }), false);
});

test("validateMandate refuses malformed RFC 3339 expiresAt and invalid clock (fail-closed)", () => {
  for (const bad of ["not-a-date", "", "2026-12-05", "2026-12-05T12:00:00", "2026-02-30T00:00:00Z", "2026-12-05T12:00:00+25:00", 123, null]) {
    assert.deepEqual(validateMandate({ ...MANDATE_BASE, expiresAt: bad }, { now: T0 }), { ok: false, reason: "invalid-expires-at" });
    assert.equal(isMandate({ ...MANDATE_BASE, expiresAt: bad }, { now: T0 }), false);
  }
  const future = { ...MANDATE_BASE, expiresAt: "2026-12-05T12:05:00.000Z" };
  assert.deepEqual(validateMandate(future, { now: Number.NaN }), { ok: false, reason: "invalid-clock" });
  assert.deepEqual(validateMandate(future, { now: T0, maxSkewMs: -1 }), { ok: false, reason: "invalid-clock" });
});

test("validateMandate keeps absence contract when expiresAt is missing", () => {
  assert.deepEqual(validateMandate(MANDATE_BASE, { now: T0 }), { ok: true });
  assert.equal(isMandate(MANDATE_BASE, { now: T0 }), true);
});

test("validateMandate refuses an invalid clock even when expiresAt is absent", () => {
  // The absent-expiry shortcut must not short-circuit the clock check, or
  // `{expiresAt: undefined, now: NaN}` would be a fail-open acceptance.
  assert.deepEqual(validateMandate(MANDATE_BASE, { now: Number.NaN }), { ok: false, reason: "invalid-clock" });
  assert.deepEqual(validateMandate(MANDATE_BASE, { now: T0, maxSkewMs: Number.NaN }), { ok: false, reason: "invalid-clock" });
  assert.deepEqual(validateMandate(MANDATE_BASE, { now: T0, maxSkewMs: -1 }), { ok: false, reason: "invalid-clock" });
  assert.equal(isMandate(MANDATE_BASE, { now: Number.NaN }), false);
});

test("validateMandate refuses a mandate whose required fields are empty strings", () => {
  const empties = {
    id: "",
    instance: "",
    scope: ""
  };
  for (const [field, empty] of Object.entries(empties)) {
    assert.deepEqual(
      validateMandate({ ...MANDATE_BASE, [field]: empty }, { now: T0 }),
      { ok: false, reason: "invalid-mandate" }
    );
  }
});

test("validateMandate refuses each malformed mandate reason", () => {
  const malformed = {
    "non-object": "MANDATE",
    "wrong-kind": { ...MANDATE_BASE, kind: "POLICY" },
    "missing-id": { ...MANDATE_BASE, id: undefined },
    "empty-id": { ...MANDATE_BASE, id: "" },
    "missing-instance": { ...MANDATE_BASE, instance: undefined },
    "empty-instance": { ...MANDATE_BASE, instance: "" },
    "unknown-role": { ...MANDATE_BASE, role: "GHOST" },
    "missing-scope": { ...MANDATE_BASE, scope: undefined },
    "empty-scope": { ...MANDATE_BASE, scope: "" },
    "missing-rights": { ...MANDATE_BASE, rights: undefined },
    "non-string-rights": { ...MANDATE_BASE, rights: ["sign", 1] }
  };
  for (const [label, value] of Object.entries(malformed)) {
    assert.deepEqual(
      validateMandate(value, { now: T0 }),
      { ok: false, reason: "invalid-mandate" },
      label
    );
  }
});

test("isAuthority accepts an instance authority", () => {
  const authority = {
    kind: "AUTHORITY",
    id: "authority:001",
    authorityKind: "instance",
    members: ["alice@org"]
  };

  assert.equal(isAuthority(authority), true);
});

test("isAuthority accepts a quorum authority with threshold", () => {
  const authority = {
    kind: "AUTHORITY",
    id: "authority:002",
    authorityKind: "quorum",
    members: ["alice@org", "bob@org", "carol@org"],
    threshold: 2
  };

  assert.equal(isAuthority(authority), true);
});

test("isAuthority rejects a quorum without a threshold", () => {
  assert.equal(
    isAuthority({
      kind: "AUTHORITY",
      id: "authority:003",
      authorityKind: "quorum",
      members: ["alice@org", "bob@org"]
    }),
    false
  );
});

test("isSignature accepts a valid signature", () => {
  assert.equal(
    isSignature({ by: "alice@org", alg: "ed25519", value: "abc" }),
    true
  );
});

test("isSignature rejects missing fields", () => {
  assert.equal(isSignature({ by: "x", alg: "ed25519" }), false);
});

test("isEnforcementPlan accepts a minimal valid plan", () => {
  const plan = {
    kind: "ENFORCEMENT_PLAN",
    id: "enforce:001",
    scope: "scope:org/antoine",
    controls: [],
    escalations: [],
    triggers: []
  };

  assert.equal(isEnforcementPlan(plan), true);
});
