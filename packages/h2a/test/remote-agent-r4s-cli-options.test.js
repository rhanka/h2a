import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runCli, runRemoteSessionVerb } from "../dist/cli.js";
import { generateNodeKey } from "../dist/runtime/remote-agent/index.js";
import {
  killRunnerWorkerProcessGroup,
  readRemoteRunnerRecord
} from "../dist/runtime/remote-agent/runner-control.js";

// The CLI this suite spawns, named EXPLICITLY: `process.argv[1]` in this process
// is the test file, so an inherited entry would make every worker re-run it.
const RUNNER_WORKER_ENTRY = fileURLToPath(new URL("../dist/bin-heavy.js", import.meta.url));

/** Reap the worker an `up` started, group first: `detached` means its own group. */
function reapRunnerWorker(fx) {
  const record = readRemoteRunnerRecord({
    root: fx.root,
    configDir: fx.configDir,
    env: fx.env
  });
  if (record === null) return;
  killRunnerWorkerProcessGroup(record.pid);
}

// RULING H2A-RA §1: "`cli.ts` must pass `{ root, configDir, env }` to every
// `remote` verb. When `CliUpRunnerOptions` omits test doubles,
// `cli-up-runner.ts` builds production defaults from `{ root, configDir, env }`."
//
// Before this, `cli.ts` passed `{ root, env }` and the runner fell back to
// `homedir()/.config` for the keyring even when the CLI had been given an
// explicit `XDG_CONFIG_HOME`. On a machine where HOME and XDG_CONFIG_HOME
// disagree -- every test run, every lane -- `up` read one keyring and `enrol`
// wrote another. Worse, `up` refused `up-wiring-incomplete` for the static
// contract provider, which now exists (`trunk-contract.ts`).
//
// Everything here goes through the real `runCli`, i.e. the PRODUCTION entry
// point, on a disposable root. The only seam is `process.stdin.isTTY` /
// `process.stdout.isTTY`, which `defaultIsInteractive()` (service.ts:85) reads
// lazily; `options.ttys` is not forwarded to `runRemoteControlVerb`.

function asTerminal(fn) {
  const inDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const outDesc = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  try {
    return fn();
  } finally {
    if (inDesc !== undefined) Object.defineProperty(process.stdin, "isTTY", inDesc);
    else delete process.stdin.isTTY;
    if (outDesc !== undefined) Object.defineProperty(process.stdout, "isTTY", outDesc);
    else delete process.stdout.isTTY;
  }
}

