import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_COLLECTION_DURATION_MS,
  DEFAULT_MAX_OBSERVATION_AGE_MS,
  EXCLUSIVE_HOST_POLICY_SCHEMA,
  EXCLUSIVE_HOST_PROOF_SCHEMA,
  computeExclusiveHostPolicyDigest,
  projectExclusivityFailure,
  verifyExclusiveHostProof,
  type AdmissionExclusivityRefusal,
  type ExclusiveHostPolicyV1,
  type ExclusiveHostProofV1,
  type ExclusivityCheckpointBinding,
  type RuntimeMonotonicClock,
} from "./admission-exclusivity.js";

const ALT_DIGEST = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const VERIFIER_DIGEST = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makeBasePolicy(): ExclusiveHostPolicyV1 {
  const body: Omit<ExclusiveHostPolicyV1, "policyDigest"> = {
    schema: EXCLUSIVE_HOST_POLICY_SCHEMA,
    hostId: "host-canary-01",
    generation: "gen-2026-12-15-001",
    policyId: "exclusive-hydrogen-canary",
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
  return { ...body, policyDigest: computeExclusiveHostPolicyDigest(body) };
}

function makeFixture(checkpoint: "boot" | "reservation" | "go" = "reservation"): {
  expectedPolicy: ExclusiveHostPolicyV1;
  expectedBinding: ExclusivityCheckpointBinding;
  clock: RuntimeMonotonicClock;
  evidence: ExclusiveHostProofV1;
} {
  const expectedPolicy = makeBasePolicy();
  const bootId = "boot-0001-aaaa";
  const runId = "run:11111111-1111-4111-8111-111111111111";
  const incarnation = "inc-0001";
  const parkedUnit = "h2a-agy-run-1111.scope";
  const parkedCgroup = "/h2a-agents.slice/h2a-agy-run-1111.scope";

  const expectedBinding: ExclusivityCheckpointBinding = {
    checkpoint,
    hostId: expectedPolicy.hostId,
    bootId,
    generation: expectedPolicy.generation,
    policyId: expectedPolicy.policyId,
    approvedPolicyDigest: expectedPolicy.policyDigest,
    authorityId: expectedPolicy.authorityId,
    verifierId: expectedPolicy.verifierId,
    verifierDigest: expectedPolicy.verifierDigest,
    enforcementEpoch: "epoch-0001",
    challenge: `chal-${checkpoint}-0001`,
    reservationRevision: checkpoint === "boot" ? 0 : checkpoint === "reservation" ? 7 : 8,
    durableReservations:
      checkpoint === "go"
        ? [{ runId, incarnation, managerId: "system", unitName: parkedUnit, cgroupPath: parkedCgroup, state: "parked" }]
        : [],
    ...(checkpoint === "boot" ? {} : { runId, incarnation }),
    ...(checkpoint === "go" ? { parkedWorkload: { managerId: "system", unitName: parkedUnit, cgroupPath: parkedCgroup }, remainingLeaseMs: 1_500 } : {}),
  };

  const clock: RuntimeMonotonicClock = { bootId, monotonicMs: 100_000 };

  const evidence: ExclusiveHostProofV1 = {
    schema: EXCLUSIVE_HOST_PROOF_SCHEMA,
    hostId: expectedPolicy.hostId,
    bootId,
    generation: expectedPolicy.generation,
    policyId: expectedPolicy.policyId,
    policyDigest: expectedPolicy.policyDigest,
    authorityId: expectedPolicy.authorityId,
    verifierId: expectedPolicy.verifierId,
    verifierDigest: expectedPolicy.verifierDigest,
    checkpoint,
    challenge: expectedBinding.challenge,
    reservationRevision: expectedBinding.reservationRevision,
    ...(checkpoint === "boot" ? {} : { runId, incarnation }),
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
    workloads: [
      { id: "wl:sshd", managerId: "system", unitName: "sshd.service", cgroupPath: "/system.slice/sshd.service", classification: "baseline", sourcesConsistent: true },
      ...(checkpoint === "go"
        ? [{ id: "wl:agy-parked", managerId: "system", unitName: parkedUnit, cgroupPath: parkedCgroup, classification: "managed-p1" as const, sourcesConsistent: true, runId, incarnation, state: "parked" as const }]
        : []),
    ],
    activeExternalStacks: [],
    activeContainerJobs: [],
  };

  return { expectedPolicy, expectedBinding, clock, evidence };
}

describe("admission-exclusivity", () => {
  it("rejects an apparently idle host with an unaccounted launch writer", () => {
    const fixture = makeFixture("reservation");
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
    expect(verdict).toMatchObject({ ok: false, reason: "admission-writer-enabled" });
  });

  it("accepts valid boot, reservation, and GO fixtures", () => {
    const boot = verifyExclusiveHostProof(makeFixture("boot"));
    expect(boot).toMatchObject({
      ok: true,
      checkpoint: "boot",
      managedWorkloads: 0,
      baselineWorkloads: 1,
      ageMs: 400,
      collectionDurationMs: 400,
    });

    const bootReconciledFixture = makeFixture("boot");
    const stoppingRes = { runId: "run:prior", incarnation: "inc-prior", managerId: "system", unitName: "h2a-agy-prior.scope", cgroupPath: "/h2a-agents.slice/h2a-agy-prior.scope", state: "stopping" as const };
    const bootReconciled = verifyExclusiveHostProof({
      ...bootReconciledFixture,
      expectedBinding: { ...bootReconciledFixture.expectedBinding, durableReservations: [stoppingRes] },
      evidence: {
        ...bootReconciledFixture.evidence,
        workloads: [
          ...bootReconciledFixture.evidence.workloads,
          { id: "wl:prior", managerId: "system", unitName: stoppingRes.unitName, cgroupPath: stoppingRes.cgroupPath, classification: "managed-p1", sourcesConsistent: true, runId: stoppingRes.runId, incarnation: stoppingRes.incarnation, state: "stopping" },
        ],
      },
    });
    expect(bootReconciled).toMatchObject({ ok: true, checkpoint: "boot", managedWorkloads: 1 });

    const reservation = verifyExclusiveHostProof(makeFixture("reservation"));
    expect(reservation).toMatchObject({
      ok: true,
      checkpoint: "reservation",
      managedWorkloads: 0,
      baselineWorkloads: 1,
    });

    const go = verifyExclusiveHostProof(makeFixture("go"));
    expect(go).toMatchObject({
      ok: true,
      checkpoint: "go",
      managedWorkloads: 1,
      baselineWorkloads: 1,
    });
  });

  it("rejects missing user managers and unaccounted or drifting lingering managers", () => {
    const missingUser = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...missingUser,
        evidence: { ...missingUser.evidence, managers: missingUser.evidence.managers.filter((m) => m.id !== "user:2001") },
      }),
    ).toMatchObject({ ok: false, reason: "admission-inventory-incomplete" });

    const extraLingering = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...extraLingering,
        evidence: {
          ...extraLingering.evidence,
          managers: [
            ...extraLingering.evidence.managers,
            { id: "user:2002", kind: "user-systemd", lingering: true, policyRef: "mgr/user-2002", effectiveDisposition: "enforced", observation: "ok" },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-inventory-incomplete" });

    const unaccountedLingeringFlag = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...unaccountedLingeringFlag,
        evidence: {
          ...unaccountedLingeringFlag.evidence,
          inventory: { ...unaccountedLingeringFlag.evidence.inventory, unaccountedUserManagers: ["user:2002"] },
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-inventory-incomplete" });

    const lingeringDrift = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...lingeringDrift,
        evidence: {
          ...lingeringDrift.evidence,
          managers: lingeringDrift.evidence.managers.map((m) => (m.id === "user:2001" ? { ...m, lingering: false } : m)),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-policy-drift" });

    const inaccessibleManager = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...inaccessibleManager,
        evidence: {
          ...inaccessibleManager.evidence,
          managers: inaccessibleManager.evidence.managers.map((m) =>
            m.id === "user:2001" ? { ...m, effectiveDisposition: "inaccessible", observation: "inaccessible" } : m,
          ),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-inventory-incomplete" });
  });

  it("rejects duplicate observations across managers, principals, writers, workloads, and lists", () => {
    const dupMgr = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...dupMgr,
        evidence: { ...dupMgr.evidence, managers: [...dupMgr.evidence.managers, dupMgr.evidence.managers[0]!] },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });

    const dupPrin = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...dupPrin,
        evidence: { ...dupPrin.evidence, principals: [...dupPrin.evidence.principals, dupPrin.evidence.principals[0]!] },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });

    const dupWriter = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...dupWriter,
        evidence: { ...dupWriter.evidence, writers: [...dupWriter.evidence.writers, dupWriter.evidence.writers[0]!] },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });

    const dupWl = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...dupWl,
        evidence: { ...dupWl.evidence, workloads: [...dupWl.evidence.workloads, dupWl.evidence.workloads[0]!] },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });

    const dupPolicy = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...dupPolicy,
        expectedPolicy: { ...dupPolicy.expectedPolicy, writers: [...dupPolicy.expectedPolicy.writers, dupPolicy.expectedPolicy.writers[0]!] },
      }),
    ).toMatchObject({ ok: false, reason: "admission-policy-invalid" });
  });

  it("rejects unknown, capable, escalated, or missing principals", () => {
    const unknownCapable = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...unknownCapable,
        evidence: {
          ...unknownCapable.evidence,
          principals: [...unknownCapable.evidence.principals, { id: "user:rogue", policyRef: "prin/rogue", effectiveDisposition: "capable", observation: "ok" }],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-writer-enabled" });

    const unknownDisabled = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...unknownDisabled,
        evidence: {
          ...unknownDisabled.evidence,
          principals: [...unknownDisabled.evidence.principals, { id: "user:extra", policyRef: "prin/extra", effectiveDisposition: "disabled", observation: "ok" }],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-inventory-incomplete" });

    const escalated = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...escalated,
        evidence: {
          ...escalated.evidence,
          principals: escalated.evidence.principals.map((p) =>
            p.id === "user:operator-shell" ? { ...p, effectiveDisposition: "execution-account" } : p,
          ),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-writer-enabled" });

    const missingPrin = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...missingPrin,
        evidence: { ...missingPrin.evidence, principals: missingPrin.evidence.principals.slice(0, 2) },
      }),
    ).toMatchObject({ ok: false, reason: "admission-inventory-incomplete" });
  });

  it("rejects active, activatable, drifting, contradictory, or missing writers", () => {
    const activeWriter = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...activeWriter,
        evidence: {
          ...activeWriter.evidence,
          writers: activeWriter.evidence.writers.map((w) =>
            w.id === "writer:legacy-launcher" ? { ...w, effectiveDisposition: "enabled" } : w,
          ),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-writer-enabled" });

    const activatableWriter = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...activatableWriter,
        evidence: {
          ...activatableWriter.evidence,
          writers: activatableWriter.evidence.writers.map((w) =>
            w.id === "writer:nightly-timer" ? { ...w, effectiveDisposition: "activatable" } : w,
          ),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-writer-enabled" });

    const unaccountedDisabledWriter = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...unaccountedDisabledWriter,
        evidence: {
          ...unaccountedDisabledWriter.evidence,
          writers: [
            ...unaccountedDisabledWriter.evidence.writers,
            { id: "writer:extra-disabled", surface: "job-service", policyRef: "wr/extra", effectiveDisposition: "disabled", observation: "ok" },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-inventory-incomplete" });

    const absentDrift = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...absentDrift,
        evidence: {
          ...absentDrift.evidence,
          writers: absentDrift.evidence.writers.map((w) =>
            w.id === "writer:dockerd" ? { ...w, effectiveDisposition: "disabled", observation: "ok" } : w,
          ),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-policy-drift" });

    const contradictoryAbsent = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...contradictoryAbsent,
        evidence: {
          ...contradictoryAbsent.evidence,
          writers: contradictoryAbsent.evidence.writers.map((w) =>
            w.id === "writer:dockerd" ? { ...w, effectiveDisposition: "verified-absent", observation: "ok" } : w,
          ),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });

    const missingWriter = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...missingWriter,
        evidence: { ...missingWriter.evidence, writers: missingWriter.evidence.writers.slice(1) },
      }),
    ).toMatchObject({ ok: false, reason: "admission-inventory-incomplete" });
  });

  it("rejects incomplete inventories, active stacks, container jobs, and lost enforcement", () => {
    for (const flag of ["cgroupHierarchyComplete", "userManagersComplete", "sourcesReconciled"] as const) {
      const f = makeFixture("reservation");
      expect(
        verifyExclusiveHostProof({ ...f, evidence: { ...f.evidence, inventory: { ...f.evidence.inventory, [flag]: false } } }),
      ).toMatchObject({ ok: false, reason: "admission-inventory-incomplete" });
    }

    const activeStack = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...activeStack, evidence: { ...activeStack.evidence, activeExternalStacks: ["stack:e2e-compose-1"] } }),
    ).toMatchObject({ ok: false, reason: "admission-stack-active" });

    const activeJob = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...activeJob, evidence: { ...activeJob.evidence, activeContainerJobs: ["podman:job-42"] } }),
    ).toMatchObject({ ok: false, reason: "admission-job-active" });

    const lostContinuous = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...lostContinuous, evidence: { ...lostContinuous.evidence, enforcement: { ...lostContinuous.evidence.enforcement, continuous: false } } }),
    ).toMatchObject({ ok: false, reason: "admission-exclusivity-lost" });

    const lostMonitoring = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...lostMonitoring, evidence: { ...lostMonitoring.evidence, enforcement: { ...lostMonitoring.evidence.enforcement, monitoringActive: false } } }),
    ).toMatchObject({ ok: false, reason: "admission-exclusivity-lost" });

    const epochDrift = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...epochDrift, evidence: { ...epochDrift.evidence, enforcement: { ...epochDrift.evidence.enforcement, epoch: "epoch-other" } } }),
    ).toMatchObject({ ok: false, reason: "admission-exclusivity-lost" });

    const degradedMgr = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...degradedMgr,
        evidence: {
          ...degradedMgr.evidence,
          managers: degradedMgr.evidence.managers.map((m) => (m.id === "system" ? { ...m, effectiveDisposition: "degraded" } : m)),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-exclusivity-lost" });
  });

  it("rejects stale observations, monotonic inversions, shorter remaining lease, and replayed checkpoints", () => {
    const boundary = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...boundary, clock: { ...boundary.clock, monotonicMs: 101_600 } }),
    ).toMatchObject({ ok: true, ageMs: 2_000 });

    const tooOld = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...tooOld, clock: { ...tooOld.clock, monotonicMs: 101_601 } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-stale" });

    const slowCollection = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...slowCollection, evidence: { ...slowCollection.evidence, startedAtMonoMs: 97_599, collectedAtMonoMs: 99_600 } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-stale" });

    const inverted = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...inverted, evidence: { ...inverted.evidence, startedAtMonoMs: 99_700, collectedAtMonoMs: 99_600 } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-stale" });

    const future = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...future, evidence: { ...future.evidence, collectedAtMonoMs: 100_001 } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-stale" });

    const shorterLease = makeFixture("go");
    expect(
      verifyExclusiveHostProof({ ...shorterLease, expectedBinding: { ...shorterLease.expectedBinding, remainingLeaseMs: 399 } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-stale" });

    const expiredLease = makeFixture("go");
    expect(
      verifyExclusiveHostProof({ ...expiredLease, expectedBinding: { ...expiredLease.expectedBinding, remainingLeaseMs: 0 } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-stale" });

    const staleSurface = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...staleSurface,
        evidence: {
          ...staleSurface.evidence,
          writers: staleSurface.evidence.writers.map((w) => (w.id === "writer:legacy-launcher" ? { ...w, observation: "stale" } : w)),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-stale" });

    const replayedBootAtReservation = makeFixture("reservation");
    const { runId: _rBoot, incarnation: _iBoot, ...bootShapedEvidence } = replayedBootAtReservation.evidence;
    expect(
      verifyExclusiveHostProof({ ...replayedBootAtReservation, evidence: { ...bootShapedEvidence, checkpoint: "boot" } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-stale" });
  });

  it("rejects mismatched boot, generation, policy approval, challenge, revision, and authority bindings", () => {
    const bootMismatch = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...bootMismatch, evidence: { ...bootMismatch.evidence, bootId: "boot-0002-other" } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-stale" });

    const clockBootMismatch = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...clockBootMismatch, clock: { ...clockBootMismatch.clock, bootId: "boot-0002-other" } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-stale" });

    const genMismatch = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...genMismatch, evidence: { ...genMismatch.evidence, generation: "gen-old" } }),
    ).toMatchObject({ ok: false, reason: "admission-policy-drift" });

    const policyDigestDrift = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...policyDigestDrift, evidence: { ...policyDigestDrift.evidence, policyDigest: ALT_DIGEST } }),
    ).toMatchObject({ ok: false, reason: "admission-policy-drift" });

    const unapprovedPolicy = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...unapprovedPolicy, expectedBinding: { ...unapprovedPolicy.expectedBinding, approvedPolicyDigest: ALT_DIGEST } }),
    ).toMatchObject({ ok: false, reason: "admission-policy-invalid" });

    const challengeMismatch = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...challengeMismatch, evidence: { ...challengeMismatch.evidence, challenge: "chal-replayed" } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-binding" });

    const revisionMismatch = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...revisionMismatch, evidence: { ...revisionMismatch.evidence, reservationRevision: 6 } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-binding" });

    const verifierMismatch = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...verifierMismatch, evidence: { ...verifierMismatch.evidence, verifierDigest: ALT_DIGEST } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-binding" });
  });

  it("rejects foreign workloads, unreconciled workloads, and incorrect parked incarnations", () => {
    const foreign = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...foreign,
        evidence: {
          ...foreign.evidence,
          workloads: [
            ...foreign.evidence.workloads,
            { id: "wl:foreign-agent", managerId: "user:2001", unitName: "rogue.scope", cgroupPath: "/user.slice/rogue.scope", classification: "foreign", sourcesConsistent: true },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-workload-unknown" });

    const unapprovedBaseline = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...unapprovedBaseline,
        evidence: {
          ...unapprovedBaseline.evidence,
          workloads: [
            ...unapprovedBaseline.evidence.workloads,
            { id: "wl:sneaky", managerId: "system", unitName: "sneaky.service", cgroupPath: "/system.slice/sneaky.service", classification: "baseline", sourcesConsistent: true },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-workload-unknown" });

    const inconsistentSources = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...inconsistentSources,
        evidence: {
          ...inconsistentSources.evidence,
          workloads: inconsistentSources.evidence.workloads.map((w) => ({ ...w, sourcesConsistent: false })),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-workload-unknown" });

    const managedAtReservation = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...managedAtReservation,
        evidence: {
          ...managedAtReservation.evidence,
          workloads: [
            ...managedAtReservation.evidence.workloads,
            { id: "wl:other-p1", managerId: "system", unitName: "h2a-agy-other.scope", cgroupPath: "/h2a-agents.slice/h2a-agy-other.scope", classification: "managed-p1", sourcesConsistent: true, runId: "run:other", incarnation: "inc-other", state: "running" },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-workload-unknown" });

    const wrongParkedIncarnation = makeFixture("go");
    expect(
      verifyExclusiveHostProof({
        ...wrongParkedIncarnation,
        evidence: {
          ...wrongParkedIncarnation.evidence,
          workloads: wrongParkedIncarnation.evidence.workloads.map((w) =>
            w.classification === "managed-p1" ? { ...w, incarnation: "inc-wrong" } : w,
          ),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-binding" });

    const wrongParkedState = makeFixture("go");
    expect(
      verifyExclusiveHostProof({
        ...wrongParkedState,
        evidence: {
          ...wrongParkedState.evidence,
          workloads: wrongParkedState.evidence.workloads.map((w) =>
            w.classification === "managed-p1" ? { ...w, state: "running" } : w,
          ),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-binding" });

    const missingParked = makeFixture("go");
    expect(
      verifyExclusiveHostProof({
        ...missingParked,
        evidence: { ...missingParked.evidence, workloads: missingParked.evidence.workloads.filter((w) => w.classification !== "managed-p1") },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-binding" });

    const extraManagedAtGo = makeFixture("go");
    expect(
      verifyExclusiveHostProof({
        ...extraManagedAtGo,
        evidence: {
          ...extraManagedAtGo.evidence,
          workloads: [
            ...extraManagedAtGo.evidence.workloads,
            { id: "wl:extra-p1", managerId: "system", unitName: "h2a-agy-extra.scope", cgroupPath: "/h2a-agents.slice/h2a-agy-extra.scope", classification: "managed-p1", sourcesConsistent: true, runId: "run:extra", incarnation: "inc-extra", state: "parked" },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-workload-unknown" });
  });

  it("enforces closed schemas, bounds, missing evidence, and explicit retrySafe failure projection", () => {
    const missing = makeFixture("reservation");
    expect(verifyExclusiveHostProof({ ...missing, evidence: undefined })).toMatchObject({ ok: false, reason: "admission-proof-missing" });
    expect(verifyExclusiveHostProof({ ...missing, evidence: null })).toMatchObject({ ok: false, reason: "admission-proof-missing" });

    const unknownField = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...unknownField, evidence: { ...unknownField.evidence, extraField: true } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });

    const missingSurfacePolicy = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...missingSurfacePolicy,
        expectedPolicy: { ...missingSurfacePolicy.expectedPolicy, writers: missingSurfacePolicy.expectedPolicy.writers.slice(1) },
      }),
    ).toMatchObject({ ok: false, reason: "admission-policy-invalid" });

    const oversized = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...oversized,
        evidence: {
          ...oversized.evidence,
          activeExternalStacks: Array.from({ length: 65 }, (_, i) => `stack:${i}`),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });

    const badManagerRef = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...badManagerRef,
        evidence: {
          ...badManagerRef.evidence,
          workloads: [{ ...badManagerRef.evidence.workloads[0]!, managerId: "user:missing" }],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });

    const refusal = verifyExclusiveHostProof({ ...missing, evidence: null }) as AdmissionExclusivityRefusal;
    expect(projectExclusivityFailure(refusal, { retrySafe: false, launchId: "launch-1" })).toEqual({
      kind: "h2a.run.failure",
      version: 1,
      state: "not-started",
      phase: "admission",
      code: "admission-proof-missing",
      error: refusal.message,
      launchId: "launch-1",
      creationAttempted: false,
      retrySafe: false,
    });
  });

  it("rejects tampered policy digest, missing checkpoint bindings, absent-manager workloads, and incomplete boot reconciliation", () => {
    // Finding 1 (L61, 91): removing a user manager from both policy and evidence while keeping approved digest.
    const removedMgr = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...removedMgr,
        expectedPolicy: {
          ...removedMgr.expectedPolicy,
          managers: removedMgr.expectedPolicy.managers.filter((m) => m.id !== "user:2001"),
        },
        evidence: {
          ...removedMgr.evidence,
          managers: removedMgr.evidence.managers.filter((m) => m.id !== "user:2001"),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-policy-invalid" });

    // Also reject self-recomputed policyDigest when approvedPolicyDigest remains pinned to operator policy.
    const selfSignedTamperBody: Omit<ExclusiveHostPolicyV1, "policyDigest"> = {
      ...removedMgr.expectedPolicy,
      managers: removedMgr.expectedPolicy.managers.filter((m) => m.id !== "user:2001"),
    };
    const tamperedDigest = computeExclusiveHostPolicyDigest(selfSignedTamperBody);
    expect(
      verifyExclusiveHostProof({
        ...removedMgr,
        expectedPolicy: { ...selfSignedTamperBody, policyDigest: tamperedDigest },
        evidence: {
          ...removedMgr.evidence,
          policyDigest: tamperedDigest,
          managers: removedMgr.evidence.managers.filter((m) => m.id !== "user:2001"),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-policy-invalid" });

    // Finding 2 (L73-74, 97-101): reservation omitting runId & incarnation in both inputs; GO omitting remainingLeaseMs.
    const resNoRun = makeFixture("reservation");
    const { runId: _bRun, incarnation: _bInc, ...bindingWithoutRun } = resNoRun.expectedBinding;
    const { runId: _eRun, incarnation: _eInc, ...evidenceWithoutRun } = resNoRun.evidence;
    expect(
      verifyExclusiveHostProof({
        ...resNoRun,
        expectedBinding: bindingWithoutRun,
        evidence: evidenceWithoutRun,
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-binding" });

    const goNoLease = makeFixture("go");
    const { remainingLeaseMs: _lease, ...goBindingWithoutLease } = goNoLease.expectedBinding;
    expect(
      verifyExclusiveHostProof({
        ...goNoLease,
        expectedBinding: goBindingWithoutLease,
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-binding" });

    // Finding 3 (L85, 131-137): GO parked workload reassigned to another registered manager; workload under verified-absent manager.
    const goReassignedMgr = makeFixture("go");
    expect(
      verifyExclusiveHostProof({
        ...goReassignedMgr,
        evidence: {
          ...goReassignedMgr.evidence,
          workloads: goReassignedMgr.evidence.workloads.map((w) =>
            w.classification === "managed-p1" ? { ...w, managerId: "user:2001" } : w,
          ),
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-binding" });

    const absentMgrWl = makeFixture("reservation");
    const absentMgrPolicyBody: Omit<ExclusiveHostPolicyV1, "policyDigest"> = {
      ...absentMgrWl.expectedPolicy,
      managers: [
        ...absentMgrWl.expectedPolicy.managers,
        { id: "user:2002", kind: "user-systemd", lingering: false, policyRef: "mgr/user-2002", expectedDisposition: "verified-absent" },
      ],
    };
    const absentMgrDigest = computeExclusiveHostPolicyDigest(absentMgrPolicyBody);
    expect(
      verifyExclusiveHostProof({
        ...absentMgrWl,
        expectedPolicy: { ...absentMgrPolicyBody, policyDigest: absentMgrDigest },
        expectedBinding: { ...absentMgrWl.expectedBinding, approvedPolicyDigest: absentMgrDigest },
        evidence: {
          ...absentMgrWl.evidence,
          policyDigest: absentMgrDigest,
          managers: [
            ...absentMgrWl.evidence.managers,
            { id: "user:2002", kind: "user-systemd", lingering: false, policyRef: "mgr/user-2002", effectiveDisposition: "verified-absent", observation: "verified-absent" },
          ],
          workloads: [
            ...absentMgrWl.evidence.workloads,
            { id: "wl:absent-owner", managerId: "user:2002", unitName: "ghost.service", cgroupPath: "/user.slice/ghost.service", classification: "baseline", sourcesConsistent: true },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });

    // Finding 4 (L137): boot reconciliation — running reservation without workload, unknown workload state, duplicate incarnation IDs.
    const runningRes = {
      runId: "run:boot-1",
      incarnation: "inc-boot-1",
      managerId: "system",
      unitName: "h2a-agy-boot-1.scope",
      cgroupPath: "/h2a-agents.slice/h2a-agy-boot-1.scope",
      state: "running" as const,
    };

    const missingObserved = makeFixture("boot");
    expect(
      verifyExclusiveHostProof({
        ...missingObserved,
        expectedBinding: { ...missingObserved.expectedBinding, durableReservations: [runningRes] },
      }),
    ).toMatchObject({ ok: false, reason: "admission-workload-unknown" });

    const unknownState = makeFixture("boot");
    expect(
      verifyExclusiveHostProof({
        ...unknownState,
        expectedBinding: { ...unknownState.expectedBinding, durableReservations: [runningRes] },
        evidence: {
          ...unknownState.evidence,
          workloads: [
            ...unknownState.evidence.workloads,
            { id: "wl:boot-unk", managerId: "system", unitName: runningRes.unitName, cgroupPath: runningRes.cgroupPath, classification: "managed-p1", sourcesConsistent: true, runId: runningRes.runId, incarnation: runningRes.incarnation, state: "unknown" },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-workload-unknown" });

    const mismatchedState = makeFixture("boot");
    expect(
      verifyExclusiveHostProof({
        ...mismatchedState,
        expectedBinding: { ...mismatchedState.expectedBinding, durableReservations: [runningRes] },
        evidence: {
          ...mismatchedState.evidence,
          workloads: [
            ...mismatchedState.evidence.workloads,
            { id: "wl:boot-mismatch", managerId: "system", unitName: runningRes.unitName, cgroupPath: runningRes.cgroupPath, classification: "managed-p1", sourcesConsistent: true, runId: runningRes.runId, incarnation: runningRes.incarnation, state: "stopping" },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-workload-unknown" });

    const uncertainRes = makeFixture("boot");
    expect(
      verifyExclusiveHostProof({
        ...uncertainRes,
        expectedBinding: { ...uncertainRes.expectedBinding, durableReservations: [{ ...runningRes, state: "uncertain" as const }] },
        evidence: {
          ...uncertainRes.evidence,
          workloads: [
            ...uncertainRes.evidence.workloads,
            { id: "wl:boot-unc", managerId: "system", unitName: runningRes.unitName, cgroupPath: runningRes.cgroupPath, classification: "managed-p1", sourcesConsistent: true, runId: runningRes.runId, incarnation: runningRes.incarnation, state: "running" },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-workload-unknown" });

    const duplicateIncarnation = makeFixture("boot");
    expect(
      verifyExclusiveHostProof({
        ...duplicateIncarnation,
        expectedBinding: { ...duplicateIncarnation.expectedBinding, durableReservations: [runningRes] },
        evidence: {
          ...duplicateIncarnation.evidence,
          workloads: [
            ...duplicateIncarnation.evidence.workloads,
            { id: "wl:boot-dup-a", managerId: "system", unitName: runningRes.unitName, cgroupPath: runningRes.cgroupPath, classification: "managed-p1", sourcesConsistent: true, runId: runningRes.runId, incarnation: runningRes.incarnation, state: "running" },
            { id: "wl:boot-dup-b", managerId: "system", unitName: "h2a-agy-boot-1b.scope", cgroupPath: "/h2a-agents.slice/h2a-agy-boot-1b.scope", classification: "managed-p1", sourcesConsistent: true, runId: runningRes.runId, incarnation: runningRes.incarnation, state: "running" },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });

    // Round 3 MINOR (#979): reverse boot reconciliation — 1 observed running incarnation, 0 durable reservations.
    const reverseBoot = makeFixture("boot");
    expect(
      verifyExclusiveHostProof({
        ...reverseBoot,
        expectedBinding: { ...reverseBoot.expectedBinding, durableReservations: [] },
        evidence: {
          ...reverseBoot.evidence,
          workloads: [
            ...reverseBoot.evidence.workloads,
            {
              id: "wl:boot-orphan-run",
              managerId: "system",
              unitName: runningRes.unitName,
              cgroupPath: runningRes.cgroupPath,
              classification: "managed-p1",
              sourcesConsistent: true,
              runId: runningRes.runId,
              incarnation: runningRes.incarnation,
              state: "running",
            },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-workload-unknown" });

    // Round 3 MINOR (#979): equal cardinality (1 vs 1) with different incarnation identities.
    for (const alt of [
      { runId: runningRes.runId, incarnation: "inc-boot-other" },
      { runId: "run:boot-other", incarnation: runningRes.incarnation },
      { runId: "run:boot-other", incarnation: "inc-boot-other" },
    ]) {
      const equalCard = makeFixture("boot");
      expect(
        verifyExclusiveHostProof({
          ...equalCard,
          expectedBinding: { ...equalCard.expectedBinding, durableReservations: [runningRes] },
          evidence: {
            ...equalCard.evidence,
            workloads: [
              ...equalCard.evidence.workloads,
              {
                id: "wl:boot-alt-inc",
                managerId: "system",
                unitName: runningRes.unitName,
                cgroupPath: runningRes.cgroupPath,
                classification: "managed-p1",
                sourcesConsistent: true,
                runId: alt.runId,
                incarnation: alt.incarnation,
                state: "running",
              },
            ],
          },
        }),
      ).toMatchObject({ ok: false, reason: "admission-workload-unknown" });
    }
  });

  it("refuses throwing getters, sparse lists, extra array properties, and unnormalised cgroup aliases end-to-end", () => {
    let getterCalls = 0;
    const withGetter = <T extends object>(obj: T, prop: string): T => {
      const copy = { ...obj };
      Object.defineProperty(copy, prop, {
        enumerable: true,
        get() {
          getterCalls += 1;
          throw new Error(`consumer getter ${prop} must not run`);
        },
      });
      return copy;
    };

    const gPol = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...gPol, expectedPolicy: withGetter(gPol.expectedPolicy, "hostId") }),
    ).toMatchObject({ ok: false, reason: "admission-policy-invalid" });

    const gBind = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...gBind, expectedBinding: withGetter(gBind.expectedBinding, "challenge") }),
    ).toMatchObject({ ok: false, reason: "admission-proof-binding" });

    const gClk = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...gClk, clock: withGetter(gClk.clock, "bootId") }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });

    const gProof = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...gProof, evidence: withGetter(gProof.evidence, "challenge") }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });
    expect(getterCalls).toBe(0);

    // Sparse string list and workload array carrying an unexpected own property.
    const sparseStacks: string[] = [];
    sparseStacks[1] = "stack:ghost";
    const sFix = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({ ...sFix, evidence: { ...sFix.evidence, activeExternalStacks: sparseStacks } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });

    const eFix = makeFixture("reservation");
    const extraWorkloads = Object.assign([...eFix.evidence.workloads], { unexpected: 1 });
    expect(
      verifyExclusiveHostProof({ ...eFix, evidence: { ...eFix.evidence, workloads: extraWorkloads } }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });

    // Equivalent unnormalised cgroup paths across distinct workloads and durable reservations.
    const wlFix = makeFixture("reservation");
    expect(
      verifyExclusiveHostProof({
        ...wlFix,
        evidence: {
          ...wlFix.evidence,
          workloads: [
            ...wlFix.evidence.workloads,
            { id: "wl:a", managerId: "system", unitName: "a.scope", cgroupPath: "/a.scope", classification: "foreign", sourcesConsistent: true },
            { id: "wl:b", managerId: "system", unitName: "b.scope", cgroupPath: "/./a.scope", classification: "foreign", sourcesConsistent: true },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-invalid" });

    const resFix = makeFixture("boot");
    expect(
      verifyExclusiveHostProof({
        ...resFix,
        expectedBinding: {
          ...resFix.expectedBinding,
          durableReservations: [
            { runId: "r1", incarnation: "i1", managerId: "system", unitName: "a.scope", cgroupPath: "/a.scope", state: "running" },
            { runId: "r2", incarnation: "i2", managerId: "system", unitName: "b.scope", cgroupPath: "/./a.scope", state: "running" },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: "admission-proof-binding" });
  });
});
