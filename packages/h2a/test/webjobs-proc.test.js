// Increment 7 red-first suite: the Linux /proc identity reader and the
// background expiry sweep (QA-4 inc 7, r2 §5.1, r3 §3.3).
//
// Two properties, both normative:
//   - `readProcessIdentity` yields the immutable `(bootId, pid, pidStartTime)`
//     tuple, and reports a ZOMBIE (`state` "Z") as dead even while /proc still
//     lists it: a reaped-but-unwaited child must not keep a job alive.
//   - `sweepExpiredWebjobs` persists the absorbing `stale` line through the
//     LOCKED journal path and mutates no disk when nothing has expired, so the
//     pane's read side and the writer never disagree.
//
// Fixtures are fictitious and live under the package scratch dir, never /tmp.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { commitWebjob, webjobPaths } from "../../h2a-runtime/dist/subcontractors/webjobs.js";
import { readProcessIdentity, sweepExpiredWebjobs } from "../../h2a-runtime/dist/subcontractors/webjobs-proc.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRATCH = join(HERE, "..", "src", ".test-scratch", "webjobs-proc");

const BOOT = "11111111-2222-4333-8444-555555555555";
const OTHER_BOOT = "99999999-8888-4777-8666-555555555555";
const T0 = Date.parse("2027-03-01T00:00:00.000Z");
const QUEUE_MS = 2 * 3_600_000;
const LIFETIME_MS = 4 * 3_600_000;

let root;
const scratch = () => {
  mkdirSync(SCRATCH, { recursive: true });
  return mkdtempSync(join(SCRATCH, "p-"));
};

/**
 * A fake `/proc`: `stat` bodies written by pid. `/proc/<pid>/stat` field 22 is
 * the start time, and the fields are 1-indexed from the pid, so the 20th entry
 * after the `)` is the 22nd field overall.
 */
function fakeProc(entries) {
  const dir = mkdtempSync(join(SCRATCH, "proctree-"));
  mkdirSync(join(dir, "proc"), { recursive: true });
  writeFileSync(join(dir, "proc", "boot_id"), `${BOOT}\n`);
  for (const [pid, spec] of Object.entries(entries)) {
    mkdirSync(join(dir, "proc", pid), { recursive: true });
    // pid (comm) state ppid ... : the comm may contain spaces and parentheses.
    writeFileSync(join(dir, "proc", pid, "stat"),
      `${pid} (some (odd) name) ${spec.state} 1 ${"0 ".repeat(16)}${spec.startTime} 0 0\n`);
  }
  return dir;
}

