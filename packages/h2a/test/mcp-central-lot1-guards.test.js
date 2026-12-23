/**
 * Lot 1 focused tests (noncl-lot1):
 * 1. Real spawned `registry-bridge serve` per newly admitted host (muse, vibe, agy)
 *    from a bootstrap-installed fixture config + provisioned lock, asserting the
 *    installed args carry --auto-open (and --wake auto for muse/vibe) and that
 *    the bridge reaches central identity_ready.
 * 2. L1-B3: museProviderStart(env, anchorPid) anchored on a real proc-tree shim
 *    pid produces a verified museAddresses().sendTo result, and fails closed
 *    when anchored on the wrong pid (e.g. central daemon process.pid).
 * 3. L2-A: /_h2a-central/stop and /_h2a-central/admin/:operation refuse
 *    non-control attachments with 403, and /_h2a-central/status redacts
 *    sessionId for non-control callers while preserving it for control.
 * 4. Node gate mirrors (REC-02/REC-11) for h2a-runtime edits:
 *    - agyCageStateMaskTargets includes <runtimeDir>/h2a-mcp-central (L2-A).
 *    - buildLocalWrapperCommand wraps muse/vibe/agy/codex with native presence args (1C).
 *
 * Fixtures are fictitious; scratch roots live under the worktree tmp/.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { installBridgeEntry } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/host-bootstrap";
import { authenticatedHttpRequest } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authenticated-http";
import { reclaimOrMint } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/bindings";
import { museAddresses, museProviderStart } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/muse-addresses";
import { resolveLocalWorkspace } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import { readKernelBootId, readProcFrame, writePresence } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import { startCentralMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";
import { bridgeCentralMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-client";
import { captureCentralAttachment } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-context";
import { agyCageStateMaskTargets } from "../../h2a-runtime/dist/agy-cage-mounts.js";
import { buildLocalWrapperCommand, NATIVE_LOCAL_WRAPPER } from "../../h2a-runtime/dist/tmux.js";
import { qualificationRoot, qualifiedEnvironment } from "./helpers/qual-env.js";
import { proofDeps } from "./helpers/identity-proof-fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const BIN = join(HERE, "..", "dist", "bin.js");

const readJson = (rel) => JSON.parse(readFileSync(join(REPO_ROOT, rel), "utf8"));
const H2A_ENTRY = readJson("packages/h2a/registry/entries.v1.json").entries[0];
const TRACK_ENTRY = readJson("packages/track/registry/entries.v1.json").entries[0];

const UUID = {
  muse: "33333333-3333-4333-8333-333333333333",
  vibe: "44444444-4444-4444-8444-444444444444",
  agy: "22222222-2222-4222-8222-222222222222"
};

function makeFixture(t, prefix, { autoCleanup = true } = {}) {
  mkdirSync(qualificationRoot, { recursive: true });
  const dir = mkdtempSync(join(qualificationRoot, prefix));
  const qualEnv = qualifiedEnvironment(dir);
  const root = join(dir, "state");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true, mode: 0o700 });
  const runtimeBase = qualEnv.XDG_RUNTIME_DIR;
  const env = { ...qualEnv, H2A_ROOT: root, H2A_MCP_CENTRAL: "1", LANG: "C.UTF-8" };
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  if (autoCleanup) t.after(cleanup);
  return { dir, root: realpathSync(root), repo: realpathSync(repo), runtimeBase, env, cleanup };
}

function bindingEnv(host, id = UUID[host]) {
  return {
    H2A_NATIVE_PRESENCE_NAME: `${host}-fixture`,
    H2A_NATIVE_PRESENCE_BINDING: `${host}:${id}`,
    H2A_NATIVE_PTY_SESSION: `h2a-${host}-fixture`
  };
}

function rpcChannel(input, output) {
  const pending = new Map();
  let nextId = 0;
  const reader = createInterface({ input: output });
  reader.on("line", (line) => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    const handler = pending.get(frame.id);
    if (handler) { pending.delete(frame.id); handler(frame); }
  });
  return {
    call(method, params, timeout = 20_000) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC ${method} timed out`)); }, timeout);
        pending.set(id, (frame) => { clearTimeout(timer); resolve(frame); });
        input.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
      });
    },
    close() { reader.close(); }
  };
}

async function waitIdentityReady(channel) {
  const end = Date.now() + 25_000;
  while (Date.now() < end) {
    const response = await channel.call("tools/call", { name: "h2a_identity_status", arguments: {} });
    if (!response.error) {
      const status = JSON.parse(response.result.content[0].text);
      if (status.state === "identity_ready") return status;
      if (status.state === "identity_failed") throw new Error(JSON.stringify(status));
    }
    await delay(100);
  }
  throw new Error("identity never became ready");
}

function readInstalledArgs(host, configPath) {
  const raw = readFileSync(configPath, "utf8");
  if (host === "vibe") {
    const match = raw.match(/args\s*=\s*(\[[^\n]+\])/);
    assert.ok(match, `expected args array in vibe TOML:\n${raw}`);
    return JSON.parse(match[1]);
  }
  const parsed = JSON.parse(raw);
  return parsed.mcpServers.h2a.args;
}

test("bootstrap-installed registry-bridge serve spawns and attaches to central for muse, vibe, and agy", { timeout: 60_000 }, async (t) => {
  const f = makeFixture(t, "lot1-bridge-", { autoCleanup: false });
  const central = await startCentralMcpServer({
    root: f.root,
    runtimeBase: f.runtimeBase,
    physicalPrefix: f.dir,
    env: f.env,
    clock: { now: Date.now, setInterval: () => 1, clearInterval() {} }
  });
  assert.equal(central.kind, "started");
  t.after(async () => {
    try { await central.stop(); } finally { f.cleanup(); }
  });

  for (const host of ["muse", "vibe", "agy"]) {
    const configPath = join(f.dir, host === "vibe" ? "config.toml" : `${host}-settings.json`);
    const lockPath = join(f.dir, `${host}.h2a-lock.json`);
    if (host === "vibe") writeFileSync(configPath, "");
    else writeFileSync(configPath, JSON.stringify({ mcpServers: {} }));

    const installed = installBridgeEntry({
      host,
      configPath,
      profile: "default",
      lockPath,
      h2aEntry: structuredClone(H2A_ENTRY),
      trackEntry: structuredClone(TRACK_ENTRY)
    });
    assert.equal(installed.action, "installed", `${host} install failed`);
    assert.equal(installed.lockAction, "provisioned", `${host} lock should be provisioned`);

    const args = readInstalledArgs(host, configPath);
    assert.ok(args.includes("--auto-open"), `${host} installed args must carry --auto-open: ${JSON.stringify(args)}`);
    if (host === "muse" || host === "vibe") {
      assert.ok(args.includes("--wake") && args.includes("auto"), `${host} installed args must carry --wake auto: ${JSON.stringify(args)}`);
    } else {
      assert.ok(!args.includes("--wake"), `agy Lot 1 fixture args omit --wake: ${JSON.stringify(args)}`);
    }

    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: f.repo,
      env: { ...f.env, ...bindingEnv(host) },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const channel = rpcChannel(child.stdin, child.stdout);
    try {
      const init = await channel.call("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: host, version: "0.0.1-fixture" }
      });
      assert.ok(!init.error, `${host} initialize failed: ${JSON.stringify(init)} stderr=${stderr}`);
      const status = await waitIdentityReady(channel);
      assert.equal(status.state, "identity_ready", `${host} should reach identity_ready`);
    } finally {
      channel.close();
      child.stdin.end();
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    }
  }
});

test("L1-B3: museProviderStart anchored on shim pid yields verified museAddresses().sendTo and fails closed on wrong pid", { timeout: 30_000 }, async (t) => {
  const f = makeFixture(t, "lot1-muse-addr-");
  const binding = `muse:${UUID.muse}`;
  const terminal = "h2a-muse-fixture";
  const name = "muse-fixture";

  // Spawn true chain: wrapper (cli.ppid, stays alive via wait) -> cli (cliPid) -> shim (agentPid).
  const rootProc = spawn("/bin/bash", [
    "-lc",
    'h2a_run_native_agent() { :; }; /bin/bash -c \'echo "cli=$$"; /bin/bash -c "echo shim=\\$\\$; sleep 30" & wait\' & wait',
    "bash",
    "muse",
    name,
    binding
  ], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(async () => {
    rootProc.kill("SIGKILL");
    await new Promise((resolve) => rootProc.once("exit", resolve));
  });

  let stdout = "";
  let cliPid = 0;
  let shimPid = 0;
  const end = Date.now() + 5_000;
  rootProc.stdout.on("data", (chunk) => {
    stdout += String(chunk);
    const cliMatch = stdout.match(/cli=(\d+)/);
    const shimMatch = stdout.match(/shim=(\d+)/);
    if (cliMatch) cliPid = Number(cliMatch[1]);
    if (shimMatch) shimPid = Number(shimMatch[1]);
  });
  while ((!cliPid || !shimPid) && Date.now() < end) await delay(25);
  assert.ok(cliPid > 1 && shimPid > 1, `expected cli and shim pids, got stdout=${stdout}`);
  t.after(() => {
    try { process.kill(shimPid, "SIGKILL"); } catch { /* already gone */ }
    try { process.kill(cliPid, "SIGKILL"); } catch { /* already gone */ }
  });

  const env = {
    H2A_NATIVE_PRESENCE_PID: String(cliPid),
    H2A_NATIVE_PRESENCE_NAME: name,
    H2A_NATIVE_PRESENCE_BINDING: binding,
    H2A_NATIVE_PTY_SESSION: terminal
  };
  // Wrong anchor (central daemon pid) fails closed.
  assert.equal(museProviderStart(env, process.pid), undefined);
  // Real shim pid succeeds and matches shim's proc startTime.
  const start = museProviderStart(env, shimPid);
  const shimFrame = readProcFrame(shimPid, true);
  assert.ok(start !== undefined, "expected museProviderStart to verify real shim descendant");
  assert.equal(start, shimFrame.startTime);

  const workspace = resolveLocalWorkspace(f.repo);
  const instance = `muse:${name}`;
  reclaimOrMint(
    f.root,
    { host: "muse", providerSessionId: `native-launch:${UUID.muse}`, workspaceId: workspace.id },
    proofDeps(f.root, {
      verifyProof: () => false,
      mint: () => ({ instance, agentUuid: UUID.muse }),
      now: () => Date.now()
    })
  );
  const nowIso = new Date().toISOString();
  writePresence(f.root, {
    sessionId: "sess-muse-fixture",
    instance,
    host: "muse",
    workspace: { id: workspace.id, host: "local", label: "repo", path: f.repo },
    name,
    pid: shimPid,
    startTime: start,
    bootId: readKernelBootId(),
    state: "live",
    startedAt: nowIso,
    heartbeatAt: nowIso,
    interests: { scopes: ["scope:default"], negotiations: [] },
    subscribedTopics: [],
    launchContext: {
      cwd: f.repo,
      command: "h2a mcp-serve --host muse",
      nativePty: { session: terminal, cliPid },
      museProviderStart: start
    }
  });

  const verified = museAddresses(f.root, terminal);
  assert.equal(verified.status, "verified", JSON.stringify(verified));
  assert.equal(verified.sendTo, instance);
});

