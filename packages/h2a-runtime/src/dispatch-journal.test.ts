import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  DISPATCH_FIELDS,
  closeDispatch,
  openDispatch,
  readDispatches,
} from "./dispatch-journal.js";
import { TEST_STATE_ROOT_ENV } from "./test-state-guard.js";

/**
 * Lot 4 (H-LANE-TRACK-BIND) — the independent, append-only dispatch inventory.
 *
 * The spec (`PLAN-local-validation.md:60`, h-cond spec, outside this repository)
 * fixes the field list and requires coverage of 100% of `worktree` and `read-live`
 * lanes; every assertion below reads that list rather than restating it, so a
 * silent field rename fails here instead of in production.
 *
 * All fixture values are fictitious: this repository is public.
 */

// Scratch dir inside the package — the workspace convention (`.test-scratch` is a
// mounted, writable view under the test sandbox), never /tmp and never
// `H2A_TEST_STATE_ROOT` itself: the guard test narrows the marker to the scratch
// TREE, so the journal is nominal under the marker this file controls.
const SCRATCH_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", ".test-scratch", "dispatch-journal");

const scratchRoots: string[] = [];

function scratch(): string {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const root = mkdtempSync(join(SCRATCH_ROOT, "dispatch-journal-"));
  scratchRoots.push(root);
  return root;
}

afterEach(() => {
  while (scratchRoots.length > 0) rmSync(scratchRoots.pop()!, { recursive: true, force: true });
});

const open = (overrides: Record<string, unknown> = {}) => ({
  jobId: "fixture-job-1",
  laneId: "fixture-lane-1",
  actorId: "fixture-actor",
  mandateId: "fixture-mandate",
  isolationMode: "worktree" as const,
  repoRoot: "/fixture/repo",
  worktreePath: "/fixture/repo/tmp/.h2a-tmp/fixture-job-1/wt",
  baselineOid: "0123456789abcdef0123456789abcdef01234567",
  startedAt: "2026-12-08T10:00:00.000Z",
  ...overrides,
});

