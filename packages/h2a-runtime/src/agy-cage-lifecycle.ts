import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  inspectTransientScope,
  stopTransientScope,
  type CommandOutput,
  type LaneScopeDeps,
  type ScopeInspection,
  type ScopeStopResult,
  type TransientScopeSpec,
} from "./lane-scope.js";
import { isPathUnderPrefix, safeRealpath } from "./onboarding-core.js";
import { isSystemTempPath } from "./scoped-temp.mjs";

export const AGY_CAGE_SLICE = "h2a-agents.slice" as const;
export const AGY_CAGE_OWNERSHIP_SCHEMA = "h2a.lane-ownership.v1" as const;
export const AGY_CAGE_NICE = 19 as const;
export const AGY_CAGE_ENVELOPE = { MemoryMax: "8G", CPUQuota: "300%", IOWeight: 50 } as const;

export type LaneTerminalState =
  | "starting"
  | "running"
  | "stopping"
  | "done"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "quarantined"
  | "cleanup-pending"
  | "release-pending";
export type ComposeOwnershipRecord = {
  project: string;
  runId: string;
  lane: string;
  conductor: string;
  scopeUnit: string;
};
export type LaneOwnershipManifestV1 = {
  schema: typeof AGY_CAGE_OWNERSHIP_SCHEMA;
  runId: string;
  lane: string;
  conductor: string;
  slice: string;
  scopeUnit: string;
  invocationId?: string;
  cgroupPath?: string;
  worktree: string;
  repoRoot: string;
  model: string;
  briefRef: string;
  tmpDir: string;
  logFile: string;
  doneFile: string;
  reportFile: string;
  composeProjects: readonly string[];
  composeOwnership?: readonly ComposeOwnershipRecord[];
  startedAt: string;
  startedEpoch: number;
  state: LaneTerminalState;
  outcomeState?: LaneTerminalState;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  error?: string;
  finishedAt?: string;
  finalizedAt?: string;
  recovered?: boolean;
  capacityRetained?: boolean;
};
export type PrepareAgyRunInput = {
  runId: string;
  laneName: string;
  conductor: string;
  worktree: string;
  repoRoot: string;
  model: string;
  briefRef: string;
  trustedRunDir: string;
  tmpBase: string;
  command: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  memoryHigh?: string | number;
  tasksMax?: number;
  runtimeLimitMs?: number;
  centralCgroup?: string;
  composeProjects?: readonly string[];
};
export type FinalizeOutcome = {
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  launchFailed?: boolean;
  timedOut?: boolean;
  error?: string;
  cgroupPath?: string;
  invocationId?: string;
  recovered?: boolean;
};
export type LifecycleDeps = LaneScopeDeps & {
  runDocker?: (args: readonly string[]) => CommandOutput;
  now?: () => Date;
  inspectScope?: (unit: string) => ScopeInspection;
  onReleaseAdmission?: (manifest: LaneOwnershipManifestV1) => void | Promise<void>;
  tmpBase?: string;
  writeFile?: (path: string, data: string, opts?: { flag?: string; mode?: number }) => void;
};
export type PreparedAgyCageRun = {
  manifest: LaneOwnershipManifestV1;
  manifestPath: string;
  scopeSpec: TransientScopeSpec;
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

function assertId(value: string, label: string): void {
  if (typeof value !== "string" || !SAFE_ID_RE.test(value) || value.includes("..")) {
    throw new Error(`invalid ${label}: ${String(value)}`);
  }
}

function assertText(value: string, label: string): void {
  if (typeof value !== "string" || value.length === 0 || CTRL_RE.test(value)) {
    throw new Error(`invalid ${label}`);
  }
}

function resolveDir(rawPath: string, label: string): string {
  assertText(rawPath, label);
  if (!isAbsolute(rawPath)) {
    throw new Error(`${label} must be absolute: ${rawPath}`);
  }
  const real = safeRealpath(rawPath);
  if (!real || !statSync(real).isDirectory()) {
    throw new Error(`${label} must be an existing directory: ${rawPath}`);
  }
  return real;
}

function isDisallowedTmp(rawPath: string, realPath: string): boolean {
  return OS_TMP_RE.test(rawPath) || OS_TMP_RE.test(realPath) || isSystemTempPath(rawPath) || isSystemTempPath(realPath);
}

function overlaps(a: string, b: string): boolean {
  return isPathUnderPrefix(a, b) || isPathUnderPrefix(b, a);
}

function defaultRunDocker(args: readonly string[]): CommandOutput {
  const res = spawnSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
    windowsHide: true,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    ...(res.error ? { error: res.error } : {}),
  };
}

