import { H2A_DEFAULT_MAX_SKEW_MS } from "./replay.js";
import {
  H2A_ARTIFACT_KINDS,
  H2A_AUTHORITY_KINDS,
  H2A_POLICY_ADOPTION_MODES,
  H2A_ROLES,
  type H2AAmendment,
  type H2AArtifactKind,
  type H2AAuthority,
  type H2AContract,
  type H2AEnforcementPlan,
  type H2AEngagement,
  type H2AMandate,
  type H2APolicy,
  type H2ARole,
  type H2ASignature
} from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isArrayOf<T>(value: unknown, check: (entry: unknown) => entry is T): value is T[] {
  return Array.isArray(value) && value.every((entry) => check(entry));
}

function isRole(value: unknown): value is H2ARole {
  return typeof value === "string" && H2A_ROLES.includes(value as H2ARole);
}

function isArtifactKind(value: unknown): value is H2AArtifactKind {
  return typeof value === "string" && H2A_ARTIFACT_KINDS.includes(value as H2AArtifactKind);
}

export function isSignature(value: unknown): value is H2ASignature {
  return (
    isRecord(value) &&
    typeof value.by === "string" &&
    typeof value.alg === "string" &&
    typeof value.value === "string"
  );
}

export function isContract(value: unknown): value is H2AContract {
  if (!isRecord(value)) return false;
  return (
    value.kind === "CONTRACT" &&
    typeof value.id === "string" &&
    isStringArray(value.parties) &&
    typeof value.scope === "string" &&
    Array.isArray(value.clauses) &&
    isStringArray(value.policies) &&
    isStringArray(value.engagements) &&
    isArrayOf(value.signatures, isSignature)
  );
}

export function isPolicy(value: unknown): value is H2APolicy {
  if (!isRecord(value)) return false;
  return (
    value.kind === "POLICY" &&
    typeof value.id === "string" &&
    typeof value.scope === "string" &&
    typeof value.rule === "string" &&
    typeof value.sourceAuthority === "string" &&
    typeof value.adoptionMode === "string" &&
    H2A_POLICY_ADOPTION_MODES.includes(
      value.adoptionMode as (typeof H2A_POLICY_ADOPTION_MODES)[number]
    )
  );
}

export function isEngagement(value: unknown): value is H2AEngagement {
  if (!isRecord(value)) return false;
  if (value.kind !== "ENGAGEMENT") return false;
  if (typeof value.id !== "string") return false;
  if (typeof value.scope !== "string") return false;
  if (!isRecord(value.charter)) return false;
  if (!Array.isArray(value.roleBindings)) return false;
  for (const binding of value.roleBindings) {
    if (!isRecord(binding)) return false;
    if (!isRole(binding.role)) return false;
    if (typeof binding.instance !== "string") return false;
  }
  return (
    isStringArray(value.controls) &&
    isStringArray(value.policies) &&
    Array.isArray(value.successCriteria)
  );
}

export function isAmendment(value: unknown): value is H2AAmendment {
  if (!isRecord(value)) return false;
  if (value.kind !== "AMENDMENT") return false;
  if (typeof value.id !== "string") return false;
  if (!isArtifactKind(value.targetKind)) return false;
  if (typeof value.targetId !== "string") return false;
  if (typeof value.baseArtifactHash !== "string") return false;
  if (!Array.isArray(value.changes)) return false;
  for (const change of value.changes) {
    if (!isRecord(change)) return false;
    if (typeof change.op !== "string") return false;
    if (typeof change.path !== "string") return false;
  }
  return isArrayOf(value.signatures, isSignature);
}

export interface H2AMandateValidationOptions {
  /** Reference time (ms epoch). Defaults to `Date.now()`. */
  now?: number;
  /** Fail-closed clock-skew margin (ms). Defaults to `H2A_DEFAULT_MAX_SKEW_MS`. */
  maxSkewMs?: number;
}

export type H2AMandateRejection =
  | "invalid-mandate"
  | "invalid-expires-at"
  | "invalid-clock"
  | "expired";

export type H2AMandateValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: H2AMandateRejection };

const RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

