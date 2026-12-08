/** L4b-H (LIVE §10, plan/09 row 22, fix-676-r2): host custody of the keys that
 * protect the latest local draft content.
 *
 * Custody guarantees of this lot:
 * - K3 A (RAM default): volatile process-memory custody is the default mode.
 *   No key bytes touch disk in RAM mode; process termination discards keys and
 *   triggers downstream recapture. Optional filesystem mode stores keys under a
 *   Linux 0700 host directory excluded from database backups and git repos.
 * - K4 A / F9 (Linux-only boundary): non-Linux platforms fail closed immediately
 *   in `createLiveKeyCustody()`. Filesystem mode enforces UID ownership, exact
 *   0700/0600 modes, component-by-component O_NOFOLLOW, regular files with
 *   nlink === 1, pinned ancestor (dev, ino), descriptor-relative operations,
 *   canonical overlap checks, and rejection of paths inside any git repo.
 * - K2 A (surface separation): distinct key slots per surface ("store" vs "send")
 *   with injective binding identity and independent revocation lifecycles.
 * - F1/F8 (cross-process loan draining): revocation writes a durable fence and
 *   purge-pending intent before scanning and draining in-flight `withKey` loans
 *   across all OS processes (reaping dead PIDs via Linux /proc/<pid>/stat),
 *   rejects reentrant self-revocation, and fails with `revocation_drain_timeout`
 *   without claiming completion if any live loan remains.
 * - F2 (monotonic fencing): process-death-released OS locking plus strictly
 *   monotonic `fenceToken` verified on every mutation so stale writers are
 *   refused (`stale_fence_token`). Scope revocations persist durable fences
 *   requiring explicit re-authorization before reprovisioning. Normal retirement
 *   requires conditional generation guards; pending-revocation keys count toward
 *   the two-key capacity cap.
 * - F3 (durable intent journal): intent records are written before mutations
 *   with idempotent `operationId`, `abortOperation`, and automatic open-time
 *   reconciliation of interrupted operations. SQLite orchestration stays downstream.
 * - F5 (single encryption writer per key generation): atomic single-use
 *   `claimEncryptionSession` per key generation and permanent decrypt-only
 *   locking via `markKeyCommitted`. AEAD itself stays downstream.
 * - F7/F8 (truthful receipts): `logicalRevocation` and `loansDrained` are
 *   strictly separate from `erasure`; logical revocation is never represented as
 *   physical or irrecoverable media erasure, and persisted `revokedGenerations`
 *   distinguish completed retirement from unexplained absence.
 * - K1 A / F7 (restore-rollback detection): detects raw database file
 *   replacement, same-UUID commit-sequence rollback, and simultaneous backup
 *   restoration against an external non-rollbackable anchor, invalidating all
 *   draft keys before any read.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CUSTODY_ROOT_LOCK_NAME,
  DEFAULT_CUSTODY_ROOT_LOCK_PATH,
  FENCE_NAME,
  KEY_FILE_SUFFIX,
  LIVE_KEY_SURFACES,
  LiveKeyCustodyError,
  acquireCustodyRootExclusion,
  assertLinuxPlatform,
  assertNotInsideGitRepo,
  assertSafeAbsolutePath,
  canonicalPath,
  closedError,
  createFileFenceCoordinator,
  openPinnedCustodyRoot,
  pathsOverlap,
  readExternalAnchor,
  readLinuxBootId,
  writeExternalAnchor,
  type CustodyIntentKind,
  type CustodyIntentRecord,
  type CustodyRootExclusion,
  type DatabaseContinuityRecord,
  type DurableFenceRecord,
  type DurableFenceState,
  type FileFenceCoordinator,
  type LiveKeyCustodyErrorCode,
  type LiveKeySurface,
  type LoanDescriptor,
  type LockContext,
  type PinnedCustodyRoot,
  type RegisteredLoan,
} from "./live-key-fence.js";

export {
  LIVE_KEY_SURFACES,
  LiveKeyCustodyError,
  type CustodyIntentKind,
  type CustodyIntentRecord,
  type LiveKeyCustodyErrorCode,
  type LiveKeySurface,
};

export const LIVE_KEY_BYTES = 32;
/** Current key plus at most one predecessor (or pending-revocation key). */
export const LIVE_KEY_MAX_ACTIVE = 2;

const REF_VERSION = "lk1";
const DEFAULT_LOCK_TIMEOUT_MS = 2_000;
const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;
const MAX_GENERATION = 9_999_999_999;
const STRICT_ID = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const KEY_REF_RE = /^lk1\.([0-9a-f]{32})\.([0-9a-f]{16})\.([0-9]{10})$/;
const KEY_BASENAME_RE = /^([0-9a-f]{32})\.key$/;

export type LiveKeyCustodyMode = "ram" | "filesystem";
export type LiveKeyCustodyLifetime = "process-memory" | "host-filesystem";

export interface LiveKeyScope {
  readonly tenant: string;
  readonly clone: string;
  readonly worktree: string;
}

export interface LiveKeyBinding extends LiveKeyScope {
  readonly slot: string;
  /** Separate custody surface (K2 A): "store" (draft snapshot) vs "send" (changed excerpts). Defaults to "store". */
  readonly surface?: LiveKeySurface;
}

interface NormalizedLiveKeyBinding extends LiveKeyScope {
  readonly slot: string;
  readonly surface: LiveKeySurface;
}

export type LiveKeyRefStatus =
  | { readonly state: "available"; readonly keyRef: string; readonly surface: LiveKeySurface; readonly generation: number; readonly fenceToken: number }
  | { readonly state: "unavailable"; readonly reason: "key-not-provisioned" | "key-revoked" | "scope-revoked" | "restore-invalidated" | "custody-unreadable" };

export type LiveKeyDenial =
  | "invalid-key-ref"
  | "key-scope-mismatch"
  | "key-missing"
  | "key-revoked"
  | "scope-revoked"
  | "custody-fenced"
  | "encryption-session-exhausted"
  | "key-commit-decrypt-only"
  | "restore-invalidated"
  | "custody-unreadable";

export type LiveKeyUse<T> =
  | { readonly state: "used"; readonly value: T }
  | { readonly state: "denied"; readonly reason: LiveKeyDenial };

export type LiveKeyRevocationReason =
  | "superseded"
  | "surface-revoked"
  | "unregistered"
  | "clone-revoked"
  | "aborted"
  | "restore-invalidated";

export type LiveKeyRevocationOutcome = "revoked" | "already-revoked" | "unverified-absent";

export type LiveKeyErasureGuarantee =
  | "none"
  | "volatile-buffer-zeroed"
  | "filesystem-best-effort-overwrite";

/** Structurally compatible with the neutral `KeyProviderPort`: a read, never a mint. */
export interface LiveKeyProvider {
  currentKeyRef(): Promise<LiveKeyRefStatus>;
}

export interface LiveKeyProvisionOptions {
  /** Monotonic fencing token guard (F2): must match the current custody fence token. */
  readonly fenceToken?: number;
  /** Caller-chosen operation ID for idempotent provisioning and intent journaling (F3). */
  readonly operationId?: string;
  /** Optimistic guard: must match the current active keyRef (`null` when none is active). */
  readonly expectedCurrentKeyRef?: string | null;
  /** Optimistic guard: must match the current active generation (`null` when none is active). */
  readonly expectedCurrentGeneration?: number | null;
}

export interface LiveKeyProvisionReceipt {
  readonly keyRef: string;
  readonly surface: LiveKeySurface;
  readonly generation: number;
  readonly predecessor: string | null;
  readonly fenceToken: number;
  readonly operationId: string;
  readonly idempotentReplay: boolean;
}

export interface LiveKeyWithKeyOptions {
  /** Key use purpose: "decrypt" (default) or "encrypt" (requires exclusive claimed session). */
  readonly purpose?: "decrypt" | "encrypt";
  /** Exclusive encryption session ID returned by `claimEncryptionSession`. */
  readonly sessionId?: string;
}

export interface LiveKeyEncryptionSessionClaim {
  readonly sessionId: string;
  readonly keyRef: string;
  readonly surface: LiveKeySurface;
  readonly generation: number;
  readonly fenceToken: number;
  /** Custody primitive guarantee: at most one encryption writer per key generation. */
  readonly writerExclusive: true;
}

export interface LiveKeyRevokeOptions {
  /** Monotonic fencing token guard (F2). */
  readonly fenceToken?: number;
  /** Caller-chosen operation ID for durable intent journal (F3). */
  readonly operationId?: string;
  /** Mandatory conditional retirement guard for normal replacements unless `destructivePurge: true`. */
  readonly expectedGeneration?: number;
  /** Optimistic guard: requires the binding's current active generation to match. */
  readonly expectedCurrentGeneration?: number | null;
  /** Optimistic guard: requires the binding's current active keyRef to match. */
  readonly expectedCurrentKeyRef?: string | null;
  /** Explicitly opts into destructive single-key purge without conditional generation guard. */
  readonly destructivePurge?: boolean;
}

export interface LiveKeyScopeMutationOptions {
  readonly fenceToken?: number;
  readonly operationId?: string;
}

/** Truthful revocation receipt: logical revocation and loan draining are reported
 * independently of buffer/file erasure; physical erasure is never claimed. */
export interface LiveKeyRevocationReceipt {
  readonly custodyMode: LiveKeyCustodyMode;
  readonly outcome: LiveKeyRevocationOutcome;
  readonly logicalRevocation: boolean;
  readonly loansDrained: boolean;
  readonly drainedLoans: number;
  readonly erasure: {
    readonly guarantee: LiveKeyErasureGuarantee;
    readonly managedKeyCopiesRemoved: boolean;
    readonly physicalErasureProven: false;
  };
  readonly reason: LiveKeyRevocationReason;
  readonly revoked: readonly string[];
  readonly fenceToken: number;
}

export interface LiveDatabaseContinuityWitness {
  readonly databaseId: string;
  readonly commitSequence: number;
  readonly databaseFilePath?: string;
  readonly externalRestoreEpoch?: string;
}

export interface LiveContinuityCheckResult {
  readonly state: "continuous" | "rollback-invalidated";
  readonly reason?:
    | "database-id-mismatch"
    | "commit-sequence-rollback"
    | "database-file-replaced"
    | "external-restore-epoch-changed"
    | "external-anchor-mismatch"
    | "boot-id-changed"
    | "witness-unavailable";
  readonly invalidatedKeys: readonly string[];
  readonly fenceToken: number;
}

export interface LiveReconciliationEntry {
  readonly opId: string;
  readonly kind: CustodyIntentKind;
  readonly action:
    | "rolled-back-unapplied-provision"
    | "reconciled-applied-provision"
    | "completed-purge-pending"
    | "held-fenced-purge-pending"
    | "invalidated-on-restore-anchor";
}

export interface LiveKeyCustodyOptions {
  /** K3 A: defaults to "ram" (volatile process memory). */
  readonly custodyMode?: LiveKeyCustodyMode;
  /** Required in "filesystem" mode; optional in "ram" mode (RAM mode never writes key bytes to disk). */
  readonly root?: string;
  /** Every directory that holds a database file, its WAL, or a backup. At least one. */
  readonly databaseRoots: readonly string[];
  /** Worktree roots and Git directories known when custody opens. */
  readonly observedRoots: readonly string[];
  /** Optional external non-rollbackable restore anchor path outside databaseRoots, observedRoots, root, and git repos. */
  readonly externalAnchorPath?: string;
  /** Optional callback providing current database continuity witness for automatic rollback checks before reads.
   * May be async: callers use it to await a host-side witness (e.g. a database probe). */
  readonly continuityWitness?: () => LiveDatabaseContinuityWitness | null | Promise<LiveDatabaseContinuityWitness | null>;
  /** Observation seam for concurrency tests: called once a writer has taken its
   * snapshot of the state it believes current and before it mutates it, so a test can
   * park that writer and let another custody instance commit in between. Awaited
   * inside the lock turn; production callers never set it. */
  readonly onLockTurnObserved?: () => void | Promise<void>;
  /** How long a writer waits for the OS custody lock before `custody_busy`. */
  readonly lockTimeoutMs?: number;
  /** A.2: file whose kernel-held lock grants the right to open this custody root.
   * One holder host-wide, across processes and across instances. Defaults to
   * `DEFAULT_CUSTODY_ROOT_LOCK_PATH`; set it to keep independent roots concurrent. */
  readonly rootLockPath?: string;
  /** A.2: opt-in marker file inside the custody root, used only when no host-wide
   * lock can be held (no writable process-life directory). */
  readonly rootLockMarkerInRoot?: boolean;
  /** How long a revocation waits for in-flight loans across processes to drain before `revocation_drain_timeout`. */
  readonly drainTimeoutMs?: number;
}

