import { describe, expect, it } from "vitest";
import {
  EXCLUSIVE_HOST_POLICY_SCHEMA,
  type ExclusiveHostPolicyV1,
} from "./admission-exclusivity-schema.js";
import {
  computeExclusiveHostPolicyDigest,
  validateExclusivityBinding,
  type ExclusivityCheckpointBinding,
} from "./admission-exclusivity-binding.js";

const VERIFIER_DIGEST = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makePolicyBody(): Omit<ExclusiveHostPolicyV1, "policyDigest"> {
  return {
    schema: EXCLUSIVE_HOST_POLICY_SCHEMA,
    hostId: "host-canary-01",
    generation: "gen-001",
    policyId: "exclusive-hydrogen-canary",
    authorityId: "authority-h2a-runtime-01",
    verifierId: "verifier-host-exclusivity-v1",
    verifierDigest: VERIFIER_DIGEST,
    maxAgeMs: 2_000,
    maxCollectionMs: 2_000,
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

function makeBinding(checkpoint: "boot" | "reservation" | "go", digest: string): ExclusivityCheckpointBinding {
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
    approvedPolicyDigest: digest,
    authorityId: "authority-h2a-runtime-01",
    verifierId: "verifier-host-exclusivity-v1",
    verifierDigest: VERIFIER_DIGEST,
    enforcementEpoch: "epoch-0001",
    challenge: `chal-${checkpoint}`,
    reservationRevision: checkpoint === "boot" ? 0 : 7,
    durableReservations: checkpoint === "go"
      ? [{ runId, incarnation, managerId: "system", unitName, cgroupPath, state: "parked" }]
      : [],
    ...(checkpoint === "boot" ? {} : { runId, incarnation }),
    ...(checkpoint === "go"
      ? { parkedWorkload: { managerId: "system", unitName, cgroupPath }, remainingLeaseMs: 1_500 }
      : {}),
  };
}

describe("admission-exclusivity-binding", () => {
  it("computes deterministic canonical policy digests sensitive to policy content changes", () => {
    const body = makePolicyBody();
    const d1 = computeExclusiveHostPolicyDigest(body);
    expect(d1).toMatch(/^sha256:[0-9a-f]{64}$/);

    const reordered = { ...body, managers: [...body.managers].reverse(), writers: [...body.writers].reverse() };
    expect(computeExclusiveHostPolicyDigest(reordered)).toBe(d1);

    const withoutUserMgr = { ...body, managers: body.managers.filter((m) => m.id !== "user:2001") };
    expect(computeExclusiveHostPolicyDigest(withoutUserMgr)).not.toBe(d1);

    const changedWindow = { ...body, maxAgeMs: 1_999 };
    expect(computeExclusiveHostPolicyDigest(changedWindow)).not.toBe(d1);
  });

  it("validates checkpoint bindings and enforces checkpoint-specific mandatory fields", () => {
    const digest = computeExclusiveHostPolicyDigest(makePolicyBody());
    expect(validateExclusivityBinding(makeBinding("boot", digest))).toBeDefined();
    expect(validateExclusivityBinding(makeBinding("reservation", digest))).toBeDefined();
    expect(validateExclusivityBinding(makeBinding("go", digest))).toBeDefined();

    // Reservation must require runId and incarnation.
    const { runId: _r, incarnation: _i, ...resNoRun } = makeBinding("reservation", digest);
    expect(validateExclusivityBinding(resNoRun)).toBeUndefined();

    // GO must require remainingLeaseMs and parkedWorkload.managerId matching the durable reservation.
    const { remainingLeaseMs: _l, ...goNoLease } = makeBinding("go", digest);
    expect(validateExclusivityBinding(goNoLease)).toBeUndefined();

    const goMismatchedMgr = makeBinding("go", digest);
    expect(validateExclusivityBinding({
      ...goMismatchedMgr,
      parkedWorkload: { ...goMismatchedMgr.parkedWorkload!, managerId: "user:2001" },
    })).toBeUndefined();

    // Boot forbids runId, incarnation, parkedWorkload, remainingLeaseMs.
    expect(validateExclusivityBinding({ ...makeBinding("boot", digest), runId: "r", incarnation: "i" })).toBeUndefined();
    expect(validateExclusivityBinding({ ...makeBinding("boot", digest), remainingLeaseMs: 100 })).toBeUndefined();

    // Duplicate reservations by incarnation, (managerId, unitName), or cgroupPath are rejected.
    const resA = { runId: "r1", incarnation: "i1", managerId: "system", unitName: "a.scope", cgroupPath: "/a.scope", state: "running" as const };
    const dupInc = { ...resA, unitName: "b.scope", cgroupPath: "/b.scope" };
    const dupUnit = { ...resA, runId: "r2", incarnation: "i2", cgroupPath: "/b.scope" };
    const dupCg = { ...resA, runId: "r2", incarnation: "i2", unitName: "b.scope" };
    expect(validateExclusivityBinding({ ...makeBinding("boot", digest), durableReservations: [resA, dupInc] })).toBeUndefined();
    expect(validateExclusivityBinding({ ...makeBinding("boot", digest), durableReservations: [resA, dupUnit] })).toBeUndefined();
    expect(validateExclusivityBinding({ ...makeBinding("boot", digest), durableReservations: [resA, dupCg] })).toBeUndefined();

    // Unknown field rejected.
    expect(validateExclusivityBinding({ ...makeBinding("boot", digest), extra: true })).toBeUndefined();
  });

  it("rejects equivalent non-canonical reservation cgroup paths, throwing getters, and malformed reservation arrays", () => {
    const digest = computeExclusiveHostPolicyDigest(makePolicyBody());

    // Equivalent cgroup paths across distinct durable reservations are rejected.
    const resA = {
      runId: "r1",
      incarnation: "i1",
      managerId: "system",
      unitName: "a.scope",
      cgroupPath: "/a.scope",
      state: "running" as const,
    };
    const resEquivDot = {
      runId: "r2",
      incarnation: "i2",
      managerId: "system",
      unitName: "b.scope",
      cgroupPath: "/./a.scope",
      state: "running" as const,
    };
    const resEquivSlash = { ...resEquivDot, cgroupPath: "//a.scope" };
    const resEquivTrail = { ...resEquivDot, cgroupPath: "/a.scope/" };
    expect(
      validateExclusivityBinding({ ...makeBinding("boot", digest), durableReservations: [resA, resEquivDot] }),
    ).toBeUndefined();
    expect(
      validateExclusivityBinding({ ...makeBinding("boot", digest), durableReservations: [resA, resEquivSlash] }),
    ).toBeUndefined();
    expect(
      validateExclusivityBinding({ ...makeBinding("boot", digest), durableReservations: [resA, resEquivTrail] }),
    ).toBeUndefined();

    // Non-canonical parkedWorkload cgroup path is rejected.
    const goBadPath = makeBinding("go", digest);
    expect(
      validateExclusivityBinding({
        ...goBadPath,
        durableReservations: [{ ...goBadPath.durableReservations[0]!, cgroupPath: "/./a.scope" }],
        parkedWorkload: { ...goBadPath.parkedWorkload!, cgroupPath: "/./a.scope" },
      }),
    ).toBeUndefined();

    // Throwing getters on binding, parkedWorkload, or durable reservation are refused without executing.
    let getterCalls = 0;
    const withGetter = <T extends object>(obj: T, prop: string): T => {
      const copy = { ...obj };
      Object.defineProperty(copy, prop, {
        enumerable: true,
        get() {
          getterCalls += 1;
          throw new Error(`binding getter ${prop} must not run`);
        },
      });
      return copy;
    };
    expect(validateExclusivityBinding(withGetter(makeBinding("boot", digest), "challenge"))).toBeUndefined();
    expect(
      validateExclusivityBinding({ ...makeBinding("boot", digest), durableReservations: [withGetter(resA, "runId")] }),
    ).toBeUndefined();
    const goBase = makeBinding("go", digest);
    expect(
      validateExclusivityBinding({ ...goBase, parkedWorkload: withGetter(goBase.parkedWorkload!, "unitName") }),
    ).toBeUndefined();
    expect(getterCalls).toBe(0);

    // Sparse durableReservations array and durableReservations carrying unexpected own properties are rejected.
    const sparseRes: unknown[] = [];
    sparseRes[1] = resA;
    expect(
      validateExclusivityBinding({ ...makeBinding("boot", digest), durableReservations: sparseRes }),
    ).toBeUndefined();

    const extraRes = Object.assign([resA], { unexpected: 1 });
    expect(
      validateExclusivityBinding({ ...makeBinding("boot", digest), durableReservations: extraRes }),
    ).toBeUndefined();
  });
});
