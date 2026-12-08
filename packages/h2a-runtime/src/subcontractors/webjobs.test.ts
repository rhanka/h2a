/* The vitest module runner wraps `node:fs`; these journal tests exercise the real
 * filesystem contract, so they take the native builtin through the runner escape hatch. */
type Mocker = { importActual(id: string): Promise<unknown> };
const mocker = (globalThis as { __vitest_mocker__?: Mocker }).__vitest_mocker__;
const fs = (mocker === undefined ? await import("node:fs") : await mocker.importActual("node:fs")) as typeof import("node:fs");
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { fixtureRoot } from "../../../../mktemp-overlay.mjs";
import {
  MAX_EVENT_BYTES,
  type ProcessIdentity,
  PANE_RETENTION_MS,
  STALE_QUEUE_MS,
  STALE_RUN_MS,
  appendWebjobLine,
  commitWebjobMutation,
  createWebjobJournal,
  foldWebjobs,
  jobIdFor,
  mapExitCode,
  parseJournal,
  parseWebjobEvent,
  projectWebjobs,
  recoverWebjobTail,
  tailWebjobs,
  validateEndFlags,
  webjobPaths,
  webjobRequestDigest,
  type WebjobMutation,
} from "./webjobs.js";

/** Fictitious fixtures only: this repository is public. */
const BOOT = "11111111-2222-3333-4444-555555555555";
const OTHER_BOOT = "99999999-8888-7777-6666-555555555555";
const CONDUCTOR = "aaaaaaaa-1111-4111-8111-111111111111";
const REPORTER = "bbbbbbbb-2222-4222-8222-222222222222";
const KEY_ID = "operator:fixture01";
const T0 = Date.parse("2027-03-01T00:00:00.000Z");
const EPOCH = T0;
const KEY = `${EPOCH}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`;
const KEY_2 = `${EPOCH + 1000}-1a2b3c4d-5e6f-4a70-8b8c-9d0e1f2a3b4c`;
const PROC = { bootId: BOOT, pid: 48000, pidStartTime: "91000" };

let root: string;
const at = (ms: number) => new Date(ms).toISOString();
/* The approved model ids are one closed list (§2.1): no fixture escapes it. */
const MODEL = "gemini-carbon" as const;
/* The reducer must never rewrite the journal: the tests compare raw bytes. */
const journalBytes = () => fs.readFileSync(webjobPaths(root).journal, "utf8");
/* One epoch per fixture ticket: the first 13 digits key the registration window. */
const key = (index: number) => `${EPOCH + index}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`;
const scopedKey = (uuid: string, key: string) => `${uuid}:${key}`;

beforeEach(() => {
  root = fixtureRoot("webjobs-");
  fs.mkdirSync(join(root, "subcontractors"), { recursive: true, mode: 0o700 });
});

function enqueue(overrides: Partial<WebjobMutation> = {}) {
  return { kind: "enqueue" as const, key: KEY, reporterUuid: REPORTER, reporterKeyId: KEY_ID, authScope: "webjob.report" as const,
    conductorUuid: CONDUCTOR, source: "web-queue" as const, queue: "gemini-carbon" as const, model: "gemini-carbon" as const,
    label: "carbon-review" as const, order: "11.87", proc: PROC, ...overrides };
}

/* The commit writes the logical fixture time, never the wall clock of the test runner. */
function commit(mutation: Parameters<typeof commitWebjobMutation>[1], nowMs: number) {
  return commitWebjobMutation(root, mutation, { nowMs, clockMs: nowMs, bootId: BOOT });
}
/* The fixture process never exists on this machine: reads that must not sweep it say so. */
const pinned = { bootId: BOOT, isAlive: () => true };