export interface LiveKeyCustody {
  readonly custodyMode: LiveKeyCustodyMode;
  provider(binding: LiveKeyBinding): LiveKeyProvider;
  acquireFenceToken(): Promise<number>;
  currentFenceToken(): number;
  provision(binding: LiveKeyBinding, options?: LiveKeyProvisionOptions): Promise<LiveKeyProvisionReceipt>;
  claimEncryptionSession(binding: LiveKeyBinding, keyRef: string, options?: { readonly fenceToken?: number; readonly sessionId?: string }): Promise<LiveKeyEncryptionSessionClaim>;
  markKeyCommitted(binding: LiveKeyBinding, keyRef: string, options?: { readonly fenceToken?: number }): Promise<{ readonly keyRef: string; readonly committed: true; readonly fenceToken: number }>;
  withKey<T>(binding: LiveKeyBinding, keyRef: string, use: (key: Uint8Array) => T | Promise<T>, options?: LiveKeyWithKeyOptions): Promise<LiveKeyUse<T>>;
  revoke(binding: LiveKeyBinding, keyRef: string, options?: LiveKeyRevokeOptions): Promise<LiveKeyRevocationReceipt>;
  revokeSurface(scope: LiveKeyScope, surface: LiveKeySurface, options?: LiveKeyScopeMutationOptions): Promise<LiveKeyRevocationReceipt>;
  revokeWorktree(scope: LiveKeyScope, options?: LiveKeyScopeMutationOptions): Promise<LiveKeyRevocationReceipt>;
  revokeClone(scope: Pick<LiveKeyScope, "tenant" | "clone">, options?: LiveKeyScopeMutationOptions): Promise<LiveKeyRevocationReceipt>;
  reauthorizeSurface(scope: LiveKeyScope, surface: LiveKeySurface, options?: LiveKeyScopeMutationOptions): Promise<{ readonly fenceToken: number }>;
  reauthorizeWorktree(scope: LiveKeyScope, options?: LiveKeyScopeMutationOptions): Promise<{ readonly fenceToken: number }>;
  reauthorizeClone(scope: Pick<LiveKeyScope, "tenant" | "clone">, options?: LiveKeyScopeMutationOptions): Promise<{ readonly fenceToken: number }>;
  abortOperation(operationId: string, options?: { readonly fenceToken?: number }): Promise<{ readonly opId: string; readonly aborted: true; readonly revoked: readonly string[]; readonly fenceToken: number }>;
  recordDatabaseCheckpoint(witness: LiveDatabaseContinuityWitness, options?: { readonly fenceToken?: number }): Promise<{ readonly fenceToken: number; readonly highWaterCommitSequence: number }>;
  verifyDatabaseContinuity(witness: LiveDatabaseContinuityWitness | null): Promise<LiveContinuityCheckResult>;
  invalidateForRestore(options?: { readonly fenceToken?: number }): Promise<LiveKeyRevocationReceipt>;
  reconciliationReport(): readonly LiveReconciliationEntry[];
  assertSeparate(path: string): void;
  /** Releases the root exclusion too: a closed custody can be replaced by an open one. */
  close(): void;
  custodyManifest(): {
    readonly custodyMode: LiveKeyCustodyMode;
    readonly keyLifetime: LiveKeyCustodyLifetime;
    readonly keyDirectory: string | null;
    readonly keyFileSuffix: string;
    readonly databaseBackup: "excluded";
  };
}

interface KeySlotMeta {
  readonly generation: number;
  readonly encryptionClaimed: boolean;
  readonly encryptionSessionId: string | null;
  readonly committed: boolean;
  readonly pendingRevocation: boolean;
}

interface RevokedGenerationEvidence {
  readonly generation: number;
  readonly revokedAtFence: number;
  readonly reason: LiveKeyRevocationReason;
  /** Whether removing this generation's bytes actually overwrote them. Absent when
   * the generation was retired without any managed byte copy left to overwrite. */
  readonly overwritten?: boolean;
}

interface KeyState {
  readonly v: 2;
  readonly binding: NormalizedLiveKeyBinding;
  readonly epoch: string;
  readonly next: number;
  readonly lastFenceToken: number;
  readonly slots: readonly KeySlotMeta[];
  readonly revokedGenerations: readonly RevokedGenerationEvidence[];
}

type LoadedKeyState =
  | { readonly kind: "absent" }
  | { readonly kind: "insecure" }
  | { readonly kind: "corrupt" }
  | { readonly kind: "state"; readonly state: KeyState; readonly keys: readonly Buffer[] };

interface ActiveInMemoryLoan {
  readonly loanId: string;
  readonly id: string;
  readonly binding: NormalizedLiveKeyBinding;
  readonly keyRef: string;
  readonly done: Promise<void>;
}

interface ActiveLoanStackEntry {
  readonly rootKey: string;
  readonly id: string;
  readonly binding: NormalizedLiveKeyBinding;
  readonly keyRef: string;
}

const loanAsyncContext = new AsyncLocalStorage<readonly ActiveLoanStackEntry[]>();

const inMemoryLoansByRoot = new Map<string, Set<ActiveInMemoryLoan>>();
function getInMemoryLoans(rootKey: string): Set<ActiveInMemoryLoan> {
  let set = inMemoryLoansByRoot.get(rootKey);
  if (set === undefined) {
    set = new Set();
    inMemoryLoansByRoot.set(rootKey, set);
  }
  return set;
}

const isStrict = (value: unknown): value is string => typeof value === "string" && STRICT_ID.test(value);
const isSurface = (value: unknown): value is LiveKeySurface => value === "store" || value === "send";
const isPositiveSafeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const isNonNegativeSafeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isPositiveTimeout = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;
const wipe = (buffers: readonly Uint8Array[]): void => { for (const buffer of buffers) buffer.fill(0); };

function normalizeBinding(value: unknown): NormalizedLiveKeyBinding {
  const candidate = (value ?? {}) as Partial<LiveKeyBinding>;
  const surface = candidate.surface === undefined ? "store" : candidate.surface;
  if (
    typeof value !== "object" || value === null ||
    ![candidate.tenant, candidate.clone, candidate.worktree, candidate.slot].every(isStrict) ||
    !isSurface(surface)
  ) {
    throw new LiveKeyCustodyError("invalid_binding");
  }
  return {
    tenant: candidate.tenant!,
    clone: candidate.clone!,
    worktree: candidate.worktree!,
    slot: candidate.slot!,
    surface,
  };
}

function bindingsEqual(left: NormalizedLiveKeyBinding, right: NormalizedLiveKeyBinding): boolean {
  return (
    left.tenant === right.tenant &&
    left.clone === right.clone &&
    left.worktree === right.worktree &&
    left.surface === right.surface &&
    left.slot === right.slot
  );
}

/** Injective binding identity incorporating (tenant, clone, worktree, surface, slot). */
function bindingId(binding: NormalizedLiveKeyBinding): string {
  const identity = JSON.stringify([binding.tenant, binding.clone, binding.worktree, binding.surface, binding.slot]);
  return createHash("sha256").update(`h2a-live-key-binding/2\0${identity}`).digest("hex").slice(0, 32);
}

const keyRefOf = (id: string, state: Pick<KeyState, "epoch">, generation: number): string =>
  `${REF_VERSION}.${id}.${state.epoch}.${String(generation).padStart(10, "0")}`;

function parseKeyRef(
  binding: NormalizedLiveKeyBinding,
  keyRef: unknown,
): { readonly id: string; readonly epoch: string; readonly generation: number } | "invalid-key-ref" | "key-scope-mismatch" {
  const match = typeof keyRef === "string" ? KEY_REF_RE.exec(keyRef) : null;
  if (match === null) return "invalid-key-ref";
  return match[1] === bindingId(binding)
    ? { id: match[1]!, epoch: match[2]!, generation: Number(match[3]) }
    : "key-scope-mismatch";
}

function encodeKeyState(state: KeyState, keys: readonly Buffer[]): Buffer {
  const header = Buffer.from(`${JSON.stringify(state)}\n`, "utf8");
  return Buffer.concat([header, ...keys]);
}

function decodeKeyState(bytes: Buffer, id: string): LoadedKeyState {
  try {
    const end = bytes.indexOf(0x0a);
    if (end < 0) return { kind: "corrupt" };
    const raw = JSON.parse(bytes.subarray(0, end).toString("utf8")) as Record<string, unknown>;
    if (raw.v !== 2) return { kind: "corrupt" };
    const binding = normalizeBinding(raw.binding);
    if (bindingId(binding) !== id) return { kind: "corrupt" };
    if (typeof raw.epoch !== "string" || !/^[0-9a-f]{16}$/.test(raw.epoch)) return { kind: "corrupt" };
    if (!isPositiveSafeInt(raw.next)) return { kind: "corrupt" };
    if (!isNonNegativeSafeInt(raw.lastFenceToken)) return { kind: "corrupt" };
    if (!Array.isArray(raw.slots) || raw.slots.length > LIVE_KEY_MAX_ACTIVE) return { kind: "corrupt" };
    if (!Array.isArray(raw.revokedGenerations)) return { kind: "corrupt" };
    if (bytes.length !== end + 1 + raw.slots.length * LIVE_KEY_BYTES) return { kind: "corrupt" };

    let prevGen = 0;
    const slots: KeySlotMeta[] = [];
    for (const item of raw.slots) {
      if (typeof item !== "object" || item === null) return { kind: "corrupt" };
      const s = item as Record<string, unknown>;
      if (!isPositiveSafeInt(s.generation) || s.generation <= prevGen || s.generation >= raw.next) return { kind: "corrupt" };
      if (typeof s.encryptionClaimed !== "boolean" || typeof s.committed !== "boolean" || typeof s.pendingRevocation !== "boolean") {
        return { kind: "corrupt" };
      }
      if (s.encryptionSessionId !== null && typeof s.encryptionSessionId !== "string") return { kind: "corrupt" };
      prevGen = s.generation;
      slots.push({
        generation: s.generation,
        encryptionClaimed: s.encryptionClaimed,
        encryptionSessionId: s.encryptionSessionId,
        committed: s.committed,
        pendingRevocation: s.pendingRevocation,
      });
    }

    const revokedGenerations: RevokedGenerationEvidence[] = [];
    for (const item of raw.revokedGenerations) {
      if (typeof item !== "object" || item === null) return { kind: "corrupt" };
      const r = item as Record<string, unknown>;
      if (!isPositiveSafeInt(r.generation) || r.generation >= raw.next) return { kind: "corrupt" };
      if (!isNonNegativeSafeInt(r.revokedAtFence)) return { kind: "corrupt" };
      if (
        r.reason !== "superseded" && r.reason !== "surface-revoked" && r.reason !== "unregistered" &&
        r.reason !== "clone-revoked" && r.reason !== "aborted" && r.reason !== "restore-invalidated"
      ) {
        return { kind: "corrupt" };
      }
      if (r.overwritten !== undefined && typeof r.overwritten !== "boolean") return { kind: "corrupt" };
      revokedGenerations.push({
        generation: r.generation,
        revokedAtFence: r.revokedAtFence,
        reason: r.reason,
        ...(r.overwritten === true ? { overwritten: true as const } : {}),
      });
    }

    const keys = slots.map((_, index) =>
      Buffer.from(bytes.subarray(end + 1 + index * LIVE_KEY_BYTES, end + 1 + (index + 1) * LIVE_KEY_BYTES)),
    );
    return {
      kind: "state",
      state: {
        v: 2,
        binding,
        epoch: raw.epoch,
        next: raw.next,
        lastFenceToken: raw.lastFenceToken,
        slots,
        revokedGenerations,
      },
      keys,
    };
  } catch {
    return { kind: "corrupt" };
  }
}

function fenceMatchesScope(
  record: DurableFenceRecord,
  binding: NormalizedLiveKeyBinding,
): record is Exclude<DurableFenceRecord, { kind: "key" }> {
  if (record.kind === "clone") return record.tenant === binding.tenant && record.clone === binding.clone;
  if (record.kind === "worktree") {
    return record.tenant === binding.tenant && record.clone === binding.clone && record.worktree === binding.worktree;
  }
  if (record.kind === "surface") {
    return (
      record.tenant === binding.tenant &&
      record.clone === binding.clone &&
      record.worktree === binding.worktree &&
      record.surface === binding.surface
    );
  }
  return false;
}

function fenceBlocksLoan(record: DurableFenceRecord, id: string, binding: NormalizedLiveKeyBinding, keyRef: string): "scope-revoked" | "custody-fenced" | null {
  if (record.kind === "key") {
    return record.id === id && record.keyRef === keyRef ? "custody-fenced" : null;
  }
  if (!fenceMatchesScope(record, binding)) return null;
  return record.persistent ? "scope-revoked" : "custody-fenced";
}

function upsertIntent(intents: readonly CustodyIntentRecord[], next: CustodyIntentRecord): readonly CustodyIntentRecord[] {
  const idx = intents.findIndex((item) => item.opId === next.opId);
  if (idx < 0) return [...intents, next];
  const copy = [...intents];
  copy[idx] = next;
  return copy;
}

function activeCurrentSlot(state: KeyState): KeySlotMeta | undefined {
  for (let i = state.slots.length - 1; i >= 0; i -= 1) {
    const slot = state.slots[i]!;
    if (!slot.pendingRevocation) return slot;
  }
  return undefined;
}

function hasPersistedRevocation(state: KeyState, generation: number): boolean {
  return state.revokedGenerations.some((entry) => entry.generation === generation);
}

interface StorageBackend {
  readonly custodyMode: LiveKeyCustodyMode;
  readonly rootKey: string;
  readonly rootPath: string | null;
  readFenceState(): { readonly kind: "ok"; readonly state: DurableFenceState } | { readonly kind: "insecure" } | { readonly kind: "corrupt" };
  acquireFenceToken(): Promise<number>;
  currentFenceToken(): number;
  withLock<T>(options: { readonly expectedFenceToken?: number }, body: (ctx: LockContext) => T | Promise<T>): Promise<T>;
  listBindingIds(): readonly string[];
  loadKeyState(id: string): LoadedKeyState;
  /** Whether a managed byte copy is currently held for this binding. */
  hasKeyBytes(id: string): boolean;
  publishKeyState(id: string, state: KeyState, keys: readonly Buffer[], ctx: LockContext): void;
  registerLoan(loan: Omit<LoanDescriptor, "loanId" | "pid" | "startTimeTicks" | "bootId">): RegisteredLoan;
  listLiveCrossProcessLoans(matches: (loan: LoanDescriptor) => boolean): { readonly active: readonly LoanDescriptor[]; readonly reapedDead: number };
  drainAllLoans(
    matchesLoan: (loan: LoanDescriptor) => boolean,
    matchesInMem: (loan: ActiveInMemoryLoan) => boolean,
    timeoutMs: number,
  ): Promise<{ readonly drainedCount: number; readonly timedOut: boolean }>;
  close(): void;
}

