// Fixture-only checks for the pty-native-wake-ownership barrier diagnostics:
// best effort, original error identity, bounded time and output.
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  LIMITS, UNAVAILABLE, applyRecordingErrors, boundedContext, collectContext, contextFromWorker,
  describe, recordTickErrorLater, writePidLater,
} from "./helpers/wake-diagnostics.mjs";

const now = fn => fn();
const enospc = () => Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
const fullDisk = { ...fs, writeFileSync() { throw enospc(); }, appendFileSync() { throw enospc(); } };
const fixture = name => {
  const dir = fs.mkdtempSync(join(import.meta.dirname, "../../../tmp/wake-diag-" + name + "-"));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("pid write survives ENOSPC and a failing scheduler without throwing at startup", () => {
  let ran = false;
  assert.doesNotThrow(() => writePidLater("x.pid", 42, { fs: fullDisk, schedule: fn => { fn(); ran = true; } }));
  assert.equal(ran, true);
  assert.doesNotThrow(() => writePidLater("x.pid", 42, { schedule() { throw enospc(); } }));
  let deferred;
  writePidLater("x.pid", 42, { fs: fullDisk, schedule: fn => { deferred = fn; } });
  assert.equal(typeof deferred, "function", "the write is deferred off the synchronous startup path");
});

test("a throwing tick rethrows the exact original value when recording fails", () => {
  const original = { marker: "tick-failure" };
  const self = {};
  const tick = function () { assert.equal(this, self); throw original; };
  for (const deps of [{ fs: fullDisk, schedule: now }, { schedule() { throw enospc(); } }]) {
    assert.throws(() => applyRecordingErrors(tick, self, [], "r.tick-error", deps), thrown => thrown === original);
  }
  const symbol = Symbol("tick");
  const hostile = { get stack() { throw enospc(); }, toString() { throw enospc(); } };
  for (const value of [symbol, hostile, undefined]) {
    assert.throws(() => applyRecordingErrors(() => { throw value; }, null, [], "r.tick-error", { fs: fullDisk, schedule: now }),
      thrown => thrown === value);
  }
  assert.equal(applyRecordingErrors((a, b) => a + b, null, [2, 3], "r.tick-error"), 5);
});

test("the tick-error log stays capped and hostile values format to a fallback", () => {
  const path = join(fixture("log"), "reader.tick-error");
  const big = Object.assign(new Error("boom"), { stack: "x".repeat(100_000) });
  for (let i = 0; i < 20; i += 1) recordTickErrorLater(path, big, { schedule: now });
  assert.ok(fs.statSync(path).size <= 4096, "size " + fs.statSync(path).size);
  assert.equal(describe({ get stack() { throw Error("x"); }, toString() { throw Error("y"); } }), "<unformattable>");
  assert.equal(describe(Symbol("s")), "Symbol(s)");
  assert.ok(describe("y".repeat(10_000)).length <= LIMITS.entryChars + 20);
});

test("bounded context: stall, sync throw, symbol rejection and oversize output all resolve to bounded text", async () => {
  const started = Date.now();
  assert.equal(await boundedContext(() => new Promise(() => {}), { timeoutMs: 50 }), "\ncontext: timed out after 50 ms");
  assert.ok(Date.now() - started < 2000);
  assert.equal(await boundedContext(() => { throw Symbol("collector"); }), UNAVAILABLE);
  assert.equal(await boundedContext(() => Promise.reject(Symbol("collector"))), UNAVAILABLE);
  assert.equal(await boundedContext(() => 42), UNAVAILABLE);
  const long = await boundedContext(() => "z".repeat(1_000_000));
  assert.ok(long.length <= LIMITS.totalChars + 20, "length " + long.length);
  // The barrier message is always the original assertion, whatever the collector did.
  const context = await boundedContext(() => { throw Symbol("collector"); });
  assert.throws(() => assert.fail("fixture barrier failed: provider retired" + context),
    { name: "AssertionError", message: /^fixture barrier failed: provider retired\ncontext: unavailable$/ });
});

test("collected context caps file reads, bytes per file, rows and total output", async () => {
  const work = fixture("work");
  fs.writeFileSync(join(work, "provider.ticks"), ".".repeat(100_000));
  fs.writeFileSync(join(work, "provider.pid"), String(process.pid));
  fs.writeFileSync(join(work, "provider.tick-error"), "e".repeat(1_000_000));
  fs.writeFileSync(join(work, "provider.retired"), "");
  fs.writeFileSync(join(work, "reader.pid"), "-1");
  let opened = 0;
  const counting = { ...fs, openSync(...args) { opened += 1; return fs.openSync(...args); },
    statSync(...args) { opened += 1; return fs.statSync(...args); }, existsSync(...args) { opened += 1; return fs.existsSync(...args); } };
  const probed = [];
  const roles = ["provider", "reader", "companion", "extra1", "extra2"];
  const text = await collectContext({ root: "unused", work, roles }, {
    fs: counting, list: () => Array.from({ length: 1000 }, (_, i) => ({ sessionId: "s" + i, pad: "p".repeat(200) })),
    kill: (pid, signal) => { probed.push([pid, signal]); },
  });
  assert.ok(opened <= LIMITS.files, "file operations " + opened);
  assert.ok(text.length <= LIMITS.totalChars + 20, "length " + text.length);
  assert.match(text, /^rows\(1000\): /);
  assert.match(text, /provider: ticks=100000 pid=\d+ probe=signal0-ok retired=true tick-error="e{2048}"/);
  assert.match(text, /reader: ticks=0 pid=-1 probe=invalid-pid retired=false tick-error=""/);
  assert.match(text, /extra1: ticks=<file cap>/);
  assert.deepEqual(probed, [[process.pid, 0]], "only a positive integer PID is probed, once");
  const failing = await collectContext({ root: "unused", work, roles: ["provider"] }, {
    list() { throw Symbol("rows"); }, kill() { throw Object.assign(Error("gone"), { code: "ESRCH" }); },
  });
  assert.match(failing, /^rows: <failed>\nprovider: .*probe=ESRCH/);
});

test("worker collection returns real context and a stalled collection is cut by the time bound", async () => {
  const work = fixture("worker");
  fs.writeFileSync(join(work, "reader.ticks"), "...");
  const text = await contextFromWorker({ root: join(work, "missing-root"), work, roles: ["reader"] }, { timeoutMs: 20_000 });
  assert.match(text, /\nreader: ticks=3 pid=none probe=no-pid retired=false tick-error=""$/);
  const started = Date.now();
  assert.equal(await contextFromWorker({ root: work, work, roles: ["reader"] }, { timeoutMs: 1 }),
    "\ncontext: timed out after 1 ms");
  assert.ok(Date.now() - started < 2000);
});

test("the real observer starts and rethrows the original tick value when every diagnostic write fails", () => {
  const dir = fixture("observer");
  // Directories in place of the diagnostic files: each diagnostic write fails (EISDIR).
  fs.mkdirSync(join(dir, "provider.pid"));
  fs.mkdirSync(join(dir, "provider.tick-error"));
  const pkg = join(import.meta.dirname, "..");
  fs.writeFileSync(join(dir, "probe.mjs"), `
const { NotificationDispatcher } = await import(${JSON.stringify(pkg + "/dist/runtime/mcp/notifications.js")});
const original = { marker: "tick-failure" };
NotificationDispatcher.prototype.tick = function () { throw original; };
await import(${JSON.stringify(pkg + "/test/helpers/native-wake-observer.mjs")});
let same = false;
try { NotificationDispatcher.prototype.tick.call(Object.create(NotificationDispatcher.prototype)); } catch (e) { same = e === original; }
setTimeout(() => process.stdout.write(JSON.stringify({ same })), 50);
`);
  const result = spawnSync(process.execPath, ["probe.mjs", "mcp-serve"], { cwd: dir, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { same: true });
  assert.ok(fs.existsSync(join(dir, "provider.launch")), "the observer completed its startup");
});
