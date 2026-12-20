/**
 * Web lanes H2 red-first suite: the pane rows and the `webjob list` projection
 * of the webjobs ledger. One row per lane (queue, slot, account alias, state,
 * elapsed time, hold reason), rolling 3 h / 24 h counts per (model, alias), and
 * cost `N-A` except Helium at $0. Every rendered token comes from a closed set:
 * no account literal, address or header-like string may ever render.
 *
 * The projection is CLI-neutral: it reads the shared journal, never a profile.
 * Every fixture is fictitious: this repository is public.
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createJournal, foldWebjobs, jobIdFor, scopedKeyFor, serializeWebjobEvent, webjobPaths } from "./webjobs.js";
import type { ExternalJobRecord } from "./webjobs.js";
import { projectWebLanes } from "./webjobs-lanes.js";
import { webLaneLines } from "../native-terminal/right-panel-webjobs.js";
import { RightPanelController, buildRightPanelSnapshot } from "../native-terminal/right-panel.js";

const SCRATCH_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", ".test-scratch", "webjobs-lanes");
const T0 = Date.parse("2027-03-01T00:00:00.000Z"), NOW = T0 + 30 * 3_600_000;
const MIN = 60_000, HOUR = 3_600_000;
const REPORTER = "bbbbbbbb-2222-4222-8222-222222222222", CONDUCTOR = "aaaaaaaa-1111-4111-8111-111111111111";
const PROC = { bootId: "11111111-2222-4333-8444-555555555555", pid: 48_000, pidStartTime: "91000" };
const at = (ms: number) => new Date(ms).toISOString();

let root: string;
beforeEach(() => { mkdirSync(SCRATCH_ROOT, { recursive: true }); root = mkdtempSync(join(SCRATCH_ROOT, "l-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

interface Job { n: number; queue: string; slot?: number; account?: string; enq: number; start?: number; beat?: number;
  end?: { at: number; outcome: string; exitCode: number; holdReason?: string }; v?: 1 | 2 }
function journal(jobs: readonly Job[]) {
  expect(createJournal(root, T0).code).toBe(0);
  for (const job of jobs) {
    const v = job.v ?? 2, scopedKey = scopedKeyFor(REPORTER, `${T0 + job.n}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`);
    const env = { scopedKey, jobId: jobIdFor(scopedKey) };
    const events: unknown[] = [{ v, event: "enqueue", ...env, regHash: "f".repeat(64), source: "web-queue", at: at(job.enq),
      monoMs: job.enq, conductorUuid: CONDUCTOR, reporterUuid: REPORTER, reporterKeyId: "key-fixture",
      authScope: "webjob.report", queue: job.queue, model: job.queue, label: "carbon-review", order: String(job.n), proc: PROC,
      ...(job.slot === undefined ? {} : { slot: job.slot }), ...(job.account === undefined ? {} : { account: job.account }) }];
    if (job.start !== undefined) events.push({ v, event: "start", ...env, at: at(job.start), monoMs: job.start, reporterUuid: REPORTER, proc: PROC });
    if (job.beat !== undefined) events.push({ v, event: "heartbeat", ...env, seq: 1, at: at(job.beat), monoMs: job.beat, reporterUuid: REPORTER, proc: PROC });
    if (job.end !== undefined) events.push({ v, event: "end", ...env, at: at(job.end.at), reporterUuid: REPORTER,
      outcome: job.end.outcome, exitCode: job.end.exitCode, ...(job.end.holdReason === undefined ? {} : { holdReason: job.end.holdReason }) });
    for (const event of events) {
      const line = serializeWebjobEvent(event);
      if (!line.ok) throw new Error(`fixture ${job.n} refused`);
      /* A plain append: the fold reads it the same, without one fsync per line on a loaded host. */
      appendFileSync(webjobPaths(root).journal, `${line.line}\n`);
    }
  }
}

