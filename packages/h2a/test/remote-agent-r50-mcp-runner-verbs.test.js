import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createLocalStore, createMcpServer } from "../dist/index.js";
import { generateDefaultKey } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/keyring";
import {
  killRunnerWorkerProcessGroup,
  readRemoteRunnerRecord,
  spawnRemoteRunnerWorker
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-control";

// REVUE DELTA PR #691, tour 3, D2. §2.3 names EIGHT surfaces, not four: "`down`
// and `kill` (CLI and local MCP tools)" and "`off {sid}` (CLI and MCP, §6)". The
// socket wiring lived only in `cli.ts`, so the three tools wrote durable state
// and then stopped:
//
// - `h2a_remote_kill` set the kill latch but left the runner, its trunk link and
//   its socket alive until the two-hour ceiling;
// - `h2a_remote_off` removed the store entry but never told the runner, which
//   kept publishing the session from its own catalogue;
// - `h2a_remote_status` reported the durable store with no live runner on top.
//
// Each test below therefore asserts the OBSERVABLE the review asks for: the
// tool's own result carries what the socket answered, and a worker that was
// alive before the call is gone or revoked after it.

// The CLI the worker re-executes, named EXPLICITLY: left to itself
// `spawnRemoteRunnerWorker` would fall back to `process.argv[1]`, which here is
// THIS FILE -- every worker would re-run this suite, and each generation would
// spawn the next.
const RUNNER_WORKER_ENTRY = fileURLToPath(new URL("../dist/bin-heavy.js", import.meta.url));

function fixture() {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  const base = mkdtempSync(join(process.env.TMPDIR, "r50-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  for (const dir of [root, configHome, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // The socket lives under a runtime ROOT and `sun_path` is 108 bytes: the root
  // must stay short enough that `<root>/h2a-remote-runner/<16 hex>/runner.sock`
  // fits, or the worker refuses before binding and this fixture proves nothing.
  // `$XDG_RUNTIME_DIR` when short enough, `/dev/shm` otherwise, never `/tmp`.
  const ROOT_BUDGET = 90;
  let runtimeDir;
  for (const candidate of [process.env.XDG_RUNTIME_DIR, "/dev/shm"]) {
    if (typeof candidate !== "string" || !candidate.startsWith("/")) continue;
    if (candidate.length > ROOT_BUDGET) continue;
    const dir = join(candidate, `r50-${process.pid}-${Date.now().toString(36)}`);
    if (dir.length > ROOT_BUDGET) continue;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      runtimeDir = dir;
      break;
    } catch {
      // next candidate
    }
  }
  assert.ok(runtimeDir !== undefined, "Supply a writable short XDG_RUNTIME_DIR");
  assert.ok(runtimeDir.length <= ROOT_BUDGET, `the runtime root must fit sun_path: ${runtimeDir}`);
  return {
    base,
    root,
    runtimeDir,
    configDir: join(configHome, "sentropic", "h2a"),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(base, "home"),
      TMPDIR: process.env.TMPDIR,
      XDG_CONFIG_HOME: configHome,
      XDG_RUNTIME_DIR: runtimeDir,
      H2A_ROOT: root,
      H2A_REMOTE_CONTROL: "1",
      H2A_REMOTE_SHARE_MODE: "opt-in",
      // The worker refuses before serving without an enrolment AND a node
      // identity (`requires-enrolment`, `requires-node-key`), and a refused
      // worker publishes no record -- which would make every test below pass
      // for the wrong reason. These four make the trunk reachable in NAME
      // only: nothing here dials, so `running` stays false.
      H2A_REMOTE_MESH_ID: "r50-mesh",
      H2A_REMOTE_TENANT_ID: "r50-tenant",
      H2A_REMOTE_ENDPOINT: "wss://r50.example/trunk/v1",
      H2A_REMOTE_ENROLMENT_REF: "r50-enrolment"
    },
    dispose: () => {
      rmSync(base, { recursive: true, force: true });
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  };
}

/**
 * Run `fn` with the process env the CLI-era tools read, restored afterwards.
 *
 * The runtime root has to be part of it: `remoteRunnerSocketPath` falls back to
 * `process.env` for its BASE when a caller passes no `env`, and the tools under
 * test resolve their own `configDir` from `XDG_CONFIG_HOME`. Both come from the
 * same place, so the fixture sets both here and nowhere else.
 */
function withEnv(env, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, previous] of saved) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
}

