import { describe, expect, it } from "vitest";
import {
  EXCLUSIVE_HOST_POLICY_SCHEMA,
  EXCLUSIVE_HOST_PROOF_SCHEMA,
  validateExclusiveHostPolicy,
  validateExclusiveHostProof,
  validateRuntimeClock,
  type ExclusiveHostPolicyV1,
  type ExclusiveHostProofV1,
} from "./admission-exclusivity-schema.js";

const DIGEST_A = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DIGEST_B = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makePolicy(): ExclusiveHostPolicyV1 {
  return {
    schema: EXCLUSIVE_HOST_POLICY_SCHEMA,
    hostId: "host-canary-01",
    generation: "gen-001",
    policyId: "exclusive-hydrogen-canary",
    policyDigest: DIGEST_A,
    authorityId: "authority-h2a-runtime-01",
    verifierId: "verifier-host-exclusivity-v1",
    verifierDigest: DIGEST_B,
    maxAgeMs: 2_000,
    maxCollectionMs: 2_000,
    managers: [
      { id: "system", kind: "system-systemd", lingering: false, policyRef: "mgr/system", expectedDisposition: "enforced" },
      { id: "user:2001", kind: "user-systemd", lingering: true, policyRef: "mgr/user-2001", expectedDisposition: "enforced" },
      { id: "user:2002", kind: "user-systemd", lingering: false, policyRef: "mgr/user-2002", expectedDisposition: "verified-absent" },
    ],
    principals: [
      { id: "svc:h2a-runtime", policyRef: "prin/runtime", expectedDisposition: "authorized-runtime" },
      { id: "exec:agy-lane-01", policyRef: "prin/exec", expectedDisposition: "execution-account" },
    ],
    writers: [
      { id: "w:legacy", surface: "legacy-conductor", policyRef: "wr/1", expectedDisposition: "disabled" },
      { id: "w:runtime", surface: "runtime-entry", policyRef: "wr/2", expectedDisposition: "disabled" },
      { id: "w:sched", surface: "scheduled-execution", policyRef: "wr/3", expectedDisposition: "disabled" },
      { id: "w:job", surface: "job-service", policyRef: "wr/4", expectedDisposition: "disabled" },
      { id: "w:stack", surface: "test-stack-writer", policyRef: "wr/5", expectedDisposition: "disabled" },
      { id: "w:ctr", surface: "container-service", policyRef: "wr/6", expectedDisposition: "verified-absent" },
    ],
    baselineWorkloads: [{ id: "wl:sshd", managerId: "system", unitName: "sshd.service" }],
  };
}

