import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { marker } from './helpers/mh-l0-fixtures.js';
import { AttachmentParticipant, Participants } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/participants';
import { createH2aRunLauncher } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/agent-launch';
import { createMcpRunExecutor, createMcpServer } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/server';
import { OnboardingLaunchError } from '../../h2a-runtime/dist/onboarding-core.js';
import { currentIdentity } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission';
import { MutationLockUnavailableError } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/mutation';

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
  // A fenced operation leaves no launch memo behind: its journal is gone from
  // disk, so the next registry sync cannot resurrect it.
  const fence = () => {
    for (const file of fs.readdirSync(state)) {
      if (/^(launch-[0-9a-f]{64}|launch-location-[0-9a-f-]+)[.]json$/.test(file)) {
        fs.rmSync(join(state, file), { force: true });
      }
    }
    participants.registry.launchesByAttachment.clear();
  };
  // Delegated launches are the only ones that complete a launch participant.
  const request = (launchName, prompt) => ({ name: launchName, workspace: root, prompt,
    delegation: { delegationId: 'fixture-delegation' } });
  // A valid spawn receipt leaves a real launch memo behind, which the fence
  // below then removes mid-flight. The fixture does not spawn a child, so the
  // recorded identity is this process's own (a complete frame, pid included).
  const launchedGuest = () => ({ ...currentIdentity(), startTime: currentIdentity().startTime ?? 0 });
  return { root, state, participants, attachment, fence, request, launchedGuest };
}

for (const method of ['executeLaunch', 'executeLaunchAsync']) {
  test(`typedTrustRefusalSettlesBothAdmissionsWithoutSpawn (${method})`, async t => {
    const { root, attachment, participants } = centralFixture(t, 'untrusted');
    const workspace = join(root, 'workspace');
    const env = { HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'data') };
    for (const dir of [workspace, ...Object.values(env)]) fs.mkdirSync(dir, { mode: 0o700 });
    const request = { name: 'fixture-agy', profile: 'agy', workspace, prompt: 'fixture brief', headless: true };
    const execute = createMcpRunExecutor(root, env);
    const onSpawn = t.mock.fn();
    const result = await attachment[method](request, enriched =>
      execute({ ...enriched, launchAuthority: { ...enriched.launchAuthority, onSpawn } }));
    assert.equal(onSpawn.mock.callCount(), 0);
    assert.equal(result.state, 'not-started', result.error);
    const { hint, ...failure } = result;
    assert.match(hint, /owner terminal/);
    assert.deepEqual(failure, {
      kind: 'h2a.run.failure', version: 1, state: 'not-started', phase: 'onboarding',
      code: 'cli-workspace-not-trusted', error: `agy does not trust workspace ${fs.realpathSync(workspace)}`,
      launchId: request.name, creationAttempted: false, retrySafe: true, prompt: { delivered: false },
    });
    const [memo] = attachment.launches.memos();
    assert.equal(memo.state, 'completed');
    assert.equal(memo.retrySafe, true);
    assert.equal(memo.childProcessIdentity, null);
    assert.equal(memo.briefReceipt, null);
    for (const kind of ['child', 'brief']) {
      const op = attachment.launches.operation(memo, kind);
      assert.equal(op.state, 'completed');
      assert.deepEqual(op.result, result);
    }
    assert.deepEqual(participants.ledger.drainBlockers(), []);
    assert.deepEqual(await attachment[method](request, () => assert.fail('replayed refusal')), result);
  });

  test(`lookalikeErrorAfterPossibleSpawnRemainsUnknown (${method})`, async t => {
    const { root, attachment, participants } = centralFixture(t, 'possible-spawn');
    const request = { name: 'fixture-agy', profile: 'agy', workspace: root, prompt: 'fixture brief' };
    const error = new OnboardingLaunchError({ code: 'cli-workspace-not-trusted', phase: 'onboarding',
      message: 'agy does not trust workspace fixture' });
    const lookalike = Object.assign(new Error(error.message), error, { toRunFailure: error.toRunFailure });
    // The same shape must escape even when it comes from inside preflight.
    const execute = createMcpRunExecutor(root, { get HOME() { throw lookalike; } });
    await assert.rejects(execute(request), cause => cause === lookalike);
    const result = await attachment[method](request, async ({ launchAuthority }) => {
      await launchAuthority.onSpawn(currentIdentity(), true);
      throw lookalike;
    });
    const [memo] = attachment.launches.memos();
    assert.deepEqual(result, { state: 'unknown', launchId: memo.launchId, retrySafe: false, error: String(error) });
    assert.equal(memo.state, 'unknown');
    assert.equal(memo.retrySafe, false);
    assert.deepEqual(memo.childProcessIdentity, currentIdentity());
    for (const kind of ['child', 'brief']) assert.equal(attachment.launches.operation(memo, kind).state, 'unknown');
    assert.equal(participants.ledger.drainBlockers().length, 2);
  });
}

