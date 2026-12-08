/**
 * Ghost presence: a re-registration must leave exactly one live row for the
 * same instance + workspace, and the central must not keep renewing a row
 * whose agent pid is dead.
 *
 * Fictive pids only (#705 stamps the agent pid). Liveness is injected so the
 * fixtures never depend on a real process table.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SessionRegistry } from "../dist/runtime/mcp/sessions.js";
import { listPresence, readPresence } from "../dist/runtime/local-files/presence.js";

const INSTANCE = "codex:swarm:cccccccccccc";
const WS_A = { id: "ws:aaaaaaaaaaaa", path: "/srv/h2a/workspace-a", host: "codex", label: "swarm" };
const WS_B = { id: "ws:bbbbbbbbbbbb", path: "/srv/h2a/workspace-b", host: "codex", label: "swarm" };
const DEAD_PID = 42424242;
const LIVE_PID = 51515151;

function makeRoot() {
  return mkdtempSync(join(tmpdir(), "h2a-presence-ghost-"));
}

function liveRows(root, instance = INSTANCE) {
  return listPresence(root, { sweep: false }).filter((row) => row.instance === instance);
}

test("re-registering the same instance and workspace leaves exactly one live presence", () => {
  const root = makeRoot();
  try {
    const reg = new SessionRegistry(root, { autoHeartbeat: false });
    const first = reg.open({ instance: INSTANCE, sessionId: "sess:ghost-1", pid: DEAD_PID, workspace: WS_A });
    const second = reg.open({ instance: INSTANCE, sessionId: "sess:ghost-2", pid: DEAD_PID, workspace: WS_A });
    assert.notEqual(first.sessionId, second.sessionId);
    const live = liveRows(root);
    assert.equal(live.length, 1, "exactly one live presence for the same instance and workspace");
    assert.equal(live[0].sessionId, "sess:ghost-2", "the latest registration wins");
    assert.equal(readPresence(root, "sess:ghost-1"), undefined, "the previous row is extinguished");
    reg.closeAll();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the same instance on another workspace is a different presence", () => {
  const root = makeRoot();
  try {
    const reg = new SessionRegistry(root, { autoHeartbeat: false });
    reg.open({ instance: INSTANCE, sessionId: "sess:ghost-1", pid: DEAD_PID, workspace: WS_A });
    reg.open({ instance: INSTANCE, sessionId: "sess:ghost-2", pid: DEAD_PID, workspace: WS_B });
    assert.equal(liveRows(root).length, 2, "workspace identity is part of the key");
    reg.closeAll();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the central does not renew a presence whose agent pid is dead", async () => {
  const root = makeRoot();
  try {
    const reg = new SessionRegistry(root, { autoHeartbeat: false, isAlive: () => false });
    const opened = reg.open({ instance: INSTANCE, sessionId: "sess:dead-agent", pid: DEAD_PID, workspace: WS_A });
    const before = readPresence(root, opened.sessionId);
    assert.ok(before);
    const beatBefore = before.heartbeatAt;
    await new Promise((resolve) => setTimeout(resolve, 15));
    const touched = await reg.touchAsync(opened.sessionId, { nonBlocking: true, waitMs: 50 });
    assert.equal(touched, undefined, "a dead agent gets no renewal");
    const after = readPresence(root, opened.sessionId);
    assert.ok(
      after === undefined || after.heartbeatAt === beatBefore,
      `heartbeat must not advance for a dead pid (was ${beatBefore})`
    );
    reg.closeAll();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a live agent keeps its presence across renewal", async () => {
  const root = makeRoot();
  try {
    const reg = new SessionRegistry(root, { autoHeartbeat: false, isAlive: () => true });
    const opened = reg.open({ instance: INSTANCE, sessionId: "sess:live-agent", pid: LIVE_PID, workspace: WS_A });
    const before = readPresence(root, opened.sessionId);
    assert.ok(before);
    await new Promise((resolve) => setTimeout(resolve, 15));
    const touched = await reg.touchAsync(opened.sessionId, { nonBlocking: true, waitMs: 50 });
    assert.ok(touched, "a live agent is renewed");
    assert.ok(Date.parse(touched.heartbeatAt) >= Date.parse(before.heartbeatAt));
    assert.equal(readPresence(root, opened.sessionId)?.sessionId, "sess:live-agent");
    reg.closeAll();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reassert does not resurrect a dead agent's swept row", async () => {
  const root = makeRoot();
  try {
    const reg = new SessionRegistry(root, { autoHeartbeat: false, isAlive: () => false });
    const opened = reg.open({ instance: INSTANCE, sessionId: "sess:dead-reassert", pid: DEAD_PID, workspace: WS_A });
    rmSync(join(root, "presence", "sess__dead-reassert.json"), { force: true });
    // The row is gone; re-registration would normally rewrite it.
    const repaired = await reg.reassertAsync(opened.sessionId, { maxAttempts: 1 });
    assert.equal(repaired.repaired, false, "dead agent: no resurrection");
    assert.equal(readPresence(root, opened.sessionId), undefined);
    reg.closeAll();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
