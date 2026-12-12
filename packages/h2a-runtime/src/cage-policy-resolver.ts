/** Assignment file `h2a.cage-policy-assignment.v1` and the resolver (r3 section 1.3). Resolution
 * order: operator rule, then canary draw, then default; a conductor request may only be STRICTER. */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { CagePolicyError, isAtLeastAsStrict, validateCagePolicy, type CagePolicyDocument } from "./cage-policy.js";
import { CAGE_BUILTIN_POLICIES } from "./cage-policies.js";
export const CAGE_POLICY_ASSIGNMENT_SCHEMA = "h2a.cage-policy-assignment.v1" as const;
export const CAGE_POLICY_ASSIGNMENT_ENV = "H2A_CAGE_POLICY_ASSIGNMENT";
export const CAGE_POLICY_CONFIG_KEY = "cagePolicy";
export type CagePolicyCatalog = Readonly<Record<string, CagePolicyDocument>>;
export interface CagePolicyAssignment { schema: typeof CAGE_POLICY_ASSIGNMENT_SCHEMA; default: string; rules: readonly { match: Readonly<Record<string, string>>; policy: string }[]; canary?: { policy: string; share: number } }
export interface CagePolicyStamp { name: string; version: string; contentHash: string }
export interface CagePolicyResolution { source: "operator-rule" | "canary" | "default"; policy: CagePolicyDocument; stamp: CagePolicyStamp }
export interface CagePolicyReadOptions { laneWritableRoots: readonly string[]; ownerUid?: number }
const MATCH_KEYS = ["conductor", "engine"] as const;
type MatchKey = (typeof MATCH_KEYS)[number];
const ASSIGNMENT_FIELDS: ReadonlySet<string> = new Set(["schema", "default", "rules", "canary"]);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
/** Stable content hash: control key order cannot change the stamp, a changed control must. */
export function stampCagePolicy(policy: CagePolicyDocument): CagePolicyStamp {
  const controls = Object.fromEntries(Object.entries(policy.controls).sort(([a], [b]) => (a < b ? -1 : 1)));
  const canonical = JSON.stringify([policy.schema, policy.name, policy.version, policy.extends ?? null, controls, policy.relayAllow ?? null]);
  return { name: policy.name, version: policy.version, contentHash: createHash("sha256").update(canonical).digest("hex") };
}
/** Assignment path: the environment wins, then the config key. There is no built-in location. */
export function assignmentPath(env: Record<string, string | undefined>, config: unknown): string {
  const rawSettings = isRecord(config) ? config[CAGE_POLICY_CONFIG_KEY] : undefined;
  const settings = isRecord(rawSettings) ? rawSettings : undefined;
  const fromConfig = typeof settings?.assignment === "string" ? settings.assignment : undefined;
  const configured = env[CAGE_POLICY_ASSIGNMENT_ENV] || fromConfig;
  if (!configured) throw new CagePolicyError([`no cage policy assignment path: set ${CAGE_POLICY_ASSIGNMENT_ENV} or ${CAGE_POLICY_CONFIG_KEY}.assignment`]);
  if (!isAbsolute(configured)) throw new CagePolicyError([`cage policy assignment path must be absolute: ${configured}`]);
  return resolve(configured);
}
/** Validate the operator assignment: unknown fields, match keys, policies and shares refuse. */
export function validateCagePolicyAssignment(input: unknown): CagePolicyAssignment {
  if (!isRecord(input)) throw new CagePolicyError(["assignment must be a plain object"]);
  const issues: string[] = [];
  for (const key of Object.keys(input)) if (!ASSIGNMENT_FIELDS.has(key)) issues.push(`unknown assignment field: ${key}`);
  if (input.schema !== CAGE_POLICY_ASSIGNMENT_SCHEMA) issues.push(`unsupported assignment schema: ${String(input.schema)}`);
  if (typeof input.default !== "string" || input.default === "") issues.push("assignment default must name a policy");
  if (!Array.isArray(input.rules)) issues.push("assignment rules must be a list");
  const rules: { match: Record<string, string>; policy: string }[] = [];
  for (const [index, rule] of (Array.isArray(input.rules) ? input.rules : []).entries()) {
    if (!isRecord(rule) || !isRecord(rule.match) || typeof rule.policy !== "string" || rule.policy === "") { issues.push(`rule ${index} must be {match, policy}`); continue; }
    const match: Record<string, string> = {};
    for (const [key, value] of Object.entries(rule.match)) {
      if (!MATCH_KEYS.includes(key as MatchKey) || typeof value !== "string" || value === "") issues.push(`rule ${index}: unknown match key ${key}`);
      else match[key] = value;
    }
    if (Object.keys(match).length === 0) issues.push(`rule ${index}: an empty match would decide every lane`);
    rules.push({ match, policy: rule.policy });
  }
  const rawCanary = input.canary;
  const canary = isRecord(rawCanary) && typeof rawCanary.policy === "string" && typeof rawCanary.share === "number" && rawCanary.share >= 0 && rawCanary.share <= 1
    ? { policy: rawCanary.policy, share: rawCanary.share } : undefined;
  if (rawCanary !== undefined && canary === undefined) issues.push("assignment canary must be {policy, share in [0,1]}");
  if (issues.length > 0) throw new CagePolicyError(issues);
  return { schema: CAGE_POLICY_ASSIGNMENT_SCHEMA, default: input.default as string, rules, ...(canary === undefined ? {} : { canary }) };
}
const within = (root: string, candidate: string): boolean => {
  const suffix = relative(root, candidate);
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
};
/** Refuse a file a lane could write: inside a lane-writable root, group/other writable, or owned
 * by another account. Symlinks are resolved before every check. */
