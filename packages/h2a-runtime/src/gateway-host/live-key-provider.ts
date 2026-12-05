/** L4b-H (LIVE §10, plan/09 row 22): host custody of the keys that protect the
 * latest local content. The database holds a key reference and ciphertext;
 * the key bytes live here, in a Linux host directory that overlaps no database
 * and no observed worktree, and are never part of a database backup.
 *
 * Custody decisions of this lot:
 * - Linux-only boundary: unsupported platforms fail closed inside
 *   `createLiveKeyCustody()` before touching the filesystem. Root ownership,
 *   mode (`0700` directory, `0600` regular files), non-symlink file types, and
 *   safe absolute paths are enforced directly at the custody boundary.
 * - One key state per binding (tenant, clone, worktree, slot). A binding holds
 *   at most two active keys (current plus one predecessor awaiting explicit
 *   retirement after replacement commit). At capacity, provisioning is refused
 *   (`key_capacity_reached`) rather than automatically evicting an older key.
 * - Retirement is explicit and conditioned on binding and generation, with
 *   optional optimistic concurrency guards (`expectedGeneration`,
 *   `expectedCurrentGeneration`, `expectedCurrentKeyRef`). Mutations are
 *   serialized across callers and OS processes by a `0600` file lock under the
 *   custody root. Worktree and clone revocations fence concurrent key loans
 *   and provisioning (both in-memory and durably on disk) and drain in-flight
 *   `withKey` loans before reporting completion.
 * - Logical revocation vs. verified cryptographic erasure: local filesystem
 *   custody performs logical revocation (removing keys from active state,
 *   refusing new loans, draining in-flight loans) plus best-effort overwrite of
 *   superseded files via a crash-recoverable `.retiring` hardlink. Receipts
 *   explicitly report `verifiedCryptographicErasure: false` and never treat an
 *   absent or unreadable key as proof of destruction. Local filesystem
 *   overwrite cannot prove physical erasure on persistent, copy-on-write, or
 *   flash media, nor can it retroactively erase previously copied keys or
 *   extracted plaintext.
 * - A reference names the binding, the incarnation of its key state and a
 *   generation. A state lost or restored elsewhere starts a new incarnation,
 *   so a reference kept by a restored database never matches a fresh key.
 * - Provisioning is an explicit host act. Reading the current reference never
 *   mints a key, and a revoked binding has none until the host provisions again.
 * - Every refusal is a closed code. No key byte reaches a receipt, a status or
 *   an error, and no local path reaches a status or an error message.
 *
 * `provider()` returns the shape of the neutral `KeyProviderPort` of
 * `@sentropic/engram-live` (content-policy). This module imports no copy of
 * that package: the composition lot checks the type against the installed one.
 * The sealed envelope and its algorithm belong to the storage seat, which
 * borrows a key through `withKey`.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, futimesSync, linkSync, lstatSync,
  mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync,
  unlinkSync, writeSync, type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const LIVE_KEY_BYTES = 32;
/** The current key and at most one predecessor awaiting explicit retirement. */
export const LIVE_KEY_MAX_ACTIVE = 2;
const REF_VERSION = "lk1";
const KEY_FILE_SUFFIX = ".key"; // also a protected basename suffix of the neutral content policy
const TMP_FILE_SUFFIX = ".tmp";
const RETIRING_FILE_SUFFIX = ".retiring";
const LOCK_NAME = "custody.lock";
const RECLAIM_LOCK_NAME = "custody.lock.reclaim";
const FENCE_NAME = "custody.fence";
const STALE_LOCK_MS = 30_000;
const LOCK_POLL_MS = 10;
const DEFAULT_LOCK_TIMEOUT_MS = 2_000;
const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;
const MAX_GENERATION = 9_999_999_999;
const MAX_SYMLINK_DEPTH = 40;
const STRICT_ID = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const KEY_REF = /^lk1\.([0-9a-f]{32})\.([0-9a-f]{16})\.([0-9]{10})$/;
const KEY_BASENAME = /^([0-9a-f]{32})\.key$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const TRAVERSAL_SEGMENT = /(?:^|\/)\.\.(?:\/|$)/;

export interface LiveKeyScope { readonly tenant: string; readonly clone: string; readonly worktree: string }
export interface LiveKeyBinding extends LiveKeyScope { readonly slot: string }

export type LiveKeyCustodyErrorCode =
  | "unsupported_platform" | "invalid_root" | "insecure_root" | "database_roots_required" | "custody_overlap"
  | "invalid_binding" | "invalid_key_ref" | "key_scope_mismatch" | "unknown_key_ref"
  | "key_capacity_reached" | "key_generation_mismatch" | "stale_key_generation"
  | "custody_fenced" | "revocation_drain_timeout"
  | "custody_busy" | "custody_corrupt" | "custody_io" | "key_generation_exhausted";
/** The message is the code: nothing caller-supplied or secret is interpolated. */
export class LiveKeyCustodyError extends Error {
  readonly code: LiveKeyCustodyErrorCode;
  /** System error name of a `custody_io` failure, without its path. */
  readonly errno: string | undefined;
  constructor(code: LiveKeyCustodyErrorCode, errno?: string) {
    super(code); this.name = "LiveKeyCustodyError"; this.code = code; this.errno = errno;
  }
}
/** A filesystem error names a local path: only its system code leaves this module. */
function closed(error: unknown): LiveKeyCustodyError {
  if (error instanceof LiveKeyCustodyError) return error;
  const errno = (error as NodeJS.ErrnoException | null)?.code;
  return new LiveKeyCustodyError("custody_io", typeof errno === "string" ? errno : undefined);
}

export type LiveKeyRefStatus =
  | { readonly state: "available"; readonly keyRef: string }
  | { readonly state: "unavailable"; readonly reason: "key-not-provisioned" | "key-revoked" | "custody-unreadable" };
export type LiveKeyDenial =
  | "invalid-key-ref" | "key-scope-mismatch" | "key-missing" | "key-revoked" | "custody-fenced" | "custody-unreadable";
export type LiveKeyUse<T> =
  | { readonly state: "used"; readonly value: T }
  | { readonly state: "denied"; readonly reason: LiveKeyDenial };
export type LiveKeyRevocationReason = "superseded" | "unregistered" | "clone-revoked";
export type LiveKeyErasureStatus =
  | "logical-revocation" | "verified-cryptographic-erasure" | "unverified-absent";

/** Structurally the neutral `KeyProviderPort`: a read, never a mint. */
export interface LiveKeyProvider { currentKeyRef(): Promise<LiveKeyRefStatus> }

export interface LiveKeyProvisionOptions {
  /** Optimistic guard: must match the current active keyRef (`null` when none is active). */
  readonly expectedCurrentKeyRef?: string | null;
  /** Optimistic guard: must match the current active generation (`null` when none is active). */
  readonly expectedCurrentGeneration?: number | null;
}
export interface LiveKeyProvisionReceipt {
  readonly keyRef: string;
  readonly generation: number;
  /** Still readable until explicitly retired after the replacement commits. */
  readonly predecessor: string | null;
}