function parseRfc3339Ms(value: unknown): number {
  if (typeof value !== "string") return Number.NaN;
  const match = RFC3339_RE.exec(value);
  if (!match) return Number.NaN;
  const [, y, mo, d, h, mi, s, , sign, oh, om] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (
    month < 1 || month > 12 || day < 1 || day > 31 ||
    Number(h) > 23 || Number(mi) > 59 || Number(s) > 59
  ) {
    return Number.NaN;
  }
  const cal = new Date(0);
  cal.setUTCFullYear(year, month - 1, day);
  if (
    cal.getUTCFullYear() !== year ||
    cal.getUTCMonth() !== month - 1 ||
    cal.getUTCDate() !== day
  ) {
    return Number.NaN;
  }
  if (sign && (Number(oh) > 23 || Number(om) > 59)) return Number.NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

/** A required identifier field, present and non-empty. */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function hasMandateShape(value: unknown): value is H2AMandate {
  if (!isRecord(value)) return false;
  return (
    value.kind === "MANDATE" &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.instance) &&
    isRole(value.role) &&
    isNonEmptyString(value.scope) &&
    isStringArray(value.rights)
  );
}

/**
 * Validate a mandate structurally and temporally (fail-closed).
 *
 * Absence contract: `expiresAt` is optional on {@link H2AMandate}; when omitted
 * (`undefined`), the mandate has no expiry and is accepted. When present,
 * `expiresAt` must be a valid RFC 3339 timestamp and is refused as `"expired"`
 * when `now + maxSkewMs >= expiresAt` (default `H2A_DEFAULT_MAX_SKEW_MS`, so
 * `now >= expiresAt` is always refused).
 *
 * Asymmetry with {@link checkEnvelopeFreshness} in `replay.ts`: an envelope is
 * rejected on BOTH sides of the accepted window (`"future"` when its timestamp
 * runs ahead of `now + maxSkewMs`, `"expired"` when it falls behind
 * `now - maxAgeMs`), whereas a mandate is only bounded above. That is
 * deliberate: `expiresAt` is the end of a grant, not a check-in time, so a
 * mandate with a distant expiry is valid and there is no lower bound to miss.
 * Only the upper bound borrows the replay skew.
 */
export function validateMandate(
  value: unknown,
  options: H2AMandateValidationOptions = {}
): H2AMandateValidation {
  if (!hasMandateShape(value)) return { ok: false, reason: "invalid-mandate" };
  // The clock is validated BEFORE the absent-expiry shortcut: an unusable
  // reference time must never be reported as an accepted mandate.
  const now = options.now ?? Date.now();
  const maxSkewMs = options.maxSkewMs ?? H2A_DEFAULT_MAX_SKEW_MS;
  if (!Number.isFinite(now) || !Number.isFinite(maxSkewMs) || maxSkewMs < 0) {
    return { ok: false, reason: "invalid-clock" };
  }
  if (value.expiresAt === undefined) return { ok: true };
  const expiresAtMs = parseRfc3339Ms(value.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return { ok: false, reason: "invalid-expires-at" };
  if (now + maxSkewMs >= expiresAtMs) return { ok: false, reason: "expired" };
  return { ok: true };
}

export function isMandate(
  value: unknown,
  options?: H2AMandateValidationOptions
): value is H2AMandate {
  return validateMandate(value, options).ok;
}

export function isAuthority(value: unknown): value is H2AAuthority {
  if (!isRecord(value)) return false;
  if (value.kind !== "AUTHORITY") return false;
  if (typeof value.id !== "string") return false;
  if (typeof value.authorityKind !== "string") return false;
  if (
    !H2A_AUTHORITY_KINDS.includes(
      value.authorityKind as (typeof H2A_AUTHORITY_KINDS)[number]
    )
  ) {
    return false;
  }
  if (!isStringArray(value.members)) return false;
  if (value.authorityKind === "quorum") {
    if (typeof value.threshold !== "number") return false;
    if (!Number.isInteger(value.threshold) || value.threshold < 1) return false;
    if (value.threshold > value.members.length) return false;
  }
  return true;
}

export function isEnforcementPlan(value: unknown): value is H2AEnforcementPlan {
  if (!isRecord(value)) return false;
  if (value.kind !== "ENFORCEMENT_PLAN") return false;
  if (typeof value.id !== "string") return false;
  if (typeof value.scope !== "string") return false;
  if (!Array.isArray(value.controls)) return false;
  if (!Array.isArray(value.escalations)) return false;
  if (!Array.isArray(value.triggers)) return false;
  return true;
}
