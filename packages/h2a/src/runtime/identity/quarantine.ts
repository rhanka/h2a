/**
 * Operator-only quarantine of crash-orphaned identity binding slots.
 *
 * A binding commit (binding-commit.ts `commitBinding`) publishes
 * `identity/commits/<kh>.<pred>.json` (via `<slot>.tmp.<fenceEpoch>` + link),
 * appends the slot's `line` to `identity/bindings.jsonl`, then unlinks the
 * slot. A crash between those steps leaves the slot (and possibly the tmp
 * name, hard-linked to the same inode) behind. This module DIAGNOSES every
 * entry of `identity/commits/` against the journal (read-only, no lock) and,
 * on explicit operator request, MOVES (never deletes) entries into
 * `identity/commits.quarantine/<stamp>/` under the identity fence, with a
 * manifest and a durable audit line.
 *
 * Redundancy is decided by byte identity, never by heuristics: a slot is
 * REDUNDANT iff an LF-terminated record of `bindings.jsonl` (record bytes plus
 * its LF) has SHA-256 equal to the slot's `lineId` AND equals the slot's
 * `line` byte for byte. See `bindingLineId` for the canonical form.
 *
 * Lot 4 GC deny-list (docs/specs/2026-09-26-SPEC_lot4-identity-succession-lock.md
 * §4): this path never touches `bindings.jsonl`, `aliases.jsonl`, `keys/`, the
 * registry or any `.stale-*`; it only renames entries of `identity/commits/`
 * into the sibling quarantine directory, and only by operator decision.
 */
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { bindingKeyHash, bindingLineId, type BindingCommitSlot } from "./binding-commit.js";
import { isFallbackProviderSessionId } from "./resolver.js";
import { digestBytes, receiptMismatch } from "./possession.js";
import { appendDurable, ensureDurableDirectory, syncDirectory, writeComplete } from "./durable.js";
import { withIdentityFenceSync } from "../local-files/identity-fence.js";

export type IdentitySlotVerdict =
  | "REDUNDANT"
  | "UNBOUND-FALLBACK"
  | "PENDING"
  | "SUPERSEDED"
  | "INVALID-RECEIPT"
  | "INVALID-SLOT"
  | "ORPHAN-TMP"
  | "UNKNOWN-ENTRY";

export interface JournalRecordRef {
  readonly file: "identity/bindings.jsonl";
  readonly line: number;
  readonly byteOffset: number;
  readonly lineId: string;
}

export interface IdentitySlotFinding {
  readonly name: string;
  readonly kind: "slot" | "tmp" | "other";
  readonly verdict: IdentitySlotVerdict;
  /** Moved by `--apply` without a per-entry flag. */
  readonly movableByDefault: boolean;
  readonly detail: string;
  readonly file: { readonly ino: number; readonly nlink: number; readonly size: number; readonly mtime: string; readonly sha256?: string };
  readonly kh?: string;
  readonly pred?: string;
  readonly lineId?: string;
  /** sha256 of the slot's `line` recomputed here; equals `lineId` for a coherent slot. */
  readonly lineIdRecomputed?: string;
  readonly binding?: { readonly host?: unknown; readonly providerSessionId?: unknown; readonly instance?: unknown; readonly agentUuid?: unknown; readonly workspaceId?: unknown; readonly at?: unknown };
  /** Exact proof of durability (REDUNDANT): the journal record whose bytes equal `line`. */
  readonly committedAt?: JournalRecordRef;
  /** This key's confirmed journal state (by `kh`). */
  readonly key?: { readonly confirmedRecords: number; readonly latest?: JournalRecordRef & { readonly instance?: unknown } };
  readonly receipt?: { readonly valid: boolean; readonly reason?: string; readonly instanceKeysPresent: boolean; readonly instanceRegistered: boolean };
  /** For a tmp entry: the slot name sharing its inode, when present. */
  readonly linkedSlot?: string;
}

export interface IdentitySlotInspection {
  readonly identityDir: string;
  readonly commitsDir: string;
  readonly journal: { readonly records: number; readonly unterminatedTailBytes: number };
  readonly canonical: string;
  readonly findings: readonly IdentitySlotFinding[];
}

export const CANONICAL_LINE_ID =
  "lineId = lowercase hex sha256 of the UTF-8 bytes of `line`, where `line` = JSON.stringify({host, providerSessionId, workspaceId, instance, agentUuid, at}) + \"\\n\" (production key order, no whitespace; exactly one trailing LF, included in the hash). A slot is committed iff an LF-terminated record of identity/bindings.jsonl, LF included, has the same sha256 (byte equality).";

const SLOT_NAME = /^([0-9a-f]{32})\.(genesis|[0-9a-f]{64})\.json$/;
const TMP_NAME = /^([0-9a-f]{32})\.(genesis|[0-9a-f]{64})\.json\.tmp\..+$/;

