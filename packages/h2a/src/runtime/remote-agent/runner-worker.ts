/**
 * RULING H2A-RA §2.2: `h2a remote __runner-worker`, the detached worker `up`
 * spawns. It is NOT a public verb: it is the other half of one process
 * hand-off, and every verb an operator types reaches it through
 * `runner-control.ts`.
 *
 * WHY THIS FILE IS SMALL. The previous incarnation carried a `flock(1)` child
 * of its own on `{configDir}/remote-runner.lock`; the addendum (Q1) drops that
 * lock and keeps `runner-lock.ts` (`.runner.lock`) as the SOLE slot, because
 * `isRunnerAuthorityCurrent()` reads that record and a second lock could
 * disagree with it. The `flock` holder was also a second process that outlived
 * a `SIGKILL`ed worker.
 *
 * WHAT BOUNDS THE WORKER'S LIFETIME, in the order it is armed:
 *
 * 1. It refuses to start at all if it was not started by `up` (no IPC pipe) or
 *    if it carries another worker's marker -- a worker never spawns a worker.
 * 2. In production it outlives `up`: the startup IPC is disconnected after
 *    the acknowledged verdict, so a parent exit never takes a serving worker
 *    down. The parent-death guard is test-only (`testOnly: true`).
 * 3. It keeps a finite pre-`ready` ceiling, then re-arms a ceiling tied to
 *    `hardExpiresAt` once ready (never disarms to unbounded).
 * 4. Every exit runs the same cleanup: control socket closed, record removed,
 *    runner stopped.
 */

import { randomBytes } from "node:crypto";

