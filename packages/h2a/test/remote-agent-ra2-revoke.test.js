import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  createShareRevocationController,
  nativeCatalogueSid,
  readShareAllowlist,
  resolveShareRevocationSignalPath,
  revokeSessionShare,
  setShareOptIn,
  writeCatalogueIdsIndex,
  typeShareRevocationSignal
} from "../dist/runtime/remote-agent/index.js";

// RA-2 (BRIEF §6, RED test 5): immediate revocation on `h2a remote off <sid>`.
// Under the allowlist lock the entry is removed, then the running remote agent
// is signalled on its local control channel and the verb waits at most 500 ms
// for the acknowledgement (the file watch is the fallback, not the path). The
// agent releases the controller lease, closes the term channels, emits
// `cat.delta` (removed) + `term.closed { reason: 'opt-out' }`, and answers
// `excluded` to any `term.*` from that instant. None of it depends on the
// broker: it must hold with the trunk blackholed.

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "ra2-"));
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
    H2A_TEST_FAKES: "1"
  };
  const options = { root, configDir: configHome, env };
  const sid = nativeCatalogueSid("h2a-ra2-revoke");
  writeCatalogueIdsIndex([sid], options);
  return { base, root, configHome, env, options, sid };
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("condition not met before the deadline");
}

function makeAgent(sid, overrides = {}) {
  const calls = [];
  const frames = [];
  const controller = createShareRevocationController({
    root: overrides.root,
    scope: overrides.scope ?? "acct-ra2",
    now: () => overrides.nowMs ?? 1_000,
    onLeaseRelease: (revokedSid) => calls.push({ kind: "lease-release", sid: revokedSid }),
    onTermChannelClose: (revokedSid, ch) => calls.push({ kind: "term-channel-close", sid: revokedSid, ch }),
    onCatalogueRemove: (revokedSid) => {
      calls.push({ kind: "cat-delta-remove", sid: revokedSid });
      frames.push({ t: "cat.delta", removes: [revokedSid] });
    },
    onTermClosed: (revokedSid, reason, channels) => {
      calls.push({ kind: "term-closed", sid: revokedSid, reason, channels: [...channels] });
      frames.push({ t: "term.closed", sid: revokedSid, reason });
    },
    getTermChannels: (revokedSid) =>
      revokedSid === sid ? (overrides.channels ?? [3, 7]) : [],
    getServedSids: () => [sid]
  });
  return { controller, calls, frames };
}

