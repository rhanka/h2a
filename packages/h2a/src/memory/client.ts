/**
 * Bounded client of the host memory service.
 *
 * No operation takes a tenant, a workspace or a principal: the host resolves
 * them on every call. There is no admission operation either, since a session
 * may only request one.
 */
import { createHash } from "node:crypto";

import { acceptSessionBinding, H2A_SESSION_META_KEY, isRecord, type SessionCallerRefV1 } from "./binding.js";
import { MemoryUnavailableError } from "./mode.js";

export interface MemoryCall {
  /** MCP `_meta` to carry verbatim: the closed caller record and nothing else. */
  readonly meta: Readonly<Record<string, unknown>>;
  /** Aborted when the call exceeds its time budget. */
  readonly signal: AbortSignal;
}

/** Trusted transport supplied by the host with its memory registration. */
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
  readonly sourceRef: string;
  readonly locator: { readonly scheme: string; readonly value: string };
  /** Digest of the cited source; defaults to the decision text, the only bytes held here. */
  readonly sourceDigest?: string;
  /** Epoch milliseconds of the decision. */
  readonly at: number;
}

export type MemoryClient = Awaited<ReturnType<typeof openMemoryClient>>;

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 10_000;
const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const digestOf = (text: string): string => `sha256:${sha256Hex(text)}`;
const idempotencyKey = (...parts: string[]): string => `idem:v1:${sha256Hex(JSON.stringify(parts))}`;

/** A short machine code, or nothing: free text from the service is never reported. */
function codeOf(error: unknown): string | undefined {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(code) ? code : undefined;
}

function unwrap(answer: unknown): Record<string, unknown> {
  if (isRecord(answer) && answer.ok === true && isRecord(answer.output) && answer.output.schema_version === 1 && isRecord(answer.output.value)) {
    return answer.output.value;
  }
  const code = isRecord(answer) && answer.ok === false ? codeOf(answer.error) : undefined;
  if (code) throw new MemoryToolError(code);
  throw new MemoryUnavailableError("memory-response-invalid");
}

/** Resolve the caller once, then expose the operations of this session. */
export async function openMemoryClient(service: MemoryServicePort, caller: SessionCallerRefV1) {
  const meta = Object.freeze({
    [H2A_SESSION_META_KEY]: Object.freeze({ sessionPseudoId: caller.sessionPseudoId, derivedWorktreeId: caller.derivedWorktreeId })
  });
  const budget = Math.min(MAX_TIMEOUT_MS, Math.max(1, service.timeoutMs ?? DEFAULT_TIMEOUT_MS));

  async function bounded(run: (call: MemoryCall) => Promise<unknown>): Promise<unknown> {
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { reject(new MemoryUnavailableError("memory-timeout")); abort.abort(); }, budget);
    });
    try {
      return await Promise.race([Promise.resolve().then(() => run({ meta, signal: abort.signal })), expired]);
    } catch (error) {
      throw error instanceof MemoryUnavailableError ? error : new MemoryUnavailableError("memory-service-unavailable", codeOf(error));
    } finally {
      clearTimeout(timer);
    }
  }
  const tool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> =>
    unwrap(await bounded(call => service.callTool(`engram_memory_${name}`, args, call)));

  const session = acceptSessionBinding(await bounded(call => service.resolveSession(call)), caller).session_pseudo_id;

  return Object.freeze({
    search: (query: string, limit: number) => tool("search", { query, purpose_ref: service.purposeRef, limit }),
    get: (recordId: string) => tool("get", { record_id: recordId, purpose_ref: service.purposeRef }),
    /** Commit one work event of this session; a retry of the same entry is idempotent. */
    async recordEvent(event: { entryId: string; ordinal: number; text: string }): Promise<Record<string, unknown>> {
      const contentDigest = digestOf(event.text);
      const receipt = await bounded(call => service.ingest({
        citation: { sessionId: session, entryId: event.entryId, ordinal: event.ordinal, contentDigest },
        metamodelClass: "raw_event",
        payloadDigestSha256: contentDigest,
        idempotencyKey: idempotencyKey("event", session, event.entryId),
        transcriptUtf8: event.text
      }, call));
      if (!isRecord(receipt) || typeof receipt.commitId !== "string") throw new MemoryUnavailableError("memory-response-invalid");
      return receipt;
    },
    /** Propose one sourced decision. It stays pending until a reviewer admits it. */
    captureDecision(decision: SourcedDecision): Promise<Record<string, unknown>> {
      const sourceDigest = decision.sourceDigest ?? digestOf(decision.text);
      return tool("capture", {
        idempotency_key: idempotencyKey("capture", session, decision.decisionId),
        payload: {
          schema_version: 2,
          purpose_ref: service.purposeRef,
          valid_time: { t: decision.at },
          components: [{ component_id: "decision", kind: "decision", text: decision.text, citation_ids: ["source"] }],
          primary_component_id: "decision",
          primary_event: { at: decision.at, type_ref: "h2a:decision", citation_id: "source" },
          citations: [{ citation_id: "source", source_ref: decision.sourceRef, locator: { ...decision.locator }, content_digest: sourceDigest }]
        },
        evidence: { evidence_ref: decision.sourceRef, evidence_digest: sourceDigest, citation_ids: ["source"] }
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
