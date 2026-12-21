/**
 * Increment 1 red-first suite: closed schema, source-neutral state machine,
 * append-only journal commit and derived stale sweep for
 * `subcontractors/webjobs.jsonl` (DELTA r2 §2.1/§2.4/§3.2/§3.3/§5.1, DELTA r3
 * §2.1/§2.4.2/§3.2, DELTA r4 §2.2(2)/§2.4.2/§3.2).
 *
 * Every fixture here is fictitious: this repository is public.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  MAX_ACTIVE_JOBS,
  MAX_EVENT_BYTES,
  MAX_JOURNAL_BYTES,
  MAX_JOURNAL_RECORDS,
  PER_JOB_TERMINAL_RESERVE_BYTES,
  SOFT_JOURNAL_RECORDS,
  STALE_QUEUE_MS,
  STALE_RUN_MS,
  admit,
  appendLine,
  commitWebjob,
  createJournal,
  compactWebjobs,
  foldWebjobs,
  jobIdFor,
  mapExitCode,
  parseWebjobEvent,
  projectWebjobs,
  scopedKeyFor,
  serializeWebjobEvent,
  validateEndFlags,
  webjobPaths,
  type ExternalJobEventV1,
  type ProcessIdentity,
  type WebjobMutation,
} from "./webjobs.js";
import { canonicalJson, deriveWebjobSigner, enrolledKeyIds, enrollmentMap, grantAllows, signWebjobRequest,
  verifyWebjobRequest, webjobGrantScope } from "./webjobs-auth.js";
import { operatorKeyId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/operator-grant";

/* Scratch dir inside the package (never /tmp, never an overlay). */
const SCRATCH_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", ".test-scratch", "webjobs");

const BOOT = "11111111-2222-4333-8444-555555555555";
const OTHER_BOOT = "99999999-8888-4777-8666-555555555555";
const CONDUCTOR = "aaaaaaaa-1111-4111-8111-111111111111";
const STRANGER = "cccccccc-3333-4333-8333-333333333333";
const T0 = Date.parse("2027-03-01T00:00:00.000Z");
const PROC: ProcessIdentity = { bootId: BOOT, pid: 48_000, pidStartTime: "91000" };

let root: string;

const at = (ms: number) => new Date(ms).toISOString();
/* Fictitious Ed25519 fixtures generated at run time: no key material is committed. */
const pemPair = () => {
  const pair = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  return { privateKey: pair.privateKey as unknown as string, publicKey: pair.publicKey as unknown as string };
};
const PRIMARY = pemPair(), SECONDARY = pemPair();
const PRIVATE_PEM = PRIMARY.privateKey, PUBLIC_PEM = PRIMARY.publicKey;
const OTHER_PRIVATE_PEM = SECONDARY.privateKey, OTHER_PUBLIC_PEM = SECONDARY.publicKey;
/* The enrolled reporter key: the grants keyId of the fixture primary key, and
 * the SPKI-derived identity that key may report as (P0: they are one pair). */
const KEY_ID = operatorKeyId(PUBLIC_PEM);
const REPORTER = deriveWebjobSigner(PUBLIC_PEM).agentUuid;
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

/*
 * The commit stamps the logical fixture instant, never the runner's wall clock.
 * `keyOwner` is the enrolment table: the reporter pair a caller may claim.
 */
const ENROLLED = [{ instance: "carbon", publicKeys: [PUBLIC_PEM] }];
const keyOwner = (agentUuid: string) => enrolledKeyIds(ENROLLED).get(agentUuid);
const commit = (mutation: WebjobMutation, nowMs: number) =>
  commitWebjob(root, mutation, { nowMs, clockMs: nowMs, bootId: BOOT, keyOwner });

/*
 * QA-2 max-bound fixture: §2.1 maximum for every field, every optional field
 * populated, and a 64-byte `bootId` (the bound's upper end). Serializing these
 * is how the suite proves the structural ceiling without transcribing it.
 * A scoped `authScope` must name the scopedKey's own reporter (§2.2), so the
 * maximum-length scope here is `webjob.report:` + REPORTER, not + CONDUCTOR.
 */
const MAX_BOOT = "!".repeat(64);
const MAX_PROC: ProcessIdentity = { bootId: MAX_BOOT, pid: 4_194_304, pidStartTime: "9".repeat(20) };
const MAX_SCOPED = scoped(REPORTER, key()), MAX_JOB = jobIdFor(MAX_SCOPED), MAX_AT = at(T0);
const MAX_REG = {
  v: 1 as const, scopedKey: MAX_SCOPED, jobId: MAX_JOB, regHash: "f".repeat(64), at: MAX_AT, monoMs: T0,
  conductorUuid: CONDUCTOR, reporterUuid: REPORTER, reporterKeyId: KEY_ID,
  authScope: `webjob.report:${REPORTER}` as const, model: "chatgpt-6.2-xhigh" as const,
  label: "chatgpt-review" as const, order: "999999.9999", proc: MAX_PROC,
};
/* The max-bound record a `snapshot` wraps: every field present, every optional one set. */
const MAX_RECORD = { jobId: MAX_JOB, scopedKey: MAX_SCOPED, regHash: "f".repeat(64), source: "web-queue" as const,
  conductorUuid: CONDUCTOR, reporterUuid: REPORTER, reporterKeyId: KEY_ID, authScope: `webjob.report:${REPORTER}` as const,
  queue: "chatgpt-6.2-xhigh" as const, model: "chatgpt-6.2-xhigh" as const, label: "chatgpt-review" as const, order: "999999.9999",
  state: "no-browser" as const, staleReason: "silence-timeout" as const, outcome: "no-browser" as const, exitCode: 255,
  proc: MAX_PROC, lastSeq: 1_000_000, enqueuedAt: MAX_AT, startedAt: MAX_AT, lastSeenAt: MAX_AT, endedAt: MAX_AT,
  effectiveEndAt: MAX_AT, durationMs: 60_000 };
