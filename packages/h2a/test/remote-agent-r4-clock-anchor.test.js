import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  QUALIFIED_CLOCK_ANCHOR_VERSION,
  REMOTE_QUALIFIED_CLOCK_FILENAME,
  readPublishedQualifiedClock,
  publishQualifiedClockAnchor,
  resolveQualifiedClockPath
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// H2A-RA r4 (BRIEF §7 "For each received absolute deadline `D`: … The native
// host requires both its qualified UTC upper bound and boot-time sample to
// remain before their respective deadline bounds"), tests RA-R4-08 and
// RA-R4-09 (anchor half), as amended by REVUE Q4.
//
// The anchor is ONE atomic record: the sample taken when the authority was
// established, the deadline it was taken for, the boot bound projected from it,
// and the identity that deadline belongs to. It has to be durable and
// machine-global, because the process that ends up enforcing the deadline is the
// native host, not the process that held the handshake. What must NOT happen is
// the anchor moving: a host that re-reads its clock after the fact must not
// produce a later bound for the same deadline, because that is the extension the
// brief forbids. A record that states a sample without a deadline (the retired
// version 1 shape) is refused for the same reason: it cannot be judged.

const READY = 1_700_000_000_000;
const IDS = { brokerGeneration: "11", bootId: "12", trunkId: "13" };
const EXPIRES = READY + 600_000;

function anchor(sample, overrides = {}) {
  return {
    sample,
    boundExpiresAtMs: EXPIRES,
    bootDeadlineMs: sample.bootTimeMs + 500_000,
    ...IDS,
    ...overrides
  };
}

function fixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "r4q-"));
  const root = join(base, "store");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return { base, root };
}

