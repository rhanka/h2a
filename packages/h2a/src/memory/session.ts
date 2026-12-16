/**
 * Memory of one running session.
 *
 * Every operation proves the association again, resolves the binding and the
 * enrollment again, and reads the mandate again: nothing is trusted from the
 * launch. A session launched without memory has no marker and makes no call.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import { canonicalize, computeHash } from "../canonical.js";
import type { H2AJournalEntry } from "../journal.js";
import type { LocalStore } from "../runtime/local-files/store.js";
import { deriveWorktreeId, isRecord } from "./binding.js";
import { MemoryToolError, openMemoryClient, verifiedDigest, type CitedSource, type MemoryClient, type MemoryServiceBinder } from "./client.js";
import { removalProven } from "./contract.js";
import { mandateAuthority, sessionMandates } from "./mandate.js";
import { MemoryUnavailableError } from "./mode.js";
import { claimMemorySession, retainMandate } from "./sessions.js";

/** What the shim captured from the native session; only names, never an authority. */
export interface NativeSession {
  readonly host: string;
  /** Name of the terminal this process runs in. */
  readonly terminal?: string;
  readonly conversationId?: string;
  /** `H2A_MEMORY_SESSION` as received. */
  readonly marker?: string;
}

export interface SessionMemoryHost {
  readonly store: LocalStore;
  readonly workspace: string;
  readonly service: MemoryServiceBinder;
  /** The verified instance of this attachment, or undefined while it has none. */
  readonly instance: () => string | undefined;
  readonly native?: NativeSession;
}

export interface MemoryDelivery {
  readonly event: Readonly<Record<string, unknown>>;
  readonly decision?: Readonly<Record<string, unknown>>;
}

const MARKER = /^(h2a-[\w.-]+):(session:[0-9a-f]{64})$/;
const JOURNAL_SOURCE = /^h2a:journal\/([^/]+)\/(0|[1-9]\d*)$/;
const WORKSPACE_SOURCE = "workspace:";
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
/** Tools that write. Their published schema accepts shorter keys than the engine does. */
const WRITES = new Set(["capture", "request_admission", "withdraw", "forget"].map(name => `engram_memory_${name}`));
const MIN_IDEMPOTENCY_KEY = 16;
const REMOVAL_NOT_PROVEN = "removal not proven complete: the record is absent from search and get, but the deployment has not proven its projection surfaces";

const journalSource = (negotiationId: string, sequence: number): string => `h2a:journal/${encodeURIComponent(negotiationId)}/${sequence}`;

/** The exact bytes a journal entry hashes, verified against its own content digest. */
function journalEvent(negotiationId: string, entry: H2AJournalEntry<unknown>): CitedSource & { readonly bytes: string; readonly digest: string } {
  const { protocol: _p, version: _v, sequence, prevHash: _h, contentHash, ...payload } = entry;
  const bytes = canonicalize(payload);
  if (computeHash(payload) !== contentHash) throw new MemoryUnavailableError("memory-citation-unverified");
  return { sourceRef: journalSource(negotiationId, sequence), locator: { scheme: "journal-sequence", value: String(sequence) }, bytes, digest: contentHash };
}

const failure = (error: unknown): { reason: string; code?: string } => {
  if (error instanceof MemoryToolError) return { reason: "memory-service-unavailable", code: error.code };
  const { reason, code } = error instanceof MemoryUnavailableError ? error : new MemoryUnavailableError("memory-service-unavailable");
  return { reason, ...(code ? { code } : {}) };
};