/**
 * A live DETACHED worker, and the fixture's runtime root installed for it.
 *
 * The worker is SPAWNED, which is the only path production has: `up` goes
 * through `startRemoteUpInProcess` -> `spawnRemoteRunnerWorker` -> a separate
 * `h2a remote __runner-worker` process. An earlier draft of this test called
 * `startRemoteRunnerWorker` IN THIS PROCESS instead, and that shortcut is what
 * made it impossible to run: the record then published `process.pid`, so the
 * `kill` under test resolved "the runner" to the test process and SIGKILLed the
 * test runner itself (TAP stopped at 137).
 *
 * The pid is therefore asserted to be a THIRD process before anything is
 * signalled: tests in this repository never signal a published pid without
 * first checking that it is neither `process.pid` nor `process.ppid`.
 */
async function startWorker(fx) {
  const keyring = generateDefaultKey({ env: fx.env });
  assert.equal(keyring.ok, true, `the fixture must own a node identity: ${JSON.stringify(keyring)}`);
  const spawned = await spawnRemoteRunnerWorker({
    root: fx.root,
    configDir: fx.configDir,
    env: fx.env,
    entry: RUNNER_WORKER_ENTRY
  });
  assert.equal(spawned.ok, true, `the fixture must host a worker: ${JSON.stringify(spawned)}`);
  const record = recordOf(fx);
  assert.ok(record !== null, "a worker that reported ok must have published its record");
  assert.equal(record.pid, spawned.pid, "the record must name the worker that reported");
  for (const forbidden of [
    ["this test process", process.pid],
    ["the test runner's parent", process.ppid]
  ]) {
    assert.notEqual(
      record.pid,
      forbidden[1],
      `the published runner pid must not be ${forbidden[0]}; got ${record.pid}`
    );
  }
  return { ...spawned, record };
}

function recordOf(fx) {
  return readRemoteRunnerRecord({ configDir: fx.configDir, env: fx.env });
}

/**
 * Reap the worker this fixture started, and never this process.
 *
 * The guard is the same rule the product now enforces (`refuseSelfSignal`): a
 * test that reaps blindly is a test that can kill its own runner. A `null`
 * record means the verb under test already reaped it, which is the good case.
 */
function reapWorker(fx, started) {
  for (const pid of [started?.record?.pid, recordOf(fx)?.pid]) {
    if (pid === undefined || pid === null) continue;
    if (pid === process.pid || pid === process.ppid) continue;
    killRunnerWorkerProcessGroup(pid);
  }
}

/**
 * Call one tool the way the MCP transport does, and unwrap the envelope.
 *
 * Over the wire a tool result is `{ content: [{ type: "text", text }] }` with
 * the payload JSON-encoded in that one text block (stdio.ts:457-465). Asserting
 * on the envelope is the only way a test can see what the caller really gets.
 */
async function callTool(fx, name, args) {
  const store = createLocalStore({ root: fx.root });
  const server = createMcpServer({ root: fx.root, store });
  const result = await withEnv(fx.env, () => Promise.resolve(server.callTool(name, args)));
  assert.equal(
    result.isError,
    undefined,
    `tool ${name} returned an error envelope: ${JSON.stringify(result)}`
  );
  return plainPayloadOf(result);
}

/**
 * The payload a stdio client receives, decoded.
 *
 * `callTool` is the PROGRAMMATIC entry: it hands back the structured result the
 * handler returned. The stdio transport is what serialises it into
 * `{ content: [{ type: "text", text: JSON.stringify(payload) }] }`
 * (stdio.ts:457-465). This helper applies exactly that last step so every
 * assertion below runs on the object a client parses -- including the remote
 * verbs whose payload is now nested (`runner.response`, `runnerRevoke`), which
 * a flat `content` array would have flattened away.
 */
