/**
 * A conductor's identity must never be lost to a lock nobody holds any more.
 *
 * Every case here writes a generation whose recorded holder process is GONE
 * (an exited pid, a pid that never existed, a pid recycled by another process)
 * and asserts the NEXT acquisition reclaims it atomically, inside a budget far
 * below the 20 s deadline that used to expire. A LIVE holder, by contrast, is
 * never reclaimed: the waiter reports the typed `identity_lock_busy` with the
 * holder's pid and age instead of a bare timeout.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { readIdentityLock, withIdentityFence, withIdentityFenceSync } from "../dist/index.js";

const QUALIFIED_FS_TYPES = new Set(["ef53", "58465342", "9123683e", "f2f52010"]);
const MACHINE_ID = readFileSync("/etc/machine-id", "utf8").trim();
const BOOT_ID = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const PID_NS = readlinkSync("/proc/self/ns/pid");
const TIME_NS = readlinkSync("/proc/self/ns/time");

function freshDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `h2a-dead-holder-${label}-`));
  const fsType = (statfsSync(dir).type >>> 0).toString(16);
  assert.ok(
    QUALIFIED_FS_TYPES.has(fsType),
    `test root must sit on a recovery-qualified filesystem (statfs f_type=${fsType})`
  );
  return dir;
}

function selfProcStart() {
  const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
  return `proc:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`;
}

/** A pid that has certainly exited: a child we waited for. */
function deadPid() {
  const run = spawnSync(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  assert.equal(run.status, 0);
  return run.pid;
}

function v2Record(over) {
  const token = "cafe0123cafe0123cafe0123cafe0123";
  return {
    recordVersion: 2,
    protocol: "identity-binding-fence-v1",
    platform: "linux",
    publication: "link",
    hostKind: "machine-id",
    host: MACHINE_ID,
    boot: BOOT_ID,
    ns: PID_NS,
    timeNs: TIME_NS,
    pid: 4242,
    start: "proc:1",
    token,
    fenceEpoch: token,
    at: Date.now(),
    ...over
  };
}

function writeLock(dir, record) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".lock"), JSON.stringify(record));
}

function noSuccDebris(dir) {
  assert.ok(
    !readdirSync(dir).some((name) => name.includes(".succ.")),
    "no succession debris may remain"
  );
}

/** The quarantine archive a reclaim leaves behind, named after the generation. */
function quarantinedArchives(dir, generation) {
  return readdirSync(dir).filter((name) => name === `.lock.dead.${generation}`);
}

// ---------------------------------------------------------------------------
// Dead holders: the three death proofs the field incident went through.
// ---------------------------------------------------------------------------