const FIXTURE: readonly Job[] = [
  /* Helium slot 1 on the trash alias: an earlier quota hold, then the running job that owns the lane. */
  { n: 1, queue: "gemini-helium", slot: 1, account: "trash", enq: NOW - 2 * HOUR, start: NOW - 2 * HOUR + MIN,
    end: { at: NOW - 2 * HOUR + 5 * MIN, outcome: "quota", exitCode: 75, holdReason: "quota" } },
  { n: 2, queue: "gemini-helium", slot: 1, account: "trash", enq: NOW - 30 * MIN, start: NOW - 20 * MIN, beat: NOW - MIN },
  { n: 3, queue: "gemini-helium", slot: 2, account: "primary", enq: NOW - 5 * HOUR, start: NOW - 5 * HOUR + MIN,
    end: { at: NOW - 5 * HOUR + 3 * MIN, outcome: "done", exitCode: 0 } },
  { n: 4, queue: "gemini-carbon", slot: 3, account: "trash", enq: NOW - HOUR, start: NOW - 55 * MIN,
    end: { at: NOW - 50 * MIN, outcome: "signin", exitCode: 77, holdReason: "signin" } },
  { n: 5, queue: "chatgpt-6.2-sol", slot: 1, account: "primary", enq: NOW - 20 * HOUR,
    end: { at: NOW - 20 * HOUR + MIN, outcome: "browser-down", exitCode: 71, holdReason: "browser-down" } },
  /* A v1 line: no slot, no alias, outside the 24 h window. */
  { n: 6, v: 1, queue: "chatgpt-6.2-xhigh", enq: NOW - 26 * HOUR, start: NOW - 26 * HOUR + MIN,
    end: { at: NOW - 26 * HOUR + 4 * MIN, outcome: "done", exitCode: 0 } },
];

const fold = () => foldWebjobs(root, { nowMs: NOW, bootId: undefined });

describe("web lanes H2: one row per lane", () => {
  it("should project the fixture journal into exact lane rows", () => {
    journal(FIXTURE);
    expect(projectWebLanes(fold(), NOW).lanes).toEqual([
      { lane: "chatgpt-6.2-sol#1", queue: "chatgpt-6.2-sol", slot: 1, account: "primary", state: "browser-down", elapsedMs: MIN, holdReason: "browser-down" },
      { lane: "chatgpt-6.2-xhigh", queue: "chatgpt-6.2-xhigh", slot: null, account: "unknown", state: "done", elapsedMs: 3 * MIN, holdReason: null },
      { lane: "gemini-carbon#3", queue: "gemini-carbon", slot: 3, account: "trash", state: "signin", elapsedMs: 5 * MIN, holdReason: "signin" },
      { lane: "gemini-helium#1", queue: "gemini-helium", slot: 1, account: "trash", state: "running", elapsedMs: 20 * MIN, holdReason: null },
      { lane: "gemini-helium#2", queue: "gemini-helium", slot: 2, account: "primary", state: "done", elapsedMs: 2 * MIN, holdReason: null },
    ]);
  });

  it("should count rolling 3 h / 24 h jobs per (model, alias), cost N-A except Helium at $0", () => {
    journal(FIXTURE);
    expect(projectWebLanes(fold(), NOW).usage).toEqual([
      { model: "chatgpt-6.2-sol", account: "primary", last3h: 0, last24h: 1, cost: "N-A" },
      { model: "gemini-carbon", account: "trash", last3h: 1, last24h: 1, cost: "N-A" },
      { model: "gemini-helium", account: "primary", last3h: 0, last24h: 1, cost: "$0" },
      { model: "gemini-helium", account: "trash", last3h: 2, last24h: 2, cost: "$0" },
    ]);
  });

  it("should render the exact pane lines", () => {
    journal(FIXTURE);
    expect(webLaneLines(projectWebLanes(fold(), NOW))).toEqual([
      "WEB LANES",
      "chatgpt-6.2-sol#1 primary browser-down 01m00s hold:browser-down",
      "chatgpt-6.2-xhigh unknown done 03m00s",
      "gemini-carbon#3 trash signin 05m00s hold:signin",
      "gemini-helium#1 trash running 20m00s",
      "gemini-helium#2 primary done 02m00s",
      "chatgpt-6.2-sol primary 3h:0 24h:1 cost:N-A",
      "gemini-carbon trash 3h:1 24h:1 cost:N-A",
      "gemini-helium primary 3h:0 24h:1 cost:$0",
      "gemini-helium trash 3h:2 24h:2 cost:$0",
    ]);
  });

  it("should render nothing for an empty ledger", () => {
    expect(webLaneLines(projectWebLanes(fold(), NOW))).toEqual([]);
  });
});

