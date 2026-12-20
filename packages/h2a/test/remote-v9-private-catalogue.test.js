// PR-A / A1 (V9, private catalogue):
// Only sessions with a live share (exact sid + hostGeneration + incarnation in
// share-allowlist.json) enter cat.snapshot, cat.delta and the counts. Revoking
// a share removes the row in the next cat.delta.
// Host-agnostic: tests exercise sessions across claude, codex, gemini, agy and muse.
// Every case uses a disposable TMPDIR; no live state, no real HOME, no network.

import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  clearShareOptIn,
  createCatalogueProjector,
  nativeCatalogueSid,
  planCatalogueUpdate,
  setShareOptIn
} from "../dist/runtime/remote-agent/index.js";
import { createSimulatedTrunkContractProvider } from "./helpers/remote-trunk-peer.js";

class FakeClock {
  #now;
  #nextId = 1;
  #timers = new Map();
  constructor(startMs = Date.parse("2026-12-19T12:00:00.000Z")) { this.#now = startMs; }
  now() { return this.#now; }
  setTimeout(fn, ms) {
    const id = this.#nextId++;
    const handle = { id, unref() {} };
    this.#timers.set(id, { at: this.#now + Math.max(0, Math.floor(ms)), fn });
    return handle;
  }
  clearTimeout(handle) {
    if (handle && typeof handle.id === "number") this.#timers.delete(handle.id);
  }
  async flush(rounds = 8) { for (let i = 0; i < rounds; i++) await Promise.resolve(); }
  async advance(ms) {
    const target = this.#now + ms;
    for (;;) {
      await this.flush();
      let earliest = null;
      for (const [id, timer] of this.#timers.entries()) {
        if (timer.at <= target && (!earliest || timer.at < earliest.at || (timer.at === earliest.at && id < earliest.id))) {
          earliest = { id, ...timer };
        }
      }
      if (!earliest) break;
      this.#timers.delete(earliest.id);
      this.#now = earliest.at;
      earliest.fn();
      await this.flush();
    }
    this.#now = target;
    await this.flush();
  }
}

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "v9-priv-cat-"));
  const root = join(base, "store");
  const configDir = join(base, "config");
  const home = join(base, "home");
  for (const dir of [root, configDir, home]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = { HOME: home, TMPDIR: process.env.TMPDIR, XDG_CONFIG_HOME: configDir, H2A_ROOT: root };
  return { base, root, configDir, env, clock: new FakeClock(), cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function presenceFor(sessionId, host, nativeId, name, workspaceLabel, nowMs) {
  return {
    sessionId,
    instance: `${host}:${sessionId}:abcdef123456`,
    host,
    name,
    workspace: { label: workspaceLabel },
    startedAt: new Date(nowMs - 60_000).toISOString(),
    heartbeatAt: new Date(nowMs - 1_000).toISOString(),
    state: "live",
    interests: { scopes: [], negotiations: [] },
    subscribedTopics: [],
    workStatus: "working",
    ...(nativeId !== undefined ? { launchContext: { nativePty: { session: nativeId } } } : {})
  };
}

function snapshotRecords(projection) {
  const provider = createSimulatedTrunkContractProvider();
  const records = [];
  let cursor = null;
  let seq = 1;
  for (;;) {
    const step = provider.prepareNextCatalogueRecord({
      mode: "snapshot",
      nodeId: "node-v9",
      snapId: "snap-v9",
      rows: projection.rows,
      truncatedRows: projection.truncatedRows,
      cursor,
      nextCatSeq: seq,
      nextSeq: seq
    });
    if (!step) break;
    records.push(step.record);
    seq += 1;
    if (!step.nextCursor) break;
    cursor = step.nextCursor;
  }
  return records;
}

function deltaRecords(prev, next) {
  const plan = planCatalogueUpdate(prev, next);
  if (plan.kind !== "delta") return [];
  const provider = createSimulatedTrunkContractProvider();
  const step = provider.prepareNextCatalogueRecord({
    mode: "delta",
    nodeId: "node-v9",
    snapId: "snap-v9",
    upserts: plan.upserts,
    removes: plan.removes,
    cursor: null,
    nextCatSeq: 2,
    nextSeq: 2
  });
  return step ? [step.record] : [];
}

test("V9: unshared native session with name and workspaceLabel is absent from snapshot rows and counts", async () => {
  const fx = makeFixture();
  const now = fx.clock.now();
  const native = { id: "h2a-secret-claude", generation: "g-1", incarnation: "i-1", status: "running", socketPath: "/nope/1.sock" };
  const presence = presenceFor("p-secret-1", "claude", native.id, "secret-task", "secret-workspace", now);
  const emits = [];
  const projector = createCatalogueProjector({
    root: fx.root,
    configDir: fx.configDir,
    env: fx.env,
    clock: fx.clock,
    readNativeInventory: async () => ({ complete: true, sessions: [native] }),
    readPresences: () => [presence]
  });
  try {
    projector.startWatch((p) => emits.push(p));
    await fx.clock.flush();
    assert.ok(emits.length >= 1, "initial projection must emit");
    const records = snapshotRecords(emits[0]);
    const rows = records.filter((r) => r.t === "cat.snapshot.part").flatMap((r) => r.rows);
    const end = records.find((r) => r.t === "cat.snapshot.end");
    assert.equal(rows.length, 0, `unshared session leaked into cat.snapshot.part: ${JSON.stringify(rows)}`);
    assert.equal(end.totalRows, 0, "unshared session leaked into totalRows");
    assert.equal(end.truncatedRows, 0, "unshared session leaked into truncatedRows");
  } finally {
    projector.stopWatch();
    fx.cleanup();
  }
});

test("V9: only live-shared sessions enter snapshot across all candidate paths and hosts; revoke removes in next delta", async () => {
  const fx = makeFixture();
  const now = fx.clock.now();
  const sharedClaude = { id: "h2a-shared-claude", generation: "g-sc", incarnation: "i-sc", status: "running", socketPath: "/nope/sc.sock" };
  const unsharedCodex = { id: "h2a-unshared-codex", generation: "g-uc", incarnation: "i-uc", status: "running", socketPath: "/nope/uc.sock" };
  const staleGemini = { id: "h2a-stale-gemini", generation: "g-new", incarnation: "i-new", status: "running", socketPath: "/nope/sg.sock" };
  const ambigA = { id: "h2a-ambig-agy", generation: "g-a1", incarnation: "i-a1", status: "running", socketPath: "/nope/a1.sock" };
  const ambigB = { id: "h2a-ambig-agy", generation: "g-a2", incarnation: "i-a2", status: "running", socketPath: "/nope/a2.sock" };
  const sharedSid = nativeCatalogueSid(sharedClaude.id);
  const staleSid = nativeCatalogueSid(staleGemini.id);
  const ambigSid = nativeCatalogueSid(ambigA.id);

  assert.equal(setShareOptIn({ sid: sharedSid, hostGeneration: "g-sc", incarnation: "i-sc", configDir: fx.configDir, env: fx.env }).ok, true);
  assert.equal(setShareOptIn({ sid: staleSid, hostGeneration: "g-old", incarnation: "i-old", configDir: fx.configDir, env: fx.env }).ok, true);
  assert.equal(setShareOptIn({ sid: ambigSid, hostGeneration: "g-a1", incarnation: "i-a1", configDir: fx.configDir, env: fx.env }).ok, true);

  let inventory = { complete: true, sessions: [sharedClaude, unsharedCodex, staleGemini, ambigA, ambigB] };
  const presences = [
    presenceFor("p-sc", "claude", sharedClaude.id, "shared-claude-name", "ws-shared", now),
    presenceFor("p-uc", "codex", unsharedCodex.id, "private-codex-name", "ws-private", now),
    presenceFor("p-sg", "gemini", staleGemini.id, "stale-gemini-name", "ws-stale", now),
    presenceFor("p-ag", "agy", ambigA.id, "ambig-agy-name", "ws-ambig", now),
    presenceFor("p-pd", "muse", "h2a-prediscovery-muse", "predisc-muse-name", "ws-predisc", now),
    presenceFor("p-nn", "muse", undefined, "non-native-muse-name", "ws-non-native", now)
  ];

  const emits = [];
  const projector = createCatalogueProjector({
    root: fx.root,
    configDir: fx.configDir,
    env: fx.env,
    clock: fx.clock,
    readNativeInventory: async () => inventory,
    readPresences: () => presences
  });
  try {
    projector.startWatch((p) => emits.push(p));
    await fx.clock.flush();
    assert.equal(emits.length, 1);

    const snap = snapshotRecords(emits[0]);
    const rows = snap.filter((r) => r.t === "cat.snapshot.part").flatMap((r) => r.rows);
    const end = snap.find((r) => r.t === "cat.snapshot.end");
    assert.deepEqual(rows.map((r) => r.sid), [sharedSid], `only shared row may appear, got ${JSON.stringify(rows)}`);
    assert.equal(end.totalRows, 1);
    assert.equal(end.truncatedRows, 0);

    // Incomplete inventory keeps the live-shared suspended session, nothing else.
    inventory = { complete: false, sessions: [] };
    await fx.clock.advance(2_300);
    assert.deepEqual(projector.getProjection().rows.map((r) => r.sessionId), [sharedSid]);

    // Restore complete inventory and revoke the share: next delta removes it.
    inventory = { complete: true, sessions: [sharedClaude, unsharedCodex, staleGemini, ambigA, ambigB] };
    assert.equal(clearShareOptIn(sharedSid, { configDir: fx.configDir, env: fx.env }).ok, true);
    const beforeRevoke = emits[emits.length - 1];
    await fx.clock.advance(2_300);
    const afterRevoke = emits[emits.length - 1];
    assert.equal(afterRevoke.rows.length, 0, "revoked session must be absent after next poll");
    const deltas = deltaRecords(beforeRevoke, afterRevoke);
    assert.equal(deltas.length, 1, "revoke must produce a cat.delta");
    assert.deepEqual(deltas[0].removes, [sharedSid]);
    assert.deepEqual(deltas[0].upserts, []);
  } finally {
    projector.stopWatch();
    fx.cleanup();
  }
});

test("V9: unshared sessions never inflate truncatedRows beyond the 512-row cap", async () => {
  const fx = makeFixture();
  const shared = { id: "h2a-one-shared", generation: "g-1", incarnation: "i-1", status: "running", socketPath: "/nope/one.sock" };
  const sharedSid = nativeCatalogueSid(shared.id);
  assert.equal(setShareOptIn({ sid: sharedSid, hostGeneration: "g-1", incarnation: "i-1", configDir: fx.configDir, env: fx.env }).ok, true);

  const sessions = [
    shared,
    ...Array.from({ length: 520 }, (_, i) => ({
      id: `h2a-unshared-${i}`,
      generation: "g-u",
      incarnation: `i-${i}`,
      status: "running",
      socketPath: `/nope/u-${i}.sock`
    }))
  ];
  const emits = [];
  const projector = createCatalogueProjector({
    root: fx.root,
    configDir: fx.configDir,
    env: fx.env,
    clock: fx.clock,
    readNativeInventory: async () => ({ complete: true, sessions }),
    readPresences: () => []
  });
  try {
    projector.startWatch((p) => emits.push(p));
    await fx.clock.flush();
    const end = snapshotRecords(emits[0]).find((r) => r.t === "cat.snapshot.end");
    assert.equal(end.totalRows, 1);
    assert.equal(end.truncatedRows, 0, "520 unshared sessions must not count as truncated");
  } finally {
    projector.stopWatch();
    fx.cleanup();
  }
});
