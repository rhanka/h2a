import type { HumanIntentLaunchIncarnation } from "./broker-launch.js";
import type { HumanIntentAuthorizationGrant } from "./broker-state.js";
import type {
  HumanIntentOperationKind, HumanIntentOperationRecord, HumanIntentResolvedHost,
} from "./operation.js";

export const HUMAN_INTENT_RECEIPT_SCHEMA = "h2a.human-intent.launch-receipt.v1" as const;
export const HUMAN_INTENT_REVOCATION_SCHEMA = "h2a.human-intent.receipt-revocation.v1" as const;
export const HUMAN_INTENT_RECEIPT_DIR_MODE = 0o700 as const;
export const HUMAN_INTENT_RECEIPT_FILE_MODE = 0o600 as const;
export const HUMAN_INTENT_REVOCATION_REASONS = [
  "process_exited", "pid_reused", "boot_mismatch", "explicit_revocation", "broker_shutdown",
  "corrupt_receipt", "invalid_signature",
] as const;
export const HUMAN_INTENT_RECEIPT_SESSION_FIELDS = [
  "machineId", "repositoryBinding", "workspaceId", "canonicalInstance", "sessionSlug",
  "conversationId", "launchId", "pid",
] as const;
export const HUMAN_INTENT_RECEIPT_DENIAL_DETAILS = [
  "unsupported_platform", "insufficient_isolation", "insecure_state_root", "insecure_permissions",
  "insecure_ownership", "symlink_rejected", "invalid_input", "invalid_keypair", "uid_mismatch",
  "digest_mismatch", "clock_regression", "duplicate_receipt", "duplicate_incarnation",
  "missing_receipt", "receipt_revoked", "corrupt_receipt", "invalid_signature", "pid_reused",
  "boot_mismatch", "pid_namespace_mismatch", "process_exited", "process_observation_failed",
  "session_mismatch", "state_io_error",
] as const;

export type HumanIntentRevocationReason = (typeof HUMAN_INTENT_REVOCATION_REASONS)[number];
export type HumanIntentReceiptSessionField = (typeof HUMAN_INTENT_RECEIPT_SESSION_FIELDS)[number];
export type HumanIntentReceiptDenialDetail = (typeof HUMAN_INTENT_RECEIPT_DENIAL_DETAILS)[number];
export type HumanIntentIncarnationPolicy = Readonly<{
  platform: string; brokerIsolated: boolean; brokerUid: number; ownerUid: number; receiptRoot: string;
}>;
export type HumanIntentProcessObservation = Readonly<
  | { alive: false }
  | { alive: true; pid: number; uid: number; startTimeTicks: number; kernelBootId: string; pidNamespaceId: string }
>;
export type HumanIntentSigningKeyPair = Readonly<{ privateKeyPem: string; publicKeyPem: string }>;
export type HumanIntentIncarnationDeps = Readonly<{
  nowMs?: () => number; observeProcess?: (pid: number) => unknown; signingKeyPair?: HumanIntentSigningKeyPair;
}>;
export type HumanIntentLaunchReceiptPayload = Readonly<{
  schema: typeof HUMAN_INTENT_RECEIPT_SCHEMA; receiptId: string; brokerBootId: string; grantNonce: string;
  operationDigest: string; ownerUid: number; machineId: string; repositoryBinding: string | null;
  workspaceId: string; canonicalInstance: string; sessionSlug: string; conversationId: string | null;
  launchId: string; operation: HumanIntentOperationKind;
  runtimeProfile: HumanIntentOperationRecord["runtimeProfile"]; resolvedHost: HumanIntentResolvedHost;
  pid: number; startTimeTicks: number; kernelBootId: string; pidNamespaceId: string;
  launchedAtMs: number; issuedAtMs: number;
}>;
export type HumanIntentLaunchReceipt = HumanIntentLaunchReceiptPayload & Readonly<{ signature: string }>;
export type HumanIntentRecordReceiptInput = Readonly<{
  operation: HumanIntentOperationRecord; operationDigest: string; grant: HumanIntentAuthorizationGrant;
  consumedAtMs: number; launch: HumanIntentLaunchIncarnation;
}>;
export type HumanIntentReceiptVerifyQuery = Readonly<{
  receiptId: string; ownerUid: number; machineId: string; repositoryBinding: string | null;
  workspaceId: string; canonicalInstance: string; sessionSlug: string; conversationId: string | null;
  launchId: string; pid: number;
}>;
export type HumanIntentReceiptRevokeInput = Readonly<{
  receiptId: string; reason: "process_exited" | "explicit_revocation" | "broker_shutdown";
}>;
export type HumanIntentRecordReceiptResult = Readonly<
  | { ok: true; status: "recorded"; sessionClass: "human"; receipt: HumanIntentLaunchReceipt }
  | { ok: false; status: "refused"; sessionClass: "background"; detail: HumanIntentReceiptDenialDetail }
>;
export type HumanIntentVerifyReceiptResult = Readonly<
  | { ok: true; valid: true; status: "valid"; sessionClass: "human"; receipt: HumanIntentLaunchReceipt }
  | {
    ok: false; valid: false; status: "refused" | "revoked"; sessionClass: "background";
    detail: HumanIntentReceiptDenialDetail; revoked: boolean;
    mismatchedFields: readonly HumanIntentReceiptSessionField[];
  }
>;
export type HumanIntentRevokeReceiptResult = Readonly<
  | {
    ok: true; status: "revoked"; receiptId: string; reason: HumanIntentRevocationReason;
    revokedAtMs: number; alreadyRevoked: boolean;
  }
  | { ok: false; status: "refused"; sessionClass: "background"; detail: HumanIntentReceiptDenialDetail }
>;
export type HumanIntentReconcileReceiptsResult = Readonly<
  | { ok: true; checkedCount: number; revokedCount: number; revokedReceiptIds: readonly string[] }
  | { ok: false; status: "refused"; sessionClass: "background"; detail: HumanIntentReceiptDenialDetail }
>;
export type HumanIntentIncarnationStore = Readonly<{
  receiptRoot: string; publicKeyPem: string; reconciledRevokedCount: number;
  record: (input: unknown) => Promise<HumanIntentRecordReceiptResult>;
  verify: (query: unknown) => Promise<HumanIntentVerifyReceiptResult>;
  revoke: (input: unknown) => Promise<HumanIntentRevokeReceiptResult>;
  reconcile: () => Promise<HumanIntentReconcileReceiptsResult>;
}>;
export type HumanIntentIncarnationStoreOpenResult = Readonly<
  | { ok: true; store: HumanIntentIncarnationStore }
  | {
    ok: false; sessionClass: "background"; reason: "unsupported_platform" | "broker_failure";
    detail: HumanIntentReceiptDenialDetail;
  }
>;
export type HumanIntentReceiptSignatureResult = Readonly<
  | { ok: true; receipt: HumanIntentLaunchReceipt }
  | { ok: false; detail: "invalid_input" | "corrupt_receipt" | "invalid_signature" | "invalid_keypair" }
>;

export function observeLinuxProcess(_pid: unknown): HumanIntentProcessObservation {
  throw new Error("HUMAN-INTENT-01 H8 not implemented");
}

export function verifyLaunchReceiptSignature(
  _rawReceipt: unknown,
  _publicKeyPem: unknown,
): HumanIntentReceiptSignatureResult {
  throw new Error("HUMAN-INTENT-01 H8 not implemented");
}

export function openIncarnationStore(
  _policyRaw: unknown,
  _depsRaw?: unknown,
): HumanIntentIncarnationStoreOpenResult {
  throw new Error("HUMAN-INTENT-01 H8 not implemented");
}
