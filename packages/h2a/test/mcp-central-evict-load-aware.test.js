import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as admission from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { launchCentral } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/launch";
import { installationForEntry, physicalPrefixForEntry } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/selection";
import { centralDaemonEnvironment } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-start";
import { runCentralMcpServe } from "../dist/cli.js";
import { scopedMkdtemp } from "@sentropic/h2a-runtime/scoped-temp";
import { acquirePreclaim } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authority";
import { establishWriterControl } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/mutation";
import { classifyDurableProcFrame } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/proc-identity";
import { publishState, replaceState } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state";
import { digest } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/wire";

const linux = process.platform === "linux" ? {} : { skip: "central MCP requires Linux /proc semantics" };

function mkFixture(prefix = "h2a-central-evict-", { scoped = false } = {}) {
  const dir = scoped ? scopedMkdtemp(prefix) : mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  const root = join(dir, "store");
  const stateDir = join(dir, "runtime", "h2a-mcp-central");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  chmodSync(stateDir, 0o700);
  return {
    dir,
    root,
    stateDir,
    markerPath: join(stateDir, "marker.json"),
    cleanup() { rmSync(dir, { recursive: true, force: true }); }
  };
}

async function killSpawnedPid(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  try { process.kill(pid, "SIGKILL"); } catch { /* already dead */ }
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (admission.observeProcess(pid).absent) return;
    await delay(25);
  }
}

function spawnVictim() {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 10000);"], { stdio: "ignore" });
}

/** Loopback owner whose ping answers after `delayMs` (900 ms = slow but alive). */
async function startSlowPingOwner(generation, delayMs) {
  const server = createHttpServer((req, res) => {
    if (req.url !== "/_h2a-central/ping") { res.writeHead(404); res.end(); return; }
    setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ generation }));
    }, delayMs);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    endpoint: `http://127.0.0.1:${server.address().port}/mcp`,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); })
  };
}

/** Loopback owner that never answers the ping (freezes, then holds the socket). */
async function startSilentPingOwner() {
  const sockets = new Set();
  const server = createHttpServer(() => { /* never respond */ });
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    endpoint: `http://127.0.0.1:${server.address().port}/mcp`,
    close: () => new Promise(resolve => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      server.close(() => resolve());
    })
  };
}

async function mkAuthority(f, physicalPrefix = f.dir) {
  const frame = admission.currentIdentity();
  const authority = await admission.prepareAuthority({
    directory: f.stateDir,
    root: f.root,
    physicalPrefix,
    frame
  });
  establishWriterControl(f.root, authority.stateDirectory);
  return { frame, authority };
}

function markerDoc({ authority, frame, victim, generation, endpoint, startedAtMs }) {
  return {
    schemaVersion: 2,
    service: "h2a-mcp-central",
    namespaceId: authority.domain.namespaceId,
    stateDirectory: authority.stateDirectory,
    prefixId: authority.domain.prefixId,
    endpoint,
    endpointMode: "discovered",
    generation,
    publicationEpoch: { bootId: frame.bootId, counter: 1 },
    processIdentity: victim.identity,
    predecessorGeneration: null,
    root: authority.domain.canonicalRoot,
    uid: process.getuid(),
    pid: victim.pid,
    startedAt: new Date(startedAtMs).toISOString(),
    packageVersion: "0.98.11",
    buildId: "test-build",
    manifestDigest: digest({ test: 1 }),
    protocol: 2,
    handoverProtocol: 1,
    handoverCapabilities: {
      managedImage: false,
      endpointPinned: false,
      restrictions: [],
      primitives: [],
      attachTransfer: false,
      liveCoordinator: false
    },
    mcpProtocolVersions: ["2025-06-18"],
    descriptorDigest: digest({ tools: [] }),
    contractDigest: digest({ tools: [] }),
    state: "ready",
    token: randomUUID(),
    authKeyReference: authority.authKeyReference
  };
}

