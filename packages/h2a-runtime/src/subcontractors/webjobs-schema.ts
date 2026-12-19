/**
 * Closed schema for `subcontractors/webjobs.jsonl` (r2 §2.1, r3 §2.1/§2.4.2, r4 §2.2).
 * Diagnostics are static codes and never echo a rejected value.
 */
import { createHash } from "node:crypto";

export const MAX_EVENT_BYTES = 1_536;
export type WatermarkEvent = { v: 1; event: "watermark"; watermarkMs: number };
export const watermarkEvent = (nowMs: number): WatermarkEvent => ({ v: 1, event: "watermark", watermarkMs: nowMs });
export const QUEUES = ["gemini-carbon", "chatgpt-6.2-xhigh"] as const;
/** Schema v2 (web lanes H1): a line names its version; v1 lines keep the v1 sets and exit table. */
export type WebjobVersion = 1 | 2;
export const QUEUES_V2 = [...QUEUES, "gemini-helium", "chatgpt-6.2-sol"] as const;
/** Account aliases only, never an address: the alias is all the journal and the pane may carry. */
export const ACCOUNTS = ["primary", "trash"] as const;
export const HOLD_REASONS = ["quota", "signin", "browser-down", "dom-drift"] as const;
export const LABELS = ["carbon-review", "chatgpt-review", "mesh-call"] as const;
export const OUTCOMES = ["done", "quota", "no-browser", "signin", "incomplete", "failed"] as const;
export const OUTCOMES_V2 = [...OUTCOMES, "no-model", "browser-down", "done-degraded", "wrong-model"] as const;
const BY_EXIT: Readonly<Record<number, (typeof OUTCOMES)[number]>> = { 0: "done", 75: "quota", 69: "no-browser", 77: "signin" };
/* v2: 69 is "no model option" (janitor NO-CARBON); 3 DEGRADED-DOM and 4 WRONG-MODEL as chatgpt-review.mjs; 71 browser down. */
const BY_EXIT_V2: Readonly<Record<number, ExternalJobOutcome>> = { 0: "done", 3: "done-degraded", 4: "wrong-model",
  69: "no-model", 71: "browser-down", 75: "quota", 77: "signin" };
const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, ORDER = /^[0-9]{1,6}(\.[0-9]{1,4})?$/, BOOT_ID = /^[!-~]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const KEY = /^[0-9]{13}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** The epoch a ticket carries; `scopedKey` is `agentUuid:key`, so its prefix is a UUID, not a time. */
export const keyEpochMs = (key: string) => Number(key.slice(0, 13));
const SCOPED = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:[0-9]{13}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY_ID = /^[A-Za-z0-9._:-]{1,64}$/;

export type ExternalJobSource = "web-queue" | "llm-mesh";
export type ExternalJobOutcome = (typeof OUTCOMES_V2)[number];
export type AccountAlias = (typeof ACCOUNTS)[number];
export type HoldReason = (typeof HOLD_REASONS)[number];
export type ExternalJobState = "queued" | "running" | ExternalJobOutcome | "stale";
/** The one liveness predicate in the module: a record and its state answer alike. */
export const isActive = (target: ExternalJobState | { state: ExternalJobState }) =>
  (typeof target === "string" ? target : target.state).match(/^(queued|running)$/) !== null;
export type StaleReason = "pid-dead" | "silence-timeout" | "max-lifetime" | "reboot";
export type WebjobGrantScope = "webjob.report" | `webjob.report:${string}`;
export type ApprovedQueueId = (typeof QUEUES_V2)[number];
export type ApprovedModelId = (typeof QUEUES_V2)[number];
export type AllowedOpLabel = (typeof LABELS)[number];
export type WebjobCode = 0 | 1 | 64 | 65 | 75 | 77;
export interface ProcessIdentity { bootId: string; pid: number; pidStartTime: string }
interface Envelope { scopedKey: string; jobId: string; reporterUuid: string }
type Registration = Envelope & { v: WebjobVersion; regHash: string; at: string; monoMs: number; conductorUuid: string;
  reporterKeyId: string; authScope: WebjobGrantScope; model: ApprovedModelId; label: AllowedOpLabel; proc: ProcessIdentity };
export type EnqueueEvent = Registration & { event: "enqueue"; source: "web-queue"; queue: ApprovedQueueId; order: string;
  slot?: number; account?: AccountAlias };
