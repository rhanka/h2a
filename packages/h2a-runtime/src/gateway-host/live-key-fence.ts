/** L4b-H (fix-676-r2): Linux-only safe-path boundary, descriptor-relative file
 * operations, custody-root exclusivity and process-death-released OS locking, monotonic fencing tokens,
 * cross-process loan draining, durable intent journal, and external restore
 * anchor verification for local key custody.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readFileSync, readdirSync, readlinkSync, renameSync, unlinkSync, writeFileSync, writeSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const LIVE_KEY_SURFACES = ["store", "send"] as const;
export type LiveKeySurface = (typeof LIVE_KEY_SURFACES)[number];

export type LiveKeyCustodyErrorCode =
  | "unsupported_platform"
  | "invalid_root"
  | "insecure_root"
  | "database_roots_required"
  | "custody_overlap"
  | "invalid_binding"
  | "invalid_key_ref"
  | "key_scope_mismatch"
  | "unknown_key_ref"
  | "key_capacity_reached"
  | "key_generation_mismatch"
  | "stale_key_generation"
  | "conditional_retirement_required"
  | "stale_fence_token"
  | "custody_fenced"
  | "scope_revoked"
  | "revocation_drain_timeout"
  | "reentrant_custody_call"
  | "encryption_session_already_claimed"
  | "key_commit_decrypt_only"
  | "operation_aborted"
  | "operation_conflict"
  | "restore_rollback_detected"
  | "custody_busy"
  | "custody_root_busy"
  | "custody_corrupt"
  | "custody_io"
  | "key_generation_exhausted";

/** Closed error: the message is strictly the code; no path or key byte ever leaks. */
export class LiveKeyCustodyError extends Error {
  readonly code: LiveKeyCustodyErrorCode;
  /** System error name of a `custody_io` failure, without its path. */
  readonly errno: string | undefined;
  constructor(code: LiveKeyCustodyErrorCode, errno?: string) {
    super(code);
    this.name = "LiveKeyCustodyError";
    this.code = code;
    this.errno = errno;
  }
}

export function closedError(error: unknown): LiveKeyCustodyError {
  if (error instanceof LiveKeyCustodyError) return error;
  const errno = (error as NodeJS.ErrnoException | null)?.code;
  return new LiveKeyCustodyError("custody_io", typeof errno === "string" ? errno : undefined);
}

export const LOCK_NAME = "custody.lock";
export const RECLAIM_LOCK_NAME = "custody.lock.reclaim";
export const FENCE_NAME = "custody.fence";
export const LOAN_PREFIX = "loan.";
export const LOAN_SUFFIX = ".lease";
export const CUSTODY_ROOT_LOCK_NAME = "custody.root.lock";
export const DEFAULT_CUSTODY_ROOT_LOCK_PATH = "/run/h2a/custody-root.lock";
export const TMP_FILE_SUFFIX = ".tmp";
export const RETIRING_FILE_SUFFIX = ".retiring";
export const KEY_FILE_SUFFIX = ".key";

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const TRAVERSAL_SEGMENT = /(?:^|\/)\.\.(?:\/|$)/;
const MAX_SYMLINK_DEPTH = 40;
const LOCK_POLL_MS = 10;
const EMPTY_LOCK_GRACE_MS = 500;
/** bounded wait for the bootstrapping helper, which never blocks once granted */
const CUSTODY_ROOT_LOCK_POLL_MS = 20;
/** bounded wait for the custody-root lock: a live holder is never reclaimed */
const CUSTODY_ROOT_LOCK_TIMEOUT_MS = 2_000;
/** bounded wait for the custody-root lock, so an unreleasable slot never hangs a caller */
const STRICT_ID = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const KEY_REF_RE = /^lk1\.([0-9a-f]{32})\.([0-9a-f]{16})\.([0-9]{10})$/;

export interface ProcessIdentity {
  readonly pid: number;
  readonly startTimeTicks: string;
  readonly bootId: string;
}

export interface PinnedChainSegment {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

export interface PinnedCustodyRoot {
  readonly path: string;
  readonly uid: number;
  readonly pinnedChain: readonly PinnedChainSegment[];
  withDirFd<T>(body: (dirFd: number, at: (name: string) => string) => T): T;
  verifyEntries(options?: { readonly allowRetiringHardlink?: boolean }): void;
  openRegularFile(dirFd: number, at: (name: string) => string, name: string, flags: number, options?: { readonly allowNlink2?: boolean }): number;
  readVerifiedFile(name: string): { readonly kind: "ok"; readonly bytes: Buffer } | { readonly kind: "absent" } | { readonly kind: "insecure" } | { readonly kind: "corrupt" };
  atomicWriteFile(name: string, data: Buffer, options?: { readonly keepRetiring?: boolean }): void;
  /** Overwrites the file's bytes then unlinks it. Returns whether any byte was
   * actually overwritten: an already-absent or already-empty file overwrote nothing. */
  scrubAndUnlinkFile(dirFd: number, at: (name: string) => string, name: string, options?: { readonly allowNlink2?: boolean }): boolean;
  recoverOrphansLocked(): void;
}

export interface LoanDescriptor {
  readonly loanId: string;
  readonly pid: number;
  readonly startTimeTicks: string;
  readonly bootId: string;
  readonly bindingId: string;
  readonly tenant: string;
  readonly clone: string;
  readonly worktree: string;
  readonly surface: LiveKeySurface;
  readonly slot: string;
  readonly keyRef: string;
}

export interface RegisteredLoan {
  readonly loanId: string;
  readonly fileName: string;
  release(): void;
}

export type DurableFenceRecord =
  | { readonly token: string; readonly kind: "key"; readonly id: string; readonly keyRef: string; readonly createdAtFence: number }
  | { readonly token: string; readonly kind: "worktree"; readonly tenant: string; readonly clone: string; readonly worktree: string; readonly persistent: boolean; readonly createdAtFence: number }
  | { readonly token: string; readonly kind: "clone"; readonly tenant: string; readonly clone: string; readonly persistent: boolean; readonly createdAtFence: number }
  | { readonly token: string; readonly kind: "surface"; readonly tenant: string; readonly clone: string; readonly worktree: string; readonly surface: LiveKeySurface; readonly persistent: boolean; readonly createdAtFence: number };

export type CustodyIntentKind =
  | "provision"
  | "revoke-key"
  | "revoke-worktree"
  | "revoke-clone"
  | "revoke-surface"
  | "reauthorize-scope"
  | "restore-invalidate";

export type CustodyIntentStatus = "intent" | "purge-pending" | "committed" | "aborted";

export interface CustodyIntentRecord {
  readonly opId: string;
  readonly kind: CustodyIntentKind;
  readonly status: CustodyIntentStatus;
  readonly fenceToken: number;
  readonly bindingId?: string;
  readonly tenant?: string;
  readonly clone?: string;
  readonly worktree?: string;
  readonly surface?: LiveKeySurface;
  readonly slot?: string;
  readonly targetKeyRef?: string;
  readonly expectedCurrentGeneration?: number | null;
  readonly expectedCurrentKeyRef?: string | null;
  readonly candidateGeneration?: number;
  readonly candidateKeyRef?: string;
  readonly predecessorKeyRef?: string | null;
  readonly createdAtFence: number;
  readonly updatedAtFence: number;
}

export interface DatabaseContinuityRecord {
  readonly databaseId: string;
  readonly highWaterCommitSequence: number;
  readonly databaseFilePath?: string;
  readonly databaseFileDev?: number;
  readonly databaseFileIno?: number;
  readonly externalRestoreEpoch?: string;
}

export interface DurableFenceState {
  readonly v: 2;
  readonly fenceToken: number;
  readonly custodyIncarnation: string;
  readonly bootId: string;
  readonly anchorToken: string | null;
  readonly anchorSeq: number;
  readonly continuity: DatabaseContinuityRecord | null;
  readonly fences: readonly DurableFenceRecord[];
  readonly intents: readonly CustodyIntentRecord[];
}

export interface LockContext {
  readonly fenceToken: number;
  readonly state: DurableFenceState;
  updateState(next: DurableFenceState): void;
  assertFenceStillCurrent(): void;
}

export interface FileFenceCoordinatorOptions {
  readonly lockTimeoutMs: number;
  readonly drainTimeoutMs: number;
}

export interface FileFenceCoordinator {
  readState(): { readonly kind: "ok"; readonly state: DurableFenceState } | { readonly kind: "absent" } | { readonly kind: "insecure" } | { readonly kind: "corrupt" };
  initializeIfAbsent(init: () => DurableFenceState): DurableFenceState;
  acquireFenceToken(): Promise<number>;
  currentFenceToken(): number;
  withLock<T>(
    options: { readonly expectedFenceToken?: number },
    body: (ctx: LockContext) => T | Promise<T>,
  ): Promise<T>;
  tryRunWithLockSync<T>(body: () => T): { readonly acquired: true; readonly value: T } | { readonly acquired: false };
  tryStartupOrphanRecovery(): boolean;
  registerLoan(loan: Omit<LoanDescriptor, "loanId" | "pid" | "startTimeTicks" | "bootId">): RegisteredLoan;
  listAndReapLoans(matches: (loan: LoanDescriptor) => boolean): { readonly active: readonly LoanDescriptor[]; readonly reapedDead: number };
  drainLoans(
    matches: (loan: LoanDescriptor) => boolean,
    timeoutMs: number,
    hasInMemoryLoan?: () => boolean,
  ): Promise<{ readonly drainedCount: number; readonly reapedDeadCount: number; readonly timedOut: boolean }>;
}

/** K4 A / F9: Linux-only refusal before any filesystem call. */
export function assertLinuxPlatform(): number {
  if (process.platform !== "linux" || typeof process.getuid !== "function") {
    throw new LiveKeyCustodyError("unsupported_platform");
  }
  return process.getuid();
}

export function assertSafeAbsolutePath(value: unknown, allowFilesystemRoot = false): string {
  if (typeof value !== "string" || value.length === 0 || CONTROL_CHARS.test(value) || !isAbsolute(value) || TRAVERSAL_SEGMENT.test(value)) {
    throw new LiveKeyCustodyError("invalid_root");
  }
  if (!allowFilesystemRoot && resolve(value) === "/") {
    throw new LiveKeyCustodyError("invalid_root");
  }
  return value;
}

export function isSafeEntryName(name: string): boolean {
  return name.length > 0 && !name.includes("/") && !name.includes("\0") && name !== "." && name !== "..";
}

/** Resolves symlinks (including dangling symlinks) component-by-component for overlap checks. */
export function canonicalPath(input: string, depth = 0): string {
  if (depth > MAX_SYMLINK_DEPTH) throw new LiveKeyCustodyError("insecure_root");
  const normalized = resolve(input);
  const parts = normalized.split("/").filter(Boolean);
  let current = "/";
  for (let i = 0; i < parts.length; i += 1) {
    const candidate = join(current, parts[i]!);
    let st: Stats;
    try {
      st = lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return join(current, ...parts.slice(i));
      }
      throw error;
    }
    if (st.isSymbolicLink()) {
      const target = readlinkSync(candidate);
      const resolvedTarget = isAbsolute(target) ? target : resolve(current, target);
      const remainder = parts.slice(i + 1);
      return canonicalPath(remainder.length > 0 ? join(resolvedTarget, ...remainder) : resolvedTarget, depth + 1);
    }
    current = candidate;
  }
  return current;
}

