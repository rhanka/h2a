import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join, resolve } from "node:path";
import test from "node:test";

import {
  TrunkClient,
  acquireRunnerLock,
  checkQualifiedClock,
  clearQualifiedClockAnchor,
  createEmptyCatalogueSource,
  createNativeEffectGate,
  generateNodeKey,
  localBootDeadline,
  publishQualifiedClockAnchor,
  publishRunnerAuthority,
  readLinkStatusFile,
  readPublishedQualifiedClock,
  readRunnerAuthority,
  resolveQualifiedClockPath,
  resolveRunnerAuthorityPath,
  setShareOptIn
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import {
  FakeBinaryTrunkPeer,
  FakeClock,
  createSimulatedTrunkContractProvider
} from "./helpers/remote-trunk-peer.js";

// Remote activation condition (5), increment H4 (audit gaps G9, G10, G11; Q4).
//
// Three bindings are pinned here:
//
// 1. NO STALE ANCHOR (G10): a `ready` or a renewal that cannot qualify the
//    clock removes the anchor a previous authority left behind, so the gate
//    cannot keep authorizing on a sample taken for another boot reading.
// 2. FRESH PROJECTION (G11/Q4): each strictly newer `authority.renew` takes its
//    own sample and publishes its own anchor, which is what lets a multi-hour
//    session survive: one fixed anchor spends the 0.2 % rate guard and stops
//    authorizing within seconds of the handshake.
// 3. NO EXTENSION (Q4.1): a renewal whose deadline does NOT advance keeps the
//    anchor its deadline was already matched to.
//
// The anchor these tests publish is the version 2 record: ONE file pairing the
// sample with the deadline it was taken for, the boot bound projected from it,
// and the broker identity that deadline belongs to (REVUE Q4). The gate (G9)
// judges that stored pair, and refuses when either half names something other
// than the authority it is asked about.

const NOW = 1_700_000_000_000;
const BOOT_AT_NOW = 1_000_000;
const WINDOW_MS = 5_800;
const ENROLMENT = {
  meshId: "example-mesh",
  tenantId: "example-tenant",
  endpoint: "wss://remote.example.invalid/trunk",
  enrolmentRef: "enr-c5exp"
};
const IDS = { brokerGeneration: "7", bootId: "7", stateGeneration: "9", trunkId: "42" };
const ANCHOR_IDS = { brokerGeneration: "7", bootId: "7", trunkId: "42" };

/** Let a settled promise chain run; cheap and deterministic. */
const tick = () => new Promise((r) => setImmediate(r));

function fixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "c5exp-"));
  const root = join(base, "root");
  const configDir = join(base, "config");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: base,
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configDir,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_REMOTE_SHARE_MODE: "opt-in",
    H2A_TEST_FAKES: "1"
  };
  return { base, root, configDir, env };
}

/** The production sampler, injected: readings move with the link's clock. */
function liveSampler(clock, state = { qualified: true, boundMs: 40 }) {
  return {
    sample: async () => {
      if (!state.qualified) return { ok: false, reason: "clock-uncertain" };
      return {
        ok: true,
        sample: {
          bootTimeMs: BOOT_AT_NOW + (clock.now() - NOW),
          utcMs: clock.now(),
          utcErrorBoundMs: state.boundMs
        }
      };
    }
  };
}

