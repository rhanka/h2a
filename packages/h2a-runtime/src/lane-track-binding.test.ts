import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventStore, Track } from "@sentropic/track";
import { afterEach, describe, expect, it } from "vitest";

import { resolveLaneTrackBinding } from "./lane-track-binding.js";

/**
 * Lot 4 (H-LANE-TRACK-BIND), increment 2 — pure read and attribution of the
 * Track binding behind a lane's `claimedItemId`: the item must exist, be a
 * leaf (no children), not be a `stream`, carry a title of at least 12
 * characters, not be dropped (its own realization, nor any ancestor's, may be
 * `cancelled`/`rejected` — ruling Q-4, derived without `reader.report(...)`),
 * and declare a non-empty `scope.allowed`.
 *
 * Fixtures are real `.track` logs written through the Track write API into
 * the package scratch tree — the modules under test only ever read them.
 * All fixture values are fictitious: this repository is public.
 */

// Scratch dir inside the package — the workspace convention (`.test-scratch` is a
// mounted, writable view under the test sandbox), mirroring dispatch-journal.test.ts.
const SCRATCH_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".test-scratch",
  "lane-track-binding",
);

const scratchRoots: string[] = [];

function scratch(): ReturnType<Track["createItem"]> {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const root = mkdtempSync(join(SCRATCH_ROOT, "lane-track-binding-"));
  scratchRoots.push(root);
  return root;
}

afterEach(() => {
  while (scratchRoots.length > 0) rmSync(scratchRoots.pop()!, { recursive: true, force: true });
});

const LONG_TITLE = "Fixture binding target item";
const GLOBS = ["packages/fixture/src/**", "packages/fixture/test/**"];

function fixture() {
  const eventsPath = join(scratch(), ".track", "events.jsonl");
  mkdirSync(dirname(eventsPath), { recursive: true });
  return { eventsPath, track: new Track(new EventStore(eventsPath)) };
}

function leaf(
  track: Track,
  overrides: Partial<Parameters<Track["createItem"]>[0]> = {},
): string {
  return track.createItem({
    kind: "feature",
    title: LONG_TITLE,
    workspace: "ws-fixture",
    scope: { allowed: [...GLOBS] },
    ...overrides,
  });
}

describe("lane track binding — attribution", () => {
  it("binds an existing leaf: claimedItemId, title and canonical scope globs", () => {
    const { eventsPath, track } = fixture();
    const id = leaf(track, {
      scope: {
        allowed: [
          " packages/fixture/test/** ",
          "packages/fixture/src/**",
          "packages/fixture/src/**",
        ],
      },
    });

    const binding = resolveLaneTrackBinding(eventsPath, id);

    expect(binding.claimedItemId).toBe(id);
    expect(binding.title).toBe(LONG_TITLE);
    expect(binding.scopeGlobs).toEqual(["packages/fixture/src/**", "packages/fixture/test/**"]);
  });

  it("refuses an unknown claimedItemId", () => {
    const { eventsPath } = fixture();
    const attempt = () => resolveLaneTrackBinding(eventsPath, "01UNKNOWN000000000000000");
    expect(attempt).toThrow(/unknown/);
  });

  it("refuses a blank claimedItemId", () => {
    const { eventsPath } = fixture();
    expect(() => resolveLaneTrackBinding(eventsPath, "   ")).toThrow(/claimedItemId/);
  });

  it("refuses a stream item even when it carries no children", () => {
    const { eventsPath, track } = fixture();
    const id = track.createItem({
      kind: "chore",
      title: LONG_TITLE,
      workspace: "ws-fixture",
      role: "stream",
      scope: { allowed: [...GLOBS] },
    });
    expect(() => resolveLaneTrackBinding(eventsPath, id)).toThrow(/stream/);
  });

  it("refuses a non-leaf item (one that has children)", () => {
    const { eventsPath, track } = fixture();
    const parent = leaf(track);
    leaf(track, { parentId: parent });
    expect(() => resolveLaneTrackBinding(eventsPath, parent)).toThrow(/leaf|children/);
  });

  it("refuses an item whose only child is a decision", () => {
    const { eventsPath, track } = fixture();
    const parent = leaf(track);
    track.createDecision({
      decisionKind: "orientation",
      title: "Fixture decision child",
      workspace: "ws-fixture",
      targets: [parent],
      parentId: parent,
      dossier: {
        context: "Fixture context",
        options: [
          { id: "a", title: "Option A", summary: "First fixture option" },
          { id: "b", title: "Option B", summary: "Second fixture option" },
        ],
        qa: [],
        recommendation: { optionId: "a", rationale: "First fixture option" },
      },
    });
    expect(() => resolveLaneTrackBinding(eventsPath, parent)).toThrow(/leaf|children/);
  });

  it("refuses a cancelled target item (dropped)", () => {
    const { eventsPath, track } = fixture();
    const id = leaf(track);
    track.setRealization(id, "cancelled");
    expect(() => resolveLaneTrackBinding(eventsPath, id)).toThrow(/dropped|cancelled/);
  });

  it("refuses a leaf under a cancelled ancestor (dropped by ancestry)", () => {
    const { eventsPath, track } = fixture();
    const wp = track.createItem({
      kind: "chore",
      title: "Fixture workpackage parent",
      workspace: "ws-fixture",
      role: "workpackage",
    });
    const id = leaf(track, { parentId: wp });
    track.setRealization(wp, "cancelled");
    expect(() => resolveLaneTrackBinding(eventsPath, id)).toThrow(/dropped|cancelled|ancestor/);
  });

  it("refuses a title of 11 characters and accepts exactly 12", () => {
    const { eventsPath, track } = fixture();
    const short = leaf(track, { title: "12345678901" });
    expect(() => resolveLaneTrackBinding(eventsPath, short)).toThrow(/title/);

    const exact = leaf(track, { title: "123456789012" });
    expect(resolveLaneTrackBinding(eventsPath, exact).title).toBe("123456789012");
  });

  it("measures the title after trimming surrounding blanks", () => {
    const { eventsPath, track } = fixture();
    const id = leaf(track, { title: "   1234567890   " });
    expect(() => resolveLaneTrackBinding(eventsPath, id)).toThrow(/title/);
  });

  it("refuses an item with no declared scope globs", () => {
    const { eventsPath, track } = fixture();
    const noScope = track.createItem({
      kind: "feature",
      title: LONG_TITLE,
      workspace: "ws-fixture",
    });
    expect(() => resolveLaneTrackBinding(eventsPath, noScope)).toThrow(/scope/);

    const emptyScope = leaf(track, { scope: { allowed: [] } });
    expect(() => resolveLaneTrackBinding(eventsPath, emptyScope)).toThrow(/scope/);
  });

  it("refuses a blank glob entry instead of dropping it silently", () => {
    const { eventsPath, track } = fixture();
    const id = leaf(track, { scope: { allowed: ["packages/fixture/src/**", "  "] } });
    expect(() => resolveLaneTrackBinding(eventsPath, id)).toThrow(/scope|glob/);
  });
});