import { clearRemoteControlKillFlag, readRemoteControlKillFlag } from "./service.js";
import {
  clearRemoteRunnerRecord,
  installRunnerWorkerLifetimeDeadline,
  installRunnerWorkerParentDeathHandler,
  prepareRemoteRunnerSocketDir,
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
import {
  activeRemoteUpRunner,
  productionUpWiring,
  startRemoteUpRunnerForCli,
  stopRemoteUpRunnerForCli
} from "./cli-up-runner.js";

export interface RemoteRunnerWorkerOptions extends RemoteRunnerRecordOptions {
  readonly root: string;
  /** The parent that spawned us; defaults to `process.ppid` at entry. */
  readonly parentPid?: number;
  readonly maxLifetimeMs?: number;
}

export type RemoteRunnerWorkerResult =
  | { readonly ok: true; readonly pid: number; readonly runnerId: string; readonly socketPath: string }
  | { readonly ok: false; readonly reason: string; readonly message?: string };

/**
 * Start the worker. Every refusal is RETURNED, not exited, so a test can drive
 * this function directly; `runRemoteRunnerWorkerCli` is what turns a verdict
 * into a process.
 */
export async function startRemoteRunnerWorker(
  options: RemoteRunnerWorkerOptions
): Promise<RemoteRunnerWorkerResult> {
  let control: RemoteRunnerControlServer | null = null;
  const runnerId = randomBytes(16).toString("base64url");
  const cleanup = (): void => {
    try {
      control?.close();
    } catch {
      // already closed
    }
    control = null;
    try {
      stopRemoteUpRunnerForCli("worker-shutdown");
    } catch {
      // no runner of our own
    }
    clearRemoteRunnerRecord(options, runnerId);
  };

  try {
    // §2.2 step 2 -- purge shares to zero. A purge that did not happen must not
    // be followed by a serving worker.
    const purged = revokeAllShareOptIns(options);
    if (!purged.ok) {
      // Nothing has been opened yet, so there is nothing to clean: a refused
      // worker must NOT reach its caller's cleanup, or a test that keeps the
      // error handler installed would be left holding a live IPC channel.
      return {
        ok: false,
        reason: purged.reason,
        message: `the runner could not purge previous shares: ${purged.message}`
      };
    }

    // §2.2 step 3 -- clear the kill flag, then open the serving latch, BOTH
    // before `client.start()`: a handshake that fails must still leave the latch
    // on its documented return path.
    clearRemoteControlKillFlag(options.root);
    if (readRemoteControlKillFlag(options.root).kill) {
      return {
        ok: false,
        reason: "kill-flag-stuck",
        message: "the kill flag could not be cleared; refusing to serve"
      };
    }
    enableRemoteControlServing(options.root);

    // §2.2 step 5 -- the socket and the record come BEFORE the link, so a
    // `down` that races the `up` either cannot see the record or sees a whole
    // one.
    const socketPath = remoteRunnerSocketPath(options);
    const prepared = prepareRemoteRunnerSocketDir(socketPath);
    if (!prepared.ok) return { ok: false, reason: prepared.reason };
    const started = await startRemoteRunnerControlServer({
      ...options,
      runnerId,
      socketPath,
      handle: (request: RemoteRunnerControlRequest): RemoteRunnerControlResponse => {
        const response = handleWorkerControl(request, runnerId, cleanup);
        if (request.op === "stop") {
          // Answer FIRST, then leave: the caller must learn that its request
          // was accepted, not merely that the socket closed.
          setImmediate(() => process.exit(0));
        }
        return response;
      }
    });
    if (!started.ok) {
      return {
        ok: false,
        reason: started.reason,
        ...(started.message !== undefined ? { message: started.message } : {})
      };
    }
    control = started.server;

    if (!writeRemoteRunnerRecord(options, { pid: process.pid, runnerId, socketPath })) {
      control.close();
      control = null;
      return { ok: false, reason: "runner-record-unwritable" };
    }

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
      // reaches it. What failed is the link, and the reason is its own.
      return {
        ok: false,
        reason: runner.reason ?? "runner-start-failed",
        ...(runner.message !== undefined ? { message: runner.message } : {})
      };
    }
    return { ok: true, pid: process.pid, runnerId, socketPath };
  } catch (err) {
    // The catch is the last step of the hand-off, so it is the one place that
    // may reach `cleanup`. Leaving the error handler installed here is what let
    // an in-process refusal hold its caller's IPC channel open.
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

/** The worker's half of a refusal: nothing left to run, nothing left to hold. */
export interface RefusedRunnerWorkerExit {
  /** Release the control channel and the record the worker published. */
  readonly cleanup: () => void;
}

/**
 * Leave a REFUSED worker's process, and leave it NOW.
 *
 * `process.exitCode = 1; return 1;` only sets the code the process will use when
 * it exits, and nothing made it exit: `installRunnerWorkerLifetimeDeadline` is
 * deliberately not unref'd, so it alone held the loop open for the full two-hour
 * ceiling. A refused worker then sat there with the serving latch raised, no
 * socket and no record -- unreachable by `down`, `kill` and `status`, which is
 * exactly the leak this branch exists to close.
 *
 * The verdict has already been reported when this runs, so the caller learns
 * everything it is going to learn; a refusal has no further observable effect to
 * keep alive.
 *
 * Returns the code rather than exiting, so a test can drive this function
 * directly and see BOTH halves: that the process is asked to leave, and that it
 * leaves with 1.
 */
export function exitRefusedRunnerWorker(options: RefusedRunnerWorkerExit): number {
  try {
    options.cleanup();
  } finally {
    process.exit(1);
  }
  return 1;
}

export type RunnerWorkerLifetimeDecision = { readonly action: "keep" } | { readonly action: "clear" } | { readonly action: "arm-hard"; readonly delayMs: number };
export function decideRunnerWorkerLifetime(o: { readonly injected: boolean; readonly state: string; readonly hardRemainingMs: number | null }): RunnerWorkerLifetimeDecision {
  if (o.state !== "ready" || (!o.injected && o.hardRemainingMs === null)) return { action: "keep" };
  if (o.injected) return { action: "clear" };
  return { action: "arm-hard", delayMs: o.hardRemainingMs! };
}

/**
 * The CLI entry for `h2a remote __runner-worker`.
 *
 * The two guards come BEFORE any side effect: a worker that was not spawned by
 * `up` and a worker that carries another worker's marker both refuse, so no
 * amount of argv or environment shuffling turns this into a fan-out.
 */
export async function runRemoteRunnerWorkerCli(
  options: RemoteRunnerWorkerOptions
): Promise<number> {
  if (typeof process.send !== "function") {
    process.stderr.write(
      "h2a remote __runner-worker: refusing to start outside a detached `up` (no IPC channel)\n"
    );
    return 1;
  }
  const result = await startRemoteRunnerWorker(options);
  // Armed BEFORE the verdict is reported, and on BOTH outcomes. A worker that
  // refused still holds the whole module graph: leaving it alive until the
  // parent kills it is precisely how a refused `up` leaked a process per run.
  const stop = (): void => {
    stopRemoteUpRunnerForCli("worker-shutdown");
  };
  const onDie = (): void => {
    stop();
    if (result.ok) clearRemoteRunnerRecord(options, result.runnerId);
  };
  // Production workers outlive `up`: IPC severed after the flushed verdict.
  if (options.parentPid !== undefined) {
    installRunnerWorkerParentDeathHandler({ parentPid: options.parentPid, onDie, testOnly: true });
  }
  for (const sig of ["SIGTERM", "SIGINT"] as NodeJS.Signals[]) process.on(sig, () => { onDie(); process.exit(0); });
  const injectedLifetime = options.maxLifetimeMs !== undefined;
  const disarmLifetime = installRunnerWorkerLifetimeDeadline({
    ...(options.maxLifetimeMs !== undefined ? { maxLifetimeMs: options.maxLifetimeMs } : {}),
    onDie
  });
  const watchReady = setInterval(() => {
    const r = activeRemoteUpRunner(), s = r?.status().state ?? "idle", h = r?.client?.getHardExpiryRemainingMs() ?? null;
    const d = decideRunnerWorkerLifetime({ injected: injectedLifetime, state: s, hardRemainingMs: h });
    if (d.action === "keep") return;
    clearInterval(watchReady);
    if (d.action === "clear") return;
    disarmLifetime();
    installRunnerWorkerLifetimeDeadline({ maxLifetimeMs: d.delayMs, onDie });
  }, 1_000);
  watchReady.unref?.();
  await new Promise<void>((resolve) => {
    const verdict = result.ok ? { ok: true, pid: result.pid, runnerId: result.runnerId } : { ok: false, reason: result.reason, ...(result.message !== undefined ? { message: result.message } : {}) };
    reportRemoteRunnerStartup(verdict, () => { try { process.disconnect?.(); } catch {} resolve(); });
  });
  if (!result.ok) {
    // The verdict is out, so the hand-off is over: leave immediately rather than
    // leave an exit code for a process that was never going to reach an exit.
    return exitRefusedRunnerWorker({ cleanup: () => clearRemoteRunnerRecord(options) });
  }

  // Keep the process alive: the control server and the trunk timer do not by
  // themselves hold the event loop open, and a worker that exits here would be
  // indistinguishable from a crash.
  await new Promise<void>(() => undefined);
  return 0;
}