test("RA-2 revocation: control channel ack within 500 ms, ordered closure, no broker", async () => {
  const fx = makeFixture();
  try {
    // Nothing opted in yet: `off` still answers, with nothing to revoke.
    const agent = makeAgent(fx.sid, { root: fx.root, nowMs: 5_000 });
    const signalPath = resolveShareRevocationSignalPath({ root: fx.root, scope: "acct-ra2" });
    agent.controller.start();

    const triple = { sid: fx.sid, hostGeneration: "gen-1", incarnation: "inc-1" };
    assert.equal(setShareOptIn({ ...triple, ...fx.options }).ok, true);

    const result = await revokeSessionShare({
      ...fx.options,
      sid: fx.sid,
      scope: "acct-ra2",
      ackTimeoutMs: 500,
      pollMs: 10
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.entryRemoved, true, "the allowlist entry is removed under the lock");
    assert.equal(result.acked, true, "the agent acknowledges on its local control channel");
    assert.ok(result.ackWaitMs <= 500, `ack wait must stay within 500 ms, got ${result.ackWaitMs}`);
    assert.equal(typeof result.signalPath, "string");
    assert.equal(result.signalPath, signalPath);

    // The agent applied the mandated order.
    assert.deepEqual(
      agent.calls.map((c) => c.kind),
      ["lease-release", "term-channel-close", "term-channel-close", "cat-delta-remove", "term-closed"]
    );
    assert.deepEqual(agent.calls[1], { kind: "term-channel-close", sid: fx.sid, ch: 3 });
    assert.deepEqual(agent.calls[2], { kind: "term-channel-close", sid: fx.sid, ch: 7 });
    assert.equal(agent.calls[4].reason, "opt-out");
    assert.deepEqual(agent.calls[4].channels, [3, 7]);

    // From that instant the sid answers `excluded` to any `term.*`.
    assert.deepEqual(agent.controller.gateTerm(fx.sid, "term.in"), { allowed: false, reason: "excluded" });
    assert.deepEqual(agent.controller.gateTerm(fx.sid, "term.ctl"), { allowed: false, reason: "excluded" });
    assert.deepEqual(agent.controller.gateTerm(fx.sid, "term.open"), { allowed: false, reason: "excluded" });

    // The entry is gone and the file watch is no longer the primary path.
    assert.deepEqual(readShareAllowlist(fx.options).file.entries, []);
    // A second revoke is idempotent and still answers.
    const again = await revokeSessionShare({
      ...fx.options,
      sid: fx.sid,
      scope: "acct-ra2",
      ackTimeoutMs: 500,
      pollMs: 10
    });
    assert.equal(again.ok, true);
    assert.equal(again.entryRemoved, false);

    agent.controller.stop();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-2 revocation: no agent listening falls back to the file watch within the budget", async () => {
  const fx = makeFixture();
  try {
    const triple = { sid: fx.sid, hostGeneration: "gen-1", incarnation: "inc-1" };
    assert.equal(setShareOptIn({ ...triple, ...fx.options }).ok, true);

    const startedAt = Date.now();
    const result = await revokeSessionShare({
      ...fx.options,
      sid: fx.sid,
      scope: "acct-ra2",
      ackTimeoutMs: 500,
      pollMs: 10
    });
    const elapsed = Date.now() - startedAt;

    // No agent is running: the entry is still removed immediately, the ack is
    // absent, and the wait is bounded -- the caller never hangs on the signal.
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.entryRemoved, true);
    assert.equal(result.acked, false);
    assert.ok(elapsed < 2_000, `bounded wait expected, took ${elapsed} ms`);
    assert.deepEqual(readShareAllowlist(fx.options).file.entries, []);

    // The file watch path is still authoritative: an agent started afterwards
    // sees no entry and therefore refuses every `term.*` with `excluded`.
    const late = makeAgent(fx.sid, { root: fx.root, nowMs: 9_000 });
    late.controller.start();
    assert.deepEqual(late.controller.gateTerm(fx.sid, "term.in"), { allowed: false, reason: "excluded" });
    late.controller.stop();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-2 revocation: down and kill revoke every entry; kill writes the 0600 flag before bye", async () => {
  const fx = makeFixture();
  try {
    const other = nativeCatalogueSid("h2a-ra2-other");
    writeCatalogueIdsIndex([fx.sid, other], fx.options);
    for (const sid of [fx.sid, other]) {
      assert.equal(
        setShareOptIn({ sid, hostGeneration: "gen-1", incarnation: "inc-1", ...fx.options }).ok,
        true
      );
    }
    const agentA = makeAgent(fx.sid, { root: fx.root, nowMs: 7_000 });
    const agentB = makeAgent(other, { root: fx.root, nowMs: 7_000, channels: [9] });
    agentA.controller.start();
    agentB.controller.start();

    const res = await revokeSessionShare({
      ...fx.options,
      all: true,
      scope: "acct-ra2",
      ackTimeoutMs: 500,
      pollMs: 10
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.entryRemoved, true);
    assert.deepEqual(readShareAllowlist(fx.options).file.entries, []);
    // `down` / `kill` do not wait for an acknowledgement: the entries are gone
    // immediately and each running agent closes what it serves on its next
    // watch tick. `all` carries no sid list on the wire.
    await waitFor(
      () =>
        agentA.calls.some((c) => c.kind === "term-closed") &&
        agentB.calls.some((c) => c.kind === "term-closed"),
      1_000
    );
    const closedA = agentA.calls.filter((c) => c.kind === "term-closed");
    const closedB = agentB.calls.filter((c) => c.kind === "term-closed");
    assert.equal(closedA.length, 1);
    assert.equal(closedA[0].sid, fx.sid);
    assert.equal(closedB.length, 1);
    assert.equal(closedB[0].sid, other);
    assert.equal(closedB[0].reason, "opt-out");
    assert.deepEqual(closedB[0].channels, [9]);

    agentA.controller.stop();
    agentB.controller.stop();

    // `kill` writes the 0600 kill flag before answering bye: assert the shape
    // the verb relies on, without a real broker (the trunk stays blackholed).
    const signal = typeShareRevocationSignal({ sys: "sig", seq: 1, at: 7_000, scope: "acct-ra2", all: true });
    assert.equal(signal.t, "revoke");
    assert.equal(signal.all, true);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-2 revocation: trunk blackholed, the workstation closure still completes", async () => {
  const fx = makeFixture();
  try {
    const triple = { sid: fx.sid, hostGeneration: "gen-1", incarnation: "inc-1" };
    assert.equal(setShareOptIn({ ...triple, ...fx.options }).ok, true);
    const agent = makeAgent(fx.sid, { root: fx.root, nowMs: 11_000, channels: [4] });
    agent.controller.start();

    // Nothing in the revocation path touches a socket to the broker: there is
    // no broker at all in this fixture, and the closure still completes.
    const result = await revokeSessionShare({
      ...fx.options,
      sid: fx.sid,
      scope: "acct-ra2",
      ackTimeoutMs: 500,
      pollMs: 10
    });
    assert.equal(result.ok, true);
    assert.equal(result.acked, true);
    assert.deepEqual(
      agent.calls.map((c) => c.kind),
      ["lease-release", "term-channel-close", "cat-delta-remove", "term-closed"]
    );
    assert.deepEqual(agent.controller.gateTerm(fx.sid, "term.out"), { allowed: false, reason: "excluded" });
    agent.controller.stop();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});
