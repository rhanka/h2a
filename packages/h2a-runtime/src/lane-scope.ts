import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export type ScopePropertyKey = "MemoryHigh" | "MemoryMax" | "TasksMax" | "MemorySwapMax" | "CPUQuota" | "IOWeight";
export type ScopeProperties = Partial<Record<ScopePropertyKey, string | number>>;
export type CommandOutput = { status: number | null; stdout: string; stderr: string; error?: Error };
export type ScopeStopResult = {
  stopped: boolean; populatedZero: boolean; invocationId?: string; cgroupPath?: string; reason?: string;
};
export type ScopeInspection = {
  ok?: boolean; active: boolean; cgroupPath?: string; invocationId?: string; populated?: boolean; reason?: string;
};
export type ScopeTarget = { cgroupPath?: string; slice?: string; invocationId?: string; centralCgroup?: string };
export type TransientScopeSpec = {
  unit: string;
  slice: string;
  properties: ScopeProperties;
  runtimeLimitMs?: number;
  nice?: number;
  description?: string;
  centralCgroup?: string;
  command: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
};
export type StartTransientUnitReq = Pick<
  TransientScopeSpec,
  "unit" | "slice" | "properties" | "nice" | "description"
> & { pid: number };
export type LaneScopeDeps = {
  platform?: NodeJS.Platform;
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  runSystemctl?: (args: readonly string[]) => CommandOutput;
  startTransientUnit?: (req: StartTransientUnitReq) => CommandOutput;
  readProcCgroup?: (pid: number | "self") => string;
  readCgroupFile?: (path: string) => string;
  cgroupRoot?: string;
  verifyTimeoutMs?: number;
  pollIntervalMs?: number;
};
export type ScopeRunResult =
  | {
      ok: true;
      unit: string;
      slice: string;
      cgroupPath: string;
      invocationId?: string;
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stopResult?: ScopeStopResult;
    }
  | {
      ok: false;
      code: "lane-isolation-unavailable" | "lane-termination-uncertain";
      reason: string;
      stopResult?: ScopeStopResult;
      cgroupPath?: string;
      invocationId?: string;
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
      timedOut?: boolean;
    };

const UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9_.@-]*\.scope$/;
const SLICE_RE = /^[A-Za-z0-9][A-Za-z0-9_.@-]*\.slice$/;
const CTRL_RE = /[\x00-\x1f\x7f]/;
const PROP_KEYS: readonly ScopePropertyKey[] = [
  "MemoryMax",
  "MemoryHigh",
  "MemorySwapMax",
  "CPUQuota",
  "IOWeight",
  "TasksMax",
];
const MEM_MULT: Record<string, number> = {
  "": 1,
  B: 1,
  K: 1024,
  M: 1024 ** 2,
  G: 1024 ** 3,
  T: 1024 ** 4,
  P: 1024 ** 5,
  E: 1024 ** 6,
};

function assertClean(value: string, label: string): void {
  if (typeof value !== "string" || value.length === 0 || CTRL_RE.test(value)) {
    throw new Error(`invalid ${label}`);
  }
}

function assertUnitOrSlice(value: string, pattern: RegExp, label: string): void {
  assertClean(value, label);
  if (!pattern.test(value) || value.includes("..")) {
    throw new Error(`invalid ${label}: ${value}`);
  }
}

function parseByteLimit(raw: string | number, allowZero: boolean, label: string): number {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || (allowZero ? raw < 0 : raw <= 0)) {
      throw new Error(`invalid ${label}: ${String(raw)}`);
    }
    return raw;
  }
  assertClean(raw, label);
  const match = raw === raw.trim() ? /^(\d+(?:\.\d+)?)([KMGTPE]?B?)?$/i.exec(raw) : null;
  if (!match) {
    throw new Error(`invalid ${label}: ${raw}`);
  }
  const suffix = (match[2] ?? "").toUpperCase().replace(/B$/, "");
  const bytes = Math.floor(Number(match[1]) * (MEM_MULT[suffix] ?? 1));
  if (!Number.isSafeInteger(bytes) || (allowZero ? bytes < 0 : bytes <= 0)) {
    throw new Error(`invalid ${label}: ${raw}`);
  }
  return bytes;
}

