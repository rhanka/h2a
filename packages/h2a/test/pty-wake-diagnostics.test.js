// Fixture-only checks for the pty-native-wake-ownership barrier diagnostics:
// best effort, original error identity, async and bounded time and output.
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  LIMITS, UNAVAILABLE, applyRecordingErrors, boundedContext, collectContext, describe,
  pollBarrier, recordTickErrorLater, writePidLater,
} from "./helpers/wake-diagnostics.mjs";

const helperUrl = new URL("./helpers/wake-diagnostics.mjs", import.meta.url).href;
const enospc = () => Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
const fullDisk = { ...fs.promises, writeFile: async () => { throw enospc(); }, appendFile: async () => { throw enospc(); } };
const settle = () => new Promise(resolve => setImmediate(resolve));
const fixture = name => {
  const dir = fs.mkdtempSync(join(import.meta.dirname, "../../../tmp/wake-diag-" + name + "-"));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("pid write is async fire-and-forget and survives ENOSPC and a throwing fs", async () => {
  const calls = [];
  const spy = { writeFile: async (...args) => { calls.push(args); throw enospc(); } };
  assert.equal(writePidLater("x.pid", 42, { fsp: spy }), undefined);
  assert.equal(calls.length, 0, "no I/O on the synchronous startup path");
  await settle();
  assert.deepEqual(calls, [["x.pid", "42"]]);
  writePidLater("x.pid", 42, { fsp: { writeFile() { throw enospc(); } } });
  writePidLater("x.pid", 42, { fsp: { writeFile: () => 7 } });
  await settle(); // an unhandled rejection here would fail the test process
});

test("a throwing tick rethrows the exact original value; recording failures are ignored", async () => {
  const original = { marker: "tick-failure" };
  const self = {};
  const tick = function () { assert.equal(this, self); throw original; };
  for (const fsp of [fullDisk, { stat() { throw enospc(); }, appendFile() { throw enospc(); } }]) {
    assert.throws(() => applyRecordingErrors(tick, self, [], "r-" + Math.random() + ".tick-error", { fsp }),
      thrown => thrown === original);
  }
  const hostile = { get stack() { throw enospc(); }, toString() { throw enospc(); } };
  for (const value of [Symbol("tick"), hostile, undefined]) {
    assert.throws(() => applyRecordingErrors(() => { throw value; }, null, [], "r.tick-error", { fsp: fullDisk }),
      thrown => thrown === value);
  }
  assert.equal(applyRecordingErrors((a, b) => a + b, null, [2, 3], "r.tick-error"), 5);
  await settle();
});

test("the tick-error log is capped in UTF-8 bytes, including a pre-existing log", async () => {
  const dir = fixture("log");
  const path = join(dir, "reader.tick-error");
  fs.writeFileSync(path, "x".repeat(4090));
  const multibyte = Object.assign(new Error("boom"), { stack: "é€".repeat(500) });
  for (let i = 0; i < 20; i += 1) recordTickErrorLater(path, multibyte);
  await delay(100);
  assert.ok(fs.statSync(path).size <= LIMITS.tickErrorBytes, "size " + fs.statSync(path).size);
  const fresh = join(dir, "provider.tick-error");
  for (let i = 0; i < 20; i += 1) recordTickErrorLater(fresh, multibyte);
  await delay(100);
  assert.equal(fs.statSync(fresh).size, LIMITS.tickErrorBytes);
  assert.equal(describe({ get stack() { throw Error("x"); }, toString() { throw Error("y"); } }), "<unformattable>");
  assert.ok(describe("y".repeat(10_000)).length <= LIMITS.entryChars + 20);
});

test("a stalled size check queues at most pendingRecords tick records", async () => {
  let release;
  let appends = 0;
  const slow = { stat: () => new Promise(resolve => { release = resolve; }), appendFile: async () => { appends += 1; } };
  const path = "stalled-" + Math.random() + ".tick-error";
  for (let i = 0; i < 100; i += 1) recordTickErrorLater(path, { stack: "e" }, { fsp: slow });
  await settle();
  assert.equal(appends, 0, "nothing is written before the size check");
  release({ size: 0 });
  await settle();
  assert.equal(appends, LIMITS.pendingRecords);
});

test("bounded context: stall, sync throw, rejection and oversize output resolve to bounded text", async () => {
  const started = Date.now();
  assert.equal(await boundedContext(() => new Promise(() => {}), { timeoutMs: 50 }), "\ncontext: timed out after 50 ms");
  assert.ok(Date.now() - started < 2000);
  assert.equal(await boundedContext(() => { throw Symbol("collector"); }), UNAVAILABLE);
  assert.equal(await boundedContext(() => Promise.reject(Symbol("collector"))), UNAVAILABLE);
  assert.equal(await boundedContext(() => 42), UNAVAILABLE);
  assert.equal(await boundedContext(() => ""), "");
  const long = await boundedContext(() => "z".repeat(1_000_000));
  assert.ok(long.length <= LIMITS.totalChars + 20, "length " + long.length);
});

test("collected context caps presence files, file operations, bytes per file and total output", async () => {
  const work = fixture("work");
  const root = join(work, "root");
  fs.mkdirSync(join(root, "presence"), { recursive: true });
  for (let i = 0; i < 200; i += 1) fs.writeFileSync(join(root, "presence", "s" + i + ".json"), JSON.stringify({ sessionId: "s" + i, pad: "p".repeat(10_000) }));
  fs.writeFileSync(join(work, "provider.ticks"), ".".repeat(100_000));
  fs.writeFileSync(join(work, "provider.pid"), String(process.pid));
  fs.writeFileSync(join(work, "provider.tick-error"), "e".repeat(1_000_000));
  fs.writeFileSync(join(work, "provider.retired"), "");
  fs.writeFileSync(join(work, "reader.pid"), "-1");
  fs.writeFileSync(join(work, "companion.pid"), "4294967295");
  const opened = [];
  const counting = { ...fs.promises,
    open(path, ...rest) { opened.push(path); return fs.promises.open(path, ...rest); },
    stat(path) { opened.push(path); return fs.promises.stat(path); },
    access(path) { opened.push(path); return fs.promises.access(path); } };
  const probed = [];
  const roles = ["provider", "reader", "companion", "extra1"];
  const text = await collectContext({ root, work, roles }, { fsp: counting, kill: (pid, signal) => { probed.push([pid, signal]); } });
  const presence = opened.filter(path => path.includes("/presence/"));
  assert.ok(presence.length <= LIMITS.rows, "presence files " + presence.length);
  assert.ok(opened.length - presence.length <= LIMITS.files, "role file operations " + (opened.length - presence.length));
  assert.ok(text.length <= LIMITS.totalChars + 20, "length " + text.length);
  assert.match(text, /\nrows\(16\+\): \[/);
  assert.ok(text.indexOf("\nrows(") > text.indexOf("extra1: "), "role lines come before rows");
  assert.match(text, /provider: ticks=100000 pid=\d+ probe=signal0-ok retired=true tick-error="e{2048}"/);
  assert.match(text, /reader: ticks=0 pid=-1 probe=invalid-pid retired=false tick-error=""/);
  assert.match(text, /companion: ticks=0 pid=4294967295 probe=invalid-pid /);
  assert.match(text, /extra1: ticks=<file cap>/);
  assert.deepEqual(probed, [[process.pid, 0]], "only an in-range positive PID is probed, once");
  const failing = await collectContext({ root: join(work, "none"), work, roles: ["provider"] }, {
    kill() { throw Object.assign(Error("gone"), { code: "ESRCH" }); },
  });
  assert.match(failing, /^provider: .*probe=ESRCH.*\nrows\(0\): \[\]$/);
});

test("a failing retirement barrier reports populated diagnostics through the real failure path, then cleans up", async () => {
  const work = fixture("barrier");
  const root = join(work, "root");
  fs.mkdirSync(join(root, "presence"), { recursive: true });
  fs.writeFileSync(join(root, "presence", "h2a-fixture.json"), JSON.stringify({ sessionId: "h2a-fixture", agent: "fixture" }));
  // A stand-in provider using the observer's own diagnostic writes; it never retires.
  const provider = spawn(process.execPath, ["--input-type=module", "-e", `
import { appendFileSync } from "node:fs";
const { applyRecordingErrors, writePidLater } = await import(${JSON.stringify(helperUrl)});
writePidLater("provider.pid", process.pid);
try { applyRecordingErrors(() => { throw new Error("fixture tick failure"); }, null, [], "provider.tick-error"); } catch {}
setInterval(() => appendFileSync("provider.ticks", "."), 20);
`], { cwd: work, stdio: "ignore" });
  const exited = once(provider, "exit");
  try {
    const ready = () => fs.existsSync(join(work, "provider.pid")) && fs.existsSync(join(work, "provider.tick-error"));
    for (const end = Date.now() + 20_000; !ready() && Date.now() < end;) await delay(20);
    const phases = [];
    await assert.rejects(pollBarrier("provider withdrawal", () => false, 300, {
      phase: label => phases.push(label),
      context: () => collectContext({ root, work, roles: ["provider"] }),
    }), error => {
      assert.equal(error.name, "AssertionError");
      assert.match(error.message, /\nrows\(1\): \[\{"sessionId":"h2a-fixture","agent":"fixture"\}\]$/);
      assert.match(error.message, new RegExp("^fixture barrier failed: provider withdrawal\\nprovider: ticks=[1-9]\\d* pid=" + provider.pid + " probe=signal0-ok retired=false tick-error=\"Error: fixture tick failure"));
      return true;
    });
    assert.deepEqual(phases, ["provider withdrawal!"]);
  } finally {
    provider.kill("SIGKILL");
    await exited;
  }
  assert.equal(alive(provider.pid), false, "the stand-in provider is gone");
  fs.rmSync(work, { recursive: true, force: true });
  assert.equal(fs.existsSync(work), false);
});

test("stalled diagnostics keep the original barrier failure, never block the event loop, and let the process exit", () => {
  const work = fixture("stall");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
const { collectContext, pollBarrier, recordTickErrorLater, writePidLater } = await import(${JSON.stringify(helperUrl)});
const never = () => new Promise(() => {});
const stalled = { writeFile: never, appendFile: never, stat: never, open: never, access: never, opendir: never };
const late = [];
const timer = due => { const at = Date.now(); setTimeout(() => late.push(Date.now() - at - due), due); };
writePidLater("provider.pid", process.pid, { fsp: stalled });
recordTickErrorLater("provider.tick-error", new Error("tick"), { fsp: stalled });
timer(5);
const started = Date.now();
let message;
try {
  await pollBarrier("provider withdrawal", () => false, 100, {
    context: () => collectContext({ root: "r", work: ".", roles: ["provider"] }, { fsp: stalled }),
    contextTimeoutMs: 200,
  });
} catch (error) { message = error.message; }
process.stdout.write(JSON.stringify({ message, late, wall: Date.now() - started }));
`], { cwd: work, encoding: "utf8", timeout: 20_000 });
  assert.equal(result.signal, null, "the process exited by itself: " + result.stderr);
  assert.equal(result.status, 0, result.stderr);
  const { message, late, wall } = JSON.parse(result.stdout);
  assert.equal(message, "fixture barrier failed: provider withdrawal\ncontext: timed out after 200 ms");
  assert.equal(late.length, 1);
  assert.ok(late[0] < 100, "fixture timer delayed by " + late[0] + " ms");
  assert.ok(wall < 5000, "barrier failure reported after " + wall + " ms");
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