function openLink(fx, samplerFor) {
  const clock = new FakeClock(NOW);
  const sampler = samplerFor(clock);
  const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
  assert.equal(key.state, "present");
  const contract = createSimulatedTrunkContractProvider();
  const peer = new FakeBinaryTrunkPeer({ ...ENROLMENT, contract, env: fx.env, clock });
  peer.registerEnrolment({
    nodeId: key.nodeId,
    enrolmentRef: ENROLMENT.enrolmentRef,
    publicKeyPem: key.publicKeyPem,
    fingerprint: key.fingerprint
  });
  peer.setReadyGeneration({
    ...IDS,
    serverTime: new Date(NOW).toISOString(),
    authorityExpiresAtMs: NOW + WINDOW_MS,
    hardExpiresAt: new Date(NOW + 7_200_000).toISOString()
  });
  const store = {
    configDir: fx.configDir,
    env: fx.env,
    readBootMs: () => BOOT_AT_NOW + (clock.now() - NOW)
  };
  const client = new TrunkClient({
    root: fx.root,
    env: fx.env,
    enrolment: { ...ENROLMENT, nodeId: key.nodeId },
    nodeKeyOptions: { configDir: fx.configDir, env: fx.env },
    connector: peer.createConnector("c5exp"),
    contract,
    clock: {
      now: () => clock.now(),
      setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimeout: (handle) => clock.clearTimeout(handle)
    },
    catalogue: createEmptyCatalogueSource(),
    authorityStore: store,
    runnerIncarnation: fx.runner,
    clockSampler: sampler
  });
  client.start();
  const ready = peer.allConnections()[0].decodedServerRecords.find((record) => record.t === "ready");
  assert.equal(ready?.hardExpiresAt, new Date(NOW + 7_200_000).toISOString(), "R2 ready carries an ISO hard deadline");
  assert.equal(client.getState(), "ready", "the link is ready");
  const settle = async (predicate) => {
    const deadline = Date.now() + 5_000;
    for (;;) {
      if (predicate()) return true;
      if (Date.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  return {
    clock,
    client,
    store,
    settle,
    /** Wait until the link has reported a qualification at all. */
    settled: async () => {
      assert.equal(await settle(() => readLinkStatusFile(fx.root)?.clockQualified !== undefined), true);
    },
    anchor: () => readPublishedQualifiedClock({ root: fx.root }),
    status: () => readLinkStatusFile(fx.root),
    renew(expiresAtMs = clock.now() + WINDOW_MS) {
      peer.sendRecord(peer.allConnections()[0], {
        t: "authority.renew",
        ch: 0,
        ...IDS,
        authorityExpiresAtMs: expiresAtMs
      });
      return expiresAtMs;
    }
  };
}

test("C5-EXP-05 ready and renewal rename each anchor before the matching authority", async (t) => {
  const fx = fixture();
  const writes = [];
  const rename = fs.renameSync;
  const spy = t.mock.method(fs, "renameSync", (src, dest) => {
    rename(src, dest);
    const name = basename(dest);
    if (name === "qualified-clock.json" || name === "runner-authority.json") writes.push(dest);
  });
  syncBuiltinESMExports();
  let link;
  try {
    link = openLink(fx, liveSampler);
    assert.equal(readRunnerAuthority(link.store).reason, "authority-absent", "ready awaits qualification");
    await link.settled();
    link.clock.advance(2_000);
    link.renew();
    await tick();
    const order = ["qualified-clock.json", "runner-authority.json"];
    // The first write also leaves a marker on disk that grants nothing. Only the
    // resolved records are read back, so only those count.
    const records = [resolveQualifiedClockPath(fx.root), resolveRunnerAuthorityPath({ configDir: fx.configDir, env: fx.env })];
    assert.deepEqual(writes.filter((dest) => records.includes(dest)).map((dest) => basename(dest)), [...order, ...order]);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
    link?.client.stop("test-teardown");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-EXP-05 term.in remains authorized while renewal waits for its sample", async () => {
  const fx = gateFixture();
  const pending = Promise.withResolvers();
  const link = openLink(fx, (clock) => {
    const live = liveSampler(clock);
    return { sample: (options) => options?.fresh ? live.sample() : pending.promise.then(live.sample) };
  });
  try {
    await link.settled();
    const old = readRunnerAuthority(link.store);
    assert.deepEqual(ask(fx, link.store), { allowed: true });
    link.clock.advance(2_000);
    const deadline = link.renew();
    await tick();
    assert.deepEqual(ask(fx, link.store), { allowed: true }, "the old pair is still live");
    assert.deepEqual(readRunnerAuthority(link.store), old);
    assert.equal(link.anchor().anchor.boundExpiresAtMs, old.record.authorityExpiresAtMs);
    pending.resolve();
    await tick();
    assert.equal(link.anchor().anchor.boundExpiresAtMs, deadline);
    assert.equal(readRunnerAuthority(link.store).record.authorityExpiresAtMs, deadline);
    assert.deepEqual(ask(fx, link.store), { allowed: true });
  } finally {
    link.client.stop("test-teardown");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-EXP-05 a superseded sample cannot replace the latest pair or revive a stopped link", async () => {
  const fx = fixture();
  const late = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const samples = [late, null, stopped];
  const link = openLink(fx, (clock) => {
    const live = liveSampler(clock);
    return { sample: () => samples.shift()?.promise ?? live.sample() };
  });
  try {
    link.clock.advance(2_000);
    const deadline = link.renew();
    await link.settled();
    late.resolve({ ok: false, reason: "clock-uncertain" });
    await tick();
    assert.equal(link.anchor().anchor.boundExpiresAtMs, deadline);
    assert.equal(readRunnerAuthority(link.store).record.authorityExpiresAtMs, deadline);
    link.clock.advance(2_000);
    link.renew();
    link.client.stop("test-teardown");
    stopped.resolve(await liveSampler(link.clock).sample());
    await tick();
    assert.equal(readRunnerAuthority(link.store).reason, "authority-absent");
    assert.notEqual(link.anchor().anchor?.boundExpiresAtMs, link.clock.now() + WINDOW_MS);
  } finally {
    link.client.stop("test-teardown");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-EXP-01 an unqualified ready removes the old anchor", async () => {
  const fx = fixture();
  try {
    // An anchor left by a previous authority, for a boot reading an hour old:
    // nothing about it describes the handshake that follows.
    assert.equal(
      publishQualifiedClockAnchor({
        root: fx.root,
        anchor: {
          sample: { bootTimeMs: BOOT_AT_NOW - 100_000, utcMs: NOW - 3_600_000, utcErrorBoundMs: 40 },
          boundExpiresAtMs: NOW - 3_000_000,
          bootDeadlineMs: BOOT_AT_NOW - 100_000,
          ...ANCHOR_IDS
        }
      }).ok,
      true
    );
    const link = openLink(fx, () => ({ sample: async () => ({ ok: false, reason: "clock-unqualified" }) }));
    try {
      await link.settled();
      assert.equal(link.status().clockQualified, false);
      assert.deepEqual(link.anchor(), { state: "absent" }, "the stale anchor is removed");
    } finally {
      link.client.stop("test-teardown");
    }
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-EXP-01 an unqualified renewal removes the anchor too", async () => {
  const fx = fixture();
  try {
    const state = { qualified: true, boundMs: 40 };
    const link = openLink(fx, (clock) => liveSampler(clock, state));
    try {
      await link.settled();
      assert.equal(link.anchor().state, "valid", "the handshake installed an anchor");
      // The clock loses qualification: the next renewal must not leave the old
      // anchor behind for the gate to keep authorizing on.
      state.qualified = false;
      link.clock.advance(2_000);
      link.renew();
      assert.equal(await link.settle(() => link.anchor().state === "absent"), true, "the anchor is gone");
      assert.equal(link.status().clockRefusalReason, "clock-uncertain");
      assert.equal(readRunnerAuthority(link.store).reason, "authority-absent");
      assert.equal(link.client.getState(), "ready", "observation continues");
    } finally {
      link.client.stop("test-teardown");
    }
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-EXP-05 a rejected sample fences the pair until the deadline advances", async () => {
  const fx = fixture();
  const link = openLink(fx, (clock) => {
    const live = liveSampler(clock);
    let calls = 0;
    return { sample: () => ++calls === 2 ? Promise.reject(new Error("sample failed")) : live.sample() };
  });
  try {
    await link.settled();
    link.clock.advance(2_000);
    const rejected = link.renew();
    await tick();
    assert.equal(link.status().clockRefusalReason, "clock-invalid");
    link.renew(rejected);
    await tick();
    assert.equal(link.anchor().state, "absent");
    assert.equal(readRunnerAuthority(link.store).reason, "authority-absent");
    link.clock.advance(2_000);
    const recovered = link.renew();
    await tick();
    assert.equal(link.anchor().anchor.boundExpiresAtMs, recovered);
    assert.equal(readRunnerAuthority(link.store).record.authorityExpiresAtMs, recovered);
  } finally {
    link.client.stop("test-teardown");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-EXP-03 renewals still authorize after 60 minutes", async () => {
  const fx = fixture();
  try {
    const link = openLink(fx, (clock) => liveSampler(clock));
    try {
      await link.settled();
      assert.equal(link.anchor().state, "valid");

      // 900 renewals at the broker's 4 s early-renew cadence: one hour. One
      // anchor taken at `ready` cannot carry this session, because each
      // projection spends the 0.2 % rate guard and the window is only 5.8 s.
      for (let step = 0; step < 900; step += 1) {
        link.clock.advance(4_000);
        link.renew(link.clock.now() + WINDOW_MS);
        await tick();
      }

      const record = readRunnerAuthority(link.store);
      assert.equal(record.state, "valid", "the durable authority is still being renewed");
      const anchor = link.anchor();
      assert.equal(anchor.state, "valid", "the anchor is still readable");
      assert.equal(anchor.anchor.sample.utcMs, link.clock.now(), "the anchor is the LAST renewal's own sample");
      // The stored projection is the one this deadline was matched to, and the
      // gate judges that stored pair rather than recomputing a bound.
      assert.equal(anchor.anchor.boundExpiresAtMs, record.record.authorityExpiresAtMs);
      assert.equal(
        anchor.anchor.bootDeadlineMs,
        localBootDeadline(anchor.anchor.sample, record.record.authorityExpiresAtMs)
      );
      const bootNow = BOOT_AT_NOW + (link.clock.now() - NOW);
      assert.deepEqual(
        checkQualifiedClock(
          anchor.anchor.sample,
          record.record.authorityExpiresAtMs,
          anchor.anchor.bootDeadlineMs,
          bootNow
        ),
        { state: "valid" },
        "an hour in, the qualified clock still authorizes the current window"
      );
      assert.equal(link.status().clockQualified, true);
    } finally {
      link.client.stop("test-teardown");
    }
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-EXP-04 a renewal never extends an earlier deadline", async () => {
  const fx = fixture();
  try {
    const link = openLink(fx, (clock) => liveSampler(clock));
    try {
      await link.settled();
      const first = link.anchor();
      assert.equal(first.state, "valid");
      assert.equal(first.anchor.sample.utcMs, NOW);
      assert.equal(first.anchor.boundExpiresAtMs, NOW + WINDOW_MS);

      // The same deadline again. The client accepts it (only a shrinking
      // deadline is malformed) and takes a fresh sample, but must KEEP the
      // anchor the deadline was matched to: re-publishing the same deadline
      // from a later sample could move the boot deadline later.
      link.clock.advance(2_000);
      link.renew(NOW + WINDOW_MS);
      assert.equal(
        await link.settle(() => (link.status().clockSampledAt ?? 0) > NOW),
        true,
        "a fresh sample was taken"
      );
      assert.deepEqual(link.anchor(), first, "the entire anchor, deadline included, is unchanged");
    } finally {
      link.client.stop("test-teardown");
    }
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

// --- the gate -------------------------------------------------------------

function gateFixture() {
  const fx = fixture();
  const options = {
    root: fx.root,
    configDir: fx.configDir,
    env: fx.env,
    now: () => NOW,
    readBootMs: () => BOOT_AT_NOW
  };
  const claim = acquireRunnerLock({ waitMs: 0, ...options });
  assert.equal(claim.ok, true, "the fixture must own the runner lock");
  const sid = "n-0123456789abcdef0123456789abcdef";
  const opted = setShareOptIn({ ...options, sid, hostGeneration: "gen-1", incarnation: "inc-1" });
  assert.equal(opted.ok, true);
  return { ...fx, options, sid, shareRevision: opted.entry.shareRevision, runner: claim.handle.owner.token };
}

function publishGate(fx, { deadlineMs = NOW + 60_000, boundMs = 50, anchorDeadlineMs, ids = {}, sample } = {}) {
  const read = sample ?? { bootTimeMs: BOOT_AT_NOW, utcMs: NOW, utcErrorBoundMs: boundMs };
  const anchorDeadline = anchorDeadlineMs ?? deadlineMs;
  assert.equal(
    publishQualifiedClockAnchor({
      root: fx.root,
      replace: true,
      anchor: {
        sample: read,
        boundExpiresAtMs: anchorDeadline,
        bootDeadlineMs: localBootDeadline(read, anchorDeadline),
        ...ANCHOR_IDS,
        ...ids
      }
    }).ok,
    true
  );
  const published = publishRunnerAuthority({
    ...fx.options,
    ...IDS,
    runnerIncarnation: fx.runner,
    authorityExpiresAtMs: deadlineMs,
    serverNowMs: NOW
  });
  assert.equal(published.state, "valid");
}

function ask(fx, options = {}) {
  const gate = createNativeEffectGate({ ...fx.options, ...options });
  return gate(
    {
      sid: fx.sid,
      generation: "gen-1",
      incarnation: "inc-1",
      operation: "term.in",
      epoch: "1",
      shareRevision: fx.shareRevision
    },
    IDS
  );
}

test("C5-EXP-02 the gate refuses past the qualified deadline", () => {
  const fx = gateFixture();
  try {
    publishGate(fx);
    assert.deepEqual(ask(fx), { allowed: true }, "inside the projection the effect is authorized");

    // The UTC upper bound of the anchor is still before the deadline, but the
    // boot reading has reached the projected boot deadline: the projection is
    // what the gate judges, not the raw deadline.
    const projection = localBootDeadline({ bootTimeMs: BOOT_AT_NOW, utcMs: NOW, utcErrorBoundMs: 50 }, NOW + 60_000);
    assert.equal(projection, BOOT_AT_NOW + 59_810);
    const stored = readPublishedQualifiedClock({ root: fx.root });
    assert.equal(stored.anchor.bootDeadlineMs, projection, "the projection is what was stored");
    assert.equal(ask(fx, { readBootMs: () => projection }).reason, "clock-anchor-expired");
    assert.equal(ask(fx, { readBootMs: () => projection - 1 }).allowed, true);

    // A boot clock that answered for the authority and then fails at the
    // boundary refuses: the gate never reads a missing boot clock as "zero
    // elapsed" and never falls back to the anchor's own past reading.
    let bootReads = 0;
    assert.equal(
      ask(fx, { readBootMs: () => (bootReads++ === 0 ? BOOT_AT_NOW : null) }).reason,
      "clock-anchor-invalid"
    );
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-EXP-02 the gate refuses on the UTC bound alone", () => {
  const fx = gateFixture();
  try {
    // The anchor admits up to 250 ms of error; a deadline only 200 ms away is
    // already behind that upper bound, so no boot reading can authorize it.
    publishGate(fx, { deadlineMs: NOW + 200, boundMs: 250 });
    assert.equal(ask(fx).reason, "clock-anchor-expired");
    // The same deadline with a bound that fits inside it authorizes: the
    // refusal is about the bound, not about the deadline being close.
    publishGate(fx, { deadlineMs: NOW + 200, boundMs: 100 });
    assert.deepEqual(ask(fx), { allowed: true });
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-EXP-02 the gate refuses an anchor published for another identity", () => {
  const fx = gateFixture();
  try {
    publishGate(fx, { ids: { brokerGeneration: "8" } });
    assert.equal(ask(fx).reason, "clock-anchor-identity", "another broker generation is another authority");
    publishGate(fx, { ids: { bootId: "8" } });
    assert.equal(ask(fx).reason, "clock-anchor-identity", "another broker boot is another authority");
    publishGate(fx, { ids: { trunkId: "43" } });
    assert.equal(ask(fx).reason, "clock-anchor-identity", "another trunk is another link");
    publishGate(fx);
    assert.deepEqual(ask(fx), { allowed: true }, "the matching identity authorizes");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-EXP-02 the gate refuses an anchor published for another deadline", () => {
  const fx = gateFixture();
  try {
    // A sample taken for a LATER deadline says nothing about this one, and
    // re-projecting it here is exactly the extension the ruling forbids. This
    // is also the crash window: an anchor written without its record must fail
    // closed rather than pair a sample with a deadline it was not taken for.
    publishGate(fx, { anchorDeadlineMs: NOW + 120_000 });
    assert.equal(ask(fx).reason, "clock-anchor-deadline");
    publishGate(fx, { anchorDeadlineMs: NOW + 60_000 });
    assert.deepEqual(ask(fx), { allowed: true });
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-EXP-02 an absent anchor still refuses before the deadline is even read", () => {
  const fx = gateFixture();
  try {
    publishGate(fx);
    clearQualifiedClockAnchor({ root: fx.root });
    assert.equal(ask(fx).reason, "clock-anchor-absent");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});
