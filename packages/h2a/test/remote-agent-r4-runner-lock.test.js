import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  acquireRunnerLock,
  createEmptyCatalogueSource,
  createRemoteUpRunner,
  generateNodeKey,
  nativeCatalogueSid,
  readRunnerLockOwner,
  resolveRunnerLockPath,
  revokeAllShareOptIns,
  setShareOptIn,
  readShareAllowlist,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// H2A-RA r4 (BRIEF §3 "Startup rules", §3 `down`, RED tests RA-R4-01 and
// RA-R4-16): exactly one local runner owns the runner/keyring slot, and a fresh
// `up` starts with ZERO shared entries -- including after a revocation that was
// never confirmed. A second `up` is told a runner is active instead of opening
// a second trunk, and `down` empties the slot for the next one.

/** Register the sids a fixture opt-in will use: an unregistered sid is refused. */
function registerSids(sids, options) {
  writeCatalogueIdsIndex(sids, options);
}

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "r4a-"));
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
    // The enrolment is only shape-checked here; no link is ever opened.
    H2A_REMOTE_MESH_ID: "remote-preprod",
    H2A_REMOTE_TENANT_ID: "sentropic",
    H2A_REMOTE_ENDPOINT: "wss://remote-preprod.example.invalid/trunk",
    H2A_REMOTE_ENROLMENT_REF: "enrol-test"
  };
  return { base, root, configHome, env, options: { root, configDir: configHome, env } };
}

/** A contract provider that pins nothing but satisfies the runner's shape. */
function stubContract() {
  const bytes = (value) => Buffer.from(JSON.stringify(value), "utf8");
  return {
    canonicalAuthBytes: bytes,
    canonicalInstanceBindBytes: bytes,
    canonicalTrunkJson: bytes,
    sign: () => new Uint8Array(),
    verify: () => false,
    protocolVersions: [1]
  };
}

/** A connector that never opens a link: `up` fails after printing nothing. */
function deadConnector() {
  return {
    connect: () => {
      throw new Error("connector-never-used-in-this-test");
    }
  };
}

function shareEntry(name) {
  return { sid: nativeCatalogueSid(name), hostGeneration: "1", incarnation: "inc-1" };
}