function writeManifestAtomic(manifestPath: string, manifest: LaneOwnershipManifestV1): void {
  const stagingPath = join(dirname(manifestPath), `.${manifest.runId}.${process.pid}.lane.tmp`);
  writeFileSync(stagingPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  renameSync(stagingPath, manifestPath);
}

function isSafeTmpDir(tmpDir: string, worktree: string, repoRoot: string): boolean {
  if (!isAbsolute(tmpDir) || CTRL_RE.test(tmpDir)) {
    return false;
  }
  const realTmp = safeRealpath(tmpDir) ?? resolve(tmpDir);
  if (isDisallowedTmp(tmpDir, realTmp) || realTmp === "/") {
    return false;
  }
  const realWorktree = safeRealpath(worktree) ?? resolve(worktree);
  const realRepo = safeRealpath(repoRoot) ?? resolve(repoRoot);
  return !overlaps(realTmp, realWorktree) && !overlaps(realTmp, realRepo);
}

function resolveOutcomeState(outcome: FinalizeOutcome): LaneTerminalState {
  if (outcome.recovered) {
    return "interrupted";
  }
  if (outcome.signal) {
    return "cancelled";
  }
  const failedExit = outcome.exitCode !== undefined && outcome.exitCode !== null && outcome.exitCode !== 0;
  if (outcome.launchFailed || outcome.error !== undefined || failedExit) {
    return "failed";
  }
  return "done";
}

async function finalizeManifestRun(
  manifest: LaneOwnershipManifestV1,
  manifestPath: string,
  outcome: FinalizeOutcome,
  deps: LifecycleDeps,
  stopOverride?: ScopeStopResult,
): Promise<LaneOwnershipManifestV1> {
  const stopResult = stopOverride ?? stopTransientScope(manifest.scopeUnit, outcome.cgroupPath, deps);
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const trustedRunDir = dirname(manifestPath);
  const quarantined = !stopResult.stopped || !stopResult.populatedZero;
  if (!quarantined) {
    const runDocker = deps.runDocker ?? defaultRunDocker;
    for (const project of manifest.composeProjects) {
      if (SAFE_ID_RE.test(project) && !project.includes("..")) {
        runDocker(["compose", "-p", project, "down", "-v"]);
      }
    }
    if (isSafeTmpDir(manifest.tmpDir, manifest.worktree, manifest.repoRoot)) {
      rmSync(manifest.tmpDir, { recursive: true, force: true });
    }
  }
  const state: LaneTerminalState = quarantined ? "quarantined" : resolveOutcomeState(outcome);
  const errDetail = quarantined ? (outcome.error ?? stopResult.reason ?? "scope stop unverified") : outcome.error;
  const updated: LaneOwnershipManifestV1 = {
    ...manifest,
    state,
    exitCode: outcome.exitCode ?? manifest.exitCode ?? null,
    signal: outcome.signal ?? manifest.signal ?? null,
    ...(errDetail !== undefined ? { error: errDetail } : {}),
    finishedAt: manifest.finishedAt ?? nowIso,
    finalizedAt: nowIso,
    capacityRetained: quarantined,
    ...(outcome.recovered ? { recovered: true } : {}),
  };
  writeManifestAtomic(manifestPath, updated);
  const logLine = `${manifest.worktree}\t${updated.state}\t${manifest.runId}\t${nowIso}\n`;
  appendFileSync(join(trustedRunDir, "worktrees-recorded.log"), logLine, { mode: 0o600 });
  if (!quarantined) {
    await deps.onReleaseAdmission?.(updated);
  }
  return updated;
}

/** Build the AGY-CAGE-01 transient systemd unit name. */
export function buildAgyScopeUnit(conductor: string, laneName: string, runId: string): string {
  assertId(conductor, "conductor");
  assertId(laneName, "laneName");
  assertId(runId, "runId");
  return `h2a-${conductor}--${laneName}-${runId}.scope`;
}

/** Build an AGY-CAGE-01 TransientScopeSpec reusing lane-scope. */
export function buildAgyScopeSpec(
  input: Pick<
    PrepareAgyRunInput,
    "conductor" | "laneName" | "runId" | "command" | "args" | "env" | "tasksMax" | "centralCgroup"
  > & { cwd: string },
): TransientScopeSpec {
  return {
    unit: buildAgyScopeUnit(input.conductor, input.laneName, input.runId),
    slice: AGY_CAGE_SLICE,
    properties: {
      ...AGY_CAGE_ENVELOPE,
      ...(input.tasksMax !== undefined ? { TasksMax: input.tasksMax } : {}),
    },
    nice: AGY_CAGE_NICE,
    ...(input.centralCgroup !== undefined ? { centralCgroup: input.centralCgroup } : {}),
    command: input.command,
    args: [...input.args],
    cwd: input.cwd,
    ...(input.env !== undefined ? { env: input.env } : {}),
  };
}

/** Allocate private tmp, persist h2a.lane-ownership.v1 before spawn, and return idempotent finalizer. */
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
  if (isDisallowedTmp(input.tmpBase, tmpBase) || overlaps(tmpBase, worktree) || overlaps(tmpBase, repoRoot)) {
    throw new Error(`refusing unsafe tmpBase: ${input.tmpBase}`);
  }
  if (isDisallowedTmp(input.trustedRunDir, trustedRunDir) || overlaps(trustedRunDir, worktree)) {
    throw new Error(`refusing unsafe trustedRunDir: ${input.trustedRunDir}`);
  }
  const composeProjects = [...new Set(input.composeProjects ?? [])];
  for (const project of composeProjects) {
    assertId(project, "composeProject");
  }
  const scopeSpec = buildAgyScopeSpec({
    conductor: input.conductor,
    laneName: input.laneName,
    runId: input.runId,
    command: input.command,
    args: input.args,
    ...(input.env !== undefined ? { env: input.env } : {}),
    ...(input.tasksMax !== undefined ? { tasksMax: input.tasksMax } : {}),
    ...(input.centralCgroup !== undefined ? { centralCgroup: input.centralCgroup } : {}),
    cwd: worktree,
  });
  const tmpDir = mkdtempSync(join(tmpBase, `${input.runId}-`));
  chmodSync(tmpDir, 0o700);
  const started = (deps.now ?? (() => new Date()))();
  const manifestPath = join(trustedRunDir, `${input.runId}.lane.json`);
  const manifest: LaneOwnershipManifestV1 = {
    schema: AGY_CAGE_OWNERSHIP_SCHEMA,
    runId: input.runId,
    lane: input.laneName,
    conductor: input.conductor,
    slice: AGY_CAGE_SLICE,
    scopeUnit: scopeSpec.unit,
    worktree,
    repoRoot,
    model: input.model,
    briefRef: input.briefRef,
    tmpDir,
    logFile: join(trustedRunDir, `${input.runId}.log`),
    doneFile: join(trustedRunDir, `${input.runId}.done`),
    reportFile: join(trustedRunDir, `${input.runId}-last.md`),
    composeProjects,
    startedAt: started.toISOString(),
    startedEpoch: Math.floor(started.getTime() / 1000),
    state: "starting",
  };
  try {
    mkdirSync(trustedRunDir, { recursive: true, mode: 0o700 });
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
  let finalizePromise: Promise<LaneOwnershipManifestV1> | undefined;
  const finalize = (outcome: FinalizeOutcome): Promise<LaneOwnershipManifestV1> => {
    if (!finalizePromise) {
      finalizePromise = finalizeManifestRun(manifest, manifestPath, outcome, deps);
    }
    return finalizePromise;
  };
  const attachSignalHandlers = (
    target: Pick<NodeJS.EventEmitter, "on" | "removeListener"> = process,
    getScopeInfo?: () => string | { cgroupPath?: string; invocationId?: string } | undefined,
  ): (() => void) => {
    const listeners = new Map<NodeJS.Signals, () => void>();
    for (const sig of HANDLED_SIGNALS) {
      const handler = (): void => {
        const info = getScopeInfo?.();
        const cgPath = typeof info === "string" ? info : info?.cgroupPath;
        void finalize({ signal: sig, ...(cgPath !== undefined ? { cgroupPath: cgPath } : {}) });
      };
      listeners.set(sig, handler);
      target.on(sig, handler);
    }
    return (): void => {
      for (const [sig, handler] of listeners) {
        target.removeListener(sig, handler);
      }
    };
  };
  return {
    manifest,
    manifestPath,
    scopeSpec,
    recordScopeStarted: () => manifest,
    finalize,
    attachSignalHandlers,
  };
}

/** Reconcile non-finalized h2a.lane-ownership.v1 runs in trustedRunDir on supervisor recovery. */
export async function reconcileOrphanedRuns(
  trustedRunDir: string,
  deps: LifecycleDeps = {},
): Promise<readonly LaneOwnershipManifestV1[]> {
  const dir = resolveDir(trustedRunDir, "trustedRunDir");
  const files = readdirSync(dir).filter((name) => name.endsWith(".lane.json")).sort();
  const reconciled: LaneOwnershipManifestV1[] = [];
  const inspect = deps.inspectScope ?? ((unit: string) => inspectTransientScope(unit, deps));
  for (const file of files) {
    const manifestPath = join(dir, file);
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as LaneOwnershipManifestV1;
    const invalidSchema = parsed.schema !== AGY_CAGE_OWNERSHIP_SCHEMA;
    if (invalidSchema || parsed.finalizedAt !== undefined || parsed.state !== "starting") {
      continue;
    }
    const inspection = inspect(parsed.scopeUnit);
    const stopOverride: ScopeStopResult =
      inspection.active || inspection.populated
        ? stopTransientScope(parsed.scopeUnit, inspection.cgroupPath, deps)
        : { stopped: true, populatedZero: true };
    const outcome: FinalizeOutcome = {
      recovered: true,
      ...(inspection.cgroupPath !== undefined ? { cgroupPath: inspection.cgroupPath } : {}),
    };
    reconciled.push(await finalizeManifestRun(parsed, manifestPath, outcome, deps, stopOverride));
  }
  return reconciled;
}
