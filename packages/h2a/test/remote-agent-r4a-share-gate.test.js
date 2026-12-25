import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  createCatalogueProjector,
  enableRemoteControlServing,
  nativeCatalogueSid,
  readShareAllowlist,
  readShareOptIn,
  resolveShareAllowlistFilePath,
  runRemoteControlVerbAsync,
  setShareOptIn,
  revokeSessionShare,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// R4-a (BRIEF r4 §5, §6): the local opt-in store is the deny-by-default gate
// the CLI revocation and the native host share. `withShareAllowed` reads the
// allowlist, not `exclusions.json`; `off` commits the deny transition on the
// allowlist and never writes a second allowlist beside it; `on <sid>` records a
// fresh opt-in for the exact native identity instead of clearing an exclusion.
// Nothing here reaches a real broker or a real workstation agent.

const GENERATION = "gen-r4a-1";
const INCARNATION = "inc-r4a-1";

function makeFixture() {
  // The host's /tmp is never a work path: the runner owns TMPDIR (it points
  // inside the worktree) and removes the directory this test creates.
  const base = mkdtempSync(join(process.env.TMPDIR, "r4a-"));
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
        id: "h2a-r4a-session",
        generation: GENERATION,
        incarnation: INCARNATION,
        status: "running",
        socketPath: "/nonexistent/r4a.sock"
      }
    ]
  };
}

test("R4-a share gate: the allowlist — not the exclusion file — decides", async () => {
  const fx = makeFixture();
  let projector;
  try {
    const sid = nativeCatalogueSid("h2a-r4a-session");
    writeCatalogueIdsIndex([sid], fx.options);
    projector = createCatalogueProjector({
      ...fx.options,
      readNativeInventory: async () => inventoryOf(),
      readPresences: () => []
    });
    const seen = [];
    // The gate only knows sessions the inventory has named.
    projector.startWatch(() => {});
    for (let i = 0; i < 100 && !(await projector.resolveOpen(sid)).ok; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await projector.resolveOpen(sid)).ok, true, "the inventory names the session");
    const result = projector.withShareAllowed(sid, () => seen.push("enqueued"));

    // Default-deny: nothing opted in, so the effect is refused before it runs.
    assert.equal(result.allowed, false, JSON.stringify(result));
    assert.deepEqual(seen, [], "a refused gate never runs the wrapped effect");

    // An opt-in for the exact triple opens the gate.
    const opted = setShareOptIn({
      sid,
      hostGeneration: GENERATION,
      incarnation: INCARNATION,
      ...fx.options
    });
    assert.equal(opted.ok, true, JSON.stringify(opted));
    const allowed = projector.withShareAllowed(sid, () => seen.push("enqueued"));
    assert.deepEqual(allowed, { allowed: true });
    assert.deepEqual(seen, ["enqueued"]);

    // The exclusion file is not the share gate: a `sid` excluded there is still
    // refused, but its absence no longer grants anything.
    const other = nativeCatalogueSid("h2a-r4a-other");
    writeCatalogueIdsIndex([sid, other], fx.options);
    assert.equal(projector.withShareAllowed(other, () => {}).allowed, false);

    // An opt-in for a session the inventory has not named opens nothing.
    assert.equal(setShareOptIn({ sid: other, hostGeneration: GENERATION, incarnation: INCARNATION, ...fx.options }).ok, true);
    const unverified = projector.withShareAllowed(other, () => seen.push("unverified"));
    // Shared, but with no owner to check it against: `not-operable` since cluster-mesh 0.52.0.
    assert.deepEqual(unverified, { allowed: false, reason: "not-operable" });
    assert.deepEqual(seen, ["enqueued"], "an unverified session never runs the wrapped effect");
  } finally {
    projector?.stopWatch();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("R4-a off: commits the deny on the allowlist without writing an exclusion", async () => {
  const fx = makeFixture();
  try {
    const sid = nativeCatalogueSid("h2a-r4a-session");
    writeCatalogueIdsIndex([sid], fx.options);
    assert.equal(
      setShareOptIn({ sid, hostGeneration: GENERATION, incarnation: INCARNATION, ...fx.options }).ok,
      true
    );

    const off = await runRemoteControlVerbAsync("off", { ...fx.options, session: sid });
    assert.equal(off.ok, true, JSON.stringify(off));
    assert.equal(off.verb, "off");
    assert.equal(off.entryRemoved, true, "off reports the allowlist entry it removed");

    // The deny is committed in the opt-in store itself.
    const allowlist = readShareAllowlist(fx.options);
    assert.equal(allowlist.ok, true);
    assert.deepEqual(allowlist.file.entries, []);

    // No exclusion was recorded: `on` has nothing to clear, and a stale
    // exclusion would have refused the next opt-in.
    const exclusionsPath = join(fx.configDir, "remote-control", "exclusions.json");
    assert.equal(
      (() => {
        try {
          return JSON.parse(readFileSync(exclusionsPath, "utf8")).entries.length;
        } catch {
          return 0;
        }
      })(),
      0,
      "off must not write a second deny store"
    );
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("R4-a off then on: a fresh opt-in is accepted for the same session", async () => {
  const fx = makeFixture();
  try {
    const sid = nativeCatalogueSid("h2a-r4a-session");
    writeCatalogueIdsIndex([sid], fx.options);
    assert.equal(
      setShareOptIn({ sid, hostGeneration: GENERATION, incarnation: INCARNATION, ...fx.options }).ok,
      true
    );

    const off = await runRemoteControlVerbAsync("off", { ...fx.options, session: sid });
    assert.equal(off.ok, true, JSON.stringify(off));

    // No agent answers, so the runner latched closed (R4-g). A fresh
    // interactive `up` is the only thing that re-enables serving.
    enableRemoteControlServing(fx.root);

    const on = await runRemoteControlVerbAsync("on", {
      ...fx.options,
      session: sid,
      readNativeInventory: async () => inventoryOf(),
      isInteractive: true,
      confirm: "on"
    });
    assert.equal(on.ok, true, JSON.stringify(on));
    assert.equal(on.verb, "on");
    assert.equal(on.optedIn, true, "on reports the opt-in it recorded");

    const allowlist = readShareAllowlist(fx.options);
    assert.equal(allowlist.ok, true);
    assert.equal(allowlist.file.entries.length, 1);
    assert.equal(allowlist.file.entries[0].sid, sid);
    assert.equal(allowlist.file.entries[0].hostGeneration, GENERATION);
    assert.equal(allowlist.file.entries[0].incarnation, INCARNATION);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("R4-a off without a running agent still commits the durable deny", async () => {
  const fx = makeFixture();
  try {
    const sid = nativeCatalogueSid("h2a-r4a-session");
    writeCatalogueIdsIndex([sid], fx.options);
    assert.equal(
      setShareOptIn({ sid, hostGeneration: GENERATION, incarnation: INCARNATION, ...fx.options }).ok,
      true
    );
    const result = await revokeSessionShare({ ...fx.options, sid });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.entryRemoved, true);
    assert.equal(result.acked, false, "no agent runs, so no acknowledgement exists");
    assert.equal(readShareAllowlist(fx.options).file.entries.length, 0);
    assert.equal(resolveShareAllowlistFilePath(fx.options).endsWith("share-allowlist.json"), true);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});
