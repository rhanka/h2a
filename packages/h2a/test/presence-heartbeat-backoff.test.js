import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';

import { H2A_SESSION_DEFAULT_EXPIRY_MS, H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS } from '@sentropic/h2a';
import { createLocalStore, listPresence, readPresence } from '../dist/index.js';
import { SessionRegistry } from '../dist/runtime/mcp/sessions.js';
import { establishWriterControl, resolveMutationFlock, writerDirectory } from '../dist/runtime/handover/mutation.js';

/**
 * The 2026-12-06 incident, reproduced as a test: the heartbeat and every
 * attaching bridge want the writer locks for a few milliseconds, so a pure
 * non-blocking attempt almost never finds a free window, retries on every tick
 * and logs every failure. These tests pin the three properties the fix owes:
 * a bounded backoff, coalesced logging, and presence that still never expires
 * while locks churn.
 */

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const TICK_MS = 40;
const EXPIRY_MS = 2_000;

function makeRoot(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), `h2a-hb-backoff-${prefix}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** An established writer control is what routes presence through the writer locks. */
function armWriterControl(root) {
  mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 });
  establishWriterControl(root, join(root, 'state'));
}

function writerLockPath(root, name) {
  return join(writerDirectory(root), name);
}

function ensurePrivateLock(path) {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
}

/**
 * The production churn: `.presence.lock` changes hands every few milliseconds,
 * and the presence writes that follow each handover are not instantaneous. A
 * holder that only arrives on an interval would let heartbeats look healthy, so
 * the churn runs as a child (the write path is synchronous: an in-process
 * churner would freeze the event loop) and holds the lock for a few ms per turn,
 * non-blocking so a lost race never stalls the loop.
 *
 * `stop()` must leave no holder behind: the child's flock grandchildren inherit
 * the lock fd, so ending only the child keeps the lock busy for seconds and
 * turns "contention stopped" into a lie.
 */
async function churnWriterLock(t, path) {
  ensurePrivateLock(path);
  const script = `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const [lockPath, tool] = process.argv.slice(1);
    const fd = fs.openSync(lockPath, 'r+');
    const live = new Set();
    const turn = () => {
      if (stopping) return;
      const child = spawn(tool, ['--exclusive', '--nonblock', '3'],
        { stdio: ['ignore', 'ignore', 'ignore', fd], env: {} });
      live.add(child);
      child.once('exit', status => {
        live.delete(child);
        if (stopping) return;
        if (status !== 0) return setImmediate(turn);
        setTimeout(() => { child.kill('SIGTERM'); setImmediate(turn); }, 3);
      });
    };
    let stopping = false;
    process.on('SIGTERM', () => {
      stopping = true;
      for (const child of live) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
      process.exit(0);
    });
    turn();
    process.stdin.resume();
  `;
  const churn = spawn(process.execPath, ['-e', script, path, resolveMutationFlock()],
    { stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(churn, 'exit');
  const stop = async () => {
    // Signal the churner to reap its own grandchildren first: SIGKILLing it
    // directly would orphan a flock holder that keeps the lock for good.
    try { churn.kill('SIGTERM'); } catch { /* already gone */ }
    await Promise.race([exited, delay(3000).then(() => churn.kill('SIGKILL'))]);
    try { churn.stdin.end(); } catch { /* already closed */ }
  };
  t.after(stop);
  return { child: churn, stop };
}

test('the backoff window stays inside the presence TTL on the production defaults', t => {
  const root = makeRoot(t, 'invariant');
  const reg = new SessionRegistry(root, { autoHeartbeat: false });
  try {
    // The counter stops growing at 8 × tick; jitter only shortens a window, and
    // recovery lands within two more ticks after the last one.
    assert.equal(reg.heartbeatBackoffCapMs(), H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS * 8);
    assert.equal(reg.heartbeatBackoffMaxWaitMs(), H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS * 8);
    const window = reg.heartbeatBackoffMaxWaitMs() + 2 * H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS;
    assert.ok(window < H2A_SESSION_DEFAULT_EXPIRY_MS,
      `backoff window ${window}ms must stay inside the ${H2A_SESSION_DEFAULT_EXPIRY_MS}ms TTL`);
  } finally {
    reg.closeAll();
  }
});

test('a freerunning heartbeat on a clean store is never throttled', { timeout: 15_000 }, async t => {
  const root = makeRoot(t, 'clean');
  createLocalStore({ root });
  armWriterControl(root);
  const reports = [];
  const touches = [];
  const reg = new SessionRegistry(root, {
    heartbeatIntervalMs: TICK_MS,
    expiryMs: EXPIRY_MS,
    touchAttempted: attempt => touches.push(attempt),
    onHeartbeatError: report => reports.push(report)
  });
  t.after(() => reg.closeAll());
  reg.open({ instance: 'claude:clean:111111111111', sessionId: 'sess:clean' });
  // Wait for EVIDENCE, not for a wall-clock guess: on a loaded host an interval
  // that should fire 8 times in 320ms can fire twice. What this test owes is
  // "nothing was ever deferred", which the absence of reports already states.
  const deadline = Date.now() + EXPIRY_MS;
  while (Date.now() < deadline && touches.filter(attempt => attempt.ok).length < 3) await delay(TICK_MS / 2);
  assert.deepEqual(reports, []);
  // A successful attempt has no refusing lock, so `lock` is undefined here by
  // design; what this pins is that nothing was ever deferred.
  const successes = touches.filter(attempt => attempt.ok).length;
  assert.ok(successes >= 3, `an uncontended store must be attempted on every tick, saw ${successes}`);
});

test('a contended heartbeat backs off, logs one line per window, and keeps presence alive', { timeout: 30_000 }, async t => {
  const root = makeRoot(t, 'contended');
  createLocalStore({ root });
  armWriterControl(root);
  const churn = await churnWriterLock(t, writerLockPath(root, '.presence.lock'));
  const reports = [];
  const reg = new SessionRegistry(root, {
    heartbeatIntervalMs: TICK_MS,
    expiryMs: EXPIRY_MS,
    onHeartbeatError: report => reports.push(report)
  });
  t.after(() => reg.closeAll());
  const opened = reg.open({ instance: 'claude:contended:222222222222', sessionId: 'sess:contended' });

  // Wait until the backoff has actually been exercised, rather than assuming the
  // host scheduled 25 ticks: under load the timer fires late and a fixed sleep
  // measures the machine, not the fix.
  const contendedUntil = Date.now() + EXPIRY_MS;
  while (Date.now() < contendedUntil && reports.length < 2) await delay(TICK_MS / 2);
  await delay(TICK_MS * 3);

  const suppressed = reports.reduce((sum, report) => sum + (report.suppressed ?? 1), 0);
  assert.ok(reports.length >= 1, 'expected the contended heartbeat to report a backoff window');
  assert.ok(suppressed >= 2, `expected the missing ticks to be coalesced, saw ${suppressed} failed attempts`);
  // One line per window, not per tick: the window count must stay small however
  // many ticks the contention swallowed.
  assert.ok(reports.length <= 6, `expected one line per backoff window, saw ${reports.length}`);
  assert.equal(reports[0].code, 'mutation_lock_unavailable');
  const live = readPresence(root, 'sess:contended');
  assert.ok(live, 'a contended heartbeat must never drop the presence row');
  assert.ok(Date.now() - Date.parse(live.heartbeatAt) < EXPIRY_MS,
    'presence must not expire while the writer lock merely churns');

  await churn.stop();
  const deadline = Date.now() + EXPIRY_MS;
  let recovered = readPresence(root, 'sess:contended');
  while (Date.now() < deadline && Date.parse(recovered.heartbeatAt) === Date.parse(opened.heartbeatAt)) {
    await delay(TICK_MS);
    recovered = readPresence(root, 'sess:contended');
  }
  assert.ok(Date.parse(recovered.heartbeatAt) > Date.parse(opened.heartbeatAt),
    'the heartbeat must land as soon as the lock is free');
});

test('the backoff resets on the first success', { timeout: 30_000 }, async t => {
  const root = makeRoot(t, 'reset');
  createLocalStore({ root });
  armWriterControl(root);
  const reports = [];
  const touches = [];
  const reg = new SessionRegistry(root, {
    heartbeatIntervalMs: TICK_MS,
    expiryMs: EXPIRY_MS,
    touchAttempted: attempt => touches.push(attempt),
    onHeartbeatError: report => reports.push(report)
  });
  t.after(() => reg.closeAll());
  reg.open({ instance: 'claude:reset:333333333333', sessionId: 'sess:reset' });

  for (const round of [1, 2]) {
    const beforeWindows = reports.filter(report => report.code === 'mutation_lock_unavailable').length;
    const beforeSuccesses = touches.filter(attempt => attempt.ok).length;
    const churn = await churnWriterLock(t, writerLockPath(root, '.presence.lock'));
    await delay(TICK_MS * 15);
    await churn.stop();
    // Contention is over: the VERY NEXT attempts must land, which is only true
    // if the counter went back to zero. A stale backoff would keep skipping
    // ticks for up to 8 more of them.
    const deadline = Date.now() + EXPIRY_MS;
    while (Date.now() < deadline && touches.filter(attempt => attempt.ok).length === beforeSuccesses) await delay(TICK_MS / 2);
    assert.ok(touches.filter(attempt => attempt.ok).length > beforeSuccesses,
      `round ${round}: the heartbeat must recover once contention stops`);
    const windows = reports.filter(report => report.code === 'mutation_lock_unavailable').length - beforeWindows;
    assert.ok(windows <= 6,
      `round ${round}: one line per backoff window over 15 contended ticks, saw ${windows}`);
  }
});

test('five concurrent participants keep presence fresh with bounded log volume', { timeout: 60_000 }, async t => {
  const root = makeRoot(t, 'concurrent');
  createLocalStore({ root });
  armWriterControl(root);
  const churn = await churnWriterLock(t, writerLockPath(root, '.presence.lock'));
  const reports = [];
  const registries = [];
  t.after(() => {
    for (const reg of registries) reg.closeAll();
    return churn.stop();
  });
  const instances = Array.from({ length: 5 }, (_, index) => `claude:concurrent-${index}:44444444444${index}`);
  for (const [index, instance] of instances.entries()) {
    const reg = new SessionRegistry(root, {
      heartbeatIntervalMs: TICK_MS,
      expiryMs: EXPIRY_MS,
      onHeartbeatError: report => reports.push({ index, ...report })
    });
    registries.push(reg);
    reg.open({ instance, sessionId: `sess:concurrent-${index}` });
  }
  const ticks = 20;
  await delay(TICK_MS * ticks);

  const live = listPresence(root, { expiryMs: EXPIRY_MS });
  assert.equal(live.length, instances.length, 'every contended heartbeat must keep its presence row');
  for (const session of live) {
    const age = Date.now() - Date.parse(session.heartbeatAt);
    assert.ok(age < EXPIRY_MS, `${session.sessionId} aged ${age}ms past the ${EXPIRY_MS}ms TTL under contention`);
  }
  // Naively that is one line per tick per participant: 100 lines. The fix owes a
  // line per backoff window instead, and a bounded number of attempts.
  assert.ok(reports.length <= 5 * 5, `expected at most one line per window per participant, saw ${reports.length}`);
});
