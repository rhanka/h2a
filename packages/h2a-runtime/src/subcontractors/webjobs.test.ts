/**
 * Increment 1 red-first suite: closed schema, source-neutral state machine,
 * append-only journal commit and derived stale sweep for
 * `subcontractors/webjobs.jsonl` (DELTA r2 §2.1/§2.4/§3.2/§3.3/§5.1, DELTA r3
 * §2.1/§2.4.2/§3.2, DELTA r4 §2.2(2)/§2.4.2/§3.2).
 *
 * Every fixture here is fictitious: this repository is public.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  MAX_EVENT_BYTES,
  STALE_QUEUE_MS,
  STALE_RUN_MS,
  commitWebjob,
  foldWebjobs,
  jobIdFor,
  mapExitCode,
  parseWebjobEvent,
  projectWebjobs,
  scopedKeyFor,
  serializeWebjobEvent,
  validateEndFlags,
  webjobPaths,
  type ProcessIdentity,
  type WebjobMutation,
} from "./webjobs.js";

/* Scratch dir inside the package (never /tmp, never an overlay). */
const SCRATCH_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", ".test-scratch", "webjobs");

const BOOT = "11111111-2222-4333-8444-555555555555";
const OTHER_BOOT = "99999999-8888-4777-8666-555555555555";
const CONDUCTOR = "aaaaaaaa-1111-4111-8111-111111111111";
const REPORTER = "bbbbbbbb-2222-4222-8222-222222222222";
const STRANGER = "cccccccc-3333-4333-8333-333333333333";
const KEY_ID = "operator:fixture01";
const T0 = Date.parse("2027-03-01T00:00:00.000Z");
const PROC: ProcessIdentity = { bootId: BOOT, pid: 48_000, pidStartTime: "91000" };

let root: string;

const at = (ms: number) => new Date(ms).toISOString();
/* A fresh CSPRNG-shaped key per fixture: `EPOCH_MS-UUID_V4`, first 13 digits are the epoch. */
const key = (offset = 0) => `${T0 + offset}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`;
const scoped = (uuid: string, value: string) => scopedKeyFor(uuid, value);
const journalText = () => readFileSync(webjobPaths(root).journal, "utf8");