test("L2-A: /stop and /admin require control attachment and /status redacts sessionId for non-control callers", { timeout: 30_000 }, async (t) => {
  const f = makeFixture(t, "lot1-l2a-", { autoCleanup: false });
  const central = await startCentralMcpServer({
    root: f.root,
    runtimeBase: f.runtimeBase,
    physicalPrefix: f.dir,
    env: f.env,
    clock: { now: Date.now, setInterval: () => 1, clearInterval() {} }
  });
  assert.equal(central.kind, "started");

  const marker = JSON.parse(readFileSync(central.markerPath, "utf8"));
  const input = new PassThrough();
  const output = new PassThrough();
  const controller = new AbortController();
  const channel = rpcChannel(input, output);
  const running = bridgeCentralMcpStdio({
    endpoint: central.endpoint,
    runtimeBase: f.runtimeBase,
    stdin: input,
    stdout: output,
    signal: controller.signal,
    workspaceRoot: f.repo,
    attachment: captureCentralAttachment(f.root, f.repo, { host: "claude", "auto-open": "true" }, {
      ...f.env,
      CLAUDE_CODE_SESSION_ID: "fixture-secret-session-id"
    })
  });
  t.after(async () => {
    controller.abort();
    channel.close();
    input.end();
    await running;
    output.end();
    try { await central.stop(); } finally { f.cleanup(); }
  });

  const init = await channel.call("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "claude-code", version: "0.0.1-fixture" }
  });
  assert.ok(!init.error, JSON.stringify(init));
  await waitIdentityReady(channel);

  const req = (path, opts) =>
    authenticatedHttpRequest(central.markerPath, marker, new URL(path, central.endpoint), opts);

  // Non-control /stop -> 403 stop_control_required
  const stopRes = await req("/_h2a-central/stop", { method: "POST", attachmentId: "non-control-client" });
  assert.equal(stopRes.status, 403);
  assert.equal((await stopRes.json()).error, "stop_control_required");

  // Non-control /admin/:operation -> 403 admin_control_required
  const adminRes = await req("/_h2a-central/admin/describe", { method: "POST", body: "{}", attachmentId: "non-control-client" });
  assert.equal(adminRes.status, 403);
  assert.equal((await adminRes.json()).error, "admin_control_required");

  // Non-control /status redacts sessionId; control /status retains it.
  const peerStatus = await (await req("/_h2a-central/status", { method: "GET", attachmentId: "non-control-client" })).json();
  assert.ok(peerStatus.transports.length >= 1, "expected at least one attached transport");
  for (const row of peerStatus.transports) {
    assert.equal(row.sessionId, undefined, `non-control /status leaked sessionId: ${JSON.stringify(row)}`);
  }

  const controlStatus = await (await req("/_h2a-central/status", { method: "GET", attachmentId: "control" })).json();
  assert.ok(
    controlStatus.transports.some((row) => row.sessionId === "fixture-secret-session-id"),
    `control /status must retain sessionId: ${JSON.stringify(controlStatus.transports)}`
  );
});

test("Node gate mirror: h2a-runtime cage mask includes h2a-mcp-central and wrapper exports native presence args", () => {
  const masks = agyCageStateMaskTargets("/home/fixture", { XDG_RUNTIME_DIR: "/run/user/4242" }, 4242);
  assert.ok(masks.includes("/run/user/4242/h2a-nt"), JSON.stringify(masks));
  assert.ok(masks.includes("/run/user/4242/h2a-mcp-central"), JSON.stringify(masks));

  for (const profile of ["codex", "muse", "agy", "vibe"]) {
    const argv = buildLocalWrapperCommand({
      profile,
      command: profile,
      args: ["--flag"],
      name: `${profile}-lane`,
      relaunch: ""
    });
    assert.equal(argv[0], "/bin/bash");
    assert.equal(argv[1], "-lc");
    assert.equal(argv[2], NATIVE_LOCAL_WRAPPER);
    assert.equal(argv[4], profile);
    assert.equal(argv[5], `${profile}-lane`);
    assert.match(argv[6], new RegExp(`^${profile}:`));
  }
});
