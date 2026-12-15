import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_COLLECTION_DURATION_MS,
  DEFAULT_MAX_OBSERVATION_AGE_MS,
  EXCLUSIVE_HOST_POLICY_SCHEMA,
  EXCLUSIVE_HOST_PROOF_SCHEMA,
  validateExclusiveHostPolicy,
  validateExclusiveHostProof,
  validateExclusivityBinding,
  validateRuntimeClock,
  type ExclusiveHostPolicyV1,
  type ExclusiveHostProofV1,
  type ExclusivityCheckpointBinding,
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
    maxAgeMs: DEFAULT_MAX_OBSERVATION_AGE_MS,
    maxCollectionMs: DEFAULT_MAX_COLLECTION_DURATION_MS,
    managers: [
      { id: "system", kind: "system-systemd", lingering: false, policyRef: "mgr/system", expectedDisposition: "enforced" },
      { id: "user:2001", kind: "user-systemd", lingering: true, policyRef: "mgr/user-2001", expectedDisposition: "enforced" },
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

function makeBinding(checkpoint: "boot" | "reservation" | "go"): ExclusivityCheckpointBinding {
  const runId = "run:11111111-1111-4111-8111-111111111111";
  const incarnation = "inc-0001";
  const unitName = "h2a-agy-run-1111.scope";
  const cgroupPath = "/h2a-agents.slice/h2a-agy-run-1111.scope";
  return {
    checkpoint,
    hostId: "host-canary-01",
    bootId: "boot-0001",
    generation: "gen-001",
    policyId: "exclusive-hydrogen-canary",
    approvedPolicyDigest: DIGEST_A,
    authorityId: "authority-h2a-runtime-01",
    verifierId: "verifier-host-exclusivity-v1",
    verifierDigest: DIGEST_B,
    enforcementEpoch: "epoch-0001",
    challenge: `chal-${checkpoint}`,
    reservationRevision: checkpoint === "boot" ? 0 : 7,
    durableReservations:
      checkpoint === "go"
        ? [{ runId, incarnation, managerId: "system", unitName, cgroupPath, state: "parked" }]
        : [],
    ...(checkpoint === "boot" ? {} : { runId, incarnation }),
    ...(checkpoint === "go"
      ? { parkedWorkload: { managerId: "system", unitName, cgroupPath }, remainingLeaseMs: 1_500 }
      : {}),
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
    ],
    activeExternalStacks: [],
    activeContainerJobs: [],
  };
}

describe("admission-exclusivity-schema", () => {
  it("validates closed policy, checkpoint bindings, clock, and proof schemas", () => {
    expect(validateExclusiveHostPolicy(makePolicy())).toBeDefined();
    expect(validateExclusivityBinding(makeBinding("boot"))).toBeDefined();
    expect(validateExclusivityBinding(makeBinding("reservation"))).toBeDefined();
    expect(validateExclusivityBinding(makeBinding("go"))).toBeDefined();
    expect(validateRuntimeClock({ bootId: "boot-0001", monotonicMs: 100_000 })).toBeDefined();
    expect(validateExclusiveHostProof(makeProof("boot"))).toBeDefined();
    expect(validateExclusiveHostProof(makeProof("reservation"))).toBeDefined();
    expect(validateExclusiveHostProof(makeProof("go"))).toBeDefined();
  });
});
