import { spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { buildAgentLaunchStdin } from "./agent-launch-args.js";
import { evaluateAgyCageAdmission, type AgyCageAdmissionDeps, type AgyCageCommandResult } from "./agy-cage-admission.js";
import { admitAgyCageRun, createAgyCageGateStore, releaseAgyCageRun, resolveAgyCageGateDir, type AgyCageGateDeps } from "./agy-cage-gate.js";
import { prepareAgyCageRun, reconcileOrphanedRuns, type AgyLifecycleDeps, type AgyOwnership } from "./agy-cage-lifecycle.js";
import type { AgyCageMaskFacts } from "./agy-cage-masks.js";
import { buildAgyCageMountPlan } from "./agy-cage-mounts.js";
import { AGY_CAGE_BACKEND, evaluateAgyCagePolicy, type AgyCagePolicyDeps } from "./agy-cage-policy.js";
import { readProtectedOperatorFile } from "./cli-upgrade-policy-file.js";
import { readLaneCentralCgroup } from "./lane-scope-adapter.js";
import { startVerifiedScope, type LaneScopeDeps } from "./lane-scope.js";
import { resolveHomeDir, resolveXdgConfigHome, safeRealpath } from "./onboarding-core.js";
import { collectExistingLaneWritableRoots } from "./trust-policy.js";
export interface AgyCageExecutionRequest {
  readonly profile: string; readonly activity: string; readonly headless: boolean; readonly model?: string; readonly effort?: string;
  readonly laneName: string; readonly brief?: string; readonly worktree: string; readonly conductor?: string; readonly runId?: string;
}
export interface AgyCageLaunchDeps {
  readonly platform?: NodeJS.Platform; readonly env?: Readonly<Record<string, string | undefined>>; readonly uid?: number;
  readonly operatorConfig?: unknown; readonly ownerUid?: number; readonly admission?: AgyCageAdmissionDeps;
  readonly policy?: Omit<AgyCagePolicyDeps, "operatorConfig" | "platform" | "env" | "ownerUid">;
  readonly gate?: AgyCageGateDeps; readonly maskFacts?: AgyCageMaskFacts; readonly scope?: LaneScopeDeps; readonly compose?: AgyLifecycleDeps["compose"];
  readonly probeBwrap?: (configuredPath?: string) => { ok: true; path: string } | { ok: false; reason: string };
  readonly probeSystemd?: (scopeDeps?: LaneScopeDeps) => { ok: true; centralCgroup: string } | { ok: false; reason: string };
  readonly probeAuthState?: (home: string) => { ok: true } | { ok: false; reason: string };
  readonly resolveAgyBinary?: (configuredPath?: string) => string | undefined;
  readonly signal?: AbortSignal; readonly signalTarget?: Pick<NodeJS.EventEmitter, "on" | "removeListener">; readonly exclusiveRunDir?: boolean;
}
export type AgyCageOutcome = { exitCode?: number | null; signal?: NodeJS.Signals | null; error?: string; launchFailed?: boolean };
export type AgyCageLaunchResult =
  | { readonly ok: true; readonly child: ChildProcess; readonly unit: string; readonly manifest: AgyOwnership; readonly env: Readonly<Record<string, string>>; readonly finalize: (outcome: AgyCageOutcome) => Promise<AgyOwnership> }
  | { readonly ok: false; readonly code: string; readonly error: string; readonly exitCode: number };
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const fail = (code: string, error: string, exitCode = 1): Extract<AgyCageLaunchResult, { ok: false }> => ({ ok: false, code, error, exitCode });
const hostCmd = (cmd: string, args: readonly string[]): AgyCageCommandResult => spawnSync(cmd, [...args], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] });
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const strArr = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined);
const resolveExec = (name: string, env: Readonly<Record<string, string | undefined>>): string | undefined => {
  for (const dir of isAbsolute(name) ? [""] : (env["PATH"] ?? "").split(":").filter(Boolean)) {
    const real = safeRealpath(dir ? join(dir, name) : name);
    try { if (real && lstatSync(real).isFile()) { accessSync(real, constants.X_OK); return real; } } catch { /* next */ }
  } return undefined;
};
function loadHostConfig(worktree: string, deps: AgyCageLaunchDeps): { config: Record<string, unknown> } | Extract<AgyCageLaunchResult, { ok: false }> {
  if (deps.operatorConfig !== undefined) return isPlain(deps.operatorConfig) ? { config: deps.operatorConfig } : fail("agy-cage-disabled", "invalid host config");
  const env = deps.env ?? process.env, cfgPath = join(resolveXdgConfigHome(env), "sentropic", "h2a", "config.json");
  const roots = collectExistingLaneWritableRoots([worktree, "/tmp", "/var/tmp", env["H2A_CAGE_DIR"], env["H2A_LANE_WORKTREE"]].filter((x): x is string => Boolean(x)), cfgPath);
  if (roots.lexicalRejected) return fail("agy-cage-disabled", `host config inside lane-writable root ${roots.lexicalRejected}`);
  const read = readProtectedOperatorFile(cfgPath, { laneWritableRoots: roots.existing, allowUnmappedRootUserns: true, ...(deps.ownerUid !== undefined ? { ownerUid: deps.ownerUid } : {}) }, 65_536);
  if (read.kind !== "file") return fail("agy-cage-disabled", read.kind === "untrusted" ? read.detail : "agyBuildBackend is disabled by default");
  try { const p = JSON.parse(read.text); return isPlain(p) ? { config: p } : fail("agy-cage-disabled", "invalid host config"); } catch { return fail("agy-cage-disabled", "invalid host config JSON"); }
}
const defaultProbeBwrap = (cfgPath: string | undefined, env: Readonly<Record<string, string | undefined>>) => { const path = resolveExec(cfgPath ?? "bwrap", env), r = path ? hostCmd(path, ["--version"]) : undefined; return !path || r!.error || r!.status !== 0 ? { ok: false as const, reason: "bubblewrap (bwrap) unavailable" } : { ok: true as const, path }; };
const defaultProbeSystemd = (scopeDeps?: LaneScopeDeps) => {
  const run = hostCmd("systemd-run", ["--version"]), ctl = scopeDeps?.runSystemctl ? scopeDeps.runSystemctl(["--user", "show", "-p", "Version"]) : hostCmd("systemctl", ["--user", "show", "-p", "Version"]);
  if (run.error || run.status !== 0 || ctl.error || ctl.status !== 0) return { ok: false as const, reason: "systemd-run or systemd user manager unavailable" };
  try { const cg = readLaneCentralCgroup(scopeDeps); return cg === "/" ? { ok: false as const, reason: "central cgroup unbounded" } : { ok: true as const, centralCgroup: cg }; } catch (e) { return { ok: false as const, reason: (e as Error).message }; }
};
const defaultProbeAuthState = (home: string) => { const dir = join(home, ".gemini", "antigravity-cli"), uid = process.getuid?.(); try { const st = lstatSync(dir); return safeRealpath(dir) === dir && st.isDirectory() && (uid === undefined || st.uid === uid) && (st.mode & 0o022) === 0 ? { ok: true as const } : { ok: false as const, reason: "unqualified AGY auth state" }; } catch { return { ok: false as const, reason: "missing AGY auth state" }; } };
/** Host Compose inventory and exact-ID teardown (never blind `docker compose down`). */
export function createAgyCageComposeOps(runDocker: (args: readonly string[]) => AgyCageCommandResult = (a) => hostCmd("docker", a)): NonNullable<AgyLifecycleDeps["compose"]> {
  const specs = [["container", ["ps", "-a"], "{{.ID}}", ["rm", "-f", "--"]], ["network", ["network", "ls"], "{{.ID}}", ["network", "rm", "--"]], ["volume", ["volume", "ls"], "{{.Name}}", ["volume", "rm", "--"]]] as const;
  return {
    inspect: (project) => specs.flatMap(([kind, cmd, idFmt]) => { const r = runDocker([...cmd, "--filter", `label=com.docker.compose.project=${project}`, "--format", `${idFmt}\t{{.Label "com.sentropic.run-id"}}\t{{.Label "com.sentropic.scope-unit"}}`]); if (r.error || r.status !== 0 || typeof r.stdout !== "string") throw new Error(`docker ${kind} inspect failed`); return r.stdout.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const [resId = "", runId = "", scopeUnit = ""] = l.split("\t"); return { id: `${kind}:${resId}`, runId, scopeUnit }; }); }),
    down: (_project, owned) => { for (const [kind, , , rm] of specs) { const ids = owned.filter((r) => r.id.startsWith(`${kind}:`)).map((r) => r.id.slice(kind.length + 1)).filter(Boolean); if (ids.length) { const r = runDocker([...rm, ...ids]); if (r.error || r.status !== 0) throw new Error(`docker ${kind} teardown failed`); } } },
  };
}
export const cageRequestFromSupervisorArgs = (resultPath: string, model: string, args: readonly string[]): AgyCageExecutionRequest => { const idx = resultPath.lastIndexOf("/.h2a/runs/"), ei = args.indexOf("--effort"), effort = ei >= 0 ? args[ei + 1] : undefined; return { profile: "agy", activity: "BUILD", headless: true, model, ...(effort ? { effort } : {}), laneName: basename(dirname(resultPath)), worktree: idx > 0 ? resultPath.slice(0, idx) : process.cwd() }; };
export const prepareAgyCageStdin = (req: AgyCageExecutionRequest, input?: Buffer): { req: AgyCageExecutionRequest; stdin: Buffer | undefined } => {
  const text = input?.toString("utf8").trim() ?? ""; let brief: string = req.brief ?? "";
  if (req.brief === undefined) { try { const p = JSON.parse(text); brief = typeof p?.message?.content === "string" ? p.message.content : text; } catch { brief = text; } }
  return { req: { ...req, brief }, stdin: input ?? (brief ? Buffer.from(buildAgentLaunchStdin({ profile: "agy", prompt: brief, headless: true })!) : undefined) };
};
/** Launch a Linux headless AGY BUILD lane exclusively through the C1-C5 cage pipeline. */
export async function launchAgyCage(request: AgyCageExecutionRequest, deps: AgyCageLaunchDeps = {}): Promise<AgyCageLaunchResult> {
  const env = deps.env ?? process.env, cfgRes = loadHostConfig(request.worktree, deps); if ("ok" in cfgRes) return cfgRes;
  const cfg = cfgRes.config, cageCfg = isPlain(cfg["agyCage"]) ? cfg["agyCage"] : {}, roots = isPlain(cfg["conductorRoots"]) ? Object.keys(cfg["conductorRoots"]) : [];
  const policyReq = { ...request, conductor: request.conductor ?? str(cageCfg["conductor"]) ?? (roots.length === 1 ? roots[0]! : ""), brief: request.brief ?? "" };
  const policyDeps: AgyCagePolicyDeps = { ...deps.policy, operatorConfig: cfg, env, ...(deps.platform ? { platform: deps.platform } : {}), ...(deps.ownerUid !== undefined ? { ownerUid: deps.ownerUid } : {}) };
  const p1 = evaluateAgyCagePolicy(policyReq, policyDeps); if (!p1.allowed) return fail(p1.code, p1.reason);
  const bwrap = (deps.probeBwrap ?? ((p) => defaultProbeBwrap(p, env)))(str(cageCfg["bwrapBinary"])); if (!bwrap.ok) return fail("agy-cage-bwrap-unavailable", bwrap.reason);
  const systemd = (deps.probeSystemd ?? defaultProbeSystemd)(deps.scope); if (!systemd.ok) return fail("agy-cage-systemd-unavailable", systemd.reason);
  const agyBin = (deps.resolveAgyBinary ?? ((p) => resolveExec(p ?? "agy", env)))(str(cageCfg["agyBinary"])); if (!agyBin) return fail("agy-cage-binary-unavailable", "canonical agy binary not found");
  const auth = (deps.probeAuthState ?? defaultProbeAuthState)(resolveHomeDir(env)); if (!auth.ok) return fail("agy-cage-auth-unqualified", auth.reason);
  const trustedRunDir = str(cageCfg["trustedRunDir"]), tmpBase = str(cageCfg["tmpBase"]); if (!trustedRunDir || !tmpBase) return fail("agy-cage-config-incomplete", "agyCage trustedRunDir and tmpBase are required");
  const gateDir = str(cageCfg["gateDir"]) ?? resolveAgyCageGateDir(env, deps.uid), gateStore = deps.gate?.store ?? (gateDir ? createAgyCageGateStore(gateDir) : undefined);
  const gate = await admitAgyCageRun({ ...deps.gate, ...(gateStore ? { store: gateStore } : {}), lane: p1.laneName }, deps.signal ? { signal: deps.signal } : {}); if (!gate.ok) return fail(gate.code, gate.reason);
  let run: ReturnType<typeof prepareAgyCageRun> | undefined, detach: (() => void) | undefined, released = false;
  const releaseGate = () => { if (!released) { released = true; releaseAgyCageRun({ ...(gateStore ? { store: gateStore } : {}) }, gate.lease); } };
  try {
    const p2 = evaluateAgyCagePolicy(policyReq, policyDeps); if (!p2.allowed) { releaseGate(); return fail(p2.code, p2.reason); }
    const adm = evaluateAgyCageAdmission({ conductor: p2.conductor }, { loadGating: cageCfg["loadGating"] === true, ...deps.admission });
    if (!adm.admitted) { releaseGate(); return fail(adm.outcome === "refuse" ? `agy-cage-admission-${adm.code}` : "agy-cage-admission-load", adm.reason, adm.outcome === "refuse" ? adm.exitCode : 1); }
    const lDeps: AgyLifecycleDeps = { ...(deps.scope ? { scope: deps.scope } : {}), compose: deps.compose ?? createAgyCageComposeOps(), release: releaseGate };
    if (deps.exclusiveRunDir) await reconcileOrphanedRuns(trustedRunDir, tmpBase, lDeps);
    const runId = request.runId ?? randomUUID().replace(/-/g, "").slice(0, 16), briefRef = `sha256:${createHash("sha256").update(p2.brief).digest("hex")}`;
    const tasksMax = typeof cageCfg["tasksMax"] === "number" ? cageCfg["tasksMax"] : undefined, composeProjects = strArr(cageCfg["composeProjects"]);
    run = prepareAgyCageRun({ runId, conductor: p2.conductor, lane: p2.laneName, worktree: p2.worktree, repoRoot: p2.repoRoot, trustedRunDir, tmpBase, centralCgroup: systemd.centralCgroup, model: p2.model, briefRef, ...(tasksMax !== undefined ? { tasksMax } : {}), ...(composeProjects ? { composeProjects } : {}) }, lDeps);
    const rawHooks = isPlain(cageCfg["hooks"]) && str(cageCfg["hooks"]["path"]) && str(cageCfg["hooks"]["sha256"]) ? { path: cageCfg["hooks"]["path"] as string, sha256: cageCfg["hooks"]["sha256"] as string } : undefined;
    const mount = buildAgyCageMountPlan({ worktree: p2.worktree, repositoryRoots: [p2.repoRoot], runTmp: run.manifest.tmpDir, command: { file: agyBin, args: ["--model", p2.model, "--dangerously-skip-permissions", "--print-timeout", "0", "--input-format", "stream-json", "--output-format", "stream-json"] }, ...(rawHooks ? { hooks: rawHooks } : {}), ...(strArr(cageCfg["readMasks"]) ? { readMasks: strArr(cageCfg["readMasks"])! } : {}), ...(strArr(cageCfg["stateMasks"]) ? { stateMasks: strArr(cageCfg["stateMasks"])! } : {}), env, ...(deps.uid !== undefined ? { uid: deps.uid } : {}) }, deps.maskFacts);
    if (!mount.ok) { await run.finalize({ launchFailed: true, error: mount.reason }, "not-started"); return fail(mount.code, mount.reason, mount.exitCode); }
    detach = run.attachSignalHandlers(deps.signalTarget ?? process);
    const started = await startVerifiedScope(run.scopeSpec(bwrap.path, mount.argv, mount.env), { ...deps.scope, beforeRelease: (id) => run!.recordScopeStarted(id) });
    if (!started.ok) { detach(); await run.finalize({ launchFailed: true, error: started.reason }, run.manifest.identity || started.invocationId ? started.stopResult : "not-started"); return fail("agy-cage-launch-failed", started.reason); }
    const activeRun = run, activeDetach = detach;
    return { ok: true, child: started.proc.ch, unit: activeRun.manifest.scopeUnit, manifest: activeRun.manifest, env: mount.env, finalize: async (outcome) => { activeDetach(); return activeRun.finalize(outcome); } };
  } catch (error) { detach?.(); if (run) await run.finalize({ launchFailed: true, error: String(error) }, run.manifest.identity ? undefined : "not-started"); else releaseGate(); return fail("agy-cage-launch-failed", error instanceof Error ? error.message : String(error)); }
}
export { AGY_CAGE_BACKEND };
