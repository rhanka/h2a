import { spawnSync } from "node:child_process";
import {
  appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  inspectTransientScope, stopTransientScope,
  type CommandOutput, type LaneScopeDeps, type ScopeInspection, type ScopeStopResult, type TransientScopeSpec,
} from "./lane-scope.js";
import { isPathUnderPrefix, safeRealpath } from "./onboarding-core.js";
import { isSystemTempPath } from "./scoped-temp.mjs";

export const AGY_CAGE_SLICE = "h2a-agents.slice" as const;
export const AGY_CAGE_OWNERSHIP_SCHEMA = "h2a.lane-ownership.v1" as const;
export const AGY_CAGE_NICE = 19 as const;
export const AGY_CAGE_RUNTIME_LIMIT_MS = 4 * 3_600_000;
export const AGY_CAGE_ENVELOPE = {
  MemoryHigh: "6G", MemoryMax: "8G", TasksMax: 256, CPUQuota: "300%", IOWeight: 50,
} as const;
export type LaneTerminalState =
  | "starting" | "running" | "stopping" | "done" | "failed" | "cancelled" | "interrupted"
  | "quarantined" | "cleanup-pending" | "release-pending";
export type ComposeOwnershipRecord = {
  project: string; runId: string; lane: string; conductor: string; scopeUnit: string;
};
type AllocRecordV1 = {
  schema: typeof AGY_CAGE_OWNERSHIP_SCHEMA; runId: string; lane: string; conductor: string; slice: string;
  scopeUnit: string; tmpBase: string; tmpDir: string; tmpDev?: number; tmpIno?: number;
  composeProjects: readonly string[];
};
export type LaneOwnershipManifestV1 = {
  schema: typeof AGY_CAGE_OWNERSHIP_SCHEMA; runId: string; lane: string; conductor: string; slice: string;
  scopeUnit: string; invocationId?: string; cgroupPath?: string; worktree: string; repoRoot: string; model: string;
  briefRef: string; tmpDir: string; logFile: string; doneFile: string; reportFile: string;
  composeProjects: readonly string[]; composeOwnership?: readonly ComposeOwnershipRecord[];
  startedAt: string; startedEpoch: number; state: LaneTerminalState; outcomeState?: LaneTerminalState;
  exitCode?: number | null; signal?: NodeJS.Signals | null; error?: string;
  finishedAt?: string; finalizedAt?: string; recovered?: boolean; capacityRetained?: boolean;
  terminationVerified?: boolean; cleanupVerified?: boolean;
};
export type PrepareAgyRunInput = {
  runId: string; laneName: string; conductor: string; worktree: string; repoRoot: string; model: string;
  briefRef: string; trustedRunDir: string; tmpBase: string; command: string; args: readonly string[];
  env?: NodeJS.ProcessEnv; memoryHigh?: string | number; tasksMax?: number; runtimeLimitMs?: number;
  centralCgroup?: string; composeProjects?: readonly string[];
};
export type FinalizeOutcome = {
  exitCode?: number | null; signal?: NodeJS.Signals | null; launchFailed?: boolean; timedOut?: boolean;
  error?: string; cgroupPath?: string; invocationId?: string; recovered?: boolean;
};
export type LifecycleDeps = LaneScopeDeps & {
  runDocker?: (args: readonly string[]) => CommandOutput; now?: () => Date;
  inspectScope?: (unit: string) => ScopeInspection;
  onReleaseAdmission?: (manifest: LaneOwnershipManifestV1) => void | Promise<void>;
  tmpBase?: string; writeFile?: (path: string, data: string, opts?: { flag?: string; mode?: number }) => void;
};
export type PreparedAgyCageRun = {
  manifest: LaneOwnershipManifestV1; manifestPath: string; scopeSpec: TransientScopeSpec;
  recordScopeStarted: (info: { cgroupPath: string; invocationId?: string }) => LaneOwnershipManifestV1;
  finalize: (outcome: FinalizeOutcome) => Promise<LaneOwnershipManifestV1>;
  attachSignalHandlers: (
    target?: Pick<NodeJS.EventEmitter, "on" | "removeListener">,
    getScopeInfo?: () => string | { cgroupPath?: string; invocationId?: string } | undefined,
    awaitChildExit?: () => Promise<FinalizeOutcome | undefined>,
  ) => () => void;
};
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const OS_TMP_RE = /^\/(?:private\/)?(?:tmp|var\/tmp)(?:\/|$)/;
const CTRL_RE = /[\x00-\x1f\x7f]/;
const HANDLED_SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
const TERMINAL_STATES = new Set<LaneTerminalState>(["done", "failed", "cancelled", "interrupted"]);
const normCg = (p: string | undefined): string => (typeof p === "string" ? p.trim().replace(/\/+$/, "") : "");
const failIf = (cond: boolean, msg: string): void => { if (cond) throw new Error(msg); };
const assertId = (v: string, label: string): string => { failIf(typeof v !== "string" || !SAFE_ID_RE.test(v) || v.includes(".."), `invalid ${label}: ${String(v)}`); return v; };
const assertText = (v: string, label: string): string => { failIf(typeof v !== "string" || !v || CTRL_RE.test(v), `invalid ${label}`); return v; };
const isOsTmp = (raw: string, real: string): boolean => OS_TMP_RE.test(raw) || OS_TMP_RE.test(real) || isSystemTempPath(raw) || isSystemTempPath(real);
const overlaps = (a: string, b: string): boolean => isPathUnderPrefix(a, b) || isPathUnderPrefix(b, a);
const joinErr = (...parts: Array<string | undefined>): string => parts.filter(Boolean).join("; ");
const idFields = (cg?: string, inv?: string) => ({ ...(cg ? { cgroupPath: cg } : {}), ...(inv ? { invocationId: inv } : {}) });
const isValidProj = (p: unknown): p is string => typeof p === "string" && SAFE_ID_RE.test(p) && !p.includes("..");
const isValidOwnRec = (o: unknown): o is ComposeOwnershipRecord => {
  if (!o || typeof o !== "object" || Array.isArray(o)) return false;
  const r = o as Record<string, unknown>;
  return isValidProj(r.project) && isValidProj(r.runId) && isValidProj(r.lane) && isValidProj(r.conductor) &&
    typeof r.scopeUnit === "string" && r.scopeUnit.length > 0 && !CTRL_RE.test(r.scopeUnit);
};
const isValidComposeShape = (m: LaneOwnershipManifestV1): boolean =>
  Array.isArray(m.composeProjects) && m.composeProjects.every(isValidProj) &&
  (m.composeOwnership === undefined || (Array.isArray(m.composeOwnership) && m.composeOwnership.every(isValidOwnRec)));
