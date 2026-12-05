import { describe, expect, it } from "vitest";
import { buildPaneSnapshot, panePublicationFooter, publishPaneSnapshot, readPaneSnapshot, readSources, type PanePublicationPorts, type PaneSnapshotV1, type SourcePorts } from "./index.js";

const at = Date.UTC(2026, 1, 5, 12);
const sources: SourcePorts = {
  sessions: () => [
    { ref: "s1", registry: { attested: true }, pid: 200, naming: { name: "orchard-cond", ws: "orchard" },
      presence: { activity: "working", lastProgressAt: "2026-02-05T11:59:00.000Z", activitySource: "hook" } },
    { ref: "s2", pid: 300, naming: { name: "muse-cp1a", ws: "orchard", role: "build" } },
    { ref: "s3", subagent: { conversationRef: "s1" }, closedAt: at - 3_600_000 }],
  decisions: () => [{ id: "d-render", sessionRef: "s1", row: { ref: "/repo/out/dossier.html" } }, { id: "d-ask", row: { question: { liveAskers: ["s1"] } } }],
  parentPidOf: (pid) => (pid === 300 ? 200 : undefined),
  targetPolicy: { roots: { journal: "/repo" }, hosts: [], realpath: (path) => path, stat: () => ({ file: true, size: 900 }) },
};
const named = buildPaneSnapshot(readSources(sources, at), { tier: "named" }, at);
const mesh = (record?: { availability: string; reason?: string }) => {
  const sent: [string, PaneSnapshotV1][] = [];
  const ports: PanePublicationPorts = { probe: async () => ({ pane: record, "workspace-store": { availability: "available" } }), publish: async (fieldSet, snapshot) => void sent.push([fieldSet, snapshot]) };
  return { sent, ports };
};

describe("pane-core snapshot and publication", () => {
  it("builds the snapshot a viewer is granted from the source ports", () => {
    expect(named.sessions).toEqual([
      { ref: "s1", origin: "h2a-launched", lifecycle: "live", ageBucket: "live", name: { text: "orchard-cond", source: "conforming" }, role: "cond",
        activity: "working", lastProgressAt: "2026-02-05T11:59:00.000Z", activitySource: "hook" },
      { ref: "s2", origin: "child", parentRef: "s1", lifecycle: "live", ageBucket: "live", name: { text: "≠ orchard-build · muse-cp1a", source: "derived" }, role: "build" },
      { ref: "s3", origin: "child", parentRef: "s1", lifecycle: "closed", closedAt: at - 3_600_000, ageBucket: "day" }]);
    expect(named.decisions).toEqual([{ ref: "d-render", sessionRef: "s1", target: { kind: "dossier", file: { root: "journal", relPath: "out/dossier.html" } } },
      { ref: "d-ask", target: { kind: "question", sessionRef: "s1" } }]);
    expect(readPaneSnapshot(JSON.parse(JSON.stringify(named)))).toMatchObject({ ok: true, readOnly: false });
    const coarse = buildPaneSnapshot(readSources(sources, at), { tier: "coarse" }, at);
    expect([coarse.tier, coarse.decisions, coarse.sessions[1]]).toEqual(["coarse", undefined, { ref: "s2", origin: "child", parentRef: "s1", lifecycle: "live", ageBucket: "live" }]);
    expect(buildPaneSnapshot({ sessions: [], decisions: [{ id: "d", row: { ref: "/repo/plan.md" } }] }, { tier: "named" }, at).decisions).toEqual([{ ref: "d", target: { kind: "none", reason: "no-policy" } }]);
  });

  it("publishes under pane-v1 when the mesh module is available, and keeps a local render on the station", async () => {
    const { sent, ports } = mesh({ availability: "available" });
    expect(await publishPaneSnapshot(named, "named", ports)).toEqual({ status: "published", tier: "named", sessions: 3 });
    expect(sent.map(([fieldSet, snapshot]) => [fieldSet, snapshot.tier, snapshot.decisions?.map((decision) => decision.target)])).toEqual([["pane-v1", "named",
      [{ kind: "none", reason: "station-only" }, { kind: "question", sessionRef: "s1" }]]]);
    expect(await publishPaneSnapshot(named, "coarse", ports)).toEqual({ status: "published", tier: "coarse", sessions: 3 });
    expect([sent[1]![1].decisions, Object.keys(sent[1]![1].sessions[0]!)]).toEqual([undefined, ["ref", "origin", "lifecycle", "ageBucket"]]);
  });

  it("returns a typed unavailable, publishes nothing, and words the footer", async () => {
    const off = async (record?: { availability: string; reason?: string }) => { const { sent, ports } = mesh(record); return [await publishPaneSnapshot(named, "named", ports), sent.length]; };
    expect([await off(undefined), await off({ availability: "unprobed" })]).toEqual(Array(2).fill([{ status: "unavailable", reason: "not_catalogued" }, 0]));
    expect(await off({ availability: "unavailable", reason: "package_missing" })).toEqual([{ status: "unavailable", reason: "package_missing" }, 0]);
    const failing = (probe: unknown, publish: unknown): PanePublicationPorts => ({
      probe: async () => { if (probe) throw probe; return { pane: { availability: "available" } }; }, publish: async () => { if (publish) throw publish; } });
    const reasons = [failing({ reason: "export_unavailable" }, null), failing(new Error("boom"), null), failing(null, { code: "relay_grant_expired" }), failing(null, "down")]
      .map(async (ports) => panePublicationFooter(await publishPaneSnapshot(named, "named", ports)));
    expect(await Promise.all(reasons)).toEqual(["export_unavailable", "probe_failed", "relay_grant_expired", "publish_failed"].map((why) => `remote pane off: ${why}`));
    expect(panePublicationFooter({ status: "published", tier: "named", sessions: 3 })).toBeUndefined();
  });
});
