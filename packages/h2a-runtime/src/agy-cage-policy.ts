import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { assertAgentLaunchPrompt } from "./agent-launch-args.js";
import { readProtectedOperatorFile } from "./cli-upgrade-policy-file.js";
import { GEMINI_4_HYDROGEN_HIGH, GEMINI_4_NEON_HIGH, resolveGatewayModelAlias } from "./gateway-model-catalog/model-catalog.js";
import { findEnclosingGitRoot, isPathUnderPrefix, resolveXdgConfigHome, runScrubbedGitSync, safeRealpath } from "./onboarding-core.js";
import { collectExistingLaneWritableRoots } from "./trust-policy.js";

export const AGY_CAGE_BACKEND = "agy-cage-v1" as const;
export const AGY_CAGE_MODELS = ["gemini-4-hydrogen-high", "gemini-4-neon-high"] as const;
export type AgyCageModel = (typeof AGY_CAGE_MODELS)[number];
export type AgyCagePolicyRefusalCode = "agy-cage-disabled" | "agy-cage-unsupported-selector" | "agy-cage-unsupported-model" | "agy-cage-main-checkout-refused" | "agy-cage-foreign-worktree-refused";
export interface AgyCagePolicyRequest {
  readonly profile: string; readonly activity: string; readonly headless: boolean; readonly model?: string; readonly effort?: string;
  readonly laneName: string; readonly brief: string; readonly conductor: string; readonly worktree: string;
}
export interface AgyCageWorktreeFacts {
  readonly worktree: string; readonly repoRoot: string; readonly gitCommonDir: string;
  readonly conductorCommonDir: string; readonly isMainCheckout: boolean; readonly isLinkedWorktree: boolean;
}
export interface AgyCagePolicyDeps {
  readonly platform?: NodeJS.Platform; readonly env?: Readonly<Record<string, string | undefined>>;
  readonly operatorConfig?: unknown; readonly ownerUid?: number; readonly laneWritableRoots?: readonly string[];
  readonly conductorRepo?: string; readonly registeredWorktrees?: ReadonlySet<string> | readonly string[];
  readonly inspectWorktree?: (worktree: string, conductorRepo: string) => AgyCageWorktreeFacts | undefined;
}
export type AgyCagePolicyDecision =
  | { readonly allowed: true; readonly backend: typeof AGY_CAGE_BACKEND; readonly model: AgyCageModel; readonly conductor: string; readonly laneName: string; readonly brief: string; readonly worktree: string; readonly repoRoot: string; readonly gitCommonDir: string }
  | { readonly allowed: false; readonly code: AgyCagePolicyRefusalCode; readonly reason: string };
const LANE_RE = /^[A-Za-z0-9_-]{1,64}$/, CONDUCTOR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BAD_PATH_RE = /[*?\[\]{}\\\x00-\x1f\x7f]/, OS_TMP_RE = /^\/(?:private\/)?(?:tmp|var\/tmp)(?:\/|$)/;
const ALLOWED_MODELS = new Set<string>(AGY_CAGE_MODELS);
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const fail = (code: AgyCagePolicyRefusalCode, reason: string): Extract<AgyCagePolicyDecision, { allowed: false }> => ({ allowed: false, code, reason });
const exactPath = (p: unknown): p is string => typeof p === "string" && isAbsolute(p) && resolve(p) === p && !BAD_PATH_RE.test(p) && safeRealpath(p) === p && p !== "/" && p !== safeRealpath(homedir()) && !OS_TMP_RE.test(p);

/** Resolve Hydrogen/Neon strictly to gemini-4-hydrogen-high or gemini-4-neon-high. */
export function resolveAgyCageModel(model?: string, effort?: string): AgyCageModel | undefined {
  if (typeof model !== "string" || !model.trim() || (effort !== undefined && effort !== "high")) return undefined;
  const resolved = resolveGatewayModelAlias(model) ?? model.trim();
  return ALLOWED_MODELS.has(resolved) ? (resolved as AgyCageModel) : undefined;
}