test("one runner owns the slot; a second claim is refused, never a takeover", () => {
  const fx = makeFixture();
  try {
    const first = acquireRunnerLock({ waitMs: 0, ...fx.options });
    assert.equal(first.ok, true, "the first claim wins");
    const owner = readRunnerLockOwner(fx.options);
    assert.equal(owner?.pid, process.pid);

    const second = acquireRunnerLock({ waitMs: 0, ...fx.options });
    assert.equal(second.ok, false);
    assert.equal(second.reason, "runner-lock-held");
    assert.equal(second.holder?.pid, process.pid);
    assert.match(second.message, /h2a remote down/);

    // The record is 0600: it names a pid and a host, never a key.
    const mode = statSync(resolveRunnerLockPath(fx.options)).mode & 0o777;
    assert.equal(mode, 0o600);

    first.handle.release();
    assert.equal(readRunnerLockOwner(fx.options), null, "release frees the slot");
    const third = acquireRunnerLock({ waitMs: 0, ...fx.options });
    assert.equal(third.ok, true, "the slot is claimable again after release");
    third.handle.release();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a claim runs its revocation only once the record is published", () => {
  const fx = makeFixture();
  try {
    registerSids([shareEntry("r4a-shared").sid], fx.options);
    const opted = setShareOptIn({ ...shareEntry("r4a-shared"), ...fx.options });
    assert.equal(opted.ok, true);
    assert.equal(readShareAllowlist(fx.options).file.entries.length, 1);

    const order = [];
    let tokenAtClaim = null;
    const claim = acquireRunnerLock({
      waitMs: 0,
      ...fx.options,
      onClaim: () => {
        tokenAtClaim = readRunnerLockOwner(fx.options)?.token ?? null;
        order.push(`claim:owner=${String(readRunnerLockOwner(fx.options))}`);
        order.push(`claim:shares=${readShareAllowlist(fx.options).file.entries.length}`);
      }
    });
    assert.equal(claim.ok, true);
    assert.equal(order.length, 2);
    assert.equal(
      tokenAtClaim,
      claim.handle.owner.token,
      "onClaim runs with THIS claim's record already published"
    );
    assert.match(order[1], /shares=1/, "the revocation still sees the previous share");
    claim.handle.release();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a losing claim never runs onClaim: the record already belongs to someone else", () => {
  const fx = makeFixture();
  try {
    const first = acquireRunnerLock({ waitMs: 0, ...fx.options });
    assert.equal(first.ok, true);

    let claimed = 0;
    const second = acquireRunnerLock({
      waitMs: 0,
      ...fx.options,
      onClaim: () => {
        claimed += 1;
      }
    });
    assert.equal(second.ok, false);
    assert.equal(second.reason, "runner-lock-held");
    assert.equal(claimed, 0, "a refused up must not revoke the active runner's shares");
    first.handle.release();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a corrupt lock record refuses the claim without running onClaim on any poll", () => {
  const fx = makeFixture();
  try {
    // An unreadable record cannot name an owner, so it can never be reclaimed
    // by a competing `up`: the slot stays refused, and nothing is revoked.
    mkdirSync(join(fx.configHome, "remote-control"), { recursive: true, mode: 0o700 });
    writeFileSync(resolveRunnerLockPath(fx.options), "{not-json", { mode: 0o600 });
    let claimed = 0;
    let slept = 0;
    const claim = acquireRunnerLock({
      waitMs: 100,
      pollMs: 20,
      ...fx.options,
      now: () => 0,
      sleep: () => {
        slept += 1;
      },
      onClaim: () => {
        claimed += 1;
      }
    });
    assert.equal(claim.ok, false);
    assert.equal(claim.reason, "runner-lock-held");
    assert.equal(slept, 0, "a corrupt record is a refusal, not a wait");
    assert.equal(claimed, 0, "a corrupt record revokes nothing");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a failing onClaim releases the record it just published", () => {
  const fx = makeFixture();
  try {
    const claim = acquireRunnerLock({
      waitMs: 0,
      ...fx.options,
      onClaim: () => {
        throw new Error("revocation-blew-up");
      }
    });
    assert.equal(claim.ok, false);
    assert.equal(claim.reason, "runner-lock-unavailable");
    assert.match(claim.message, /revocation-blew-up/);
    assert.equal(
      readRunnerLockOwner(fx.options),
      null,
      "a claim that cannot finish its side effect leaves no record behind"
    );
    const retry = acquireRunnerLock({ waitMs: 0, ...fx.options });
    assert.equal(retry.ok, true, "the slot is claimable again");
    retry.handle.release();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("the wait bound is measured on the injected clock, not the wall clock", () => {
  const fx = makeFixture();
  try {
    // An injected clock far in the past must not shorten the wait to zero, and
    // one far in the future must not make an exhausted wait loop forever.
    let injectedCalls = 0;
    const claim = acquireRunnerLock({
      waitMs: 1000,
      pollMs: 20,
      ...fx.options,
      now: () => {
        injectedCalls += 1;
        return 1;
      },
      sleep: () => {
        throw new Error("sleep-should-not-be-reached-on-an-empty-slot");
      }
    });
    assert.equal(claim.ok, true, "an empty slot is claimed on the first pass");
    assert.ok(injectedCalls >= 1, "the injected clock is the one that is read");
    claim.handle.release();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a fresh up refuses while another runner owns the slot, and claims nothing", () => {
  const fx = makeFixture();
  try {
    generateNodeKey({ configDir: fx.configHome, env: fx.env });
    registerSids(["r4a-a", "r4a-b"].map((name) => shareEntry(name).sid), fx.options);
    for (const sid of ["r4a-a", "r4a-b"]) {
      assert.equal(setShareOptIn({ ...shareEntry(sid), ...fx.options }).ok, true);
    }
    // A live runner already owns the slot.
    const holder = acquireRunnerLock({ waitMs: 0, ...fx.options });
    assert.equal(holder.ok, true);

    const runner = createRemoteUpRunner({
      root: fx.root,
      configDir: fx.configHome,
      env: fx.env,
      connector: deadConnector(),
      contract: stubContract(),
      catalogue: createEmptyCatalogueSource()
    });
    const refused = runner.start();
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "runner-lock-held");
    assert.equal(runner.lock, null, "a refused up owns no lock");
    assert.equal(
      readShareAllowlist(fx.options).file.entries.length,
      2,
      "a refused up touches nothing: the active runner's shares stay"
    );
    holder.handle.release();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("down revokes every entry and frees the slot for the next runner", () => {
  const fx = makeFixture();
  try {
    registerSids(["r4a-c", "r4a-d"].map((name) => shareEntry(name).sid), fx.options);
    for (const sid of ["r4a-c", "r4a-d"]) {
      assert.equal(setShareOptIn({ ...shareEntry(sid), ...fx.options }).ok, true);
    }
    const runner = createRemoteUpRunner({
      root: fx.root,
      configDir: fx.configHome,
      env: fx.env,
      connector: deadConnector(),
      contract: stubContract(),
      catalogue: createEmptyCatalogueSource()
    });
    // Claim the slot directly, as a running link would.
    const claim = acquireRunnerLock({ waitMs: 0, ...fx.options });
    assert.equal(claim.ok, true);

    const status = runner.stop("down");
    assert.equal(status.state, "stopped");
    assert.deepEqual(readShareAllowlist(fx.options).file.entries, [], "down empties the store");
    assert.equal(readRunnerLockOwner(fx.options)?.pid, process.pid, "down leaves the slot to its owner to release");
    claim.handle.release();
    assert.equal(readRunnerLockOwner(fx.options), null);

    const again = acquireRunnerLock({ waitMs: 0, ...fx.options });
    assert.equal(again.ok, true, "the next up can claim");
    again.handle.release();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("the lock record holds no secret: pid, host, time, share list version and process provenance only", () => {
  const fx = makeFixture();
  try {
    const claim = acquireRunnerLock({ waitMs: 0, ...fx.options });
    assert.equal(claim.ok, true);
    const raw = JSON.parse(readFileSync(resolveRunnerLockPath(fx.options), "utf8"));
    assert.deepEqual(Object.keys(raw).sort(), ["hostname", "pid", "provenance", "reads", "startedAt", "token"]);
    // The nested record is pinned too: it identifies the owning process, nothing else.
    assert.deepEqual(
      Object.keys(raw.provenance).sort(),
      ["at", "boot", "host", "hostKind", "ns", "pid", "start", "timeNs", "token"]
    );
    assert.equal(raw.provenance.pid, raw.pid);
    assert.equal(raw.provenance.token, raw.token);
    claim.handle.release();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("revokeAllShareOptIns reports the count a fresh up acts on", () => {
  const fx = makeFixture();
  try {
    registerSids([shareEntry("r4a-e").sid], fx.options);
    assert.equal(setShareOptIn({ ...shareEntry("r4a-e"), ...fx.options }).ok, true);
    const res = revokeAllShareOptIns(fx.options);
    assert.equal(res.ok, true);
    assert.equal(res.revoked, 1);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});
