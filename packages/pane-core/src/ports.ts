/**
 * Ports and intents: what a host supplies (`SourcePorts`), what it offers (`HostPorts`), and the plan of an intent.
 *
 * Pure and browser-safe. A renderer sends a ref, never a target: the host plans the action from its own snapshot,
 * so a target is sanctioned on the station whatever the wire carried.
 */
import type { DecisionTargetPolicy, DecisionTargetRow, PaneFileRefV1 } from "./decisions.js";
import type { NameEvidenceV1 } from "./names.js";
import type { OriginEvidenceV1 } from "./origin.js";
import { PANE_SCHEMA_VERSION, type PaneIntentV1, type PaneSnapshotV1, type PresenceActivityV1 } from "./schema.js";

/** One session: where it comes from, what names it, and its presence when one is known. */
export type SessionEvidenceV1 = OriginEvidenceV1 & Readonly<{ naming?: NameEvidenceV1 | undefined; presence?: PresenceActivityV1 | undefined }>;
/** One decision: its id, the session row it belongs to, and what its target is read from. */
export type DecisionEvidenceV1 = Readonly<{ id: string; sessionRef?: string | undefined; row: DecisionTargetRow }>;
/** `parentPidOf`: the process table. `targetPolicy`: the link policy; without it no decision has a target. */
export type PaneEvidenceV1 = Readonly<{
  sessions: readonly SessionEvidenceV1[]; decisions?: readonly DecisionEvidenceV1[] | undefined;
  parentPidOf?: ((pid: number) => number | undefined) | undefined; targetPolicy?: DecisionTargetPolicy | undefined;
}>;

/** What a host supplies, read once per snapshot. `fleet`, `activity` and `transcripts` join with their modules. */
export type SourcePorts = Readonly<{
  sessions: (now: number) => readonly SessionEvidenceV1[]; decisions?: ((now: number) => readonly DecisionEvidenceV1[]) | undefined;
}> & Pick<PaneEvidenceV1, "parentPidOf" | "targetPolicy">;

export const readSources = (ports: SourcePorts, now: number): PaneEvidenceV1 =>
  ({ sessions: ports.sessions(now), decisions: ports.decisions?.(now), parentPidOf: ports.parentPidOf, targetPolicy: ports.targetPolicy });

/** What a host offers: a read-only viewer, an opener with a fixed argv, a session focus without takeover. Each returns whether it acted. */
export type HostPorts = Readonly<{
  view: (file: PaneFileRefV1) => boolean; open: (target: Readonly<{ url: string } | { file: PaneFileRefV1 }>) => boolean; focus: (sessionRef: string) => boolean;
}>;

export type HostActionV1 = Readonly<
  { port: "view"; file: PaneFileRefV1 } | { port: "open"; url: string } | { port: "open"; file: PaneFileRefV1 } | { port: "focus"; sessionRef: string }>;
export type IntentPlanV1 = Readonly<{ ok: true; action: HostActionV1 } | { ok: false; reason: string }>;

/** The host action of an intent, or a refusal that names its reason. A read-only snapshot, of a higher version, plans nothing. */
export function planIntent(snapshot: PaneSnapshotV1, intent: PaneIntentV1): IntentPlanV1 {
  const refuse = (reason: string): IntentPlanV1 => ({ ok: false, reason });
  if (snapshot.schemaVersion !== PANE_SCHEMA_VERSION || intent?.schemaVersion !== PANE_SCHEMA_VERSION) return refuse("unsupported-version");
  const focus = (sessionRef: string, gone: string, closed: string): IntentPlanV1 => {
    const row = snapshot.sessions.find((session) => session.ref === sessionRef);
    return row === undefined ? refuse(gone) : row.lifecycle === "closed" ? refuse(closed) : { ok: true, action: { port: "focus", sessionRef } };
  };
  if (intent.kind === "focus-session" && typeof intent.sessionRef === "string") return focus(intent.sessionRef, "unknown-session", "session-closed");
  if (intent.kind !== "activate-decision" || typeof intent.decisionRef !== "string") return refuse("malformed-intent");
  const target = snapshot.decisions?.find((decision) => decision.ref === intent.decisionRef)?.target;
  if (target === undefined) return refuse("unknown-decision");
  if (target.kind === "none") return refuse(target.reason);
  if (target.kind === "question") return focus(target.sessionRef, "asker-ended", "asker-ended");
  if (target.kind === "markdown") return { ok: true, action: { port: "view", file: { root: target.root, relPath: target.relPath } } };
  return { ok: true, action: "url" in target ? { port: "open", url: target.url } : { port: "open", file: target.file } };
}

export type IntentOutcomeV1 = Readonly<{ outcome: "shown" | "opened" | "focused" } | { outcome: "refused"; reason: string }>;

/** Runs a plan through the host ports: `shown`, `opened`, `focused`, or a refusal that names its reason. A refused plan calls no port. */
export function runIntent(plan: IntentPlanV1, ports: HostPorts): IntentOutcomeV1 {
  if (!plan.ok) return { outcome: "refused", reason: plan.reason };
  const { action } = plan, refused = (reason: string): IntentOutcomeV1 => ({ outcome: "refused", reason });
  if (action.port === "view") return ports.view(action.file) ? { outcome: "shown" } : refused("unreadable-file");
  if (action.port === "focus") return ports.focus(action.sessionRef) ? { outcome: "focused" } : refused("focus-unavailable");
  return ports.open("url" in action ? { url: action.url } : { file: action.file }) ? { outcome: "opened" } : refused("opener-unavailable");
}
