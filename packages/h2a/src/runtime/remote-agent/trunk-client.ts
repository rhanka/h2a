/**
 * LH-07 outbound trunk client.
 *
 * Owns the single outbound link for one enrolled node record:
 * - Re-reads enable flag, H2A_REMOTE_OFF and local kill file before first open
 *   and before every reconnect attempt.
 * - Loads the LH-01 node key (never generates) and signs the WET-2 clause 17
 *   challenge with Ed25519 over the contract provider's canonical bytes.
 * - Validates framing, sequences (`s`), channels (`0`, `1`, `>= 2`), phases
 *   and directions strictly before dispatching any record.
 * - Delegates catalogue framing to the injected contract provider and manages
 *   per-channel monotonic credit (`TrunkCreditManager`) and instance lifecycle
 *   (`TrunkInstanceManager`).
 * - Persists non-sensitive link state and last refusal in
 *   `<root>/remote-control/link-status.json` under `<root>/remote-control/.lock`.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { LockTimeoutError, withLockSync } from "../local-files/locks.js";
import { planCatalogueUpdate, type CatalogueProjection } from "./catalogue-plan.js";
import { currentClientMeta } from "./client-meta.js";
import { isRemoteControlEnabled, isRemoteControlKilledByEnv } from "./flag.js";
import { loadNodeKey, type NodeKeyOptions } from "./node-key.js";
import { readRemoteControlKillFlag, setRemoteControlKillFlag } from "./service.js";
import {
  MAX_CREDIT_WINDOW_BYTES,
  MAX_CREDIT_WINDOW_RECORDS,
  TrunkCreditManager,
  type CreditAvailability
} from "./trunk-credit.js";
import {
  remoteControlLockPath,
  TrunkInstanceManager,
  type InstanceActResult
} from "./trunk-instance.js";
import {
  AUTHORITY_SYNC_DEADLINE_MS,
  AuthoritySyncStager,
  type AuthorityGrantEntry,
  type TrunkAuthorityState
} from "./trunk-authority.js";
import {
  CATALOGUE_SNAPSHOT_MAX_BYTES,
  CATALOGUE_SNAPSHOT_MAX_PARTS,
  isTrunkRecord,
  signTrunkBytes,
  TRUNK_PROTOCOL_VERSION,
  type CatalogueDelta,
  type CatalogueSessionRow,
  type CatalogueSnapshotEnd,
  type CatalogueSnapshotPart,
  type CreditRecord,
  type EnrolLifecycleRecord,
  type InstanceBoundRecord,
  type InstanceRevokedRecord,
  type PropGrantRecord,
  type StateActiveRecord,
  type StateBeginRecord,
  type StateEndRecord,
  type StatePartRecord,
  type TermOpen,
  type TermOpened,
  type TrunkAuthPayload,
  type TrunkClientMeta,
  type TrunkErrorRecord,
  type TrunkHelloRecord,
  type TrunkReadyRecord,
  type TrunkRecord,
  type TrunkRevokedReason,
  type TrunkTerminalRecord
} from "./types.js";

const PING_INTERVAL_MS = 15_000;
const PONG_TIMEOUT_MS = 45_000;
const IDLE_LIVENESS_INTERVAL_MS = 5_000;
const KILL_WATCHDOG_INTERVAL_MS = 500;
const BACKOFF_BASE_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;
const BACKOFF_MIN_MS = 1_000;

/** WET-2.2 section 5.3: another process holds, or may hold, this record's key. */
export type TrunkLinkAlert = "key-compromise";
/** What the operator has to do about the alert; the status command words it. */
export type TrunkLinkGuidance = "revoke-every-site-on-this-key-then-rotate-key";

const KEY_COMPROMISE_ALERT: TrunkLinkAlert = "key-compromise";
const SUPERSEDED_GUIDANCE: TrunkLinkGuidance = "revoke-every-site-on-this-key-then-rotate-key";

/**
 * What this record does when the site says `superseded` on its current
 * socket: stop, and raise the key-compromise alert. The signed text names no
 * other behaviour; the choice is held here, in one place.
 */
const SUPERSEDED_POLICY = "stop" as const;
const BACKOFF_MAX_MS = 30_000;

const DEFINITIVE_AUTH_ERRORS = new Set([
  "unknown-enrolment",
  "enrolment-revoked",
  "not-provisioned",
  "enrolment-refresh-expired",
  "enrolment-hard-expired",
  "missing-usage",
  "auth-bad-signature",
  "identity-mismatch",
  "tenant-mismatch",
  "mesh-mismatch",
  "endpoint-mismatch",
  "challenge-expired",
  "challenge-replayed",
  "challenge-mismatch",
  "unknown-challenge",
  "nonce-too-short",
  "fakes-sealed",
  "remote-control-disabled"
]);

export interface TrunkEnrolment {
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly nodeId: string;
}

export interface TrunkClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface TrunkConnectionHandlers {
  readonly onMessage: (frame: Uint8Array | string) => void;
  readonly onClose: (reason?: string) => void;
  readonly onError: (error: Error) => void;
}

export interface TrunkConnection {
  send(frame: Uint8Array): void;
  /** Orderly close: frames already handed to `send` may still be flushed. */
  close(reason?: string): void;
  /**
   * Abortive close, without draining: no pending frame leaves the socket and
   * none leaves it afterwards. The client calls it on every path that may
   * redial (WET-2.2 section 5.3: abortive close before redial), so a socket
   * it gave up can never answer the site's displacement probe.
   */
  abort(): void;
}

export interface TrunkConnector {
  open(endpoint: string, handlers: TrunkConnectionHandlers): TrunkConnection;
}

export type CatalogueEmitEvent = CatalogueProjection;

export interface TrunkCatalogueSource {
  startWatch(emit: (event: CatalogueEmitEvent) => void): void;
  stopWatch(): void;
  applyRevokedInstances(ids: readonly string[]): void;
  setInstanceStatus(instanceId: string, status: "live" | "revoked"): void;
}

export interface TrunkChannelContext {
  readonly linkGeneration: number;
  readonly ch: number;
  availableOutput(): CreditAvailability;
  trySendOutput(record: Record<string, unknown>, rawBytes: number): "sent" | "no-credit" | "closed";
  sendControl(record: Record<string, unknown>): boolean;
  close(): void;
}

export type TrunkLinkTerminationCause =
  | "superseded"
  | "revoked"
  | "killed"
  | "stopped"
  | "disabled"
  | "auth-refused"
  | "refresh-expired"
  | "hard-expired";

export interface TrunkTerminalConsumer {
  onOpen(
    open: TermOpen,
    ctx: TrunkChannelContext
  ): { readonly ok: true; readonly opened?: Omit<TermOpened, "v" | "t" | "ch" | "s"> } | { readonly ok: false; readonly code: string; readonly retryable?: boolean } | void;
  onCredit?(ch: number, available: CreditAvailability): void;
  onRecord?(ch: number, record: TrunkTerminalRecord): void;
  onClose?(ch: number, reason: "peer-close" | "link"): void;
  onLinkLost?(info: { readonly linkGeneration: number; readonly reason: string; readonly at: number }): void;
  onLinkTerminated?(info: { readonly cause: TrunkLinkTerminationCause; readonly at: number }): void;
  onLinkReady?(info: { readonly linkGeneration: number; readonly at: number }): void;
}

export interface TrunkInstanceBindPayload {
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly nodeId: string;
  readonly instanceId: string;
  readonly instancePublicKey: string;
  readonly bindNonce: string;
}

export interface PreparedCatalogueRecord {
  readonly record: CatalogueSnapshotPart | CatalogueSnapshotEnd | CatalogueDelta;
  readonly encodedBytes: number;
  readonly nextCursor: unknown;
}

export interface TrunkContractProvider {
  readonly wet2TextHash?: string;
  readonly maxCatalogueRecordBytes: number;
  readonly maxSignallingRecordBytes?: number;
  readonly maxTermOutRawBytes?: number;
  readonly maxRecordBytes?: number;
  encodeFrame(record: TrunkRecord | Record<string, unknown>): Uint8Array;
  decodeFrame(frame: Uint8Array | string): { readonly ok: true; readonly record: TrunkRecord; readonly encodedBodyBytes: number } | { readonly ok: false; readonly code: string };
  canonicalAuthBytes(payload: TrunkAuthPayload): Uint8Array;
  canonicalInstanceBindBytes(payload: TrunkInstanceBindPayload): Uint8Array;
  canonicalStateRecordBytes(record: unknown): Uint8Array;
  measureJcsBytes(value: unknown): number;
  planCatalogueSnapshot(request: {
    readonly nodeId: string;
    readonly snapId: string;
    readonly rows: readonly CatalogueSessionRow[];
    readonly truncatedRows: number;
  }): { readonly partCount: number; readonly totalEncodedBytes: number };
  prepareNextCatalogueRecord(
    request:
      | {
          readonly mode: "snapshot";
          readonly nodeId: string;
          readonly snapId: string;
          readonly rows: readonly CatalogueSessionRow[];
          readonly truncatedRows: number;
          readonly cursor: unknown;
          readonly nextCatSeq: number;
          readonly nextSeq: number;
        }
      | {
          readonly mode: "delta";
          readonly nodeId: string;
          readonly removes: readonly string[];
          readonly upserts: readonly CatalogueSessionRow[];
          readonly cursor: unknown;
          readonly nextCatSeq: number;
          readonly nextSeq: number;
        }
  ): PreparedCatalogueRecord | null;
}