export function pathWithin(parent: string, child: string): boolean {
  const tail = relative(parent, child);
  return tail === "" || (!isAbsolute(tail) && tail !== ".." && !tail.startsWith(`..${sep}`));
}

export function pathsOverlap(left: string, right: string): boolean {
  return pathWithin(left, right) || pathWithin(right, left);
}

/**
 * A.2 exclusivity ticket: one holder per custody root, across processes AND across
 * instances inside one process.
 */
export interface CustodyRootExclusion {
  /** Absolute path of the lock file that names this holder. */
  readonly lockPath: string;
  /** Whether this ticket is the opted-in in-root marker rather than a host lock. */
  readonly inRootMarker: boolean;
  /** Removes the lock file. Idempotent; never throws. */
  release(): void;
}

/**
 * A.2: the custody root gets exactly one open holder.
 *
 * The lock file holds no key and nothing derived from a key: owner pid, process
 * start time, boot id — the three fields the liveness check reads. Creation is
 * `O_CREAT|O_EXCL`, so the kernel makes exactly one opener the creator.
 *
 * Node has no `flock`/`fnctl` binding and adding one would add a dependency, so the
 * lock is not kernel-released: a holder that dies leaves the file behind. Liveness
 * is therefore decided from the record alone — a lock naming a dead process (or a
 * recycled pid, caught by the start time) is reclaimed, by unlinking it and retrying
 * the exclusive create, which is what makes a SIGKILLed holder's root reopenable.
 * No grace period, mtime or age heuristic is used anywhere here: a live holder is
 * never reclaimed, and an unreadable holdrecord fails closed as `custody_root_busy`.
 *
 * Returns null only when the lock file cannot exist (`ENOENT` on its directory, no
 * permission): a host without a writable process-life directory.
 */
export function acquireCustodyRootExclusion(lockPath: string, options?: { readonly inRootMarker?: boolean }): CustodyRootExclusion | null {
  const uid = assertLinuxPlatform();
  const resolved = resolve(assertSafeAbsolutePath(lockPath, false));
  const identity = currentProcessIdentity();
  const record = Buffer.from(`${JSON.stringify({
    v: 1,
    pid: identity.pid,
    startTimeTicks: identity.startTimeTicks,
    bootId: identity.bootId,
  })}\n`, "utf8");
  const deadline = Date.now() + CUSTODY_ROOT_LOCK_TIMEOUT_MS;
  for (let reclaimed = 0; ; ) {
    let fd: number;
    try {
      fd = openSync(resolved, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      const errno = (error as NodeJS.ErrnoException).code;
      if (errno === "ENOENT" || errno === "EACCES" || errno === "EROFS" || errno === "EPERM") return null;
      if (errno === "ELOOP" || errno === "EISDIR") throw new LiveKeyCustodyError("insecure_root");
      if (errno !== "EEXIST") throw closedError(error);
      if (reclaimed === 0 && reclaimDeadCustodyRootHolder(resolved)) {
        reclaimed = 1;
        continue;
      }
      if (Date.now() >= deadline) throw new LiveKeyCustodyError("custody_root_busy");
      sleepSync(CUSTODY_ROOT_LOCK_POLL_MS);
      continue;
    }
    try {
      assertExactFileMode(fstatSync(fd), uid);
      writeAllSync(fd, record);
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      try { unlinkSync(resolved); } catch { /* best-effort */ }
      throw error;
    }
    closeSync(fd);
    return Object.freeze({
      lockPath: resolved,
      inRootMarker: options?.inRootMarker === true,
      release: (): void => {
        try {
          const st = lstatSync(resolved);
          if (st.isFile() && st.uid === uid && (st.mode & 0o7777) === 0o600) unlinkSync(resolved);
        } catch {
          /* best-effort: the file is gone or foreign either way */
        }
      },
    });
  }
}

/** Reclaims a custody-root lock naming a provably dead holder. An unreadable,
 * foreign or live-owner record is left alone: the caller fails closed as busy. */
function reclaimDeadCustodyRootHolder(lockPath: string): boolean {
  let bytes: Buffer;
  let before: Stats;
  try {
    const fd = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      before = fstatSync(fd);
      bytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  let owner: unknown;
  try {
    owner = JSON.parse(bytes.toString("utf8"));
  } catch {
    return false;
  }
  if (typeof owner !== "object" || owner === null) return false;
  const record = owner as Record<string, unknown>;
  if (record.v !== 1) return false;
  if (typeof record.pid !== "number" || !Number.isSafeInteger(record.pid) || record.pid <= 0) return false;
  if (typeof record.startTimeTicks !== "string" || record.startTimeTicks.length === 0) return false;
  if (typeof record.bootId !== "string" || record.bootId.length < 8) return false;
  if (isProcessIdentityAlive({
    pid: record.pid,
    startTimeTicks: record.startTimeTicks,
    bootId: record.bootId,
  })) return false;
  // The owner is gone; only unlink the very file we judged, never a replacement.
  try {
    const current = lstatSync(lockPath);
    if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino) return false;
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
      return null;
    }
    throw closedError(error);
  }
}