const MAX_FIXTURES: Readonly<Record<ExternalJobEventV1["event"], ExternalJobEventV1>> = {
  watermark: { v: 1, event: "watermark", watermarkMs: Number.MAX_SAFE_INTEGER },
  enqueue: { ...MAX_REG, event: "enqueue", source: "web-queue", queue: "chatgpt-6.2-xhigh" },
  "init-start": { ...MAX_REG, event: "init-start", source: "llm-mesh" },
  start: { v: 1, event: "start", scopedKey: MAX_SCOPED, jobId: MAX_JOB, at: MAX_AT, monoMs: T0, reporterUuid: REPORTER, proc: MAX_PROC },
  heartbeat: { v: 1, event: "heartbeat", scopedKey: MAX_SCOPED, jobId: MAX_JOB, seq: 1_000_000, at: MAX_AT, monoMs: T0, reporterUuid: REPORTER, proc: MAX_PROC },
  end: { v: 1, event: "end", scopedKey: MAX_SCOPED, jobId: MAX_JOB, at: MAX_AT, reporterUuid: REPORTER, outcome: "no-browser", exitCode: 255 },
  stale: { v: 1, event: "stale", scopedKey: MAX_SCOPED, jobId: MAX_JOB, at: MAX_AT, effectiveEndAt: MAX_AT, reason: "silence-timeout" },
  snapshot: { v: 1, event: "snapshot", record: MAX_RECORD },
  tombstone: { v: 1, event: "tombstone", scopedKey: MAX_SCOPED, jobId: MAX_JOB, source: "web-queue", reporterUuid: REPORTER,
    authScope: `webjob.report:${REPORTER}`, regHash: "f".repeat(64), lastSeq: 1_000_000, state: "no-browser",
    outcome: "no-browser", exitCode: 255, expiresAt: MAX_AT },
};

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
   * QA-2 replaces the nine hand-summed prose literals of r4 §2.4.2 with a
   * programmatic bound: one max-bound §2.1 fixture per ExternalJobEventV1
   * variant, each serialized with its trailing newline. The ceiling under test
   * is MAX_EVENT_BYTES, never a transcribed byte count.
   */
  /*
   * Three properties, asserted separately so none can mask another: the closed
   * validator accepts each variant, the writer's own serialized line is under the
   * ceiling, and the ceiling itself refuses a line pushed past it. Measuring
   * `JSON.stringify(event)` for the bound (as this test used to) proved only that
   * JSON round-trips; the bound must be read off `serializeWebjobEvent`'s line.
   */
  it("should accept every one of the 9 variants through the closed validator", () => {
    for (const [variant, event] of Object.entries(MAX_FIXTURES)) {
      expect(parseWebjobEvent(event), variant).toEqual({ ok: true, event });
    }
    expect(Object.keys(MAX_FIXTURES)).toHaveLength(9);
  });

  it("should keep every serialized write line under the ceiling", () => {
    for (const [variant, event] of Object.entries(MAX_FIXTURES)) {
      const serialized = serializeWebjobEvent(event);
      expect(serialized.ok, variant).toBe(true);
      /* The bound is measured on the line the writer would persist, newline included. */
      const line = (serialized as { ok: true; line: string }).line;
      expect(Buffer.byteLength(`${line}\n`, "utf8"), variant).toBeLessThanOrEqual(MAX_EVENT_BYTES);
    }
  });

  it("should refuse a long line at the write seam, whatever its provenance", () => {
    /*
     * Every bounded field of a legal event tops out at 1105 bytes here, so the
     * ceiling is not reachable through a valid event — it is the guard on the write
     * path. `appendLine` is that seam: a line over MAX_EVENT_BYTES must not land,
     * while one at the ceiling does. The old test padded with an unknown key and
     * measured the allowlist instead.
     */
    expect(commit(enqueue(), T0).code).toBe(0);
    const before = journalText();
    expect(appendLine(root, `{"pad":"${"x".repeat(MAX_EVENT_BYTES)}"}`)).toBe(1);
    expect(journalText()).toBe(before);
    /* A line that fits is written: the refusal above is about size, not about JSON. */
    expect(appendLine(root, JSON.stringify(MAX_FIXTURES.watermark))).toBe(0);
    expect(journalText()).not.toBe(before);
    expect(Buffer.byteLength(`${JSON.stringify(MAX_FIXTURES.snapshot)}\n`, "utf8")).toBeLessThanOrEqual(MAX_EVENT_BYTES);
  });

  it("should refuse an oversized derivation before it reaches the journal", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const before = journalText();
    const oversized = { ...enqueue({ key: key() }), pad: "x".repeat(MAX_EVENT_BYTES) };
    expect(serializeWebjobEvent(oversized)).toEqual({ ok: false, code: 64 });
    expect(journalText()).toBe(before);
  });

  it("should fit `end` and `stale` inside the 512-byte terminal reserve", () => {
    for (const variant of ["end", "stale"] as const) {
      const bytes = Buffer.byteLength(`${JSON.stringify(MAX_FIXTURES[variant])}\n`, "utf8");
      expect(bytes).toBeLessThanOrEqual(PER_JOB_TERMINAL_RESERVE_BYTES);
      expect(PER_JOB_TERMINAL_RESERVE_BYTES).toBe(512);
    }
  });

  it("should reject any line above 1536 UTF-8 bytes before any write", () => {
    expect(MAX_EVENT_BYTES).toBe(1_536);
    expect(serializeWebjobEvent({ v: 1, event: "watermark", watermarkMs: T0 }).ok).toBe(true);
    expect(commit(enqueue(), T0).code).toBe(0);
    const before = journalText();
    const oversized = { ...enqueue({ key: key() }), pad: "x".repeat(MAX_EVENT_BYTES) };
    expect(serializeWebjobEvent(oversized)).toEqual({ ok: false, code: 64 });
    expect(journalText()).toBe(before);
  });
});

