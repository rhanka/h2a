import type { CliProfile } from "../protocol-local.js";
import type { HumanIntentBrokerRefusalReason } from "./broker-protocol.js";
import type {
  HumanIntentOperationKind,
  HumanIntentReplacementIntent,
  HumanIntentResolvedHost,
} from "./operation.js";

export const HUMAN_INTENT_CONFIRMATION_PROMPT_SCHEMA = "h2a.human-intent.owner-confirmation.v1" as const;
export const HUMAN_INTENT_LINUX_PROTECTED_CHANNEL = "linux-polkit-gui" as const;
export const HUMAN_INTENT_POLKIT_ACTION_ID = "io.sentropic.h2a.human-intent.authorize-launch" as const;
export const HUMAN_INTENT_DEFAULT_CONFIRMATION_TIMEOUT_MS = 60_000 as const;
export const HUMAN_INTENT_MIN_CONFIRMATION_TIMEOUT_MS = 1_000 as const;
export const HUMAN_INTENT_TRUST_ELIGIBILITY_NOTICE =
  "Eligible for human session class (launch confirmation does not approve trust mutations)" as const;
export const HUMAN_INTENT_REPLACEMENT_DISCLOSURE_TEXT =
  "WARNING: This launch replaces an existing live session incarnation." as const;

export const HUMAN_INTENT_CONFIRMATION_REFUSAL_REASONS = [
  "unsupported_platform",
  "confirmation_unavailable",
  "owner_denied",
  "broker_failure",
] as const satisfies readonly HumanIntentBrokerRefusalReason[];

export const HUMAN_INTENT_CONFIRMATION_DENIAL_DETAILS = [
  "unsupported_platform",
  "insufficient_isolation",
  "unprotected_channel",
  "no_graphical_session",
  "pty_input_rejected",
  "cached_auth_rejected",
  "keyring_auth_rejected",
  "owner_denied",
  "confirmation_timeout",
  "stale_confirmation",
  "agent_unavailable",
  "binding_mismatch",
  "uid_mismatch",
  "invalid_request",
  "agent_error",
] as const;

export type HumanIntentConfirmationRefusalReason = (typeof HUMAN_INTENT_CONFIRMATION_REFUSAL_REASONS)[number];
export type HumanIntentConfirmationDenialDetail = (typeof HUMAN_INTENT_CONFIRMATION_DENIAL_DETAILS)[number];

export interface HumanIntentConfirmationDisplay {
  readonly operation: HumanIntentOperationKind;
  readonly target: string;
  readonly sessionSlug: string;
  readonly canonicalInstance: string;
  readonly conversationId: string | null;
  readonly launchId: string;
  readonly repository: string;
  readonly effectiveCwd: string;
  readonly runtime: CliProfile;
  readonly host: HumanIntentResolvedHost;
  readonly trustEligibility: string;
  readonly replacementIntent: HumanIntentReplacementIntent;
  readonly replacementDisclosure: string | null;
  readonly summary: string;
}

export interface HumanIntentConfirmationPrompt {
  readonly schema: typeof HUMAN_INTENT_CONFIRMATION_PROMPT_SCHEMA;
  readonly actionId: typeof HUMAN_INTENT_POLKIT_ACTION_ID;
  readonly channel: typeof HUMAN_INTENT_LINUX_PROTECTED_CHANNEL;
  readonly challengeId: string;
  readonly operationDigest: string;
  readonly timeoutMs: number;
  readonly requireFreshInteraction: true;
  readonly allowCachedAuth: false;
  readonly allowKeyringFallback: false;
  readonly allowTerminalFallback: false;
  readonly display: HumanIntentConfirmationDisplay;
}

export interface HumanIntentOwnerConfirmationPolicy {
  readonly platform: string;
  readonly brokerIsolated: boolean;
  readonly brokerUid: number;
  readonly ownerUid: number;
  readonly authAuthorityUid: number;
  readonly protectedUiIsolated: boolean;
  readonly channel: string;
  readonly graphicalSessionAvailable: boolean;
  readonly timeoutMs: number;
}

export type HumanIntentConfirmationAgentResponse =
  | Readonly<{
    status: "confirmed";
    challengeId: string;
    operationDigest: string;
    channel: string;
    protectedUi: boolean;
    independentOfTerminal: boolean;
    freshInteraction: boolean;
    usedCachedAuth: boolean;
    usedKeyring: boolean;
    authenticatedUid: number;
    confirmedAtMs: number;
  }>
  | Readonly<{
    status: "denied" | "timed_out" | "unavailable";
    challengeId: string;
    operationDigest: string;
  }>;

export type HumanIntentOwnerConfirmationAgent = (prompt: HumanIntentConfirmationPrompt) => Promise<unknown> | unknown;
export type HumanIntentOwnerConfirmationDeps = Readonly<{
  nowMs?: () => number;
  createChallengeId?: () => string;
}>;

export type HumanIntentOwnerConfirmationResult =
  | Readonly<{
    ok: true;
    confirmed: true;
    operationDigest: string;
    challengeId: string;
    channel: typeof HUMAN_INTENT_LINUX_PROTECTED_CHANNEL;
    authenticatedUid: number;
    confirmedAtMs: number;
    prompt: HumanIntentConfirmationPrompt;
  }>
  | Readonly<{
    ok: false;
    confirmed: false;
    sessionClass: "background";
    reason: HumanIntentConfirmationRefusalReason;
    detail: HumanIntentConfirmationDenialDetail;
    operationDigest: string | null;
  }>;

const notImplemented = (name: string): never => {
  throw new Error(`${name}: not implemented`);
};

export function buildOwnerConfirmationPrompt(
  _operation: unknown,
  _challengeId: string,
  _timeoutMs?: number,
): HumanIntentConfirmationPrompt {
  return notImplemented("buildOwnerConfirmationPrompt");
}

export async function requestOwnerConfirmation(
  _operation: unknown,
  _policy: unknown,
  _agent: unknown,
  _deps?: unknown,
): Promise<HumanIntentOwnerConfirmationResult> {
  return notImplemented("requestOwnerConfirmation");
}