function fixture() {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  const base = mkdtempSync(join(process.env.TMPDIR, "r4s-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  const home = join(base, "home");
  // Deliberately a DIFFERENT directory from XDG_CONFIG_HOME: if the runner
  // falls back to `homedir()/.config` the keyring lands somewhere this fixture
  // can see is empty.
  for (const dir of [root, configHome, home]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // A SHORT runtime root for the worker's control socket: `sun_path` is 108
  // bytes including the NUL, and the socket is bound under
  // `socketRuntimePath(env)`, which reads XDG_RUNTIME_DIR from THIS env. Without
  // it the base is `/run/user/<uid>`, read-only under the test sandbox, and `up`
  // refuses `socket-dir-unavailable` before serving. Never `/tmp`.
  let runtimeDir;
  for (const candidate of [process.env.XDG_RUNTIME_DIR, "/dev/shm"]) {
    if (typeof candidate !== "string" || !candidate.startsWith("/")) continue;
    if (candidate.length > 30) continue;
    const dir = join(candidate, `h2a-r4s-${process.pid}-${Date.now().toString(36)}`);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      runtimeDir = dir;
      break;
    } catch {
      // not writable here: try the next candidate
    }
  }
  assert.ok(runtimeDir !== undefined, "Supply a writable short XDG_RUNTIME_DIR");
  const out = [];
  const err = [];
  return {
    base,
    root,
    configHome,
    home,
    runtimeDir,
    configDir: join(configHome, "sentropic", "h2a"),
    env: {
      ...Object.fromEntries(
        [
          "H2A_TEST_STATE_ROOT",
          "H2A_TEST_STATE_BARRIER",
          "H2A_TEST_SANDBOX_NONCE",
          "H2A_TEST_STATE_RECEIPT",
          "H2A_TEST_OWNER_HOME",
        ]
          .filter(key => process.env[key] !== undefined)
          .map(key => [key, process.env[key]])
      ),
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      TMPDIR: process.env.TMPDIR,
      XDG_CONFIG_HOME: configHome,
      XDG_RUNTIME_DIR: runtimeDir,
      H2A_ROOT: root,
      H2A_REMOTE_CONTROL: "1",
      H2A_REMOTE_SHARE_MODE: "opt-in",
      H2A_REMOTE_MESH_ID: "r4s-mesh",
      H2A_REMOTE_TENANT_ID: "r4s-tenant",
      H2A_REMOTE_ENDPOINT: "wss://r4s.example/trunk/v1",
      H2A_REMOTE_ENROLMENT_REF: "r4s-enrolment"
    },
    streams: {
      stdout: { write: (chunk) => void out.push(String(chunk)) },
      stderr: { write: (chunk) => void err.push(String(chunk)) },
      cwd: () => base
    },
    read: () => out.join("") + err.join(""),
    dispose: () => rmSync(base, { recursive: true, force: true })
  };
}

test("r4s: `up` no longer refuses for a piece the tree now ships", async () => {
  const fx = fixture();
  try {
    const code = await asTerminal(() =>
      runCli(["remote", "up", "--root", fx.root, "--confirm", "up"], fx.streams, {
        env: fx.env,
        // The worker re-executes THIS entry. `process.argv[1]` here is the test
        // file, so an inherited entry re-runs this suite from inside each worker.
        runnerWorkerEntry: RUNNER_WORKER_ENTRY
      })
    );
    const message = fx.read();
    assert.ok(
      !message.includes("static contract provider"),
      `the contract provider exists now; got: ${message}`
    );
    assert.ok(
      !message.includes("up-wiring-incomplete"),
      `the wiring is complete; got: ${message}`
    );
    // With no node key enrolled, the refusal is the ENROLMENT one: the CLI got
    // all the way to reading the keyring and said what is actually missing.
    assert.match(message, /requires-enrolment|requires-node-key/, `got: ${message}`);
    assert.equal(code, 1, `a refusal exits 1; got ${code}`);
  } finally {
    reapRunnerWorker(fx);
    fx.dispose();
  }
});

test("r4s: `up` reads the keyring from the config dir the CLI was given, not from HOME", async () => {
  const fx = fixture();
  try {
    // The keyring the CLI must address. Written here rather than through
    // `remote enrol`, whose implementation is still a stub on this branch and
    // is not what this increment changes.
    generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.ok(existsSync(join(fx.configDir, "remote")), "the fixture keyring must exist");

    const code = await asTerminal(() =>
      runCli(["remote", "up", "--root", fx.root, "--confirm", "up"], fx.streams, {
        env: fx.env,
        // The worker re-executes THIS entry. `process.argv[1]` here is the test
        // file, so an inherited entry re-runs this suite from inside each worker.
        runnerWorkerEntry: RUNNER_WORKER_ENTRY
      })
    );
    const message = fx.read();
    // The node key IS present in the CLI's config dir, so `up` must get past
    // `requires-node-key`. If it read HOME/.config instead it would answer
    // `requires-node-key` here, which is exactly the defect.
    assert.ok(
      !message.includes("requires-node-key"),
      `up must find the keyring under XDG_CONFIG_HOME; got: ${message}`
    );
    assert.ok(
      !existsSync(join(fx.home, ".config", "sentropic")),
      "up must not resolve the keyring from HOME while XDG_CONFIG_HOME is set"
    );
    assert.ok(code === 0 || code === 1, `up returned ${code}: ${message}`);
  } finally {
    reapRunnerWorker(fx);
    fx.dispose();
  }
});

test("r4s: every `remote` verb reaches the service with root, configDir and env", async () => {
  const fx = fixture();
  try {
    // `status` is the verb that must answer with all three without starting
    // anything: it reads the durable store, the kill flag and the latch.
    const status = asTerminal(() =>
      runCli(["remote", "status", "--root", fx.root], fx.streams, { env: fx.env })
    );
    const code = await status;
    const message = fx.read();
    assert.equal(code, 0, `status must answer; got ${code}: ${message}`);
    const report = JSON.parse(message);
    assert.equal(report.verb, "status");
    assert.equal(report.ok, true);
    // The kill flag lives under `{root}/remote-control`; the keyring under
    // `configDir`. Both are reported from the same option object, so a status
    // that lost `configDir` would answer here with no runner view at all.
    assert.ok(report.status !== undefined, "status must carry the durable report");
    assert.ok(
      typeof report.status.runner === "object" || typeof report.status.runner === "string",
      `status must report the runner: ${JSON.stringify(report.status)}`
    );

    // `off` goes through the async path (`runRemoteSessionVerb`), which is the
    // one that used to receive only `root`.
    const offOut = [];
    const offErr = [];
    const offCode = await runRemoteSessionVerb(
      "off",
      ["remote", "off", "r4s-no-such-session", "--root", fx.root],
      {},
      { stdout: { write: (c) => void offOut.push(String(c)) }, stderr: { write: (c) => void offErr.push(String(c)) } },
      { env: fx.env, configDir: fx.configDir }
    );
    const offMessage = offOut.join("") + offErr.join("");
    // A session that does not exist is refused by the native inventory, which
    // only answers once the verb has a config dir to read the exclusions from.
    assert.equal(offCode, 1, `off must refuse an unknown session; got ${offCode}: ${offMessage}`);
    assert.match(offMessage, /off/, `got: ${offMessage}`);
    assert.ok(
      !offMessage.includes("async-required"),
      `off must run the async path, not defer to it: ${offMessage}`
    );
  } finally {
    fx.dispose();
  }
});

test("r4s: no remote verb writes into an unconfigured HOME", async () => {
  const fx = fixture();
  try {
    for (const argv of [
      ["remote", "status", "--root", fx.root],
      ["remote", "down", "--root", fx.root]
    ]) {
      await asTerminal(() => runCli(argv, fx.streams, { env: fx.env }));
    }
    const homeEntries = readdirSync(fx.home);
    assert.deepEqual(
      homeEntries,
      [],
      `a remote verb created ${JSON.stringify(homeEntries)} under HOME while XDG_CONFIG_HOME was set`
    );
  } finally {
    fx.dispose();
  }
});

test("r4s: the production runner defaults are built from the CLI's own options", () => {
  const cliSource = readFileSync(new URL("../dist/cli.js", import.meta.url), "utf8");
  // The wiring must forward all three: a spread that drops `configDir` is the
  // defect this test exists for, and it is invisible from the outside until a
  // machine has both HOME/.config and XDG_CONFIG_HOME.
  assert.match(cliSource, /configDir/, "cli.ts must pass configDir to the remote verbs");
  const runnerSource = readFileSync(
    new URL("../dist/runtime/remote-agent/cli-up-runner.js", import.meta.url),
    "utf8"
  );
  assert.match(
    runnerSource,
    /createStaticTrunkContractProvider/,
    "cli-up-runner must build the production contract provider"
  );
  assert.match(
    runnerSource,
    /createWebSocketTrunkConnector/,
    "cli-up-runner must build the production trunk connector"
  );
});