test("proc-identity-reader", async t => {
  await t.test("reads the bootId, pid and field-22 start time", () => {
    const dir = fakeProc({ 4242: { state: "S", startTime: "918273" } });
    try {
      assert.deepEqual(readProcessIdentity(4242, { procRoot: join(dir, "proc") }),
        { bootId: BOOT, pid: 4242, pidStartTime: "918273" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test("reports a zombie as not alive", () => {
    const dir = fakeProc({ 7: { state: "Z", startTime: "55" } });
    try {
      const identity = readProcessIdentity(7, { procRoot: join(dir, "proc") });
      assert.equal(identity?.pid, 7, "a zombie still yields its identity for the stale record");
      assert.equal(identity.alive, false, "a zombie must not read as alive");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test("reports a running process as alive", () => {
    const dir = fakeProc({ 7: { state: "R", startTime: "55" } });
    try {
      assert.equal(readProcessIdentity(7, { procRoot: join(dir, "proc") }).alive, true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test("returns undefined for a pid /proc no longer lists", () => {
    const dir = fakeProc({});
    try {
      assert.equal(readProcessIdentity(999_999, { procRoot: join(dir, "proc") }), undefined);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test("reads this very process through the real /proc", () => {
    const identity = readProcessIdentity(process.pid);
    assert.equal(identity.pid, process.pid);
    assert.equal(identity.alive, true);
    assert.match(identity.bootId, /^[!-~]{1,64}$/u);
    assert.match(identity.pidStartTime, /^[0-9]{1,20}$/u);
  });
});

/** Register one queued job whose only anchor is the fixture clock. */
function register(jobKey, nowMs, overrides = {}) {
  const result = commitWebjob(root, {
    kind: "enqueue", key: jobKey, reporterUuid: "aaaaaaaa-1111-4111-8111-111111111111",
    reporterKeyId: "k".repeat(64), authScope: "webjob.report",
    conductorUuid: "aaaaaaaa-1111-4111-8111-111111111111", source: "web-queue", queue: "gemini-carbon",
    model: "gemini-carbon", label: "carbon-review", order: "11.87",
    proc: { bootId: BOOT, pid: 4242, pidStartTime: "91000" }, ...overrides
  }, { nowMs, clockMs: nowMs, bootId: BOOT });
  assert.equal(result.code, 0, `registration refused (${result.code})`);
  return result;
}

const journalLines = () => readFileSync(webjobPaths(root).journal, "utf8").split("\n").filter(Boolean);

test("expiry-sweep", async t => {
  await t.test("persists an absorbing stale and returns the swept count", () => {
    root = scratch();
    try {
      register(`${T0}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`, T0);
      const before = journalLines().length;
      /* A queued job expires at 2 h; sweep at 2 h + 1 s. */
      const swept = sweepExpiredWebjobs(root, { nowMs: T0 + QUEUE_MS + 1_000, bootId: BOOT });
      assert.equal(swept.code, 0);
      assert.equal(swept.stale, 1, "the expired job must be persisted stale");
      const lines = journalLines();
      assert.equal(lines.length, before + 1, "exactly one stale line is appended");
      assert.match(lines.at(-1), /"event":"stale"/u);
      assert.match(lines.at(-1), /"reason":"silence-timeout"/u);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  await t.test("writes nothing when no job has expired", () => {
    root = scratch();
    try {
      register(`${T0}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`, T0);
      const before = readFileSync(webjobPaths(root).journal, "utf8");
      const swept = sweepExpiredWebjobs(root, { nowMs: T0 + 1_000, bootId: BOOT });
      assert.equal(swept.stale, 0);
      assert.equal(readFileSync(webjobPaths(root).journal, "utf8"), before, "a clean sweep must not touch disk");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  await t.test("marks a job from a previous boot stale with reason reboot", () => {
    root = scratch();
    try {
      register(`${T0}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`, T0);
      const swept = sweepExpiredWebjobs(root, { nowMs: T0 + 1_000, bootId: OTHER_BOOT });
      assert.equal(swept.stale, 1);
      assert.match(journalLines().at(-1), /"reason":"reboot"/u);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  await t.test("honours the 4 h max lifetime for a job that keeps heartbeating", () => {
    root = scratch();
    try {
      const jobKey = `${T0}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`;
      register(jobKey, T0);
      /* Alive throughout, so only the lifetime cap can expire it. */
      const swept = sweepExpiredWebjobs(root, { nowMs: T0 + LIFETIME_MS + 1_000, bootId: BOOT,
        isAlive: () => true });
      assert.equal(swept.stale, 1);
      assert.match(journalLines().at(-1), /"reason":"max-lifetime"/u);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  await t.test("persists pid-dead when the probe reports the process gone", () => {
    root = scratch();
    try {
      register(`${T0}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`, T0);
      const swept = sweepExpiredWebjobs(root, { nowMs: T0 + 1_000, bootId: BOOT, isAlive: () => false });
      assert.equal(swept.stale, 1);
      assert.match(journalLines().at(-1), /"reason":"pid-dead"/u);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  await t.test("is idempotent: a second sweep on a stale job writes nothing more", () => {
    root = scratch();
    try {
      register(`${T0}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`, T0);
      const at = T0 + QUEUE_MS + 1_000;
      assert.equal(sweepExpiredWebjobs(root, { nowMs: at, bootId: BOOT }).stale, 1);
      const after = readFileSync(webjobPaths(root).journal, "utf8");
      assert.equal(sweepExpiredWebjobs(root, { nowMs: at + 5_000, bootId: BOOT }).stale, 0);
      assert.equal(readFileSync(webjobPaths(root).journal, "utf8"), after, "a second sweep must be a no-op");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  await t.test("reports 75 when the journal lock is contended, and writes nothing", () => {
    root = scratch();
    try {
      register(`${T0}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`, T0);
      const before = readFileSync(webjobPaths(root).journal, "utf8");
      const swept = sweepExpiredWebjobs(root, { nowMs: T0 + QUEUE_MS + 1_000, bootId: BOOT,
        withLock: () => undefined });
      assert.equal(swept.code, 75, "a lock the sweep cannot take is a 75, never a silent success");
      assert.equal(readFileSync(webjobPaths(root).journal, "utf8"), before);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
