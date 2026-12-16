import { isProxy } from "node:util/types";
import type { SessionClass } from "../session-class.js";
import { HUMAN_INTENT_OPERATIONS, type HumanIntentAttachmentMode, type HumanIntentOperationKind } from "./operation.js";
export const HUMAN_INTENT_VETO_REASONS = ["child_veto", "background_veto"] as const;
const AUTH_DENIAL_MAP = { refused: "authorization_refused", expired: "authorization_expired",
  replayed: "authorization_replayed", mismatch: "authorization_mismatch", broker_failure: "broker_failure",
  unsupported_platform: "unsupported_platform" } as const;
export const HUMAN_INTENT_DENIAL_REASONS = [...HUMAN_INTENT_VETO_REASONS, "not_interactive", "missing_tty",
  "missing_evidence", "authorization_required", ...Object.values(AUTH_DENIAL_MAP)] as const;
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
const CONTEXT_KEYS = ["operation", "attachmentMode", "inheritedClass"] as const;
const INTERACT_KEYS = ["interactive", "stdinIsTty", "stdoutIsTty"] as const;
const CHILD_VETO_KEYS = ["envChild", "provenanceChild"] as const;
const BG_VETO_KEYS = ["background", "headless", "provenanceBackground"] as const;
const BOOL_KEYS = [...INTERACT_KEYS, ...CHILD_VETO_KEYS, ...BG_VETO_KEYS] as const;
const ELIG_KEYS = [...CONTEXT_KEYS, ...BOOL_KEYS] as const;
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !isProxy(v)
  && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const ownVal = (o: object, k: string): unknown => {
  const d = Object.getOwnPropertyDescriptor(o, k);
  return d !== undefined && Object.hasOwn(d, "value") && d.enumerable ? d.value : undefined;
};
const hasKeys = (o: object, ks: readonly string[]): boolean =>
  Reflect.ownKeys(o).length === ks.length && ks.every((k) => Object.hasOwn(o, k));
const isDigest = (v: unknown): v is string => typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v);
export function detectHumanIntentVetoes(raw: unknown): readonly HumanIntentVetoReason[] {
  if (!isPlain(raw)) return Object.freeze([]);
  const child = CHILD_VETO_KEYS.some((k) => ownVal(raw, k) === true);
  const bg = ownVal(raw, "inheritedClass") === "background" || BG_VETO_KEYS.some((k) => ownVal(raw, k) === true);
  return Object.freeze([...(child ? ["child_veto"] as const : []), ...(bg ? ["background_veto"] as const : [])]);
}
function assess(raw: unknown, withAuth: boolean): HumanIntentDecision {
  const vetoes = detectHumanIntentVetoes(raw);
  const reasons = new Set<HumanIntentDenialReason>(vetoes);
  const plain = isPlain(raw);
  const [op, att, inh, inter, tIn, tOut] = plain ? [...CONTEXT_KEYS, ...INTERACT_KEYS].map((k) => ownVal(raw, k)) : [];
  if (att === "detach" || inter === false) reasons.add("not_interactive");
  if (tIn === false || tOut === false) reasons.add("missing_tty");
  const ok = plain && typeof op === "string" && (HUMAN_INTENT_OPERATIONS as readonly string[]).includes(op)
    && (att === "attach" || att === "detach") && (inh === null || inh === "human" || inh === "background")
    && BOOL_KEYS.every((k) => typeof ownVal(raw, k) === "boolean")
    && hasKeys(raw, withAuth ? [...ELIG_KEYS, "expectedOperationDigest", "authorization"] : ELIG_KEYS);
  if (!ok) reasons.add("missing_evidence");
  const eligible = reasons.size === 0;
  if (withAuth && plain) {
    const exp = ownVal(raw, "expectedOperationDigest");
    if (!isDigest(exp)) reasons.add("missing_evidence");
    const auth = ownVal(raw, "authorization");
    const st = isPlain(auth) ? ownVal(auth, "status") : undefined;
    const dig = st === "authorized" ? ownVal(auth as object, "operationDigest") : undefined;
    const denied: HumanIntentDenialReason | undefined = auth === null ? "authorization_required"
      : st === "authorized" && hasKeys(auth as object, ["status", "operationDigest"]) && isDigest(dig)
        ? (isDigest(exp) && dig !== exp ? "authorization_mismatch" : undefined)
      : typeof st === "string" && Object.hasOwn(AUTH_DENIAL_MAP, st) && hasKeys(auth as object, ["status"])
        ? AUTH_DENIAL_MAP[st as HumanIntentAuthDenialStatus] : "missing_evidence";
    if (denied) reasons.add(denied);
  }
  return Object.freeze({ sessionClass: withAuth && eligible && reasons.size === 0 ? "human" : "background",
    eligibleForAuthorization: eligible, vetoed: vetoes.length > 0, vetoes, reasons: Object.freeze([...reasons]) });
}
export const evaluateHumanIntentEligibility = (raw: unknown): HumanIntentDecision => assess(raw, false);
export const classifyHumanIntent = (raw: unknown): HumanIntentDecision => assess(raw, true);