export interface LiveKeyRevokeOptions {
  /** Target generation expected to match `keyRef` (fails with `key_generation_mismatch`). */
  readonly expectedGeneration?: number;
  /** Optimistic guard: requires the binding's current active generation to match (`stale_key_generation`). */
  readonly expectedCurrentGeneration?: number;
  /** Optimistic guard: requires the binding's current active keyRef to match (`stale_key_generation`). */
  readonly expectedCurrentKeyRef?: string;
}
export interface LiveKeyRevocationReceipt {
  /** Explicit guarantee level: local filesystem custody reports logical revocation or unverified absence, never verified cryptographic erasure. */
  readonly erasureStatus: LiveKeyErasureStatus;
  /** True only when custody verified and logically revoked the target key or scope after draining in-flight loans. */
  readonly logicalRevocation: boolean;
  /** Always false for local filesystem custody: file overwrite is best-effort only. */
  readonly verifiedCryptographicErasure: false;
  readonly reason: LiveKeyRevocationReason;
  /** Key references logically removed from active custody in this call (not proof of physical erasure). */
  readonly revoked: readonly string[];
  /** Number of in-flight `withKey` loans drained before reporting completion. */
  readonly drainedLoans: number;
  /** Whether a best-effort overwrite of superseded key file bytes was performed. */
  readonly storageOverwrite: "best-effort" | "none";
}

export interface LiveKeyCustodyOptions {
  /** Host-managed Linux key directory, created `0700` when absent. */
  readonly root: string;
  /** Every directory that holds a database file, its WAL or a backup. At least one. */
  readonly databaseRoots: readonly string[];
  /** Worktree roots and Git directories known when the custody opens. */
  readonly observedRoots: readonly string[];
  /** How long a writer waits for the custody file lock before `custody_busy`. */
  readonly lockTimeoutMs?: number;
  /** How long a revocation waits for in-flight `withKey` loans to drain before `revocation_drain_timeout`. */
  readonly drainTimeoutMs?: number;
}
export interface LiveKeyCustody {
  provider(binding: LiveKeyBinding): LiveKeyProvider;
  /** Explicit host act: mints the current key of a binding; refuses at capacity (`key_capacity_reached`). */
  provision(binding: LiveKeyBinding, options?: LiveKeyProvisionOptions): Promise<LiveKeyProvisionReceipt>;
  /** Lends a copy of one key for one use, zeroed afterwards. A denial never calls `use`. */
  withKey<T>(binding: LiveKeyBinding, keyRef: string, use: (key: Uint8Array) => T | Promise<T>): Promise<LiveKeyUse<T>>;
  /** Explicit retirement: logically revokes one key conditioned on binding and generation, drains loans, and performs best-effort overwrite. */
  revoke(binding: LiveKeyBinding, keyRef: string, options?: LiveKeyRevokeOptions): Promise<LiveKeyRevocationReceipt>;
  /** Unregister: fences and logically revokes every key of one worktree after draining in-flight loans. */
  revokeWorktree(scope: LiveKeyScope): Promise<LiveKeyRevocationReceipt>;
  /** Explicit clone revocation: fences and logically revokes every key of one clone after draining in-flight loans. */
  revokeClone(scope: Pick<LiveKeyScope, "tenant" | "clone">): Promise<LiveKeyRevocationReceipt>;
  /** Refuses a worktree or database location, declared later, that overlaps the key directory. */
  assertSeparate(path: string): void;
  /** Local backup coordination only; never a fact or a publication payload. */
  custodyManifest(): { readonly keyDirectory: string; readonly keyFileSuffix: string; readonly databaseBackup: "excluded" };
}

interface KeyState {
  readonly binding: LiveKeyBinding;
  /** Random incarnation of this state, part of every reference it mints. */
  readonly epoch: string;
  /** Next generation to mint; it only grows, so a reference is never minted twice. */
  readonly next: number;
  /** Ascending; the last one is current. Each pairs with 32 key bytes after the header. */
  readonly active: readonly number[];
}
type Loaded =
  | { readonly kind: "absent" }
  | { readonly kind: "insecure" }
  | { readonly kind: "corrupt" }
  | { readonly kind: "state"; readonly state: KeyState; readonly keys: readonly Buffer[] };

type DurableFenceRecord =
  | { readonly token: string; readonly kind: "key"; readonly id: string; readonly keyRef: string }
  | { readonly token: string; readonly kind: "worktree"; readonly tenant: string; readonly clone: string; readonly worktree: string }
  | { readonly token: string; readonly kind: "clone"; readonly tenant: string; readonly clone: string };

type FenceReadResult =
  | { readonly kind: "ok"; readonly fences: readonly DurableFenceRecord[] }
  | { readonly kind: "insecure" }
  | { readonly kind: "corrupt" };

interface ActiveLoan {
  readonly id: string;
  readonly binding: LiveKeyBinding;
  readonly keyRef: string;
  readonly done: Promise<void>;
}
interface InMemoryFence {
  readonly token: string;
  readonly blocksProvision: boolean;
  readonly matchesBinding: (binding: LiveKeyBinding) => boolean;
  readonly matchesLoan: (id: string, binding: LiveKeyBinding, keyRef: string) => boolean;
}
interface RootRuntime {
  queue: Promise<unknown>;
  readonly loans: Set<ActiveLoan>;
  readonly fences: Set<InMemoryFence>;
}
const rootRuntimes = new Map<string, RootRuntime>();
function getRootRuntime(root: string): RootRuntime {
  let runtime = rootRuntimes.get(root);
  if (runtime === undefined) {
    runtime = { queue: Promise.resolve(), loans: new Set(), fences: new Set() };
    rootRuntimes.set(root, runtime);
  }
  return runtime;
}

const strict = (value: unknown): value is string => typeof value === "string" && STRICT_ID.test(value);
const wipe = (buffers: readonly Uint8Array[]): void => { for (const buffer of buffers) buffer.fill(0); };
const isPositiveSafeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const isPositiveTimeout = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

function bindingOf(value: unknown): LiveKeyBinding {
  const candidate = (value ?? {}) as Partial<LiveKeyBinding>;
  if (typeof value !== "object" || value === null || ![candidate.tenant, candidate.clone, candidate.worktree, candidate.slot].every(strict)) {
    throw new LiveKeyCustodyError("invalid_binding");
  }
  return { tenant: candidate.tenant!, clone: candidate.clone!, worktree: candidate.worktree!, slot: candidate.slot! };
}
function bindingsEqual(left: LiveKeyBinding, right: LiveKeyBinding): boolean {
  return left.tenant === right.tenant && left.clone === right.clone && left.worktree === right.worktree && left.slot === right.slot;
}
function bindingId(binding: LiveKeyBinding): string {
  const identity = JSON.stringify([binding.tenant, binding.clone, binding.worktree, binding.slot]);
  return createHash("sha256").update(`h2a-live-key-binding/1\0${identity}`).digest("hex").slice(0, 32);
}
const keyRefOf = (id: string, state: Pick<KeyState, "epoch">, generation: number): string =>
  `${REF_VERSION}.${id}.${state.epoch}.${String(generation).padStart(10, "0")}`;

