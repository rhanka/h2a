import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { scopedMkdtemp } from "./scoped-temp.mjs";
import { queryLanes, recordLane } from "./lane-journal.js";
vi.mock("node:child_process", async load => ({ ...await load<typeof import("node:child_process")>(), spawnSync: () => ({ status: 128 }) }));
test("counts seven private installs and keeps a reclaimed lane resumable", () => {
  const root = scopedMkdtemp("lane-journal-", process.cwd(), "tests");
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (let n = 0; n < 7; n++) {
    const lane = { id: `fixture-${n}`, cwd: join(root, `lane-${n}`), conductor: "fixture-owner", scope: root };
    mkdirSync(join(lane.cwd, "node_modules"), { recursive: true });
    recordLane(lane, root);
    if (n === 0) recordLane({ ...lane, close_reason: "reclaimed" }, root);
  }
  const report = queryLanes(root, root);
  expect.soft(report.installations).toBe(7);
  expect.soft(report.lanes[0]).toMatchObject({ state: "closed-uncollected", resume_possible: true, disposable: false, close_reason: "reclaimed" });
  expect(readFileSync(join(root, "lanes.jsonl"), "utf8").trim().split("\n")).toHaveLength(8);
});