beforeEach(() => {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  root = mkdtempSync(join(SCRATCH_ROOT, "w-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function enqueue(overrides: Partial<WebjobMutation> = {}): WebjobMutation {
  return {
    kind: "enqueue", key: key(), reporterUuid: REPORTER, reporterKeyId: KEY_ID, authScope: "webjob.report",
    conductorUuid: CONDUCTOR, source: "web-queue", queue: "gemini-carbon", model: "gemini-carbon",
    label: "carbon-review", order: "11.87", proc: PROC, ...overrides,
  };
}

/* The commit stamps the logical fixture instant, never the runner's wall clock. */
const commit = (mutation: WebjobMutation, nowMs: number) =>
  commitWebjob(root, mutation, { nowMs, clockMs: nowMs, bootId: BOOT });

/* The fixture process never exists here, so read-side sweeps pin their own oracle. */
const alive = { bootId: BOOT, isAlive: () => true };

describe("increment 1: closed schema and zero-echo rejection", () => {
  it("should accept only the approved queue, model and label identifiers", () => {
    expect(commit(enqueue(), T0)).toMatchObject({ code: 0, state: "queued", deduped: false });
    expect(commit(enqueue({ key: key(1), queue: "chatgpt-6.2-xhigh" }), T0).code).toBe(0);
    expect(commit(enqueue({ key: key(2), queue: "unknown-queue" as never }), T0).code).toBe(64);
    expect(commit(enqueue({ key: key(2), model: "free-form-model" as never }), T0).code).toBe(64);
    expect(commit(enqueue({ key: key(2), label: "review my prompt text" as never }), T0).code).toBe(64);
  });

  it("should never echo a rejected value in the diagnostic", () => {
    const rejected = commit(enqueue({ queue: "AIzaSyD-fixture-secret" as never }), T0);
    expect(rejected.code).toBe(64);
    expect(JSON.stringify(rejected)).not.toContain("AIzaSyD-fixture-secret");
  });

  it("should accept decimal FIFO tickets only", () => {
    for (const [index, order] of ["0.07", "11.87", "42", "999999"].entries()) {
      expect(commit(enqueue({ key: key(index), order }), T0).code).toBe(0);
    }
    for (const order of ["11.87/../etc", "-1", "1e5", "1234567", "1.12345", ""]) {
      expect(commit(enqueue({ key: key(9), order }), T0).code).toBe(64);
    }
  });

  it("should reject malformed keys, out-of-range pids and non-UUID identities", () => {
    expect(commit(enqueue({ key: "not-a-key" }), T0).code).toBe(64);
    expect(commit(enqueue({ key: key() }), T0).code).toBe(0);
    expect(commit(enqueue({ key: key(1), proc: { ...PROC, pid: 0 } }), T0).code).toBe(64);
    expect(commit(enqueue({ key: key(2), proc: { ...PROC, pid: 4_194_305 } }), T0).code).toBe(64);
    expect(commit(enqueue({ key: key(3), conductorUuid: "conductor-demo" }), T0).code).toBe(64);
    expect(commit(enqueue({ key: key(4), reporterKeyId: "bad key id" }), T0).code).toBe(64);
  });

  it("should forbid `enqueue` for llm-mesh (r4 §2.2(2))", () => {
    expect(commit(enqueue({ source: "llm-mesh" }), T0).code).toBe(64);
    expect(parseWebjobEvent({ ...enqueue(), event: "enqueue", source: "llm-mesh" }).ok).toBe(false);
  });

  it("should derive the job id from the reporter-namespaced scoped key", () => {
    expect(jobIdFor(scoped(REPORTER, key()))).toMatch(/^extjob:[0-9a-f]{24}$/);
    expect(jobIdFor(scoped(REPORTER, key()))).toBe(jobIdFor(scoped(REPORTER, key())));
    expect(jobIdFor(scoped(REPORTER, key()))).not.toBe(jobIdFor(scoped(STRANGER, key())));
  });
});

describe("increment 1: the 1536-byte line ceiling", () => {
  /*
   * r4 §2.4.2 also fixes nine per-variant literal ceilings. Only `watermark` (59 B)
   * reproduces from the r3 §2.1 bounds; the others do not, so pinning them here
   * would assert a false claim. The suite pins the hard ceiling instead and
   * leaves the table to the architect (QUESTION ARCHITECTE QA-2).
   */
  it("should reject any line above 1536 UTF-8 bytes before any write", () => {
    expect(MAX_EVENT_BYTES).toBe(1_536);
    expect(serializeWebjobEvent({ v: 1, event: "watermark", watermarkMs: T0 }).ok).toBe(true);
    expect(commit(enqueue(), T0).code).toBe(0);
    const before = journalText();
    const oversized = { ...enqueue({ key: key() }), pad: "x".repeat(MAX_EVENT_BYTES) };
    expect(serializeWebjobEvent(oversized).ok).toBe(false);
    expect(journalText()).toBe(before);
  });
});

describe("increment 1: source-neutral state machine and duration", () => {
  it("should fold enqueue -> start -> end and map every exit code", () => {
    const cases: Array<[number, string]> = [[0, "done"], [75, "quota"], [69, "no-browser"], [77, "signin"], [143, "incomplete"]];
    for (const [index, [exitCode, outcome]] of cases.entries()) {
      const ticket = key(index);
      expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
      expect(commit({ kind: "start", key: ticket, reporterUuid: REPORTER, proc: PROC }, T0 + 5_000).code).toBe(0);
      const end = commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode }, T0 + 65_000);
      expect(end).toMatchObject({ code: 0, state: outcome, deduped: false });
      const record = foldWebjobs(root, { nowMs: T0 + 65_000, ...alive }).records.get(jobIdFor(scoped(REPORTER, ticket)))!;
      expect(record.state).toBe(outcome);
      expect(record.outcome).toBe(outcome);
      expect(record.durationMs).toBe(60_000);
    }
    expect(mapExitCode(0)).toBe("done");
    expect(mapExitCode(75)).toBe("quota");
    expect(mapExitCode(69)).toBe("no-browser");
    expect(mapExitCode(77)).toBe("signin");
    expect(mapExitCode(143)).toBe("incomplete");
    expect(mapExitCode(256)).toBeUndefined();
  });

  it("should measure a queued duration from enqueuedAt", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const record = foldWebjobs(root, { nowMs: T0 + 30_000, ...alive }).records.values().next().value!;
    expect(record.startedAt).toBeUndefined();
    expect(record.durationMs).toBe(30_000);
  });

  it("should treat terminal states as absorbing", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
    expect(commit({ kind: "start", key: ticket, reporterUuid: REPORTER, proc: PROC }, T0 + 1_000).code).toBe(0);
    expect(commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode: 75 }, T0 + 2_000).code).toBe(0);
    expect(commit({ kind: "start", key: ticket, reporterUuid: REPORTER, proc: PROC }, T0 + 3_000).code).toBe(65);
    expect(commit({ kind: "heartbeat", key: ticket, reporterUuid: REPORTER, proc: PROC, seq: 1 }, T0 + 3_000).code).toBe(65);
    expect(commit(enqueue({ key: ticket }), T0 + 3_000).code).toBe(65);
  });

  it("should allow `queued -> end` when a script aborts before the lock", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
    expect(commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode: 69 }, T0 + 1_000))
      .toMatchObject({ code: 0, state: "no-browser" });
  });

  it("should register llm-mesh jobs only through the atomic init-start", () => {
    const ticket = key();
    const init = commit({ kind: "init-start", key: ticket, reporterUuid: REPORTER, reporterKeyId: KEY_ID,
      authScope: "webjob.report", conductorUuid: CONDUCTOR, source: "llm-mesh", model: "chatgpt-6.2-xhigh",
      label: "mesh-call", proc: PROC }, T0);
    expect(init).toMatchObject({ code: 0, state: "running" });
    const record = foldWebjobs(root, { nowMs: T0, ...alive }).records.get(jobIdFor(scoped(REPORTER, ticket)))!;
    expect(record.source).toBe("llm-mesh");
    expect(record.queue).toBeUndefined();
    expect(record.startedAt).toBe(at(T0));
    expect(commit(enqueue({ key: ticket }), T0 + 10).code).toBe(65);
  });
});

