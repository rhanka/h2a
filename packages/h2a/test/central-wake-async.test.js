import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { buildDriveDriver, nativePtyBackchannelDriver } from "../dist/cli.js";
import {
  createInboxWakeHandler,
  createLocalStore,
  localTmuxDriver,
  nativeBackchannelDriver,
  runCli,
  sendLocalMessage,
} from "../dist/index.js";
import { createAsyncRelauncherRuntime } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/drumbeat/relaunchers";
import { runMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/stdio";
import { qualificationRoot, qualifiedEnvironment } from "./helpers/qual-env.js";

// Every slow child and every kill delay here lasts at least 300 ms, so a synchronous wait freezes the loop
// longer than this limit, while a slow machine alone stays under it. If a run still
// exceeds it, find the cause: do not raise the limit.
const MAX_LOOP_LAG_MS = 200;

function makeFixture(t) {
  fs.mkdirSync(qualificationRoot, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(join(qualificationRoot, "wake-async-"));
  const root = join(dir, "h2a-root");
  const binDir = join(dir, "bin");
  const ws = join(dir, "workspace");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(ws, { recursive: true, mode: 0o700 });
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, root, binDir, ws };
}

function writeExecutable(path, content) {
  fs.writeFileSync(path, content, { mode: 0o700 });
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "ESRCH") return false;
    return true;
  }
}

async function waitForPidDead(pid, budgetMs = 2_000) {
  const deadline = performance.now() + budgetMs;
  while (performance.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await delay(20);
  }
  return !isProcessAlive(pid);
}

async function measureLoopLagDuring(fn) {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  let lastTick = performance.now();
  let maxIntervalGapMs = 0;
  let tickCount = 0;
  const probe = setInterval(() => {
    tickCount += 1;
    const now = performance.now();
    const gap = now - lastTick;
    if (gap > maxIntervalGapMs) maxIntervalGapMs = gap;
    lastTick = now;
  }, 20);
  try {
    await delay(30);
    const started = performance.now();
    const value = await fn();
    const elapsedMs = performance.now() - started;
    await delay(30);
    const maxHistogramMs = histogram.max / 1e6;
    return { value, elapsedMs, maxIntervalGapMs, maxHistogramMs, tickCount };
  } finally {
    clearInterval(probe);
    histogram.disable();
  }
}

function writeMockTmux(path, host = "claude") {
  writeExecutable(
    path,
    `#!/bin/sh
case "$1" in
  capture-pane)
    sleep 1.5
    printf '${host === "codex" ? "›\\n  gpt-5 high" : "❯\\n  claude"} · ~/orchard\\n'
    ;;
  display-message)
    printf 'sess-917\\n'
    ;;
  list-clients)
    ;;
  *)
    ;;
esac
exit 0
`,
  );
}

test("#917 RC-1: localTmuxDriver with async wake runtime stays responsive while tmux sleeps 1.5 s", { timeout: 15_000 }, async (t) => {
  const f = makeFixture(t);
  const env = { ...qualifiedEnvironment(f.dir), PATH: `${f.binDir}:${process.env.PATH ?? ""}` };
  writeMockTmux(join(f.binDir, "tmux"));

  const driver = localTmuxDriver({ runtime: createAsyncRelauncherRuntime(env) });
  const { privateKey } = generateKeyPairSync("ed25519");
  const handler = createInboxWakeHandler({
    instance: "claude:fictitious-wake-1",
    restoredSeen: [],
    readInbox: () => [
      {
        protocol: "sentropic.h2a",
        version: "0.1",
        id: "env-sleep-1",
        type: "event",
        actor: { instance: "codex:peer", role: "AGENTS", scope: "scope:default" },
        body: { kind: "message", text: "ping" },
        createdAt: "2026-12-13T20:00:00.000Z",
      },
    ],
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    driver,
    host: "claude",
    resolveLaunchContext: () => ({ cwd: f.dir, command: "claude", tmux: { session: "sess-917", pane: "%1" } }),
  });

  const { value: delivered, elapsedMs, maxIntervalGapMs, maxHistogramMs, tickCount } = await measureLoopLagDuring(() => handler());
  assert.equal(delivered, true);
  assert.ok(elapsedMs >= 1400, `expected >= 1400 ms command duration, got ${elapsedMs.toFixed(1)} ms`);
  assert.ok(tickCount >= 20, `expected timer ticks while child slept, got ${tickCount}`);
  assert.ok(
    maxIntervalGapMs < MAX_LOOP_LAG_MS && maxHistogramMs < MAX_LOOP_LAG_MS,
    `event loop stalled during 1.5s tmux wake: intervalGap=${maxIntervalGapMs.toFixed(1)}ms, histogramMax=${maxHistogramMs.toFixed(1)}ms`,
  );
});

