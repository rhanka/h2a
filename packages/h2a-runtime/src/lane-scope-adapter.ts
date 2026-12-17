import type { ChildProcess, SpawnOptions } from "node:child_process";
import { readFileSync } from "node:fs";
import { startVerifiedScope, type LaneScopeDeps, type ScopeProperties, type TransientScopeSpec } from "./lane-scope.js";

export const LANE_SCOPE_SLICE = "h2a-runs.slice";
export type LaneScopeBudget = { properties: ScopeProperties; runtimeLimitMs: number };
export type LaneScopeRequest = Pick<TransientScopeSpec, "command" | "args" | "cwd" | "env"> & {
  runId: string; incarnation: string; centralCgroup?: string; stdio?: SpawnOptions["stdio"]; budget?: LaneScopeBudget;
};
export type LaneScopePlacement = { ok: true; child: ChildProcess; unit: string; slice: string; cgroupPath: string; invocationId: string } |
  { ok: false; code: "lane-isolation-unavailable"; reason: string };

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
  const budget = request.budget ?? resolveLaneScopeBudget(request.env);
  return {
    unit: `h2a-run-${token(request.runId, "runId")}-${token(request.incarnation, "incarnation")}.scope`,
    slice: LANE_SCOPE_SLICE, ...budget, centralCgroup: request.centralCgroup ?? readLaneCentralCgroup(deps),
    command: request.command, args: [...request.args], cwd: request.cwd, ...(request.env ? { env: request.env } : {}),
  };
}
/** Start a verified scope and leave its streams open for the MCP launcher. */
export async function launchLaneInScope(request: LaneScopeRequest, deps: LaneScopeDeps = {}): Promise<LaneScopePlacement> {
  try {
    const spec = buildLaneScopeSpec(request, deps);
    const started = await startVerifiedScope(spec, deps, request.stdio);
    if (!started.ok) return fail(started.reason);
    return {
      ok: true, child: started.proc.ch, unit: spec.unit, slice: spec.slice,
      cgroupPath: started.verifiedPath, invocationId: started.invId,
    };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
