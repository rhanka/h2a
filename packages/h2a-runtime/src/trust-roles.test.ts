/**
 * R11-01 — generic role and assignment types (r11 R1).
 *
 * Pure schema suite: no filesystem, no engine state, no authority resolution.
 * It pins the properties the ruling makes load-bearing:
 *   - a role definition carries only the three generic powers, each at most once;
 *   - a role name is not a power, so the schema cannot express name-based authority;
 *   - a definition cannot smuggle undeclared fields past the validator.
 *
 * Assignment issuance and binding predicates are a later lot (R11-04, red test
 * `assignment-rejects-unbound-session`): this lot ships the role and assignment
 * TYPES plus the strict role-schema validator, so it builds no authority path,
 * no persistence and no session-name comparison.
 */

import { describe, expect, it } from "vitest";

import {
  EMPTY_TRUST_ROLE_MEMBERSHIP,
  TRUST_POWERS,
  TRUST_ROLE_TEMPLATES,
  getTrustRoleTemplate,
  isTrustPower,
  validateTrustRoleDefinition,
} from "./trust-roles.js";

type Bag = Record<string, unknown>;

const LEASE = { defaultSeconds: 2_592_000, minSeconds: 60, maxSeconds: 7_776_000, revocable: true };

function definition(overrides: Bag = {}): unknown {
  return {
    id: "leaf-approver",
    revision: 1,
    powers: ["approve-assigned-leaf-worktree"],
    lease: LEASE,
    approvalLifetime: "durable",
    ...overrides,
  };
}

function codes(result: { readonly ok: boolean; readonly issues?: readonly string[] }): readonly string[] {
  return result.issues ?? [];
}

function rejects(overrides: Bag, code: string): void {
  const result = validateTrustRoleDefinition(definition(overrides));
  expect(result.ok, `${JSON.stringify(overrides)} must be rejected`).toBe(false);
  expect(codes(result), `${JSON.stringify(overrides)} must report ${code}`).toContain(code);
}

