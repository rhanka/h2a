export const EXCLUSIVE_HOST_POLICY_SCHEMA = "h2a.exclusive-host-policy.v1" as const, EXCLUSIVE_HOST_PROOF_SCHEMA = "h2a.exclusive-host-proof.v1" as const;
export const DEFAULT_MAX_OBSERVATION_AGE_MS = 2_000, DEFAULT_MAX_COLLECTION_DURATION_MS = 2_000;
const MAX_ID_LEN = 256, MAX_OBS_WINDOW_MS = 60_000, LIMITS = { managers: 64, principals: 128, writers: 128, workloads: 256, baseline: 256, reservations: 16, active: 64 } as const;
const S = (...xs: string[]): ReadonlySet<string> => new Set(xs);
const CHECKPOINTS = S("boot", "reservation", "go"), MANAGER_KINDS = S("system-systemd", "user-systemd"), WL_CLASSES = S("baseline", "managed-p1", "foreign", "unclassified"), WL_STATES = S("parked", "running", "stopping", "unknown");
const WRITER_SURFACES = S("legacy-conductor", "runtime-entry", "scheduled-execution", "job-service", "test-stack-writer", "container-service");
const EXP_MGR = S("enforced", "verified-absent"), OBS_MGR = S("enforced", "verified-absent", "degraded", "unmanaged", "inaccessible", "unknown"), EXP_WRITER = S("disabled", "verified-absent"), OBS_WRITER = S("disabled", "verified-absent", "enabled", "activatable", "unknown");
const EXP_PRIN = S("authorized-runtime", "execution-account", "disabled", "verified-absent"), OBS_PRIN = S("authorized-runtime", "execution-account", "disabled", "verified-absent", "capable", "unknown");
const OBS_RES = S("ok", "verified-absent", "inaccessible", "stale", "unsupported", "contradictory", "unknown"), RES_STATES = S("reserved", "provisioning", "parked", "running", "stopping", "quarantined", "uncertain"), GO_RES_STATES = S("reserved", "provisioning", "parked");
const HDR_KEYS = ["hostId", "generation", "policyId", "authorityId", "verifierId", "verifierDigest"] as const;
const K_POLICY = S("schema", ...HDR_KEYS, "policyDigest", "maxAgeMs", "maxCollectionMs", "managers", "principals", "writers", "baselineWorkloads");
const K_BIND = S("checkpoint", "bootId", ...HDR_KEYS, "approvedPolicyDigest", "enforcementEpoch", "challenge", "reservationRevision", "durableReservations", "runId", "incarnation", "parkedWorkload", "remainingLeaseMs");
const K_PROOF = S("schema", "bootId", ...HDR_KEYS, "policyDigest", "checkpoint", "challenge", "reservationRevision", "runId", "incarnation", "startedAtMonoMs", "collectedAtMonoMs", "enforcement", "inventory", "managers", "principals", "writers", "workloads", "activeExternalStacks", "activeContainerJobs");
const K_EMGR = S("id", "kind", "lingering", "policyRef", "expectedDisposition"), K_EPRIN = S("id", "policyRef", "expectedDisposition"), K_EWR = S("id", "surface", "policyRef", "expectedDisposition"), K_BASE = S("id", "managerId", "unitName");
const K_RES = S("runId", "incarnation", "unitName", "cgroupPath", "state"), K_PARKED = S("unitName", "cgroupPath"), K_CLOCK = S("bootId", "monotonicMs"), K_ENF = S("epoch", "continuous", "monitoringActive"), K_INV = S("cgroupHierarchyComplete", "userManagersComplete", "sourcesReconciled", "unaccountedUserManagers");
const K_OMGR = S("id", "kind", "lingering", "policyRef", "effectiveDisposition", "observation"), K_OPRIN = S("id", "policyRef", "effectiveDisposition", "observation"), K_OWR = S("id", "surface", "policyRef", "effectiveDisposition", "observation"), K_OWL = S("id", "managerId", "unitName", "cgroupPath", "classification", "sourcesConsistent", "runId", "incarnation", "state");
export type AdmissionExclusivityReason = "admission-policy-invalid" | "admission-policy-drift" | "admission-proof-missing" | "admission-proof-invalid" | "admission-proof-stale" | "admission-proof-binding" | "admission-inventory-incomplete" | "admission-writer-enabled" | "admission-workload-unknown" | "admission-exclusivity-lost" | "admission-stack-active" | "admission-job-active";
export type ExclusivityCheckpoint = "boot" | "reservation" | "go"; export type ManagerKind = "system-systemd" | "user-systemd";
export type WriterSurface = "legacy-conductor" | "runtime-entry" | "scheduled-execution" | "job-service" | "test-stack-writer" | "container-service";
export type ObservationResult = "ok" | "verified-absent" | "inaccessible" | "stale" | "unsupported" | "contradictory" | "unknown";
type HostHeader = { readonly hostId: string; readonly generation: string; readonly policyId: string; readonly authorityId: string; readonly verifierId: string; readonly verifierDigest: string };
export type ExpectedManagerPolicy = { readonly id: string; readonly kind: ManagerKind; readonly lingering: boolean; readonly policyRef: string; readonly expectedDisposition: "enforced" | "verified-absent" };
export type ExpectedPrincipalPolicy = { readonly id: string; readonly policyRef: string; readonly expectedDisposition: "authorized-runtime" | "execution-account" | "disabled" | "verified-absent" };
export type ExpectedWriterPolicy = { readonly id: string; readonly surface: WriterSurface; readonly policyRef: string; readonly expectedDisposition: "disabled" | "verified-absent" };
export type BaselineWorkloadPolicy = { readonly id: string; readonly managerId: string; readonly unitName: string };
export type ExclusiveHostPolicyV1 = HostHeader & { readonly schema: typeof EXCLUSIVE_HOST_POLICY_SCHEMA; readonly policyDigest: string; readonly maxAgeMs: number; readonly maxCollectionMs: number; readonly managers: readonly ExpectedManagerPolicy[]; readonly principals: readonly ExpectedPrincipalPolicy[]; readonly writers: readonly ExpectedWriterPolicy[]; readonly baselineWorkloads: readonly BaselineWorkloadPolicy[] };
export type DurableReservationBinding = { readonly runId: string; readonly incarnation: string; readonly unitName: string; readonly cgroupPath: string; readonly state: "reserved" | "provisioning" | "parked" | "running" | "stopping" | "quarantined" | "uncertain" };
export type ExclusivityCheckpointBinding = HostHeader & { readonly checkpoint: ExclusivityCheckpoint; readonly bootId: string; readonly approvedPolicyDigest: string; readonly enforcementEpoch: string; readonly challenge: string; readonly reservationRevision: number; readonly durableReservations: readonly DurableReservationBinding[]; readonly runId?: string; readonly incarnation?: string; readonly parkedWorkload?: { readonly unitName: string; readonly cgroupPath: string }; readonly remainingLeaseMs?: number };
export type RuntimeMonotonicClock = { readonly bootId: string; readonly monotonicMs: number };
export type ManagerObservation = { readonly id: string; readonly kind: ManagerKind; readonly lingering: boolean; readonly policyRef: string; readonly effectiveDisposition: "enforced" | "verified-absent" | "degraded" | "unmanaged" | "inaccessible" | "unknown"; readonly observation: ObservationResult };
export type PrincipalObservation = { readonly id: string; readonly policyRef: string; readonly effectiveDisposition: "authorized-runtime" | "execution-account" | "disabled" | "verified-absent" | "capable" | "unknown"; readonly observation: ObservationResult };
export type WriterObservation = { readonly id: string; readonly surface: WriterSurface; readonly policyRef: string; readonly effectiveDisposition: "disabled" | "verified-absent" | "enabled" | "activatable" | "unknown"; readonly observation: ObservationResult };
export type WorkloadObservation = { readonly id: string; readonly managerId: string; readonly unitName: string; readonly cgroupPath: string; readonly classification: "baseline" | "managed-p1" | "foreign" | "unclassified"; readonly sourcesConsistent: boolean; readonly runId?: string; readonly incarnation?: string; readonly state?: "parked" | "running" | "stopping" | "unknown" };
export type ExclusiveHostProofV1 = HostHeader & { readonly schema: typeof EXCLUSIVE_HOST_PROOF_SCHEMA; readonly bootId: string; readonly policyDigest: string; readonly checkpoint: ExclusivityCheckpoint; readonly challenge: string; readonly reservationRevision: number; readonly runId?: string; readonly incarnation?: string; readonly startedAtMonoMs: number; readonly collectedAtMonoMs: number; readonly enforcement: { readonly epoch: string; readonly continuous: boolean; readonly monitoringActive: boolean }; readonly inventory: { readonly cgroupHierarchyComplete: boolean; readonly userManagersComplete: boolean; readonly sourcesReconciled: boolean; readonly unaccountedUserManagers: readonly string[] }; readonly managers: readonly ManagerObservation[]; readonly principals: readonly PrincipalObservation[]; readonly writers: readonly WriterObservation[]; readonly workloads: readonly WorkloadObservation[]; readonly activeExternalStacks: readonly string[]; readonly activeContainerJobs: readonly string[] };
export type AdmissionExclusivityRefusal = { readonly ok: false; readonly reason: AdmissionExclusivityReason; readonly message: string };
export type AdmissionExclusivityAccepted = { readonly ok: true; readonly checkpoint: ExclusivityCheckpoint; readonly hostId: string; readonly bootId: string; readonly generation: string; readonly policyId: string; readonly policyDigest: string; readonly challenge: string; readonly reservationRevision: number; readonly collectedAtMonoMs: number; readonly ageMs: number; readonly collectionDurationMs: number; readonly managedWorkloads: number; readonly baselineWorkloads: number };
export type AdmissionExclusivityVerdict = AdmissionExclusivityAccepted | AdmissionExclusivityRefusal;
export type VerifyExclusiveHostProofInput = { readonly expectedPolicy: unknown; readonly expectedBinding: unknown; readonly clock: unknown; readonly evidence: unknown };
export type AdmissionExclusivityFailurePayload = { readonly kind: "h2a.run.failure"; readonly version: 1; readonly state: "not-started"; readonly phase: "admission"; readonly code: AdmissionExclusivityReason; readonly error: string; readonly launchId?: string; readonly creationAttempted: false; readonly retrySafe: boolean };
const refuse = (reason: AdmissionExclusivityReason, message: string): AdmissionExclusivityRefusal => ({ ok: false, reason, message });
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const closedObj = (v: unknown, keys: ReadonlySet<string>): v is Record<string, unknown> => isPlain(v) && Reflect.ownKeys(v).every((k) => typeof k === "string" && keys.has(k));
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_ID_LEN && !/[\x00-\x1f\x7f]/.test(v), isIn = (v: unknown, set: ReadonlySet<string>): v is string => isStr(v) && set.has(v);
const isDigest = (v: unknown): v is string => typeof v === "string" && /^(?:sha256:)?[0-9a-f]{64}$/.test(v), isCgroup = (v: unknown): v is string => isStr(v) && v.startsWith("/") && !v.split("/").includes("..");
const isNonNeg = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0, isWindow = (v: unknown): v is number => isNonNeg(v) && v >= 1 && v <= MAX_OBS_WINDOW_MS;
const hasHeader = (r: Record<string, unknown>, dk: string): boolean => isStr(r["hostId"]) && isStr(r["generation"]) && isStr(r["policyId"]) && isDigest(r[dk]) && isStr(r["authorityId"]) && isStr(r["verifierId"]) && isDigest(r["verifierDigest"]);
const hasRunPair = (r: Record<string, unknown>): boolean => (r["runId"] === undefined || isStr(r["runId"])) && (r["incarnation"] === undefined || isStr(r["incarnation"])) && (r["runId"] === undefined) === (r["incarnation"] === undefined);
const uniqueStrs = (v: unknown, max: number): v is readonly string[] => Array.isArray(v) && v.length <= max && v.every(isStr) && new Set(v).size === v.length;
const mapUnique = <T extends { readonly id: string }>(raw: unknown, min: number, max: number, check: (item: unknown) => item is T): Map<string, T> | undefined => {
  if (!Array.isArray(raw) || raw.length < min || raw.length > max) return undefined;
  const out = new Map<string, T>(); for (const item of raw) { if (!check(item) || out.has(item.id)) return undefined; out.set(item.id, item); } return out;
};
const validObsPair = (obs: unknown, disp: unknown, allowed: ReadonlySet<string>): boolean => isIn(obs, OBS_RES) && isIn(disp, allowed) && (obs === "verified-absent") === (disp === "verified-absent") && !(obs === "ok" && (disp === "inaccessible" || disp === "unknown"));
const obsRefusal = (obs: ObservationResult, label: string): AdmissionExclusivityRefusal | undefined => obs === "stale" ? refuse("admission-proof-stale", `stale observation for ${label}`) : obs === "inaccessible" ? refuse("admission-inventory-incomplete", `inaccessible observation for ${label}`) : obs === "ok" || obs === "verified-absent" ? undefined : refuse("admission-proof-invalid", `invalid observation ${obs} for ${label}`);
function validatePolicy(raw: unknown) {
  if (!closedObj(raw, K_POLICY) || raw["schema"] !== EXCLUSIVE_HOST_POLICY_SCHEMA || !hasHeader(raw, "policyDigest") || !isWindow(raw["maxAgeMs"]) || !isWindow(raw["maxCollectionMs"])) return undefined;
  const mgrs = mapUnique<ExpectedManagerPolicy>(raw["managers"], 1, LIMITS.managers, (m): m is ExpectedManagerPolicy => closedObj(m, K_EMGR) && isStr(m["id"]) && isIn(m["kind"], MANAGER_KINDS) && typeof m["lingering"] === "boolean" && isStr(m["policyRef"]) && isIn(m["expectedDisposition"], EXP_MGR) && !(m["kind"] === "system-systemd" && (m["lingering"] || m["expectedDisposition"] !== "enforced")));
  const prins = mapUnique<ExpectedPrincipalPolicy>(raw["principals"], 1, LIMITS.principals, (p): p is ExpectedPrincipalPolicy => closedObj(p, K_EPRIN) && isStr(p["id"]) && isStr(p["policyRef"]) && isIn(p["expectedDisposition"], EXP_PRIN));
  const writers = mapUnique<ExpectedWriterPolicy>(raw["writers"], WRITER_SURFACES.size, LIMITS.writers, (w): w is ExpectedWriterPolicy => closedObj(w, K_EWR) && isStr(w["id"]) && isIn(w["surface"], WRITER_SURFACES) && isStr(w["policyRef"]) && isIn(w["expectedDisposition"], EXP_WRITER));
  const baseline = mapUnique<BaselineWorkloadPolicy>(raw["baselineWorkloads"], 0, LIMITS.baseline, (b): b is BaselineWorkloadPolicy => closedObj(b, K_BASE) && isStr(b["id"]) && isStr(b["managerId"]) && isStr(b["unitName"]));
  if (!mgrs || !prins || !writers || !baseline || ![...mgrs.values()].some((m) => m.kind === "system-systemd") || ![...prins.values()].some((p) => p.expectedDisposition === "authorized-runtime") || new Set([...writers.values()].map((w) => w.surface)).size !== WRITER_SURFACES.size || [...baseline.values()].some((b) => !mgrs.has(b.managerId))) return undefined;
  return { policy: raw as unknown as ExclusiveHostPolicyV1, mgrs, prins, writers, baseline };
}
function validateBinding(raw: unknown): ExclusivityCheckpointBinding | undefined {
  if (!closedObj(raw, K_BIND) || !isIn(raw["checkpoint"], CHECKPOINTS) || !isStr(raw["bootId"]) || !hasHeader(raw, "approvedPolicyDigest") || !isStr(raw["enforcementEpoch"]) || !isStr(raw["challenge"]) || !isNonNeg(raw["reservationRevision"]) || !hasRunPair(raw)) return undefined;
  const lease = raw["remainingLeaseMs"], parked = raw["parkedWorkload"], resRaw = raw["durableReservations"], seen = new Set<string>();
  if ((lease !== undefined && (typeof lease !== "number" || !Number.isSafeInteger(lease))) || (parked !== undefined && (!closedObj(parked, K_PARKED) || !isStr(parked["unitName"]) || !isCgroup(parked["cgroupPath"]))) || !Array.isArray(resRaw) || resRaw.length > LIMITS.reservations) return undefined;
  for (const r of resRaw) {
    if (!closedObj(r, K_RES) || !isStr(r["runId"]) || !isStr(r["incarnation"]) || !isStr(r["unitName"]) || !isCgroup(r["cgroupPath"]) || !isIn(r["state"], RES_STATES)) return undefined;
    const keys = [`r:${r["runId"]}\0${r["incarnation"]}`, `u:${r["unitName"]}`, `c:${r["cgroupPath"]}`]; if (keys.some((k) => seen.has(k))) return undefined; keys.forEach((k) => seen.add(k));
  }
  const cp = raw["checkpoint"] as ExclusivityCheckpoint;
  if ((cp === "boot" && (raw["runId"] !== undefined || parked !== undefined)) || (cp === "reservation" && (parked !== undefined || resRaw.length > 0))) return undefined;
  if (cp === "go") { const r0 = resRaw[0] as DurableReservationBinding | undefined, pw = parked as { unitName: string; cgroupPath: string } | undefined; if (raw["runId"] === undefined || !pw || resRaw.length !== 1 || !r0 || !GO_RES_STATES.has(r0.state) || r0.runId !== raw["runId"] || r0.incarnation !== raw["incarnation"] || r0.unitName !== pw.unitName || r0.cgroupPath !== pw.cgroupPath) return undefined; }
  return raw as unknown as ExclusivityCheckpointBinding;
}
function validateProof(raw: unknown) {
  if (!closedObj(raw, K_PROOF) || raw["schema"] !== EXCLUSIVE_HOST_PROOF_SCHEMA || !isStr(raw["bootId"]) || !hasHeader(raw, "policyDigest") || !isIn(raw["checkpoint"], CHECKPOINTS) || !isStr(raw["challenge"]) || !isNonNeg(raw["reservationRevision"]) || !hasRunPair(raw) || !isNonNeg(raw["startedAtMonoMs"]) || !isNonNeg(raw["collectedAtMonoMs"])) return undefined;
  const enf = raw["enforcement"], inv = raw["inventory"];
  if (!closedObj(enf, K_ENF) || !isStr(enf["epoch"]) || typeof enf["continuous"] !== "boolean" || typeof enf["monitoringActive"] !== "boolean" || !closedObj(inv, K_INV) || typeof inv["cgroupHierarchyComplete"] !== "boolean" || typeof inv["userManagersComplete"] !== "boolean" || typeof inv["sourcesReconciled"] !== "boolean" || !uniqueStrs(inv["unaccountedUserManagers"], LIMITS.managers) || !uniqueStrs(raw["activeExternalStacks"], LIMITS.active) || !uniqueStrs(raw["activeContainerJobs"], LIMITS.active)) return undefined;
  const mgrs = mapUnique<ManagerObservation>(raw["managers"], 0, LIMITS.managers, (m): m is ManagerObservation => closedObj(m, K_OMGR) && isStr(m["id"]) && isIn(m["kind"], MANAGER_KINDS) && typeof m["lingering"] === "boolean" && !(m["kind"] === "system-systemd" && m["lingering"]) && isStr(m["policyRef"]) && validObsPair(m["observation"], m["effectiveDisposition"], OBS_MGR));
  const prins = mapUnique<PrincipalObservation>(raw["principals"], 0, LIMITS.principals, (p): p is PrincipalObservation => closedObj(p, K_OPRIN) && isStr(p["id"]) && isStr(p["policyRef"]) && validObsPair(p["observation"], p["effectiveDisposition"], OBS_PRIN));
  const writers = mapUnique<WriterObservation>(raw["writers"], 0, LIMITS.writers, (w): w is WriterObservation => closedObj(w, K_OWR) && isStr(w["id"]) && isIn(w["surface"], WRITER_SURFACES) && isStr(w["policyRef"]) && validObsPair(w["observation"], w["effectiveDisposition"], OBS_WRITER));
  const workloads = mapUnique<WorkloadObservation>(raw["workloads"], 0, LIMITS.workloads, (w): w is WorkloadObservation => closedObj(w, K_OWL) && isStr(w["id"]) && isStr(w["managerId"]) && isStr(w["unitName"]) && isCgroup(w["cgroupPath"]) && isIn(w["classification"], WL_CLASSES) && typeof w["sourcesConsistent"] === "boolean" && (w["classification"] === "managed-p1" ? isStr(w["runId"]) && isStr(w["incarnation"]) && isIn(w["state"], WL_STATES) : w["runId"] === undefined && w["incarnation"] === undefined && w["state"] === undefined));
  if (!mgrs || !prins || !writers || !workloads || [...workloads.values()].some((w) => !mgrs.has(w.managerId))) return undefined;
  return { proof: raw as unknown as ExclusiveHostProofV1, mgrs, prins, writers, workloads };
}
export function verifyExclusiveHostProof(input: VerifyExclusiveHostProofInput): AdmissionExclusivityVerdict {
  const pol = validatePolicy(input.expectedPolicy); if (!pol) return refuse("admission-policy-invalid", "malformed or incomplete exclusive-host policy");
  const bind = validateBinding(input.expectedBinding); if (!bind) return refuse("admission-proof-binding", "invalid checkpoint binding");
  const p = pol.policy; if (p.policyDigest !== bind.approvedPolicyDigest || HDR_KEYS.some((k) => p[k] !== bind[k])) return refuse("admission-policy-invalid", "policy does not match approved deployment binding");
  if (!closedObj(input.clock, K_CLOCK) || !isStr(input.clock["bootId"]) || !isNonNeg(input.clock["monotonicMs"])) return refuse("admission-proof-invalid", "invalid runtime monotonic clock");
  const clock = input.clock as unknown as RuntimeMonotonicClock; if (clock.bootId !== bind.bootId) return refuse("admission-proof-stale", "runtime clock boot identity mismatch");
  if (input.evidence === null || input.evidence === undefined) return refuse("admission-proof-missing", "missing exclusive-host evidence");
  const obs = validateProof(input.evidence); if (!obs) return refuse("admission-proof-invalid", "malformed or contradictory exclusive-host proof");
  const ev = obs.proof; if (ev.generation !== p.generation || ev.policyId !== p.policyId || ev.policyDigest !== p.policyDigest) return refuse("admission-policy-drift", "observed host generation or policy differs from approved policy");
  if (ev.bootId !== bind.bootId || ev.checkpoint !== bind.checkpoint || (bind.remainingLeaseMs !== undefined && bind.remainingLeaseMs <= 0)) return refuse("admission-proof-stale", "proof boot, checkpoint or remaining lease is invalid");
  const maxAge = bind.remainingLeaseMs !== undefined ? Math.min(p.maxAgeMs, bind.remainingLeaseMs) : p.maxAgeMs, maxCol = bind.remainingLeaseMs !== undefined ? Math.min(p.maxCollectionMs, bind.remainingLeaseMs) : p.maxCollectionMs;
  const duration = ev.collectedAtMonoMs - ev.startedAtMonoMs, age = clock.monotonicMs - ev.collectedAtMonoMs;
  if (duration < 0 || age < 0 || duration > maxCol || age > maxAge) return refuse("admission-proof-stale", "observation timing outside monotonic freshness bounds");
  if (HDR_KEYS.some((k) => ev[k] !== bind[k]) || ev.challenge !== bind.challenge || ev.reservationRevision !== bind.reservationRevision || ev.runId !== bind.runId || ev.incarnation !== bind.incarnation) return refuse("admission-proof-binding", "proof authority, challenge, reservation or incarnation mismatch");
  if (ev.enforcement.epoch !== bind.enforcementEpoch || !ev.enforcement.continuous || !ev.enforcement.monitoringActive) return refuse("admission-exclusivity-lost", "continuous host enforcement or monitoring lost");
  for (const om of obs.mgrs.values()) {
    const r = obsRefusal(om.observation, `manager ${om.id}`); if (r) return r;
    const em = pol.mgrs.get(om.id); if (!em) return refuse("admission-inventory-incomplete", `unaccounted manager observation: ${om.id}`);
    if (om.effectiveDisposition === "degraded" || om.effectiveDisposition === "unmanaged") return refuse("admission-exclusivity-lost", `manager ${om.id} disposition is ${om.effectiveDisposition}`);
    if (om.kind !== em.kind || om.lingering !== em.lingering || om.policyRef !== em.policyRef || om.effectiveDisposition !== em.expectedDisposition) return refuse("admission-policy-drift", `manager drift for ${om.id}`);
  }
  if (obs.mgrs.size !== pol.mgrs.size) return refuse("admission-inventory-incomplete", "missing expected manager observation");
  for (const w of obs.writers.values()) {
    const r = obsRefusal(w.observation, `writer ${w.id}`); if (r) return r;
    if (w.effectiveDisposition === "enabled" || w.effectiveDisposition === "activatable") return refuse("admission-writer-enabled", `alternate launch writer capable: ${w.id}`);
    const ew = pol.writers.get(w.id); if (!ew) return refuse("admission-inventory-incomplete", `unaccounted writer surface: ${w.id}`);
    if (w.surface !== ew.surface) return refuse("admission-proof-invalid", `writer surface mismatch for ${w.id}`);
    if (w.policyRef !== ew.policyRef || w.effectiveDisposition !== ew.expectedDisposition) return refuse("admission-policy-drift", `writer policy drift for ${w.id}`);
  }
  if (obs.writers.size !== pol.writers.size) return refuse("admission-inventory-incomplete", "missing expected writer surface observation");
  for (const pr of obs.prins.values()) {
    const r = obsRefusal(pr.observation, `principal ${pr.id}`); if (r) return r;
    if (pr.effectiveDisposition === "capable") return refuse("admission-writer-enabled", `capable competing principal: ${pr.id}`);
    const ep = pol.prins.get(pr.id); if (!ep) return refuse(pr.effectiveDisposition === "disabled" || pr.effectiveDisposition === "verified-absent" ? "admission-inventory-incomplete" : "admission-writer-enabled", `unknown principal: ${pr.id}`);
    if (pr.policyRef !== ep.policyRef) return refuse("admission-policy-drift", `principal policy drift for ${pr.id}`);
    if (pr.effectiveDisposition !== ep.expectedDisposition) return refuse((ep.expectedDisposition === "disabled" || ep.expectedDisposition === "verified-absent") && (pr.effectiveDisposition === "authorized-runtime" || pr.effectiveDisposition === "execution-account") ? "admission-writer-enabled" : "admission-policy-drift", `principal ${pr.id} disposition mismatch`);
  }
  if (obs.prins.size !== pol.prins.size || !ev.inventory.cgroupHierarchyComplete || !ev.inventory.userManagersComplete || !ev.inventory.sourcesReconciled || ev.inventory.unaccountedUserManagers.length > 0) return refuse("admission-inventory-incomplete", "host inventory coverage is incomplete");
  if (ev.activeExternalStacks.length > 0) return refuse("admission-stack-active", `active external test stacks: ${ev.activeExternalStacks.join(", ")}`);
  if (ev.activeContainerJobs.length > 0) return refuse("admission-job-active", `active container or external jobs: ${ev.activeContainerJobs.join(", ")}`);
  const managed: WorkloadObservation[] = []; let baselineCount = 0;
  for (const w of obs.workloads.values()) {
    if (!w.sourcesConsistent || w.classification === "foreign" || w.classification === "unclassified") return refuse("admission-workload-unknown", `unclassified or unreconciled workload: ${w.id}`);
    if (w.classification === "baseline") { const b = pol.baseline.get(w.id); if (!b || b.managerId !== w.managerId || b.unitName !== w.unitName) return refuse("admission-workload-unknown", `unapproved baseline workload: ${w.id}`); baselineCount++; } else managed.push(w);
  }
  if (bind.checkpoint === "reservation" && managed.length > 0) return refuse("admission-workload-unknown", "managed workload present during reservation");
  if (bind.checkpoint === "go") {
    if (managed.length > 1) return refuse("admission-workload-unknown", "unexpected extra managed workload at GO");
    const m0 = managed[0]; if (!m0 || m0.runId !== bind.runId || m0.incarnation !== bind.incarnation || m0.unitName !== bind.parkedWorkload!.unitName || m0.cgroupPath !== bind.parkedWorkload!.cgroupPath || m0.state !== "parked") return refuse("admission-proof-binding", "parked incarnation does not match GO binding");
  } else if (managed.some((m) => !bind.durableReservations.some((r) => r.runId === m.runId && r.incarnation === m.incarnation && r.unitName === m.unitName && r.cgroupPath === m.cgroupPath))) return refuse("admission-workload-unknown", "managed workload missing durable reservation");
  return { ok: true, checkpoint: ev.checkpoint, hostId: ev.hostId, bootId: ev.bootId, generation: ev.generation, policyId: ev.policyId, policyDigest: ev.policyDigest, challenge: ev.challenge, reservationRevision: ev.reservationRevision, collectedAtMonoMs: ev.collectedAtMonoMs, ageMs: age, collectionDurationMs: duration, managedWorkloads: managed.length, baselineWorkloads: baselineCount };
}
export const projectExclusivityFailure = (refusal: AdmissionExclusivityRefusal, options: { readonly retrySafe: boolean; readonly launchId?: string }): AdmissionExclusivityFailurePayload => ({ kind: "h2a.run.failure", version: 1, state: "not-started", phase: "admission", code: refusal.reason, error: refusal.message, ...(options.launchId !== undefined ? { launchId: options.launchId } : {}), creationAttempted: false, retrySafe: options.retrySafe });
