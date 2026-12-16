import type { ChildProcess, SpawnOptions } from "node:child_process";

export type ScopePropertyKey = "MemoryHigh" | "MemoryMax" | "TasksMax" | "MemorySwapMax" | "CPUQuota" | "IOWeight";
export type ScopeProperties = {
  MemoryHigh: string | number;
  MemoryMax: string | number;
  TasksMax: string | number;
  MemorySwapMax?: string | number;
  CPUQuota?: string | number;
  IOWeight?: string | number;
};
export type CommandOutput = { status: number | null; stdout: string; stderr: string; error?: Error };
export type ScopeInspection = {
  ok: boolean;
  active: boolean;
  cgroupPath?: string;
  invocationId?: string;
  populated?: boolean;
  runtimeMaxMs?: number;
  reason?: string;
};
export type ScopeStopResult = {
  stopped: boolean;
  populatedZero: boolean;
  invocationId?: string;
  cgroupPath?: string;
  reason?: string;
};
export type ScopeTarget = { cgroupPath?: string; slice?: string; invocationId?: string; centralCgroup?: string };
export type TransientScopeSpec = {
  unit: string;
  slice: string;
  properties: ScopeProperties;
  runtimeLimitMs: number;
  centralCgroup: string;
  nice?: number;
  description?: string;
  command: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
};
export type StartTransientUnitReq = Pick<
  TransientScopeSpec,
  "unit" | "slice" | "properties" | "runtimeLimitMs" | "nice" | "description"
> & { pid: number };
export type LaneScopeDeps = {
  platform?: NodeJS.Platform;
  runSystemctl?: (args: readonly string[]) => CommandOutput;
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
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
      stopResult: ScopeStopResult;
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

export function buildTransientScopeArgs(_spec: TransientScopeSpec): string[] {
  throw new Error("RED stub: buildTransientScopeArgs not implemented");
}
export function verifyScopeCgroup(
  _spec: Pick<TransientScopeSpec, "unit" | "slice" | "properties" | "centralCgroup" | "runtimeLimitMs">,
  _cgroupPath: string,
  _deps: LaneScopeDeps = {},
): { ok: true; cgroupPath: string } | { ok: false; reason: string } {
  return { ok: false, reason: "RED stub: verifyScopeCgroup not implemented" };
}
export function inspectTransientScope(_unit: string, _deps: LaneScopeDeps = {}): ScopeInspection {
  return { ok: false, active: true, populated: true, reason: "RED stub: inspectTransientScope not implemented" };
}
export function stopTransientScope(
  _unit: string,
  _target?: string | ScopeTarget,
  _deps: LaneScopeDeps = {},
): ScopeStopResult {
  return { stopped: false, populatedZero: false, reason: "RED stub: stopTransientScope not implemented" };
}
export async function runInTransientScope(
  _spec: TransientScopeSpec,
  _deps: LaneScopeDeps = {},
): Promise<ScopeRunResult> {
  return { ok: false, code: "lane-isolation-unavailable", reason: "RED stub: runInTransientScope not implemented" };
}
