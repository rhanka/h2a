/** Cage policy schema `h2a.cage-policy.v1` (#829 A1). Values are ordered open -> strict.
 * The first three controls are the non-configurable floor: no policy may expose an engine
 * socket, offer a raw engine, or share the job spool. Frozen at runtime, not just in types. */
export const CAGE_POLICY_SCHEMA = "h2a.cage-policy.v1" as const;
const freezeTable = <T extends Record<string, readonly string[]>>(table: T): T => {
  for (const values of Object.values(table)) Object.freeze(values);
  return Object.freeze(table);
};
export const CAGE_CONTROL_VALUES = freezeTable({
  engineSockets: ["masked"], jobs: ["api"], spool: ["isolated"],
  userBus: ["shared", "masked"], run: ["host", "allowlist"], dev: ["host", "private"],
  descriptors: ["inherit", "closed"], environment: ["inherit", "allowlist"],
  network: ["shared", "relay"], home: ["host-readonly", "allowlist"],
  engineState: ["shared", "private"], caches: ["shared", "private"],
  controlSpace: ["writable", "readonly"], git: ["linked-worktree", "standalone-clone"],
  intake: ["local", "origin-only"], secrets: ["files", "registry"],
  account: ["owner", "dedicated"],
} as const);
export type CageControl = keyof typeof CAGE_CONTROL_VALUES;
export type CageControlValue = (typeof CAGE_CONTROL_VALUES)[CageControl][number];
/** Each control paired with its own allowed values, so a wrong pairing does not type. */
export type CageControls = Partial<{ [K in CageControl]: (typeof CAGE_CONTROL_VALUES)[K][number] }>;
export const CAGE_CONTROL_NAMES: readonly CageControl[] = Object.freeze(Object.keys(CAGE_CONTROL_VALUES) as CageControl[]);
export const CAGE_FLOOR_CONTROLS: readonly CageControl[] = Object.freeze(["engineSockets", "jobs", "spool"] as CageControl[]);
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
/** Plain records only: a class instance, an array or an exotic prototype is not a policy shape. */
const isRecord = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
function floorIssue(control: CageControl, value: unknown): string {
  return `${control} violates the floor: must be ${CAGE_CONTROL_VALUES[control][0]}, not ${String(value)} (the floor is not configurable)`;
}
/** Every issue in a control set: shape, unknown control, unknown value, floor breach. */
function controlIssues(controls: unknown, label: string): string[] {
  if (!isRecord(controls)) return [`${label} must be an object of control values`];
  const issues: string[] = [];
  for (const [control, value] of Object.entries(controls)) {
    if (!KNOWN_CONTROLS.has(control)) { issues.push(`unknown control: ${control}`); continue; }
    const name = control as CageControl;
    if (CAGE_FLOOR_CONTROLS.includes(name)) {
      if (value !== CAGE_CONTROL_VALUES[name][0]) issues.push(floorIssue(name, value));
    } else if (typeof value !== "string" || !(CAGE_CONTROL_VALUES[name] as readonly string[]).includes(value)) {
      issues.push(`unknown value for ${name}: ${String(value)} (allowed: ${CAGE_CONTROL_VALUES[name].join(", ")})`);
    }
  }
  return issues;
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
/** True when candidate is at least as strict as reference on every reference control.
 * Both sets are validated first: an unreferenced forbidden value still refuses. */
export function isAtLeastAsStrict(candidate: CageControls, reference: CageControls): boolean {
  const issues = [...controlIssues(candidate, "candidate controls"), ...controlIssues(reference, "reference controls")];
  if (issues.length > 0) throw new CagePolicyError(issues);
  for (const control of CAGE_CONTROL_NAMES) {
    const required = reference[control];
    if (required === undefined) continue;
    const actual = candidate[control];
    if (actual === undefined || controlRank(control, actual) < controlRank(control, required)) return false;
  }
  return true;
}
/**
 * Validate an untrusted policy document against `h2a.cage-policy.v1`. Unknown fields,
 * controls and values are refused, as is any attempt to configure the floor. Required
 * fields must be own properties. Returns a normalized copy, version matching VERSION_RE.
 */
export function validateCagePolicy(input: unknown): CagePolicyDocument {
  if (!isRecord(input)) throw new CagePolicyError(["policy must be a plain object"]);
  const issues: string[] = [];
  const own = (key: string): unknown => (Object.hasOwn(input, key) ? input[key] : undefined);
  for (const key of Object.keys(input)) {
    if (!KNOWN_FIELDS.has(key)) issues.push(`unknown field: ${key}`);
  }
  if (own("schema") !== CAGE_POLICY_SCHEMA) issues.push(`unsupported schema: ${String(own("schema"))} (expected ${CAGE_POLICY_SCHEMA})`);
  const name = own("name");
  if (typeof name !== "string" || !NAME_RE.test(name)) issues.push(`invalid policy name: ${String(name)}`);
  const rawVersion = own("version");
  const version = typeof rawVersion === "number" && Number.isSafeInteger(rawVersion) && rawVersion > 0
    ? String(rawVersion)
    : typeof rawVersion === "string" ? rawVersion : undefined;
  if (version === undefined || !VERSION_RE.test(version)) issues.push(`invalid version: ${String(rawVersion)}`);
  const rawExtends = own("extends");
  if (rawExtends !== undefined && (typeof rawExtends !== "string" || !NAME_RE.test(rawExtends))) issues.push(`invalid extends: ${String(rawExtends)}`);
  const rawControls = own("controls");
  issues.push(...controlIssues(rawControls, "controls"));
  const controls: Record<string, unknown> = {};
  if (isRecord(rawControls)) for (const [control, value] of Object.entries(rawControls)) controls[control] = value;
  let relayAllow: string[] | undefined;
  const rawAllow = own("relayAllow");
  if (rawAllow !== undefined) {
    if (!Array.isArray(rawAllow) || rawAllow.length === 0) {
      issues.push("relayAllow must be a non-empty list of hosts");
    } else {
      relayAllow = [];
      for (const host of rawAllow) {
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
    name: name as string,
    version: version as string,
    ...(rawExtends !== undefined ? { extends: rawExtends as string } : {}),
    controls: controls as CageControls,
    ...(relayAllow !== undefined ? { relayAllow } : {}),
  };
}