interface JournalRecord { readonly bytes: Buffer; readonly line: number; readonly byteOffset: number; readonly lineId: string; readonly kh?: string; readonly instance?: unknown }

function readJournal(identityDir: string): { records: JournalRecord[]; tail: number } {
  const file = join(identityDir, "bindings.jsonl");
  if (!existsSync(file)) return { records: [], tail: 0 };
  const bytes = readFileSync(file);
  const records: JournalRecord[] = [];
  let offset = 0; let line = 0;
  for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, offset)) {
    line++;
    const record = bytes.subarray(offset, end + 1);
    let kh: string | undefined; let instance: unknown;
    try {
      const row = JSON.parse(record.toString("utf8"));
      if (row && typeof row.host === "string" && typeof row.providerSessionId === "string") { kh = bindingKeyHash(row.host, row.providerSessionId); instance = row.instance; }
    } catch { /* malformed record: never a key, still hashed */ }
    records.push({ bytes: record, line, byteOffset: offset, lineId: digestBytes(record), ...(kh ? { kh } : {}), instance });
    offset = end + 1;
  }
  return { records, tail: bytes.length - offset };
}

const ref = (r: JournalRecord): JournalRecordRef => ({ file: "identity/bindings.jsonl", line: r.line, byteOffset: r.byteOffset, lineId: r.lineId });

function instanceState(root: string, instance: unknown): { instanceKeysPresent: boolean; instanceRegistered: boolean } {
  if (typeof instance !== "string") return { instanceKeysPresent: false, instanceRegistered: false };
  const keyName = instance.replace(/[:/]/g, "-");
  const instanceKeysPresent = existsSync(join(root, "keys", `${keyName}.key.pem`)) && existsSync(join(root, "keys", `${keyName}.pub.pem`));
  let instanceRegistered = false;
  try {
    for (const text of readFileSync(join(root, "registry", "instances.jsonl"), "utf8").split("\n")) {
      if (!text.trim()) continue;
      try { if (JSON.parse(text).id === instance) { instanceRegistered = true; break; } } catch { /* skip */ }
    }
  } catch { /* absent registry */ }
  return { instanceKeysPresent, instanceRegistered };
}

function fileFacts(path: string, withDigest: boolean): IdentitySlotFinding["file"] & { dev: number } {
  const st = lstatSync(path);
  const base = { ino: st.ino, dev: st.dev, nlink: st.nlink, size: st.size, mtime: st.mtime.toISOString() };
  return withDigest && st.isFile() ? { ...base, sha256: digestBytes(readFileSync(path)) } : base;
}