export function loadAgyCageHostConfig(worktree: string, deps: Pick<AgyCagePolicyDeps, "operatorConfig" | "env" | "ownerUid" | "laneWritableRoots" | "conductorRepo"> = {}): { config: Record<string, unknown> } | { decision: Extract<AgyCagePolicyDecision, { allowed: false }> } {
  if (deps.operatorConfig !== undefined) return isPlain(deps.operatorConfig) ? { config: deps.operatorConfig } : { decision: fail("agy-cage-disabled", "invalid host config") };
  const env = deps.env ?? process.env, cfgPath = join(resolveXdgConfigHome(env), "sentropic", "h2a", "config.json");
  const cands = deps.laneWritableRoots ?? [worktree, deps.conductorRepo, "/tmp", "/var/tmp", env["H2A_CAGE_DIR"], env["H2A_LANE_WORKTREE"]].filter((x): x is string => typeof x === "string" && x.length > 0);
  const roots = collectExistingLaneWritableRoots(cands, cfgPath);
  if (roots.lexicalRejected) return { decision: fail("agy-cage-disabled", `host config inside lane-writable root ${roots.lexicalRejected}`) };
  const read = readProtectedOperatorFile(cfgPath, { laneWritableRoots: roots.existing, allowUnmappedRootUserns: true, ...(deps.ownerUid !== undefined ? { ownerUid: deps.ownerUid } : {}) }, 65_536);
  if (read.kind === "untrusted" || read.kind === "missing") return { decision: fail("agy-cage-disabled", read.kind === "untrusted" ? read.detail : "agyBuildBackend is disabled by default") };
  try { const p = JSON.parse(read.text); return isPlain(p) ? { config: p } : { decision: fail("agy-cage-disabled", "invalid host config") }; }
  catch { return { decision: fail("agy-cage-disabled", "invalid host config JSON") }; }
}
export function shouldUseAgyCage(req: { profile: string; role?: string | undefined; headless: boolean; model?: string | undefined; effort?: string | undefined; worktree: string }, deps: Pick<AgyCagePolicyDeps, "platform" | "env" | "operatorConfig" | "ownerUid" | "laneWritableRoots"> = {}): boolean {
  if ((deps.platform ?? process.platform) !== "linux" || req.profile !== "agy" || req.role !== "build" || !req.headless || !resolveAgyCageModel(req.model, req.effort)) return false;
  const host = loadAgyCageHostConfig(req.worktree, deps);
  return !("decision" in host) && host.config["agyBuildBackend"] === AGY_CAGE_BACKEND;
}