for (const stage of ['launch completion', 'call finish']) {
  test(`should report the same started lane after a mutation lock refusal at ${stage}`, async t => {
    const { root, attachment, participants } = centralFixture(t, `lock-${stage.replace(' ', '-')}`);
    const originalFinish = attachment.finishAsync.bind(attachment);
    const refuse = () => { throw new MutationLockUnavailableError({ status: 1 }); };
    let spawns = 0;
    let refused = false;
    if (stage === 'call finish') {
      attachment.finishAsync = async (...args) => {
        if (spawns === 1 && !refused) {
          refused = true;
          refuse();
        }
        return originalFinish(...args);
      };
    } else {
      attachment.completeLaunchAsync = async () => refuse();
    }
    const session = { pid: process.pid, tmuxSession: 'fixture-exact' };
    const server = createMcpServer({ root, workspaceRoot: root, participant: attachment,
      runExecutor: async () => {
        spawns += 1;
        return { ok: true, state: 'started', session };
      } });
    const args = { name: 'fixture-exact', prompt: 'fixture brief', workspace: root, profile: 'codex', background: true };
    const first = await server.callTool('h2a_run', args);
    if (stage === 'call finish') {
      assert.equal(participants.pendingFinishes.length, 1);
      assert.equal(participants.pendingFinishes[0].unknown, false);
      await participants.flushPendingFinishesAsync();
      assert.equal(participants.pendingFinishes.length, 0);
    } else {
      assert.equal(first.completionError, 'mutation_lock_unavailable');
    }
    const second = await server.callTool('h2a_run', args);
    assert.equal(spawns, 1);
    assert.deepEqual(second, first);
    assert.equal(first.state, 'started');
    assert.equal(first.error, undefined);
    assert.deepEqual(first.session, session);
  });
}

test('should preserve a synchronous started result without onSpawn when the finish lock is refused', t => {
  const { root, attachment, participants, request } = centralFixture(t, 'sync-finish');
  const args = request('sync-finish', 'fixture brief');
  const originalLock = participants.registry.withLock.bind(participants.registry);
  let refused = false;
  const started = { ok: true, state: 'started', launchName: args.name, workspace: root };
  const result = attachment.executeLaunch(args, () => {
    participants.registry.withLock = () => {
      participants.registry.withLock = originalLock;
      refused = true;
      throw new MutationLockUnavailableError({ status: 1 });
    };
    return started;
  });
  assert.equal(refused, true);
  assert.deepEqual(result, { ...started, bookkeepingIncomplete: true,
    bookkeepingWarning: { code: 'mutation_lock_unavailable' } });
});

