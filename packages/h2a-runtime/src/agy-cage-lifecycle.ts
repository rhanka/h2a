import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  allocateScopeRun, canonicalScopeDirectory, persistScopeOwnership, removeScopeRunTmp, stopTransientScope,
  validateScopeTmpBase, type FixedScopeSpec, type LaneScopeDeps, type ScopeAllocation, type ScopeIdentity, type ScopeStopResult,
} from "./lane-scope.js";
const SLICE = "h2a-agents.slice";
const SCHEMA = "h2a.lane-ownership.v1";
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type Outcome = { exitCode?: number | null; signal?: NodeJS.Signals | null; error?: string; launchFailed?: boolean };
type Terminal = "done" | "failed" | "cancelled" | "interrupted";
type Input = {
  runId: string; conductor: string; lane: string; worktree: string; repoRoot: string; trustedRunDir: string;
  tmpBase: string; centralCgroup: string; model: string; briefRef: string; tasksMax?: number; composeProjects?: readonly string[];
};
export type AgyOwnership = ScopeAllocation & Pick<Input, "runId" | "conductor" | "lane" | "repoRoot" | "worktree" |
  "model" | "briefRef" | "centralCgroup"> & {
  schema: typeof SCHEMA; slice: typeof SLICE; scopeUnit: string; startedAt: string; logFile: string; doneFile: string;
  reportFile: string; composeProjects: readonly string[]; identity?: ScopeIdentity; outcome?: Outcome;
  state: Terminal | "starting" | "running" | "quarantined" | "cleanup-pending" | "release-pending";
  capacityRetained?: boolean; finishedAt?: string; terminationVerified?: boolean;
};
type ComposeResource = { id: string; runId: string; scopeUnit: string };
export type AgyLifecycleDeps = {
  scope?: LaneScopeDeps;
  // The host inventories containers, networks and volumes and removes only the supplied resource identities.
  compose?: { inspect: (project: string) => readonly ComposeResource[]; down: (project: string, owned: readonly ComposeResource[]) => void };
  release: (manifest: AgyOwnership) => void | Promise<void>;
};
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value);
const unitFor = ({ conductor, lane, runId }: Pick<Input, "conductor" | "lane" | "runId">) =>
  `h2a-${conductor}--${lane}-${runId}.scope`;