test("#917 RC-1: nativeBackchannelDriver fallback with async runtime stays responsive while command sleeps 1.5 s", { timeout: 15_000 }, async (t) => {
  const f = makeFixture(t);
  const env = { ...qualifiedEnvironment(f.dir), PATH: `${f.binDir}:${process.env.PATH ?? ""}` };
  writeExecutable(
    join(f.binDir, "codex"),
    `#!${process.execPath}
setTimeout(() => process.exit(0), 1500);
`,
  );

  const driver = nativeBackchannelDriver({ runtime: createAsyncRelauncherRuntime(env) });
  const { value: delivered, elapsedMs, maxIntervalGapMs, maxHistogramMs, tickCount } = await measureLoopLagDuring(() =>
    Promise.resolve(
      driver.drive({
        to: "codex:fictitious-wake-2",
        host: "codex",
        instructionLine: "[h2a] ping",
        launchContext: {
          cwd: f.dir,
          command: "codex",
          resumeCommand: "codex resume thread-917",
        },
      }),
    ),
  );
  assert.equal(delivered, true);
  assert.ok(elapsedMs >= 1400, `expected >= 1400 ms command duration, got ${elapsedMs.toFixed(1)} ms`);
  assert.ok(tickCount >= 20, `expected timer ticks while child slept, got ${tickCount}`);
  assert.ok(
    maxIntervalGapMs < MAX_LOOP_LAG_MS && maxHistogramMs < MAX_LOOP_LAG_MS,
    `event loop stalled during 1.5s native fallback: intervalGap=${maxIntervalGapMs.toFixed(1)}ms, histogramMax=${maxHistogramMs.toFixed(1)}ms`,
  );
});

test("#917 RC-1: nativePtyBackchannelDriver (async) stays responsive while op sleeps 1.5 s", { timeout: 15_000 }, async (t) => {
  const f = makeFixture(t);
  const env = qualifiedEnvironment(f.dir);
  const fakeOp = join(f.binDir, "fake-op.mjs");
  fs.writeFileSync(
    fakeOp,
    `setTimeout(() => { process.stdout.write(JSON.stringify({ outcome: "driven" }) + "\\n"); process.exit(0); }, 1500);\n`,
  );

  const logs = [];
  const driver = nativePtyBackchannelDriver((line) => logs.push(line), env, {
    async: true,
    opPath: fakeOp,
    timeoutMs: 5_000,
  });
  const { value: delivered, elapsedMs, maxIntervalGapMs, maxHistogramMs, tickCount } = await measureLoopLagDuring(() =>
    Promise.resolve(
      driver.drive({
        to: "claude:fictitious-wake-3",
        host: "claude",
        instructionLine: "[h2a] ping",
      }),
    ),
  );
  assert.equal(delivered, true);
  assert.ok(elapsedMs >= 1400);
  assert.ok(tickCount >= 20);
  assert.ok(
    maxIntervalGapMs < MAX_LOOP_LAG_MS && maxHistogramMs < MAX_LOOP_LAG_MS,
    `event loop stalled during 1.5s nativePty wake: intervalGap=${maxIntervalGapMs.toFixed(1)}ms, histogramMax=${maxHistogramMs.toFixed(1)}ms`,
  );
  assert.ok(logs.some((l) => l.includes("(ok)")));
});