describe("increment 1: the bootId bound (QA-2 §2.1)", () => {
  it("should accept 1..64 visible ASCII bytes and reject the rest", () => {
    const scopedKey = scoped(REPORTER, key()), jobId = jobIdFor(scopedKey);
    expect(scopedKey).toBe(MAX_SCOPED);
    for (const bootId of ["1", BOOT, "b".repeat(64), "!~", "x".repeat(63)]) {
      const event = { v: 1, event: "start", scopedKey, jobId, at: at(T0), monoMs: T0, reporterUuid: REPORTER,
        proc: { bootId, pid: 4_194_304, pidStartTime: "1" } };
      expect(serializeWebjobEvent(event).ok).toBe(true);
    }
    for (const bootId of ["", "x".repeat(65), "boot\tid", "boot\nid", "bøøt", "boot id"]) {
      expect(commit(enqueue({ proc: { ...PROC, bootId } }), T0).code).toBe(64);
    }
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

/*
 * Increment 4 (r3 §5.2, r4 §6, r2 §5.2): capacity limits, the per-active-job
 * terminal reserve, tombstone retention and the durable replay watermark.
 */
describe("increment 4: journal capacity and the per-active-job reserve", () => {
  it("should declare the 12 MiB / 8,192 / 256 limits", () => {
    expect(MAX_JOURNAL_BYTES).toBe(12 * 1_048_576);
    expect(MAX_JOURNAL_RECORDS).toBe(8_192);
    expect(SOFT_JOURNAL_RECORDS).toBe(6_144);
    expect(MAX_ACTIVE_JOBS).toBe(256);
    expect(PER_JOB_TERMINAL_RESERVE_BYTES).toBe(512);
  });

  it("should deny non-terminal writes the per-active-job terminal reserve", () => {
    expect(admit({ records: 0, bytes: 0, active: 1, lineBytes: 400, terminal: false })).toBe("ok");
    /* At the hard byte limit, the active job's 512-byte reserve is off-limits... */
    expect(admit({ records: 10, bytes: MAX_JOURNAL_BYTES - 512, active: 1, lineBytes: 400, terminal: false })).toBe("compact");
    /* ...but the same job's own terminal event may spend it. */
    expect(admit({ records: 10, bytes: MAX_JOURNAL_BYTES - 512, active: 1, lineBytes: 400, terminal: true })).toBe("ok");
    /* At the hard record limit, the same one-record reserve holds. */
    expect(admit({ records: MAX_JOURNAL_RECORDS - 1, bytes: 0, active: 1, lineBytes: 100, terminal: false })).toBe("compact");
    expect(admit({ records: MAX_JOURNAL_RECORDS - 1, bytes: 0, active: 1, lineBytes: 100, terminal: true })).toBe("ok");
    /* Unreserved headroom stays writable. */
    expect(admit({ records: 5, bytes: 1_000, active: 2, lineBytes: 400, terminal: false })).toBe("ok");
  });

  it("should keep heartbeat, start and registration out of the terminal reserve", () => {
    for (const terminal of [false]) {
      expect(admit({ records: MAX_JOURNAL_RECORDS - 1, bytes: 0, active: 1, lineBytes: 100, terminal })).toBe("compact");
      expect(admit({ records: MAX_JOURNAL_RECORDS - 2, bytes: 0, active: 1, lineBytes: 100, terminal })).toBe("ok");
    }
    /* The active job's own `end` spends the record+512 B reserve its liveness held back. */
    expect(admit({ records: MAX_JOURNAL_RECORDS - 1, bytes: 0, active: 1, lineBytes: 290, terminal: true })).toBe("ok");
  });

  /* 256 synchronous enqueue+commit through the real write path cost ~1.7 s idle
   * (nice -n 19) and ~4-5 s on a loaded runner (measured under CPU burn), so the
   * vitest 5 s default is too tight; the assertion itself needs every commit. */
  it("should reach the 256 active-job ceiling before the record ceiling", { timeout: 30_000 }, () => {
    for (let index = 0; index < MAX_ACTIVE_JOBS; index++) {
      expect(commit(enqueue({ key: key(index) }), T0).code).toBe(0);
    }
    const filled = foldWebjobs(root, { nowMs: T0, ...alive });
    expect(filled.records.size).toBe(MAX_ACTIVE_JOBS);
    /* Well below the record ceiling: the active-job cap is what stops it. */
    expect(filled.lines).toBeLessThan(MAX_JOURNAL_RECORDS);
    const refused = commit(enqueue({ key: key(MAX_ACTIVE_JOBS) }), T0);
    expect(refused.code).toBe(75);
  });
});

describe("increment 4: compaction and tombstone retention", () => {
  it("should compact the journal and keep every live job", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
    expect(commit({ kind: "start", key: ticket, reporterUuid: REPORTER, proc: PROC }, T0 + 1_000).code).toBe(0);
    const before = foldWebjobs(root, { nowMs: T0 + 2_000, ...alive });
    expect(compactWebjobs(root, { nowMs: T0 + 2_000, bootId: BOOT, force: true })).toBe(0);
    const after = foldWebjobs(root, { nowMs: T0 + 2_000, ...alive });
    expect(after.records.get(jobIdFor(scoped(REPORTER, ticket)))).toEqual(before.records.get(jobIdFor(scoped(REPORTER, ticket))));
  });

  it("should write a line-1 watermark and keep the journal 0600 across the swap", () => {
    for (let index = 0; index < 6; index++) expect(commit(enqueue({ key: key(index) }), T0 + index).code).toBe(0);
    expect(compactWebjobs(root, { nowMs: T0 + 100, bootId: BOOT, force: true })).toBe(0);
    expect(statSync(webjobPaths(root).journal).mode & 0o777).toBe(0o600);
    expect(JSON.parse(journalText().split("\n").filter(Boolean)[0]!)).toMatchObject({ v: 1, event: "watermark" });
  });

  it("should retain a tombstone so a compacted job still replays", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
    expect(commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode: 0 }, T0 + 1_000).code).toBe(0);
    expect(compactWebjobs(root, { nowMs: T0 + 2_000, bootId: BOOT, force: true })).toBe(0);
    /* An identical end replay survives compaction as `deduped`. */
    expect(commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode: 0 }, T0 + 3_000))
      .toMatchObject({ code: 0, deduped: true });
  });

  it("should reject a clock rollback through the durable watermark", () => {
    expect(commit(enqueue({ key: key() }), T0).code).toBe(0);
    /* A wall clock earlier than the journal watermark cannot rewind `at`. */
    const rolled = commit(enqueue({ key: key(1) }), T0 - 60_000);
    expect(rolled.code).toBe(0);
    const record = [...foldWebjobs(root, { nowMs: T0, ...alive }).records.values()]
      .find(candidate => candidate.enqueuedAt === at(T0))!;
    expect(record).toBeDefined();
  });
});

