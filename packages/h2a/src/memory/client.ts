/**
 * Bounded client of the host memory service.
 *
 * No operation takes a tenant, a workspace or a principal: the host resolves
 * them on every call. There is no admission operation either, since a session
 * may only request one.
 */
import { createHash } from "node:crypto";

import { acceptSessionBinding, H2A_SESSION_META_KEY, isRecord, type SessionCallerRefV1 } from "./binding.js";
import { acceptIngestReceipt, acceptToolValue, type IngestReceipt } from "./contract.js";
import { CAPTURE_RIGHT, CONTEXT_RIGHT, LIFECYCLE_RIGHT, MANDATE_HEADER, type MemoryAuthority } from "./mandate.js";
import { codeOf, MemoryUnavailableError, type MemoryUnavailableReason } from "./mode.js";

export interface MemoryCall {
  /** MCP `_meta` to carry verbatim: the closed caller record and nothing else. */
  readonly meta: Readonly<Record<string, unknown>>;
  /** Transport headers to carry verbatim: the signed mandate, or nothing. */
  readonly headers: Readonly<Record<string, string>>;
  /** Aborted when the call exceeds its time budget. */
  readonly signal: AbortSignal;
}

/** Trusted transport of ONE verified principal, from the host's memory registration. */
export interface MemoryServicePort {
  /** Stable scope of this host in the canonical worktree id. */
  readonly hostScope: string;
  readonly purposeRef: string;
  /** Time budget of one call; 5 s by default, 10 s at most. */
  readonly timeoutMs?: number;
  /** `{ binding, enrollment }` for this caller, or null when the host refuses it. */
  resolveSession(call: MemoryCall): Promise<unknown>;
  /** One `engram_memory_*` call, answered with its published result envelope. */
  callTool(name: string, args: Record<string, unknown>, call: MemoryCall): Promise<unknown>;
  /** Session-front ingest of one work event. */
  ingest(input: Record<string, unknown>, call: MemoryCall): Promise<unknown>;
}

/** The transport scoped to one verified principal, resolved by the host for each use. */
export type MemoryServiceBinder = (principalRef: string) => MemoryServicePort;

/** A typed refusal from the provider. Its free-text message is never carried. */
export class MemoryToolError extends Error {
  constructor(readonly code: string) {
    super(`memory service refused: ${code}`);
    this.name = "MemoryToolError";
  }
}

export interface SourcedDecision {
  readonly decisionId: string;
  readonly text: string;
  readonly source: CitedSource;
  /** Epoch milliseconds of the decision. */
  readonly at: number;
}

/** A source h2a has read itself: the digest always comes from these exact bytes. */
export interface CitedSource {
  readonly sourceRef: string;
  readonly locator: { readonly scheme: string; readonly value: string };
  readonly bytes: string | Uint8Array;
  /** Digest recorded elsewhere for the same source; a difference refuses the citation. */
  readonly digest?: string;
}

/** Digest of the cited bytes, or a refusal when they are missing or differ from the expected digest. */
export function verifiedDigest(source: CitedSource | undefined): string {
  const digest = source?.bytes?.length ? `sha256:${createHash("sha256").update(source.bytes).digest("hex")}` : undefined;
  if (digest === undefined || (source?.digest !== undefined && source.digest !== digest)) throw new MemoryUnavailableError("memory-citation-unverified");
  return digest;
}

export type MemoryClient = Awaited<ReturnType<typeof openMemoryClient>>;

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 10_000;
const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const digestOf = (text: string): string => `sha256:${sha256Hex(text)}`;
const idempotencyKey = (...parts: string[]): string => `idem:v1:${sha256Hex(JSON.stringify(parts))}`;

/** What the coded refusals of the host mean for a session; every other code is a failure of the service. */
const REFUSALS = new Map<string, MemoryUnavailableReason>([
  ["memory_host_unbound", "memory-service-not-bound"],
  ["memory_session_carrier_invalid", "memory-binding-unavailable"],
  ["memory_caller_unverified", "memory-binding-unavailable"],
  ["memory_session_unverified", "memory-binding-unavailable"],
  ["session_caller_mismatch", "memory-binding-unavailable"],
  ["memory_workspace_not_enrolled", "memory-enrollment-absent"],
  ["memory_journal_disabled", "memory-enrollment-absent"],
  ["memory_authority_absent", "memory-authority-absent"],
  ["authority_unverified", "memory-authority-refused"]
]);
function refusal(error: unknown): MemoryUnavailableError {
  const code = codeOf(error);
  return new MemoryUnavailableError(REFUSALS.get(code ?? "") ?? "memory-service-unavailable", code);
}
/** The one fault the host declares transient. */
const isTransient = (error: unknown): boolean =>
  codeOf(error) === "cluster_mesh_memory_degraded" && (error as { retriable?: unknown }).retriable === true;

/**
 * Resolve the caller once, then expose the operations of this session. Without
 * an authority every write is refused here, before anything is sent.
 */
