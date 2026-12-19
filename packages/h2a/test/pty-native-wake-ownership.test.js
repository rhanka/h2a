import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createPrivateTestDirectory, nativeTestEnvironment, pinPrivateNativeProcess, setupNativeTestEnvironment,
  spawnIsolatedNative as spawn, spawnSyncIsolatedNative as spawnSync,
  stopPrivateNativeProcesses, waitForPrivateNativeProcesses,
} from "./helpers/native-isolation.js";
import {
  assertSpawnSucceeded, hardStopSync, nativeHostTeardownOptions, trackFixtureHost, untilSoleOwner,
} from "./helpers/fixture-settle.js";
import {
  createLocalStore, createMcpServer, createReplayGuard, listPresence,
  parseSignedDriveInstruction, verifySignedDriveInstruction,
} from "../dist/index.js";
import { sendLocalMessage } from "../dist/runtime/send.js";
import { NativeTerminalClient } from "../../h2a-runtime/dist/native-terminal/client.js";

setupNativeTestEnvironment(test.after);
const bin = join(import.meta.dirname, "../dist/bin.js");
const hostBin = join(import.meta.dirname, "../../h2a-runtime/dist/native-terminal/process.js");
const terminal = "h2a-saffron";
const sender = "codex:juniper:111111111111";

// Per-phase elapsed ms of the running test (tests in this file run
// sequentially). Emitted as a test diagnostic so every CI log carries
// phase-level evidence for the barrier and launch ceilings below.
const phases = [];
const phase = (label, started) => phases.push(label + "=" + (Date.now() - started));
// Diagnostics only: set by launch() so a failed barrier carries presence rows,
// per-role tick counts, process liveness and any recorded tick error.
let barrierContext;

// Provisional 30 s barrier ceiling: only whole-test walls were measured so far
// (ci-shard3 report, 2026-12-19); re-derive it from the emitted phase timings.
async function until(label, read, timeout = 30_000) {
  const started = Date.now();
  const end = started + timeout;
  do {
    const value = await read();
    if (value) {
      phase(label, started);
      return value;
    }
    await delay(20);
  } while (Date.now() < end);
  phase(label + "!", started);
  let context = "";
  try { context = barrierContext ? "\n" + barrierContext() : ""; } catch (error) { context = "\ncontext failed: " + error; }
  assert.fail("fixture barrier failed: " + label + context);
}

