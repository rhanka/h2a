import { CLI_PROFILES, type CliProfile } from "../protocol-local.js";

export const HUMAN_INTENT_OPERATION_SCHEMA = "h2a.human-intent.operation.v1" as const;
export const HUMAN_INTENT_OPERATIONS = ["run", "resume"] as const;
export const HUMAN_INTENT_RESOLVED_HOSTS = ["local-native", "local-tmux"] as const;
export const HUMAN_INTENT_ATTACHMENT_MODES = ["attach", "detach"] as const;
export const HUMAN_INTENT_REPLACEMENT_INTENTS = ["none", "replace"] as const;
export const HUMAN_INTENT_OPERATION_FIELDS = [
  "attachmentMode",
  "canonicalInstance",
  "conversationId",
  "effectiveArgsDigest",
  "effectiveCwd",
  "launchId",
  "machineId",
  "operation",
  "replacementIntent",
  "repositoryBinding",
  "resolvedHost",
  "runtimeProfile",
  "schema",
  "workspaceId",
] as const;

export type HumanIntentOperationKind = (typeof HUMAN_INTENT_OPERATIONS)[number];
export type HumanIntentResolvedHost = (typeof HUMAN_INTENT_RESOLVED_HOSTS)[number];
export type HumanIntentAttachmentMode = (typeof HUMAN_INTENT_ATTACHMENT_MODES)[number];
export type HumanIntentReplacementIntent = (typeof HUMAN_INTENT_REPLACEMENT_INTENTS)[number];
export type HumanIntentOperationField = (typeof HUMAN_INTENT_OPERATION_FIELDS)[number];

export interface HumanIntentOperationRecord {
  readonly schema: typeof HUMAN_INTENT_OPERATION_SCHEMA;
  readonly operation: HumanIntentOperationKind;
  readonly machineId: string;
  readonly repositoryBinding: string | null;
  readonly workspaceId: string;
  readonly canonicalInstance: string;
  readonly conversationId: string | null;
  readonly launchId: string;
  readonly runtimeProfile: CliProfile;
  readonly resolvedHost: HumanIntentResolvedHost;
  readonly effectiveCwd: string;
  readonly effectiveArgsDigest: string;
  readonly attachmentMode: HumanIntentAttachmentMode;
  readonly replacementIntent: HumanIntentReplacementIntent;
}

void CLI_PROFILES;

export function digestEffectiveArgs(_args: readonly string[]): string {
  return "";
}

export function parseHumanIntentOperation(_raw: unknown): HumanIntentOperationRecord | undefined {
  return undefined;
}

export function canonicalizeHumanIntentOperation(_raw: unknown): HumanIntentOperationRecord {
  throw new Error("not implemented");
}

export function serializeHumanIntentOperation(_raw: unknown): string {
  return "";
}

export function computeHumanIntentOperationDigest(_raw: unknown): string {
  return "";
}
