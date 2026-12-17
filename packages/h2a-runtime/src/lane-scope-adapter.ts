import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildTransientScopeArgs, inspectTransientScope, startLaneScopeUnit, verifyScopeCgroup,
  type LaneScopeDeps, type ScopeProperties, type TransientScopeSpec,
} from "./lane-scope.js";

export const LANE_SCOPE_SLICE = "h2a-runs.slice";
export type LaneScopeBudget = { properties: ScopeProperties; runtimeLimitMs: number };
export type LaneScopeRequest = Pick<TransientScopeSpec, "command" | "args" | "cwd" | "env"> & {
  runId: string; incarnation: string; centralCgroup?: string; stdio?: SpawnOptions["stdio"]; budget?: LaneScopeBudget;
};
export type LaneScopePlacement = { ok: true; child: ChildProcess; unit: string; slice: string; cgroupPath: string; invocationId: string } |
  { ok: false; code: "lane-isolation-unavailable" | "lane-scope-unbounded"; reason: string };
type Verified = { ok: true; cgroupPath: string; invocationId: string } | { ok: false; reason: string };

const fail = (reason: string): LaneScopePlacement => ({ ok: false, code: "lane-isolation-unavailable", reason });
const norm = (path: string | undefined): string => (typeof path === "string" ? path.trim().replace(/\/+$/, "") : "");
const Q0 = { MemoryHigh: "1536M", MemoryMax: "2048M", TasksMax: 256, MemorySwapMax: "0", runtimeLimitMs: 10_800_000 };

/** An owner may resize a lane budget; an unreadable value falls back, never to unlimited. */
export function resolveLaneScopeBudget(env: NodeJS.ProcessEnv = process.env): LaneScopeBudget {
  const count = (raw: string | undefined, fallback: number) => (/^\d+$/.test((raw ?? "").trim()) && Number(raw) > 0 ? Number(raw) : fallback);
  const text = (raw: string | undefined, fallback: string) => (raw?.trim() ? raw.trim() : fallback);
  const properties = {
    MemoryHigh: text(env.H2A_RUN_SCOPE_MEMORY_HIGH, Q0.MemoryHigh), MemoryMax: text(env.H2A_RUN_SCOPE_MEMORY_MAX, Q0.MemoryMax),
    TasksMax: count(env.H2A_RUN_SCOPE_TASKS_MAX, Q0.TasksMax), MemorySwapMax: Q0.MemorySwapMax,
  };
  return { properties, runtimeLimitMs: count(env.H2A_RUN_SCOPE_RUNTIME_MAX_MS, Q0.runtimeLimitMs) };
}
/** `required` is the production contract; `off` only simulates a launch (CB01-02 removes the opt-out). */
export const laneScopePolicy = (env: NodeJS.ProcessEnv = process.env): "required" | "off" =>
  (env.H2A_RUN_LANE_SCOPE?.trim().toLowerCase() === "off" ? "off" : "required");
