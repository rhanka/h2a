import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  clearShareOptIn,
  nativeCatalogueSid,
  readShareAllowlist,
  readShareOptIn,
  resolveShareAllowlistFilePath,
  revokeAllShareOptIns,
  setShareOptIn,
  validateAgainstAllowlist,
  withShareGateDecision
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// H2A-RA r4 (BRIEF §10 "Grant and authority non-resurrection"), test RA-R4-14.
//
// Any invalidated authority remains invalid. The authority the workstation
// holds is bound to the exact runner, trunk, broker generation, boot identity,
// native session and share revision; when one of them goes away nothing comes
// back on its own:
//
// - an opt-out leaves no entry behind, so a later `on` must mint a new share
//   revision rather than revive the old one;
// - a restarted host or a new incarnation of the same `sid` does not inherit
//   the previous opt-in;
// - a fresh runner start revokes what an earlier runner left shared;
// - a broker reconnect is not evidence anything local was revoked.
//
// The store, not a memory of it, is the answer: every check re-reads the file.

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "ra14-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  for (const dir of [root, configHome]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home"),
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configHome,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_TEST_FAKES: "1"
  };
  mkdirSync(env.HOME, { recursive: true, mode: 0o700 });
  return { base, root, configHome, env, options: { root, configDir: configHome, env } };
}

function cleanup(fx) {
  rmSync(fx.base, { recursive: true, force: true });
}

const now = () => Date.parse("2026-12-06T10:00:00.000Z");

test("RA-R4-14: an opt-out leaves nothing behind and a later on cannot reuse the revision", () => {
  const fx = makeFixture();
  try {
    const sid = nativeCatalogueSid("h2a-ra14-off-on");
    const triple = { sid, hostGeneration: "gen-1", incarnation: "inc-1" };
    const first = setShareOptIn({ ...triple, ...fx.options, now });
    assert.equal(first.ok, true);

    const cleared = clearShareOptIn(sid, fx.options);
    assert.equal(cleared.ok, true);
    assert.equal(cleared.removed, true);
    assert.deepEqual(cleared.entries, []);
    assert.equal(readShareOptIn({ ...fx.options, sid }), undefined);

    // The gate refuses the old triple AND the old revision outright.
    const gate = withShareGateDecision({ ...fx.options, ...triple, shareRevision: first.entry.shareRevision }, () => {
      throw new Error("the effect must not run");
    });
    assert.equal(gate.allowed, false);

    // Re-opting the unchanged incarnation is a NEW share, never the old one.
    const second = setShareOptIn({ ...triple, ...fx.options, now });
    assert.equal(second.ok, true);
    assert.notEqual(second.entry.shareRevision, first.entry.shareRevision);
    assert.equal(second.replaced, false, "an off/on is not a replacement of a live share");
    assert.equal(readShareOptIn({ ...fx.options, sid }).shareRevision, second.entry.shareRevision);

    // A frame still carrying the revoked revision is refused.
    const stale = withShareGateDecision(
      { ...fx.options, ...triple, shareRevision: first.entry.shareRevision },
      () => {
        throw new Error("the effect must not run");
      }
    );
    assert.deepEqual(stale, { allowed: false, reason: "stale-share-revision" });
  } finally {
    cleanup(fx);
  }
});

test("RA-R4-14: a restarted host or a new incarnation does not inherit the opt-in", () => {
  const fx = makeFixture();
  try {
    const sid = nativeCatalogueSid("h2a-ra14-restart");
    const first = setShareOptIn({
      sid,
      hostGeneration: "gen-1",
      incarnation: "inc-1",
      ...fx.options,
      now
    });
    assert.equal(first.ok, true);

    // A restarted host generation: same sid and incarnation, new host.
    assert.deepEqual(
      validateAgainstAllowlist(readShareAllowlist(fx.options).file, {
        sid,
        hostGeneration: "gen-2",
        incarnation: "inc-1"
      }),
      { allowed: false, reason: "stale-incarnation" }
    );
    // A new incarnation of the same CLI: same sid and host, new PTY.
    assert.deepEqual(
      validateAgainstAllowlist(readShareAllowlist(fx.options).file, {
        sid,
        hostGeneration: "gen-1",
        incarnation: "inc-2"
      }),
      { allowed: false, reason: "stale-incarnation" }
    );
    // The exact old triple is still the only one that matches: nothing was
    // re-minted behind the caller's back.
    assert.deepEqual(
      validateAgainstAllowlist(readShareAllowlist(fx.options).file, {
        sid,
        hostGeneration: "gen-1",
        incarnation: "inc-1"
      }),
      { allowed: true }
    );
  } finally {
    cleanup(fx);
  }
});

test("RA-R4-14: a fresh runner start revokes whatever an earlier runner left shared", () => {
  const fx = makeFixture();
  try {
    for (const name of ["h2a-ra14-a", "h2a-ra14-b"]) {
      const sid = nativeCatalogueSid(name);
      const opted = setShareOptIn({
        sid,
        hostGeneration: "gen-1",
        incarnation: `inc-${name}`,
        ...fx.options,
        now
      });
      assert.equal(opted.ok, true);
    }
    assert.equal(readShareAllowlist(fx.options).file.entries.length, 2);

    // BRIEF §3 startup rule: "Fresh up starts with zero shared entries,
    // including after a previously failed revocation."
    const revoked = revokeAllShareOptIns(fx.options);
    assert.equal(revoked.ok, true);
    assert.equal(revoked.revoked, 2);
    assert.deepEqual(readShareAllowlist(fx.options).file.entries, []);

    // The store on disk says so too: a crash between the revoke and the next
    // read cannot resurrect an entry from a stale image.
    const onDisk = JSON.parse(readFileSync(resolveShareAllowlistFilePath(fx.options), "utf8"));
    assert.deepEqual(onDisk.entries, []);
  } finally {
    cleanup(fx);
  }
});
