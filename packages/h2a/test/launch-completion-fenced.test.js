import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { marker } from './helpers/mh-l0-fixtures.js';
import { Participants } from '../dist/runtime/handover/participants.js';
import { createH2aRunLauncher } from '../dist/runtime/mcp/agent-launch.js';
import { currentIdentity } from '../dist/runtime/handover/admission.js';

// The live central died of an operation_fenced thrown by the launch-completion
// callback on the FAILURE path of a launch whose operation was fenced meanwhile:
// nothing caught it, so the process exited and every session lost the central.

function stateDirectory(t, name) {
  const directory = fs.mkdtempSync(join(tmpdir(), `launch-completion-fenced-${name}-`));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Records every rejection/exception that would otherwise kill the process. */
function crashWatch(t) {
  const crashes = [];
  const record = event => error => crashes.push({ event, error });
  const onRejection = record('unhandledRejection');
  const onException = record('uncaughtException');
  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onException);
  t.after(() => {
    process.removeListener('unhandledRejection', onRejection);
    process.removeListener('uncaughtException', onException);
  });
  return crashes;
}

function centralFixture(t, name) {
  const root = stateDirectory(t, name);
  const state = join(root, 'state');
  fs.mkdirSync(state, { mode: 0o700 });
  const participants = new Participants({ directory: state, root,
    marker: { ...marker(), pid: process.pid, processIdentity: currentIdentity() } });
  const attachment = participants.attach('fixture-attachment', { workspace: root });
  // A fenced operation leaves no launch memo behind: its journal is gone.
  const fence = () => {
    for (const [attachmentId, memos] of participants.registry.launchesByAttachment) {
      participants.registry.launchesByAttachment.set(attachmentId, new Map(memos.clear()));
    }
  };
  // Delegated launches are the only ones that complete a launch participant.
  const request = (launchName, prompt) => ({ name: launchName, workspace: root, prompt,
    delegation: { delegationId: 'fixture-delegation' } });
  return { root, participants, attachment, fence, request };
}

test('should not crash the central when completing a FAILED launch whose operation is fenced', async t => {
  const crashes = crashWatch(t);
  const { attachment, fence, request } = centralFixture(t, 'failed');
  const launch = createH2aRunLauncher(async () => {
    throw new Error('fixture launcher exited 1: headless start refused');
  }, 49_000, (launched, result) => {
    fence();
    return attachment.completeLaunchAsync(launched, result);
  });

  const result = await launch(request('fixture-failed', 'fixture brief'));
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.deepEqual(crashes, [], 'no unhandled rejection or uncaught exception may reach the process');
  assert.equal(result.state, 'unknown');
  // The original launch failure stays the reported cause; the fenced completion is typed.
  assert.match(result.error, /headless start refused/);
  assert.match(result.completionError, /^operation_fenced$/);
  assert.equal(result.launchFenced, true);
  assert.equal(result.retrySafe, false);
});

test('should not crash the central when completing a STARTED launch whose operation is fenced', async t => {
  const crashes = crashWatch(t);
  const { attachment, fence, request } = centralFixture(t, 'started');
  const credential = { atRestBytes: 0, oneShotGrant: 'fixture-grant', oneShotGrantLength: 16 };
  const launch = createH2aRunLauncher(async () => ({ ok: true, state: 'started', credential }), 49_000, (launched, result) => {
    fence();
    return attachment.completeLaunchAsync(launched, result);
  });

  const result = await launch(request('fixture-started', 'fixture brief'));
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.deepEqual(crashes, [], 'no unhandled rejection or uncaught exception may reach the process');
  // A proven start is never rewritten into an unproven one.
  assert.equal(result.state, 'started');
  assert.equal(result.launchFenced, true);
  assert.doesNotMatch(result.error ?? '', /fixture-grant/);
});
