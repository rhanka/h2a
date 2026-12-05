/**
 * LH-W22 increment 8 — advisory lock of the keyring, held for the whole life
 * of the agent (spec r16 §5.3, §7.5, clause 17).
 *
 * One agent per OS account and workstation, by construction: the agent holds
 * an exclusive OS advisory lock on `<configDir>/remote/keyring/agent.lock`
 * from start to exit. The operating system releases it when the process ends,
 * however it ends. A second agent able to open the same keyring is refused by
 * that lock, whatever its `HOME`, runtime directory or h2a root. A PID file or
 * a runtime-directory socket does not meet the rule, so this module never
 * falls back to `local-files/locks.ts`.
 *
 * Node exposes no advisory file lock. The only built-in that takes one is
 * `node:sqlite`, through SQLite's own file locking: the lock file is opened
 * as a database in exclusive locking mode and the connection stays open. The
 * file holds an empty database: no PID, no secret. SQLite owns the sibling
 * `agent.lock-journal`.
 *
 * `node:sqlite` is imported dynamically, here only: the rest of h2a loads
 * without it. When it is absent, or when the lock cannot be taken for any
 * other reason than a live holder, the result is `lock-unavailable` and the
 * agent must refuse to start.
 *
 * After the lock is taken, nothing in the same process may open or close
 * `agent.lock` through another descriptor: a POSIX lock drops at the first
 * close of any descriptor on the same file.
 *
 * Declared residual risk, not tested: a file share between a virtual machine
 * and its host, or between WSL and Windows, does not carry this lock. Neither
 * does a new inode: if `agent.lock` is deleted, or `keyring/` recreated,
 * while an agent holds it, the next agent locks another file and both run.
 * LH-10 can stat the file again and compare it with the identity it holds.
 *
 * Wired to no verb: LH-10 takes the lock when the agent starts.
 */

import { chmodSync, closeSync, mkdirSync, openSync, statSync } from "node:fs";
import { join } from "node:path";

import { KEYRING_DIR, NODE_KEY_DIR, resolveNodeKeyDir, type NodeKeyOptions } from "./keyring.js";

export const AGENT_LOCK_FILE = "agent.lock";

export type AgentLockRefusal = "agent-already-running" | "lock-unavailable";

export type AgentLockResult =
  | { readonly ok: true; readonly release: () => void }
  | { readonly ok: false; readonly reason: AgentLockRefusal };

export interface AgentLockHandle {
  release(): void;
}

/** A port throws this when a live holder has the lock. */
export class AgentLockHeldError extends Error {
  constructor() {
    super("the keyring agent lock is held by a live process");
    this.name = "AgentLockHeldError";
  }
}

/**
 * Takes the exclusive OS lock on `lockFile`, already created in 0600, and
 * keeps it until `release` or process exit. Throws `AgentLockHeldError` when a
 * live holder has it; any other error means the lock is unavailable.
 */
export interface AgentLockPort {
  acquire(lockFile: string): AgentLockHandle | Promise<AgentLockHandle>;
}

export interface AcquireAgentLockOptions extends NodeKeyOptions {
  readonly port?: AgentLockPort;
}

interface SqliteDatabase {
  exec(sql: string): void;
  close(): void;
}

interface SqliteModule {
  readonly DatabaseSync: new (path: string) => SqliteDatabase;
}

const SQLITE_BUSY = 5;

/** Wait for the exclusive lock: number of tries, and pause between two (ms). */
const EXCLUSIVE_TRIES = 40;
const EXCLUSIVE_PAUSE_MS = { min: 10, spread: 30 };

function jitteredPause(): Promise<void> {
  const ms = EXCLUSIVE_PAUSE_MS.min + Math.random() * EXCLUSIVE_PAUSE_MS.spread;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSqliteBusy(err: unknown): boolean {
  const errcode = (err as { errcode?: unknown } | null)?.errcode;
  if (typeof errcode === "number") return (errcode & 0xff) === SQLITE_BUSY;
  return err instanceof Error && /database is locked/i.test(err.message);
}

/** Default port: SQLite's exclusive file lock, through the built-in `node:sqlite`. */
export function createSqliteAgentLockPort(
  importSqlite: () => Promise<SqliteModule> = () => import("node:sqlite")
): AgentLockPort {
  return {
    async acquire(lockFile) {
      const { DatabaseSync } = await importSqlite();
      const db = new DatabaseSync(lockFile);
      try {
        try {
          // Exclusive locking mode never gives a file lock back. The reserved
          // lock goes to one process, in one step: busy here proves that a
          // live process holds it, the agent or the one start that will be.
          db.exec("PRAGMA locking_mode=EXCLUSIVE");
          db.exec("BEGIN IMMEDIATE");
        } catch (err) {
          throw isSqliteBusy(err) ? new AgentLockHeldError() : err;
        }
        db.exec("ROLLBACK");
        // Reserved is kept, so no other start can win. The exclusive lock
        // waits for the starts refused above to close their shared lock: busy
        // is transient here and proves no holder, so it is retried, a bounded
        // number of times, and never reported as a running agent.
        for (let attempt = 1; ; attempt += 1) {
          try {
            db.exec("BEGIN EXCLUSIVE");
            break;
          } catch (err) {
            if (!isSqliteBusy(err) || attempt >= EXCLUSIVE_TRIES) throw err;
            await jitteredPause();
          }
        }
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.close();
        } catch {
          // the refusal below is what matters.
        }
        throw err;
      }
      return { release: () => db.close() };
    }
  };
}

/**
 * Locks this process holds or is taking, by file identity. It refuses a second
 * take before any descriptor is opened, and it keeps each handle reachable: a
 * collected connection would give the lock back.
 */
const heldLocks = new Map<string, AgentLockHandle | null>();

function fileIdentity(file: string): string | null {
  try {
    const st = statSync(file);
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

export async function acquireAgentLock(options: AcquireAgentLockOptions = {}): Promise<AgentLockResult> {
  const keyringDir = join(resolveNodeKeyDir(options), NODE_KEY_DIR, KEYRING_DIR);
  const lockFile = join(keyringDir, AGENT_LOCK_FILE);
  // No re-entrance, decided on a stat: no descriptor is opened on a held file.
  const known = fileIdentity(lockFile);
  if (known !== null && heldLocks.has(known)) return { ok: false, reason: "agent-already-running" };
  let identity: string | null = null;
  try {
    mkdirSync(keyringDir, { recursive: true, mode: 0o700 });
    // 0600 before SQLite sees the file. This process holds no lock on it yet.
    closeSync(openSync(lockFile, "a", 0o600));
    chmodSync(lockFile, 0o600);
    identity = fileIdentity(lockFile);
    if (identity === null) return { ok: false, reason: "lock-unavailable" };
    if (heldLocks.has(identity)) return { ok: false, reason: "agent-already-running" };
    heldLocks.set(identity, null);
    const handle = await (options.port ?? createSqliteAgentLockPort()).acquire(lockFile);
    heldLocks.set(identity, handle);
    const held = identity;
    return {
      ok: true,
      release: () => {
        if (heldLocks.get(held) !== handle) return;
        heldLocks.delete(held);
        handle.release();
      }
    };
  } catch (err) {
    if (identity !== null) heldLocks.delete(identity);
    return { ok: false, reason: err instanceof AgentLockHeldError ? "agent-already-running" : "lock-unavailable" };
  }
}
