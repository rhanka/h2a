import { HOST_HEADER_KEYS, validateExclusiveHostPolicy, validateExclusiveHostProof, validateRuntimeClock,
  type ExclusiveHostProofV1 } from "./admission-exclusivity-schema.js";
import { computeExclusiveHostPolicyDigest, validateExclusivityBinding } from "./admission-exclusivity-binding.js";
export * from "./admission-exclusivity-schema.js";
export * from "./admission-exclusivity-binding.js";
export const DEFAULT_MAX_OBSERVATION_AGE_MS = 2_000;
export const DEFAULT_MAX_COLLECTION_DURATION_MS = 2_000;
const BOOT_LIVE_STATES: readonly string[] = ["parked", "running", "stopping"];
const INACTIVE_PRIN: readonly string[] = ["disabled", "verified-absent"];
export type AdmissionExclusivityReason = "admission-policy-invalid" | "admission-policy-drift"
  | "admission-proof-missing" | "admission-proof-invalid" | "admission-proof-stale" | "admission-proof-binding"
  | "admission-inventory-incomplete" | "admission-writer-enabled" | "admission-workload-unknown"
  | "admission-exclusivity-lost" | "admission-stack-active" | "admission-job-active";
export type AdmissionExclusivityRefusal = Readonly<{ ok: false; reason: AdmissionExclusivityReason; message: string }>;
export type AdmissionExclusivityAccepted = Readonly<{ ok: true; ageMs: number; collectionDurationMs: number;
  managedWorkloads: number; baselineWorkloads: number } & Pick<ExclusiveHostProofV1, "checkpoint" | "hostId" | "bootId"
  | "generation" | "policyId" | "policyDigest" | "challenge" | "reservationRevision" | "collectedAtMonoMs">>;
export type AdmissionExclusivityVerdict = AdmissionExclusivityAccepted | AdmissionExclusivityRefusal;
export type VerifyExclusiveHostProofInput = Readonly<Record<"expectedPolicy" | "expectedBinding" | "clock"
  | "evidence", unknown>>;
export type AdmissionExclusivityFailurePayload = Readonly<{ kind: "h2a.run.failure"; version: 1; state: "not-started";
  phase: "admission"; code: AdmissionExclusivityReason; error: string; launchId?: string; creationAttempted: false;
  retrySafe: boolean }>;
const refuse = (reason: AdmissionExclusivityReason, message: string): AdmissionExclusivityRefusal =>
  ({ ok: false, reason, message });
const obsRefusal = (obs: string, label: string): AdmissionExclusivityRefusal =>
  obs === "stale" ? refuse("admission-proof-stale", `stale observation for ${label}`)
    : obs === "inaccessible" ? refuse("admission-inventory-incomplete", `inaccessible observation for ${label}`)
    : refuse("admission-proof-invalid", `invalid observation ${obs} for ${label}`);