test("#917 RC-1: hanging wake command ignoring SIGTERM is killed with SIGKILL at timeout and reported as not delivered", { timeout: 20_000 }, async (t) => {
  const f = makeFixture(t);
  const env = { ...qualifiedEnvironment(f.dir), PATH: `${f.binDir}:${process.env.PATH ?? ""}` };

  // 1. nativePtyBackchannelDriver hanging op (800 ms timeout gives Node ESM startup plenty of headroom under CI load)
  const pidFilePty = join(f.dir, "hang-pty.pid");
  const hangOp = join(f.binDir, "hang-op.mjs");
  fs.writeFileSync(
    hangOp,
    `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(pidFilePty)}, String(process.pid));
setTimeout(() => {}, 60000);
`,
  );
  const ptyLogs = [];
  const ptyDriver = nativePtyBackchannelDriver((line) => ptyLogs.push(line), env, {
    async: true,
    opPath: hangOp,
    timeoutMs: 800,
    killGraceMs: 300,
  });
  const ptyRes = await measureLoopLagDuring(() =>
    Promise.resolve(
      ptyDriver.drive({
        to: "claude:fictitious-hang-1",
        host: "claude",
        instructionLine: "[h2a] hang-test",
      }),
    ),
  );
  assert.equal(ptyRes.value, false, "hanging nativePty wake must report false (not delivered)");
  assert.ok(ptyRes.elapsedMs < 3_000, `hanging wake took too long: ${ptyRes.elapsedMs.toFixed(1)} ms`);
  assert.ok(ptyRes.maxIntervalGapMs < MAX_LOOP_LAG_MS && ptyRes.maxHistogramMs < MAX_LOOP_LAG_MS, `event loop lagged during hang kill: gap=${ptyRes.maxIntervalGapMs.toFixed(1)}ms, histogram=${ptyRes.maxHistogramMs.toFixed(1)}ms`);
  const ptyPid = Number(fs.readFileSync(pidFilePty, "utf8").trim());
  assert.equal(await waitForPidDead(ptyPid), true, `hanging nativePty child pid ${ptyPid} remained alive`);

  // 2. localTmuxDriver hanging tmux
  const pidFileTmux = join(f.dir, "hang-tmux.pid");
  writeExecutable(
    join(f.binDir, "tmux"),
    `#!/bin/sh
trap '' TERM
printf '%s\\n' "$$" >> ${JSON.stringify(pidFileTmux)}
sleep 60 &
wait
`,
  );
  const tmuxDriver = localTmuxDriver({
    runtime: createAsyncRelauncherRuntime(env, { timeoutMs: 300, killGraceMs: 300 }),
  });
  const tmuxRes = await measureLoopLagDuring(() =>
    Promise.resolve(
      tmuxDriver.drive({
        to: "claude:fictitious-hang-2",
        host: "claude",
        instructionLine: "[h2a] hang-test",
        launchContext: { cwd: f.dir, command: "claude", tmux: { session: "s-hang", pane: "%1" } },
      }),
    ),
  );
  assert.equal(tmuxRes.value, false, "hanging localTmux wake must report false (not delivered)");
  assert.ok(tmuxRes.elapsedMs < 3_000, `hanging tmux wake took too long: ${tmuxRes.elapsedMs.toFixed(1)} ms`);
  assert.ok(tmuxRes.maxIntervalGapMs < MAX_LOOP_LAG_MS && tmuxRes.maxHistogramMs < MAX_LOOP_LAG_MS, `event loop lagged during tmuxRes: gap=${tmuxRes.maxIntervalGapMs.toFixed(1)}ms, histogram=${tmuxRes.maxHistogramMs.toFixed(1)}ms`);
  const tmuxPids = fs.readFileSync(pidFileTmux, "utf8").trim().split("\n").map(Number);
  assert.ok(tmuxPids.length >= 1 && tmuxPids.every((p) => Number.isInteger(p) && p > 0));
  for (const tmuxPid of tmuxPids) {
    assert.equal(await waitForPidDead(tmuxPid), true, `hanging tmux child pid ${tmuxPid} remained alive`);
  }

  // 3. nativeBackchannelDriver hanging fallback
  const pidFileNative = join(f.dir, "hang-codex.pid");
  writeExecutable(
    join(f.binDir, "codex"),
    `#!/bin/sh
trap '' TERM
printf '%s\\n' "$$" >> ${JSON.stringify(pidFileNative)}
sleep 60 &
wait
`,
  );
  const nativeFallbackDriver = nativeBackchannelDriver({
    runtime: createAsyncRelauncherRuntime(env, { timeoutMs: 300, killGraceMs: 300 }),
  });
  const nativeRes = await measureLoopLagDuring(() =>
    Promise.resolve(
      nativeFallbackDriver.drive({
        to: "codex:fictitious-hang-3",
        host: "codex",
        instructionLine: "[h2a] hang-test",
        launchContext: { cwd: f.dir, command: "codex", resumeCommand: "codex resume thread-hang" },
      }),
    ),
  );
  assert.equal(nativeRes.value, false, "hanging native fallback must report false (not delivered)");
  assert.ok(nativeRes.elapsedMs < 3_000, `hanging native fallback took too long: ${nativeRes.elapsedMs.toFixed(1)} ms`);
  assert.ok(nativeRes.maxIntervalGapMs < MAX_LOOP_LAG_MS && nativeRes.maxHistogramMs < MAX_LOOP_LAG_MS, `event loop lagged during nativeRes: gap=${nativeRes.maxIntervalGapMs.toFixed(1)}ms, histogram=${nativeRes.maxHistogramMs.toFixed(1)}ms`);
  const nativePids = fs.readFileSync(pidFileNative, "utf8").trim().split("\n").map(Number);
  assert.ok(nativePids.length >= 1 && nativePids.every((p) => Number.isInteger(p) && p > 0));
  for (const nativePid of nativePids) {
    assert.equal(await waitForPidDead(nativePid), true, `hanging native child pid ${nativePid} remained alive`);
  }
});

