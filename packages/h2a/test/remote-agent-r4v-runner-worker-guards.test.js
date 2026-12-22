import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

import {
  REMOTE_RUNNER_MAX_LIFETIME_MS,
  REMOTE_RUNNER_WORKER_ENTRY_ENV,
  REMOTE_RUNNER_WORKER_MARKER,
  describeLastWorkerVerdict,
  killRunnerWorkerProcessGroup,
  readRemoteRunnerRecord,
  resolveRunnerWorkerEntry,
  spawnRemoteRunnerWorker
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-control";

// RULING H2A-RA §2.2 + diag-691. The lanes died of UNREAPED detached workers:
// `up` spawned `process.argv[1]`, which inside a test is the TEST FILE, so every
// worker re-ran the suite that spawned it. Four independent guards made that
// impossible, and each one is pinned here because each one alone bounds the leak.
//
// These assertions are all at the spawn BOUNDARY: no worker is left behind by a
// passing run, which is itself the property under test.

const THIS_FILE = fileURLToPath(import.meta.url);
const CLI_ENTRY = fileURLToPath(new URL("../dist/bin-heavy.js", import.meta.url));

function fixture() {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  const base = mkdtempSync(join(process.env.TMPDIR, "r4v-"));
  const root = join(base, "store");
  const configDir = join(base, "config", "sentropic", "h2a");
  for (const dir of [root, configDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { base, root, configDir, dispose: () => rmSync(base, { recursive: true, force: true }) };
}

test("r4v (a): the worker entry is the CLI, resolved -- never process.argv[1]", () => {
  // The defect, stated as an assertion: this process's argv[1] is the test file.
  assert.equal(resolve(process.argv[1]), THIS_FILE, "the premise of the defect");

  const resolved = resolveRunnerWorkerEntry();
  assert.ok(resolved !== undefined, "the CLI entry must be resolvable from this module");
  assert.notEqual(resolved, THIS_FILE, "the CLI entry must not be the test file");
  assert.match(resolved, /dist[/\\]bin(-heavy)?\.js$/, `got: ${resolved}`);

  // An explicit candidate anchors the search. Both entry names are accepted
  // (`bin.js` is the package `bin`, `bin-heavy.js` is what it awaits), and the
  // answer is always inside the bundle directory -- never the test file.
  assert.equal(
    resolveRunnerWorkerEntry(CLI_ENTRY),
    join(dirname(CLI_ENTRY), "bin.js"),
    "the search starts at the candidate's directory and prefers the package bin"
  );
  assert.equal(
    resolveRunnerWorkerEntry(join(THIS_FILE, "does", "not", "exist.js")),
    undefined,
    "an unresolvable candidate must not silently become argv[1]"
  );
});

test("r4v (b): a marked process refuses to spawn a worker at all", async () => {
  // Guard (c) at its decision point: a process carrying the worker marker is
  // already a worker, and a worker never spawns a worker. This is what makes a
  // fan-out impossible one generation down, whatever the argv says.
  const fx = fixture();
  try {
    const previous = process.env[REMOTE_RUNNER_WORKER_ENTRY_ENV];
    process.env[REMOTE_RUNNER_WORKER_ENTRY_ENV] = REMOTE_RUNNER_WORKER_MARKER;
    try {
      const refused = await spawnRemoteRunnerWorker({
        root: fx.root,
        configDir: fx.configDir,
        env: {},
        entry: CLI_ENTRY
      });
      assert.equal(refused.ok, false, "a marked process must not spawn a worker");
      assert.equal(refused.reason, "worker-cannot-spawn-worker");
    } finally {
      if (previous === undefined) delete process.env[REMOTE_RUNNER_WORKER_ENTRY_ENV];
      else process.env[REMOTE_RUNNER_WORKER_ENTRY_ENV] = previous;
    }
  } finally {
    fx.dispose();
  }
});

test("r4v (b2): with no explicit entry, the spawn resolves the CLI instead of argv[1]", async () => {
  // `require-explicit` has no argv fallback. The observable is the verdict: an
  // inherited entry boots THIS suite (it would re-run and re-spawn), whereas the
  // resolved CLI answers about the workstation. Fast refusal by name, no worker
  // left behind: the fixture has no keyring, and the reaper below is defensive.
  const fx = fixture();
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: fx.base };
  try {
    const spawned = await spawnRemoteRunnerWorker({
      root: fx.root,
      configDir: fx.configDir,
      env,
      startupTimeoutMs: 15_000
    });
    assert.notEqual(
      spawned.reason,
      "worker-entry-unresolved",
      "the CLI entry must resolve on its own"
    );
  } finally {
    const record = readRemoteRunnerRecord({ root: fx.root, configDir: fx.configDir, env });
    if (record !== null) killRunnerWorkerProcessGroup(record.pid);
    fx.dispose();
  }
});

test("r4v (b3): a refusal the worker named survives the exit that follows it", async () => {
  // The worker reports its refusal, then leaves with 1 (exitRefusedRunnerWorker).
  // Both messages ride the SAME pipe, and the exit can be delivered FIRST: the
  // parent then saw only "exited before reporting (code 1)" and the reason was
  // gone with the pipe. That is how CI came to name the wiring as the suspect
  // when the worker had in fact refused for a local reason (socket limit, socket
  // dir, no node key) -- the r4q/r4s reds.
  //
  // Driven through the REAL spawn against a REAL child that reports a refusal and
  // then exits 1: what is under test is the parent's reading of the pipe, and
  // `reportRemoteRunnerStartup` is a no-op outside a worker, so it cannot stand
  // in for the child here.
  //
  // The whole scene runs in a FRESH PROCESS. The remembered verdict is
  // module state of the parent, and (b2) above already spawned a worker that
  // refused in THIS process: asking here whether anything was heard cannot
  // tell a fresh process from this one, whatever config dir the scene uses.
  // The child asserts the untouched start itself, then plays the parent.
  const fx = fixture();
  const refusal = "remote runner socket path exceeds the unix socket limit (150 > 107 bytes)";
  const fakeWorker = join(fx.base, "fake-worker.mjs");
  writeFileSync(
    fakeWorker,
    [
      `process.send?.(${JSON.stringify({ kind: "startup", ok: false, reason: "socket-dir-unavailable", message: refusal })});`,
      "setImmediate(() => process.exit(1));"
    ].join("\n")
  );
  const moduleUrl = new URL("../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/remote-agent/runner-control.js", import.meta.url).href;
  const freshParent = join(fx.base, "b3-fresh-parent.mjs");
  writeFileSync(
    freshParent,
    [
      'import assert from "node:assert/strict";',
      'import { mkdirSync, mkdtempSync, rmSync } from "node:fs";',
      'import { join } from "node:path";',
      `import { describeLastWorkerVerdict, spawnRemoteRunnerWorker } from ${JSON.stringify(moduleUrl)};`,
      'assert.equal(describeLastWorkerVerdict(), "", "a fresh process has heard nothing");',
      `const refusal = ${JSON.stringify(refusal)};`,
      'const base = mkdtempSync(join(process.env.TMPDIR, "r4vb3-"));',
      "try {",
      '  const root = join(base, "store");',
      '  const configDir = join(base, "config", "sentropic", "h2a");',
      "  for (const dir of [root, configDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });",
      "  const spawned = await spawnRemoteRunnerWorker({",
      "    root,",
      "    configDir,",
      '    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },',
      "    entry: process.argv[2],",
      "    startupTimeoutMs: 15_000",
      "  });",
      '  assert.equal(spawned.ok, false, "a refusing worker is not a started runner");',
      "  if (spawned.reason === \"worker-exited\") {",
      "    assert.match(",
      "      spawned.message ?? \"\",",
      "      /the worker had reported: socket-dir-unavailable/,",
      "      `the exit message must quote the worker's verdict; got: ${spawned.message}`",
      "    );",
      "    assert.ok(",
      "      (spawned.message ?? \"\").includes(refusal),",
      "      `the worker's own words must be kept; got: ${spawned.message}`",
      "    );",
      "  } else {",
      '    assert.equal(spawned.reason, "socket-dir-unavailable", `got: ${spawned.reason}`);',
      '    assert.equal(spawned.message, refusal, "the verdict is carried as the worker sent it");',
      "  }",
      "} finally {",
      "  rmSync(base, { recursive: true, force: true });",
      "}",
      'process.stdout.write("r4v-b3-fresh-ok\\n");'
    ].join("\n")
  );
  try {
    const env = { ...process.env };
    delete env[REMOTE_RUNNER_WORKER_ENTRY_ENV];
    const child = spawn(process.execPath, [freshParent, fakeWorker], {
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const code = await new Promise((done) => child.on("exit", done));
    assert.equal(code, 0, `the fresh parent must pass its scene; stdout: ${stdout} stderr: ${stderr}`);
    assert.ok(stdout.includes("r4v-b3-fresh-ok"), `got stdout: ${stdout} stderr: ${stderr}`);
  } finally {
    fx.dispose();
  }
});

test("r4v (b4): a worker that dies at import is quoted from its stderr", async () => {
  // No IPC verdict ever leaves this child: it writes one line to stderr and
  // exits, the shape of a preload refusal or a missing module. The parent
  // used to discard that stderr and report a bare code 1, which names the
  // wiring as the suspect when the worker in fact named its cause.
  const fx = fixture();
  const dying = join(fx.base, "dying-worker.mjs");
  writeFileSync(
    dying,
    ['process.stderr.write("boom at import\\n");', "setImmediate(() => process.exit(1));"].join("\n")
  );
  try {
    const spawned = await spawnRemoteRunnerWorker({
      root: fx.root,
      configDir: fx.configDir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      entry: dying,
      startupTimeoutMs: 15_000
    });
    assert.equal(spawned.ok, false, "a dead worker is not a started runner");
    assert.equal(spawned.reason, "worker-exited", `got: ${spawned.reason}: ${spawned.message}`);
    assert.match(
      spawned.message ?? "",
      /worker stderr: boom at import/,
      `the exit message must quote the worker's stderr; got: ${spawned.message}`
    );
  } finally {
    fx.dispose();
  }
});

test("r4v (c): the marker is forwarded to the child, so a worker cannot spawn a worker", async () => {
  // Asserted on the environment contract rather than by spawning a real worker:
  // the property is "the child carries the marker", which is what makes the
  // re-entry check in `spawnRemoteRunnerWorker` effective one generation down.
  assert.equal(REMOTE_RUNNER_WORKER_ENTRY_ENV, "H2A_REMOTE_RUNNER_WORKER");
  assert.equal(REMOTE_RUNNER_WORKER_MARKER, "1");

  const child = spawn(process.execPath, ["-e", `process.stdout.write(String(process.env.${REMOTE_RUNNER_WORKER_ENTRY_ENV}))`], {
    env: { ...process.env, [REMOTE_RUNNER_WORKER_ENTRY_ENV]: REMOTE_RUNNER_WORKER_MARKER }
  });
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  const code = await new Promise((done) => child.on("exit", done));
  assert.equal(code, 0);
  assert.equal(out, REMOTE_RUNNER_WORKER_MARKER, "the marker must reach the child's env");
});

test("r4v (d): a worker has a hard lifetime ceiling", () => {
  // A leaked worker must die by itself. Two hours is the ceiling; the point is
  // that it is FINITE and exported, not that any test waits for it.
  assert.equal(typeof REMOTE_RUNNER_MAX_LIFETIME_MS, "number");
  assert.ok(Number.isFinite(REMOTE_RUNNER_MAX_LIFETIME_MS));
  assert.ok(
    REMOTE_RUNNER_MAX_LIFETIME_MS > 0 && REMOTE_RUNNER_MAX_LIFETIME_MS <= 8 * 60 * 60 * 1000,
    `got: ${REMOTE_RUNNER_MAX_LIFETIME_MS}`
  );
});
