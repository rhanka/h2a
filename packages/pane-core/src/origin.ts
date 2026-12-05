/**
 * Origin classifier: where a session row comes from, and which row it hangs under.
 *
 * Pure and browser-safe: the host hands over the evidence it already holds (registry row, subagent
 * directory, process table) and reads back the coarse part of each `PaneSessionV1`.
 */
import type { PaneLifecycle, PaneOrigin, PaneSessionV1 } from "./schema.js";

/**
 * `registry`: the launching host holds a row for the session; `attested`: the row carries a launch
 * attestation; `delegatorRef`: the session that asked for the launch.
 * `subagent`: a child transcript of the conversation `conversationRef`, nested under `parentAgentRef`
 * when its meta names a parent agent.
 * `pid`: its agent process, while it runs.
 * `closedAt`: the worker has exited, or the subagent is closed (finished, result seen, or idle too long).
 */
export type OriginEvidenceV1 = Readonly<{
  ref: string;
  registry?: Readonly<{ attested: boolean; delegatorRef?: string | undefined }> | undefined;
  subagent?: Readonly<{ conversationRef: string; parentAgentRef?: string | undefined }> | undefined;
  pid?: number | undefined;
  closedAt?: number | undefined;
}>;

/**
 * One coarse row per evidence, in the same order. First match wins:
 * - `child` of its parent agent or conversation (subagent), of its delegator (registry link), or of the
 *   nearest row above its process: a lane started from a session hangs under its spawner;
 * - `h2a-launched`: a registry row with a launch attestation and no parent;
 * - `external`: anything else, an agent CLI nobody listed here started.
 * `parentPidOf` is the process table, pid to parent pid; a row never names itself as its parent.
 */
export function classifySessions(
  evidence: readonly OriginEvidenceV1[], parentPidOf: (pid: number) => number | undefined = () => undefined,
): PaneSessionV1[] {
  const refOfPid = new Map<number, string>();
  for (const row of evidence) if (row.pid !== undefined && row.closedAt === undefined) refOfPid.set(row.pid, row.ref);
  const rowAbove = (pid: number): string | undefined => {
    const seen = new Set([pid]);
    for (let cursor = parentPidOf(pid); cursor !== undefined && cursor > 1 && !seen.has(cursor); cursor = parentPidOf(cursor)) {
      seen.add(cursor);
      const ref = refOfPid.get(cursor);
      if (ref !== undefined) return ref;
    }
    return undefined;
  };
  return evidence.map((row) => {
    const links = [row.subagent?.parentAgentRef ?? row.subagent?.conversationRef, row.registry?.delegatorRef,
      row.pid === undefined || row.closedAt !== undefined ? undefined : rowAbove(row.pid)];
    const parentRef = links.find((ref) => ref !== undefined && ref !== row.ref);
    const origin: PaneOrigin = parentRef !== undefined ? "child" : row.registry?.attested ? "h2a-launched" : "external";
    const lifecycle: PaneLifecycle = row.closedAt === undefined ? { lifecycle: "live" } : { lifecycle: "closed", closedAt: row.closedAt };
    return { ref: row.ref, origin, ...(parentRef !== undefined ? { parentRef } : {}), ...lifecycle };
  });
}
