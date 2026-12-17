import { spawnSync } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import { availableParallelism, cpus, loadavg } from "node:os";

/** AGY-CAGE-01 C2 admission (ARCH.md sections 4 and 7): resource probes, scope accounting and
 * the binding thresholds. Ports `h2a_preflight` with three deliberate differences: measurements
 * come from Node `statfs`, Linux procfs and structured invocation rather than shelled `df`/`awk`,
 * no caller environment can supply a measurement or a bypass, and an unavailable measurement
 * refuses instead of admitting. `conductor`/`selfUnit` are trusted host state, never request
 * input; load gating stays off by default. */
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
/** One command invocation: an absent binary carries `error`, a run carries `status`. */
export type AgyCageCommandResult = Readonly<{ error?: unknown; status: number | null; stdout?: string }>;
export type AgyCageAdmissionRequest = Readonly<{ conductor: string }>;
export interface AgyCageAdmissionDeps {
  readonly diskFreeBytes?: () => number | undefined;
  readonly memAvailableKiB?: () => number | undefined;
  readonly scopeUnits?: () => readonly AgyCageScopeUnit[] | undefined;
  readonly composeProjects?: () => readonly string[] | undefined;
  readonly load1?: () => number | undefined;
  readonly cores?: () => number | undefined;
  /** Registered unit-to-conductor metadata for units whose name carries none. */
  readonly scopeOwners?: Readonly<Record<string, string>>;
  readonly selfUnit?: string;
  readonly loadGating?: boolean;
}
export type AgyCageAdmissionMeasurement = Readonly<{
  freeDiskGiB: number; memAvailableKiB: number; totalLanes: number; conductorLanes: number; dockerStacks: number;
}>;
export type AgyCageAdmissionRefusalCode = "disk" | "memory" | "lanes-total" | "lanes-conductor" | "docker" | "probe-unavailable" | "invalid-request";
export type AgyCageAdmissionDecision =
  | { readonly admitted: true; readonly measurements: AgyCageAdmissionMeasurement }
  | { readonly admitted: false; readonly outcome: "refuse"; readonly code: AgyCageAdmissionRefusalCode; readonly exitCode: 75; readonly reason: string }
  | { readonly admitted: false; readonly outcome: "queue"; readonly code: "load"; readonly reason: string };

const GIB = 1024 ** 3;
const ACTIVE_STATES = new Set(["active", "running"]);
const CONDUCTOR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** ARCH.md section 4: native terminal hosts, interactive sessions and MCP central are not lanes,
 * in every form a host reports them (`h2a-mcp-central.scope` or `h2a-mcp-central-<pid>-<id>.scope`). */
const NON_LANE_UNIT_RE = /^h2a-(?:native|session|mcp-central)(?:-|\.scope$)/;
// Wrapper classification, unchanged: *-test-*, *-e2e-*, test-*, e2e-*, *-test, *-e2e.
const TEST_STACK_RE = /^(?:test|e2e)-|-test-|-e2e-|-test$|-e2e$/;

const refuse = (code: AgyCageAdmissionRefusalCode, reason: string): AgyCageAdmissionDecision =>
  ({ admitted: false, outcome: "refuse", code, exitCode: AGY_CAGE_ADMISSION_EXIT_CODE, reason });
const isCount = (value: number): boolean => Number.isFinite(value) && value >= 0;

/** Measure one required probe; a throw, an absence or an unusable value is unavailable. */
function probe<T>(measure: () => T | undefined, valid: (value: T) => boolean): T | undefined {
  try { const value = measure(); return value === undefined || value === null || !valid(value) ? undefined : value; }
  catch { return undefined; }
}

// Default probes: each parses one injected host output, so a test needs no host at all.
const hostCommand = (command: string, args: readonly string[]): AgyCageCommandResult =>
  spawnSync(command, [...args], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
export const statfsFreeBytes = (stat: Readonly<{ bavail: number; bsize: number }>): number => stat.bavail * stat.bsize;
const defaultDiskFreeBytes = (): number => statfsFreeBytes(statfsSync("/"));

/** `/proc/meminfo`; a missing or unparsable MemAvailable line leaves memory unmeasured. */
export function parseMemAvailableKiB(text: string): number | undefined {
  const found = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(text);
  return found ? Number(found[1]) : undefined;
}
const defaultMemAvailableKiB = (): number | undefined => parseMemAvailableKiB(readFileSync("/proc/meminfo", "utf8"));

/** systemd prints UNIT LOAD ACTIVE SUB DESCRIPTION; a line that does not fit leaves every scope
 * unmeasured, never silently dropped, so a format change refuses rather than undercounts. */
export function parseScopeUnits(result: AgyCageCommandResult): readonly AgyCageScopeUnit[] | undefined {
  if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== "string") return undefined;
  const lines = result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const units = lines.map((line) => line.split(/\s+/))
    .filter((columns) => columns.length >= 3 && columns[0]!.endsWith(".scope"))
    .map((columns) => ({ unit: columns[0]!, active: columns[2]! }));
  return units.length === lines.length ? units : undefined;
}
const defaultScopeUnits = (): readonly AgyCageScopeUnit[] | undefined => parseScopeUnits(hostCommand("systemctl",
  ["--user", "list-units", "--type=scope", "h2a-*.scope", "--no-legend", "--plain", "--no-pager"]));

/** `docker compose ls --format json`: an absent binary means no stack exists (the wrapper's
 * `command -v docker`), a failing daemon or a bad shape leaves stacks unmeasured. */