test("a holder pid that has exited is reclaimed and its record quarantined, never deleted", () => {
  const dir = freshDir("dead-pid");
  const lockPath = join(dir, ".lock");
  const generation = "a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4";
  try {
    writeLock(dir, v2Record({ pid: deadPid(), token: generation, fenceEpoch: generation }));
    const observed = readFileSync(lockPath).toString();
    let recovered;
    let held;
    const started = performance.now();
    const value = withIdentityFenceSync(lockPath, (lease) => {
      recovered = lease.recovered;
      held = JSON.parse(readFileSync(lockPath, "utf8"));
      return "bound";
    }, { timeoutMs: 4000 });
    const elapsed = performance.now() - started;
    assert.equal(value, "bound", "the acquisition must succeed, not time out");
    assert.equal(recovered, true, "the dead generation must be reported as recovered");
    assert.equal(typeof held.pid, "number");
    assert.notEqual(held.token, generation, "the new fence is a fresh generation");
    assert.ok(elapsed < 3000, `a dead holder must not cost the budget (took ${Math.round(elapsed)} ms)`);
    assert.equal(readQuarantined(dir, generation).toString(), observed,
      "the stale record is preserved verbatim, not destroyed");
    noSuccDebris(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Read the quarantined archive of `generation`, however it was named. */
function readQuarantined(dir, generation) {
  const exact = quarantinedArchives(dir, generation);
  assert.equal(exact.length, 1, `exactly one archived generation for ${generation}`);
  return readFileSync(join(dir, exact[0]));
}

test("a holder from a previous boot is reclaimed without a pid probe", () => {
  const dir = freshDir("prev-boot");
  const lockPath = join(dir, ".lock");
  try {
    writeLock(dir, v2Record({
      boot: "00000000-0000-4000-8000-000000000000",
      // The pid may well be ALIVE now: a previous boot's pid space means nothing.
      pid: process.pid,
      start: selfProcStart()
    }));
    const value = withIdentityFenceSync(lockPath, (lease) => lease.recovered, { timeoutMs: 4000 });
    assert.equal(value, true);
    assert.equal(readIdentityLock(lockPath), "absent", "the fence is released after the section");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a recycled pid (same pid, a different start time) is reclaimed", () => {
  const dir = freshDir("recycled");
  const lockPath = join(dir, ".lock");
  try {
    // Our own pid, but a start time no live process can have held: the recorded
    // holder is provably a DIFFERENT process that once owned this number.
    writeLock(dir, v2Record({ pid: process.pid, start: "proc:1" }));
    const value = withIdentityFenceSync(lockPath, (lease) => lease.recovered, { timeoutMs: 4000 });
    assert.equal(value, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A LIVE holder whose record was written from ANOTHER time namespace is never
 * reclaimed, however much its start looks "different".
 *
 * `time_namespaces(7)`: `/proc/<pid>/stat` field 22 is expressed in the READER's
 * time namespace, so two processes living in different time namespaces read two
 * different `proc:` values for the SAME live process. A recorded-vs-observed
 * start difference therefore proves nothing unless BOTH values share one time
 * base, which is exactly the condition `classifyIdentityLiveness` enforces. Any
 * waiter-side shortcut that skips it declares a live holder dead and steals a
 * fence someone is holding.
 */
test("a LIVE holder recorded in another time namespace is never reclaimed", async () => {
  const dir = freshDir("live-other-timens");
  const lockPath = join(dir, ".lock");
  try {
    writeLock(dir, v2Record({
      pid: process.pid,
      start: "proc:1",
      // Well formed, but not this reader's: the two `proc:` values live in
      // different time bases and no start comparison is admissible.
      timeNs: "time:[4026531999]",
      at: Date.now() - 500
    }));
    const observed = readFileSync(lockPath).toString();
    await assert.rejects(
      () => withIdentityFence(lockPath, () => "never", { timeoutMs: 300, pollMs: 20 }),
      (error) => {
        assert.equal(error.code, "identity_lock_busy",
          "a live holder in another time namespace is a QUEUE, never a reclaim");
        assert.equal(error.holderPid, process.pid);
        return true;
      }
    );
    assert.equal(readFileSync(lockPath).toString(), observed,
      "the live holder's record is never touched");
    noSuccDebris(dir);
    assert.deepEqual(quarantinedArchives(dir, "cafe0123cafe0123cafe0123cafe0123"), [],
      "no dead-holder archive is written for a live holder");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * The same shape when the READER cannot read its own time namespace: the start
 * values are not comparable either, so the classifier answers undecidable and
 * the holder must still be treated as possibly-alive — never reclaimed on a
 * start difference whose time base is unconfirmed.
 */
test("a holder whose start cannot be compared in this reader's time base is never reclaimed", async () => {
  const dir = freshDir("undecidable-timens");
  const lockPath = join(dir, ".lock");
  try {
    // A pid that is ALIVE (our own) and a start that differs: only a shared time
    // base would make that a recycled pid, and here there is none.
    writeLock(dir, v2Record({ pid: process.pid, start: "proc:1", timeNs: "time:[4026531999]" }));
    const observed = readFileSync(lockPath).toString();
    await assert.rejects(
      () => withIdentityFence(lockPath, () => "never", { timeoutMs: 300, pollMs: 20 }),
      (error) => error.code === "identity_lock_busy"
    );
    assert.equal(readFileSync(lockPath).toString(), observed);
    noSuccDebris(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// A LIVE holder is never reclaimed: queueing gets its own typed failure.
// ---------------------------------------------------------------------------

test("a live holder is never reclaimed: the waiter fails typed identity_lock_busy with pid and age", async () => {
  const dir = freshDir("busy");
  const lockPath = join(dir, ".lock");
  const holderPid = process.pid;
  try {
    writeLock(dir, v2Record({
      pid: holderPid,
      start: selfProcStart(),
      at: Date.now() - 1234
    }));
    const observed = readFileSync(lockPath).toString();
    await assert.rejects(
      () => withIdentityFence(lockPath, () => "never", { timeoutMs: 400, pollMs: 20 }),
      (error) => {
        assert.equal(error.code, "identity_lock_busy", "queueing has its own stable code");
        assert.equal(error.name, "IdentityLockBusyError");
        assert.equal(error.holderPid, holderPid, "the busy error names the holder");
        assert.equal(typeof error.holderAgeMs, "number");
        assert.ok(error.holderAgeMs >= 1000, `the age comes from the record (${error.holderAgeMs})`);
        assert.equal(error.diagnostic.reasonCode, "holder-live");
        assert.match(error.message, /identity_lock_busy/);
        assert.match(error.message, new RegExp(`pid=${holderPid}`));
        return true;
      }
    );
    assert.equal(readFileSync(lockPath).toString(), observed,
      "a mere timeout never touches a live holder's record");
    noSuccDebris(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// N waiters, one slow holder: the queue drains, nothing is stolen.
// ---------------------------------------------------------------------------

test("N waiters behind one slow dead holder all pass, in strictly serialized sections", async () => {
  const dir = freshDir("queue");
  const lockPath = join(dir, ".lock");
  const WAITERS = 6;
  try {
    writeLock(dir, v2Record({ pid: deadPid() }));
    const order = [];
    let active = 0;
    let peak = 0;
    const run = (id) => withIdentityFence(lockPath, async (lease) => {
      active += 1;
      peak = Math.max(peak, active);
      order.push(`enter-${id}`);
      await new Promise((resolve) => setTimeout(resolve, 60));
      active -= 1;
      order.push(`exit-${id}`);
      return lease.recovered;
    }, { timeoutMs: 8000, pollMs: 15 });
    const results = await Promise.all(Array.from({ length: WAITERS }, (_, index) => run(index)));
    assert.equal(peak, 1, "no two waiters may hold the fence at once");
    assert.equal(order.length, WAITERS * 2, "every waiter entered and exited");
    for (let index = 0; index < WAITERS; index += 1) {
      assert.equal(order[index * 2].replace("enter-", ""), order[index * 2 + 1].replace("exit-", ""),
        "each section is entered and exited by the same waiter before the next begins");
    }
    assert.equal(results.filter(Boolean).length, 1,
      "exactly one waiter performs the recovery of the dead generation");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Real process: the holder is a CHILD that is killed mid-section.
// ---------------------------------------------------------------------------

test("a SIGKILLed child holder is reclaimed by the next acquisition, fast", async () => {
  const dir = freshDir("child-crash");
  const lockPath = join(dir, ".lock");
  let child;
  try {
    const distUrl = new URL("../dist/index.js", import.meta.url).href;
    const script = `
      import { withIdentityFenceSync } from ${JSON.stringify(distUrl)};
      withIdentityFenceSync(${JSON.stringify(lockPath)}, () => {
        const end = Date.now() + 30000;
        while (Date.now() < end) {}
      }, { timeoutMs: 5000 });
    `;
    child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
    const deadline = Date.now() + 15000;
    for (;;) {
      const read = readIdentityLock(lockPath);
      if (typeof read === "object" && read.kind === "v2") break;
      assert.ok(Date.now() < deadline, "the child never published its fence record");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    child.kill("SIGKILL");
    const started = performance.now();
    const value = withIdentityFenceSync(lockPath, (lease) => lease.recovered, { timeoutMs: 5000 });
    const elapsed = performance.now() - started;
    assert.equal(value, true, "the killed holder must be recovered, not waited out");
    assert.ok(elapsed < 4500, `recovery must not cost the whole budget (took ${Math.round(elapsed)} ms)`);
    assert.equal(readIdentityLock(lockPath), "absent");
    noSuccDebris(dir);
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
