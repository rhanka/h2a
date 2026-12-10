import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  REMOTE_QUALIFIED_CLOCK_FILENAME,
  readPublishedQualifiedClock,
  publishQualifiedClockAnchor,
  resolveQualifiedClockPath
} from "../dist/runtime/remote-agent/index.js";

// H2A-RA r4 (BRIEF §7 "For each received absolute deadline `D`: … The native
// host requires both its qualified UTC upper bound and boot-time sample to
// remain before their respective deadline bounds"), tests RA-R4-08 and
// RA-R4-09 (anchor half).
//
// The anchor is the sample that was taken when the authority was established.
// It has to be durable and machine-global, because the process that ends up
// enforcing the deadline is the native host, not the process that held the
// handshake. What must NOT happen is the anchor moving: a host that re-reads
// its clock after the fact must not produce a later bound for the same
// deadline, because that is the extension the brief forbids.

const READY = 1_700_000_000_000;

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
      sample: { bootTimeMs: 1_111, utcMs: READY, utcErrorBoundMs: 7 }
    });
    assert.equal(published.ok, true, "a well-formed sample publishes");
    const read = readPublishedQualifiedClock({ root: fx.root });
    assert.equal(read.state, "valid");
    assert.deepEqual(read.sample, { bootTimeMs: 1_111, utcMs: READY, utcErrorBoundMs: 7 });
    const raw = readFileSync(resolveQualifiedClockPath(fx.root), "utf8");
    assert.match(raw, /"utcErrorBoundMs"/);
    assert.equal(REMOTE_QUALIFIED_CLOCK_FILENAME, "qualified-clock.json");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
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

test("RA-R4-08: an unqualified or malformed anchor refuses instead of being repaired", () => {
  const fx = fixture();
  try {
    // An uncertainty beyond the qualification limit is not clamped to it.
    const tooWide = publishQualifiedClockAnchor({
      root: fx.root,
      sample: { bootTimeMs: 10, utcMs: READY, utcErrorBoundMs: 5_000 }
    });
    assert.equal(tooWide.ok, false);
    assert.equal(readPublishedQualifiedClock({ root: fx.root }).state, "absent", "nothing was written");

    // A negative reading is not "just after boot".
    const negative = publishQualifiedClockAnchor({
      root: fx.root,
      sample: { bootTimeMs: -1, utcMs: READY, utcErrorBoundMs: 1 }
    });
    assert.equal(negative.ok, false);

    // A hand-written file with a bad bound is refused, not coerced.
    const path = resolveQualifiedClockPath(fx.root);
    mkdirSync(join(fx.root, "remote-control"), { recursive: true, mode: 0o700 });
    writeFileSync(path, '{"version":1,"bootTimeMs":1,"utcMs":1,"utcErrorBoundMs":"13"}\n', { mode: 0o600 });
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
      sample: { bootTimeMs: 1_000, utcMs: READY, utcErrorBoundMs: 0 }
    });
    // A second handshake would be a NEW authority, but while one is already
    // anchored the stored sample must not be moved later out from under it.
    const second = publishQualifiedClockAnchor({
      root: fx.root,
      sample: { bootTimeMs: 9_999, utcMs: READY + 9_000, utcErrorBoundMs: 0 }
    });
    assert.equal(second.ok, false);
    assert.equal(second.reason, "anchor-already-published");
    const read = readPublishedQualifiedClock({ root: fx.root });
    assert.deepEqual(read.sample, { bootTimeMs: 1_000, utcMs: READY, utcErrorBoundMs: 0 });

    // An explicit reset is what a fresh authority does, and only that.
    const reset = publishQualifiedClockAnchor({
      root: fx.root,
      replace: true,
      sample: { bootTimeMs: 9_999, utcMs: READY + 9_000, utcErrorBoundMs: 0 }
    });
    assert.equal(reset.ok, true);
    assert.equal(readPublishedQualifiedClock({ root: fx.root }).sample.bootTimeMs, 9_999);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});
