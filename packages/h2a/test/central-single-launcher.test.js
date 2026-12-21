import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { currentIdentity, prepareAuthority } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { acquirePreclaim } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authority";
import { launchCentral } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/launch";
import { physicalPrefixForEntry } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/selection";
import { publishState, replaceState } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state";
import { markerDirectory } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-discovery";
import { startCentralMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";
import { ensureCentralForRoot } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-start";

const entryPath = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const physicalPrefix = physicalPrefixForEntry(entryPath) ?? fileURLToPath(new URL("..", import.meta.url));

const linux = process.platform === "linux" ? {} : { skip: "Linux single-launcher authority profile" };

function mkLab(t) {
  const dir = fs.mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "h2a-single-launcher-"));
  const root = join(dir, "store"), runtimeBase = join(dir, "run"), home = join(dir, "home");
  for (const p of [root, runtimeBase, home]) fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: runtimeBase, H2A_MCP_CENTRAL_SYSTEMD_SCOPE: "0" };
  const pids = new Set();
  t.after(async () => {
    for (const pid of pids) {
      try { process.kill(pid, "SIGTERM"); } catch { /* exited */ }
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && [...pids].some((p) => { try { process.kill(p, 0); return true; } catch { return false; } })) {
      await new Promise((r) => setTimeout(r, 25));
    }
    for (const pid of pids) {
      try { process.kill(pid, "SIGKILL"); } catch { /* exited */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, root, runtimeBase, env, pids };
}

test("R3: live marker plus 10 concurrent bridges performs 0 launches", { ...linux, timeout: 60_000 }, async (t) => {
  const lab = mkLab(t);
  const central = await startCentralMcpServer({ root: lab.root, runtimeBase: lab.runtimeBase, env: lab.env, idleTimeoutMs: 60_000 });
  try {
    assert.equal(central.kind, "started");
    const expected = JSON.parse(fs.readFileSync(central.markerPath, "utf8"));
    let spawns = 0;
    const markers = await Promise.all(Array.from({ length: 10 }, () =>
      ensureCentralForRoot(lab.root, {
        runtimeBase: lab.runtimeBase, env: lab.env,
        onSpawn: (c) => { spawns++; if (c.pid) lab.pids.add(c.pid); }
      })
    ));
    assert.equal(spawns, 0, "live central marker must cause 0 launches across 10 bridges");
    for (const m of markers) {
      assert.equal(m.generation, expected.generation);
      assert.equal(m.pid, expected.pid);
    }
  } finally { await central.stop(); }
});

test("R3: dead owner marker plus 10 concurrent bridges performs exactly 1 launch", { ...linux, timeout: 90_000 }, async (t) => {
  const lab = mkLab(t);
  const first = await startCentralMcpServer({ root: lab.root, runtimeBase: lab.runtimeBase, env: lab.env, idleTimeoutMs: 60_000 });
  assert.equal(first.kind, "started");
  const savedMarker = fs.readFileSync(first.markerPath, "utf8");
  const deadMarker = JSON.parse(savedMarker);
  await first.stop();
  // Write a stale marker pointing to a dead PID to simulate an ungracefully crashed owner.
  const stale = { ...deadMarker, pid: 99999999, processIdentity: { ...deadMarker.processIdentity, pid: 99999999 } };
  fs.writeFileSync(first.markerPath, `${JSON.stringify(stale)}\n`, { mode: 0o600 });

  let spawns = 0;
  let spawnedPid;
  const markers = await Promise.all(Array.from({ length: 10 }, () =>
    ensureCentralForRoot(lab.root, {
      runtimeBase: lab.runtimeBase, env: lab.env,
      onSpawn: (c) => { spawns++; spawnedPid = c.pid; if (c.pid) lab.pids.add(c.pid); }
    })
  ));
  assert.equal(spawns, 1, "dead owner plus 10 bridges must trigger exactly 1 launch");
  assert.ok(spawnedPid && spawnedPid !== deadMarker.pid);
  const gens = new Set(markers.map((m) => m.generation));
  assert.equal(gens.size, 1, "all 10 bridges must converge on the single launched central");
  assert.notEqual(markers[0].generation, deadMarker.generation);
  assert.equal(markers[0].pid, spawnedPid);
});

test("R3: exhausted startup budget performs 0 spawns and throws typed error", { ...linux, timeout: 30_000 }, async (t) => {
  const lab = mkLab(t);
  const directory = markerDirectory({ runtimeBase: lab.runtimeBase, env: lab.env });
  const identity = currentIdentity();
  const authority = await prepareAuthority({ directory, root: lab.root, physicalPrefix, frame: identity });
  const slotPath = join(authority.stateDirectory, "startup-reservation.json");
  publishState(slotPath, {
    schemaVersion: 1, revision: 1, starterIdentity: identity, candidateIdentity: null,
    entrypoint: entryPath, createdAt: Date.now(), state: "RESERVED"
  }, "startupReservation");
  let spawns = 0;
  await assert.rejects(
    launchCentral({
      directory, root: lab.root, physicalPrefix, fallbackEntry: entryPath, environment: lab.env,
      startupBudgetMs: 60, onSpawn: (c) => { spawns++; if (c.pid) lab.pids.add(c.pid); }
    }),
    /startup_reserved/
  );
  assert.equal(spawns, 0, "exhausted budget under live RESERVED must spawn 0 candidates");

  const emptyLab = mkLab(t);
  const emptyDir = markerDirectory({ runtimeBase: emptyLab.runtimeBase, env: emptyLab.env });
  await assert.rejects(
    launchCentral({
      directory: emptyDir, root: emptyLab.root, physicalPrefix, fallbackEntry: entryPath, environment: emptyLab.env,
      startupBudgetMs: 0, onSpawn: (c) => { spawns++; if (c.pid) emptyLab.pids.add(c.pid); }
    }),
    /startup_budget_exhausted/
  );
  assert.equal(spawns, 0, "already-exhausted startup budget must spawn 0 candidates");
});

test("R3: short RESERVED held by live holder makes contender wait and attach with 0 extra spawns", { ...linux, timeout: 60_000 }, async (t) => {
  const lab = mkLab(t);
  const directory = markerDirectory({ runtimeBase: lab.runtimeBase, env: lab.env });
  const identity = currentIdentity();
  const authority = await prepareAuthority({ directory, root: lab.root, physicalPrefix, frame: identity });
  const slotPath = join(authority.stateDirectory, "startup-reservation.json");
  const reserved = publishState(slotPath, {
    schemaVersion: 1, revision: 1, starterIdentity: identity, candidateIdentity: null,
    entrypoint: entryPath, createdAt: Date.now(), state: "RESERVED"
  }, "startupReservation");

  let spawns = 0, preclaimHits = 0;
  const contender = launchCentral({
    directory, root: lab.root, physicalPrefix, fallbackEntry: entryPath, environment: lab.env,
    startupBudgetMs: 20_000,
    acquirePreclaim: async (...args) => {
      if (preclaimHits++ === 0) throw new Error("startup_reserved");
      return acquirePreclaim(...args);
    },
    onSpawn: (c) => { spawns++; if (c.pid) lab.pids.add(c.pid); }
  });
  await new Promise((r) => setTimeout(r, 60));
  replaceState(slotPath, {
    ...reserved.value, revision: 2, candidateIdentity: identity, state: "STARTING"
  }, "startupReservation", reserved);
  const central = await startCentralMcpServer({ root: lab.root, runtimeBase: lab.runtimeBase, env: lab.env, idleTimeoutMs: 60_000 });
  try {
    assert.equal(central.kind, "started");
    const expected = JSON.parse(fs.readFileSync(central.markerPath, "utf8"));
    const attached = await contender;
    assert.equal(spawns, 0, "contender must wait and attach with 0 extra spawns");
    assert.equal(attached.reused, true);
    assert.equal(attached.marker.generation, expected.generation);
    assert.equal(attached.marker.pid, expected.pid);
    assert.ok(preclaimHits >= 2, "startup_reserved from acquirePreclaim must retry in the bounded loop");
  } finally { await central.stop(); }
});