test("#917 RC-1: buildDriveDriver('auto', { async: true }) chains unresolved nativePty -> async localTmux", { timeout: 15_000 }, async (t) => {
  const f = makeFixture(t);
  const env = { ...qualifiedEnvironment(f.dir), PATH: `${f.binDir}:${process.env.PATH ?? ""}` };
  const unresolvedOp = join(f.binDir, "unresolved-op.mjs");
  fs.writeFileSync(
    unresolvedOp,
    `setTimeout(() => { process.stdout.write(JSON.stringify({ outcome: "unresolved" }) + "\\n"); process.exit(0); }, 300);\n`,
  );
  writeMockTmux(join(f.binDir, "tmux"));
  const driver = buildDriveDriver("auto", () => {}, env, { async: true, opPath: unresolvedOp });
  const res = await measureLoopLagDuring(() =>
    Promise.resolve(
      driver.drive({
        to: "claude:fictitious-chain",
        host: "claude",
        instructionLine: "[h2a] chain-wake",
        launchContext: { cwd: f.dir, command: "claude", tmux: { session: "sess-chain-917", pane: "%1" } },
      }),
    ),
  );
  assert.equal(res.value, true);
  assert.ok(res.elapsedMs >= 1700);
  assert.ok(res.maxIntervalGapMs < MAX_LOOP_LAG_MS && res.maxHistogramMs < MAX_LOOP_LAG_MS, `chain lag too high: gap=${res.maxIntervalGapMs.toFixed(1)}ms, histogram=${res.maxHistogramMs.toFixed(1)}ms`);
});