export function sessionMemory(host: SessionMemoryHost) {
  const { store, native } = host;
  const root = store.paths.root;

  /** The client of this session, or a refusal when it is not the launched one. */
  async function open(): Promise<{ client: MemoryClient; purposeRef: string }> {
    const [, terminal, sessionPseudoId] = MARKER.exec(native?.marker ?? "") ?? [];
    const instance = host.instance();
    if (!native || !sessionPseudoId || terminal !== native.terminal || instance === undefined) throw new MemoryUnavailableError("memory-session-unverified");
    const { hostScope } = host.service(instance);
    const session = claimMemorySession(root, { sessionPseudoId, host: native.host, instance, derivedWorktreeId: deriveWorktreeId(hostScope, host.workspace),
      ...(native.conversationId ? { conversationId: native.conversationId } : {}) });
    if (!session) throw new MemoryUnavailableError("memory-session-unverified");
    const service = host.service(session.principalRef);
    const authority = mandateAuthority(sessionMandates(store, instance, session.mandates), mandate => {
      if (!session.mandates?.some(({ id }) => id === mandate.id)) retainMandate(root, sessionPseudoId, mandate);
    });
    return { client: await openMemoryClient(service, session, authority), purposeRef: service.purposeRef };
  }

  /** The bytes a tool call says it cites, read by h2a from a source it holds. */
  function readSource(sourceRef: unknown): string | Uint8Array | undefined {
    if (typeof sourceRef !== "string") return undefined;
    const [, negotiationId, sequence] = JOURNAL_SOURCE.exec(sourceRef) ?? [];
    if (negotiationId !== undefined) {
      const id = decodeURIComponent(negotiationId);
      const entry = store.readNegotiationJournal(id).find(item => item.sequence === Number(sequence));
      return entry && journalEvent(id, entry).bytes;
    }
    if (!sourceRef.startsWith(WORKSPACE_SOURCE)) return undefined;
    const workspace = realpathSync(host.workspace), path = realpathSync(join(workspace, sourceRef.slice(WORKSPACE_SOURCE.length)));
    const inside = relative(workspace, path);
    if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return undefined;
    const stat = statSync(path);
    return stat.isFile() && stat.size <= MAX_SOURCE_BYTES ? readFileSync(path) : undefined;
  }

  /** A capture may only cite sources h2a can read back with the stated digest. */
  function verifyCitations({ payload, evidence }: Record<string, unknown>): void {
    const cited = new Map<unknown, unknown>();
    const citations = isRecord(payload) && Array.isArray(payload.citations) ? payload.citations : [];
    for (const citation of citations.length ? citations : [undefined]) {
      const { source_ref, content_digest } = isRecord(citation) ? citation : {};
      let bytes: string | Uint8Array | undefined;
      try { bytes = readSource(source_ref); } catch { bytes = undefined; }
      if (bytes === undefined || verifiedDigest({ sourceRef: String(source_ref), locator: { scheme: "", value: "" }, bytes }) !== content_digest) {
        throw new MemoryUnavailableError("memory-citation-unverified");
      }
      cited.set(source_ref, content_digest);
    }
    if (!isRecord(evidence) || evidence.evidence_digest === undefined || cited.get(evidence.evidence_ref) !== evidence.evidence_digest) {
      throw new MemoryUnavailableError("memory-citation-unverified");
    }
  }

  /** The purpose comes from deployment policy: filled when absent, refused when different. */
  function withPurpose(name: string, args: Record<string, unknown>, purposeRef: string): Record<string, unknown> {
    const target = name === "engram_memory_capture" ? args.payload
      : name === "engram_memory_search" || name === "engram_memory_get" ? args : undefined;
    if (!isRecord(target)) return args;
    if (target.purpose_ref !== undefined && target.purpose_ref !== purposeRef) throw new MemoryUnavailableError("memory-purpose-unapproved");
    const filled = { ...target, purpose_ref: purposeRef };
    return target === args ? filled : { ...args, payload: filled };
  }

  return Object.freeze({
    /** Deliver one entry this session just wrote; an explicit decision is also proposed. Never throws. */
    async deliver(negotiationId: string, entry: H2AJournalEntry<unknown>): Promise<MemoryDelivery> {
      let client: MemoryClient, source: ReturnType<typeof journalEvent>, event: MemoryDelivery["event"];
      try {
        source = journalEvent(negotiationId, entry);
        ({ client } = await open());
        const receipt = await client.recordEvent({ entryId: source.sourceRef, ordinal: entry.sequence + 1, text: source.bytes });
        event = { delivered: true, source_ref: source.sourceRef, content_digest: receipt.contentDigest, commit_id: receipt.commitId,
          journal_cursor: receipt.journalCursor, degraded: receipt.degraded, pending_outbox_units: receipt.pendingOutboxUnits };
      } catch (error) {
        return { event: { delivered: false, ...failure(error) } };
      }
      const body: unknown = entry.body;
      if (!isRecord(body) || body.kind !== "decision" || typeof body.text !== "string" || body.text.trim() === "") return { event };
      try {
        const captured = await client.captureDecision({ decisionId: source.sourceRef, text: body.text, at: Date.parse(entry.createdAt), source });
        return { event, decision: { ...captured, source_ref: source.sourceRef } };
      } catch (error) {
        return { event, decision: { status: "not_captured", ...failure(error) } };
      }
    },

    /** One `engram_memory_*` call of the session: its published envelope as an MCP result, or a refusal. */
    async call(name: string, args: Record<string, unknown>): Promise<unknown> {
      try {
        const { client, purposeRef } = await open();
        if (WRITES.has(name) && !(typeof args.idempotency_key === "string" && args.idempotency_key.length >= MIN_IDEMPOTENCY_KEY)) {
          throw new MemoryUnavailableError("memory-idempotency-key-invalid");
        }
        if (name === "engram_memory_capture") verifyCitations(args);
        const { answer, value } = await client.invoke(name, withPurpose(name, args, purposeRef));
        const notes = name === "engram_memory_forget" && !removalProven(value) ? [REMOVAL_NOT_PROVEN] : [];
        return { content: [JSON.stringify(answer), ...notes].map(text => ({ type: "text", text })), structuredContent: answer, isError: false };
      } catch (error) {
        const { reason, code } = error instanceof MemoryToolError ? { reason: error.code, code: undefined } : failure(error);
        return { ok: false, error: { code: "handler_error", message: `${name}: ${reason}${code ? ` (${code})` : ""}`, retriable: false } };
      }
    }
  });
}