function parseIntLimit(raw: string | number, min: number, max: number, label: string): number {
  if (typeof raw === "string") {
    assertClean(raw, label);
    if (!/^\d+$/.test(raw)) {
      throw new Error(`invalid ${label}: ${raw}`);
    }
  }
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new Error(`invalid ${label}: ${String(raw)}`);
  }
  return num;
}

function parseCpuPct(raw: string | number): number {
  if (typeof raw !== "string") {
    throw new Error(`invalid CPUQuota: ${String(raw)}`);
  }
  assertClean(raw, "CPUQuota");
  const match = /^(\d+(?:\.\d+)?)%$/.exec(raw);
  const pct = match ? Number(match[1]) : NaN;
  if (!Number.isFinite(pct) || pct <= 0) {
    throw new Error(`invalid CPUQuota: ${raw}`);
  }
  return pct;
}

function runSystemctlDefault(args: readonly string[]): CommandOutput {
  const res = spawnSync("systemctl", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
    windowsHide: true,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    ...(res.error ? { error: res.error } : {}),
  };
}

function readCgroupText(root: string, cgPath: string, file: string, deps: LaneScopeDeps): string {
  const fullPath = `${root.replace(/\/+$/, "")}${cgPath}/${file}`;
  const raw = deps.readCgroupFile ? deps.readCgroupFile(fullPath) : readFileSync(fullPath, "utf8");
  return raw.trim();
}

function checkByteFile(
  file: string,
  expected: number,
  allowZero: boolean,
  root: string,
  cgPath: string,
  deps: LaneScopeDeps,
): string | undefined {
  const raw = readCgroupText(root, cgPath, file, deps);
  if (!/^\d+$/.test(raw)) {
    return `${file} is unbounded or invalid (${raw})`;
  }
  const actual = Number(raw);
  if (!Number.isSafeInteger(actual) || (allowZero ? actual < 0 : actual <= 0) || actual > expected + 4096) {
    return `${file} out of range (${raw})`;
  }
  return undefined;
}

function verifyProperty(
  key: ScopePropertyKey,
  value: string | number,
  root: string,
  cgPath: string,
  deps: LaneScopeDeps,
): string | undefined {
  if (key === "MemoryMax") {
    return checkByteFile("memory.max", parseByteLimit(value, false, key), false, root, cgPath, deps);
  }
  if (key === "MemoryHigh") {
    return checkByteFile("memory.high", parseByteLimit(value, false, key), false, root, cgPath, deps);
  }
  if (key === "MemorySwapMax") {
    return checkByteFile("memory.swap.max", parseByteLimit(value, true, key), true, root, cgPath, deps);
  }
  if (key === "TasksMax") {
    const expected = parseIntLimit(value, 1, 1_000_000, key);
    const raw = readCgroupText(root, cgPath, "pids.max", deps);
    const actual = /^\d+$/.test(raw) ? Number(raw) : NaN;
    return Number.isSafeInteger(actual) && actual > 0 && actual <= expected ? undefined : `pids.max invalid (${raw})`;
  }
  if (key === "CPUQuota") {
    const expectedPct = parseCpuPct(value);
    const raw = readCgroupText(root, cgPath, "cpu.max", deps);
    const [qStr, pStr] = raw.split(/\s+/);
    const ok = qStr && pStr && /^\d+$/.test(qStr) && /^\d+$/.test(pStr);
    const q = ok ? Number(qStr) : 0;
    const p = ok ? Number(pStr) : 0;
    return q > 0 && p > 0 && Math.abs((q / p) * 100 - expectedPct) <= 1 ? undefined : `cpu.max invalid (${raw})`;
  }
  const expectedWeight = parseIntLimit(value, 1, 10_000, key);
  const rawWeight = readCgroupText(root, cgPath, "io.weight", deps);
  const match = /(?:^|\n)default\s+(\d+)(?:\n|$)/.exec(rawWeight);
  const token = match ? match[1]! : rawWeight;
  return /^\d+$/.test(token) && Number(token) === expectedWeight ? undefined : `io.weight invalid (${rawWeight})`;
}