test("#917 RC-1: central runMcpStdio wake path (centralAttachment + buildDriveDriver async) stays non-blocking while tmux sleeps 1.5 s", { timeout: 20_000 }, async (t) => {
  const f = makeFixture(t);
  const baseEnv = qualifiedEnvironment(f.dir);
  writeMockTmux(join(f.binDir, "tmux"), "codex");

  const store = createLocalStore({ root: f.root });
  const receiverKeys = generateKeyPairSync("ed25519");
  const senderKeys = generateKeyPairSync("ed25519");
  const instanceId = "codex:fictitious-central-917";
  store.registerInstance({
    id: instanceId,
    instance: instanceId,
    roles: ["AGENTS"],
    scopes: ["scope:default"],
    capabilities: [],
    endpoints: [],
    publicKeys: [receiverKeys.publicKey.export({ format: "pem", type: "spki" }).toString()],
    acceptedPolicies: [],
    createdAt: "2026-12-13T20:00:00.000Z",
  });
  store.registerInstance({
    id: "codex:fictitious-sender",
    instance: "codex:fictitious-sender",
    roles: ["AGENTS"],
    scopes: ["scope:default"],
    capabilities: [],
    endpoints: [],
    publicKeys: [senderKeys.publicKey.export({ format: "pem", type: "spki" }).toString()],
    acceptedPolicies: [],
    createdAt: "2026-12-13T20:00:00.000Z",
  });

  const ac = new AbortController();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let stderrText = "";
  stderr.on("data", (chunk) => { stderrText += chunk.toString("utf8"); });

  const wakeEnv = {
    ...baseEnv,
    PATH: `${f.binDir}:${process.env.PATH ?? ""}`,
    TMUX: "fake-sock,123,0",
    TMUX_PANE: "%1",
  };
  const wakeDriver = buildDriveDriver(
    "local-tmux",
    (line) => { stderrText += `${line}\n`; },
    wakeEnv,
    { async: true },
  );

  let mcpServer;
  const serving = runMcpStdio({
    root: f.root,
    workspaceRoot: f.ws,
    store,
    centralAttachment: true,
    agentPid: process.pid,
    sessionEnv: wakeEnv,
    stdin,
    stdout,
    stderr,
    signal: ac.signal,
    autoOpen: { instance: instanceId, host: "codex" },
    wake: {
      driver: wakeDriver,
      privateKeyPem: receiverKeys.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    },
    onServer(server) { mcpServer = server; },
  });
  t.after(async () => {
    ac.abort();
    stdin.end();
    await Promise.race([serving.catch(() => {}), delay(3_000, undefined, { ref: false })]);
  });

  const armedDeadline = performance.now() + 5_000;
  while (performance.now() < armedDeadline && (!mcpServer || !stderrText.includes("inbox-wake armed for "))) {
    await delay(20);
  }
  assert.ok(mcpServer && stderrText.includes("inbox-wake armed for "), `expected armed wake; stderr=${stderrText}`);

  sendLocalMessage({
    store,
    to: instanceId,
    message: "wake-nonblocking-check",
    signer: { instance: "codex:fictitious-sender", privateKeyPem: senderKeys.privateKey.export({ format: "pem", type: "pkcs8" }).toString() },
  });

  const lagRes = await measureLoopLagDuring(async () => {
    mcpServer.notifications.tick();
    const wakeDeadline = performance.now() + 6_000;
    while (performance.now() < wakeDeadline && !stderrText.includes("inbox-wake: 1 new envelope(s) → drive ok")) {
      await delay(25);
    }
    return stderrText.includes("inbox-wake: 1 new envelope(s) → drive ok");
  });
  assert.equal(lagRes.value, true, `expected central wake to deliver; stderr=${stderrText}`);
  assert.ok(
    lagRes.maxIntervalGapMs < MAX_LOOP_LAG_MS && lagRes.maxHistogramMs < MAX_LOOP_LAG_MS,
    `central event loop stalled during 1.5s wake: intervalGap=${lagRes.maxIntervalGapMs.toFixed(1)}ms, histogramMax=${lagRes.maxHistogramMs.toFixed(1)}ms`,
  );
});

test("#917 RC-1: non-central synchronous CLI `h2a drive --driver logging` keeps working", { timeout: 10_000 }, (t) => {
  const f = makeFixture(t);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyPath = join(f.dir, "driver.pem");
  fs.writeFileSync(keyPath, privateKey.export({ format: "pem", type: "pkcs8" }));
  const store = createLocalStore({ root: f.root });
  store.registerInstance({
    id: "claude:lead",
    instance: "claude:lead",
    roles: ["CONDUCTOR"],
    scopes: ["scope:default"],
    capabilities: ["drive"],
    endpoints: [],
    publicKeys: [publicKey.export({ format: "pem", type: "spki" }).toString()],
    acceptedPolicies: [],
    createdAt: "2026-12-13T20:00:00.000Z",
  });
  store.registerInstance({
    id: "codex:worker",
    instance: "codex:worker",
    roles: ["AGENTS"],
    scopes: ["scope:default"],
    conductor: "claude:lead",
    capabilities: ["execute"],
    endpoints: [],
    publicKeys: [],
    acceptedPolicies: [],
    createdAt: "2026-12-13T20:00:00.000Z",
  });
  let out = "";
  let err = "";
  const rc = runCli(
    [
      "drive",
      "--root", f.root,
      "--from", "claude:lead",
      "--to", "codex:worker",
      "--instruction", "sync cli check",
      "--private-key", keyPath,
      "--driver", "logging",
    ],
    {
      stdout: { write: (s) => void (out += s) },
      stderr: { write: (s) => void (err += s) },
      cwd: () => f.ws,
    },
  );
  assert.equal(rc, 0, err);
  assert.equal(JSON.parse(out).driven, true);
});