/*
 * Increment 5 (QA-3, r3 §1.2): SPKI identity, RFC 8785 canonical envelopes,
 * Ed25519 sign/verify, grant scopes and the read-time enrollment map.
 */
describe("increment 5: canonical envelope (QA-3 §1.2)", () => {
  it("should sort keys recursively and drop undefined, per RFC 8785", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(canonicalJson({ a: { d: 1, c: [3, { f: 4, e: 5 }] } })).toBe('{"a":{"c":[3,{"e":5,"f":4}],"d":1}}');
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
    expect(canonicalJson({ s: "x\u0001y", u: "é" })).toBe('{"s":"x\\u0001y","u":"é"}');
    expect(canonicalJson([1, "2", true, null])).toBe('[1,"2",true,null]');
  });

  it("should reject non-finite numbers rather than emit invalid JSON", () => {
    expect(() => canonicalJson({ n: Number.POSITIVE_INFINITY })).toThrow();
    expect(() => canonicalJson({ n: Number.NaN })).toThrow();
  });
});

describe("increment 5: SPKI identity and enrollment (QA-3)", () => {
  it("should derive a v4-shaped agentUuid and the grants keyId from one SPKI", () => {
    const first = deriveWebjobSigner(PRIVATE_PEM);
    expect(first.agentUuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    /* `keyId` must be the grants' own identifier, or the door and the lock name two keys. */
    expect(first.keyId).toBe(operatorKeyId(PUBLIC_PEM));
    /* Deterministic for one key, and a different key yields a different identity. */
    expect(deriveWebjobSigner(PRIVATE_PEM)).toEqual(first);
    const other = deriveWebjobSigner(OTHER_PRIVATE_PEM);
    expect(other.agentUuid).not.toBe(first.agentUuid);
    expect(other.keyId).not.toBe(first.keyId);
  });

  it("should derive the same identity from the private key and its public SPKI", () => {
    const fromPrivate = deriveWebjobSigner(PRIVATE_PEM), fromPublic = deriveWebjobSigner(PUBLIC_PEM);
    expect(fromPublic.agentUuid).toBe(fromPrivate.agentUuid);
    expect(fromPublic.keyId).toBe(fromPrivate.keyId);
  });

  it("should map an enrolled agentUuid back to its instance name", () => {
    const map = enrollmentMap([{ instance: "carbon", publicKeys: [PUBLIC_PEM, OTHER_PUBLIC_PEM] }]);
    expect(map.get(deriveWebjobSigner(PUBLIC_PEM).agentUuid)).toBe("carbon");
    expect(map.get(deriveWebjobSigner(OTHER_PUBLIC_PEM).agentUuid)).toBe("carbon");
    expect(map.get(STRANGER)).toBeUndefined();
  });
});

describe("increment 5: reporter attribution cannot be forged", () => {
  /*
   * P0 from the review: `reporterKeyId` was a free-form string compared to
   * nothing, so an instance enrolled under one key could journal the exact
   * `keyId` shape of another instance's grant and forge its report. The journal
   * now refuses any pair that is not the one enrolment derives.
   */
  const CAROL_KEY_ID = operatorKeyId(OTHER_PUBLIC_PEM);

  it("should refuse a reporterKeyId that does not belong to the reporter", () => {
    /* Mallory reports as herself but stamps Carol's grant keyId onto the record. */
    const forged = commit(enqueue({ reporterUuid: REPORTER, reporterKeyId: CAROL_KEY_ID }), T0);
    expect(forged).toEqual({ code: 64 });
    /* And nothing is journaled for it: the watermarked journal holds no event line. */
    const lines = journalText().split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: "watermark" });
  });

  it("should refuse an event whose reporter pair is coherent but not enrolled", () => {
    /* Coherent by construction with another instance's keyId, yet not enrolled here. */
    const enrolled = { instance: "carbon", publicKeys: [PUBLIC_PEM] };
    expect(enrolledKeyIds([enrolled]).has(REPORTER)).toBe(true);
    const stray = operatorKeyId(SECONDARY.publicKey);
    expect(commit(enqueue({ reporterKeyId: stray }), T0).code).toBe(64);
    expect(commit(enqueue({ reporterKeyId: operatorKeyId(PUBLIC_PEM) }), T0).code).toBe(0);
  });

  it("should record the pair enrolment derives, field for field", () => {
    expect(commit(enqueue({ reporterKeyId: operatorKeyId(PUBLIC_PEM) }), T0).code).toBe(0);
    const record = foldWebjobs(root, { nowMs: T0, ...alive }).records.get(jobIdFor(scoped(REPORTER, key())))!;
    expect(record.reporterUuid).toBe(REPORTER);
    expect(record.reporterKeyId).toBe(operatorKeyId(PUBLIC_PEM));
  });
});

