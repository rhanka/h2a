/** L4b-H (LIVE §10, plan/09 row 22): host custody of the keys that protect the
 * latest local content. The database holds a key reference and ciphertext;
 * the key bytes live here, in a host directory that overlaps no database and
 * no observed worktree, and are never part of a database backup.
 *
 * Custody decisions of this lot:
 * - One key state per binding (tenant, clone, worktree, slot). The slot is the
 *   replacement target chosen by the composition owner, so that replacing one
 *   latest state revokes that state alone.
 * - A binding holds the current key and at most one predecessor: the payload
 *   being replaced stays readable until the storage commits, and no older
 *   key survives. A decryptable history cannot accumulate.
 * - Revocation destroys the key bytes. It has no undo: residual ciphertext in
 *   a database, a WAL or a backup stays, and can no longer be opened.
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
 *
 * Limit: overwriting a file does not prove physical erasure on a
 * copy-on-write or flash medium. The overwrite here is best effort.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const LIVE_KEY_BYTES = 32;
/** The current key and one predecessor awaiting the commit of its replacement. */
export const LIVE_KEY_MAX_ACTIVE = 2;
const REF_VERSION = "lk1";
const KEY_FILE_SUFFIX = ".key"; // also a protected basename suffix of the neutral content policy
const LOCK_NAME = "custody.lock";
const STALE_LOCK_MS = 30_000;
const LOCK_POLL_MS = 10;
const DEFAULT_LOCK_TIMEOUT_MS = 2_000;
const MAX_GENERATION = 9_999_999_999;
const STRICT_ID = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const KEY_REF = /^lk1\.([0-9a-f]{32})\.([0-9a-f]{16})\.([0-9]{10})$/;

export interface LiveKeyScope { readonly tenant: string; readonly clone: string; readonly worktree: string }
export interface LiveKeyBinding extends LiveKeyScope { readonly slot: string }

export type LiveKeyCustodyErrorCode =
  | "invalid_root" | "insecure_root" | "database_roots_required" | "custody_overlap"
  | "invalid_binding" | "invalid_key_ref" | "key_scope_mismatch" | "unknown_key_ref"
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
export type LiveKeyDenial = "invalid-key-ref" | "key-scope-mismatch" | "key-missing" | "key-revoked" | "custody-unreadable";
export type LiveKeyUse<T> =
  | { readonly state: "used"; readonly value: T }
  | { readonly state: "denied"; readonly reason: LiveKeyDenial };
export type LiveKeyRevocationReason = "superseded" | "unregistered" | "clone-revoked";

/** Structurally the neutral `KeyProviderPort`: a read, never a mint. */
export interface LiveKeyProvider { currentKeyRef(): Promise<LiveKeyRefStatus> }
export interface LiveKeyProvisionReceipt {
  readonly keyRef: string;
  /** Still readable until the storage revokes it at the commit of the replacement. */
  readonly predecessor: string | null;
  /** Older keys destroyed by this act. */
  readonly destroyed: readonly string[];
}
export interface LiveKeyRevocationReceipt {
  /** No key of the revoked reference or scope remains in this custody. */
  readonly revokedDecryptability: true;
  readonly reason: LiveKeyRevocationReason;
  readonly destroyed: readonly string[];
}