test('should execute simultaneous identical calls once and replay after server reconstruction', async t => {
  const { root, attachment } = centralFixture(t, 'concurrent-replay');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const args = { name: 'concurrent', prompt: 'fixture brief', workspace: root, profile: 'codex', background: true };
  const started = { ok: true, state: 'started', session: { pid: process.pid, tmuxSession: 'fixture-concurrent' } };
  let executions = 0;
  const options = { root, workspaceRoot: root, participant: attachment, runExecutor: async () => {
    executions++;
    entered.resolve();
    await release.promise;
    return started;
  } };
  const server = createMcpServer(options);
  const first = server.callTool('h2a_run', args);
  try {
    await Promise.race([entered.promise, first.then(result => assert.fail(JSON.stringify(result)))]);
    assert.deepEqual(await server.callTool('h2a_run', args), {
      state: 'launching', launchId: args.name, retrySafe: false,
    });
    assert.equal(executions, 1);
  } finally { release.resolve(); }
  assert.deepEqual(await first, started);
  assert.deepEqual(await createMcpServer(options).callTool('h2a_run', args), started);
  assert.equal(executions, 1);
});

test('should persist a token-bound started receipt on replay after a server loses its terminal memo write', async t => {
  const { root, state, attachment, participants } = centralFixture(t, 'durable-receipt');
  const args = { name: 'durable-receipt', prompt: 'fixture brief', workspace: root, profile: 'codex', background: true };
  const directory = join(root, '.h2a', 'runs', args.name);
  const receipt = join(directory, 'launch.json');
  let executions = 0, token;
  const options = { root, workspaceRoot: root, runExecutor: async ({ launchAuthority }) => {
    executions++;
    token = launchAuthority.token;
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(receipt, JSON.stringify({ state: 'started', token }));
    const originalLock = participants.registry.withLockAsync.bind(participants.registry);
    participants.registry.withLockAsync = async () => {
      participants.registry.withLockAsync = originalLock;
      throw new MutationLockUnavailableError({ status: 1 });
    };
    return { ok: true, state: 'started' };
  } };
  const first = await createMcpServer({ ...options, participant: attachment }).callTool('h2a_run', args);
  assert.equal(first.state, 'started');
  assert.equal(first.bookkeepingWarning.code, 'mutation_lock_unavailable');
  const reconstruct = () => {
    const manager = new Participants({ directory: state, root, marker: participants.marker });
    const participant = new AttachmentParticipant(manager, attachment.token, { workspace: root });
    return { participant, server: createMcpServer({ ...options, participant }) };
  };
  fs.writeFileSync(receipt, JSON.stringify({ state: 'started', token: 'foreign' }));
  assert.equal((await reconstruct().server.callTool('h2a_run', args)).state, 'launching');
  fs.writeFileSync(receipt, JSON.stringify({ state: 'started', token }));
  const restarted = reconstruct();
  const recovered = await restarted.server.callTool('h2a_run', args);
  assert.equal(recovered.state, 'started');
  assert.equal(recovered.launchName, args.name);
  assert.equal(recovered.workspace, root);
  assert.equal(recovered.retrySafe, false);
  const [memo] = restarted.participant.launches.memos();
  assert.equal(recovered.launchId, memo.launchId);
  assert.equal(memo.briefReceipt, null);
  assert.equal(restarted.participant.launches.operation(memo, 'brief').state, 'pending');
  fs.unlinkSync(receipt);
  assert.deepEqual(await reconstruct().server.callTool('h2a_run', args), recovered);
  assert.equal(executions, 1);
});

test('should report an unknown lane when only the launcher process was observed', async t => {
  const { root, attachment, launchedGuest } = centralFixture(t, 'launcher-only');
  let executions = 0;
  const server = createMcpServer({ root, workspaceRoot: root, participant: attachment,
    runExecutor: async ({ launchAuthority }) => {
      executions += 1;
      await launchAuthority.onSpawn(launchedGuest(), true);
      throw new Error('fixture CLI response lost');
    } });
  const args = { name: 'fixture-launcher', prompt: 'fixture brief', workspace: root, profile: 'codex', background: true };
  const first = await server.callTool('h2a_run', args);
  assert.equal(first.state, 'unknown');
  assert.equal(first.workspace, root);
  assert.match(first.check, /h2a_workspace_lanes/);
  assert.deepEqual(await server.callTool('h2a_run', args), first);
  assert.equal(executions, 1);
});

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
  assert.equal(result.completionError, 'operation_fenced');
  assert.equal(result.ok, true);
  assert.equal(result.error, undefined);
  assert.doesNotMatch(JSON.stringify(result), /fixture-grant/);
});