export function readCagePolicyAssignment(path: string, options: CagePolicyReadOptions): CagePolicyAssignment {
  let real: string;
  try { real = realpathSync(path); } catch (error) { throw new CagePolicyError([`cannot resolve cage policy assignment ${path}: ${(error as Error).message}`]); }
  for (const root of options.laneWritableRoots) {
    let realRoot: string;
    try { realRoot = realpathSync(root); } catch { realRoot = resolve(root); }
    if (within(realRoot, real)) throw new CagePolicyError([`refusing cage policy assignment inside a lane-writable root: ${real} (a lane can write ${realRoot})`]);
  }
  const stats = statSync(real);
  if (stats.mode & 0o022) throw new CagePolicyError([`refusing write-shared cage policy assignment ${real}: mode 0o${(stats.mode & 0o777).toString(8)} lets a lane write it`]);
  const owner = options.ownerUid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  if (owner !== undefined && stats.uid !== owner && stats.uid !== 0) throw new CagePolicyError([`refusing cage policy assignment owned by uid ${stats.uid}: expected ${owner} or a root owner`]);
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(real, "utf8")); } catch (error) { throw new CagePolicyError([`cannot read cage policy assignment ${real}: ${(error as Error).message}`]); }
  return validateCagePolicyAssignment(parsed);
}
/** Resolve a lane policy and stamp it. `request` is a conductor's ask: only a stricter one is honoured. */
export function resolveCagePolicy(options: { assignment: CagePolicyAssignment; catalog?: CagePolicyCatalog; conductor?: string; engine?: string; request?: string | CagePolicyDocument; random?: () => number }): CagePolicyResolution {
  const catalog: CagePolicyCatalog = { ...CAGE_BUILTIN_POLICIES, ...(options.catalog ?? {}) };
  const policyFor = (name: string): CagePolicyDocument => {
    const found = catalog[name];
    if (!found) throw new CagePolicyError([`unknown cage policy: ${name}`]);
    return found;
  };
  const identity: Record<string, string | undefined> = { conductor: options.conductor, engine: options.engine };
  const rule = options.assignment.rules.find((candidate) => MATCH_KEYS.every((key) => candidate.match[key] === undefined || candidate.match[key] === identity[key]));
  const { canary } = options.assignment;
  const drawn = canary !== undefined && (options.random ?? Math.random)() < canary.share;
  const assigned = policyFor(rule ? rule.policy : drawn && canary !== undefined ? canary.policy : options.assignment.default);
  const source: CagePolicyResolution["source"] = rule ? "operator-rule" : drawn ? "canary" : "default";
  const request = options.request === undefined ? undefined : typeof options.request === "string" ? policyFor(options.request) : validateCagePolicy(options.request);
  if (request && !isAtLeastAsStrict(request.controls, assigned.controls)) throw new CagePolicyError([`refusing a looser policy request: ${request.name}@${request.version} is not at least as strict as the assigned ${assigned.name}@${assigned.version}`]);
  const applied = request ?? assigned;
  return { source, policy: applied, stamp: stampCagePolicy(applied) };
}
