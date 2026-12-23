import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLocalStore, listPresence, readPresence } from '../dist/index.js';
import { SessionRegistry } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/sessions';
import {
  GOVERNANCE_MUTATION_LOCK_WAIT_MS,
  MutationLockUnavailableError,
  establishWriterControl,
  mutationLock,
  resolveMutationFlock,
  writerDirectory
} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/mutation';
import { churnWriterLock, holdWriterLock } from './helpers/writer-lock-churn.mjs';

/**
 * rc.17 blocker, reproduced: ~120 mcp-serve processes heartbeat through
 * `.presence.lock` on one store. Fresh heartbeats used to join the flock
 * queue with a bounded wait, and governance mutations (conductor
 * claim/grant/revoke) used a single `--nonblock` try on both writer
 * locks — so the queue never emptied and the mutation lost every race
 * (`mutation_lock_unavailable`, holder `presence-lock`/`kernel-flock`).
 *
 * The fix has two halves and these tests pin both:
 *  - a fresh heartbeat is a pure try-lock (`heartbeatLockWait() === 0`)
 *    and simply skips the beat; only the past-half-TTL urgent path waits;
 *  - a governance mutation waits fairly in the kernel queue, bounded by
 *    `GOVERNANCE_MUTATION_LOCK_WAIT_MS` per lock, and completes under a
 *    storm of external presence writers.
 * Mutual exclusion is untouched: a skipped beat writes nothing.
 */

function makeRoot(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), `h2a-presence-starvation-${prefix}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  createLocalStore({ root });
  mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 });
  establishWriterControl(root, join(root, 'state'));
  return root;
}

function presenceLockPath(root) {
  return join(writerDirectory(root), '.presence.lock');
}

test('fresh heartbeats try-lock by default and only the urgent path waits', t => {
  const root = makeRoot(t, 'defaults');
  const reg = new SessionRegistry(root, { autoHeartbeat: false });
  try {
    assert.equal(reg.heartbeatLockWait(), 0,
      'a fresh heartbeat must never queue on .presence.lock behind the fleet');
    assert.ok(reg.heartbeatUrgentLockWait() >= 1_000,
      `past half the TTL the heartbeat still escalates to a bounded wait, saw ${reg.heartbeatUrgentLockWait()}ms`);
    assert.equal(GOVERNANCE_MUTATION_LOCK_WAIT_MS, 5_000);
  } finally {
    reg.closeAll();
  }
});

test('a governance mutation completes under a storm of presence writers', { timeout: 30_000 }, async t => {
  const root = makeRoot(t, 'storm');
  const tool = resolveMutationFlock();
  // Twelve external writers churning `.presence.lock` stand in for the
  // ~120 live mcp-serve processes: short holds, tiny gaps, holders that
  // change constantly — the exact shape that starved the grant.
  const churners = [];
  for (let i = 0; i < 12; i += 1) {
    churners.push(await churnWriterLock(presenceLockPath(root), { tool, holdMs: 40, gapMs: 5 }));
  }
  t.after(async () => {
    for (const churner of churners) await churner.stop();
  });

  const startedAt = performance.now();
  const result = mutationLock(writerDirectory(root), () => 'mutation-granted', {
    bothLocks: true,
    timeoutMs: GOVERNANCE_MUTATION_LOCK_WAIT_MS
  });
  const elapsedMs = performance.now() - startedAt;
  assert.equal(result, 'mutation-granted');
  assert.ok(elapsedMs < 2 * GOVERNANCE_MUTATION_LOCK_WAIT_MS,
    `mutation must complete within its bothLocks bound, took ${Math.round(elapsedMs)}ms`);
});

test('a skipped heartbeat writes nothing, stays live before the TTL, and recovers', { timeout: 30_000 }, async t => {
  const root = makeRoot(t, 'skip');
  const reg = new SessionRegistry(root, { autoHeartbeat: false, expiryMs: 60_000 });
  const opened = reg.open({ instance: 'claude:starvation:000000000001', sessionId: 'sess:starvation' });
  const holder = await holdWriterLock(presenceLockPath(root), { tool: resolveMutationFlock() });
  t.after(async () => {
    await holder.release();
    reg.closeAll();
  });

  // The default fresh-heartbeat attempt (try-lock) is refused while the
  // lock is held: exclusion holds, so the beat is skipped, not written.
  await assert.rejects(
    reg.touchAsync(opened.sessionId, { nonBlocking: true, waitMs: reg.heartbeatLockWait() }),
    MutationLockUnavailableError
  );
  const during = readPresence(root, opened.sessionId);
  assert.ok(during, 'a skipped beat must not drop the presence row');
  assert.equal(during.heartbeatAt, opened.heartbeatAt,
    'a skipped beat must not refresh heartbeatAt behind the lock holder');
  assert.ok(
    listPresence(root, { expiryMs: 60_000 }).some(session => session.sessionId === opened.sessionId),
    'a peer whose beat was skipped still reads live well before its TTL'
  );

  await holder.release();
  const touched = await reg.touchAsync(opened.sessionId, { nonBlocking: true, waitMs: 0 });
  assert.ok(touched, 'the heartbeat must land again as soon as the lock is free');
  assert.ok(Date.parse(touched.heartbeatAt) >= Date.parse(opened.heartbeatAt));
});
