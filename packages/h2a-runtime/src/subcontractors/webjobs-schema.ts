/**
 * Closed schema for `subcontractors/webjobs.jsonl` (DELTA r2/r3/r4 §2.1, §2.4,
 * §3.2): approved queues, models, labels and outcomes, the 24h registration
 * window, the 1536-byte line ceiling, the root-bound request digest and the
 * source-specific `end` rules. Diagnostics are static codes only.
 */
import { createHash } from "node:crypto";

export const MAX_EVENT_BYTES = 1_536;
const WINDOW_MS = 24 * 3_600_000, SKEW_MS = 5 * 60_000;
export const QUEUES = ["gemini-carbon", "chatgpt-6.2-xhigh"] as const, MODELS = QUEUES;
export const LABELS = ["carbon-review", "chatgpt-review", "mesh-call"] as const;
export const OUTCOMES = ["done", "quota", "no-browser", "signin", "incomplete", "failed"] as const;
const BY_EXIT: Readonly<Record<number, (typeof OUTCOMES)[number]>> = { 0: "done", 75: "quota", 69: "no-browser", 77: "signin" };
const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, ORDER = /^[0-9]{1,6}(\.[0-9]{1,4})?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY = /^[0-9]{13}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY_ID = /^[A-Za-z0-9._:-]{1,64}$/;

export type ExternalJobSource = "web-queue" | "llm-mesh";
export type ExternalJobOutcome = (typeof OUTCOMES)[number];
export type ExternalJobState = "queued" | "running" | ExternalJobOutcome | "stale";
export type StaleReason = "pid-dead" | "silence-timeout" | "max-lifetime" | "reboot";
export type WebjobGrantScope = "webjob.report" | `webjob.report:${string}`;
export type ApprovedQueueId = (typeof QUEUES)[number];
export type ApprovedModelId = (typeof MODELS)[number];
export type AllowedOpLabel = (typeof LABELS)[number];
export type WebjobCode = 0 | 1 | 64 | 65 | 75 | 77;
export interface ProcessIdentity { bootId: string; pid: number; pidStartTime: string }
interface Envelope { scopedKey: string; jobId: string; reporterUuid: string }
type Registration = Envelope & { v: 1; regHash: string; at: string; monoMs: number; conductorUuid: string;
  reporterKeyId: string; authScope: WebjobGrantScope; model: ApprovedModelId; label: AllowedOpLabel; proc: ProcessIdentity };
export type EnqueueEvent = Registration & { event: "enqueue"; source: "web-queue"; queue: ApprovedQueueId; order: string };
export type InitStartEvent = Registration & { event: "init-start"; source: "llm-mesh"; order?: string };
export type StartEvent = Envelope & { v: 1; event: "start"; at: string; proc: ProcessIdentity };
export type HeartbeatEvent = Envelope & { v: 1; event: "heartbeat"; seq: number; at: string; proc: ProcessIdentity };
export type EndEvent = Envelope & { v: 1; event: "end"; at: string; outcome: ExternalJobOutcome; exitCode?: number };
export type ExternalJobEventV1 = EnqueueEvent | InitStartEvent | StartEvent | HeartbeatEvent | EndEvent;
export interface ExternalJobRecord {
  jobId: string; scopedKey: string; regHash: string; source: ExternalJobSource; conductorUuid: string;
  reporterUuid: string; reporterKeyId: string; authScope: WebjobGrantScope; queue?: ApprovedQueueId;
  model: ApprovedModelId; label: AllowedOpLabel; order?: string; state: ExternalJobState;
  staleReason?: StaleReason; outcome?: ExternalJobOutcome; exitCode?: number; proc: ProcessIdentity; lastSeq: number;
  enqueuedAt: string; startedAt?: string; lastSeenAt: string; endedAt?: string; effectiveEndAt?: string; durationMs: number;
}
export interface WebjobMutation {
  kind: "enqueue" | "init-start" | "start" | "heartbeat" | "end"; key: string; reporterUuid: string;
  reporterKeyId?: string; authScope?: WebjobGrantScope; conductorUuid?: string; source?: ExternalJobSource;
  queue?: ApprovedQueueId; model?: ApprovedModelId; label?: AllowedOpLabel; order?: string;
  proc?: ProcessIdentity; seq?: number; exitCode?: number;
}