function stop(run: AgyOwnership, deps: AgyLifecycleDeps): ScopeStopResult | undefined {
  if (!run.identity || run.terminationVerified) return;
  const target = { ...run.identity, slice: run.slice, centralCgroup: run.centralCgroup };
  return stopTransientScope(run.scopeUnit, target, deps.scope);
}
async function finish(
  path: string, run: AgyOwnership, tmpBase: string, deps: AgyLifecycleDeps, state: Terminal,
  proof?: ScopeStopResult,
): Promise<AgyOwnership> {
  const save = (patch: Partial<AgyOwnership>) => {
    run = { ...run, ...patch };
    persistScopeOwnership(path, run);
    return run;
  };
  const stopped = proof?.stopped && proof.populatedZero && proof.invocationId === run.identity?.invocationId &&
    proof.cgroupPath === run.identity?.cgroupPath && Boolean(run.identity);
  if (!run.terminationVerified && !stopped) {
    return save({ state: "quarantined", capacityRetained: true });
  }
  if (run.state !== "release-pending") {
    save({ state: "cleanup-pending", terminationVerified: true, capacityRetained: true });
    try {
      const base = validateScopeTmpBase(tmpBase, [run.worktree, run.repoRoot, dirname(path)]);
      const cleaned = run.composeProjects.map((project) => {
        if (!id(project) || !deps.compose) return false;
        const owned = deps.compose.inspect(project);
        if (owned.some((r) => !r.id || r.runId !== run.runId || r.scopeUnit !== run.scopeUnit)) return false;
        if (owned.length) deps.compose.down(project, owned);
        return true;
      });
      if (cleaned.includes(false)) return run;
      removeScopeRunTmp(base, run);
    } catch {
      return run;
    }
    save({ state: "release-pending" });
  }
  try {
    await deps.release(structuredClone(run));
  } catch {
    return run;
  }
  return save({ state, capacityRetained: false, finishedAt: new Date().toISOString() });
}
export function prepareAgyCageRun(input: Input, deps: AgyLifecycleDeps) {
  const { trustedRunDir, tmpBase, tasksMax, composeProjects = [], ...details } = input;
  const { runId, lane, conductor, worktree, repoRoot, centralCgroup } = details;
  if (![runId, lane, conductor, ...composeProjects].every(id)) throw new Error("invalid AGY ownership name");
  [worktree, repoRoot].forEach(canonicalScopeDirectory);
  validateScopeTmpBase(trustedRunDir, [worktree]);
  validateScopeTmpBase(tmpBase, [worktree, repoRoot, trustedRunDir]);
  const prefix = join(trustedRunDir, runId);
  const path = `${prefix}.lane.json`;
  const initial = {
    ...details, scopeUnit: unitFor(details), composeProjects: [...new Set(composeProjects)], schema: SCHEMA, slice: SLICE,
    startedAt: new Date().toISOString(), state: "starting" as const, logFile: `${prefix}.log`,
    doneFile: `${prefix}.done`, reportFile: `${prefix}-last.md`,
  } satisfies Omit<AgyOwnership, keyof ScopeAllocation>;
  let run: AgyOwnership = { ...initial, ...allocateScopeRun(path, tmpBase, initial) };
  let signal: NodeJS.Signals | undefined;
  let signalStop: ScopeStopResult | undefined;
  let finalizing: Promise<AgyOwnership> | undefined;
  return {
    get manifest() { return structuredClone(run); },
    scopeSpec: (command: string, args: readonly string[], env?: NodeJS.ProcessEnv): FixedScopeSpec => ({
      budget: "fixed", unit: initial.scopeUnit, slice: SLICE, nice: 19, centralCgroup, command, args, cwd: worktree,
      properties: { MemoryMax: "8G", CPUQuota: "300%", IOWeight: 50, ...(tasksMax === undefined ? {} : { TasksMax: tasksMax }) },
      ...(env ? { env } : {}),
    }),
    recordScopeStarted(identity: ScopeIdentity) {
      if (run.identity || finalizing) throw new Error("AGY scope already recorded or finalizing");
      run = { ...run, identity: { ...identity }, state: "running" };
      persistScopeOwnership(path, run);
      if (signal) throw new Error("AGY scope cancelled before release");
    },
    attachSignalHandlers(target: Pick<NodeJS.EventEmitter, "on" | "removeListener">) {
      const listeners = SIGNALS.map((name) => {
        const requestStop = () => {
          if (signal || finalizing) return;
          signal = name;
          signalStop = stop(run, deps);
        };
        target.on(name, requestStop);
        return () => target.removeListener(name, requestStop);
      });
      return () => listeners.forEach((detach) => detach());
    },
    finalize(outcome: Outcome, proof?: ScopeStopResult | "not-started") {
      return finalizing ??= Promise.resolve().then(async () => {
        const status = { ...outcome, ...(signal ? { signal } : {}) };
        const success = status.exitCode === 0 && !status.launchFailed && status.error === undefined && proof !== "not-started";
        const state = status.signal ? "cancelled" : success ? "done" : "failed";
        const runStatus = { ...run, outcome: status, terminationVerified: proof === "not-started" && !run.identity };
        run = await finish(path, runStatus, tmpBase, deps, state, signalStop ??
          (typeof proof === "object" && proof.populatedZero ? proof : stop(run, deps)));
        return run;
      });
    },
  };
}
/** Called during supervisor recovery while it holds exclusive ownership of the run directory. */
export async function reconcileOrphanedRuns(runDir: string, tmpBase: string, deps: AgyLifecycleDeps): Promise<AgyOwnership[]> {
  const results: AgyOwnership[] = [];
  for (const entry of readdirSync(canonicalScopeDirectory(runDir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".lane.json")) continue;
    const path = join(runDir, entry.name);
    try {
      const run = JSON.parse(readFileSync(path, "utf8")) as AgyOwnership;
      if (!run || run.schema !== SCHEMA || run.slice !== SLICE || ![run.runId, run.lane, run.conductor].every(id) ||
          entry.name !== `${run.runId}.lane.json` || run.scopeUnit !== unitFor(run) || run.finishedAt) continue;
      results.push(await finish(path, run, tmpBase, deps, "interrupted", stop(run, deps)));
    } catch {
      continue;
    }
  }
  return results;
}
