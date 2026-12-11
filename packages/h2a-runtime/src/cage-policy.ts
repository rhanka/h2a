/** Cage policy schema `h2a.cage-policy.v1` (#829 A1). Values are ordered open -> strict.
 * The first three controls are the non-configurable floor: no policy may expose an
 * engine socket, offer a raw engine, or share the job spool. */
export const CAGE_POLICY_SCHEMA = "h2a.cage-policy.v1" as const;
export const CAGE_CONTROL_VALUES = {
  engineSockets: ["masked"], jobs: ["api"], spool: ["isolated"],
  userBus: ["shared", "masked"], run: ["host", "allowlist"], dev: ["host", "private"],
  descriptors: ["inherit", "closed"], environment: ["inherit", "allowlist"],
  network: ["shared", "relay"], home: ["host-readonly", "allowlist"],
  engineState: ["shared", "private"], caches: ["shared", "private"],
  controlSpace: ["writable", "readonly"], git: ["linked-worktree", "standalone-clone"],
  intake: ["local", "origin-only"], secrets: ["files", "registry"],
  account: ["owner", "dedicated"],
} as const;
export type CageControl = keyof typeof CAGE_CONTROL_VALUES;
export type CageControlValue = (typeof CAGE_CONTROL_VALUES)[CageControl][number];
export type CageControls = Partial<Record<CageControl, CageControlValue>>;
export const CAGE_CONTROL_NAMES: readonly CageControl[] = Object.keys(CAGE_CONTROL_VALUES) as CageControl[];
export const CAGE_FLOOR_CONTROLS: readonly CageControl[] = ["engineSockets", "jobs", "spool"];
export interface CagePolicyDocument {
  schema: typeof CAGE_POLICY_SCHEMA;
  name: string;
  version: string;
  extends?: string;
  controls: CageControls;
  relayAllow?: string[];
}
export class CagePolicyError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(issues.join("; "));
    this.name = "CagePolicyError";
    this.issues = issues;
  }
}
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VERSION_RE = /^\d+(\.\d+)*$/;
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const KNOWN_CONTROLS: ReadonlySet<string> = new Set(CAGE_CONTROL_NAMES);
const KNOWN_FIELDS: ReadonlySet<string> = new Set(["schema", "name", "version", "extends", "controls", "relayAllow"]);
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
function floorIssue(control: CageControl, value: unknown): string {
  return `${control} violates the floor: must be ${CAGE_CONTROL_VALUES[control][0]}, not ${String(value)} (the floor is not configurable)`;
}
/** Refuse any present floor control that is not at its single allowed value. */
export function assertCageFloor(controls: CageControls): void {
  const issues: string[] = [];
  for (const control of CAGE_FLOOR_CONTROLS) {
    const value = controls[control];
    if (value !== undefined && value !== CAGE_CONTROL_VALUES[control][0]) issues.push(floorIssue(control, value));
  }
  if (issues.length > 0) throw new CagePolicyError(issues);
}
/** Rank of a value within its control, open (0) to strict (last). */
export function controlRank(control: CageControl, value: CageControlValue): number {
  const values: readonly string[] | undefined = CAGE_CONTROL_VALUES[control];
  if (!values) throw new CagePolicyError([`unknown control: ${String(control)}`]);
  const rank = values.indexOf(value);
  if (rank < 0) throw new CagePolicyError([`unknown value for ${control}: ${String(value)} (allowed: ${values.join(", ")})`]);
  return rank;
}
/** True when candidate is at least as strict as reference on every reference control. */
export function isAtLeastAsStrict(candidate: CageControls, reference: CageControls): boolean {
  for (const control of CAGE_CONTROL_NAMES) {
    const required = reference[control];
    if (required === undefined) continue;
    const actual = candidate[control];
    if (actual === undefined || controlRank(control, actual) < controlRank(control, required)) return false;
  }
  return true;
}
/**
 * Validate an untrusted policy document against `h2a.cage-policy.v1`.
 * Unknown fields, controls and values are refused, as is any attempt to
 * configure the floor. Returns a normalized copy (version as a string).
 */
export function validateCagePolicy(input: unknown): CagePolicyDocument {
  if (!isRecord(input)) throw new CagePolicyError(["policy must be an object"]);
  const issues: string[] = [];
  for (const key of Object.keys(input)) {
    if (!KNOWN_FIELDS.has(key)) issues.push(`unknown field: ${key}`);
  }
  if (input.schema !== CAGE_POLICY_SCHEMA) {
    issues.push(`unsupported schema: ${String(input.schema)} (expected ${CAGE_POLICY_SCHEMA})`);
  }
  if (typeof input.name !== "string" || !NAME_RE.test(input.name)) issues.push(`invalid policy name: ${String(input.name)}`);
  let version: string | undefined;
  if (typeof input.version === "number" && Number.isInteger(input.version) && input.version > 0) version = String(input.version);
  else if (typeof input.version === "string" && VERSION_RE.test(input.version)) version = input.version;
  else issues.push(`invalid version: ${String(input.version)}`);
  let extendsName: string | undefined;
  if (input.extends !== undefined) {
    if (typeof input.extends === "string" && NAME_RE.test(input.extends)) extendsName = input.extends;
    else issues.push(`invalid extends: ${String(input.extends)}`);
  }
  const controls: Record<string, unknown> = {};
  if (!isRecord(input.controls)) {
    issues.push("controls must be an object");
  } else {
    for (const [control, value] of Object.entries(input.controls)) {
      if (!KNOWN_CONTROLS.has(control)) { issues.push(`unknown control: ${control}`); continue; }
      controls[control] = value;
      const name = control as CageControl;
      if (CAGE_FLOOR_CONTROLS.includes(name)) {
        if (value !== CAGE_CONTROL_VALUES[name][0]) issues.push(floorIssue(name, value));
      } else if (typeof value !== "string" || !(CAGE_CONTROL_VALUES[name] as readonly string[]).includes(value)) {
        issues.push(`unknown value for ${name}: ${String(value)} (allowed: ${CAGE_CONTROL_VALUES[name].join(", ")})`);
      }
    }
  }
  let relayAllow: string[] | undefined;
  if (input.relayAllow !== undefined) {
    if (!Array.isArray(input.relayAllow) || input.relayAllow.length === 0) {
      issues.push("relayAllow must be a non-empty list of hosts");
    } else {
      relayAllow = [];
      for (const host of input.relayAllow) {
        if (typeof host !== "string" || !HOST_RE.test(host)) issues.push(`invalid relayAllow host: ${String(host)}`);
        else if (relayAllow.includes(host)) issues.push(`duplicate relayAllow host: ${host}`);
        else relayAllow.push(host);
      }
    }
  }
  if (controls.network === "relay" && relayAllow === undefined) issues.push("network relay requires a non-empty relayAllow host list");
  if (issues.length > 0) throw new CagePolicyError(issues);
  return {
    schema: CAGE_POLICY_SCHEMA,
    name: input.name as string,
    version: version as string,
    ...(extendsName !== undefined ? { extends: extendsName } : {}),
    controls: controls as CageControls,
    ...(relayAllow !== undefined ? { relayAllow } : {}),
  };
}