function isBareGitDirectory(dirPath: string): boolean {
  const head = lstatOrNull(join(dirPath, "HEAD"));
  if (!head || !head.isFile()) return false;
  const objects = lstatOrNull(join(dirPath, "objects"));
  if (!objects || !objects.isDirectory()) return false;
  const refs = lstatOrNull(join(dirPath, "refs"));
  return Boolean(refs && refs.isDirectory());
}

/** F9: Refuses any path inside a Git repository, Git worktree, `.git` directory, or bare Git repo. */
export function assertNotInsideGitRepo(targetPath: string): void {
  const resolved = canonicalPath(assertSafeAbsolutePath(targetPath, false));
  let cur = resolved;
  for (;;) {
    if (basename(cur) === ".git") {
      throw new LiveKeyCustodyError("custody_overlap");
    }
    if (lstatOrNull(join(cur, ".git")) !== null) {
      throw new LiveKeyCustodyError("custody_overlap");
    }
    if (isBareGitDirectory(cur)) {
      throw new LiveKeyCustodyError("custody_overlap");
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

export function writeAllSync(fd: number, data: Buffer, position?: number): void {
  let written = 0;
  while (written < data.length) {
    const chunk = position === undefined
      ? writeSync(fd, data, written, data.length - written)
      : writeSync(fd, data, written, data.length - written, position + written);
    if (chunk <= 0) throw new LiveKeyCustodyError("custody_io", "EIO");
    written += chunk;
  }
}

function openDirNoFollow(dirPath: string): { readonly fd: number; readonly stat: Stats } {
  let fd: number;
  try {
    fd = openSync(dirPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    const errno = (error as NodeJS.ErrnoException).code;
    if (errno === "ELOOP" || errno === "ENOTDIR") throw new LiveKeyCustodyError("insecure_root");
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isDirectory()) throw new LiveKeyCustodyError("insecure_root");
    return { fd, stat };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function assertSafeAncestorMode(stat: Stats): void {
  // Reject world-writable ancestor directories without the sticky bit (e.g. 0777).
  const mode = stat.mode & 0o7777;
  if ((mode & 0o002) !== 0 && (mode & 0o1000) === 0) {
    throw new LiveKeyCustodyError("insecure_root");
  }
}

function assertExactDirMode(stat: Stats, uid: number): void {
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) {
    throw new LiveKeyCustodyError("insecure_root");
  }
}

const REPLACED_RETRIES = 8;

function assertExactFileMode(stat: Stats, uid: number, allowNlink2 = false): void {
  const maxLinks = allowNlink2 ? 2 : 1;
  if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600 || stat.nlink < 1 || stat.nlink > maxLinks) {
    throw new LiveKeyCustodyError("insecure_root");
  }
}

/** Opens and pins every path component from `/` down to `targetPath` using `O_NOFOLLOW` at each component. */
export function openPinnedCustodyRoot(
  targetPath: string,
  uid: number,
  options?: { readonly createLeafDir?: boolean },
): PinnedCustodyRoot {
  const safe = assertSafeAbsolutePath(targetPath, false);
  const normalized = resolve(safe);
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) throw new LiveKeyCustodyError("invalid_root");

  const pinnedChain: PinnedChainSegment[] = [];
  let cur = "/";
  try {
    const rootOpen = openDirNoFollow("/");
    try {
      assertSafeAncestorMode(rootOpen.stat);
      pinnedChain.push({ path: "/", dev: rootOpen.stat.dev, ino: rootOpen.stat.ino });
    } finally {
      closeSync(rootOpen.fd);
    }

    for (let i = 0; i < parts.length; i += 1) {
      cur = join(cur, parts[i]!);
      const isLeaf = i === parts.length - 1;
      let opened: { readonly fd: number; readonly stat: Stats };
      try {
        opened = openDirNoFollow(cur);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && options?.createLeafDir) {
          mkdirSync(cur, { mode: 0o700 });
          opened = openDirNoFollow(cur);
        } else {
          throw error;
        }
      }
      try {
        if (isLeaf) {
          assertExactDirMode(opened.stat, uid);
        } else {
          assertSafeAncestorMode(opened.stat);
        }
        pinnedChain.push({ path: cur, dev: opened.stat.dev, ino: opened.stat.ino });
      } finally {
        closeSync(opened.fd);
      }
    }
  } catch (error) {
    throw closedError(error);
  }

  const withDirFd = <T>(body: (dirFd: number, at: (name: string) => string) => T): T => {
    let leafFd: number | undefined;
    try {
      for (let i = 0; i < pinnedChain.length; i += 1) {
        const seg = pinnedChain[i]!;
        const isLeaf = i === pinnedChain.length - 1;
        let opened: { readonly fd: number; readonly stat: Stats };
        try {
          opened = openDirNoFollow(seg.path);
        } catch (error) {
          if (error instanceof LiveKeyCustodyError) throw error;
          const errno = (error as NodeJS.ErrnoException).code;
          if (errno === "ENOENT" || errno === "ENOTDIR" || errno === "ELOOP") {
            throw new LiveKeyCustodyError("insecure_root");
          }
          throw closedError(error);
        }
        if (opened.stat.dev !== seg.dev || opened.stat.ino !== seg.ino) {
          closeSync(opened.fd);
          throw new LiveKeyCustodyError("insecure_root");
        }
        if (isLeaf) {
          try {
            assertExactDirMode(opened.stat, uid);
          } catch (error) {
            closeSync(opened.fd);
            throw error;
          }
          leafFd = opened.fd;
        } else {
          try {
            assertSafeAncestorMode(opened.stat);
          } finally {
            closeSync(opened.fd);
          }
        }
      }
      if (leafFd === undefined) throw new LiveKeyCustodyError("insecure_root");
      const dirFd = leafFd;
      const at = (name: string): string => {
        if (!isSafeEntryName(name)) throw new LiveKeyCustodyError("insecure_root");
        return `/proc/self/fd/${dirFd}/${name}`;
      };
      return body(dirFd, at);
    } finally {
      if (leafFd !== undefined) closeSync(leafFd);
    }
  };

  const openRegularFile = (
    _dirFd: number,
    at: (name: string) => string,
    name: string,
    flags: number,
    openOptions?: { readonly allowNlink2?: boolean },
  ): number => {
    let fd: number;
    try {
      fd = openSync(at(name), flags | constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      const errno = (error as NodeJS.ErrnoException).code;
      if (errno === "ELOOP" || errno === "EISDIR") throw new LiveKeyCustodyError("insecure_root");
      throw error;
    }
    try {
      const st = fstatSync(fd);
      assertExactFileMode(st, uid, openOptions?.allowNlink2 === true);
      return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  };

  const scrubAndUnlinkFile = (
    dirFd: number,
    at: (name: string) => string,
    name: string,
    scrubOptions?: { readonly allowNlink2?: boolean },
  ): boolean => {
    let fd: number;
    try {
      fd = openRegularFile(dirFd, at, name, constants.O_RDWR, scrubOptions);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    let overwrote = false;
    try {
      const size = fstatSync(fd).size;
      if (size > 0) {
        writeAllSync(fd, Buffer.alloc(size), 0);
        fsyncSync(fd);
        overwrote = true;
      }
    } finally {
      closeSync(fd);
    }
    try {
      unlinkSync(at(name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    fsyncSync(dirFd);
    return overwrote;
  };

  const verifyEntries = (verifyOptions?: { readonly allowRetiringHardlink?: boolean }): void => {
    for (let left = REPLACED_RETRIES; !entryLinksMatch(verifyOptions); left -= 1) {
      if (left === 0) throw new LiveKeyCustodyError("insecure_root");
      sleepSync(1);
    }
  };

  /** One full scan. False only for a link count without its pair; every other defect throws at once. */
  const entryLinksMatch = (verifyOptions?: { readonly allowRetiringHardlink?: boolean }): boolean =>
    withDirFd((dirFd, at) => {
      const names = readdirSync(`/proc/self/fd/${dirFd}`);
      const retiringInodes = new Set<string>();
      const statsByName = new Map<string, Stats>();
      for (const name of names) {
        if (!isSafeEntryName(name)) throw new LiveKeyCustodyError("insecure_root");
        let st: Stats;
        try {
          st = lstatSync(at(name));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw closedError(error);
        }
        if (st.isSymbolicLink() || !st.isFile() || st.uid !== uid || (st.mode & 0o7777) !== 0o600) {
          throw new LiveKeyCustodyError("insecure_root");
        }
        statsByName.set(name, st);
        if (name.endsWith(RETIRING_FILE_SUFFIX)) {
          retiringInodes.add(`${st.dev}:${st.ino}`);
        }
      }

      const keyInodes = new Set<string>();
      for (const [name, st] of statsByName) {
        if (name.endsWith(KEY_FILE_SUFFIX)) keyInodes.add(`${st.dev}:${st.ino}`);
      }

      for (const [name, st] of statsByName) {
        if (st.nlink === 1) continue;
        if (
          verifyOptions?.allowRetiringHardlink &&
          st.nlink === 2 &&
          ((name.endsWith(KEY_FILE_SUFFIX) && retiringInodes.has(`${st.dev}:${st.ino}`)) ||
            (name.endsWith(RETIRING_FILE_SUFFIX) && keyInodes.has(`${st.dev}:${st.ino}`)))
        ) {
          continue;
        }
        return false;
      }
      return true;
    });

  const hasMatchingRetiringLink = (dirFd: number, at: (name: string) => string, targetStat: Stats): boolean => {
    for (const entry of readdirSync(`/proc/self/fd/${dirFd}`)) {
      if (!entry.endsWith(RETIRING_FILE_SUFFIX) || !isSafeEntryName(entry)) continue;
      try {
        const st = lstatSync(at(entry));
        if (
          !st.isSymbolicLink() && st.isFile() && st.uid === uid &&
          (st.mode & 0o7777) === 0o600 && st.dev === targetStat.dev && st.ino === targetStat.ino
        ) {
          return true;
        }
      } catch { /* entry vanished between readdir and lstat */ }
    }
    return false;
  };

  type VerifiedRead = ReturnType<PinnedCustodyRoot["readVerifiedFile"]>;
  // A replacement by another process changes link counts between two calls of a reader.
  // Read again from the name, a bounded number of times; a count that stays wrong is still refused.
  const readVerifiedFile = (name: string): VerifiedRead => {
    for (let left = REPLACED_RETRIES; ; left -= 1) {
      const read = readVerifiedFileOnce(name);
      if (read.kind !== "links") return read;
      if (left === 0) return { kind: "insecure" };
      sleepSync(1);
    }
  };

  const readVerifiedFileOnce = (name: string): VerifiedRead | { readonly kind: "links" } => {
    try {
      return withDirFd((dirFd, at) => {
        let fd: number;
        try {
          fd = openSync(at(name), constants.O_RDONLY | constants.O_NOFOLLOW);
        } catch (error) {
          const errno = (error as NodeJS.ErrnoException).code;
          if (errno === "ELOOP" || errno === "EISDIR") return { kind: "insecure" } as const;
          if (errno === "ENOENT") return { kind: "absent" } as const;
          return { kind: "corrupt" } as const;
        }
        try {
          const st = fstatSync(fd);
          if (!st.isFile() || st.uid !== uid || (st.mode & 0o7777) !== 0o600) {
            return { kind: "insecure" } as const;
          }
          if (st.nlink !== 1) {
            // During an atomic key replacement between linkSync(key, retiring) and renameSync(tmp, key),
            // a live `.key` file legitimately has nlink===2 with a matching `.retiring` inside this 0700 root.
            if (!(st.nlink === 2 && name.endsWith(KEY_FILE_SUFFIX) && hasMatchingRetiringLink(dirFd, at, st))) {
              return { kind: "links" } as const;
            }
          }
          return { kind: "ok", bytes: readFileSync(fd) } as const;
        } catch {
          return { kind: "corrupt" } as const;
        } finally {
          closeSync(fd);
        }
      });
    } catch (error) {
      if (error instanceof LiveKeyCustodyError && error.code === "insecure_root") return { kind: "insecure" };
      return { kind: "corrupt" };
    }
  };

  const atomicWriteFile = (name: string, data: Buffer, writeOptions?: { readonly keepRetiring?: boolean }): void => {
    withDirFd((dirFd, at) => {
      const suffix = randomUUID();
      const tmp = `${name}.${suffix}${TMP_FILE_SUFFIX}`;
      const retiring = `${name}.${suffix}${RETIRING_FILE_SUFFIX}`;
      let linkedPrevious = false;
      let renamed = false;
      let tmpCreated = false;
      try {
        let hasPrevious = false;
        try {
          const st = lstatSync(at(name));
          assertExactFileMode(st, uid, false);
          hasPrevious = true;
        } catch (error) {
          if (error instanceof LiveKeyCustodyError) throw error;
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }

        const fd = openRegularFile(dirFd, at, tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
        tmpCreated = true;
        try {
          writeAllSync(fd, data);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }

        if (hasPrevious && writeOptions?.keepRetiring) {
          linkSync(at(name), at(retiring));
          linkedPrevious = true;
          fsyncSync(dirFd);
        }

        renameSync(at(tmp), at(name));
        renamed = true;
        fsyncSync(dirFd);

        if (linkedPrevious) {
          scrubAndUnlinkFile(dirFd, at, retiring);
          linkedPrevious = false;
        }
      } finally {
        if (!renamed && linkedPrevious) {
          // Rename did not happen: `.retiring` shares live inode -> unlink only, never scrub.
          try { unlinkSync(at(retiring)); fsyncSync(dirFd); } catch { /* best-effort */ }
        }
        if (!renamed && tmpCreated) {
          try { scrubAndUnlinkFile(dirFd, at, tmp); } catch { /* best-effort */ }
        }
      }
    });
  };

  const recoverOrphansLocked = (): void => {
    withDirFd((dirFd, at) => {
      const names = readdirSync(`/proc/self/fd/${dirFd}`);
      const liveKeyInodes = new Set<string>();
      for (const name of names) {
        if (!name.endsWith(KEY_FILE_SUFFIX)) continue;
        const st = lstatSync(at(name));
        assertExactFileMode(st, uid, true);
        liveKeyInodes.add(`${st.dev}:${st.ino}`);
      }
      for (const name of names) {
        if (name.endsWith(TMP_FILE_SUFFIX)) {
          scrubAndUnlinkFile(dirFd, at, name);
        } else if (name.endsWith(RETIRING_FILE_SUFFIX)) {
          const st = lstatSync(at(name));
          assertExactFileMode(st, uid, true);
          if (liveKeyInodes.has(`${st.dev}:${st.ino}`)) {
            if (st.nlink !== 2) throw new LiveKeyCustodyError("insecure_root");
            unlinkSync(at(name));
            fsyncSync(dirFd);
          } else {
            if (st.nlink !== 1) throw new LiveKeyCustodyError("insecure_root");
            scrubAndUnlinkFile(dirFd, at, name);
          }
        }
      }
    });
  };

  return Object.freeze({
    path: normalized,
    uid,
    pinnedChain: Object.freeze(pinnedChain),
    withDirFd,
    verifyEntries,
    openRegularFile,
    readVerifiedFile,
    atomicWriteFile,
    scrubAndUnlinkFile,
    recoverOrphansLocked,
  });
}

export function readLinuxBootId(): string {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch (error) {
    throw closedError(error);
  }
}

export function readProcessStartTimeTicks(pid: number): { readonly alive: boolean; readonly state?: string; readonly startTimeTicks?: string } {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { alive: false };
  let raw: string;
  try {
    raw = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return { alive: false };
    // EACCES means process exists under another UID -> alive (never steal).
    if (code === "EACCES" || code === "EPERM") return { alive: true };
    throw closedError(error);
  }
  const closeParen = raw.lastIndexOf(")");
  if (closeParen < 0) return { alive: false };
  const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
  const state = fields[0];
  const startTimeTicks = fields[19];
  if (!state || !startTimeTicks) return { alive: false };
  if (state === "Z" || state === "X" || state === "x") {
    return { alive: false, state, startTimeTicks };
  }
  return { alive: true, state, startTimeTicks };
}

export function currentProcessIdentity(): ProcessIdentity {
  const info = readProcessStartTimeTicks(process.pid);
  if (!info.alive || !info.startTimeTicks) {
    throw new LiveKeyCustodyError("unsupported_platform");
  }
  return {
    pid: process.pid,
    startTimeTicks: info.startTimeTicks,
    bootId: readLinuxBootId(),
  };
}

export function isProcessIdentityAlive(identity: ProcessIdentity): boolean {
  if (identity.bootId !== readLinuxBootId()) return false;
  const info = readProcessStartTimeTicks(identity.pid);
  if (!info.alive) return false;
  if (info.startTimeTicks === undefined) return true;
  return info.startTimeTicks === identity.startTimeTicks;
}

const isStrictId = (v: unknown): v is string => typeof v === "string" && STRICT_ID.test(v);
const isSurface = (v: unknown): v is LiveKeySurface => v === "store" || v === "send";

function parseDurableFenceState(bytes: Buffer): { readonly kind: "ok"; readonly state: DurableFenceState } | { readonly kind: "corrupt" } {
  try {
    const raw = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (raw.v !== 2) return { kind: "corrupt" };
    if (typeof raw.fenceToken !== "number" || !Number.isSafeInteger(raw.fenceToken) || raw.fenceToken < 0) return { kind: "corrupt" };
    if (typeof raw.custodyIncarnation !== "string" || raw.custodyIncarnation.length < 16) return { kind: "corrupt" };
    if (typeof raw.bootId !== "string" || raw.bootId.length < 8) return { kind: "corrupt" };
    if (raw.anchorToken !== null && typeof raw.anchorToken !== "string") return { kind: "corrupt" };
    if (typeof raw.anchorSeq !== "number" || !Number.isSafeInteger(raw.anchorSeq) || raw.anchorSeq < 0) return { kind: "corrupt" };
    if (!Array.isArray(raw.fences) || !Array.isArray(raw.intents)) return { kind: "corrupt" };

    let continuity: DatabaseContinuityRecord | null = null;
    if (raw.continuity !== null && raw.continuity !== undefined) {
      if (typeof raw.continuity !== "object") return { kind: "corrupt" };
      const c = raw.continuity as Record<string, unknown>;
      if (typeof c.databaseId !== "string" || c.databaseId.length === 0) return { kind: "corrupt" };
      if (typeof c.highWaterCommitSequence !== "number" || !Number.isSafeInteger(c.highWaterCommitSequence) || c.highWaterCommitSequence < 0) {
        return { kind: "corrupt" };
      }
      continuity = {
        databaseId: c.databaseId,
        highWaterCommitSequence: c.highWaterCommitSequence,
        ...(typeof c.databaseFilePath === "string" ? { databaseFilePath: c.databaseFilePath } : {}),
        ...(typeof c.databaseFileDev === "number" ? { databaseFileDev: c.databaseFileDev } : {}),
        ...(typeof c.databaseFileIno === "number" ? { databaseFileIno: c.databaseFileIno } : {}),
        ...(typeof c.externalRestoreEpoch === "string" ? { externalRestoreEpoch: c.externalRestoreEpoch } : {}),
      };
    }

    const fences: DurableFenceRecord[] = [];
    for (const item of raw.fences) {
      if (typeof item !== "object" || item === null) return { kind: "corrupt" };
      const rec = item as Record<string, unknown>;
      if (typeof rec.token !== "string" || rec.token.length === 0) return { kind: "corrupt" };
      if (typeof rec.createdAtFence !== "number" || !Number.isSafeInteger(rec.createdAtFence) || rec.createdAtFence < 0) {
        return { kind: "corrupt" };
      }
      if (rec.kind === "key") {
        if (typeof rec.id !== "string" || !/^[0-9a-f]{32}$/.test(rec.id) || typeof rec.keyRef !== "string" || !KEY_REF_RE.test(rec.keyRef)) {
          return { kind: "corrupt" };
        }
        fences.push({ token: rec.token, kind: "key", id: rec.id, keyRef: rec.keyRef, createdAtFence: rec.createdAtFence });
      } else if (rec.kind === "worktree") {
        if (!isStrictId(rec.tenant) || !isStrictId(rec.clone) || !isStrictId(rec.worktree) || typeof rec.persistent !== "boolean") {
          return { kind: "corrupt" };
        }
        fences.push({ token: rec.token, kind: "worktree", tenant: rec.tenant, clone: rec.clone, worktree: rec.worktree, persistent: rec.persistent, createdAtFence: rec.createdAtFence });
      } else if (rec.kind === "clone") {
        if (!isStrictId(rec.tenant) || !isStrictId(rec.clone) || typeof rec.persistent !== "boolean") {
          return { kind: "corrupt" };
        }
        fences.push({ token: rec.token, kind: "clone", tenant: rec.tenant, clone: rec.clone, persistent: rec.persistent, createdAtFence: rec.createdAtFence });
      } else if (rec.kind === "surface") {
        if (!isStrictId(rec.tenant) || !isStrictId(rec.clone) || !isStrictId(rec.worktree) || !isSurface(rec.surface) || typeof rec.persistent !== "boolean") {
          return { kind: "corrupt" };
        }
        fences.push({ token: rec.token, kind: "surface", tenant: rec.tenant, clone: rec.clone, worktree: rec.worktree, surface: rec.surface, persistent: rec.persistent, createdAtFence: rec.createdAtFence });
      } else {
        return { kind: "corrupt" };
      }
    }

    const intents: CustodyIntentRecord[] = [];
    for (const item of raw.intents) {
      if (typeof item !== "object" || item === null) return { kind: "corrupt" };
      const rec = item as Record<string, unknown>;
      if (typeof rec.opId !== "string" || rec.opId.length === 0) return { kind: "corrupt" };
      if (
        rec.kind !== "provision" && rec.kind !== "revoke-key" && rec.kind !== "revoke-worktree" &&
        rec.kind !== "revoke-clone" && rec.kind !== "revoke-surface" &&
        rec.kind !== "reauthorize-scope" && rec.kind !== "restore-invalidate"
      ) return { kind: "corrupt" };
      if (rec.status !== "intent" && rec.status !== "purge-pending" && rec.status !== "committed" && rec.status !== "aborted") {
        return { kind: "corrupt" };
      }
      if (typeof rec.fenceToken !== "number" || !Number.isSafeInteger(rec.fenceToken) || rec.fenceToken < 0) return { kind: "corrupt" };
      if (typeof rec.createdAtFence !== "number" || !Number.isSafeInteger(rec.createdAtFence) || rec.createdAtFence < 0) return { kind: "corrupt" };
      if (typeof rec.updatedAtFence !== "number" || !Number.isSafeInteger(rec.updatedAtFence) || rec.updatedAtFence < 0) return { kind: "corrupt" };
      intents.push({
        opId: rec.opId,
        kind: rec.kind,
        status: rec.status,
        fenceToken: rec.fenceToken,
        createdAtFence: rec.createdAtFence,
        updatedAtFence: rec.updatedAtFence,
        ...(typeof rec.bindingId === "string" ? { bindingId: rec.bindingId } : {}),
        ...(typeof rec.tenant === "string" ? { tenant: rec.tenant } : {}),
        ...(typeof rec.clone === "string" ? { clone: rec.clone } : {}),
        ...(typeof rec.worktree === "string" ? { worktree: rec.worktree } : {}),
        ...(isSurface(rec.surface) ? { surface: rec.surface } : {}),
        ...(typeof rec.slot === "string" ? { slot: rec.slot } : {}),
        ...(typeof rec.targetKeyRef === "string" ? { targetKeyRef: rec.targetKeyRef } : {}),
        ...(rec.expectedCurrentGeneration === null || typeof rec.expectedCurrentGeneration === "number"
          ? { expectedCurrentGeneration: rec.expectedCurrentGeneration } : {}),
        ...(rec.expectedCurrentKeyRef === null || typeof rec.expectedCurrentKeyRef === "string"
          ? { expectedCurrentKeyRef: rec.expectedCurrentKeyRef } : {}),
        ...(typeof rec.candidateGeneration === "number" ? { candidateGeneration: rec.candidateGeneration } : {}),
        ...(typeof rec.candidateKeyRef === "string" ? { candidateKeyRef: rec.candidateKeyRef } : {}),
        ...(rec.predecessorKeyRef === null || typeof rec.predecessorKeyRef === "string"
          ? { predecessorKeyRef: rec.predecessorKeyRef } : {}),
      });
    }

    return {
      kind: "ok",
      state: {
        v: 2,
        fenceToken: raw.fenceToken,
        custodyIncarnation: raw.custodyIncarnation,
        bootId: raw.bootId,
        anchorToken: raw.anchorToken,
        anchorSeq: raw.anchorSeq,
        continuity,
        fences,
        intents,
      },
    };
  } catch {
    return { kind: "corrupt" };
  }
}

function parseLoanRecord(bytes: Buffer): LoanDescriptor | null {
  try {
    const raw = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (raw.v !== 1) return null;
    if (typeof raw.loanId !== "string" || raw.loanId.length === 0) return null;
    if (typeof raw.pid !== "number" || !Number.isSafeInteger(raw.pid) || raw.pid <= 0) return null;
    if (typeof raw.startTimeTicks !== "string" || raw.startTimeTicks.length === 0) return null;
    if (typeof raw.bootId !== "string" || raw.bootId.length < 8) return null;
    if (typeof raw.bindingId !== "string" || !/^[0-9a-f]{32}$/.test(raw.bindingId)) return null;
    if (!isStrictId(raw.tenant) || !isStrictId(raw.clone) || !isStrictId(raw.worktree) || !isSurface(raw.surface) || !isStrictId(raw.slot)) {
      return null;
    }
    if (typeof raw.keyRef !== "string" || !KEY_REF_RE.test(raw.keyRef)) return null;
    return {
      loanId: raw.loanId,
      pid: raw.pid,
      startTimeTicks: raw.startTimeTicks,
      bootId: raw.bootId,
      bindingId: raw.bindingId,
      tenant: raw.tenant,
      clone: raw.clone,
      worktree: raw.worktree,
      surface: raw.surface,
      slot: raw.slot,
      keyRef: raw.keyRef,
    };
  } catch {
    return null;
  }
}

interface LockPayload {
  readonly v: 2;
  readonly holderId: string;
  readonly pid: number;
  readonly startTimeTicks: string;
  readonly bootId: string;
}

function parseLockPayload(bytes: Buffer): LockPayload | null {
  try {
    const raw = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (raw.v !== 2) return null;
    if (typeof raw.holderId !== "string" || raw.holderId.length === 0) return null;
    if (typeof raw.pid !== "number" || !Number.isSafeInteger(raw.pid) || raw.pid <= 0) return null;
    if (typeof raw.startTimeTicks !== "string" || raw.startTimeTicks.length === 0) return null;
    if (typeof raw.bootId !== "string" || raw.bootId.length < 8) return null;
    return {
      v: 2,
      holderId: raw.holderId,
      pid: raw.pid,
      startTimeTicks: raw.startTimeTicks,
      bootId: raw.bootId,
    };
  } catch {
    return null;
  }
}

function createInitialFenceState(): DurableFenceState {
  return {
    v: 2,
    fenceToken: 0,
    custodyIncarnation: randomBytes(16).toString("hex"),
    bootId: readLinuxBootId(),
    anchorToken: null,
    anchorSeq: 0,
    continuity: null,
    fences: [],
    intents: [],
  };
}

const inProcessQueues = new Map<string, Promise<unknown>>();

export function createFileFenceCoordinator(
  pinnedRoot: PinnedCustodyRoot,
  options: FileFenceCoordinatorOptions,
): FileFenceCoordinator {
  const { lockTimeoutMs } = options;

  function readState(): { readonly kind: "ok"; readonly state: DurableFenceState } | { readonly kind: "absent" } | { readonly kind: "insecure" } | { readonly kind: "corrupt" } {
    const read = pinnedRoot.readVerifiedFile(FENCE_NAME);
    if (read.kind !== "ok") return read;
    return parseDurableFenceState(read.bytes);
  }

  function writeStateRaw(state: DurableFenceState): void {
    const bytes = Buffer.from(`${JSON.stringify(state)}\n`, "utf8");
    pinnedRoot.atomicWriteFile(FENCE_NAME, bytes, { keepRetiring: false });
  }

  interface HeldLock {
    readonly dev: number;
    readonly ino: number;
    readonly holderId: string;
  }

  function tryAcquireLockOnce(identity: ProcessIdentity): HeldLock | null {
    return pinnedRoot.withDirFd((dirFd, at) => {
      const holderId = randomUUID();
      let fd: number;
      try {
        fd = openSync(at(LOCK_NAME), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      } catch (error) {
        const errno = (error as NodeJS.ErrnoException).code;
        if (errno === "EEXIST") return null;
        if (errno === "ELOOP" || errno === "EISDIR") throw new LiveKeyCustodyError("insecure_root");
        throw closedError(error);
      }
      try {
        const payload: LockPayload = {
          v: 2,
          holderId,
          pid: identity.pid,
          startTimeTicks: identity.startTimeTicks,
          bootId: identity.bootId,
        };
        writeAllSync(fd, Buffer.from(`${JSON.stringify(payload)}\n`, "utf8"));
        fsyncSync(fd);
        const st = fstatSync(fd);
        assertExactFileMode(st, pinnedRoot.uid, false);
        fsyncSync(dirFd);
        return { dev: st.dev, ino: st.ino, holderId };
      } catch (error) {
        try { unlinkSync(at(LOCK_NAME)); } catch { /* best-effort */ }
        throw closedError(error);
      } finally {
        closeSync(fd);
      }
    });
  }

  function verifyLockHeld(held: HeldLock): boolean {
    return pinnedRoot.withDirFd((dirFd, at) => {
      let fd: number;
      try {
        fd = pinnedRoot.openRegularFile(dirFd, at, LOCK_NAME, constants.O_RDONLY);
      } catch {
        return false;
      }
      try {
        const st = fstatSync(fd);
        if (st.dev !== held.dev || st.ino !== held.ino) return false;
        const parsed = parseLockPayload(readFileSync(fd));
        return parsed !== null && parsed.holderId === held.holderId;
      } finally {
        closeSync(fd);
      }
    });
  }

  function releaseLock(held: HeldLock): void {
    try {
      pinnedRoot.withDirFd((dirFd, at) => {
        let st: Stats;
        try {
          st = lstatSync(at(LOCK_NAME));
        } catch {
          return;
        }
        if (st.isFile() && st.dev === held.dev && st.ino === held.ino) {
          unlinkSync(at(LOCK_NAME));
          fsyncSync(dirFd);
        }
      });
    } catch {
      /* best-effort on shutdown */
    }
  }

  /** Reclaims `lockFileName` ONLY when its owning Linux process is provably dead (never on timer while alive). */
  function isLockOwnerDead(dirFd: number, at: (name: string) => string, lockFileName: string): { readonly dead: boolean; readonly dev?: number; readonly ino?: number } {
    let fd: number;
    try {
      fd = pinnedRoot.openRegularFile(dirFd, at, lockFileName, constants.O_RDONLY);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { dead: false };
      if (error instanceof LiveKeyCustodyError) throw error;
      throw closedError(error);
    }
    try {
      const st = fstatSync(fd);
      const bytes = readFileSync(fd);
      if (bytes.length === 0) {
        // Guard the microsecond window between O_CREAT|O_EXCL and writeSync.
        return { dead: Date.now() - st.mtimeMs > EMPTY_LOCK_GRACE_MS, dev: st.dev, ino: st.ino };
      }
      const parsed = parseLockPayload(bytes);
      if (parsed === null) {
        // Corrupt/unparseable lock file written by an older version or interrupted write: only reclaim if grace elapsed.
        return { dead: Date.now() - st.mtimeMs > EMPTY_LOCK_GRACE_MS, dev: st.dev, ino: st.ino };
      }
      return { dead: !isProcessIdentityAlive(parsed), dev: st.dev, ino: st.ino };
    } finally {
      closeSync(fd);
    }
  }

  function tryReclaimDeadLock(identity: ProcessIdentity): boolean {
    return pinnedRoot.withDirFd((dirFd, at) => {
      const status = isLockOwnerDead(dirFd, at, LOCK_NAME);
      if (!status.dead) return false;

      let reclaimFd: number;
      try {
        reclaimFd = openSync(at(RECLAIM_LOCK_NAME), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      } catch (error) {
        const errno = (error as NodeJS.ErrnoException).code;
        if (errno === "EEXIST") {
          const reclaimStatus = isLockOwnerDead(dirFd, at, RECLAIM_LOCK_NAME);
          if (reclaimStatus.dead) {
            try { unlinkSync(at(RECLAIM_LOCK_NAME)); fsyncSync(dirFd); } catch { /* lost race */ }
          }
          return false;
        }
        if (errno === "ELOOP" || errno === "EISDIR") throw new LiveKeyCustodyError("insecure_root");
        throw closedError(error);
      }
      let reclaimed = false;
      try {
        const payload: LockPayload = {
          v: 2,
          holderId: randomUUID(),
          pid: identity.pid,
          startTimeTicks: identity.startTimeTicks,
          bootId: identity.bootId,
        };
        writeAllSync(reclaimFd, Buffer.from(`${JSON.stringify(payload)}\n`, "utf8"));
        fsyncSync(reclaimFd);
        const recheck = isLockOwnerDead(dirFd, at, LOCK_NAME);
        if (recheck.dead && recheck.dev === status.dev && recheck.ino === status.ino) {
          try {
            unlinkSync(at(LOCK_NAME));
            fsyncSync(dirFd);
            reclaimed = true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw closedError(error);
          }
        }
      } finally {
        closeSync(reclaimFd);
        try { unlinkSync(at(RECLAIM_LOCK_NAME)); fsyncSync(dirFd); } catch { /* best-effort */ }
      }
      return reclaimed;
    });
  }

  async function runWithOsLock<T>(
    lockOptions: { readonly expectedFenceToken?: number },
    body: (ctx: LockContext) => T | Promise<T>,
  ): Promise<T> {
    const identity = currentProcessIdentity();
    const deadline = Date.now() + lockTimeoutMs;
    let held: HeldLock | null = null;
    for (;;) {
      held = tryAcquireLockOnce(identity);
      if (held !== null) break;
      if (tryReclaimDeadLock(identity)) {
        held = tryAcquireLockOnce(identity);
        if (held !== null) break;
      }
      if (Date.now() >= deadline) throw new LiveKeyCustodyError("custody_busy");
      await new Promise((done) => setTimeout(done, LOCK_POLL_MS));
    }

    try {
      pinnedRoot.verifyEntries({ allowRetiringHardlink: true });
      pinnedRoot.recoverOrphansLocked();
      pinnedRoot.verifyEntries({ allowRetiringHardlink: false });

      const read = readState();
      if (read.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
      if (read.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
      const currentState = read.kind === "ok" ? read.state : createInitialFenceState();

      if (lockOptions.expectedFenceToken !== undefined) {
        if (!Number.isSafeInteger(lockOptions.expectedFenceToken) || lockOptions.expectedFenceToken !== currentState.fenceToken) {
          throw new LiveKeyCustodyError("stale_fence_token");
        }
      }

      // Advance the monotonic fencing token durably before running any mutation.
      const nextFenceToken = currentState.fenceToken + 1;
      let latestState: DurableFenceState = { ...currentState, fenceToken: nextFenceToken };
      writeStateRaw(latestState);

      const assertFenceStillCurrent = (): void => {
        if (!verifyLockHeld(held!)) throw new LiveKeyCustodyError("stale_fence_token");
        const verifyRead = readState();
        if (verifyRead.kind !== "ok" || verifyRead.state.fenceToken !== latestState.fenceToken) {
          throw new LiveKeyCustodyError("stale_fence_token");
        }
      };

      const ctx: LockContext = {
        fenceToken: nextFenceToken,
        get state() { return latestState; },
        updateState(next: DurableFenceState): void {
          assertFenceStillCurrent();
          if (next.fenceToken < latestState.fenceToken) {
            throw new LiveKeyCustodyError("stale_fence_token");
          }
          latestState = next;
          writeStateRaw(latestState);
        },
        assertFenceStillCurrent,
      };

      return await body(ctx);
    } catch (error) {
      throw closedError(error);
    } finally {
      releaseLock(held);
    }
  }

  function withLock<T>(
    lockOptions: { readonly expectedFenceToken?: number },
    body: (ctx: LockContext) => T | Promise<T>,
  ): Promise<T> {
    const prev = inProcessQueues.get(pinnedRoot.path) ?? Promise.resolve();
    const turn = prev.then(() => runWithOsLock(lockOptions, body));
    inProcessQueues.set(pinnedRoot.path, turn.catch(() => undefined));
    return turn;
  }

  function initializeIfAbsent(init: () => DurableFenceState): DurableFenceState {
    const existing = readState();
    if (existing.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
    if (existing.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
    if (existing.kind === "ok") return existing.state;
    const identity = currentProcessIdentity();
    const held = tryAcquireLockOnce(identity);
    if (held === null) {
      const reread = readState();
      if (reread.kind === "ok") return reread.state;
      return init();
    }
    try {
      const recheck = readState();
      if (recheck.kind === "ok") return recheck.state;
      if (recheck.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
      if (recheck.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
      const created = init();
      writeStateRaw(created);
      return created;
    } finally {
      releaseLock(held);
    }
  }

  function tryRunWithLockSync<T>(body: () => T): { readonly acquired: true; readonly value: T } | { readonly acquired: false } {
    const identity = currentProcessIdentity();
    let held = tryAcquireLockOnce(identity);
    if (held === null) {
      if (tryReclaimDeadLock(identity)) {
        held = tryAcquireLockOnce(identity);
      }
      if (held === null) return { acquired: false };
    }
    try {
      pinnedRoot.verifyEntries({ allowRetiringHardlink: true });
      pinnedRoot.recoverOrphansLocked();
      pinnedRoot.verifyEntries({ allowRetiringHardlink: false });
      return { acquired: true, value: body() };
    } finally {
      releaseLock(held);
    }
  }

  function tryStartupOrphanRecovery(): boolean {
    return tryRunWithLockSync(() => true).acquired;
  }

  function currentFenceToken(): number {
    const read = readState();
    if (read.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
    if (read.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
    return read.kind === "ok" ? read.state.fenceToken : 0;
  }

  async function acquireFenceToken(): Promise<number> {
    return withLock({}, (ctx) => ctx.fenceToken);
  }

  function registerLoan(loan: Omit<LoanDescriptor, "loanId" | "pid" | "startTimeTicks" | "bootId">): RegisteredLoan {
    const identity = currentProcessIdentity();
    const loanId = randomUUID();
    const fileName = `${LOAN_PREFIX}${loanId}${LOAN_SUFFIX}`;
    const descriptor: LoanDescriptor = {
      ...loan,
      loanId,
      pid: identity.pid,
      startTimeTicks: identity.startTimeTicks,
      bootId: identity.bootId,
    };
    const bytes = Buffer.from(`${JSON.stringify({ v: 1, ...descriptor })}\n`, "utf8");
    pinnedRoot.withDirFd((dirFd, at) => {
      const fd = pinnedRoot.openRegularFile(dirFd, at, fileName, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
      try {
        writeAllSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      fsyncSync(dirFd);
    });
    let released = false;
    return {
      loanId,
      fileName,
      release(): void {
        if (released) return;
        released = true;
        try {
          pinnedRoot.withDirFd((dirFd, at) => {
            try { unlinkSync(at(fileName)); } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
            fsyncSync(dirFd);
          });
        } catch {
          /* best-effort on cleanup */
        }
      },
    };
  }

  function listAndReapLoans(matches: (loan: LoanDescriptor) => boolean): { readonly active: readonly LoanDescriptor[]; readonly reapedDead: number } {
    return pinnedRoot.withDirFd((dirFd, at) => {
      const names = readdirSync(`/proc/self/fd/${dirFd}`);
      const active: LoanDescriptor[] = [];
      let reapedDead = 0;
      for (const name of names) {
        if (!name.startsWith(LOAN_PREFIX) || !name.endsWith(LOAN_SUFFIX)) continue;
        let fd: number;
        try {
          fd = pinnedRoot.openRegularFile(dirFd, at, name, constants.O_RDONLY);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        let bytes: Buffer;
        try {
          bytes = readFileSync(fd);
        } finally {
          closeSync(fd);
        }
        if (bytes.length === 0) continue; // in-flight creation; re-checked on next poll
        const parsed = parseLoanRecord(bytes);
        if (parsed === null) throw new LiveKeyCustodyError("custody_corrupt");
        if (!matches(parsed)) continue;
        if (!isProcessIdentityAlive({ pid: parsed.pid, startTimeTicks: parsed.startTimeTicks, bootId: parsed.bootId })) {
          try { unlinkSync(at(name)); fsyncSync(dirFd); } catch { /* already gone */ }
          reapedDead += 1;
        } else {
          active.push(parsed);
        }
      }
      return { active, reapedDead };
    });
  }

  async function drainLoans(
    matches: (loan: LoanDescriptor) => boolean,
    timeoutMs: number,
    hasInMemoryLoan?: () => boolean,
  ): Promise<{ readonly drainedCount: number; readonly reapedDeadCount: number; readonly timedOut: boolean }> {
    const deadline = Date.now() + timeoutMs;
    const observedIds = new Set<string>();
    let reapedDeadCount = 0;

    for (;;) {
      const scan = listAndReapLoans(matches);
      reapedDeadCount += scan.reapedDead;
      for (const loan of scan.active) observedIds.add(loan.loanId);
      const inMemActive = hasInMemoryLoan ? hasInMemoryLoan() : false;
      if (scan.active.length === 0 && !inMemActive) {
        return { drainedCount: observedIds.size + reapedDeadCount, reapedDeadCount, timedOut: false };
      }
      if (Date.now() >= deadline) {
        return { drainedCount: observedIds.size + reapedDeadCount, reapedDeadCount, timedOut: true };
      }
      await new Promise((done) => setTimeout(done, LOCK_POLL_MS));
    }
  }

  return Object.freeze({
    readState,
    initializeIfAbsent,
    acquireFenceToken,
    currentFenceToken,
    withLock,
    tryRunWithLockSync,
    tryStartupOrphanRecovery,
    registerLoan,
    listAndReapLoans,
    drainLoans,
  });
}

export interface ExternalAnchorRecord {
  readonly v: 1;
  readonly token: string;
  readonly seq: number;
  readonly bootId: string;
}

/** Reads and verifies an external non-rollbackable restore anchor file (`O_NOFOLLOW`, `uid`, `0600`, `nlink===1`). */
export function readExternalAnchor(anchorPath: string, uid: number): ExternalAnchorRecord | null {
  const safe = assertSafeAbsolutePath(anchorPath, false);
  const parent = openPinnedCustodyRoot(dirname(safe), uid, { createLeafDir: false });
  const name = basename(safe);
  const read = parent.readVerifiedFile(name);
  if (read.kind === "absent") return null;
  if (read.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
  if (read.kind === "corrupt") throw new LiveKeyCustodyError("restore_rollback_detected");
  try {
    const raw = JSON.parse(read.bytes.toString("utf8")) as Record<string, unknown>;
    if (raw.v !== 1 || typeof raw.token !== "string" || raw.token.length < 16 || typeof raw.seq !== "number" || !Number.isSafeInteger(raw.seq) || raw.seq < 1 || typeof raw.bootId !== "string") {
      throw new LiveKeyCustodyError("restore_rollback_detected");
    }
    return { v: 1, token: raw.token, seq: raw.seq, bootId: raw.bootId };
  } catch (error) {
    if (error instanceof LiveKeyCustodyError) throw error;
    throw new LiveKeyCustodyError("restore_rollback_detected");
  }
}

/** Writes an external non-rollbackable restore anchor atomically (`0600`, `nlink===1`, `O_NOFOLLOW`). */
export function writeExternalAnchor(anchorPath: string, uid: number, record: ExternalAnchorRecord): void {
  const safe = assertSafeAbsolutePath(anchorPath, false);
  const parent = openPinnedCustodyRoot(dirname(safe), uid, { createLeafDir: true });
  const name = basename(safe);
  parent.atomicWriteFile(name, Buffer.from(`${JSON.stringify(record)}\n`, "utf8"), { keepRetiring: false });
}
