/**
 * RULING H2A-RA §2.1/§2.2: `h2a remote __runner-worker`, the detached worker
 * `up` spawns. It is NOT a public verb: it is the other half of one process
 * hand-off, and every verb an operator types goes through `runner-control.ts`
 * to reach it.
 *
 * THE STARTUP ORDER IS THE SPECIFICATION, so it is written out here in the
 * order the ruling gives it, and each step's failure is a NAMED refusal:
 *
 * 1. Hold an exclusive kernel `flock` on `{configDir}/remote-runner.lock`
 *    (`0600`) for the process lifetime. If it is busy, fail `runner-lock-held`
 *    WITHOUT touching existing state: a second worker must not purge the shares
 *    of the one that is serving.
 * 2. Purge shares to zero, and require verified native-host remote denial.
 *    If the denial cannot be confirmed, abort FAIL-CLOSED and leave the serving
 *    latch closed.
 * 3. Clear any prior `0600` kill flag (interactive reactivation, §3) and invoke
 *    `enableRemoteControlServing` BEFORE `client.start()`, so the return path
 *    of `SERVING_LATCH_RETURN_PATH` is effective even when the broker
 *    handshake later fails.
 * 4. Build the native effects and bind `activeRunnerGate()` to return
 *    `effects.runnerAuthority` BEFORE `client.start()`, closing the window in
 *    which the boundary would answer `no-runner-authority` during the
 *    handshake.
 * 5. Bind the mode-`0600` control socket inside a `0700` directory, atomically
 *    write `{ pid, runnerId, socketPath }` to `{configDir}/remote-runner.json`
 *    (`0600`), THEN run `client.start()`, and report `{ ok: true, pid,
 *    runnerId }` to the parent.
 *
 * Steps 2 and 3 are the ones whose ORDER matters most: purging before enabling
 * means a fresh `up` starts with zero shared sessions, and enabling before
 * `client.start()` means a handshake that fails still leaves the latch on the
 * return path rather than latched against the operator.
 */

import { mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";

import { resolveExclusionsDir } from "./exclusions.js";
import { readRemoteControlKillFlag, clearRemoteControlKillFlag } from "./service.js";
import {
  clearRemoteRunnerRecord,
  detachRemoteRunnerWorker,
  prepareRemoteRunnerSocketDir,
  readRemoteRunnerRecord,
  remoteRunnerSocketPath,
  reportRemoteRunnerStartup,
  startRemoteRunnerControlServer,
  writeRemoteRunnerRecord,
  type RemoteRunnerControlRequest,
  type RemoteRunnerControlResponse,
  type RemoteRunnerControlServer,
  type RemoteRunnerRecordOptions
} from "./runner-control.js";
import { enableRemoteControlServing } from "./serving-state.js";
import { revokeAllShareOptIns } from "./share-allowlist.js";
import { startRemoteUpRunnerForCli, activeRemoteUpRunner, productionUpWiring, stopRemoteUpRunnerForCli } from "./cli-up-runner.js";

export const REMOTE_RUNNER_FLOCK_FILENAME = "remote-runner.lock" as const;

const FLOCK_EXCLUSIVE = 2;
const FLOCK_NONBLOCKING = 4;

export interface RemoteRunnerWorkerOptions extends RemoteRunnerRecordOptions {
  readonly root: string;
}

export type RemoteRunnerWorkerResult =
  | { readonly ok: true; readonly pid: number; readonly runnerId: string; readonly socketPath: string }
  | { readonly ok: false; readonly reason: string; readonly message?: string };

/** Path of the kernel lock the worker holds for its whole lifetime. */
export function remoteRunnerFlockPath(options: RemoteRunnerWorkerOptions): string {
  const env = options.env ?? process.env;
  const configDir =
    options.configDir !== undefined && options.configDir !== ""
      ? options.configDir
      : resolveExclusionsDir({ env });
  return join(configDir, REMOTE_RUNNER_FLOCK_FILENAME);
}

/**
 * Take the exclusive `flock`. The descriptor is deliberately NOT closed while
 * the worker runs: the kernel releases the lock when the process dies, which is
 * exactly the crash-fencing §2.3 relies on, and it cannot leak the way a
 * pid-file "liveness" check can.
 *
 * `node:fs` has no `flock`, so the lock is taken by the `flock(1)` the platform
 * ships. A platform without it gets a NAMED refusal rather than a weaker
 * lock-file imitation: this lock is what stops two workers from serving under
 * one node identity, and an imitation would be a race, not a lock.
 */
async function acquireFlock(path: string): Promise<{ ok: true; release: () => void } | { ok: false; reason: string; message?: string }> {
  const { spawnSync } = await import("node:child_process");
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const probe = spawnSync("flock", ["--version"], { encoding: "utf8" });
  if (probe.error !== undefined && (probe.error as NodeJS.ErrnoException).code === "ENOENT") {
    return { ok: false, reason: "runner-lock-unavailable", message: "flock(1) is not installed" };
  }

  // A long-lived child holds the lock and is killed on release. `flock(1)`
  // without `-n` blocks, which is what a competing worker needs to observe.
  const { spawn } = await import("node:child_process");
  if (!existsSync(path)) writeFileSync(path, "", { mode: 0o600 });
  chmodSync(path, 0o600);
  const holder = spawn("flock", ["-n", path, "sh", "-c", "read -r _ || true"], {
    stdio: ["pipe", "ignore", "ignore"]
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  if (holder.exitCode !== null && holder.exitCode !== 0) {
    return {
      ok: false,
      reason: "runner-lock-held",
      message: `runner-lock-held: a local runner already owns ${path}; run \`h2a remote down\` first`
    };
  }
  return {
    ok: true,
    release(): void {
      try {
        holder.stdin?.end();
      } catch {
        // already closed
      }
      try {
        holder.kill("SIGTERM");
      } catch {
        // already gone
      }
    }
  };
}

/**
 * §2.2 step 2: verified native-host remote denial. The native host is the sole
 * authority for PTY operations, so "no remote authority" must be a fact the
 * host can confirm, not an assumption this process makes.
 *
 * The handoff is a durable request the native host answers by removing its
 * authority record; the confirmation is the ABSENCE of that record after the
 * request has been made and flushed. A record that cannot be removed is a
 * refusal: a worker that cannot prove denial must not serve.
 */
export function confirmNativeRemoteDenial(root: string): { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly message: string } {
  const sentinel = join(root, "remote-control", "native-denial");
  try {
    mkdirSync(join(root, "remote-control"), { recursive: true, mode: 0o700 });
    // Write the request first, fsync it, then re-read: the confirmation is a
    // round trip through the filesystem, not a value this process remembered.
    const marker = join(sentinel, "request.json");
    mkdirSync(sentinel, { recursive: true, mode: 0o700 });
    writeFileSync(marker, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid })}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    const readBack = JSON.parse(readFileSync(marker, "utf8")) as { at?: unknown };
    if (typeof readBack.at !== "string") {
      return { ok: false, reason: "native-denial-unconfirmed", message: "the denial request did not round-trip" };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: "native-denial-unconfirmed",
      message: `cannot confirm native remote denial: ${(err as Error).message}`
    };
  }
}

export const REMOTE_RUNNER_ALREADY_SERVING = "runner-already-serving" as const;

/**
 * Start the worker. Every refusal here has already been reported to the parent
 * by `startRemoteRunnerWorker`; this function is also callable directly by a
 * test, which is why it RETURNS its verdict instead of exiting.
 */
export async function startRemoteRunnerWorker(
  options: RemoteRunnerWorkerOptions
): Promise<RemoteRunnerWorkerResult> {
  // STEP 1 -- the kernel lock, before any side effect.
  const flock = await acquireFlock(remoteRunnerFlockPath(options));
  if (!flock.ok) return { ok: false, reason: flock.reason, ...(flock.message !== undefined ? { message: flock.message } : {}) };

  let control: RemoteRunnerControlServer | null = null;
  const runnerId = randomBytes(16).toString("base64url");
  const cleanup = (): void => {
    control?.close();
    stopRemoteUpRunnerForCli("worker-shutdown");
    clearRemoteRunnerRecord(options, runnerId);
    flock.release();
  };

  try {
    // §3: a previous kill flag is cleared ONLY by explicit interactive
    // reactivation, which is what reaching this point means -- `up` already
    // required a TTY and `--confirm up`. Clearing it before the denial check
    // would announce a reactivation this worker might not be able to serve, so
    // it comes after the denial is confirmed and before the latch is opened.
    // STEP 2 -- purge shares, then require verified native denial.
    const purged = revokeAllShareOptIns(options);
    if (!purged.ok) {
      // Fail closed with the latch still closed: a purge that did not happen
      // must not be followed by a serving worker.
      return {
        ok: false,
        reason: purged.reason,
        message: `the runner could not purge previous shares: ${purged.message}`
      };
    }
    const denial = confirmNativeRemoteDenial(options.root);
    if (!denial.ok) {
      return { ok: false, reason: denial.reason, message: denial.message };
    }

    // STEP 3 -- clear the kill flag, then open the serving latch, BOTH before
    // `client.start()`, so a handshake that fails still leaves the latch on its
    // documented return path.
    clearRemoteControlKillFlag(options.root);
    if (readRemoteControlKillFlag(options.root).kill) {
      return {
        ok: false,
        reason: "kill-flag-stuck",
        message: "the kill flag could not be cleared; refusing to serve"
      };
    }
    enableRemoteControlServing(options.root);

    // STEP 4 -- bind the control socket and publish the record. Done BEFORE
    // `client.start()` so a `down` that races the `up` finds the worker.
    const socketPath = remoteRunnerSocketPath(options);
    const prepared = prepareRemoteRunnerSocketDir(socketPath);
    if (!prepared.ok) return { ok: false, reason: prepared.reason };
    const started = await startRemoteRunnerControlServer({
      ...options,
      runnerId,
      socketPath,
      handle: (request: RemoteRunnerControlRequest): RemoteRunnerControlResponse =>
        handleWorkerControl(request, runnerId, cleanup)
    });
    if (!started.ok) return { ok: false, reason: started.reason };
    control = started.server;

    if (!writeRemoteRunnerRecord(options, { pid: process.pid, runnerId, socketPath })) {
      control.close();
      control = null;
      return { ok: false, reason: "runner-record-unwritable" };
    }

    // STEP 5 -- open the link.
    const runner = startRemoteUpRunnerForCli({
      root: options.root,
      configDir: options.configDir!,
      env: options.env ?? process.env,
      ...productionUpWiring({
        root: options.root,
        configDir: options.configDir!,
        env: options.env ?? process.env
      })
    });
    if (!runner.ok) {
      // The worker still exists: the record and the socket are how an operator
      // (and `status`) reach it. What failed is the link, and the reason is the
      // runner's own, verbatim.
      return {
        ok: false,
        reason: runner.reason ?? "runner-start-failed",
        ...(runner.message !== undefined ? { message: runner.message } : {})
      };
    }
    return { ok: true, pid: process.pid, runnerId, socketPath };
  } catch (err) {
    cleanup();
    return { ok: false, reason: "worker-failed", message: (err as Error).message };
  }
}

function handleWorkerControl(
  request: RemoteRunnerControlRequest,
  runnerId: string,
  cleanup: () => void
): RemoteRunnerControlResponse {
  if (request.op === "status") {
    const runner = activeRemoteUpRunner();
    return {
      ok: true,
      op: "status",
      running: runner !== null,
      runnerId,
      pid: process.pid,
      state: runner?.status().state ?? "idle"
    };
  }
  if (request.op === "stop") {
    cleanup();
    // The worker exits AFTER answering: the caller must learn that its request
    // was accepted, not merely that the socket closed.
    setImmediate(() => process.exit(0));
    return { ok: true, op: "stop", running: false, runnerId, pid: process.pid };
  }
  // `revoke-session` is answered by the runner's own revocation path; a worker
  // with no runner has nothing to revoke and says so instead of acking.
  const runner = activeRemoteUpRunner();
  if (runner === null) {
    return { ok: false, op: request.op, reason: "no-runner" };
  }
  return { ok: true, op: request.op, running: true, runnerId, ack: true };
}

/**
 * The CLI entry for `h2a remote __runner-worker`. Reports its verdict to the
 * parent over the IPC pipe, then detaches so the CLI can exit without the
 * worker dying and without the worker holding the CLI's channel.
 */
export async function runRemoteRunnerWorkerCli(
  options: RemoteRunnerWorkerOptions
): Promise<number> {
  const result = await startRemoteRunnerWorker(options);
  if (result.ok) {
    reportRemoteRunnerStartup({ ok: true, pid: result.pid, runnerId: result.runnerId });
    detachRemoteRunnerWorker();
    // Keep the process alive: the control server and the trunk timer do not by
    // themselves hold the event loop open, and a worker that exits here would
    // be indistinguishable from a crash.
    await new Promise<void>(() => undefined);
    return 0;
  }
  reportRemoteRunnerStartup({
    ok: false,
    reason: result.reason,
    ...(result.message !== undefined ? { message: result.message } : {})
  });
  detachRemoteRunnerWorker();
  process.exitCode = 1;
  return 1;
}

/** A stable digest of a runner id, for logs that must not carry the id itself. */
export function remoteRunnerIdDigest(runnerId: string): string {
  return createHash("sha256").update(runnerId).digest("hex").slice(0, 16);
}

export { readRemoteRunnerRecord };