const SHAPES: Readonly<Record<string, readonly string[]>> = {
  enqueue: ["v", "event", "scopedKey", "jobId", "regHash", "source", "at", "monoMs", "conductorUuid", "reporterUuid",
    "reporterKeyId", "authScope", "queue", "model", "label", "order", "proc"],
  "init-start": ["v", "event", "scopedKey", "jobId", "regHash", "source", "at", "monoMs", "conductorUuid", "reporterUuid",
    "reporterKeyId", "authScope", "model", "label", "order", "proc"],
  start: ["v", "event", "scopedKey", "jobId", "at", "monoMs", "reporterUuid", "proc"],
  heartbeat: ["v", "event", "scopedKey", "jobId", "seq", "at", "monoMs", "reporterUuid", "proc"],
  end: ["v", "event", "scopedKey", "jobId", "at", "reporterUuid", "outcome", "exitCode"],
};
const int = (value: unknown, low: number, high: number) =>
  Number.isSafeInteger(value) && (value as number) >= low && (value as number) <= high;
const pick = <T extends string>(values: readonly T[]) => (value: unknown) => values.some(entry => entry === value);
const RULES: Readonly<Record<string, (value: unknown) => boolean>> = {
  scopedKey: value => typeof value === "string" && value.length > 37 && UUID.test(value.slice(0, 36)) && KEY.test(value.slice(37)),
  jobId: value => typeof value === "string" && /^extjob:[0-9a-f]{24}$/.test(value),
  reporterUuid: value => typeof value === "string" && UUID.test(value),
  conductorUuid: value => typeof value === "string" && UUID.test(value),
  reporterKeyId: value => typeof value === "string" && KEY_ID.test(value),
  regHash: value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value),
  at: value => typeof value === "string" && AT.test(value), monoMs: value => int(value, 0, Number.MAX_SAFE_INTEGER),
  source: pick(["web-queue", "llm-mesh"]), model: pick(MODELS), label: pick(LABELS), queue: pick(QUEUES),
  outcome: pick(OUTCOMES), seq: value => int(value, 1, 1_000_000), exitCode: value => value === undefined || int(value, 0, 255),
  order: value => value === undefined || (typeof value === "string" && value.length <= 11 && ORDER.test(value)),
  authScope: value => value === "webjob.report" || (typeof value === "string" && value.startsWith("webjob.report:")),
  proc: value => typeof value === "object" && value !== null && Object.keys(value).length === 3 &&
    typeof (value as ProcessIdentity).bootId === "string" && (value as ProcessIdentity).bootId.length <= 64 &&
    int((value as ProcessIdentity).pid, 1, 4_194_304) && /^[0-9]{1,20}$/.test(String((value as ProcessIdentity).pidStartTime ?? "")),
};
/** Closed validation of one serialized event. Never echoes the payload. */
export function parseWebjobEvent(raw: unknown): { ok: true; event: ExternalJobEventV1 } | { ok: false; code: 64 } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, code: 64 };
  const event = raw as Record<string, unknown>, shape = SHAPES[String(event.event)], keys = Object.keys(event).sort();
  if (!shape || keys.length !== shape.length || !keys.every((key, index) => key === [...shape].sort()[index])) {
    return { ok: false, code: 64 };
  }
  if (!keys.every(key => (key === "v" ? event.v === 1 : key === "event" || RULES[key]!(event[key])))) return { ok: false, code: 64 };
  const scoped = String(event.scopedKey), scope = String(event.authScope ?? "webjob.report");
  if (event.jobId !== jobIdFor(scoped)) return { ok: false, code: 64 };
  if (scope !== "webjob.report" && scope.slice(14) !== scoped.slice(0, 36)) return { ok: false, code: 64 };
  if (event.event === "enqueue" && event.source !== "web-queue") return { ok: false, code: 64 };
  if (event.event === "init-start" && event.source !== "llm-mesh") return { ok: false, code: 64 };
  return { ok: true, event: event as ExternalJobEventV1 };
}