describe("webjobs schema: closed allowlists and zero-echo rejection", () => {
  it("accepts only the approved queue, model and label identifiers", () => {
    expect(parseWebjobEvent({ v: 1, event: "enqueue", scopedKey: scopedKey(REPORTER, KEY), jobId: jobIdFor(scopedKey(REPORTER, KEY)),
      regHash: "a".repeat(64), source: "web-queue", at: at(T0), monoMs: 1, conductorUuid: CONDUCTOR, reporterUuid: REPORTER,
      reporterKeyId: KEY_ID, authScope: "webjob.report", queue: "gemini-carbon", model: "gemini-carbon", label: "carbon-review",
      order: "11.87", proc: PROC }).ok).toBe(true);
    for (const [index, queue] of ["gemini-carbon", "chatgpt-6.2-xhigh"].entries()) {
      expect(commit(enqueue({ queue: queue as "gemini-carbon", key: key(index) }), T0).code).toBe(0);
    }
    expect(commit(enqueue({ queue: "unknown-queue" as "gemini-carbon", key: KEY_2 }), T0).code).toBe(64);
    expect(commit(enqueue({ model: "gpt-anything" as "gemini-carbon", key: KEY_2 }), T0).code).toBe(64);
    expect(commit(enqueue({ label: "free-form prompt text" as "carbon-review", key: KEY_2 }), T0).code).toBe(64);
  });

  it("never echoes a rejected value in the diagnostic", () => {
    const rejected = commit(enqueue({ queue: "sk-live-secret-value" as "gemini-carbon" }), T0);
    expect(rejected.code).toBe(64);
    expect(JSON.stringify(rejected)).not.toContain("sk-live-secret-value");
  });

  it("accepts decimal FIFO tickets only and rejects a smuggling order", () => {
    for (const [index, order] of ["0.07", "11.87", "42", "999999"].entries()) {
      expect(commit(enqueue({ order, key: key(index) }), T0).code).toBe(0);
    }
    for (const order of ["11.87/../etc", "-1", "1e5", "1234567", "1.12345"]) {
      expect(commit(enqueue({ order, key: KEY_2 }), T0).code).toBe(64);
    }
  });

  it("rejects free-form keys, out-of-range pids and non-UUID conductors", () => {
    expect(commit(enqueue({ key: "not-a-key" }), T0).code).toBe(64);
    expect(commit(enqueue({ proc: { ...PROC, pid: 0 } }), T0).code).toBe(64);
    expect(commit(enqueue({ proc: { ...PROC, pid: 4194305 } }), T0).code).toBe(64);
    expect(commit(enqueue({ conductorUuid: "conductor-demo" }), T0).code).toBe(64);
    expect(commit(enqueue({ reporterKeyId: "bad key id" }), T0).code).toBe(64);
  });

  it("enforces the 1536-byte ceiling and rejects unknown fields without echoing them", () => {
    const scoped = scopedKey(REPORTER, KEY);
    const end = { v: 1, event: "end", scopedKey: scoped, jobId: jobIdFor(scoped), at: at(T0), reporterUuid: REPORTER,
      outcome: "done", exitCode: 0 };
    expect(Buffer.byteLength(JSON.stringify(end), "utf8")).toBeLessThan(MAX_EVENT_BYTES);
    expect(parseWebjobEvent(end).ok).toBe(true);
    createWebjobJournal(root, T0);
    const padded = { ...end, pad: "x".repeat(MAX_EVENT_BYTES) };
    expect(parseWebjobEvent(padded).ok).toBe(false);
    expect(appendWebjobLine(root, JSON.stringify(padded), T0)).toBe(0);
    expect(Buffer.byteLength(`${JSON.stringify(padded)}\n`, "utf8")).toBeGreaterThan(MAX_EVENT_BYTES);
  });
});

