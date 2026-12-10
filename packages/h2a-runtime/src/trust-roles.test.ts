/**
 * R11-01 — generic role and assignment types (r11 R1).
 *
 * Pure schema suite: no filesystem, no engine state, no authority resolution.
 * It pins the properties the ruling makes load-bearing:
 *   - a role definition carries only the three generic powers, each at most once;
 *   - a role name is not a power, so the schema cannot express name-based authority;
 *   - an assignment binds one immutable role revision to an authenticated session
 *     instance under one governing workspace, and a session name cannot stand in
 *     for that identity.
 */

import { describe, expect, it } from "vitest";

import {
  TRUST_POWERS,
  isTrustPower,
  validateTrustRoleAssignment,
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

function assignment(overrides: Bag = {}): unknown {
  return {
    assignmentId: "8f14e45f-ceea-467a-9b0e-2a1c1f0e5d11",
    roleId: "leaf-approver",
    roleRevision: 1,
    sessionIdentity: { sessionId: "sess-abc", instanceId: "inst-001" },
    authorityWorkspace: "ws:5f2b9c3a-1d4e-5f60-8a71-9b2c3d4e5f60",
    scope: {
      kind: "harness-repositories",
      workspaceIds: ["ws:5f2b9c3a-1d4e-5f60-8a71-9b2c3d4e5f60"],
    },
    issuedAtMs: 1_700_000_000_000,
    expiresAtMs: 1_702_592_000_000,
    ownerAuthorization: { authorizationId: "auth-7f3a", authorizedAtMs: 1_699_999_000_000 },
    revokedAtMs: null,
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

function rejectsAssignment(overrides: Bag, code: string): void {
  const result = validateTrustRoleAssignment(assignment(overrides));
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

  it("assignment-schema-rejects-unbound-or-assembled-fields", () => {
    rejectsAssignment({ sessionIdentity: null }, "session-identity-invalid");
    rejectsAssignment({ sessionIdentity: "swarm" }, "session-identity-invalid");
    rejectsAssignment({ sessionIdentity: { sessionId: "sess-abc" } }, "session-identity-invalid");
    rejectsAssignment({ sessionIdentity: { sessionId: "", instanceId: "inst-001" } }, "session-identity-invalid");
    rejectsAssignment({ sessionIdentity: { sessionId: "sess-abc", instanceId: 7 } }, "session-identity-invalid");
    rejectsAssignment({ roleId: "" }, "role-id-invalid");
    rejectsAssignment({ roleRevision: 0 }, "role-revision-invalid");
    rejectsAssignment({ assignmentId: "" }, "assignment-id-invalid");
    rejectsAssignment({ authorityWorkspace: "" }, "authority-workspace-invalid");
    rejectsAssignment({ authorityWorkspace: undefined }, "authority-workspace-invalid");
    rejectsAssignment({ scope: null }, "scope-values-invalid");
    rejectsAssignment({ scope: { kind: "swarm", workspaceIds: ["ws:1a2b"] } }, "scope-kind-unknown");
    rejectsAssignment({ scope: { kind: "harness-repositories", workspaceIds: [] } }, "scope-values-invalid");
    rejectsAssignment({ scope: { kind: "harness-repositories", workspaceIds: ["ws:1a2b", "ws:1a2b"] } }, "scope-values-invalid");
    rejectsAssignment({ scope: { kind: "request-domain" } }, "scope-values-invalid");
    rejectsAssignment({ expiresAtMs: 1_700_000_000_000 }, "issue-and-expiry-invalid");
    rejectsAssignment({ expiresAtMs: 1_699_999_999_999 }, "issue-and-expiry-invalid");
    rejectsAssignment({ issuedAtMs: "1700000000000" }, "issue-and-expiry-invalid");
    rejectsAssignment({ ownerAuthorization: null }, "owner-authorization-invalid");
    rejectsAssignment({ ownerAuthorization: { authorizationId: "", authorizedAtMs: 1_699_999_000_000 } }, "owner-authorization-invalid");
    rejectsAssignment({ ownerAuthorization: { authorizationId: "auth-7f3a", authorizedAtMs: 1_700_000_000_001 } }, "owner-authorization-invalid");
    rejectsAssignment({ revokedAtMs: undefined }, "revocation-invalid");
    rejectsAssignment({ revokedAtMs: 1_699_999_999_999 }, "revocation-invalid");
    rejectsAssignment({ revokedAtMs: 0 }, "revocation-invalid");
  });

  it("assignment-schema-rejects-a-session-name-as-identity", () => {
    const named = validateTrustRoleAssignment(assignment({ sessionIdentity: "swarm" }));
    expect(named.ok).toBe(false);
    expect(codes(named)).toContain("session-identity-invalid");
    const labeled = validateTrustRoleAssignment(
      assignment({ sessionIdentity: { sessionId: "sess-abc", instanceId: "inst-001", name: "swarm" } }),
    );
    expect(labeled.ok).toBe(false);
    expect(codes(labeled)).toContain("unknown-field");
  });

  it("assignment-schema-accepts-a-bound-assignment", () => {
    const active = validateTrustRoleAssignment(assignment());
    expect(active.ok).toBe(true);
    expect(active.ok ? active.value.scope.kind : "").toBe("harness-repositories");
    expect(active.ok ? active.value.revokedAtMs : 1).toBe(null);
    const revoked = validateTrustRoleAssignment(assignment({ revokedAtMs: 1_700_100_000_000 }));
    expect(revoked.ok).toBe(true);
    expect(revoked.ok ? revoked.value.revokedAtMs : null).toBe(1_700_100_000_000);
    const domain = validateTrustRoleAssignment(
      assignment({ scope: { kind: "request-domain", domainIds: ["req-domain-01"] } }),
    );
    expect(domain.ok).toBe(true);
    expect(domain.ok ? domain.value.scope.kind : "").toBe("request-domain");
    expect(validateTrustRoleAssignment(null).ok).toBe(false);
  });
});
