import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));

function fixture(t) {
  const tmp = process.env.TMPDIR;
  assert.ok(tmp && resolve(tmp) !== "/tmp", "Supply a disposable TMPDIR");
  const home = mkdtempSync(join(tmp, "remote-autostart-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    H2A_ROOT: join(home, "store"),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_RUNTIME_DIR: join(home, "run"),
    XDG_STATE_HOME: join(home, "state"),
  };
  const setting = join(env.XDG_STATE_HOME, "sentropic", "mesh", "remote.json");
  const configDir = join(env.XDG_CONFIG_HOME, "sentropic", "h2a");
  return { env, setting, configDir };
}

function run(args, env, nodeArgs = []) {
  const result = spawnSync(process.execPath, [...nodeArgs, BIN, ...args], {
    env, encoding: "utf8", timeout: 10_000
  });
  assert.ifError(result.error);
  return result;
}

test("autostart requires the exact confirmation and refuses a noninteractive caller", (t) => {
  const { env, setting } = fixture(t);
  const missing = run(["remote", "autostart"], env);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--confirm autostart/);
  const noninteractive = run(["remote", "autostart", "--confirm", "autostart"], env);
  assert.equal(noninteractive.status, 1);
  assert.match(noninteractive.stderr, /remote-terminal-required/);
  assert.equal(existsSync(setting), false);
});

test("autostart refuses an agent even when stdin and stdout look like terminals", (t) => {
  const { env, setting } = fixture(t);
  const preload = `data:text/javascript,${encodeURIComponent(
    'for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, "isTTY", { value: true });'
  )}`;
  const result = run(["remote", "autostart", "--confirm", "autostart"], { ...env, CLAUDECODE: "1" }, ["--import", preload]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /remote-terminal-required/);
  assert.equal(existsSync(setting), false);
});

test("autostart passes the selected pairing and absolute store paths to cluster-mesh", (t) => {
  const { env, configDir } = fixture(t);
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(configDir, "enrolment-record.0123456789abcdef.json"),
    JSON.stringify({ clusterId: "paired-cluster" }), { mode: 0o600 });
  // Simulate the terminal context and capture activation without contacting the service.
  const preload = `data:text/javascript,${encodeURIComponent(`
    import { registerHooks } from "node:module";
    for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, "isTTY", { value: true });
    registerHooks({
      load(url, context, next) {
        if (url.endsWith("/dist/bin-routing.js")) {
          return { format: "module", shortCircuit: true, source:
            'export * from ' + JSON.stringify(url + '?original') + '; ' +
            'export const evaluateInteractiveOwnerBareContext = () => ({ allowed: true });' };
        }
        if (url.endsWith("/remote-agent/runner-worker.js")) {
          return { format: "module", shortCircuit: true, source:
            'export * from ' + JSON.stringify(url + '?original') + '; ' +
            'export function enableRemoteAutoStart({ root, configDir, clusterId, env, confirm }) {' +
            'return JSON.stringify({ root, configDir, clusterId, confirm, liveEnv: env === process.env }); }' };
        }
        return next(url, context);
      }
    });
  `)}`;
  const args = ["remote", "autostart", "--confirm", "autostart"];
  const result = run(args, env, ["--import", preload]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    root: env.H2A_ROOT, configDir, clusterId: "paired-cluster", confirm: "autostart", liveEnv: true
  });

  writeFileSync(join(configDir, "enrolment-record.abcdef0123456789.json"), "{}", { mode: 0o600 });
  const ambiguous = run(args, env, ["--import", preload]);
  assert.equal(ambiguous.status, 1);
  assert.match(ambiguous.stderr, /remote-pairing-ambiguous/);
  assert.equal(ambiguous.stdout, "");
});

test("Remote help advertises activation and keeps the service worker private", (t) => {
  const { env } = fixture(t);
  const result = run(["--help"], env);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /remote autostart --confirm autostart/);
  assert.doesNotMatch(result.stdout, /__auto-start/);
  const tools = run(["mcp-tools"], env);
  assert.equal(tools.status, 0, tools.stderr);
  assert.doesNotMatch(tools.stdout, /autostart|__auto-start/);
});

test("the automatic worker pauses outside service IPC", (t) => {
  const { env, setting } = fixture(t);
  const result = run(["remote", "__auto-start"], { ...env, H2A_REMOTE_RUNNER_WORKER: "1" });
  assert.equal(result.status, 20, result.stderr);
  assert.equal(existsSync(setting), false);
});

test("the automatic worker reports standby to its service when the runner slot is held", {
  skip: !process.getuid?.() || process.getuid() !== process.geteuid?.()
}, async (t) => {
  const { env, setting, configDir } = fixture(t);
  const id = "64005cce-d6d3-47c9-b515-6e92ba45f27a";
  mkdirSync(dirname(setting), { recursive: true, mode: 0o700 });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(env.H2A_ROOT, { mode: 0o700 });
  writeFileSync(setting, JSON.stringify({
    version: 1, root: env.H2A_ROOT, configDir, clusterId: "test", pairing: "a".repeat(64), id
  }), { mode: 0o600 });
  // An occupied slot of uncertain provenance must still force standby.
  writeFileSync(join(configDir, ".runner.lock"), "{}", { mode: 0o600 });
  const child = spawn(process.execPath, [BIN, "remote", "__auto-start"], {
    env: { ...env, H2A_REMOTE_RUNNER_WORKER: "1", SENTROPIC_REMOTE_START: id },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    timeout: 10_000,
  });
  child.stderr.setEncoding("utf8");
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code, signal] = await once(child, "close");
  assert.equal(signal, null, stderr);
  assert.equal(code, 21, stderr);
  assert.match(stderr, /runner-lock-held/);
});
