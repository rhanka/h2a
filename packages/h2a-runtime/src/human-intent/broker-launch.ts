import type {
  HumanIntentBrokerExpiredResponse, HumanIntentBrokerRefusalReason, HumanIntentBrokerRefusedResponse,
} from "./broker-protocol.js";
import type { HumanIntentAuthorizationGrant } from "./broker-state.js";
import type { HumanIntentEligibilityInput } from "./eligibility.js";
import type { HumanIntentOperationField, HumanIntentOperationRecord } from "./operation.js";

export const HUMAN_INTENT_LAUNCH_AUTH_SCHEMA = "h2a.human-intent.broker-launch.v1" as const;
export const HUMAN_INTENT_LAUNCH_REFUSAL_REASONS = [
  "unsupported_platform", "untrusted_peer", "child_veto", "background_veto", "digest_mismatch",
  "authorization_replayed", "broker_failure",
] as const satisfies readonly HumanIntentBrokerRefusalReason[];
export const HUMAN_INTENT_LAUNCH_DENIAL_DETAILS = [
  "unsupported_platform", "insufficient_isolation", "invalid_input", "child_veto", "background_veto",
  "not_eligible", "eligibility_mismatch", "uid_mismatch", "authorization_expired", "authorization_replayed",
  "grant_refused", "target_changed", "resolution_failed", "invalid_resolved_operation", "launch_failed",
  "invalid_launch_result", "clock_regression", "store_error",
] as const;

export type HumanIntentLaunchRefusalReason = (typeof HUMAN_INTENT_LAUNCH_REFUSAL_REASONS)[number];
export type HumanIntentLaunchDenialDetail = (typeof HUMAN_INTENT_LAUNCH_DENIAL_DETAILS)[number];
export type HumanIntentBrokerLaunchPolicy = Readonly<{
  platform: string; brokerIsolated: boolean; brokerUid: number; ownerUid: number;
}>;
export type HumanIntentBrokerLaunchRequest = Readonly<{
  boundOperation: HumanIntentOperationRecord; nonce: string; ownerUid: number;
  eligibility: HumanIntentEligibilityInput;
}>;
export type HumanIntentLaunchExecutionRequest = Readonly<{
  schema: typeof HUMAN_INTENT_LAUNCH_AUTH_SCHEMA; operation: HumanIntentOperationRecord;
  operationDigest: string; grant: HumanIntentAuthorizationGrant; ownerUid: number;
  consumedAtMs: number; sessionClass: "human";
}>;
export type HumanIntentLaunchIncarnation = Readonly<{
  pid: number; startTimeTicks: number; launchedAtMs: number;
}>;
export type HumanIntentLaunchExecutionResult = Readonly<
  ({ ok: true } & HumanIntentLaunchIncarnation) | { ok: false; error?: string }
>;
export type HumanIntentGrantConsumer = Readonly<{
  consume: (input: unknown) => Promise<unknown> | unknown;
}>;
export type HumanIntentBrokerLaunchDeps = Readonly<{
  store: HumanIntentGrantConsumer;
  resolveFinalOperation: () => Promise<unknown> | unknown;
  launch: (request: HumanIntentLaunchExecutionRequest) => Promise<unknown> | unknown;
}>;
export type HumanIntentBindingVerificationResult = Readonly<
  | { ok: true; operation: HumanIntentOperationRecord; operationDigest: string }
  | {
    ok: false; reason: "digest_mismatch" | "broker_failure";
    detail: "target_changed" | "invalid_input" | "invalid_resolved_operation";
    boundDigest: string | null; resolvedDigest: string | null;
    changedFields: readonly HumanIntentOperationField[];
  }
>;
export type HumanIntentBrokerLaunchResult = Readonly<
  | {
    ok: true; authorized: true; status: "authorized"; sessionClass: "human"; grantBurned: true;
    operation: HumanIntentOperationRecord; operationDigest: string; grant: HumanIntentAuthorizationGrant;
    consumedAtMs: number; launch: HumanIntentLaunchIncarnation;
  }
  | {
    ok: false; authorized: false; status: "expired"; sessionClass: "background";
    reason: "authorization_expired"; detail: "authorization_expired"; grantBurned: true;
    requiresNewConfirmation: true; operationDigest: string; expiredAtMs: number;
    changedFields: readonly []; response: HumanIntentBrokerExpiredResponse;
  }
  | {
    ok: false; authorized: false; status: "refused"; sessionClass: "background";
    reason: HumanIntentLaunchRefusalReason; detail: HumanIntentLaunchDenialDetail;
    grantBurned: boolean; requiresNewConfirmation: boolean; operationDigest: string | null;
    changedFields: readonly HumanIntentOperationField[]; response: HumanIntentBrokerRefusedResponse;
  }
>;

export function verifyFinalOperationBinding(
  _boundOperation: unknown,
  _resolvedOperation: unknown,
): HumanIntentBindingVerificationResult {
  throw new Error("HUMAN-INTENT-01 H7 not implemented");
}

export async function authorizeBrokerLaunch(
  _request: unknown,
  _policy: unknown,
  _deps: unknown,
): Promise<HumanIntentBrokerLaunchResult> {
  throw new Error("HUMAN-INTENT-01 H7 not implemented");
}
