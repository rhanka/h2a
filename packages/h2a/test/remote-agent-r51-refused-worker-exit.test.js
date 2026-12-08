import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// REVUE DELTA PR #691, tour 3, "point de contrôle 1" -- the `process.exit(1)`
// point. `runRemoteRunnerWorkerCli` used to answer a refused startup with
// `process.exitCode = 1; return 1;`, which only sets the code the process will
// use WHEN IT EXITS. Nothing made it exit:
//
// - `installRunnerWorkerLifetimeDeadline` is deliberately NOT unref'd, so it
//   alone holds the loop open for the full two-hour ceiling;
// - once the control server has been closed and the record removed, the refusal
//   has no observable effect left.
//
// The result is the failure mode this branch was opened for: a refused worker
// that stays alive for two hours with the serving latch raised, no socket and no
// record -- unnameable by `down`, `kill` or `status`.
//
// The assertion is the OBSERVABLE the review asks for: the process is GONE.

const CLI_ENTRY = fileURLToPath(new URL("../dist/bin-heavy.js", import.meta.url));

function fixture() {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  const base = mkdtempSync(join(process.env.TMPDIR, "r51-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  for (const dir of [root, configHome, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return {
    base,
    root,
    configDir: join(configHome, "sentropic", "h2a"),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(base, "home"),
      TMPDIR: process.env.TMPDIR,
      XDG_CONFIG_HOME: configHome,
      // No keyring under this config dir: the worker's startup is refused by a
      // NAMED precondition, which is what makes it a clean refusal to observe.
      H2A_REMOTE_CONTROL: "1",
      H2A_ROOT: root
    },
    dispose: () => rmSync(base, { recursive: true, force: true })
  };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("r51: a refused worker exits at once instead of holding the loop for two hours", { timeout: 60_000 }, async () => {
  const fx = fixture();
  // The CLI is given an IPC channel so the worker reaches its own verdict
  // instead of stopping at the "not started by up" guard.
  const child = spawn(
    process.execPath,
    [CLI_ENTRY, "remote", "__runner-worker", "--root", fx.root, "--config-dir", fx.configDir],
    { stdio: ["ignore", "ignore", "ignore", "ipc"], env: { ...process.env, ...fx.env } }
  );
  try {
    assert.ok(child.pid !== undefined);
    const verdict = await new Promise((done) => {
      const timer = setTimeout(() => done({ kind: "timeout" }), 30_000);
      child.on("message", (message) => {
        if (message && typeof message === "object" && message.kind === "startup") {
          clearTimeout(timer);
          done(message);
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        done({ kind: "exit-before-verdict", code });
      });
    });
    assert.equal(verdict.kind, "startup", `the worker must report its verdict; got ${JSON.stringify(verdict)}`);
    assert.equal(verdict.ok, false, "this fixture has no keyring, so the startup is refused");
    // The verdict is out; the process must now be GONE, and quickly. A refused
    // worker that is still alive a few seconds later is the two-hour leak.
    const exit = await new Promise((done) => {
      const timer = setTimeout(() => done({ kind: "still-alive" }), 15_000);
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        done({ kind: "exit", code, signal });
      });
    });
    assert.equal(
      exit.kind,
      "exit",
      "a refused worker must exit on its own; a live one holds the loop for REMOTE_RUNNER_MAX_LIFETIME_MS"
    );
    assert.equal(exit.code, 1, `a refusal exits 1; got code ${String(exit.code)} signal ${String(exit.signal)}`);
    assert.equal(alive(child.pid), false, "the refused worker must not still own its pid");
  } finally {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    fx.dispose();
  }
});