function assertSafePath(value: unknown, allowFilesystemRoot = false): string {
  if (typeof value !== "string" || value.length === 0 || CONTROL_CHARS.test(value) || !isAbsolute(value) || TRAVERSAL_SEGMENT.test(value)) {
    throw new LiveKeyCustodyError("invalid_root");
  }
  if (!allowFilesystemRoot && resolve(value) === "/") {
    throw new LiveKeyCustodyError("invalid_root");
  }
  return value;
}

/** Resolves symlinks (including dangling symlinks) component-by-component so a link cannot hide an overlap. */
function canonical(input: string, depth = 0): string {
  if (depth > MAX_SYMLINK_DEPTH) throw new LiveKeyCustodyError("insecure_root");
  const normalized = resolve(input);
  const parts = normalized.split("/").filter(Boolean);
  let current = "/";
  for (let i = 0; i < parts.length; i += 1) {
    const candidate = join(current, parts[i]!);
    let st;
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
      return canonical(remainder.length > 0 ? join(resolvedTarget, ...remainder) : resolvedTarget, depth + 1);
    }
    current = candidate;
  }
  return current;
}

const within = (parent: string, child: string): boolean => {
  const tail = relative(parent, child);
  return tail === "" || (!isAbsolute(tail) && tail !== ".." && !tail.startsWith(`..${sep}`));
};
const overlaps = (left: string, right: string): boolean => within(left, right) || within(right, left);

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeAllSync(fd: number, data: Buffer, position?: number): void {
  let written = 0;
  while (written < data.length) {
    const chunk = position === undefined
      ? writeSync(fd, data, written, data.length - written)
      : writeSync(fd, data, written, data.length - written, position + written);
    if (chunk <= 0) throw new LiveKeyCustodyError("custody_io", "EIO");
    written += chunk;
  }
}

/** Verifies the custody root directory: non-symlink directory, owned by current uid, mode 0700 (no group/other access). */
function verifyRootDir(dirPath: string, uid: number): string {
  let entry;
  try { entry = lstatSync(dirPath); } catch (error) { throw closed(error); }
  if (entry.isSymbolicLink() || !entry.isDirectory()) throw new LiveKeyCustodyError("insecure_root");
  let fd: number;
  try {
    fd = openSync(dirPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    const errno = (error as NodeJS.ErrnoException).code;
    if (errno === "ELOOP" || errno === "ENOTDIR") throw new LiveKeyCustodyError("insecure_root");
    throw closed(error);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0 || (st.mode & 0o700) !== 0o700) {
      throw new LiveKeyCustodyError("insecure_root");
    }
  } finally {
    closeSync(fd);
  }
  return realpathSync(dirPath);
}