/** Read-only diagnosis of `identity/commits/`. Takes no lock and writes nothing. */
export function inspectIdentitySlots(root: string): IdentitySlotInspection {
  const identityDir = join(root, "identity");
  const commitsDir = join(identityDir, "commits");
  const journal = readJournal(identityDir);
  const byLineId = new Map<string, JournalRecord>();
  const byKey = new Map<string, JournalRecord[]>();
  for (const record of journal.records) {
    if (!byLineId.has(record.lineId)) byLineId.set(record.lineId, record);
    if (record.kh) { const list = byKey.get(record.kh) ?? []; list.push(record); byKey.set(record.kh, list); }
  }
  const names = existsSync(commitsDir) ? readdirSync(commitsDir).sort() : [];
  const facts = new Map(names.map((name) => [name, fileFacts(join(commitsDir, name), true)] as const));
  const findings: IdentitySlotFinding[] = [];
  for (const name of names) {
    const { dev, ...file } = facts.get(name)!;
    if (TMP_NAME.test(name) || name.includes(".tmp.")) {
      const linkedSlot = names.find((other) => other !== name && SLOT_NAME.test(other) && facts.get(other)!.ino === file.ino && facts.get(other)!.dev === dev);
      findings.push({
        name, kind: "tmp", verdict: "ORPHAN-TMP", movableByDefault: true, file, ...(linkedSlot ? { linkedSlot } : {}),
        detail: linkedSlot
          ? `crash between link and unlink: second name of slot ${linkedSlot} (same inode); repair ignores tmp names, moving it never changes the slot`
          : `crash before publication: the slot was never linked, so no commit can depend on it; repair ignores tmp names`
      });
      continue;
    }
    const match = SLOT_NAME.exec(name);
    if (!match) {
      findings.push({ name, kind: "other", verdict: "UNKNOWN-ENTRY", movableByDefault: false, file,
        detail: "unexpected entry name: fence repair refuses it (unsupported slot name); move only by explicit per-entry flag" });
      continue;
    }
    let slot: BindingCommitSlot | undefined; let row: Record<string, unknown> | undefined;
    try {
      slot = JSON.parse(readFileSync(join(commitsDir, name), "utf8")) as BindingCommitSlot;
      row = JSON.parse(slot.line) as Record<string, unknown>;
    } catch { /* structural */ }
    const coherent = slot !== undefined && row !== undefined && slot.version === 1 && typeof slot.line === "string"
      && slot.line.endsWith("\n") && !slot.line.slice(0, -1).includes("\n") && typeof row.host === "string"
      && typeof row.providerSessionId === "string" && bindingKeyHash(row.host, row.providerSessionId) === slot.kh
      && bindingLineId(slot.line) === slot.lineId && name === `${slot.kh}.${slot.pred}.json`
      && /^[0-9a-f]{32}$/.test(slot.fenceEpoch);
    if (!coherent || !slot || !row) {
      findings.push({ name, kind: "slot", verdict: "INVALID-SLOT", movableByDefault: false, file,
        ...(slot && typeof slot.line === "string" ? { lineId: slot.lineId, lineIdRecomputed: bindingLineId(slot.line) } : {}),
        detail: "incomplete or incoherent slot content (partial write, name/kh/pred/lineId mismatch): it blocks the identity fence for every key; move only by explicit per-entry flag" });
      continue;
    }
    const binding = { host: row.host, providerSessionId: row.providerSessionId, instance: row.instance, agentUuid: row.agentUuid, workspaceId: row.workspaceId, at: row.at };
    const keyRecords = byKey.get(slot.kh) ?? [];
    const latest = keyRecords.at(-1);
    const key = { confirmedRecords: keyRecords.length, ...(latest ? { latest: { ...ref(latest), instance: latest.instance } } : {}) };
    const instance = instanceState(root, row.instance);
    const proofInstance = slot.proof && slot.proof.instance === row.instance;
    const reason = !slot.proof ? "slot carries no possession receipt"
      : !proofInstance ? "receipt instance differs from the slot line instance"
        : receiptMismatch(root, slot.proof, true)
          ?? (!instance.instanceKeysPresent ? "instance key files are absent" : !instance.instanceRegistered ? "instance is not registered" : undefined);
    const receipt = { valid: reason === undefined, ...(reason ? { reason } : {}), ...instance };
    const common = { name, kind: "slot" as const, file, kh: slot.kh, pred: slot.pred, lineId: slot.lineId, lineIdRecomputed: bindingLineId(slot.line), binding, key, receipt };
    const committed = byLineId.get(slot.lineId);
    if (committed && committed.bytes.equals(Buffer.from(slot.line, "utf8"))) {
      findings.push({ ...common, verdict: "REDUNDANT", movableByDefault: true, committedAt: ref(committed),
        detail: `identity/bindings.jsonl line ${committed.line} (byte ${committed.byteOffset}) is byte-identical to the slot line (sha256 ${committed.lineId}). The slot can move even if its proof has expired.` });
      continue;
    }
    if (typeof row.providerSessionId === "string" && isFallbackProviderSessionId(row.providerSessionId)) {
      findings.push({ ...common, verdict: "UNBOUND-FALLBACK", movableByDefault: false,
        detail: "This slot has no committed line. Fence repair skips it because a fallback id cannot bind a conversation. Keep it for inspection or move it with --include-slot." });
      continue;
    }
    const predIndex = keyRecords.findIndex((record) => record.lineId === slot!.pred);
    const superseded = latest !== undefined && (slot.pred === "genesis" || (predIndex >= 0 && predIndex < keyRecords.length - 1));
    const who = `instance ${String(row.instance)} for session ${String(row.host)}/${String(row.providerSessionId)}`;
    if (superseded) {
      findings.push({ ...common, verdict: "SUPERSEDED", movableByDefault: false,
        detail: `not committed, and this key already has a later confirmed binding (line ${latest!.line}, instance ${String(latest!.instance)}); rolling it forward would re-append an older binding of ${who}; move only by explicit per-entry flag` });
      continue;
    }
    if (!receipt.valid) {
      findings.push({ ...common, verdict: "INVALID-RECEIPT", movableByDefault: false,
        detail: `not committed and its possession receipt no longer revalidates (${reason}); the fence skips it, so only this key stays blocked; moving it LOSES the binding of ${who} (that session then reclaims an older binding or mints a new identity); move only by explicit per-entry flag` });
      continue;
    }
    findings.push({ ...common, verdict: "PENDING", movableByDefault: false,
      detail: `not committed, receipt valid: the next identity fence acquisition rolls it forward; moving it LOSES the binding of ${who}; move only by explicit per-entry flag` });
  }
  return { identityDir, commitsDir, journal: { records: journal.records.length, unterminatedTailBytes: journal.tail }, canonical: CANONICAL_LINE_ID, findings };
}

/**
 * Open MCP connections memoize an identity failure. A connection whose identity
 * failed with identity_storage_failed re-evaluates once when the content of
 * identity/commits/ changes; any connection still failing must be reconnected.
 */
