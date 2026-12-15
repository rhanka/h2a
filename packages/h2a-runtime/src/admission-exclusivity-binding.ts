import {
  EXCLUSIVITY_CHECKPOINTS, HDR_SPEC, LOC_SPEC, isArr, isDigest, isIn, isInt, isNonNeg, isObj, isStr, opt,
  type ExclusiveHostPolicyV1, type InferSpec,
} from "./admission-exclusivity-schema.js";
const RES_STATES = ["reserved", "provisioning", "parked", "running", "stopping", "quarantined", "uncertain"] as const;
const RES_SPEC = { runId: isStr, incarnation: isStr, ...LOC_SPEC, state: isIn(RES_STATES) };
const BIND_SPEC = { checkpoint: isIn(EXCLUSIVITY_CHECKPOINTS), bootId: isStr, ...HDR_SPEC,
  approvedPolicyDigest: isDigest, enforcementEpoch: isStr, challenge: isStr, reservationRevision: isNonNeg,
  durableReservations: isArr<InferSpec<typeof RES_SPEC>>(), runId: opt(isStr), incarnation: opt(isStr),
  parkedWorkload: opt(isObj(LOC_SPEC)), remainingLeaseMs: opt(isInt) };
export type DurableReservationBinding = InferSpec<typeof RES_SPEC>;
export type ExclusivityCheckpointBinding = InferSpec<typeof BIND_SPEC>;
export function computeExclusiveHostPolicyDigest(_p: Omit<ExclusiveHostPolicyV1, "policyDigest">): string {
  return "";
}
export function validateExclusivityBinding(_raw: unknown): ExclusivityCheckpointBinding | undefined {
  return undefined;
}
