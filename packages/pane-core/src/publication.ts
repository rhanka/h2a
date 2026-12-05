/**
 * Publication adapter: the station sends its snapshot on the session relay under the field set `pane-v1` when the mesh
 * module `pane` is available. Anything else is a typed `unavailable`, never a throw. Pure: the host injects probe and relay.
 */
import { remoteTargetOf } from "./decisions.js";
import { PANE_FIELD_SET, type PaneSnapshotV1, type PaneTier } from "./schema.js";
import { projectTier } from "./tree.js";

/** Catalog id of the mesh module that binds this library. */
export const PANE_MODULE_ID = "pane";
/** A module capability record of the mesh `probe()`, as far as publication reads it. */
export type PaneModuleRecord = Readonly<{ availability: string; reason?: string | undefined }>;
/** `probe`: the metadata-only probe of the mesh modules. `publish`: one snapshot on the session relay, under the field set. */
export type PanePublicationPorts = Readonly<{
  probe: () => Promise<Readonly<Record<string, PaneModuleRecord | undefined>>>;
  publish: (fieldSet: typeof PANE_FIELD_SET, snapshot: PaneSnapshotV1) => Promise<void>;
}>;
export type PanePublicationV1 = Readonly<{ status: "published"; tier: PaneTier; sessions: number } | { status: "unavailable"; reason: string }>;

/** The snapshot that crosses the relay: the granted tier, and no local render among its decision targets. */
export function relaySnapshotOf(snapshot: PaneSnapshotV1, tier: PaneTier): PaneSnapshotV1 {
  const granted = projectTier(snapshot, tier);
  return granted.decisions ? { ...granted, decisions: granted.decisions.map((decision) => ({ ...decision, target: remoteTargetOf(decision.target) })) } : granted;
}

const reasonOf = (error: unknown, fallback: string): string => {
  const { reason, code } = (typeof error === "object" && error !== null ? error : {}) as { reason?: unknown; code?: unknown };
  return typeof reason === "string" && reason ? reason : typeof code === "string" && code ? code : fallback;
};

/** Probes, then publishes. The mesh's own refusal reason is kept as is; a module the catalog does not know is `not_catalogued`. */
export async function publishPaneSnapshot(snapshot: PaneSnapshotV1, tier: PaneTier, ports: PanePublicationPorts): Promise<PanePublicationV1> {
  const unavailable = (reason: string): PanePublicationV1 => ({ status: "unavailable", reason });
  let record: PaneModuleRecord | undefined;
  try { record = (await ports.probe())[PANE_MODULE_ID]; } catch (error) { return unavailable(reasonOf(error, "probe_failed")); }
  if (record?.availability !== "available") return unavailable(record?.reason || "not_catalogued");
  const wire = relaySnapshotOf(snapshot, tier);
  try { await ports.publish(PANE_FIELD_SET, wire); } catch (error) { return unavailable(reasonOf(error, "publish_failed")); }
  return { status: "published", tier: wire.tier, sessions: wire.sessions.length };
}

/** The footer line of a host while the remote pane is off; the remote client keeps the coarse listing with the same reason. */
export const panePublicationFooter = (result: PanePublicationV1): string | undefined => (result.status === "unavailable" ? `remote pane off: ${result.reason}` : undefined);