function makeProof(checkpoint: "boot" | "reservation" | "go"): ExclusiveHostProofV1 {
  const runId = "run:11111111-1111-4111-8111-111111111111";
  const incarnation = "inc-0001";
  return {
    schema: EXCLUSIVE_HOST_PROOF_SCHEMA,
    hostId: "host-canary-01",
    bootId: "boot-0001",
    generation: "gen-001",
    policyId: "exclusive-hydrogen-canary",
    policyDigest: DIGEST_A,
    authorityId: "authority-h2a-runtime-01",
    verifierId: "verifier-host-exclusivity-v1",
    verifierDigest: DIGEST_B,
    checkpoint,
    challenge: `chal-${checkpoint}`,
    reservationRevision: checkpoint === "boot" ? 0 : 7,
    ...(checkpoint === "boot" ? {} : { runId, incarnation }),
    startedAtMonoMs: 99_200,
    collectedAtMonoMs: 99_600,
    enforcement: { epoch: "epoch-0001", continuous: true, monitoringActive: true },
    inventory: {
      cgroupHierarchyComplete: true,
      userManagersComplete: true,
      sourcesReconciled: true,
      unaccountedUserManagers: [],
    },
    managers: [
      { id: "system", kind: "system-systemd", lingering: false, policyRef: "mgr/system", effectiveDisposition: "enforced", observation: "ok" },
      { id: "user:2001", kind: "user-systemd", lingering: true, policyRef: "mgr/user-2001", effectiveDisposition: "enforced", observation: "ok" },
      { id: "user:2002", kind: "user-systemd", lingering: false, policyRef: "mgr/user-2002", effectiveDisposition: "verified-absent", observation: "verified-absent" },
    ],
    principals: [
      { id: "svc:h2a-runtime", policyRef: "prin/runtime", effectiveDisposition: "authorized-runtime", observation: "ok" },
      { id: "exec:agy-lane-01", policyRef: "prin/exec", effectiveDisposition: "execution-account", observation: "ok" },
    ],
    writers: [
      { id: "w:legacy", surface: "legacy-conductor", policyRef: "wr/1", effectiveDisposition: "disabled", observation: "ok" },
      { id: "w:runtime", surface: "runtime-entry", policyRef: "wr/2", effectiveDisposition: "disabled", observation: "ok" },
      { id: "w:sched", surface: "scheduled-execution", policyRef: "wr/3", effectiveDisposition: "disabled", observation: "ok" },
      { id: "w:job", surface: "job-service", policyRef: "wr/4", effectiveDisposition: "disabled", observation: "ok" },
      { id: "w:stack", surface: "test-stack-writer", policyRef: "wr/5", effectiveDisposition: "disabled", observation: "ok" },
      { id: "w:ctr", surface: "container-service", policyRef: "wr/6", effectiveDisposition: "verified-absent", observation: "verified-absent" },
    ],
    workloads: [
      { id: "wl:sshd", managerId: "system", unitName: "sshd.service", cgroupPath: "/system.slice/sshd.service", classification: "baseline", sourcesConsistent: true },
      ...(checkpoint === "go"
        ? [{ id: "wl:parked", managerId: "system", unitName: "h2a-agy-1.scope", cgroupPath: "/h2a.slice/h2a-agy-1.scope", classification: "managed-p1" as const, sourcesConsistent: true, runId, incarnation, state: "parked" as const }]
        : []),
    ],
    activeExternalStacks: [],
    activeContainerJobs: [],
  };
}