test("load-aware probe: a live owner answering pings in 900 ms under high simulated load is not evicted", { ...linux, timeout: 60_000 }, async () => {
  const f = mkFixture("h2a-evict-slow-");
  const victim = spawnVictim();
  const generation = randomUUID();
  let owner;
  try {
    owner = await startSlowPingOwner(generation, 900);
    const { frame, authority } = await mkAuthority(f);
    const proc = admission.observeProcess(victim.pid);
    assert.ok(Number.isSafeInteger(proc.startTime));
    const victimRef = { pid: victim.pid, identity: { ...frame, pid: victim.pid, startTime: proc.startTime } };
    const doc = markerDoc({ authority, frame, victim: victimRef, generation, endpoint: owner.endpoint, startedAtMs: Date.now() - 120_000 });
    const observed = publishState(f.markerPath, doc, "marker");

    // Simulated saturation: 16x the CPU count keeps the scaled timeout at 16x.
    const loadSource = () => ({ oneMinute: 16 * 4, cpuCount: 4 });
    const probe = await admission.probeOwnerHealth(f.markerPath, observed, authority, {
      loadSource,
      pingBackoffMs: 0,
      now: () => Date.now()
    });
    assert.equal(probe.status, "healthy", `slow but live owner (900 ms) must be healthy under load 16, got ${probe.status}`);
    assert.equal(probe.effective.pingTimeoutMs, 15_000, "load 16 must clamp the ping timeout to the 15 s ceiling");
    assert.equal(probe.effective.pingAttempts, 8);
    assert.equal(probe.effective.startupGraceMs, 20_000);
    assert.equal(admission.ownerLiveness(doc, frame), "alive", "a healthy probe must never signal the owner");
  } finally {
    await owner?.close();
    await killSpawnedPid(victim.pid);
    f.cleanup();
  }
});

test("load-aware probe: an owner that never answers pings is reported unresponsive (and then evicted)", { ...linux, timeout: 60_000 }, async () => {
  const f = mkFixture("h2a-evict-silent-");
  const victim = spawnVictim();
  const generation = randomUUID();
  const signals = [];
  let owner;
  try {
    owner = await startSilentPingOwner();
    const { frame, authority } = await mkAuthority(f);
    const proc = admission.observeProcess(victim.pid);
    const victimRef = { pid: victim.pid, identity: { ...frame, pid: victim.pid, startTime: proc.startTime } };
    const doc = markerDoc({ authority, frame, victim: victimRef, generation, endpoint: owner.endpoint, startedAtMs: Date.now() - 120_000 });
    const observed = publishState(f.markerPath, doc, "marker");

    const loadSource = () => ({ oneMinute: 0, cpuCount: 4 });
    const probe = await admission.probeOwnerHealth(f.markerPath, observed, authority, {
      loadSource,
      pingBackoffMs: 0,
      now: () => Date.now()
    });
    assert.equal(probe.status, "unresponsive", "a silent owner with a live pid must be unresponsive, not starting/dead");
    assert.equal(probe.effective.pingTimeoutMs, 3_000, "idle host keeps the 3 s base ping timeout");
    assert.equal(probe.effective.pingAttempts, 8);

    const lock = await acquirePreclaim(authority.domain, frame, authority.lockKey, classifyDurableProcFrame);
    try {
      const evicted = await admission.evictUnresponsiveOwnerLocked(authority, observed, {
        alreadyProbed: true,
        loadSource,
        killProcess: (pid, sig) => { signals.push([pid, sig]); process.kill(pid, sig); }
      });
      assert.equal(evicted.evicted, true, `eviction must succeed, got ${JSON.stringify(evicted)}`);
      assert.deepEqual(signals.map(([, sig]) => sig), ["SIGTERM"], "one SIGTERM, no SIGKILL needed");
      assert.equal(admission.ownerLiveness(doc, frame), "dead", "victim must be dead after eviction");
    } finally {
      await lock.release();
    }
  } finally {
    await owner?.close();
    await killSpawnedPid(victim.pid);
    f.cleanup();
  }
});