test('should report a synchronously throwing completion and keep the typed failure', async t => {
  const crashes = crashWatch(t);
  const { root, request } = centralFixture(t, 'sync-throw');
  const credential = { atRestBytes: 0, oneShotGrant: 'fixture-grant', oneShotGrantLength: 16 };
  const launch = createH2aRunLauncher(async () => ({ ok: true, state: 'started', credential }), 49_000, () => {
    throw Object.assign(new Error('operation fenced while completing'), { code: 'operation_fenced' });
  });

  const result = await launch(request('fixture-sync-throw', 'fixture brief'));
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.deepEqual(crashes, []);
  // A proven start is not rewritten; the completion failure is typed beside it.
  assert.equal(result.state, 'started');
  assert.equal(result.launchFenced, true);
  assert.equal(result.completionError, 'operation_fenced');
  assert.equal(result.launchCompleted, false);
  assert.doesNotMatch(JSON.stringify(result), /fixture-grant/);
  assert.ok(root);
});

test('should never leak the credential nor lose the failure on an idempotent re-poll', async t => {
  const crashes = crashWatch(t);
  const { attachment, fence, request } = centralFixture(t, 're-poll');
  const credential = { atRestBytes: 0, oneShotGrant: 'fixture-grant', oneShotGrantLength: 16 };
  let executions = 0;
  const launch = createH2aRunLauncher(async () => {
    executions += 1;
    return { ok: true, state: 'started', credential };
  }, 49_000, (launched, result) => {
    fence();
    return attachment.completeLaunchAsync(launched, result);
  });

  const first = await launch(request('fixture-re-poll', 'fixture brief'));
  // A later poll of the same launch must read the TYPED failure, not the raw
  // start receipt that still carries the one-shot grant.
  const second = await launch(request('fixture-re-poll', 'fixture brief'));
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.deepEqual(crashes, []);
  assert.equal(executions, 1, 'an idempotent poll never launches again');
  for (const [label, result] of [['first', first], ['second', second]]) {
    assert.equal(result.state, 'started', label);
    assert.equal(result.launchFenced, true, label);
    assert.equal(result.completionError, 'operation_fenced', label);
    assert.equal(result.credential, undefined, `${label}: the one-shot grant never comes back`);
    assert.doesNotMatch(JSON.stringify(result), /fixture-grant/, label);
  }
  assert.deepEqual(second, first);
});

test('should record a late completion failure after the response budget expired', async t => {
  const crashes = crashWatch(t);
  const { request } = centralFixture(t, 'budget');
  const credential = { atRestBytes: 0, oneShotGrant: 'fixture-grant', oneShotGrantLength: 16 };
  const launch = createH2aRunLauncher(() => ({ ok: true, state: 'started', credential }), 49_000, () =>
    new Promise((_resolve, reject) => setTimeout(() =>
      reject(Object.assign(new Error('operation fenced late'), { code: 'operation_fenced' })), 120)));

  // The server answered before the completion settled; the late failure must
  // still reach the registry instead of being dropped as an orphan rejection.
  const later = await launch(request('fixture-budget', 'fixture brief'));
  assert.deepEqual(crashes, []);
  assert.equal(later.state, 'started');
  assert.equal(later.launchFenced, true);
  assert.equal(later.completionError, 'operation_fenced');
  assert.equal(later.credential, undefined);

  // A launch whose completion never settles is answered by the budget with the
  // still-in-flight entry, and that entry never carries the credential.
  const stalled = createH2aRunLauncher(() => ({ ok: true, state: 'started', credential }), 20,
    () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error('never completes')), 300)));
  const early = await stalled(request('fixture-budget-b', 'fixture brief'));
  assert.equal(early.state, 'launching');
  assert.equal(early.credential, undefined);
  assert.doesNotMatch(JSON.stringify(early), /fixture-grant/);
});

