import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveEnrolmentRecordPath } from "@sentropic/cluster-mesh/workstation/enrolment-client";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const AUTOSTART = ["remote", "autostart", "--confirm", "autostart"];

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
  const setting = join(env.XDG_STATE_HOME, "sentropic", "remote", "remote.json");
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
  const noninteractive = run([...AUTOSTART, "--site", "site-alpha"], env);
  assert.equal(noninteractive.status, 1);
  assert.match(noninteractive.stderr, /remote-terminal-required/);
  assert.equal(existsSync(setting), false);
});

test("autostart refuses an agent even when stdin and stdout look like terminals", (t) => {
  const { env, setting } = fixture(t);
  const preload = `data:text/javascript,${encodeURIComponent(
    'for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, "isTTY", { value: true });'
  )}`;
  const result = run(AUTOSTART, { ...env, CLAUDECODE: "1" }, ["--import", preload]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /remote-terminal-required/);
  assert.equal(existsSync(setting), false);
});

function ownerActivation(t, { terminal = true } = {}) {
  const { env, configDir, setting } = fixture(t);
  // Simulate the terminal context and capture activation without contacting the service.
  const preload = `data:text/javascript,${encodeURIComponent(`
    import { registerHooks } from "node:module";
    if (${terminal}) for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, "isTTY", { value: true });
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
            'if (clusterId === "site-refused") throw new Error("h2a remote autostart: refused for an older agent"); ' +
            'return JSON.stringify({ root, configDir, clusterId, confirm, liveEnv: env === process.env }); }' +
            'export function runRemoteServiceCli(args) { process.stdout.write(JSON.stringify(args)); ' +
            'return Promise.resolve({ run: 3, uninstall: 2 }[args[0]] ?? 0); }' };
        }
        return next(url, context);
      }
    });
  `)}`;
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  return {
    env, configDir, setting,
    activate: (...flags) => run([...AUTOSTART, ...flags], env, ["--import", preload]),
    service: (...words) => run(["remote", "service", ...words], env, ["--import", preload])
  };
}

function saveSite(configDir, name) {
  writeFileSync(resolveEnrolmentRecordPath(configDir, name), JSON.stringify({
    version: 1, clusterId: name, enrolmentRef: `pairing-reference-${name}`, privateKeyPem: `secret-${name}`
  }), { mode: 0o600 });
}

test("autostart passes the only saved ceremony and absolute store paths to cluster-mesh", (t) => {
  const { env, configDir, activate } = ownerActivation(t);
  // No saved record, then no directory at all: cluster-mesh is asked to write it, with no cluster id.
  assert.equal(activate().status, 0);
  rmSync(configDir, { recursive: true });
  const missing = activate();
  assert.equal(missing.status, 0, missing.stderr);
  assert.deepEqual(JSON.parse(missing.stdout), { root: env.H2A_ROOT, configDir, confirm: "autostart", liveEnv: true });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });

  saveSite(configDir, "site-alpha");
  const result = activate();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    root: env.H2A_ROOT, configDir, clusterId: "site-alpha", confirm: "autostart", liveEnv: true
  });

  const unknown = activate("--site", "site-missing");
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /remote-pairing-unavailable/);
  assert.equal(unknown.stdout, "");
});

test("autostart leaves the record kept by cluster enroll to cluster-mesh, next to older per-site records", (t) => {
  const { env, configDir, activate } = ownerActivation(t);
  writeFileSync(resolveEnrolmentRecordPath(configDir, ""), JSON.stringify({ version: 1, clusterId: "site-new" }), { mode: 0o600 });
  for (const older of [false, true]) {
    if (older) saveSite(configDir, "site-old");
    const result = activate();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { root: env.H2A_ROOT, configDir, confirm: "autostart", liveEnv: true });
  }
  const named = activate("--site", "site-new");
  assert.equal(named.status, 0, named.stderr);
  assert.equal(JSON.parse(named.stdout).clusterId, "site-new");
  const replaced = activate("--site", "site-old");
  assert.equal(replaced.status, 1);
  assert.match(replaced.stderr, /remote-pairing-invalid/);
});

test("remote service hands its words to cluster-mesh and keeps the exit code, without a terminal", (t) => {
  const { service } = ownerActivation(t, { terminal: false });
  for (const [words, status] of [[["run"], 3], [["stop"], 0], [["uninstall"], 2]]) {
    const result = service(...words);
    assert.equal(result.status, status, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), words);
  }
  for (const words of [[], ["--help"], ["status"], ["stop", "extra"]]) {
    const refused = service(...words);
    assert.equal(refused.status, 2, refused.stderr);
    assert.equal(refused.stderr, "usage: h2a remote service run|stop|uninstall\n");
    assert.equal(refused.stdout, "");
  }
});

test("autostart shows a cluster-mesh refusal as is, without a fatal prefix", (t) => {
  const { configDir, activate } = ownerActivation(t);
  saveSite(configDir, "site-refused");
  const refused = activate();
  assert.equal(refused.status, 1);
  assert.equal(refused.stderr, "h2a remote autostart: refused for an older agent\n");
  assert.equal(refused.stdout, "");
});

test("autostart requires an explicit choice among saved ceremonies and lists only site names", (t) => {
  const { env, configDir, setting, activate } = ownerActivation(t);
  saveSite(configDir, "site-zulu");
  saveSite(configDir, "site-alpha");

  const ambiguous = activate();
  assert.equal(ambiguous.status, 1);
  assert.equal(ambiguous.stderr,
    "h2a remote autostart: remote-pairing-ambiguous. Saved site names: site-alpha, site-zulu. " +
    "Choose a saved site with h2a remote autostart --confirm autostart --site <name>.\n");
  assert.equal(ambiguous.stdout, "");
  assert.equal(existsSync(setting), false);

  const selected = activate("--site", "site-zulu");
  assert.equal(selected.status, 0, selected.stderr);
  assert.deepEqual(JSON.parse(selected.stdout), {
    root: env.H2A_ROOT, configDir, clusterId: "site-zulu", confirm: "autostart", liveEnv: true
  });

  const badPath = resolveEnrolmentRecordPath(configDir, "site-mismatch");
  writeFileSync(badPath, JSON.stringify({ version: 1, clusterId: "site-alpha" }), { mode: 0o600 });
  const mismatched = activate("--site", "site-mismatch");
  assert.equal(mismatched.status, 1);
  assert.match(mismatched.stderr, /remote-pairing-invalid/);
  assert.equal(mismatched.stdout, "");
});

test("Remote help advertises activation and keeps the service worker private", (t) => {
  const { env } = fixture(t);
  const result = run(["--help"], env);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /remote autostart --confirm autostart \[--site <name>\]/);
  assert.doesNotMatch(result.stdout, /__auto-start/);
  const autostart = run(["remote", "autostart", "--help"], env);
  assert.equal(autostart.status, 0, autostart.stderr);
  assert.match(autostart.stdout, /With multiple saved ceremonies, use --site <name> to choose one/);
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