export function verifyExclusiveHostProof(input: VerifyExclusiveHostProofInput): AdmissionExclusivityVerdict {
  const pol = validateExclusiveHostPolicy(input.expectedPolicy);
  if (!pol) return refuse("admission-policy-invalid", "malformed or incomplete exclusive-host policy");
  const bind = validateExclusivityBinding(input.expectedBinding);
  if (!bind) return refuse("admission-proof-binding", "invalid checkpoint binding");
  const p = pol.policy;
  const digest = computeExclusiveHostPolicyDigest(p);
  if (p.policyDigest !== digest || digest !== bind.approvedPolicyDigest
    || HOST_HEADER_KEYS.some((k) => p[k] !== bind[k]))
    return refuse("admission-policy-invalid", "policy contents do not match approved deployment binding");
  if (bind.durableReservations.some((r) => pol.mgrs.get(r.managerId)?.expectedDisposition !== "enforced"))
    return refuse("admission-proof-binding", "reservation references unapproved or absent manager");
  const clock = validateRuntimeClock(input.clock);
  if (!clock) return refuse("admission-proof-invalid", "invalid runtime monotonic clock");
  if (clock.bootId !== bind.bootId) return refuse("admission-proof-stale", "runtime clock boot identity mismatch");
  if (input.evidence == null) return refuse("admission-proof-missing", "missing exclusive-host evidence");
  const obs = validateExclusiveHostProof(input.evidence);
  if (!obs) return refuse("admission-proof-invalid", "malformed or contradictory exclusive-host proof");
  const ev = obs.proof;
  if (ev.generation !== p.generation || ev.policyId !== p.policyId || ev.policyDigest !== digest)
    return refuse("admission-policy-drift", "observed host generation or policy differs from approved policy");
  if (ev.bootId !== bind.bootId || ev.checkpoint !== bind.checkpoint
    || (bind.remainingLeaseMs !== undefined && bind.remainingLeaseMs <= 0))
    return refuse("admission-proof-stale", "proof boot, checkpoint or remaining lease is invalid");
  const cap = (n: number) => (bind.remainingLeaseMs !== undefined ? Math.min(n, bind.remainingLeaseMs) : n);
  const duration = ev.collectedAtMonoMs - ev.startedAtMonoMs;
  const age = clock.monotonicMs - ev.collectedAtMonoMs;
  if (duration < 0 || age < 0 || duration > cap(p.maxCollectionMs) || age > cap(p.maxAgeMs))
    return refuse("admission-proof-stale", "observation timing outside monotonic freshness bounds");
  if (HOST_HEADER_KEYS.some((k) => ev[k] !== bind[k]) || ev.challenge !== bind.challenge || ev.runId !== bind.runId
    || ev.incarnation !== bind.incarnation || ev.reservationRevision !== bind.reservationRevision)
    return refuse("admission-proof-binding", "proof authority, challenge, reservation or incarnation mismatch");
  if (ev.enforcement.epoch !== bind.enforcementEpoch || !ev.enforcement.continuous || !ev.enforcement.monitoringActive)
    return refuse("admission-exclusivity-lost", "continuous host enforcement or monitoring lost");
  for (const om of obs.mgrs.values()) {
    if (om.observation !== "ok" && om.observation !== "verified-absent") return obsRefusal(om.observation, om.id);
    const em = pol.mgrs.get(om.id);
    if (!em) return refuse("admission-inventory-incomplete", `unaccounted manager: ${om.id}`);
    if (om.effectiveDisposition === "degraded" || om.effectiveDisposition === "unmanaged")
      return refuse("admission-exclusivity-lost", `manager ${om.id} is ${om.effectiveDisposition}`);
    if (om.kind !== em.kind || om.lingering !== em.lingering || om.policyRef !== em.policyRef
      || om.effectiveDisposition !== em.expectedDisposition)
      return refuse("admission-policy-drift", `manager drift for ${om.id}`);
  }
  if (obs.mgrs.size !== pol.mgrs.size) return refuse("admission-inventory-incomplete", "missing expected manager");
  for (const w of obs.writers.values()) {
    if (w.observation !== "ok" && w.observation !== "verified-absent") return obsRefusal(w.observation, w.id);
    if (w.effectiveDisposition === "enabled" || w.effectiveDisposition === "activatable")
      return refuse("admission-writer-enabled", `alternate launch writer capable: ${w.id}`);
    const ew = pol.writers.get(w.id);
    if (!ew) return refuse("admission-inventory-incomplete", `unaccounted writer: ${w.id}`);
    if (w.surface !== ew.surface) return refuse("admission-proof-invalid", `writer surface mismatch: ${w.id}`);
    if (w.policyRef !== ew.policyRef || w.effectiveDisposition !== ew.expectedDisposition)
      return refuse("admission-policy-drift", `writer drift for ${w.id}`);
  }
  if (obs.writers.size !== pol.writers.size) return refuse("admission-inventory-incomplete", "missing expected writer");
  for (const pr of obs.prins.values()) {
    if (pr.observation !== "ok" && pr.observation !== "verified-absent") return obsRefusal(pr.observation, pr.id);
    if (pr.effectiveDisposition === "capable") return refuse("admission-writer-enabled", `capable principal: ${pr.id}`);
    const ep = pol.prins.get(pr.id);
    if (!ep) return refuse(INACTIVE_PRIN.includes(pr.effectiveDisposition)
      ? "admission-inventory-incomplete" : "admission-writer-enabled", `unknown principal: ${pr.id}`);
    if (pr.policyRef !== ep.policyRef) return refuse("admission-policy-drift", `principal drift: ${pr.id}`);
    if (pr.effectiveDisposition !== ep.expectedDisposition) return refuse(
      INACTIVE_PRIN.includes(ep.expectedDisposition) && !INACTIVE_PRIN.includes(pr.effectiveDisposition)
        ? "admission-writer-enabled" : "admission-policy-drift", pr.id);
  }
  if (obs.prins.size !== pol.prins.size || !ev.inventory.cgroupHierarchyComplete || !ev.inventory.userManagersComplete
    || !ev.inventory.sourcesReconciled || ev.inventory.unaccountedUserManagers.length > 0)
    return refuse("admission-inventory-incomplete", "host inventory coverage is incomplete");
  if (ev.activeExternalStacks.length) return refuse("admission-stack-active", ev.activeExternalStacks.join(", "));
  if (ev.activeContainerJobs.length) return refuse("admission-job-active", ev.activeContainerJobs.join(", "));
  const managed: ExclusiveHostProofV1["workloads"][number][] = [];
  for (const w of obs.workloads.values()) {
    if (!w.sourcesConsistent || w.classification === "foreign" || w.classification === "unclassified")
      return refuse("admission-workload-unknown", `unclassified workload: ${w.id}`);
    if (w.classification === "baseline") {
      const b = pol.baseline.get(w.id);
      if (!b || b.managerId !== w.managerId || b.unitName !== w.unitName)
        return refuse("admission-workload-unknown", `unapproved baseline workload: ${w.id}`);
    } else managed.push(w);
  }
  if (bind.checkpoint === "reservation" && managed.length) return refuse("admission-workload-unknown", "managed run");
  if (bind.checkpoint === "go") {
    if (managed.length > 1) return refuse("admission-workload-unknown", "unexpected extra managed workload at GO");
    const m0 = managed[0];
    const pw = bind.parkedWorkload!;
    if (!m0 || m0.runId !== bind.runId || m0.incarnation !== bind.incarnation || m0.managerId !== pw.managerId
      || m0.unitName !== pw.unitName || m0.cgroupPath !== pw.cgroupPath || m0.state !== "parked")
      return refuse("admission-proof-binding", "parked incarnation does not match GO binding");
  } else if (bind.checkpoint === "boot") {
    if (managed.length !== bind.durableReservations.length) return refuse("admission-workload-unknown", "boot count");
    const byInc = new Map(managed.map((m) => [`${m.runId}\0${m.incarnation}`, m]));
    for (const r of bind.durableReservations) {
      const m = byInc.get(`${r.runId}\0${r.incarnation}`);
      if (!BOOT_LIVE_STATES.includes(r.state) || !m || m.managerId !== r.managerId || m.unitName !== r.unitName
        || m.cgroupPath !== r.cgroupPath || m.state !== r.state)
        return refuse("admission-workload-unknown", `unreconciled reservation: ${r.runId}/${r.incarnation}`);
    }
  }
  return { ok: true, checkpoint: ev.checkpoint, hostId: ev.hostId, bootId: ev.bootId, generation: ev.generation,
    policyId: ev.policyId, policyDigest: ev.policyDigest, challenge: ev.challenge,
    reservationRevision: ev.reservationRevision, collectedAtMonoMs: ev.collectedAtMonoMs, ageMs: age,
    collectionDurationMs: duration, managedWorkloads: managed.length,
    baselineWorkloads: obs.workloads.size - managed.length };
}
export const projectExclusivityFailure = (refusal: AdmissionExclusivityRefusal,
  options: Readonly<{ retrySafe: boolean; launchId?: string }>): AdmissionExclusivityFailurePayload => ({
  kind: "h2a.run.failure", version: 1, state: "not-started", phase: "admission", code: refusal.reason,
  error: refusal.message, ...(options.launchId !== undefined ? { launchId: options.launchId } : {}),
  creationAttempted: false, retrySafe: options.retrySafe });
