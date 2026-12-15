import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_COLLECTION_DURATION_MS,
  DEFAULT_MAX_OBSERVATION_AGE_MS,
  EXCLUSIVE_HOST_POLICY_SCHEMA,
  EXCLUSIVE_HOST_PROOF_SCHEMA,
  verifyExclusiveHostProof,
  type ExclusiveHostPolicyV1,
  type ExclusiveHostProofV1,
  type ExclusivityCheckpointBinding,
  type RuntimeMonotonicClock,
} from "./admission-exclusivity.js";

const POLICY_DIGEST = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const VERIFIER_DIGEST = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makeIdleReservationFixtures(): {
  expectedPolicy: ExclusiveHostPolicyV1;
  expectedBinding: ExclusivityCheckpointBinding;
  clock: RuntimeMonotonicClock;
  evidence: ExclusiveHostProofV1;
} {
  const expectedPolicy: ExclusiveHostPolicyV1 = {
    schema: EXCLUSIVE_HOST_POLICY_SCHEMA,
    hostId: "host-canary-01",
    generation: "gen-2026-12-15-001",
    policyId: "exclusive-hydrogen-canary",
    policyDigest: POLICY_DIGEST,
    authorityId: "authority-h2a-runtime-01",
    verifierId: "verifier-host-exclusivity-v1",
    verifierDigest: VERIFIER_DIGEST,
    maxAgeMs: DEFAULT_MAX_OBSERVATION_AGE_MS,
    maxCollectionMs: DEFAULT_MAX_COLLECTION_DURATION_MS,
    managers: [
      { id: "system", kind: "system-systemd", lingering: false, policyRef: "mgr/system", expectedDisposition: "enforced" },
      { id: "user:2001", kind: "user-systemd", lingering: true, policyRef: "mgr/user-2001", expectedDisposition: "enforced" },
    ],
    principals: [
      { id: "svc:h2a-runtime", policyRef: "prin/runtime", expectedDisposition: "authorized-runtime" },
      { id: "exec:agy-lane-01", policyRef: "prin/exec", expectedDisposition: "execution-account" },
      { id: "user:operator-shell", policyRef: "prin/operator", expectedDisposition: "disabled" },
    ],
    writers: [
      { id: "writer:legacy-launcher", surface: "legacy-conductor", policyRef: "wr/legacy", expectedDisposition: "disabled" },
      { id: "writer:alt-engine", surface: "runtime-entry", policyRef: "wr/alt-engine", expectedDisposition: "disabled" },
      { id: "writer:nightly-timer", surface: "scheduled-execution", policyRef: "wr/timer", expectedDisposition: "disabled" },
      { id: "writer:job-runner", surface: "job-service", policyRef: "wr/job", expectedDisposition: "disabled" },
      { id: "writer:stack-ctl", surface: "test-stack-writer", policyRef: "wr/stack", expectedDisposition: "disabled" },
      { id: "writer:dockerd", surface: "container-service", policyRef: "wr/container", expectedDisposition: "verified-absent" },
    ],
    baselineWorkloads: [
      { id: "wl:sshd", managerId: "system", unitName: "sshd.service" },
    ],
  };

  const expectedBinding: ExclusivityCheckpointBinding = {
    checkpoint: "reservation",
    hostId: expectedPolicy.hostId,
    bootId: "boot-0001-aaaa",
    generation: expectedPolicy.generation,
    policyId: expectedPolicy.policyId,
    approvedPolicyDigest: expectedPolicy.policyDigest,
    authorityId: expectedPolicy.authorityId,
    verifierId: expectedPolicy.verifierId,
    verifierDigest: expectedPolicy.verifierDigest,
    enforcementEpoch: "epoch-0001",
    challenge: "chal-reservation-0001",
    reservationRevision: 7,
    durableReservations: [],
    runId: "run:11111111-1111-4111-8111-111111111111",
    incarnation: "inc-0001",
  };

  const clock: RuntimeMonotonicClock = {
    bootId: expectedBinding.bootId,
    monotonicMs: 100_000,
  };

  const evidence: ExclusiveHostProofV1 = {
    schema: EXCLUSIVE_HOST_PROOF_SCHEMA,
    hostId: expectedPolicy.hostId,
    bootId: expectedBinding.bootId,
    generation: expectedPolicy.generation,
    policyId: expectedPolicy.policyId,
    policyDigest: expectedPolicy.policyDigest,
    authorityId: expectedPolicy.authorityId,
    verifierId: expectedPolicy.verifierId,
    verifierDigest: expectedPolicy.verifierDigest,
    checkpoint: "reservation",
    challenge: expectedBinding.challenge,
    reservationRevision: expectedBinding.reservationRevision,
    runId: expectedBinding.runId!,
    incarnation: expectedBinding.incarnation!,
    startedAtMonoMs: 99_200,
    collectedAtMonoMs: 99_600,
    enforcement: {
      epoch: expectedBinding.enforcementEpoch,
      continuous: true,
      monitoringActive: true,
    },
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
      { id: "user:operator-shell", policyRef: "prin/operator", effectiveDisposition: "disabled", observation: "ok" },
    ],
    writers: [
      { id: "writer:legacy-launcher", surface: "legacy-conductor", policyRef: "wr/legacy", effectiveDisposition: "disabled", observation: "ok" },
      { id: "writer:alt-engine", surface: "runtime-entry", policyRef: "wr/alt-engine", effectiveDisposition: "disabled", observation: "ok" },
      { id: "writer:nightly-timer", surface: "scheduled-execution", policyRef: "wr/timer", effectiveDisposition: "disabled", observation: "ok" },
      { id: "writer:job-runner", surface: "job-service", policyRef: "wr/job", effectiveDisposition: "disabled", observation: "ok" },
      { id: "writer:stack-ctl", surface: "test-stack-writer", policyRef: "wr/stack", effectiveDisposition: "disabled", observation: "ok" },
      { id: "writer:dockerd", surface: "container-service", policyRef: "wr/container", effectiveDisposition: "verified-absent", observation: "verified-absent" },
    ],
    workloads: [],
    activeExternalStacks: [],
    activeContainerJobs: [],
  };

  return { expectedPolicy, expectedBinding, clock, evidence };
}

describe("admission-exclusivity", () => {
  it("rejects an apparently idle host with an unaccounted launch writer", () => {
    const fixture = makeIdleReservationFixtures();
    const verdict = verifyExclusiveHostProof({
      ...fixture,
      evidence: {
        ...fixture.evidence,
        workloads: [],
        writers: [
          ...fixture.evidence.writers,
          {
            id: "writer:unaccounted-direct-launcher",
            surface: "runtime-entry",
            policyRef: "wr/unaccounted",
            effectiveDisposition: "enabled",
            observation: "ok",
          },
        ],
      },
    });
    expect(verdict).toMatchObject({
      ok: false,
      reason: "admission-writer-enabled",
    });
  });
});