test("load-aware probe: a just-started owner inside the grace window is not evicted", { ...linux, timeout: 30_000 }, async () => {
  const f = mkFixture("h2a-evict-grace-");
  const victim = spawnVictim();
  const generation = randomUUID();
  let owner;
  try {
    owner = await startSilentPingOwner();
    const { frame, authority } = await mkAuthority(f);
    const proc = admission.observeProcess(victim.pid);
    const victimRef = { pid: victim.pid, identity: { ...frame, pid: victim.pid, startTime: proc.startTime } };
    const startedAtMs = Date.now() - 8_000;
    const doc = markerDoc({ authority, frame, victim: victimRef, generation, endpoint: owner.endpoint, startedAtMs });
    const observed = publishState(f.markerPath, doc, "marker");

    // Exercise both grace verdicts against the silent socket with a short probe.
    // The preceding test covers the full default retry budget.
    const probeOptions = { loadSource: () => ({ oneMinute: 0, cpuCount: 4 }), pingTimeoutMs: 50, pingBackoffMs: 0 };
    const probe = await admission.probeOwnerHealth(f.markerPath, observed, authority, {
      ...probeOptions,
      now: () => startedAtMs + 8_000
    });
    assert.equal(probe.status, "starting", `an owner started 8 s ago must still be starting, got ${probe.status}`);
    assert.equal(probe.effective.startupGraceMs, 20_000);

    // Age the clock instead of waiting: past 20 s the same owner is unresponsive.
    const aged = await admission.probeOwnerHealth(f.markerPath, observed, authority, {
      ...probeOptions,
      now: () => startedAtMs + 21_000
    });
    assert.equal(aged.status, "unresponsive", "past the grace window the silent owner must be unresponsive");
    assert.equal(admission.ownerLiveness(doc, frame), "alive", "a starting verdict must never signal the owner");
  } finally {
    await owner?.close();
    await killSpawnedPid(victim.pid);
    f.cleanup();
  }
});

test("load-aware probe: the ping timeout scales by max(1, load/cpu) with the 15 s ceiling and reports the measured load", { ...linux, timeout: 15_000 }, async () => {
  const cases = [
    { load: 0, cpu: 4, expectedMs: 3_000, expectedLoad: 0, factor: 1 },
    { load: 32, cpu: 4, expectedMs: 15_000, expectedLoad: 8, factor: 8 },
    { load: 240, cpu: 4, expectedMs: 15_000, expectedLoad: 60, factor: 60 },
    { load: 6, cpu: 8, expectedMs: 3_000, expectedLoad: 0.75, factor: 1 }
  ];
  for (const c of cases) {
    const resolved = admission.resolvePingPolicy({ loadSource: () => ({ oneMinute: c.load, cpuCount: c.cpu }) });
    assert.equal(resolved.basePingTimeoutMs, 3_000);
    assert.equal(resolved.pingAttempts, 8);
    assert.equal(resolved.startupGraceMs, 20_000);
    assert.equal(resolved.loadFactor, c.factor, `factor for load ${c.load} on ${c.cpu} cpus`);
    assert.equal(resolved.pingTimeoutMs, c.expectedMs, `ping timeout for load ${c.load} on ${c.cpu} cpus`);
    assert.equal(resolved.load, c.expectedLoad);
  }
  const saturated = admission.resolvePingPolicy({ loadSource: () => ({ oneMinute: 400, cpuCount: 4 }) });
  assert.equal(saturated.pingTimeoutMs, 15_000, "the scaled timeout is clamped to the 15 s hard ceiling");
  assert.equal(saturated.loadFactor, 100);
  const unknown = admission.resolvePingPolicy({ loadSource: () => null });
  assert.equal(unknown.pingTimeoutMs, 3_000, "an unavailable load source falls back to the base timeout");
  assert.equal(unknown.load, null);
  // Explicit overrides still win over the load-scaled defaults (existing tests and CI rely on it).
  const overridden = admission.resolvePingPolicy({
    loadSource: () => ({ oneMinute: 32, cpuCount: 4 }),
    pingTimeoutMs: 500,
    pingAttempts: 2,
    startupGraceMs: 200
  });
  assert.equal(overridden.pingTimeoutMs, 500);
  assert.equal(overridden.pingAttempts, 2);
  assert.equal(overridden.startupGraceMs, 200);
  assert.equal(overridden.scaled, false);
});

