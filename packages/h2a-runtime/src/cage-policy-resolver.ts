import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { CAGE_CONTROL_NAMES, CagePolicyError, isAtLeastAsStrict, validateCagePolicy, type CagePolicyDocument } from "./cage-policy.js";
import { CAGE_BUILTIN_POLICIES, freezeCagePolicy } from "./cage-policies.js";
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
export function stampCagePolicy(policy: CagePolicyDocument): CagePolicyStamp {
  const controls = Object.fromEntries(Object.entries(policy.controls).sort(([a], [b]) => (a < b ? -1 : 1)));
  const canonical = JSON.stringify([policy.schema, policy.name, policy.version, policy.extends ?? null, controls, policy.relayAllow ?? null]);
  return { name: policy.name, version: policy.version, contentHash: createHash("sha256").update(canonical).digest("hex") };
}
export function assignmentPath(env: Record<string, string | undefined>, config: unknown): string {
  const settings = isRecord(config) ? config[CAGE_POLICY_CONFIG_KEY] : undefined;
  const fromConfig = isRecord(settings) && typeof settings.assignment === "string" ? settings.assignment : undefined;
  const configured = env[CAGE_POLICY_ASSIGNMENT_ENV] || fromConfig;
  if (!configured) throw new CagePolicyError([`no cage policy assignment path: set ${CAGE_POLICY_ASSIGNMENT_ENV} or ${CAGE_POLICY_CONFIG_KEY}.assignment`]);
  if (!isAbsolute(configured)) throw new CagePolicyError([`cage policy assignment path must be absolute: ${configured}`]);
  return configured;
}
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
export function readCagePolicyAssignment(path: string, options: CagePolicyReadOptions): CagePolicyAssignment {
  if (path.split(sep).includes("..")) throw new CagePolicyError([`parent traversal in cage policy assignment: ${path}`]);
  const file = resolve(path);
  const roots = options.laneWritableRoots.flatMap((root) => {
    try { return [resolve(root), realpathSync(root)]; } catch { return [resolve(root)]; }
  });
  if (roots.some((root) => within(root, file))) throw new CagePolicyError([`refusing cage policy assignment inside a lane-writable root: ${file}`]);
  if (!constants.O_NOFOLLOW) throw new CagePolicyError(["opening cage policy assignments without following symbolic links is unavailable"]);
  let fd: number | undefined;
  try {
    let directory = parse(file).root;
    for (const component of ["", ...relative(directory, dirname(file)).split(sep).filter(Boolean)]) {
      directory = join(directory, component);
      const stats = lstatSync(directory);
      if (!stats.isDirectory()) throw new CagePolicyError([`assignment ancestor must be a directory without symbolic links: ${directory}`]);
      if (stats.mode & 0o022) throw new CagePolicyError([`refusing write-shared assignment directory: ${directory}`]);
    }
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new CagePolicyError([`assignment must be a regular file: ${file}`]);
    if (stats.mode & 0o022) throw new CagePolicyError([`refusing write-shared cage policy assignment: ${file}`]);
    const owner = options.ownerUid ?? process.getuid?.();
    if (owner !== undefined && stats.uid !== owner && stats.uid !== 0) throw new CagePolicyError([`refusing cage policy assignment owned by uid ${stats.uid}: expected ${owner} or root`]);
    return validateCagePolicyAssignment(JSON.parse(readFileSync(fd, "utf8")));
  } catch (error) {
    if (error instanceof CagePolicyError) throw error;
    throw new CagePolicyError([`cannot ${fd === undefined ? "resolve" : "read"} cage policy assignment ${file}: ${(error as Error).message}`]);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
function effectivePolicy(input: CagePolicyDocument): CagePolicyDocument {
  const policy = validateCagePolicy(input);
  if (policy.extends || CAGE_CONTROL_NAMES.some((control) => !Object.hasOwn(policy.controls, control))) throw new CagePolicyError([`policy ${policy.name} must be complete and materialized`]);
  return freezeCagePolicy(policy);
}
/** The operator mints and retains `laneId` independently of conductor inputs. */
export function resolveCagePolicy(options: { assignment: CagePolicyAssignment; catalog?: CagePolicyCatalog; conductor?: string; engine?: string; request?: string | CagePolicyDocument; laneId?: string }): CagePolicyResolution {
  const catalog = new Map(Object.entries(CAGE_BUILTIN_POLICIES));
  for (const [name, document] of Object.entries(options.catalog ?? {})) {
    if (catalog.has(name)) throw new CagePolicyError([`catalog cannot override built-in policy: ${name}`]);
    catalog.set(name, effectivePolicy(document));
  }
  const policyFor = (name: string): CagePolicyDocument => {
    const found = catalog.get(name);
    if (!found) throw new CagePolicyError([`unknown cage policy: ${name}`]);
    return found;
  };
  const identity: Record<string, string | undefined> = { conductor: options.conductor, engine: options.engine };
  const rule = options.assignment.rules.find((candidate) => MATCH_KEYS.every((key) => candidate.match[key] === undefined || candidate.match[key] === identity[key]));
  const { canary } = options.assignment;
  if (!rule && canary && !options.laneId) throw new CagePolicyError(["canary requires a trusted lane id"]);
  const drawn = !rule && canary !== undefined && createHash("sha256").update(options.laneId!).digest().readUInt32BE() / 2 ** 32 < canary.share;
  const assigned = policyFor(rule ? rule.policy : drawn && canary !== undefined ? canary.policy : options.assignment.default);
  const source: CagePolicyResolution["source"] = rule ? "operator-rule" : drawn ? "canary" : "default";
  const request = options.request === undefined ? undefined : typeof options.request === "string" ? policyFor(options.request) : effectivePolicy(options.request);
  const extendsRelayAllow = request?.controls.network === "relay" && assigned.controls.network === "relay"
    && request.relayAllow!.some((host) => !assigned.relayAllow!.includes(host));
  if (request && (extendsRelayAllow || !isAtLeastAsStrict(request.controls, assigned.controls))) throw new CagePolicyError([`refusing a looser policy request: ${request.name}@${request.version} against ${assigned.name}@${assigned.version}`]);
  const applied = request ?? assigned;
  return { source, policy: applied, stamp: stampCagePolicy(applied) };
}
