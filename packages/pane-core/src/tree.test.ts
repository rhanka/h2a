import { describe, expect, it } from "vitest";
import { ageBucketOf, buildPaneTree, foldChildren, projectTier, readPaneSnapshot, type PaneSessionV1, type PaneSnapshotV1, type PaneTreeNodeV1 } from "./index.js";

const now = Date.UTC(2026, 1, 5, 12), hour = 3_600_000, day = 24 * hour;
const live = (ref: string, parentRef?: string, minutesAgo = 1): PaneSessionV1 =>
  ({ ref, origin: parentRef ? "child" : "h2a-launched", ...(parentRef ? { parentRef } : {}), lifecycle: "live", lastProgressAt: new Date(now - minutesAgo * 60_000).toISOString() });
const closed = (ref: string, parentRef: string | undefined, closedAt: number): PaneSessionV1 =>
  ({ ref, origin: parentRef ? "child" : "external", ...(parentRef ? { parentRef } : {}), lifecycle: "closed", closedAt });
const snapshotOf = (sessions: PaneSessionV1[]): PaneSnapshotV1 => ({ schemaVersion: 1, tier: "named", generatedAt: now, sessions });
const shape = (nodes: readonly PaneTreeNodeV1[]): unknown[] => nodes.map((node) => (node.children.length ? [node.row.ref, shape(node.children)] : node.row.ref));

describe("pane-core tree", () => {
  it("nests rows under their parent, live first then by recency, and roots what has no parent in the snapshot", () => {
    const tree = buildPaneTree(snapshotOf([
      closed("ended-root", undefined, now - hour), live("orchard-cond", undefined, 5), live("lane-slow", "orchard-cond", 8), live("lane-fresh", "orchard-cond", 2),
      closed("sub-done", "orchard-cond", now - hour), live("sub-nested", "lane-fresh"), live("orphan", "gone"), live("self", "self"),
      live("ring-a", "ring-b", 30), live("ring-b", "ring-a", 31), live("under-ring", "ring-a"),
    ]));
    expect(shape(tree)).toEqual(["orphan", "self", ["orchard-cond", [["lane-fresh", ["sub-nested"]], "lane-slow", "sub-done"]],
      ["ring-a", ["under-ring"]], "ring-b", "ended-root"]);
  });

  it("folds 91 children closed for 12 days behind one counter and keeps the last day in view", () => {
    const old = Array.from({ length: 91 }, (_, index) => closed(`old${index}`, "orchard-cond", now - 12 * day - index * 1_000));
    const [cond] = buildPaneTree(snapshotOf([...old, live("orchard-cond"), closed("today", "orchard-cond", now - 2 * hour), live("lane", "orchard-cond")]));
    expect(cond!.children.map((node) => node.row.ref)).toEqual(["lane", "today"]);
    expect([cond!.closed, cond!.folded.length, cond!.folded[0]!.row.ref, cond!.latestClosedAt]).toEqual([91, 62, "old0", now - 12 * day]);
    expect([ageBucketOf(closed("edge", undefined, now - day + 1), now), ageBucketOf(closed("edge", undefined, now - day), now)]).toEqual(["day", "aged"]);
    expect(foldChildren([{ at: 7 }, { at: 9 }], () => ({ lifecycle: "live" }), (row) => row.at, now, 1)).toEqual({ shown: [{ at: 9 }], folded: [], closed: 0, latestClosedAt: undefined });
  });

  it("grants the coarse tier origin, parent, lifecycle and age bucket, and nothing else", () => {
    const named = { ...snapshotOf([{ ...live("s1"), name: { text: "orchard-cond", source: "conforming" }, role: "cond", activity: "working", activitySource: "hook" },
      { ...closed("s2", "s1", now - 3 * day), cwdHint: "/srv/orchard" } as PaneSessionV1]), fleet: { seats: 3 } };
    const coarse = projectTier(named, "coarse");
    expect(coarse).toEqual({ schemaVersion: 1, tier: "coarse", generatedAt: now, sessions: [
      { ref: "s1", origin: "h2a-launched", lifecycle: "live", ageBucket: "live" },
      { ref: "s2", origin: "child", parentRef: "s1", lifecycle: "closed", closedAt: now - 3 * day, ageBucket: "aged" }] });
    expect(readPaneSnapshot(JSON.parse(JSON.stringify(coarse)))).toMatchObject({ ok: true });
    expect(projectTier(named, "named")).toMatchObject({ tier: "named", fleet: { seats: 3 }, sessions: [{ role: "cond", ageBucket: "live" }, { cwdHint: "/srv/orchard", ageBucket: "aged" }] });
    expect(projectTier(coarse, "named")).toEqual(coarse);
  });
});
