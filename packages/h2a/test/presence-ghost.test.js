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

import { SessionRegistry } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/sessions";
import { listPresence, readPresence } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import { currentIdentity } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";

const INSTANCE = "codex:swarm:cccccccccccc";
const OTHER_INSTANCE = "codex:swarm:dddddddddddd";
const WS_A = { id: "ws:aaaaaaaaaaaa", path: "/srv/h2a/workspace-a", host: "codex", label: "swarm" };
const WS_B = { id: "ws:bbbbbbbbbbbb", path: "/srv/h2a/workspace-b", host: "codex", label: "swarm" };
const DEAD_PID = 42424242;
const LIVE_PID = 51515151;
const OTHER_PID = 61616161;
/**
 * Probes answer a LIVENESS verdict, not a boolean: `process` is the observation
 * of one pid (the start time it reports now, or `absent`), `frame` the process
 * frame this process runs in (`undefined` = unknown).
 */
const alive = (observed) => () => ({ process: observed ?? { startTime: 1000 }, frame: currentIdentity() });
const dead = () => () => ({ process: { absent: true }, frame: currentIdentity() });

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
    const reg = new SessionRegistry(root, { autoHeartbeat: false, probe: dead() });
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
    const reg = new SessionRegistry(root, { autoHeartbeat: false, probe: alive() });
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
    const reg = new SessionRegistry(root, { autoHeartbeat: false, probe: dead() });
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

test("a recycled pid is not the live agent: no renewal, row retired", async () => {
  const root = makeRoot();
  try {
    // Same pid, same boot, but the process now running answers another start
    // time than the one the row recorded: the agent died and the pid was reused.
    const reg = new SessionRegistry(root, {
      autoHeartbeat: false,
      probe: alive({ startTime: 2000 })
    });
    const opened = reg.open({
      instance: INSTANCE,
      sessionId: "sess:recycled",
      pid: LIVE_PID,
      startTime: 1000,
      workspace: WS_A
    });
    const beatBefore = readPresence(root, opened.sessionId)?.heartbeatAt;
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(
      await reg.touchAsync(opened.sessionId, { nonBlocking: true, waitMs: 50 }),
      undefined,
      "a mismatched start time proves death, so nothing is renewed"
    );
    assert.ok(
      readPresence(root, opened.sessionId) === undefined ||
        readPresence(root, opened.sessionId).heartbeatAt === beatBefore,
      "the recycled pid's row is not kept fresh"
    );
    reg.closeAll();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a transient probe miss does not drop a live agent", async () => {
  const root = makeRoot();
  try {
    let probes = 0;
    const reg = new SessionRegistry(root, {
      autoHeartbeat: false,
      // One unreadable observation, then the agent answers again.
      probe: () => ({ process: ++probes === 1 ? {} : { startTime: 1000 }, frame: currentIdentity() })
    });
    const opened = reg.open({ instance: INSTANCE, sessionId: "sess:flaky", pid: LIVE_PID, startTime: 1000, workspace: WS_A });
    const beatBefore = readPresence(root, opened.sessionId)?.heartbeatAt;
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(await reg.touchAsync(opened.sessionId, { nonBlocking: true, waitMs: 50 }), undefined, "unknown: abstain");
    assert.ok(readPresence(root, opened.sessionId), "an unreadable probe never deletes the row");
    assert.equal(readPresence(root, opened.sessionId).heartbeatAt, beatBefore, "unknown: no renewal either");
    const touched = await reg.touchAsync(opened.sessionId, { nonBlocking: true, waitMs: 50 });
    assert.ok(touched, "the agent answers again and is renewed");
    reg.closeAll();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("two different instances on the same workspace never extinguish each other", async () => {
  const root = makeRoot();
  try {
    const reg = new SessionRegistry(root, { autoHeartbeat: false, probe: alive() });
    reg.open({ instance: INSTANCE, sessionId: "sess:iso-1", pid: LIVE_PID, startTime: 1000, workspace: WS_A });
    reg.open({ instance: OTHER_INSTANCE, sessionId: "sess:iso-2", pid: OTHER_PID, startTime: 1000, workspace: WS_A });
    assert.equal(liveRows(root, INSTANCE).length, 1);
    assert.equal(liveRows(root, OTHER_INSTANCE).length, 1, "instance identity is part of the key");
    assert.ok(await reg.touchAsync("sess:iso-1", { nonBlocking: true, waitMs: 50 }));
    assert.ok(await reg.touchAsync("sess:iso-2", { nonBlocking: true, waitMs: 50 }));
    assert.ok(readPresence(root, "sess:iso-1"));
    assert.ok(readPresence(root, "sess:iso-2"), "neither neighbour retired the other");
    reg.closeAll();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the touch fallback re-checks supersession under the presence lock", async () => {
  const root = makeRoot();
  try {
    const reg = new SessionRegistry(root, { autoHeartbeat: false, probe: alive() });
    const opened = reg.open({ instance: INSTANCE, sessionId: "sess:late-a", pid: LIVE_PID, startTime: 1000, workspace: WS_A });
    // A re-registration lands after the old tick read the sibling list and
    // before its write fallback: the old tick must not recreate its row.
    rmSync(join(root, "presence", "sess__late-a.json"), { force: true });
    reg.open({ instance: INSTANCE, sessionId: "sess:late-b", pid: LIVE_PID, startTime: 1000, workspace: WS_A });
    assert.equal(readPresence(root, opened.sessionId), undefined, "the extinguished row stays extinguished");
    const live = liveRows(root);
    assert.equal(live.length, 1, "exactly one live presence after the race");
    assert.equal(live[0].sessionId, "sess:late-b");
    reg.closeAll();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
