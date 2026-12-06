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

import { bridgeCentralMcpStdio } from "../dist/runtime/mcp-central-client.js";
import { captureCentralAttachment } from "../dist/runtime/mcp-central-context.js";
import { centralOperator } from "../dist/runtime/mcp-central-operator.js";
import { ensureCentralForRoot } from "../dist/runtime/mcp-central-start.js";
import { observeProcess } from "../dist/runtime/handover/admission.js";
import { publishState } from "../dist/runtime/handover/state.js";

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
    attach(session) {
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
        ensure: async () => { ensures++; await launch(); } });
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
    assert.equal(f.ensures(), 0, "the pause is checked before the launcher is asked");
    assert.deepEqual(f.launches, [first.pid]);
  } finally { await f.close(); }
});
