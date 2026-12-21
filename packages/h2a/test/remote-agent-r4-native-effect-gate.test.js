import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  acquireRunnerLock,
  createNativeEffectGate,
  createRunnerEffectGate,
  disableRemoteControlServing,
  localBootDeadline,
  publishQualifiedClockAnchor,
  publishRunnerAuthority,
  revokeAllShareOptIns,
  setShareOptIn
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import { readBootMs } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-authority-store";

// H2A-RA r4 (BRIEF §8 "The native host independently requires: … current share
// revision … no local deny or kill state", §5.6 "A new share revision
// invalidates every channel, lease and frame bound to the previous one"),
// tests RA-R4-03 and RA-R4-04 for the native gate.
//
// This is the ONE function the effect boundary calls. It composes the two
// authorities that must both hold — the durable runner authority (§8) and the
// share the session currently lives under (§5) — and answers a plain refusal,
// never a throw. Every missing piece is a denial: an unwired store, an absent
// entry, a superseded revision, a latched runner.

const NOW = 1_700_000_000_000;

function fixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "r4gate-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  for (const dir of [root, configHome, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home"),
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configHome,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_REMOTE_SHARE_MODE: "opt-in"
  };
  const options = { root, configDir: configHome, env, now: () => NOW, readBootMs: () => 1_000_000 };
  return { base, root, configHome, env, options };
}

const IDS = { brokerGeneration: "11", bootId: "12", trunkId: "13" };

/** The boot reading this host actually holds: the gate projects onto it. */
function liveBootMs() {
  const bootMs = readBootMs({});
  assert.ok(bootMs !== null, "publishRunnerAuthority needs CLOCK_BOOTTIME too");
  return bootMs;
}
const SID = "n-0123456789abcdef0123456789abcdef";

/**
 * Take the runner lock and return the incarnation that owns it. The gate
 * re-reads the lock owner on every check (§3: "a runner crash invalidates its
 * native-host authority"), so a fixture that publishes an authority without
 * holding the slot describes a runner that is already gone.
 */
function claimRunner(options) {
  const claim = acquireRunnerLock({ waitMs: 0, ...options });
  assert.equal(claim.ok, true, "the fixture must own the runner lock");
  return claim.handle.owner.token;
}

function publishAuthority(options, overrides = {}) {
  publishAnchor(options);
  return publishRunnerAuthority({
    ...options,
    ...IDS,
    runnerIncarnation: "runner-inc-1",
    authorityExpiresAtMs: NOW + 60_000,
    serverNowMs: NOW,
    ...overrides
  });
}

function optIn(options, extra = {}) {
  return setShareOptIn({
    ...options,
    sid: SID,
    hostGeneration: "gen-1",
    incarnation: "inc-1",
    ...extra
  });
}

/**
 * Publish the qualified clock anchor the gate requires. Without it no deadline
 * can be judged on this host, so the gate refuses everything (§8 "qualified
 * clock").
 */
function publishAnchor(options, overrides = {}) {
  const bootTimeMs = options.readBootMs !== undefined ? options.readBootMs() : liveBootMs();
  const anchorSample = { bootTimeMs, utcMs: NOW, utcErrorBoundMs: 50 };
  const boundExpiresAtMs = overrides.boundExpiresAtMs ?? NOW + 60_000;
  const published = publishQualifiedClockAnchor({
    root: options.root,
    // REVUE Q4: one record, one rename, so the boundary can compare the sample,
    // the deadline and the identity instead of trusting an unpaired file.
    anchor: {
      sample: anchorSample,
      boundExpiresAtMs,
      bootDeadlineMs: overrides.bootDeadlineMs ?? localBootDeadline(anchorSample, boundExpiresAtMs),
      ...(overrides.identity ?? IDS)
    },
    replace: true
  });
  assert.equal(published.ok, true, "the fixture must publish a qualified clock anchor");
}