/** The central's own cgroup: the one place a lane must never run. `"/"` means it has no bounded scope. */
export function readLaneCentralCgroup(deps: LaneScopeDeps = {}): string {
  const read = deps.readProcCgroup ?? ((pid: number | "self") => readFileSync(`/proc/${pid}/cgroup`, "utf8"));
  const raw = read("self").split(/\r?\n/).find((entry) => entry.startsWith("0::"))?.slice(3) ?? "unresolved";
  const path = norm(raw);
  if (raw.trim() === "/") return "/";
  if (!path.startsWith("/")) throw new Error("cannot resolve the central cgroup");
  return path;
}
export function buildLaneScopeSpec(request: LaneScopeRequest, deps: LaneScopeDeps = {}): TransientScopeSpec {
  const token = (value: string, label: string): string => {
    const text = String(value ?? "").replace(/[^A-Za-z0-9_.@-]/g, "-").replace(/^[-.]+/, "");
    if (!text || text.length > 64) throw new Error(`invalid lane ${label}`);
    return text;
  };
  const budget = request.budget ?? resolveLaneScopeBudget();
  return {
    unit: `h2a-run-${token(request.runId, "runId")}-${token(request.incarnation, "incarnation")}.scope`,
    slice: LANE_SCOPE_SLICE, ...budget, centralCgroup: request.centralCgroup ?? readLaneCentralCgroup(deps),
    command: request.command, args: [...request.args], cwd: request.cwd, ...(request.env ? { env: request.env } : {}),
  };
}
/** Read the lane pid back until the scope proves active, bounded, and outside the central cgroup. */
async function verifyPlacement(spec: TransientScopeSpec, child: ChildProcess, deps: LaneScopeDeps): Promise<Verified> {
  const read = deps.readProcCgroup ?? ((pid: number | "self") => readFileSync(`/proc/${pid}/cgroup`, "utf8"));
  const deadline = Date.now() + (deps.verifyTimeoutMs ?? 1_500);
  let reason = "scope verification timed out";
  while (child.pid !== undefined && Date.now() < deadline) {
    try {
      const line = read(child.pid).split(/\r?\n/).find((entry) => entry.startsWith("0::")) ?? "";
      const check = verifyScopeCgroup(spec, line.slice(3), deps);
      const shown = check.ok ? inspectTransientScope(spec.unit, deps) : undefined;
      const runtimeOk = shown?.runtimeMaxMs !== undefined && shown.runtimeMaxMs > 0 && shown.runtimeMaxMs <= spec.runtimeLimitMs;
      if (check.ok && shown?.ok && shown.activeState === "active" && shown.invocationId &&
        norm(shown.cgroupPath) === check.cgroupPath && runtimeOk) {
        return { ok: true, cgroupPath: check.cgroupPath, invocationId: shown.invocationId };
      }
      reason = !check.ok ? check.reason : shown?.reason ?? `scope not admitted (${shown?.activeState ?? "unknown"})`;
    } catch {
      reason = "cannot verify the lane cgroup";
    }
    await delay(deps.pollIntervalMs ?? 10);
  }
  return { ok: false, reason };
}
/** Place one h2a_run lane in its own transient scope, or refuse: never fall back to the central's scope. */
export async function launchLaneInScope(request: LaneScopeRequest, deps: LaneScopeDeps = {}): Promise<LaneScopePlacement> {
  if ((deps.platform ?? process.platform) !== "linux") return fail("transient systemd scopes require Linux");
  let spec: TransientScopeSpec, argv: string[];
  try {
    if ((request.centralCgroup ?? readLaneCentralCgroup(deps)) === "/") return { ok: false, code: "lane-scope-unbounded", reason: "the central has no bounded scope" };
    spec = buildLaneScopeSpec(request, deps);
    argv = buildTransientScopeArgs(spec);
  } catch (error) {
    return fail((error as Error).message);
  }
  const spawner = deps.spawn ?? spawn;
  const options: SpawnOptions = { cwd: spec.cwd, ...(spec.env ? { env: spec.env } : {}), shell: false, stdio: request.stdio ?? ["pipe", "pipe", "pipe"] };
  let spawnError: Error | undefined;
  const start = async (command: string, args: readonly string[]) => {
    const child = spawner(command, args, options) as ChildProcess;
    let error: Error | undefined;
    child.once("error", (cause: Error) => { error = cause; });
    const deadline = Date.now() + (deps.verifyTimeoutMs ?? 1_500);
    while (!error && child.pid === undefined && Date.now() < deadline) await delay(deps.pollIntervalMs ?? 5);
    spawnError = error;
    return child;
  };
  let child = await start("systemd-run", argv);
  if (spawnError && ((spawnError as NodeJS.ErrnoException).code === "ENOENT" || /\bENOENT\b/.test(spawnError.message))) {
    // No systemd-run: hand the started lane to the user manager over D-Bus, then verify as usual.
    child = await start(spec.command, spec.args);
    if (spawnError || child.pid === undefined) return fail(spawnError?.message ?? "lane spawn failed");
    const started = startLaneScopeUnit(spec, child.pid, deps);
    if (started.error || started.status !== 0) {
      child.kill("SIGKILL");
      return fail(started.error?.message ?? (started.stderr.trim() || "StartTransientUnit failed"));
    }
  } else if (spawnError) {
    return fail(spawnError.message);
  }
  const verified = await verifyPlacement(spec, child, deps);
  if (!verified.ok) {
    if (child.pid !== undefined) child.kill("SIGKILL");
    return fail(verified.reason);
  }
  return { ok: true, child, unit: spec.unit, slice: spec.slice, cgroupPath: verified.cgroupPath, invocationId: verified.invocationId };
}