export interface TrunkAuditEvent {
  readonly kind: string;
  readonly at: number;
  readonly meshId: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly instanceId?: string;
  readonly instanceHandle?: string;
  readonly fingerprint?: string;
  readonly reason?: string;
  readonly linkGeneration?: number;
  /** Key-compromise alert raised by this event, with its guidance when there is one. */
  readonly alert?: TrunkLinkAlert;
  readonly guidance?: TrunkLinkGuidance;
  /** Carried by `enrolment-expiry-warning`. */
  readonly hardExpiresAt?: string;
  readonly daysRemaining?: number;
}

export interface TrunkLinkRefusal {
  readonly code: string;
  readonly instanceId?: string;
  readonly instanceHandle?: string;
  readonly at: number;
}

export interface TrunkLinkStatus {
  readonly state: string;
  readonly linkGeneration?: number;
  readonly reason?: string;
  readonly requiresEnrolment?: boolean;
  readonly updatedAt: number;
  readonly lastRefusal?: TrunkLinkRefusal;
  /** `ready.serverTime` minus the local clock at the last handshake (WET-2.2 clause 17). */
  readonly clockDriftMs?: number;
  // Lifecycle scalars of the last `ready` (WET-2.2 clauses 25 and 26).
  readonly linkAuthExpiresAt?: string;
  readonly refreshExpiresAt?: string;
  readonly hardExpiresAt?: string;
  readonly expiryWarningDays?: number;
  readonly stepUpRequired?: boolean;
  /**
   * Raised on `superseded` and on a revocation for proven custody (WET-2.2
   * section 5.3). Nothing in the trunk client clears it.
   */
  readonly alert?: TrunkLinkAlert;
  readonly guidance?: TrunkLinkGuidance;
  /** Reason of the `revoked` end of link; kept only while the state is `revoked`. */
  readonly revokeReason?: TrunkRevokedReason;
}

export interface TrunkClientOptions {
  readonly root: string;
  readonly env: Readonly<Record<string, string | undefined>> | (() => Readonly<Record<string, string | undefined>>);
  readonly enrolment: TrunkEnrolment;
  readonly nodeKeyOptions?: NodeKeyOptions;
  readonly connector: TrunkConnector;
  readonly contract?: TrunkContractProvider;
  readonly clock: TrunkClock;
  readonly random?: () => number;
  readonly catalogue: TrunkCatalogueSource;
  readonly terminalConsumer?: TrunkTerminalConsumer;
  /** The site revoked this record; `reason` is the one it gave. */
  readonly onEnrolmentRevoked?: (enrolment: TrunkEnrolment, reason: TrunkRevokedReason) => void;
  /**
   * The revocation proves that two live processes hold this record's key
   * (`proven-custody`). Called once, before `onEnrolmentRevoked`.
   */
  readonly onKeyCompromised?: (enrolment: TrunkEnrolment) => void;
  readonly onAudit?: (event: TrunkAuditEvent) => void;
  readonly onLinkEvent?: (event: {
    readonly kind: string;
    readonly at: number;
    readonly linkGeneration?: number;
    readonly reason?: string;
    readonly outageMs?: number;
  }) => void;
  readonly protocolVersions?: readonly number[];
  /**
   * Signed client tuple (WET-2.2 clause 17). Defaults to `currentClientMeta()`,
   * the single source shared with the enrolment ceremony and the refresh.
   */
  readonly clientMeta?: TrunkClientMeta;
}

export function linkStatusFilePath(root: string): string {
  return join(root, "remote-control", "link-status.json");
}

function isIsoInstant(v: unknown): v is string {
  return (
    typeof v === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) &&
    Number.isFinite(Date.parse(v))
  );
}

/**
 * Provisional: the signed text names no refusal for a handshake on an already
 * revoked record and gives it no reason. The reason is read when present.
 */
function revokedReasonOf(record: TrunkErrorRecord): TrunkRevokedReason {
  const reason = (record as { readonly reason?: unknown }).reason;
  return reason === "proven-custody" ? "proven-custody" : "revoked";
}

function sanitizeStatus(raw: unknown): TrunkLinkStatus | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r["state"] !== "string" || typeof r["updatedAt"] !== "number" || !Number.isFinite(r["updatedAt"])) {
    return undefined;
  }
  const out: {
    state: string;
    linkGeneration?: number;
    reason?: string;
    requiresEnrolment?: boolean;
    updatedAt: number;
    lastRefusal?: TrunkLinkRefusal;
    clockDriftMs?: number;
    linkAuthExpiresAt?: string;
    refreshExpiresAt?: string;
    hardExpiresAt?: string;
    expiryWarningDays?: number;
    stepUpRequired?: boolean;
    alert?: TrunkLinkAlert;
    guidance?: TrunkLinkGuidance;
    revokeReason?: TrunkRevokedReason;
  } = {
    state: r["state"],
    updatedAt: r["updatedAt"]
  };
  if (r["alert"] === KEY_COMPROMISE_ALERT) {
    out.alert = KEY_COMPROMISE_ALERT;
  }
  if (r["guidance"] === SUPERSEDED_GUIDANCE) {
    out.guidance = SUPERSEDED_GUIDANCE;
  }
  // The reason of a revocation does not outlive the `revoked` state.
  if (out.state === "revoked" && (r["revokeReason"] === "proven-custody" || r["revokeReason"] === "revoked")) {
    out.revokeReason = r["revokeReason"];
  }
  if (typeof r["clockDriftMs"] === "number" && Number.isFinite(r["clockDriftMs"])) {
    out.clockDriftMs = r["clockDriftMs"];
  }
  if (isIsoInstant(r["linkAuthExpiresAt"])) {
    out.linkAuthExpiresAt = r["linkAuthExpiresAt"];
  }
  if (isIsoInstant(r["refreshExpiresAt"])) {
    out.refreshExpiresAt = r["refreshExpiresAt"];
  }
  if (isIsoInstant(r["hardExpiresAt"])) {
    out.hardExpiresAt = r["hardExpiresAt"];
  }
  if (typeof r["expiryWarningDays"] === "number" && Number.isSafeInteger(r["expiryWarningDays"]) && r["expiryWarningDays"] >= 0) {
    out.expiryWarningDays = r["expiryWarningDays"];
  }
  if (typeof r["stepUpRequired"] === "boolean") {
    out.stepUpRequired = r["stepUpRequired"];
  }
  if (typeof r["linkGeneration"] === "number" && Number.isSafeInteger(r["linkGeneration"])) {
    out.linkGeneration = r["linkGeneration"];
  }
  if (typeof r["reason"] === "string") {
    out.reason = r["reason"];
  }
  if (typeof r["requiresEnrolment"] === "boolean") {
    out.requiresEnrolment = r["requiresEnrolment"];
  }
  if (r["lastRefusal"] && typeof r["lastRefusal"] === "object" && !Array.isArray(r["lastRefusal"])) {
    const lr = r["lastRefusal"] as Record<string, unknown>;
    if (typeof lr["code"] === "string" && typeof lr["at"] === "number" && Number.isFinite(lr["at"])) {
      out.lastRefusal = {
        code: lr["code"],
        ...(typeof lr["instanceId"] === "string" ? { instanceId: lr["instanceId"] } : {}),
        ...(typeof lr["instanceHandle"] === "string" ? { instanceHandle: lr["instanceHandle"] } : {}),
        at: lr["at"]
      };
    }
  }
  return out;
}

