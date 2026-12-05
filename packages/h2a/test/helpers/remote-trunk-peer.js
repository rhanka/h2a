/**
 * TEST-ONLY simulated binary trunk peer, simulated contract provider,
 * controllable virtual clock, and LH-06 catalogue double (LH-07).
 *
 * Lives exclusively under `packages/h2a/test/helpers/`, outside `dist/`.
 * Enforces both `H2A_REMOTE_CONTROL=1` and `H2A_TEST_FAKES=1` before opening
 * any link. Never signs auth or instance-bind responses on behalf of the client;
 * observes and decodes raw binary frames sent over the in-memory transport.
 */

import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { isRemoteControlEnabled, REMOTE_CONTROL_DISABLED_REASON } from "../../dist/runtime/remote-agent/flag.js";
import {
  CATALOGUE_DELTA_MAX_ENTRIES,
  CATALOGUE_MAX_ROWS,
  CATALOGUE_PART_MAX_ROWS,
  CATALOGUE_SNAPSHOT_MAX_BYTES,
  CATALOGUE_SNAPSHOT_MAX_PARTS,
  TRUNK_PROTOCOL_VERSION,
  TRUNK_RECORD_MAX_BYTES,
  TRUNK_TERMINAL_TEXT_MAX_BYTES,
  canonicalTrunkJson,
  isTrunkClientMeta,
  isTrunkRecord,
  verifyTrunkAuthPayload
} from "../../dist/runtime/remote-agent/types.js";
import { isWireInstanceId, wireInstanceId } from "../../dist/runtime/remote-agent/wire-ids.js";
import { ENROLMENT_LIFECYCLE_DEFAULTS, FakeTrunkEndpoint, WET2_TEXT_HASH } from "./remote-trunk-fakes.js";

function toWireInstanceId(value) {
  return isWireInstanceId(value) ? value : wireInstanceId(value);
}

export const PINNED_WET2_TEXT_HASH = WET2_TEXT_HASH;
const TEST_FAKES_ENV = "H2A_TEST_FAKES";
const FAKES_SEALED_REASON = "fakes-sealed";
const CHALLENGE_TTL_MS = 60_000;
const REVOKED_REASONS = new Set(["proven-custody", "revoked"]);
const ENROL_LIFECYCLE_KINDS = new Set(["expiry-warning", "step-up-required", "step-up-cleared", "hard-expired"]);
// WET-2.2 clause 17: how long a registered link has to answer the probe.
const PROBE_WAIT_MS = 2_000;
const ENROLMENT_LIFECYCLE_FIELDS = ["hardExpiresAt", "refreshExpiresAt", "refreshIntervalMs", "stepUpRequired", "expiryWarningDays"];
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function assertPeerSealed(env) {
  if (!isRemoteControlEnabled(env)) return { ok: false, reason: REMOTE_CONTROL_DISABLED_REASON };
  if (env[TEST_FAKES_ENV] !== "1") return { ok: false, reason: FAKES_SEALED_REASON };
  return { ok: true };
}