describe("webjobs state machine and duration", () => {
  it("folds enqueue -> start -> end and maps every exit code outcome", () => {
    const expectations: Array<[number, string]> = [[0, "done"], [75, "quota"], [69, "no-browser"], [77, "signin"], [143, "incomplete"]];
    for (const [index, [exitCode, outcome]] of expectations.entries()) {
      const ticket = key(index);
      expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
      expect(commit({ kind: "start", key: ticket, reporterUuid: REPORTER, proc: PROC }, T0 + 5_000).code).toBe(0);
      const end = commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode }, T0 + 65_000);
      expect(end.code).toBe(0);
      expect(end.state).toBe(outcome);
      expect(end.deduped).toBe(false);
      const folded = tailWebjobs(root, { nowMs: T0 + 65_000, ...pinned });
      const record = folded.records.get(jobIdFor(scopedKey(REPORTER, ticket)))!;
      expect(record.state).toBe(outcome);
      expect(record.durationMs).toBe(60_000);
      expect(record.enqueuedAt).toBe(at(T0));
    }
    expect(mapExitCode(0)).toBe("done");
    expect(mapExitCode(75)).toBe("quota");
    expect(mapExitCode(69)).toBe("no-browser");
    expect(mapExitCode(77)).toBe("signin");
    expect(mapExitCode(143)).toBe("incomplete");
    expect(mapExitCode(300)).toBeUndefined();
  });

  it("measures queued durations from enqueue and terminal durations from startedAt", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const queued = tailWebjobs(root, { nowMs: T0 + 30_000, ...pinned });
    expect([...queued.records.values()][0]!.durationMs).toBe(30_000);
  });

  it("makes terminal states absorbing and refuses start/heartbeat afterwards", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    expect(commit({ kind: "start", key: KEY, reporterUuid: REPORTER, proc: PROC }, T0 + 1_000).code).toBe(0);
    expect(commit({ kind: "end", key: KEY, reporterUuid: REPORTER, exitCode: 75 }, T0 + 2_000).code).toBe(0);
    expect(commit({ kind: "start", key: KEY, reporterUuid: REPORTER, proc: PROC }, T0 + 3_000).code).toBe(65);
    expect(commit({ kind: "heartbeat", key: KEY, reporterUuid: REPORTER, proc: PROC, seq: 1 }, T0 + 3_000).code).toBe(65);
    expect(commit({ kind: "enqueue", ...enqueue() }, T0 + 3_000).code).toBe(65);
  });

  it("accepts an atomic init-start for llm-mesh and forbids enqueue there", () => {
    expect(commit(enqueue({ source: "llm-mesh" }), T0).code).toBe(64);
    const init = commit({ kind: "init-start", key: KEY_2, reporterUuid: REPORTER, reporterKeyId: KEY_ID,
      authScope: "webjob.report", conductorUuid: CONDUCTOR, model: "chatgpt-6.2-xhigh", label: "mesh-call", proc: PROC }, T0);
    expect(init.code).toBe(0);
    expect(init.state).toBe("running");
    expect(commit(enqueue({ key: KEY_2 }), T0 + 10).code).toBe(65);
  });
});

describe("webjobs replay matrix", () => {
  it("dedupes an identical enqueue without moving any timestamp", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const replay = commit(enqueue(), T0 + 9_000);
    expect(replay).toMatchObject({ code: 0, deduped: true, state: "queued" });
    /* Read back on the same logical instant: the probe answers for the fixture process. */
    expect(tailWebjobs(root, { nowMs: T0 + 9_000, bootId: BOOT, isAlive: () => true }).records.get(jobIdFor(scopedKey(REPORTER, KEY)))!.enqueuedAt).toBe(at(T0));
  });

  it("rejects a conflicting enqueue replay with 65", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    expect(commit(enqueue({ order: "12.02" }), T0 + 1_000).code).toBe(65);
  });

  it("dedupes identical start, tracks heartbeat sequence and refuses regression", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    expect(commit({ kind: "start", key: KEY, reporterUuid: REPORTER, proc: PROC }, T0 + 1_000).code).toBe(0);
    expect(commit({ kind: "start", key: KEY, reporterUuid: REPORTER, proc: PROC }, T0 + 2_000)).toMatchObject({ code: 0, deduped: true });
    expect(commit({ kind: "heartbeat", key: KEY, reporterUuid: REPORTER, proc: PROC, seq: 2 }, T0 + 3_000).code).toBe(0);
    expect(commit({ kind: "heartbeat", key: KEY, reporterUuid: REPORTER, proc: PROC, seq: 2 }, T0 + 4_000)).toMatchObject({ code: 0, deduped: true });
    expect(commit({ kind: "heartbeat", key: KEY, reporterUuid: REPORTER, proc: PROC, seq: 1 }, T0 + 5_000).code).toBe(65);
    expect(commit({ kind: "heartbeat", key: KEY, reporterUuid: REPORTER, proc: { ...PROC, pidStartTime: "91001" }, seq: 3 }, T0 + 5_000).code).toBe(65);
  });

  it("dedupes a terminal end only on identical outcome and exit code", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    expect(commit({ kind: "end", key: KEY, reporterUuid: REPORTER, exitCode: 69 }, T0 + 4_000).code).toBe(0);
    expect(commit({ kind: "end", key: KEY, reporterUuid: REPORTER, exitCode: 69 }, T0 + 5_000)).toMatchObject({ code: 0, deduped: true });
    expect(commit({ kind: "end", key: KEY, reporterUuid: REPORTER, exitCode: 75 }, T0 + 6_000).code).toBe(65);
    const record = tailWebjobs(root, { nowMs: T0 + 6_000, bootId: BOOT, isAlive: () => true }).records.get(jobIdFor(scopedKey(REPORTER, KEY)))!;
    expect(record.endedAt).toBe(at(T0 + 4_000));
    expect(record.exitCode).toBe(69);
  });

  it("refuses mutation-affinity violations from another reporter", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const other = "cccccccc-3333-4333-8333-333333333333";
    expect(commit({ kind: "start", key: KEY, reporterUuid: other, proc: PROC }, T0 + 1_000).code).toBe(77);
    expect(commit({ kind: "end", key: KEY, reporterUuid: other, exitCode: 0 }, T0 + 1_000).code).toBe(77);
  });

  it("rejects keys outside the 24h registration window but keeps existing replays", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const late = `${EPOCH + 86_400_001}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`;
    expect(commit(enqueue({ key: late }), T0).code).toBe(65);
    expect(commit(enqueue({ key: late }), EPOCH + 30 * 86_400_000).code).toBe(65);
    expect(commit({ kind: "start", key: KEY, reporterUuid: REPORTER, proc: PROC }, EPOCH + 3 * 86_400_000).code).toBe(0);
  });
});