describe("web lanes H2: nothing outside a closed set can render", () => {
  const LEAKS = ["owner@example.test", "Authorization: Bearer fixture-token", "Cookie: SID=fixture", "x-goog-authuser: 1"];
  it("should drop journal lines that carry an address or a header-like value", () => {
    journal([{ n: 1, queue: "gemini-helium", slot: 1, account: "trash", enq: NOW - MIN }]);
    for (const leak of LEAKS) {
      for (const bad of [{ account: leak }, { holdReason: leak }]) {
        const scopedKey = scopedKeyFor(REPORTER, `${T0 + 9}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`);
        expect(serializeWebjobEvent({ v: 2, event: "end", scopedKey, jobId: jobIdFor(scopedKey), at: at(NOW),
          reporterUuid: REPORTER, outcome: "quota", exitCode: 75, ...bad }).ok).toBe(false);
      }
    }
    const text = webLaneLines(projectWebLanes(fold(), NOW)).join("\n");
    for (const leak of LEAKS) expect(text).not.toContain(leak);
  });

  it("should never render a forged record's literal, even when it bypassed the journal", () => {
    journal([{ n: 1, queue: "gemini-helium", slot: 1, account: "trash", enq: NOW - 3 * MIN, start: NOW - 2 * MIN }]);
    const view = fold();
    const [record] = [...view.records.values()] as ExternalJobRecord[];
    Object.assign(record!, { account: LEAKS[0], holdReason: LEAKS[1], state: LEAKS[2], queue: LEAKS[3], model: LEAKS[3], slot: LEAKS[0] });
    const projection = projectWebLanes(view, NOW);
    const text = [...webLaneLines(projection), JSON.stringify(projection)].join("\n");
    for (const leak of LEAKS) expect(text).not.toContain(leak);
    expect(text).not.toMatch(/@|:\s*Bearer|Cookie|authuser/i);
  });
});

describe("web lanes H2: the pane paints the lane block for every CLI", () => {
  class FakeOut {
    columns = 200; rows = 40; readonly chunks: string[] = [];
    write(chunk: string): boolean { this.chunks.push(String(chunk)); return true; }
  }
  const strip = (text: string) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

  for (const tool of ["claude", "codex", "gemini"]) {
    it(`should paint the lane rows from the ledger under a ${tool} session`, () => {
      journal(FIXTURE);
      const out = new FakeOut();
      const snapshot = buildRightPanelSnapshot({ currentSessionId: "s-1", decisions: [], degraded: false,
        groups: [{ title: "core", sessions: [{ id: "s-1", label: "alpha", status: "running", tool }] }] });
      const panel = new RightPanelController({ stdout: out as never, snapshot, width: 120, side: "right",
        clickActivates: true, isStatusBarActive: () => false, webjobsRoot: root, nowMs: () => NOW,
        sweepWebjobs: () => ({ code: 0, stale: 0 }) });
      panel.setOpen(true, { focus: true });
      panel.paint();
      const painted = strip(out.chunks.join(""));
      expect(painted).toContain("WEB LANES");
      expect(painted).toContain("gemini-helium#1 trash running 20m00s");
      expect(painted).toContain("gemini-carbon#3 trash signin 05m00s hold:signin");
      expect(painted).toContain("gemini-helium trash 3h:2 24h:2 cost:$0");
      panel.dispose();
    });
  }
});
