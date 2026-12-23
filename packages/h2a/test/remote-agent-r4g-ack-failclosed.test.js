import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  nativeCatalogueSid,
  readRemoteControlServingState,
  readShareAllowlist,
  readShareOptIn,
  resolveShareServingStatePath,
  runRemoteControlVerbAsync,
  setShareOptIn,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// R4-g (BRIEF r4 §6.3, §6.4): when the local cleanup acknowledgement never
// arrives, the deny is still committed -- but the workstation must stop
// serving ENTIRELY, refuse `on` and any automatic re-enable, and report the
// committed revocation separately from the unconfirmed cleanup. Nothing here
// reaches a real broker or a real workstation agent.

const GENERATION = "gen-r4g";
const INCARNATION = "inc-r4g";

function makeFixture() {
  const base = mkdtempSync(join(process.env.TMPDIR, "r4g-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  const configDir = join(configHome, "sentropic", "h2a");
  for (const dir of [root, configHome, configDir, join(base, "home")]) {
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
  return { base, root, configHome, configDir, env, options: { root, configDir, env } };
}

function inventoryOf() {
  return {
    complete: true,
    sessions: [
      {
        id: "h2a-r4g-session",
        generation: GENERATION,
        incarnation: INCARNATION,
        status: "running",
        socketPath: "/nonexistent/r4g.sock"
      }
    ]
  };
}

function optedInFixture() {
  const fx = makeFixture();
  const sid = nativeCatalogueSid("h2a-r4g-session");
  writeCatalogueIdsIndex([sid], fx.options);
  const opted = setShareOptIn({ sid, hostGeneration: GENERATION, incarnation: INCARNATION, ...fx.options });
  assert.equal(opted.ok, true, JSON.stringify(opted));
  return { fx, sid };
}

test("R4-g off: a missing acknowledgement stops all serving for the runner", async () => {
  const { fx, sid } = optedInFixture();
  try {
    const off = await runRemoteControlVerbAsync("off", {
      ...fx.options,
      session: sid,
      // No agent is listening, so no acknowledgement can ever arrive.
      ackTimeoutMs: 120
    });
    assert.equal(off.ok, true, JSON.stringify(off));
    assert.equal(off.entryRemoved, true);
    assert.equal(off.acked, false);
    assert.equal(
      off.enforcement,
      "committed-cleanup-unconfirmed",
      "a committed revocation with unconfirmed cleanup is its own state"
    );

    // The deny is committed: the entry stays removed.
    assert.deepEqual(readShareAllowlist(fx.options).file.entries, []);
    assert.equal(readShareOptIn({ ...fx.options, sid }), undefined);

    // ... and serving is disabled for the whole runner until a new `up`.
    const serving = readRemoteControlServingState(fx.root);
    assert.equal(serving.serving, false, JSON.stringify(serving));
    assert.equal(serving.reason, "revocation-ack-unconfirmed");
    assert.equal(serving.requiresFreshUp, true);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("R4-g off: `on` is refused while the runner is fail-closed, and nothing is restored", async () => {
  const { fx, sid } = optedInFixture();
  try {
    const off = await runRemoteControlVerbAsync("off", {
      ...fx.options,
      session: sid,
      ackTimeoutMs: 120
    });
    assert.equal(off.ok, true, JSON.stringify(off));
    assert.equal(off.acked, false);

    const on = await runRemoteControlVerbAsync("on", {
      ...fx.options,
      session: sid,
      readNativeInventory: async () => inventoryOf(),
      isInteractive: true,
      confirm: "on"
    });
    assert.equal(on.ok, false, JSON.stringify(on));
    assert.equal(on.reason, "serving-disabled");
    // No automatic re-enable, and no entry comes back.
    assert.deepEqual(readShareAllowlist(fx.options).file.entries, []);
    assert.equal(readRemoteControlServingState(fx.root).serving, false);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("R4-g off: a confirmed acknowledgement keeps the runner serving", async () => {
  const { fx, sid } = optedInFixture();
  try {
    // A fictitious agent: it watches for the signal file and answers the
    // acknowledgement for whatever sequence the verb wrote.
    const { resolveShareRevocationAckPath, resolveShareRevocationSignalPath } = await import(
      "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index"
    );
    const ackPath = resolveShareRevocationAckPath({ root: fx.root, scope: "default" });
    const signalPath = resolveShareRevocationSignalPath({ root: fx.root });
    const agent = (async () => {
      for (let i = 0; i < 200; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        let sig;
        try {
          sig = JSON.parse(readFileSync(signalPath, "utf8"));
        } catch {
          continue;
        }
        mkdirSync(join(ackPath, ".."), { recursive: true, mode: 0o700 });
        writeFileSync(
          ackPath,
          JSON.stringify({
            t: "revoked",
            sys: "ack",
            seq: sig.seq,
            at: Date.now(),
            scope: "default",
            sid,
            channels: [3]
          }),
          { mode: 0o600 }
        );
        return;
      }
    })();

    const off = await runRemoteControlVerbAsync("off", {
      ...fx.options,
      session: sid,
      ackTimeoutMs: 500,
      pollMs: 5
    });
    assert.equal(off.ok, true, JSON.stringify(off));
    assert.equal(off.entryRemoved, true);
    // The writer above already answered the signal the verb wrote.
    assert.equal(off.acked, true, `ack file ${ackPath}`);
    assert.equal(off.enforcement, "committed");
    const serving = readRemoteControlServingState(fx.root);
    assert.equal(serving.serving, true, "a confirmed cleanup does not disable the runner");
    await agent;
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("R4-g state: the fail-closed marker is durable and readable without secrets", async () => {
  const { fx, sid } = optedInFixture();
  try {
    await runRemoteControlVerbAsync("off", { ...fx.options, session: sid, ackTimeoutMs: 80 });
    const file = resolveShareServingStatePath(fx.root);
    const raw = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(raw.version, 1);
    assert.equal(raw.serving, false);
    assert.equal(raw.reason, "revocation-ack-unconfirmed");
    // The marker never carries a sid, a revision or any key material.
    const text = JSON.stringify(raw);
    assert.equal(text.includes(sid), false);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});