test("RA-R4-03: a current authority and a current share revision are allowed", () => {
  const fx = fixture();
  try {
    assert.equal(publishAuthority(fx.options, { runnerIncarnation: claimRunner(fx.options) }).state, "valid");
    const opted = optIn(fx.options);
    assert.equal(opted.ok, true);
    // Asked the way the boundary asks it: with the identity the link was
    // authenticated as. A gate naming no identity at all refuses
    // `identity-absent` before it looks at any share.
    const gate = createNativeEffectGate(fx.options);
    const ask = (frame) => gate(frame, IDS);
    const decision = ask({
      sid: SID,
      generation: "gen-1",
      incarnation: "inc-1",
      operation: "term.in",
      epoch: "1",
      shareRevision: opted.entry.shareRevision
    });
    assert.deepEqual(decision, { allowed: true });
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-03: a frame naming a superseded share revision is refused", () => {
  const fx = fixture();
  try {
    publishAuthority(fx.options, { runnerIncarnation: claimRunner(fx.options) });
    const first = optIn(fx.options);
    // Off/on of the SAME incarnation mints a new revision: the frame in hand
    // names a share that no longer exists.
    const second = optIn(fx.options);
    assert.notEqual(first.entry.shareRevision, second.entry.shareRevision);
    // Asked the way the boundary asks it: with the identity the link was
    // authenticated as. A gate naming no identity at all refuses
    // `identity-absent` before it looks at any share.
    const gate = createNativeEffectGate(fx.options);
    const ask = (frame) => gate(frame, IDS);
    const stale = ask({
      sid: SID,
      generation: "gen-1",
      incarnation: "inc-1",
      operation: "term.resize",
      shareRevision: first.entry.shareRevision
    });
    assert.equal(stale.allowed, false);
    assert.equal(stale.reason, "stale-share-revision");
    const current = ask({
      sid: SID,
      generation: "gen-1",
      incarnation: "inc-1",
      operation: "term.resize",
      shareRevision: second.entry.shareRevision
    });
    assert.deepEqual(current, { allowed: true });
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-04: no share entry refuses every operation immediately", () => {
  const fx = fixture();
  try {
    publishAuthority(fx.options, { runnerIncarnation: claimRunner(fx.options) });
    optIn(fx.options);
    // The local deny commits before any agent notification. After it, nothing
    // the native host is asked to do may proceed.
    const revoked = revokeAllShareOptIns(fx.options);
    assert.equal(revoked.ok, true);
    // Asked the way the boundary asks it: with the identity the link was
    // authenticated as. A gate naming no identity at all refuses
    // `identity-absent` before it looks at any share.
    const gate = createNativeEffectGate(fx.options);
    const ask = (frame) => gate(frame, IDS);
    for (const operation of ["term.in", "term.resize", "term.stop", "acquire", "observe"]) {
      const decision = gate({
        sid: SID,
        generation: "gen-1",
        incarnation: "inc-1",
        operation,
        ...(operation === "acquire" || operation === "term.in" ? { epoch: "1" } : {})
      });
      assert.equal(decision.allowed, false, `${operation} must be refused after the deny`);
    }
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-05: a latched runner serves nothing, whatever the share says", () => {
  const fx = fixture();
  try {
    publishAuthority(fx.options, { runnerIncarnation: claimRunner(fx.options) });
    const opted = optIn(fx.options);
    disableRemoteControlServing(fx.root, NOW);
    // Asked the way the boundary asks it: with the identity the link was
    // authenticated as. A gate naming no identity at all refuses
    // `identity-absent` before it looks at any share.
    const gate = createNativeEffectGate(fx.options);
    const ask = (frame) => gate(frame, IDS);
    const decision = ask({
      sid: SID,
      generation: "gen-1",
      incarnation: "inc-1",
      operation: "term.in",
      epoch: "1",
      shareRevision: opted.entry.shareRevision
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "serving-disabled");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-10: no durable runner authority refuses, even with a live share", () => {
  const fx = fixture();
  try {
    const opted = optIn(fx.options);
    // Asked the way the boundary asks it: with the identity the link was
    // authenticated as. A gate naming no identity at all refuses
    // `identity-absent` before it looks at any share.
    const gate = createNativeEffectGate(fx.options);
    const ask = (frame) => gate(frame, IDS);
    const decision = ask({
      sid: SID,
      generation: "gen-1",
      incarnation: "inc-1",
      operation: "term.in",
      epoch: "1",
      shareRevision: opted.entry.shareRevision
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "authority-absent");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-10: a mismatched identity refuses before the share is even consulted", () => {
  const fx = fixture();
  try {
    publishAuthority(fx.options, { bootId: "99", runnerIncarnation: claimRunner(fx.options) });
    const opted = optIn(fx.options);
    const gate = createNativeEffectGate({ ...fx.options, identity: IDS });
    const decision = gate({
      sid: SID,
      generation: "gen-1",
      incarnation: "inc-1",
      operation: "term.stop",
      shareRevision: opted.entry.shareRevision
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "authority-boot-mismatch");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-03: the gate never throws, whatever the store holds", () => {
  const fx = fixture();
  try {
    const gate = createNativeEffectGate({
      ...fx.options,
      // A store that cannot even be listed is uncertainty, not a grant.
      configDir: join(fx.base, "missing-config"),
      readBootMs: () => null
    });
    const decision = gate({
      sid: SID,
      generation: "gen-1",
      incarnation: "inc-1",
      operation: "term.in",
      epoch: "1"
    });
    assert.equal(decision.allowed, false);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-04: the runner-built gate authorizes a live share and denies it once revoked", () => {
  const fx = fixture();
  try {
    // This is the wiring `up` uses: the identity comes from the record the
    // runner itself published, so no caller supplies it by hand.
    assert.equal(
      publishAuthority(fx.options, { runnerIncarnation: claimRunner(fx.options) }).state,
      "valid"
    );
    const opted = optIn(fx.options);
    assert.equal(opted.ok, true);
    const gate = createRunnerEffectGate(fx.options);
    const frame = {
      sid: SID,
      generation: "gen-1",
      incarnation: "inc-1",
      operation: "term.in",
      epoch: "1",
      shareRevision: opted.entry.shareRevision
    };
    assert.deepEqual(gate(frame), { allowed: true });
    // §3.4: the local deny takes effect at the boundary with no agent round
    // trip, so the very next effect is refused. A global revoke removes the
    // entry outright, which is why the boundary reports the vanished
    // incarnation rather than a per-sid exclusion: an entry that is not there
    // cannot be matched, and nothing about the frame can bring it back.
    assert.equal(revokeAllShareOptIns(fx.options).ok, true);
    const denied = gate(frame);
    assert.equal(denied.allowed, false);
    assert.equal(denied.reason, "stale-incarnation");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-04: the runner-built gate denies before the runner has published an identity", () => {
  const fx = fixture();
  try {
    // No record yet: the gate holds no identity and must deny, never fall back
    // to trusting whatever the store happens to contain later.
    const gate = createRunnerEffectGate(fx.options);
    const opted = optIn(fx.options);
    const decision = gate({
      sid: SID,
      generation: "gen-1",
      incarnation: "inc-1",
      operation: "term.in",
      epoch: "1",
      shareRevision: opted.entry.shareRevision
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "authority-absent");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-04: the client carries the runner gate to the terminal bridge", async () => {
  const fx = fixture();
  try {
    assert.equal(
      publishAuthority(fx.options, { runnerIncarnation: claimRunner(fx.options) }).state,
      "valid"
    );
    const opted = optIn(fx.options);
    const { TrunkClient } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index");
    // A connector that is never opened: this test is about the object the
    // consumer receives, not about a live link.
    const connector = {
      open() {
        throw new Error("not opened in this test");
      }
    };
    const client = new TrunkClient({
      root: fx.root,
      env: fx.env,
      enrolment: { meshId: "m", endpoint: "wss://x", tenantId: "t", enrolmentRef: "e", nodeId: "n" },
      connector,
      clock: { now: () => NOW, stopWatch() {} },
      catalogue: { current: () => ({ rows: [] }) },
      runnerAuthority: createRunnerEffectGate(fx.options)
    });
    const authority = client.getRunnerAuthority();
    assert.equal(typeof authority, "function", "the bridge must receive a check, not undefined");
    const frame = {
      sid: SID,
      generation: "gen-1",
      incarnation: "inc-1",
      operation: "term.in",
      epoch: "1",
      shareRevision: opted.entry.shareRevision
    };
    assert.deepEqual(authority(frame), { allowed: true });
    assert.equal(revokeAllShareOptIns(fx.options).ok, true);
    assert.equal(authority(frame).allowed, false);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

for (const operation of ["sx.input", "sx.permission"]) {
  test(`H11 ${operation} requires live consent, epoch and both qualified deadlines at the runner gate`, t => {
    const fx = fixture();
    t.after(() => rmSync(fx.base, { recursive: true }));
    publishAuthority(fx.options, { runnerIncarnation: claimRunner(fx.options) });
    const gate = createNativeEffectGate({ ...fx.options, identity: IDS });
    const request = {
      sid: SID, generation: "gen-1", incarnation: "inc-1", operation, epoch: "1",
      leaseExpiresAtMs: NOW + 30_000, grantExpiresAtMs: NOW + 10_000,
      shareRevision: optIn(fx.options).entry.shareRevision
    };
    assert.equal(gate(request).allowed, false);
    request.shareRevision = optIn(fx.options, { liveChat: true }).entry.shareRevision;
    assert.equal(gate(request).allowed, true);
    for (const patch of [
      { shareRevision: undefined }, { epoch: undefined }, { epoch: "0" }, { epoch: "2.2" },
      { leaseExpiresAtMs: NOW }, { grantExpiresAtMs: NOW + 5 },
      { leaseExpiresAtMs: undefined }, { grantExpiresAtMs: undefined }
    ]) {
      assert.equal(gate({ ...request, ...patch }).allowed, false, Object.keys(patch)[0]);
    }
  });
}