describe("trust role schema", () => {
  it("role-schema-rejects-invalid-powers", () => {
    rejects({ powers: [] }, "powers-empty");
    rejects({ powers: undefined }, "powers-not-list");
    rejects({ powers: "approve-assigned-leaf-worktree" }, "powers-not-list");
    rejects({ powers: { 0: "approve-assigned-leaf-worktree" } }, "powers-not-list");
    rejects({ powers: [42] }, "power-not-string");
    rejects({ powers: [null] }, "power-not-string");
    rejects({ powers: [{ power: "approve-assigned-leaf-worktree" }] }, "power-not-string");
    rejects({ powers: ["approve-anything"] }, "power-unknown");
    rejects({ powers: ["approve"] }, "power-unknown");
    rejects({ powers: ["Approve-Assigned-Leaf-Worktree"] }, "power-unknown");
    rejects({ powers: ["__proto__"] }, "power-unknown");
    rejects({ powers: ["approve-assigned-leaf-worktrees"] }, "power-unknown");
    // A role name is not a capability: no definition may smuggle one in.
    rejects({ powers: ["swarm"] }, "power-unknown");
    rejects({ powers: ["conductor"] }, "power-unknown");
    rejects({ powers: ["fleet"] }, "power-unknown");
    rejects({ powers: ["approve-assigned-leaf-worktree", "approve-assigned-leaf-worktree"] }, "power-duplicated");
    rejects({ powers: [...TRUST_POWERS, "request-owner-decision"] }, "power-duplicated");
  });

  it("role-schema-accepts-every-declared-power", () => {
    expect([...TRUST_POWERS]).toEqual([
      "approve-assigned-leaf-worktree",
      "approve-request-linked-project",
      "request-owner-decision",
    ]);
    for (const power of TRUST_POWERS) {
      expect(isTrustPower(power)).toBe(true);
      expect(validateTrustRoleDefinition(definition({ powers: [power] })).ok).toBe(true);
    }
    expect(Object.isFrozen(TRUST_POWERS)).toBe(true);
    const all = validateTrustRoleDefinition(definition({ powers: [...TRUST_POWERS] }));
    expect(all.ok).toBe(true);
    expect(all.ok ? all.value.powers : []).toEqual([...TRUST_POWERS]);
    expect(all.ok ? all.value.lease.revocable : false).toBe(true);
    expect(isTrustPower("swarm")).toBe(false);
    expect(isTrustPower("")).toBe(false);
    expect(isTrustPower(undefined)).toBe(false);
  });

  it("role-schema-rejects-malformed-definition-fields", () => {
    rejects({ id: "" }, "role-id-invalid");
    rejects({ id: "Leaf Approver" }, "role-id-invalid");
    rejects({ id: "../leaf" }, "role-id-invalid");
    rejects({ id: 42 }, "role-id-invalid");
    rejects({ revision: 0 }, "role-revision-invalid");
    rejects({ revision: -1 }, "role-revision-invalid");
    rejects({ revision: 1.5 }, "role-revision-invalid");
    rejects({ revision: "1" }, "role-revision-invalid");
    rejects({ lease: null }, "lease-invalid");
    rejects({ lease: { ...LEASE, minSeconds: 0 } }, "lease-invalid");
    rejects({ lease: { ...LEASE, maxSeconds: 2_592_000.5 } }, "lease-invalid");
    rejects({ lease: { defaultSeconds: 60, minSeconds: 120, maxSeconds: 900, revocable: true } }, "lease-bounds-unordered");
    rejects({ lease: { defaultSeconds: 900, minSeconds: 60, maxSeconds: 600, revocable: true } }, "lease-bounds-unordered");
    rejects({ lease: { ...LEASE, revocable: false } }, "lease-not-revocable");
    rejects({ lease: { ...LEASE, revocable: "true" } }, "lease-not-revocable");
    rejects({ approvalLifetime: "delegation-bound" }, "approval-lifetime-invalid");
    rejects({ approvalLifetime: undefined }, "approval-lifetime-invalid");
    expect(codes(validateTrustRoleDefinition(null))).toContain("not-an-object");
    expect(codes(validateTrustRoleDefinition(["approve-assigned-leaf-worktree"]))).toContain("not-an-object");
    expect(validateTrustRoleDefinition(definition()).ok).toBe(true);
  });

  it("role-schema-reports-every-issue-at-once", () => {
    const result = validateTrustRoleDefinition(definition({ id: "", revision: 0, powers: ["swarm"] }));
    const reported = codes(result);
    expect(reported).toContain("role-id-invalid");
    expect(reported).toContain("role-revision-invalid");
    expect(reported).toContain("power-unknown");
    expect(reported.length).toBe(3);
  });

  it("role-schema-rejects-undeclared-fields", () => {
    rejects({ roleName: "swarm" }, "unknown-field");
    rejects({ lease: { ...LEASE, defaultDays: 30 } }, "unknown-field");
  });

  it("role-schema-rejects-lease-min-below-one-minute", () => {
    rejects({ lease: { ...LEASE, minSeconds: 59 } }, "lease-invalid");
    rejects({ lease: { ...LEASE, minSeconds: 1 } }, "lease-invalid");
    expect(validateTrustRoleDefinition(definition({ lease: { ...LEASE, minSeconds: 60 } })).ok).toBe(true);
  });

  it("role-schema-requires-own-properties", () => {
    const inheritedAll = Object.create({
      id: "leaf-approver",
      revision: 1,
      powers: ["approve-assigned-leaf-worktree"],
      lease: LEASE,
      approvalLifetime: "durable",
    }) as Bag;
    const allInherited = validateTrustRoleDefinition(inheritedAll);
    expect(allInherited.ok).toBe(false);
    expect(codes(allInherited)).toContain("role-id-invalid");
    expect(codes(allInherited)).toContain("role-revision-invalid");
    expect(codes(allInherited)).toContain("powers-not-list");
    expect(codes(allInherited)).toContain("lease-invalid");
    expect(codes(allInherited)).toContain("approval-lifetime-invalid");

    const oneInherited = Object.assign(Object.create({ approvalLifetime: "durable" }) as Bag, {
      id: "leaf-approver",
      revision: 1,
      powers: ["approve-assigned-leaf-worktree"],
      lease: LEASE,
    });
    const oneInheritedResult = validateTrustRoleDefinition(oneInherited);
    expect(oneInheritedResult.ok).toBe(false);
    expect(codes(oneInheritedResult)).toContain("approval-lifetime-invalid");

    const inheritedLease = Object.create({ ...LEASE }) as Bag;
    const leaseResult = validateTrustRoleDefinition(definition({ lease: inheritedLease }));
    expect(leaseResult.ok).toBe(false);
    expect(codes(leaseResult)).toContain("lease-invalid");

    const partialInheritedLease = Object.assign(Object.create({ minSeconds: 60 }) as Bag, {
      defaultSeconds: LEASE.defaultSeconds,
      maxSeconds: LEASE.maxSeconds,
      revocable: true,
    });
    const partialLeaseResult = validateTrustRoleDefinition(definition({ lease: partialInheritedLease }));
    expect(partialLeaseResult.ok).toBe(false);
    expect(codes(partialLeaseResult)).toContain("lease-invalid");

    const inheritedElement: unknown[] = [];
    Object.setPrototypeOf(inheritedElement, { 0: "approve-assigned-leaf-worktree" });
    inheritedElement.length = 1;
    rejects({ powers: inheritedElement }, "power-not-string");
  });

  it("role-schema-rejects-non-enumerable-and-symbol-keys", () => {
    const withSymbol = definition() as Bag;
    Object.defineProperty(withSymbol, Symbol("extra"), { value: "swarm", enumerable: true });
    const symbolResult = validateTrustRoleDefinition(withSymbol);
    expect(symbolResult.ok).toBe(false);
    expect(codes(symbolResult)).toContain("unknown-field");

    const withNonEnumerable = definition() as Bag;
    Object.defineProperty(withNonEnumerable, "roleName", { value: "swarm", enumerable: false });
    const nonEnumerableResult = validateTrustRoleDefinition(withNonEnumerable);
    expect(nonEnumerableResult.ok).toBe(false);
    expect(codes(nonEnumerableResult)).toContain("unknown-field");

    const leaseWithSymbol = { ...LEASE } as Bag;
    Object.defineProperty(leaseWithSymbol, Symbol("extra"), { value: 30, enumerable: false });
    expectsLeaseUnknown(leaseWithSymbol);
    const leaseWithNonEnumerable = { ...LEASE } as Bag;
    Object.defineProperty(leaseWithNonEnumerable, "defaultDays", { value: 30, enumerable: false });
    expectsLeaseUnknown(leaseWithNonEnumerable);

    function expectsLeaseUnknown(lease: Bag): void {
      const result = validateTrustRoleDefinition(definition({ lease }));
      expect(result.ok).toBe(false);
      expect(codes(result)).toContain("unknown-field");
    }
  });

  it("role-schema-reads-powers-by-index-not-iterator", () => {
    const masked: unknown[] = ["swarm"];
    Object.defineProperty(masked, Symbol.iterator, {
      value: function* () {
        yield "approve-assigned-leaf-worktree";
      },
    });
    const maskedResult = validateTrustRoleDefinition(definition({ powers: masked }));
    expect(maskedResult.ok).toBe(false);
    expect(codes(maskedResult)).toContain("power-unknown");

    const sparse: unknown[] = [];
    sparse.length = 1;
    rejects({ powers: sparse }, "power-not-string");
  });
});