export type InitStartEvent = Registration & { event: "init-start"; source: "llm-mesh"; order?: string };
export type StartEvent = Envelope & { v: WebjobVersion; event: "start"; at: string; monoMs: number; proc: ProcessIdentity };
export type HeartbeatEvent = Envelope & { v: WebjobVersion; event: "heartbeat"; seq: number; at: string; monoMs: number; proc: ProcessIdentity };
export type EndEvent = Envelope & { v: WebjobVersion; event: "end"; at: string; outcome: ExternalJobOutcome; exitCode?: number;
  holdReason?: HoldReason };
/* A `stale` is written by the sweep, not by an instance, so it carries no reporter (r3 §2.2). */
export type StaleEvent = { v: WebjobVersion; event: "stale"; scopedKey: string; jobId: string; at: string;
  effectiveEndAt: string; reason: StaleReason };
/** Compaction output (inc 4): one snapshot per live record, one tombstone per retired job. */
export type SnapshotEvent = { v: WebjobVersion; event: "snapshot"; record: ExternalJobRecord };
export type TombstoneEvent = { v: WebjobVersion; event: "tombstone"; scopedKey: string; jobId: string; source: ExternalJobSource; reporterUuid: string;
  authScope: WebjobGrantScope; regHash: string; lastSeq: number; state: ExternalJobOutcome | "stale"; outcome?: ExternalJobOutcome; exitCode?: number; expiresAt: string };
export type ExternalJobEventV1 = EnqueueEvent | InitStartEvent | StartEvent | HeartbeatEvent | EndEvent | StaleEvent | SnapshotEvent | TombstoneEvent | WatermarkEvent;
/**
 * A registration is the only event carrying attribution to an instance, so it is
 * the only one that can forge it: `reporterKeyId` must be the key of
 * `reporterUuid`, never another instance's (P0).
 */
export function assertReporterKey(event: unknown, ownerOf: (agentUuid: string) => string | undefined): event is ExternalJobEventV1 {
  if (!record(event)) return false;
  const { event: kind, reporterUuid, reporterKeyId } = event as Record<string, unknown>;
  if (kind !== "enqueue" && kind !== "init-start") return true;
  return typeof reporterUuid === "string" && reporterKeyId === ownerOf(reporterUuid);
}

export interface ExternalJobRecord {
  jobId: string; scopedKey: string; regHash: string; source: ExternalJobSource; conductorUuid: string;
  reporterUuid: string; reporterKeyId: string; authScope: WebjobGrantScope; queue?: ApprovedQueueId;
  model: ApprovedModelId; label: AllowedOpLabel; order?: string; state: ExternalJobState;
  staleReason?: StaleReason; outcome?: ExternalJobOutcome; exitCode?: number; proc: ProcessIdentity; lastSeq: number;
  enqueuedAt: string; startedAt?: string; lastSeenAt: string; endedAt?: string; effectiveEndAt?: string; durationMs: number;
  slot?: number; account?: AccountAlias; holdReason?: HoldReason;
}
/** One validated verb; identity and grant checks belong to the CLI seam (increment 2). */
export interface WebjobMutation {
  kind: "enqueue" | "init-start" | "start" | "heartbeat" | "end"; key: string; reporterUuid: string;
  reporterKeyId?: string; authScope?: WebjobGrantScope; conductorUuid?: string; source?: ExternalJobSource;
  queue?: ApprovedQueueId; model?: ApprovedModelId; label?: AllowedOpLabel; order?: string;
  proc?: ProcessIdentity; seq?: number; exitCode?: number; slot?: number; account?: AccountAlias; holdReason?: HoldReason }

const JOB = ["v", "event", "scopedKey", "jobId"], REG = [...JOB, "regHash", "source", "at", "monoMs", "conductorUuid", "reporterUuid"];
const SHAPES: Readonly<Record<string, readonly string[]>> = {
  enqueue: [...REG, "reporterKeyId", "authScope", "queue", "model", "label", "order", "proc"],
  "init-start": [...REG, "reporterKeyId", "authScope", "model", "label", "order", "proc"],
  start: [...JOB, "at", "monoMs", "reporterUuid", "proc"],
  heartbeat: [...JOB, "seq", "at", "monoMs", "reporterUuid", "proc"],
  end: [...JOB, "at", "reporterUuid", "outcome", "exitCode"],
  stale: [...JOB, "at", "effectiveEndAt", "reason"],
  watermark: ["v", "event", "watermarkMs"], snapshot: ["v", "event", "record"],
  tombstone: [...JOB, "source", "reporterUuid", "authScope", "regHash", "lastSeq", "state", "outcome", "exitCode", "expiresAt"],
};
/** `init-start` may omit `order` (r2 §135, r3 §134): its absence is not a conflict. */
const OPTIONAL: Readonly<Record<string, readonly string[]>> = { "init-start": ["order"], watermark: [], snapshot: [], tombstone: ["outcome", "exitCode"] };
/** Keys only a v2 line may carry, always optional. */
export const V2_KEYS: Readonly<Record<string, readonly string[]>> = { enqueue: ["slot", "account"], end: ["holdReason"] };
const int = (value: unknown, low: number, high: number) =>
  Number.isSafeInteger(value) && (value as number) >= low && (value as number) <= high;
