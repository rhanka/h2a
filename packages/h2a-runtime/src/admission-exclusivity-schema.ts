export const EXCLUSIVE_HOST_POLICY_SCHEMA = "h2a.exclusive-host-policy.v1" as const;
export const EXCLUSIVE_HOST_PROOF_SCHEMA = "h2a.exclusive-host-proof.v1" as const;
export const DEFAULT_MAX_OBSERVATION_AGE_MS = 2_000;
export const DEFAULT_MAX_COLLECTION_DURATION_MS = 2_000;
export const HOST_HEADER_KEYS = [
  "hostId",
  "generation",
  "policyId",
  "authorityId",
  "verifierId",
  "verifierDigest",
] as const;

const E = {
  cp: ["boot", "reservation", "go"],
  mgrKind: ["system-systemd", "user-systemd"],
  surface: [
    "legacy-conductor",
    "runtime-entry",
    "scheduled-execution",
    "job-service",
    "test-stack-writer",
    "container-service",
  ],
  expMgr: ["enforced", "verified-absent"],
  obsMgr: ["enforced", "verified-absent", "degraded", "unmanaged", "inaccessible", "unknown"],
  expPrin: ["authorized-runtime", "execution-account", "disabled", "verified-absent"],
  obsPrin: ["authorized-runtime", "execution-account", "disabled", "verified-absent", "capable", "unknown"],
  expWr: ["disabled", "verified-absent"],
  obsWr: ["disabled", "verified-absent", "enabled", "activatable", "unknown"],
  obsRes: ["ok", "verified-absent", "inaccessible", "stale", "unsupported", "contradictory", "unknown"],
  wlClass: ["baseline", "managed-p1", "foreign", "unclassified"],
  wlState: ["parked", "running", "stopping", "unknown"],
  resState: ["reserved", "provisioning", "parked", "running", "stopping", "quarantined", "uncertain"],
  goResState: ["reserved", "provisioning", "parked"],
} as const;

type OneOf<K extends keyof typeof E> = (typeof E)[K][number];
export type ExclusivityCheckpoint = OneOf<"cp">;
export type ManagerKind = OneOf<"mgrKind">;
export type WriterSurface = OneOf<"surface">;
export type ObservationResult = OneOf<"obsRes">;
export type ReservationState = OneOf<"resState">;
export type HostHeader = Readonly<Record<(typeof HOST_HEADER_KEYS)[number], string>>;