test("eviction re-check: an owner whose generation changed is never signalled", { ...linux, timeout: 30_000 }, async () => {
  const f = mkFixture("h2a-evict-gen-");
  const victim = spawnVictim();
  const generation = randomUUID();
  const signals = [];
  let owner;
  try {
    owner = await startSilentPingOwner();
    const { frame, authority } = await mkAuthority(f);
    const proc = admission.observeProcess(victim.pid);
    const victimRef = { pid: victim.pid, identity: { ...frame, pid: victim.pid, startTime: proc.startTime } };
    const doc = markerDoc({ authority, frame, victim: victimRef, generation, endpoint: owner.endpoint, startedAtMs: Date.now() - 120_000 });
    const oldMarker = publishState(f.markerPath, doc, "marker");
    // A successor takes the marker over between probe and eviction.
    const successor = { ...doc, generation: randomUUID(), publicationEpoch: { bootId: frame.bootId, counter: 2 } };
    replaceState(f.markerPath, successor, "marker", oldMarker);

    const lock = await acquirePreclaim(authority.domain, frame, authority.lockKey, classifyDurableProcFrame);
    try {
      const result = await admission.evictUnresponsiveOwnerLocked(authority, oldMarker, {
        alreadyProbed: true,
        killProcess: (pid, sig) => { signals.push([pid, sig]); process.kill(pid, sig); }
      });
      assert.equal(result.evicted, false);
      assert.equal(result.reason, "generation_changed");
      assert.deepEqual(signals, [], "no signal may be sent when the generation changed");
      assert.equal(admission.ownerLiveness(doc, frame), "alive", "the old owner must survive a generation change");
    } finally {
      await lock.release();
    }
  } finally {
    await owner?.close();
    await killSpawnedPid(victim.pid);
    f.cleanup();
  }
});

test("eviction re-check: an owner that answered in the meantime is never signalled", { ...linux, timeout: 30_000 }, async () => {
  const f = mkFixture("h2a-evict-late-");
  const victim = spawnVictim();
  const generation = randomUUID();
  const signals = [];
  let owner;
  try {
    // Unresponsive to the probe (1 s timeout), but answers the final liveness ping.
    owner = await startSlowPingOwner(generation, 1_200);
    const { frame, authority } = await mkAuthority(f);
    const proc = admission.observeProcess(victim.pid);
    const victimRef = { pid: victim.pid, identity: { ...frame, pid: victim.pid, startTime: proc.startTime } };
    const doc = markerDoc({ authority, frame, victim: victimRef, generation, endpoint: owner.endpoint, startedAtMs: Date.now() - 120_000 });
    const observed = publishState(f.markerPath, doc, "marker");

    const probe = await admission.probeOwnerHealth(f.markerPath, observed, authority, {
      pingTimeoutMs: 200,
      pingAttempts: 1,
      pingBackoffMs: 0,
      loadSource: () => ({ oneMinute: 0, cpuCount: 4 })
    });
    assert.equal(probe.status, "unresponsive", "a 1.2 s answer exceeds a 200 ms probe timeout");

    const lock = await acquirePreclaim(authority.domain, frame, authority.lockKey, classifyDurableProcFrame);
    try {
      const result = await admission.evictUnresponsiveOwnerLocked(authority, observed, {
        alreadyProbed: true,
        finalPingTimeoutMs: 3_000,
        killProcess: (pid, sig) => { signals.push([pid, sig]); process.kill(pid, sig); }
      });
      assert.equal(result.evicted, false);
      assert.equal(result.reason, "healthy", "a late answer before SIGTERM must cancel the eviction");
      assert.deepEqual(signals, [], "no signal may be sent when the owner answered");
      assert.equal(admission.ownerLiveness(doc, frame), "alive");
    } finally {
      await lock.release();
    }
  } finally {
    await owner?.close();
    await killSpawnedPid(victim.pid);
    f.cleanup();
  }
});