const pick = <T extends string>(values: readonly T[]) => (value: unknown) => values.some(entry => entry === value);
const str = (pattern: RegExp) => (value: unknown) => typeof value === "string" && pattern.test(value);
const record = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
const RULES: Readonly<Record<string, (value: unknown) => boolean>> = {
  scopedKey: str(SCOPED), jobId: str(/^extjob:[0-9a-f]{24}$/), reporterUuid: str(UUID), conductorUuid: str(UUID),
  reporterKeyId: str(KEY_ID), regHash: str(/^[0-9a-f]{64}$/), at: str(AT), expiresAt: str(AT),
  enqueuedAt: str(AT), startedAt: str(AT), lastSeenAt: str(AT), endedAt: str(AT),
  monoMs: value => int(value, 0, Number.MAX_SAFE_INTEGER),
  watermarkMs: value => int(value, 0, Number.MAX_SAFE_INTEGER),
  source: pick(["web-queue", "llm-mesh"]), model: pick(QUEUES), label: pick(LABELS), queue: pick(QUEUES),
  outcome: pick(OUTCOMES), seq: value => int(value, 1, 1_000_000), exitCode: value => value === undefined || int(value, 0, 255),
  durationMs: value => int(value, 0, Number.MAX_SAFE_INTEGER),
  reason: pick(["pid-dead", "silence-timeout", "max-lifetime", "reboot"]),
  staleReason: pick(["pid-dead", "silence-timeout", "max-lifetime", "reboot"]),
  effectiveEndAt: str(AT),
  order: value => value === undefined || (typeof value === "string" && value.length <= 11 && str(ORDER)(value)),
  authScope: value => value === "webjob.report" || (typeof value === "string" && value.startsWith("webjob.report:")),
  state: pick(["queued", "running", ...OUTCOMES, "stale"]), lastSeq: value => int(value, 0, 1_000_000),
  proc: value => record(value) && Object.keys(value as object).length === 3 &&
    str(BOOT_ID)((value as ProcessIdentity).bootId) && int((value as ProcessIdentity).pid, 1, 4_194_304) &&
    /^[0-9]{1,20}$/.test(String((value as ProcessIdentity).pidStartTime ?? "")),
  record: value => recordRule(value, 1),
};
/** v2 widens the closed sets and adds the alias-only keys; every other rule is shared. */
const RULES_V2: Readonly<Record<string, (value: unknown) => boolean>> = { ...RULES,
  model: pick(QUEUES_V2), queue: pick(QUEUES_V2), outcome: pick(OUTCOMES_V2),
  state: pick(["queued", "running", ...OUTCOMES_V2, "stale"]), slot: value => int(value, 1, 12),
  account: pick(ACCOUNTS), holdReason: pick(HOLD_REASONS), record: value => recordRule(value, 2) };
const rulesOf = (version: WebjobVersion) => (version === 2 ? RULES_V2 : RULES);
const required = (rule: (value: unknown) => boolean) => (value: unknown) => value !== undefined && rule(value);

/** The closed key set of a journaled record, and which of its keys may be absent. */
const RECORD_KEYS = ["jobId", "scopedKey", "regHash", "source", "conductorUuid", "reporterUuid", "reporterKeyId",
  "authScope", "queue", "model", "label", "order", "state", "staleReason", "outcome", "exitCode", "proc", "lastSeq",
  "enqueuedAt", "startedAt", "lastSeenAt", "endedAt", "effectiveEndAt", "durationMs", "slot", "account", "holdReason"] as const;
