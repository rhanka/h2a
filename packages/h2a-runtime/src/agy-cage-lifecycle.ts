import type { FixedScopeSpec, LaneScopeDeps, ScopeAllocation, ScopeIdentity, ScopeStopResult } from "./lane-scope.js";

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
  compose?: { inspect: (project: string) => readonly ComposeResource[]; down: (project: string, owned: readonly ComposeResource[]) => void };
  release: (manifest: AgyOwnership) => void | Promise<void>;
};
type Prepared = {
  manifest: AgyOwnership;
  scopeSpec: (command: string, args: readonly string[], env?: NodeJS.ProcessEnv) => FixedScopeSpec;
  recordScopeStarted: (identity: ScopeIdentity) => void;
  attachSignalHandlers: (target: Pick<NodeJS.EventEmitter, "on" | "removeListener">) => () => void;
  finalize: (outcome: Outcome, proof?: ScopeStopResult) => Promise<AgyOwnership>;
};

export function prepareAgyCageRun(_input: Input, _deps: AgyLifecycleDeps): Prepared {
  throw new Error("C5 lifecycle RED");
}

export async function reconcileOrphanedRuns(_runDir: string, _tmpBase: string, _deps: AgyLifecycleDeps): Promise<AgyOwnership[]> {
  throw new Error("C5 orphan recovery RED");
}