describe("increment 1: replay matrix", () => {
  it("should dedupe an identical enqueue without moving a timestamp", () => {
    const mutation = enqueue();
    expect(commit(mutation, T0).code).toBe(0);
    expect(commit(mutation, T0 + 9_000)).toMatchObject({ code: 0, deduped: true, state: "queued" });
    const record = foldWebjobs(root, { nowMs: T0 + 9_000, ...alive }).records.get(jobIdFor(scoped(REPORTER, mutation.key)))!;
    expect(record.enqueuedAt).toBe(at(T0));
  });

  it("should reject a conflicting enqueue replay", () => {
    const mutation = enqueue();
    expect(commit(mutation, T0).code).toBe(0);
    expect(commit({ ...mutation, order: "12.02" }, T0 + 1_000).code).toBe(65);
  });

  it("should dedupe an identical start and track heartbeat sequence", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
    expect(commit({ kind: "start", key: ticket, reporterUuid: REPORTER, proc: PROC }, T0 + 1_000).code).toBe(0);
    expect(commit({ kind: "start", key: ticket, reporterUuid: REPORTER, proc: PROC }, T0 + 2_000))
      .toMatchObject({ code: 0, deduped: true });
    expect(commit({ kind: "heartbeat", key: ticket, reporterUuid: REPORTER, proc: PROC, seq: 2 }, T0 + 3_000).code).toBe(0);
    expect(commit({ kind: "heartbeat", key: ticket, reporterUuid: REPORTER, proc: PROC, seq: 2 }, T0 + 4_000))
      .toMatchObject({ code: 0, deduped: true });
    expect(commit({ kind: "heartbeat", key: ticket, reporterUuid: REPORTER, proc: PROC, seq: 1 }, T0 + 5_000).code).toBe(65);
    expect(commit({ kind: "heartbeat", key: ticket, reporterUuid: REPORTER, seq: 3,
      proc: { ...PROC, pidStartTime: "91001" } }, T0 + 5_000).code).toBe(65);
  });

  it("should dedupe a terminal end only on identical outcome and exit code", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
    expect(commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode: 69 }, T0 + 4_000).code).toBe(0);
    expect(commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode: 69 }, T0 + 5_000))
      .toMatchObject({ code: 0, deduped: true });
    expect(commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode: 75 }, T0 + 6_000).code).toBe(65);
    const record = foldWebjobs(root, { nowMs: T0 + 6_000, ...alive }).records.get(jobIdFor(scoped(REPORTER, ticket)))!;
    expect(record.endedAt).toBe(at(T0 + 4_000));
    expect(record.exitCode).toBe(69);
  });

  it("should refuse reporter mutation affinity violations", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
    expect(commit({ kind: "start", key: ticket, reporterUuid: STRANGER, proc: PROC }, T0 + 1_000).code).toBe(77);
    expect(commit({ kind: "end", key: ticket, reporterUuid: STRANGER, exitCode: 0 }, T0 + 1_000).code).toBe(77);
    expect(commit({ kind: "end", key: key(7), reporterUuid: REPORTER, exitCode: 0 }, T0).code).toBe(65);
  });

  it("should gate only unseen registrations on the 24h window (r4 §2.2(1))", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
    const late = key(86_400_001);
    expect(commit(enqueue({ key: late }), T0).code).toBe(65);
    expect(commit(enqueue({ key: key(), proc: { ...PROC, bootId: OTHER_BOOT } }), T0 + 10 * 86_400_000).code).toBe(65);
    /*
     * The window gates registration only; the job itself is `stale` at D+3 (queued past
     * STALE_QUEUE_MS), so r3 §2.2 Step 2 persists `stale` and every later call is `65`.
     */
    expect(commit({ kind: "start", key: ticket, reporterUuid: REPORTER, proc: PROC }, T0 + 3 * 86_400_000)).toEqual({ code: 65, state: "stale" });
    expect(commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode: 0 }, T0 + 4 * 86_400_000).code).toBe(65);
  });

  it("should judge reporter affinity on the raw key, before any state check (r4 §16)", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
    /* A stranger's scopedKey hashes to another jobId; the raw key still resolves the owner. */
    expect(commit({ kind: "start", key: ticket, reporterUuid: STRANGER, proc: PROC }, T0 + 1_000)).toEqual({ code: 77, state: "queued" });
  });

  it("should persist the absorbing stale record before rejecting an expired mutation", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
    const before = journalText().split("\n").filter(Boolean).length;
    expect(commit({ kind: "start", key: ticket, reporterUuid: REPORTER, proc: PROC }, T0 + STALE_QUEUE_MS + 1).code).toBe(65);
    const lines = journalText().split("\n").filter(Boolean);
    expect(lines.length).toBe(before + 1);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ event: "stale", reason: "silence-timeout",
      jobId: jobIdFor(scoped(REPORTER, ticket)) });
    /* Absorbing: the persisted stale survives a re-read as terminal state. */
    expect(foldWebjobs(root, { nowMs: T0 + STALE_QUEUE_MS + 2, ...alive }).records
      .get(jobIdFor(scoped(REPORTER, ticket)))!.state).toBe("stale");
  });
});

