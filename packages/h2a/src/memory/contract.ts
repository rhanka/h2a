/**
 * What a memory answer must look like before h2a relies on it: the published
 * output schema of the called tool, then correspondence with the request.
 */
import { findMemoryTool } from "@sentropic/mcp-platform/memory";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";

import { canonicalize } from "../canonical.js";
import { closed, isRecord, text } from "./binding.js";
import { MemoryUnavailableError } from "./mode.js";

const ajv = new Ajv2020({ strict: false });
const compiled = new Map<string, ValidateFunction>();

function matchesSchema(name: string, answer: unknown): boolean {
  let validate = compiled.get(name);
  if (!validate) {
    const schema = findMemoryTool(name)?.outputSchema;
    if (!schema) return false;
    compiled.set(name, validate = ajv.compile(structuredClone(schema) as object));
  }
  return validate(answer);
}

const field = (value: unknown, key: string): unknown => isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;

/** The answer names the record or candidate that was asked for. */
function corresponds(name: string, args: Record<string, unknown>, value: unknown): boolean {
  if (name === "engram_memory_get") {
    return field(field(value, "record"), "record_id") === args.record_id && field(field(value, "read_receipt"), "record_id") === args.record_id;
  }
  return name !== "engram_memory_request_admission" || field(field(value, "outcome"), "candidate_id") === args.candidate_id;
}

/** The published value of one successful answer. */
export function acceptToolValue(name: string, args: Record<string, unknown>, answer: unknown): Record<string, unknown> {
  const value = field(field(answer, "output"), "value");
  if (!matchesSchema(name, answer) || !isRecord(value) || !corresponds(name, args, value)) throw new MemoryUnavailableError("memory-response-invalid");
  return value;
}

/** A removal is complete only when the host proved it on its projection surfaces; until then the record is merely absent from search and get. */
export const removalProven = (value: Record<string, unknown>): boolean =>
  value.projection_invalidation === "complete" && text(value.coverage_receipt_digest);

/** Delivery status is kept as received: a commit alone does not prove journal delivery. */
export interface IngestReceipt {
  readonly commitId: string;
  readonly journalCursor: string;
  readonly contentDigest: string;
  readonly degraded: boolean;
  /** Units committed but not yet delivered to the journal. */
  readonly pendingOutboxUnits: number;
}

export function acceptIngestReceipt(answer: unknown, citation: { readonly contentDigest: string }): IngestReceipt {
  if (!closed(answer, {
    commitId: text,
    journalCursor: value => typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value),
    citation: value => isRecord(value) && canonicalize(value) === canonicalize(citation),
    degraded: value => typeof value === "boolean",
    pendingOutboxUnits: value => Number.isSafeInteger(value) && (value as number) >= 0
  })) throw new MemoryUnavailableError("memory-response-invalid");
  const { commitId, journalCursor, degraded, pendingOutboxUnits } = answer as unknown as IngestReceipt;
  return Object.freeze({ commitId, journalCursor, contentDigest: citation.contentDigest, degraded, pendingOutboxUnits });
}
