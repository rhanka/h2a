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
import { isRemoteControlEnabled, isRemoteControlKilledByEnv } from "./flag.js";
import {
  checkAuthorityRenewal,
  createDeadlineFloor,
  parseReadyGenerationAuthority,
  type DeadlineFloor,
  type GenerationAuthority
} from "./generation-authority.js";
import {
  invalidateRunnerAuthority,
  publishRunnerAuthority,
  readBootMs,
  type RunnerAuthorityStoreOptions
} from "./runner-authority-store.js";
import type { RunnerAuthorityCheck } from "./runner-authority.js";
import type { RemoteRunnerAuthorityIds } from "./authority-ids.js";
import { clearQualifiedClockAnchor, publishQualifiedClockAnchor } from "./qualified-clock-anchor.js";
import { localBootDeadline } from "./qualified-clock.js";
import {
  createChronyClockSampler,
  readQualifiedNativeClock,
  type QualifiedClockSampler,
  type QualifiedNativeClockOptions
} from "./qualified-native-clock.js";
import { loadNodeKey, type NodeKeyOptions } from "./node-key.js";
import {
  readRemoteControlKillFlag,
  remoteControlDurableKill,
  setRemoteControlKillFlag,
  type RemoteControlDurableKillResult
} from "./service.js";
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
  type AuthorityRenewRecord,
  type CatalogueDelta,
  type CatalogueSessionRow,
  type CatalogueSnapshotEnd,
  type CatalogueSnapshotPart,
  type CreditRecord,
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
  type TrunkErrorRecord,
  type TrunkHelloRecord,
  type TrunkReadyRecord,
  type TrunkRecord,
  type TrunkTerminalRecord
} from "./types.js";

const PING_INTERVAL_MS = 15_000;
const PONG_TIMEOUT_MS = 45_000;
const IDLE_LIVENESS_INTERVAL_MS = 5_000;
const KILL_WATCHDOG_INTERVAL_MS = 500;
const BACKOFF_BASE_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

