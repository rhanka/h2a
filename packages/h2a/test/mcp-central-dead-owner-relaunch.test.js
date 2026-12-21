// A crashed central (an OOM kill) leaves its marker behind. The first attached
// bridge that proves the owner dead relaunches it under the launcher's startup
// reservation; an operator pause keeps every bridge from relaunching.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { bridgeCentralMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-client";
import { captureCentralAttachment } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-context";
import { centralOperator } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-operator";
import { ensureCentralForRoot } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-start";
import { currentIdentity, observeProcess } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { MAX_DEAD_OWNER_RELAUNCH_ATTEMPTS } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/shim-bridge";
import { publishState, readState, replaceState } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state";

const linux = process.platform === "linux" ? { timeout: 90_000 } : { skip: "central MCP requires Linux /proc semantics" };
const until = async (what, probe, timeoutMs = 40_000) => {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await delay(100)) {
    const value = await probe().catch(() => undefined);
    if (value) return value;
  }
  assert.fail(`timeout waiting for ${what}`);
};
const kill = async pid => {
  try { process.kill(-pid, "SIGKILL"); } catch { /* The group is already gone. */ }
  await until(`pid ${pid} to exit`, async () => observeProcess(pid).absent);
};

async function station() {
  const dir = mkdtempSync(join(tmpdir(), "h2a-dead-owner-"));
  const [home, runtimeBase, root, workspace] = ["home", "runtime", "store", "workspace"].map(name => join(dir, name));
  for (const path of [home, runtimeBase, root, workspace]) mkdirSync(path, { mode: 0o700 });
  const env = { ...process.env, HOME: home, XDG_RUNTIME_DIR: runtimeBase, XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local/state"), XDG_DATA_HOME: join(home, ".local/share"), XDG_CACHE_HOME: join(home, ".cache"),
    H2A_ROOT: root, H2A_MCP_CENTRAL: "1", H2A_MCP_CENTRAL_SYSTEMD_SCOPE: "0", H2A_MCP_CENTRAL_QUIET_SCOPE_FALLBACK: "1" };
  const launches = [], bridges = [];
  let ensures = 0;
  const launch = () => ensureCentralForRoot(root, { runtimeBase, env, onSpawn: child => launches.push(child.pid) });
  const status = predicate => until("central status", async () => {
    const value = await centralOperator("status", { runtimeBase });
    return value.running === true && predicate(value) && value;
  });
  return { runtimeBase, launches, launch, status, ensures: () => ensures,
    attach(session, { ensure, attachOnly } = {}) {
      const stdin = new PassThrough(), stdout = new PassThrough(), abort = new AbortController(), frames = [];
      let buffer = "";
      stdout.on("data", chunk => {
        const lines = (buffer + chunk).split("\n"); buffer = lines.pop();
        for (const line of lines) if (line.trim()) frames.push(JSON.parse(line));
      });
      const send = message => stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
      const running = bridgeCentralMcpStdio({ runtimeBase, workspaceRoot: workspace, stdin, stdout, signal: abort.signal,
        attachment: captureCentralAttachment(root, workspace, { host: "claude", "runtime-base": runtimeBase },
          { ...env, CLAUDE_CODE_SESSION_ID: session }),
        ...(attachOnly ? { attachOnly } : { ensure: async () => { ensures++; if (ensure) return await ensure(); await launch(); } }) });
      send({ id: "init", method: "initialize", params: { protocolVersion: "2025-06-18" } });
      bridges.push(async () => { abort.abort(); stdin.end(); await running.catch(() => {}); });
      return { frames, send };
    },
    async close() {
      for (const close of bridges) await close();
      for (const pid of launches) await kill(pid);
      rmSync(dir, { recursive: true, force: true });
    } };
}

test("a dead owner and three attached bridges give exactly one relaunch", linux, async () => {
  const f = await station();
  try {
    const first = await f.launch();
    for (const session of ["fixture-a", "fixture-b", "fixture-c"]) f.attach(session);
    await f.status(s => s.generation === first.generation && s.attachments === 3);
    await kill(first.pid);
    const after = await f.status(s => s.generation !== first.generation && s.attachments === 3);
    assert.deepEqual(f.launches.slice(0, 1), [first.pid]);
    assert.equal(f.launches.length, 2, "the startup reservation admits a single launcher");
    const marker = JSON.parse(readFileSync(join(f.runtimeBase, "h2a-mcp-central", "marker.json"), "utf8"));
    assert.deepEqual([marker.generation, marker.pid], [after.generation, f.launches[1]], "the three bridges attach to that one successor");
  } finally { await f.close(); }
});