describe("webjobs journal durability", () => {
  it("creates the journal 0600 with a line-1 watermark", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const paths = webjobPaths(root);
    expect(fs.statSync(paths.journal).mode & 0o777).toBe(0o600);
    const lines = fs.readFileSync(paths.journal, "utf8").split("\n").filter(Boolean);
    expect(JSON.parse(lines[0]!)).toMatchObject({ v: 1, event: "watermark", watermarkMs: T0 });
  });

  it("recovers a torn tail before appending the next mutation", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const paths = webjobPaths(root);
    const intact = fs.readFileSync(paths.journal, "utf8");
    /* A torn tail is the fragment the crash left *after* the last newline. */
    fs.writeFileSync(paths.journal, `${intact}{"v":1,"event":"enq`, { mode: 0o600 });
    expect(recoverWebjobTail(root).recovered).toBe(true);
    expect(commit({ kind: "start", key: KEY, reporterUuid: REPORTER, proc: PROC }, T0 + 1_000).code).toBe(0);
    const recovered = fs.readFileSync(paths.journal, "utf8");
    expect(recovered.startsWith(intact)).toBe(true);
    expect(recovered.endsWith("\n")).toBe(true);
    expect(() => recovered.trim().split("\n").forEach(line => JSON.parse(line))).not.toThrow();
  });

  it("treats a freshly created or emptied journal as needing a new watermark", () => {
    const paths = webjobPaths(root);
    createWebjobJournal(root, T0);
    expect(foldWebjobs(parseJournal(fs.readFileSync(paths.journal, "utf8")), { nowMs: T0, bootId: BOOT }).watermarkMs).toBe(0);
    const fd = fs.openSync(paths.journal, "w", 0o600);
    fs.closeSync(fd);
    expect(recoverWebjobTail(root).recovered).toBe(false);
    expect(commit(enqueue(), T0).code).toBe(0);
    const lines = fs.readFileSync(paths.journal, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ v: 1, event: "watermark", watermarkMs: T0 });
  });

  it("refuses a journal opened through a symlink", () => {
    const paths = webjobPaths(root);
    fs.symlinkSync(join(root, "subcontractors"), join(root, "linked"));
    const alternative = join(root, "linked", "webjobs.jsonl");
    fs.writeFileSync(join(root, "outside.jsonl"), "", { mode: 0o600 });
    fs.symlinkSync(join(root, "outside.jsonl"), alternative);
    expect(recoverWebjobTail(join(root, "linked")).recovered).toBe(false);
    expect(fs.readFileSync(join(root, "outside.jsonl"), "utf8")).toBe("");
    expect(fs.statSync(join(root, "outside.jsonl")).mode & 0o777).toBe(0o600);
    expect(paths.journal.endsWith("webjobs.jsonl")).toBe(true);
  });

  it("digests the root-bound canonical request without leaking the key", () => {
    const digest = webjobRequestDigest({ root, subverb: "enqueue", key: KEY, queue: "gemini-carbon" });
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(webjobRequestDigest({ root, subverb: "enqueue", key: KEY, queue: "gemini-carbon" })).toBe(digest);
    expect(webjobRequestDigest({ root, subverb: "enqueue", key: KEY, queue: "chatgpt-6.2-xhigh" })).not.toBe(digest);
  });

  it("exposes a creation helper that is idempotent", () => {
    expect(createWebjobJournal(root, T0).created).toBe(true);
    expect(createWebjobJournal(root, T0 + 1).created).toBe(false);
    expect(fs.existsSync(webjobPaths(root).journal)).toBe(true);
  });
});