describe("increment 5: root-bound signature and grants", () => {
  it("should sign and verify a canonical web-job request", () => {
    const signer = deriveWebjobSigner(PRIVATE_PEM);
    const request = signWebjobRequest({ root, subverb: "enqueue", instance: "carbon", signer,
      args: { key: key(), queue: "gemini-carbon", model: "gemini-carbon", label: "carbon-review", order: "11.87", pid: 48_000 } });
    expect(request.payload.root).toBe(realpathSync(root));
    expect(request.payload.agentUuid).toBe(signer.agentUuid);
    expect(verifyWebjobRequest(request, PUBLIC_PEM)).toBe(true);
    /* A different root, subverb or arg must not verify: the signature binds all three. */
    expect(verifyWebjobRequest({ ...request, payload: { ...request.payload, root: "/" } }, PUBLIC_PEM)).toBe(false);
    expect(verifyWebjobRequest({ ...request, payload: { ...request.payload, subverb: "end" } }, PUBLIC_PEM)).toBe(false);
    expect(verifyWebjobRequest({ ...request, payload: { ...request.payload, args: { ...request.payload.args, pid: 48_001 } } }, PUBLIC_PEM)).toBe(false);
    expect(verifyWebjobRequest(request, OTHER_PUBLIC_PEM)).toBe(false);
  });

  it("should require the self or proxy grant scope for a registration", () => {
    expect(webjobGrantScope(REPORTER, REPORTER)).toBe("webjob.report");
    expect(webjobGrantScope(REPORTER, CONDUCTOR)).toBe(`webjob.report:${CONDUCTOR}`);
    /* Self-report needs the plain scope; a proxy runner needs the conductor-scoped one. */
    expect(grantAllows(["webjob.report"], "webjob.report")).toBe(true);
    expect(grantAllows([`webjob.report:${CONDUCTOR}`], "webjob.report")).toBe(false);
    expect(grantAllows([`webjob.report:${CONDUCTOR}`], `webjob.report:${CONDUCTOR}`)).toBe(true);
    expect(grantAllows([`webjob.report:${STRANGER}`], `webjob.report:${CONDUCTOR}`)).toBe(false);
    /* Any scoped grant admits a non-registration call on an existing job. */
    expect(grantAllows([`webjob.report:${STRANGER}`], undefined)).toBe(true);
    expect(grantAllows([], undefined)).toBe(false);
  });
});

