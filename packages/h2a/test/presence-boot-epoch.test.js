import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
} from "../dist/runtime/local-files/presence.js";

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

test("conductorFor ignores previous-boot and pre-rc16 conductors and elects current-boot conductor", () => {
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
    assert.equal(res.conductor, "claude:fictitious:333333333333");
    assert.deepEqual(res.candidates.map((c) => c.instance), ["claude:fictitious:333333333333"]);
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

    const { reaped } = await reapDeadPresenceBatch(root, { isAlive: () => true, bootId: CURR_BOOT, bootTimeMs });
    assert.deepEqual(reaped.map((r) => r.sessionId).sort(), ["r-legacy", "r-prev"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