/** Build fixed systemd-run --user --scope argv with shell:false safety. */
export function buildTransientScopeArgs(spec: TransientScopeSpec): string[] {
  assertUnitOrSlice(spec.slice, SLICE_RE, "slice");
  assertUnitOrSlice(spec.unit, UNIT_RE, "unit");
  assertClean(spec.command, "command");
  assertClean(spec.cwd, "cwd");
  for (const arg of spec.args) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new Error("invalid scope command argument");
    }
  }
  const args = ["--user", "--scope", `--slice=${spec.slice}`, `--unit=${spec.unit}`];
  if (spec.nice !== undefined) {
    if (!Number.isInteger(spec.nice) || spec.nice < -20 || spec.nice > 19) {
      throw new Error(`invalid nice: ${String(spec.nice)}`);
    }
    args.push(`--nice=${spec.nice}`);
  }
  if (spec.description !== undefined) {
    assertClean(spec.description, "description");
    args.push(`--description=${spec.description}`);
  }
  const allowed = new Set<string>(PROP_KEYS);
  for (const key of Object.keys(spec.properties)) {
    if (!allowed.has(key)) {
      throw new Error(`unsupported scope property: ${key}`);
    }
  }
  for (const key of PROP_KEYS) {
    const val = spec.properties[key];
    if (val === undefined) {
      continue;
    }
    if (key === "MemoryMax" || key === "MemoryHigh") {
      parseByteLimit(val, false, key);
    } else if (key === "MemorySwapMax") {
      parseByteLimit(val, true, key);
    } else if (key === "CPUQuota") {
      parseCpuPct(val);
    } else if (key === "IOWeight") {
      parseIntLimit(val, 1, 10_000, key);
    } else {
      parseIntLimit(val, 1, 1_000_000, key);
    }
    args.push("-p", `${key}=${String(val)}`);
  }
  args.push("--", spec.command, ...spec.args);
  return args;
}

/** Verify scope cgroup placement outside centralCgroup and read back effective properties. */
export function verifyScopeCgroup(
  spec: Pick<TransientScopeSpec, "unit" | "slice" | "properties" | "centralCgroup">,
  cgroupPath: string,
  deps: LaneScopeDeps = {},
): { ok: true; cgroupPath: string } | { ok: false; reason: string } {
  if (typeof cgroupPath !== "string" || !cgroupPath.startsWith("/") || CTRL_RE.test(cgroupPath)) {
    return { ok: false, reason: "invalid scope cgroup path" };
  }
  const normalized = cgroupPath.replace(/\/+$/, "");
  if (normalized.split("/").includes("..")) {
    return { ok: false, reason: "cgroup path contains parent traversal" };
  }
  if (!normalized.endsWith(`/${spec.unit}`) || !normalized.includes(`/${spec.slice}/`)) {
    return { ok: false, reason: `cgroup ${normalized} outside ${spec.slice}/${spec.unit}` };
  }
  if (spec.centralCgroup) {
    const central = spec.centralCgroup.replace(/\/+$/, "");
    if (normalized === central || normalized.startsWith(`${central}/`)) {
      return { ok: false, reason: `scope cgroup ${normalized} inside centralCgroup` };
    }
  }
  const root = deps.cgroupRoot ?? "/sys/fs/cgroup";
  for (const key of PROP_KEYS) {
    const value = spec.properties[key];
    if (value === undefined) {
      continue;
    }
    try {
      const failure = verifyProperty(key, value, root, normalized, deps);
      if (failure) {
        return { ok: false, reason: failure };
      }
    } catch (error) {
      return { ok: false, reason: (error as Error).message };
    }
  }
  return { ok: true, cgroupPath: normalized };
}

/** Inspect whether a transient user scope is active and whether its cgroup is populated. */
export function inspectTransientScope(unit: string, deps: LaneScopeDeps = {}): ScopeInspection {
  assertUnitOrSlice(unit, UNIT_RE, "unit");
  const args = ["--user", "show", unit, "-p", "ActiveState", "-p", "ControlGroup"];
  const out = (deps.runSystemctl ?? runSystemctlDefault)(args);
  if (out.error || out.status !== 0) {
    return { active: false, populated: false };
  }
  let state = "";
  let cgPath = "";
  for (const line of out.stdout.split(/\r?\n/)) {
    if (line.startsWith("ActiveState=")) {
      state = line.slice("ActiveState=".length).trim();
    } else if (line.startsWith("ControlGroup=")) {
      cgPath = line.slice("ControlGroup=".length).trim();
    }
  }
  const active = state === "active" || state === "activating" || state === "deactivating";
  let populated = false;
  if (cgPath) {
    try {
      const events = readCgroupText(deps.cgroupRoot ?? "/sys/fs/cgroup", cgPath, "cgroup.events", deps);
      populated = /^populated\s+1$/m.test(events);
    } catch {
      populated = false;
    }
  }
  return { active, populated, ...(cgPath ? { cgroupPath: cgPath } : {}) };
}