const ruleOf = (key: string, version: WebjobVersion) => rulesOf(version)[key === "staleReason" ? "reason" : key] ?? (() => false);
/* `exitCode` is optional on a record: absent or explicitly undefined, never a stray shape. */
const olr = (key: string, version: WebjobVersion) => key === "exitCode"
  ? (value: unknown) => value === undefined || ruleOf(key, version)(value) : required(ruleOf(key, version));
/**
 * A `snapshot` restores a live record, so its payload is held to the same closed key
 * set and the same typed rules as every event field (P1): a record with an unknown
 * key or a `state` outside the union never enters the fold.
 */
function recordRule(value: unknown, version: WebjobVersion): boolean {
  if (!record(value)) return false;
  const fields = value as Record<string, unknown>, keys = Object.keys(fields);
  return !keys.some(key => !RECORD_KEYS.includes(key as never)) &&
    keys.every(key => olr(key, version)(fields[key]));
}
/** The lowest version whose closed rules hold a record, so compaction never upgrades a v1 job. */
export const recordVersion = (value: ExternalJobRecord): WebjobVersion => (recordRule(value, 1) ? 1 : 2);

/** Closed validation of one serialized event. Never echoes the payload. */
export function parseWebjobEvent(raw: unknown): { ok: true; event: ExternalJobEventV1 } | { ok: false; code: 64 } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, code: 64 };
  const event = raw as Record<string, unknown>, version = event.v === 2 ? 2 : 1, extra = version === 2 ? V2_KEYS[String(event.event)] ?? [] : [];
  const base = SHAPES[String(event.event)], shape = base && [...base, ...extra], rules = rulesOf(version);
  if (!shape || (event.v !== 1 && event.v !== 2)) return { ok: false, code: 64 };
  const keys = Object.keys(event), optional = [...(OPTIONAL[String(event.event)] ?? []), ...extra];
  if (keys.some(key => !shape.includes(key)) || shape.some(key => !optional.includes(key) && !keys.includes(key)))
    return { ok: false, code: 64 };
  if (!keys.every(key => key === "v" || key === "event" || rules[key]!(event[key]))) return { ok: false, code: 64 };
  /* Line 1 is a bare watermark: no job identity, so the envelope checks below do not apply. */
  if (event.event === "watermark") return { ok: true, event: event as unknown as ExternalJobEventV1 };
  /* A snapshot wraps a whole record: closed keys and typed rules, exactly like a line. */
  if (event.event === "snapshot") return recordRule(event.record, version)
    ? { ok: true, event: event as unknown as ExternalJobEventV1 } : { ok: false, code: 64 };
  const scoped = String(event.scopedKey), scope = String(event.authScope ?? "webjob.report");
  if (event.jobId !== jobIdFor(scoped)) return { ok: false, code: 64 };
  if (scope !== "webjob.report" && scope.slice(14) !== scoped.slice(0, 36)) return { ok: false, code: 64 };
  if (event.event === "enqueue" && event.source !== "web-queue") return { ok: false, code: 64 };
  if (event.event === "init-start" && event.source !== "llm-mesh") return { ok: false, code: 64 };
  return { ok: true, event: event as unknown as ExternalJobEventV1 };
}

/** Every event envelope carries the job id derived from its `scopedKey`. */
export const jobIdFor = (scopedKey: string) => `extjob:${digestHex(scopedKey).slice(0, 24)}`;
const digestHex = (value: string) => createHash("sha256").update(value).digest("hex");
/** The exit table of the line's version: a v1 line keeps the v1 table (69 = no-browser). */
export const mapExitCode = (exitCode: number, version: WebjobVersion = 1): ExternalJobOutcome | undefined =>
  int(exitCode, 0, 255) ? (version === 2 ? BY_EXIT_V2 : BY_EXIT)[exitCode] ?? "incomplete" : undefined;
/** Whether a value names one of the six v1 outcomes, for the `end` flag rules (v1 writer). */
export const isOutcome = (value: unknown): value is ExternalJobOutcome => RULES.outcome!(value);
/** Source-specific `end` rules (r4 §2.2(3)), for live records and tombstones alike. */
/** Serialize a candidate event and enforce the 1536-byte ceiling before any write. */
export function serializeWebjobEvent(event: unknown): { ok: true; line: string } | { ok: false; code: 64 } {
  const parsed = parseWebjobEvent(event);
  if (!parsed.ok) return parsed;
  const line = JSON.stringify(parsed.event);
  return Buffer.byteLength(`${line}\n`, "utf8") > MAX_EVENT_BYTES ? { ok: false, code: 64 } : { ok: true, line };
}

