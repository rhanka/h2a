import { HUMAN_INTENT_MAX_AUTH_TTL_MS, type HumanIntentBrokerApprovedResponse,
  type HumanIntentBrokerExpiredResponse, type HumanIntentBrokerRefusalReason as BrokerRefusal,
  type HumanIntentBrokerRefusedResponse, type HUMAN_INTENT_BROKER_EXPIRY_REASON } from "./broker-protocol.js";

export const HUMAN_INTENT_GRANT_SCHEMA = "h2a.human-intent.broker-grant.v1" as const;
export const HUMAN_INTENT_STATE_DIR_MODE = 0o700 as const;
export const HUMAN_INTENT_STATE_FILE_MODE = 0o600 as const;
export const HUMAN_INTENT_DEFAULT_AUTH_TTL_MS = HUMAN_INTENT_MAX_AUTH_TTL_MS;
export const HUMAN_INTENT_STATE_REFUSAL_REASONS = [
  "unsupported_platform",
  "authorization_replayed",
  "digest_mismatch",
  "untrusted_peer",
  "broker_failure",
] as const satisfies readonly BrokerRefusal[];
export const HUMAN_INTENT_STATE_DENIAL_DETAILS = [
  "unsupported_platform",
  "insufficient_isolation",
  "insecure_state_root",
  "insecure_permissions",
  "insecure_ownership",
  "symlink_rejected",
  "invalid_input",
  "duplicate_nonce",
  "already_consumed",
  "unknown_nonce",
  "invalidated_by_restart",
  "authorization_expired",
  "digest_mismatch",
  "uid_mismatch",
  "clock_regression",
  "corrupt_state",
  "state_io_error",
] as const;

export type HumanIntentStateRefusalReason = (typeof HUMAN_INTENT_STATE_REFUSAL_REASONS)[number];
export type HumanIntentStateDenialDetail = (typeof HUMAN_INTENT_STATE_DENIAL_DETAILS)[number];

export type HumanIntentBrokerStatePolicy = Readonly<{
  platform: string;
  brokerIsolated: boolean;
  brokerUid: number;
  ownerUid: number;
  stateRoot: string;
  ttlMs: number;
}>;

export type HumanIntentBrokerStateDeps = Readonly<{
  nowMs?: () => number;
  createNonce?: () => string;
  createBootId?: () => string;
}>;

export type HumanIntentAuthorizationGrant = Readonly<{
  schema: typeof HUMAN_INTENT_GRANT_SCHEMA;
  bootId: string;
  nonce: string;
  operationDigest: string;
  ownerUid: number;
  issuedAtMs: number;
  expiresAtMs: number;
}>;

export type HumanIntentIssueGrantInput = Readonly<{
  operationDigest: string;
  ownerUid: number;
}>;

export type HumanIntentConsumeGrantInput = Readonly<{
  nonce: string;
  operationDigest: string;
  ownerUid: number;
}>;

export type HumanIntentBrokerIssueResult = Readonly<
  | {
      ok: true;
      status: "issued";
      grant: HumanIntentAuthorizationGrant;
      response: HumanIntentBrokerApprovedResponse;
    }
  | {
      ok: false;
      status: "refused";
      sessionClass: "background";
      reason: HumanIntentStateRefusalReason;
      detail: HumanIntentStateDenialDetail;
      response: HumanIntentBrokerRefusedResponse;
    }
>;

export type HumanIntentBrokerConsumeResult = Readonly<
  | {
      ok: true;
      status: "consumed";
      grant: HumanIntentAuthorizationGrant;
      consumedAtMs: number;
    }
  | {
      ok: false;
      status: "expired";
      sessionClass: "background";
      reason: typeof HUMAN_INTENT_BROKER_EXPIRY_REASON;
      detail: "authorization_expired";
      expiredAtMs: number;
      response: HumanIntentBrokerExpiredResponse;
    }
  | {
      ok: false;
      status: "refused";
      sessionClass: "background";
      reason: HumanIntentStateRefusalReason;
      detail: HumanIntentStateDenialDetail;
      response: HumanIntentBrokerRefusedResponse;
    }
>;

export type HumanIntentBrokerStateStore = Readonly<{
  bootId: string;
  stateRoot: string;
  invalidatedPendingCount: number;
  issue: (input: unknown) => Promise<HumanIntentBrokerIssueResult>;
  consume: (input: unknown) => Promise<HumanIntentBrokerConsumeResult>;
}>;

export type HumanIntentBrokerStateOpenResult = Readonly<
  | {
      ok: true;
      store: HumanIntentBrokerStateStore;
    }
  | {
      ok: false;
      sessionClass: "background";
      reason: HumanIntentStateRefusalReason;
      detail: HumanIntentStateDenialDetail;
    }
>;

export function openBrokerStateStore(_policy: unknown, _deps?: unknown): HumanIntentBrokerStateOpenResult {
  throw new Error("not implemented: HUMAN-INTENT-01 H6 broker-state");
}
