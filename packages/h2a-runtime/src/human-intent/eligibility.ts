import type { SessionClass } from "../session-class.js";
import type { HumanIntentAttachmentMode, HumanIntentOperationKind } from "./operation.js";

export const HUMAN_INTENT_VETO_REASONS = ["child_veto", "background_veto"] as const;
const AUTH_DENIAL_MAP = {
  refused: "authorization_refused", expired: "authorization_expired", replayed: "authorization_replayed",
  mismatch: "authorization_mismatch", broker_failure: "broker_failure", unsupported_platform: "unsupported_platform",
} as const;
export const HUMAN_INTENT_DENIAL_REASONS = [
  ...HUMAN_INTENT_VETO_REASONS, "not_interactive", "missing_tty", "missing_evidence", "authorization_required",
  ...Object.values(AUTH_DENIAL_MAP)] as const;
export type HumanIntentVetoReason = (typeof HUMAN_INTENT_VETO_REASONS)[number];
export type HumanIntentAuthDenialStatus = keyof typeof AUTH_DENIAL_MAP;
export type HumanIntentDenialReason = (typeof HUMAN_INTENT_DENIAL_REASONS)[number];
export type HumanIntentAuthorization = { readonly status: "authorized"; readonly operationDigest: string }
  | { readonly status: HumanIntentAuthDenialStatus };
export interface HumanIntentEligibilityInput {
  readonly operation: HumanIntentOperationKind;
  readonly attachmentMode: HumanIntentAttachmentMode;
  readonly interactive: boolean;
  readonly stdinIsTty: boolean;
  readonly stdoutIsTty: boolean;
  readonly background: boolean;
  readonly headless: boolean;
  readonly inheritedClass: SessionClass | null;
  readonly envChild: boolean;
  readonly provenanceChild: boolean;
  readonly provenanceBackground: boolean;
}
export type HumanIntentClassificationInput = HumanIntentEligibilityInput & {
  readonly expectedOperationDigest: string;
  readonly authorization: HumanIntentAuthorization | null;
};
export interface HumanIntentDecision {
  readonly sessionClass: SessionClass;
  readonly eligibleForAuthorization: boolean;
  readonly vetoed: boolean;
  readonly vetoes: readonly HumanIntentVetoReason[];
  readonly reasons: readonly HumanIntentDenialReason[];
}

export function detectHumanIntentVetoes(_raw: unknown): readonly HumanIntentVetoReason[] {
  throw new Error("not implemented");
}

export function evaluateHumanIntentEligibility(_raw: unknown): HumanIntentDecision {
  throw new Error("not implemented");
}

export function classifyHumanIntent(_raw: unknown): HumanIntentDecision {
  throw new Error("not implemented");
}
