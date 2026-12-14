import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { marker, identity as foreignIdentity } from './helpers/mh-l0-fixtures.js';
import { OwnershipRegistry, OperationLedger } from '../src/runtime/handover/ownership.js';
import { LaunchJournal } from '../src/runtime/handover/launch-memo.js';
import { Participants } from '../src/runtime/handover/participants.js';
import { currentIdentity, observeProcess, ownerLiveness } from '../src/runtime/handover/admission.js';
import { readState } from '../src/runtime/handover/state.js';

const GENERATION = marker().generation;
const liveness = value => ownerLiveness({ processIdentity: value }, currentIdentity());

/** A real fixture process recorded with its start time, kept alive until stop(). */
async function fixtureProcess() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  const { startTime } = observeProcess(child.pid);
  assert.ok(Number.isSafeInteger(startTime));
  const value = { ...currentIdentity(), pid: child.pid, startTime };
  assert.equal(liveness(value), 'alive');
  return {
    identity: value,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
      assert.equal(liveness(value), 'dead');
    },
  };
}

async function deadIdentity() {
  const fixture = await fixtureProcess();
  await fixture.stop();
  return fixture.identity;
}

function stateDirectory(t, name) {
  const directory = fs.mkdtempSync(join(tmpdir(), `mh-l4-drain-${name}-`));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Opens the ledger of the current generation as the process `processIdentity`. */
function open(directory, processIdentity) {
  const registry = new OwnershipRegistry({ directory, generation: GENERATION, processIdentity });
  return { registry, ledger: new OperationLedger(registry) };
}

function counts(drain) {
  const { calls, children, briefs, callbacks, effects, complete } = drain;
  return { calls, children, briefs, callbacks, effects, complete };
}

const DRAINED = { calls: 0, children: 0, briefs: 0, callbacks: 0, effects: 0, complete: true };
const operationOnDisk = (ledger, operationId) => readState(ledger.path(operationId), 'admittedOperation')?.value;

/** Admits the stuck shapes seen on a long-lived central, all owned by `owner`. */
function admitStuckWork(directory, owner) {
  const { registry, ledger } = open(directory, owner);
  const token = registry.claim({ attachmentId: 'fixture-attachment', presenceSessionId: 'fixture-session', expectedInstance: 'fixture-instance' });
  ledger.begin(token, 'fixture-launch-a:child', 'child');
  ledger.begin(token, 'fixture-launch-a:brief', 'brief');
  const child = ledger.begin(token, 'fixture-launch-b:child', 'child');
  const brief = ledger.begin(token, 'fixture-launch-b:brief', 'brief');
  ledger.finish(child, { error: 'fixture launch failed' }, true);
  ledger.finish(brief, { error: 'fixture launch failed' }, true);
  const wake = ledger.begin(token, 'wake:fixture:1', 'wake');
  ledger.finish(wake, { state: 'unknown', error: 'fixture wake lost' }, true);
  return { token, pending: ['fixture-launch-a:child', 'fixture-launch-a:brief'],
    unknown: ['fixture-launch-b:child', 'fixture-launch-b:brief', 'wake:fixture:1'] };
}

test('should complete the drain when current-generation children and briefs have a provably dead execution owner', async t => {
  const directory = stateDirectory(t, 'dead');
  const deadOwner = await deadIdentity();
  const work = admitStuckWork(directory, deadOwner);

  // Same generation, another process: the generation alone proves nothing.
  const { registry, ledger } = open(directory, currentIdentity());
  for (const operationId of [...work.pending, ...work.unknown]) {
    assert.equal(operationOnDisk(ledger, operationId).ownerGeneration, registry.generation);
  }
  const drained = ledger.drain();
  assert.deepEqual(counts(drained), DRAINED);

  // Durable trace: nothing is deleted, pending work is settled with its reason.
  for (const operationId of work.pending) {
    const settled = operationOnDisk(ledger, operationId);
    assert.equal(settled.state, 'unknown');
    assert.deepEqual(settled.result, { state: 'unknown', reason: 'execution_owner_dead' });
    assert.equal(ledger.effects(work.token.attachmentId).filter(effect => effect.operationId === operationId &&
      effect.result.reason === 'execution_owner_dead').length, 1);
  }
  for (const operationId of work.unknown) {
    const kept = operationOnDisk(ledger, operationId);
    assert.equal(kept.state, 'unknown');
    assert.match(kept.result.error, /^fixture /);
  }

  // Idempotent: a second drain and a fresh reader settle nothing more.
  const again = ledger.drain();
  assert.deepEqual(counts(again), DRAINED);
  assert.equal(again.revision, drained.revision);
  assert.deepEqual(counts(open(directory, currentIdentity()).ledger.drain()), DRAINED);
});

test('should keep blocking the drain while the execution owner of current-generation work is alive', async t => {
  const directory = stateDirectory(t, 'alive');
  const owner = await fixtureProcess();
  t.after(() => owner.stop());
  const work = admitStuckWork(directory, owner.identity);

  const { ledger } = open(directory, currentIdentity());
  const blocked = ledger.drain();
  assert.deepEqual(counts(blocked), { calls: 0, children: 2, briefs: 2, callbacks: 0, effects: 3, complete: false });
  for (const operationId of work.pending) {
    assert.equal(operationOnDisk(ledger, operationId).state, 'pending');
    assert.equal(operationOnDisk(ledger, operationId).result, null);
  }
  assert.equal(ledger.drain().revision, blocked.revision);

  // The very same work is released only once that owner is proven dead.
  await owner.stop();
  assert.deepEqual(counts(ledger.drain()), DRAINED);
});

test('should keep blocking the drain when the liveness of the execution owner is unknown', async t => {
  const current = currentIdentity();
  const unknownOwners = {
    'foreign machine': foreignIdentity,
    'other network namespace': { ...(await deadIdentity()), nsNet: String(Number(current.nsNet) + 1) },
  };
  for (const [label, owner] of Object.entries(unknownOwners)) {
    assert.equal(liveness(owner), 'unknown', label);
    const directory = stateDirectory(t, 'unknown');
    const work = admitStuckWork(directory, owner);
    const { ledger } = open(directory, current);
    const blocked = ledger.drain();
    assert.deepEqual(counts(blocked), { calls: 0, children: 2, briefs: 2, callbacks: 0, effects: 3, complete: false }, label);
    for (const operationId of work.pending) assert.equal(operationOnDisk(ledger, operationId).state, 'pending', label);
    for (const operationId of [...work.pending, ...work.unknown]) assert.ok(ledger.activeById.has(operationId), label);
  }
});

function launchFixture(t) {
  const directory = stateDirectory(t, 'launch');
  const { registry, ledger } = open(directory, currentIdentity());
  const token = registry.claim({ attachmentId: 'fixture-attachment', presenceSessionId: 'fixture-session', expectedInstance: 'fixture-instance' });
  return { directory, registry, ledger, token, journal: new LaunchJournal({ registry, token, ledger, root: directory }) };
}

test('recorded legacy call exceptions no longer block the drain of a live owner', t => {
  const { directory, ledger, token } = launchFixture(t);
  const errors = ['MutationLockUnavailableError: mutation_lock_unavailable', 'Error: legacy call failed'];
  for (const error of errors) {
    const operation = ledger.begin(token, error, 'call');
    ledger.finish(operation, { error }, true);
  }
  const reopened = open(directory, currentIdentity()).ledger;
  assert.deepEqual(counts(reopened.drain()), DRAINED);
  assert.deepEqual(reopened.drainBlockers(), []);
  for (const error of errors) {
    assert.deepEqual(operationOnDisk(reopened, error).result, { error });
    assert.ok(reopened.effects(token.attachmentId).some(effect => effect.operationId === error));
  }
});

test('a durable call exception releases the drain while an unresolved call still blocks it', async t => {
  const root = stateDirectory(t, 'call-exception');
  const directory = join(root, 'state');
  fs.mkdirSync(directory, { mode: 0o700 });
  const options = { directory, root, marker: { ...marker(), pid: process.pid, processIdentity: currentIdentity() } };
  const participants = new Participants(options);
  const attachmentId = 'fixture-attachment';
  const attachment = participants.attach(attachmentId, { workspace: root });
  const error = new Error('fixture call failed after dispatch');
  await assert.rejects(attachment.callAsync(() => { throw error; }), err => err === error);

  const pending = participants.ledger.begin(attachment.token, 'unresolved-call', 'call');
  const { ledger: reopened } = new Participants(options);
  const effects = reopened.effects(attachmentId);
  const effect = effects.find(effect => effect.result.error === String(error));
  assert.ok(effect);
  assert.equal(operationOnDisk(reopened, effect.operationId).state, 'completed');
  assert.equal(effect.result.state, 'unknown');
  assert.deepEqual(counts(reopened.drain()), { ...DRAINED, calls: 1, complete: false });
  assert.deepEqual(reopened.drainBlockers().map(op => op.operationId), [pending.operationId]);
  participants.ledger.finish(pending, { completed: true });
  assert.deepEqual(counts(reopened.drain()), DRAINED);
  assert.deepEqual(reopened.drainBlockers(), []);
  assert.ok(reopened.effects(attachmentId).some(effect => effect.result.error === String(error)));
});

const launchOperations = (f, name) => {
  const memo = f.journal.memos().find(entry => entry.launchName === name);
  return { memo, child: f.journal.operation(memo, 'child'), brief: f.journal.operation(memo, 'brief') };
};

test('should close the child and brief admissions of a failed launch once its launcher is provably dead', async t => {
  const f = launchFixture(t);
  for (const method of ['launch', 'launchAsync']) {
    const launcher = await deadIdentity();
    const request = { name: `fixture-${method}`, workspace: f.directory, prompt: 'fixture brief' };
    let spawns = 0;
    const failed = await f.journal[method](request, enriched => {
      spawns++;
      enriched.launchAuthority.onSpawn(launcher);
      throw new Error('fixture launcher exited 1: the initial prompt did not reach the fixture agent');
    });
    // A proven spawn outranks the bookkeeping failure: the lane is started and
    // the failed settlement is flagged, never rewritten as an unknown launch.
    assert.equal(failed.state, 'started');
    assert.equal(failed.bookkeepingIncomplete, true);
    assert.equal(failed.retrySafe, false);
    assert.deepEqual(counts(f.ledger.drain()), DRAINED, method);

    const { memo, child, brief } = launchOperations(f, request.name);
    // The lane is proven started with its bookkeeping flagged; only the
    // admissions of the dead launcher are closed.
    assert.equal(memo.terminalResult.state, 'started');
    assert.equal(memo.terminalResult.bookkeepingIncomplete, true);
    assert.deepEqual(memo.childProcessIdentity, launcher);
    // The failure stays visible, as a diagnostic beside the proven lane.
    assert.equal(memo.terminalResult.bookkeepingWarning.code, 'launch_bookkeeping_failed');
    for (const operation of [child, brief]) {
      assert.equal(operation.state, 'completed');
      assert.deepEqual(operation.result, { state: 'unknown', reason: 'execution_owner_dead', launchId: memo.launchId });
      assert.equal(f.ledger.effects(f.token.attachmentId).filter(effect => effect.operationId === operation.operationId).length, 1);
    }
    assert.equal(f.ledger.hasPendingForAttachment(f.token.attachmentId), false);
    assert.deepEqual(await f.journal[method](request, () => { spawns++; }), failed);
    assert.equal(spawns, 1);
  }
});

test('should keep a failed launch blocking while its launcher is alive, then close it on reconciliation', async t => {
  const f = launchFixture(t);
  const launcher = await fixtureProcess();
  t.after(() => launcher.stop());
  const request = { name: 'fixture-stuck', workspace: f.directory, prompt: 'fixture brief' };
  await f.journal.launchAsync(request, async enriched => {
    await enriched.launchAuthority.onSpawn(launcher.identity);
    throw new Error('fixture capture failure');
  });
  // A live launcher keeps the incomplete settlement blocking.
  const blocked = { calls: 0, children: 1, briefs: 1, callbacks: 0, effects: 2, complete: false };
  assert.deepEqual(counts(f.ledger.drain()), blocked);
  LaunchJournal.reconcileAll(f.registry, f.ledger);
  assert.deepEqual(counts(f.ledger.drain()), blocked);
  assert.equal(launchOperations(f, request.name).brief.state, 'unknown');

  await launcher.stop();
  LaunchJournal.reconcileAll(f.registry, f.ledger);
  LaunchJournal.reconcileAll(f.registry, f.ledger);
  assert.deepEqual(counts(f.ledger.drain()), DRAINED);
  const { memo, child, brief } = launchOperations(f, request.name);
  // Spawned and settled as started; reconciliation propagated the incomplete
  // bookkeeping and closed the admissions its dead launcher left open.
  assert.equal(memo.state, 'completed');
  assert.equal(memo.terminalResult.state, 'started');
  assert.equal(memo.terminalResult.bookkeepingIncomplete, true);
  for (const operation of [child, brief]) {
    assert.equal(operation.state, 'completed');
    assert.equal(operation.result.reason, 'execution_owner_dead');
  }
});

test('should never close a launch still executing in a live central, even with a dead launcher', async t => {
  const f = launchFixture(t);
  const launcher = await deadIdentity();
  const request = { name: 'fixture-executing', workspace: f.directory, prompt: 'fixture brief' };
  let fail;
  const settled = new Promise((_, reject) => { fail = reject; });
  const launched = f.journal.launchAsync(request, async enriched => {
    await enriched.launchAuthority.onSpawn(launcher);
    return settled;
  });
  while (!f.journal.memos()[0]?.childProcessIdentity) await new Promise(resolve => setTimeout(resolve, 5));
  // The launcher exited, but this central still holds the unpersisted reply.
  LaunchJournal.reconcileAll(f.registry, f.ledger);
  assert.deepEqual(counts(f.ledger.drain()), { calls: 0, children: 1, briefs: 1, callbacks: 0, effects: 0, complete: false });
  assert.equal(launchOperations(f, request.name).child.state, 'pending');

  fail(new Error('fixture launcher exited 2'));
  assert.equal((await launched).state, 'started');
  assert.deepEqual(counts(f.ledger.drain()), DRAINED);
});

test('should let the central drain complete after a failed h2a_run launch', async t => {
  const directory = stateDirectory(t, 'central');
  const state = join(directory, 'state');
  fs.mkdirSync(state, { mode: 0o700 });
  const participants = new Participants({ directory: state, root: directory,
    marker: { ...marker(), pid: process.pid, processIdentity: currentIdentity() } });
  const attachment = participants.attach('fixture-attachment', { workspace: directory });
  const launcher = await deadIdentity();
  const result = await attachment.executeLaunchAsync({ name: 'fixture-vibe', workspace: directory, prompt: 'fixture brief' }, async enriched => {
    await enriched.launchAuthority.onSpawn(launcher);
    throw new Error('fixture launcher exited 2: headless start refused');
  });
  assert.equal(result.state, 'started');
  assert.equal(result.bookkeepingIncomplete, true);
  assert.deepEqual(counts(participants.drain()), DRAINED);
  assert.deepEqual(counts(await participants.drainAsync({ nonBlocking: true })), DRAINED);
  assert.equal(participants.ledger.hasPendingForAttachment('fixture-attachment'), false);
});

test('should still close a completed memo with incomplete bookkeeping once its launcher dies', async t => {
  const f = launchFixture(t);
  const launcher = await fixtureProcess();
  t.after(() => launcher.stop());
  const request = { name: 'fixture-completed', workspace: f.directory, prompt: 'fixture brief' };
  const failed = await f.journal.launchAsync(request, async enriched => {
    await enriched.launchAuthority.onSpawn(launcher.identity);
    throw new Error('fixture capture failure');
  });
  assert.equal(failed.state, 'started');
  const memoPath = f.journal.path(request.name);
  const persisted = () => readState(memoPath, 'launchMemo').value;
  assert.equal(persisted().state, 'completed');

  // The projection must be durable: a later reconciliation only reads the memo.
  // The closed memo schema keeps the fact nested in the terminal.
  assert.equal(persisted().bookkeepingIncomplete, undefined);
  assert.equal(persisted().terminalResult.bookkeepingIncomplete, true);
  // A live launcher keeps the admissions blocking, and replays settle nothing.
  LaunchJournal.reconcileAll(f.registry, f.ledger);
  assert.deepEqual(counts(f.ledger.drain()), { calls: 0, children: 1, briefs: 1, callbacks: 0, effects: 2, complete: false });
  assert.equal(persisted().revision, readState(memoPath, 'launchMemo').value.revision);

  // Once it dies the drain must still reach complete, as it did for `unknown`.
  await launcher.stop();
  LaunchJournal.reconcileAll(f.registry, f.ledger);
  assert.deepEqual(counts(f.ledger.drain()), DRAINED);
  const { memo, child, brief } = launchOperations(f, request.name);
  assert.equal(memo.terminalResult.state, 'started');
  assert.equal(memo.terminalResult.bookkeepingIncomplete, true);
  for (const operation of [child, brief]) {
    assert.equal(operation.state, 'completed');
    assert.equal(operation.result.reason, 'execution_owner_dead');
  }
});

test('field case (#941): a wake settled unknown by execution_owner_dead never blocks a reopened ledger', async t => {
  const directory = stateDirectory(t, 'settled-field');
  const deadOwner = await deadIdentity();
  // The old central admits the stuck wake, and the swap drain settles it
  // terminally unknown because its execution owner is proven dead.
  const oldCentral = open(directory, deadOwner);
  const token = oldCentral.registry.claim({ attachmentId: 'old-central', presenceSessionId: 'old-session', expectedInstance: 'old-instance' });
  const wake = oldCentral.ledger.begin(token, 'wake:fixture:4399', 'wake');
  assert.deepEqual(counts(oldCentral.ledger.drain()), DRAINED);
  const settled = operationOnDisk(oldCentral.ledger, wake.operationId);
  assert.equal(settled.state, 'unknown');
  assert.deepEqual(settled.result, { state: 'unknown', reason: 'execution_owner_dead' });
  // A second terminal settlement whose owner liveness cannot be decided from
  // here (foreign machine): the durable settlement alone must carry it, so a
  // later liveness verdict of unknown can never resurrect it as a blocker.
  assert.equal(liveness(foreignIdentity), 'unknown');
  const foreign = open(directory, foreignIdentity);
  const foreignToken = foreign.registry.claim({ attachmentId: 'foreign-central', presenceSessionId: 'foreign-session', expectedInstance: 'foreign-instance' });
  const foreignWake = foreign.ledger.begin(foreignToken, 'wake:fixture:foreign', 'wake');
  foreign.ledger.finish(foreignWake, { state: 'unknown', reason: 'execution_owner_dead' }, true);

  // The successor central reopens the ledger after a restart. Before any
  // drain runs, status must not list either settled wake as a live blocker.
  const reopened = open(directory, currentIdentity()).ledger;
  assert.deepEqual(reopened.drainBlockers(), []);
  assert.deepEqual(counts(reopened.drain()), DRAINED);
  assert.deepEqual(reopened.drainBlockers(), []);
  assert.equal(reopened.hasPendingForAttachment('old-central'), false);
  assert.equal(reopened.hasPendingForAttachment('foreign-central'), false);
  assert.deepEqual(reopened.pendingOperationIdsForAttachment('old-central'), []);
  // The durable record stays honest: unknown, never delivered.
  for (const operationId of [wake.operationId, foreignWake.operationId]) {
    const op = operationOnDisk(reopened, operationId);
    assert.equal(op.state, 'unknown');
    assert.equal(op.result.reason, 'execution_owner_dead');
    assert.notEqual(op.result.state, 'delivered');
  }
  // Reading a settled operation back must not resurrect it as a blocker.
  assert.equal(reopened.getOperation(wake.operationId)?.state, 'unknown');
  assert.equal(reopened.getOperation(foreignWake.operationId)?.result.reason, 'execution_owner_dead');
  assert.deepEqual(reopened.drainBlockers(), []);
  assert.deepEqual(counts(reopened.drain()), DRAINED);
});

test('a pending operation of a dead previous pid shows owner-dead in status (#941)', async t => {
  const directory = stateDirectory(t, 'pending-dead');
  const deadOwner = await deadIdentity();
  const previous = open(directory, deadOwner);
  const token = previous.registry.claim({ attachmentId: 'prev-central', presenceSessionId: 'prev-session', expectedInstance: 'prev-instance' });
  const wake = previous.ledger.begin(token, 'wake:fixture:4400', 'wake');
  const child = previous.ledger.begin(token, 'fixture-launch-x:child', 'child');
  const lost = previous.ledger.begin(token, 'wake:fixture:lost', 'wake');
  previous.ledger.finish(lost, { state: 'unknown', error: 'fixture wake lost' }, true);

  // The successor reopens the ledger before any drain: status must present
  // the dead owner's work as owner-dead residue, not as a live wait.
  const reopened = open(directory, currentIdentity()).ledger;
  const blockers = reopened.drainBlockers();
  assert.deepEqual(blockers.map(op => op.operationId).sort(), [wake.operationId, child.operationId, lost.operationId].sort());
  const byId = Object.fromEntries(blockers.map(op => [op.operationId, op]));
  for (const operationId of [wake.operationId, child.operationId]) {
    assert.equal(byId[operationId].ownerLiveness, 'dead', operationId);
    assert.equal(byId[operationId].ownerDead, true, operationId);
    assert.equal(byId[operationId].settlesAtNextDrain, true, operationId);
    assert.equal(byId[operationId].settlementReason, null, operationId);
    assert.equal(byId[operationId].effectUnknown, false, operationId);
  }
  // A non-terminal unknown settlement names its reason; with a dead owner it
  // still settles (is released) at the next drain.
  assert.equal(byId[lost.operationId].settlementReason, 'fixture wake lost');
  assert.equal(byId[lost.operationId].ownerLiveness, 'dead');
  assert.equal(byId[lost.operationId].effectUnknown, true);

  // The next drain settles the pending work unknown; nothing is delivered.
  assert.deepEqual(counts(reopened.drain()), DRAINED);
  assert.deepEqual(reopened.drainBlockers(), []);
  for (const operationId of [wake.operationId, child.operationId]) {
    const op = operationOnDisk(reopened, operationId);
    assert.equal(op.state, 'unknown');
    assert.deepEqual(op.result, { state: 'unknown', reason: 'execution_owner_dead' });
  }
  assert.equal(operationOnDisk(reopened, lost.operationId).result.error, 'fixture wake lost');

  // Contrast: a live owner's pending work is a live wait, with its liveness
  // and (absent) settlement reason exposed as such.
  const liveDirectory = stateDirectory(t, 'pending-alive');
  const live = await fixtureProcess();
  t.after(() => live.stop());
  const livePrevious = open(liveDirectory, live.identity);
  const liveToken = livePrevious.registry.claim({ attachmentId: 'live-central', presenceSessionId: 'live-session', expectedInstance: 'live-instance' });
  const liveWake = livePrevious.ledger.begin(liveToken, 'wake:fixture:live', 'wake');
  const liveBlocker = open(liveDirectory, currentIdentity()).ledger.drainBlockers()
    .find(op => op.operationId === liveWake.operationId);
  assert.ok(liveBlocker);
  assert.equal(liveBlocker.ownerLiveness, 'alive');
  assert.equal(liveBlocker.ownerDead, false);
  assert.equal(liveBlocker.settlesAtNextDrain, false);
  assert.equal(liveBlocker.settlementReason, null);
});