async function launch(t, mode) {
  const auto = mode === "human-auto" || mode === "draft";
  const dir = createPrivateTestDirectory("wo");
  const work = join(dir, "work");
  const tools = join(dir, "bin");
  mkdirSync(work);
  mkdirSync(tools);
  const env = nativeTestEnvironment(dir, {
    PATH: tools + ":/usr/bin:/bin", GIT_CEILING_DIRECTORIES: dir, H2A_SESSION_HOST: "native", H2A_SESSION_SCRATCHPAD: dir,
    H2A_HEARTBEAT_INTERVAL_MS: "150", H2A_NOTIFY_INTERVAL_MS: "60",
  });
  writeFileSync(join(env.HOME, ".bash_profile"), 'export PATH="' + env.PATH + '"\n');
  const helper = name => join(import.meta.dirname, "helpers", name + ".mjs");
  const shim = (name, args) => writeFileSync(join(tools, name),
    '#!/bin/sh\nexec "' + process.execPath + '" ' + args + ' "$@"\n', { mode: 0o700 });
  shim("muse", '"' + helper("idle-muse") + '"');

  // Exercise the auto route with an inherited pane while the reader owns the row.
  if (auto) {
    writeFileSync(join(tools, "tmux"), '#!/bin/sh\necho "$1" >> fallback\n', { mode: 0o700 });
    writeFileSync(join(tools, "h2a"), `#!/bin/sh
if [ -n "$H2A_NATIVE_TARGET_SESSION" ]; then
  export TMUX="$PWD/decoy.sock,123,0" TMUX_PANE="%7"
  exec 2>reader.log
fi
exec "${process.execPath}" --import "${helper("native-wake-observer")}" "${bin}" "$@"
`, { mode: 0o700 });
    writeFileSync(join(work, "wake-auto"), "");
  } else shim("h2a", '--import "' + helper("native-wake-observer") + '" "' + bin + '"');
  const file = name => join(work, name);
  const mark = name => writeFileSync(file(name), "");
  const read = name => existsSync(file(name)) ? readFileSync(file(name), "utf8") : "";
  const wait = name => until(name, () => existsSync(file(name)));
  const rounds = async (role = "reader", count = 2) => {
    const ticks = () => read(role + ".ticks").length;
    const start = ticks();
    await until(role + " notification rounds", () => ticks() >= start + count);
  };
  const host = spawn(process.execPath, [hostBin, "--socket", env.H2A_NATIVE_SOCKET,
    "--generation", "saffron-fixture", "--registry-path", join(dir, "registry.json")],
  { cwd: dir, env, stdio: ["ignore", "ignore", "pipe"] });
  const tracked = trackFixtureHost(host);
  let errors = "";
  host.stderr.on("data", chunk => { errors += chunk; });
  let client;
  t.after(async () => {
    barrierContext = undefined;
    t.diagnostic("phase ms: " + phases.splice(0).join(" "));
    client?.close();
    // Pin-before-SIGTERM, stop from privatePins, then remove: see the helper
    // and its real-process regression in fixture-settle.test.js.
    await tracked.teardown(nativeHostTeardownOptions({ host, env, dir,
      isolation: { pinPrivateNativeProcess, stopPrivateNativeProcesses, waitForPrivateNativeProcesses } }));
  });
  client = await until("host", () => {
    assert.equal(host.exitCode, null, errors);
    if (existsSync(env.H2A_NATIVE_SOCKET)) return NativeTerminalClient.connect(env.H2A_NATIVE_SOCKET);
  });
  const reverse = mode === "reverse" || auto;
  const [first, second] = reverse ? ["provider", "reader"] : ["reader", "provider"];
  mark("start-" + first);
  if (mode === "boundary") mark("hold-repair");
  const stock = ["companion", "other-launch", "no-binding", "no-host", "no-auto-open"].includes(mode);
  const custom = mode === "custom";
  if (stock) mark(mode);
  if (custom) {
    const config = join(env.REMOTE_CLI_CONFIG_HOME, ".config/sentropic/h2a");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "config.json"), JSON.stringify({
      h2a: { command: "h2a mcp-serve --auto-open --name Magnolia" },
    }));
  }
  const options = stock || custom ? ["--h2a", "--background"] : mode === "default" ? [] : ["--no-h2a"];
  env.H2A_UPGRADE_REEXECED = "1";
  // Provisional launch ceilings from whole-file walls (96-156 s, ci-shard3
  // report, 2026-12-19); the "launch" phase timing below measures this call.
  const launchStarted = Date.now();
  const launch = spawnSync(process.execPath, [bin, "run", "muse", work, "--name", "saffron",
    "--no-attach", ...options, "--no-gw"], hardStopSync({ cwd: work, env, encoding: "utf8", timeout: stock || custom ? 60_000 : 40_000 }));
  phase("launch", launchStarted);
  assertSpawnSucceeded(launch, "launch");
  // The launcher inventories tmux session names synchronously. Start recording
  // wake fallback after that probe, while the reader is still gated on start-reader.
  if (auto) writeFileSync(file("fallback"), "");
  const root = env.H2A_ROOT;
  const store = createLocalStore({ root });
  const rows = () => listPresence(root, { includeExpired: true, sweep: false });
  const alive = pid => {
    if (!pid) return "no-pid";
    try { process.kill(pid, 0); return "alive"; } catch (error) { return error.code; }
  };
  barrierContext = () => [
    "rows: " + JSON.stringify(rows()),
    ...["provider", "reader", "companion"].map(role => role + ": ticks=" + read(role + ".ticks").length
      + " pid=" + (read(role + ".pid") || "none") + " kill0=" + alive(Number(read(role + ".pid")))
      + " retired=" + existsSync(file(role + ".retired")) + " tick-error=" + JSON.stringify(read(role + ".tick-error"))),
  ].join("\n");
  const addresses = () => {
    const result = spawnSync(process.execPath, [bin, "sessions", "--muse", terminal],
      hardStopSync({ cwd: work, env, encoding: "utf8", timeout: 10_000 }));
    assertSpawnSucceeded(result, "sessions");
    return JSON.parse(result.stdout);
  };
  let companion;
  if (stock || custom) {
    assert.match(launch.stderr, /h2a sidecar session started/);
    const sidecar = JSON.parse(read("companion.launch"));
    if (custom) {
      assert.deepEqual(sidecar.args, ["mcp-serve", "--auto-open", "--name", "Magnolia"]);
      assert.doesNotMatch(launch.stderr, /--host agent/);
      return;
    }
    assert.deepEqual(sidecar, {
      args: ["mcp-serve", "--auto-open", "--auto-upgrade", "--wake", "auto", "--host", "agent"],
      target: terminal,
    });
    assert.match(launch.stderr, /separate.*agent:/i);
    assert.match(launch.stderr, /h2a sessions --muse h2a-saffron/);
    assert.match(launch.stderr, /--host muse --auto-open/);
    companion = JSON.parse(await until("companion", () => read("companion.open")));
    assert.match(companion.instance, /^agent:/);
    assert.equal(companion.host, "agent");
    assert.deepEqual(companion.launchContext.nativePty, { session: terminal });
  }
  // The losing row retires asynchronously (two rows seen in job 155703165167):
  // wait for the expected sole owner; a set that never converges still fails.
  const sole = async id => {
    const started = Date.now();
    try {
      return await untilSoleOwner(() => rows().filter(row => row.sessionId !== companion?.sessionId), id);
    } finally { if (Date.now() - started >= 50) phase("sole", started); }
  };
  const open = async role => {
    // The identity worker has its own 20s activation deadline.
    const row = JSON.parse(await until(role + " open", () => read(role + ".open"), 25_000));
    if (role === "reader") await wait("reader.arms");
    else assert.equal(await until("signer", () => read("signer")), row.instance);
    if (role === "reader" || !stock || mode === "companion") await sole(row.sessionId);
    return row;
  };
  const cli = Number(await until("CLI", () => read("agent.pid")));
  assert.match(readlinkSync("/proc/" + cli + "/fd/1"), /^\/dev\/pts\/\d+$/);
  const original = await open(first);
  await rounds(first);
  const { instance } = original;
  assert.deepEqual(store.readInbox(instance), []);
  if (mode === "default") {
    assert.equal(read("companion.launch"), "");
    assert.doesNotMatch(launch.stderr, /sidecar session started/);
    return;
  }
  if (stock) {
    assert.match(instance, /^muse:/);
    assert.notEqual(instance, companion.instance);
    const before = addresses();
    assert.equal(before.status, "split/unbound", "reader alone cannot prove the provider");
    assert.equal(before.sendTo, undefined);
    assert.deepEqual(before.companions, [companion.instance]);
  }
  mark("start-" + second);
  if (mode === "no-auto-open") {
    await wait("disabled");
    const report = addresses();
    assert.equal(report.status, "split/unbound");
    assert.equal(report.sendTo, undefined);
    assert.deepEqual(report.instances, [instance]);
    return;
  }
  const winner = await open(second);
  if (stock) {
    const provider = JSON.parse(read("provider.launch"));
    const report = addresses();
    assert.deepEqual(report.companions, [companion.instance]);
    if (mode !== "companion") {
      assert.notEqual(winner.instance, instance);
      assert.equal(report.status, "split/unbound");
      assert.equal(report.sendTo, undefined);
      assert.deepEqual(report.instances.sort(), [instance, winner.instance].sort());
      return;
    }
    assert.deepEqual(provider.args, ["mcp-serve", "--host", "muse", "--auto-open", "--wake", "auto"]);
    assert.ok(provider.binding);
    assert.equal(provider.binding, JSON.parse(read("reader.launch")).binding);
    assert.equal(provider.target, undefined);
    assert.equal(report.status, "verified");
    assert.equal(report.sendTo, instance);
    assert.deepEqual(report.instances, [instance]);
  }
  assert.equal(winner.instance, instance);
  assert.deepEqual(winner.workspace, original.workspace);
  assert.equal(winner.workspace.path, work);
  assert.notEqual(winner.sessionId, original.sessionId);
  for (const row of [original, winner]) {
    assert.deepEqual(row.launchContext.nativePty, { session: terminal, cliPid: cli });
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  store.registerInstance({
    id: sender, instance: sender, name: "Juniper", roles: ["AGENTS"], scopes: ["scope:test"],
    capabilities: [], endpoints: [], acceptedPolicies: [], createdAt: new Date().toISOString(),
    publicKeys: [publicKey.export({ format: "pem", type: "spki" }).toString()],
  });
  const signer = { instance: sender, privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString() };
  const server = createMcpServer({ root, store, sendContext: signer });
  const send = async () => {
    const sent = await server.callTool("h2a_send", { to: instance, message: "Saffron petals." });
    assert.equal(sent.recipient, instance, JSON.stringify(sent));
    return sent.envelope;
  };
  if (stock) {
    await client.acquireController(terminal, "fixture-human");
    const old = sendLocalMessage({ store, signer, to: companion.instance, message: "Magnolia." }).envelope;
    const sent = await server.callTool("h2a_send", { to: addresses().sendTo, message: "Saffron." });
    assert.equal(sent.recipient, instance);
    assert.deepEqual(store.readInbox(instance), [sent.envelope]);
    assert.deepEqual(store.readInbox(companion.instance), [old]);
    assert.equal(read("provider.arms"), "");
    mark("stop-provider");
    await until("provider withdrawal", () => !rows().some(row => row.sessionId === winner.sessionId));
    const after = addresses();
    assert.equal(after.status, "split/unbound");
    assert.equal(after.sendTo, undefined);
    assert.deepEqual(store.readInbox(instance), [sent.envelope]);
    assert.deepEqual(store.readInbox(companion.instance), [old]);
    return;
  }
  let mail;
  if (mode === "boundary") {
    assert.ok(!existsSync(file("reader.retired")));
    mail = await send();
    await rounds();
    assert.equal(read("reader.attempts"), "", "ordinary hook must wait for proof");
    rmSync(file("hold-repair"));
  }
  await wait(first + ".retired");
  const current = () => sole(winner.sessionId);
  for (let i = 0; i < 2; i++) {
    const before = (await current()).heartbeatAt;
    await until("winning heartbeat", async () => (await current()).heartbeatAt > before);
  }
  await rounds(first);
  await rounds(second);
  assert.equal(read("reader.arms"), "1");
  assert.equal(read("provider.arms"), "");
  if (mode === "closed") {
    mark("close-reader");
    await wait("closed");
  }
  if (mode === "changed") {
    mark("change-target");
    await wait("changed");
  }
  const input = () => read("input");
  const intact = () => assert.deepEqual(store.readInbox(instance), [mail]);
  if (mode === "stop-provider" || mode === "shell") {
    if (mode === "shell") {
      process.kill(cli, "SIGTERM");
      await until("shell fallback", async () => (await client.state(terminal)).applicationFacet === "shell");
      await wait("reader.eof");
    } else mark("stop-provider");
    await until("provider withdrawal", () => rows().length === 0);
    // Deposit only after withdrawal. A drive already dispatched before close
    // cannot be recalled by cancellation of future polls.
    mail = sendLocalMessage({ store, signer, to: instance, message: "Late petals." }).envelope;
    if (mode === "shell") {
      await delay(1000);
      const output = await client.readOutput(terminal, 0);
      assert.doesNotMatch(output.chunks.map(c => c.data).join(""), /\[h2a from=|h2a inbox has pending mail/);
    } else await rounds("reader", 20);
    assert.deepEqual(rows(), []);
    assert.equal(input(), "");
    intact();
    return;
  }
  if (mode === "draft") {
    const lease = await client.acquireController(terminal, "fixture-human", "human");
    await client.write(lease, "unfinished");
    await until("visible draft", async () =>
      (await client.readOutput(terminal, 0)).chunks.map(c => c.data).join("").includes("❯ unfinished"));
    await client.releaseController(lease);
    mail = await send();
    await until("draft deferral after activity floor", () => read("reader.outcomes").includes('"guard":"draft"'));
    await rounds("reader", 4);
    assert.equal(input(), "unfinished");
    assert.equal(read("fallback"), "");
    assert.doesNotMatch(read("reader.log"), /drive ok|unfinished/);
    intact();
    return;
  }
  if (mode === "human-auto") {
    const lease = await client.acquireController(terminal, "fixture-human", "human");
    mail = await send();
    await until("completed wake", () => read("reader.log").includes("inbox-wake: 1 new envelope"));
    await rounds("reader", 4);
    assert.equal(input(), "");
    intact();
    assert.equal(read("fallback"), "", "a known native target must never probe or write the inherited pane");
    assert.doesNotMatch(read("reader.log"), /drive ok/);
    assert.match(read("reader.log"), /controller-held/);
    await client.releaseController(lease);
    // The same still-pending mail can now wake exactly once.
  }
  if (mode === "human") await client.acquireController(terminal, "fixture-human");
  mail ??= await send();
  intact();
  if (mode === "human" || mode === "closed" || mode === "changed") {
    if (mode === "human") await until("controller deferral", () => read("reader.outcomes").includes("deferred"));
    await rounds("reader", 25);
    assert.equal(input(), "");
    if (mode !== "human") assert.equal(read("reader.attempts"), "");
    intact();
    await current();
    return;
  }
  const end = Date.now() + 5_000;
  while (!input().endsWith("\r") && Date.now() < end) await delay(20);
  assert.equal((await current()).state, "live");
  process.kill(winner.pid, 0);
  intact();
  const bytes = input();
  assert.ok(bytes.length, "zero PTY bytes with live winner and intact signed inbox after retirement and two heartbeats");
  const line = bytes.slice(0, -1);
  assert.equal(bytes, line + "\r");
  assert.doesNotMatch(line, /[\r\n]|Saffron petals/);
  const { payload } = parseSignedDriveInstruction(line);
  assert.equal(payload.from, instance);
  assert.equal(payload.to, instance);
  assert.equal(payload.instruction, "h2a inbox has pending mail.");
  assert.equal(verifySignedDriveInstruction(line, {
    resolvePublicKeys: id => store.listInstanceKeys(id), guard: createReplayGuard(),
  }).ok, true);
  await rounds("reader", 4);
  mark("verified");
  assert.equal(await until("provider pop", () => read("received")), mail.id);
  await rounds();
  assert.deepEqual(store.readInbox(instance), []);
  assert.equal(input(), bytes);
  if (mode === "human-auto") {
    assert.equal(read("fallback"), "");
    assert.ok(read("reader.attempts").length >= 2);
    assert.equal(read("reader.log").match(/drive ok/g)?.length, 1);
  } else assert.equal(read("reader.attempts"), "1");
  assert.equal(read("provider.attempts"), "");
  assert.equal(read("reader.arms"), "1");
  assert.equal(read("provider.arms"), "");
  await current();
}

test("stock_muse_companion_is_separate_and_provider_reclaims_only_its_launch", t => launch(t, "companion"));
for (const mode of ["no-binding", "other-launch", "no-host", "no-auto-open"]) {
  test("Muse reports split/unbound for " + mode, t => launch(t, mode));
}
test("native Muse preserves the custom companion command", t => launch(t, "custom"));
test("native Muse companion stays off by default", t => launch(t, "default"));

test("reader_first_provider_second_wakes_after_two_heartbeats", t => launch(t, "late"));
test("provider first leaves the ordinary reader as sole owner", t => launch(t, "reverse"));
test("arrival between row loss and retirement wakes once", t => launch(t, "boundary"));
test("explicit reader close leaves late mail alone", t => launch(t, "closed"));
test("human_lease_defers_native_wake_without_fallback_or_success", t => launch(t, "human-auto"));
test("detached_visible_draft_never_gets_text_cr_or_fallback", t => launch(t, "draft"));
test("a held human controller keeps mail and receives no bytes", t => launch(t, "human"));
test("a changed target cancels the reader", t => launch(t, "changed"));
test("provider close permanently cancels polling", t => launch(t, "stop-provider"));
test("CLI exit delivers EOF and leaves the fallback shell untouched", t => launch(t, "shell"));

test("replacement proof rejects foreign owners, forks and stale incarnations", async t => {
  const root = createPrivateTestDirectory("proof");
  const env = nativeTestEnvironment(root);
  // This process is the wrapper. Its two children play CLI and reader. The
  // provider and its potential replacement are real children of that CLI.
  const cli = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const providers = [1, 2].map(() => spawn(process.execPath, ["-e", "process.stdin.resume()"]));
    console.log(providers.map(p => p.pid).join(","));
    process.stdin.resume().on("end", () => providers.forEach(p => p.stdin.end()));
  `], { cwd: root, env });
  const exit = once(cli, "exit");
  t.after(async () => {
    cli.stdin.end();
    await exit;
    rmSync(root, { recursive: true, force: true });
  });
  const [pids] = await once(cli.stdout, "data");
  const result = spawnSync(process.execPath,
    [join(import.meta.dirname, "helpers/native-wake-proofs.mjs"), String(cli.pid), String(pids).trim()],
    hardStopSync({ cwd: root, env, encoding: "utf8", timeout: 15_000 }));
  assertSpawnSucceeded(result, "replacement proofs");
});