test("a dead owner under an operator pause is never relaunched", linux, async () => {
  const f = await station();
  try {
    const first = await f.launch(), bridge = f.attach("fixture-paused");
    await f.status(s => s.generation === first.generation && s.attachments === 1);
    publishState(join(f.runtimeBase, "h2a-mcp-central", "operator-stop.json"),
      { schemaVersion: 1, revision: 1, paused: true, requestedAt: Date.now(), generation: first.generation }, "pause");
    await kill(first.pid);
    let id = 0;
    await until("the bridge to refuse the paused relaunch", async () => {
      bridge.send({ id: ++id, method: "tools/call", params: { name: "h2a_discover_instances", arguments: {} } });
      return bridge.frames.some(frame => frame.error?.message === "deferred_paused");
    });
    // During the backoff window immediately following deferred_paused, available()
    // must keep returning deferred_paused instead of central_unavailable.
    bridge.send({ id: "paused-during-backoff", method: "tools/call", params: { name: "h2a_discover_instances", arguments: {} } });
    const duringBackoff = await until("paused call during backoff", async () =>
      bridge.frames.find(frame => frame.id === "paused-during-backoff"));
    assert.equal(duringBackoff.error?.message, "deferred_paused", "deferred_paused must persist across backoff");
    assert.equal(f.ensures(), 0, "the pause is checked before the launcher is asked");
    assert.deepEqual(f.launches, [first.pid]);
  } finally { await f.close(); }
});

test("a live startup reservation keeps other bridges from calling ensure()", linux, async () => {
  const f = await station();
  try {
    const first = await f.launch(), bridge = f.attach("fixture-reserved");
    await f.status(s => s.generation === first.generation && s.attachments === 1);
    const slotPath = join(f.runtimeBase, "h2a-mcp-central", "startup-reservation.json");
    const slot = readState(slotPath, "startupReservation");
    assert.ok(slot, "launch() must leave startup-reservation.json");
    replaceState(slotPath, { ...slot.value, revision: slot.value.revision + 1,
      candidateIdentity: currentIdentity(), state: "STARTING" }, "startupReservation", slot);
    await kill(first.pid);
    let id = 0;
    await until("the bridge to observe startup_reserved", async () => {
      bridge.send({ id: ++id, method: "tools/call", params: { name: "h2a_discover_instances", arguments: {} } });
      return bridge.frames.some(frame => frame.error?.message === "startup_reserved");
    });
    assert.equal(f.ensures(), 0, "ensure() must not be called while a live candidate holds startup-reservation.json");
    assert.deepEqual(f.launches, [first.pid]);
  } finally { await f.close(); }
});

test("a live but mute central (SIGSTOP) is never declared dead or relaunched", linux, async () => {
  const f = await station();
  let frozen = false;
  try {
    const first = await f.launch(), bridge = f.attach("fixture-muted");
    await f.status(s => s.generation === first.generation && s.attachments === 1);
    process.kill(first.pid, "SIGSTOP");
    frozen = true;
    bridge.send({ id: "mute-1", method: "tools/call",
      params: { name: "h2a_discover_instances", arguments: {}, _meta: { deadline: Date.now() + 1_000 } } });
    await until("first muted call error", async () => bridge.frames.find(frame => frame.id === "mute-1"));
    // Let supervision run multiple ticks while ping (> 500 ms) and resume time out.
    await delay(3_500);
    bridge.send({ id: "mute-2", method: "tools/call",
      params: { name: "h2a_discover_instances", arguments: {}, _meta: { deadline: Date.now() + 1_000 } } });
    await until("second muted call error", async () => bridge.frames.find(frame => frame.id === "mute-2"));
    assert.equal(f.ensures(), 0, "a live unresponsive central must never trigger ensure()");
    assert.deepEqual(f.launches, [first.pid], "no replacement central may be launched");
    const marker = JSON.parse(readFileSync(join(f.runtimeBase, "h2a-mcp-central", "marker.json"), "utf8"));
    assert.equal(marker.generation, first.generation, "the same generation must be preserved");
    assert.equal(marker.pid, first.pid);
    process.kill(first.pid, "SIGCONT");
    frozen = false;
    const after = await f.status(s => s.generation === first.generation && s.attachments === 1);
    assert.equal(after.pid, first.pid);
    assert.equal(f.ensures(), 0);
  } finally {
    if (frozen) { try { process.kill(f.launches[0], "SIGCONT"); } catch { /* already gone */ } }
    await f.close();
  }
});