function readLinkStatusUnlocked(root: string): TrunkLinkStatus | undefined {
  const file = linkStatusFilePath(root);
  if (!existsSync(file)) return undefined;
  try {
    return sanitizeStatus(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

export function readLinkStatusFile(root: string, options?: { readonly timeoutMs?: number }): TrunkLinkStatus | undefined {
  const dir = join(root, "remote-control");
  if (!existsSync(dir)) return undefined;
  try {
    return withLockSync(
      remoteControlLockPath(root),
      () => readLinkStatusUnlocked(root),
      { timeoutMs: options?.timeoutMs ?? 250 }
    );
  } catch {
    return readLinkStatusUnlocked(root);
  }
}

export function writeLinkStatusFile(
  root: string,
  patch: Partial<TrunkLinkStatus>,
  options?: { readonly timeoutMs?: number }
): { readonly ok: boolean; readonly busy?: boolean; readonly status?: TrunkLinkStatus } {
  const dir = join(root, "remote-control");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // ignore
  }
  try {
    const status = withLockSync(
      remoteControlLockPath(root),
      () => {
        const existing = readLinkStatusUnlocked(root);
        const merged = sanitizeStatus({
          ...(existing ?? {}),
          ...patch,
          state: patch.state ?? existing?.state ?? "idle",
          updatedAt: patch.updatedAt ?? existing?.updatedAt ?? Date.now()
        })!;
        const file = linkStatusFilePath(root);
        const tmp = join(dir, `.link-status.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
        writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
        try {
          chmodSync(tmp, 0o600);
        } catch {
          // ignore
        }
        renameSync(tmp, file);
        return merged;
      },
      { timeoutMs: options?.timeoutMs ?? 250 }
    );
    return { ok: true, status };
  } catch (err) {
    if (err instanceof LockTimeoutError) {
      return { ok: false, busy: true };
    }
    return { ok: false };
  }
}

type InFlightCatalogueSeries =
  | {
      readonly mode: "snapshot";
      readonly snapId: string;
      readonly projection: CatalogueProjection;
      cursor: unknown;
    }
  | {
      readonly mode: "delta";
      readonly projection: CatalogueProjection;
      readonly removes: readonly string[];
      readonly upserts: readonly CatalogueSessionRow[];
      cursor: unknown;
    };

interface PendingAuthoritySnapshot {
  readonly syncGeneration: number;
  readonly stateRevision: number;
  readonly imageSha256: string;
  readonly grants: readonly AuthorityGrantEntry[];
}

interface SyncConnectionState {
  generation: number;
  state: "idle" | "staging" | "discarded" | "applied" | "active";
  initialCompleted: boolean;
  stager: AuthoritySyncStager | null;
  pending: PendingAuthoritySnapshot | null;
}

/** What the site last said on this link about the record's lifecycle: `ready`, then `enrol.lifecycle`. */
interface LinkLifecycle {
  readonly clockDriftMs: number;
  readonly linkAuthExpiresAt: string;
  readonly refreshExpiresAt: string;
  readonly hardExpiresAt: string;
  readonly expiryWarningDays?: number;
  readonly stepUpRequired: boolean;
}

interface ActiveConnectionState {
  readonly id: number;
  handle: TrunkConnection | null;
  earlyOutboundQueue: Uint8Array[];
  closed: boolean;
  phase: "awaiting-hello" | "awaiting-ready" | "syncing" | "ready";
  expectedInboundSeq: number;
  outboundSeq: number;
  linkGeneration?: number;
  loadedPrivateKeyPem: string;
  credit: TrunkCreditManager;
  activeChannels: Set<number>;
  watching: boolean;
  lastPongAt: number;
  pingTimer: unknown;
  pongTimer: unknown;
  livenessTimer: unknown;
  killWatchdogTimer: unknown;
  syncDeadlineTimer: unknown;
  sync: SyncConnectionState | null;
  lifecycle: LinkLifecycle | null;
  // Catalogue streaming state for this connection generation
  catSeq: number;
  delivered: CatalogueProjection | null;
  latest: CatalogueProjection | null;
  refused: CatalogueProjection | null;
  inFlight: InFlightCatalogueSeries | null;
}

export class TrunkClient {
  readonly #opts: TrunkClientOptions;
  readonly #protocolVersions: readonly number[];
  readonly #clientMeta: TrunkClientMeta;
  readonly #random: () => number;
  #state = "idle";
  #linkGeneration: number | undefined;
  #connSeq = 0;
  #activeConn: ActiveConnectionState | null = null;
  #openingAttempt = false;
  #terminalStopped = false;
  #backoffAttempt = 0;
  #reconnectTimer: unknown = null;
  #lastLostAt: number | null = null;
  #statusRetryTimer: unknown = null;
  #pendingStatusPatch: Partial<TrunkLinkStatus> | null = null;
  #instanceManager: TrunkInstanceManager | null = null;
  #activeAuthority: TrunkAuthorityState | null = null;

  constructor(options: TrunkClientOptions) {
    this.#opts = options;
    this.#protocolVersions = options.protocolVersions && options.protocolVersions.length > 0
      ? [...options.protocolVersions]
      : [TRUNK_PROTOCOL_VERSION];
    const clientMeta = options.clientMeta ?? currentClientMeta();
    this.#clientMeta = {
      clientVersion: clientMeta.clientVersion,
      platform: clientMeta.platform,
      arch: clientMeta.arch
    };
    this.#random = options.random ?? Math.random;
  }

  getState(): string {
    return this.#state;
  }

  getLinkGeneration(): number | undefined {
    return this.#linkGeneration;
  }

  getAuthority(): TrunkAuthorityState | null {
    if (!this.#activeAuthority) return null;
    return {
      stateRevision: this.#activeAuthority.stateRevision,
      grants: this.#activeAuthority.grants.map((g) => ({
        fromMeshId: g.fromMeshId,
        fromTenantId: g.fromTenantId,
        resourceKinds: [...g.resourceKinds]
      })),
      propagationFenced: this.#activeAuthority.propagationFenced
    };
  }

  readLinkStatus(): TrunkLinkStatus | undefined {
    return readLinkStatusFile(this.#opts.root);
  }

  start(): { readonly ok: boolean; readonly reason?: string; readonly requiresEnrolment?: boolean } {
    if (this.#openingAttempt || (this.#activeConn !== null && !this.#activeConn.closed)) {
      return { ok: false, reason: "attempt-already-in-flight" };
    }
    this.#terminalStopped = false;
    this.#clearReconnectTimer();
    return this.#attemptConnect();
  }

  stop(reason = "local-stop"): void {
    this.#terminalStopped = true;
    this.#clearReconnectTimer();
    const conn = this.#activeConn;
    if (conn && !conn.closed) {
      if (conn.phase === "ready" || conn.phase === "syncing") {
        this.#sendRecord(conn, { v: TRUNK_PROTOCOL_VERSION, t: "bye", ch: 0 });
      }
      this.#teardownConnection(conn, reason, { notifyLoss: false, release: "close" });
    }
    const at = this.#opts.clock.now();
    this.#activeAuthority = null;
    this.#state = "stopped";
    this.#persistStatus({ state: "stopped", reason, updatedAt: at });
    this.#instanceManager?.dispose();
    this.#clearStatusRetryTimer();
    this.#emitLinkEvent({ kind: "stopped", at, reason });
    this.#opts.terminalConsumer?.onLinkTerminated?.({ cause: "stopped", at });
  }

  bindInstance(instanceId: string): { readonly ok: boolean; readonly reason?: string } {
    if (!this.#activeConn || this.#activeConn.closed || !this.#instanceManager) {
      return { ok: false, reason: "link-not-ready" };
    }
    if (this.#activeConn.phase !== "ready") {
      return this.#instanceManager.requestBind(instanceId);
    }
    return this.#instanceManager.requestBind(instanceId);
  }

  admitInstanceAct(instanceId: string): InstanceActResult {
    if (!this.#instanceManager) {
      return { ok: false, reason: "link-not-ready" };
    }
    return this.#instanceManager.admitAct(instanceId);
  }

  availableOutput(ch: number): CreditAvailability {
    const conn = this.#activeConn;
    if (!conn || conn.closed || conn.phase !== "ready") {
      return { records: 0, bytes: 0 };
    }
    if (ch !== 1 && !conn.activeChannels.has(ch)) {
      return { records: 0, bytes: 0 };
    }
    return conn.credit.availableOutput(ch);
  }

  trySendOutput(ch: number, record: Record<string, unknown>, rawBytes: number): "sent" | "no-credit" | "closed" {
    const conn = this.#activeConn;
    if (!conn || conn.closed || conn.phase !== "ready") {
      return "closed";
    }
    if (ch < 2 || !conn.activeChannels.has(ch)) {
      return "closed";
    }
    if (!conn.credit.canSendOutput(ch, rawBytes)) {
      return "no-credit";
    }
    const sent = this.#sendRecord(conn, { ...record, v: TRUNK_PROTOCOL_VERSION, ch });
    if (!sent) {
      return "closed";
    }
    conn.credit.recordSentOutput(ch, rawBytes);
    return "sent";
  }

  sendControl(ch: number, record: Record<string, unknown>): boolean {
    const conn = this.#activeConn;
    if (!conn || conn.closed || conn.phase !== "ready") {
      return false;
    }
    if (ch >= 2 && !conn.activeChannels.has(ch)) {
      return false;
    }
    return this.#sendRecord(conn, { ...record, v: TRUNK_PROTOCOL_VERSION, ch });
  }

  closeChannel(ch: number): void {
    const conn = this.#activeConn;
    if (!conn || conn.closed) return;
    if (ch >= 2 && conn.activeChannels.has(ch)) {
      conn.activeChannels.delete(ch);
      conn.credit.closeChannel(ch);
    }
  }

  #resolveEnv(): Readonly<Record<string, string | undefined>> {
    return typeof this.#opts.env === "function" ? this.#opts.env() : this.#opts.env;
  }

  #checkPreConnectGuards(): { readonly ok: true; readonly env: Readonly<Record<string, string | undefined>> } | { readonly ok: false; readonly reason: string } {
    const env = this.#resolveEnv();
    if (!isRemoteControlEnabled(env)) {
      this.#clearReconnectTimer();
      this.#state = "disabled";
      this.#opts.terminalConsumer?.onLinkTerminated?.({ cause: "disabled", at: this.#opts.clock.now() });
      return { ok: false, reason: "remote-control-disabled" };
    }
    if (isRemoteControlKilledByEnv(env)) {
      const at = this.#opts.clock.now();
      this.#terminalStopped = true;
      this.#clearReconnectTimer();
      setRemoteControlKillFlag(this.#opts.root);
      this.#state = "killed";
      this.#persistStatus({ state: "killed", reason: "killed-by-env", updatedAt: at });
      this.#emitAudit({ kind: "kill-switch-env", reason: "killed-by-env" });
      this.#emitLinkEvent({ kind: "killed", at, reason: "killed-by-env" });
      this.#opts.terminalConsumer?.onLinkTerminated?.({ cause: "killed", at });
      return { ok: false, reason: "killed-by-env" };
    }
    if (readRemoteControlKillFlag(this.#opts.root).kill) {
      const at = this.#opts.clock.now();
      this.#terminalStopped = true;
      this.#clearReconnectTimer();
      this.#state = "killed";
      this.#persistStatus({ state: "killed", reason: "killed", updatedAt: at });
      this.#emitAudit({ kind: "kill-switch-file", reason: "killed" });
      this.#emitLinkEvent({ kind: "killed", at, reason: "killed" });
      this.#opts.terminalConsumer?.onLinkTerminated?.({ cause: "killed", at });
      return { ok: false, reason: "killed" };
    }
    if (!this.#opts.contract) {
      this.#state = "contract-unavailable";
      this.#persistStatus({ state: "contract-unavailable", reason: "contract-unavailable", updatedAt: this.#opts.clock.now() });
      return { ok: false, reason: "contract-unavailable" };
    }
    return { ok: true, env };
  }

  #attemptConnect(): { readonly ok: boolean; readonly reason?: string; readonly requiresEnrolment?: boolean } {
    if (this.#terminalStopped) {
      return { ok: false, reason: "stopped" };
    }
    const guard = this.#checkPreConnectGuards();
    if (!guard.ok) {
      return guard;
    }

    const keyOptions: NodeKeyOptions = {
      ...(this.#opts.nodeKeyOptions ?? {}),
      ...(this.#opts.nodeKeyOptions?.env === undefined ? { env: guard.env } : {})
    };
    const keyResult = loadNodeKey(keyOptions);
    if (keyResult.state === "missing") {
      this.#state = "node-key-missing";
      this.#persistStatus({
        state: "node-key-missing",
        reason: "node-key-missing",
        requiresEnrolment: true,
        updatedAt: this.#opts.clock.now()
      });
      return { ok: false, reason: "node-key-missing", requiresEnrolment: true };
    }
    if (keyResult.state === "invalid") {
      this.#state = "node-key-invalid";
      this.#persistStatus({
        state: "node-key-invalid",
        reason: "node-key-invalid",
        requiresEnrolment: true,
        updatedAt: this.#opts.clock.now()
      });
      return { ok: false, reason: "node-key-invalid", requiresEnrolment: true };
    }
    if (keyResult.nodeId !== this.#opts.enrolment.nodeId) {
      this.#state = "node-id-mismatch";
      this.#persistStatus({
        state: "node-id-mismatch",
        reason: "node-id-mismatch",
        updatedAt: this.#opts.clock.now()
      });
      return { ok: false, reason: "node-id-mismatch" };
    }

    this.#openingAttempt = true;
    const connId = ++this.#connSeq;
    const conn: ActiveConnectionState = {
      id: connId,
      handle: null,
      earlyOutboundQueue: [],
      closed: false,
      phase: "awaiting-hello",
      expectedInboundSeq: 1,
      outboundSeq: 0,
      loadedPrivateKeyPem: keyResult.privateKeyPem,
      credit: new TrunkCreditManager(),
      activeChannels: new Set(),
      watching: false,
      lastPongAt: this.#opts.clock.now(),
      pingTimer: null,
      pongTimer: null,
      livenessTimer: null,
      killWatchdogTimer: null,
      syncDeadlineTimer: null,
      sync: null,
      lifecycle: null,
      catSeq: 0,
      delivered: null,
      latest: null,
      refused: null,
      inFlight: null
    };
    this.#activeConn = conn;
    this.#state = "connecting";

    let handle: TrunkConnection;
    try {
      handle = this.#opts.connector.open(this.#opts.enrolment.endpoint, {
        onMessage: (frame) => this.#onMessage(connId, frame),
        onClose: (reason) => this.#onClose(connId, reason),
        onError: (err) => this.#onError(connId, err)
      });
    } catch {
      this.#openingAttempt = false;
      this.#handleConnectionLoss(conn, "connect-error", true);
      return { ok: false, reason: "connect-error" };
    }

    this.#openingAttempt = false;
    conn.handle = handle;
    if (conn.closed) {
      // The connection ended while the connector was still opening it, so its
      // teardown had no handle to release. Same rule as everywhere: abort
      // unless this record is stopped for good.
      try {
        if (this.#terminalStopped) {
          handle.close("closed-during-open");
        } else {
          handle.abort();
        }
      } catch {
        // ignore
      }
      return { ok: false, reason: this.#state };
    }

    // Flush any outbound frames generated synchronously during open() (e.g. hello -> auth).
    while (conn.earlyOutboundQueue.length > 0 && !conn.closed && this.#activeConn === conn) {
      const queued = conn.earlyOutboundQueue.shift()!;
      try {
        handle.send(queued);
      } catch {
        this.#handleConnectionLoss(conn, "write-error", true);
        return { ok: false, reason: "write-error" };
      }
    }

    return { ok: true };
  }

  #sendRecord(conn: ActiveConnectionState, partial: Record<string, unknown>): boolean {
    if (conn.closed || this.#activeConn !== conn || !this.#opts.contract) {
      return false;
    }
    const nextSeq = conn.outboundSeq + 1;
    const record = {
      ...partial,
      v: TRUNK_PROTOCOL_VERSION,
      s: nextSeq
    };
    let frame: Uint8Array;
    try {
      frame = this.#opts.contract.encodeFrame(record);
    } catch {
      this.#handleConnectionLoss(conn, "encode-error", true);
      return false;
    }
    // Reserve `s` at actual dispatch.
    conn.outboundSeq = nextSeq;
    if (conn.handle === null) {
      conn.earlyOutboundQueue.push(frame);
      return true;
    }
    try {
      conn.handle.send(frame);
      return true;
    } catch {
      this.#handleConnectionLoss(conn, "write-error", true);
      return false;
    }
  }

  #onMessage(connId: number, frame: Uint8Array | string): void {
    const conn = this.#activeConn;
    if (!conn || conn.id !== connId || conn.closed || !this.#opts.contract) {
      // Ignore late messages from stale/superseded connections, even if ch was reused.
      return;
    }

    const decoded = this.#opts.contract.decodeFrame(frame);
    if (!decoded.ok) {
      this.#closeProtocolError(conn, decoded.code);
      return;
    }
    const rec = decoded.record;
    if (!isTrunkRecord(rec)) {
      this.#closeProtocolError(conn, "invalid-record");
      return;
    }
    if (rec.s !== conn.expectedInboundSeq) {
      this.#closeProtocolError(conn, "sequence-error");
      return;
    }
    conn.expectedInboundSeq += 1;

    // Unknown `x-*` extension: ignore after validating envelope, channel and `s`.
    if (rec.t.startsWith("x-")) {
      if (rec.ch >= 2 && !conn.activeChannels.has(rec.ch)) {
        this.#closeProtocolError(conn, "unallocated-channel");
        return;
      }
      return;
    }

    // Phase-strict validation before any dispatch.
    if (conn.phase === "awaiting-hello") {
      if (rec.ch === 0 && rec.t === "hello") {
        this.#handleHello(conn, rec);
        return;
      }
      if (rec.ch === 0 && rec.t === "err") {
        this.#handleHandshakeError(conn, rec);
        return;
      }
      this.#closeProtocolError(conn, "unexpected-record-before-hello");
      return;
    }

    if (conn.phase === "awaiting-ready") {
      if (rec.ch === 0 && rec.t === "ready") {
        this.#handleReady(conn, rec);
        return;
      }
      if (rec.ch === 0 && rec.t === "err") {
        this.#handleHandshakeError(conn, rec);
        return;
      }
      // WET-2.2 clause 17: on proven simultaneous custody the site revokes the
      // new socket too, without ever sending it `ready`.
      if (rec.ch === 0 && rec.t === "revoked") {
        this.#handleTerminalCause(conn, "revoked", rec.reason);
        return;
      }
      this.#closeProtocolError(conn, "unexpected-record-before-ready");
      return;
    }

    if (conn.phase === "syncing") {
      this.#dispatchSyncingRecord(conn, rec);
      return;
    }

    // Phase === "ready"
    this.#dispatchReadyRecord(conn, rec);
  }

  #handleHello(conn: ActiveConnectionState, hello: TrunkHelloRecord): void {
    const commonVersions = hello.protocolVersions.filter((v) => this.#protocolVersions.includes(v));
    if (commonVersions.length === 0) {
      this.#closeProtocolError(conn, "unsupported-protocol-version");
      return;
    }
    const selectedVersion = Math.max(...commonVersions);
    if (selectedVersion !== TRUNK_PROTOCOL_VERSION) {
      this.#closeProtocolError(conn, "unsupported-protocol-version");
      return;
    }
    if (
      hello.meshId !== this.#opts.enrolment.meshId ||
      hello.endpoint !== this.#opts.enrolment.endpoint ||
      hello.tenantId !== this.#opts.enrolment.tenantId
    ) {
      this.#closeProtocolError(conn, "hello-context-mismatch");
      return;
    }
    const clientTime = this.#opts.clock.now();
    const authPayload: TrunkAuthPayload = {
      nonce: hello.nonce,
      meshId: hello.meshId,
      endpoint: hello.endpoint,
      tenantId: hello.tenantId,
      serverTime: hello.serverTime,
      nodeId: this.#opts.enrolment.nodeId,
      enrolmentRef: this.#opts.enrolment.enrolmentRef,
      protocolVersions: [...this.#protocolVersions],
      clientMeta: this.#clientMeta,
      clientTime
    };
    const canonicalBytes = this.#opts.contract!.canonicalAuthBytes(authPayload);
    const signature = signTrunkBytes(canonicalBytes, conn.loadedPrivateKeyPem);
    conn.phase = "awaiting-ready";
    this.#sendRecord(conn, {
      t: "auth",
      ch: 0,
      nodeId: authPayload.nodeId,
      enrolmentRef: authPayload.enrolmentRef,
      protocolVersions: authPayload.protocolVersions,
      clientMeta: authPayload.clientMeta,
      clientTime,
      signature
    });
  }

  /**
   * A refusal received before `ready` (WET-2.2 clauses 17, 23 and 26):
   *
   * | code                        | state           | retry                    |
   * | handshake_busy              | handshake-busy  | normal, or retryAfterMs  |
   * | enrolment-refresh-expired   | refresh-expired | none                     |
   * | enrolment-hard-expired      | hard-expired    | none                     |
   * | enrolment-revoked           | revoked         | none                     |
   * | other, definitive           | auth-refused    | none                     |
   * | other, retryable            | disconnected    | normal                   |
   */
  #handleHandshakeError(conn: ActiveConnectionState, err: TrunkErrorRecord): void {
    const code = err.code;
    if (code === "enrolment-revoked") {
      this.#handleTerminalCause(conn, "revoked", revokedReasonOf(err));
      return;
    }
    if (code === "enrolment-refresh-expired") {
      this.#handleTerminalCause(conn, "refresh-expired", code);
      return;
    }
    if (code === "enrolment-hard-expired") {
      this.#handleTerminalCause(conn, "hard-expired", code);
      return;
    }
    // Only `handshake_busy` and the other retryable refusals redial.
    const terminal = code !== "handshake_busy" && (!err.retryable || DEFINITIVE_AUTH_ERRORS.has(code));
    this.#teardownConnection(conn, code, { notifyLoss: false, release: terminal ? "close" : "abort" });
    if (code === "handshake_busy") {
      this.#state = "handshake-busy";
      this.#persistStatus({
        state: "handshake-busy",
        reason: code,
        updatedAt: this.#opts.clock.now()
      });
      // The endpoint is at its pending-socket cap: nothing is wrong with this
      // record, so the normal 1 to 30 s backoff applies. The provisional
      // `retryAfterMs` outranks it when the record carries one.
      if (err.retryAfterMs !== undefined) {
        this.#scheduleReconnectWithDelay(Math.max(BACKOFF_MIN_MS, err.retryAfterMs));
      } else {
        this.#scheduleReconnectBackoff();
      }
      return;
    }
    if (terminal) {
      this.#endRecordOnAuthRefusal(code);
      return;
    }
    this.#state = "disconnected";
    this.#persistStatus({
      state: "disconnected",
      reason: code,
      updatedAt: this.#opts.clock.now()
    });
    this.#scheduleReconnectBackoff();
  }

  /** Ends this record for good on a definitive refusal: no reconnect, leases released by the consumer. */
  #endRecordOnAuthRefusal(code: string): void {
    const at = this.#opts.clock.now();
    this.#terminalStopped = true;
    this.#clearReconnectTimer();
    this.#state = "auth-refused";
    this.#persistStatus({
      state: "auth-refused",
      reason: code,
      updatedAt: at
    });
    this.#emitAudit({ kind: "auth-refused", reason: code });
    this.#opts.terminalConsumer?.onLinkTerminated?.({ cause: "auth-refused", at });
  }

  #handleReady(conn: ActiveConnectionState, ready: TrunkReadyRecord): void {
    conn.credit = new TrunkCreditManager({
      maxWindowRecords: MAX_CREDIT_WINDOW_RECORDS,
      maxWindowBytes: MAX_CREDIT_WINDOW_BYTES
    });
    conn.credit.openChannel(1);

    // WET-2.2 clause 17: the site never refuses a handshake for clock skew; it
    // returns `serverTime` so the workstation can show its own drift.
    const receivedAt = this.#opts.clock.now();
    conn.lifecycle = {
      clockDriftMs: Date.parse(ready.serverTime) - receivedAt,
      linkAuthExpiresAt: ready.linkAuthExpiresAt,
      refreshExpiresAt: ready.refreshExpiresAt,
      hardExpiresAt: ready.hardExpiresAt,
      ...(ready.expiryWarningDays !== undefined ? { expiryWarningDays: ready.expiryWarningDays } : {}),
      stepUpRequired: ready.stepUpRequired
    };

    conn.phase = "syncing";
    conn.linkGeneration = ready.linkGeneration;
    conn.lastPongAt = receivedAt;
    conn.sync = {
      generation: ready.syncGeneration - 1,
      state: "idle",
      initialCompleted: false,
      stager: null,
      pending: null
    };

    if (!this.#instanceManager) {
      this.#instanceManager = new TrunkInstanceManager({
        root: this.#opts.root,
        meshId: this.#opts.enrolment.meshId,
        endpoint: this.#opts.enrolment.endpoint,
        tenantId: this.#opts.enrolment.tenantId,
        enrolmentRef: this.#opts.enrolment.enrolmentRef,
        nodeId: this.#opts.enrolment.nodeId,
        clock: this.#opts.clock,
        canonicalBindBytes: (payload) => this.#opts.contract!.canonicalInstanceBindBytes(payload),
        sendBindRecord: (rec) => this.sendControl(0, rec),
        onAudit: (ev) => this.#opts.onAudit?.({ ...ev, linkGeneration: conn.linkGeneration }),
        onRefusalRecorded: (refusal) => {
          this.#persistStatus({ lastRefusal: refusal, updatedAt: refusal.at });
        },
        onStatusUpdated: (instanceId, status) => {
          this.#opts.catalogue.setInstanceStatus(instanceId, status);
        }
      });
    }

    this.#instanceManager.onLinkOpened(ready.bindNonce);

    this.#state = "syncing";
    this.#persistStatus({
      state: "syncing",
      linkGeneration: ready.linkGeneration,
      clockDriftMs: conn.lifecycle.clockDriftMs,
      linkAuthExpiresAt: conn.lifecycle.linkAuthExpiresAt,
      refreshExpiresAt: conn.lifecycle.refreshExpiresAt,
      hardExpiresAt: conn.lifecycle.hardExpiresAt,
      // An absent warning clears the value kept from an earlier link.
      expiryWarningDays: conn.lifecycle.expiryWarningDays,
      stepUpRequired: conn.lifecycle.stepUpRequired,
      updatedAt: this.#opts.clock.now()
    });
    this.#startLiveTimers(conn);
    this.#armSyncDeadline(conn);
  }

  #armSyncDeadline(conn: ActiveConnectionState): void {
    if (conn.syncDeadlineTimer !== null) return;
    conn.syncDeadlineTimer = this.#opts.clock.setTimeout(() => {
      conn.syncDeadlineTimer = null;
      if (this.#activeConn !== conn || conn.closed || !conn.sync || conn.sync.state === "active") return;
      this.#handleConnectionLoss(conn, "sync-timeout", true);
    }, AUTHORITY_SYNC_DEADLINE_MS);
  }

  #clearSyncDeadline(conn: ActiveConnectionState): void {
    if (conn.syncDeadlineTimer !== null) {
      this.#opts.clock.clearTimeout(conn.syncDeadlineTimer);
      conn.syncDeadlineTimer = null;
    }
  }

  #invalidateAuthoritySyncByFloor(conn: ActiveConnectionState): void {
    const sync = conn.sync;
    if (!sync || !this.#instanceManager) return;
    const floor = this.#instanceManager.currentRevisionFloor();
    if (sync.state === "staging" && sync.stager && floor > sync.stager.getStateRevision()) {
      sync.state = "discarded";
      sync.stager = null;
    } else if (sync.state === "applied" && sync.pending && floor > sync.pending.stateRevision) {
      sync.state = "discarded";
      sync.pending = null;
    }
  }

  #dispatchSyncingRecord(conn: ActiveConnectionState, rec: TrunkRecord): void {
    if (rec.ch !== 0) {
      this.#closeProtocolError(conn, "unexpected-record-before-active");
      return;
    }
    switch (rec.t) {
      case "state.begin":
      case "state.part":
      case "state.end":
      case "state.active":
        this.#handleAuthorityRecord(conn, rec);
        return;
      case "ping":
        // WET-2.2 displacement probe: the probeId comes back as is, in the same turn.
        this.#sendRecord(conn, {
          t: "pong",
          ch: 0,
          at: rec.at,
          ...(rec.probeId !== undefined ? { probeId: rec.probeId } : {})
        });
        return;
      case "pong":
        conn.lastPongAt = this.#opts.clock.now();
        this.#reschedulePongTimer(conn);
        return;
      case "superseded":
        this.#handleSuperseded(conn, rec.reason ?? "superseded");
        return;
      case "revoked":
        this.#handleTerminalCause(conn, "revoked", rec.reason);
        return;
      case "enrol.lifecycle":
        // Accepted before `state.active` as well: never a protocol error.
        this.#handleEnrolLifecycle(conn, rec);
        return;
      case "kill":
        this.#handleTerminalCause(conn, "killed", rec.reason ?? "kill");
        return;
      case "bye":
        this.#handleTerminalCause(conn, "stopped", "bye");
        return;
      case "err":
        this.#closeProtocolError(conn, rec.code);
        return;
      default:
        this.#closeProtocolError(conn, "unexpected-record-before-active");
        return;
    }
  }

  #handleAuthorityRecord(
    conn: ActiveConnectionState,
    rec: StateBeginRecord | StatePartRecord | StateEndRecord | StateActiveRecord
  ): void {
    const sync = conn.sync;
    const contract = this.#opts.contract;
    if (!sync || !contract || !this.#instanceManager) {
      this.#closeSyncFault(conn);
      return;
    }

    if (rec.t === "state.begin") {
      if (sync.state === "staging" || rec.syncGeneration !== sync.generation + 1) {
        this.#closeSyncFault(conn);
        return;
      }
      if (sync.state === "active") {
        this.#armSyncDeadline(conn);
      }
      const floor = this.#instanceManager.currentRevisionFloor();
      const stager = new AuthoritySyncStager({
        expectedGeneration: rec.syncGeneration,
        revisionFloor: floor,
        canonicalRecordBytes: (r) => contract.canonicalStateRecordBytes(r),
        measureJcsBytes: (v) => contract.measureJcsBytes(v)
      });
      const res = stager.begin(rec);
      if (!res.ok) {
        this.#closeSyncFault(conn);
        return;
      }
      sync.generation = rec.syncGeneration;
      sync.state = "staging";
      sync.stager = stager;
      sync.pending = null;
      return;
    }

    if (rec.t === "state.part") {
      if (rec.syncGeneration !== sync.generation) {
        this.#closeSyncFault(conn);
        return;
      }
      if (sync.state === "discarded") return;
      if (sync.state !== "staging" || !sync.stager) {
        this.#closeSyncFault(conn);
        return;
      }
      const res = sync.stager.part(rec);
      if (!res.ok) {
        this.#closeSyncFault(conn);
      }
      return;
    }

    if (rec.t === "state.end") {
      if (rec.syncGeneration !== sync.generation) {
        this.#closeSyncFault(conn);
        return;
      }
      if (sync.state === "discarded") return;
      if (sync.state !== "staging" || !sync.stager) {
        this.#closeSyncFault(conn);
        return;
      }
      const res = sync.stager.end(rec);
      if (!res.ok) {
        this.#closeSyncFault(conn);
        return;
      }
      const revokedIds = res.revocations.map((r) => r.instanceId);
      const effectiveRevoked = this.#instanceManager.applyAuthorityRevocations(revokedIds, res.stateRevision);
      this.#opts.catalogue.applyRevokedInstances(effectiveRevoked);

      sync.stager = null;
      sync.pending = {
        syncGeneration: rec.syncGeneration,
        stateRevision: res.stateRevision,
        imageSha256: res.imageSha256,
        grants: res.grants
      };
      sync.state = "applied";

      // Last statement: peer may reply synchronously with state.active or relaunch state.begin.
      this.#sendRecord(conn, {
        t: "state.applied",
        ch: 0,
        syncGeneration: rec.syncGeneration,
        stateRevision: res.stateRevision,
        imageSha256: res.imageSha256
      });
      return;
    }

    // state.active
    if (
      sync.state !== "applied" ||
      !sync.pending ||
      rec.syncGeneration !== sync.pending.syncGeneration ||
      rec.stateRevision !== sync.pending.stateRevision ||
      rec.imageSha256 !== sync.pending.imageSha256
    ) {
      this.#closeSyncFault(conn);
      return;
    }
    const activated = sync.pending;
    sync.pending = null;
    sync.state = "active";
    this.#clearSyncDeadline(conn);

    const floor = this.#instanceManager.currentRevisionFloor();
    this.#activeAuthority = {
      stateRevision: activated.stateRevision,
      grants: activated.grants,
      propagationFenced: activated.stateRevision < floor
    };

    if (!sync.initialCompleted) {
      sync.initialCompleted = true;
      conn.phase = "ready";
      this.#linkGeneration = conn.linkGeneration;
      this.#state = "ready";
      this.#backoffAttempt = 0;
      const now = this.#opts.clock.now();
      const outageMs = this.#lastLostAt !== null ? Math.max(0, now - this.#lastLostAt) : undefined;
      this.#lastLostAt = null;
      this.#persistStatus({
        state: "ready",
        linkGeneration: conn.linkGeneration,
        updatedAt: now
      });
      this.#emitLinkEvent({
        kind: "link-ready",
        at: now,
        linkGeneration: conn.linkGeneration,
        ...(outageMs !== undefined ? { outageMs } : {})
      });
      this.#opts.terminalConsumer?.onLinkReady?.({ linkGeneration: conn.linkGeneration!, at: now });
      this.#startIdleLiveness(conn);
      this.#instanceManager.activate();
    }
  }

  #handlePropGrant(conn: ActiveConnectionState, rec: PropGrantRecord): void {
    this.#instanceManager?.raiseRevisionFloor(rec.stateRevision);
    if (this.#activeAuthority) {
      this.#activeAuthority = {
        ...this.#activeAuthority,
        propagationFenced: true
      };
    }
    this.#invalidateAuthoritySyncByFloor(conn);
  }

  #dispatchReadyRecord(conn: ActiveConnectionState, rec: TrunkRecord): void {
    // Reject server->client invalid directions (client-only outbound records)
    if (
      rec.t === "hello" ||
      rec.t === "auth" ||
      rec.t === "ready" ||
      rec.t === "instance.bind" ||
      rec.t === "state.applied" ||
      (rec.t as string) === "prop.push" ||
      rec.t === "cat.snapshot.part" ||
      rec.t === "cat.snapshot.end" ||
      rec.t === "cat.delta" ||
      rec.t === "term.opened" ||
      rec.t === "term.out" ||
      rec.t === "term.gap" ||
      rec.t === "term.in.ack" ||
      rec.t === "term.in.synced" ||
      rec.t === "term.ctl.state" ||
      rec.t === "term.exit"
    ) {
      this.#closeProtocolError(conn, "invalid-record-direction");
      return;
    }

    if (rec.ch === 0) {
      switch (rec.t) {
        case "state.begin":
        case "state.part":
        case "state.end":
        case "state.active":
          this.#handleAuthorityRecord(conn, rec);
          return;
        case "prop.grant":
          this.#handlePropGrant(conn, rec);
          return;
        case "ping":
          // WET-2.2 displacement probe: the probeId comes back as is, in the same turn.
          this.#sendRecord(conn, {
            t: "pong",
            ch: 0,
            at: rec.at,
            ...(rec.probeId !== undefined ? { probeId: rec.probeId } : {})
          });
          return;
        case "pong":
          conn.lastPongAt = this.#opts.clock.now();
          this.#reschedulePongTimer(conn);
          return;
        case "superseded":
          this.#handleSuperseded(conn, rec.reason ?? "superseded");
          return;
        case "revoked":
          this.#handleTerminalCause(conn, "revoked", rec.reason);
          return;
        case "enrol.lifecycle":
          this.#handleEnrolLifecycle(conn, rec);
          return;
        case "kill":
          this.#handleTerminalCause(conn, "killed", rec.reason ?? "kill");
          return;
        case "bye":
          this.#handleTerminalCause(conn, "stopped", "bye");
          return;
        case "instance.bound": {
          const res = this.#instanceManager?.onInstanceBound(rec as InstanceBoundRecord);
          if (!res || !res.ok) {
            this.#closeProtocolError(conn, res?.code ?? "unexpected-instance-bound");
          }
          return;
        }
        case "instance.revoked":
          this.#instanceManager?.onInstanceRevoked(rec as InstanceRevokedRecord);
          this.#invalidateAuthoritySyncByFloor(conn);
          return;
        case "err":
          this.#closeProtocolError(conn, rec.code);
          return;
        default:
          this.#closeProtocolError(conn, "invalid-channel-0-record");
          return;
      }
    }

    if (rec.ch === 1) {
      switch (rec.t) {
        case "watch.start":
          this.#startWatch(conn);
          return;
        case "watch.stop":
          this.#stopWatch(conn);
          return;
        case "credit":
          this.#handleCredit(conn, rec as CreditRecord);
          return;
        case "err":
          this.#closeProtocolError(conn, rec.code);
          return;
        default:
          this.#closeProtocolError(conn, "invalid-channel-1-record");
          return;
      }
    }

    // ch >= 2
    if (rec.t === "term.open") {
      if (conn.activeChannels.has(rec.ch)) {
        this.#closeProtocolError(conn, "channel-already-allocated");
        return;
      }
      this.#handleTermOpen(conn, rec);
      return;
    }

    if (!conn.activeChannels.has(rec.ch)) {
      this.#closeProtocolError(conn, "unallocated-channel");
      return;
    }

    if (rec.t === "credit") {
      this.#handleCredit(conn, rec as CreditRecord);
      return;
    }

    if (rec.t === "term.close") {
      conn.activeChannels.delete(rec.ch);
      conn.credit.closeChannel(rec.ch);
      this.#opts.terminalConsumer?.onClose?.(rec.ch, "peer-close");
      return;
    }

    this.#opts.terminalConsumer?.onRecord?.(rec.ch, rec as TrunkTerminalRecord);
  }

  #handleTermOpen(conn: ActiveConnectionState, open: TermOpen): void {
    const ch = open.ch;
    const gen = conn.linkGeneration!;
    // Allocate channel & credit ledger immediately so initial credit can arrive even before term.opened.
    conn.activeChannels.add(ch);
    conn.credit.openChannel(ch);

    const ctx: TrunkChannelContext = {
      linkGeneration: gen,
      ch,
      availableOutput: () => (this.#activeConn === conn && !conn.closed ? conn.credit.availableOutput(ch) : { records: 0, bytes: 0 }),
      trySendOutput: (record, rawBytes) => (this.#activeConn === conn && !conn.closed ? this.trySendOutput(ch, record, rawBytes) : "closed"),
      sendControl: (record) => (this.#activeConn === conn && !conn.closed ? this.sendControl(ch, record) : false),
      close: () => {
        if (this.#activeConn === conn && !conn.closed) {
          this.closeChannel(ch);
        }
      }
    };

    const result = this.#opts.terminalConsumer?.onOpen(open, ctx);
    if (result && !result.ok) {
      // Validly addressed open refused locally: emit err on ch and free ch; keep link alive.
      this.#sendRecord(conn, {
        t: "err",
        ch,
        code: result.code,
        retryable: result.retryable ?? false
      });
      conn.activeChannels.delete(ch);
      conn.credit.closeChannel(ch);
      return;
    }
    if (result && result.ok && result.opened) {
      this.#sendRecord(conn, {
        t: "term.opened",
        ch,
        ...result.opened
      });
    }
  }

  #handleCredit(conn: ActiveConnectionState, rec: CreditRecord): void {
    const res = conn.credit.onCredit(rec);
    if (!res.ok) {
      this.#closeProtocolError(conn, res.code);
      return;
    }
    if (!res.gained) {
      return;
    }
    if (rec.ch === 1) {
      this.#pumpCatalogue(conn);
    } else {
      this.#opts.terminalConsumer?.onCredit?.(rec.ch, res.available);
    }
  }

  #startWatch(conn: ActiveConnectionState): void {
    this.#stopIdleLiveness(conn);
    conn.watching = true;
    conn.delivered = null;
    conn.latest = null;
    conn.refused = null;
    conn.inFlight = null;

    this.#opts.catalogue.startWatch((projection) => {
      if (this.#activeConn !== conn || conn.closed || !conn.watching) return;
      this.#onCatalogueEmit(conn, projection);
    });
  }

  #stopWatch(conn: ActiveConnectionState): void {
    if (!conn.watching) return;
    conn.watching = false;
    conn.delivered = null;
    conn.latest = null;
    conn.refused = null;
    conn.inFlight = null;
    this.#opts.catalogue.stopWatch();
    this.#startIdleLiveness(conn);
  }

  #onCatalogueEmit(conn: ActiveConnectionState, projection: CatalogueProjection): void {
    conn.latest = projection;
    this.#pumpCatalogue(conn);
  }

  #pumpCatalogue(conn: ActiveConnectionState): void {
    const contract = this.#opts.contract;
    if (!contract) return;
    while (this.#activeConn === conn && !conn.closed && conn.phase === "ready" && conn.watching) {
      if (this.#instanceManager?.isRegistryCorrupt()) {
        // Suspend status publication until local revocation registry is restored.
        return;
      }
      if (conn.credit.availableOutput(1).records < 1) {
        return;
      }
      if (conn.latest === null) {
        return;
      }

      if (conn.inFlight === null) {
        if (conn.refused !== null) {
          if (planCatalogueUpdate(conn.refused, conn.latest).kind === "none") {
            return;
          }
          conn.refused = null;
        }

        const plan = planCatalogueUpdate(conn.delivered, conn.latest);
        if (plan.kind === "none") {
          return;
        }

        if (plan.kind === "snapshot") {
          const snapId = randomUUID();
          const metrics = contract.planCatalogueSnapshot({
            nodeId: this.#opts.enrolment.nodeId,
            snapId,
            rows: conn.latest.rows,
            truncatedRows: conn.latest.truncatedRows
          });
          if (
            metrics.partCount > CATALOGUE_SNAPSHOT_MAX_PARTS ||
            metrics.totalEncodedBytes > CATALOGUE_SNAPSHOT_MAX_BYTES
          ) {
            this.#sendRecord(conn, {
              t: "err",
              ch: 1,
              code: "catalogue-too-large",
              retryable: false
            });
            this.#emitAudit({
              kind: "catalogue-too-large",
              reason: `parts=${metrics.partCount},bytes=${metrics.totalEncodedBytes}`
            });
            conn.refused = conn.latest;
            return;
          }
          conn.inFlight = {
            mode: "snapshot",
            snapId,
            projection: conn.latest,
            cursor: null
          };
        } else {
          conn.inFlight = {
            mode: "delta",
            projection: conn.latest,
            removes: plan.removes,
            upserts: plan.upserts,
            cursor: null
          };
        }
      }

      const series = conn.inFlight;
      const nextSeq = conn.outboundSeq + 1;
      const nextCatSeq = conn.catSeq + 1;
      const prepared =
        series.mode === "snapshot"
          ? contract.prepareNextCatalogueRecord({
              mode: "snapshot",
              nodeId: this.#opts.enrolment.nodeId,
              snapId: series.snapId,
              rows: series.projection.rows,
              truncatedRows: series.projection.truncatedRows,
              cursor: series.cursor,
              nextCatSeq,
              nextSeq
            })
          : contract.prepareNextCatalogueRecord({
              mode: "delta",
              nodeId: this.#opts.enrolment.nodeId,
              removes: series.removes,
              upserts: series.upserts,
              cursor: series.cursor,
              nextCatSeq,
              nextSeq
            });

      if (!prepared) {
        conn.delivered = series.projection;
        conn.inFlight = null;
        continue;
      }
      if (!conn.credit.canSendOutput(1, prepared.encodedBytes)) {
        // Pause without consuming `s`, `catSeq`, or advancing cursor.
        return;
      }
      const sent = this.#sendRecord(conn, prepared.record as unknown as Record<string, unknown>);
      if (!sent) return;
      conn.credit.recordSentOutput(1, prepared.encodedBytes);
      conn.catSeq = nextCatSeq;
      if (prepared.nextCursor === null || prepared.nextCursor === undefined) {
        conn.delivered = series.projection;
        conn.inFlight = null;
      } else {
        series.cursor = prepared.nextCursor;
      }
    }
  }

  #startLiveTimers(conn: ActiveConnectionState): void {
    const schedulePing = () => {
      conn.pingTimer = this.#opts.clock.setTimeout(() => {
        if (this.#activeConn !== conn || conn.closed || (conn.phase !== "ready" && conn.phase !== "syncing")) return;
        this.#sendRecord(conn, { t: "ping", ch: 0, at: this.#opts.clock.now() });
        if (this.#activeConn === conn && !conn.closed) {
          schedulePing();
        }
      }, PING_INTERVAL_MS);
    };
    schedulePing();
    this.#reschedulePongTimer(conn);
    const scheduleKillWatchdog = () => {
      conn.killWatchdogTimer = this.#opts.clock.setTimeout(() => {
        conn.killWatchdogTimer = null;
        if (this.#activeConn !== conn || conn.closed || (conn.phase !== "ready" && conn.phase !== "syncing")) return;
        const env = this.#resolveEnv();
        if (isRemoteControlKilledByEnv(env)) {
          this.#handleTerminalCause(conn, "killed", "killed-by-env");
          return;
        }
        if (readRemoteControlKillFlag(this.#opts.root).kill) {
          this.#handleTerminalCause(conn, "killed", "killed");
          return;
        }
        if (!isRemoteControlEnabled(env)) {
          this.#terminalStopped = true;
          this.#clearReconnectTimer();
          this.#teardownConnection(conn, "remote-control-disabled", { notifyLoss: false, release: "close" });
          this.#state = "disabled";
          this.#opts.terminalConsumer?.onLinkTerminated?.({ cause: "disabled", at: this.#opts.clock.now() });
          return;
        }
        scheduleKillWatchdog();
      }, KILL_WATCHDOG_INTERVAL_MS);
    };
    scheduleKillWatchdog();
  }

  #reschedulePongTimer(conn: ActiveConnectionState): void {
    if (conn.pongTimer !== null) {
      this.#opts.clock.clearTimeout(conn.pongTimer);
      conn.pongTimer = null;
    }
    const elapsed = Math.max(0, this.#opts.clock.now() - conn.lastPongAt);
    const remaining = Math.max(0, PONG_TIMEOUT_MS - elapsed);
    conn.pongTimer = this.#opts.clock.setTimeout(() => {
      if (this.#activeConn !== conn || conn.closed || (conn.phase !== "ready" && conn.phase !== "syncing")) return;
      conn.pongTimer = null;
      this.#handleConnectionLoss(conn, "pong-timeout", true);
    }, remaining);
  }

  #startIdleLiveness(conn: ActiveConnectionState): void {
    if (conn.watching || conn.livenessTimer !== null) return;
    const schedule = () => {
      conn.livenessTimer = this.#opts.clock.setTimeout(() => {
        conn.livenessTimer = null;
        if (this.#activeConn !== conn || conn.closed || conn.phase !== "ready" || conn.watching) return;
        this.#sendRecord(conn, { t: "x-liveness", ch: 0, at: this.#opts.clock.now() });
        if (this.#activeConn === conn && !conn.closed && !conn.watching) {
          schedule();
        }
      }, IDLE_LIVENESS_INTERVAL_MS);
    };
    schedule();
  }

  #stopIdleLiveness(conn: ActiveConnectionState): void {
    if (conn.livenessTimer !== null) {
      this.#opts.clock.clearTimeout(conn.livenessTimer);
      conn.livenessTimer = null;
    }
  }

  #clearConnectionTimers(conn: ActiveConnectionState): void {
    if (conn.pingTimer !== null) {
      this.#opts.clock.clearTimeout(conn.pingTimer);
      conn.pingTimer = null;
    }
    if (conn.pongTimer !== null) {
      this.#opts.clock.clearTimeout(conn.pongTimer);
      conn.pongTimer = null;
    }
    if (conn.killWatchdogTimer !== null) {
      this.#opts.clock.clearTimeout(conn.killWatchdogTimer);
      conn.killWatchdogTimer = null;
    }
    this.#clearSyncDeadline(conn);
    this.#stopIdleLiveness(conn);
  }

  /** `superseded` on the current socket. A replaced socket never gets here: its frames are dropped. */
  #handleSuperseded(conn: ActiveConnectionState, reason: string): void {
    switch (SUPERSEDED_POLICY) {
      case "stop":
        this.#handleTerminalCause(conn, "superseded", reason);
        return;
    }
  }

  /**
   * WET-2.2 section 7.2: enrolment lifecycle notice, accepted in the syncing
   * and in the ready phase. Three kinds only move the status: the link, the
   * observation and a lease already held go on, and the agent refuses nothing
   * locally while a step-up is pending (the site alone refuses a control
   * request). `hard-expired` ends this record for good.
   */
  #handleEnrolLifecycle(conn: ActiveConnectionState, rec: EnrolLifecycleRecord): void {
    const at = this.#opts.clock.now();
    switch (rec.kind) {
      case "expiry-warning": {
        const warning = rec.daysRemaining !== undefined ? { expiryWarningDays: rec.daysRemaining } : {};
        if (conn.lifecycle) {
          conn.lifecycle = { ...conn.lifecycle, hardExpiresAt: rec.hardExpiresAt, ...warning };
        }
        this.#persistStatus({ hardExpiresAt: rec.hardExpiresAt, ...warning, updatedAt: at });
        this.#emitAudit({
          kind: "enrolment-expiry-warning",
          reason: rec.reason,
          linkGeneration: conn.linkGeneration,
          hardExpiresAt: rec.hardExpiresAt,
          daysRemaining: rec.daysRemaining
        });
        return;
      }
      case "step-up-required":
      case "step-up-cleared": {
        const stepUpRequired = rec.kind === "step-up-required";
        if (conn.lifecycle) {
          conn.lifecycle = { ...conn.lifecycle, hardExpiresAt: rec.hardExpiresAt, stepUpRequired };
        }
        this.#persistStatus({ hardExpiresAt: rec.hardExpiresAt, stepUpRequired, updatedAt: at });
        return;
      }
      case "hard-expired":
        this.#handleTerminalCause(conn, "hard-expired", rec.reason ?? "enrolment-hard-expired", {
          hardExpiresAt: rec.hardExpiresAt
        });
        return;
    }
  }

  #handleTerminalCause(
    conn: ActiveConnectionState,
    state: "superseded" | "revoked" | "killed" | "stopped" | "hard-expired" | "refresh-expired",
    reason: string,
    statusExtra: Partial<TrunkLinkStatus> = {}
  ): void {
    this.#terminalStopped = true;
    this.#clearReconnectTimer();
    this.#teardownConnection(conn, reason, { notifyLoss: false, release: "close" });
    this.#state = state;

    // WET-2.2 section 5.3: `superseded` on the current socket and a revocation
    // for proven custody both say that another process holds this key.
    const revokeReason: TrunkRevokedReason | undefined =
      state !== "revoked" ? undefined : reason === "proven-custody" ? "proven-custody" : "revoked";
    const alert = state === "superseded" || revokeReason === "proven-custody" ? KEY_COMPROMISE_ALERT : undefined;
    const guidance = state === "superseded" ? SUPERSEDED_GUIDANCE : undefined;

    if (state === "killed") {
      setRemoteControlKillFlag(this.#opts.root);
    } else if (revokeReason !== undefined) {
      if (revokeReason === "proven-custody") {
        this.#opts.onKeyCompromised?.(this.#opts.enrolment);
      }
      this.#opts.onEnrolmentRevoked?.(this.#opts.enrolment, revokeReason);
    }

    const at = this.#opts.clock.now();
    this.#persistStatus({
      state,
      reason,
      ...(conn.linkGeneration !== undefined ? { linkGeneration: conn.linkGeneration } : {}),
      ...(alert !== undefined ? { alert } : {}),
      ...(guidance !== undefined ? { guidance } : {}),
      ...(revokeReason !== undefined ? { revokeReason } : {}),
      ...statusExtra,
      updatedAt: at
    });
    this.#emitAudit({ kind: `link-${state}`, reason, linkGeneration: conn.linkGeneration, alert, guidance });
    this.#emitLinkEvent({ kind: state, at, reason, linkGeneration: conn.linkGeneration });
    this.#opts.terminalConsumer?.onLinkTerminated?.({ cause: state, at });
  }

  #closeSyncFault(conn: ActiveConnectionState): void {
    if (!conn.closed) {
      this.#sendRecord(conn, { t: "err", ch: 0, code: "sync-state-invalid", retryable: false });
    }
    this.#closeProtocolError(conn, "sync-state-invalid");
  }

  #closeProtocolError(conn: ActiveConnectionState, code: string): void {
    this.#emitAudit({ kind: "protocol-error", reason: code, linkGeneration: conn.linkGeneration });
    this.#handleConnectionLoss(conn, code, true);
  }

  #onError(connId: number, _err: Error): void {
    const conn = this.#activeConn;
    if (!conn || conn.id !== connId || conn.closed) return;
    // Never leak raw exception text into status or audit.
    this.#handleConnectionLoss(conn, "transport-error", true);
  }

  #onClose(connId: number, reason?: string): void {
    const conn = this.#activeConn;
    if (!conn || conn.id !== connId || conn.closed) return;
    this.#handleConnectionLoss(conn, reason ?? "transport-closed", true);
  }

  /**
   * `release` says how the socket is given up: `abort` on every path that may
   * redial, an orderly `close` once this record is stopped (after `bye`, or on
   * a terminal cause).
   */
  #teardownConnection(
    conn: ActiveConnectionState,
    reason: string,
    options: { notifyLoss: boolean; release: "abort" | "close" }
  ): void {
    if (conn.closed) return;
    conn.closed = true;
    this.#clearConnectionTimers(conn);

    if (conn.watching) {
      conn.watching = false;
      this.#opts.catalogue.stopWatch();
    }
    conn.sync = null;
    conn.catSeq = 0;
    conn.delivered = null;
    conn.latest = null;
    conn.refused = null;
    conn.inFlight = null;

    const closedChannels = [...conn.activeChannels];
    conn.activeChannels.clear();
    conn.credit.reset();
    this.#instanceManager?.resetConnectionState();

    if (this.#activeConn === conn) {
      this.#activeConn = null;
      this.#activeAuthority = null;
    }

    if (conn.handle) {
      try {
        if (options.release === "abort") {
          conn.handle.abort();
        } else {
          conn.handle.close(reason);
        }
      } catch {
        // ignore
      }
    }

    for (const ch of closedChannels) {
      this.#opts.terminalConsumer?.onClose?.(ch, "link");
    }

    if (options.notifyLoss && conn.linkGeneration !== undefined) {
      const now = this.#opts.clock.now();
      this.#lastLostAt = now;
      this.#opts.terminalConsumer?.onLinkLost?.({ linkGeneration: conn.linkGeneration, reason, at: now });
      this.#emitLinkEvent({ kind: "link-lost", at: now, linkGeneration: conn.linkGeneration, reason });
    }
  }

  #handleConnectionLoss(conn: ActiveConnectionState, reason: string, scheduleReconnect: boolean): void {
    if (conn.closed) return;
    const wasReady = conn.phase === "ready" && !this.#terminalStopped;
    this.#teardownConnection(conn, reason, {
      notifyLoss: wasReady,
      release: this.#terminalStopped ? "close" : "abort"
    });
    if (this.#terminalStopped) return;
    this.#state = "disconnected";
    this.#persistStatus({
      state: "disconnected",
      reason,
      ...(conn.linkGeneration !== undefined ? { linkGeneration: conn.linkGeneration } : {}),
      updatedAt: this.#opts.clock.now()
    });
    if (scheduleReconnect) {
      this.#scheduleReconnectBackoff();
    }
  }

  #scheduleReconnectBackoff(): void {
    if (this.#terminalStopped || this.#reconnectTimer !== null) return;
    const idx = Math.min(this.#backoffAttempt, BACKOFF_BASE_MS.length - 1);
    const base = BACKOFF_BASE_MS[idx]!;
    this.#backoffAttempt += 1;
    const r = Math.min(1, Math.max(0, this.#random()));
    const factor = 0.9 + 0.2 * r;
    const delay = Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, Math.round(base * factor)));
    this.#scheduleReconnectWithDelay(delay);
  }

  #scheduleReconnectWithDelay(delayMs: number): void {
    if (this.#terminalStopped || this.#reconnectTimer !== null) return;
    this.#reconnectTimer = this.#opts.clock.setTimeout(() => {
      this.#reconnectTimer = null;
      if (this.#terminalStopped) return;
      this.#attemptConnect();
    }, delayMs);
  }

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer !== null) {
      this.#opts.clock.clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
  }

  #persistStatus(patch: Partial<TrunkLinkStatus>): void {
    this.#pendingStatusPatch = { ...(this.#pendingStatusPatch ?? {}), ...patch };
    const res = writeLinkStatusFile(this.#opts.root, this.#pendingStatusPatch, { timeoutMs: 0 });
    if (res.ok) {
      this.#pendingStatusPatch = null;
      this.#clearStatusRetryTimer();
      return;
    }
    if (res.busy && this.#statusRetryTimer === null && !this.#terminalStopped) {
      this.#statusRetryTimer = this.#opts.clock.setTimeout(() => {
        this.#statusRetryTimer = null;
        if (this.#pendingStatusPatch) {
          this.#persistStatus(this.#pendingStatusPatch);
        }
      }, 25);
    }
  }

  #clearStatusRetryTimer(): void {
    if (this.#statusRetryTimer !== null) {
      this.#opts.clock.clearTimeout(this.#statusRetryTimer);
      this.#statusRetryTimer = null;
    }
  }

  #emitAudit(fields: {
    readonly kind: string;
    readonly instanceId?: string | undefined;
    readonly fingerprint?: string | undefined;
    readonly reason?: string | undefined;
    readonly linkGeneration?: number | undefined;
    readonly alert?: TrunkLinkAlert | undefined;
    readonly guidance?: TrunkLinkGuidance | undefined;
    readonly hardExpiresAt?: string | undefined;
    readonly daysRemaining?: number | undefined;
  }): void {
    this.#opts.onAudit?.({
      kind: fields.kind,
      at: this.#opts.clock.now(),
      meshId: this.#opts.enrolment.meshId,
      tenantId: this.#opts.enrolment.tenantId,
      enrolmentRef: this.#opts.enrolment.enrolmentRef,
      ...(fields.instanceId !== undefined ? { instanceId: fields.instanceId } : {}),
      ...(fields.fingerprint !== undefined ? { fingerprint: fields.fingerprint } : {}),
      ...(fields.reason !== undefined ? { reason: fields.reason } : {}),
      ...(fields.linkGeneration !== undefined ? { linkGeneration: fields.linkGeneration } : {}),
      ...(fields.alert !== undefined ? { alert: fields.alert } : {}),
      ...(fields.guidance !== undefined ? { guidance: fields.guidance } : {}),
      ...(fields.hardExpiresAt !== undefined ? { hardExpiresAt: fields.hardExpiresAt } : {}),
      ...(fields.daysRemaining !== undefined ? { daysRemaining: fields.daysRemaining } : {})
    });
  }

  #emitLinkEvent(ev: { readonly kind: string; readonly at: number; readonly linkGeneration?: number; readonly reason?: string; readonly outageMs?: number }): void {
    this.#opts.onLinkEvent?.(ev);
  }
}