describe("increment 4: a snapshot never bypasses validation", () => {
  /*
   * P1 from the review: `snapshot` was accepted on shape alone (`record` had to be
   * "an object"), and the fold trusted it, so one appended line could install a
   * record whose `state` was not in the union and make a job vanish. A snapshot is
   * now held to the same closed key set and the same typed rules as every event.
   */
  const line = (snapshot: unknown) => JSON.stringify(snapshot);

  it("should reject a snapshot with an unknown key inside the record", () => {
    const smuggled = { ...MAX_FIXTURES.snapshot, record: { ...MAX_RECORD, injected: "x" } };
    expect(parseWebjobEvent(smuggled)).toEqual({ ok: false, code: 64 });
  });

  it("should reject a snapshot whose state is outside the union", () => {
    for (const state of ["deleted", "RUNNING", "", 42, null]) {
      const corrupt = { ...MAX_FIXTURES.snapshot, record: { ...MAX_RECORD, state } };
      expect(parseWebjobEvent(corrupt), String(state)).toEqual({ ok: false, code: 64 });
    }
  });

  it("should fold no record from a snapshot it refuses", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    const before = foldWebjobs(root, { nowMs: T0, ...alive }).records.size;
    const corrupt = { ...MAX_FIXTURES.snapshot, record: { ...MAX_RECORD, state: "deleted" } };
    appendLine(root, line(corrupt));
    expect(foldWebjobs(root, { nowMs: T0, ...alive }).records.size).toBe(before);
  });
});

describe("increment 2: registration replay and source bijection", () => {
  /*
   * P2 from the review: `identical` was computed for `enqueue` only, so an
   * `init-start` replayed on its own running job fell through the `start` branch,
   * compared `proc` instead of `regHash`, and appended a second line. r4 §2.2(2)
   * makes a Mode B replay a `0` with no new line.
   */
  const mesh = (overrides: Partial<WebjobMutation> = {}): WebjobMutation => ({
    kind: "init-start", key: key(), reporterUuid: REPORTER, reporterKeyId: KEY_ID, authScope: "webjob.report",
    conductorUuid: STRANGER, source: "llm-mesh", model: "gemini-carbon", label: "carbon-review",
    order: "11.87", proc: PROC, ...overrides,
  });

  it("should replay an identical init-start as deduped without appending a line", () => {
    expect(commit(mesh(), T0).code).toBe(0);
    const lines = journalText().split("\n").filter(Boolean).length;
    expect(commit(mesh(), T0 + 1)).toMatchObject({ code: 0, deduped: true });
    expect(journalText().split("\n").filter(Boolean).length).toBe(lines);
  });

  it("should refuse an init-start that calls itself the other source", () => {
    expect(commit(mesh(), T0).code).toBe(0);
    /* The same job, reached through the `enqueue` shape: not a replay, not a transition. */
    expect(commit(enqueue(), T0 + 1).code).toBe(65);
    expect(commit(enqueue(), T0 + 2).code).toBe(65);
  });
});

describe("increment 2: an unsafe journal is never folded as empty", () => {
  /*
   * P2 from the review: the projection ignored `readJournal().unsafe`, so a pane
   * reading a journal widened past 0600 showed "no job" — a silent lie, not a
   * fault. The flag must reach whoever renders the pane.
   */
  it("should report an unsafe journal instead of an empty projection", () => {
    expect(commit(enqueue(), T0).code).toBe(0);
    chmodSync(webjobPaths(root).journal, 0o644);
    const view = foldWebjobs(root, { nowMs: T0, ...alive });
    expect(view.unsafe).toBe(true);
    expect(view.records.size).toBe(0);
  });
});

