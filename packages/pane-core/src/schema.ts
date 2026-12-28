/**
 * Pane wire schema: the snapshot both renderers draw. Pure and browser-safe.
 *
 * Within `schemaVersion` 1 fields are only added, so a reader keeps what it does not know; a higher version
 * is drawn read-only. Times are epoch milliseconds, except `lastProgressAt` (ISO 8601).
 */
import type { DecisionTargetV1 } from "./decisions.js";

export const PANE_SCHEMA_VERSION = 1;
/** Field set of the session relay that carries the `named` tier. */
export const PANE_FIELD_SET = "pane-v1";

/** `coarse`: origin, parent, lifecycle and age bucket. `named`, under a `pane-v1` grant: adds name, role, activity and loop. */
export type PaneTier = "coarse" | "named";
export type PaneOrigin = "h2a-launched" | "child" | "external";
export type PaneLifecycle = Readonly<{ lifecycle: "live" } | { lifecycle: "closed"; closedAt: number }>;
/** `day`: closed for less than 24 h. `aged`: closed for longer, folded behind its parent's counter. Set on the snapshot's clock. */
export type PaneAgeBucket = "live" | "day" | "aged";
/** `lastProgressAt`: turn event, transcript append, pty output or CPU; never the heartbeat. */
export type PresenceActivityV1 = Readonly<{
  activity: "working" | "waiting_human" | "waiting_background" | "idle";
  loop?: Readonly<{ type: "claude-cron" | "claude-wakeup" | "h2a-loop" | "cron"; suspended: boolean }> | undefined;
  lastProgressAt: string;
  activitySource: "hook" | "record" | "rollout" | "pty";
}>;
/** `conforming`: follows the launch grammar. `derived`: display name, never written back. */
export type PaneName = Readonly<{ text: string; source: "conforming" | "derived" | "unknown" }>;
/** One session row. `ref` is unique in its snapshot; `parentRef` names another row of it. */
export type PaneSessionV1 = Readonly<{ ref: string; origin: PaneOrigin; parentRef?: string | undefined; name?: PaneName | undefined; role?: string | undefined }>
  & PaneLifecycle & Partial<PresenceActivityV1> & Readonly<{ ageBucket?: PaneAgeBucket | undefined }>;
/** One decision row, named tier only. `sessionRef`: the session row it belongs to. Other lanes add its title, level and scope. */
export type PaneDecisionV1 = Readonly<{ ref: string; sessionRef?: string | undefined; target: DecisionTargetV1 }>;
export type PaneSnapshotV1 = Readonly<{
  schemaVersion: number; tier: PaneTier; generatedAt: number; sessions: readonly PaneSessionV1[]; decisions?: readonly PaneDecisionV1[] | undefined;
}>;
/** What a renderer sends back: the ref of a row, never a target. */
export type PaneIntentV1 = Readonly<{ schemaVersion: number }
  & ({ kind: "activate-decision"; decisionRef: string } | { kind: "focus-session"; sessionRef: string })>;
/** `readOnly`: written by a higher schema version, so the reader draws it and sends no intent. */
export type PaneSnapshotRead = Readonly<{ ok: true; snapshot: PaneSnapshotV1; readOnly: boolean } | { ok: false; reason: string }>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isSession = (row: unknown): boolean => isRecord(row) && typeof row.ref === "string" && row.ref !== ""
  && ["h2a-launched", "child", "external"].includes(row.origin as string) && (row.parentRef === undefined || typeof row.parentRef === "string")
  && (row.lifecycle === "live" || (row.lifecycle === "closed" && Number.isFinite(row.closedAt)));
const isDecision = (row: unknown): boolean => isRecord(row) && typeof row.ref === "string" && isRecord(row.target) && typeof row.target.kind === "string";

/** Reads a snapshot off the wire: checks what every tier carries, keeps added fields, names each refusal. */
export function readPaneSnapshot(value: unknown): PaneSnapshotRead {
  if (!isRecord(value)) return { ok: false, reason: "not-a-snapshot" };
  const version = value.schemaVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version < PANE_SCHEMA_VERSION) return { ok: false, reason: "unsupported-version" };
  if (value.tier !== "coarse" && value.tier !== "named") return { ok: false, reason: "unknown-tier" };
  if (!Number.isFinite(value.generatedAt) || !Array.isArray(value.sessions)) return { ok: false, reason: "malformed-snapshot" };
  if (!value.sessions.every(isSession)) return { ok: false, reason: "malformed-session" };
  if (value.decisions !== undefined && !(Array.isArray(value.decisions) && value.decisions.every(isDecision))) return { ok: false, reason: "malformed-decision" };
  if (new Set(value.sessions.map((row: { ref: string }) => row.ref)).size !== value.sessions.length) return { ok: false, reason: "duplicate-ref" };
  return { ok: true, snapshot: value as PaneSnapshotV1, readOnly: version > PANE_SCHEMA_VERSION };
}
