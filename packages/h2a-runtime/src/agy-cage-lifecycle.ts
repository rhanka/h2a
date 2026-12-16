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
const failIf = (cond: boolean, msg: string): void => {
  if (cond) {
    throw new Error(msg);
  }
};
const assertId = (v: string, label: string): string => {
  failIf(typeof v !== "string" || !SAFE_ID_RE.test(v) || v.includes(".."), `invalid ${label}: ${String(v)}`);
  return v;
};
const assertText = (v: string, label: string): string => {
  failIf(typeof v !== "string" || !v || CTRL_RE.test(v), `invalid ${label}`);
  return v;
};
const isOsTmp = (raw: string, real: string): boolean =>
  OS_TMP_RE.test(raw) || OS_TMP_RE.test(real) || isSystemTempPath(raw) || isSystemTempPath(real);
const overlaps = (a: string, b: string): boolean => isPathUnderPrefix(a, b) || isPathUnderPrefix(b, a);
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
  } catch {
    throw new Error("unavailable centralCgroup");
  }
}
function defaultDocker(args: readonly string[]): CommandOutput {
  const r = spawnSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(r.error ? { error: r.error } : {}) };
}
function writeAtomic(path: string, data: unknown, tag: string, deps: LifecycleDeps): void {
  const stage = join(dirname(path), `.${tag}.${process.pid}.lane.tmp`);
  const write = deps.writeFile ?? ((p, d, o) => writeFileSync(p, d, o));
  write(stage, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(stage, path);
}
function readAllocRecord(runDir: string, m: LaneOwnershipManifestV1): AllocRecordV1 | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(runDir, `${m.runId}.alloc.json`), "utf8")) as AllocRecordV1;
    const ok = raw && typeof raw === "object" && !Array.isArray(raw) && raw.schema === AGY_CAGE_OWNERSHIP_SCHEMA &&
      raw.runId === m.runId && raw.lane === m.lane && raw.conductor === m.conductor &&
      raw.slice === m.slice && raw.scopeUnit === m.scopeUnit && Array.isArray(raw.composeProjects);
    return ok ? raw : undefined;
  } catch {
    return undefined;
  }
}
function isOwnedTmpDir(
  tmpDir: string, m: LaneOwnershipManifestV1, runDir: string, alloc: AllocRecordV1 | undefined, tmpBase?: string,
): boolean {
  if (!alloc || !tmpBase || !isAbsolute(tmpDir) || CTRL_RE.test(tmpDir)) {
    return false;
  }
  const realBase = safeRealpath(tmpBase);
  const parentReal = safeRealpath(dirname(tmpDir));
  const st = lstatSync(tmpDir, { throwIfNoEntry: false });
  if (!realBase || !parentReal || parentReal !== realBase || alloc.tmpBase !== realBase || alloc.tmpDir !== tmpDir) {
    return false;
  }
  if (st && (st.isSymbolicLink() || (alloc.tmpIno !== undefined && st.ino !== alloc.tmpIno) ||
      (alloc.tmpDev !== undefined && st.dev !== alloc.tmpDev))) {
    return false;
  }
  const realTmp = join(realBase, basename(tmpDir));
  const realWt = safeRealpath(m.worktree) ?? resolve(m.worktree);
  const realRepo = safeRealpath(m.repoRoot) ?? resolve(m.repoRoot);
  return !isOsTmp(tmpDir, realTmp) && !overlaps(realTmp, realWt) &&
    !overlaps(realTmp, realRepo) && !overlaps(realTmp, runDir);
}
function resolveOutcomeState(o: FinalizeOutcome, prior?: LaneTerminalState, wasQuarantined = false): LaneTerminalState {
  if (o.recovered || prior === "interrupted") {
    return "interrupted";
  }
  if (o.signal || prior === "cancelled") {
    return "cancelled";
  }
  if (o.launchFailed || o.timedOut || o.error !== undefined || prior === "failed" || o.exitCode !== 0) {
    return "failed";
  }
  return wasQuarantined ? "interrupted" : "done";
}
function cleanupCompose(
  m: LaneOwnershipManifestV1, alloc: AllocRecordV1 | undefined, deps: LifecycleDeps,
): { remaining: string[]; err?: string } {
  const runDocker = deps.runDocker ?? defaultDocker;
  const remaining: string[] = [];
  const errors: string[] = [];
  for (const project of m.composeProjects) {
    const owned = Boolean(alloc?.composeProjects.includes(project)) && SAFE_ID_RE.test(project) &&
      !project.includes("..") && Boolean(m.composeOwnership?.some((o) =>
        o.project === project && o.runId === m.runId && o.lane === m.lane &&
        o.conductor === m.conductor && o.scopeUnit === m.scopeUnit));
    if (!owned) {
      remaining.push(project);
      errors.push(`unowned compose project ${project}`);
      continue;
    }
    const fmt = '{{.Label "h2a.run_id"}}\t{{.Label "h2a.scope_unit"}}';
    const ps = runDocker(["ps", "-a", "--filter", `label=com.docker.compose.project=${project}`, "--format", fmt]);
    const lines = ps.stdout.trim() ? ps.stdout.trim().split(/\r?\n/) : [];
    const foreign = lines.some((l) => l.trim() !== `${m.runId}\t${m.scopeUnit}`);
    if (ps.error || ps.status !== 0 || lines.length === 0 || foreign) {
      remaining.push(project);
      errors.push(
        foreign ? `foreign compose ownership on ${project}` : lines.length === 0
          ? `no positively owned containers for ${project}` : `docker ps failed for ${project}`,
      );
      continue;
    }
    const down = runDocker(["compose", "-p", project, "down", "-v"]);
    if (down.error || down.status !== 0) {
      remaining.push(project);
      errors.push(down.error?.message ?? (down.stderr.trim() || `docker down failed for ${project}`));
    }
  }
  return { remaining, ...(errors.length ? { err: errors.join("; ") } : {}) };
}
function mergeOutcome(a: FinalizeOutcome, b: FinalizeOutcome): FinalizeOutcome {
  const err = [a.error, b.error].filter(Boolean).join("; ");
  const exitCode = b.exitCode !== undefined && b.exitCode !== null ? b.exitCode : (a.exitCode ?? b.exitCode);
  return {
    ...a, ...b, signal: a.signal ?? b.signal ?? null,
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
  const cg = outcome.cgroupPath ?? manifest.cgroupPath;
  const inv = outcome.invocationId ?? manifest.invocationId;
  const exitCode = outcome.exitCode !== undefined && outcome.exitCode !== null
    ? outcome.exitCode : (manifest.exitCode ?? null);
  return {
    ...manifest, outcomeState, exitCode, signal: outcome.signal ?? manifest.signal ?? null,
    finishedAt: manifest.finishedAt ?? nowIso,
    ...(outcome.recovered || manifest.recovered ? { recovered: true } : {}),
    ...(cg ? { cgroupPath: cg } : {}), ...(inv ? { invocationId: inv } : {}),
  };
}
async function finalizeManifestRun(
  manifest: LaneOwnershipManifestV1, manifestPath: string, outcome: FinalizeOutcome,
  deps: LifecycleDeps, stopOverride?: ScopeStopResult,
): Promise<LaneOwnershipManifestV1> {
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const runDir = dirname(manifestPath);
  const baseFields = buildBaseFields(manifest, outcome, nowIso);
  const target = {
    ...(baseFields.cgroupPath ? { cgroupPath: baseFields.cgroupPath } : {}),
    slice: manifest.slice,
    ...(baseFields.invocationId ? { invocationId: baseFields.invocationId } : {}),
  };
  const stopRes = stopOverride ?? stopTransientScope(manifest.scopeUnit, target, deps);
  if (!stopRes.stopped || !stopRes.populatedZero) {
    const q: LaneOwnershipManifestV1 = {
      ...baseFields, state: "quarantined", capacityRetained: true, terminationVerified: false,
      error: [outcome.error, stopRes.reason ?? "scope stop unverified"].filter(Boolean).join("; "),
    };
    delete q.finalizedAt;
    writeAtomic(manifestPath, q, manifest.runId, deps);
    return q;
  }
  const verifiedFields: LaneOwnershipManifestV1 = { ...baseFields, terminationVerified: true };
  const alloc = readAllocRecord(runDir, verifiedFields);
  const skipClean = manifest.state === "release-pending" && manifest.cleanupVerified === true &&
    manifest.composeProjects.length === 0 && !existsSync(verifiedFields.tmpDir);
  if (!skipClean) {
    const comp = cleanupCompose(verifiedFields, alloc, deps);
    let tmpErr: string | undefined;
    if (!isOwnedTmpDir(verifiedFields.tmpDir, verifiedFields, runDir, alloc, deps.tmpBase)) {
      tmpErr = "unowned or unsafe tmpDir";
    } else {
      try {
        rmSync(verifiedFields.tmpDir, { recursive: true, force: true });
      } catch (e) {
        tmpErr = (e as Error).message;
      }
    }
    const cleanErr = [outcome.error, comp.err, tmpErr].filter(Boolean).join("; ");
    if (comp.remaining.length > 0 || tmpErr !== undefined) {
      const cp: LaneOwnershipManifestV1 = {
        ...verifiedFields, state: "cleanup-pending", composeProjects: comp.remaining,
        capacityRetained: true, cleanupVerified: false, ...(cleanErr ? { error: cleanErr } : {}),
      };
      delete cp.finalizedAt;
      writeAtomic(manifestPath, cp, manifest.runId, deps);
      return cp;
    }
  }
  const cleanFields: LaneOwnershipManifestV1 = { ...verifiedFields, composeProjects: [], cleanupVerified: true };
  try {
    if (typeof deps.onReleaseAdmission !== "function") {
      throw new Error("missing onReleaseAdmission callback");
    }
    await deps.onReleaseAdmission(cleanFields);
  } catch (e) {
    const rp: LaneOwnershipManifestV1 = {
      ...cleanFields, state: "release-pending", capacityRetained: true,
      error: [outcome.error, (e as Error).message].filter(Boolean).join("; "),
    };
    delete rp.finalizedAt;
    writeAtomic(manifestPath, rp, manifest.runId, deps);
    return rp;
  }
  const done: LaneOwnershipManifestV1 = {
    ...cleanFields, state: baseFields.outcomeState, capacityRetained: false, finalizedAt: nowIso,
    ...(outcome.error ? { error: outcome.error } : {}),
  };
  writeAtomic(manifestPath, done, manifest.runId, deps);
  const logRow = `${done.worktree}\t${done.state}\t${done.runId}\t${nowIso}\n`;
  appendFileSync(join(runDir, "worktrees-recorded.log"), logRow, { mode: 0o600 });
  return done;
}
/** Build the AGY-CAGE-01 transient systemd unit name. */
export function buildAgyScopeUnit(conductor: string, laneName: string, runId: string): string {
  return `h2a-${assertId(conductor, "conductor")}--${assertId(laneName, "laneName")}-${assertId(runId, "runId")}.scope`;
}
/** Build an AGY-CAGE-01 TransientScopeSpec reusing lane-scope. */
export function buildAgyScopeSpec(
  input: Pick<
    PrepareAgyRunInput,
    "conductor" | "laneName" | "runId" | "command" | "args" | "env"
    | "memoryHigh" | "tasksMax" | "runtimeLimitMs" | "centralCgroup"
  > & { cwd: string },
): TransientScopeSpec {
  return {
    unit: buildAgyScopeUnit(input.conductor, input.laneName, input.runId),
    slice: AGY_CAGE_SLICE,
    properties: {
      ...AGY_CAGE_ENVELOPE,
      ...(input.memoryHigh !== undefined ? { MemoryHigh: input.memoryHigh } : {}),
      ...(input.tasksMax !== undefined ? { TasksMax: input.tasksMax } : {}),
    },
    runtimeLimitMs: input.runtimeLimitMs ?? AGY_CAGE_RUNTIME_LIMIT_MS,
    centralCgroup: input.centralCgroup ?? "",
    nice: AGY_CAGE_NICE,
    command: input.command,
    args: [...input.args],
    cwd: input.cwd,
    ...(input.env !== undefined ? { env: input.env } : {}),
  };
}
/** Allocate private tmp, persist alloc + h2a.lane-ownership.v1 before spawn, and return idempotent finalizer. */
export function prepareAgyCageRun(input: PrepareAgyRunInput, deps: LifecycleDeps = {}): PreparedAgyCageRun {
  assertId(input.runId, "runId");
  assertId(input.laneName, "laneName");
  assertId(input.conductor, "conductor");
  assertText(input.model, "model");
  assertText(input.briefRef, "briefRef");
  const worktree = resolveDir(input.worktree, "worktree");
  const repoRoot = resolveDir(input.repoRoot, "repoRoot");
  const trustedRunDir = resolveDir(input.trustedRunDir, "trustedRunDir");
  const tmpBase = resolveDir(input.tmpBase, "tmpBase");
  failIf(
    isOsTmp(input.tmpBase, tmpBase) || overlaps(tmpBase, worktree) || overlaps(tmpBase, repoRoot),
    `unsafe tmpBase: ${input.tmpBase}`,
  );
  failIf(
    isOsTmp(input.trustedRunDir, trustedRunDir) || overlaps(trustedRunDir, worktree),
    `unsafe trustedRunDir: ${input.trustedRunDir}`,
  );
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
  try {
    mkdirSync(trustedRunDir, { recursive: true, mode: 0o700 });
    const write = deps.writeFile ?? ((p, d, o) => writeFileSync(p, d, o));
    write(allocPath, `${JSON.stringify(alloc, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    write(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    rmSync(allocPath, { force: true });
    rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
  const runDeps: LifecycleDeps = { ...deps, tmpBase: deps.tmpBase ?? tmpBase };
  let merged: FinalizeOutcome = {};
  let cachedStop: ScopeStopResult | undefined;
  let cleanupPromise: Promise<LaneOwnershipManifestV1> | undefined;
  let finalizedDone = false;
  let finalizeInvoked = false;
  let signalTriggered = false;
  let childWaiter: (() => Promise<FinalizeOutcome | undefined>) | undefined;
  const ensureStop = (): ScopeStopResult => {
    if (!cachedStop) {
      const cg = merged.cgroupPath ?? manifest.cgroupPath;
      const inv = merged.invocationId ?? manifest.invocationId;
      cachedStop = stopTransientScope(
        manifest.scopeUnit,
        { ...(cg ? { cgroupPath: cg } : {}), slice: manifest.slice, ...(inv ? { invocationId: inv } : {}) },
        runDeps,
      );
    }
    return cachedStop;
  };
  const persistPending = (): LaneOwnershipManifestV1 => {
    const p: LaneOwnershipManifestV1 = {
      ...manifest, state: "stopping", capacityRetained: true,
      signal: merged.signal ?? manifest.signal ?? null,
      ...(merged.cgroupPath ?? manifest.cgroupPath ? { cgroupPath: merged.cgroupPath ?? manifest.cgroupPath } : {}),
      ...(merged.invocationId ?? manifest.invocationId
        ? { invocationId: merged.invocationId ?? manifest.invocationId } : {}),
      ...(merged.error ? { error: merged.error } : {}),
    };
    delete p.finalizedAt;
    writeAtomic(manifestPath, p, manifest.runId, runDeps);
    return p;
  };
  const runOnce = async (fromSignal: boolean): Promise<LaneOwnershipManifestV1> => {
    if (fromSignal) {
      persistPending();
      const stopPre = ensureStop();
      if (!stopPre.stopped || !stopPre.populatedZero) {
        finalizedDone = true;
        return finalizeManifestRun(manifest, manifestPath, merged, runDeps, stopPre);
      }
      if (childWaiter) {
        const childOut = await childWaiter();
        if (childOut) {
          merged = mergeOutcome(merged, childOut);
        }
      }
      const hasAuth = finalizeInvoked || merged.exitCode !== undefined ||
        Boolean(merged.launchFailed || merged.timedOut || merged.recovered);
      if (!hasAuth) {
        return persistPending();
      }
    }
    finalizedDone = true;
    return finalizeManifestRun(manifest, manifestPath, merged, runDeps, ensureStop());
  };
  const finalize = async (outcome: FinalizeOutcome): Promise<LaneOwnershipManifestV1> => {
    finalizeInvoked = true;
    merged = mergeOutcome(merged, outcome);
    if (!cleanupPromise) {
      cleanupPromise = runOnce(false);
    }
    let res = await cleanupPromise;
    if (!finalizedDone) {
      cleanupPromise = runOnce(false);
      res = await cleanupPromise;
    } else if (outcome.exitCode !== undefined && outcome.exitCode !== null && res.exitCode === null) {
      const nowIso = (runDeps.now ?? (() => new Date()))().toISOString();
      const base = buildBaseFields(manifest, merged, nowIso);
      const isRetry = res.state === "quarantined" || res.state === "cleanup-pending" || res.state === "release-pending";
      const updated: LaneOwnershipManifestV1 = {
        ...res, ...base, state: isRetry ? res.state : base.outcomeState,
        ...(merged.error ? { error: merged.error } : {}),
      };
      writeAtomic(manifestPath, updated, manifest.runId, runDeps);
      cleanupPromise = Promise.resolve(updated);
      return updated;
    }
    return res;
  };
  const recordScopeStarted = (info: { cgroupPath: string; invocationId?: string }): LaneOwnershipManifestV1 => {
    manifest.cgroupPath = info.cgroupPath;
    if (info.invocationId) {
      manifest.invocationId = info.invocationId;
    }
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
        if (signalTriggered) {
          return;
        }
        signalTriggered = true;
        const info = getScopeInfo?.();
        const extra = typeof info === "string" ? { cgroupPath: info } : (info ?? {});
        merged = mergeOutcome(merged, { signal: sig, ...extra });
        queueMicrotask(() => {
          if (!cleanupPromise) {
            cleanupPromise = runOnce(true);
          }
        });
      };
      listeners.set(sig, handler);
      target.on(sig, handler);
    }
    return (): void => {
      listeners.forEach((h, s) => target.removeListener(s, h));
    };
  };
  return { manifest, manifestPath, scopeSpec, recordScopeStarted, finalize, attachSignalHandlers };
}
function isValidRecoveryManifest(m: LaneOwnershipManifestV1, file: string, runDir: string): boolean {
  try {
    if (m.schema !== AGY_CAGE_OWNERSHIP_SCHEMA || file !== `${assertId(m.runId, "runId")}.lane.json`) {
      return false;
    }
    const unit = buildAgyScopeUnit(m.conductor, m.lane, m.runId);
    const pathsOk = [m.logFile, m.doneFile, m.reportFile].every(
      (p) => isAbsolute(p) && isPathUnderPrefix(resolve(p), runDir),
    );
    return m.slice === AGY_CAGE_SLICE && m.scopeUnit === unit && pathsOk &&
      isAbsolute(m.worktree) && !isOsTmp(m.worktree, m.worktree) &&
      isAbsolute(m.repoRoot) && !isOsTmp(m.repoRoot, m.repoRoot);
  } catch {
    return false;
  }
}
function quarantineCorruptFile(dir: string, file: string, path: string, deps: LifecycleDeps): LaneOwnershipManifestV1 {
  const stem = file.replace(/\.lane\.json$/, "");
  const qPath = join(dir, `${stem}.quarantined.json`);
  try {
    renameSync(path, `${path}.corrupt`);
  } catch {
    // preserve best-effort quarantine marker even if rename fails
  }
  const q: LaneOwnershipManifestV1 = {
    schema: AGY_CAGE_OWNERSHIP_SCHEMA, runId: stem, lane: "unknown", conductor: "unknown", slice: AGY_CAGE_SLICE,
    scopeUnit: "unknown.scope", worktree: dir, repoRoot: dir, model: "unknown", briefRef: "unknown",
    tmpDir: "", logFile: path, doneFile: path, reportFile: path, composeProjects: [],
    startedAt: (deps.now ?? (() => new Date()))().toISOString(), startedEpoch: 0,
    state: "quarantined", recovered: true, capacityRetained: true, error: "malformed manifest json",
  };
  writeAtomic(qPath, q, stem, deps);
  return q;
}
/** Reconcile non-finalized h2a.lane-ownership.v1 runs in trustedRunDir on supervisor recovery. */
export async function reconcileOrphanedRuns(
  trustedRunDir: string, deps: LifecycleDeps = {},
): Promise<readonly LaneOwnershipManifestV1[]> {
  const dir = resolveDir(trustedRunDir, "trustedRunDir");
  failIf(isOsTmp(trustedRunDir, dir), `unsafe trustedRunDir: ${trustedRunDir}`);
  const files = readdirSync(dir).filter((n) => n.endsWith(".lane.json")).sort();
  const reconciled: LaneOwnershipManifestV1[] = [];
  const inspect = deps.inspectScope ?? ((u: string) => inspectTransientScope(u, deps));
  for (const file of files) {
    const manifestPath = join(dir, file);
    let parsed: LaneOwnershipManifestV1;
    try {
      const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("manifest must be a JSON object");
      }
      parsed = raw as LaneOwnershipManifestV1;
    } catch {
      reconciled.push(quarantineCorruptFile(dir, file, manifestPath, deps));
      continue;
    }
    if (parsed.finalizedAt !== undefined && !parsed.capacityRetained && TERMINAL_STATES.has(parsed.state)) {
      continue;
    }
    if (!isValidRecoveryManifest(parsed, file, dir)) {
      const q: LaneOwnershipManifestV1 = {
        ...parsed, state: "quarantined", capacityRetained: true, recovered: true, error: "invalid manifest identity",
      };
      delete q.finalizedAt;
      writeAtomic(manifestPath, q, parsed.runId || file, deps);
      reconciled.push(q);
      continue;
    }
    const recInv = typeof parsed.invocationId === "string" ? parsed.invocationId.trim() : "";
    const recCg = normCg(parsed.cgroupPath);
    const insp = inspect(parsed.scopeUnit);
    const idOk = Boolean(recInv) && Boolean(recCg) &&
      insp.invocationId === recInv && normCg(insp.cgroupPath) === recCg;
    let stopOverride: ScopeStopResult;
    if (!idOk) {
      stopOverride = {
        stopped: false, populatedZero: false, reason: insp.reason ?? "missing or mismatched scope identity",
      };
    } else if (insp.active || insp.populated) {
      stopOverride = stopTransientScope(
        parsed.scopeUnit, { cgroupPath: recCg, slice: parsed.slice, invocationId: recInv }, deps,
      );
    } else {
      const ok = insp.ok !== false && !insp.active && insp.populated === false;
      stopOverride = {
        stopped: true, populatedZero: ok, invocationId: recInv, cgroupPath: recCg,
        ...(ok ? {} : { reason: insp.reason ?? "missing affirmative termination proof" }),
      };
    }
    reconciled.push(await finalizeManifestRun(parsed, manifestPath, { recovered: true }, deps, stopOverride));
  }
  return reconciled;
}