describe("admission-exclusivity-schema", () => {
  it("validates closed policy, runtime clock, and boot/reservation/go proof schemas", () => {
    expect(validateExclusiveHostPolicy(makePolicy())).toBeDefined();
    expect(validateRuntimeClock({ bootId: "boot-0001", monotonicMs: 100_000 })).toBeDefined();
    expect(validateExclusiveHostProof(makeProof("boot"))).toBeDefined();
    expect(validateExclusiveHostProof(makeProof("reservation"))).toBeDefined();
    expect(validateExclusiveHostProof(makeProof("go"))).toBeDefined();
  });

  it("rejects malformed policy schemas, missing mandatory coverage, and absent baseline managers", () => {
    const p = makePolicy();
    expect(validateExclusiveHostPolicy({ ...p, extra: 1 })).toBeUndefined();
    expect(validateExclusiveHostPolicy({ ...p, policyDigest: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })).toBeUndefined();
    expect(validateExclusiveHostPolicy({ ...p, maxAgeMs: 0 })).toBeUndefined();
    expect(validateExclusiveHostPolicy({ ...p, maxCollectionMs: 60_001 })).toBeUndefined();
    expect(validateExclusiveHostPolicy({ ...p, managers: p.managers.filter((m) => m.kind !== "system-systemd") })).toBeUndefined();
    expect(validateExclusiveHostPolicy({
      ...p,
      managers: p.managers.map((m) => (m.id === "system" ? { ...m, lingering: true } : m)),
    })).toBeUndefined();
    expect(validateExclusiveHostPolicy({
      ...p,
      managers: p.managers.map((m) => (m.id === "system" ? { ...m, expectedDisposition: "verified-absent" } : m)),
    })).toBeUndefined();
    expect(validateExclusiveHostPolicy({ ...p, principals: p.principals.filter((r) => r.expectedDisposition !== "authorized-runtime") })).toBeUndefined();
    expect(validateExclusiveHostPolicy({ ...p, writers: p.writers.slice(1) })).toBeUndefined();
    expect(validateExclusiveHostPolicy({
      ...p,
      baselineWorkloads: [{ id: "wl:bad", managerId: "user:2002", unitName: "absent.service" }],
    })).toBeUndefined();
    expect(validateExclusiveHostPolicy({
      ...p,
      baselineWorkloads: [
        { id: "wl:1", managerId: "system", unitName: "sshd.service" },
        { id: "wl:2", managerId: "system", unitName: "sshd.service" },
      ],
    })).toBeUndefined();
  });

  it("rejects malformed clocks and checkpoint-mismatched run/incarnation proof fields", () => {
    expect(validateRuntimeClock({ bootId: "boot-0001", monotonicMs: -1 })).toBeUndefined();
    expect(validateRuntimeClock({ bootId: "boot-0001", monotonicMs: 1.5 })).toBeUndefined();
    expect(validateRuntimeClock({ bootId: "boot-0001", monotonicMs: 10, extra: true })).toBeUndefined();

    const bootWithRun = { ...makeProof("boot"), runId: "run:1", incarnation: "inc-1" };
    expect(validateExclusiveHostProof(bootWithRun)).toBeUndefined();

    const { runId: _r1, incarnation: _i1, ...resWithoutRun } = makeProof("reservation");
    expect(validateExclusiveHostProof(resWithoutRun)).toBeUndefined();

    const { runId: _r2, incarnation: _i2, ...goWithoutRun } = makeProof("go");
    expect(validateExclusiveHostProof(goWithoutRun)).toBeUndefined();
  });

  it("rejects workloads owned by verified-absent managers, duplicate incarnations, and contradictory observations", () => {
    const absentMgrWl = makeProof("reservation");
    expect(validateExclusiveHostProof({
      ...absentMgrWl,
      workloads: [
        ...absentMgrWl.workloads,
        { id: "wl:ghost", managerId: "user:2002", unitName: "ghost.scope", cgroupPath: "/user.slice/ghost.scope", classification: "foreign", sourcesConsistent: true },
      ],
    })).toBeUndefined();

    const dupIncarnation = makeProof("boot");
    expect(validateExclusiveHostProof({
      ...dupIncarnation,
      workloads: [
        ...dupIncarnation.workloads,
        { id: "wl:a", managerId: "system", unitName: "h2a-1.scope", cgroupPath: "/h2a.slice/1.scope", classification: "managed-p1", sourcesConsistent: true, runId: "run:1", incarnation: "inc-1", state: "running" },
        { id: "wl:b", managerId: "system", unitName: "h2a-2.scope", cgroupPath: "/h2a.slice/2.scope", classification: "managed-p1", sourcesConsistent: true, runId: "run:1", incarnation: "inc-1", state: "running" },
      ],
    })).toBeUndefined();

    const badCgroup = makeProof("reservation");
    expect(validateExclusiveHostProof({
      ...badCgroup,
      workloads: [{ ...badCgroup.workloads[0]!, cgroupPath: "/system.slice/../escape.service" }],
    })).toBeUndefined();

    const badObs = makeProof("reservation");
    expect(validateExclusiveHostProof({
      ...badObs,
      writers: badObs.writers.map((w) => (w.id === "w:ctr" ? { ...w, observation: "ok" } : w)),
    })).toBeUndefined();

    const oversized = makeProof("reservation");
    expect(validateExclusiveHostProof({
      ...oversized,
      activeExternalStacks: Array.from({ length: 65 }, (_, i) => `stack:${i}`),
    })).toBeUndefined();

    const symKey: Record<string | symbol, unknown> = { ...makeProof("boot") };
    symKey[Symbol("sneaky")] = 1;
    expect(validateExclusiveHostProof(symKey)).toBeUndefined();
  });
});