function rawEd25519PublicKeyToKeyObject(rawB64) {
  const raw = Buffer.from(rawB64, "base64");
  if (raw.length !== 32) return null;
  const der = Buffer.concat([ED25519_SPKI_PREFIX, raw]);
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function computeExpectedWET2Fingerprint(raw32Bytes) {
  const hash10 = createHash("sha256").update(raw32Bytes).digest().subarray(0, 10);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of hash10) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}`;
}

export class FakeClock {
  #now;
  #nextId = 1;
  #timers = new Map();

  constructor(startMs = 1_700_000_000_000) {
    this.#now = startMs;
  }

  now() {
    return this.#now;
  }

  setTimeout(fn, ms) {
    const id = this.#nextId++;
    const delay = Number.isFinite(ms) ? Math.max(0, Math.floor(ms)) : 0;
    this.#timers.set(id, { id, at: this.#now + delay, fn });
    return id;
  }

  clearTimeout(handle) {
    this.#timers.delete(handle);
  }

  pendingTimerCount() {
    return this.#timers.size;
  }

  nextTimerDelayMs() {
    let min = Infinity;
    for (const timer of this.#timers.values()) {
      if (timer.at < min) min = timer.at;
    }
    return min === Infinity ? null : Math.max(0, min - this.#now);
  }

  advance(ms) {
    const target = this.#now + ms;
    while (true) {
      let earliest = null;
      for (const timer of this.#timers.values()) {
        if (timer.at <= target) {
          if (!earliest || timer.at < earliest.at || (timer.at === earliest.at && timer.id < earliest.id)) {
            earliest = timer;
          }
        }
      }
      if (!earliest) break;
      this.#timers.delete(earliest.id);
      this.#now = earliest.at;
      earliest.fn();
    }
    this.#now = target;
  }
}

function applyRevokedToRow(row, revokedIds) {
  if (!revokedIds || revokedIds.size === 0) return row;
  const origin = row.instanceId ?? row.instance;
  if (origin && revokedIds.has(origin)) {
    return { ...row, instanceId: origin, instanceStatus: "revoked" };
  }
  return row;
}

export function provisionalWireRow(row) {
  const out = { sid: row.sessionId };
  if (row.instanceId !== undefined) out.instanceId = row.instanceId;
  if (row.instanceStatus !== undefined) out.instanceStatus = row.instanceStatus;
  if (row.host !== undefined) out.cliHost = row.host;
  if (row.name !== undefined) out.name = row.name;
  if (row.workspaceLabel !== undefined) out.workspaceLabel = row.workspaceLabel;
  if (row.startedAt !== undefined) out.startedAt = row.startedAt;
  if (row.heartbeatAt !== undefined) out.heartbeatAt = row.heartbeatAt;
  if (row.workStatus !== undefined) out.workStatus = row.workStatus;
  if (row.hostKind !== undefined) out.terminalHost = row.hostKind;
  out.operable = Boolean(row.operable);
  if (row.excluded === true) out.excluded = true;
  return out;
}

export function createSimulatedTrunkContractProvider(options = {}) {
  const maxCatalogueRecordBytes = options.maxCatalogueRecordBytes ?? 8192;
  const maxSignallingRecordBytes = options.maxSignallingRecordBytes ?? 8192;
  const maxTermOutRawBytes = options.maxTermOutRawBytes ?? TRUNK_TERMINAL_TEXT_MAX_BYTES;
  const maxRecordBytes = options.maxRecordBytes ?? TRUNK_RECORD_MAX_BYTES;
  const wet2TextHash = options.wet2TextHash ?? PINNED_WET2_TEXT_HASH;
  if (wet2TextHash !== PINNED_WET2_TEXT_HASH) {
    throw new Error(`wet2TextHash-mismatch: expected ${PINNED_WET2_TEXT_HASH}, got ${wet2TextHash}`);
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });

  function measureJcsBytes(record) {
    return Buffer.byteLength(canonicalTrunkJson(record), "utf8");
  }

  function validateRecordLimits(record, bodyByteLength) {
    if (bodyByteLength < 1 || bodyByteLength > maxRecordBytes) {
      return { ok: false, code: "record-size-out-of-bounds" };
    }
    if (record.t === "cat.snapshot") {
      if (bodyByteLength > maxCatalogueRecordBytes) {
        return { ok: false, code: "catalogue-record-too-large" };
      }
      return { ok: false, code: "legacy-monolithic-snapshot" };
    }
    if (
      record.t === "cat.snapshot.part" ||
      record.t === "cat.snapshot.end" ||
      record.t === "cat.delta"
    ) {
      if (bodyByteLength > maxCatalogueRecordBytes) {
        return { ok: false, code: "catalogue-record-too-large" };
      }
    } else if (record.t === "term.out") {
      if (typeof record.dataB64 !== "string") {
        return { ok: false, code: "invalid-term-out" };
      }
      const rawBytes = Buffer.from(record.dataB64, "base64").byteLength;
      if (rawBytes > maxTermOutRawBytes) {
        return { ok: false, code: "term-out-too-large" };
      }
    } else {
      if (bodyByteLength > maxSignallingRecordBytes) {
        return { ok: false, code: "signalling-record-too-large" };
      }
    }
    return { ok: true };
  }

  function encodeFrame(record) {
    const bodyStr = canonicalTrunkJson(record);
    const body = Buffer.from(bodyStr, "utf8");
    const limitCheck = validateRecordLimits(record, body.byteLength);
    if (!limitCheck.ok) {
      throw new Error(`encodeFrame rejected: ${limitCheck.code}`);
    }
    const frame = Buffer.allocUnsafe(4 + body.byteLength);
    frame.writeUInt32BE(body.byteLength, 0);
    body.copy(frame, 4);
    return frame;
  }

  function decodeFrame(frame) {
    if (!(frame instanceof Uint8Array)) {
      return { ok: false, code: "text-frame-not-allowed" };
    }
    if (frame.byteLength < 4) {
      return { ok: false, code: "truncated-frame" };
    }
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const declaredLen = view.getUint32(0, false);
    if (declaredLen < 1 || declaredLen > maxRecordBytes) {
      return { ok: false, code: "invalid-frame-length" };
    }
    if (declaredLen !== frame.byteLength - 4) {
      return { ok: false, code: declaredLen > frame.byteLength - 4 ? "truncated-frame" : "multiple-records-in-frame" };
    }
    let text;
    try {
      text = decoder.decode(frame.subarray(4));
    } catch {
      return { ok: false, code: "invalid-utf8" };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, code: "invalid-json" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, code: "invalid-record-object" };
    }
    const limitCheck = validateRecordLimits(parsed, declaredLen);
    if (!limitCheck.ok) return limitCheck;
    return { ok: true, record: parsed, encodedBodyBytes: declaredLen };
  }

  function canonicalAuthBytes(payload) {
    const obj = {
      nonce: payload.nonce,
      meshId: payload.meshId,
      endpoint: payload.endpoint,
      tenantId: payload.tenantId,
      serverTime: payload.serverTime,
      nodeId: payload.nodeId,
      enrolmentRef: payload.enrolmentRef,
      protocolVersions: payload.protocolVersions,
      clientMeta: payload.clientMeta,
      clientTime: payload.clientTime
    };
    return Buffer.from(canonicalTrunkJson(obj), "utf8");
  }

  function canonicalInstanceBindBytes(payload) {
    const obj = {
      meshId: payload.meshId,
      endpoint: payload.endpoint,
      tenantId: payload.tenantId,
      enrolmentRef: payload.enrolmentRef,
      nodeId: payload.nodeId,
      instanceId: payload.instanceId,
      instancePublicKey: payload.instancePublicKey,
      bindNonce: payload.bindNonce
    };
    return Buffer.from(canonicalTrunkJson(obj), "utf8");
  }

  function canonicalStateRecordBytes(record) {
    return Buffer.from(canonicalTrunkJson(record), "utf8");
  }

  function buildSnapshotPages(wireRows) {
    const pages = [];
    let offset = 0;
    while (offset < wireRows.length) {
      const batch = [];
      while (offset < wireRows.length && batch.length < CATALOGUE_PART_MAX_ROWS) {
        const candidate = {
          v: TRUNK_PROTOCOL_VERSION,
          t: "cat.snapshot.part",
          ch: 1,
          s: 1,
          catSeq: 1,
          nodeId: "node",
          snapId: "snap",
          part: pages.length,
          rows: [...batch, wireRows[offset]]
        };
        if (batch.length > 0 && measureJcsBytes(candidate) > maxCatalogueRecordBytes) {
          break;
        }
        batch.push(wireRows[offset]);
        offset += 1;
      }
      pages.push(batch);
    }
    return pages;
  }

  function planCatalogueSnapshot(request) {
    const wireRows = (request.rows ?? []).map((r) => provisionalWireRow(r));
    const truncatedRows = request.truncatedRows ?? 0;
    const pages = buildSnapshotPages(wireRows);
    let totalEncodedBytes = 0;
    for (let i = 0; i < pages.length; i += 1) {
      const partRec = {
        v: TRUNK_PROTOCOL_VERSION,
        t: "cat.snapshot.part",
        ch: 1,
        s: i + 1,
        catSeq: i + 1,
        nodeId: request.nodeId,
        snapId: request.snapId,
        part: i,
        rows: pages[i]
      };
      totalEncodedBytes += measureJcsBytes(partRec);
    }
    const endRec = {
      v: TRUNK_PROTOCOL_VERSION,
      t: "cat.snapshot.end",
      ch: 1,
      s: pages.length + 1,
      catSeq: pages.length + 1,
      nodeId: request.nodeId,
      snapId: request.snapId,
      partCount: pages.length,
      totalRows: wireRows.length,
      truncatedRows
    };
    totalEncodedBytes += measureJcsBytes(endRec);
    return { partCount: pages.length, totalEncodedBytes };
  }

  function prepareNextCatalogueRecord(request) {
    const { mode, nodeId, nextCatSeq, nextSeq, cursor } = request;
    if (mode === "snapshot") {
      if (cursor?.phase === "done") return null;
      const wireRows = cursor?.wireRows ?? (request.rows ?? []).map((r) => provisionalWireRow(r));
      const pages = cursor?.pages ?? buildSnapshotPages(wireRows);
      const partIndex = cursor?.partIndex ?? 0;

      if (partIndex < pages.length) {
        const record = {
          v: TRUNK_PROTOCOL_VERSION,
          t: "cat.snapshot.part",
          ch: 1,
          s: nextSeq,
          catSeq: nextCatSeq,
          nodeId,
          snapId: request.snapId,
          part: partIndex,
          rows: pages[partIndex]
        };
        const encodedBytes = measureJcsBytes(record);
        if (encodedBytes > maxCatalogueRecordBytes) {
          throw new Error(`catalogue-record-too-large: ${encodedBytes}`);
        }
        return {
          record,
          encodedBytes,
          nextCursor: {
            phase: partIndex + 1 < pages.length ? "part" : "end",
            partIndex: partIndex + 1,
            wireRows,
            pages
          }
        };
      }

      const endRecord = {
        v: TRUNK_PROTOCOL_VERSION,
        t: "cat.snapshot.end",
        ch: 1,
        s: nextSeq,
        catSeq: nextCatSeq,
        nodeId,
        snapId: request.snapId,
        partCount: pages.length,
        totalRows: wireRows.length,
        truncatedRows: request.truncatedRows ?? 0
      };
      const encodedBytes = measureJcsBytes(endRecord);
      if (encodedBytes > maxCatalogueRecordBytes) {
        throw new Error(`catalogue-record-too-large: ${encodedBytes}`);
      }
      return {
        record: endRecord,
        encodedBytes,
        nextCursor: null
      };
    }

    // mode === "delta": removes BEFORE upserts, <= 16 total entries and <= maxCatalogueRecordBytes
    const removesLeft = cursor ? [...cursor.removesLeft] : [...(request.removes ?? [])];
    const upsertsLeft = cursor
      ? [...cursor.upsertsLeft]
      : (request.upserts ?? []).map((r) => provisionalWireRow(r));
    if (removesLeft.length === 0 && upsertsLeft.length === 0) {
      return null;
    }

    const chosenRemoves = [];
    const chosenUpserts = [];
    const buildDeltaCandidate = (r, u) => ({
      v: TRUNK_PROTOCOL_VERSION,
      t: "cat.delta",
      ch: 1,
      s: nextSeq,
      catSeq: nextCatSeq,
      nodeId,
      upserts: u,
      removes: r
    });

    while (
      removesLeft.length > 0 &&
      chosenRemoves.length + chosenUpserts.length < CATALOGUE_DELTA_MAX_ENTRIES
    ) {
      const next = removesLeft[0];
      if (measureJcsBytes(buildDeltaCandidate([...chosenRemoves, next], chosenUpserts)) <= maxCatalogueRecordBytes) {
        chosenRemoves.push(removesLeft.shift());
      } else {
        break;
      }
    }
    if (removesLeft.length === 0) {
      while (
        upsertsLeft.length > 0 &&
        chosenRemoves.length + chosenUpserts.length < CATALOGUE_DELTA_MAX_ENTRIES
      ) {
        const next = upsertsLeft[0];
        if (
          (chosenRemoves.length === 0 && chosenUpserts.length === 0) ||
          measureJcsBytes(buildDeltaCandidate(chosenRemoves, [...chosenUpserts, next])) <= maxCatalogueRecordBytes
        ) {
          chosenUpserts.push(upsertsLeft.shift());
        } else {
          break;
        }
      }
    }
    const record = buildDeltaCandidate(chosenRemoves, chosenUpserts);
    const encodedBytes = measureJcsBytes(record);
    if (encodedBytes > maxCatalogueRecordBytes) {
      throw new Error(`catalogue-record-too-large: ${encodedBytes}`);
    }
    const hasMore = removesLeft.length > 0 || upsertsLeft.length > 0;
    return {
      record,
      encodedBytes,
      nextCursor: hasMore ? { removesLeft, upsertsLeft } : null
    };
  }

  return {
    wet2TextHash,
    maxCatalogueRecordBytes,
    maxSignallingRecordBytes,
    maxTermOutRawBytes,
    maxRecordBytes,
    encodeFrame,
    decodeFrame,
    canonicalAuthBytes,
    canonicalInstanceBindBytes,
    canonicalStateRecordBytes,
    measureJcsBytes,
    planCatalogueSnapshot,
    prepareNextCatalogueRecord
  };
}

export class CatalogueSliceStager {
  #expectedNodeId;
  #expectedCatSeq = 1;
  #committedSlice = null;
  #staged = null;

  constructor(options = {}) {
    this.#expectedNodeId = options.expectedNodeId;
  }

  getSlice() {
    return this.#committedSlice
      ? { rows: [...this.#committedSlice.rows], truncatedRows: this.#committedSlice.truncatedRows }
      : null;
  }

  hasPendingStage() {
    return this.#staged !== null;
  }

  discardPending() {
    this.#staged = null;
  }

  ingest(rec, encodedBytes) {
    const fail = (code) => {
      this.#staged = null;
      return { ok: false, code };
    };
    if (!rec || typeof rec !== "object") return fail("invalid-catalogue-record");
    if (rec.catSeq !== this.#expectedCatSeq) return fail("cat-seq-mismatch");
    if (rec.nodeId !== this.#expectedNodeId) return fail("cat-node-mismatch");

    if (rec.t === "cat.snapshot.part") {
      if (!Array.isArray(rec.rows) || rec.rows.length < 1 || rec.rows.length > CATALOGUE_PART_MAX_ROWS) {
        return fail("cat-invalid-part-rows");
      }
      if (!Number.isSafeInteger(rec.part) || rec.part < 0 || rec.part >= CATALOGUE_SNAPSHOT_MAX_PARTS) {
        return fail("cat-part-index-out-of-bounds");
      }
      if (typeof rec.snapId !== "string" || rec.snapId.length === 0) {
        return fail("cat-invalid-snap-id");
      }
      if (this.#staged === null) {
        if (rec.part !== 0) return fail("cat-part-out-of-order");
        this.#staged = {
          snapId: rec.snapId,
          nextPart: 0,
          totalBytes: 0,
          rows: [],
          seenSids: new Set()
        };
      } else if (this.#staged.snapId !== rec.snapId) {
        return fail("cat-concurrent-snapshot");
      }
      if (rec.part !== this.#staged.nextPart) {
        return fail("cat-part-out-of-order");
      }
      if (this.#staged.totalBytes + encodedBytes > CATALOGUE_SNAPSHOT_MAX_BYTES) {
        return fail("cat-snapshot-too-large");
      }
      for (const row of rec.rows) {
        if (!row || typeof row !== "object" || typeof row.sid !== "string" || row.sid.length === 0) {
          return fail("cat-invalid-wire-row");
        }
        if (this.#staged.seenSids.has(row.sid)) {
          return fail("cat-duplicate-sid");
        }
        this.#staged.seenSids.add(row.sid);
        this.#staged.rows.push(row);
      }
      this.#staged.nextPart += 1;
      this.#staged.totalBytes += encodedBytes;
      this.#expectedCatSeq += 1;
      return { ok: true, committed: false };
    }

    if (rec.t === "cat.snapshot.end") {
      if (
        !Number.isSafeInteger(rec.partCount) ||
        rec.partCount < 0 ||
        rec.partCount > CATALOGUE_SNAPSHOT_MAX_PARTS ||
        !Number.isSafeInteger(rec.totalRows) ||
        rec.totalRows < 0 ||
        rec.totalRows > CATALOGUE_MAX_ROWS ||
        !Number.isSafeInteger(rec.truncatedRows) ||
        rec.truncatedRows < 0
      ) {
        return fail("cat-invalid-end");
      }
      if (rec.partCount === 0) {
        if (this.#staged !== null) return fail("cat-end-part-count-mismatch");
        if (rec.totalRows !== 0) return fail("cat-end-total-rows-mismatch");
        if (encodedBytes > CATALOGUE_SNAPSHOT_MAX_BYTES) return fail("cat-snapshot-too-large");
        this.#committedSlice = { rows: [], truncatedRows: rec.truncatedRows };
        this.#expectedCatSeq += 1;
        return { ok: true, committed: true };
      }
      if (
        this.#staged === null ||
        this.#staged.snapId !== rec.snapId ||
        this.#staged.nextPart !== rec.partCount
      ) {
        return fail("cat-end-part-count-mismatch");
      }
      if (this.#staged.rows.length !== rec.totalRows) {
        return fail("cat-end-total-rows-mismatch");
      }
      if (this.#staged.totalBytes + encodedBytes > CATALOGUE_SNAPSHOT_MAX_BYTES) {
        return fail("cat-snapshot-too-large");
      }
      this.#committedSlice = {
        rows: [...this.#staged.rows],
        truncatedRows: rec.truncatedRows
      };
      this.#staged = null;
      this.#expectedCatSeq += 1;
      return { ok: true, committed: true };
    }

    if (rec.t === "cat.delta") {
      if (this.#staged !== null) return fail("cat-delta-during-snapshot");
      if (this.#committedSlice === null) return fail("cat-delta-before-snapshot");
      if (!Array.isArray(rec.upserts) || !Array.isArray(rec.removes)) {
        return fail("cat-invalid-delta");
      }
      const total = rec.upserts.length + rec.removes.length;
      if (total < 1 || total > CATALOGUE_DELTA_MAX_ENTRIES) {
        return fail("cat-delta-size-out-of-bounds");
      }
      const bySid = new Map(this.#committedSlice.rows.map((r) => [r.sid, r]));
      for (const sid of rec.removes) {
        if (typeof sid !== "string" || sid.length === 0) return fail("cat-invalid-remove-sid");
        bySid.delete(sid);
      }
      for (const row of rec.upserts) {
        if (!row || typeof row !== "object" || typeof row.sid !== "string" || row.sid.length === 0) {
          return fail("cat-invalid-upsert-row");
        }
        bySid.set(row.sid, row);
      }
      const sorted = [...bySid.values()].sort((a, b) => (a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : 0));
      if (sorted.length > CATALOGUE_MAX_ROWS) return fail("cat-delta-exceeds-max-rows");
      this.#committedSlice = {
        rows: sorted,
        truncatedRows: this.#committedSlice.truncatedRows
      };
      this.#expectedCatSeq += 1;
      return { ok: true, committed: true };
    }

    return fail("cat-unknown-record");
  }
}

export class FakeCatalogueDouble {
  #clock;
  #emit = null;
  #rows = new Map();
  #revokedInstances = new Set();
  #truncatedRows = 0;
  calls = [];
  watching = false;

  constructor(options = {}) {
    this.#clock = options.clock ?? { now: () => Date.now() };
    for (const row of options.initialRows ?? []) {
      this.#rows.set(row.sessionId, { ...row });
    }
    this.#truncatedRows = options.truncatedRows ?? 0;
  }

  #buildProjection() {
    const sorted = [...this.#rows.values()]
      .map((row) => {
        const origin = row.instanceId ?? row.instance;
        if (origin && this.#revokedInstances.has(origin)) {
          return { ...row, instanceId: origin, instanceStatus: "revoked" };
        }
        return { ...row };
      })
      .sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
    return {
      rows: sorted,
      truncatedRows: this.#truncatedRows
    };
  }

  setInitialRows(rows, truncatedRows = 0) {
    this.#rows.clear();
    for (const row of rows) {
      this.#rows.set(row.sessionId, { ...row });
    }
    this.#truncatedRows = truncatedRows;
  }

  applyRevokedInstances(ids) {
    this.calls.push({ op: "applyRevokedInstances", ids: [...ids], at: this.#clock.now() });
    for (const id of ids) {
      this.#revokedInstances.add(id);
      for (const [sid, row] of this.#rows.entries()) {
        if ((row.instanceId ?? row.instance) === id) {
          this.#rows.set(sid, { ...row, instanceId: id, instanceStatus: "revoked" });
        }
      }
    }
  }

  setInstanceStatus(instanceId, status) {
    this.calls.push({ op: "setInstanceStatus", instanceId, status, at: this.#clock.now() });
    if (status === "revoked") this.#revokedInstances.add(instanceId);
    else this.#revokedInstances.delete(instanceId);
    let changed = false;
    for (const [sid, row] of this.#rows.entries()) {
      if ((row.instanceId ?? row.instance) === instanceId) {
        this.#rows.set(sid, { ...row, instanceId, instanceStatus: status });
        changed = true;
      }
    }
    if (this.watching && this.#emit && changed) {
      this.#emit(this.#buildProjection());
    }
  }

  startWatch(emit) {
    this.calls.push({ op: "startWatch", at: this.#clock.now() });
    this.watching = true;
    this.#emit = emit;
    emit(this.#buildProjection());
  }

  stopWatch() {
    this.calls.push({ op: "stopWatch", at: this.#clock.now() });
    this.watching = false;
    this.#emit = null;
  }

  emitRow(row) {
    const origin = row.instanceId ?? row.instance;
    const adjusted = origin && this.#revokedInstances.has(origin)
      ? { ...row, instanceId: origin, instanceStatus: "revoked" }
      : { ...row };
    this.#rows.set(adjusted.sessionId, adjusted);
    if (this.watching && this.#emit) {
      this.#emit(this.#buildProjection());
    }
  }

  emitSnapshot(rows, truncatedRows = 0) {
    this.setInitialRows(rows, truncatedRows);
    if (this.watching && this.#emit) {
      this.#emit(this.#buildProjection());
    }
  }
}

export class FakeBinaryTrunkPeer {
  #meshId;
  #tenantId;
  #endpoint;
  #clock;
  #env;
  #contract;
  #trunk;
  #nonceGenerator;
  #enrolments = new Map();
  #liveConnections = new Map(); // scopeKey -> PeerConnection
  #allConnections = [];
  #attemptsByClient = new Map();
  #rejectedSignaturesByKey = new Map(); // publicKeyPem -> count; a diagnostic, never a lock
  #connectorJournal = []; // ordered connector calls: open, send, abort, close
  #halfOpenOnClientClose = false;
  #pendingProbes = new Map(); // scopeKey -> probe in progress for that record
  #bannedKeys = new Set(); // publicKeyPem banned after proven simultaneous custody
  #usedNonces = new Set();
  #nextConnId = 1;
  #autoPong = true;
  #manualAuthoritySync = false;

  constructor(options = {}) {
    this.#meshId = options.meshId ?? "mesh-test";
    this.#tenantId = options.tenantId ?? "tenant-test";
    this.#endpoint = options.endpoint ?? "wss://remote.sent-tech.ca/trunk/v1";
    this.#clock = options.clock ?? new FakeClock();
    this.#env = options.env ?? { H2A_REMOTE_CONTROL: "1", H2A_TEST_FAKES: "1" };
    this.#contract = options.contract ?? createSimulatedTrunkContractProvider();
    this.#manualAuthoritySync = Boolean(options.manualAuthoritySync);
    this.#trunk = new FakeTrunkEndpoint({
      meshId: this.#meshId,
      tenantId: this.#tenantId,
      endpoint: this.#endpoint,
      env: this.#env,
      wet2TextHash: this.#contract.wet2TextHash
    });
    this.#nonceGenerator = options.nonceGenerator ?? (() => randomBytes(16).toString("base64url"));
  }

  get endpoint() { return this.#endpoint; }
  get meshId() { return this.#meshId; }
  get tenantId() { return this.#tenantId; }
  get contract() { return this.#contract; }
  get trunkFake() { return this.#trunk; }

  setAutoPong(enabled) {
    this.#autoPong = enabled;
  }

  setManualAuthoritySync(enabled) {
    this.#manualAuthoritySync = Boolean(enabled);
  }

  registerEnrolment(input) {
    const scopeKey = `${this.#meshId}|${this.#tenantId}|${input.userId ?? "owner"}|${input.nodeId}|${input.enrolmentRef}`;
    const revocationTable = new Map();
    const defaultAt = new Date(this.#clock.now()).toISOString();
    for (const item of input.revokedInstances ?? []) {
      if (typeof item === "string") {
        const wireId = toWireInstanceId(item);
        revocationTable.set(wireId, { instanceId: wireId, revokedAt: defaultAt, revokedBy: "user" });
      } else if (item && typeof item === "object") {
        const wireId = toWireInstanceId(item.instanceId);
        revocationTable.set(wireId, {
          instanceId: wireId,
          revokedAt: item.revokedAt ?? defaultAt,
          revokedBy: item.revokedBy ?? "user"
        });
      }
    }
    const grants = (input.grants ?? [])
      .map((g) => ({
        fromMeshId: g.fromMeshId,
        fromTenantId: g.fromTenantId,
        resourceKinds: [...g.resourceKinds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      }))
      .sort((a, b) => {
        if (a.fromMeshId !== b.fromMeshId) return a.fromMeshId < b.fromMeshId ? -1 : 1;
        return a.fromTenantId < b.fromTenantId ? -1 : a.fromTenantId > b.fromTenantId ? 1 : 0;
      });
    // WET-2.2 clauses 25 and 26: approval date, hard deadline (+90 d), refresh
    // window (+14 d) and lease length (24 h). The refresh window never passes
    // the hard deadline.
    const registeredAt = this.#clock.now();
    const approvedAt = input.approvedAt ?? registeredAt;
    const hardExpiresAt = input.hardExpiresAt ?? (approvedAt + ENROLMENT_LIFECYCLE_DEFAULTS.maxEnrolmentAgeMs);
    const record = {
      scopeKey,
      userId: input.userId ?? "owner",
      nodeId: input.nodeId,
      enrolmentRef: input.enrolmentRef,
      publicKeyPem: input.publicKeyPem,
      fingerprint: input.fingerprint ?? "fixture-fp",
      usages: input.usages ?? ["sessions.observe", "sessions.operate"],
      approvedAt,
      hardExpiresAt,
      refreshExpiresAt: input.refreshExpiresAt
        ?? Math.min(registeredAt + ENROLMENT_LIFECYCLE_DEFAULTS.refreshWindowMs, hardExpiresAt),
      refreshIntervalMs: input.refreshIntervalMs ?? ENROLMENT_LIFECYCLE_DEFAULTS.refreshIntervalMs,
      linkAuthExpiresAt: undefined,
      lastRefreshedAt: undefined,
      stepUpRequired: Boolean(input.stepUpRequired),
      expiryWarningDays: input.expiryWarningDays,
      revoked: Boolean(input.revoked),
      notProvisioned: Boolean(input.notProvisioned),
      stateRevision: input.stateRevision ?? 0,
      revocationTable,
      grants,
      boundInstances: new Map()
    };
    this.#enrolments.set(input.enrolmentRef, record);
    if (!record.notProvisioned) {
      this.#trunk.registerFixtureKey({
        nodeId: input.nodeId,
        publicKeyPem: input.publicKeyPem,
        enrolmentRef: input.enrolmentRef,
        fingerprint: record.fingerprint,
        userId: record.userId
      });
    }
    return record;
  }

  revokeEnrolment(enrolmentRef) {
    const rec = this.#enrolments.get(enrolmentRef);
    if (rec) rec.revoked = true;
  }

  /** Copy of a record's lifecycle state, for assertions. */
  enrolmentState(enrolmentRef) {
    const rec = this.#enrolments.get(enrolmentRef);
    if (!rec) return undefined;
    return {
      revoked: rec.revoked,
      approvedAt: rec.approvedAt,
      hardExpiresAt: rec.hardExpiresAt,
      refreshExpiresAt: rec.refreshExpiresAt,
      refreshIntervalMs: rec.refreshIntervalMs,
      linkAuthExpiresAt: rec.linkAuthExpiresAt,
      lastRefreshedAt: rec.lastRefreshedAt,
      stepUpRequired: rec.stepUpRequired,
      expiryWarningDays: rec.expiryWarningDays
    };
  }

  /** Site-side change of a record's lifecycle fields between two links. */
  setEnrolmentLifecycle(enrolmentRef, patch) {
    const rec = this.#enrolments.get(enrolmentRef);
    if (!rec) throw new Error(`setEnrolmentLifecycle: unknown enrolment ${enrolmentRef}`);
    for (const field of ENROLMENT_LIFECYCLE_FIELDS) {
      if (Object.hasOwn(patch, field)) rec[field] = patch[field];
    }
  }

  /** Bad signatures seen for a key. WET-2.2 clause 23: counted, never a lock. */
  rejectedSignaturesFor(publicKeyPem) {
    return this.#rejectedSignaturesByKey.get(publicKeyPem) ?? 0;
  }

  attemptsFor(clientTag = "default") {
    return this.#attemptsByClient.get(clientTag) ?? 0;
  }

  liveConnections() {
    return [...this.#liveConnections.values()].filter((c) => !c.closed);
  }

  allConnections() {
    return [...this.#allConnections];
  }

  liveLinkCount() {
    return this.liveConnections().length;
  }

  /**
   * Ordered calls the client made on its connector (`open`, `send`, `abort`,
   * `close`), each with the connection id, optionally for one client tag.
   */
  connectorJournal(clientTag) {
    return this.#connectorJournal
      .filter((entry) => clientTag === undefined || entry.clientTag === clientTag)
      .map((entry) => ({ ...entry }));
  }

  /**
   * Half-open sockets: while enabled, a link the client closes or aborts
   * stays registered as live on this side, as after a silent network cut
   * (neither FIN nor RST reaches the site).
   */
  setHalfOpenOnClientClose(enabled) {
    this.#halfOpenOnClientClose = Boolean(enabled);
  }

  /** True once a probe proved two live holders of this key (clause 27). */
  isKeyBanned(publicKeyPem) {
    return this.#bannedKeys.has(publicKeyPem);
  }

  createConnector(clientTag = "default") {
    return {
      open: (endpoint, handlers) => {
        this.#attemptsByClient.set(clientTag, (this.#attemptsByClient.get(clientTag) ?? 0) + 1);
        const sealed = assertPeerSealed(this.#env);
        if (!sealed.ok) {
          throw new Error(sealed.reason);
        }
        if (endpoint !== this.#endpoint) {
          throw new Error(`unexpected-endpoint:${endpoint}`);
        }
        const connId = this.#nextConnId;
        this.#connectorJournal.push({ op: "open", clientTag, connId });
        const conn = this.#openConnection(clientTag, handlers);
        let aborted = false;
        return {
          send: (frame) => {
            this.#connectorJournal.push({ op: "send", clientTag, connId });
            // Contract of abort(): no frame leaves the socket afterwards.
            if (aborted) return;
            this.#handleClientFrame(conn, frame);
          },
          close: (reason) => {
            this.#connectorJournal.push({ op: "close", clientTag, connId });
            if (aborted) return;
            this.#clientReleased(conn, reason ?? "client-closed");
          },
          // Close without draining: nothing pending is sent, nothing is sent later.
          abort: () => {
            this.#connectorJournal.push({ op: "abort", clientTag, connId });
            if (aborted) return;
            aborted = true;
            this.#clientReleased(conn, "client-aborted");
          }
        };
      }
    };
  }

  #clientReleased(conn, reason) {
    if (conn.closed) return;
    if (this.#halfOpenOnClientClose) return;
    conn.closed = true;
    conn.closeReason = reason;
    if (conn.scopeKey && this.#liveConnections.get(conn.scopeKey) === conn) {
      this.#liveConnections.delete(conn.scopeKey);
    }
    if (conn.linkGeneration !== undefined && typeof this.#trunk.closeLink === "function") {
      this.#trunk.closeLink(conn.linkGeneration);
    }
    this.#probeEndpointGone(conn);
  }

  // A socket taking part in a probe went away: the probe has nothing left to
  // wait for and settles without proof.
  #probeEndpointGone(conn) {
    for (const probe of this.#pendingProbes.values()) {
      if (probe.previous === conn || probe.conn === conn) {
        this.#settleProbe(probe, false);
        return;
      }
    }
  }

  #openConnection(clientTag, handlers) {
    const nonce = this.#nonceGenerator();
    const serverTime = this.#clock.now();
    const conn = {
      id: this.#nextConnId++,
      clientTag,
      handlers,
      closed: false,
      closeReason: null,
      phase: "hello-sent",
      nonce,
      nonceIssuedAt: serverTime,
      expectedClientSeq: 1,
      serverSeq: 0,
      linkGeneration: undefined,
      scopeKey: undefined,
      enrolmentRef: undefined,
      nodeId: undefined,
      currentBindNonce: undefined,
      observedClientFrames: [],
      decodedClientRecords: [],
      decodedServerRecords: [],
      receivedCatalogue: [],
      receivedTermOut: new Map(), // ch -> Array<{ record, rawBytes }>
      sentFrames: []
    };
    this.#allConnections.push(conn);

    const hello = {
      v: TRUNK_PROTOCOL_VERSION,
      t: "hello",
      ch: 0,
      s: ++conn.serverSeq,
      protocolVersions: [TRUNK_PROTOCOL_VERSION],
      nonce,
      meshId: this.#meshId,
      endpoint: this.#endpoint,
      tenantId: this.#tenantId,
      serverTime
    };
    this.#sendToClient(conn, hello);
    return conn;
  }

  #sendToClient(conn, record) {
    const frame = this.#contract.encodeFrame(record);
    conn.decodedServerRecords.push(record);
    conn.sentFrames.push(frame);
    conn.handlers.onMessage(frame);
  }

  sendRawBytes(conn, rawBytes) {
    conn.handlers.onMessage(rawBytes);
  }

  sendTextFrame(conn, text) {
    conn.handlers.onMessage(text);
  }

  sendRecord(conn, partialRecord) {
    const record = {
      v: TRUNK_PROTOCOL_VERSION,
      ...partialRecord,
      s: partialRecord.s !== undefined ? partialRecord.s : ++conn.serverSeq
    };
    this.#sendToClient(conn, record);
    return record;
  }

  /**
   * Delivers a record on a connection the client has already replaced,
   * through that connection's own handlers (a late or retransmitted frame of
   * a superseded socket).
   */
  deliverOnReplacedConnection(conn, partialRecord) {
    const replaced = this.#allConnections.some((other) => other.clientTag === conn.clientTag && other.id > conn.id);
    if (!replaced) {
      throw new Error(`deliverOnReplacedConnection: connection ${conn.id} is still the latest of "${conn.clientTag}"`);
    }
    return this.sendRecord(conn, partialRecord);
  }

  /**
   * A client frame of `conn` reaching this side late: bytes buffered or
   * retransmitted from before the client abandoned the socket. The record
   * takes the next expected `s` unless one is given.
   */
  injectClientRecord(conn, partialRecord) {
    const record = {
      v: TRUNK_PROTOCOL_VERSION,
      ...partialRecord,
      s: partialRecord.s !== undefined ? partialRecord.s : conn.expectedClientSeq
    };
    this.#handleClientFrame(conn, this.#contract.encodeFrame(record));
    return record;
  }

  sendWatchStart(conn) {
    return this.sendRecord(conn, { t: "watch.start", ch: 1 });
  }

  sendWatchStop(conn) {
    return this.sendRecord(conn, { t: "watch.stop", ch: 1 });
  }

  sendCredit(conn, ch, credit) {
    return this.sendRecord(conn, {
      t: "credit",
      ch,
      receivedThroughSeq: credit.receivedThroughSeq,
      receivedThroughBytes: credit.receivedThroughBytes,
      sendLimitSeq: credit.sendLimitSeq,
      sendLimitBytes: credit.sendLimitBytes
    });
  }

  sendTermOpen(conn, open) {
    return this.sendRecord(conn, {
      t: "term.open",
      ch: open.ch,
      sid: open.sid,
      mode: open.mode ?? "observe",
      afterSeq: open.afterSeq ?? null,
      receivedSegBytes: open.receivedSegBytes ?? 0,
      ...(open.cols !== undefined ? { cols: open.cols } : {}),
      ...(open.rows !== undefined ? { rows: open.rows } : {})
    });
  }

  sendTermClose(conn, ch, sid) {
    return this.sendRecord(conn, { t: "term.close", ch, sid });
  }

  sendInstanceRevoked(conn, instanceId, revokedBy = "user", stateRevision) {
    const wireId = toWireInstanceId(instanceId);
    const revokedAt = new Date(this.#clock.now()).toISOString();
    const rec = this.#enrolments.get(conn.enrolmentRef);
    const rev = stateRevision ?? ((rec?.stateRevision ?? 0) + 1);
    if (rec) {
      rec.stateRevision = Math.max(rec.stateRevision, rev);
      rec.revocationTable.set(wireId, { instanceId: wireId, revokedAt, revokedBy });
      const existing = rec.boundInstances.get(wireId);
      if (existing) existing.status = "revoked";
    }
    return this.sendRecord(conn, {
      t: "instance.revoked",
      ch: 0,
      instanceId: wireId,
      revokedAt,
      revokedBy,
      stateRevision: rev
    });
  }

  sendStateBegin(conn, opts) {
    return this.sendRecord(conn, {
      t: "state.begin",
      ch: 0,
      syncGeneration: opts.syncGeneration,
      stateRevision: opts.stateRevision,
      revocationCount: opts.revocationCount ?? 0,
      grantCount: opts.grantCount ?? 0,
      partCount: opts.partCount ?? 0
    });
  }

  sendStatePart(conn, opts) {
    return this.sendRecord(conn, {
      t: "state.part",
      ch: 0,
      syncGeneration: opts.syncGeneration,
      part: opts.part,
      kind: opts.kind,
      entries: opts.entries
    });
  }

  sendStateEnd(conn, opts) {
    let imageSha256 = opts.imageSha256;
    if (!imageSha256) {
      const h = createHash("sha256");
      for (const r of opts.records ?? []) {
        h.update(this.#contract.canonicalStateRecordBytes(r));
      }
      imageSha256 = h.digest("hex");
    }
    return this.sendRecord(conn, {
      t: "state.end",
      ch: 0,
      syncGeneration: opts.syncGeneration,
      stateRevision: opts.stateRevision,
      partCount: opts.partCount,
      imageSha256
    });
  }

  sendStateActive(conn, opts) {
    return this.sendRecord(conn, {
      t: "state.active",
      ch: 0,
      syncGeneration: opts.syncGeneration,
      stateRevision: opts.stateRevision,
      imageSha256: opts.imageSha256
    });
  }

  sendPropGrant(conn, stateRevision) {
    return this.sendRecord(conn, {
      t: "prop.grant",
      ch: 0,
      stateRevision
    });
  }

  #sendFullAuthorityImage(conn, syncGeneration, enrolment) {
    const revocations = [...enrolment.revocationTable.values()].sort((a, b) =>
      a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0
    );
    const grants = [...enrolment.grants];
    const revParts = Math.ceil(revocations.length / 16);
    const grantParts = Math.ceil(grants.length / 16);
    const partCount = revParts + grantParts;

    const hash = createHash("sha256");
    const begin = this.sendStateBegin(conn, {
      syncGeneration,
      stateRevision: enrolment.stateRevision,
      revocationCount: revocations.length,
      grantCount: grants.length,
      partCount
    });
    hash.update(this.#contract.canonicalStateRecordBytes(begin));

    let partIdx = 0;
    for (let i = 0; i < revocations.length; i += 16) {
      const part = this.sendStatePart(conn, {
        syncGeneration,
        part: partIdx++,
        kind: "revocations",
        entries: revocations.slice(i, i + 16)
      });
      hash.update(this.#contract.canonicalStateRecordBytes(part));
    }
    for (let i = 0; i < grants.length; i += 16) {
      const part = this.sendStatePart(conn, {
        syncGeneration,
        part: partIdx++,
        kind: "grants",
        entries: grants.slice(i, i + 16)
      });
      hash.update(this.#contract.canonicalStateRecordBytes(part));
    }

    const imageSha256 = hash.digest("hex");
    conn.expectedSyncApplied = {
      syncGeneration,
      stateRevision: enrolment.stateRevision,
      imageSha256
    };
    this.sendStateEnd(conn, {
      syncGeneration,
      stateRevision: enrolment.stateRevision,
      partCount,
      imageSha256
    });
  }

  sendRevoked(conn, reason = "revoked") {
    if (!REVOKED_REASONS.has(reason)) {
      throw new Error(`sendRevoked: reason must be "proven-custody" or "revoked", got ${JSON.stringify(reason)}`);
    }
    this.revokeEnrolment(conn.enrolmentRef);
    this.sendRecord(conn, { t: "revoked", ch: 0, reason });
    this.dropConnection(conn, "revoked");
  }

  /**
   * WET-2.2 section 7.2: enrolment lifecycle notice on channel 0. The record
   * kept by this peer follows the notice. `hardExpiresAt` defaults to the
   * record's own deadline. On `hard-expired` the site ends the record and
   * closes the link (clause 26: within 1 s).
   */
  sendEnrolLifecycle(conn, { kind, hardExpiresAt, daysRemaining, reason } = {}) {
    if (!ENROL_LIFECYCLE_KINDS.has(kind)) {
      throw new Error(`sendEnrolLifecycle: unknown kind ${JSON.stringify(kind)}`);
    }
    const enrolment = this.#enrolments.get(conn.enrolmentRef);
    if (!enrolment) throw new Error(`sendEnrolLifecycle: connection ${conn.id} has no enrolment`);
    if (hardExpiresAt !== undefined) enrolment.hardExpiresAt = Date.parse(hardExpiresAt);
    if (kind === "expiry-warning" && daysRemaining !== undefined) enrolment.expiryWarningDays = daysRemaining;
    if (kind === "step-up-required") enrolment.stepUpRequired = true;
    if (kind === "step-up-cleared") enrolment.stepUpRequired = false;
    if (kind === "hard-expired") enrolment.hardExpiresAt = Math.min(enrolment.hardExpiresAt, this.#clock.now());
    const record = this.sendRecord(conn, {
      t: "enrol.lifecycle",
      ch: 0,
      kind,
      hardExpiresAt: new Date(enrolment.hardExpiresAt).toISOString(),
      ...(daysRemaining !== undefined ? { daysRemaining } : {}),
      ...(reason !== undefined ? { reason } : {})
    });
    if (kind === "hard-expired") this.dropConnection(conn, "hard-expired");
    return record;
  }

  sendKill(conn, reason = "site-kill") {
    this.sendRecord(conn, { t: "kill", ch: 0, reason });
    this.dropConnection(conn, "kill");
  }

  sendBye(conn) {
    this.sendRecord(conn, { t: "bye", ch: 0 });
    this.dropConnection(conn, "bye");
  }

  sendPing(conn, options = {}) {
    return this.sendRecord(conn, {
      t: "ping",
      ch: 0,
      at: this.#clock.now(),
      ...(options.probeId !== undefined ? { probeId: options.probeId } : {})
    });
  }

  dropConnection(conn, reason = "network-drop") {
    if (conn.closed) return;
    conn.closed = true;
    conn.closeReason = reason;
    if (conn.scopeKey && this.#liveConnections.get(conn.scopeKey) === conn) {
      this.#liveConnections.delete(conn.scopeKey);
    }
    if (conn.linkGeneration !== undefined && typeof this.#trunk.closeLink === "function") {
      this.#trunk.closeLink(conn.linkGeneration);
    }
    conn.handlers.onClose(reason);
    this.#probeEndpointGone(conn);
  }

  deliverErrorAndClose(conn, errorMessage = "socket-reset") {
    if (conn.closed) return;
    conn.closed = true;
    conn.closeReason = errorMessage;
    if (conn.scopeKey && this.#liveConnections.get(conn.scopeKey) === conn) {
      this.#liveConnections.delete(conn.scopeKey);
    }
    if (conn.linkGeneration !== undefined && typeof this.#trunk.closeLink === "function") {
      this.#trunk.closeLink(conn.linkGeneration);
    }
    conn.handlers.onError(new Error(errorMessage));
    conn.handlers.onClose(errorMessage);
  }

  #closePeerWithErr(conn, code, retryable = false, extra = {}) {
    if (conn.closed) return;
    this.sendRecord(conn, { t: "err", ch: 0, code, retryable, ...extra });
    this.dropConnection(conn, code);
  }

  #handleClientFrame(conn, frame) {
    if (conn.closed) return;
    conn.observedClientFrames.push(Buffer.from(frame));
    const decoded = this.#contract.decodeFrame(frame);
    if (!decoded.ok) {
      this.#closePeerWithErr(conn, decoded.code, false);
      return;
    }
    const rec = decoded.record;
    conn.decodedClientRecords.push(rec);

    if (rec.s !== conn.expectedClientSeq) {
      this.#closePeerWithErr(conn, "sequence-error", false);
      return;
    }
    conn.expectedClientSeq += 1;

    if (conn.phase === "hello-sent") {
      if (rec.ch !== 0 || rec.t !== "auth") {
        this.#closePeerWithErr(conn, "expected-auth", false);
        return;
      }
      this.#handleAuth(conn, rec);
      return;
    }
    if (conn.phase === "probing") {
      // One `auth` per socket; nothing else is expected before `ready`.
      this.#closePeerWithErr(conn, "unexpected-record-before-ready", false);
      return;
    }

    if (rec.t === "ping" && rec.ch === 0) {
      if (this.#autoPong) {
        this.sendRecord(conn, { t: "pong", ch: 0, at: rec.at });
      }
      return;
    }
    if (rec.t === "pong" && rec.ch === 0) {
      // Only a pong echoing the exact probeId proves the prior link alive. A
      // routine pong, another probeId or any other frame proves nothing.
      const probe = this.#pendingProbes.get(conn.scopeKey);
      if (probe && probe.previous === conn && rec.probeId === probe.probeId) {
        this.#settleProbe(probe, true);
      }
      return;
    }
    if (rec.t === "bye" && rec.ch === 0) {
      this.dropConnection(conn, "bye");
      return;
    }
    if (rec.t === "x-liveness" && rec.ch === 0) {
      return;
    }
    if (
      rec.t === "cat.snapshot.part" ||
      rec.t === "cat.snapshot.end" ||
      rec.t === "cat.delta"
    ) {
      conn.receivedCatalogue.push({ record: rec, encodedBytes: decoded.encodedBodyBytes });
      if (!isTrunkRecord(rec)) {
        conn.catalogueFault = "invalid-catalogue-record";
        this.#closePeerWithErr(conn, "invalid-catalogue-record", false);
        return;
      }
      const res = conn.catalogueStager.ingest(rec, decoded.encodedBodyBytes);
      if (!res.ok) {
        conn.catalogueFault = res.code;
        this.#closePeerWithErr(conn, res.code, false);
        return;
      }
      conn.catalogueView = conn.catalogueStager.getSlice();
      return;
    }
    if (rec.t === "term.out") {
      const list = conn.receivedTermOut.get(rec.ch) ?? [];
      list.push({ record: rec, rawBytes: Buffer.from(rec.dataB64, "base64").byteLength });
      conn.receivedTermOut.set(rec.ch, list);
      return;
    }
    if (rec.t === "instance.bind" && rec.ch === 0) {
      this.#handleInstanceBind(conn, rec);
      return;
    }
    if (rec.t === "state.applied" && rec.ch === 0) {
      conn.receivedStateApplied.push(rec);
      const exp = conn.expectedSyncApplied;
      if (
        !this.#manualAuthoritySync &&
        exp &&
        exp.syncGeneration === rec.syncGeneration &&
        exp.stateRevision === rec.stateRevision &&
        exp.imageSha256 === rec.imageSha256
      ) {
        conn.expectedSyncApplied = null;
        conn.phase = "ready";
        this.sendStateActive(conn, {
          syncGeneration: rec.syncGeneration,
          stateRevision: rec.stateRevision,
          imageSha256: rec.imageSha256
        });
      }
      return;
    }
  }

  #handleAuth(conn, rec) {
    const sealed = assertPeerSealed(this.#env);
    if (!sealed.ok) {
      this.#closePeerWithErr(conn, sealed.reason, false);
      return;
    }
    // Check nonce length >= 128 bits (16 bytes raw or base64url >= 22 chars)
    const nonceBytes = Buffer.from(conn.nonce, "base64url");
    if (nonceBytes.byteLength < 16 && Buffer.byteLength(conn.nonce, "utf8") < 16) {
      this.#closePeerWithErr(conn, "nonce-too-short", false);
      return;
    }
    if (this.#usedNonces.has(conn.nonce)) {
      this.#closePeerWithErr(conn, "challenge-replayed", false);
      return;
    }
    const ageMs = this.#clock.now() - conn.nonceIssuedAt;
    if (ageMs < 0 || ageMs > CHALLENGE_TTL_MS) {
      this.#closePeerWithErr(conn, "challenge-expired", false);
      return;
    }
    const enrolment = this.#enrolments.get(rec.enrolmentRef);
    if (!enrolment) {
      this.#closePeerWithErr(conn, "unknown-enrolment", false);
      return;
    }
    if (enrolment.notProvisioned) {
      this.#closePeerWithErr(conn, "not-provisioned", false);
      return;
    }
    if (enrolment.revoked) {
      this.#closePeerWithErr(conn, "enrolment-revoked", false);
      return;
    }
    // WET-2.2 clauses 17 and 26: hard deadline first, then the refresh window.
    // Both close the pre-ready socket with a named, non-retryable refusal.
    if (this.#clock.now() >= enrolment.hardExpiresAt) {
      this.#closePeerWithErr(conn, "enrolment-hard-expired", false);
      return;
    }
    if (this.#clock.now() >= enrolment.refreshExpiresAt) {
      this.#closePeerWithErr(conn, "enrolment-refresh-expired", false);
      return;
    }
    if (!enrolment.usages.includes("sessions.observe")) {
      this.#closePeerWithErr(conn, "missing-usage", false);
      return;
    }
    // The three client fields are validated before any signature check.
    if (!isTrunkClientMeta(rec.clientMeta)) {
      this.#closePeerWithErr(conn, "invalid-record", false);
      return;
    }
    // Decisions are serialized per record (clause 17): one probe at a time.
    if (this.#pendingProbes.has(enrolment.scopeKey)) {
      this.#closePeerWithErr(conn, "handshake_busy", true);
      return;
    }

    const challenge = {
      nonce: conn.nonce,
      meshId: this.#meshId,
      tenantId: this.#tenantId,
      endpoint: this.#endpoint,
      serverTime: conn.nonceIssuedAt,
      nodeId: rec.nodeId,
      enrolmentRef: rec.enrolmentRef
    };
    const payload = {
      nonce: conn.nonce,
      meshId: this.#meshId,
      tenantId: this.#tenantId,
      endpoint: this.#endpoint,
      serverTime: conn.nonceIssuedAt,
      nodeId: rec.nodeId,
      enrolmentRef: rec.enrolmentRef,
      protocolVersions: rec.protocolVersions,
      clientMeta: {
        clientVersion: rec.clientMeta.clientVersion,
        platform: rec.clientMeta.platform,
        arch: rec.clientMeta.arch
      },
      clientTime: rec.clientTime
    };

    const issued = this.#trunk.issueChallenge(challenge);
    if (!issued.ok) {
      this.#closePeerWithErr(conn, issued.reason, false);
      return;
    }
    // Verify signature explicitly via contract canonical bytes too
    const opened = this.#trunk.openLink({
      challenge: issued.challenge,
      payload,
      signature: rec.signature
    });
    if (!opened.ok) {
      if (opened.reason === "invalid-signature") {
        // WET-2.2 clause 23: a bad signature closes this socket and nothing
        // else. It is counted for diagnosis; it never locks out a valid proof
        // and never touches the record.
        this.#rejectedSignaturesByKey.set(
          enrolment.publicKeyPem,
          (this.#rejectedSignaturesByKey.get(enrolment.publicKeyPem) ?? 0) + 1
        );
        this.#closePeerWithErr(conn, "auth-bad-signature", false);
        return;
      }
      this.#closePeerWithErr(conn, opened.reason, false);
      return;
    }

    this.#usedNonces.add(conn.nonce);
    // A record has at most one live link (meshId, tenantId, user, node,
    // enrolmentRef). WET-2.2 clause 17: before replacing a registered link,
    // probe it. Only a pong echoing this exact probeId, received after the new
    // socket authenticated, proves that two live processes hold the key.
    const previous = this.#liveConnections.get(enrolment.scopeKey);
    if (previous && !previous.closed) {
      conn.phase = "probing";
      const probe = {
        probeId: randomBytes(16).toString("base64url"),
        previous,
        conn,
        enrolment,
        opened,
        timer: null
      };
      this.#pendingProbes.set(enrolment.scopeKey, probe);
      probe.timer = this.#clock.setTimeout(() => this.#settleProbe(probe, false), PROBE_WAIT_MS);
      // The echo may come back inside this call: the probe is registered first.
      this.sendPing(previous, { probeId: probe.probeId });
      return;
    }
    this.#completeHandshake(conn, enrolment, opened);
  }

  #settleProbe(probe, proven) {
    const { previous, conn, enrolment, opened } = probe;
    if (this.#pendingProbes.get(enrolment.scopeKey) !== probe) return;
    this.#pendingProbes.delete(enrolment.scopeKey);
    this.#clock.clearTimeout(probe.timer);
    if (proven) {
      // Proven simultaneous custody (clause 27): the record is revoked, the key
      // is banned, both sockets are closed with the reason and neither gets
      // `ready`.
      enrolment.revoked = true;
      this.#trunk.revokeEnrolment(enrolment.enrolmentRef);
      this.#bannedKeys.add(enrolment.publicKeyPem);
      this.#trunk.closeLink(opened.linkGeneration);
      for (const link of [previous, conn]) {
        if (link.closed) continue;
        this.sendRecord(link, { t: "revoked", ch: 0, reason: "proven-custody" });
        this.dropConnection(link, "revoked");
      }
      return;
    }
    if (conn.closed) {
      // The newcomer left during the probe: nothing replaces the prior link.
      this.#trunk.closeLink(opened.linkGeneration);
      return;
    }
    if (!previous.closed) {
      this.sendRecord(previous, { t: "superseded", ch: 0, reason: "newer-link" });
      this.dropConnection(previous, "superseded");
    }
    this.#completeHandshake(conn, enrolment, opened);
  }

  #completeHandshake(conn, enrolment, opened) {
    conn.phase = "syncing";
    conn.linkGeneration = opened.linkGeneration;
    conn.scopeKey = enrolment.scopeKey;
    conn.enrolmentRef = enrolment.enrolmentRef;
    conn.nodeId = enrolment.nodeId;
    conn.catalogueStager = new CatalogueSliceStager({ expectedNodeId: conn.nodeId });
    conn.catalogueView = null;
    conn.catalogueFault = null;
    conn.receivedStateApplied = [];
    conn.expectedSyncApplied = null;
    conn.currentBindNonce = randomBytes(16).toString("base64url");
    this.#liveConnections.set(enrolment.scopeKey, conn);

    // A successful handshake refreshes the lease (clause 17), never past the
    // hard deadline and without moving `approvedAt`.
    const readyAt = this.#clock.now();
    enrolment.lastRefreshedAt = readyAt;
    enrolment.refreshExpiresAt = Math.min(readyAt + ENROLMENT_LIFECYCLE_DEFAULTS.refreshWindowMs, enrolment.hardExpiresAt);
    enrolment.linkAuthExpiresAt = Math.min(readyAt + enrolment.refreshIntervalMs, enrolment.hardExpiresAt);
    this.sendRecord(conn, {
      t: "ready",
      ch: 0,
      linkGeneration: conn.linkGeneration,
      serverTime: new Date(readyAt).toISOString(),
      bindNonce: conn.currentBindNonce,
      syncGeneration: 1,
      stateSync: "full",
      linkAuthExpiresAt: new Date(enrolment.linkAuthExpiresAt).toISOString(),
      refreshExpiresAt: new Date(enrolment.refreshExpiresAt).toISOString(),
      hardExpiresAt: new Date(enrolment.hardExpiresAt).toISOString(),
      ...(enrolment.expiryWarningDays !== undefined ? { expiryWarningDays: enrolment.expiryWarningDays } : {}),
      stepUpRequired: enrolment.stepUpRequired
    });
    if (!this.#manualAuthoritySync) {
      this.#sendFullAuthorityImage(conn, 1, enrolment);
    }
  }

  #handleInstanceBind(conn, rec) {
    const enrolment = this.#enrolments.get(conn.enrolmentRef);
    const nextBindNonce = randomBytes(16).toString("base64url");
    const expectedNonce = conn.currentBindNonce;
    conn.currentBindNonce = nextBindNonce;

    if (!enrolment || enrolment.revoked) {
      this.sendRecord(conn, {
        t: "instance.bound",
        ch: 0,
        instanceId: rec.instanceId,
        status: "refused",
        reason: "record-revoked",
        bindNonce: nextBindNonce
      });
      return;
    }
    if (enrolment.revocationTable.has(rec.instanceId)) {
      this.sendRecord(conn, {
        t: "instance.bound",
        ch: 0,
        instanceId: rec.instanceId,
        status: "refused",
        reason: "instance-revoked",
        bindNonce: nextBindNonce
      });
      return;
    }
    if (rec.bindNonce !== expectedNonce) {
      this.sendRecord(conn, {
        t: "instance.bound",
        ch: 0,
        instanceId: rec.instanceId,
        status: "refused",
        reason: "bad-signature",
        bindNonce: nextBindNonce
      });
      return;
    }
    const pubKeyObj = rawEd25519PublicKeyToKeyObject(rec.instancePublicKey);
    if (!pubKeyObj) {
      this.sendRecord(conn, {
        t: "instance.bound",
        ch: 0,
        instanceId: rec.instanceId,
        status: "refused",
        reason: "bad-signature",
        bindNonce: nextBindNonce
      });
      return;
    }
    const expectedFp = computeExpectedWET2Fingerprint(Buffer.from(rec.instancePublicKey, "base64"));
    if (rec.instanceFingerprint !== expectedFp) {
      this.sendRecord(conn, {
        t: "instance.bound",
        ch: 0,
        instanceId: rec.instanceId,
        status: "refused",
        reason: "bad-signature",
        bindNonce: nextBindNonce
      });
      return;
    }
    const payloadBytes = this.#contract.canonicalInstanceBindBytes({
      meshId: this.#meshId,
      endpoint: this.#endpoint,
      tenantId: this.#tenantId,
      enrolmentRef: conn.enrolmentRef,
      nodeId: conn.nodeId,
      instanceId: rec.instanceId,
      instancePublicKey: rec.instancePublicKey,
      bindNonce: rec.bindNonce
    });
    let validSig = false;
    try {
      validSig = verify(null, payloadBytes, pubKeyObj, Buffer.from(rec.sig, "base64"));
    } catch {
      validSig = false;
    }
    if (!validSig) {
      this.sendRecord(conn, {
        t: "instance.bound",
        ch: 0,
        instanceId: rec.instanceId,
        status: "refused",
        reason: "bad-signature",
        bindNonce: nextBindNonce
      });
      return;
    }
    enrolment.boundInstances.set(rec.instanceId, {
      instancePublicKey: rec.instancePublicKey,
      instanceFingerprint: rec.instanceFingerprint,
      status: "live"
    });
    this.sendRecord(conn, {
      t: "instance.bound",
      ch: 0,
      instanceId: rec.instanceId,
      status: "live",
      bindNonce: nextBindNonce
    });
  }
}

export function verifyIndependentAuthSignature(authRecord, helloRecord, publicKeyPem) {
  const payload = {
    nonce: helloRecord.nonce,
    meshId: helloRecord.meshId,
    endpoint: helloRecord.endpoint,
    tenantId: helloRecord.tenantId,
    serverTime: helloRecord.serverTime,
    nodeId: authRecord.nodeId,
    enrolmentRef: authRecord.enrolmentRef,
    protocolVersions: authRecord.protocolVersions,
    clientMeta: authRecord.clientMeta,
    clientTime: authRecord.clientTime
  };
  return verifyTrunkAuthPayload(payload, authRecord.signature, publicKeyPem);
}