export type ExpectedManagerPolicy = Readonly<{
  id: string;
  kind: ManagerKind;
  lingering: boolean;
  policyRef: string;
  expectedDisposition: OneOf<"expMgr">;
}>;
export type ExpectedPrincipalPolicy = Readonly<{
  id: string;
  policyRef: string;
  expectedDisposition: OneOf<"expPrin">;
}>;
export type ExpectedWriterPolicy = Readonly<{
  id: string;
  surface: WriterSurface;
  policyRef: string;
  expectedDisposition: OneOf<"expWr">;
}>;
export type BaselineWorkloadPolicy = Readonly<{ id: string; managerId: string; unitName: string }>;
export type ExclusiveHostPolicyV1 = HostHeader & Readonly<{
  schema: typeof EXCLUSIVE_HOST_POLICY_SCHEMA;
  policyDigest: string;
  maxAgeMs: number;
  maxCollectionMs: number;
  managers: readonly ExpectedManagerPolicy[];
  principals: readonly ExpectedPrincipalPolicy[];
  writers: readonly ExpectedWriterPolicy[];
  baselineWorkloads: readonly BaselineWorkloadPolicy[];
}>;
export type DurableReservationBinding = Readonly<{
  runId: string;
  incarnation: string;
  managerId: string;
  unitName: string;
  cgroupPath: string;
  state: ReservationState;
}>;
export type ParkedWorkloadBinding = Readonly<{ managerId: string; unitName: string; cgroupPath: string }>;
export type ExclusivityCheckpointBinding = HostHeader & Readonly<{
  checkpoint: ExclusivityCheckpoint;
  bootId: string;
  approvedPolicyDigest: string;
  enforcementEpoch: string;
  challenge: string;
  reservationRevision: number;
  durableReservations: readonly DurableReservationBinding[];
  runId?: string;
  incarnation?: string;
  parkedWorkload?: ParkedWorkloadBinding;
  remainingLeaseMs?: number;
}>;
export type RuntimeMonotonicClock = Readonly<{ bootId: string; monotonicMs: number }>;
export type ManagerObservation = Readonly<{
  id: string;
  kind: ManagerKind;
  lingering: boolean;
  policyRef: string;
  effectiveDisposition: OneOf<"obsMgr">;
  observation: ObservationResult;
}>;
export type PrincipalObservation = Readonly<{
  id: string;
  policyRef: string;
  effectiveDisposition: OneOf<"obsPrin">;
  observation: ObservationResult;
}>;
export type WriterObservation = Readonly<{
  id: string;
  surface: WriterSurface;
  policyRef: string;
  effectiveDisposition: OneOf<"obsWr">;
  observation: ObservationResult;
}>;
export type WorkloadObservation = Readonly<{
  id: string;
  managerId: string;
  unitName: string;
  cgroupPath: string;
  classification: OneOf<"wlClass">;
  sourcesConsistent: boolean;
  runId?: string;
  incarnation?: string;
  state?: OneOf<"wlState">;
}>;
export type ExclusiveHostProofV1 = HostHeader & Readonly<{
  schema: typeof EXCLUSIVE_HOST_PROOF_SCHEMA;
  bootId: string;
  policyDigest: string;
  checkpoint: ExclusivityCheckpoint;
  challenge: string;
  reservationRevision: number;
  runId?: string;
  incarnation?: string;
  startedAtMonoMs: number;
  collectedAtMonoMs: number;
  enforcement: Readonly<{ epoch: string; continuous: boolean; monitoringActive: boolean }>;
  inventory: Readonly<{
    cgroupHierarchyComplete: boolean;
    userManagersComplete: boolean;
    sourcesReconciled: boolean;
    unaccountedUserManagers: readonly string[];
  }>;
  managers: readonly ManagerObservation[];
  principals: readonly PrincipalObservation[];
  writers: readonly WriterObservation[];
  workloads: readonly WorkloadObservation[];
  activeExternalStacks: readonly string[];
  activeContainerJobs: readonly string[];
}>;
export type ValidatedExclusiveHostPolicy = Readonly<{
  policy: ExclusiveHostPolicyV1;
  mgrs: ReadonlyMap<string, ExpectedManagerPolicy>;
  prins: ReadonlyMap<string, ExpectedPrincipalPolicy>;
  writers: ReadonlyMap<string, ExpectedWriterPolicy>;
  baseline: ReadonlyMap<string, BaselineWorkloadPolicy>;
}>;
export type ValidatedExclusiveHostProof = Readonly<{
  proof: ExclusiveHostProofV1;
  mgrs: ReadonlyMap<string, ManagerObservation>;
  prins: ReadonlyMap<string, PrincipalObservation>;
  writers: ReadonlyMap<string, WriterObservation>;
  workloads: ReadonlyMap<string, WorkloadObservation>;
}>;

/** RED scaffold: structural validation not yet implemented. */
export function validateExclusiveHostPolicy(_raw: unknown): ValidatedExclusiveHostPolicy | undefined {
  return undefined;
}
export function validateExclusivityBinding(_raw: unknown): ExclusivityCheckpointBinding | undefined {
  return undefined;
}
export function validateRuntimeClock(_raw: unknown): RuntimeMonotonicClock | undefined {
  return undefined;
}
export function validateExclusiveHostProof(_raw: unknown): ValidatedExclusiveHostProof | undefined {
  return undefined;
}