function plainPayloadOf(result) {
  if (Array.isArray(result?.content)) {
    return JSON.parse(result.content.map((entry) => entry.text ?? "").join(""));
  }
  return JSON.parse(JSON.stringify(result));
}

test("r50 D2: h2a_remote_status carries what the worker answered", async () => {
  const fx = fixture();
  const started = await startWorker(fx);
  try {
    // A worker that published no record has no control channel at all, so the
    // premise of this test would be missing: its refusal is the failure.
    assert.ok(recordOf(fx) !== null, `the fixture must host a worker: ${JSON.stringify(started)}`);

    const result = await callTool(fx, "h2a_remote_status", {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.verb, "status");
    // The tool's result must carry the RUNNER's own answer, not only the durable
    // store. This fixture enrols a NAME and dials nothing, so `running` stays
    // true while the link is idle -- but the answer itself is the socket's, and
    // it names the worker that gave it.
    assert.ok(result.runner !== undefined, "status must combine the store with the runner's own answer");
    assert.equal(result.runner.response?.ok, true, JSON.stringify(result.runner));
    assert.equal(result.runner.response?.op, "status");
    assert.equal(result.runner.response?.runnerId, recordOf(fx).runnerId);
    assert.equal(result.runner.response?.pid, recordOf(fx).pid);
  } finally {
    reapWorker(fx, started);
    fx.dispose();
  }
});

test("r50 D2: with no worker at all, status still answers and names no runner", async () => {
  const fx = fixture();
  try {
    // The absence of a runner is a STATE, not an error: `down`, `kill` and
    // `status` are the verbs an operator runs when something has gone wrong.
    const result = await callTool(fx, "h2a_remote_status", {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.runner, { response: null });
  } finally {
    fx.dispose();
  }
});

test("r50 D2: h2a_remote_kill reaches the detached worker, not only the latch", async () => {
  const fx = fixture();
  const started = await startWorker(fx);
  try {
    const result = await callTool(fx, "h2a_remote_kill", {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.verb, "kill");
    // `via: "socket"` is the assertion the review names: the worker answered
    // its own stop request, so nothing was left for the fallback signal.
    assert.ok(result.runner !== undefined, "kill must report how the runner was reached");
    assert.equal(result.runner.via, "socket", JSON.stringify(result.runner));
    assert.equal(result.runner.stopped, true);
  } finally {
    reapWorker(fx, started);
    fx.dispose();
  }
});

test("r50 D2: h2a_remote_off revokes the session on the runner", async () => {
  const fx = fixture();
  const started = await startWorker(fx);
  try {
    // `off {sid}` is refused before anything is revoked unless the target is a
    // CANONICAL catalogue sid (`wire-ids.ts`: `[np]-` + 32 hex), so a readable
    // label would have tested the refusal instead of the revoke.
    const sid = `n-${"0".repeat(32)}`;
    const result = await callTool(fx, "h2a_remote_off", { session: sid });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.verb, "off");
    // D2's own claim: the runner is TOLD, and its answer is reported. Before
    // this change there was no `runnerRevoke` field at all -- the tool removed
    // the durable entry and let the worker keep publishing the session.
    //
    // The worker's answer is `acked: true`, and it is now the DURABLE ack as
    // well: the runner starts a `createShareRevocationController` over its
    // bridge (`up-runner.ts`, `terminalBridge`), so the signal is answered
    // instead of merely written. Measured before that wiring: the signal
    // appeared and `revoke-agents/default.json` never did, so every `off`
    // against a live worker said `committed-cleanup-unconfirmed` and the latch
    // protected it. With the controller running the cleanup IS confirmed, and
    // asserting the unconfirmed outcome here would now be asserting a
    // regression.
    assert.ok(result.runnerRevoke !== undefined, "off must tell the runner, and report its answer");
    assert.equal(result.runnerRevoke.acked, true, JSON.stringify(result.runnerRevoke));
    assert.equal(result.runnerRevoke.stoppedRunner, false, "an ack is not a stop");
    assert.equal(result.enforcement, "committed", JSON.stringify(result));
  } finally {
    reapWorker(fx, started);
    fx.dispose();
  }
});
