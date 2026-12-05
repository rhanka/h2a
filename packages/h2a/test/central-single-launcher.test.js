import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startCentralMcpServer } from "../dist/runtime/mcp-central.js";
import { ensureCentralForRoot } from "../dist/runtime/mcp-central-start.js";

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