const hasAuthOutcome = (o: FinalizeOutcome): boolean =>
  o.exitCode !== undefined || Boolean(o.launchFailed || o.timedOut || o.recovered);
const splitOut = (s: string): string[] => (s ? s.replace(/\r?\n$/, "").split(/\r?\n/) : []);
const lsIds = (s: string): string[] => (s.trim() ? splitOut(s) : []);
function resolveDir(raw: string, label: string): string {
  assertText(raw, label);
  failIf(!isAbsolute(raw), `${label} must be absolute: ${raw}`);
  const real = safeRealpath(raw);
  failIf(!real || !statSync(real).isDirectory(), `${label} must be an existing directory: ${raw}`);
  return real!;
}
function readSelfCgroup(deps: LifecycleDeps): string {
  try {
    const raw = deps.readProcCgroup ? deps.readProcCgroup("self") : readFileSync("/proc/self/cgroup", "utf8");
    const cg = raw.split(/\r?\n/).find((l) => l.startsWith("0::"))?.slice(3).trim() ?? "";
    failIf(!cg.startsWith("/"), "unavailable centralCgroup");
    return cg;
  } catch { throw new Error("unavailable centralCgroup"); }
}
function defaultDocker(args: readonly string[]): CommandOutput {
  const r = spawnSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(r.error ? { error: r.error } : {}) };
}
function writeAtomic(path: string, data: unknown, tag: string, deps: LifecycleDeps): void {
  const safeTag = tag.replace(/[^A-Za-z0-9._-]/g, "_") || "lane";
  const stage = join(dirname(path), `.${safeTag}.${process.pid}.lane.tmp`);
  (deps.writeFile ?? ((p, d, o) => writeFileSync(p, d, o)))(stage, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(stage, path);
}
function persistOpen(
  path: string, base: LaneOwnershipManifestV1, patch: Partial<LaneOwnershipManifestV1>, tag: string, deps: LifecycleDeps,
): LaneOwnershipManifestV1 {
  const next: LaneOwnershipManifestV1 = { ...base, ...patch };
  delete next.finalizedAt;
  writeAtomic(path, next, tag, deps);
  return next;
}
function readAllocRecord(runDir: string, m: LaneOwnershipManifestV1): AllocRecordV1 | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(runDir, `${m.runId}.alloc.json`), "utf8")) as AllocRecordV1;
    const ok = raw && typeof raw === "object" && !Array.isArray(raw) && raw.schema === AGY_CAGE_OWNERSHIP_SCHEMA &&
      raw.runId === m.runId && raw.lane === m.lane && raw.conductor === m.conductor && raw.slice === m.slice &&
      raw.scopeUnit === m.scopeUnit && typeof raw.tmpBase === "string" && typeof raw.tmpDir === "string" &&
      Array.isArray(raw.composeProjects) && raw.composeProjects.every(isValidProj);
    return ok ? raw : undefined;
  } catch { return undefined; }
}
function isOwnedTmpDir(
  tmpDir: string, m: LaneOwnershipManifestV1, runDir: string, alloc: AllocRecordV1 | undefined, tmpBase?: string,
): boolean {
  if (!alloc || !tmpBase || !isAbsolute(tmpDir) || CTRL_RE.test(tmpDir)) return false;
  const realBase = safeRealpath(tmpBase);
  const parentReal = safeRealpath(dirname(tmpDir));
  const st = lstatSync(tmpDir, { throwIfNoEntry: false });
  if (!realBase || !parentReal || parentReal !== realBase || alloc.tmpBase !== realBase || alloc.tmpDir !== tmpDir) {
    return false;
  }
  if (st) {
    const devInoOk = typeof alloc.tmpDev === "number" && Number.isSafeInteger(alloc.tmpDev) &&
      typeof alloc.tmpIno === "number" && Number.isSafeInteger(alloc.tmpIno);
    if (st.isSymbolicLink() || !st.isDirectory() || !devInoOk || st.dev !== alloc.tmpDev || st.ino !== alloc.tmpIno) return false;
  }
  const realTmp = join(realBase, basename(tmpDir));
  const realWt = safeRealpath(m.worktree) ?? resolve(m.worktree);
  const realRepo = safeRealpath(m.repoRoot) ?? resolve(m.repoRoot);
  return !isOsTmp(tmpDir, realTmp) && !overlaps(realTmp, realWt) &&
    !overlaps(realTmp, realRepo) && !overlaps(realTmp, runDir);
}
function resolveOutcomeState(o: FinalizeOutcome, prior?: LaneTerminalState, wasQuarantined = false): LaneTerminalState {
  if (o.recovered || prior === "interrupted") return "interrupted";
  if (o.signal || prior === "cancelled") return "cancelled";
  if (o.launchFailed || o.timedOut || o.error !== undefined || prior === "failed" || o.exitCode !== 0) return "failed";
  return wasQuarantined ? "interrupted" : "done";
}
function verifyProjectOwned(
  project: string, m: LaneOwnershipManifestV1, runDocker: (args: readonly string[]) => CommandOutput,
): string | undefined {
  const exp = `${m.runId}\t${m.scopeUnit}`;
  const filt = `label=com.docker.compose.project=${project}`;
  const ps = runDocker(["ps", "-a", "--filter", filt, "--format", '{{.Label "h2a.run_id"}}\t{{.Label "h2a.scope_unit"}}']);
  if (ps.error || ps.status !== 0) return `docker ps failed for ${project}`;
  const psLines = splitOut(ps.stdout);
  if (psLines.some((l) => l.trim() !== exp)) return `foreign compose ownership on ${project}`;
  let total = psLines.length;
  for (const kind of ["volume", "network"] as const) {
    const ls = runDocker([kind, "ls", "-q", "--filter", filt]);
    if (ls.error || ls.status !== 0) return `docker ${kind} ls failed for ${project}`;
    const ids = lsIds(ls.stdout);
    if (ids.length === 0) continue;
    if (ids.some((id) => !id || /\s/.test(id))) return `invalid compose ${kind} id on ${project}`;
    const ins = runDocker([
      kind, "inspect", "--format", '{{index .Labels "h2a.run_id"}}\t{{index .Labels "h2a.scope_unit"}}', ...ids,
    ]);
    const lines = splitOut(ins.stdout);
    if (ins.error || ins.status !== 0 || lines.length !== ids.length || lines.some((l) => l.trim() !== exp)) {
      return `foreign or unowned compose ${kind} on ${project}`;
    }
    total += ids.length;
  }
  return total === 0 ? `no positively owned resources for ${project}` : undefined;
}
function cleanupCompose(
  m: LaneOwnershipManifestV1, alloc: AllocRecordV1 | undefined, deps: LifecycleDeps,
  onCheckpoint?: (remaining: string[]) => void,
): { remaining: string[]; err?: string } {
  if (!isValidComposeShape(m)) return { remaining: [], err: "malformed compose metadata" };
  const runDocker = deps.runDocker ?? defaultDocker;
  let remaining = [...m.composeProjects];
  const errors: string[] = [];
  for (const project of m.composeProjects) {
    const owned = Boolean(alloc?.composeProjects.includes(project)) && isValidProj(project) &&
      Boolean(m.composeOwnership?.some((o) =>
        o.project === project && o.runId === m.runId && o.lane === m.lane &&
        o.conductor === m.conductor && o.scopeUnit === m.scopeUnit));
    const checkErr = !owned ? `unowned compose project ${project}` : verifyProjectOwned(project, m, runDocker);
    if (checkErr) { errors.push(checkErr); continue; }
    const down = runDocker(["compose", "-p", project, "down", "-v"]);
    if (down.error || down.status !== 0) {
      errors.push(down.error?.message ?? (down.stderr.trim() || `docker down failed for ${project}`));
      continue;
    }
    remaining = remaining.filter((p) => p !== project);
    onCheckpoint?.(remaining);
  }
  return { remaining, ...(errors.length ? { err: errors.join("; ") } : {}) };
}
function findIdentityConflict(manifest: LaneOwnershipManifestV1, outcome: FinalizeOutcome): string | undefined {
  const recCg = normCg(manifest.cgroupPath);
  const outCg = normCg(outcome.cgroupPath);
  if (recCg && outCg && recCg !== outCg) return "conflicting scope identity: cgroupPath";
  const recInv = typeof manifest.invocationId === "string" ? manifest.invocationId.trim() : "";
  const outInv = typeof outcome.invocationId === "string" ? outcome.invocationId.trim() : "";
  return recInv && outInv && recInv !== outInv ? "conflicting scope identity: invocationId" : undefined;
}
function mergeOutcome(a: FinalizeOutcome, b: FinalizeOutcome): FinalizeOutcome {
  const err = joinErr(a.error, b.error);
  const exitCode = b.exitCode !== undefined && b.exitCode !== null ? b.exitCode : (a.exitCode ?? b.exitCode);
  return {
    ...a, ...b, signal: a.signal ?? b.signal ?? null,
    ...idFields(a.cgroupPath ?? b.cgroupPath, a.invocationId ?? b.invocationId),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(a.launchFailed || b.launchFailed ? { launchFailed: true } : {}),
    ...(a.timedOut || b.timedOut ? { timedOut: true } : {}),
    ...(a.recovered || b.recovered ? { recovered: true } : {}),
    ...(err ? { error: err } : {}),
  };
}
function buildBaseFields(manifest: LaneOwnershipManifestV1, outcome: FinalizeOutcome, nowIso: string) {
  const priorQuarantined = manifest.state === "quarantined" || Boolean(manifest.recovered);
  const outcomeState = resolveOutcomeState(outcome, manifest.outcomeState, priorQuarantined);
  const cg = normCg(manifest.cgroupPath) || normCg(outcome.cgroupPath);
  const inv = (manifest.invocationId ?? "").trim() || (outcome.invocationId ?? "").trim();
  const exitCode = outcome.exitCode !== undefined && outcome.exitCode !== null
    ? outcome.exitCode : (manifest.exitCode ?? null);
  return {
    ...manifest, outcomeState, exitCode, signal: outcome.signal ?? manifest.signal ?? null,
    finishedAt: manifest.finishedAt ?? nowIso, ...idFields(cg, inv),
    ...(outcome.recovered || manifest.recovered ? { recovered: true } : {}),
  };
}
async function finalizeManifestRun(
  manifest: LaneOwnershipManifestV1, manifestPath: string, outcome: FinalizeOutcome,
  deps: LifecycleDeps, stopOverride?: ScopeStopResult,
): Promise<LaneOwnershipManifestV1> {
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const runDir = dirname(manifestPath);
  const conflict = findIdentityConflict(manifest, outcome);
  if (conflict) {
    return persistOpen(manifestPath, manifest, {
      outcomeState: resolveOutcomeState(outcome, manifest.outcomeState, true), state: "quarantined",
      capacityRetained: true, terminationVerified: false, finishedAt: manifest.finishedAt ?? nowIso,
      error: joinErr(outcome.error, conflict),
    }, manifest.runId, deps);
  }
  const baseFields = buildBaseFields(manifest, outcome, nowIso);
  const stopRes = stopOverride ?? stopTransientScope(
    manifest.scopeUnit, { ...idFields(baseFields.cgroupPath, baseFields.invocationId), slice: manifest.slice }, deps,
  );
  if (!stopRes.stopped || !stopRes.populatedZero) {
    return persistOpen(manifestPath, baseFields, {
      state: "quarantined", capacityRetained: true, terminationVerified: false,
      error: joinErr(outcome.error, stopRes.reason ?? "scope stop unverified"),
    }, manifest.runId, deps);
  }
  const verifiedFields: LaneOwnershipManifestV1 = { ...baseFields, terminationVerified: true };
  const alloc = readAllocRecord(runDir, verifiedFields);
  const skipClean = manifest.state === "release-pending" && manifest.cleanupVerified === true &&
    manifest.composeProjects.length === 0 && !existsSync(verifiedFields.tmpDir);
  if (!skipClean) {
    const comp = cleanupCompose(verifiedFields, alloc, deps, (rem) => {
      persistOpen(manifestPath, verifiedFields, {
        state: "cleanup-pending", composeProjects: rem, capacityRetained: true, cleanupVerified: false,
      }, manifest.runId, deps);
    });
    let tmpErr: string | undefined;
    if (!isOwnedTmpDir(verifiedFields.tmpDir, verifiedFields, runDir, alloc, deps.tmpBase)) {
      tmpErr = "unowned or unsafe tmpDir";
    } else {
      try { rmSync(verifiedFields.tmpDir, { recursive: true, force: true }); } catch (e) { tmpErr = (e as Error).message; }
    }
    const cleanErr = joinErr(outcome.error, comp.err, tmpErr);
    if (comp.remaining.length > 0 || tmpErr !== undefined) {
      return persistOpen(manifestPath, verifiedFields, {
        state: "cleanup-pending", composeProjects: comp.remaining, capacityRetained: true, cleanupVerified: false,
        ...(cleanErr ? { error: cleanErr } : {}),
      }, manifest.runId, deps);
    }
  }
  const cleanFields: LaneOwnershipManifestV1 = { ...verifiedFields, composeProjects: [], cleanupVerified: true };
  const preRelease = persistOpen(
    manifestPath, cleanFields, { state: "release-pending", capacityRetained: true }, manifest.runId, deps,
  );
  try {
    if (typeof deps.onReleaseAdmission !== "function") throw new Error("missing onReleaseAdmission callback");
    await deps.onReleaseAdmission(preRelease);
  } catch (e) {
    return persistOpen(
      manifestPath, preRelease, { error: joinErr(outcome.error, (e as Error).message) }, manifest.runId, deps,
    );
  }
  const done: LaneOwnershipManifestV1 = {
    ...cleanFields, state: baseFields.outcomeState, capacityRetained: false, finalizedAt: nowIso,
    ...(outcome.error ? { error: outcome.error } : {}),
  };
  writeAtomic(manifestPath, done, manifest.runId, deps);
  appendFileSync(join(runDir, "worktrees-recorded.log"), `${done.worktree}\t${done.state}\t${done.runId}\t${nowIso}\n`, { mode: 0o600 });
  return done;
}
/** Build the AGY-CAGE-01 transient systemd unit name. */
export function buildAgyScopeUnit(conductor: string, laneName: string, runId: string): string {
  return `h2a-${assertId(conductor, "conductor")}--${assertId(laneName, "laneName")}-${assertId(runId, "runId")}.scope`;
}
/** Build an AGY-CAGE-01 TransientScopeSpec reusing lane-scope. */
export function buildAgyScopeSpec(
  input: Pick<PrepareAgyRunInput, "conductor" | "laneName" | "runId" | "command" | "args" | "env" | "memoryHigh" | "tasksMax" | "runtimeLimitMs" | "centralCgroup"> & { cwd: string },
): TransientScopeSpec {
  return {
    unit: buildAgyScopeUnit(input.conductor, input.laneName, input.runId), slice: AGY_CAGE_SLICE,
    properties: {
      ...AGY_CAGE_ENVELOPE, ...(input.memoryHigh !== undefined ? { MemoryHigh: input.memoryHigh } : {}),
      ...(input.tasksMax !== undefined ? { TasksMax: input.tasksMax } : {}),
    },
    runtimeLimitMs: input.runtimeLimitMs ?? AGY_CAGE_RUNTIME_LIMIT_MS, centralCgroup: input.centralCgroup ?? "",
    nice: AGY_CAGE_NICE, command: input.command, args: [...input.args], cwd: input.cwd,
    ...(input.env !== undefined ? { env: input.env } : {}),
  };
}
/** Allocate private tmp, persist alloc + h2a.lane-ownership.v1 before spawn, and return idempotent finalizer. */
export function prepareAgyCageRun(input: PrepareAgyRunInput, deps: LifecycleDeps = {}): PreparedAgyCageRun {
  assertId(input.runId, "runId"); assertId(input.laneName, "laneName"); assertId(input.conductor, "conductor");
  assertText(input.model, "model"); assertText(input.briefRef, "briefRef");
  const worktree = resolveDir(input.worktree, "worktree"); const repoRoot = resolveDir(input.repoRoot, "repoRoot");
  const trustedRunDir = resolveDir(input.trustedRunDir, "trustedRunDir"); const tmpBase = resolveDir(input.tmpBase, "tmpBase");
  failIf(isOsTmp(input.tmpBase, tmpBase) || overlaps(tmpBase, worktree) || overlaps(tmpBase, repoRoot), `unsafe tmpBase: ${input.tmpBase}`);
  failIf(isOsTmp(input.trustedRunDir, trustedRunDir) || overlaps(trustedRunDir, worktree), `unsafe trustedRunDir: ${input.trustedRunDir}`);
  const centralCgroup = input.centralCgroup ?? readSelfCgroup(deps);
  const composeProjects = [...new Set(input.composeProjects ?? [])].map((p) => assertId(p, "composeProject"));
  const scopeSpec = buildAgyScopeSpec({ ...input, centralCgroup, cwd: worktree });
  const tmpDir = mkdtempSync(join(tmpBase, `${input.runId}-`));
  chmodSync(tmpDir, 0o700);
  const tmpSt = lstatSync(tmpDir);
  const started = (deps.now ?? (() => new Date()))();
  const manifestPath = join(trustedRunDir, `${input.runId}.lane.json`);
  const allocPath = join(trustedRunDir, `${input.runId}.alloc.json`);
  const alloc: AllocRecordV1 = {
    schema: AGY_CAGE_OWNERSHIP_SCHEMA, runId: input.runId, lane: input.laneName, conductor: input.conductor,
    slice: AGY_CAGE_SLICE, scopeUnit: scopeSpec.unit, tmpBase, tmpDir, tmpDev: tmpSt.dev, tmpIno: tmpSt.ino,
    composeProjects,
  };
  const manifest: LaneOwnershipManifestV1 = {
    schema: AGY_CAGE_OWNERSHIP_SCHEMA, runId: input.runId, lane: input.laneName, conductor: input.conductor,
    slice: AGY_CAGE_SLICE, scopeUnit: scopeSpec.unit, worktree, repoRoot, model: input.model, briefRef: input.briefRef,
    tmpDir, logFile: join(trustedRunDir, `${input.runId}.log`), doneFile: join(trustedRunDir, `${input.runId}.done`),
    reportFile: join(trustedRunDir, `${input.runId}-last.md`), composeProjects,
    composeOwnership: composeProjects.map((project) => ({
      project, runId: input.runId, lane: input.laneName, conductor: input.conductor, scopeUnit: scopeSpec.unit,
    })),
    startedAt: started.toISOString(), startedEpoch: Math.floor(started.getTime() / 1000), state: "starting",
  };
  let allocCreated = false;
  let manifestCreated = false;
  try {
    mkdirSync(trustedRunDir, { recursive: true, mode: 0o700 });
    const write = deps.writeFile ?? ((p, d, o) => writeFileSync(p, d, o));
    write(allocPath, `${JSON.stringify(alloc, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    allocCreated = true;
    write(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    manifestCreated = true;
  } catch (error) {
    if (manifestCreated) rmSync(manifestPath, { force: true });
    if (allocCreated) rmSync(allocPath, { force: true });
    rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
  const runDeps: LifecycleDeps = { ...deps, tmpBase: deps.tmpBase ?? tmpBase };
  let pinnedCg: string | undefined;
  let pinnedInv: string | undefined;
  let identityConflict: string | undefined;
  let merged: FinalizeOutcome = {};
  let cachedStop: { res: ScopeStopResult; cg: string | undefined; inv: string | undefined } | undefined;
  let finalizationPromise: Promise<LaneOwnershipManifestV1> | undefined;
  let currentManifest: LaneOwnershipManifestV1 = manifest;
  let signalTriggered = false;
  let childWaiter: (() => Promise<FinalizeOutcome | undefined>) | undefined;
  let childWaitPromise: Promise<void> | undefined;
  const ingestId = (info: { cgroupPath?: string; invocationId?: string }): void => {
    const cg = normCg(info.cgroupPath);
    const inv = typeof info.invocationId === "string" ? info.invocationId.trim() : "";
    if (cg) {
      if (pinnedCg && pinnedCg !== cg) identityConflict ??= "conflicting scope identity: cgroupPath";
      else if (!pinnedCg) { pinnedCg = cg; manifest.cgroupPath = cg; }
    }
    if (inv) {
      if (pinnedInv && pinnedInv !== inv) identityConflict ??= "conflicting scope identity: invocationId";
      else if (!pinnedInv) { pinnedInv = inv; manifest.invocationId = inv; }
    }
  };
  const ensureStop = (): ScopeStopResult => {
    if (identityConflict) return { stopped: false, populatedZero: false, reason: identityConflict };
    if (cachedStop && cachedStop.cg === pinnedCg && cachedStop.inv === pinnedInv) return cachedStop.res;
    const res = stopTransientScope(
      manifest.scopeUnit, { ...idFields(pinnedCg, pinnedInv), slice: manifest.slice }, runDeps,
    );
    cachedStop = { res, cg: pinnedCg, inv: pinnedInv };
    return res;
  };
  const persistPending = (): LaneOwnershipManifestV1 => {
    currentManifest = persistOpen(manifestPath, currentManifest, {
      state: "stopping", capacityRetained: true, signal: merged.signal ?? currentManifest.signal ?? null,
      ...idFields(pinnedCg, pinnedInv), ...(merged.error ? { error: merged.error } : {}),
    }, manifest.runId, runDeps);
    return currentManifest;
  };
  const startOrJoinFinalization = (): Promise<LaneOwnershipManifestV1> => {
    if (!finalizationPromise) {
      const snap: FinalizeOutcome = { ...merged, ...idFields(pinnedCg, pinnedInv) };
      finalizationPromise = (async () => {
        const stopRes = identityConflict
          ? { stopped: false, populatedZero: false, reason: identityConflict } : ensureStop();
        const base = currentManifest.state === "release-pending" && !identityConflict ? currentManifest : manifest;
        const out = identityConflict ? { ...snap, error: joinErr(snap.error, identityConflict) } : snap;
        currentManifest = await finalizeManifestRun(base, manifestPath, out, runDeps, stopRes);
        return currentManifest;
      })();
    }
    return finalizationPromise;
  };
  const finalize = async (outcome: FinalizeOutcome): Promise<LaneOwnershipManifestV1> => {
    if (!finalizationPromise) {
      ingestId(outcome);
      merged = mergeOutcome(merged, outcome);
    }
    if (childWaitPromise) await childWaitPromise;
    if (finalizationPromise) {
      const prevPromise = finalizationPromise;
      const prev = await prevPromise;
      if (prev.state === "release-pending" && !identityConflict) {
        ingestId(outcome);
        if (finalizationPromise === prevPromise) {
          finalizationPromise = undefined;
          return startOrJoinFinalization();
        }
        return finalizationPromise ?? prev;
      }
      return prev;
    }
    if (identityConflict) return startOrJoinFinalization();
    if (!hasAuthOutcome(merged)) {
      const stopPre = ensureStop();
      return !stopPre.stopped || !stopPre.populatedZero ? startOrJoinFinalization() : persistPending();
    }
    return startOrJoinFinalization();
  };
  const recordScopeStarted = (info: { cgroupPath: string; invocationId?: string }): LaneOwnershipManifestV1 => {
    const cg = normCg(info.cgroupPath);
    const inv = typeof info.invocationId === "string" ? info.invocationId.trim() : "";
    failIf(!cg || CTRL_RE.test(cg), "invalid cgroupPath");
    failIf(Boolean(pinnedCg && pinnedCg !== cg), "conflicting scope identity: cgroupPath");
    failIf(Boolean(pinnedInv && inv && pinnedInv !== inv), "conflicting scope identity: invocationId");
    pinnedCg = cg;
    manifest.cgroupPath = cg;
    if (inv) { pinnedInv = inv; manifest.invocationId = inv; }
    manifest.state = "running";
    writeAtomic(manifestPath, manifest, manifest.runId, runDeps);
    return manifest;
  };
  const attachSignalHandlers = (
    target: Pick<NodeJS.EventEmitter, "on" | "removeListener"> = process,
    getScopeInfo?: () => string | { cgroupPath?: string; invocationId?: string } | undefined,
    awaitChildExit?: () => Promise<FinalizeOutcome | undefined>,
  ): (() => void) => {
    childWaiter = awaitChildExit;
    const listeners = new Map<NodeJS.Signals, () => void>();
    for (const sig of HANDLED_SIGNALS) {
      const handler = (): void => {
        if (signalTriggered || finalizationPromise) return;
        signalTriggered = true;
        const info = getScopeInfo?.();
        ingestId(typeof info === "string" ? { cgroupPath: info } : (info ?? {}));
        merged = mergeOutcome(merged, { signal: sig });
        if (identityConflict) { void startOrJoinFinalization(); return; }
        persistPending();
        const stopPre = ensureStop();
        if (!stopPre.stopped || !stopPre.populatedZero) { void startOrJoinFinalization(); return; }
        if (childWaiter && !childWaitPromise) {
          childWaitPromise = Promise.resolve().then(() => childWaiter!()).then((childOut) => {
            if (childOut) { ingestId(childOut); merged = mergeOutcome(merged, childOut); }
          }).catch((e) => { merged = mergeOutcome(merged, { error: (e as Error).message }); });
          void childWaitPromise.then(() => {
            if (identityConflict || hasAuthOutcome(merged)) void startOrJoinFinalization();
            else persistPending();
          });
        }
      };
      listeners.set(sig, handler);
      target.on(sig, handler);
    }
    return (): void => { listeners.forEach((h, s) => target.removeListener(s, h)); };
  };
  return { manifest, manifestPath, scopeSpec, recordScopeStarted, finalize, attachSignalHandlers };
}
function isValidRecoveryManifest(m: LaneOwnershipManifestV1, file: string, runDir: string): boolean {
  try {
    if (m.schema !== AGY_CAGE_OWNERSHIP_SCHEMA || file !== `${assertId(m.runId, "runId")}.lane.json`) return false;
    const unit = buildAgyScopeUnit(m.conductor, m.lane, m.runId);
    const pathsOk = [m.logFile, m.doneFile, m.reportFile].every(
      (p) => typeof p === "string" && isAbsolute(p) && isPathUnderPrefix(resolve(p), runDir),
    );
    const tmpOk = typeof m.tmpDir === "string" && isAbsolute(m.tmpDir) && !CTRL_RE.test(m.tmpDir);
    return m.slice === AGY_CAGE_SLICE && m.scopeUnit === unit && pathsOk && tmpOk && isValidComposeShape(m) &&
      typeof m.worktree === "string" && isAbsolute(m.worktree) && !isOsTmp(m.worktree, m.worktree) &&
      typeof m.repoRoot === "string" && isAbsolute(m.repoRoot) && !isOsTmp(m.repoRoot, m.repoRoot);
  } catch { return false; }
}
function quarantineCorruptFile(dir: string, file: string, path: string, deps: LifecycleDeps): LaneOwnershipManifestV1 {
  const stem = file.replace(/\.lane\.json$/, "");
  try { renameSync(path, `${path}.corrupt`); } catch { /* preserve best-effort quarantine marker */ }
  const q: LaneOwnershipManifestV1 = {
    schema: AGY_CAGE_OWNERSHIP_SCHEMA, runId: stem, lane: "unknown", conductor: "unknown", slice: AGY_CAGE_SLICE,
    scopeUnit: "unknown.scope", worktree: dir, repoRoot: dir, model: "unknown", briefRef: "unknown",
    tmpDir: "", logFile: path, doneFile: path, reportFile: path, composeProjects: [],
    startedAt: (deps.now ?? (() => new Date()))().toISOString(), startedEpoch: 0,
    state: "quarantined", recovered: true, capacityRetained: true, error: "malformed manifest json",
  };
  writeAtomic(join(dir, `${stem}.quarantined.json`), q, stem, deps);
  return q;
}
/** Reconcile non-finalized h2a.lane-ownership.v1 runs in trustedRunDir on supervisor recovery. */
export async function reconcileOrphanedRuns(
  trustedRunDir: string, deps: LifecycleDeps = {},
): Promise<readonly LaneOwnershipManifestV1[]> {
  const dir = resolveDir(trustedRunDir, "trustedRunDir");
  failIf(isOsTmp(trustedRunDir, dir), `unsafe trustedRunDir: ${trustedRunDir}`);
  const reconciled: LaneOwnershipManifestV1[] = [];
  const inspect = deps.inspectScope ?? ((u: string) => inspectTransientScope(u, deps));
  const quarantineRec = (p: LaneOwnershipManifestV1, mPath: string, tag: string, errMsg: string): LaneOwnershipManifestV1 => {
    const q: LaneOwnershipManifestV1 = { ...p, state: "quarantined", capacityRetained: true, recovered: true, error: errMsg };
    delete q.finalizedAt;
    try { writeAtomic(mPath, q, tag, deps); } catch { /* isolate per-record failure */ }
    return q;
  };
  for (const file of readdirSync(dir).filter((n) => n.endsWith(".lane.json")).sort()) {
    const manifestPath = join(dir, file);
    const stem = file.replace(/\.lane\.json$/, "");
    let parsed: LaneOwnershipManifestV1;
    try {
      const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("manifest must be a JSON object");
      parsed = raw as LaneOwnershipManifestV1;
    } catch { reconciled.push(quarantineCorruptFile(dir, file, manifestPath, deps)); continue; }
    const valid = isValidRecoveryManifest(parsed, file, dir);
    if (valid && parsed.finalizedAt !== undefined && !parsed.capacityRetained && TERMINAL_STATES.has(parsed.state)) continue;
    if (!valid) { reconciled.push(quarantineRec(parsed, manifestPath, stem, "invalid manifest identity")); continue; }
    try {
      const recInv = typeof parsed.invocationId === "string" ? parsed.invocationId.trim() : "";
      const recCg = normCg(parsed.cgroupPath);
      const insp = inspect(parsed.scopeUnit);
      const idOk = Boolean(recInv) && Boolean(recCg) && insp.invocationId === recInv && normCg(insp.cgroupPath) === recCg;
      let stopOverride: ScopeStopResult;
      if (!idOk) {
        stopOverride = { stopped: false, populatedZero: false, reason: insp.reason ?? "missing or mismatched scope identity" };
      } else if (insp.active || insp.populated) {
        stopOverride = stopTransientScope(parsed.scopeUnit, { cgroupPath: recCg, slice: parsed.slice, invocationId: recInv }, deps);
      } else {
        const stoppedState = insp.activeState === undefined || insp.activeState === "inactive" || insp.activeState === "failed";
        const ok = insp.ok !== false && !insp.active && stoppedState && insp.populated === false;
        stopOverride = {
          stopped: true, populatedZero: ok, invocationId: recInv, cgroupPath: recCg,
          ...(ok ? {} : { reason: insp.reason ?? "missing affirmative termination proof" }),
        };
      }
      reconciled.push(await finalizeManifestRun(parsed, manifestPath, { recovered: true }, deps, stopOverride));
    } catch (err) {
      reconciled.push(quarantineRec(parsed, manifestPath, stem, (err as Error).message || "reconciliation failed"));
    }
  }
  return reconciled;
}