test("eviction re-check: a pid that is no longer live at signal time is never signalled", { ...linux, timeout: 30_000 }, async () => {
  const f = mkFixture("h2a-evict-dead-");
  const victim = spawnVictim();
  const generation = randomUUID();
  const signals = [];
  let owner;
  try {
    owner = await startSilentPingOwner();
    const { frame, authority } = await mkAuthority(f);
    const proc = admission.observeProcess(victim.pid);
    const victimRef = { pid: victim.pid, identity: { ...frame, pid: victim.pid, startTime: proc.startTime } };
    const doc = markerDoc({ authority, frame, victim: victimRef, generation, endpoint: owner.endpoint, startedAtMs: Date.now() - 120_000 });
    const observed = publishState(f.markerPath, doc, "marker");
    // The owner exits on its own between probe and eviction: the marker still
    // names it, but /proc no longer does.
    victim.kill("SIGKILL");
    await once(victim, "exit").catch(() => {});

    const lock = await acquirePreclaim(authority.domain, frame, authority.lockKey, classifyDurableProcFrame);
    try {
      const result = await admission.evictUnresponsiveOwnerLocked(authority, observed, {
        alreadyProbed: true,
        killProcess: (pid, sig) => { signals.push([pid, sig]); process.kill(pid, sig); }
      });
      assert.equal(result.evicted, true);
      assert.deepEqual(signals, [], "a dead pid is never signalled");
      assert.equal(result.reason.startsWith("dead"), true, `reason must name the dead owner, got ${result.reason}`);
      assert.equal(existsSync(f.markerPath), false, "the stale marker must be gone");
    } finally {
      await lock.release();
    }
  } finally {
    await owner?.close();
    await killSpawnedPid(victim.pid);
    f.cleanup();
  }
});

test("eviction line logs the measured load and the effective timeout", { ...linux, timeout: 30_000 }, async () => {
  const f = mkFixture("h2a-evict-log-");
  const victim = spawnVictim();
  const generation = randomUUID();
  const lines = [];
  let owner;
  try {
    owner = await startSilentPingOwner();
    const { frame, authority } = await mkAuthority(f);
    const proc = admission.observeProcess(victim.pid);
    const victimRef = { pid: victim.pid, identity: { ...frame, pid: victim.pid, startTime: proc.startTime } };
    const doc = markerDoc({ authority, frame, victim: victimRef, generation, endpoint: owner.endpoint, startedAtMs: Date.now() - 120_000 });
    const observed = publishState(f.markerPath, doc, "marker");

    const lock = await acquirePreclaim(authority.domain, frame, authority.lockKey, classifyDurableProcFrame);
    try {
      const evicted = await admission.evictUnresponsiveOwnerLocked(authority, observed, {
        alreadyProbed: true,
        loadSource: () => ({ oneMinute: 48, cpuCount: 8 }),
        writeStderr: (line) => { lines.push(line); }
      });
      assert.equal(evicted.evicted, true);
    } finally {
      await lock.release();
    }
    const line = lines.find(l => l.startsWith("h2a central: evicted unresponsive owner"));
    assert.ok(line, `expected an eviction line, got ${JSON.stringify(lines)}`);
    assert.match(line, /pid=\d+/);
    assert.match(line, new RegExp(`generation=${generation}`));
    assert.match(line, /load=48/, "the eviction line must carry the measured 1-minute load");
    assert.match(line, /cpu=8/);
    assert.match(line, /loadFactor=6/, "48 / 8 cpus = factor 6");
    assert.match(line, /pingTimeoutMs=\d+/);
    assert.match(line, /pingAttempts=8/);
  } finally {
    await owner?.close();
    await killSpawnedPid(victim.pid);
    f.cleanup();
  }
});

test("resolvePingPolicy reads /proc/loadavg and the CPU count by default", { ...linux, timeout: 15_000 }, async () => {
  const resolved = admission.resolvePingPolicy();
  assert.equal(resolved.pingAttempts, 8);
  assert.equal(resolved.startupGraceMs, 20_000);
  assert.equal(resolved.basePingTimeoutMs, 3_000);
  assert.equal(typeof resolved.load, "number", "the default load source reads the machine load");
  assert.ok(resolved.load >= 0);
  assert.ok(resolved.pingTimeoutMs >= 3_000 && resolved.pingTimeoutMs <= 15_000);
});