describe("increment 1: journal commit and durability", () => {
  it("should create the journal 0600 with a line-1 watermark", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const paths = webjobPaths(root);
    expect(statSync(paths.journal).mode & 0o777).toBe(0o600);
    const lines = journalText().split("\n").filter(Boolean);
    expect(JSON.parse(lines[0]!)).toEqual({ v: 1, event: "watermark", watermarkMs: T0 });
  });

  it("should keep the watermark nondecreasing across appends", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    expect(commit(enqueue({ key: key(1) }), T0 + 5_000).code).toBe(0);
    const lines = journalText().split("\n").filter(Boolean);
    expect(lines.filter(line => JSON.parse(line).event === "watermark")).toEqual([
      JSON.stringify({ v: 1, event: "watermark", watermarkMs: T0 }),
    ]);
  });

  it("should append exactly one line per accepted mutation and none per refusal", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const accepted = journalText().split("\n").filter(Boolean).length;
    expect(commit(enqueue({ queue: "nope" as never }), T0).code).toBe(64);
    expect(commit({ kind: "start", key: key(5), reporterUuid: REPORTER, proc: PROC }, T0).code).toBe(65);
    expect(journalText().split("\n").filter(Boolean).length).toBe(accepted);
  });

  it("should recover a torn tail before the next append", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
    const intact = journalText();
    writeFileSync(webjobPaths(root).journal, `${intact}{"v":1,"event":"enq`, { mode: 0o600 });
    expect(commit({ kind: "start", key: ticket, reporterUuid: REPORTER, proc: PROC }, T0 + 1_000).code).toBe(0);
    const recovered = journalText();
    expect(recovered.startsWith(intact)).toBe(true);
    expect(recovered.endsWith("\n")).toBe(true);
    expect(() => recovered.trim().split("\n").forEach(line => JSON.parse(line))).not.toThrow();
    expect(() => foldWebjobs(root, { nowMs: T0 + 1_000, ...alive })).not.toThrow();
  });

  it("should refuse a symlinked journal", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const outside = join(root, "outside.jsonl");
    writeFileSync(outside, "", { mode: 0o600 });
    rmSync(webjobPaths(root).journal);
    symlinkSync(outside, webjobPaths(root).journal);
    /* O_NOFOLLOW must refuse the symlink: no append lands in the outside file. */
    expect(commit({ kind: "end", key: key(), reporterUuid: REPORTER, exitCode: 0 }, T0 + 1_000).code).toBe(1);
    expect(readFileSync(outside, "utf8")).toBe("");
  });
});

