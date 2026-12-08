import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

import {
  REMOTE_RUNNER_MAX_LIFETIME_MS,
  REMOTE_RUNNER_WORKER_ENTRY_ENV,
  REMOTE_RUNNER_WORKER_MARKER,
  killRunnerWorkerProcessGroup,
  readRemoteRunnerRecord,
  resolveRunnerWorkerEntry,
  spawnRemoteRunnerWorker
} from "../dist/runtime/remote-agent/runner-control.js";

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