export const RECONNECT_HINT =
  "MCP connections opened before this repair: an identity_storage_failed connection re-evaluates on its next tool call once identity/commits/ changed; if it still reports identity_failed, reconnect the h2a MCP server (/mcp -> reconnect, or restart the session).";

export interface IdentityQuarantineResult {
  readonly quarantineDir?: string;
  readonly moved: ReadonlyArray<{ readonly name: string; readonly verdict: IdentitySlotVerdict; readonly explicit: boolean }>;
  readonly retained: ReadonlyArray<{ readonly name: string; readonly verdict: IdentitySlotVerdict }>;
  readonly inspection: IdentitySlotInspection;
  readonly auditFile?: string;
}

export class IdentityQuarantineRefusedError extends Error {
  constructor(message: string) { super(message); this.name = "IdentityQuarantineRefusedError"; }
}

function stampOf(now: Date): string {
  return `${now.toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
}

/**
 * Move REDUNDANT slots and orphan tmp names (plus the explicitly named
 * entries) into `identity/commits.quarantine/<stamp>/`, under the identity
 * fence. Re-inspects under the fence (after its ordinary repair), writes the
 * manifest before any move, renames (never unlinks), then appends one durable
 * audit line to `identity/commits.quarantine/audit.jsonl`.
 */
export function quarantineIdentitySlots(root: string, options: { readonly include?: readonly string[]; readonly now?: () => Date; readonly operator?: string; readonly timeoutMs?: number } = {}): IdentityQuarantineResult {
  const identityDir = join(root, "identity");
  const include = new Set(options.include ?? []);
  return withIdentityFenceSync(join(identityDir, ".lock"), (lease) => {
    const inspection = inspectIdentitySlots(root);
    const known = new Set(inspection.findings.map((f) => f.name));
    const unknown = [...include].filter((name) => !known.has(name));
    if (unknown.length) throw new IdentityQuarantineRefusedError(`explicit entries not found in identity/commits: ${unknown.join(", ")}`);
    const selected = inspection.findings.filter((f) => f.movableByDefault || include.has(f.name));
    const retained = inspection.findings.filter((f) => !selected.includes(f)).map((f) => ({ name: f.name, verdict: f.verdict }));
    if (!selected.length) return { moved: [], retained, inspection };
    const now = (options.now ?? (() => new Date()))();
    const base = join(identityDir, "commits.quarantine");
    const quarantineDir = join(base, stampOf(now));
    if (!lease.stillHeld()) throw new Error("identity fence lost before quarantine");
    lease.beginMutation();
    ensureDurableDirectory(quarantineDir);
    const moved = selected.map((f) => ({ name: f.name, verdict: f.verdict, explicit: !f.movableByDefault }));
    const manifest = { version: 1, at: now.toISOString(), operator: options.operator ?? "owner-terminal", canonical: CANONICAL_LINE_ID,
      moves: selected.map((f) => ({ from: `identity/commits/${f.name}`, to: f.name, verdict: f.verdict, explicit: !f.movableByDefault, detail: f.detail,
        file: f.file, ...(f.lineId ? { lineId: f.lineId } : {}), ...(f.committedAt ? { committedAt: f.committedAt } : {}), ...(f.binding ? { binding: f.binding } : {}),
        ...(f.receipt ? { receipt: f.receipt } : {}), ...(f.linkedSlot ? { linkedSlot: f.linkedSlot } : {}) })) };
    const manifestFd = openSync(join(quarantineDir, "manifest.json"), "wx", 0o600);
    try { writeComplete(manifestFd, `${JSON.stringify(manifest, null, 2)}\n`); fsyncSync(manifestFd); } finally { closeSync(manifestFd); }
    syncDirectory(quarantineDir);
    for (const f of selected) {
      if (!lease.stillHeld()) throw new Error("identity fence lost during quarantine");
      renameSync(join(inspection.commitsDir, f.name), join(quarantineDir, f.name));
    }
    syncDirectory(inspection.commitsDir);
    syncDirectory(quarantineDir);
    const auditFile = join(base, "audit.jsonl");
    appendDurable(auditFile, `${JSON.stringify({ at: now.toISOString(), action: "identity-slot-quarantine", operator: manifest.operator,
      quarantineDir: quarantineDir.slice(identityDir.length + 1), moved, retained })}\n`, lease.stillHeld);
    lease.endMutation();
    return { quarantineDir, moved, retained, inspection, auditFile };
    // Explicitly named entries (e.g. an incomplete slot that makes the journal
    // repair refuse the fence) are left out of this acquisition's repair: they
    // are moved aside under the same fence instead.
  }, { timeoutMs: options.timeoutMs ?? 5000, excludeSlotNames: [...include] });
}
