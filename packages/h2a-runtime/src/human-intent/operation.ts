import { createHash } from "node:crypto";
import { isProxy } from "node:util/types";
import { CLI_PROFILES, type CliProfile } from "../protocol-local.js";

export const HUMAN_INTENT_OPERATION_SCHEMA = "h2a.human-intent.operation.v1" as const;
export const HUMAN_INTENT_OPERATIONS = ["run", "resume"] as const;
export const HUMAN_INTENT_RESOLVED_HOSTS = ["local-native", "local-tmux"] as const;
export const HUMAN_INTENT_ATTACHMENT_MODES = ["attach", "detach"] as const;
export const HUMAN_INTENT_REPLACEMENT_INTENTS = ["none", "replace"] as const;
export const HUMAN_INTENT_OPERATION_FIELDS = [
  "attachmentMode", "canonicalInstance", "conversationId", "effectiveArgsDigest", "effectiveCwd", "launchId",
  "machineId", "operation", "replacementIntent", "repositoryBinding", "resolvedHost", "runtimeProfile", "schema",
  "sessionSlug", "workspaceId",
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
  readonly sessionSlug: string;
  readonly conversationId: string | null;
  readonly launchId: string;
  readonly runtimeProfile: CliProfile;
  readonly resolvedHost: HumanIntentResolvedHost;
  readonly effectiveCwd: string;
  readonly effectiveArgsDigest: string;
  readonly attachmentMode: HumanIntentAttachmentMode;
  readonly replacementIntent: HumanIntentReplacementIntent;
}

const ARGS_DIGEST_DOMAIN = "h2a.human-intent.args.v1";
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const ALLOWED_FIELDS: ReadonlySet<string> = new Set(HUMAN_INTENT_OPERATION_FIELDS);

const isToken = (v: unknown, max = 256): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max && v.trim() === v && !CONTROL_CHAR_RE.test(v);
const isNullableToken = (v: unknown, max = 256): v is string | null => v === null || isToken(v, max);
const isInSet = <const T extends readonly string[]>(xs: T) => (v: unknown): v is T[number] =>
  typeof v === "string" && xs.includes(v);
const isDigest = (v: unknown): v is string => typeof v === "string" && SHA256_DIGEST_RE.test(v);
const isAbsPath = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 4096 && v.startsWith("/") && !CONTROL_CHAR_RE.test(v)
  && (v === "/" || v.slice(1).split("/").every((seg) => seg.length > 0 && seg !== "." && seg !== ".."));
const ownData = (obj: object, key: string): { readonly value: unknown } | undefined => {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return desc !== undefined && Object.hasOwn(desc, "value") && desc.enumerable ? { value: desc.value } : undefined;
};
const sha256 = (payload: string): string =>
  `sha256:${createHash("sha256").update(payload, "utf8").digest("hex")}`;
const isPlainObject = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === "object" && raw !== null && !isProxy(raw) && !Array.isArray(raw)
  && (Object.getPrototypeOf(raw) === Object.prototype || Object.getPrototypeOf(raw) === null);

const FIELD_CHECKS: Readonly<Record<HumanIntentOperationField, (v: unknown) => boolean>> = {
  attachmentMode: isInSet(HUMAN_INTENT_ATTACHMENT_MODES),
  canonicalInstance: isToken,
  conversationId: isNullableToken,
  effectiveArgsDigest: isDigest,
  effectiveCwd: isAbsPath,
  launchId: isToken,
  machineId: isToken,
  operation: isInSet(HUMAN_INTENT_OPERATIONS),
  replacementIntent: isInSet(HUMAN_INTENT_REPLACEMENT_INTENTS),
  repositoryBinding: (v) => isNullableToken(v, 512),
  resolvedHost: isInSet(HUMAN_INTENT_RESOLVED_HOSTS),
  runtimeProfile: isInSet(CLI_PROFILES),
  schema: (v) => v === HUMAN_INTENT_OPERATION_SCHEMA,
  sessionSlug: isToken,
  workspaceId: isToken,
};

export function digestEffectiveArgs(args: readonly string[]): string {
  const densePlain = !isProxy(args) && Array.isArray(args) && Object.getPrototypeOf(args) === Array.prototype
    && Reflect.ownKeys(args).length === args.length + 1;
  if (!densePlain) throw new TypeError("effective args must be a dense plain array");
  const copied: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const slot = ownData(args, String(i));
    if (!slot || typeof slot.value !== "string" || slot.value.includes("\0")) {
      throw new TypeError("effective args must contain strings without NUL bytes");
    }
    copied.push(slot.value);
  }
  return sha256(JSON.stringify([ARGS_DIGEST_DOMAIN, ...copied]));
}

export function parseHumanIntentOperation(raw: unknown): HumanIntentOperationRecord | undefined {
  if (!isPlainObject(raw)) return undefined;
  const keys = Reflect.ownKeys(raw);
  const closed = keys.length === HUMAN_INTENT_OPERATION_FIELDS.length
    && keys.every((k) => typeof k === "string" && ALLOWED_FIELDS.has(k));
  if (!closed) return undefined;
  const canonical: Record<string, unknown> = {};
  for (const field of HUMAN_INTENT_OPERATION_FIELDS) {
    const slot = ownData(raw, field);
    if (!slot || !FIELD_CHECKS[field](slot.value)) return undefined;
    canonical[field] = slot.value;
  }
  if (canonical.operation === "resume" && (canonical.conversationId === null || canonical.repositoryBinding === null)) return undefined;
  return Object.freeze(canonical as unknown as HumanIntentOperationRecord);
}

export function canonicalizeHumanIntentOperation(raw: unknown): HumanIntentOperationRecord {
  const record = parseHumanIntentOperation(raw);
  if (!record) throw new RangeError("invalid human-intent operation record");
  return record;
}
export const serializeHumanIntentOperation = (raw: unknown): string =>
  JSON.stringify(canonicalizeHumanIntentOperation(raw));
export const computeHumanIntentOperationDigest = (raw: unknown): string =>
  sha256(serializeHumanIntentOperation(raw));