for (const async of [false, true]) {
  test(`guard deferral never falls through to another route (${async ? "async" : "sync"})`, async (t) => {
    const f = makeFixture(t);
    const opPath = join(f.binDir, "guard.mjs");
    const trace = join(f.dir, "decoy");
    const env = { ...qualifiedEnvironment(f.dir), PATH: f.binDir, TRACE: trace, TMUX: "fictional,1,0", TMUX_PANE: "%9" };
    fs.writeFileSync(opPath, `
      console.log(process.env.RECEIPT);
      if (process.env.HANG) setInterval(() => {}, 1000);
    `);
    for (const bin of ["sh", "tmux", "claude"]) {
      writeExecutable(join(f.binDir, bin), '#!/bin/sh\necho "$0 $*" >> "$TRACE"\n');
    }
    const guards = [];
    const request = {
      to: "claude:fictional-worker", host: "claude", instructionLine: "fictitious wake",
      launchContext: { cwd: f.dir, command: "claude --remote-control decoy", tmux: { session: "", pane: "%9" } },
      onGuard: guard => guards.push(guard),
    };
    const attempt = (receipt, extra = {}, req = request) => {
      const driver = buildDriveDriver("auto", () => {}, { ...env, RECEIPT: JSON.stringify(receipt), ...extra },
        { async, opPath, timeoutMs: extra.HANG ? 200 : 3000 });
      const result = driver.drive(req);
      if (!async) assert.equal(typeof result, "boolean");
      return result;
    };
    for (const guard of ["controller-held", "recent-activity", "registry", "capture-unavailable", "modal", "pane-not-ready", "draft", "acquisition", "unavailable"]) {
      assert.equal(await attempt({ outcome: guard === "modal" ? "failed" : "deferred", guard }), false, guard);
      assert.equal(guards.pop(), guard);
    }
    for (const receipt of [{ outcome: "deferred" }, {}, { outcome: "unresolved", guard: "registry" }]) {
      assert.equal(await attempt(receipt), false);
    }
    assert.deepEqual(guards.splice(0), ["deferred", "helper-unknown", "helper-unknown"]);
    assert.equal(await attempt({ outcome: "unresolved" }, { H2A_NATIVE_TARGET_SESSION: "fictional-worker" }), false);
    assert.equal(guards.pop(), "registry");
    assert.equal(await attempt({ outcome: "unresolved" }, { HANG: "1" }), false);
    assert.equal(guards.pop(), "helper-expired");
    assert.equal(await attempt({ outcome: "driven" }), true);
    // A new helper runs on every poll. Loss of the registry match after a
    // draft is not permission to use a different transport.
    const heldEnv = { ...env, RECEIPT: JSON.stringify({ outcome: "deferred", guard: "draft" }) };
    const held = buildDriveDriver("auto", () => {}, heldEnv, { async, opPath });
    assert.equal(await held.drive(request), false);
    assert.equal(guards.pop(), "draft");
    heldEnv.RECEIPT = JSON.stringify({ outcome: "unresolved" });
    assert.equal(await held.drive(request), false);
    assert.equal(guards.pop(), "registry");
    assert.equal(fs.existsSync(trace), false, "no provider, pane probe or headless command");

    const ownPane = { ...request, launchContext: { ...request.launchContext, command: "h2a mcp-serve" } };
    assert.equal(await attempt({ outcome: "unresolved" }, {}, ownPane), true);
    const writes = fs.readFileSync(trace, "utf8").split("\n").filter(line => line.includes("send-keys"));
    assert.equal(writes.length, 3);
    assert.ok(writes.every(line => line.includes("-t %9 ")));
  });

  test(`without the helper only a proven unassigned self-pane is eligible (${async ? "async" : "sync"})`, async t => {
    const f = makeFixture(t);
    const exists = fs.existsSync;
    t.mock.method(fs, "existsSync", file => !String(file).endsWith(join("native-terminal", "op.js")) && exists(file));
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const trace = join(f.dir, "pane");
    const env = { ...qualifiedEnvironment(f.dir), PATH: f.binDir, TMUX: "fictional,1,0", TMUX_PANE: "%9", TRACE: trace };
    writeExecutable(join(f.binDir, "tmux"), '#!/bin/sh\necho "$*" >> "$TRACE"\n');
    const attempt = (pane, extra = {}) => buildDriveDriver("auto", () => {}, { ...env, ...extra }, { async }).drive({
      to: "muse:fictional-worker", instructionLine: "fictitious wake",
      launchContext: { cwd: f.dir, command: "h2a mcp-serve", tmux: { session: "", pane } }
    });
    assert.equal(await attempt("%8"), false);
    assert.equal(await attempt("%9", { H2A_NATIVE_PTY_SESSION: "fictional-worker" }), false);
    assert.equal(await attempt("%9", { H2A_NATIVE_TARGET_SESSION: "fictional-worker" }), false);
    assert.equal(exists(trace), false);
    assert.equal(await attempt("%9"), true);
    assert.match(fs.readFileSync(trace, "utf8"), /send-keys -t %9 -l fictitious wake/);
  });
}
