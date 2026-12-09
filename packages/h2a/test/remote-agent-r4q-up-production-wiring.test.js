import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runCli } from "../dist/cli.js";
import {
  killRunnerWorkerProcessGroup,
  readRemoteRunnerRecord
} from "../dist/runtime/remote-agent/runner-control.js";

// The CLI this suite spawns, named EXPLICITLY. `spawnRemoteRunnerWorker` used to
// re-execute `process.argv[1]`, which here is THIS FILE: every worker re-ran the
// suite, which spawned another worker, and the lane filled with detached
// processes nobody reaped.
const RUNNER_WORKER_ENTRY = fileURLToPath(new URL("../dist/bin-heavy.js", import.meta.url));

/**
 * Reap the worker this `up` started, INCLUDING its group.
 *
 * `detached: true` gives the worker its own process group, so neither a
 * `SIGTERM` to this process nor `kill(pid)` of a child we no longer track
 * reaches it. The published record is the only handle, and `kill(-pid)` is the
 * only kill that reaches the group.
 */
function reapRunnerWorker(fx) {
  const record = readRemoteRunnerRecord({
    root: fx.root,
    configDir: fx.configDir,
    env: fx.env
  });
  if (record === null) return;
  killRunnerWorkerProcessGroup(record.pid);
}

// REVUE DELTA PR #691, B.1, kept as a regression guard and UPDATED by RULING
// H2A-RA §1. `cli.ts` used to pass no connector, no contract and no catalogue to
// the runner, so `h2a remote up` on the production path could only answer
// `up-wiring-incomplete`.
//
// The ruling closes that: the trunk client (`createWebSocketTrunkConnector`),
// the catalogue projector (`createCatalogueProjector`) and the STATIC contract
// provider (`createStaticTrunkContractProvider`, trunk-contract.ts) all exist,
// and `productionUpWiring` builds all three from the CLI's own
// `{ root, configDir, env }`. What this test now pins is that the wiring is
// COMPLETE: the refusal that reaches the operator is about the workstation's
// state (no enrolment, no key), never about a piece of the runner.
//
// The gate is satisfied the way this repository already satisfies it in a test
// process: `defaultIsInteractive()` (service.ts:85) reads `process.stdin.isTTY`
// and `process.stdout.isTTY` LAZILY, at call time, so faking both for the
// duration of the call lets the CLI reach the runner. `options.ttys` is NOT a
// seam for this branch -- the CLI never forwards it to `runRemoteControlVerb`.
// This is the same thing `remote-agent-lh02.test.js:133` documents from the
// refusing side (a non-interactive CLI is refused, by design).


/** Run `fn` while this process looks like a terminal. */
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
  const base = mkdtempSync(join(process.env.TMPDIR, "r4q-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  for (const dir of [root, configHome, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // A SHORT runtime root, the way production has one: `sun_path` is 108 bytes
  // including the NUL, and the control socket spends most of that budget on the
  // base before the product adds its own directory. `$XDG_RUNTIME_DIR` when it
  // is short enough, `/dev/shm` otherwise -- never `/tmp`, which this repository
  // forbids in product code (`NO_HOST_TEMP_POLICY`).
  let runtimeDir;
  for (const candidate of [process.env.XDG_RUNTIME_DIR, "/dev/shm"]) {
    if (typeof candidate !== "string" || !candidate.startsWith("/")) continue;
    if (candidate.length > 30) continue;
    const dir = join(candidate, `h2a-r4q-${process.pid}-${Date.now().toString(36)}`);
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
      HOME: join(base, "home"),
      TMPDIR: process.env.TMPDIR,
      XDG_CONFIG_HOME: configHome,
      // The worker binds its control socket under `socketRuntimePath(env)`,
      // which reads XDG_RUNTIME_DIR from THIS env -- not from the process env it
      // was started with. Without it the socket lands in `/run/user/<uid>`,
      // which the sandbox mounts read-only, and `up` refuses before serving.
      XDG_RUNTIME_DIR: runtimeDir,
      H2A_ROOT: root,
      H2A_REMOTE_CONTROL: "1",
      H2A_REMOTE_SHARE_MODE: "opt-in",
      H2A_REMOTE_MESH_ID: "r4q-mesh",
      H2A_REMOTE_TENANT_ID: "r4q-tenant",
      H2A_REMOTE_ENDPOINT: "wss://r4q.example/trunk/v1",
      H2A_REMOTE_ENROLMENT_REF: "r4q-enrolment"
    },
    streams: {
      stdout: { write: (chunk) => void out.push(String(chunk)) },
      stderr: { write: (chunk) => void err.push(String(chunk)) },
      cwd: () => base
    },
    read: () => `${out.join("")}${err.join("")}`,
    dispose: () => rmSync(base, { recursive: true, force: true })
  };
}

test("B.1 the production `h2a remote up` supplies every piece, so no refusal names the wiring", async () => {
  const fx = fixture();
  try {
    const code = await asTerminal(() =>
      runCli(["remote", "up", "--root", fx.root, "--confirm", "up"], fx.streams, {
        env: fx.env,
        // The worker re-executes THIS entry. Left to itself it would re-execute
        // `process.argv[1]`, which in this process is the test file: one worker
        // per generation, each one re-running this suite.
        runnerWorkerEntry: RUNNER_WORKER_ENTRY
      })
    );
    const message = fx.read();
    // The terminal gate is behind us: what answers now is the runner.
    assert.ok(
      !message.includes("typed confirmation"),
      `the CLI must reach the runner, not the gate; got: ${message}`
    );
    // RULING H2A-RA §1: none of the four pieces is missing any more.
    for (const piece of [
      "trunk transport",
      "static contract provider",
      "catalogue source",
      "catalogue projector"
    ]) {
      assert.ok(
        !message.includes(piece),
        `the production path must supply the ${piece}; got: ${message}`
      );
    }
    assert.ok(
      !message.includes("up-wiring-incomplete"),
      "the wiring is complete, so up-wiring-incomplete must be unreachable; got: " + message
    );
    // What is left is the workstation's own state, named exactly.
    assert.match(message, /requires-enrolment|requires-node-key/, `got: ${message}`);
    assert.equal(code, 1, `a refusal exits 1; got ${code} for: ${message}`);
  } finally {
    reapRunnerWorker(fx);
    fx.dispose();
  }
});
