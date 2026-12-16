import type { ChildProcess, SpawnOptions } from "node:child_process";

export type ScopePropertyKey =
  "MemoryMax" | "MemoryHigh" | "MemorySwapMax" | "CPUQuota" | "IOWeight" | "TasksMax";
export type ScopeProperties = Partial<Record<ScopePropertyKey, string | number>>;
export type CommandOutput = { status: number | null; stdout: string; stderr: string; error?: Error };
export type ScopeStopResult = { stopped: boolean; populatedZero: boolean; reason?: string };
export type TransientScopeSpec = {
  unit: string; slice: string; properties: ScopeProperties; nice?: number; description?: string;
  centralCgroup?: string; command: string; args: readonly string[]; cwd: string; env?: NodeJS.ProcessEnv;
};
export type LaneScopeDeps = {
  platform?: NodeJS.Platform; spawn?: (c: string, a: readonly string[], o: SpawnOptions) => ChildProcess;
  runSystemctl?: (a: readonly string[]) => CommandOutput; readProcCgroup?: (pid: number | "self") => string;
  readCgroupFile?: (p: string) => string; cgroupRoot?: string; verifyTimeoutMs?: number; pollIntervalMs?: number;
};
export type ScopeRunResult =
  | { ok: true; unit: string; slice: string; cgroupPath: string; exitCode: number; signal: NodeJS.Signals | null }
  | { ok: false; code: "lane-isolation-unavailable"; reason: string };

/** Build fixed systemd-run --user --scope argv with shell:false safety. */
export function buildTransientScopeArgs(_spec: TransientScopeSpec): string[] {
  throw new Error("not implemented");
}
/** Verify scope cgroup placement outside centralCgroup and read back effective properties. */
export function verifyScopeCgroup(
  _spec: Pick<TransientScopeSpec, "unit" | "slice" | "properties" | "centralCgroup">,
  _cgroupPath: string,
  _deps: LaneScopeDeps = {},
): { ok: true; cgroupPath: string } | { ok: false; reason: string } {
  throw new Error("not implemented");
}
/** Stop a transient user scope and verify whether its cgroup is unpopulated. */
export function stopTransientScope(
  _unit: string,
  _cgroupPath?: string,
  _deps: LaneScopeDeps = {},
): ScopeStopResult {
  throw new Error("not implemented");
}
/** Launch a command inside a transient systemd user scope and verify effective isolation. */
export async function runInTransientScope(
  _spec: TransientScopeSpec,
  _deps: LaneScopeDeps = {},
): Promise<ScopeRunResult> {
  throw new Error("not implemented");
}
