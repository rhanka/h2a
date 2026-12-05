/** From the evidence of the source ports to the snapshot a viewer is granted. Pure and browser-safe. */
import { decisionTargetOf } from "./decisions.js";
import { displayNameOf, parsePaneName } from "./names.js";
import { classifySessions } from "./origin.js";
import type { PaneEvidenceV1 } from "./ports.js";
import { PANE_SCHEMA_VERSION, type PaneDecisionV1, type PaneSessionV1, type PaneSnapshotV1, type PaneTier } from "./schema.js";
import { projectTier } from "./tree.js";

/** `tier`: what the viewer's grant allows; `named` needs a `pane-v1` grant. */
export type PaneViewer = Readonly<{ tier: PaneTier }>;

/** Classifies, names, types the decision targets, then projects the viewer's tier. */
export function buildPaneSnapshot(evidence: PaneEvidenceV1, viewer: PaneViewer, now: number): PaneSnapshotV1 {
  const sessions = classifySessions(evidence.sessions, evidence.parentPidOf).map((row, index): PaneSessionV1 => {
    const { naming, presence } = evidence.sessions[index]!;
    const role = naming?.role ?? (naming?.name ? parsePaneName(naming.name)?.role : undefined);
    return { ...row, ...(naming ? { name: displayNameOf(naming) } : {}), ...(role ? { role } : {}), ...presence };
  });
  const policy = evidence.targetPolicy;
  const decisions = evidence.decisions?.map(({ id, sessionRef, row }): PaneDecisionV1 =>
    ({ ref: id, ...(sessionRef !== undefined ? { sessionRef } : {}), target: policy ? decisionTargetOf(row, policy) : { kind: "none", reason: "no-policy" } }));
  return projectTier({ schemaVersion: PANE_SCHEMA_VERSION, tier: "named", generatedAt: now, sessions, ...(decisions ? { decisions } : {}) }, viewer.tier);
}