export interface LiveKeyCustodyOptions {
  /** Host-managed key directory, created 0700 when absent. */
  readonly root: string;
  /** Every directory that holds a database file, its WAL or a backup. At least one. */
  readonly databaseRoots: readonly string[];
  /** Worktree roots and Git directories known when the custody opens. */
  readonly observedRoots: readonly string[];
  /** How long a writer waits for the writer lock before `custody_busy`. */
  readonly lockTimeoutMs?: number;
}
export interface LiveKeyCustody {
  provider(binding: LiveKeyBinding): LiveKeyProvider;
  /** Explicit host act: mints the current key of a binding. */
  provision(binding: LiveKeyBinding): Promise<LiveKeyProvisionReceipt>;
  /** Lends a copy of one key for one use, zeroed afterwards. A denial never calls `use`. */
  withKey<T>(binding: LiveKeyBinding, keyRef: string, use: (key: Uint8Array) => T | Promise<T>): Promise<LiveKeyUse<T>>;
  /** Replacement committed: destroys the key of the superseded payload. */
  revoke(binding: LiveKeyBinding, keyRef: string): Promise<LiveKeyRevocationReceipt>;
  /** Unregister: destroys every key of one worktree. */
  revokeWorktree(scope: LiveKeyScope): Promise<LiveKeyRevocationReceipt>;
  /** Explicit clone revocation: destroys every key of one clone. */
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
  | { readonly kind: "corrupt" }
  | { readonly kind: "state"; readonly state: KeyState; readonly keys: readonly Buffer[] };

const strict = (value: unknown): value is string => typeof value === "string" && STRICT_ID.test(value);
const wipe = (buffers: readonly Uint8Array[]): void => { for (const buffer of buffers) buffer.fill(0); };

function bindingOf(value: unknown): LiveKeyBinding {
  const candidate = (value ?? {}) as Partial<LiveKeyBinding>;
  if (typeof value !== "object" || value === null || ![candidate.tenant, candidate.clone, candidate.worktree, candidate.slot].every(strict)) {
    throw new LiveKeyCustodyError("invalid_binding");
  }
  return { tenant: candidate.tenant!, clone: candidate.clone!, worktree: candidate.worktree!, slot: candidate.slot! };
}
function bindingId(binding: LiveKeyBinding): string {
  const identity = JSON.stringify([binding.tenant, binding.clone, binding.worktree, binding.slot]);
  return createHash("sha256").update(`h2a-live-key-binding/1\0${identity}`).digest("hex").slice(0, 32);
}
const keyRefOf = (id: string, state: Pick<KeyState, "epoch">, generation: number): string =>
  `${REF_VERSION}.${id}.${state.epoch}.${String(generation).padStart(10, "0")}`;

/** Resolves through the nearest existing ancestor, so a link cannot hide an overlap. */
function canonical(path: string): string {
  let existing = resolve(path); const tail: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    tail.unshift(basename(existing)); existing = parent;
  }
  return join(realpathSync(existing), ...tail);
}
const within = (parent: string, child: string): boolean => {
  const tail = relative(parent, child);
  return tail === "" || (!isAbsolute(tail) && tail !== ".." && !tail.startsWith(`..${sep}`));
};
const overlaps = (left: string, right: string): boolean => within(left, right) || within(right, left);

