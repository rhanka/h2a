import type { CommandOutput, LaneScopeDeps, TransientScopeSpec } from "./lane-scope.js";

export const AGY_CAGE_SLICE = "h2a-agents.slice" as const;
export const AGY_CAGE_OWNERSHIP_SCHEMA = "h2a.lane-ownership.v1" as const;
export const AGY_CAGE_NICE = 19 as const;
export const AGY_CAGE_ENVELOPE = { MemoryMax: "8G", CPUQuota: "300%", IOWeight: 50 } as const;
export type LaneTerminalState = "starting" | "done" | "failed" | "cancelled" | "interrupted" | "quarantined";
export type LaneOwnershipManifestV1 = {
  schema: typeof AGY_CAGE_OWNERSHIP_SCHEMA; runId: string; lane: string; conductor: string; slice: string;
  scopeUnit: string; worktree: string; repoRoot: string; model: string; briefRef: string; tmpDir: string;
  logFile: string; doneFile: string; reportFile: string; composeProjects: readonly string[]; startedAt: string;
  startedEpoch: number; state: LaneTerminalState; exitCode?: number | null; signal?: NodeJS.Signals | null;
  error?: string; finishedAt?: string; finalizedAt?: string; recovered?: boolean; capacityRetained?: boolean;
};
export type PrepareAgyRunInput = {
  runId: string; laneName: string; conductor: string; worktree: string; repoRoot: string; model: string;
  briefRef: string; trustedRunDir: string; tmpBase: string; command: string; args: readonly string[];
  env?: NodeJS.ProcessEnv; tasksMax?: number; centralCgroup?: string; composeProjects?: readonly string[];
};
export type FinalizeOutcome = {
  exitCode?: number | null; signal?: NodeJS.Signals | null; launchFailed?: boolean; error?: string;
  cgroupPath?: string; recovered?: boolean;
};
export type LifecycleDeps = LaneScopeDeps & {
  runDocker?: (a: readonly string[]) => CommandOutput; now?: () => Date;
  inspectScope?: (u: string) => { active: boolean; cgroupPath?: string; populated?: boolean };
  onReleaseAdmission?: (m: LaneOwnershipManifestV1) => void | Promise<void>;
};
export type PreparedAgyCageRun = {
  manifest: LaneOwnershipManifestV1; manifestPath: string; scopeSpec: TransientScopeSpec;
  finalize: (o: FinalizeOutcome) => Promise<LaneOwnershipManifestV1>;
  attachSignalHandlers: (
    t?: Pick<NodeJS.EventEmitter, "on" | "removeListener">, g?: () => string | undefined,
  ) => () => void;
};

/** Build the AGY-CAGE-01 transient systemd unit name. */
export function buildAgyScopeUnit(_conductor: string, _laneName: string, _runId: string): string {
  throw new Error("not implemented");
}
/** Build an AGY-CAGE-01 TransientScopeSpec reusing lane-scope. */
export function buildAgyScopeSpec(
  _input: Pick<PrepareAgyRunInput, "conductor" | "laneName" | "runId" | "command" | "args" | "env" | "tasksMax"
    | "centralCgroup"> & { cwd: string },
): TransientScopeSpec {
  throw new Error("not implemented");
}
/** Allocate private tmp, persist h2a.lane-ownership.v1 before spawn, and return idempotent finalizer. */
export function prepareAgyCageRun(_input: PrepareAgyRunInput, _deps: LifecycleDeps = {}): PreparedAgyCageRun {
  throw new Error("not implemented");
}
/** Reconcile non-finalized h2a.lane-ownership.v1 runs in trustedRunDir on supervisor recovery. */
export async function reconcileOrphanedRuns(
  _trustedRunDir: string,
  _deps: LifecycleDeps = {},
): Promise<readonly LaneOwnershipManifestV1[]> {
  throw new Error("not implemented");
}
