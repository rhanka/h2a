import { isProxy } from "node:util/types";
import { HUMAN_INTENT_OPERATION_SCHEMA as OP_SCHEMA, computeHumanIntentOperationDigest as opDigest,
  parseHumanIntentOperation as parseOp, type HumanIntentOperationRecord } from "./operation.js";
export const HUMAN_INTENT_BROKER_PROTOCOL_VERSION = 1 as const;
export const HUMAN_INTENT_BROKER_REQUEST_SCHEMA = "h2a.human-intent.broker-request.v1" as const;
export const HUMAN_INTENT_BROKER_RESPONSE_SCHEMA = "h2a.human-intent.broker-response.v1" as const;
export const HUMAN_INTENT_MAX_AUTH_TTL_MS = 60_000 as const;
export const HUMAN_INTENT_BROKER_RESPONSE_STATUSES = ["approved", "refused", "expired"] as const;
export const HUMAN_INTENT_BROKER_EXPIRY_REASON = "authorization_expired" as const;
export const HUMAN_INTENT_BROKER_REFUSAL_REASONS = ["unknown_version", "caller_supplied_approval", "malformed_request",
  "digest_mismatch", "untrusted_peer", "child_veto", "background_veto", "owner_denied", "confirmation_unavailable",
  "unsupported_platform", "authorization_replayed", "broker_failure"] as const;
export const HUMAN_INTENT_PROTOCOL_ERROR_REASONS = ["unknown_version", "caller_supplied_approval", "unknown_field",
  "malformed_message", "invalid_operation", "digest_mismatch", "invalid_status", "invalid_reason", "invalid_nonce",
  "invalid_expiry"] as const;
export type HumanIntentBrokerResponseStatus = (typeof HUMAN_INTENT_BROKER_RESPONSE_STATUSES)[number];
export type HumanIntentBrokerRefusalReason = (typeof HUMAN_INTENT_BROKER_REFUSAL_REASONS)[number];
export type HumanIntentProtocolErrorReason = (typeof HUMAN_INTENT_PROTOCOL_ERROR_REASONS)[number];
export type HumanIntentBrokerRequest = { readonly schema: typeof HUMAN_INTENT_BROKER_REQUEST_SCHEMA;
  readonly version: typeof HUMAN_INTENT_BROKER_PROTOCOL_VERSION; readonly operation: HumanIntentOperationRecord;
  readonly operationDigest: string };
type RespBase = { readonly schema: typeof HUMAN_INTENT_BROKER_RESPONSE_SCHEMA; readonly version: 1 };
export type HumanIntentBrokerApprovedResponse = RespBase & { readonly status: "approved";
  readonly operationDigest: string; readonly nonce: string; readonly issuedAtMs: number; readonly expiresAtMs: number };
export type HumanIntentBrokerRefusedResponse = RespBase & { readonly status: "refused";
  readonly operationDigest: string | null; readonly reason: HumanIntentBrokerRefusalReason };
export type HumanIntentBrokerExpiredResponse = RespBase & { readonly status: "expired";
  readonly operationDigest: string; readonly reason: "authorization_expired"; readonly expiredAtMs: number };
export type HumanIntentBrokerResponse =
  | HumanIntentBrokerApprovedResponse | HumanIntentBrokerRefusedResponse | HumanIntentBrokerExpiredResponse;
export type HumanIntentProtocolParseResult<T> =
  | { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: HumanIntentProtocolErrorReason };
type Res<T> = HumanIntentProtocolParseResult<T>;
const REQ_KEYS = ["schema", "version", "operation", "operationDigest"] as const;
const RESP_KEYS = { approved: ["schema", "version", "status", "operationDigest", "nonce", "issuedAtMs", "expiresAtMs"],
  refused: ["schema", "version", "status", "operationDigest", "reason"],
  expired: ["schema", "version", "status", "operationDigest", "reason", "expiredAtMs"] } as const;
const REFUSAL_SET: ReadonlySet<string> = new Set(HUMAN_INTENT_BROKER_REFUSAL_REASONS);
const APPR_KEYS: ReadonlySet<string> = new Set(["approval", "approved", "authorization", "authorized", "confirmation",
  "confirmed", "decision", "expiredAtMs", "expiresAtMs", "expiry", "grant", "granted", "issuedAtMs", "nonce", "outcome",
  "ownerConfirmed", "preApproved", "proof", "reason", "receipt", "sessionClass", "signature", "status", "token"]);
const REQ_BASE = { schema: HUMAN_INTENT_BROKER_REQUEST_SCHEMA, version: 1 as const } as const;
const RESP_BASE = { schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA, version: 1 as const } as const;
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !isProxy(v)
  && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const own = (o: object, k: string, d = Object.getOwnPropertyDescriptor(o, k)): { readonly v: unknown } | undefined =>
  d !== undefined && Object.hasOwn(d, "value") && d.enumerable ? { v: d.value } : undefined;
const keys = (o: object, ks = Reflect.ownKeys(o)): readonly string[] | undefined =>
  ks.every((k) => typeof k === "string" && k !== "__proto__" && own(o, k) !== undefined) ? (ks as string[]) : undefined;
const keyErr = (ks: readonly string[], exp: readonly string[]): HumanIntentProtocolErrorReason | undefined =>
  ks.some((k) => !exp.includes(k)) ? "unknown_field" : ks.length !== exp.length ? "malformed_message" : undefined;
