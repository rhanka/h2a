import { describe, expect, it } from "vitest";
import {
  reconcileLanes,
  type LaneProcessInventory,
  type LaneProcessRow,
} from "./liveness.js";

const now = Date.UTC(2026, 1, 5, 12);

const lane = (id: string, pid: number, startTimeTicks: number, extra: Record<string, unknown> = {}) => ({
  id, pid, startTimeTicks, bootId: "boot-1", worktree: `/w/p${pid}`, ...extra,
});
/** A verified agent CLI row: `agent` is what the collector resolved from the argv. */
const agent = (pid: number, startTimeTicks: number, extra: Partial<LaneProcessRow> = {}): LaneProcessRow => ({
  pid, startTimeTicks, bootId: "boot-1", agent: "claude", worktree: `/w/p${pid}`, ...extra,
});
const inventory = (...rows: readonly LaneProcessRow[]): LaneProcessInventory => ({ complete: true, rows });
const ids = (rows: readonly { id: string }[]): string[] => rows.map((row) => row.id);

describe("pane-core liveness", () => {
  it("drops five dead lanes of eight from the active list on the very next reconciliation", () => {
    const lanes = Array.from({ length: 8 }, (_, index) => lane(`lane${index}`, 1000 + index, 500 + index));
    const live = [0, 1, 2].map((index) => agent(1000 + index, 500 + index));
    const result = reconcileLanes(lanes, inventory(...live), now);
    expect(ids(result.active)).toEqual(["lane0", "lane1", "lane2"]);
    expect(ids(result.closed)).toEqual(["lane3", "lane4", "lane5", "lane6", "lane7"]);
    expect(result.closed.map((row) => row.closedAt)).toEqual([now, now, now, now, now]);
    expect(result.unverified).toEqual([]);
  });

  it("attributes six live lanes sharing one cwd independently, never by cwd", () => {
    const cwd = "/w/repo";
    const lanes = Array.from({ length: 6 }, (_, index) =>
      lane(`lane${index}`, 4100 + index, 900 + index, { cwd, sessionId: `session-${index}` }));
    const rows = Array.from({ length: 6 }, (_, index) =>
      agent(4100 + index, 900 + index, { sessionId: `session-${index}` }));
    const result = reconcileLanes(lanes, inventory(...rows), now);
    expect(result.active.map((row) => [row.id, row.pid])).toEqual([
      ["lane0", 4100], ["lane1", 4101], ["lane2", 4102], ["lane3", 4103], ["lane4", 4104], ["lane5", 4105],
    ]);
    expect(result.closed).toEqual([]);
    // One process in the shared cwd lends liveness to the lane it belongs to and to no other.
    const partial = reconcileLanes(lanes, inventory(agent(4103, 903, { sessionId: "session-3" })), now);
    expect(ids(partial.active)).toEqual(["lane3"]);
    expect(ids(partial.closed)).toEqual(["lane0", "lane1", "lane2", "lane4", "lane5"]);
    // A session identity that is not the lane's own is not the lane's process.
    const foreign = reconcileLanes(lanes, inventory(agent(4103, 903, { sessionId: "session-4" })), now);
    expect(ids(foreign.active)).toEqual([]);
  });

  it("never lets a shell, a supervisor or an unrelated process establish liveness", () => {
    const lanes = [lane("shell-held", 4242, 77), lane("supervisor-held", 4243, 78), lane("neighbour", 4244, 79)];
    const rows = [
      // The pid is alive and carries the right incarnation, but a shell inherited it.
      { pid: 4242, startTimeTicks: 77, agent: undefined },
      // A supervisor in front of the agent is not the agent either.
      { pid: 4243, startTimeTicks: 78, agent: undefined, worktree: "/w/lane" },
      // A real agent CLI of the same worktree, but not this lane's process.
      agent(4245, 80, { worktree: "/w/lane" }),
    ];
    const result = reconcileLanes(lanes, inventory(...rows), now);
    expect(result.active).toEqual([]);
    expect(ids(result.closed)).toEqual(["shell-held", "supervisor-held", "neighbour"]);
  });

  it("does not revive a previous incarnation when the pid was recycled, and never refreshes closedAt", () => {
    const recycled = lane("recycled", 4242, 77, { worktree: "/w/lane" });
    const first = reconcileLanes([recycled], inventory(agent(4242, 900, { worktree: "/w/lane" })), now);
    expect(first.active).toEqual([]);
    expect(first.closed).toEqual([{ ...recycled, closedAt: now, closedIncarnation: "boot-1:4242:77" }]);
    const closedRow = first.closed[0]!;
    const later = reconcileLanes([closedRow], inventory(agent(4242, 900, { worktree: "/w/lane" })), now + 3_600_000);
    expect(later.active).toEqual([]);
    expect(later.closed.map((row) => row.closedAt)).toEqual([now]);
    // Two lanes claiming one incarnation attribute to neither.
    const twin = reconcileLanes([lane("first", 4242, 77), lane("twin", 4242, 77)], inventory(agent(4242, 77)), now);
    expect(twin.active).toEqual([]);
    expect(twin.unverified.map((row) => row.reason)).toEqual(["ambiguous-claim", "ambiguous-claim"]);
  });

  it("reports an incomplete or failed inventory as unverified, never as closed", () => {
    const lanes = [lane("seen", 1000, 500), lane("missing", 1001, 501)];
    const partial: LaneProcessInventory = { complete: false, rows: [agent(1000, 500)] };
    for (const unknown of [undefined, { complete: false, rows: [] }]) {
      const result = reconcileLanes(lanes, unknown, now);
      expect(result.closed).toEqual([]);
      expect(result.unverified.map((row) => row.reason)).toEqual(["incomplete-inventory", "incomplete-inventory"]);
    }
    const lost = reconcileLanes(lanes, partial, now);
    expect(ids(lost.unverified)).toEqual(["missing"]);
    expect(lost.closed).toEqual([]);
    // A row proves life even on a partial inventory; recovery re-admits the lane.
    expect(ids(lost.active)).toEqual(["seen"]);
    expect(ids(reconcileLanes(lanes, inventory(agent(1000, 500), agent(1001, 501)), now).active))
      .toEqual(["seen", "missing"]);
    // Unverifiable attribution is not death either.
    const unclaimed = reconcileLanes([{ id: "no-pid" }, { id: "no-ticks", pid: 1002 }], inventory(), now);
    expect(unclaimed.unverified.map((row) => row.reason)).toEqual(["no-claim", "no-incarnation"]);
    expect(unclaimed.closed).toEqual([]);
  });

  it("never closes a lane without proof of death: a same-pid row without start info is unverified", () => {
    const l = lane("a", 1000, 500);
    for (const row of [{ pid: 1000, agent: "claude", bootId: "boot-1" }, { pid: 1000, agent: "claude", startTimeTicks: 500 },
      { pid: 1000, agent: undefined, bootId: "boot-1" }] as LaneProcessRow[]) {
      const result = reconcileLanes([l], inventory(row), now);
      expect(result.closed).toEqual([]);
      expect(result.unverified.map((r) => r.reason)).toEqual(["unproven-death"]);
    }
  });

  it("requires a positive lane-incarnation association, absence of contradiction is not proof", () => {
    const bySession = lane("s", 1000, 500, { sessionId: "A", worktree: undefined });
    const bare = reconcileLanes([bySession], inventory(agent(1000, 500, { worktree: undefined })), now);
    expect(bare.active).toEqual([]);
    expect(bare.unverified.map((r) => r.reason)).toEqual(["unassociated"]);
    expect(ids(reconcileLanes([bySession], inventory(agent(1000, 500, { worktree: undefined, sessionId: "A" })), now).active)).toEqual(["s"]);
    const none = lane("n", 1000, 500, { worktree: undefined });
    const result = reconcileLanes([none], inventory(agent(1000, 500, { worktree: undefined })), now);
    expect(result.active).toEqual([]);
    expect(result.unverified.map((r) => r.reason)).toEqual(["no-association"]);
  });

  it("includes the boot id in the incarnation: same pid and ticks after a reboot is another process", () => {
    const l = lane("a", 1000, 500);
    const result = reconcileLanes([l], inventory(agent(1000, 500, { bootId: "boot-2" })), now);
    expect(result.active).toEqual([]);
    expect(result.closed).toEqual([{ ...l, closedAt: now, closedIncarnation: "boot-1:1000:500" }]);
    const noBoot = reconcileLanes([lane("b", 1000, 500, { bootId: undefined })], inventory(agent(1000, 500)), now);
    expect(noBoot.unverified.map((r) => r.reason)).toEqual(["no-incarnation"]);
  });

  it("lets a verified live process win over a pre-existing closedAt", () => {
    const l = lane("a", 1000, 500, { closedAt: now - 60_000, closedIncarnation: "boot-1:1000:500" });
    const revived = reconcileLanes([l], inventory(agent(1000, 500)), now).active;
    expect(ids(revived)).toEqual(["a"]);
    // Readmission clears the stale closedAt.
    expect(revived.map((r) => ["closedAt" in r, "closedIncarnation" in r])).toEqual([[false, false]]);
    // Death after readmission gets a fresh timestamp, not the old one.
    const later = now + 5_000;
    expect(reconcileLanes(revived, inventory(), later).closed.map((r) => r.closedAt)).toEqual([later]);
    // A kept closedAt still needs a proof of death on this incarnation.
    expect(reconcileLanes([l], inventory(), now).closed.map((r) => r.closedAt)).toEqual([now - 60_000]);
  });

  it("never reuses a closedAt recorded for another incarnation, even without readmission", () => {
    const stale = { closedAt: now - 60_000, closedIncarnation: "boot-1:1000:500" };
    for (const changed of [lane("pid", 1001, 500, stale), lane("boot", 1000, 500, { ...stale, bootId: "boot-2" }), lane("ticks", 1000, 501, stale)]) {
      expect(reconcileLanes([changed], inventory(), now).closed.map((r) => [r.closedAt, r.closedIncarnation])).toEqual([
        [now, `${changed.bootId}:${changed.pid}:${changed.startTimeTicks}`],
      ]);
    }
    const unbound = reconcileLanes([lane("u", 1000, 500, { closedAt: now - 60_000 })], inventory(), now);
    expect(unbound.closed.map((r) => r.closedAt)).toEqual([now]);
  });

  it("does not let a bare closedAt bypass the proof of death", () => {
    const stamp = { closedAt: now - 60_000 };
    const partial: LaneProcessInventory = { complete: false, rows: [] };
    const cases = [
      reconcileLanes([lane("inc", 1000, 500, stamp)], partial, now),
      reconcileLanes([{ id: "bare", ...stamp }], inventory(), now),
      reconcileLanes([lane("noinc", 1000, 500, { ...stamp, bootId: undefined })], inventory(), now),
      reconcileLanes([lane("unproven", 1000, 500, stamp)], inventory({ pid: 1000, agent: "claude" }), now),
      reconcileLanes([lane("noassoc", 1000, 500, { ...stamp, worktree: undefined })], inventory(), now),
    ];
    for (const result of cases) {
      expect(result.closed).toEqual([]);
      expect(result.active).toEqual([]);
      expect(result.unverified.length).toBe(1);
    }
  });

  it("rejects non-positive or fractional identifiers", () => {
    const lanes = [lane("neg", -5, 500), lane("frac", 1000, 1.5), lane("zero", 0, 5)];
    const result = reconcileLanes(lanes, inventory(agent(-5, 500), agent(1000, 1.5), agent(0, 5)), now);
    expect(result.active).toEqual([]);
    expect(result.closed).toEqual([]);
  });
});