test('should survive a fenced failed launch through createMcpServer and stay answerable', async t => {
  const crashes = crashWatch(t);
  const { root, attachment, fence, launchedGuest } = centralFixture(t, 'server');
  const logged = [];
  const participant = Object.assign(Object.create(attachment), {
    executeLaunchAsync: (request, execute) => attachment.executeLaunchAsync(request, async enriched => {
      await enriched.launchAuthority.onSpawn(launchedGuest());
      return execute(enriched);
    }),
    completeLaunchAsync: (request, result) => {
      if (request.name === 'fixture-fenced') fence();
      return attachment.completeLaunchAsync(request, result, () => {});
    },
  });
  const server = createMcpServer({ root, workspaceRoot: root, participant,
    runExecutor: async () => { throw new Error('fixture launcher exited 1: headless start refused'); },
    delegationContext: () => ({ delegationId: 'fixture-delegation' }),
    onCompletionError: info => logged.push(info) });

  // In-process callTool answers the structured result; only the transport
  // wraps it into a text content frame.
  const fenced = await server.callTool('h2a_run',
    { name: 'fixture-fenced', prompt: 'fixture brief secret', workspace: root,
      profile: 'codex', background: true });
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.deepEqual(crashes, [], 'no unhandled rejection or uncaught exception may reach the process');
  // The launcher spawned before it failed, so the proven lane outranks the
  // error: reporting `unknown` here invited a second writer for a live child.
  assert.equal(fenced.state, 'started');
  assert.equal(fenced.launchName, 'fixture-fenced');
  assert.equal(fenced.workspace, fs.realpathSync(root));
  assert.equal(fenced.error, undefined);
  assert.ok(fenced.bookkeepingWarning ?? fenced.error, 'the failure stays visible beside the lane');
  assert.equal(fenced.completionError, 'operation_fenced');
  assert.equal(fenced.launchFenced, true);
  // The sanitized diagnostic names the launch and the cause, nothing secret.
  assert.equal(logged.length, 1);
  assert.deepEqual(Object.keys(logged[0]).sort(), ['cause', 'fenced', 'launchId']);
  assert.equal(logged[0].launchId, 'fixture-fenced');
  assert.equal(logged[0].fenced, true);
  assert.match(logged[0].cause, /operation_fenced/);
  assert.doesNotMatch(JSON.stringify(logged[0]), /prompt|credential|fixture brief/);

  // The same server keeps serving: a later launch still answers.
  const next = await server.callTool('h2a_run',
    { name: 'fixture-after', prompt: 'fixture brief', workspace: root,
      profile: 'codex', background: true });
  assert.equal(next.state, 'started');
  // A proven lane carries the failure as a warning, never as a refusal.
  assert.equal(next.error, undefined);
  assert.equal(typeof next.bookkeepingWarning?.code, 'string');
  const status = await server.callTool('h2a_identity_status', {});
  assert.equal(status.error, undefined);
  assert.match(status.content[0].text, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('should keep a fenced launch terminal when the completion bookkeeping itself rejects', async t => {
  const crashes = crashWatch(t);
  const { request } = centralFixture(t, 'bookkeeping');
  const launch = createH2aRunLauncher(async () => ({ ok: true, state: 'started' }), 49_000, () => {
    throw Object.assign(new Error('completion bookkeeping blew up'), { code: 'operation_fenced' });
  });

  const result = await launch(request('fixture-bookkeeping', 'fixture brief'));
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.deepEqual(crashes, []);
  assert.equal(result.state, 'started');
  assert.equal(result.launchCompleted, false);
  assert.equal(result.completionError, 'operation_fenced');
  assert.equal(result.launchFenced, true);
});
