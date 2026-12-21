import assert from "node:assert/strict";
import test from "node:test";

import {
  AUTHORITY_IDS_VERSION,
  isCanonicalDecimalString,
  isShareRevision,
  parseAuthorityIds,
  serializeAuthorityIds
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// H2A-RA r4 (BRIEF §4, §5, §7): the identity values that bind a remote
// authority -- broker generation, boot, trunk, share revision and absolute
// deadline -- travel as canonical decimal strings, and both lanes share this
// one serializer. Parsing is fail-closed: a padded, signed or non-decimal
// generation, a short share revision or a deadline outside the safe integer
// range is a refusal, never a coerced default.

const IDS = {
  brokerGeneration: "18446744073709551617",
  bootId: "7",
  trunkId: "42",
  shareRevision: "AAECAwQFBgcICQoLDA0ODw",
  authorityExpiresAtMs: 1_700_000_000_000
};

test("authority ids round-trip through the shared serializer", () => {
  assert.equal(AUTHORITY_IDS_VERSION, 1);
  const wire = serializeAuthorityIds(IDS);
  assert.deepEqual(wire, { ...IDS });
  const parsed = parseAuthorityIds(wire);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.ids, IDS);
});

test("generations stay exact decimal strings beyond 2^53", () => {
  // A generation larger than Number.MAX_SAFE_INTEGER keeps every digit: that is
  // the whole reason the wire carries strings.
  const wire = serializeAuthorityIds(IDS);
  assert.equal(wire.brokerGeneration, "18446744073709551617");
  assert.equal(typeof wire.brokerGeneration, "string");
  assert.equal(isCanonicalDecimalString("0"), true);
  assert.equal(isCanonicalDecimalString("18446744073709551617"), true);
  for (const bad of ["01", "+1", "-1", "1e3", " 1", "1 ", "0x10", "", "١"]) {
    assert.equal(isCanonicalDecimalString(bad), false, `"${bad}" is not canonical`);
  }
  assert.equal(isCanonicalDecimalString(7), false);
});

test("a share revision is 128 bits of unpadded base64url", () => {
  assert.equal(isShareRevision(IDS.shareRevision), true);
  for (const bad of ["short", "AAECAwQFBgcICQoLDA0ODw==", "Zm9vYmFyYmF6cXV4MTIzNDU2N", "Zm9vYmFyYmF6cXV4MTIzNDU2+", 4]) {
    assert.equal(isShareRevision(bad), false);
  }
});

test("parsing refuses malformed authority ids, field by field", () => {
  const cases = [
    [{ ...IDS, brokerGeneration: "007" }, "brokerGeneration"],
    [{ ...IDS, bootId: 7 }, "bootId"],
    [{ ...IDS, trunkId: "" }, "trunkId"],
    [{ ...IDS, shareRevision: "short" }, "shareRevision"],
    [{ ...IDS, authorityExpiresAtMs: 1.5 }, "authorityExpiresAtMs"],
    [{ ...IDS, authorityExpiresAtMs: Number.MAX_SAFE_INTEGER + 2 }, "authorityExpiresAtMs"],
    [{ ...IDS, authorityExpiresAtMs: "1700000000000" }, "authorityExpiresAtMs"]
  ];
  for (const [raw, field] of cases) {
    const parsed = parseAuthorityIds(raw);
    assert.equal(parsed.ok, false, `${String(field)} must refuse`);
    assert.equal(parsed.reason, "authority-ids-malformed");
    assert.equal(parsed.field, field);
  }
});

test("parsing refuses a missing or unknown field instead of guessing", () => {
  const { bootId: _omitted, ...missing } = IDS;
  assert.deepEqual(parseAuthorityIds(missing), {
    ok: false,
    reason: "authority-ids-malformed",
    field: "bootId"
  });
  assert.deepEqual(parseAuthorityIds({ ...IDS, extra: "1" }), {
    ok: false,
    reason: "authority-ids-malformed",
    field: "unknown-field"
  });
  assert.deepEqual(parseAuthorityIds(null), {
    ok: false,
    reason: "authority-ids-malformed",
    field: "not-an-object"
  });
  assert.deepEqual(parseAuthorityIds([]), {
    ok: false,
    reason: "authority-ids-malformed",
    field: "not-an-object"
  });
});
