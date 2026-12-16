import type { HumanIntentOperationRecord } from "./operation.js";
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
export interface HumanIntentBrokerRequest {
  readonly schema: typeof HUMAN_INTENT_BROKER_REQUEST_SCHEMA;
  readonly version: typeof HUMAN_INTENT_BROKER_PROTOCOL_VERSION;
  readonly operation: HumanIntentOperationRecord;
  readonly operationDigest: string;
}
type RespBase = { readonly schema: typeof HUMAN_INTENT_BROKER_RESPONSE_SCHEMA;
  readonly version: typeof HUMAN_INTENT_BROKER_PROTOCOL_VERSION };
export type HumanIntentBrokerApprovedResponse = RespBase & { readonly status: "approved";
  readonly operationDigest: string; readonly nonce: string; readonly issuedAtMs: number; readonly expiresAtMs: number };
export type HumanIntentBrokerRefusedResponse = RespBase & { readonly status: "refused";
  readonly operationDigest: string | null; readonly reason: HumanIntentBrokerRefusalReason };
export type HumanIntentBrokerExpiredResponse = RespBase & { readonly status: "expired";
  readonly operationDigest: string; readonly reason: typeof HUMAN_INTENT_BROKER_EXPIRY_REASON;
  readonly expiredAtMs: number };
export type HumanIntentBrokerResponse =
  | HumanIntentBrokerApprovedResponse | HumanIntentBrokerRefusedResponse | HumanIntentBrokerExpiredResponse;
export type HumanIntentProtocolParseResult<T> =
  | { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: HumanIntentProtocolErrorReason };
export function parseBrokerRequest(_raw: unknown): HumanIntentProtocolParseResult<HumanIntentBrokerRequest> {
  throw new Error("not implemented");
}
export function parseBrokerResponse(
  _raw: unknown, _expectedDigest?: string,
): HumanIntentProtocolParseResult<HumanIntentBrokerResponse> {
  throw new Error("not implemented");
}
export const createBrokerRequest = (_operation: unknown): HumanIntentBrokerRequest => {
  throw new Error("not implemented");
};
export const createBrokerApprovedResponse = (
  _operationDigest: string, _nonce: string, _issuedAtMs: number, _expiresAtMs: number,
): HumanIntentBrokerApprovedResponse => {
  throw new Error("not implemented");
};
export const createBrokerRefusedResponse = (
  _reason: HumanIntentBrokerRefusalReason, _operationDigest: string | null = null,
): HumanIntentBrokerRefusedResponse => {
  throw new Error("not implemented");
};
export const createBrokerExpiredResponse = (
  _operationDigest: string, _expiredAtMs: number,
): HumanIntentBrokerExpiredResponse => {
  throw new Error("not implemented");
};
export const serializeBrokerRequest = (_raw: unknown): string => {
  throw new Error("not implemented");
};
export const serializeBrokerResponse = (_raw: unknown): string => {
  throw new Error("not implemented");
};