describe("dispatch journal — field inventory", () => {
  it("declares exactly the ten spec fields, in spec order", () => {
    expect(DISPATCH_FIELDS).toEqual([
      "jobId",
      "laneId",
      "actorId",
      "mandateId",
      "isolationMode",
      "repoRoot",
      "worktreePath",
      "baselineOid",
      "startedAt",
      "endedAt",
    ]);
  });

  it("writes one line carrying the ten fields, endedAt null until the lane closes", () => {
    const root = scratch();
    openDispatch(open(), root);

    const lines = readFileSync(join(root, "jobs-dispatch.jsonl"), "utf8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(Object.keys(JSON.parse(lines[0]))).toEqual(DISPATCH_FIELDS);
    expect(JSON.parse(lines[0])).toMatchObject({ jobId: "fixture-job-1", endedAt: null });
  });

  it("is append-only: a second dispatch never rewrites the first line", () => {
    const root = scratch();
    openDispatch(open(), root);
    const first = readFileSync(join(root, "jobs-dispatch.jsonl"), "utf8");
    openDispatch(open({ jobId: "fixture-job-2", laneId: "fixture-lane-2" }), root);
    const all = readFileSync(join(root, "jobs-dispatch.jsonl"), "utf8");

    expect(all.startsWith(first)).toBe(true);
    expect(all.split("\n").filter(Boolean)).toHaveLength(2);
  });
});

describe("dispatch journal — fail-closed validation", () => {
  it("refuses an isolation mode outside worktree|read-live", () => {
    const root = scratch();
    expect(() => openDispatch(open({ isolationMode: "shared" }), root)).toThrow(/isolationMode/);
  });

  it("refuses a record with no baselineOid, blank or absent", () => {
    const root = scratch();
    expect(() => openDispatch(open({ baselineOid: "" }), root)).toThrow(/baselineOid/);
    const missing: Record<string, unknown> = open();
    delete missing.baselineOid;
    expect(() => openDispatch(missing, root)).toThrow(/baselineOid/);
  });

  it("refuses a record whose fields are missing or blank", () => {
    const root = scratch();
    expect(() => openDispatch(open({ jobId: "  " }), root)).toThrow(/jobId/);
    expect(() => openDispatch(open({ worktreePath: "" }), root)).toThrow(/worktreePath/);
  });

  it("refuses to close a job that was never opened", () => {
    const root = scratch();
    expect(() => closeDispatch({ jobId: "fixture-unknown", endedAt: "2026-12-08T11:00:00.000Z" }, root))
      .toThrow(/unknown jobId/);
  });

  it("refuses a second close for an already closed job", () => {
    const root = scratch();
    openDispatch(open(), root);
    closeDispatch({ jobId: "fixture-job-1", endedAt: "2026-12-08T11:00:00.000Z" }, root);
    expect(() => closeDispatch({ jobId: "fixture-job-1", endedAt: "2026-12-08T12:00:00.000Z" }, root))
      .toThrow(/already closed/);
  });
});

describe("dispatch journal — read-back", () => {
  it("folds an open and a closed dispatch into one row", () => {
    const root = scratch();
    openDispatch(open(), root);
    closeDispatch({ jobId: "fixture-job-1", endedAt: "2026-12-08T11:00:00.000Z" }, root);

    expect(readDispatches(root)).toMatchObject([
      { jobId: "fixture-job-1", isolationMode: "worktree", endedAt: "2026-12-08T11:00:00.000Z" },
    ]);
  });

  it("keeps an open record when a later line is cut mid-append", () => {
    // An interrupted append leaves the cut record first and the next complete one
    // right after it on the SAME line. Skipping that line wholesale would lose the
    // open of a live job and make its close fail as "unknown jobId".
    const root = scratch();
    openDispatch(open(), root);
    appendFileSync(join(root, "jobs-dispatch.jsonl"), '{"jobId":"fixture-job-2","laneId":');
    expect(readDispatches(root)).toMatchObject([{ jobId: "fixture-job-1", endedAt: null }]);
    expect(() => closeDispatch({ jobId: "fixture-job-1", endedAt: "2026-12-08T11:00:00.000Z" }, root))
      .not.toThrow();
  });

  it("re-parses the record appended after a cut, on the cut's own line", () => {
    const root = scratch();
    openDispatch(open(), root);
    appendFileSync(join(root, "jobs-dispatch.jsonl"), '{"jobId":"fixture-job-2","laneId":');
    openDispatch(open({ jobId: "fixture-job-2", laneId: "fixture-lane-2" }), root);
    expect(readDispatches(root).map((row) => row.jobId).sort()).toEqual(["fixture-job-1", "fixture-job-2"]);
  });

  it("reports an empty inventory when nothing was dispatched", () => {
    expect(readDispatches(scratch())).toEqual([]);
  });

  it("accepts read-live as a mode of the inventory, and writes it back unchanged", () => {
    // The mode has no producer in this branch (its producer is the L2 isolation
    // change), so the axis is asserted HERE, by a test constant: without this, the
    // "100% of worktree and read-live lanes" coverage would be purely declarative.
    const root = scratch();
    openDispatch(open({ isolationMode: "read-live" }), root);
    expect(readDispatches(root)).toMatchObject([{ isolationMode: "read-live" }]);
  });
});

describe("dispatch journal — test-state guard", () => {
  it("admits the nominal scratch destination and refuses one the root does not cover", () => {
    // `H2A_TEST_STATE_ROOT` is the marked root for THIS process. The nominal journal
    // must be ADMITTED (asserted by effect: the file exists under the root), and the
    // refusal must come from a destination the root does not cover at all — not from
    // its parent directory, which only proves the guard ran on a path production
    // never produces. Narrowing the marked root to the scratch tree is how
    // `test-state-isolation.test.ts` proves the same predicate, so the escape is
    // relative to a root this test controls rather than to a hard-coded path.
    const root = scratch();
    const previous = process.env[TEST_STATE_ROOT_ENV];
    process.env[TEST_STATE_ROOT_ENV] = root;
    try {
      openDispatch(open(), root);
      expect(existsSync(join(root, "jobs-dispatch.jsonl"))).toBe(true);
      expect(() => openDispatch(open(), join(root, "..", "dispatch-journal-escape")))
        .toThrow(/REFUSING test-state write/);
    } finally {
      if (previous === undefined) delete process.env[TEST_STATE_ROOT_ENV];
      else process.env[TEST_STATE_ROOT_ENV] = previous;
    }
    // The refusal must land BEFORE the append: nothing may exist at the destination.
    expect(existsSync(join(SCRATCH_ROOT, "dispatch-journal-escape"))).toBe(false);
  });
});
