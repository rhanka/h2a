/**
 * Fixture-level regressions for the CI shard-3 flakes (ci-shard3 report §3/§4):
 *  - mcp-central.test.js allocated "distinct" endpoints by binding port 0 and
 *    closing it; two sequential calls could return the same port (job
 *    155690327118: both 127.0.0.1:33995 -> "Missing expected rejection").
 *  - pty-native-wake-ownership.test.js asserted the sole presence owner once,
 *    right after the open markers, while the losing row retires asynchronously
 *    (job 155703165167: two rows), and removed its directory once while
 *    late children still wrote into it (ENOTEMPTY).
 * Every case below is deterministic: the race is injected, never awaited.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  bindEphemeralPort, createDistinctPortAllocator, removeFixtureTree, untilSoleOwner,
} from "./helpers/fixture-settle.js";

const scripted = (values) => {
  let index = 0;
  return async () => values[Math.min(index++, values.length - 1)];
};

test("port allocator never hands out a port it already issued, even when the OS repeats it", async () => {
  const allocate = createDistinctPortAllocator(scripted([33995, 33995, 33995, 40001]));
  const first = await allocate();
  const second = await allocate();
  assert.equal(first, 33995);
  assert.notEqual(second, first, "a repeated ephemeral port must not yield the same endpoint twice");
  assert.equal(second, 40001);
});

test("port allocator fails closed when the OS keeps repeating an issued port", async () => {
  const allocate = createDistinctPortAllocator(scripted([33995]), { attempts: 5 });
  assert.equal(await allocate(), 33995);
  await assert.rejects(allocate(), /no distinct ephemeral port after 5 binds/);
});

test("port allocator keeps concurrent real allocations pairwise distinct", async () => {
  const allocate = createDistinctPortAllocator(bindEphemeralPort);
  const ports = await Promise.all(Array.from({ length: 24 }, () => allocate()));
  assert.equal(new Set(ports).size, ports.length);
});

const rowsOf = (...ids) => ids.map((sessionId) => ({ sessionId }));

test("sole owner barrier waits for a delayed retirement of the losing row", async () => {
  const read = scripted([rowsOf("sess:winner", "sess:loser"), rowsOf("sess:winner", "sess:loser"), rowsOf("sess:winner")]);
  const row = await untilSoleOwner(read, "sess:winner", { timeout: 2_000, interval: 1 });
  assert.equal(row.sessionId, "sess:winner");
});

test("sole owner barrier still fails on a permanently incorrect owner set", async () => {
  for (const rows of [rowsOf("sess:winner", "sess:loser"), rowsOf("sess:loser"), rowsOf()]) {
    await assert.rejects(untilSoleOwner(async () => rows, "sess:winner", { timeout: 50, interval: 5 }),
      (error) => error instanceof assert.AssertionError && /sole owner/.test(error.message));
  }
});

const errno = (code) => Object.assign(new Error(code + ": directory not empty"), { code });

test("fixture tree removal retries while late children are still writing", async () => {
  const calls = [];
  const rm = (dir, options) => {
    calls.push(options);
    if (calls.length < 3) throw errno("ENOTEMPTY");
  };
  await removeFixtureTree("/fixture/wo", { rm, retries: 5, retryDelay: 1 });
  assert.equal(calls.length, 3);
  assert.ok(calls.every((options) => options.recursive && options.force));
});

test("fixture tree removal surfaces a persistent or foreign failure", async () => {
  let calls = 0;
  await assert.rejects(removeFixtureTree("/fixture/wo", { rm: () => { calls++; throw errno("ENOTEMPTY"); }, retries: 3, retryDelay: 1 }),
    /ENOTEMPTY/);
  assert.equal(calls, 4, "one attempt plus three retries");
  calls = 0;
  await assert.rejects(removeFixtureTree("/fixture/wo", { rm: () => { calls++; throw errno("EACCES"); }, retries: 3, retryDelay: 1 }),
    /EACCES/);
  assert.equal(calls, 1, "a non-transient error is never retried");
});

test("fixture tree removal deletes a real nested tree", async () => {
  mkdirSync(join(import.meta.dirname, "../../../tmp"), { recursive: true });
  const dir = mkdtempSync(join(import.meta.dirname, "../../../tmp/fixture-settle-"));
  mkdirSync(join(dir, "store", "presence"), { recursive: true });
  writeFileSync(join(dir, "store", "presence", "row.json"), "{}");
  await removeFixtureTree(dir);
  assert.equal(existsSync(dir), false);
});