test("RA-R4-08: an anchor is published privately and reads back exactly", () => {
  const fx = fixture();
  try {
    const published = publishQualifiedClockAnchor({
      root: fx.root,
      anchor: anchor({ bootTimeMs: 1_111, utcMs: READY, utcErrorBoundMs: 7 })
    });
    assert.equal(published.ok, true, "a well-formed anchor publishes");
    const read = readPublishedQualifiedClock({ root: fx.root });
    assert.equal(read.state, "valid");
    assert.deepEqual(read.anchor.sample, { bootTimeMs: 1_111, utcMs: READY, utcErrorBoundMs: 7 });
    // The deadline the sample was taken for and the identity it belongs to are
    // part of the SAME record: a reader never has to pair two files.
    assert.equal(read.anchor.boundExpiresAtMs, EXPIRES);
    assert.equal(read.anchor.bootDeadlineMs, 1_111 + 500_000);
    assert.equal(read.anchor.brokerGeneration, IDS.brokerGeneration);
    assert.equal(read.anchor.bootId, IDS.bootId);
    assert.equal(read.anchor.trunkId, IDS.trunkId);
    const raw = readFileSync(resolveQualifiedClockPath(fx.root), "utf8");
    assert.match(raw, /"utcErrorBoundMs"/);
    assert.match(raw, new RegExp(`"version":${QUALIFIED_CLOCK_ANCHOR_VERSION}`));
    assert.equal(REMOTE_QUALIFIED_CLOCK_FILENAME, "qualified-clock.json");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5 interop: v2 round-trips broker hex bootId and base64url trunkId", (t) => {
  const { root, base } = fixture();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const pair = anchor({ bootTimeMs: 1_111, utcMs: READY, utcErrorBoundMs: 7 }, {
    brokerGeneration: "18446744073709551617",
    bootId: "0123456789abcdef0123456789abcdef",
    trunkId: "aB-_0123456789abcdefgQ"
  });
  assert.deepEqual(publishQualifiedClockAnchor({ root, anchor: pair }), { ok: true });
  assert.deepEqual(readPublishedQualifiedClock({ root }), { state: "valid", anchor: pair });
  for (const bad of [{ brokerGeneration: "07" }, { bootId: "" }, { trunkId: "a/b" },
    { bootId: "a".repeat(65) }, { trunkId: 42 }, { bootId: null }]) {
    const malformed = { ...pair, ...bad };
    assert.deepEqual(publishQualifiedClockAnchor({ root, anchor: malformed, replace: true }),
      { ok: false, reason: "anchor-invalid" });
    writeFileSync(resolveQualifiedClockPath(root), JSON.stringify({ version: 2, ...malformed }));
    assert.equal(readPublishedQualifiedClock({ root }).state, "invalid");
  }
});

test("RA-R4-08: an absent anchor is a named state, never a synthesized sample", () => {
  const fx = fixture();
  try {
    const read = readPublishedQualifiedClock({ root: fx.root });
    assert.equal(read.state, "absent");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-08: an unqualified or unpaired anchor refuses instead of being repaired", () => {
  const fx = fixture();
  try {
    // An uncertainty beyond the qualification limit is not clamped to it.
    const tooWide = publishQualifiedClockAnchor({
      root: fx.root,
      anchor: anchor({ bootTimeMs: 10, utcMs: READY, utcErrorBoundMs: 5_000 })
    });
    assert.equal(tooWide.ok, false);
    assert.equal(readPublishedQualifiedClock({ root: fx.root }).state, "absent", "nothing was written");

    // A negative reading is not "just after boot".
    const negative = publishQualifiedClockAnchor({
      root: fx.root,
      anchor: anchor({ bootTimeMs: -1, utcMs: READY, utcErrorBoundMs: 1 })
    });
    assert.equal(negative.ok, false);

    // Neither half of the pairing may be missing: a sample with no deadline,
    // and a deadline with no projected boot bound, are both unusable.
    assert.equal(publishQualifiedClockAnchor({ root: fx.root, anchor: anchor({ bootTimeMs: 1, utcMs: READY, utcErrorBoundMs: 1 }, { boundExpiresAtMs: 0 }) }).ok, false);
    assert.equal(publishQualifiedClockAnchor({ root: fx.root, anchor: anchor({ bootTimeMs: 1, utcMs: READY, utcErrorBoundMs: 1 }, { bootDeadlineMs: null }) }).ok, false);

    // A hand-written file with a bad bound is refused, not coerced.
    const path = resolveQualifiedClockPath(fx.root);
    mkdirSync(join(fx.root, "remote-control"), { recursive: true, mode: 0o700 });
    writeFileSync(
      path,
      `${JSON.stringify({ version: 2, sample: { bootTimeMs: 1, utcMs: 1, utcErrorBoundMs: "13" }, boundExpiresAtMs: EXPIRES, bootDeadlineMs: 1, ...IDS })}\n`,
      { mode: 0o600 }
    );
    assert.equal(readPublishedQualifiedClock({ root: fx.root }).state, "invalid");

    // The retired version 1 shape states a sample with no deadline: it cannot be
    // judged against one, so it is invalid rather than silently upgraded.
    writeFileSync(path, `{"version":1,"bootTimeMs":1,"utcMs":${READY},"utcErrorBoundMs":1}\n`, { mode: 0o600 });
    assert.equal(readPublishedQualifiedClock({ root: fx.root }).state, "invalid");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-09: a later anchor never replaces the one a deadline was matched to", () => {
  const fx = fixture();
  try {
    publishQualifiedClockAnchor({
      root: fx.root,
      anchor: anchor({ bootTimeMs: 1_000, utcMs: READY, utcErrorBoundMs: 0 })
    });
    // A second handshake would be a NEW authority, but while one is already
    // anchored the stored pair must not be moved later out from under it.
    const second = publishQualifiedClockAnchor({
      root: fx.root,
      anchor: anchor({ bootTimeMs: 9_999, utcMs: READY + 9_000, utcErrorBoundMs: 0 }, { boundExpiresAtMs: EXPIRES + 9_000 })
    });
    assert.equal(second.ok, false);
    assert.equal(second.reason, "anchor-already-published");
    const read = readPublishedQualifiedClock({ root: fx.root });
    assert.deepEqual(read.anchor.sample, { bootTimeMs: 1_000, utcMs: READY, utcErrorBoundMs: 0 });
    assert.equal(read.anchor.boundExpiresAtMs, EXPIRES, "the deadline did not move either");

    // An explicit reset is what a fresh authority does, and only that.
    const reset = publishQualifiedClockAnchor({
      root: fx.root,
      replace: true,
      anchor: anchor({ bootTimeMs: 9_999, utcMs: READY + 9_000, utcErrorBoundMs: 0 }, { boundExpiresAtMs: EXPIRES + 9_000 })
    });
    assert.equal(reset.ok, true);
    const advanced = readPublishedQualifiedClock({ root: fx.root });
    assert.equal(advanced.anchor.sample.bootTimeMs, 9_999);
    assert.equal(advanced.anchor.boundExpiresAtMs, EXPIRES + 9_000);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});
