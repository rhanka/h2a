import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  conductorFor,
  createLocalStore,
  isSessionExpired,
  listPresence
} from "../dist/index.js";
import {
  hasLivePresenceOwner,
  reapDeadPresenceBatch
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import {
  createCatalogueProjector,
  nativeCatalogueSid,
  presenceCatalogueSid,
  setSessionExcluded
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

const PREV_BOOT = "11111111-2222-3333-4444-555555555555";
const CURR_BOOT = "66666666-7777-8888-9999-aaaaaaaaaaaa";
const WS_ID = "ws:11111111-2222-5333-8444-555555555555";

function tmpRoot(prefix) {
  return join(mkdtempSync(join(tmpdir(), prefix)), ".h2a");
}

function writeRawPresence(root, session) {
  const dir = join(root, "presence");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${session.sessionId}.json`), `${JSON.stringify(session, null, 2)}\n`, "utf8");
}

function baseSession(overrides = {}) {
  const nowIso = new Date().toISOString();
  return {
    sessionId: "01ARZ3NDEKTSV4RRFFQ69G5FB0",
    instance: "claude:fictitious:aaaaaaaaaaaa",
    pid: process.pid,
    startedAt: nowIso,
    heartbeatAt: nowIso,
    state: "live",
    interests: { scopes: ["scope:default"], negotiations: [] },
    subscribedTopics: [],
    workspace: { id: WS_ID, host: "fictitious-host", label: "fictitious" },
    ...overrides
  };
}

test("listPresence drops previous-boot and pre-rc16 rows, keeps current, mirrored and malformed", () => {
  const root = tmpRoot("h2a-boot-list-");
  const now = Date.now();
  const bootTimeMs = now - 5_000;
  try {
    writeRawPresence(root, baseSession({ sessionId: "s-prev-boot", bootId: PREV_BOOT, heartbeatAt: new Date(now).toISOString() }));
    writeRawPresence(root, baseSession({ sessionId: "s-pre-rc16", startedAt: new Date(bootTimeMs - 2_000).toISOString(), heartbeatAt: new Date(bootTimeMs - 1_000).toISOString() }));
    writeRawPresence(root, baseSession({ sessionId: "s-curr-boot", bootId: CURR_BOOT, heartbeatAt: new Date(now).toISOString() }));
    writeRawPresence(root, baseSession({ sessionId: "s-mirrored", bootId: PREV_BOOT, mirroredAt: new Date(now).toISOString(), heartbeatAt: new Date(now).toISOString() }));
    writeRawPresence(root, baseSession({ sessionId: "s-malformed", bootId: "not-a-uuid", startedAt: new Date(bootTimeMs - 2_000).toISOString(), heartbeatAt: new Date(bootTimeMs - 1_000).toISOString() }));

    const live = listPresence(root, { now, expiryMs: 60_000, bootId: CURR_BOOT, bootTimeMs });
    assert.deepEqual(live.map((s) => s.sessionId).sort(), ["s-curr-boot", "s-malformed", "s-mirrored"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("conductorFor lists only the current-boot candidate and requires a claim even with the CONDUCTOR role", () => {
  const root = tmpRoot("h2a-boot-cond-");
  const now = Date.now();
  const bootTimeMs = now - 5_000;
  try {
    const store = createLocalStore({ root });
    for (const id of ["claude:fictitious:111111111111", "claude:fictitious:222222222222", "claude:fictitious:333333333333"]) {
      store.registerInstance({
        id, instance: id, roles: ["CONDUCTOR"], scopes: ["scope:default"],
        capabilities: [], endpoints: [], publicKeys: [], acceptedPolicies: [],
        createdAt: new Date(now).toISOString()
      });
    }
    writeRawPresence(root, baseSession({ sessionId: "c-prev", instance: "claude:fictitious:111111111111", bootId: PREV_BOOT, startedAt: new Date(now - 30_000).toISOString(), heartbeatAt: new Date(now).toISOString() }));
    writeRawPresence(root, baseSession({ sessionId: "c-legacy", instance: "claude:fictitious:222222222222", startedAt: new Date(bootTimeMs - 4_000).toISOString(), heartbeatAt: new Date(bootTimeMs - 1_000).toISOString() }));
    writeRawPresence(root, baseSession({ sessionId: "c-curr", instance: "claude:fictitious:333333333333", bootId: CURR_BOOT, startedAt: new Date(now).toISOString(), heartbeatAt: new Date(now).toISOString() }));

    const res = conductorFor({ root, workspaceId: WS_ID, now, expiryMs: 60_000, bootId: CURR_BOOT, bootTimeMs });
    assert.equal(res.conductor, null);
    assert.equal(res.claimedBy, null);
    assert.deepEqual(res.standing, []);
    assert.equal(res.reason, undefined);
    assert.deepEqual(res.candidates.map((c) => c.instance), ["claude:fictitious:333333333333"]);
    assert.deepEqual(res.candidates[0].roles, ["CONDUCTOR"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hasLivePresenceOwner, isSessionExpired and reapDeadPresenceBatch close previous-boot rows with recycled pid", async () => {
  const root = tmpRoot("h2a-boot-reap-");
  const now = Date.now();
  const bootTimeMs = now - 5_000;
  try {
    const prevBoot = baseSession({ sessionId: "r-prev", bootId: PREV_BOOT, heartbeatAt: new Date(now).toISOString() });
    const preRc16 = baseSession({ sessionId: "r-legacy", startedAt: new Date(bootTimeMs - 3_000).toISOString(), heartbeatAt: new Date(bootTimeMs - 1_000).toISOString() });
    const mirrored = baseSession({ sessionId: "r-mirror", bootId: PREV_BOOT, mirroredAt: new Date(now).toISOString(), heartbeatAt: new Date(now).toISOString() });
    for (const s of [prevBoot, preRc16, mirrored]) writeRawPresence(root, s);

    assert.equal(hasLivePresenceOwner(prevBoot, { bootId: CURR_BOOT, bootTimeMs }), false);
    assert.equal(hasLivePresenceOwner(preRc16, { bootId: CURR_BOOT, bootTimeMs }), false);
    assert.equal(hasLivePresenceOwner(mirrored, { bootId: CURR_BOOT, bootTimeMs }), true);
    assert.equal(isSessionExpired(prevBoot, { now, expiryMs: 60_000, bootId: CURR_BOOT, bootTimeMs }), true);
    assert.equal(isSessionExpired(preRc16, { now, expiryMs: 60_000, bootId: CURR_BOOT, bootTimeMs }), true);
    assert.equal(isSessionExpired(mirrored, { now, expiryMs: 60_000, bootId: CURR_BOOT, bootTimeMs }), false);

    const { reaped } = await reapDeadPresenceBatch(root, { budgetMs: 10_000, isAlive: () => true, bootId: CURR_BOOT, bootTimeMs });
    assert.deepEqual(reaped.map((r) => r.sessionId).sort(), ["r-legacy", "r-prev"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("remote-agent exclusions resolve previous-boot aliases and refuse previous-boot companions; projector forwards clock.now()", async () => {
  const base = mkdtempSync(join(tmpdir(), "h2a-boot-remote-"));
  const root = join(base, ".h2a");
  const configDir = join(base, "config");
  const oldMs = Date.parse("2026-11-21T10:00:30.000Z");
  const oldIso = new Date(oldMs).toISOString();
  try {
    writeRawPresence(root, baseSession({
      sessionId: "prev-alias",
      bootId: PREV_BOOT,
      startedAt: oldIso,
      heartbeatAt: oldIso,
      launchContext: { cwd: "/fictitious/work", command: "claude", nativePty: { session: "h2a-fictitious" } }
    }));
    writeRawPresence(root, baseSession({
      sessionId: "prev-companion",
      bootId: PREV_BOOT,
      startedAt: oldIso,
      heartbeatAt: oldIso,
      launchContext: { cwd: "/fictitious/work", command: "mcp-serve", nativePty: { session: "h2a-fictitious.h2a" } }
    }));
    writeRawPresence(root, baseSession({
      sessionId: "hist-tmux",
      startedAt: oldIso,
      heartbeatAt: oldIso,
      launchContext: { cwd: "/fictitious/work", command: "codex", tmux: { session: "t-fict", pane: "%1" } }
    }));

    // Exclusions resolve a previous-boot presence alias to its canonical native sid
    const aliasRes = setSessionExcluded("prev-alias", { root, configDir, env: {} });
    assert.equal(aliasRes.ok, true);
    assert.equal(aliasRes.sessionId, nativeCatalogueSid("h2a-fictitious"));

    // Exclusions refuse a previous-boot MCP companion presence with unknown-session
    const compRes = setSessionExcluded("prev-companion", { root, configDir, env: {} });
    assert.equal(compRes.ok, false);
    assert.equal(compRes.reason, "unknown-session");

    // Catalogue projector forwards clock.now(): historical stamp-less row stays visible
    // under a matching synthetic clock, while a row stamped with a foreign bootId is dropped
    // on Linux hosts that expose /proc/sys/kernel/random/boot_id.
    const emitted = [];
    const clock = {
      now: () => oldMs,
      setTimeout: () => ({ unref() {} }),
      clearTimeout: () => {}
    };
    const projector = createCatalogueProjector({
      root,
      configDir,
      env: {},
      clock,
      readNativeInventory: async () => ({ complete: true, sessions: [] })
    });
    projector.startWatch((msg) => emitted.push(msg));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    projector.stopWatch();

    assert.equal(emitted.length, 1);
    const sids = emitted[0].rows.map((r) => r.sessionId);
    // V9: unshared sessions never enter published catalogue rows.
    assert.deepEqual(sids, []);
    // Boot-epoch filtering + clock.now() forwarding still govern admissible catalogue-ids.json.
    const indexPath = join(configDir, "remote-control", "catalogue-ids.json");
    const index = JSON.parse(readFileSync(indexPath, "utf8"));
    assert.equal(index.sids.includes(presenceCatalogueSid("hist-tmux")), true);
    if (process.platform === "linux") {
      assert.equal(index.sids.includes(nativeCatalogueSid("h2a-fictitious")), false);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