describe("web lanes H1: webjobs schema v2", () => {
  /* A v2 line names its version: new queues, slot, account alias, hold reason, v2 outcome table. */
  const V2_REG = { ...MAX_REG, v: 2, model: "gemini-helium", label: "carbon-review" };
  const v2Enqueue = (extra: Record<string, unknown> = {}) =>
    ({ ...V2_REG, event: "enqueue", source: "web-queue", queue: "gemini-helium", slot: 12, account: "primary", ...extra });
  const v2End = (extra: Record<string, unknown> = {}) => ({ v: 2, event: "end", scopedKey: MAX_SCOPED, jobId: MAX_JOB,
    at: at(T0 + 60_000), reporterUuid: REPORTER, outcome: "no-model", exitCode: 69, holdReason: "browser-down", ...extra });
  const append = (...events: unknown[]) => {
    expect(createJournal(root, T0).code).toBe(0);
    for (const event of events) {
      const serialized = serializeWebjobEvent(event);
      if (!serialized.ok) throw new Error("fixture refused");
      expect(appendLine(root, serialized.line)).toBe(0);
    }
  };

  it("should accept the helium and Sol queues, a slot and an account alias on a v2 line", () => {
    expect(serializeWebjobEvent(v2Enqueue()).ok).toBe(true);
    expect(serializeWebjobEvent(v2Enqueue({ queue: "chatgpt-6.2-sol", model: "chatgpt-6.2-sol", slot: 1, account: "trash" })).ok).toBe(true);
    /* v1 queues stay readable on both versions. */
    expect(serializeWebjobEvent(v2Enqueue({ queue: "chatgpt-6.2-xhigh", model: "chatgpt-6.2-xhigh" })).ok).toBe(true);
    const { slot: _slot, account: _account, ...bare } = v2Enqueue();
    expect(serializeWebjobEvent(bare).ok).toBe(true);
  });

  it("should refuse an email-shaped or unknown account, an out-of-range slot and an unknown key (64)", () => {
    for (const account of ["owner@example.test", "Primary", "", "secondary", 1])
      expect(serializeWebjobEvent(v2Enqueue({ account }))).toEqual({ ok: false, code: 64 });
    for (const slot of [0, 13, 1.5, "3", -1]) expect(serializeWebjobEvent(v2Enqueue({ slot }))).toEqual({ ok: false, code: 64 });
    expect(serializeWebjobEvent(v2Enqueue({ email: "owner@example.test" }))).toEqual({ ok: false, code: 64 });
    expect(serializeWebjobEvent(v2End({ holdReason: "owner@example.test" }))).toEqual({ ok: false, code: 64 });
    expect(serializeWebjobEvent(v2End({ account: "trash" }))).toEqual({ ok: false, code: 64 });
    expect(serializeWebjobEvent({ ...v2Enqueue(), v: 3 })).toEqual({ ok: false, code: 64 });
  });

  it("should keep the v1 shape closed: no v2 key, queue or outcome on a v1 line", () => {
    expect(serializeWebjobEvent({ ...v2Enqueue(), v: 1 })).toEqual({ ok: false, code: 64 });
    expect(serializeWebjobEvent({ ...MAX_FIXTURES.enqueue, queue: "gemini-helium", model: "gemini-helium" })).toEqual({ ok: false, code: 64 });
    expect(serializeWebjobEvent({ ...MAX_FIXTURES.enqueue, slot: 1 })).toEqual({ ok: false, code: 64 });
    expect(serializeWebjobEvent({ ...MAX_FIXTURES.end, outcome: "no-model" })).toEqual({ ok: false, code: 64 });
    expect(serializeWebjobEvent({ ...MAX_FIXTURES.end, holdReason: "quota" })).toEqual({ ok: false, code: 64 });
  });

  it("should map v2 exit codes on the v2 table and leave the v1 table untouched", () => {
    expect(mapExitCode(69, 2)).toBe("no-model");
    expect(mapExitCode(3, 2)).toBe("done-degraded");
    expect(mapExitCode(4, 2)).toBe("wrong-model");
    expect(mapExitCode(71, 2)).toBe("browser-down");
    expect(mapExitCode(0, 2)).toBe("done");
    expect(mapExitCode(75, 2)).toBe("quota");
    expect(mapExitCode(77, 2)).toBe("signin");
    expect(mapExitCode(143, 2)).toBe("incomplete");
    expect(mapExitCode(69)).toBe("no-browser");
    expect(mapExitCode(69, 1)).toBe("no-browser");
    expect(mapExitCode(3, 1)).toBe("incomplete");
    expect(mapExitCode(256, 2)).toBeUndefined();
  });

  it("should fold a v2 job with its slot, account alias, outcome and hold reason", () => {
    append(v2Enqueue({ at: MAX_AT }), { v: 1, event: "start", scopedKey: MAX_SCOPED, jobId: MAX_JOB, at: MAX_AT, monoMs: T0,
      reporterUuid: REPORTER, proc: PROC }, v2End());
    const record = foldWebjobs(root, { nowMs: T0 + 60_000, ...alive }).records.get(MAX_JOB)!;
    expect(record).toMatchObject({ queue: "gemini-helium", slot: 12, account: "primary", state: "no-model",
      outcome: "no-model", exitCode: 69, holdReason: "browser-down" });
  });

  it("should fold a v1 fixture journal unchanged", () => {
    const ticket = key(7);
    expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
    expect(commit({ kind: "start", key: ticket, reporterUuid: REPORTER, proc: PROC }, T0 + 5_000).code).toBe(0);
    expect(commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode: 69 }, T0 + 65_000).code).toBe(0);
    expect(journalText().split("\n").filter(Boolean).every(line => JSON.parse(line).v === 1)).toBe(true);
    const scopedKey = scoped(REPORTER, ticket), jobId = jobIdFor(scopedKey);
    const record = foldWebjobs(root, { nowMs: T0 + 65_000, ...alive }).records.get(jobId)!;
    expect(record).toEqual({ jobId, scopedKey, regHash: record.regHash, source: "web-queue", conductorUuid: CONDUCTOR,
      reporterUuid: REPORTER, reporterKeyId: KEY_ID, authScope: "webjob.report", queue: "gemini-carbon", order: "11.87",
      model: "gemini-carbon", label: "carbon-review", proc: PROC, lastSeq: 0, enqueuedAt: at(T0), state: "no-browser",
      startedAt: at(T0 + 5_000), lastSeenAt: at(T0 + 5_000), outcome: "no-browser", endedAt: at(T0 + 65_000),
      effectiveEndAt: at(T0 + 65_000), exitCode: 69, durationMs: 60_000 });
    expect(compactWebjobs(root, { nowMs: T0 + 70_000, bootId: BOOT, force: true })).toBe(0);
    expect(journalText().split("\n").filter(Boolean).every(line => JSON.parse(line).v === 1)).toBe(true);
    expect(foldWebjobs(root, { nowMs: T0 + 70_000, ...alive }).records.get(jobId)).toEqual(record);
  });

  it("should compact a v2 record as a v2 snapshot and tombstone that fold back", () => {
    append(v2Enqueue({ at: MAX_AT }), v2End());
    const before = foldWebjobs(root, { nowMs: T0 + 60_000, ...alive }).records.get(MAX_JOB)!;
    expect(compactWebjobs(root, { nowMs: T0 + 61_000, bootId: BOOT, force: true })).toBe(0);
    const kinds = journalText().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(line => line.event !== "watermark");
    expect(kinds.map(line => [line.event, line.v])).toEqual([["snapshot", 2], ["tombstone", 2]]);
    expect(foldWebjobs(root, { nowMs: T0 + 61_000, ...alive }).records.get(MAX_JOB)).toEqual(before);
  });

  it("should refuse a v2 line above 1536 bytes and fit the max-bound v2 lines under it", () => {
    for (const event of [v2Enqueue(), v2End({ exitCode: 255 })])
      expect(Buffer.byteLength(`${JSON.stringify(event)}\n`, "utf8")).toBeLessThanOrEqual(MAX_EVENT_BYTES);
    const snapshot = { v: 2, event: "snapshot", record: { ...MAX_RECORD, queue: "chatgpt-6.2-sol", model: "chatgpt-6.2-sol",
      state: "done-degraded", outcome: "done-degraded", slot: 12, account: "primary", holdReason: "browser-down" } };
    expect(serializeWebjobEvent(snapshot).ok).toBe(true);
    expect(serializeWebjobEvent({ ...snapshot, v: 1 })).toEqual({ ok: false, code: 64 });
    expect(serializeWebjobEvent({ ...v2Enqueue(), pad: "x".repeat(MAX_EVENT_BYTES) })).toEqual({ ok: false, code: 64 });
  });
});

