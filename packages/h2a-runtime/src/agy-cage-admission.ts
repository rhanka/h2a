/** AGY-CAGE-01 C2 admission probes and thresholds (ARCH.md section 4). */
export const AGY_CAGE_ADMISSION_EXIT_CODE = 75 as const;
export interface AgyCageAdmissionLimits {
  readonly minFreeDiskGiB: number; readonly minMemAvailableKiB: number; readonly maxTotalLanes: number;
  readonly maxConductorLanes: number; readonly maxDockerStacks: number;
}
export const AGY_CAGE_ADMISSION_LIMITS: AgyCageAdmissionLimits = Object.freeze({
  minFreeDiskGiB: 50, minMemAvailableKiB: 8_388_608, maxTotalLanes: 8, maxConductorLanes: 4, maxDockerStacks: 4,
});
export type AgyCageScopeUnit = Readonly<{ unit: string; active: string }>;
export type AgyCageAdmissionRequest = Readonly<{ conductor: string; selfUnit?: string }>;
export interface AgyCageAdmissionDeps {
  readonly diskFreeBytes?: () => number | undefined;
  readonly memAvailableKiB?: () => number | undefined;
  readonly scopeUnits?: () => readonly AgyCageScopeUnit[] | undefined;
  readonly composeProjects?: () => readonly string[] | undefined;
  readonly load1?: () => number | undefined;
  readonly cores?: () => number | undefined;
  readonly scopeOwners?: Readonly<Record<string, string>>;
  readonly loadGating?: boolean;
}
export type AgyCageAdmissionMeasurement = Readonly<{
  freeDiskGiB: number; memAvailableKiB: number; totalLanes: number; conductorLanes: number; dockerStacks: number;
}>;
export type AgyCageAdmissionRefusalCode = "disk" | "memory" | "lanes-total" | "lanes-conductor" | "docker" | "probe-unavailable";
export type AgyCageAdmissionDecision =
  | { readonly admitted: true; readonly measurements: AgyCageAdmissionMeasurement }
  | { readonly admitted: false; readonly outcome: "refuse"; readonly code: AgyCageAdmissionRefusalCode; readonly exitCode: 75; readonly reason: string }
  | { readonly admitted: false; readonly outcome: "queue"; readonly code: "load"; readonly reason: string };

export function evaluateAgyCageAdmission(_request: AgyCageAdmissionRequest, _deps: AgyCageAdmissionDeps = {}): AgyCageAdmissionDecision {
  return { admitted: true, measurements: { freeDiskGiB: 0, memAvailableKiB: 0, totalLanes: 0, conductorLanes: 0, dockerStacks: 0 } };
}