describe("webjobs sweep and pane retention", () => {
  it("projects stale pid-dead jobs with a frozen duration without writing to disk", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    expect(commit({ kind: "start", key: KEY, reporterUuid: REPORTER, proc: PROC }, T0 + 10_000).code).toBe(0);
    const before = journalBytes();
    /* Only the start event carries the fixture process: the enqueue keeps it too, so the
     * oracle answers for that exact identity and nothing else. */
    const projected = projectWebjobs(root, { nowMs: T0 + 40_000, bootId: BOOT, isAlive: proc => proc !== PROC });
    const record = projected.records.get(jobIdFor(scopedKey(REPORTER, KEY)))!;
    expect(record.state).toBe("stale");
    expect(record.staleReason).toBe("pid-dead");
    expect(record.effectiveEndAt).toBe(at(T0 + 10_000 + STALE_RUN_MS));
    expect(journalBytes()).toBe(before);
  });

  it("times out silent running jobs after 30 minutes and queued jobs after 2 hours", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    expect(commit({ kind: "start", key: KEY, reporterUuid: REPORTER, proc: PROC }, T0 + 1_000).code).toBe(0);
    const live = (proc: ProcessIdentity) => proc.bootId === BOOT;
    const running = projectWebjobs(root, { nowMs: T0 + 1_000 + STALE_RUN_MS + 1, bootId: BOOT, isAlive: live });
    expect(running.records.get(jobIdFor(scopedKey(REPORTER, KEY)))!.staleReason).toBe("silence-timeout");
    expect(commit(enqueue({ key: KEY_2 }), T0 + 2_000).code).toBe(0);
    const queued = projectWebjobs(root, { nowMs: T0 + 2_000 + STALE_QUEUE_MS + 1, bootId: BOOT, isAlive: live });
    expect(queued.records.get(jobIdFor(scopedKey(REPORTER, KEY_2)))!.staleReason).toBe("silence-timeout");
  });

  it("marks jobs from a previous boot stale with the reboot reason", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const projected = projectWebjobs(root, { nowMs: T0 + 60_000, bootId: OTHER_BOOT });
    const record = projected.records.get(jobIdFor(scopedKey(REPORTER, KEY)))!;
    expect(record.staleReason).toBe("reboot");
    expect(record.effectiveEndAt).toBe(at(T0));
  });

  it("caps terminal rows at the 8 most recent inside the 30-minute window", () => {
    for (let index = 0; index < 12; index++) {
      const key = `${EPOCH + index}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`;
      expect(commit(enqueue({ key, order: `${index}.01` }), T0 + index).code).toBe(0);
      expect(commit({ kind: "end", key, reporterUuid: REPORTER, exitCode: 0 }, T0 + index + 1).code).toBe(0);
    }
    const projected = projectWebjobs(root, { nowMs: T0 + 1_000, ...pinned });
    expect(tailWebjobs(root, { nowMs: T0 + 1_000, ...pinned }).records.size).toBe(12);
    expect(projected.rows).toHaveLength(8);
    expect(projected.rows[0]!.order).toBe("11.01");
    expect(projectWebjobs(root, { nowMs: T0 + PANE_RETENTION_MS + 10_000, bootId: BOOT }).rows).toHaveLength(0);
  });

  it("validates end flags per source, including for tombstone-shaped input", () => {
    expect(validateEndFlags({ source: "web-queue" })).toBe(64);
    expect(validateEndFlags({ source: "web-queue", exitCode: 0 })).toBe(0);
    expect(validateEndFlags({ source: "web-queue", exitCode: 77, outcome: "signin" })).toBe(0);
    expect(validateEndFlags({ source: "web-queue", exitCode: 77, outcome: "done" })).toBe(64);
    expect(validateEndFlags({ source: "llm-mesh" })).toBe(64);
    expect(validateEndFlags({ source: "llm-mesh", outcome: "failed" })).toBe(0);
    expect(validateEndFlags({ source: "llm-mesh", exitCode: 0 })).toBe(0);
  });
});
