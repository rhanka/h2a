export const EXCLUSIVE_HOST_POLICY_SCHEMA = "h2a.exclusive-host-policy.v1" as const;
export const EXCLUSIVE_HOST_PROOF_SCHEMA = "h2a.exclusive-host-proof.v1" as const;
export const HOST_HEADER_KEYS = ["hostId", "generation", "policyId", "authorityId", "verifierId",
  "verifierDigest"] as const;
export const EXCLUSIVITY_CHECKPOINTS = ["boot", "reservation", "go"] as const;
const E = {
  mgrKind: ["system-systemd", "user-systemd"],
  surface: ["legacy-conductor", "runtime-entry", "scheduled-execution", "job-service",
    "test-stack-writer", "container-service"],
  expMgr: ["enforced", "verified-absent"],
  obsMgr: ["enforced", "verified-absent", "degraded", "unmanaged", "inaccessible", "unknown"],
  expPrin: ["authorized-runtime", "execution-account", "disabled", "verified-absent"],
  obsPrin: ["authorized-runtime", "execution-account", "disabled", "verified-absent", "capable", "unknown"],
  expWr: ["disabled", "verified-absent"],
  obsWr: ["disabled", "verified-absent", "enabled", "activatable", "unknown"],
  obsRes: ["ok", "verified-absent", "inaccessible", "stale", "unsupported", "contradictory", "unknown"],
  wlClass: ["baseline", "managed-p1", "foreign", "unclassified"],
  wlState: ["parked", "running", "stopping", "unknown"],
} as const;
type Check<T = unknown> = (v: unknown) => v is T;
type Spec = Readonly<Record<string, Check>>;
type Guard<F> = F extends (v: unknown) => v is infer T ? T : never;
export type InferSpec<S extends Spec> =
  { readonly [K in keyof S as undefined extends Guard<S[K]> ? never : K]: Guard<S[K]> }
  & { readonly [K in keyof S as undefined extends Guard<S[K]> ? K : never]?: Exclude<Guard<S[K]>, undefined> };
export const closedObj = <S extends Spec>(v: unknown, spec: S): v is InferSpec<S> => typeof v === "object" && v !== null
  && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
  && Reflect.ownKeys(v).every((k) => typeof k === "string" && Object.hasOwn(spec, k))
  && Object.entries(spec).every(([k, fn]) => fn((v as Record<string, unknown>)[k]));
export const isObj = <S extends Spec>(spec: S): Check<InferSpec<S>> => (v): v is InferSpec<S> => closedObj(v, spec);
const isLit = <const T extends string>(x: T): Check<T> => (v): v is T => v === x;
export const isStr: Check<string> = (v): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v);
const isBool: Check<boolean> = (v): v is boolean => typeof v === "boolean";
export const isIn = <const T extends readonly string[]>(xs: T): Check<T[number]> =>
  (v): v is T[number] => isStr(v) && xs.includes(v);
export const isDigest: Check<string> = (v): v is string => typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v);
export const isCgroup = (v: unknown): v is string => isStr(v) && v.startsWith("/") && !v.split("/").includes("..");
export const isInt: Check<number> = (v): v is number => typeof v === "number" && Number.isSafeInteger(v);
export const isNonNeg: Check<number> = (v): v is number => isInt(v) && v >= 0;
const isWin: Check<number> = (v): v is number => isNonNeg(v) && v >= 1 && v <= 60_000;
export const opt = <T>(fn: Check<T>): Check<T | undefined> => (v): v is T | undefined => v === undefined || fn(v);
export const isArr = <T>(): Check<readonly T[]> => (v): v is readonly T[] => Array.isArray(v);
const uniqStrs = (max: number): Check<readonly string[]> => (v): v is readonly string[] =>
  Array.isArray(v) && v.length <= max && v.every(isStr) && new Set(v).size === v.length;