function createRamBackend(
  rootKey: string,
  initialState: DurableFenceState,
  onTurnObserved?: () => void | Promise<void>,
): StorageBackend {
  let state = initialState;
  // Committed-revision counter: every committed state write advances it, so a turn can
  // tell its own earlier writes from a competing writer's.
  let revision = 0;
  // A closed custody holds no authority over its root: A.2 gave that root to the next
  // holder, whose state this instance cannot see. A writer resuming after `close()`
  // is therefore a stale writer by construction and must be refused, never allowed to
  // publish its private snapshot over the new holder's committed state.
  let closed = false;
  const entries = new Map<string, { state: KeyState; keys: Buffer[] }>();
  let queue: Promise<unknown> = Promise.resolve();
  const inMemLoans = getInMemoryLoans(rootKey);

  const runLocked = async <T>(
    options: { readonly expectedFenceToken?: number },
    body: (ctx: LockContext) => T | Promise<T>,
  ): Promise<T> => {
    if (closed) throw new LiveKeyCustodyError("stale_fence_token");
    if (options.expectedFenceToken !== undefined) {
      if (!Number.isSafeInteger(options.expectedFenceToken) || options.expectedFenceToken !== state.fenceToken) {
        throw new LiveKeyCustodyError("stale_fence_token");
      }
    }
    // RAM state lives in this instance's memory, so two custody instances over one root
    // hold DISTINCT DurableFenceState snapshots: the monotonic counter alone is blind to
    // the other instance's commits and a stale writer would silently replace them.
    // `anchor` tracks the committed revision this turn last left behind. A competing
    // commit moves it, and the stale writer is then refused instead of overwriting
    // newer state; the turn's own writes re-anchor it, so a legal turn stays writable.
    let anchor = revision;
    const nextFenceToken = state.fenceToken + 1;
    state = { ...state, fenceToken: nextFenceToken };
    // The writer now holds the state snapshot it believes current. Tests park it here
    // to resume it after another instance committed.
    if (onTurnObserved !== undefined) await onTurnObserved();
    const ctx: LockContext = {
      fenceToken: nextFenceToken,
      get state() { return state; },
      updateState(next: DurableFenceState): void {
        if (closed || revision !== anchor || next.fenceToken < state.fenceToken) throw new LiveKeyCustodyError("stale_fence_token");
        state = next;
        revision += 1;
        anchor = revision;
      },
      assertFenceStillCurrent(): void {
        if (closed || revision !== anchor || state.fenceToken < nextFenceToken) throw new LiveKeyCustodyError("stale_fence_token");
      },
    };
    return body(ctx);
  };

  return {
    custodyMode: "ram",
    rootKey,
    rootPath: null,
    readFenceState: () => ({ kind: "ok", state }),
    async acquireFenceToken(): Promise<number> {
      return this.withLock({}, (ctx) => ctx.fenceToken);
    },
    currentFenceToken: () => state.fenceToken,
    withLock<T>(options: { readonly expectedFenceToken?: number }, body: (ctx: LockContext) => T | Promise<T>): Promise<T> {
      const turn = queue.then(() => runLocked(options, body));
      queue = turn.catch(() => undefined);
      return turn;
    },
    listBindingIds: () => [...entries.keys()],
    loadKeyState(id: string): LoadedKeyState {
      const entry = entries.get(id);
      if (entry === undefined) return { kind: "absent" };
      return {
        kind: "state",
        state: entry.state,
        keys: entry.keys.map((buf) => Buffer.from(buf)),
      };
    },
    hasKeyBytes: (id: string): boolean => (entries.get(id)?.keys.length ?? 0) > 0,
    publishKeyState(id: string, nextState: KeyState, keys: readonly Buffer[], ctx: LockContext): void {
      ctx.assertFenceStillCurrent();
      const existing = entries.get(id);
      if (existing && nextState.lastFenceToken < existing.state.lastFenceToken) {
        throw new LiveKeyCustodyError("stale_fence_token");
      }
      if (existing) wipe(existing.keys);
      entries.set(id, {
        state: nextState,
        keys: keys.map((buf) => Buffer.from(buf)),
      });
    },
    registerLoan(): RegisteredLoan {
      const loanId = randomUUID();
      return { loanId, fileName: "", release(): void { /* tracked in-memory */ } };
    },
    listLiveCrossProcessLoans: () => ({ active: [], reapedDead: 0 }),
    async drainAllLoans(
      _matchesLoan: (loan: LoanDescriptor) => boolean,
      matchesInMem: (loan: ActiveInMemoryLoan) => boolean,
      timeoutMs: number,
    ): Promise<{ readonly drainedCount: number; readonly timedOut: boolean }> {
      const deadline = Date.now() + timeoutMs;
      const seen = new Set<string>();
      for (;;) {
        const snapshot = [...inMemLoans].filter(matchesInMem);
        for (const loan of snapshot) seen.add(loan.loanId);
        if (snapshot.length === 0) return { drainedCount: seen.size, timedOut: false };
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { drainedCount: seen.size, timedOut: true };
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.all(snapshot.map((l) => l.done)),
          new Promise<void>((resolveTimer) => { timer = setTimeout(resolveTimer, Math.min(remaining, 25)); }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    close(): void {
      closed = true;
      for (const entry of entries.values()) wipe(entry.keys);
      entries.clear();
    },
  };
}

function createFilesystemBackend(
  pinnedRoot: PinnedCustodyRoot,
  coordinator: FileFenceCoordinator,
): StorageBackend {
  const rootKey = pinnedRoot.path;
  const inMemLoans = getInMemoryLoans(rootKey);

  const keyFileName = (id: string): string => {
    if (!/^[0-9a-f]{32}$/.test(id)) throw new LiveKeyCustodyError("invalid_key_ref");
    return `${id}${KEY_FILE_SUFFIX}`;
  };

  return {
    custodyMode: "filesystem",
    rootKey,
    rootPath: pinnedRoot.path,
    readFenceState(): { readonly kind: "ok"; readonly state: DurableFenceState } | { readonly kind: "insecure" } | { readonly kind: "corrupt" } {
      const res = coordinator.readState();
      if (res.kind === "absent") {
        return {
          kind: "ok",
          state: {
            v: 2,
            fenceToken: 0,
            custodyIncarnation: randomBytes(16).toString("hex"),
            bootId: readLinuxBootId(),
            anchorToken: null,
            anchorSeq: 0,
            continuity: null,
            fences: [],
            intents: [],
          },
        };
      }
      return res;
    },
    acquireFenceToken: () => coordinator.acquireFenceToken(),
    currentFenceToken: () => coordinator.currentFenceToken(),
    withLock: (opts, body) => coordinator.withLock(opts, body),
    listBindingIds(): readonly string[] {
      return pinnedRoot.withDirFd((dirFd) => {
        const ids: string[] = [];
        for (const name of readdirSync(`/proc/self/fd/${dirFd}`)) {
          if (!name.endsWith(KEY_FILE_SUFFIX)) continue;
          const match = KEY_BASENAME_RE.exec(name);
          if (match === null) throw new LiveKeyCustodyError("custody_corrupt");
          ids.push(match[1]!);
        }
        return ids;
      });
    },
    loadKeyState(id: string): LoadedKeyState {
      const read = pinnedRoot.readVerifiedFile(keyFileName(id));
      if (read.kind !== "ok") return read;
      try {
        return decodeKeyState(read.bytes, id);
      } finally {
        read.bytes.fill(0);
      }
    },
    hasKeyBytes(id: string): boolean {
      const current = this.loadKeyState(id);
      if (current.kind !== "state") return false;
      try { return current.keys.some((buf) => buf.length > 0); } finally { wipe(current.keys); }
    },
    publishKeyState(id: string, nextState: KeyState, keys: readonly Buffer[], ctx: LockContext): void {
      ctx.assertFenceStillCurrent();
      const current = this.loadKeyState(id);
      if (current.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
      if (current.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
      if (current.kind === "state") {
        wipe(current.keys);
        if (nextState.lastFenceToken < current.state.lastFenceToken) {
          throw new LiveKeyCustodyError("stale_fence_token");
        }
      }
      const bytes = encodeKeyState(nextState, keys);
      try {
        pinnedRoot.atomicWriteFile(keyFileName(id), bytes, { keepRetiring: true });
      } finally {
        bytes.fill(0);
      }
    },
    registerLoan: (loan) => coordinator.registerLoan(loan),
    listLiveCrossProcessLoans: (matches) => coordinator.listAndReapLoans(matches),
    async drainAllLoans(
      matchesLoan: (loan: LoanDescriptor) => boolean,
      matchesInMem: (loan: ActiveInMemoryLoan) => boolean,
      timeoutMs: number,
    ): Promise<{ readonly drainedCount: number; readonly timedOut: boolean }> {
      const res = await coordinator.drainLoans(
        matchesLoan,
        timeoutMs,
        () => [...inMemLoans].some(matchesInMem),
      );
      return { drainedCount: res.drainedCount, timedOut: res.timedOut };
    },
    close(): void { /* no persistent RAM key cache held in filesystem mode */ },
  };
}

/** A.2: claims the one-slot root exclusion, host-wide first, then in the root itself.
 * A holder that died never blocks the next open: the lock records its identity, and
 * a provably dead owner is reclaimed. */
function claimRootExclusion(
  canonicalRoot: string | null,
  hostLockPath: string,
  markerInRoot: boolean,
  uid: number,
): CustodyRootExclusion {
  const hostWide = acquireCustodyRootExclusion(hostLockPath);
  if (hostWide !== null) return hostWide;
  if (!markerInRoot) {
    throw new LiveKeyCustodyError("custody_root_busy");
  }
  if (canonicalRoot === null) throw new LiveKeyCustodyError("invalid_root");
  openPinnedCustodyRoot(canonicalRoot, uid, { createLeafDir: true });
  const inRoot = acquireCustodyRootExclusion(join(canonicalRoot, CUSTODY_ROOT_LOCK_NAME), { inRootMarker: true });
  if (inRoot === null) throw new LiveKeyCustodyError("custody_root_busy");
  return inRoot;
}

function readDbFileIdentity(dbFilePath: string): { readonly dev: number; readonly ino: number } | null {
  try {
    const st = lstatSync(dbFilePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

export function createLiveKeyCustody(options: LiveKeyCustodyOptions): LiveKeyCustody {
  // K4 A / F9: Refuse non-Linux platforms immediately before any filesystem access.
  const uid = assertLinuxPlatform();

  if (typeof options !== "object" || options === null) throw new LiveKeyCustodyError("invalid_root");
  const custodyMode: LiveKeyCustodyMode = options.custodyMode ?? "ram";
  if (custodyMode !== "ram" && custodyMode !== "filesystem") {
    throw new LiveKeyCustodyError("invalid_root");
  }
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

  const protectedRoots: string[] = [];
  for (const candidate of [...options.databaseRoots, ...(options.observedRoots ?? [])]) {
    const safe = assertSafeAbsolutePath(candidate, true);
    let resolved: string;
    try { resolved = canonicalPath(safe); } catch (error) { throw closedError(error); }
    protectedRoots.push(resolved);
  }

  let canonicalRoot: string | null = null;
  if (custodyMode === "filesystem" || options.root !== undefined) {
    const rootInput = assertSafeAbsolutePath(options.root, false);
    let requested: string;
    try { requested = canonicalPath(rootInput); } catch (error) { throw closedError(error); }
    assertNotInsideGitRepo(requested);
    for (const other of protectedRoots) {
      if (pathsOverlap(requested, other)) throw new LiveKeyCustodyError("custody_overlap");
    }
    canonicalRoot = requested;
  }

  let externalAnchorPath: string | null = null;
  if (options.externalAnchorPath !== undefined) {
    const safeAnchor = assertSafeAbsolutePath(options.externalAnchorPath, false);
    let resolvedAnchor: string;
    try { resolvedAnchor = canonicalPath(safeAnchor); } catch (error) { throw closedError(error); }
    assertNotInsideGitRepo(dirname(resolvedAnchor));
    for (const other of protectedRoots) {
      if (pathsOverlap(resolvedAnchor, other)) throw new LiveKeyCustodyError("custody_overlap");
    }
    if (canonicalRoot !== null && pathsOverlap(resolvedAnchor, canonicalRoot)) {
      throw new LiveKeyCustodyError("custody_overlap");
    }
    externalAnchorPath = safeAnchor;
  }

  const reconciliationEntries: LiveReconciliationEntry[] = [];
  const bootId = readLinuxBootId();

  let backend: StorageBackend;
  let pinnedRoot: PinnedCustodyRoot | null = null;
  let coordinator: FileFenceCoordinator | null = null;
  let rootExclusion: CustodyRootExclusion | null = null;

  if (custodyMode === "filesystem") {
    pinnedRoot = openPinnedCustodyRoot(options.root!, uid, { createLeafDir: true });
    pinnedRoot.verifyEntries({ allowRetiringHardlink: true });
    coordinator = createFileFenceCoordinator(pinnedRoot, { lockTimeoutMs, drainTimeoutMs });
    backend = createFilesystemBackend(pinnedRoot, coordinator);

    // Run startup orphan recovery, initial fence/anchor binding, and open-time reconciliation atomically under OS lock.
    const activeCoordinator = coordinator;
    const activePinnedRoot = pinnedRoot;
    activeCoordinator.tryRunWithLockSync(() => {
      const existing = activeCoordinator.readState();
      if (existing.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
      if (existing.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");

      if (existing.kind === "absent") {
        let anchorToken: string | null = null;
        let anchorSeq = 0;
        if (externalAnchorPath !== null) {
          const existingAnchor = readExternalAnchor(externalAnchorPath, uid);
          if (existingAnchor !== null) {
            anchorToken = existingAnchor.token;
            anchorSeq = existingAnchor.seq;
          } else {
            anchorToken = randomBytes(16).toString("hex");
            anchorSeq = 1;
            writeExternalAnchor(externalAnchorPath, uid, { v: 1, token: anchorToken, seq: anchorSeq, bootId });
          }
        }
        const initial: DurableFenceState = {
          v: 2,
          fenceToken: 0,
          custodyIncarnation: randomBytes(16).toString("hex"),
          bootId,
          anchorToken,
          anchorSeq,
          continuity: null,
          fences: [],
          intents: [],
        };
        activePinnedRoot.atomicWriteFile(FENCE_NAME, Buffer.from(`${JSON.stringify(initial)}\n`, "utf8"));
      } else if (externalAnchorPath !== null && existing.state.anchorToken === null) {
        const existingAnchor = readExternalAnchor(externalAnchorPath, uid);
        const token = existingAnchor ? existingAnchor.token : randomBytes(16).toString("hex");
        const seq = existingAnchor ? existingAnchor.seq : 1;
        if (!existingAnchor) {
          writeExternalAnchor(externalAnchorPath, uid, { v: 1, token, seq, bootId });
        }
        const nextState: DurableFenceState = { ...existing.state, anchorToken: token, anchorSeq: seq };
        activePinnedRoot.atomicWriteFile(FENCE_NAME, Buffer.from(`${JSON.stringify(nextState)}\n`, "utf8"));
      }

      // Open-time restore-anchor check & interrupted-intent reconciliation (F3 / F7 / K1).
      reconcileFilesystemAtOpen(backend, activePinnedRoot, activeCoordinator, externalAnchorPath, uid, bootId, reconciliationEntries);
    });
  } else {
    // A.2: RAM custody holds its keys in process memory only, so the root exclusion
    // must be taken before any state exists: two open custodies would each hold a
    // private copy of the key set and silently diverge. Filesystem custody above is
    // already serialized per operation by the in-directory OS lock.
    rootExclusion = claimRootExclusion(
      canonicalRoot,
      options.rootLockPath ?? DEFAULT_CUSTODY_ROOT_LOCK_PATH,
      options.rootLockMarkerInRoot === true,
      uid,
    );
    let anchorToken: string | null = null;
    let anchorSeq = 0;
    if (externalAnchorPath !== null) {
      const existingAnchor = readExternalAnchor(externalAnchorPath, uid);
      if (existingAnchor !== null) {
        anchorToken = existingAnchor.token;
        anchorSeq = existingAnchor.seq;
      } else {
        anchorToken = randomBytes(16).toString("hex");
        anchorSeq = 1;
        writeExternalAnchor(externalAnchorPath, uid, { v: 1, token: anchorToken, seq: anchorSeq, bootId });
      }
    }
    const initialState: DurableFenceState = {
      v: 2,
      fenceToken: 0,
      custodyIncarnation: randomBytes(16).toString("hex"),
      bootId,
      anchorToken,
      anchorSeq,
      continuity: null,
      fences: [],
      intents: [],
    };
    backend = createRamBackend(`ram:${randomUUID()}`, initialState, options.onLockTurnObserved);
  }

  const inMemLoans = getInMemoryLoans(backend.rootKey);

  const assertSeparate = (path: string): void => {
    const safe = assertSafeAbsolutePath(path, true);
    let resolved: string;
    try { resolved = canonicalPath(safe); } catch (error) { throw closedError(error); }
    if (canonicalRoot !== null && pathsOverlap(canonicalRoot, resolved)) {
      throw new LiveKeyCustodyError("custody_overlap");
    }
    if (externalAnchorPath !== null && pathsOverlap(canonicalPath(externalAnchorPath), resolved)) {
      throw new LiveKeyCustodyError("custody_overlap");
    }
  };

  function checkReentrantLoan(matches: (entry: ActiveLoanStackEntry) => boolean): void {
    const stack = loanAsyncContext.getStore();
    if (!stack) return;
    for (const entry of stack) {
      if (entry.rootKey === backend.rootKey && matches(entry)) {
        throw new LiveKeyCustodyError("reentrant_custody_call");
      }
    }
  }

  /** The guarantee may only describe the erasure actually performed: `overwritten`
   * comes from the copy that was really replaced, never from the custody mode alone. */
  function erasureGuaranteeFor(overwritten: boolean): LiveKeyErasureGuarantee {
    if (!overwritten) return "none";
    return custodyMode === "ram" ? "volatile-buffer-zeroed" : "filesystem-best-effort-overwrite";
  }

  /** Evidence for retiring `generations`: records that this removal really replaced the
   * bytes of the generation (`overwritten`), which is what a receipt may claim. */
  function retirementEvidence(
    state: KeyState,
    generations: readonly number[],
    fenceToken: number,
    reason: LiveKeyRevocationReason,
    overwritten: boolean,
  ): RevokedGenerationEvidence[] {
    return [
      ...state.revokedGenerations,
      ...generations.map((generation) => ({
        generation,
        revokedAtFence: fenceToken,
        reason,
        ...(overwritten ? { overwritten: true as const } : {}),
      })),
    ];
  }

  /** Whether any of these generations still holds a managed byte copy to overwrite. */
  function holdsKeyBytes(id: string, generations: readonly number[]): boolean {
    return generations.length > 0 && backend.hasKeyBytes(id);
  }

  async function invalidateAllKeysLocked(
    ctx: LockContext,
    reason: LiveKeyRevocationReason,
    advanceAnchor: boolean,
  ): Promise<{ readonly revoked: readonly string[]; readonly fenceToken: number; readonly overwritten: boolean }> {
    const ids = backend.listBindingIds();
    const matched: Array<{ readonly id: string; readonly state: KeyState }> = [];
    for (const id of ids) {
      const loaded = backend.loadKeyState(id);
      if (loaded.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
      if (loaded.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
      if (loaded.kind !== "state") continue;
      wipe(loaded.keys);
      matched.push({ id, state: loaded.state });
    }

    const revoked: string[] = [];
    let anyOverwritten = false;
    for (const item of matched) {
      if (item.state.slots.length === 0) continue;
      // Dropping the slots is what replaces the bytes held before this call. Whether a
      // copy was actually there to overwrite is what the evidence records, so a receipt
      // can never claim an overwrite that did not happen.
      const retired = item.state.slots.map((slot) => slot.generation);
      const overwritten = holdsKeyBytes(item.id, retired);
      backend.publishKeyState(
        item.id,
        {
          ...item.state,
          lastFenceToken: ctx.fenceToken,
          slots: [],
          revokedGenerations: retirementEvidence(item.state, retired, ctx.fenceToken, reason, overwritten),
        },
        [],
        ctx,
      );
      anyOverwritten ||= overwritten;
      revoked.push(...item.state.slots.map((slot) => keyRefOf(item.id, item.state, slot.generation)));
    }

    let nextAnchorToken = ctx.state.anchorToken;
    let nextAnchorSeq = ctx.state.anchorSeq;
    if (advanceAnchor && externalAnchorPath !== null) {
      nextAnchorToken = randomBytes(16).toString("hex");
      nextAnchorSeq = Math.max(ctx.state.anchorSeq, 0) + 1;
      writeExternalAnchor(externalAnchorPath, uid, {
        v: 1,
        token: nextAnchorToken,
        seq: nextAnchorSeq,
        bootId: readLinuxBootId(),
      });
    }

    ctx.updateState({
      ...ctx.state,
      custodyIncarnation: randomBytes(16).toString("hex"),
      bootId: readLinuxBootId(),
      anchorToken: nextAnchorToken,
      anchorSeq: nextAnchorSeq,
      continuity: null,
    });
    return { revoked: revoked.sort(), fenceToken: ctx.fenceToken, overwritten: anyOverwritten };
  }

  async function verifyDatabaseContinuity(witness: LiveDatabaseContinuityWitness | null): Promise<LiveContinuityCheckResult> {
    const read = backend.readFenceState();
    if (read.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
    if (read.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
    const state = read.state;

    let mismatchReason: LiveContinuityCheckResult["reason"] | undefined;
    if (state.bootId !== readLinuxBootId()) {
      mismatchReason = "boot-id-changed";
    } else if (externalAnchorPath !== null && state.anchorToken !== null) {
      const anchor = readExternalAnchor(externalAnchorPath, uid);
      if (anchor === null || anchor.token !== state.anchorToken || anchor.seq !== state.anchorSeq) {
        mismatchReason = "external-anchor-mismatch";
      }
    }

    if (mismatchReason === undefined && state.continuity !== null) {
      const rec = state.continuity;
      if (witness === null) {
        mismatchReason = "witness-unavailable";
      } else if (witness.databaseId !== rec.databaseId) {
        mismatchReason = "database-id-mismatch";
      } else if (!isNonNegativeSafeInt(witness.commitSequence) || witness.commitSequence < rec.highWaterCommitSequence) {
        mismatchReason = "commit-sequence-rollback";
      } else if (rec.externalRestoreEpoch !== undefined && witness.externalRestoreEpoch !== rec.externalRestoreEpoch) {
        mismatchReason = "external-restore-epoch-changed";
      } else if (rec.databaseFilePath !== undefined && rec.databaseFileDev !== undefined && rec.databaseFileIno !== undefined) {
        const currentFile = readDbFileIdentity(witness.databaseFilePath ?? rec.databaseFilePath);
        if (currentFile === null || currentFile.dev !== rec.databaseFileDev || currentFile.ino !== rec.databaseFileIno) {
          mismatchReason = "database-file-replaced";
        }
      }
    }

    if (mismatchReason === undefined) {
      return { state: "continuous", invalidatedKeys: [], fenceToken: state.fenceToken };
    }

    // Rollback/restore detected: invalidate ALL draft keys BEFORE any read can proceed!
    const invalidated = await backend.withLock({}, async (ctx) => {
      const opId = `restore-rollback-${randomUUID()}`;
      ctx.updateState({
        ...ctx.state,
        intents: upsertIntent(ctx.state.intents, {
          opId,
          kind: "restore-invalidate",
          status: "purge-pending",
          fenceToken: ctx.fenceToken,
          createdAtFence: ctx.fenceToken,
          updatedAtFence: ctx.fenceToken,
        }),
      });
      const result = await invalidateAllKeysLocked(ctx, "restore-invalidated", true);
      ctx.updateState({
        ...ctx.state,
        intents: upsertIntent(ctx.state.intents, {
          opId,
          kind: "restore-invalidate",
          status: "committed",
          fenceToken: ctx.fenceToken,
          createdAtFence: ctx.fenceToken,
          updatedAtFence: ctx.fenceToken,
        }),
      });
      return result;
    });

    return {
      state: "rollback-invalidated",
      reason: mismatchReason,
      invalidatedKeys: invalidated.revoked,
      fenceToken: invalidated.fenceToken,
    };
  }

  async function ensureContinuityBeforeRead(): Promise<boolean> {
    if (options.continuityWitness === undefined && externalAnchorPath === null) return true;
    const witness = options.continuityWitness ? await options.continuityWitness() : null;
    const check = await verifyDatabaseContinuity(witness);
    return check.state === "continuous";
  }

  function validateProvisionOptions(binding: NormalizedLiveKeyBinding, opts: LiveKeyProvisionOptions | undefined): void {
    if (opts === undefined) return;
    if (typeof opts !== "object" || opts === null) throw new LiveKeyCustodyError("invalid_binding");
    if (opts.operationId !== undefined && (typeof opts.operationId !== "string" || opts.operationId.length === 0)) {
      throw new LiveKeyCustodyError("invalid_binding");
    }
    if (opts.expectedCurrentGeneration !== undefined && opts.expectedCurrentGeneration !== null && !isPositiveSafeInt(opts.expectedCurrentGeneration)) {
      throw new LiveKeyCustodyError("key_generation_mismatch");
    }
    if (opts.expectedCurrentKeyRef !== undefined && opts.expectedCurrentKeyRef !== null) {
      const parsed = parseKeyRef(binding, opts.expectedCurrentKeyRef);
      if (typeof parsed === "string") {
        throw new LiveKeyCustodyError(parsed === "invalid-key-ref" ? "invalid_key_ref" : "key_scope_mismatch");
      }
    }
  }

  function validateRevokeOptions(binding: NormalizedLiveKeyBinding, parsedGeneration: number, opts: LiveKeyRevokeOptions | undefined): void {
    if (opts === undefined || typeof opts !== "object" || opts === null) {
      throw new LiveKeyCustodyError("conditional_retirement_required");
    }
    if (opts.destructivePurge !== true && opts.expectedGeneration === undefined) {
      throw new LiveKeyCustodyError("conditional_retirement_required");
    }
    if (opts.expectedGeneration !== undefined) {
      if (!isPositiveSafeInt(opts.expectedGeneration) || opts.expectedGeneration !== parsedGeneration) {
        throw new LiveKeyCustodyError("key_generation_mismatch");
      }
    }
    if (opts.expectedCurrentGeneration !== undefined && opts.expectedCurrentGeneration !== null && !isPositiveSafeInt(opts.expectedCurrentGeneration)) {
      throw new LiveKeyCustodyError("key_generation_mismatch");
    }
    if (opts.expectedCurrentKeyRef !== undefined && opts.expectedCurrentKeyRef !== null) {
      const parsedCurrent = parseKeyRef(binding, opts.expectedCurrentKeyRef);
      if (typeof parsedCurrent === "string") {
        throw new LiveKeyCustodyError(parsedCurrent === "invalid-key-ref" ? "invalid_key_ref" : "key_scope_mismatch");
      }
    }
  }

  async function revokeScopeInternal(
    kind: "revoke-worktree" | "revoke-clone" | "revoke-surface",
    fenceRecordFactory: (token: string, fenceToken: number) => Exclude<DurableFenceRecord, { kind: "key" }>,
    matchesBinding: (binding: NormalizedLiveKeyBinding) => boolean,
    matchesLoan: (loan: LoanDescriptor) => boolean,
    matchesInMem: (loan: ActiveInMemoryLoan) => boolean,
    matchesStack: (entry: ActiveLoanStackEntry) => boolean,
    reason: LiveKeyRevocationReason,
    opts?: LiveKeyScopeMutationOptions,
  ): Promise<LiveKeyRevocationReceipt> {
    checkReentrantLoan(matchesStack);
    const opId = opts?.operationId ?? randomUUID();
    const fenceIdToken = randomUUID();

    // Phase 1 (short lock): validate all key files, write durable purge-pending intent + persistent scope fence,
    // mark matching active slots as pendingRevocation (still counting toward 2-key cap until drained).
    const phase1 = await backend.withLock(
      opts?.fenceToken !== undefined ? { expectedFenceToken: opts.fenceToken } : {},
      (ctx) => {
        const ids = backend.listBindingIds();
        const matched: Array<{ readonly id: string; readonly state: KeyState; readonly keys: readonly Buffer[] }> = [];
        try {
          for (const id of ids) {
            const loaded = backend.loadKeyState(id);
            if (loaded.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
            if (loaded.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
            if (loaded.kind !== "state") continue;
            if (matchesBinding(loaded.state.binding)) {
              matched.push({ id, state: loaded.state, keys: loaded.keys });
            } else {
              wipe(loaded.keys);
            }
          }

          const scopeFence = fenceRecordFactory(fenceIdToken, ctx.fenceToken);
          const intent: CustodyIntentRecord = {
            opId,
            kind,
            status: "purge-pending",
            fenceToken: ctx.fenceToken,
            createdAtFence: ctx.fenceToken,
            updatedAtFence: ctx.fenceToken,
            ...(scopeFence.kind === "worktree" ? { tenant: scopeFence.tenant, clone: scopeFence.clone, worktree: scopeFence.worktree } : {}),
            ...(scopeFence.kind === "clone" ? { tenant: scopeFence.tenant, clone: scopeFence.clone } : {}),
            ...(scopeFence.kind === "surface" ? { tenant: scopeFence.tenant, clone: scopeFence.clone, worktree: scopeFence.worktree, surface: scopeFence.surface } : {}),
          };

          // Persist scope fence + purge-pending intent BEFORE mutating key files.
          const dedupedFences = ctx.state.fences.filter((rec) => !sameScopeFence(rec, scopeFence));
          ctx.updateState({
            ...ctx.state,
            fences: [...dedupedFences, scopeFence],
            intents: upsertIntent(ctx.state.intents, intent),
          });

          const targetKeyRefs: string[] = [];
          for (const item of matched) {
            if (item.state.slots.length === 0) continue;
            const nextSlots = item.state.slots.map((slot) => ({ ...slot, pendingRevocation: true }));
            backend.publishKeyState(
              item.id,
              { ...item.state, lastFenceToken: ctx.fenceToken, slots: nextSlots },
              item.keys,
              ctx,
            );
            targetKeyRefs.push(...item.state.slots.map((slot) => keyRefOf(item.id, item.state, slot.generation)));
          }

          return {
            matchedIds: matched.map((m) => m.id),
            hadAnyBinding: matched.length > 0,
            targetKeyRefs,
          };
        } finally {
          for (const item of matched) wipe(item.keys);
        }
      },
    );

    // Phase 2 (lock-free): drain every matching in-flight loan across ALL OS processes & in-memory!
    const drained = await backend.drainAllLoans(matchesLoan, matchesInMem, drainTimeoutMs);
    if (drained.timedOut) {
      throw new LiveKeyCustodyError("revocation_drain_timeout");
    }

    // Phase 3 (short lock): re-verify zero live loans, remove key bytes, persist revocation evidence, commit intent.
    return backend.withLock({}, (ctx) => {
      const recheck = backend.listLiveCrossProcessLoans(matchesLoan);
      if (recheck.active.length > 0 || [...inMemLoans].some(matchesInMem)) {
        throw new LiveKeyCustodyError("revocation_drain_timeout");
      }

      const revoked: string[] = [];
      let verifiedPresent = phase1.hadAnyBinding;
      let anyOverwritten = false;
      for (const id of backend.listBindingIds()) {
        const loaded = backend.loadKeyState(id);
        if (loaded.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
        if (loaded.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
        if (loaded.kind !== "state") continue;
        try {
          if (!matchesBinding(loaded.state.binding)) continue;
          verifiedPresent = true;
          if (loaded.state.slots.length === 0) continue;
          const retired = loaded.state.slots.map((slot) => slot.generation);
          const overwritten = holdsKeyBytes(id, retired);
          anyOverwritten ||= overwritten;
          backend.publishKeyState(
            id,
            {
              ...loaded.state,
              lastFenceToken: ctx.fenceToken,
              slots: [],
              revokedGenerations: retirementEvidence(loaded.state, retired, ctx.fenceToken, reason, overwritten),
            },
            [],
            ctx,
          );
          revoked.push(...loaded.state.slots.map((slot) => keyRefOf(id, loaded.state, slot.generation)));
        } finally {
          wipe(loaded.keys);
        }
      }

      const existingIntent = ctx.state.intents.find((item) => item.opId === opId);
      if (existingIntent) {
        ctx.updateState({
          ...ctx.state,
          intents: upsertIntent(ctx.state.intents, {
            ...existingIntent,
            status: "committed",
            fenceToken: ctx.fenceToken,
            updatedAtFence: ctx.fenceToken,
          }),
        });
      }

      if (!verifiedPresent) {
        return {
          custodyMode,
          outcome: "unverified-absent" as const,
          logicalRevocation: false,
          loansDrained: true,
          drainedLoans: drained.drainedCount,
          erasure: { guarantee: "none" as const, managedKeyCopiesRemoved: false, physicalErasureProven: false as const },
          reason,
          revoked: [],
          fenceToken: ctx.fenceToken,
        };
      }

      const removedAny = revoked.length > 0;
      return {
        custodyMode,
        outcome: removedAny ? ("revoked" as const) : ("already-revoked" as const),
        logicalRevocation: true,
        loansDrained: true,
        drainedLoans: drained.drainedCount,
        erasure: {
          guarantee: erasureGuaranteeFor(anyOverwritten),
          managedKeyCopiesRemoved: true,
          physicalErasureProven: false as const,
        },
        reason,
        revoked: revoked.sort(),
        fenceToken: ctx.fenceToken,
      };
    });
  }

  async function reauthorizeScopeInternal(
    matchesFence: (record: DurableFenceRecord) => boolean,
    matchesLoan: (loan: LoanDescriptor) => boolean,
    matchesInMem: (loan: ActiveInMemoryLoan) => boolean,
    opts?: LiveKeyScopeMutationOptions,
  ): Promise<{ readonly fenceToken: number }> {
    const opId = opts?.operationId ?? randomUUID();
    return backend.withLock(
      opts?.fenceToken !== undefined ? { expectedFenceToken: opts.fenceToken } : {},
      (ctx) => {
        const hasPendingPurge = ctx.state.intents.some((item) => item.status === "purge-pending");
        if (hasPendingPurge) throw new LiveKeyCustodyError("custody_fenced");
        const liveLoans = backend.listLiveCrossProcessLoans(matchesLoan);
        if (liveLoans.active.length > 0 || [...inMemLoans].some(matchesInMem)) {
          throw new LiveKeyCustodyError("custody_fenced");
        }
        const nextFences = ctx.state.fences.filter((rec) => !matchesFence(rec));
        const intent: CustodyIntentRecord = {
          opId,
          kind: "reauthorize-scope",
          status: "committed",
          fenceToken: ctx.fenceToken,
          createdAtFence: ctx.fenceToken,
          updatedAtFence: ctx.fenceToken,
        };
        ctx.updateState({
          ...ctx.state,
          fences: nextFences,
          intents: upsertIntent(ctx.state.intents, intent),
        });
        return { fenceToken: ctx.fenceToken };
      },
    );
  }

  return Object.freeze({
    custodyMode,

    provider(candidate: LiveKeyBinding): LiveKeyProvider {
      const binding = normalizeBinding(candidate);
      const id = bindingId(binding);
      return Object.freeze({
        async currentKeyRef(): Promise<LiveKeyRefStatus> {
          if (!(await ensureContinuityBeforeRead())) {
            return { state: "unavailable", reason: "restore-invalidated" };
          }
          const fenceRead = backend.readFenceState();
          if (fenceRead.kind !== "ok") return { state: "unavailable", reason: "custody-unreadable" };
          for (const rec of fenceRead.state.fences) {
            if (fenceMatchesScope(rec, binding)) {
              return { state: "unavailable", reason: rec.persistent ? "scope-revoked" : "key-revoked" };
            }
          }
          const loaded = backend.loadKeyState(id);
          if (loaded.kind === "absent") return { state: "unavailable", reason: "key-not-provisioned" };
          if (loaded.kind === "insecure" || loaded.kind === "corrupt") return { state: "unavailable", reason: "custody-unreadable" };
          wipe(loaded.keys);
          if (!bindingsEqual(loaded.state.binding, binding)) return { state: "unavailable", reason: "custody-unreadable" };
          const current = activeCurrentSlot(loaded.state);
          if (current === undefined) return { state: "unavailable", reason: "key-revoked" };
          const ref = keyRefOf(id, loaded.state, current.generation);
          for (const rec of fenceRead.state.fences) {
            if (fenceBlocksLoan(rec, id, binding, ref) !== null) {
              return { state: "unavailable", reason: "key-revoked" };
            }
          }
          return {
            state: "available",
            keyRef: ref,
            surface: binding.surface,
            generation: current.generation,
            fenceToken: fenceRead.state.fenceToken,
          };
        },
      });
    },

    acquireFenceToken: () => backend.acquireFenceToken(),
    currentFenceToken: () => backend.currentFenceToken(),

    async provision(candidate: LiveKeyBinding, opts?: LiveKeyProvisionOptions): Promise<LiveKeyProvisionReceipt> {
      const binding = normalizeBinding(candidate);
      validateProvisionOptions(binding, opts);
      const id = bindingId(binding);
      const opId = opts?.operationId ?? randomUUID();

      return backend.withLock(
        opts?.fenceToken !== undefined ? { expectedFenceToken: opts.fenceToken } : {},
        (ctx) => {
          // Idempotency check on caller-supplied operationId (F3).
          const existingIntent = ctx.state.intents.find((item) => item.opId === opId);
          if (existingIntent !== undefined) {
            if (existingIntent.kind !== "provision" || existingIntent.bindingId !== id) {
              throw new LiveKeyCustodyError("operation_conflict");
            }
            if (existingIntent.status === "aborted") {
              throw new LiveKeyCustodyError("operation_aborted");
            }
            if (existingIntent.status === "committed" && existingIntent.candidateKeyRef && existingIntent.candidateGeneration !== undefined) {
              return {
                keyRef: existingIntent.candidateKeyRef,
                surface: binding.surface,
                generation: existingIntent.candidateGeneration,
                predecessor: existingIntent.predecessorKeyRef ?? null,
                fenceToken: existingIntent.fenceToken,
                operationId: opId,
                idempotentReplay: true,
              };
            }
          }

          // Check persistent & active scope fences (F2).
          for (const rec of ctx.state.fences) {
            if (fenceMatchesScope(rec, binding)) {
              throw new LiveKeyCustodyError(rec.persistent ? "scope_revoked" : "custody_fenced");
            }
          }

          const loaded = backend.loadKeyState(id);
          if (loaded.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
          if (loaded.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
          if (loaded.kind === "state" && !bindingsEqual(loaded.state.binding, binding)) {
            wipe(loaded.keys);
            throw new LiveKeyCustodyError("custody_corrupt");
          }

          const state: KeyState = loaded.kind === "state"
            ? loaded.state
            : {
              v: 2,
              binding,
              epoch: randomBytes(8).toString("hex"),
              next: 1,
              lastFenceToken: 0,
              slots: [],
              revokedGenerations: [],
            };
          const held = loaded.kind === "state" ? loaded.keys : [];
          const minted = randomBytes(LIVE_KEY_BYTES);

          try {
            const current = activeCurrentSlot(state);
            const currentGen = current?.generation ?? null;
            const currentRef = currentGen !== null ? keyRefOf(id, state, currentGen) : null;

            if (opts?.expectedCurrentGeneration !== undefined && opts.expectedCurrentGeneration !== currentGen) {
              throw new LiveKeyCustodyError("stale_key_generation");
            }
            if (opts?.expectedCurrentKeyRef !== undefined && opts.expectedCurrentKeyRef !== currentRef) {
              throw new LiveKeyCustodyError("stale_key_generation");
            }
            // Pending-revocation keys STILL occupy slots and count against LIVE_KEY_MAX_ACTIVE (F2).
            if (state.slots.length >= LIVE_KEY_MAX_ACTIVE) {
              throw new LiveKeyCustodyError("key_capacity_reached");
            }
            if (state.next > MAX_GENERATION) {
              throw new LiveKeyCustodyError("key_generation_exhausted");
            }

            const candidateGeneration = state.next;
            const candidateKeyRef = keyRefOf(id, state, candidateGeneration);

            // F3: Write durable intent record BEFORE mutating key state!
            const intentRecord: CustodyIntentRecord = {
              opId,
              kind: "provision",
              status: "intent",
              fenceToken: ctx.fenceToken,
              bindingId: id,
              tenant: binding.tenant,
              clone: binding.clone,
              worktree: binding.worktree,
              surface: binding.surface,
              slot: binding.slot,
              ...(opts?.expectedCurrentGeneration !== undefined ? { expectedCurrentGeneration: opts.expectedCurrentGeneration } : {}),
              ...(opts?.expectedCurrentKeyRef !== undefined ? { expectedCurrentKeyRef: opts.expectedCurrentKeyRef } : {}),
              candidateGeneration,
              candidateKeyRef,
              predecessorKeyRef: currentRef,
              createdAtFence: ctx.fenceToken,
              updatedAtFence: ctx.fenceToken,
            };
            ctx.updateState({ ...ctx.state, intents: upsertIntent(ctx.state.intents, intentRecord) });

            const newSlot: KeySlotMeta = {
              generation: candidateGeneration,
              encryptionClaimed: false,
              encryptionSessionId: null,
              committed: false,
              pendingRevocation: false,
            };
            backend.publishKeyState(
              id,
              {
                ...state,
                next: state.next + 1,
                lastFenceToken: ctx.fenceToken,
                slots: [...state.slots, newSlot],
              },
              [...held, minted],
              ctx,
            );

            ctx.updateState({
              ...ctx.state,
              intents: upsertIntent(ctx.state.intents, {
                ...intentRecord,
                status: "committed",
                updatedAtFence: ctx.fenceToken,
              }),
            });

            return {
              keyRef: candidateKeyRef,
              surface: binding.surface,
              generation: candidateGeneration,
              predecessor: currentRef,
              fenceToken: ctx.fenceToken,
              operationId: opId,
              idempotentReplay: false,
            };
          } finally {
            wipe([...held, minted]);
          }
        },
      );
    },

    async claimEncryptionSession(
      candidate: LiveKeyBinding,
      keyRef: string,
      opts?: { readonly fenceToken?: number; readonly sessionId?: string },
    ): Promise<LiveKeyEncryptionSessionClaim> {
      const binding = normalizeBinding(candidate);
      const parsed = parseKeyRef(binding, keyRef);
      if (typeof parsed === "string") {
        throw new LiveKeyCustodyError(parsed === "invalid-key-ref" ? "invalid_key_ref" : "key_scope_mismatch");
      }
      const sessionId = opts?.sessionId ?? randomUUID();

      return backend.withLock(
        opts?.fenceToken !== undefined ? { expectedFenceToken: opts.fenceToken } : {},
        (ctx) => {
          for (const rec of ctx.state.fences) {
            const block = fenceBlocksLoan(rec, parsed.id, binding, keyRef);
            if (block !== null) throw new LiveKeyCustodyError(block === "scope-revoked" ? "scope_revoked" : "custody_fenced");
          }

          const loaded = backend.loadKeyState(parsed.id);
          if (loaded.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
          if (loaded.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
          if (loaded.kind === "absent") throw new LiveKeyCustodyError("unknown_key_ref");

          try {
            if (!bindingsEqual(loaded.state.binding, binding)) throw new LiveKeyCustodyError("key_scope_mismatch");
            if (loaded.state.epoch !== parsed.epoch) throw new LiveKeyCustodyError("unknown_key_ref");
            const idx = loaded.state.slots.findIndex((s) => s.generation === parsed.generation);
            if (idx < 0) throw new LiveKeyCustodyError("unknown_key_ref");
            const slot = loaded.state.slots[idx]!;
            if (slot.pendingRevocation) throw new LiveKeyCustodyError("custody_fenced");
            if (slot.committed) throw new LiveKeyCustodyError("key_commit_decrypt_only");
            // F5: Atomic single-use encryption session claim per key generation.
            if (slot.encryptionClaimed) throw new LiveKeyCustodyError("encryption_session_already_claimed");

            const nextSlots = [...loaded.state.slots];
            nextSlots[idx] = { ...slot, encryptionClaimed: true, encryptionSessionId: sessionId };
            backend.publishKeyState(
              parsed.id,
              { ...loaded.state, lastFenceToken: ctx.fenceToken, slots: nextSlots },
              loaded.keys,
              ctx,
            );
            return {
              sessionId,
              keyRef,
              surface: binding.surface,
              generation: parsed.generation,
              fenceToken: ctx.fenceToken,
              writerExclusive: true as const,
            };
          } finally {
            wipe(loaded.keys);
          }
        },
      );
    },

    async markKeyCommitted(
      candidate: LiveKeyBinding,
      keyRef: string,
      opts?: { readonly fenceToken?: number },
    ): Promise<{ readonly keyRef: string; readonly committed: true; readonly fenceToken: number }> {
      const binding = normalizeBinding(candidate);
      const parsed = parseKeyRef(binding, keyRef);
      if (typeof parsed === "string") {
        throw new LiveKeyCustodyError(parsed === "invalid-key-ref" ? "invalid_key_ref" : "key_scope_mismatch");
      }

      return backend.withLock(
        opts?.fenceToken !== undefined ? { expectedFenceToken: opts.fenceToken } : {},
        (ctx) => {
          const loaded = backend.loadKeyState(parsed.id);
          if (loaded.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
          if (loaded.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
          if (loaded.kind === "absent") throw new LiveKeyCustodyError("unknown_key_ref");
          try {
            if (!bindingsEqual(loaded.state.binding, binding)) throw new LiveKeyCustodyError("key_scope_mismatch");
            if (loaded.state.epoch !== parsed.epoch) throw new LiveKeyCustodyError("unknown_key_ref");
            const idx = loaded.state.slots.findIndex((s) => s.generation === parsed.generation);
            if (idx < 0) throw new LiveKeyCustodyError("unknown_key_ref");
            const slot = loaded.state.slots[idx]!;
            const nextSlots = [...loaded.state.slots];
            nextSlots[idx] = { ...slot, committed: true, encryptionClaimed: true };
            backend.publishKeyState(
              parsed.id,
              { ...loaded.state, lastFenceToken: ctx.fenceToken, slots: nextSlots },
              loaded.keys,
              ctx,
            );
            return { keyRef, committed: true as const, fenceToken: ctx.fenceToken };
          } finally {
            wipe(loaded.keys);
          }
        },
      );
    },

    async withKey<T>(
      candidate: LiveKeyBinding,
      keyRef: string,
      use: (key: Uint8Array) => T | Promise<T>,
      opts?: LiveKeyWithKeyOptions,
    ): Promise<LiveKeyUse<T>> {
      const binding = normalizeBinding(candidate);
      const parsed = parseKeyRef(binding, keyRef);
      if (typeof parsed === "string") return { state: "denied", reason: parsed };
      const purpose = opts?.purpose ?? "decrypt";

      // K1 A / F7: Verify database continuity & restore anchor BEFORE lending any key!
      if (!(await ensureContinuityBeforeRead())) {
        return { state: "denied", reason: "restore-invalidated" };
      }

      // Fast pre-check before creating loan lease.
      const preFence = backend.readFenceState();
      if (preFence.kind !== "ok") return { state: "denied", reason: "custody-unreadable" };
      for (const rec of preFence.state.fences) {
        const block = fenceBlocksLoan(rec, parsed.id, binding, keyRef);
        if (block !== null) return { state: "denied", reason: block };
      }

      // Two-phase Dekker protocol:
      // 1. Register cross-process loan lease durably (fsynced to root dir) + in-memory loan set FIRST.
      const registered = backend.registerLoan({
        bindingId: parsed.id,
        tenant: binding.tenant,
        clone: binding.clone,
        worktree: binding.worktree,
        surface: binding.surface,
        slot: binding.slot,
        keyRef,
      });
      let finishLoan!: () => void;
      const done = new Promise<void>((resolveDone) => { finishLoan = resolveDone; });
      const memLoan: ActiveInMemoryLoan = { loanId: registered.loanId, id: parsed.id, binding, keyRef, done };
      inMemLoans.add(memLoan);

      let lent: Buffer | null = null;
      try {
        // 2. AFTER loan is visible to all OS processes, RE-READ durable fence & key state!
        const postFence = backend.readFenceState();
        if (postFence.kind !== "ok") return { state: "denied", reason: "custody-unreadable" };
        for (const rec of postFence.state.fences) {
          const block = fenceBlocksLoan(rec, parsed.id, binding, keyRef);
          if (block !== null) return { state: "denied", reason: block };
        }

        const loaded = backend.loadKeyState(parsed.id);
        if (loaded.kind === "absent") return { state: "denied", reason: "key-missing" };
        if (loaded.kind === "insecure" || loaded.kind === "corrupt") return { state: "denied", reason: "custody-unreadable" };
        try {
          if (!bindingsEqual(loaded.state.binding, binding)) return { state: "denied", reason: "key-scope-mismatch" };
          if (loaded.state.epoch !== parsed.epoch) return { state: "denied", reason: "key-missing" };
          const idx = loaded.state.slots.findIndex((s) => s.generation === parsed.generation);
          if (idx < 0) {
            return {
              state: "denied",
              reason: hasPersistedRevocation(loaded.state, parsed.generation) ? "key-revoked" : "key-missing",
            };
          }
          const slot = loaded.state.slots[idx]!;
          if (slot.pendingRevocation) return { state: "denied", reason: "custody-fenced" };
          if (purpose === "encrypt") {
            if (slot.committed) return { state: "denied", reason: "key-commit-decrypt-only" };
            if (!slot.encryptionClaimed || opts?.sessionId === undefined || slot.encryptionSessionId !== opts.sessionId) {
              return { state: "denied", reason: "encryption-session-exhausted" };
            }
          }
          lent = Buffer.from(loaded.keys[idx]!);
        } finally {
          wipe(loaded.keys);
        }

        const prevStack = loanAsyncContext.getStore() ?? [];
        const nextStack: readonly ActiveLoanStackEntry[] = [
          ...prevStack,
          { rootKey: backend.rootKey, id: parsed.id, binding, keyRef },
        ];
        const value = await loanAsyncContext.run(nextStack, () => use(lent!));
        return { state: "used", value };
      } finally {
        if (lent !== null) lent.fill(0);
        inMemLoans.delete(memLoan);
        registered.release();
        finishLoan();
      }
    },

    async revoke(candidate: LiveKeyBinding, keyRef: string, opts?: LiveKeyRevokeOptions): Promise<LiveKeyRevocationReceipt> {
      const binding = normalizeBinding(candidate);
      const parsed = parseKeyRef(binding, keyRef);
      if (typeof parsed === "string") {
        throw new LiveKeyCustodyError(parsed === "invalid-key-ref" ? "invalid_key_ref" : "key_scope_mismatch");
      }
      validateRevokeOptions(binding, parsed.generation, opts);
      checkReentrantLoan((entry) => entry.id === parsed.id && entry.keyRef === keyRef);

      const opId = opts?.operationId ?? randomUUID();
      const fenceIdToken = randomUUID();
      const matchesLoan = (loan: LoanDescriptor): boolean => loan.bindingId === parsed.id && loan.keyRef === keyRef;
      const matchesInMem = (loan: ActiveInMemoryLoan): boolean => loan.id === parsed.id && loan.keyRef === keyRef;

      // Phase 1 (short lock): validate state & guards, persist key fence + purge-pending intent, mark slot pendingRevocation.
      const phase1 = await backend.withLock(
        opts?.fenceToken !== undefined ? { expectedFenceToken: opts.fenceToken } : {},
        (ctx) => {
          const loaded = backend.loadKeyState(parsed.id);
          if (loaded.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
          if (loaded.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");

          if (loaded.kind === "absent") {
            if (opts?.expectedCurrentGeneration !== undefined || opts?.expectedCurrentKeyRef !== undefined) {
              throw new LiveKeyCustodyError("stale_key_generation");
            }
            return { kind: "absent" as const, fenceToken: ctx.fenceToken };
          }

          try {
            if (!bindingsEqual(loaded.state.binding, binding)) throw new LiveKeyCustodyError("key_scope_mismatch");
            if (loaded.state.epoch !== parsed.epoch) {
              if (opts?.expectedCurrentGeneration !== undefined || opts?.expectedCurrentKeyRef !== undefined) {
                throw new LiveKeyCustodyError("stale_key_generation");
              }
              return { kind: "absent" as const, fenceToken: ctx.fenceToken };
            }
            if (parsed.generation >= loaded.state.next) throw new LiveKeyCustodyError("unknown_key_ref");

            const current = activeCurrentSlot(loaded.state);
            const currentGen = current?.generation ?? null;
            const currentRef = currentGen !== null ? keyRefOf(parsed.id, loaded.state, currentGen) : null;
            if (opts?.expectedCurrentGeneration !== undefined && opts.expectedCurrentGeneration !== currentGen) {
              throw new LiveKeyCustodyError("stale_key_generation");
            }
            if (opts?.expectedCurrentKeyRef !== undefined && opts.expectedCurrentKeyRef !== currentRef) {
              throw new LiveKeyCustodyError("stale_key_generation");
            }

            const idx = loaded.state.slots.findIndex((s) => s.generation === parsed.generation);
            if (idx < 0) {
              if (hasPersistedRevocation(loaded.state, parsed.generation)) {
                return { kind: "already-revoked" as const, fenceToken: ctx.fenceToken };
              }
              return { kind: "absent" as const, fenceToken: ctx.fenceToken };
            }

            const keyFence: DurableFenceRecord = {
              token: fenceIdToken,
              kind: "key",
              id: parsed.id,
              keyRef,
              createdAtFence: ctx.fenceToken,
            };
            const intent: CustodyIntentRecord = {
              opId,
              kind: "revoke-key",
              status: "purge-pending",
              fenceToken: ctx.fenceToken,
              bindingId: parsed.id,
              tenant: binding.tenant,
              clone: binding.clone,
              worktree: binding.worktree,
              surface: binding.surface,
              slot: binding.slot,
              targetKeyRef: keyRef,
              createdAtFence: ctx.fenceToken,
              updatedAtFence: ctx.fenceToken,
            };
            const dedupedFences = ctx.state.fences.filter((rec) => !(rec.kind === "key" && rec.id === parsed.id && rec.keyRef === keyRef));
            ctx.updateState({
              ...ctx.state,
              fences: [...dedupedFences, keyFence],
              intents: upsertIntent(ctx.state.intents, intent),
            });

            const nextSlots = [...loaded.state.slots];
            nextSlots[idx] = { ...nextSlots[idx]!, pendingRevocation: true };
            backend.publishKeyState(
              parsed.id,
              { ...loaded.state, lastFenceToken: ctx.fenceToken, slots: nextSlots },
              loaded.keys,
              ctx,
            );
            return { kind: "draining" as const, fenceToken: ctx.fenceToken };
          } finally {
            wipe(loaded.keys);
          }
        },
      );

      if (phase1.kind === "absent") {
        return {
          custodyMode,
          outcome: "unverified-absent",
          logicalRevocation: false,
          loansDrained: true,
          drainedLoans: 0,
          erasure: { guarantee: "none", managedKeyCopiesRemoved: false, physicalErasureProven: false },
          reason: "superseded",
          revoked: [],
          fenceToken: phase1.fenceToken,
        };
      }

      // Phase 2 (lock-free): drain every matching in-flight loan across ALL OS processes!
      const drained = await backend.drainAllLoans(matchesLoan, matchesInMem, drainTimeoutMs);
      if (drained.timedOut) {
        throw new LiveKeyCustodyError("revocation_drain_timeout");
      }

      if (phase1.kind === "already-revoked") {
        return {
          custodyMode,
          outcome: "already-revoked",
          logicalRevocation: true,
          loansDrained: true,
          drainedLoans: drained.drainedCount,
          erasure: { guarantee: "none", managedKeyCopiesRemoved: true, physicalErasureProven: false },
          reason: "superseded",
          revoked: [],
          fenceToken: phase1.fenceToken,
        };
      }

      // Phase 3 (short lock): re-verify zero live loans, remove key slot + bytes, record revocation evidence, commit intent.
      return backend.withLock({}, (ctx) => {
        const recheck = backend.listLiveCrossProcessLoans(matchesLoan);
        if (recheck.active.length > 0 || [...inMemLoans].some(matchesInMem)) {
          throw new LiveKeyCustodyError("revocation_drain_timeout");
        }

        const loaded = backend.loadKeyState(parsed.id);
        if (loaded.kind === "insecure") throw new LiveKeyCustodyError("insecure_root");
        if (loaded.kind === "corrupt") throw new LiveKeyCustodyError("custody_corrupt");
        if (loaded.kind === "absent") {
          return {
            custodyMode,
            outcome: "unverified-absent" as const,
            logicalRevocation: false,
            loansDrained: true,
            drainedLoans: drained.drainedCount,
            erasure: { guarantee: "none" as const, managedKeyCopiesRemoved: false, physicalErasureProven: false as const },
            reason: "superseded" as const,
            revoked: [],
            fenceToken: ctx.fenceToken,
          };
        }

        try {
          const idx = loaded.state.slots.findIndex((s) => s.generation === parsed.generation);
          let removedNow = false;
          let overwrittenNow = false;
          if (idx >= 0) {
            const nextSlots = loaded.state.slots.filter((_, at) => at !== idx);
            const nextKeys = loaded.keys.filter((_, at) => at !== idx);
            overwrittenNow = holdsKeyBytes(parsed.id, [parsed.generation]);
            backend.publishKeyState(
              parsed.id,
              {
                ...loaded.state,
                lastFenceToken: ctx.fenceToken,
                slots: nextSlots,
                revokedGenerations: retirementEvidence(
                  loaded.state, [parsed.generation], ctx.fenceToken, "superseded", overwrittenNow,
                ),
              },
              nextKeys,
              ctx,
            );
            removedNow = true;
          }

          const cleanedFences = ctx.state.fences.filter((rec) => !(rec.kind === "key" && rec.id === parsed.id && rec.keyRef === keyRef));
          const existingIntent = ctx.state.intents.find((item) => item.opId === opId);
          ctx.updateState({
            ...ctx.state,
            fences: cleanedFences,
            intents: existingIntent
              ? upsertIntent(ctx.state.intents, { ...existingIntent, status: "committed", fenceToken: ctx.fenceToken, updatedAtFence: ctx.fenceToken })
              : ctx.state.intents,
          });

          return {
            custodyMode,
            outcome: removedNow ? ("revoked" as const) : ("already-revoked" as const),
            logicalRevocation: true,
            loansDrained: true,
            drainedLoans: drained.drainedCount,
            erasure: {
              guarantee: erasureGuaranteeFor(overwrittenNow),
              managedKeyCopiesRemoved: true,
              physicalErasureProven: false as const,
            },
            reason: "superseded" as const,
            revoked: removedNow ? [keyRef] : [],
            fenceToken: ctx.fenceToken,
          };
        } finally {
          wipe(loaded.keys);
        }
      });
    },

    async revokeSurface(scope: LiveKeyScope, surface: LiveKeySurface, opts?: LiveKeyScopeMutationOptions): Promise<LiveKeyRevocationReceipt> {
      const { tenant, clone, worktree } = normalizeBinding({ ...scope, slot: "scope", surface });
      return revokeScopeInternal(
        "revoke-surface",
        (token, fenceToken) => ({ token, kind: "surface", tenant, clone, worktree, surface, persistent: true, createdAtFence: fenceToken }),
        (b) => b.tenant === tenant && b.clone === clone && b.worktree === worktree && b.surface === surface,
        (l) => l.tenant === tenant && l.clone === clone && l.worktree === worktree && l.surface === surface,
        (l) => l.binding.tenant === tenant && l.binding.clone === clone && l.binding.worktree === worktree && l.binding.surface === surface,
        (e) => e.binding.tenant === tenant && e.binding.clone === clone && e.binding.worktree === worktree && e.binding.surface === surface,
        "surface-revoked",
        opts,
      );
    },

    async revokeWorktree(scope: LiveKeyScope, opts?: LiveKeyScopeMutationOptions): Promise<LiveKeyRevocationReceipt> {
      const { tenant, clone, worktree } = normalizeBinding({ ...scope, slot: "scope", surface: "store" });
      return revokeScopeInternal(
        "revoke-worktree",
        (token, fenceToken) => ({ token, kind: "worktree", tenant, clone, worktree, persistent: true, createdAtFence: fenceToken }),
        (b) => b.tenant === tenant && b.clone === clone && b.worktree === worktree,
        (l) => l.tenant === tenant && l.clone === clone && l.worktree === worktree,
        (l) => l.binding.tenant === tenant && l.binding.clone === clone && l.binding.worktree === worktree,
        (e) => e.binding.tenant === tenant && e.binding.clone === clone && e.binding.worktree === worktree,
        "unregistered",
        opts,
      );
    },

    async revokeClone(scope: Pick<LiveKeyScope, "tenant" | "clone">, opts?: LiveKeyScopeMutationOptions): Promise<LiveKeyRevocationReceipt> {
      const { tenant, clone } = normalizeBinding({ ...scope, worktree: "scope", slot: "scope", surface: "store" });
      return revokeScopeInternal(
        "revoke-clone",
        (token, fenceToken) => ({ token, kind: "clone", tenant, clone, persistent: true, createdAtFence: fenceToken }),
        (b) => b.tenant === tenant && b.clone === clone,
        (l) => l.tenant === tenant && l.clone === clone,
        (l) => l.binding.tenant === tenant && l.binding.clone === clone,
        (e) => e.binding.tenant === tenant && e.binding.clone === clone,
        "clone-revoked",
        opts,
      );
    },

    async reauthorizeSurface(scope: LiveKeyScope, surface: LiveKeySurface, opts?: LiveKeyScopeMutationOptions): Promise<{ readonly fenceToken: number }> {
      const { tenant, clone, worktree } = normalizeBinding({ ...scope, slot: "scope", surface });
      return reauthorizeScopeInternal(
        (rec) => rec.kind === "surface" && rec.tenant === tenant && rec.clone === clone && rec.worktree === worktree && rec.surface === surface,
        (l) => l.tenant === tenant && l.clone === clone && l.worktree === worktree && l.surface === surface,
        (l) => l.binding.tenant === tenant && l.binding.clone === clone && l.binding.worktree === worktree && l.binding.surface === surface,
        opts,
      );
    },

    async reauthorizeWorktree(scope: LiveKeyScope, opts?: LiveKeyScopeMutationOptions): Promise<{ readonly fenceToken: number }> {
      const { tenant, clone, worktree } = normalizeBinding({ ...scope, slot: "scope", surface: "store" });
      return reauthorizeScopeInternal(
        (rec) => (rec.kind === "worktree" || rec.kind === "surface") && rec.tenant === tenant && rec.clone === clone && rec.worktree === worktree,
        (l) => l.tenant === tenant && l.clone === clone && l.worktree === worktree,
        (l) => l.binding.tenant === tenant && l.binding.clone === clone && l.binding.worktree === worktree,
        opts,
      );
    },

    async reauthorizeClone(scope: Pick<LiveKeyScope, "tenant" | "clone">, opts?: LiveKeyScopeMutationOptions): Promise<{ readonly fenceToken: number }> {
      const { tenant, clone } = normalizeBinding({ ...scope, worktree: "scope", slot: "scope", surface: "store" });
      return reauthorizeScopeInternal(
        (rec) => (rec.kind === "clone" || rec.kind === "worktree" || rec.kind === "surface") && rec.tenant === tenant && rec.clone === clone,
        (l) => l.tenant === tenant && l.clone === clone,
        (l) => l.binding.tenant === tenant && l.binding.clone === clone,
        opts,
      );
    },

    async abortOperation(
      operationId: string,
      opts?: { readonly fenceToken?: number },
    ): Promise<{ readonly opId: string; readonly aborted: true; readonly revoked: readonly string[]; readonly fenceToken: number }> {
      if (typeof operationId !== "string" || operationId.length === 0) {
        throw new LiveKeyCustodyError("invalid_binding");
      }
      // Step 1: check intent & fence candidate key if any.
      const prep = await backend.withLock(
        opts?.fenceToken !== undefined ? { expectedFenceToken: opts.fenceToken } : {},
        (ctx) => {
          const existing = ctx.state.intents.find((item) => item.opId === operationId);
          const candidateKeyRef = existing?.candidateKeyRef;
          const id = existing?.bindingId;
          const candidateGen = existing?.candidateGeneration;
          if (id && candidateKeyRef) {
            checkReentrantLoan((e) => e.id === id && e.keyRef === candidateKeyRef);
            const keyFence: DurableFenceRecord = {
              token: randomUUID(),
              kind: "key",
              id,
              keyRef: candidateKeyRef,
              createdAtFence: ctx.fenceToken,
            };
            const deduped = ctx.state.fences.filter((r) => !(r.kind === "key" && r.id === id && r.keyRef === candidateKeyRef));
            ctx.updateState({ ...ctx.state, fences: [...deduped, keyFence] });
          }
          return { existing, id, candidateKeyRef, candidateGen };
        },
      );

      if (prep.id && prep.candidateKeyRef) {
        const drained = await backend.drainAllLoans(
          (l) => l.bindingId === prep.id && l.keyRef === prep.candidateKeyRef,
          (l) => l.id === prep.id && l.keyRef === prep.candidateKeyRef,
          drainTimeoutMs,
        );
        if (drained.timedOut) throw new LiveKeyCustodyError("revocation_drain_timeout");
      }

      return backend.withLock({}, (ctx) => {
        const revoked: string[] = [];
        if (prep.id && prep.candidateKeyRef && prep.candidateGen !== undefined) {
          const loaded = backend.loadKeyState(prep.id);
          if (loaded.kind === "state") {
            try {
              const idx = loaded.state.slots.findIndex((s) => s.generation === prep.candidateGen);
              if (idx >= 0) {
                backend.publishKeyState(
                  prep.id,
                  {
                    ...loaded.state,
                    lastFenceToken: ctx.fenceToken,
                    slots: loaded.state.slots.filter((_, at) => at !== idx),
                    revokedGenerations: [
                      ...loaded.state.revokedGenerations,
                      { generation: prep.candidateGen, revokedAtFence: ctx.fenceToken, reason: "aborted" },
                    ],
                  },
                  loaded.keys.filter((_, at) => at !== idx),
                  ctx,
                );
                revoked.push(prep.candidateKeyRef);
              }
            } finally {
              wipe(loaded.keys);
            }
          }
        }

        const abortedIntent: CustodyIntentRecord = prep.existing
          ? { ...prep.existing, status: "aborted", fenceToken: ctx.fenceToken, updatedAtFence: ctx.fenceToken }
          : {
            opId: operationId,
            kind: "provision",
            status: "aborted",
            fenceToken: ctx.fenceToken,
            createdAtFence: ctx.fenceToken,
            updatedAtFence: ctx.fenceToken,
          };
        const cleanedFences = prep.id && prep.candidateKeyRef
          ? ctx.state.fences.filter((r) => !(r.kind === "key" && r.id === prep.id && r.keyRef === prep.candidateKeyRef))
          : ctx.state.fences;
        ctx.updateState({
          ...ctx.state,
          fences: cleanedFences,
          intents: upsertIntent(ctx.state.intents, abortedIntent),
        });
        return { opId: operationId, aborted: true as const, revoked, fenceToken: ctx.fenceToken };
      });
    },

    async recordDatabaseCheckpoint(
      witness: LiveDatabaseContinuityWitness,
      opts?: { readonly fenceToken?: number },
    ): Promise<{ readonly fenceToken: number; readonly highWaterCommitSequence: number }> {
      if (typeof witness !== "object" || witness === null || typeof witness.databaseId !== "string" || witness.databaseId.length === 0 || !isNonNegativeSafeInt(witness.commitSequence)) {
        throw new LiveKeyCustodyError("invalid_binding");
      }
      return backend.withLock(
        opts?.fenceToken !== undefined ? { expectedFenceToken: opts.fenceToken } : {},
        (ctx) => {
          const prev = ctx.state.continuity;
          if (prev !== null) {
            if (prev.databaseId !== witness.databaseId || witness.commitSequence < prev.highWaterCommitSequence) {
              throw new LiveKeyCustodyError("restore_rollback_detected");
            }
            if (prev.externalRestoreEpoch !== undefined && witness.externalRestoreEpoch !== prev.externalRestoreEpoch) {
              throw new LiveKeyCustodyError("restore_rollback_detected");
            }
          }
          let fileIdentity: { readonly dev: number; readonly ino: number } | null = null;
          if (witness.databaseFilePath !== undefined) {
            assertSafeAbsolutePath(witness.databaseFilePath, false);
            fileIdentity = readDbFileIdentity(witness.databaseFilePath);
            if (fileIdentity === null) throw new LiveKeyCustodyError("restore_rollback_detected");
            if (prev?.databaseFileDev !== undefined && prev?.databaseFileIno !== undefined) {
              if (fileIdentity.dev !== prev.databaseFileDev || fileIdentity.ino !== prev.databaseFileIno) {
                throw new LiveKeyCustodyError("restore_rollback_detected");
              }
            }
          }
          const nextContinuity: DatabaseContinuityRecord = {
            databaseId: witness.databaseId,
            highWaterCommitSequence: witness.commitSequence,
            ...(witness.databaseFilePath !== undefined ? { databaseFilePath: witness.databaseFilePath } : {}),
            ...(fileIdentity !== null ? { databaseFileDev: fileIdentity.dev, databaseFileIno: fileIdentity.ino } : {}),
            ...(witness.externalRestoreEpoch !== undefined ? { externalRestoreEpoch: witness.externalRestoreEpoch } : {}),
          };
          ctx.updateState({ ...ctx.state, continuity: nextContinuity });
          return { fenceToken: ctx.fenceToken, highWaterCommitSequence: nextContinuity.highWaterCommitSequence };
        },
      );
    },

    verifyDatabaseContinuity,

    async invalidateForRestore(opts?: { readonly fenceToken?: number }): Promise<LiveKeyRevocationReceipt> {
      checkReentrantLoan(() => true);
      const drained = await backend.drainAllLoans(() => true, () => true, drainTimeoutMs);
      if (drained.timedOut) throw new LiveKeyCustodyError("revocation_drain_timeout");

      const result = await backend.withLock(
        opts?.fenceToken !== undefined ? { expectedFenceToken: opts.fenceToken } : {},
        (ctx) => invalidateAllKeysLocked(ctx, "restore-invalidated", true),
      );
      const removedAny = result.revoked.length > 0;
      return {
        custodyMode,
        outcome: removedAny ? "revoked" : "unverified-absent",
        logicalRevocation: removedAny,
        loansDrained: true,
        drainedLoans: drained.drainedCount,
        erasure: {
          guarantee: erasureGuaranteeFor(result.overwritten),
          managedKeyCopiesRemoved: removedAny,
          physicalErasureProven: false,
        },
        reason: "restore-invalidated",
        revoked: result.revoked,
        fenceToken: result.fenceToken,
      };
    },

    reconciliationReport: () => Object.freeze([...reconciliationEntries]),
    assertSeparate,
    close: () => {
      backend.close();
      rootExclusion?.release();
      rootExclusion = null;
    },
    custodyManifest: () => ({
      custodyMode,
      keyLifetime: custodyMode === "ram" ? ("process-memory" as const) : ("host-filesystem" as const),
      keyDirectory: backend.rootPath,
      keyFileSuffix: KEY_FILE_SUFFIX,
      databaseBackup: "excluded" as const,
    }),
  });
}

function sameScopeFence(a: DurableFenceRecord, b: DurableFenceRecord): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "clone" && b.kind === "clone") return a.tenant === b.tenant && a.clone === b.clone;
  if (a.kind === "worktree" && b.kind === "worktree") {
    return a.tenant === b.tenant && a.clone === b.clone && a.worktree === b.worktree;
  }
  if (a.kind === "surface" && b.kind === "surface") {
    return a.tenant === b.tenant && a.clone === b.clone && a.worktree === b.worktree && a.surface === b.surface;
  }
  return false;
}

/** Synchronous open-time reconciliation for filesystem custody:
 * 1. Verifies external non-rollbackable anchor & host boot_id -> invalidates all keys on mismatch.
 * 2. Reconciles interrupted `provision` ("intent") and `purge-pending` intents. */
function reconcileFilesystemAtOpen(
  backend: StorageBackend,
  pinnedRoot: PinnedCustodyRoot,
  coordinator: FileFenceCoordinator,
  externalAnchorPath: string | null,
  uid: number,
  bootId: string,
  report: LiveReconciliationEntry[],
): void {
  const read = coordinator.readState();
  if (read.kind !== "ok") return;
  let state = read.state;
  let changed = false;

  // 1. External non-rollbackable anchor check (K1 A / F7): catches simultaneous DB + custody rollback!
  if (externalAnchorPath !== null && state.anchorToken !== null) {
    const anchor = readExternalAnchor(externalAnchorPath, uid);
    if (anchor === null || anchor.token !== state.anchorToken || anchor.seq !== state.anchorSeq || state.bootId !== bootId) {
      const nextFence = state.fenceToken + 1;
      for (const id of backend.listBindingIds()) {
        const loaded = backend.loadKeyState(id);
        if (loaded.kind !== "state") continue;
        try {
          if (loaded.state.slots.length === 0) continue;
          const nextState: KeyState = {
            ...loaded.state,
            lastFenceToken: nextFence,
            slots: [],
            revokedGenerations: [
              ...loaded.state.revokedGenerations,
              ...loaded.state.slots.map((s) => ({
                generation: s.generation,
                revokedAtFence: nextFence,
                reason: "restore-invalidated" as const,
              })),
            ],
          };
          const bytes = encodeKeyState(nextState, []);
          try { pinnedRoot.atomicWriteFile(`${id}${KEY_FILE_SUFFIX}`, bytes, { keepRetiring: true }); } finally { bytes.fill(0); }
        } finally {
          wipe(loaded.keys);
        }
      }
      const freshToken = anchor ? anchor.token : randomBytes(16).toString("hex");
      const freshSeq = anchor ? anchor.seq : Math.max(state.anchorSeq, 0) + 1;
      if (!anchor) writeExternalAnchor(externalAnchorPath, uid, { v: 1, token: freshToken, seq: freshSeq, bootId });
      state = {
        ...state,
        fenceToken: nextFence,
        custodyIncarnation: randomBytes(16).toString("hex"),
        bootId,
        anchorToken: freshToken,
        anchorSeq: freshSeq,
        continuity: null,
      };
      changed = true;
      report.push({ opId: "restore-anchor-check", kind: "restore-invalidate", action: "invalidated-on-restore-anchor" });
    }
  }

  // 2. Reconcile interrupted intents (F3).
  let nextIntents = [...state.intents];
  let nextFences = [...state.fences];
  let nextFenceToken = state.fenceToken;

  for (let i = 0; i < nextIntents.length; i += 1) {
    const intent = nextIntents[i]!;
    if (intent.kind === "provision" && intent.status === "intent" && intent.bindingId && intent.candidateGeneration !== undefined) {
      const loaded = backend.loadKeyState(intent.bindingId);
      let applied = false;
      if (loaded.kind === "state") {
        applied = loaded.state.slots.some((s) => s.generation === intent.candidateGeneration);
        wipe(loaded.keys);
      }
      nextFenceToken += 1;
      if (applied) {
        nextIntents[i] = { ...intent, status: "committed", fenceToken: nextFenceToken, updatedAtFence: nextFenceToken };
        report.push({ opId: intent.opId, kind: "provision", action: "reconciled-applied-provision" });
      } else {
        nextIntents[i] = { ...intent, status: "aborted", fenceToken: nextFenceToken, updatedAtFence: nextFenceToken };
        report.push({ opId: intent.opId, kind: "provision", action: "rolled-back-unapplied-provision" });
      }
      changed = true;
    } else if (intent.status === "purge-pending") {
      const matchesLoan = (loan: LoanDescriptor): boolean => {
        if (intent.kind === "revoke-key") return loan.bindingId === intent.bindingId && loan.keyRef === intent.targetKeyRef;
        if (intent.kind === "revoke-surface") {
          return loan.tenant === intent.tenant && loan.clone === intent.clone && loan.worktree === intent.worktree && loan.surface === intent.surface;
        }
        if (intent.kind === "revoke-worktree") {
          return loan.tenant === intent.tenant && loan.clone === intent.clone && loan.worktree === intent.worktree;
        }
        if (intent.kind === "revoke-clone") {
          return loan.tenant === intent.tenant && loan.clone === intent.clone;
        }
        return true;
      };
      const liveLoans = coordinator.listAndReapLoans(matchesLoan);
      if (liveLoans.active.length > 0) {
        report.push({ opId: intent.opId, kind: intent.kind, action: "held-fenced-purge-pending" });
        continue;
      }

      nextFenceToken += 1;
      if (intent.kind === "revoke-key" && intent.bindingId && intent.targetKeyRef) {
        const loaded = backend.loadKeyState(intent.bindingId);
        if (loaded.kind === "state") {
          try {
            const matchRef = KEY_REF_RE.exec(intent.targetKeyRef);
            const targetGen = matchRef ? Number(matchRef[3]) : -1;
            const idx = loaded.state.slots.findIndex((s) => s.generation === targetGen);
            if (idx >= 0) {
              const updatedKeyState: KeyState = {
                ...loaded.state,
                lastFenceToken: nextFenceToken,
                slots: loaded.state.slots.filter((_, at) => at !== idx),
                revokedGenerations: [
                  ...loaded.state.revokedGenerations,
                  { generation: targetGen, revokedAtFence: nextFenceToken, reason: "superseded" },
                ],
              };
              const bytes = encodeKeyState(updatedKeyState, loaded.keys.filter((_, at) => at !== idx));
              try { pinnedRoot.atomicWriteFile(`${intent.bindingId}${KEY_FILE_SUFFIX}`, bytes, { keepRetiring: true }); } finally { bytes.fill(0); }
            }
          } finally {
            wipe(loaded.keys);
          }
        }
        nextFences = nextFences.filter((r) => !(r.kind === "key" && r.id === intent.bindingId && r.keyRef === intent.targetKeyRef));
      } else {
        for (const id of backend.listBindingIds()) {
          const loaded = backend.loadKeyState(id);
          if (loaded.kind !== "state") continue;
          try {
            const b = loaded.state.binding;
            const hit =
              (intent.kind === "revoke-surface" && b.tenant === intent.tenant && b.clone === intent.clone && b.worktree === intent.worktree && b.surface === intent.surface) ||
              (intent.kind === "revoke-worktree" && b.tenant === intent.tenant && b.clone === intent.clone && b.worktree === intent.worktree) ||
              (intent.kind === "revoke-clone" && b.tenant === intent.tenant && b.clone === intent.clone) ||
              intent.kind === "restore-invalidate";
            if (!hit || loaded.state.slots.length === 0) continue;
            const reason: LiveKeyRevocationReason =
              intent.kind === "revoke-surface" ? "surface-revoked"
                : intent.kind === "revoke-worktree" ? "unregistered"
                  : intent.kind === "revoke-clone" ? "clone-revoked"
                    : "restore-invalidated";
            const updatedKeyState: KeyState = {
              ...loaded.state,
              lastFenceToken: nextFenceToken,
              slots: [],
              revokedGenerations: [
                ...loaded.state.revokedGenerations,
                ...loaded.state.slots.map((s) => ({ generation: s.generation, revokedAtFence: nextFenceToken, reason })),
              ],
            };
            const bytes = encodeKeyState(updatedKeyState, []);
            try { pinnedRoot.atomicWriteFile(`${id}${KEY_FILE_SUFFIX}`, bytes, { keepRetiring: true }); } finally { bytes.fill(0); }
          } finally {
            wipe(loaded.keys);
          }
        }
      }
      nextIntents[i] = { ...intent, status: "committed", fenceToken: nextFenceToken, updatedAtFence: nextFenceToken };
      report.push({ opId: intent.opId, kind: intent.kind, action: "completed-purge-pending" });
      changed = true;
    }
  }

  if (changed) {
    const finalState: DurableFenceState = {
      ...state,
      fenceToken: nextFenceToken,
      fences: nextFences,
      intents: nextIntents,
    };
    pinnedRoot.atomicWriteFile(FENCE_NAME, Buffer.from(`${JSON.stringify(finalState)}\n`, "utf8"));
  }
}