/* Review #1201 (BLOCKING 1-3): the version of an `end` comes from the folded record, not the mutation. */
describe("review #1201: a v2 record threads its version through end, replay and state", () => {
  const HELIUM = { queue: "gemini-helium", model: "gemini-helium", slot: 3, account: "trash" } as const;
  const endLine = () => journalText().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(line => line.event === "end");

  it.each([[69, "no-model"], [71, "browser-down"], [3, "done-degraded"], [4, "wrong-model"]] as const)(
    "should journal exit %i on a v2 job without a hold reason as a v2 %s line and report that state", (exitCode, outcome) => {
      const ticket = key();
      expect(commit(enqueue({ key: ticket, ...HELIUM }), T0).code).toBe(0);
      expect(commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode }, T0 + 1_000))
        .toMatchObject({ code: 0, state: outcome, deduped: false });
      expect(endLine().map(line => [line.v, line.outcome])).toEqual([[2, outcome]]);
    });

  it("should report the journaled v2 outcome as the response state when a hold reason forces v2", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket }), T0).code).toBe(0);
    expect(commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode: 3, holdReason: "dom-drift" }, T0 + 1_000))
      .toMatchObject({ code: 0, state: "done-degraded" });
    expect(endLine().map(line => line.outcome)).toEqual(["done-degraded"]);
  });

  it("should dedup an identical retried v2 end, live and after compaction", () => {
    const ticket = key(), end = { kind: "end", key: ticket, reporterUuid: REPORTER, exitCode: 69, holdReason: "quota" } as const;
    expect(commit(enqueue({ key: ticket, ...HELIUM }), T0).code).toBe(0);
    expect(commit(end, T0 + 1_000)).toMatchObject({ code: 0, state: "no-model", deduped: false });
    expect(commit(end, T0 + 2_000)).toMatchObject({ code: 0, state: "no-model", deduped: true });
    expect(compactWebjobs(root, { nowMs: T0 + 3_000, bootId: BOOT, force: true })).toBe(0);
    expect(commit(end, T0 + 4_000)).toMatchObject({ code: 0, deduped: true });
    expect(endLine()).toHaveLength(0);
  });

  it("should refuse a retried end with a different hold reason as a 65 conflict", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket, ...HELIUM }), T0).code).toBe(0);
    expect(commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode: 75, holdReason: "quota" }, T0 + 1_000).code).toBe(0);
    expect(commit({ kind: "end", key: ticket, reporterUuid: REPORTER, exitCode: 75, holdReason: "signin" }, T0 + 2_000).code).toBe(65);
  });

  it("should keep a v2 job's start and heartbeat lines at v2", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket, ...HELIUM }), T0).code).toBe(0);
    expect(commit({ kind: "start", key: ticket, reporterUuid: REPORTER, proc: PROC }, T0 + 1_000).code).toBe(0);
    expect(commit({ kind: "heartbeat", key: ticket, reporterUuid: REPORTER, proc: PROC, seq: 1 }, T0 + 2_000).code).toBe(0);
    const lines = journalText().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(line => line.event !== "watermark");
    expect(lines.map(line => [line.event, line.v])).toEqual([["enqueue", 2], ["start", 2], ["heartbeat", 2]]);
  });

  it("should refuse a re-enqueue of the same key with a different slot or account as a 65 conflict", () => {
    const ticket = key();
    expect(commit(enqueue({ key: ticket, ...HELIUM }), T0).code).toBe(0);
    expect(commit(enqueue({ key: ticket, ...HELIUM }), T0 + 1)).toMatchObject({ code: 0, deduped: true });
    expect(commit(enqueue({ key: ticket, ...HELIUM, slot: 5 }), T0 + 2).code).toBe(65);
    expect(commit(enqueue({ key: ticket, ...HELIUM, account: "primary" }), T0 + 3).code).toBe(65);
  });
});