export const addUnique = (seen: Set<string>, keys: readonly string[]): boolean => {
  if (keys.some((k) => seen.has(k))) return false;
  for (const k of keys) seen.add(k);
  return true;
};
export const hasRunForCheckpoint = (r: { readonly runId?: string; readonly incarnation?: string }, cp: string) =>
  cp === "boot" ? r.runId === undefined && r.incarnation === undefined : isStr(r.runId) && isStr(r.incarnation);
const validObs = (o: { readonly observation: string; readonly effectiveDisposition: string }): boolean =>
  (o.observation === "verified-absent") === (o.effectiveDisposition === "verified-absent")
  && !(o.observation === "ok" && (o.effectiveDisposition === "inaccessible" || o.effectiveDisposition === "unknown"));
function parseMap<S extends Spec>(
  raw: unknown, min: number, max: number, spec: S, extra?: (o: InferSpec<S>) => boolean,
): Map<string, InferSpec<S>> | undefined {
  if (!Array.isArray(raw) || raw.length < min || raw.length > max) return undefined;
  const out = new Map<string, InferSpec<S>>();
  for (const item of raw) {
    if (!closedObj(item, spec) || (extra && !extra(item))) return undefined;
    const id = (item as Record<string, string>)["id"]!;
    if (out.has(id)) return undefined;
    out.set(id, item);
  }
  return out;
}
export const HDR_SPEC = { hostId: isStr, generation: isStr, policyId: isStr, authorityId: isStr, verifierId: isStr,
  verifierDigest: isDigest };
export const LOC_SPEC = { managerId: isStr, unitName: isStr, cgroupPath: isCgroup };
const MGR_BASE = { id: isStr, kind: isIn(E.mgrKind), lingering: isBool, policyRef: isStr };
const WR_BASE = { id: isStr, surface: isIn(E.surface), policyRef: isStr };
const obsOf = <const T extends readonly string[]>(xs: T) =>
  ({ effectiveDisposition: isIn(xs), observation: isIn(E.obsRes) });
const P_MGR = { ...MGR_BASE, expectedDisposition: isIn(E.expMgr) };
const P_PRIN = { id: isStr, policyRef: isStr, expectedDisposition: isIn(E.expPrin) };
const P_WR = { ...WR_BASE, expectedDisposition: isIn(E.expWr) };
const BASELINE = { id: isStr, managerId: isStr, unitName: isStr };
const POLICY_SPEC = { schema: isLit(EXCLUSIVE_HOST_POLICY_SCHEMA), ...HDR_SPEC, policyDigest: isDigest, maxAgeMs: isWin,
  maxCollectionMs: isWin, managers: isArr<InferSpec<typeof P_MGR>>(), principals: isArr<InferSpec<typeof P_PRIN>>(),
  writers: isArr<InferSpec<typeof P_WR>>(), baselineWorkloads: isArr<InferSpec<typeof BASELINE>>() };
const CLOCK_SPEC = { bootId: isStr, monotonicMs: isNonNeg };
const O_MGR = { ...MGR_BASE, ...obsOf(E.obsMgr) };
const O_PRIN = { id: isStr, policyRef: isStr, ...obsOf(E.obsPrin) };
const O_WR = { ...WR_BASE, ...obsOf(E.obsWr) };
const O_WL = { id: isStr, ...LOC_SPEC, classification: isIn(E.wlClass), sourcesConsistent: isBool, runId: opt(isStr),
  incarnation: opt(isStr), state: opt(isIn(E.wlState)) };