const DEFINITIVE_AUTH_ERRORS = new Set([
  "unknown-enrolment",
  "enrolment-revoked",
  "not-provisioned",
  "record-expired",
  "missing-usage",
  "invalid-signature",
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
  close(reason?: string): void;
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
  | "auth-refused";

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
  /**
   * Q3/G8: whether the workstation's UTC clock qualified for this link, and
   * either the bound it obtained or the reason it was refused. Reported
   * locally only: the broker wire carries no clock field.
   */
  readonly clockQualified?: boolean;
  readonly utcErrorBoundMs?: number;
  readonly clockRefusalReason?: string;
  readonly clockSampledAt?: number;
}

export interface TrunkClientOptions {
  readonly root: string;
  /** Where `<configDir>/remote-control/share-allowlist.json` lives, if not the default. */
  readonly configDir?: string;
  readonly env: Readonly<Record<string, string | undefined>> | (() => Readonly<Record<string, string | undefined>>);
  readonly enrolment: TrunkEnrolment;
  readonly nodeKeyOptions?: NodeKeyOptions;
  readonly connector: TrunkConnector;
  readonly contract?: TrunkContractProvider;
  readonly clock: TrunkClock;
  readonly random?: () => number;
  readonly catalogue: TrunkCatalogueSource;
  readonly terminalConsumer?: TrunkTerminalConsumer;
  /**
   * BRIEF §8: the native host's authorization for every PTY effect, carried so
   * the consumer and the boundary share one object. Absent leaves the
   * terminal bridge on its fail-closed default.
   */
  readonly runnerAuthority?: RunnerAuthorityCheck;
  /**
   * BRIEF §7 / Q2: where the qualified clock sample is read at `ready` and on
   * every renewal. Production reads live `chronyc -n tracking`; this option is
   * the seam a test pins. `qualifiedClockSources` below is the older
   * synchronous seam and is still honoured.
   */
  readonly clockSampler?: QualifiedClockSampler;
  /**
   * BRIEF §7: the readings a qualified sample is built from, when the caller
   * holds them itself. Injectable so a test can pin a sample.
   */
  readonly qualifiedClockSources?: QualifiedNativeClockOptions;
  readonly onEnrolmentRevoked?: (enrolment: TrunkEnrolment) => void;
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
   * Where the durable runner authority lives (BRIEF §8). Defaults to the plain
   * `root`/`env` pair, which is what `remote up` uses.
   */
  readonly authorityStore?: RunnerAuthorityStoreOptions;
  /** Incarnation token of the runner that owns the slot, propagated into the durable authority. */
  readonly runnerIncarnation?: string;
}

export function linkStatusFilePath(root: string): string {
  return join(root, "remote-control", "link-status.json");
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
    clockQualified?: boolean;
    utcErrorBoundMs?: number;
    clockRefusalReason?: string;
    clockSampledAt?: number;
  } = {
    state: r["state"],
    updatedAt: r["updatedAt"]
  };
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
  if (typeof r["clockQualified"] === "boolean") {
    out.clockQualified = r["clockQualified"];
    // A bound and a refusal are alternatives, never a pair: the record cannot
    // claim a qualified clock with a refusal reason attached, nor an
    // unqualified one with a bound.
    if (r["clockQualified"] && typeof r["utcErrorBoundMs"] === "number" && Number.isSafeInteger(r["utcErrorBoundMs"])) {
      out.utcErrorBoundMs = r["utcErrorBoundMs"];
    }
    if (!r["clockQualified"] && typeof r["clockRefusalReason"] === "string") {
      out.clockRefusalReason = r["clockRefusalReason"];
    }
  }
  if (typeof r["clockSampledAt"] === "number" && Number.isFinite(r["clockSampledAt"])) {
    out.clockSampledAt = r["clockSampledAt"];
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

interface ActiveConnectionState {
  readonly id: number;
  handle: TrunkConnection | null;
  earlyOutboundQueue: Uint8Array[];
  closed: boolean;
  phase: "awaiting-hello" | "awaiting-ready" | "syncing" | "ready";
  /** Server-time reading of the last `hello`/`ready`, epoch milliseconds. */
  serverTimeMs: number;
  /** Boot time at which `serverTimeMs` was read; null when there is no usable reading. */
  serverTimeAnchorBootMs: number | null;
  expectedInboundSeq: number;
  outboundSeq: number;
  linkGeneration?: number;
  /** The generation authority `ready` bound this link to (BRIEF §4). */
  authority: GenerationAuthority | null;
  /** Monotone floor on the session hard deadline (BRIEF §4, §7). */
  hardDeadlineFloor: DeadlineFloor | null;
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
  /** Fires at the authority deadline this link is bound to (BRIEF §4, §7). */
  authorityDeadlineTimer: unknown;
  sync: SyncConnectionState | null;
  /**
   * Q4: the authority deadline this connection's published clock anchor was
   * projected for. A sample may replace the anchor only when the deadline
   * strictly advances; the same deadline keeps the sample it was matched to.
   */
  anchoredExpiresAtMs?: number;
  /** Discards a qualification that a newer `ready`/renewal overtook. */
  clockSeq: number;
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
  /**
   * Q2: the one sampler. Production runs live `chronyc -n tracking`; a caller
   * that injects a sampler (or the older synchronous sources) replaces it.
   */
  readonly #clockSampler: QualifiedClockSampler;
  /** false once a read has been refused, true once one qualified, null before any. */
  #clockQualified: boolean | null = null;

  constructor(options: TrunkClientOptions) {
    this.#opts = options;
    this.#protocolVersions = options.protocolVersions && options.protocolVersions.length > 0
      ? [...options.protocolVersions]
      : [TRUNK_PROTOCOL_VERSION];
    this.#random = options.random ?? Math.random;
    this.#clockSampler =
      options.clockSampler ??
      (options.qualifiedClockSources !== undefined
        ? { sample: async () => readQualifiedNativeClock(options.qualifiedClockSources) }
        : createChronyClockSampler());
  }

  getState(): string {
    return this.#state;
  }

  getLinkGeneration(): number | undefined {
    return this.#linkGeneration;
  }

  /**
   * BRIEF §8: the check the terminal bridge must ask before each PTY effect.
   *
   * REVUE DELTA PR #691 A: the identity this answers with is the one THIS
   * link's `ready` bound it to, not the one an operator supplied and not the
   * one currently on disk. Reading the record and asking it about itself can
   * only prove "a record exists": a record a concurrent `up` rewrote under a
   * foreign broker generation passes that check and describes a link this
   * process does not hold. `undefined` when `up` supplied none, and the
   * supplied check unwrapped until a `ready` has bound this connection, which
   * the bridge treats as deny-all.
   */
  getRunnerAuthority(): RunnerAuthorityCheck | undefined {
    const supplied = this.#opts.runnerAuthority;
    if (supplied === undefined) return undefined;
    const link = this.#activeConn;
    const bound = link !== null && !link.closed ? link.authority : null;
    if (bound === null) return supplied;
    const identity: RemoteRunnerAuthorityIds = {
      brokerGeneration: bound.brokerGeneration,
      bootId: bound.bootId,
      trunkId: bound.trunkId
    };
    return (request) => supplied(request, identity);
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
      this.#teardownConnection(conn, reason, { notifyLoss: false });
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

  /**
   * Where the durable runner authority lives. An explicit `authorityStore` wins;
   * otherwise it follows the NODE KEY (`nodeKeyOptions`, or this client's own
   * `configDir`/`env`), which is the same store the share gate and the runner
   * lock address. It must never fall back to a bare `{}`: that resolves to the
   * host's real `~/.config/h2a/remote-control`, where a test or a second runner
   * would fence the operator's live authority.
   */
  #authorityStoreOptions(): RunnerAuthorityStoreOptions {
    if (this.#opts.authorityStore !== undefined) return this.#opts.authorityStore;
    const nodeKeyOptions = this.#opts.nodeKeyOptions;
    if (nodeKeyOptions !== undefined) {
      return {
        ...(nodeKeyOptions.configDir !== undefined ? { configDir: nodeKeyOptions.configDir } : {}),
        env: nodeKeyOptions.env ?? this.#resolveEnv()
      };
    }
    return this.#exclusionsLocation();
  }

  /**
   * Fence the durable authority. Every way a link stops serving — supersede,
   * revocation, kill, auth refusal, the kill switch, a lost link or an expired
   * authority — must leave nothing readable behind it, or lane A would authorize
   * an effect under an authority this workstation no longer holds.
   */
  #fenceRunnerAuthority(): void {
    invalidateRunnerAuthority(this.#authorityStoreOptions());
  }

  /** Stop serving when the authority this link was bound to has passed. */
  #armAuthorityDeadline(conn: ActiveConnectionState, expiresAtMs: number): void {
    this.#clearAuthorityDeadline(conn);
    // An unreadable server clock leaves no time to serve.
    const delayMs = Math.max(0, expiresAtMs - (this.#serverClock(conn)?.serverNowMs ?? expiresAtMs));
    conn.authorityDeadlineTimer = this.#opts.clock.setTimeout(() => {
      conn.authorityDeadlineTimer = null;
      if (this.#activeConn !== conn || conn.closed) return;
      this.#fenceRunnerAuthority();
      this.#handleConnectionLoss(conn, "authority-expired", true);
    }, delayMs);
  }

  #clearAuthorityDeadline(conn: ActiveConnectionState): void {
    if (conn.authorityDeadlineTimer !== null) {
      this.#opts.clock.clearTimeout(conn.authorityDeadlineTimer);
      conn.authorityDeadlineTimer = null;
    }
  }

  /** The opt-in store this runner reads and revokes: the same one `on`/`off` use. */
  #exclusionsLocation(): { readonly configDir?: string; readonly env: Readonly<Record<string, string | undefined>> } {
    return {
      ...(this.#opts.configDir !== undefined ? { configDir: this.#opts.configDir } : {}),
      env: this.#resolveEnv()
    };
  }

  #checkPreConnectGuards(): { readonly ok: true; readonly env: Readonly<Record<string, string | undefined>> } | { readonly ok: false; readonly reason: string } {
    const env = this.#resolveEnv();
    if (!isRemoteControlEnabled(env)) {
      this.#clearReconnectTimer();
      // Remote control is off: nothing local may keep authorizing effects.
      this.#fenceRunnerAuthority();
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
      this.#fenceRunnerAuthority();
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
      this.#fenceRunnerAuthority();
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
      serverTimeMs: 0,
      serverTimeAnchorBootMs: null,
      expectedInboundSeq: 1,
      outboundSeq: 0,
      authority: null,
      hardDeadlineFloor: null,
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
      authorityDeadlineTimer: null,
      sync: null,
      clockSeq: 0,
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
      try {
        handle.close("closed-during-open");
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
    // `partial` may carry an `s` (a prepared record, or a caller that copied a
    // wire template): the stream counter is owned by the connection, so it
    // always overwrites the caller's value. Keeping it at the end is what makes
    // `s` the dispatch sequence the peer validates, never a record's own field.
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
    // The `ready` deadlines are stamped in SERVER time, so the first moment we
    // read the server's clock is the anchor for the whole connection: a
    // handshake that takes three seconds is three seconds of the authority
    // consumed, never three seconds granted.
    this.#readServerClock(conn, hello.serverTime);
    const authPayload: TrunkAuthPayload = {
      nonce: hello.nonce,
      meshId: hello.meshId,
      endpoint: hello.endpoint,
      tenantId: hello.tenantId,
      serverTime: hello.serverTime,
      nodeId: this.#opts.enrolment.nodeId,
      enrolmentRef: this.#opts.enrolment.enrolmentRef,
      protocolVersions: [...this.#protocolVersions],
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
      clientTime,
      signature
    });
  }

  #handleHandshakeError(conn: ActiveConnectionState, err: TrunkErrorRecord): void {
    const code = err.code;
    this.#teardownConnection(conn, code, { notifyLoss: false });
    if (code === "handshake_busy") {
      this.#state = "handshake-busy";
      this.#persistStatus({
        state: "handshake-busy",
        reason: code,
        updatedAt: this.#opts.clock.now()
      });
      const retryDelay = Math.max(BACKOFF_MIN_MS, err.retryAfterMs ?? 60_000);
      this.#scheduleReconnectWithDelay(retryDelay);
      return;
    }
    if (!err.retryable || DEFINITIVE_AUTH_ERRORS.has(code)) {
      const at = this.#opts.clock.now();
      this.#terminalStopped = true;
      this.#clearReconnectTimer();
      // The broker no longer accepts this workstation's authority: fence the
      // durable authority so nothing local keeps authorizing effects for it.
      this.#fenceRunnerAuthority();
      this.#state = "auth-refused";
      this.#persistStatus({
        state: "auth-refused",
        reason: code,
        updatedAt: at
      });
      this.#emitAudit({ kind: "auth-refused", reason: code });
      this.#opts.terminalConsumer?.onLinkTerminated?.({ cause: "auth-refused", at });
      return;
    }
    this.#scheduleReconnectBackoff();
  }

  #handleReady(conn: ActiveConnectionState, ready: TrunkReadyRecord): void {
    // BRIEF §4: a `ready` is only usable if it names the generation authority
    // it serves under and that authority is still live in SERVER time. There is
    // no permissive fallback: a broker that omits the fields cannot authorize
    // effects on this workstation, so the link closes instead of running
    // unbounded.
    //
    // The stamp is READ BEFORE it is judged. Judging first would measure the
    // deadlines against the reading left over from `hello`, and could accept a
    // `ready` that its own `serverTime` already shows as expired.
    const readyServerTimeMs = Date.parse(ready.serverTime);
    if (!Number.isFinite(readyServerTimeMs)) {
      this.#closeProtocolError(conn, "sync-state-invalid");
      return;
    }
    this.#readServerClock(conn, readyServerTimeMs);
    const server = this.#serverClock(conn);
    if (server === null) {
      this.#closeProtocolError(conn, "authority-unavailable");
      return;
    }
    const parse = parseReadyGenerationAuthority(ready, server.serverNowMs);
    if (!parse.ok) {
      this.#closeProtocolError(conn, parse.reason);
      return;
    }
    conn.authority = parse.authority;
    conn.hardDeadlineFloor = createDeadlineFloor(parse.hardExpiresAtMs);
    // The durable authority lane A checks at the native boundary must speak the
    // same identity this link was just bound to. A record the boundary cannot
    // read is a refusal, not a link that merely logs and runs on.
    const boundExpiresAtMs = Math.min(parse.authority.authorityExpiresAtMs, conn.hardDeadlineFloor.current());
    const published = publishRunnerAuthority({
      ...this.#authorityStoreOptions(),
      ...(this.#opts.runnerIncarnation !== undefined ? { runnerIncarnation: this.#opts.runnerIncarnation } : {}),
      brokerGeneration: parse.authority.brokerGeneration,
      bootId: parse.authority.bootId,
      trunkId: parse.authority.trunkId,
      authorityExpiresAtMs: boundExpiresAtMs,
      // The deadline is a SERVER stamp, so the calibration anchor stored with
      // it is the server reading of this same `ready`, with the boot reading it
      // was derived from: a second one would add the gap to the deadline.
      serverNowMs: Math.round(server.serverNowMs),
      readBootMs: () => server.bootMs,
      now: () => this.#opts.clock.now()
    });
    if (published.state !== "valid") {
      this.#closeProtocolError(conn, published.reason);
      return;
    }
    // BRIEF §7 / Q2-Q4: this `ready` establishes a NEW authority, so its clock
    // qualification is taken now and replaces whatever a previous authority
    // left behind. A host that cannot qualify its clock still opens the link:
    // the brief bounds EFFECTS on the qualified clock, and refusing the
    // handshake would make the workstation unserviceable without ever
    // reporting why. The anchor is cleared in that case (G10).
    conn.anchoredExpiresAtMs = undefined;
    void this.#qualifyClock(conn, boundExpiresAtMs, true).catch(() => undefined);
    // The link may not outlive the authority it was bound to: the deadline the
    // broker stamped is a bound on serving, not a hint.
    this.#armAuthorityDeadline(conn, boundExpiresAtMs);
    conn.credit = new TrunkCreditManager({
      maxWindowRecords: MAX_CREDIT_WINDOW_RECORDS,
      maxWindowBytes: MAX_CREDIT_WINDOW_BYTES
    });
    conn.credit.openChannel(1);

    conn.phase = "syncing";
    conn.linkGeneration = ready.linkGeneration;
    conn.lastPongAt = this.#opts.clock.now();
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
      updatedAt: this.#opts.clock.now()
    });
    this.#startLiveTimers(conn);
    this.#armSyncDeadline(conn);
  }

  /**
   * The server's clock, as this connection currently reads it (BRIEF §4, §7).
   *
   * `serverTimeAnchorBootMs` holds the BOOT time at which the last server stamp
   * was read, next to `serverTimeMs` which holds what the server said then. The
   * server time is therefore assumed to advance at the same rate as the boot
   * clock, and a handshake that spends three seconds in flight consumes three
   * seconds of the authority instead of granting them: the workstation cannot
   * be made to believe it has more time than the broker left it.
   *
   * Boot time, not the wall clock: a wall step back would extend the authority
   * and a step forward would end a healthy link. It also counts suspend, which
   * `performance.now()` does not.
   *
   * `null` means the server time cannot be told: no stamp was read, or the boot
   * clock is unreadable or went backwards. Every caller fails closed on it.
   */
  #serverClock(conn: ActiveConnectionState): { readonly serverNowMs: number; readonly bootMs: number } | null {
    const bootMs = readBootMs(this.#authorityStoreOptions());
    const anchorBootMs = conn.serverTimeAnchorBootMs;
    if (bootMs === null || anchorBootMs === null || bootMs < anchorBootMs) return null;
    return { serverNowMs: conn.serverTimeMs + (bootMs - anchorBootMs), bootMs };
  }

  /**
   * Record a server timestamp the broker just sent and re-anchor the
   * connection on it. `hello` carries epoch milliseconds and `ready` an
   * ISO-8601 UTC string, so both shapes are accepted.
   *
   * Three bounds, all fail-closed:
   *
   * 1. An UNREADABLE stamp changes nothing. Re-anchoring on a stamp we could
   *    not parse would move `serverTimeAnchorBootMs` to now while keeping the
   *    old `serverTimeMs`, making the reading fall back by everything elapsed.
   * 2. The reading never moves backwards. A broker that restarts and reports an
   *    earlier time would otherwise buy the link that much extra life; the
   *    authority deadline is measured against this reading, so it is clamped to
   *    what we have already seen.
   * 3. A held reading the boot clock can no longer carry forward is dropped, not
   *    replaced: the new stamp could not be clamped against it.
   */
  #readServerClock(conn: ActiveConnectionState, serverTime: number | string): void {
    const parsed = typeof serverTime === "number" ? serverTime : Date.parse(serverTime);
    if (!Number.isFinite(parsed)) return;
    // Clamp only against a reading we already hold: an unanchored connection has
    // no server reading to protect.
    if (conn.serverTimeAnchorBootMs === null) {
      conn.serverTimeMs = parsed;
      conn.serverTimeAnchorBootMs = readBootMs(this.#authorityStoreOptions());
      return;
    }
    const held = this.#serverClock(conn);
    conn.serverTimeMs = Math.max(held?.serverNowMs ?? parsed, parsed);
    conn.serverTimeAnchorBootMs = held?.bootMs ?? null;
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
        this.#sendRecord(conn, { t: "pong", ch: 0, at: rec.at });
        return;
      case "pong":
        conn.lastPongAt = this.#opts.clock.now();
        this.#reschedulePongTimer(conn);
        return;
      case "superseded":
        this.#handleTerminalCause(conn, "superseded", rec.reason ?? "superseded");
        return;
      case "revoked":
        this.#handleTerminalCause(conn, "revoked", rec.reason ?? "revoked");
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
        case "authority.renew":
          this.#handleAuthorityRenew(conn, rec);
          return;
        case "ping":
          this.#sendRecord(conn, { t: "pong", ch: 0, at: rec.at });
          return;
        case "pong":
          conn.lastPongAt = this.#opts.clock.now();
          this.#reschedulePongTimer(conn);
          return;
        case "superseded":
          this.#handleTerminalCause(conn, "superseded", rec.reason ?? "superseded");
          return;
        case "revoked":
          this.#handleTerminalCause(conn, "revoked", rec.reason ?? "revoked");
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

  #handleAuthorityRenew(conn: ActiveConnectionState, rec: AuthorityRenewRecord): void {
    if (!conn.authority || !conn.hardDeadlineFloor) {
      this.#closeProtocolError(conn, "authority-unavailable");
      return;
    }
    const server = this.#serverClock(conn);
    if (server === null) {
      this.#closeProtocolError(conn, "authority-unavailable");
      return;
    }
    const hardExpiresAtMs = conn.hardDeadlineFloor.current();
    const checked = checkAuthorityRenewal(conn.authority, rec, server.serverNowMs, hardExpiresAtMs);
    if (!checked.ok) {
      this.#closeProtocolError(conn, checked.reason);
      return;
    }
    const boundExpiresAtMs = Math.min(checked.authority.authorityExpiresAtMs, hardExpiresAtMs);
    const published = publishRunnerAuthority({
      ...this.#authorityStoreOptions(),
      ...(this.#opts.runnerIncarnation !== undefined ? { runnerIncarnation: this.#opts.runnerIncarnation } : {}),
      brokerGeneration: checked.authority.brokerGeneration,
      bootId: checked.authority.bootId,
      trunkId: checked.authority.trunkId,
      authorityExpiresAtMs: boundExpiresAtMs,
      serverNowMs: Math.round(server.serverNowMs),
      readBootMs: () => server.bootMs,
      now: () => this.#opts.clock.now()
    });
    if (published.state !== "valid") {
      this.#closeProtocolError(conn, published.reason);
      return;
    }
    conn.authority = checked.authority;
    this.#armAuthorityDeadline(conn, boundExpiresAtMs);
    // Q4/G11: each renewal projects its OWN deadline from its OWN sample, which
    // is what lets a multi-hour session survive the 0.2 % rate guard. The
    // anchor moves only when the deadline strictly advances.
    void this.#qualifyClock(conn, boundExpiresAtMs).catch(() => undefined);
  }

  /**
   * Q2-Q4: qualify the workstation's UTC clock for one authority deadline and
   * publish what it means for this link.
   *
   * Three outcomes, all reported and none of them a throw:
   *
   * - REFUSED: the previously published anchor is removed (G10, "no stale
   *   anchor"), so the native boundary stops authorizing on a sample taken for
   *   another authority. The link stays open observe-only.
   * - QUALIFIED for a strictly newer deadline: that sample becomes the anchor,
   *   and the boundary projects this deadline's boot bound from it.
   * - QUALIFIED for the same or an older deadline: the anchor is left ALONE
   *   (Q4.1). Re-projecting one deadline from a later sample with a smaller
   *   bound would push the deadline later, which is the extension the ruling
   *   forbids.
   *
   * REVUE Q4 also asks for the anchor to be written BEFORE the runner-authority
   * record for the same deadline. The record has to be durable synchronously,
   * when the frame is handled, while a sample is bounded by `chronyc`'s 500 ms,
   * so the anchor is written after it — and the ORDER is made irrelevant rather
   * than assumed: both files name the same deadline and the same broker
   * identity, and the gate refuses on either mismatch. Whichever write lands
   * first, a crash between the two leaves the boundary refusing.
   */
  async #qualifyClock(conn: ActiveConnectionState, expiresAtMs: number, ready = false): Promise<void> {
    const seq = ++conn.clockSeq;
    // A `ready` establishes a new authority, so its bound is never taken from a
    // sample cached for the previous one.
    const result = await this.#clockSampler.sample(ready ? { fresh: true } : undefined);
    // A newer handshake or renewal owns the answer now, and a closed link has
    // no state left to publish.
    if (conn.closed || this.#activeConn !== conn || conn.clockSeq !== seq) return;
    // REVUE Q2: samples are published in authority-deadline order. An answer for
    // a deadline already behind the published one describes the past: it can
    // neither move the anchor nor report a state the boundary is not judging.
    if (conn.anchoredExpiresAtMs !== undefined && expiresAtMs < conn.anchoredExpiresAtMs) return;
    const at = this.#opts.clock.now();
    if (!result.ok) {
      clearQualifiedClockAnchor({ root: this.#opts.root });
      conn.anchoredExpiresAtMs = undefined;
      this.#persistStatus({ clockQualified: false, clockRefusalReason: result.reason, clockSampledAt: at, updatedAt: at });
      this.#noteClockQualification(false, result.reason, conn, ready);
      return;
    }
    if (conn.anchoredExpiresAtMs === undefined || expiresAtMs > conn.anchoredExpiresAtMs) {
      const bootDeadlineMs = localBootDeadline(result.sample, expiresAtMs);
      const published = conn.authority;
      if (bootDeadlineMs === null || published === null) {
        // Without a projection there is no bound to store, and without an
        // authority there is no identity to store it under.
        clearQualifiedClockAnchor({ root: this.#opts.root });
        conn.anchoredExpiresAtMs = undefined;
        this.#persistStatus({
          clockQualified: false,
          clockRefusalReason: "clock-anchor-invalid",
          clockSampledAt: at,
          updatedAt: at
        });
        this.#noteClockQualification(false, "clock-anchor-invalid", conn, ready);
        return;
      }
      const stored = publishQualifiedClockAnchor({
        root: this.#opts.root,
        // REVUE Q4: one record, one rename. The sample, the deadline it was
        // taken for, the boot bound projected from it, and the broker identity
        // that deadline belongs to land together, so the boundary can refuse a
        // mismatch instead of pairing halves that never belonged together.
        anchor: {
          sample: result.sample,
          boundExpiresAtMs: expiresAtMs,
          bootDeadlineMs,
          brokerGeneration: published.brokerGeneration,
          bootId: published.bootId,
          trunkId: published.trunkId
        },
        replace: true
      });
      if (stored.ok) {
        conn.anchoredExpiresAtMs = expiresAtMs;
      } else {
        // An unwritable anchor store is not a qualified clock either: the
        // boundary reads the same store and refuses on it. The anchor left
        // behind is cleared first, so a sample taken for an EARLIER deadline
        // can never be projected onto this one.
        clearQualifiedClockAnchor({ root: this.#opts.root });
        conn.anchoredExpiresAtMs = undefined;
        this.#persistStatus({
          clockQualified: false,
          clockRefusalReason: "clock-anchor-unavailable",
          clockSampledAt: at,
          updatedAt: at
        });
        this.#noteClockQualification(false, "clock-anchor-unavailable", conn, ready);
        return;
      }
    }
    this.#persistStatus({
      clockQualified: true,
      utcErrorBoundMs: result.sample.utcErrorBoundMs,
      clockSampledAt: result.sample.utcMs,
      updatedAt: at
    });
    this.#noteClockQualification(true, `bound=${result.sample.utcErrorBoundMs}ms`, conn, ready);
  }

  /**
   * G8/Q3 (REVUE Q3): the local audit trail of the clock's qualification. The
   * event fires for a `ready` and for a STATE CHANGE — never once per renewal,
   * because the broker renews every 2 s and an unqualified clock would then
   * write ~1 800 events an hour for as long as NTP stays down. `link-status.json`
   * always carries the current qualification, so nothing is lost by not
   * repeating it here.
   */
  #noteClockQualification(qualified: boolean, reason: string, conn: ActiveConnectionState, ready = false): void {
    const previous = this.#clockQualified;
    this.#clockQualified = qualified;
    if (!qualified) {
      if (ready || previous !== false) {
        this.#emitAudit({ kind: "clock-unqualified", reason, linkGeneration: conn.linkGeneration });
      }
      return;
    }
    if (ready || previous !== true) {
      this.#emitAudit({ kind: "clock-qualified", reason, linkGeneration: conn.linkGeneration });
    }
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
          this.#teardownConnection(conn, "remote-control-disabled", { notifyLoss: false });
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
    this.#clearAuthorityDeadline(conn);
    this.#stopIdleLiveness(conn);
  }

  #handleTerminalCause(conn: ActiveConnectionState, state: "superseded" | "revoked" | "killed" | "stopped", reason: string): void {
    this.#terminalStopped = true;
    this.#clearReconnectTimer();
    // Every terminal cause ends this runner's authority: a superseded link
    // serves another runner's trunk now, a revoked or killed one must never act
    // again. Fence before the teardown so no effect races the removal.
    this.#fenceRunnerAuthority();

    // BRIEF r4 §9: commit the durable flag, then the deny, and answer `bye`
    // only once both are confirmed. A failure at either step sends nothing:
    // the workstation closes fail-closed rather than claiming a killed state
    // it could not persist or enforce.
    let kill: RemoteControlDurableKillResult | undefined;
    if (state === "killed") {
      kill = remoteControlDurableKill(this.#opts.root, this.#exclusionsLocation());
      if (kill.ok && !conn.closed) {
        this.#sendRecord(conn, { v: TRUNK_PROTOCOL_VERSION, ...kill.bye });
        this.#emitAudit({ kind: "kill-bye", reason, linkGeneration: conn.linkGeneration });
      } else if (!kill.ok) {
        this.#emitAudit({
          kind: "kill-unconfirmed",
          reason: kill.reason,
          linkGeneration: conn.linkGeneration
        });
      }
    }

    this.#teardownConnection(conn, reason, { notifyLoss: false });
    this.#state = state;

    if (state === "revoked") {
      this.#opts.onEnrolmentRevoked?.(this.#opts.enrolment);
    }

    const at = this.#opts.clock.now();
    this.#persistStatus({
      state,
      reason,
      ...(conn.linkGeneration !== undefined ? { linkGeneration: conn.linkGeneration } : {}),
      updatedAt: at
    });
    this.#emitAudit({ kind: `link-${state}`, reason, linkGeneration: conn.linkGeneration });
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

  #teardownConnection(conn: ActiveConnectionState, reason: string, options: { notifyLoss: boolean }): void {
    if (conn.closed) return;
    conn.closed = true;
    this.#clearConnectionTimers(conn);
    // A link that was bound to an authority leaves nothing readable behind it,
    // whichever way it ended: superseded, revoked, killed, auth-refused, the
    // kill switch, or a lost transport. The next `ready` republishes.
    if (conn.authority !== null) {
      this.#fenceRunnerAuthority();
      conn.authority = null;
    }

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
        conn.handle.close(reason);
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
    this.#teardownConnection(conn, reason, { notifyLoss: wasReady });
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

  #emitAudit(fields: { readonly kind: string; readonly instanceId?: string; readonly fingerprint?: string; readonly reason?: string; readonly linkGeneration?: number }): void {
    this.#opts.onAudit?.({
      kind: fields.kind,
      at: this.#opts.clock.now(),
      meshId: this.#opts.enrolment.meshId,
      tenantId: this.#opts.enrolment.tenantId,
      enrolmentRef: this.#opts.enrolment.enrolmentRef,
      ...(fields.instanceId !== undefined ? { instanceId: fields.instanceId } : {}),
      ...(fields.fingerprint !== undefined ? { fingerprint: fields.fingerprint } : {}),
      ...(fields.reason !== undefined ? { reason: fields.reason } : {}),
      ...(fields.linkGeneration !== undefined ? { linkGeneration: fields.linkGeneration } : {})
    });
  }

  #emitLinkEvent(ev: { readonly kind: string; readonly at: number; readonly linkGeneration?: number; readonly reason?: string; readonly outageMs?: number }): void {
    this.#opts.onLinkEvent?.(ev);
  }
}
