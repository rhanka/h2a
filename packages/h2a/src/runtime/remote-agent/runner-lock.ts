/**
 * H2A-RA r4 (BRIEF §3 "Startup rules", RED test RA-R4-01): the exclusive
 * runner lock.
 *
 * Exactly one local runner may own the keyring/runner pair at a time. A second
 * `up` must refuse rather than open a second trunk: two runners would publish
 * two catalogues for one node key and the broker would see one identity
 * claiming two links.
 *
 * Ownership is a HELD advisory record, not a bounded critical section. The
 * lock file therefore cannot be the store's own lock (`withLockSync` already
 * released that the moment `up` returned), so this module uses the record
 * layout that module documents — complete, fsynced, published by an exclusive
 * hard link, never replacing a live owner — and takes the exclusive-create
 * fallback where the filesystem cannot link. Reclaiming a stale record stays
 * the store's business (`liveness`); this module only reports the holder so the
 * operator can act.
 */

import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import type { ExclusionsLocationOptions } from "./exclusions.js";
import { resolveExclusionsDir } from "./exclusions.js";

export const RUNNER_LOCK_FILENAME = ".runner.lock";
/** How long a competing `up` waits for an owner that is releasing right now. */
export const RUNNER_LOCK_WAIT_MS = 250 as const;
export const RUNNER_LOCK_POLL_MS = 20 as const;

export interface RunnerLockOwner {
  readonly pid: number;
  readonly hostname: string;
  readonly startedAt: string;
  readonly token: string;
}

export interface RunnerLockHandle {
  /** Path of the published record. */
  readonly path: string;
  /** The record this handle published, for status and tests. */
  readonly owner: RunnerLockOwner;
  /** Is the record still exactly this handle's? */
  held(): boolean;
  /** Removes the record only while it is still this handle's. Idempotent. */
  release(): void;
}

export type RunnerLockResult =
  | { readonly ok: true; readonly handle: RunnerLockHandle }
  | {
      readonly ok: false;
      readonly reason: "runner-lock-held" | "runner-lock-unavailable";
      readonly holder?: RunnerLockOwner;
      readonly message: string;
    };

export function resolveRunnerLockPath(options: ExclusionsLocationOptions = {}): string {
  return join(resolveExclusionsDir(options), RUNNER_LOCK_FILENAME);
}

function parseOwner(raw: string): RunnerLockOwner | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (
    typeof rec["pid"] !== "number" ||
    !Number.isSafeInteger(rec["pid"]) ||
    typeof rec["hostname"] !== "string" ||
    typeof rec["startedAt"] !== "string" ||
    typeof rec["token"] !== "string"
  ) {
    return null;
  }
  return {
    pid: rec["pid"],
    hostname: rec["hostname"],
    startedAt: rec["startedAt"],
    token: rec["token"]
  };
}

/** Report the current holder without claiming anything. */
export function readRunnerLockOwner(
  options: ExclusionsLocationOptions = {}
): RunnerLockOwner | null {
  try {
    return parseOwner(readFileSync(resolveRunnerLockPath(options), "utf8"));
  } catch {
    return null;
  }
}

function publish(path: string, owner: RunnerLockOwner): "published" | "exists" {
  const raw = Buffer.from(`${JSON.stringify(owner)}\n`, "utf8");
  const staging = `${path}.tmp-${owner.token}`;
  const fd = openSync(staging, "wx", 0o600);
  try {
    writeFileSync(fd, raw);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(staging, path); // exclusive: never replaces an existing owner
    return "published";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return "exists";
    if ((err as NodeJS.ErrnoException).code === "EPERM" || (err as NodeJS.ErrnoException).code === "ENOTSUP") {
      // Filesystem without hard links: exclusive-create is still a publish.
      const direct = openSync(path, "wx", 0o600);
      try {
        writeFileSync(direct, raw);
        fsyncSync(direct);
      } finally {
        closeSync(direct);
      }
      return "published";
    }
    throw err;
  } finally {
    try {
      // The link is the record now; the staging name is never visible as one.
      unlinkSync(staging);
    } catch {
      // ignore cleanup failure
    }
  }
}

export interface AcquireRunnerLockOptions extends ExclusionsLocationOptions {
  readonly waitMs?: number;
  readonly pollMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => void;
  /**
   * Runs INSIDE the claim, before the record is published. That is where a
   * fresh `up` revokes every previous share (BRIEF §3: a fresh up starts with
   * zero shared entries): the runner's belief that nothing is shared and the
   * record that makes it the only runner become the same event.
   */
  readonly onClaim?: () => void;
}

function heldRefusal(path: string, holder: RunnerLockOwner | null): RunnerLockResult {
  return {
    ok: false,
    reason: "runner-lock-held",
    ...(holder !== null ? { holder } : {}),
    message:
      `runner-lock-held: a local runner already owns ${path}` +
      (holder !== null ? ` (pid ${holder.pid} on ${holder.hostname})` : "") +
      "; run `h2a remote down` first"
  };
}

const defaultSleep = (ms: number): void => {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
};

/**
 * Claim the runner slot. A live record is a refusal, never a takeover: a
 * competing `up` cannot decide that another process is dead.
 */
export function acquireRunnerLock(options: AcquireRunnerLockOptions = {}): RunnerLockResult {
  const path = resolveRunnerLockPath(options);
  const dir = resolveExclusionsDir(options);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // keep going: the record write below reports the real failure
  }
  const waitMs = options.waitMs ?? RUNNER_LOCK_WAIT_MS;
  const pollMs = options.pollMs ?? RUNNER_LOCK_POLL_MS;
  const sleep = options.sleep ?? defaultSleep;
  const startedAtMs = (options.now ?? Date.now)();
  const owner: RunnerLockOwner = {
    pid: process.pid,
    hostname: hostname(),
    startedAt: new Date(startedAtMs).toISOString(),
    token: randomBytes(16).toString("hex")
  };

  // Try BEFORE any side effect: a claim that cannot win must not act. Revoking
  // shares for an `up` that is then refused would let a refused `up` strip the
  // shares of the runner that is actually serving.
  for (;;) {
    if (readRunnerLockOwner(options) !== null) {
      const holder = readRunnerLockOwner(options);
      if (Date.now() - startedAtMs < waitMs) {
        sleep(pollMs);
        continue;
      }
      return heldRefusal(path, holder);
    }
    let published: "published" | "exists";
    try {
      // Inside the claim, so the record cannot appear from another process
      // between the decision and the publication.
      options.onClaim?.();
      published = publish(path, owner);
    } catch (err) {
      return {
        ok: false,
        reason: "runner-lock-unavailable",
        message: `runner-lock-unavailable: cannot publish ${path} (${
          err instanceof Error ? err.message : String(err)
        })`
      };
    }
    if (published === "published") break;
    if (Date.now() - startedAtMs >= waitMs) return heldRefusal(path, readRunnerLockOwner(options));
    sleep(pollMs);
  }

  const handle: RunnerLockHandle = {
    path,
    owner,
    held: () => readRunnerLockOwner(options)?.token === owner.token,
    release: () => {
      if (readRunnerLockOwner(options)?.token !== owner.token) return;
      try {
        unlinkSync(path);
      } catch {
        // a release that cannot unlink must not throw on a shutdown path
      }
    }
  };
  return { ok: true, handle };
}