export async function openMemoryClient(service: MemoryServicePort, caller: SessionCallerRefV1, authority?: MemoryAuthority) {
  const meta = Object.freeze({
    [H2A_SESSION_META_KEY]: Object.freeze({ sessionPseudoId: caller.sessionPseudoId, derivedWorktreeId: caller.derivedWorktreeId })
  });
  const budget = Math.min(MAX_TIMEOUT_MS, Math.max(1, service.timeoutMs ?? DEFAULT_TIMEOUT_MS));

  async function bounded(run: (call: MemoryCall) => Promise<unknown>, mandate?: string): Promise<unknown> {
    const headers: Record<string, string> = mandate === undefined ? {} : { [MANDATE_HEADER]: mandate };
    Object.freeze(headers);
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { reject(new MemoryUnavailableError("memory-timeout")); abort.abort(); }, budget);
    });
    const attempt = async (): Promise<unknown> => run({ meta, headers, signal: abort.signal });
    try {
      // One retry of the same call, idempotency key included, within the same budget.
      return await Promise.race([attempt().catch(error => isTransient(error) && !abort.signal.aborted ? attempt() : Promise.reject(error)), expired]);
    } catch (error) {
      throw error instanceof MemoryUnavailableError ? error : refusal(error);
    } finally {
      clearTimeout(timer);
    }
  }
  const { session_pseudo_id: session, workspace_id: workspace } = acceptSessionBinding(await bounded(call => service.resolveSession(call)), caller);

  /** One mandate granting all these rights, or a refusal before anything is sent. */
  const authorized = (...rights: string[]): string => {
    const mandate = authority?.header(workspace, rights);
    if (mandate === undefined) throw new MemoryUnavailableError("memory-authority-absent");
    return mandate;
  };
  /** One call, answered with the whole published envelope once its value is accepted. */
  async function invoke(name: string, args: Record<string, unknown>): Promise<{ answer: unknown; value: Record<string, unknown> }> {
    // The host binds a tool call under its mandate: one that cannot assemble this context
    // would cost the session its binding. A read goes without it, a capture cannot.
    const removal = name === "engram_memory_withdraw" || name === "engram_memory_forget";
    const mandate = name === "engram_memory_capture" ? authorized(CAPTURE_RIGHT, CONTEXT_RIGHT)
      : (removal ? authority?.header(workspace, [LIFECYCLE_RIGHT, CONTEXT_RIGHT]) : undefined) ?? authority?.header(workspace, [CONTEXT_RIGHT]);
    const answer = await bounded(call => service.callTool(name, args, call), mandate);
    const code = isRecord(answer) && answer.ok === false ? codeOf(answer.error) : undefined;
    if (code) throw new MemoryToolError(code);
    return { answer, value: acceptToolValue(name, args, answer) };
  }
  const tool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => (await invoke(`engram_memory_${name}`, args)).value;

  return Object.freeze({
    invoke,
    search: (query: string, limit: number) => tool("search", { query, purpose_ref: service.purposeRef, limit }),
    get: (recordId: string) => tool("get", { record_id: recordId, purpose_ref: service.purposeRef }),
    /** Commit one work event of this session; a retry of the same entry is idempotent. */
    async recordEvent(event: { entryId: string; ordinal: number; text: string }): Promise<IngestReceipt> {
      const contentDigest = digestOf(event.text), mandate = authorized(CAPTURE_RIGHT);
      const citation = { sessionId: session, entryId: event.entryId, ordinal: event.ordinal, contentDigest };
      return acceptIngestReceipt(await bounded(call => service.ingest({
        citation,
        metamodelClass: "raw_event",
        payloadDigestSha256: contentDigest,
        idempotencyKey: idempotencyKey("event", session, event.entryId),
        transcriptUtf8: event.text
      }, call), mandate), citation);
    },
    /** Propose one sourced decision. It stays pending until a reviewer admits it. */
    async captureDecision(decision: SourcedDecision): Promise<Record<string, unknown>> {
      const sourceDigest = verifiedDigest(decision.source), { sourceRef, locator } = decision.source;
      return tool("capture", {
        idempotency_key: idempotencyKey("capture", session, decision.decisionId),
        payload: {
          schema_version: 2,
          purpose_ref: service.purposeRef,
          valid_time: { t: decision.at },
          components: [{ component_id: "decision", kind: "decision", text: decision.text, citation_ids: ["source"] }],
          primary_component_id: "decision",
          primary_event: { at: decision.at, type_ref: "h2a:decision", citation_id: "source" },
          citations: [{ citation_id: "source", source_ref: sourceRef, locator: { ...locator }, content_digest: sourceDigest }]
        },
        evidence: { evidence_ref: sourceRef, evidence_digest: sourceDigest, citation_ids: ["source"] }
      });
    },
    requestAdmission: (candidateId: string) =>
      tool("request_admission", { candidate_id: candidateId, idempotency_key: idempotencyKey("admission", session, candidateId) }),
    /** Remove a candidate that is still pending. */
    withdraw: (candidateId: string, reasonRef: string) =>
      tool("withdraw", { candidate_id: candidateId, idempotency_key: idempotencyKey("withdraw", session, candidateId), reason_ref: reasonRef }),
    /** Remove an admitted record from recall. */
    forget: (recordId: string, reasonRef: string) =>
      tool("forget", { record_id: recordId, idempotency_key: idempotencyKey("forget", session, recordId), reason_ref: reasonRef })
  });
}
