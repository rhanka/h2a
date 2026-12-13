import { lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readProtectedOperatorFile } from "./cli-upgrade-policy-file.js";
import { isPathUnderPrefix, resolveXdgConfigHome, safeRealpath, trustConductorsPath, writeFileAtomicPrivate, type TrustOwnerAlert } from "./onboarding-core.js";
import { MIN_LEASE_SECONDS } from "./trust-roles.js";

export const TRUST_POLICY_SCHEMA = "h2a.trust-policy.v1" as const;
export const MAX_LEASE_SECONDS = 31_536_000;
export const TRUST_POLICY_PROFILES = ["codex", "muse", "claude", "vibe", "agy"] as const;
export type TrustPolicyProfile = (typeof TRUST_POLICY_PROFILES)[number];
export type TrustPolicyDenyConductors = { readonly instances?: readonly string[]; readonly conductorNames?: readonly string[]; readonly workspaces?: readonly string[] };
export interface TrustPolicyDocument { readonly schema: typeof TRUST_POLICY_SCHEMA; readonly enabled: boolean; readonly allowedProfiles: readonly TrustPolicyProfile[]; readonly denyProfiles: readonly TrustPolicyProfile[]; readonly denyConductors: TrustPolicyDenyConductors; readonly denyPaths: readonly string[]; readonly defaultLeaseSeconds: number; readonly maxLeaseSeconds: number; readonly requireOwnerPinning?: boolean; }
export type TrustPolicyLoadOptions = { readonly env?: Readonly<Record<string, string | undefined>> | undefined; readonly operatorConfig?: unknown; readonly laneWritableRoots?: readonly string[] | undefined; readonly workspaceReal?: string | undefined; readonly targetReal?: string | undefined; readonly cwd?: string | undefined; readonly ownerUid?: number | undefined };
export type TrustPolicyLoadResult = { readonly policy: TrustPolicyDocument; readonly source: "base" | "file" | "fail-closed"; readonly path: string; readonly explicitPath: boolean; readonly alert?: TrustOwnerAlert };
export type TrustPolicySetOptions = { readonly profiles?: string | undefined; readonly denyProfile?: readonly string[] | undefined; readonly denyConductor?: readonly string[] | undefined; readonly allowConductor?: readonly string[] | undefined; readonly denyPath?: readonly string[] | undefined; readonly defaultTtl?: string | undefined; readonly maxTtl?: string | undefined; readonly reset?: boolean | undefined };
export type TrustPolicyEvaluation = { readonly allowed: true } | { readonly allowed: false; readonly code: "trust-policy-disabled" | "trust-profile-denied" | "trust-conductor-denied" | "trust-path-denied"; readonly reason: string };
export const TRUST_POLICY_BASE: Readonly<TrustPolicyDocument> = Object.freeze({ schema: TRUST_POLICY_SCHEMA, enabled: true, allowedProfiles: Object.freeze([...TRUST_POLICY_PROFILES]), denyProfiles: Object.freeze([]), denyConductors: Object.freeze({}), denyPaths: Object.freeze([]), defaultLeaseSeconds: 604_800, maxLeaseSeconds: 2_592_000, requireOwnerPinning: false });
const FAIL_CLOSED: Readonly<TrustPolicyDocument> = Object.freeze({ ...TRUST_POLICY_BASE, enabled: false, allowedProfiles: Object.freeze([]) });
const TOP_KEYS = new Set(["schema", "enabled", "allowedProfiles", "denyProfiles", "denyConductors", "denyPaths", "defaultLeaseSeconds", "maxLeaseSeconds", "requireOwnerPinning"]), DC_KEYS = new Set(["instances", "conductorNames", "workspaces"]);
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const norm = (p: string): string => safeRealpath(p) ?? resolve(p);
const within = (root: string, target: string): boolean => { const s = relative(root, target); return s !== ".." && !s.startsWith(`..${sep}`) && !isAbsolute(s); };
export const defaultTrustPolicyPath = (env: Readonly<Record<string, string | undefined>> = process.env): string => join(resolveXdgConfigHome(env), "sentropic", "h2a", "trust-policy.json");
export function collectExistingLaneWritableRoots(candidates: readonly string[], policyPath: string): { existing: string[]; lexicalRejected?: string } {
  const existing: string[] = [], target = resolve(policyPath);
  for (const raw of new Set(candidates.filter(Boolean))) { const abs = resolve(raw); try { lstatSync(abs); existing.push(abs); } catch { if (within(abs, target)) return { existing, lexicalRejected: raw }; } }
  return { existing };
}
const laneCandidates = (o: TrustPolicyLoadOptions) => { const e = o.env ?? process.env, fallbackCwd = o.cwd ?? (o.workspaceReal || o.targetReal ? undefined : process.cwd()); return [...(o.laneWritableRoots ?? []), o.workspaceReal, o.targetReal, ...(o.laneWritableRoots === undefined ? [fallbackCwd, tmpdir(), "/tmp", e["TMPDIR"], e["H2A_SESSION_SCRATCHPAD"], e["H2A_CAGE_DIR"]] : [o.cwd])].filter((x): x is string => Boolean(x)); };
const needsProtectedRead = (p: string): boolean => { try { lstatSync(p); return true; } catch { for (let c = dirname(resolve(p)); c !== dirname(c); c = dirname(c)) { try { if (lstatSync(c).isSymbolicLink()) return true; } catch {} } return false; } };
const readProtected = (path: string, opts: TrustPolicyLoadOptions) => {
  const r = collectExistingLaneWritableRoots(laneCandidates(opts), path);
  if (r.lexicalRejected || r.existing.some((root) => within(root, resolve(path)))) return { kind: "untrusted" as const, detail: `policy path inside lane-writable root ${r.lexicalRejected ?? path}` };
  return needsProtectedRead(path) ? readProtectedOperatorFile(path, { laneWritableRoots: r.existing, ...(opts.ownerUid !== undefined ? { ownerUid: opts.ownerUid } : {}) }, 65_536) : { kind: "missing" as const, detail: `missing: ${path}` };
};
const checkArr = (v: unknown, label: string, prof = false): string[] | string => !Array.isArray(v) || !v.every((x): x is string => typeof x === "string" && x.length > 0) ? `${label} must be string[]` : prof && (!v.every((x) => (TRUST_POLICY_PROFILES as readonly string[]).includes(x)) || new Set(v).size !== v.length) ? `${label} invalid profiles` : [...new Set(v)];
export function validateTrustPolicyDocument(input: unknown): { ok: true; policy: TrustPolicyDocument } | { ok: false; reason: string } {
  if (!isPlain(input) || Reflect.ownKeys(input).some((k) => typeof k !== "string" || !TOP_KEYS.has(k)) || input["schema"] !== TRUST_POLICY_SCHEMA || typeof input["enabled"] !== "boolean") return { ok: false, reason: "invalid schema, enabled, or unknown field" };
  const allowed = checkArr(input["allowedProfiles"], "allowedProfiles", true), denied = input["denyProfiles"] === undefined ? [] : checkArr(input["denyProfiles"], "denyProfiles", true), paths = input["denyPaths"] === undefined ? [] : checkArr(input["denyPaths"], "denyPaths");
  if (typeof allowed === "string" || typeof denied === "string" || typeof paths === "string") return { ok: false, reason: typeof allowed === "string" ? allowed : typeof denied === "string" ? denied : paths as string };
  if (paths.some((p) => !isAbsolute(p) || p.split(sep).includes(".."))) return { ok: false, reason: "denyPaths must be absolute without .." };
  const dcRaw = input["denyConductors"] ?? {}, denyConductors: Record<string, string[]> = {};
  if (!isPlain(dcRaw) || Reflect.ownKeys(dcRaw).some((k) => typeof k !== "string" || !DC_KEYS.has(k))) return { ok: false, reason: "invalid denyConductors" };
  for (const k of DC_KEYS) if (dcRaw[k] !== undefined) { const a = checkArr(dcRaw[k], `denyConductors.${k}`); if (typeof a === "string") return { ok: false, reason: a }; denyConductors[k] = a; }
  const defTtl = input["defaultLeaseSeconds"] ?? TRUST_POLICY_BASE.defaultLeaseSeconds, maxTtl = input["maxLeaseSeconds"] ?? TRUST_POLICY_BASE.maxLeaseSeconds, pin = input["requireOwnerPinning"] ?? false;
  if (!Number.isSafeInteger(defTtl) || !Number.isSafeInteger(maxTtl) || (defTtl as number) < MIN_LEASE_SECONDS || (maxTtl as number) < (defTtl as number) || (maxTtl as number) > MAX_LEASE_SECONDS || typeof pin !== "boolean") return { ok: false, reason: "invalid lease TTL bounds" };
  return { ok: true, policy: { schema: TRUST_POLICY_SCHEMA, enabled: input["enabled"], allowedProfiles: allowed as TrustPolicyProfile[], denyProfiles: denied as TrustPolicyProfile[], denyConductors, denyPaths: paths, defaultLeaseSeconds: defTtl as number, maxLeaseSeconds: maxTtl as number, requireOwnerPinning: pin } };
}
const failClosed = (path: string, explicitPath: boolean, message: string): TrustPolicyLoadResult => ({ policy: FAIL_CLOSED, source: "fail-closed", path, explicitPath, alert: { id: "trust-policy-untrusted", severity: "error", kind: "trust-config-unreadable", cli: "agy", path, message } });
export function resolveTrustPolicyLocation(opts: TrustPolicyLoadOptions = {}): { ok: true; path: string; explicitPath: boolean } | { ok: false; result: TrustPolicyLoadResult } {
  const env = opts.env ?? process.env, defPath = defaultTrustPolicyPath(env);
  let cfg: unknown = opts.operatorConfig;
  if (cfg === undefined) {
    const cr = readProtected(join(resolveXdgConfigHome(env), "sentropic", "h2a", "config.json"), opts);
    if (cr.kind === "untrusted") return { ok: false, result: failClosed(defPath, false, cr.detail) };
    if (cr.kind === "file") { try { cfg = JSON.parse(cr.text); } catch { return { ok: false, result: failClosed(defPath, false, "invalid operator config JSON") }; } if (!isPlain(cfg)) return { ok: false, result: failClosed(defPath, false, "operator config must be an object") }; }
  }
  const tp = isPlain(cfg) ? cfg["trustPolicy"] : undefined;
  if (tp === undefined) return { ok: true, path: defPath, explicitPath: false };
  if (!isPlain(tp)) return { ok: false, result: failClosed(defPath, true, "trustPolicy config must be an object") };
  if (tp["path"] === undefined) return { ok: true, path: defPath, explicitPath: false };
  return typeof tp["path"] === "string" && tp["path"].trim() ? { ok: true, path: tp["path"], explicitPath: true } : { ok: false, result: failClosed(defPath, true, "trustPolicy.path must be non-empty") };
}
export function loadTrustPolicy(opts: TrustPolicyLoadOptions = {}): TrustPolicyLoadResult {
  const env = opts.env ?? process.env, loc = resolveTrustPolicyLocation(opts);
  if (!loc.ok) return loc.result;
  const read = readProtected(loc.path, opts);
  if (read.kind === "untrusted") return failClosed(loc.path, loc.explicitPath, read.detail);
  if (read.kind === "missing" && loc.explicitPath) return failClosed(loc.path, true, `missing explicit trust policy: ${loc.path}`);
  let policy: TrustPolicyDocument = TRUST_POLICY_BASE, source: "base" | "file" = "base";
  if (read.kind === "file") {
    let parsed: unknown; try { parsed = JSON.parse(read.text); } catch { return failClosed(loc.path, loc.explicitPath, "trust policy invalid JSON"); }
    const v = validateTrustPolicyDocument(parsed); if (!v.ok) return failClosed(loc.path, loc.explicitPath, v.reason);
    policy = v.policy; source = "file";
  }
  const legacy = readProtected(trustConductorsPath(env), opts);
  if (legacy.kind === "untrusted") return failClosed(loc.path, loc.explicitPath, legacy.detail);
  if (legacy.kind === "file") {
    const latest = new Map<string, { instance?: string; conductorName?: string; revoked?: boolean }>();
    for (const line of legacy.text.split(/\r?\n/).filter((l) => l.trim())) {
      let r: unknown; try { r = JSON.parse(line); } catch { return failClosed(loc.path, loc.explicitPath, "corrupt trust-conductors.jsonl"); }
      if (!isPlain(r) || (r["instance"] === undefined && r["conductorName"] === undefined) || typeof r["workspaceReal"] !== "string") return failClosed(loc.path, loc.explicitPath, "invalid record in trust-conductors.jsonl");
      latest.set(`${typeof r["conductorName"] === "string" ? `n:${r["conductorName"]}` : `i:${String(r["instance"])}`}\0${norm(r["workspaceReal"])}`, r as { instance?: string; conductorName?: string; revoked?: boolean });
    }
    if (source === "base") {
      const inst = new Set(policy.denyConductors.instances ?? []), names = new Set(policy.denyConductors.conductorNames ?? []);
      for (const r of latest.values()) if (r.revoked === true) { if (r.instance) inst.add(r.instance); if (r.conductorName) names.add(r.conductorName); }
      policy = { ...policy, denyConductors: { ...policy.denyConductors, ...(inst.size ? { instances: [...inst] } : {}), ...(names.size ? { conductorNames: [...names] } : {}) } };
    }
  }
  return { policy, source, path: loc.path, explicitPath: loc.explicitPath };
}
export function evaluateTrustPolicy(policy: TrustPolicyDocument, target: { readonly profile: TrustPolicyProfile; readonly targetReal: string; readonly instance?: string | undefined; readonly conductorName?: string | undefined; readonly workspaceReal?: string | undefined }): TrustPolicyEvaluation {
  if (!policy.enabled) return { allowed: false, code: "trust-policy-disabled", reason: "trust policy is disabled (kill switch active)" };
  if (policy.denyProfiles.includes(target.profile) || !policy.allowedProfiles.includes(target.profile)) return { allowed: false, code: "trust-profile-denied", reason: `profile ${target.profile} is denied by trust policy` };
  const dc = policy.denyConductors;
  if ((target.instance && dc.instances?.includes(target.instance)) || (target.conductorName && dc.conductorNames?.includes(target.conductorName)) || (target.workspaceReal && dc.workspaces?.some((w) => norm(w) === norm(target.workspaceReal!)))) return { allowed: false, code: "trust-conductor-denied", reason: `conductor ${target.instance ?? target.conductorName ?? ""} is denied by trust policy` };
  return policy.denyPaths.some((p) => isPathUnderPrefix(norm(target.targetReal), norm(p))) ? { allowed: false, code: "trust-path-denied", reason: `path ${target.targetReal} is denied by trust policy` } : { allowed: true };
}
export function mutateTrustPolicy(action: "disable" | "enable" | "set", opts: TrustPolicySetOptions, loadOpts: TrustPolicyLoadOptions = {}): void {
  const loc = resolveTrustPolicyLocation(loadOpts), loaded = loadTrustPolicy(loadOpts);
  if (!loc.ok) throw new Error(loc.result.alert?.message ?? "invalid trust policy location");
  const roots = collectExistingLaneWritableRoots(laneCandidates(loadOpts), loc.path);
  if (roots.lexicalRejected || roots.existing.some((r) => within(r, resolve(loc.path)))) throw new Error(`refusing policy write inside lane-writable root: ${loc.path}`);
  if (action !== "disable" && !opts.reset && loaded.source === "fail-closed") throw new Error(loaded.alert?.message ?? "trust policy is corrupt; run disable or set --reset");
  const csv = (xs?: readonly string[]) => (xs ?? []).flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean), b = loaded.policy;
  const inst = new Set(b.denyConductors.instances ?? []), names = new Set(b.denyConductors.conductorNames ?? []), ws = new Set(b.denyConductors.workspaces ?? []);
  for (const id of csv(opts.denyConductor)) { inst.add(id); if (!id.includes(":")) names.add(id); }
  for (const id of csv(opts.allowConductor)) { inst.delete(id); names.delete(id); ws.delete(id); }
  const next: unknown = action === "disable" ? { ...(loaded.source === "file" ? b : loaded.source === "fail-closed" ? { ...TRUST_POLICY_BASE, allowedProfiles: [] } : TRUST_POLICY_BASE), enabled: false }
    : action === "enable" ? { ...b, enabled: true } : opts.reset ? TRUST_POLICY_BASE
    : { ...b, ...(opts.profiles !== undefined ? { allowedProfiles: csv([opts.profiles]) } : {}), ...(opts.denyProfile?.length ? { denyProfiles: [...new Set([...b.denyProfiles, ...csv(opts.denyProfile)])] } : {}), ...(opts.denyPath?.length ? { denyPaths: [...new Set([...b.denyPaths, ...csv(opts.denyPath).map((p) => isAbsolute(p) ? norm(p) : p)])] } : {}), ...(opts.defaultTtl !== undefined ? { defaultLeaseSeconds: Number(opts.defaultTtl) } : {}), ...(opts.maxTtl !== undefined ? { maxLeaseSeconds: Number(opts.maxTtl) } : {}), denyConductors: { ...(inst.size ? { instances: [...inst] } : {}), ...(names.size ? { conductorNames: [...names] } : {}), ...(ws.size ? { workspaces: [...ws] } : {}) } };
  const v = validateTrustPolicyDocument(next); if (!v.ok) throw new Error(v.reason);
  writeFileAtomicPrivate(loc.path, `${JSON.stringify(v.policy, null, 2)}\n`);
}