test("resolvePingPolicy measures the load against the real CPU count (node:os), not a constant 1", { ...linux, timeout: 15_000 }, async () => {
  // A hard-coded cpuCount of 1 saturates the 15 s ceiling on a benign load and
  // logs cpu=1: the count must come from node:os, the only source that knows it.
  const expected = availableParallelism();
  assert.equal(admission.readCpuCount(), expected, "readCpuCount must report the available parallelism");
  const resolved = admission.resolvePingPolicy();
  assert.equal(resolved.cpuCount, expected, "the default policy must measure the load against the real CPU count");
  const oneMinute = Number(readFileSync("/proc/loadavg", "utf8").trim().split(/\s+/)[0]);
  assert.ok(Number.isFinite(oneMinute));
  assert.equal(resolved.load, oneMinute / expected, "the ratio is loadavg1 / cpuCount");
  assert.equal(resolved.loadFactor, Math.max(1, oneMinute / expected));
  assert.equal(resolved.pingTimeoutMs, Math.min(15_000, Math.round(3_000 * Math.max(1, oneMinute / expected))));
});

test("launchCentral with load-aware defaults evicts an unresponsive owner and spawns its replacement instead of hitting startup_budget_exhausted", { ...linux, timeout: 60_000 }, async () => {
  const f = mkFixture("h2a-launch-load-aware-", { scoped: true });
  const home = join(f.dir, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const victim = spawnVictim();
  const generation = randomUUID();
  let owner;
  let spawnedPid;
  try {
    owner = await startSilentPingOwner();
    const binEntry = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
    const installation = installationForEntry(binEntry);
    const physicalPrefix = installation?.canonicalPrefix ?? physicalPrefixForEntry(binEntry) ?? fileURLToPath(new URL("..", import.meta.url));
    const { frame, authority } = await mkAuthority(f, physicalPrefix);
    const proc = admission.observeProcess(victim.pid);
    assert.ok(Number.isSafeInteger(proc.startTime));
    const victimRef = { pid: victim.pid, identity: { ...frame, pid: victim.pid, startTime: proc.startTime } };
    const doc = markerDoc({ authority, frame, victim: victimRef, generation, endpoint: owner.endpoint, startedAtMs: Date.now() - 120_000 });
    publishState(f.markerPath, doc, "marker");

    const runtimeBase = join(f.dir, "runtime");
    const env = {
      ...centralDaemonEnvironment(process.env),
      HOME: home,
      TMPDIR: f.dir,
      XDG_RUNTIME_DIR: runtimeBase,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_STATE_HOME: join(home, ".local/state"),
      XDG_DATA_HOME: join(home, ".local/share"),
      XDG_CACHE_HOME: join(home, ".cache"),
      H2A_ROOT: f.root,
      H2A_MCP_CENTRAL: "1",
      H2A_MCP_CENTRAL_SYSTEMD_SCOPE: "0",
      H2A_MCP_CENTRAL_QUIET_SCOPE_FALLBACK: "1"
    };

    // No pingTimeoutMs / pingAttempts / startupBudgetMs overrides: default
    // load-aware probe (8 x 3 s plus backoff) exceeds the 10 s
    // reservation wait budget and must NOT abort the post-eviction spawn.
    const launched = await launchCentral({
      directory: f.stateDir,
      root: f.root,
      installation,
      physicalPrefix,
      fallbackEntry: binEntry,
      environment: env,
      probeOptions: { loadSource: () => ({ oneMinute: 0, cpuCount: 4 }) },
      onSpawn: (child) => { spawnedPid = child.pid; }
    });
    spawnedPid ??= launched.spawnedPid ?? launched.marker?.pid;
    assert.equal(launched.reused, false, "must launch a replacement central after eviction");
    assert.notEqual(launched.marker.generation, generation, "replacement must publish a new generation");
    assert.notEqual(launched.marker.pid, victim.pid, "replacement must be a new process");
    assert.equal(admission.ownerLiveness(doc, frame), "dead", "evicted victim must be dead");
  } finally {
    await owner?.close();
    await killSpawnedPid(victim.pid);
    await killSpawnedPid(spawnedPid);
    f.cleanup();
  }
});

test("dead-PID fast-path (#677): probeOwnerHealth and evictUnresponsiveOwnerLocked skip ping under high load", { ...linux, timeout: 15_000 }, async () => {
  const f = mkFixture("h2a-evict-dead-fast-"), victim = spawnVictim(), signals = [];
  let pingCalls = 0, owner;
  try {
    owner = await startSilentPingOwner();
    const { frame, authority } = await mkAuthority(f);
    const proc = admission.observeProcess(victim.pid);
    const victimRef = { pid: victim.pid, identity: { ...frame, pid: victim.pid, startTime: proc.startTime } };
    const doc = markerDoc({ authority, frame, victim: victimRef, generation: randomUUID(), endpoint: owner.endpoint, startedAtMs: Date.now() - 120_000 });
    const observed = publishState(f.markerPath, doc, "marker");
    await killSpawnedPid(victim.pid);
    const ping = async () => { pingCalls += 1; return { kind: "ambiguous" }; };
    const probe = await admission.probeOwnerHealth(f.markerPath, observed, authority, { loadSource: () => ({ oneMinute: 128, cpuCount: 4 }), ping });
    assert.equal(probe.status, "dead");
    assert.equal(pingCalls, 0, "probeOwnerHealth must not ping a dead PID");
    const lock = await acquirePreclaim(authority.domain, frame, authority.lockKey, classifyDurableProcFrame);
    try {
      const res = await admission.evictUnresponsiveOwnerLocked(authority, observed, {
        probePolicy: probe.effective, ping, killProcess: (pid, sig) => signals.push([pid, sig])
      });
      assert.equal(res.evicted, true);
      assert.equal(res.reason, "dead_before_signal");
      assert.equal(pingCalls, 0, "evictUnresponsiveOwnerLocked must check ownerLiveness before finalPing");
      assert.deepEqual(signals, [], "a dead PID is never signalled");
    } finally { await lock.release(); }
  } finally { await owner?.close(); await killSpawnedPid(victim.pid); f.cleanup(); }
});

test("evictUnresponsiveOwnerLocked bounds default finalPing, logs probePolicy load, and throws on pre-signal liveness_unknown", { ...linux, timeout: 15_000 }, async () => {
  const f = mkFixture("h2a-evict-final-bounds-"), victim = spawnVictim(), seenTimeouts = [], lines = [], signals = [];
  let owner;
  try {
    owner = await startSilentPingOwner();
    const { frame, authority } = await mkAuthority(f);
    const proc = admission.observeProcess(victim.pid);
    const victimRef = { pid: victim.pid, identity: { ...frame, pid: victim.pid, startTime: proc.startTime } };
    const doc = markerDoc({ authority, frame, victim: victimRef, generation: randomUUID(), endpoint: owner.endpoint, startedAtMs: Date.now() - 120_000 });
    const observed = publishState(f.markerPath, doc, "marker");
    const highPolicy = admission.resolvePingPolicy({ loadSource: () => ({ oneMinute: 64, cpuCount: 4 }) });
    let observeCalls = 0;
    const flakyAuthority = { ...authority, observe: () => (++observeCalls === 1 ? { startTime: proc.startTime } : {}) };
    const lock = await acquirePreclaim(authority.domain, frame, authority.lockKey, classifyDurableProcFrame);
    try {
      await assert.rejects(() => admission.evictUnresponsiveOwnerLocked(flakyAuthority, observed, {
        probePolicy: highPolicy,
        ping: async (_ep, ms) => { seenTimeouts.push(ms); return { kind: "ambiguous" }; },
        killProcess: (pid, sig) => signals.push([pid, sig]),
        writeStderr: l => lines.push(l)
      }), /owner_liveness_unknown/);
      assert.deepEqual(signals, []);
      assert.equal(existsSync(f.markerPath), true);
      assert.ok(seenTimeouts.length === 1 && seenTimeouts[0] <= 1_500, `bounded finalPing expected <= 1500 ms, got ${seenTimeouts}`);
      const res = await admission.evictUnresponsiveOwnerLocked(authority, observed, {
        probePolicy: highPolicy, ping: async () => ({ kind: "ambiguous" }), writeStderr: l => lines.push(l)
      });
      assert.equal(res.evicted, true);
      assert.match(lines.find(l => l.startsWith("h2a central: evicted unresponsive owner")), /load=64 cpu=4 loadFactor=16 pingTimeoutMs=15000/);
    } finally { await lock.release(); }
  } finally { await owner?.close(); await killSpawnedPid(victim.pid); f.cleanup(); }
});

test("supervised runCentralMcpServe forwards io.evictionOptions when evicting an unresponsive predecessor", { ...linux, timeout: 30_000 }, async () => {
  const f = mkFixture("h2a-evict-sup-opts-", { scoped: true });
  const victim = spawnVictim();
  const evictionLines = [];
  const ac = new AbortController();
  let owner;
  try {
    owner = await startSilentPingOwner();
    const { frame, authority } = await mkAuthority(f);
    const proc = admission.observeProcess(victim.pid);
    const victimRef = { pid: victim.pid, identity: { ...frame, pid: victim.pid, startTime: proc.startTime } };
    const doc = markerDoc({ authority, frame, victim: victimRef, generation: randomUUID(), endpoint: owner.endpoint, startedAtMs: Date.now() - 120_000 });
    publishState(f.markerPath, doc, "marker");
    const runtimeBase = join(f.dir, "runtime");
    const env = { ...centralDaemonEnvironment(process.env), HOME: f.dir, TMPDIR: f.dir, XDG_RUNTIME_DIR: runtimeBase, H2A_ROOT: f.root, H2A_MCP_CENTRAL: "1" };
    const exitCode = await runCentralMcpServe(
      { supervised: "true", root: f.root, "runtime-base": runtimeBase },
      {
        stderr: { write() { return true; } },
        env,
        signal: ac.signal,
        physicalPrefix: f.dir,
        probeOptions: { pingTimeoutMs: 50, pingAttempts: 1, pingBackoffMs: 0, startupGraceMs: 100 },
        evictionOptions: { finalPingTimeoutMs: 50, writeStderr: (line) => evictionLines.push(line) },
        onStateChange: (state) => { if (state === "SERVING") ac.abort(); }
      }
    );
    assert.equal(exitCode, 0);
    assert.ok(
      evictionLines.some(l => l.includes(`evicted unresponsive owner pid=${victim.pid}`)),
      `supervised mode must forward evictionOptions to evictUnresponsiveOwnerLocked, got ${JSON.stringify(evictionLines)}`
    );
  } finally {
    ac.abort();
    await owner?.close();
    await killSpawnedPid(victim.pid);
    f.cleanup();
  }
});

test("programmatic probe and eviction overrides are bounded by hard upper ceilings", { ...linux, timeout: 15_000 }, async () => {
  const huge = admission.resolvePingPolicy({
    loadSource: () => ({ oneMinute: 0, cpuCount: 4 }),
    pingTimeoutMs: 999_999,
    pingAttempts: 999,
    pingBackoffMs: 999_999,
    startupGraceMs: 999_999
  });
  assert.equal(huge.pingTimeoutMs, 30_000, "explicit pingTimeoutMs must be clamped at 30 s");
  assert.equal(huge.pingAttempts, 10, "explicit pingAttempts must be clamped at 10");
  assert.equal(huge.pingBackoffMs, 5_000, "explicit pingBackoffMs must be clamped at 5 s");
  assert.equal(huge.startupGraceMs, 120_000, "explicit startupGraceMs must be clamped at 120 s");
  assert.equal(huge.scaled, false);

  const f = mkFixture("h2a-evict-bound-final-"), victim = spawnVictim(), seenTimeouts = [];
  let owner;
  try {
    owner = await startSilentPingOwner();
    const { frame, authority } = await mkAuthority(f);
    const proc = admission.observeProcess(victim.pid);
    const victimRef = { pid: victim.pid, identity: { ...frame, pid: victim.pid, startTime: proc.startTime } };
    const doc = markerDoc({ authority, frame, victim: victimRef, generation: randomUUID(), endpoint: owner.endpoint, startedAtMs: Date.now() - 120_000 });
    const observed = publishState(f.markerPath, doc, "marker");
    const lock = await acquirePreclaim(authority.domain, frame, authority.lockKey, classifyDurableProcFrame);
    try {
      await admission.evictUnresponsiveOwnerLocked(authority, observed, {
        finalPingTimeoutMs: 999_999,
        ping: async (_ep, ms) => { seenTimeouts.push(ms); return { kind: "generation", generation: doc.generation }; }
      });
    } finally { await lock.release(); }
    assert.deepEqual(seenTimeouts, [15_000], "explicit finalPingTimeoutMs must be clamped at 15 s");
  } finally { await owner?.close(); await killSpawnedPid(victim.pid); f.cleanup(); }
});
