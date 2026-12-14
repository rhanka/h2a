/**
 * Generic role model — r11 R1: role and assignment types, plus the strict
 * role-schema validator. R11-02 adds the default role templates: shipped
 * policy defaults with empty initial membership. Schema only: no
 * persistence, no CLI, no authority resolution and no session name on an
 * authority path here. Lease bounds are structural, including the
 * one-minute floor; the ceiling belongs to issuance.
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

/** A shipped template id; an id, or a session carrying that name, confers nothing. */
export type TrustRoleTemplateId = "conductor" | "fleet";

/** What a direct approval under the template may target. */
export type TrustRoleApprovalTarget = "registered-leaf-worktree" | "request-linked-project-root";

/** Behaviour when scope evidence is missing: refuse, or refer to the owner. */
export type TrustRoleMissingScopeEvidence = "refuse" | "refer-to-owner";

/**
 * Installation-independent policy defaults each owner configures (r11 R1):
 * a template definition plus its scope and target kinds. It binds no
 * session, workspace, domain or local path, appoints no delegate and
 * enlarges nothing; until an owner assigns it, it confers no authority.
 */
export interface TrustRoleTemplate {
  readonly id: TrustRoleTemplateId;
  readonly definition: TrustRoleDefinition;
  readonly scopeKind: TrustRoleScope["kind"];
  readonly approvalTarget: TrustRoleApprovalTarget;
  readonly missingScopeEvidence: TrustRoleMissingScopeEvidence;
  readonly redelegation: false;
  readonly initialMembership: readonly TrustRoleAssignment[];
}

/** No session holds any template until an owner configures an assignment. */
export const EMPTY_TRUST_ROLE_MEMBERSHIP: readonly TrustRoleAssignment[] = Object.freeze([]);

const DAY_SECONDS = 86_400;

function templateLease(): TrustRoleLease {
  return Object.freeze({
    defaultSeconds: 30 * DAY_SECONDS,
    minSeconds: 60,
    maxSeconds: 90 * DAY_SECONDS,
    revocable: true,
  });
}

function templateDefinition(id: TrustRoleTemplateId, powers: readonly TrustPower[]): TrustRoleDefinition {
  return Object.freeze({
    id,
    revision: 1,
    powers: Object.freeze([...powers]),
    lease: templateLease(),
    approvalLifetime: "durable",
  });
}

/**
 * The two shipped defaults. Conductor: approve assigned leaf worktrees in
 * configured harness repositories, refuse without scope evidence. Fleet:
 * approve request-linked project roots in the configured request domain,
 * refer to the owner without that linkage. Both: 30-day default lease,
 * 90-day maximum, revocable, durable approvals, no redelegation.
 */
export const TRUST_ROLE_TEMPLATES: readonly TrustRoleTemplate[] = Object.freeze([
  Object.freeze({
    id: "conductor",
    definition: templateDefinition("conductor", ["approve-assigned-leaf-worktree"]),
    scopeKind: "harness-repositories",
    approvalTarget: "registered-leaf-worktree",
    missingScopeEvidence: "refuse",
    redelegation: false,
    initialMembership: EMPTY_TRUST_ROLE_MEMBERSHIP,
  }),
  Object.freeze({
    id: "fleet",
    definition: templateDefinition("fleet", ["approve-request-linked-project", "request-owner-decision"]),
    scopeKind: "request-domain",
    approvalTarget: "request-linked-project-root",
    missingScopeEvidence: "refer-to-owner",
    redelegation: false,
    initialMembership: EMPTY_TRUST_ROLE_MEMBERSHIP,
  }),
]);

export function getTrustRoleTemplate(id: string): TrustRoleTemplate | undefined {
  return TRUST_ROLE_TEMPLATES.find((template) => template.id === id);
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
export const MIN_LEASE_SECONDS = 60;

function bag(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
function own(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}
function readKeys(record: Record<string, unknown>, allowed: readonly string[], issues: TrustRoleSchemaIssue[]): void {
  if (Reflect.ownKeys(record).some((key) => typeof key !== "string" || !allowed.includes(key))) issues.push("unknown-field");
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
  for (let index = 0; index < (listed?.length ?? 0); index += 1) {
    const power = listed !== null && Object.prototype.hasOwnProperty.call(listed, String(index)) ? listed[index] : undefined;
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
  const min = positiveInteger(own(record, "minSeconds"));
  const byDefault = positiveInteger(own(record, "defaultSeconds"));
  const max = positiveInteger(own(record, "maxSeconds"));
  if (min === null || byDefault === null || max === null) {
    issues.push("lease-invalid");
    return null;
  }
  if (min < MIN_LEASE_SECONDS) issues.push("lease-invalid");
  if (min > byDefault || byDefault > max) issues.push("lease-bounds-unordered");
  if (own(record, "revocable") !== true) issues.push("lease-not-revocable");
  return { defaultSeconds: byDefault, minSeconds: min, maxSeconds: max, revocable: true };
}

export function validateTrustRoleDefinition(input: unknown): TrustRoleSchemaResult<TrustRoleDefinition> {
  const record = bag(input);
  if (record === null) return { ok: false, issues: ["not-an-object"] };
  const issues: TrustRoleSchemaIssue[] = [];
  readKeys(record, DEFINITION_KEYS, issues);
  const id = boundedId(own(record, "id"));
  if (id === null) issues.push("role-id-invalid");
  const revision = positiveInteger(own(record, "revision"));
  if (revision === null) issues.push("role-revision-invalid");
  const powers = readPowers(own(record, "powers"), issues);
  const lease = readLease(own(record, "lease"), issues);
  if (own(record, "approvalLifetime") !== "durable") issues.push("approval-lifetime-invalid");
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: { id: id!, revision: revision!, powers, lease: lease!, approvalLifetime: "durable" } };
}
