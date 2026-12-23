import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { mutationLockAsync, readLockQueueSnapshot } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/mutation";

const IDLE_QUEUE = { depth: 0, holderSeq: 0, holderLabel: null };

function tempDirectory(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

// #826 A1 review fix: the counters must not outlive the queue they describe.
// `localQueues` forgets an idle queue, so the instrumentation may only keep an
// entry for good when a reader asked about that queue; anything else would
// retain one entry per path ever locked, which the lock itself never does.
test("A1 fix: an unobserved queue drops its counters once it goes idle", async () => {
  const directories = [];
  try {
    for (let index = 0; index < 4; index += 1) directories.push(tempDirectory(`a1-queue-idle-${index}-`));
    for (const dir of directories) await mutationLockAsync(dir, () => {}, { label: "unobserved-turn" });
    // Each run above granted one turn, so a retained entry would read holderSeq 1.
    for (const dir of directories) {
      assert.deepEqual(readLockQueueSnapshot(dir), { ...IDLE_QUEUE },
        `an idle queue nobody watched kept state: ${dir}`);
    }
  } finally {
    for (const dir of directories) rmSync(dir, { recursive: true, force: true });
  }
});

// The counterpart: the queue a reader did ask about is pinned, so holderSeq
// stays monotonic across idle periods instead of restarting at zero.
test("A1 fix: a watched queue keeps its holderSeq across idle periods", async () => {
  const dir = tempDirectory("a1-queue-watched-");
  try {
    assert.deepEqual(readLockQueueSnapshot(dir), { ...IDLE_QUEUE }, "the first read watches an idle queue");
    let held;
    await mutationLockAsync(dir, () => { held = readLockQueueSnapshot(dir); }, { label: "watched-turn" });
    assert.deepEqual(held, { depth: 1, holderSeq: 1, holderLabel: "watched-turn" });
    assert.deepEqual(readLockQueueSnapshot(dir), { depth: 0, holderSeq: 1, holderLabel: null },
      "the watched queue remembers its turnaround count while idle");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The counters must be keyed exactly like the FIFO (`join`), never resolved:
// a relative directory and its absolute form designate two different queue
// keys, so they must not share one set of totals.
test("A1 fix: counters follow the FIFO key, so a relative path never shares them with its absolute form", async () => {
  const parent = tempDirectory("a1-queue-keys-");
  const absolute = join(parent, "store");
  mkdirSync(absolute);
  chmodSync(absolute, 0o700);
  const previousCwd = process.cwd();
  let relativeRead, absoluteRead;
  try {
    process.chdir(parent);
    await mutationLockAsync("store", () => {
      relativeRead = readLockQueueSnapshot("store");
      absoluteRead = readLockQueueSnapshot(absolute);
    }, { label: "keys-turn" });
  } finally {
    process.chdir(previousCwd);
    rmSync(parent, { recursive: true, force: true });
  }
  assert.deepEqual(relativeRead, { depth: 1, holderSeq: 1, holderLabel: "keys-turn" },
    "the relative form describes the FIFO it actually queued on");
  assert.deepEqual(absoluteRead, { ...IDLE_QUEUE },
    "the absolute form is a different FIFO key and must stay idle");
});