const PROOF_SPEC = { schema: isLit(EXCLUSIVE_HOST_PROOF_SCHEMA), bootId: isStr, ...HDR_SPEC, policyDigest: isDigest,
  checkpoint: isIn(EXCLUSIVITY_CHECKPOINTS), challenge: isStr, reservationRevision: isNonNeg, runId: opt(isStr),
  incarnation: opt(isStr), startedAtMonoMs: isNonNeg, collectedAtMonoMs: isNonNeg,
  enforcement: isObj({ epoch: isStr, continuous: isBool, monitoringActive: isBool }),
  inventory: isObj({ cgroupHierarchyComplete: isBool, userManagersComplete: isBool, sourcesReconciled: isBool,
    unaccountedUserManagers: uniqStrs(64) }),
  managers: isArr<InferSpec<typeof O_MGR>>(), principals: isArr<InferSpec<typeof O_PRIN>>(),
  writers: isArr<InferSpec<typeof O_WR>>(), workloads: isArr<InferSpec<typeof O_WL>>(),
  activeExternalStacks: uniqStrs(64), activeContainerJobs: uniqStrs(64) };
export type ExclusivityCheckpoint = (typeof EXCLUSIVITY_CHECKPOINTS)[number];
export type ExclusiveHostPolicyV1 = InferSpec<typeof POLICY_SPEC>;
export type RuntimeMonotonicClock = InferSpec<typeof CLOCK_SPEC>;
export type ExclusiveHostProofV1 = InferSpec<typeof PROOF_SPEC>;
export function validateExclusiveHostPolicy(raw: unknown) {
  if (!closedObj(raw, POLICY_SPEC)) return undefined;
  const mgrs = parseMap(raw.managers, 1, 64, P_MGR,
    (m) => !(m.kind === "system-systemd" && (m.lingering || m.expectedDisposition !== "enforced")));
  const prins = parseMap(raw.principals, 1, 128, P_PRIN);
  const writers = parseMap(raw.writers, E.surface.length, 128, P_WR);
  const baseline = parseMap(raw.baselineWorkloads, 0, 256, BASELINE);
  if (!mgrs || !prins || !writers || !baseline) return undefined;
  if (![...mgrs.values()].some((m) => m.kind === "system-systemd")) return undefined;
  if (![...prins.values()].some((p) => p.expectedDisposition === "authorized-runtime")) return undefined;
  if (new Set([...writers.values()].map((w) => w.surface)).size !== E.surface.length) return undefined;
  const seen = new Set<string>();
  for (const b of baseline.values()) {
    if (mgrs.get(b.managerId)?.expectedDisposition !== "enforced") return undefined;
    if (!addUnique(seen, [`${b.managerId}\0${b.unitName}`])) return undefined;
  }
  return { policy: raw, mgrs, prins, writers, baseline };
}
export const validateRuntimeClock = (raw: unknown) => (closedObj(raw, CLOCK_SPEC) ? raw : undefined);
export function validateExclusiveHostProof(raw: unknown) {
  if (!closedObj(raw, PROOF_SPEC) || !hasRunForCheckpoint(raw, raw.checkpoint)) return undefined;
  const mgrs = parseMap(raw.managers, 0, 64, O_MGR,
    (m) => !(m.kind === "system-systemd" && m.lingering) && validObs(m));
  const prins = parseMap(raw.principals, 0, 128, O_PRIN, validObs);
  const writers = parseMap(raw.writers, 0, 128, O_WR, validObs);
  const workloads = parseMap(raw.workloads, 0, 256, O_WL, (w) => w.classification === "managed-p1"
    ? w.runId !== undefined && w.incarnation !== undefined && w.state !== undefined
    : w.runId === undefined && w.incarnation === undefined && w.state === undefined);
  if (!mgrs || !prins || !writers || !workloads) return undefined;
  const seen = new Set<string>();
  for (const w of workloads.values()) {
    const m = mgrs.get(w.managerId);
    if (!m || m.observation === "verified-absent" || m.effectiveDisposition === "verified-absent") return undefined;
    const keys = [`u:${w.managerId}\0${w.unitName}`, `c:${w.cgroupPath}`];
    if (w.classification === "managed-p1") keys.push(`r:${w.runId}\0${w.incarnation}`);
    if (!addUnique(seen, keys)) return undefined;
  }
  return { proof: raw, mgrs, prins, writers, workloads };
}