/** Verifies every entry inside the custody root is an owner-only regular file (never a symlink or subdirectory). */
function verifyRootEntries(rootDir: string, uid: number): void {
  for (const name of readdirSync(rootDir)) {
    if (name.includes("/") || name.includes("\0") || name === "." || name === "..") {
      throw new LiveKeyCustodyError("insecure_root");
    }
    const entryPath = join(rootDir, name);
    let st;
    try {
      st = lstatSync(entryPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.uid !== uid || (st.mode & 0o7077) !== 0) {
      throw new LiveKeyCustodyError("insecure_root");
    }
  }
}

function openVerifiedRegularFile(filePath: string, flags: number, uid: number): number {
  let fd: number;
  try {
    fd = openSync(filePath, flags | constants.O_NOFOLLOW);
  } catch (error) {
    const errno = (error as NodeJS.ErrnoException).code;
    if (errno === "ELOOP" || errno === "EISDIR") throw new LiveKeyCustodyError("insecure_root");
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== uid || (st.mode & 0o7077) !== 0) {
      throw new LiveKeyCustodyError("insecure_root");
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Best-effort overwrite of an open regular file descriptor followed by unlink.
 * Does NOT guarantee physical erasure on copy-on-write or flash storage. */
function scrubAndUnlink(filePath: string, uid: number): void {
  let fd: number;
  try {
    fd = openVerifiedRegularFile(filePath, constants.O_RDWR, uid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const size = fstatSync(fd).size;
    if (size > 0) {
      writeAllSync(fd, Buffer.alloc(size), 0);
      fsyncSync(fd);
    }
  } finally {
    closeSync(fd);
  }
  try { unlinkSync(filePath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  syncDirectory(dirname(filePath));
}

function encode(state: KeyState, keys: readonly Buffer[]): Buffer {
  return Buffer.concat([Buffer.from(`${JSON.stringify({ v: 1, binding: state.binding, epoch: state.epoch, next: state.next, active: state.active })}\n`), ...keys]);
}
/** The header is JSON; key bytes follow as raw bytes and never become a string. */
function decode(bytes: Buffer, id: string): Loaded {
  try {
    const end = bytes.indexOf(0x0a);
    if (end < 0) return { kind: "corrupt" };
    const header = JSON.parse(bytes.subarray(0, end).toString("utf8")) as { v?: unknown; binding?: unknown; epoch?: unknown; next?: unknown; active?: unknown };
    const binding = bindingOf(header.binding);
    const active = header.active; const next = header.next; const epoch = header.epoch;
    if (header.v !== 1 || bindingId(binding) !== id || typeof epoch !== "string" || !/^[0-9a-f]{16}$/.test(epoch) ||
      !Number.isSafeInteger(next) || (next as number) < 1 || !Array.isArray(active) || active.length > LIVE_KEY_MAX_ACTIVE ||
      bytes.length !== end + 1 + active.length * LIVE_KEY_BYTES) return { kind: "corrupt" };
    let previous = 0;
    for (const generation of active as unknown[]) {
      if (!Number.isSafeInteger(generation) || (generation as number) <= previous || (generation as number) >= (next as number)) return { kind: "corrupt" };
      previous = generation as number;
    }
    const keys = (active as number[]).map((_, index) => Buffer.from(bytes.subarray(end + 1 + index * LIVE_KEY_BYTES, end + 1 + (index + 1) * LIVE_KEY_BYTES)));
    return { kind: "state", state: { binding, epoch, next: next as number, active: active as number[] }, keys };
  } catch { return { kind: "corrupt" }; }
}

function parseDurableFenceRecords(bytes: Buffer): FenceReadResult {
  try {
    const parsed = JSON.parse(bytes.toString("utf8")) as { v?: unknown; fences?: unknown };
    if (parsed.v !== 1 || !Array.isArray(parsed.fences)) return { kind: "corrupt" };
    const fences: DurableFenceRecord[] = [];
    for (const item of parsed.fences) {
      if (typeof item !== "object" || item === null) return { kind: "corrupt" };
      const rec = item as Record<string, unknown>;
      if (typeof rec.token !== "string" || rec.token.length === 0) return { kind: "corrupt" };
      if (rec.kind === "key") {
        if (typeof rec.id !== "string" || !/^[0-9a-f]{32}$/.test(rec.id) || typeof rec.keyRef !== "string" || !KEY_REF.test(rec.keyRef)) {
          return { kind: "corrupt" };
        }
        fences.push({ token: rec.token, kind: "key", id: rec.id, keyRef: rec.keyRef });
      } else if (rec.kind === "worktree") {
        if (!strict(rec.tenant) || !strict(rec.clone) || !strict(rec.worktree)) return { kind: "corrupt" };
        fences.push({ token: rec.token, kind: "worktree", tenant: rec.tenant, clone: rec.clone, worktree: rec.worktree });
      } else if (rec.kind === "clone") {
        if (!strict(rec.tenant) || !strict(rec.clone)) return { kind: "corrupt" };
        fences.push({ token: rec.token, kind: "clone", tenant: rec.tenant, clone: rec.clone });
      } else {
        return { kind: "corrupt" };
      }
    }
    return { kind: "ok", fences };
  } catch {
    return { kind: "corrupt" };
  }
}

function durableFenceMatchesBinding(record: DurableFenceRecord, binding: LiveKeyBinding): boolean {
  if (record.kind === "worktree") {
    return record.tenant === binding.tenant && record.clone === binding.clone && record.worktree === binding.worktree;
  }
  if (record.kind === "clone") {
    return record.tenant === binding.tenant && record.clone === binding.clone;
  }
  return false;
}
function durableFenceMatchesLoan(record: DurableFenceRecord, id: string, binding: LiveKeyBinding, keyRef: string): boolean {
  if (record.kind === "key") return record.id === id && record.keyRef === keyRef;
  return durableFenceMatchesBinding(record, binding);
}

export function createLiveKeyCustody(options: LiveKeyCustodyOptions): LiveKeyCustody {
  // F9: Unsupported platforms fail closed directly at the custody boundary before any filesystem access.
  if (process.platform !== "linux" || typeof process.getuid !== "function") {
    throw new LiveKeyCustodyError("unsupported_platform");
  }
  if (typeof options !== "object" || options === null) throw new LiveKeyCustodyError("invalid_root");
  const uid = process.getuid();
  const rootInput = assertSafePath(options.root, false);
  if (!Array.isArray(options.databaseRoots) || options.databaseRoots.length === 0) {
    throw new LiveKeyCustodyError("database_roots_required");
  }
  if (options.observedRoots !== undefined && !Array.isArray(options.observedRoots)) {
    throw new LiveKeyCustodyError("invalid_root");
  }
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  if (!isPositiveTimeout(lockTimeoutMs) || !isPositiveTimeout(drainTimeoutMs)) {
    throw new LiveKeyCustodyError("invalid_root");
  }

  // Separation is decided before anything is created at the requested location.
  let requested: string;
  try { requested = canonical(rootInput); } catch (error) { throw closed(error); }
  const separate = (path: string, from: string): void => {
    const safe = assertSafePath(path, true);
    let resolved: string;
    try { resolved = canonical(safe); } catch (error) { throw closed(error); }
    if (overlaps(from, resolved)) throw new LiveKeyCustodyError("custody_overlap");
  };
  for (const path of [...options.databaseRoots, ...(options.observedRoots ?? [])]) separate(path, requested);

  // Create or verify the custody root directory without following a symlink at the root itself.
  let root: string;
  try {
    let existed = false;
    try {
      const existing = lstatSync(rootInput);
      if (existing.isSymbolicLink() || !existing.isDirectory()) throw new LiveKeyCustodyError("insecure_root");
      existed = true;
    } catch (error) {
      if (error instanceof LiveKeyCustodyError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!existed) {
      mkdirSync(rootInput, { recursive: true, mode: 0o700 });
    }
    root = verifyRootDir(rootInput, uid);
    verifyRootEntries(root, uid);
  } catch (error) { throw closed(error); }

  const lockPath = join(root, LOCK_NAME);
  const reclaimLockPath = join(root, RECLAIM_LOCK_NAME);
  const fencePath = join(root, FENCE_NAME);
  const runtime = getRootRuntime(root);

  const fileOf = (id: string): string => {
    if (!/^[0-9a-f]{32}$/.test(id)) throw new LiveKeyCustodyError("invalid_key_ref");
    const target = join(root, `${id}${KEY_FILE_SUFFIX}`);
    if (dirname(target) !== root) throw new LiveKeyCustodyError("insecure_root");
    return target;
  };

  function readVerifiedFile(path: string): { kind: "ok"; bytes: Buffer } | { kind: "absent" } | { kind: "insecure" } | { kind: "corrupt" } {
    let fd: number;
    try {
      fd = openVerifiedRegularFile(path, constants.O_RDONLY, uid);
    } catch (error) {
      if (error instanceof LiveKeyCustodyError && error.code === "insecure_root") return { kind: "insecure" };
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
      return { kind: "corrupt" };
    }
    try {
      return { kind: "ok", bytes: readFileSync(fd) };
    } catch {
      return { kind: "corrupt" };
    } finally {
      closeSync(fd);
    }
  }

  function load(id: string): Loaded {
    try { verifyRootDir(root, uid); } catch { return { kind: "insecure" }; }
    const read = readVerifiedFile(fileOf(id));
    if (read.kind !== "ok") return read;
    try { return decode(read.bytes, id); } finally { read.bytes.fill(0); }
  }

  function readFenceRecords(): FenceReadResult {
    const read = readVerifiedFile(fencePath);
    if (read.kind === "absent") return { kind: "ok", fences: [] };
    if (read.kind !== "ok") return read;
    return parseDurableFenceRecords(read.bytes);
  }

  function writeFenceRecords(fences: readonly DurableFenceRecord[]): void {
    if (fences.length === 0) {
      try { unlinkSync(fencePath); syncDirectory(root); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      return;
    }
    const tmp = join(root, `${FENCE_NAME}.${randomUUID()}${TMP_FILE_SUFFIX}`);
    const payload = Buffer.from(`${JSON.stringify({ v: 1, fences })}\n`, "utf8");
    let renamed = false;
    try {
      const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { writeAllSync(fd, payload); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, fencePath);
      renamed = true;
      syncDirectory(root);
    } finally {
      if (!renamed && existsSync(tmp)) {
        try { scrubAndUnlink(tmp, uid); } catch { /* best-effort cleanup */ }
      }
    }
  }

  /** Crash-safe atomic publication: pins the previous inode via `.retiring` before `renameSync`,
   * then performs best-effort overwrite and unlink of `.retiring` so a crash between rename and scrub is recoverable. */
  function publish(id: string, state: KeyState, keys: readonly Buffer[]): void {
    const path = fileOf(id);
    const suffix = randomUUID();
    const tmp = join(root, `${id}.${suffix}${TMP_FILE_SUFFIX}`);
    const retiring = join(root, `${id}.${suffix}${RETIRING_FILE_SUFFIX}`);
    const bytes = encode(state, keys);
    let linkedPrevious = false;
    let renamed = false;
    try {
      let hasPrevious = false;
      try {
        const st = lstatSync(path);
        if (st.isSymbolicLink() || !st.isFile() || st.uid !== uid || (st.mode & 0o7077) !== 0) {
          throw new LiveKeyCustodyError("insecure_root");
        }
        hasPrevious = true;
      } catch (error) {
        if (error instanceof LiveKeyCustodyError) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }

      const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { writeAllSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }

      if (hasPrevious) {
        linkSync(path, retiring);
        linkedPrevious = true;
        syncDirectory(root);
      }
      renameSync(tmp, path);
      renamed = true;
      syncDirectory(root);

      if (linkedPrevious) {
        scrubAndUnlink(retiring, uid);
        linkedPrevious = false;
      }
    } finally {
      bytes.fill(0);
      if (!renamed && linkedPrevious) {
        // Rename did not happen: `.retiring` still shares the live `.key` inode — unlink only, never scrub.
        try { unlinkSync(retiring); syncDirectory(root); } catch { /* best-effort cleanup */ }
      }
      if (!renamed && existsSync(tmp)) {
        try { scrubAndUnlink(tmp, uid); } catch { /* best-effort cleanup */ }
      }
    }
  }

  /** Cleans orphan `.tmp` and `.retiring` files while holding `custody.lock` (so no writer can be active).
   * A `.retiring` file that still shares an inode with a live `.key` (crash before rename) is only unlinked;
   * a `.retiring` file pointing to a superseded inode (crash after rename before scrub) is scrubbed and unlinked. */
  function recoverOrphansLocked(): void {
    const names = readdirSync(root);
    const liveKeyInodes = new Set<string>();
    for (const name of names) {
      if (!name.endsWith(KEY_FILE_SUFFIX)) continue;
      const st = lstatSync(join(root, name));
      if (st.isSymbolicLink() || !st.isFile() || st.uid !== uid || (st.mode & 0o7077) !== 0) {
        throw new LiveKeyCustodyError("insecure_root");
      }
      liveKeyInodes.add(`${st.dev}:${st.ino}`);
    }
    for (const name of names) {
      const entryPath = join(root, name);
      if (name.endsWith(TMP_FILE_SUFFIX)) {
        scrubAndUnlink(entryPath, uid);
      } else if (name.endsWith(RETIRING_FILE_SUFFIX)) {
        const st = lstatSync(entryPath);
        if (st.isSymbolicLink() || !st.isFile() || st.uid !== uid || (st.mode & 0o7077) !== 0) {
          throw new LiveKeyCustodyError("insecure_root");
        }
        if (liveKeyInodes.has(`${st.dev}:${st.ino}`)) {
          unlinkSync(entryPath);
          syncDirectory(root);
        } else {
          scrubAndUnlink(entryPath, uid);
        }
      }
    }
  }

  function tryAcquireFileLockOnce(): { fd: number; dev: number; ino: number } | null {
    let fd: number;
    try {
      fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      const errno = (error as NodeJS.ErrnoException).code;
      if (errno === "EEXIST") return null;
      if (errno === "ELOOP") throw new LiveKeyCustodyError("insecure_root");
      throw closed(error);
    }
    try {
      const payload = Buffer.from(`${JSON.stringify({ v: 1, pid: process.pid, token: randomUUID() })}\n`, "utf8");
      writeAllSync(fd, payload);
      const st = fstatSync(fd);
      return { fd, dev: st.dev, ino: st.ino };
    } catch (error) {
      closeSync(fd);
      try { unlinkSync(lockPath); } catch { /* best-effort cleanup */ }
      throw closed(error);
    }
  }

  function releaseFileLock(held: { fd: number; dev: number; ino: number }): void {
    try {
      const current = lstatSync(lockPath);
      if (current.isFile() && current.dev === held.dev && current.ino === held.ino) {
        unlinkSync(lockPath);
      }
    } catch { /* already reclaimed as stale */ } finally {
      try { closeSync(held.fd); } catch { /* ignore */ }
    }
  }

  function verifyLockFileMetadata(target: string): Stats | null {
    let st;
    try {
      st = lstatSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw closed(error);
    }
    if (st.isSymbolicLink() || !st.isFile() || st.uid !== uid || (st.mode & 0o7077) !== 0) {
      throw new LiveKeyCustodyError("insecure_root");
    }
    return st;
  }

  /** Race-free stale file lock takeover serialized by a short-lived reclaim lock file. */
  function reclaimStaleLock(): void {
    const lockStat = verifyLockFileMetadata(lockPath);
    if (lockStat === null || Date.now() - lockStat.mtimeMs <= STALE_LOCK_MS) return;

    let reclaimFd: number;
    try {
      reclaimFd = openSync(reclaimLockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      const errno = (error as NodeJS.ErrnoException).code;
      if (errno === "EEXIST") {
        const reclaimStat = verifyLockFileMetadata(reclaimLockPath);
        if (reclaimStat !== null && Date.now() - reclaimStat.mtimeMs > STALE_LOCK_MS) {
          try { unlinkSync(reclaimLockPath); syncDirectory(root); } catch { /* another caller moved first */ }
        }
        return;
      }
      if (errno === "ELOOP") throw new LiveKeyCustodyError("insecure_root");
      throw closed(error);
    }
    try {
      const rechecked = verifyLockFileMetadata(lockPath);
      if (rechecked !== null && Date.now() - rechecked.mtimeMs > STALE_LOCK_MS) {
        try { unlinkSync(lockPath); syncDirectory(root); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw closed(error);
        }
      }
    } finally {
      closeSync(reclaimFd);
      try { unlinkSync(reclaimLockPath); syncDirectory(root); } catch { /* best-effort */ }
    }
  }

  /** Serializes mutations across handles and OS processes using the `0600` file lock under the custody root. */
  async function locked<T>(body: () => T | Promise<T>): Promise<T> {
    const deadline = Date.now() + lockTimeoutMs;
    let held: { fd: number; dev: number; ino: number } | null = null;
    for (;;) {
      verifyRootDir(root, uid);
      held = tryAcquireFileLockOnce();
      if (held !== null) break;
      reclaimStaleLock();
      if (Date.now() >= deadline) throw new LiveKeyCustodyError("custody_busy");
      await new Promise((done) => setTimeout(done, LOCK_POLL_MS));
    }
    const heartbeat = setInterval(() => {
      try { const now = new Date(); futimesSync(held!.fd, now, now); } catch { /* ignore */ }
    }, Math.max(50, Math.floor(STALE_LOCK_MS / 3)));
    heartbeat.unref();
    try {
      verifyRootDir(root, uid);
      verifyRootEntries(root, uid);
      recoverOrphansLocked();
      return await body();
    } catch (error) {
      throw closed(error);
    } finally {
      clearInterval(heartbeat);
      releaseFileLock(held);
    }
  }

  /** Writers sharing this canonical root queue in order before contending on the OS file lock. */
  function exclusive<T>(body: () => T | Promise<T>): Promise<T> {
    const turn = runtime.queue.then(() => locked(body));
    runtime.queue = turn.catch(() => undefined);
    return turn;
  }

  function isProvisionFencedInMemory(binding: LiveKeyBinding): boolean {
    for (const fence of runtime.fences) {
      if (fence.blocksProvision && fence.matchesBinding(binding)) return true;
    }
    return false;
  }
  function isLoanFencedInMemory(id: string, binding: LiveKeyBinding, keyRef: string): boolean {
    for (const fence of runtime.fences) {
      if (fence.matchesLoan(id, binding, keyRef)) return true;
    }
    return false;
  }

  async function drainMatchingLoans(matches: (loan: ActiveLoan) => boolean): Promise<{ count: number; timedOut: boolean; pending: readonly Promise<void>[] }> {
    const snapshot = [...runtime.loans].filter(matches);
    if (snapshot.length === 0) return { count: 0, timedOut: false, pending: [] };
    const allDone = Promise.all(snapshot.map((loan) => loan.done));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      allDone.then(() => "drained" as const),
      new Promise<"timeout">((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout("timeout"), drainTimeoutMs);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (outcome === "timeout") {
      return { count: snapshot.length, timedOut: true, pending: snapshot.map((loan) => loan.done) };
    }
    return { count: snapshot.length, timedOut: false, pending: [] };
  }

  function parseRef(binding: LiveKeyBinding, keyRef: unknown): { id: string; epoch: string; generation: number } | "invalid-key-ref" | "key-scope-mismatch" {
    const match = typeof keyRef === "string" ? KEY_REF.exec(keyRef) : null;
    if (match === null) return "invalid-key-ref";
    return match[1] === bindingId(binding) ? { id: match[1]!, epoch: match[2]!, generation: Number(match[3]) } : "key-scope-mismatch";
  }

  function validateProvisionOptions(binding: LiveKeyBinding, options: LiveKeyProvisionOptions | undefined): void {
    if (options === undefined) return;
    if (typeof options !== "object" || options === null) throw new LiveKeyCustodyError("invalid_binding");
    if (options.expectedCurrentGeneration !== undefined && options.expectedCurrentGeneration !== null && !isPositiveSafeInt(options.expectedCurrentGeneration)) {
      throw new LiveKeyCustodyError("key_generation_mismatch");
    }
    if (options.expectedCurrentKeyRef !== undefined && options.expectedCurrentKeyRef !== null) {
      const parsed = parseRef(binding, options.expectedCurrentKeyRef);
      if (typeof parsed === "string") {
        throw new LiveKeyCustodyError(parsed === "invalid-key-ref" ? "invalid_key_ref" : "key_scope_mismatch");
      }
    }
  }

  function validateRevokeOptions(binding: LiveKeyBinding, parsedGeneration: number, options: LiveKeyRevokeOptions | undefined): void {
    if (options === undefined) return;
    if (typeof options !== "object" || options === null) throw new LiveKeyCustodyError("invalid_binding");
    if (options.expectedGeneration !== undefined) {
      if (!isPositiveSafeInt(options.expectedGeneration) || options.expectedGeneration !== parsedGeneration) {
        throw new LiveKeyCustodyError("key_generation_mismatch");
      }
    }
    if (options.expectedCurrentGeneration !== undefined && !isPositiveSafeInt(options.expectedCurrentGeneration)) {
      throw new LiveKeyCustodyError("key_generation_mismatch");
    }
    if (options.expectedCurrentKeyRef !== undefined) {
      const parsedCurrent = parseRef(binding, options.expectedCurrentKeyRef);
      if (typeof parsedCurrent === "string") {
        throw new LiveKeyCustodyError(parsedCurrent === "invalid-key-ref" ? "invalid_key_ref" : "key_scope_mismatch");
      }
    }
  }

  async function revokeScope(
    durableRecord: Exclude<DurableFenceRecord, { kind: "key" }>,
    matches: (binding: LiveKeyBinding) => boolean,
    coversDurableFence: (record: DurableFenceRecord) => boolean,
    reason: LiveKeyRevocationReason,
  ): Promise<LiveKeyRevocationReceipt> {
    // Raise in-memory fence synchronously before queueing so concurrent loans & provisions fail closed immediately.
    const inMemFence: InMemoryFence = {
      token: durableRecord.token,
      blocksProvision: true,
      matchesBinding: matches,
      matchesLoan: (_id, binding) => matches(binding),
    };
    runtime.fences.add(inMemFence);
    let detachFenceAfterPending = false;
    try {
      return await exclusive(async () => {
        const fenceRead = readFenceRecords();
        if (fenceRead.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
        if (fenceRead.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");

        // Pass 1: inspect and validate every key file before mutating anything.
        // Corrupt or unreadable state fails closed and is NEVER treated as proof of destruction.
        const matched: Array<{ id: string; state: KeyState }> = [];
        for (const name of readdirSync(root)) {
          if (!name.endsWith(KEY_FILE_SUFFIX)) continue;
          const match = KEY_BASENAME.exec(name);
          if (match === null) throw new LiveKeyCustodyError("custody_corrupt");
          const id = match[1]!;
          const loaded = load(id);
          if (loaded.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
          if (loaded.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
          if (loaded.kind !== "state") continue;
          wipe(loaded.keys);
          if (matches(loaded.state.binding)) matched.push({ id, state: loaded.state });
        }

        // Pass 2: persist the scope fence on disk before clearing keys so a crash leaves the scope fenced.
        const withActiveFence = [...fenceRead.fences.filter((r) => r.token !== durableRecord.token), durableRecord];
        writeFenceRecords(withActiveFence);

        const revoked: string[] = [];
        for (const item of matched) {
          if (item.state.active.length === 0) continue;
          publish(item.id, { ...item.state, active: [] }, []);
          revoked.push(...item.state.active.map((generation) => keyRefOf(item.id, item.state, generation)));
        }

        // Pass 3: drain every matching in-flight `withKey` loan before declaring revocation complete.
        const drained = await drainMatchingLoans((loan) => matches(loan.binding));

        // Keys are now logically removed on disk; clear covered durable fences.
        const remainingFences = withActiveFence.filter((record) => record.token !== durableRecord.token && !coversDurableFence(record));
        writeFenceRecords(remainingFences);

        if (drained.timedOut) {
          // Keep the in-memory fence active until all timed-out loans finish and zero their buffers.
          detachFenceAfterPending = true;
          void Promise.allSettled(drained.pending).finally(() => { runtime.fences.delete(inMemFence); });
          throw new LiveKeyCustodyError("revocation_drain_timeout");
        }

        if (matched.length === 0) {
          return {
            erasureStatus: "unverified-absent" as const,
            logicalRevocation: false,
            verifiedCryptographicErasure: false as const,
            reason,
            revoked: [],
            drainedLoans: drained.count,
            storageOverwrite: "none" as const,
          };
        }
        return {
          erasureStatus: "logical-revocation" as const,
          logicalRevocation: true,
          verifiedCryptographicErasure: false as const,
          reason,
          revoked: revoked.sort(),
          drainedLoans: drained.count,
          storageOverwrite: revoked.length > 0 ? ("best-effort" as const) : ("none" as const),
        };
      });
    } finally {
      if (!detachFenceAfterPending) runtime.fences.delete(inMemFence);
    }
  }

  // Non-blocking startup recovery: if orphan `.tmp` or `.retiring` files are present and no
  // writer currently holds `custody.lock`, recover them immediately.
  try {
    const hasOrphans = readdirSync(root).some((name) => name.endsWith(TMP_FILE_SUFFIX) || name.endsWith(RETIRING_FILE_SUFFIX));
    if (hasOrphans) {
      const openLock = tryAcquireFileLockOnce();
      if (openLock !== null) {
        try { recoverOrphansLocked(); } finally { releaseFileLock(openLock); }
      }
    }
  } catch (error) { throw closed(error); }

  return Object.freeze({
    provider(candidate: LiveKeyBinding): LiveKeyProvider {
      const binding = bindingOf(candidate);
      const id = bindingId(binding);
      return Object.freeze({
        async currentKeyRef(): Promise<LiveKeyRefStatus> {
          if (isProvisionFencedInMemory(binding)) return { state: "unavailable", reason: "key-revoked" };
          const fenceRead = readFenceRecords();
          if (fenceRead.kind !== "ok") return { state: "unavailable", reason: "custody-unreadable" };
          if (fenceRead.fences.some((record) => durableFenceMatchesBinding(record, binding))) {
            return { state: "unavailable", reason: "key-revoked" };
          }
          const loaded = load(id);
          if (loaded.kind === "absent") return { state: "unavailable", reason: "key-not-provisioned" };
          if (loaded.kind === "insecure" || loaded.kind === "corrupt") return { state: "unavailable", reason: "custody-unreadable" };
          wipe(loaded.keys);
          if (!bindingsEqual(loaded.state.binding, binding)) return { state: "unavailable", reason: "custody-unreadable" };
          const current = loaded.state.active.at(-1);
          if (current === undefined) return { state: "unavailable", reason: "key-revoked" };
          const ref = keyRefOf(id, loaded.state, current);
          if (isLoanFencedInMemory(id, binding, ref) || fenceRead.fences.some((record) => durableFenceMatchesLoan(record, id, binding, ref))) {
            return { state: "unavailable", reason: "key-revoked" };
          }
          return { state: "available", keyRef: ref };
        },
      });
    },

    async provision(candidate: LiveKeyBinding, options?: LiveKeyProvisionOptions): Promise<LiveKeyProvisionReceipt> {
      const binding = bindingOf(candidate);
      validateProvisionOptions(binding, options);
      if (isProvisionFencedInMemory(binding)) throw new LiveKeyCustodyError("custody_fenced");
      const id = bindingId(binding);
      return exclusive(() => {
        if (isProvisionFencedInMemory(binding)) throw new LiveKeyCustodyError("custody_fenced");
        const fenceRead = readFenceRecords();
        if (fenceRead.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
        if (fenceRead.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
        if (fenceRead.fences.some((record) => durableFenceMatchesBinding(record, binding))) {
          throw new LiveKeyCustodyError("custody_fenced");
        }

        const loaded = load(id);
        if (loaded.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
        if (loaded.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
        if (loaded.kind === "state" && !bindingsEqual(loaded.state.binding, binding)) {
          wipe(loaded.keys);
          throw new LiveKeyCustodyError("custody_corrupt");
        }
        const state: KeyState = loaded.kind === "state" ? loaded.state : { binding, epoch: randomBytes(8).toString("hex"), next: 1, active: [] };
        const held = loaded.kind === "state" ? loaded.keys : [];
        const minted = randomBytes(LIVE_KEY_BYTES);
        try {
          const currentGen = state.active.at(-1) ?? null;
          const currentRef = currentGen !== null ? keyRefOf(id, state, currentGen) : null;
          if (options?.expectedCurrentGeneration !== undefined && options.expectedCurrentGeneration !== currentGen) {
            throw new LiveKeyCustodyError("stale_key_generation");
          }
          if (options?.expectedCurrentKeyRef !== undefined && options.expectedCurrentKeyRef !== currentRef) {
            throw new LiveKeyCustodyError("stale_key_generation");
          }
          // F2: Refuse provisioning at capacity instead of automatically evicting an active predecessor.
          if (state.active.length >= LIVE_KEY_MAX_ACTIVE) throw new LiveKeyCustodyError("key_capacity_reached");
          if (state.next > MAX_GENERATION) throw new LiveKeyCustodyError("key_generation_exhausted");

          publish(id, { ...state, next: state.next + 1, active: [...state.active, state.next] }, [...held, minted]);
          return {
            keyRef: keyRefOf(id, state, state.next),
            generation: state.next,
            predecessor: currentRef,
          };
        } finally {
          wipe([...held, minted]);
        }
      });
    },

    async withKey<T>(candidate: LiveKeyBinding, keyRef: string, use: (key: Uint8Array) => T | Promise<T>): Promise<LiveKeyUse<T>> {
      const binding = bindingOf(candidate);
      const parsed = parseRef(binding, keyRef);
      if (typeof parsed === "string") return { state: "denied", reason: parsed };
      if (isLoanFencedInMemory(parsed.id, binding, keyRef)) return { state: "denied", reason: "custody-fenced" };
      const fenceRead = readFenceRecords();
      if (fenceRead.kind !== "ok") return { state: "denied", reason: "custody-unreadable" };
      if (fenceRead.fences.some((record) => durableFenceMatchesLoan(record, parsed.id, binding, keyRef))) {
        return { state: "denied", reason: "custody-fenced" };
      }

      const loaded = load(parsed.id);
      if (loaded.kind === "absent") return { state: "denied", reason: "key-missing" };
      if (loaded.kind === "insecure" || loaded.kind === "corrupt") return { state: "denied", reason: "custody-unreadable" };
      if (!bindingsEqual(loaded.state.binding, binding)) {
        wipe(loaded.keys);
        return { state: "denied", reason: "key-scope-mismatch" };
      }
      const index = loaded.state.epoch === parsed.epoch ? loaded.state.active.indexOf(parsed.generation) : -1;
      if (index < 0) {
        wipe(loaded.keys);
        const minted = loaded.state.epoch === parsed.epoch && parsed.generation < loaded.state.next;
        return { state: "denied", reason: minted ? "key-revoked" : "key-missing" };
      }
      const lent = Buffer.from(loaded.keys[index]!);
      wipe(loaded.keys);

      // Re-check in-memory fence synchronously right before registering the active loan.
      if (isLoanFencedInMemory(parsed.id, binding, keyRef)) {
        lent.fill(0);
        return { state: "denied", reason: "custody-fenced" };
      }

      let finishLoan!: () => void;
      const done = new Promise<void>((resolveDone) => { finishLoan = resolveDone; });
      const loan: ActiveLoan = { id: parsed.id, binding, keyRef, done };
      runtime.loans.add(loan);
      try {
        return { state: "used", value: await use(lent) };
      } finally {
        lent.fill(0);
        runtime.loans.delete(loan);
        finishLoan();
      }
    },

    async revoke(candidate: LiveKeyBinding, keyRef: string, options?: LiveKeyRevokeOptions): Promise<LiveKeyRevocationReceipt> {
      const binding = bindingOf(candidate);
      const parsed = parseRef(binding, keyRef);
      if (typeof parsed === "string") {
        throw new LiveKeyCustodyError(parsed === "invalid-key-ref" ? "invalid_key_ref" : "key_scope_mismatch");
      }
      validateRevokeOptions(binding, parsed.generation, options);

      return exclusive(async () => {
        const fenceRead = readFenceRecords();
        if (fenceRead.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
        if (fenceRead.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");

        const loaded = load(parsed.id);
        if (loaded.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
        if (loaded.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");

        if (loaded.kind === "absent") {
          if (options?.expectedCurrentGeneration !== undefined || options?.expectedCurrentKeyRef !== undefined) {
            throw new LiveKeyCustodyError("stale_key_generation");
          }
          // F8: Absent key state is never proof of cryptographic destruction.
          return {
            erasureStatus: "unverified-absent" as const,
            logicalRevocation: false,
            verifiedCryptographicErasure: false as const,
            reason: "superseded" as const,
            revoked: [],
            drainedLoans: 0,
            storageOverwrite: "none" as const,
          };
        }

        try {
          if (!bindingsEqual(loaded.state.binding, binding)) throw new LiveKeyCustodyError("key_scope_mismatch");
          if (loaded.state.epoch !== parsed.epoch) {
            if (options?.expectedCurrentGeneration !== undefined || options?.expectedCurrentKeyRef !== undefined) {
              throw new LiveKeyCustodyError("stale_key_generation");
            }
            return {
              erasureStatus: "unverified-absent" as const,
              logicalRevocation: false,
              verifiedCryptographicErasure: false as const,
              reason: "superseded" as const,
              revoked: [],
              drainedLoans: 0,
              storageOverwrite: "none" as const,
            };
          }
          // This incarnation never minted this generation: caller defect, not a revocation.
          if (parsed.generation >= loaded.state.next) throw new LiveKeyCustodyError("unknown_key_ref");

          const currentGen = loaded.state.active.at(-1);
          const currentRef = currentGen !== undefined ? keyRefOf(parsed.id, loaded.state, currentGen) : undefined;
          if (options?.expectedCurrentGeneration !== undefined && options.expectedCurrentGeneration !== currentGen) {
            throw new LiveKeyCustodyError("stale_key_generation");
          }
          if (options?.expectedCurrentKeyRef !== undefined && options.expectedCurrentKeyRef !== currentRef) {
            throw new LiveKeyCustodyError("stale_key_generation");
          }

          const index = loaded.state.active.indexOf(parsed.generation);
          if (index < 0) {
            const drained = await drainMatchingLoans((loan) => loan.id === parsed.id && loan.keyRef === keyRef);
            const cleanedFences = fenceRead.fences.filter((record) => !(record.kind === "key" && record.id === parsed.id && record.keyRef === keyRef));
            if (cleanedFences.length !== fenceRead.fences.length) writeFenceRecords(cleanedFences);
            if (drained.timedOut) throw new LiveKeyCustodyError("revocation_drain_timeout");
            return {
              erasureStatus: "logical-revocation" as const,
              logicalRevocation: true,
              verifiedCryptographicErasure: false as const,
              reason: "superseded" as const,
              revoked: [],
              drainedLoans: drained.count,
              storageOverwrite: "none" as const,
            };
          }

          const token = randomUUID();
          const inMemFence: InMemoryFence = {
            token,
            blocksProvision: false,
            matchesBinding: () => false,
            matchesLoan: (loanId, _loanBinding, loanKeyRef) => loanId === parsed.id && loanKeyRef === keyRef,
          };
          const durableRecord: DurableFenceRecord = { token, kind: "key", id: parsed.id, keyRef };
          runtime.fences.add(inMemFence);
          let detachAfterPending = false;
          try {
            const withFence = [...fenceRead.fences, durableRecord];
            writeFenceRecords(withFence);
            publish(
              parsed.id,
              { ...loaded.state, active: loaded.state.active.filter((_, at) => at !== index) },
              loaded.keys.filter((_, at) => at !== index),
            );
            const drained = await drainMatchingLoans((loan) => loan.id === parsed.id && loan.keyRef === keyRef);
            writeFenceRecords(withFence.filter((record) => record.token !== token && !(record.kind === "key" && record.id === parsed.id && record.keyRef === keyRef)));
            if (drained.timedOut) {
              detachAfterPending = true;
              void Promise.allSettled(drained.pending).finally(() => { runtime.fences.delete(inMemFence); });
              throw new LiveKeyCustodyError("revocation_drain_timeout");
            }
            return {
              erasureStatus: "logical-revocation" as const,
              logicalRevocation: true,
              verifiedCryptographicErasure: false as const,
              reason: "superseded" as const,
              revoked: [keyRef],
              drainedLoans: drained.count,
              storageOverwrite: "best-effort" as const,
            };
          } finally {
            if (!detachAfterPending) runtime.fences.delete(inMemFence);
          }
        } finally {
          wipe(loaded.keys);
        }
      });
    },

    async revokeWorktree(scope: LiveKeyScope): Promise<LiveKeyRevocationReceipt> {
      const { tenant, clone, worktree } = bindingOf({ ...scope, slot: "scope" });
      return revokeScope(
        { token: randomUUID(), kind: "worktree", tenant, clone, worktree },
        (binding) => binding.tenant === tenant && binding.clone === clone && binding.worktree === worktree,
        (record) => record.kind === "worktree" && record.tenant === tenant && record.clone === clone && record.worktree === worktree,
        "unregistered",
      );
    },

    async revokeClone(scope: Pick<LiveKeyScope, "tenant" | "clone">): Promise<LiveKeyRevocationReceipt> {
      const { tenant, clone } = bindingOf({ ...scope, worktree: "scope", slot: "scope" });
      return revokeScope(
        { token: randomUUID(), kind: "clone", tenant, clone },
        (binding) => binding.tenant === tenant && binding.clone === clone,
        (record) => (record.kind === "clone" || record.kind === "worktree") && record.tenant === tenant && record.clone === clone,
        "clone-revoked",
      );
    },

    assertSeparate(path: string): void { separate(path, root); },
    custodyManifest: () => ({ keyDirectory: root, keyFileSuffix: KEY_FILE_SUFFIX, databaseBackup: "excluded" as const }),
  });
}