const hasAppr = (o: object): boolean => Reflect.ownKeys(o).some((k) => typeof k === "string" && APPR_KEYS.has(k));
const isDigest = (v: unknown): v is string => typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v);
const isNonce = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const isMs = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const fail = <T>(reason: HumanIntentProtocolErrorReason): Res<T> => Object.freeze({ ok: false, reason });
const ok = <T>(value: T): Res<T> => Object.freeze({ ok: true, value: Object.freeze(value) });
export function parseBrokerRequest(raw: unknown): Res<HumanIntentBrokerRequest> {
  if (!isPlain(raw)) return fail("malformed_message");
  const [sch, ver] = [own(raw, "schema"), own(raw, "version")];
  if (sch?.v === RESP_BASE.schema) return fail("caller_supplied_approval");
  if ((sch && sch.v !== REQ_BASE.schema) || (ver && ver.v !== REQ_BASE.version)) return fail("unknown_version");
  if (hasAppr(raw)) return fail("caller_supplied_approval");
  const ks = keys(raw);
  if (!ks || !sch || !ver) return fail(ks ? "unknown_version" : "malformed_message");
  const err = keyErr(ks, REQ_KEYS);
  if (err) return fail(err);
  const opRaw = own(raw, "operation")?.v;
  if (!isPlain(opRaw) || hasAppr(opRaw)) return fail(isPlain(opRaw) ? "caller_supplied_approval" : "invalid_operation");
  if (!keys(opRaw)) return fail("invalid_operation");
  if (own(opRaw, "schema")?.v !== OP_SCHEMA) return fail("unknown_version");
  const [op, dig] = [parseOp(opRaw), own(raw, "operationDigest")?.v] as const;
  if (!op || !isDigest(dig)) return fail(op ? "malformed_message" : "invalid_operation");
  return dig === opDigest(op) ? ok({ ...REQ_BASE, operation: op, operationDigest: dig }) : fail("digest_mismatch");
}
export function parseBrokerResponse(raw: unknown, expDig?: string): Res<HumanIntentBrokerResponse> {
  const ks = isPlain(raw) && (expDig === undefined || isDigest(expDig)) ? keys(raw) : undefined;
  if (!ks) return fail("malformed_message");
  const [sch, ver, st, dig] = ["schema", "version", "status", "operationDigest"].map((k) => own(raw as object, k)?.v);
  if (sch !== RESP_BASE.schema || ver !== RESP_BASE.version) return fail("unknown_version");
  if (typeof st !== "string" || !Object.hasOwn(RESP_KEYS, st)) return fail("invalid_status");
  const err = keyErr(ks, RESP_KEYS[st as HumanIntentBrokerResponseStatus]);
  if (err) return fail(err);
  if (!(st === "refused" && dig === null) && !isDigest(dig)) return fail("malformed_message");
  if (expDig !== undefined && dig !== null && dig !== expDig) return fail("digest_mismatch");
  if (st === "approved") {
    const [nonce, iat, exp] = ["nonce", "issuedAtMs", "expiresAtMs"].map((k) => own(raw as object, k)?.v);
    if (!isNonce(nonce)) return fail("invalid_nonce");
    return isMs(iat) && isMs(exp) && exp > iat && exp - iat <= HUMAN_INTENT_MAX_AUTH_TTL_MS
      ? ok({ ...RESP_BASE, status: st, operationDigest: dig as string, nonce, issuedAtMs: iat, expiresAtMs: exp })
      : fail("invalid_expiry");
  }
  const [reason, expiredAtMs] = [own(raw as object, "reason")?.v, own(raw as object, "expiredAtMs")?.v];
  if (st === "refused") return typeof reason === "string" && REFUSAL_SET.has(reason)
    ? ok({ ...RESP_BASE, status: st, operationDigest: dig as string | null,
      reason: reason as HumanIntentBrokerRefusalReason }) : fail("invalid_reason");
  return reason !== HUMAN_INTENT_BROKER_EXPIRY_REASON ? fail("invalid_reason") : !isMs(expiredAtMs)
    ? fail("invalid_expiry")
    : ok({ ...RESP_BASE, status: "expired", operationDigest: dig as string, reason, expiredAtMs });
}
const must = <T>(r: Res<T>, l: string): T => {
  if (!r.ok) throw new RangeError(`${l}: ${r.reason}`);
  return r.value;
};
const mkResp = <T extends HumanIntentBrokerResponse>(b: Record<string, unknown>): T =>
  must(parseBrokerResponse({ ...RESP_BASE, ...b }), "invalid broker response") as T;
export const createBrokerRequest = (op: unknown): HumanIntentBrokerRequest => {
  const p = isPlain(op) && keys(op) ? parseOp(op) : undefined;
  return must(parseBrokerRequest({ ...REQ_BASE, operation: op, operationDigest: p ? opDigest(p) : "" }), "request");
};
export const createBrokerApprovedResponse = (dig: string, nonce: string, issuedAtMs: number,
  expiresAtMs: number): HumanIntentBrokerApprovedResponse =>
  mkResp({ status: "approved", operationDigest: dig, nonce, issuedAtMs, expiresAtMs });
export const createBrokerRefusedResponse = (reason: HumanIntentBrokerRefusalReason, dig: string | null = null)
  : HumanIntentBrokerRefusedResponse => mkResp({ status: "refused", operationDigest: dig, reason });
export const createBrokerExpiredResponse = (dig: string, expiredAtMs: number): HumanIntentBrokerExpiredResponse =>
  mkResp({ status: "expired", operationDigest: dig, reason: HUMAN_INTENT_BROKER_EXPIRY_REASON, expiredAtMs });
export const serializeBrokerRequest = (r: unknown): string => JSON.stringify(must(parseBrokerRequest(r), "request"));
export const serializeBrokerResponse = (r: unknown): string => JSON.stringify(must(parseBrokerResponse(r), "response"));
