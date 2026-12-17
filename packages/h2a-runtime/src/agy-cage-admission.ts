import { spawnSync } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import { availableParallelism, cpus, loadavg } from "node:os";

/**
 * AGY-CAGE-01 C2 admission (ARCH.md sections 4 and 7): resource probes, scope
 * accounting and the binding thresholds. Ports the wrapper's `h2a_preflight`
 * with three deliberate differences: measurements come from Node `statfs`,
 * Linux procfs and structured invocation instead of shelled `df`/`awk`, no
 * caller environment can supply a measurement or a bypass, and an unavailable
 * measurement refuses instead of admitting. Load gating stays off by default.
 */
export const AGY_CAGE_ADMISSION_EXIT_CODE = 75 as const;
export interface AgyCageAdmissionLimits {
  readonly minFreeDiskGiB: number; readonly minMemAvailableKiB: number; readonly maxTotalLanes: number;
  readonly maxConductorLanes: number; readonly maxDockerStacks: number;
}
export const AGY_CAGE_ADMISSION_LIMITS: AgyCageAdmissionLimits = Object.freeze({
  minFreeDiskGiB: 50, minMemAvailableKiB: 8_388_608, maxTotalLanes: 8, maxConductorLanes: 4, maxDockerStacks: 4,
});
/** One live user scope as systemd reports it: `active` is the ACTIVE column. */
export type AgyCageScopeUnit = Readonly<{ unit: string; active: string }>;
export type AgyCageAdmissionRequest = Readonly<{ conductor: string; selfUnit?: string }>;
export interface AgyCageAdmissionDeps {
  readonly diskFreeBytes?: () => number | undefined;
  readonly memAvailableKiB?: () => number | undefined;
  readonly scopeUnits?: () => readonly AgyCageScopeUnit[] | undefined;
  readonly composeProjects?: () => readonly string[] | undefined;
  readonly load1?: () => number | undefined;
  readonly cores?: () => number | undefined;
  /** Registered unit-to-conductor metadata for units whose name carries none. */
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

const GIB = 1024 ** 3;
const ACTIVE_STATES = new Set(["active", "running"]);
const NON_LANE_UNIT_PREFIXES = ["h2a-native-", "h2a-session-", "h2a-mcp-central-"] as const;
// Wrapper classification, unchanged: *-test-*, *-e2e-*, test-*, e2e-*, *-test, *-e2e.
const TEST_STACK_RE = /^(?:test|e2e)-|-test-|-e2e-|-test$|-e2e$/;

const refuse = (code: AgyCageAdmissionRefusalCode, reason: string): AgyCageAdmissionDecision =>
  ({ admitted: false, outcome: "refuse", code, exitCode: AGY_CAGE_ADMISSION_EXIT_CODE, reason });
const isCount = (value: number): boolean => Number.isFinite(value) && value >= 0;
const isUnitList = (value: readonly AgyCageScopeUnit[]): boolean => value.every((unit) =>
  typeof unit?.unit === "string" && typeof unit.active === "string");
const isNameList = (value: readonly string[]): boolean => value.every((name) => typeof name === "string");

/** Measure one required probe; a throw, an absence or an unusable value is unavailable. */
function probe<T>(measure: () => T | undefined, valid: (value: T) => boolean): T | undefined {
  try { const value = measure(); return value === undefined || value === null || !valid(value) ? undefined : value; }
  catch { return undefined; }
}

function defaultDiskFreeBytes(): number {
  const stat = statfsSync("/");
  return stat.bavail * stat.bsize;
}

function defaultMemAvailableKiB(): number | undefined {
  const found = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(readFileSync("/proc/meminfo", "utf8"));
  return found ? Number(found[1]) : undefined;
}

function defaultScopeUnits(): readonly AgyCageScopeUnit[] | undefined {
  const result = spawnSync("systemctl", ["--user", "list-units", "--type=scope", "h2a-*.scope", "--no-legend",
    "--plain", "--no-pager"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
  if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== "string") return undefined;
  return result.stdout.split("\n").map((line) => line.trim().split(/\s+/))
    .filter((columns) => columns.length >= 3 && columns[0]?.endsWith(".scope"))
    .map((columns) => ({ unit: columns[0]!, active: columns[2]! }));
}

function defaultComposeProjects(): readonly string[] | undefined {
  const result = spawnSync("docker", ["compose", "ls", "--format", "json"],
    { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
  // An absent docker binary means no Docker test stack exists, exactly as the wrapper
  // concluded from `command -v docker`; a failing daemon leaves stacks unmeasured.
  if (result.error !== undefined) return (result.error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  if (result.status !== 0 || typeof result.stdout !== "string") return undefined;
  // The wrapper's `--format '{{.Name}}'` is rejected by the Compose ls CLI, so its
  // classification never received input. JSON names make the count real and a shape
  // change fails closed instead of reporting an empty machine.
  const projects = probe(() => JSON.parse(result.stdout) as unknown[],
    (value) => Array.isArray(value)
      && value.every((entry) => typeof (entry as { Name?: unknown } | undefined)?.Name === "string"));
  return projects?.map((entry) => (entry as { Name: string }).Name);
}

const defaultLoad1 = (): number => loadavg()[0]!;
const defaultCores = (): number => availableParallelism?.() ?? cpus().length;

/** `h2a-<conductor>--<lane>-<runId>.scope` names its conductor; a legacy wrapper
 * unit (`h2a-<lane>-<hhmmss>.scope`) carries none and falls back to registered
 * metadata, else to no conductor at all: it still counts in the machine total. */
function scopeConductor(unit: string, owners: AgyCageAdmissionDeps["scopeOwners"]): string | undefined {
  const body = unit.startsWith("h2a-") && unit.endsWith(".scope") ? unit.slice(4, -6) : "";
  const separator = body.indexOf("--");
  return separator > 0 ? body.slice(0, separator) : owners?.[unit];
}

const isActiveLane = (unit: AgyCageScopeUnit, selfUnit: string | undefined): boolean => unit.unit.startsWith("h2a-")
  && unit.unit.endsWith(".scope") && ACTIVE_STATES.has(unit.active) && unit.unit !== selfUnit
  && !NON_LANE_UNIT_PREFIXES.some((prefix) => unit.unit.startsWith(prefix));

/** Evaluate the C2 envelope. Refusal carries resource exit code 75; optional load
 * gating queues for the shared fleet gate (C3) instead of refusing. */
export function evaluateAgyCageAdmission(request: AgyCageAdmissionRequest, deps: AgyCageAdmissionDeps = {}): AgyCageAdmissionDecision {
  const limits = AGY_CAGE_ADMISSION_LIMITS, gating = deps.loadGating === true;
  const freeBytes = probe(deps.diskFreeBytes ?? defaultDiskFreeBytes, isCount);
  const memKiB = probe(deps.memAvailableKiB ?? defaultMemAvailableKiB, isCount);
  const units = probe(deps.scopeUnits ?? defaultScopeUnits, (value) => Array.isArray(value) && isUnitList(value));
  const projects = probe(deps.composeProjects ?? defaultComposeProjects, (value) => Array.isArray(value) && isNameList(value));
  const load1 = gating ? probe(deps.load1 ?? defaultLoad1, isCount) : undefined;
  const cores = gating ? probe(deps.cores ?? defaultCores, (value) => Number.isSafeInteger(value) && value >= 1) : undefined;
  const missing = freeBytes === undefined ? "free disk space on /"
    : memKiB === undefined ? "available memory"
    : units === undefined ? "active lane scopes"
    : projects === undefined ? "Docker compose stacks"
    : gating && load1 === undefined ? "load average"
    : gating && cores === undefined ? "available cores" : undefined;
  if (missing !== undefined) return refuse("probe-unavailable", `required ${missing} measurement unavailable`);

  const lanes = units!.filter((unit) => isActiveLane(unit, request.selfUnit));
  const conductorLanes = lanes.filter((unit) => scopeConductor(unit.unit, deps.scopeOwners) === request.conductor).length;
  const dockerStacks = projects!.filter((name) => TEST_STACK_RE.test(name)).length;
  const freeDiskGiB = Math.floor(freeBytes! / GIB);
  const measurements: AgyCageAdmissionMeasurement = {
    freeDiskGiB, memAvailableKiB: memKiB!, totalLanes: lanes.length, conductorLanes, dockerStacks,
  };

  if (freeDiskGiB < limits.minFreeDiskGiB) return refuse("disk", `disk / has ${freeDiskGiB} GB free (< ${limits.minFreeDiskGiB} GB owner threshold)`);
  if (memKiB! < limits.minMemAvailableKiB) return refuse("memory", `mem_available is ${memKiB} kB (< ${limits.minMemAvailableKiB} kB minimum)`);
  if (lanes.length >= limits.maxTotalLanes) return refuse("lanes-total", `${lanes.length} active h2a-*.scope lanes on machine (max ${limits.maxTotalLanes} total)`);
  if (conductorLanes >= limits.maxConductorLanes) return refuse("lanes-conductor", `${conductorLanes} active h2a-*.scope lanes for conductor ${request.conductor} (max ${limits.maxConductorLanes} per conductor)`);
  if (dockerStacks >= limits.maxDockerStacks) return refuse("docker", `${dockerStacks} active Docker test/e2e stacks on machine (max ${limits.maxDockerStacks})`);
  if (gating && load1! > cores!) return { admitted: false, outcome: "queue", code: "load", reason: `loadavg ${load1} exceeds ${cores} cores (queue threshold)` };
  return { admitted: true, measurements };
}
