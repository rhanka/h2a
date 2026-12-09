/**
 * Lot 2a — H-WT-REAP, increment 1b: the DECISION ENGINE.
 *
 * This module is the upper half of the reaper's decision. It owns the batch:
 * it re-resolves the gate at report time (the sentinels are polled, never
 * cached), classifies every lane through `classifyLane` of increment 1a, and
 * renders the dry-run report that the CLI prints.
 *
 * It never renames, never writes a ref and never removes anything: `applied` is
 * the literal false, because an open gate is a permission handed to the
 * destructive increments, not an act performed here. The destructive half
 * (quarantine, archive, restore, ledger) consumes these rows and refuses to act
 * on anything that is not `eligible`.
 */
import { classifyLane, reapEnabled } from "./wt-reap-core.js";
import type { LaneFactsV1, ReapGate, ReapGateInput, ReapLaneV1, ReapVerdictName } from "./wt-reap-types.js";

export type ReapReportRow = Readonly<{
  laneId: string;
  worktreePath: string;
  verdict: ReapVerdictName;
  manual: boolean;
  detail?: string;
  action: "dry_run";
}>;

export type ReapReport = Readonly<{
  enabled: boolean;
  reason: ReapGate["reason"];
  /** Always false here: this module never acts, an enabled gate only authorizes the caller. */
  applied: false;
  /**
   * Nothing is reapable unless the gate is open. A closed gate still renders
   * its rows — the dry-run report is the point — so `verdict` alone is not a
   * green light: consumers gate on this field, derived from the gate and never
   * from the rows.
   */
  authorized: boolean;
  rows: readonly ReapReportRow[];
}>;

/**
 * Build the report for a batch. `applied` is the literal false because this
 * module owns no mutation: an enabled gate is permission, not an act.
 */
export function reapCandidateReport(
  lanes: readonly ReapLaneV1[],
  facts: LaneFactsV1,
  input: ReapGateInput,
): ReapReport {
  const gate = reapEnabled(input);
  return {
    enabled: gate.enabled,
    reason: gate.reason,
    applied: false,
    authorized: gate.enabled,
    rows: lanes.map((lane) => {
      const verdict = classifyLane(lane, facts);
      return { laneId: lane.laneId, worktreePath: lane.worktreePath, ...verdict, action: "dry_run" as const };
    }),
  };
}
