/**
 * Generic role model — r11 R1: the role and assignment types with the strict
 * role-schema validator.
 *
 * Schema only — no persistence, no CLI, no authority resolution, no activation.
 * A role id names an owner-configured policy object and confers nothing by
 * itself: powers are generic capabilities, so no definition can express
 * name-based authority, and no session name appears on an authority path here.
 * Lease bounds are structural; the policy floor and ceiling belong to issuance.
 */

/** Approval powers a role definition may carry. */
export const TRUST_POWERS = Object.freeze([
  "approve-assigned-leaf-worktree",
  "approve-request-linked-project",
  "request-owner-decision",
] as const);

export type TrustPower = (typeof TRUST_POWERS)[number];

export function isTrustPower(value: unknown): value is TrustPower {
  return typeof value === "string" && (TRUST_POWERS as readonly string[]).includes(value);
}

/** Lease bounds a definition declares; resolving a lease is a later lot. */
export interface TrustRoleLease {
  readonly defaultSeconds: number;
  readonly minSeconds: number;
  readonly maxSeconds: number;
  readonly revocable: true;
}

/** Immutable once an assignment references `revision`. */
export interface TrustRoleDefinition {
  readonly id: string;
  readonly revision: number;
  readonly powers: readonly TrustPower[];
  readonly lease: TrustRoleLease;
  readonly approvalLifetime: "durable";
}

/** Authenticated session instance identity — never a display or role name. */
export interface TrustSessionIdentity {
  readonly sessionId: string;
  readonly instanceId: string;
}

/** Configured scope: assigned harness repositories, or one configured request domain. */
export type TrustRoleScope =
  | { readonly kind: "harness-repositories"; readonly workspaceIds: readonly string[] }
  | { readonly kind: "request-domain"; readonly domainIds: readonly string[] };

/** Owner authorization that issued the assignment. */
export interface TrustOwnerAuthorization {
  readonly authorizationId: string;
  readonly authorizedAtMs: number;
}

/** One assignment: role revision, authenticated session, one governing workspace. */
export interface TrustRoleAssignment {
  readonly assignmentId: string;
  readonly roleId: string;
  readonly roleRevision: number;
  readonly sessionIdentity: TrustSessionIdentity;
  readonly authorityWorkspace: string;
  readonly scope: TrustRoleScope;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly ownerAuthorization: TrustOwnerAuthorization;
  readonly revokedAtMs: number | null;
}

export type TrustRoleSchemaIssue =
  | "not-an-object" | "unknown-field" | "role-id-invalid" | "role-revision-invalid"
  | "powers-not-list" | "powers-empty" | "power-not-string" | "power-unknown"
  | "power-duplicated" | "lease-invalid" | "lease-bounds-unordered"
  | "lease-not-revocable" | "approval-lifetime-invalid";

export type TrustRoleSchemaResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly TrustRoleSchemaIssue[] };

const ID = /^[a-z0-9]+(?:[-:._][a-z0-9]+)*$/;
const DEFINITION_KEYS = ["id", "revision", "powers", "lease", "approvalLifetime"];
const LEASE_KEYS = ["defaultSeconds", "minSeconds", "maxSeconds", "revocable"];

function bag(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
function readKeys(record: Record<string, unknown>, allowed: readonly string[], issues: TrustRoleSchemaIssue[]): void {
  if (Object.keys(record).some((key) => !allowed.includes(key))) issues.push("unknown-field");
}
function boundedId(value: unknown): string | null {
  return typeof value === "string" && value.length <= 128 && ID.test(value) ? value : null;
}
function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function readPowers(value: unknown, issues: TrustRoleSchemaIssue[]): TrustPower[] {
  const listed = Array.isArray(value) ? (value as readonly unknown[]) : null;
  if (listed === null) issues.push("powers-not-list");
  else if (listed.length === 0) issues.push("powers-empty");
  const accepted: TrustPower[] = [];
  for (const power of listed ?? []) {
    if (typeof power !== "string") issues.push("power-not-string");
    else if (!isTrustPower(power)) issues.push("power-unknown");
    else if (accepted.includes(power)) issues.push("power-duplicated");
    else accepted.push(power);
  }
  return accepted;
}

function readLease(value: unknown, issues: TrustRoleSchemaIssue[]): TrustRoleLease | null {
  const record = bag(value);
  if (record === null) {
    issues.push("lease-invalid");
    return null;
  }
  readKeys(record, LEASE_KEYS, issues);
  const min = positiveInteger(record["minSeconds"]);
  const byDefault = positiveInteger(record["defaultSeconds"]);
  const max = positiveInteger(record["maxSeconds"]);
  if (min === null || byDefault === null || max === null) {
    issues.push("lease-invalid");
    return null;
  }
  if (min > byDefault || byDefault > max) issues.push("lease-bounds-unordered");
  if (record["revocable"] !== true) issues.push("lease-not-revocable");
  return { defaultSeconds: byDefault, minSeconds: min, maxSeconds: max, revocable: true };
}

export function validateTrustRoleDefinition(input: unknown): TrustRoleSchemaResult<TrustRoleDefinition> {
  const record = bag(input);
  if (record === null) return { ok: false, issues: ["not-an-object"] };
  const issues: TrustRoleSchemaIssue[] = [];
  readKeys(record, DEFINITION_KEYS, issues);
  const id = boundedId(record["id"]);
  if (id === null) issues.push("role-id-invalid");
  const revision = positiveInteger(record["revision"]);
  if (revision === null) issues.push("role-revision-invalid");
  const powers = readPowers(record["powers"], issues);
  const lease = readLease(record["lease"], issues);
  if (record["approvalLifetime"] !== "durable") issues.push("approval-lifetime-invalid");
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: { id: id!, revision: revision!, powers, lease: lease!, approvalLifetime: "durable" } };
}