function syncDirectory(path: string): void {
  if (process.platform === "win32") return; // a directory handle cannot be flushed there
  const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
}
/** Best-effort overwrite of the bytes an open descriptor still reaches. */
function scrub(fd: number): void {
  const size = fstatSync(fd).size;
  if (size > 0) { writeSync(fd, Buffer.alloc(size), 0, size, 0); fsyncSync(fd); }
}
function destroyFile(path: string): void {
  let fd: number;
  try { fd = openSync(path, "r+"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  try { scrub(fd); } finally { closeSync(fd); }
  unlinkSync(path); syncDirectory(dirname(path));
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

export function createLiveKeyCustody(options: LiveKeyCustodyOptions): LiveKeyCustody {
  if (typeof options.root !== "string" || !isAbsolute(options.root)) throw new LiveKeyCustodyError("invalid_root");
  if (!Array.isArray(options.databaseRoots) || options.databaseRoots.length === 0) throw new LiveKeyCustodyError("database_roots_required");
  // Separation is decided before anything is created at the requested location.
  let requested: string;
  try { requested = canonical(options.root); } catch (error) { throw closed(error); }
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const separate = (path: string, from: string): void => {
    if (typeof path !== "string" || !isAbsolute(path)) throw new LiveKeyCustodyError("invalid_root");
    let resolved: string;
    try { resolved = canonical(path); } catch (error) { throw closed(error); }
    if (overlaps(from, resolved)) throw new LiveKeyCustodyError("custody_overlap");
  };
  for (const path of [...options.databaseRoots, ...(options.observedRoots ?? [])]) separate(path, requested);

  let root: string;
  try {
    mkdirSync(options.root, { recursive: true, mode: 0o700 });
    const entry = lstatSync(options.root);
    // lstat: a symbolic link is not a directory here, so a link cannot stand for the custody.
    if (!entry.isDirectory()) throw new LiveKeyCustodyError("insecure_root");
    if (process.platform !== "win32" && ((entry.mode & 0o077) !== 0 || (typeof process.getuid === "function" && entry.uid !== process.getuid()))) {
      throw new LiveKeyCustodyError("insecure_root");
    }
    root = realpathSync(options.root);
  } catch (error) { throw closed(error); }
  const lockPath = join(root, LOCK_NAME);
  const fileOf = (id: string): string => join(root, `${id}${KEY_FILE_SUFFIX}`);

  function load(id: string): Loaded {
    let bytes: Buffer;
    try { bytes = readFileSync(fileOf(id)); } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "corrupt" };
    }
    try { return decode(bytes, id); } finally { bytes.fill(0); }
  }
  /** Atomic publication; the replaced bytes are overwritten through their open descriptor. */
  function publish(id: string, state: KeyState, keys: readonly Buffer[]): void {
    const path = fileOf(id); const tmp = join(root, `${id}.${randomUUID()}.tmp`);
    let previous: number | null = null;
    try { previous = openSync(path, "r+"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const bytes = encode(state, keys);
    try {
      const fd = openSync(tmp, "wx", 0o600);
      try { writeSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, path); syncDirectory(root);
      if (previous !== null) scrub(previous);
    } finally {
      bytes.fill(0);
      if (previous !== null) closeSync(previous);
      if (existsSync(tmp)) destroyFile(tmp);
    }
  }

  /** Only the observed owner entries are removed: a newer owner keeps its lock. */
  function takeOverStaleLock(): void {
    try {
      const observed = readdirSync(lockPath);
      if (Date.now() - statSync(lockPath).mtimeMs <= STALE_LOCK_MS) return;
      for (const name of observed) unlinkSync(join(lockPath, name));
      rmdirSync(lockPath);
    } catch { /* another writer moved first: the caller retries */ }
  }
  /** One writer at a time across handles and processes; the body runs without yielding.
   * The owner entry makes a fresh lock non-empty, so a late stale takeover cannot remove it. */
  async function locked<T>(body: () => T): Promise<T> {
    const owner = join(lockPath, randomUUID()); const deadline = Date.now() + lockTimeoutMs;
    for (;;) {
      try { mkdirSync(lockPath); writeFileSync(owner, "", { flag: "wx" }); break; } catch (error) {
        const errno = (error as NodeJS.ErrnoException).code;
        if (errno !== "EEXIST" && errno !== "ENOENT") throw closed(error);
        takeOverStaleLock();
        if (Date.now() >= deadline) throw new LiveKeyCustodyError("custody_busy");
        await new Promise((done) => setTimeout(done, LOCK_POLL_MS));
      }
    }
    try { return body(); } catch (error) { throw closed(error); } finally {
      try { unlinkSync(owner); rmdirSync(lockPath); } catch { /* taken over as stale */ }
    }
  }
  /** Writers of this handle queue in order instead of polling the lock against each other. */
  let queue: Promise<unknown> = Promise.resolve();
  function exclusive<T>(body: () => T): Promise<T> {
    const turn = queue.then(() => locked(body));
    queue = turn.catch(() => undefined);
    return turn;
  }

  function parseRef(binding: LiveKeyBinding, keyRef: unknown): { id: string; epoch: string; generation: number } | "invalid-key-ref" | "key-scope-mismatch" {
    const match = typeof keyRef === "string" ? KEY_REF.exec(keyRef) : null;
    if (match === null) return "invalid-key-ref";
    return match[1] === bindingId(binding) ? { id: match[1]!, epoch: match[2]!, generation: Number(match[3]) } : "key-scope-mismatch";
  }

  function revokeScope(matches: (binding: LiveKeyBinding) => boolean, reason: LiveKeyRevocationReason): Promise<LiveKeyRevocationReceipt> {
    return exclusive(() => {
      const destroyed: string[] = [];
      for (const name of readdirSync(root)) {
        if (!name.endsWith(KEY_FILE_SUFFIX)) continue;
        const id = name.slice(0, -KEY_FILE_SUFFIX.length); const loaded = load(id);
        // A state that cannot be attributed is destroyed: no usable key is lost, and no doubt is kept.
        if (loaded.kind === "corrupt") { destroyFile(fileOf(id)); continue; }
        if (loaded.kind !== "state") continue;
        wipe(loaded.keys);
        if (!matches(loaded.state.binding) || loaded.state.active.length === 0) continue;
        publish(id, { ...loaded.state, active: [] }, []);
        destroyed.push(...loaded.state.active.map((generation) => keyRefOf(id, loaded.state, generation)));
      }
      return { revokedDecryptability: true as const, reason, destroyed: destroyed.sort() };
    });
  }

  // A crash between write and publication leaves an unpublished file. Only an old
  // one is removed: a recent one may belong to a writer of another process.
  try {
    for (const name of readdirSync(root)) {
      const path = join(root, name);
      if (name.endsWith(".tmp") && Date.now() - statSync(path).mtimeMs > STALE_LOCK_MS) destroyFile(path);
    }
  } catch (error) { throw closed(error); }

  return Object.freeze({
    provider(candidate: LiveKeyBinding): LiveKeyProvider {
      const id = bindingId(bindingOf(candidate));
      return Object.freeze({
        async currentKeyRef(): Promise<LiveKeyRefStatus> {
          const loaded = load(id);
          if (loaded.kind === "absent") return { state: "unavailable", reason: "key-not-provisioned" };
          if (loaded.kind === "corrupt") return { state: "unavailable", reason: "custody-unreadable" };
          wipe(loaded.keys);
          const current = loaded.state.active.at(-1);
          return current === undefined ? { state: "unavailable", reason: "key-revoked" } : { state: "available", keyRef: keyRefOf(id, loaded.state, current) };
        },
      });
    },

    async provision(candidate: LiveKeyBinding): Promise<LiveKeyProvisionReceipt> {
      const binding = bindingOf(candidate); const id = bindingId(binding);
      return exclusive(() => {
        const loaded = load(id);
        if (loaded.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
        const state: KeyState = loaded.kind === "state" ? loaded.state : { binding, epoch: randomBytes(8).toString("hex"), next: 1, active: [] };
        const held = loaded.kind === "state" ? loaded.keys : [];
        const minted = randomBytes(LIVE_KEY_BYTES);
        try {
          if (state.next > MAX_GENERATION) throw new LiveKeyCustodyError("key_generation_exhausted");
          const evicted = state.active.slice(0, Math.max(0, state.active.length - (LIVE_KEY_MAX_ACTIVE - 1)));
          const kept = state.active.slice(evicted.length);
          publish(id, { ...state, next: state.next + 1, active: [...kept, state.next] }, [...held.slice(evicted.length), minted]);
          return {
            keyRef: keyRefOf(id, state, state.next),
            predecessor: kept.length > 0 ? keyRefOf(id, state, kept.at(-1)!) : null,
            destroyed: evicted.map((generation) => keyRefOf(id, state, generation)),
          };
        } finally { wipe([...held, minted]); }
      });
    },

    async withKey<T>(candidate: LiveKeyBinding, keyRef: string, use: (key: Uint8Array) => T | Promise<T>): Promise<LiveKeyUse<T>> {
      const parsed = parseRef(bindingOf(candidate), keyRef);
      if (typeof parsed === "string") return { state: "denied", reason: parsed };
      const loaded = load(parsed.id);
      if (loaded.kind === "absent") return { state: "denied", reason: "key-missing" };
      if (loaded.kind === "corrupt") return { state: "denied", reason: "custody-unreadable" };
      const index = loaded.state.epoch === parsed.epoch ? loaded.state.active.indexOf(parsed.generation) : -1;
      if (index < 0) {
        wipe(loaded.keys);
        const minted = loaded.state.epoch === parsed.epoch && parsed.generation < loaded.state.next;
        return { state: "denied", reason: minted ? "key-revoked" : "key-missing" };
      }
      const lent = Buffer.from(loaded.keys[index]!);
      wipe(loaded.keys);
      try { return { state: "used", value: await use(lent) }; } finally { lent.fill(0); }
    },

    async revoke(candidate: LiveKeyBinding, keyRef: string): Promise<LiveKeyRevocationReceipt> {
      const parsed = parseRef(bindingOf(candidate), keyRef);
      if (typeof parsed === "string") throw new LiveKeyCustodyError(parsed === "invalid-key-ref" ? "invalid_key_ref" : "key_scope_mismatch");
      return exclusive(() => {
        const loaded = load(parsed.id);
        if (loaded.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
        const nothingHeld = { revokedDecryptability: true as const, reason: "superseded" as const, destroyed: [] };
        // A lost state, or a reference of an earlier incarnation: no key of it exists here.
        if (loaded.kind === "absent") return nothingHeld;
        try {
          if (loaded.state.epoch !== parsed.epoch) return nothingHeld;
          // This incarnation never minted it: a caller defect, not a revocation.
          if (parsed.generation >= loaded.state.next) throw new LiveKeyCustodyError("unknown_key_ref");
          const index = loaded.state.active.indexOf(parsed.generation);
          if (index < 0) return nothingHeld;
          publish(parsed.id, { ...loaded.state, active: loaded.state.active.filter((_, at) => at !== index) }, loaded.keys.filter((_, at) => at !== index));
          return { revokedDecryptability: true as const, reason: "superseded" as const, destroyed: [keyRef] };
        } finally { wipe(loaded.keys); }
      });
    },

    async revokeWorktree(scope: LiveKeyScope): Promise<LiveKeyRevocationReceipt> {
      const { tenant, clone, worktree } = bindingOf({ ...scope, slot: "scope" });
      return revokeScope((binding) => binding.tenant === tenant && binding.clone === clone && binding.worktree === worktree, "unregistered");
    },
    async revokeClone(scope: Pick<LiveKeyScope, "tenant" | "clone">): Promise<LiveKeyRevocationReceipt> {
      const { tenant, clone } = bindingOf({ ...scope, worktree: "scope", slot: "scope" });
      return revokeScope((binding) => binding.tenant === tenant && binding.clone === clone, "clone-revoked");
    },

    assertSeparate(path: string): void { separate(path, root); },
    custodyManifest: () => ({ keyDirectory: root, keyFileSuffix: KEY_FILE_SUFFIX, databaseBackup: "excluded" as const }),
  });
}