export const scopedKeyFor = (signerUuid: string, key: string) => `${signerUuid}:${key}`;
export const jobIdFor = (scopedKey: string) =>
  `extjob:${createHash("sha256").update(scopedKey).digest("hex").slice(0, 24)}`;
/** Immutable registration digest: the metadata an exact `enqueue` replay must match (§2.2). */
export const registerHash = (parts: readonly unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
/** Root-bound canonical request digest (§1.2(1)) for the session signature. */
export const webjobRequestDigest = (request: Readonly<Record<string, unknown>>) =>
  createHash("sha256").update(JSON.stringify({ v: 1, ...request })).digest("hex");
export const mapExitCode = (exitCode: number): ExternalJobOutcome | undefined =>
  int(exitCode, 0, 255) ? BY_EXIT[exitCode] ?? "incomplete" : undefined;
/** Registration-only replay window (§2.2(1), r4 §2.2(1)). */
export const keyInWindow = (key: string, nowMs: number): boolean => {
  const epoch = Number(key.slice(0, 13));
  return nowMs - WINDOW_MS <= epoch && epoch <= nowMs + SKEW_MS;
};
/** Source-specific `end` rules (§2.3(2), r4 §2.2(3)), for live rows and tombstones alike. */
export function validateEndFlags(input: { source: ExternalJobSource; exitCode?: number; outcome?: unknown }): 0 | 64 {
  const mapped = input.exitCode === undefined ? undefined : mapExitCode(input.exitCode);
  if (input.exitCode !== undefined && mapped === undefined) return 64;
  if (input.outcome !== undefined && !RULES.outcome!(input.outcome)) return 64;
  if (mapped !== undefined && input.outcome !== undefined && mapped !== input.outcome) return 64;
  if (input.source === "web-queue") return mapped === undefined ? 64 : 0;
  return mapped === undefined && input.outcome === undefined ? 64 : 0;
}
/** Serialize a candidate event and enforce the 1536-byte ceiling before any write (§2.4.2). */
export function serializeWebjobEvent(event: unknown): { ok: true; line: string } | { ok: false; code: 64 } {
  const parsed = parseWebjobEvent(event);
  if (!parsed.ok) return parsed;
  const line = JSON.stringify(parsed.event);
  return Buffer.byteLength(`${line}\n`, "utf8") > MAX_EVENT_BYTES ? { ok: false, code: 64 } : { ok: true, line };
}
export const parseJournal = (text: string): unknown[] => text.split("\n").filter(Boolean).flatMap(line => {
  try { return [JSON.parse(line) as unknown]; } catch { return []; }
});
/** Build the registration event for an authorized `enqueue` / `init-start`. */
export function registrationEvent(mutation: WebjobMutation, ids: { scopedKey: string; jobId: string; at: string }) {
  const source = mutation.source ?? "web-queue", proc = mutation.proc!;
  /* `start` and `heartbeat` are not registrations: they must not carry registration metadata. */
  if (mutation.kind === "start" || mutation.kind === "heartbeat") {
    return mutation.kind === "start"
      ? { v: 1, event: "start", scopedKey: ids.scopedKey, jobId: ids.jobId, at: ids.at, monoMs: Date.parse(ids.at), reporterUuid: mutation.reporterUuid, proc }
      : { v: 1, event: "heartbeat", scopedKey: ids.scopedKey, jobId: ids.jobId, seq: mutation.seq, at: ids.at, monoMs: Date.parse(ids.at), reporterUuid: mutation.reporterUuid, proc };
  }
  const base = { v: 1, event: mutation.kind, scopedKey: ids.scopedKey, jobId: ids.jobId, source, at: ids.at,
    monoMs: Date.parse(ids.at), conductorUuid: mutation.conductorUuid, reporterUuid: mutation.reporterUuid,
    reporterKeyId: mutation.reporterKeyId, authScope: mutation.authScope, model: mutation.model, label: mutation.label,
    regHash: registerHash([mutation.reporterUuid, mutation.conductorUuid, source, mutation.queue ?? null, mutation.model,
      mutation.label, mutation.order ?? null, proc, mutation.authScope]), proc };
  return mutation.kind === "enqueue" ? { ...base, queue: mutation.queue, order: mutation.order }
    : { ...base, ...(mutation.order === undefined ? {} : { order: mutation.order }) };
}