/**
 * R11-02 — default templates, empty initial membership.
 *
 * Templates are installation-independent policy defaults that each owner
 * configures: they name no session, workspace, domain or local path, and
 * they are not assignments. Existence of a template must confer nothing.
 */
describe("trust role templates", () => {
  it("templates-confer-no-authority", () => {
    expect(TRUST_ROLE_TEMPLATES.map((template) => template.id)).toEqual(["conductor", "fleet"]);
    expect(EMPTY_TRUST_ROLE_MEMBERSHIP).toEqual([]);
    expect(Object.isFrozen(EMPTY_TRUST_ROLE_MEMBERSHIP)).toBe(true);
    const assignmentFields = [
      "assignmentId", "sessionIdentity", "authorityWorkspace", "scope",
      "issuedAtMs", "expiresAtMs", "ownerAuthorization", "revokedAtMs",
    ];
    for (const template of TRUST_ROLE_TEMPLATES) {
      expect(template.initialMembership).toBe(EMPTY_TRUST_ROLE_MEMBERSHIP);
      expect(template.initialMembership).toHaveLength(0);
      expect(template.redelegation).toBe(false);
      expect(Object.keys(template).sort()).toEqual([
        "approvalTarget", "definition", "id", "initialMembership",
        "missingScopeEvidence", "redelegation", "scopeKind",
      ]);
      for (const field of assignmentFields) {
        expect(Object.prototype.hasOwnProperty.call(template, field), field).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(template.definition, field), field).toBe(false);
      }
      // Neither template may enlarge itself: powers stay within the generic set.
      for (const power of template.definition.powers) expect(isTrustPower(power)).toBe(true);
    }
  });

  it("templates-match-owner-policy-defaults", () => {
    const conductor = getTrustRoleTemplate("conductor");
    const fleet = getTrustRoleTemplate("fleet");
    expect(conductor?.definition).toMatchObject({
      id: "conductor", revision: 1, powers: ["approve-assigned-leaf-worktree"],
      approvalLifetime: "durable",
    });
    expect(conductor).toMatchObject({
      scopeKind: "harness-repositories",
      approvalTarget: "registered-leaf-worktree",
      missingScopeEvidence: "refuse",
    });
    expect(fleet?.definition).toMatchObject({
      id: "fleet", revision: 1,
      powers: ["approve-request-linked-project", "request-owner-decision"],
      approvalLifetime: "durable",
    });
    expect(fleet).toMatchObject({
      scopeKind: "request-domain",
      approvalTarget: "request-linked-project-root",
      missingScopeEvidence: "refer-to-owner",
    });
    for (const template of TRUST_ROLE_TEMPLATES) {
      expect(template.definition.lease).toEqual({
        defaultSeconds: 2_592_000, minSeconds: 60, maxSeconds: 7_776_000, revocable: true,
      });
      const validated = validateTrustRoleDefinition(template.definition);
      expect(validated.ok).toBe(true);
      expect(validated.ok ? validated.value : null).toEqual(template.definition);
    }
  });

  it("templates-are-frozen-with-no-local-binding", () => {
    expect(Object.isFrozen(TRUST_ROLE_TEMPLATES)).toBe(true);
    for (const template of TRUST_ROLE_TEMPLATES) {
      expect(Object.isFrozen(template)).toBe(true);
      expect(Object.isFrozen(template.definition)).toBe(true);
      expect(Object.isFrozen(template.definition.powers)).toBe(true);
      expect(Object.isFrozen(template.definition.lease)).toBe(true);
    }
    expect(getTrustRoleTemplate("conductor")).toBe(TRUST_ROLE_TEMPLATES[0]);
    expect(getTrustRoleTemplate("fleet")).toBe(TRUST_ROLE_TEMPLATES[1]);
    expect(getTrustRoleTemplate("swarm")).toBeUndefined();
    expect(getTrustRoleTemplate("Conductor")).toBeUndefined();
    expect(getTrustRoleTemplate("conductor ")).toBeUndefined();
    expect(getTrustRoleTemplate("")).toBeUndefined();
    const serialized = JSON.stringify(TRUST_ROLE_TEMPLATES);
    expect(serialized).not.toContain("swarm");
    expect(serialized).not.toContain("tmp/worktrees");
    expect(serialized).not.toContain("/home/");
    expect(serialized).not.toContain("sessionId");
  });
});