function defaultInspectWorktree(worktree: string, conductorRepo: string, env: Readonly<Record<string, string | undefined>>): AgyCageWorktreeFacts | undefined {
  try {
    const condRev = runScrubbedGitSync(conductorRepo, ["rev-parse", "--path-format=absolute", "--git-common-dir"], env);
    const conductorCommonDir = condRev.status === 0 ? safeRealpath(condRev.stdout.trim()) : undefined;
    const dotGit = join(worktree, ".git"), st = lstatSync(dotGit);
    if (!conductorCommonDir || !lstatSync(worktree).isDirectory() || (!st.isDirectory() && !st.isFile())) return undefined;
    const rev = runScrubbedGitSync(worktree, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--absolute-git-dir"], env);
    if (rev.status !== 0) return undefined;
    const [top, gitCommonDir, gitDir] = rev.stdout.replace(/\n$/, "").split("\n").map((s) => safeRealpath(s));
    if (top !== worktree || !gitCommonDir || !gitDir) return undefined;
    if (st.isDirectory() || gitDir === gitCommonDir) return gitCommonDir === conductorCommonDir ? { worktree, repoRoot: worktree, gitCommonDir, conductorCommonDir, isMainCheckout: true, isLinkedWorktree: false } : undefined;
    const backlink = readFileSync(join(gitDir, "gitdir"), "utf8").replace(/\n$/, "");
    if (dirname(gitDir) !== join(gitCommonDir, "worktrees") || safeRealpath(resolve(gitDir, backlink)) !== dotGit) return undefined;
    const wt = runScrubbedGitSync(worktree, ["worktree", "list", "--porcelain", "-z"], env);
    if (wt.status !== 0) return undefined;
    const list = wt.stdout.split("\0\0").filter(Boolean).map((r) => safeRealpath(r.split("\0")[0]!.slice("worktree ".length)));
    const mainRoot = list[0], enc = findEnclosingGitRoot(dirname(worktree));
    if (!mainRoot) return undefined;
    if (worktree === mainRoot) return { worktree, repoRoot: mainRoot, gitCommonDir, conductorCommonDir, isMainCheckout: true, isLinkedWorktree: false };
    if (!list.slice(1).includes(worktree) || (enc && enc !== mainRoot)) return undefined;
    return { worktree, repoRoot: mainRoot, gitCommonDir, conductorCommonDir, isMainCheckout: false, isLinkedWorktree: true };
  } catch { return undefined; }
}

/** Evaluate AGY-CAGE-01 C1 policy: opt-in, selector, model allowlist, and ownership. */
export function evaluateAgyCagePolicy(request: AgyCagePolicyRequest, deps: AgyCagePolicyDeps = {}): AgyCagePolicyDecision {
  if (!isPlain(request) || Object.hasOwn(request, "agyBuildBackend")) return fail("agy-cage-disabled", "agyBuildBackend cannot be supplied by request");
  const host = loadAgyCageHostConfig(request.worktree, deps);
  if ("decision" in host) return host.decision;
  const cfg = host.config;
  if (cfg["agyBuildBackend"] !== AGY_CAGE_BACKEND) return fail("agy-cage-disabled", "agyBuildBackend is disabled by default");
  if ((deps.platform ?? process.platform) !== "linux" || request.profile !== "agy" || request.activity !== "BUILD" || request.headless !== true ||
      typeof request.laneName !== "string" || !LANE_RE.test(request.laneName) || typeof request.conductor !== "string" || !CONDUCTOR_RE.test(request.conductor)) {
    return fail("agy-cage-unsupported-selector", "agy-cage-v1 supports only Linux headless agy BUILD lanes");
  }
  try { if (typeof request.brief !== "string") throw new Error("agent launch prompt must be a string"); assertAgentLaunchPrompt(request.brief); } catch (e) { return fail("agy-cage-unsupported-selector", (e as Error).message); }
  const model = resolveAgyCageModel(request.model, request.effort);
  if (!model) return fail("agy-cage-unsupported-model", `agy-cage-v1 permits only ${GEMINI_4_HYDROGEN_HIGH} and ${GEMINI_4_NEON_HIGH}`);
  const roots = cfg["conductorRoots"], rawReg = cfg["registeredWorktrees"];
  if (!isPlain(roots) || !Object.hasOwn(roots, request.conductor) || !Array.isArray(rawReg) || !rawReg.every((p) => typeof p === "string")) {
    return fail("agy-cage-foreign-worktree-refused", "missing or invalid conductorRoots or registeredWorktrees configuration");
  }
  const conductorRepo = roots[request.conductor];
  if (!exactPath(conductorRepo) || (deps.conductorRepo !== undefined && safeRealpath(deps.conductorRepo) !== conductorRepo) || !exactPath(request.worktree)) {
    return fail("agy-cage-foreign-worktree-refused", "worktree or conductor repository path is invalid or unregistered");
  }
  const facts = (deps.inspectWorktree ?? ((w, c) => defaultInspectWorktree(w, c, deps.env ?? process.env)))(request.worktree, conductorRepo);
  if (!facts) return fail("agy-cage-foreign-worktree-refused", "worktree is not a registered linked Git worktree");
  if (facts.isMainCheckout) return fail("agy-cage-main-checkout-refused", "primary repository checkout is refused");
  const cfgReg = new Set(rawReg.filter((p) => exactPath(p)));
  const depsReg = deps.registeredWorktrees ? new Set([...deps.registeredWorktrees].filter((p) => exactPath(p))) : undefined;
  if (!facts.isLinkedWorktree || facts.worktree !== request.worktree || facts.gitCommonDir !== facts.conductorCommonDir ||
      !isPathUnderPrefix(request.worktree, conductorRepo) || !isPathUnderPrefix(request.worktree, facts.repoRoot) ||
      !cfgReg.has(request.worktree) || (depsReg !== undefined && !depsReg.has(request.worktree))) {
    return fail("agy-cage-foreign-worktree-refused", "worktree does not belong to the requesting conductor repository");
  }
  return { allowed: true, backend: AGY_CAGE_BACKEND, model, conductor: request.conductor, laneName: request.laneName,
    brief: request.brief, worktree: request.worktree, repoRoot: facts.repoRoot, gitCommonDir: facts.gitCommonDir };
}
