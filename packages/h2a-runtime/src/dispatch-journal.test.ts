import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  DISPATCH_FIELDS,
  closeDispatch,
  openDispatch,
  readDispatches,
} from "./dispatch-journal.js";

/**
 * Lot 4 (H-LANE-TRACK-BIND) — the independent, append-only dispatch inventory.
 *
 * The spec (`PLAN-local-validation.md:60`) fixes the field list and requires
 * coverage of 100% of `worktree` and `read-live` lanes; every assertion below
 * reads that list rather than restating it, so a silent field rename fails here
 * instead of in production.
 *
 * All fixture values are fictitious: this repository is public.
 */

const scratchRoots: string[] = [];

function scratch(): string {
  const root = mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT!, "dispatch-journal-"));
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
    expect(() => openDispatch(open({ isolationMode: "shared" }), scratch())).toThrow(/isolationMode/);
  });

  it("refuses a record with no baselineOid, blank or absent", () => {
    expect(() => openDispatch(open({ baselineOid: "" }), scratch())).toThrow(/baselineOid/);
    const missing: Record<string, unknown> = open();
    delete missing.baselineOid;
    expect(() => openDispatch(missing, scratch())).toThrow(/baselineOid/);
  });

  it("refuses a record whose fields are missing or blank", () => {
    expect(() => openDispatch(open({ jobId: "  " }), scratch())).toThrow(/jobId/);
    expect(() => openDispatch(open({ worktreePath: "" }), scratch())).toThrow(/worktreePath/);
  });

  it("refuses to close a job that was never opened", () => {
    expect(() => closeDispatch({ jobId: "fixture-unknown", endedAt: "2026-12-08T11:00:00.000Z" }, scratch()))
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

  it("reports an empty inventory when nothing was dispatched", () => {
    expect(readDispatches(scratch())).toEqual([]);
  });
});

describe("dispatch journal — test-state guard", () => {
  it("refuses a destination outside the attested test-state root before writing", () => {
    // `H2A_TEST_STATE_ROOT` is the marked root for THIS process; `guardTestStateWrite`
    // must refuse a destination that no attested alias maps back into it, BEFORE the
    // append, so no journal file can appear at the target. The scratch tree lives
    // INSIDE that root, so `join(root, "..")` is not outside it — the escape has to be
    // a path the root does not cover at all.
    const outside = join(process.env.H2A_TEST_STATE_ROOT!, "..", "dispatch-journal-escape");
    expect(() => openDispatch(open(), outside)).toThrow(/REFUSING test-state write/);
  });
});