test("failing ensure() under N concurrent bridges enforces growing backoff and a strict cap", linux, async t => {
  const f = await station();
  try {
    const first = await f.launch();
    const sessions = ["fixture-fail-a", "fixture-fail-b", "fixture-fail-c"];
    const attemptsBySession = new Map(sessions.map(session => [session, []]));
    const bridges = sessions.map(session => f.attach(session, {
      ensure: async () => {
        attemptsBySession.get(session).push(Date.now());
        throw new Error("fixture_relaunch_failed");
      }
    }));
    await f.status(s => s.generation === first.generation && s.attachments === sessions.length);
    // Deterministic jitter (0.25) keeps backoff boundaries clear of 1 s tick edges:
    // fail 1 -> 625 ms (~1 s gap), fail 2 -> 1250 ms (~2 s gap), fail 3 -> capped (27 s passive watch).
    t.mock.method(Math, "random", () => 0.25);
    await kill(first.pid);
    const cap = MAX_DEAD_OWNER_RELAUNCH_ATTEMPTS;
    assert.equal(cap, 3, "MAX_DEAD_OWNER_RELAUNCH_ATTEMPTS must be 3");
    await until("each bridge to reach the dead-owner relaunch cap", async () =>
      sessions.every(session => attemptsBySession.get(session).length >= cap), 20_000);
    // Wait past when an uncapped 4th attempt (~2.5 s -> 3 s tick) would fire,
    // and also drive a downstream call to confirm passive watch does not re-enter ensure().
    await delay(4_500);
    bridges[0].send({ id: "after-cap", method: "tools/call", params: { name: "h2a_discover_instances", arguments: {} } });
    await until("post-cap call error", async () => bridges[0].frames.find(frame => frame.id === "after-cap"));
    for (const session of sessions) {
      const timestamps = attemptsBySession.get(session);
      assert.equal(timestamps.length, cap, `${session} must stop at exactly ${cap} relaunch attempts`);
      const gap1 = timestamps[1] - timestamps[0];
      const gap2 = timestamps[2] - timestamps[1];
      assert.ok(gap1 >= 500, `${session} first backoff gap (${gap1} ms) must respect initial backoff`);
      assert.ok(gap2 > gap1, `${session} backoff must grow between retries (${gap2} ms > ${gap1} ms)`);
    }
    assert.equal(f.ensures(), sessions.length * cap, "total ensure() calls must be strictly bounded by N * cap");
  } finally { t.mock.restoreAll(); await f.close(); }
});

test("missing and cold dead markers report deferred_paused on attempt one and through backoff without ensure", linux, async () => {
  const { fixture } = await import("./helpers/mh-l3-network.js");
  const { marker } = await import("./helpers/mh-l0-fixtures.js");
  for (const mode of ["missing", "dead", "startup", "pending memory"]) {
    const f = await fixture(null, ({ runtimeBase }) => {
      const directory = join(runtimeBase, "h2a-mcp-central");
      const identity = currentIdentity();
      const publication = { ...marker(), stateDirectory: directory, pid: identity.pid,
        processIdentity: { ...identity, startTime: identity.startTime + 1 } };
      publication.publicationEpoch.bootId = identity.bootId;
      if (mode === "dead") publishState(join(directory, "marker.json"), publication, "marker");
      publishState(join(directory, "operator-stop.json"),
        { schemaVersion: 1, revision: 1, paused: true, requestedAt: Date.now(), generation: publication.generation }, "pause");
      const startup = async () => { throw new Error("deferred_paused"); };
      return { attachOnly: true, ...(mode === "startup" || mode === "pending memory" ? { startup } : {}),
        ...(mode === "pending memory" ? { registryTools: [] } : {}) };
    });
    try {
      f.send({ id: 1, method: "initialize" });
      assert.ok((await f.wait(m => m.id === 1)).result);
      for (const id of [2, 3]) {
        f.send({ id, method: "tools/call", params: { name: "h2a_identity_status", arguments: {} } });
        const { error } = await f.wait(m => m.id === id);
        assert.equal(error.message, "deferred_paused", mode);
        assert.deepEqual(error.data, { code: "central_unavailable", retrySafe: true });
      }
    } finally { await f.close(); }
  }
});

test("only the default bridge relaunches in a mixed group", linux, async () => {
  const f = await station();
  try {
    const first = await f.launch();
    f.attach("passive-a", { attachOnly: true });
    f.attach("passive-b", { attachOnly: true });
    f.attach("launcher");
    await f.status(s => s.attachments === 3);
    await kill(first.pid);
    await f.status(s => s.generation !== first.generation && s.attachments === 3);
    assert.equal(f.ensures(), 1);
    assert.equal(f.launches.length, 2);
  } finally { await f.close(); }
});
