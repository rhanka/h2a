import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { OwnershipRegistry, OperationLedger } from '../src/runtime/handover/ownership.js';
import { LaunchJournal } from '../src/runtime/handover/launch-memo.js';
import { mutationLockAsync, resolveMutationFlock, writerDirectory } from '../src/runtime/handover/mutation.js';
import { identity, marker } from './helpers/mh-l0-fixtures.js';

// Fixtures stay inside the worktree: /tmp is never a durable workspace host.
const SCRATCH = join(fileURLToPath(new URL('../../../', import.meta.url)), '.tmp');

function fixture() {
  fs.mkdirSync(SCRATCH, { recursive: true, mode: 0o700 });
  const parent = fs.mkdtempSync(join(SCRATCH, 'run-lock-queue-'));
  const directory = join(parent, 'state');
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const writerControl = writerDirectory(directory);
  fs.mkdirSync(writerControl, { mode: 0o700 });
  fs.chmodSync(writerControl, 0o700);
  const registry = new OwnershipRegistry({ directory, generation: marker().generation, processIdentity: identity,
    lockDirectory: writerControl });
  const token = registry.claim({ attachmentId: 'fixture-attachment', presenceSessionId: 'fixture-session',
    expectedInstance: 'fixture-instance' });
  const ledger = new OperationLedger(registry);
  return { parent, directory, registry, token, ledger, journal: new LaunchJournal({ registry, token, ledger, root: directory }) };
}

/** A real cross-process holder of the private OFD flock, released explicitly. */
async function holdLockInChild(lockPath) {
  const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  fs.closeSync(fd);
  const holder = spawn(resolveMutationFlock(), ['--exclusive', '--no-fork', lockPath, process.execPath, '-e',
    "process.stdout.write('locked'); process.stdin.resume();"], { stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = once(holder, 'exit');
  await Promise.race([once(holder.stdout, 'data'),
    exited.then(() => assert.fail(`flock holder exited before acquiring ${lockPath}`))]);
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      try { holder.stdin.end(); } catch { /* ignore */ }
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))
        .then(() => { try { holder.kill('SIGKILL'); } catch { /* ignore */ } })]);
    },
  };
}

// A launch holds .mutation.lock across its reservation and the child spawn. A
// second h2a_run used to fail at once with mutation_lock_unavailable instead of
// waiting its turn; the lock budget must outlast a normal holder.
test('should queue a second launch behind a live holder instead of failing at once', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.parent, { recursive: true, force: true }));
  const holder = await holdLockInChild(join(writerDirectory(f.directory), '.mutation.lock'));
  t.after(() => holder.release());

  let spawns = 0;
  const queued = f.journal.launchAsync({ name: 'fixture-queued', workspace: f.directory, prompt: 'fixture brief' },
    () => { spawns++; return { state: 'started', ok: true, prompt: { delivered: true } }; });
  // Outlast the old 5000 ms default while the holder is still alive.
  await new Promise(resolve => setTimeout(resolve, 7_000));
  assert.equal(spawns, 0, 'the queued launch must not start while the lock is held');
  await holder.release();

  const result = await queued;
  assert.equal(result.state, 'started');
  assert.equal(spawns, 1);
});

test('should name the live holder in a typed busy error once the bounded budget expires', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.parent, { recursive: true, force: true }));
  const lockPath = join(writerDirectory(f.directory), '.mutation.lock');
  const holder = await holdLockInChild(lockPath);
  t.after(() => holder.release());

  const error = await f.journal.launchAsync(
    { name: 'fixture-busy', workspace: f.directory, prompt: 'fixture brief' },
    () => { throw new Error('must never spawn while the lock is held'); },
    { lockBudgetMs: 300 },
  ).then(() => undefined, failure => failure);
  assert.ok(error, 'the launch must fail rather than start without the lock');
  assert.equal(error.code, 'mutation_lock_busy');
  assert.equal(error.retrySafe, true);
  assert.match(error.message, /mutation_lock_busy/);
  assert.ok(error.holder, 'the busy error names the holder');
  assert.equal(error.holder.lockPath, lockPath);
  assert.ok(Number.isSafeInteger(error.holder.pid) && error.holder.pid > 0, 'the holder pid is real');
  assert.notEqual(error.holder.pid, process.pid, 'the holder is the other process');
});

test('should still refuse at once when a non-blocking caller must not wait', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.parent, { recursive: true, force: true }));
  const holder = await holdLockInChild(join(writerDirectory(f.directory), '.mutation.lock'));
  t.after(() => holder.release());
  const error = await mutationLockAsync(writerDirectory(f.directory), () => 'unreachable',
    { nonBlocking: true }).then(() => undefined, failure => failure);
  assert.equal(error?.code, 'mutation_lock_unavailable');
});
