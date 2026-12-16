import { createHash } from "node:crypto";
import {
  EXCLUSIVITY_CHECKPOINTS, HDR_SPEC, LOC_SPEC, addUnique, closedObj, hasRunForCheckpoint, isArr, isDigest, isIn, isInt,
  isNonNeg, isObj, isStr, opt, type ExclusiveHostPolicyV1, type InferSpec,
} from "./admission-exclusivity-schema.js";
const RES_STATES = ["reserved", "provisioning", "parked", "running", "stopping", "quarantined", "uncertain"] as const;
const GO_RES_STATES: readonly string[] = ["reserved", "provisioning", "parked"];
const RES_SPEC = { runId: isStr, incarnation: isStr, ...LOC_SPEC, state: isIn(RES_STATES) };
const BIND_SPEC = { checkpoint: isIn(EXCLUSIVITY_CHECKPOINTS), bootId: isStr, ...HDR_SPEC,
  approvedPolicyDigest: isDigest, enforcementEpoch: isStr, challenge: isStr, reservationRevision: isNonNeg,
  durableReservations: isArr<InferSpec<typeof RES_SPEC>>(), runId: opt(isStr), incarnation: opt(isStr),
  parkedWorkload: opt(isObj(LOC_SPEC)), remainingLeaseMs: opt(isInt) };
export type DurableReservationBinding = InferSpec<typeof RES_SPEC>;
export type ExclusivityCheckpointBinding = InferSpec<typeof BIND_SPEC>;
const byId = <T extends { readonly id: string }>(xs: readonly T[]): T[] =>
  [...xs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
export const computeExclusiveHostPolicyDigest = (p: Omit<ExclusiveHostPolicyV1, "policyDigest">): string =>
  `sha256:${createHash("sha256").update(JSON.stringify([
    p.schema, p.hostId, p.generation, p.policyId, p.authorityId, p.verifierId, p.verifierDigest,
    p.maxAgeMs, p.maxCollectionMs,
    byId(p.managers).map((m) => [m.id, m.kind, m.lingering, m.policyRef, m.expectedDisposition]),
    byId(p.principals).map((r) => [r.id, r.policyRef, r.expectedDisposition]),
    byId(p.writers).map((w) => [w.id, w.surface, w.policyRef, w.expectedDisposition]),
    byId(p.baselineWorkloads).map((b) => [b.id, b.managerId, b.unitName]),
  ])).digest("hex")}`;
export function validateExclusivityBinding(raw: unknown): ExclusivityCheckpointBinding | undefined {
  if (!closedObj(raw, BIND_SPEC) || !hasRunForCheckpoint(raw, raw.checkpoint)) return undefined;
  if (raw.durableReservations.length > 16) return undefined;
  const seen = new Set<string>();
  for (const r of raw.durableReservations) {
    if (!closedObj(r, RES_SPEC)) return undefined;
    const keys = [`r:${r.runId}\0${r.incarnation}`, `u:${r.managerId}\0${r.unitName}`, `c:${r.cgroupPath}`];
    if (!addUnique(seen, keys)) return undefined;
  }
  const pw = raw.parkedWorkload;
  if (raw.checkpoint === "boot" && (pw !== undefined || raw.remainingLeaseMs !== undefined)) return undefined;
  if (raw.checkpoint === "reservation" && (pw !== undefined || raw.durableReservations.length > 0)) return undefined;
  if (raw.checkpoint === "go") {
    const r0 = raw.durableReservations[0];
    if (!pw || raw.remainingLeaseMs === undefined || raw.durableReservations.length !== 1 || !r0) return undefined;
    if (!GO_RES_STATES.includes(r0.state) || r0.runId !== raw.runId || r0.incarnation !== raw.incarnation) {
      return undefined;
    }
    if (r0.managerId !== pw.managerId || r0.unitName !== pw.unitName || r0.cgroupPath !== pw.cgroupPath) {
      return undefined;
    }
  }
  return raw;
}