describe("increment 1: derived stale sweep", () => {
  it("should freeze the duration of a running job whose pid is dead", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
    expect(commit({ kind: "start", key: ticket, reporterUuid: REPORTER, proc: PROC }, T0 + 10_000).code).toBe(0);
    const before = journalText();
    const record = projectWebjobs(root, { nowMs: T0 + 40_000, bootId: BOOT, isAlive: () => false })
      .records.get(jobIdFor(scoped(REPORTER, ticket)))!;
    expect(record.state).toBe("stale");
    expect(record.staleReason).toBe("pid-dead");
    expect(record.effectiveEndAt).toBe(at(T0 + 10_000 + STALE_RUN_MS));
    expect(record.durationMs).toBe(STALE_RUN_MS);
    expect(journalText()).toBe(before);
  });

  it("should time out silent running jobs after 30 minutes and queued jobs after 2 hours", () => {
    const running = key();
    expect(commit(enqueue({ key: running }), T0).code).toBe(0);
    expect(commit({ kind: "start", key: running, reporterUuid: REPORTER, proc: PROC }, T0 + 1_000).code).toBe(0);
    expect(STALE_RUN_MS).toBe(30 * 60_000);
    expect(STALE_QUEUE_MS).toBe(2 * 3_600_000);
    const staleRun = projectWebjobs(root, { nowMs: T0 + 1_000 + STALE_RUN_MS + 1, ...alive });
    expect(staleRun.records.get(jobIdFor(scoped(REPORTER, running)))!.staleReason).toBe("silence-timeout");
    const queued = key(1);
    expect(commit(enqueue({ key: queued }), T0 + 2_000).code).toBe(0);
    const staleQueue = projectWebjobs(root, { nowMs: T0 + 2_000 + STALE_QUEUE_MS + 1, ...alive });
    expect(staleQueue.records.get(jobIdFor(scoped(REPORTER, queued)))!.staleReason).toBe("silence-timeout");
  });

  it("should mark previous-boot jobs stale against their last seen instant", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const record = projectWebjobs(root, { nowMs: T0 + 60_000, bootId: OTHER_BOOT })
      .records.get(jobIdFor(scoped(REPORTER, key())))!;
    expect(record.state).toBe("stale");
    expect(record.staleReason).toBe("reboot");
    expect(record.effectiveEndAt).toBe(at(T0));
  });

  it("should never claim a stale verdict when the reader cannot probe", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const snapshot = projectWebjobs(root, { nowMs: T0 + 1_000, bootId: BOOT });
    const record = snapshot.records.get(jobIdFor(scoped(REPORTER, key())))!;
    expect(record.state).toBe("queued");
    expect(record.durationMs).toBe(1_000);
  });

  it("should cap terminal rows at the 8 most recent inside the 30-minute window", () => {
    for (let index = 0; index < 12; index++) {
      const ticket = key(index);
      expect(commit(enqueue({ key: ticket, order: `${index}.01` }), T0 + index).code).toBe(0);
      expect(commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode: 0 }, T0 + index + 1).code).toBe(0);
    }
    const projected = projectWebjobs(root, { nowMs: T0 + 1_000, ...alive });
    expect(foldWebjobs(root, { nowMs: T0 + 1_000, ...alive }).records.size).toBe(12);
    expect(projected.rows).toHaveLength(8);
    expect(projected.rows[0]!.order).toBe("11.01");
    expect(projectWebjobs(root, { nowMs: T0 + 40 * 60_000, ...alive }).rows).toHaveLength(0);
  });

  it("should keep active rows ahead of terminal rows", () => {
    const done = key();
    const running = key(1);
    expect(commit(enqueue({ key: done }), T0).code).toBe(0);
    expect(commit({ kind: "end", key: done, reporterUuid: REPORTER, exitCode: 0 }, T0 + 1).code).toBe(0);
    expect(commit(enqueue({ key: running }), T0 + 2).code).toBe(0);
    expect(commit({ kind: "start", key: running, reporterUuid: REPORTER, proc: PROC }, T0 + 3).code).toBe(0);
    const projected = projectWebjobs(root, { nowMs: T0 + 10, ...alive });
    expect(projected.rows.map(row => row.state)).toEqual(["running", "done"]);
  });
});

describe("increment 1: source-specific end flags", () => {
  it("should require an exit code for web-queue and an outcome for llm-mesh", () => {
    expect(validateEndFlags({ source: "web-queue" })).toBe(64);
    expect(validateEndFlags({ source: "web-queue", exitCode: 0 })).toBe(0);
    expect(validateEndFlags({ source: "web-queue", exitCode: 77, outcome: "signin" })).toBe(0);
    expect(validateEndFlags({ source: "web-queue", exitCode: 77, outcome: "done" })).toBe(64);
    expect(validateEndFlags({ source: "llm-mesh" })).toBe(64);
    expect(validateEndFlags({ source: "llm-mesh", outcome: "failed" })).toBe(0);
    expect(validateEndFlags({ source: "llm-mesh", exitCode: 0 })).toBe(0);
    expect(validateEndFlags({ source: "llm-mesh", exitCode: 0, outcome: "failed" })).toBe(64);
  });
});