/** Stop a transient user scope and verify whether its cgroup is unpopulated. */
export function stopTransientScope(
  unit: string,
  target?: string | ScopeTarget,
  deps: LaneScopeDeps = {},
): ScopeStopResult {
  const cgroupPath = typeof target === "string" ? target : target?.cgroupPath;
  assertUnitOrSlice(unit, UNIT_RE, "unit");
  const result = (deps.runSystemctl ?? runSystemctlDefault)(["--user", "stop", unit]);
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? (result.stderr.trim() || `systemctl stop exited ${String(result.status)}`);
    return { stopped: false, populatedZero: false, reason: detail };
  }
  if (!cgroupPath) {
    return { stopped: true, populatedZero: true };
  }
  try {
    const cgRoot = deps.cgroupRoot ?? "/sys/fs/cgroup";
    const events = readCgroupText(cgRoot, cgroupPath.replace(/\/+$/, ""), "cgroup.events", deps);
    if (/^populated\s+0$/m.test(events)) {
      return { stopped: true, populatedZero: true };
    }
    return { stopped: true, populatedZero: false, reason: "scope cgroup still populated" };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || (error instanceof Error && /^ENOENT\b/.test(error.message))) {
      return { stopped: true, populatedZero: true };
    }
    return { stopped: true, populatedZero: false, reason: (error as Error).message };
  }
}

/** Launch a command inside a transient systemd user scope and verify effective isolation. */
export async function runInTransientScope(spec: TransientScopeSpec, deps: LaneScopeDeps = {}): Promise<ScopeRunResult> {
  if ((deps.platform ?? process.platform) !== "linux") {
    return { ok: false, code: "lane-isolation-unavailable", reason: "transient systemd scopes require Linux" };
  }
  const args = buildTransientScopeArgs(spec);
  const spawnOpts = { cwd: spec.cwd, env: spec.env, shell: false, stdio: "inherit" as const };
  const child = (deps.spawn ?? spawn)("systemd-run", args, spawnOpts);
  let spawnError: Error | undefined;
  let closed = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  const closePromise = new Promise<void>((resolveClose) => {
    child.once("error", (err) => {
      spawnError = err;
      closed = true;
      resolveClose();
    });
    child.once("close", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      closed = true;
      resolveClose();
    });
  });
  const deadline = Date.now() + (deps.verifyTimeoutMs ?? 1_500);
  let verifiedPath: string | undefined;
  let lastReason = "scope cgroup verification timed out";
  while (!spawnError) {
    if (child.pid !== undefined && child.pid > 0) {
      try {
        const raw = deps.readProcCgroup
          ? deps.readProcCgroup(child.pid)
          : readFileSync(`/proc/${child.pid}/cgroup`, "utf8");
        const cgLine = raw.split(/\r?\n/).find((line) => line.startsWith("0::"));
        const cgPath = cgLine ? cgLine.slice(3).trim() : "";
        if (cgPath) {
          const check = verifyScopeCgroup(spec, cgPath, deps);
          if (check.ok) {
            verifiedPath = check.cgroupPath;
            break;
          }
          lastReason = check.reason;
        } else {
          lastReason = "missing cgroup v2 entry in /proc/<pid>/cgroup";
        }
      } catch (error) {
        lastReason = (error as Error).message;
      }
    }
    if (closed || Date.now() >= deadline) {
      break;
    }
    await delay(deps.pollIntervalMs ?? 10);
  }
  if (spawnError) {
    return { ok: false, code: "lane-isolation-unavailable", reason: spawnError.message };
  }
  if (!verifiedPath) {
    if (!closed) {
      child.kill("SIGKILL");
      await closePromise;
    }
    stopTransientScope(spec.unit, undefined, deps);
    return { ok: false, code: "lane-isolation-unavailable", reason: lastReason };
  }
  await closePromise;
  return {
    ok: true,
    unit: spec.unit,
    slice: spec.slice,
    cgroupPath: verifiedPath,
    exitCode: exitCode ?? 1,
    signal: exitSignal,
  };
}