export function parseComposeProjects(result: AgyCageCommandResult): readonly string[] | undefined {
  if (result.error !== undefined) return (result.error as { code?: unknown }).code === "ENOENT" ? [] : undefined;
  if (result.status !== 0 || typeof result.stdout !== "string") return undefined;
  // The wrapper's `--format '{{.Name}}'` is rejected by the Compose ls CLI, so JSON names make the
  // count real and a shape change fails closed instead of reporting an empty machine.
  const projects = probe(() => JSON.parse(result.stdout!) as unknown[],
    (value) => Array.isArray(value) && value.every((entry) => typeof (entry as { Name?: unknown } | null)?.Name === "string"));
  return projects?.map((entry) => (entry as { Name: string }).Name);
}
const defaultComposeProjects = (): readonly string[] | undefined =>
  parseComposeProjects(hostCommand("docker", ["compose", "ls", "--format", "json"]));

const defaultLoad1 = (): number => loadavg()[0]!, defaultCores = (): number => availableParallelism?.() ?? cpus().length;

/** `h2a-<conductor>--<lane>-<runId>.scope` names its conductor; a legacy wrapper unit
 * (`h2a-<lane>-<hhmmss>.scope`) has none, falls back to registered metadata, else to none. */
function scopeConductor(unit: string, owners: AgyCageAdmissionDeps["scopeOwners"]): string | undefined {
  const body = unit.startsWith("h2a-") && unit.endsWith(".scope") ? unit.slice(4, -6) : "";
  const separator = body.indexOf("--");
  return separator > 0 ? body.slice(0, separator) : owners?.[unit];
}

const isActiveLane = (unit: AgyCageScopeUnit, selfUnit: string | undefined): boolean => unit.unit.startsWith("h2a-")
  && unit.unit.endsWith(".scope") && ACTIVE_STATES.has(unit.active) && unit.unit !== selfUnit
  && !NON_LANE_UNIT_RE.test(unit.unit);

/** Evaluate the C2 envelope: refusal carries exit code 75, optional load gating queues for C3. */
export function evaluateAgyCageAdmission(request: AgyCageAdmissionRequest, deps: AgyCageAdmissionDeps = {}): AgyCageAdmissionDecision {
  const conductor = request?.conductor, limits = AGY_CAGE_ADMISSION_LIMITS, gating = deps.loadGating === true;
  if (typeof conductor !== "string" || !CONDUCTOR_RE.test(conductor)) return refuse("invalid-request", "invalid conductor name");
  const freeBytes = probe(deps.diskFreeBytes ?? defaultDiskFreeBytes, isCount);
  const memKiB = probe(deps.memAvailableKiB ?? defaultMemAvailableKiB, isCount);
  const units = probe(deps.scopeUnits ?? defaultScopeUnits, (v) => Array.isArray(v) && v.every((u) => typeof u?.unit === "string" && typeof u.active === "string"));
  const projects = probe(deps.composeProjects ?? defaultComposeProjects, (v) => Array.isArray(v) && v.every((n) => typeof n === "string"));
  const load1 = gating ? probe(deps.load1 ?? defaultLoad1, isCount) : undefined;
  const cores = gating ? probe(deps.cores ?? defaultCores, (value) => Number.isSafeInteger(value) && value >= 1) : undefined;
  const missing = freeBytes === undefined ? "free disk space on /" : memKiB === undefined ? "available memory"
    : units === undefined ? "active lane scopes" : projects === undefined ? "Docker compose stacks"
    : gating && load1 === undefined ? "load average" : gating && cores === undefined ? "available cores" : undefined;
  if (missing !== undefined) return refuse("probe-unavailable", `required ${missing} measurement unavailable`);

  const lanes = units!.filter((unit) => isActiveLane(unit, deps.selfUnit));
  const conductorLanes = lanes.filter((unit) => scopeConductor(unit.unit, deps.scopeOwners) === conductor).length;
  const dockerStacks = projects!.filter((name) => TEST_STACK_RE.test(name)).length;
  const freeDiskGiB = Math.floor(freeBytes! / GIB);
  const measurements: AgyCageAdmissionMeasurement = {
    freeDiskGiB, memAvailableKiB: memKiB!, totalLanes: lanes.length, conductorLanes, dockerStacks,
  };

  if (freeDiskGiB < limits.minFreeDiskGiB) return refuse("disk", `disk / has ${freeDiskGiB} GB free (< ${limits.minFreeDiskGiB} GB owner threshold)`);
  if (memKiB! < limits.minMemAvailableKiB) return refuse("memory", `mem_available is ${memKiB} kB (< ${limits.minMemAvailableKiB} kB minimum)`);
  if (lanes.length >= limits.maxTotalLanes) return refuse("lanes-total", `${lanes.length} active h2a-*.scope lanes on machine (max ${limits.maxTotalLanes} total)`);
  if (conductorLanes >= limits.maxConductorLanes) return refuse("lanes-conductor", `${conductorLanes} active h2a-*.scope lanes for conductor ${conductor} (max ${limits.maxConductorLanes} per conductor)`);
  if (dockerStacks >= limits.maxDockerStacks) return refuse("docker", `${dockerStacks} active Docker test/e2e stacks on machine (max ${limits.maxDockerStacks})`);
  if (gating && load1! > cores!) return { admitted: false, outcome: "queue", code: "load", reason: `loadavg ${load1} exceeds ${cores} cores (queue threshold)` };
  return { admitted: true, measurements };
}
