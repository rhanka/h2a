import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {OwnershipRegistry,OperationLedger,MAX_RETAINED_TERMINAL_PER_FAMILY} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/ownership';
import {LaunchJournal} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/launch-memo';
import {Participants} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/participants';
import {currentIdentity,observeProcess,ownerLiveness} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission';
import {readState,replaceState} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state';
import {identity,marker} from './helpers/mh-l0-fixtures.js';

function fixture(){
 const directory=fs.mkdtempSync(join(tmpdir(),'mh-l4-launch-'));
 const registry=new OwnershipRegistry({directory,generation:marker().generation,processIdentity:identity});
 const token=registry.claim({attachmentId:'a',presenceSessionId:'s',expectedInstance:'i'}),ledger=new OperationLedger(registry);
 return {directory,registry,token,ledger,journal:new LaunchJournal({registry,token,ledger,root:directory})};
}

function writeStartedReceipt(request, launchAuthority) {
  const directory = join(request.workspace, '.h2a', 'runs', request.name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(join(directory, 'launch.json'), JSON.stringify({ state: 'started', token: launchAuthority.token }));
}

/** A real process that has really exited, recorded with its start time. */
async function deadIdentity() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  const { startTime } = observeProcess(child.pid);
  const value = { ...currentIdentity(), pid: child.pid, startTime };
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  assert.equal(ownerLiveness({ processIdentity: value }, currentIdentity()), 'dead');
  return value;
}

test('should reserve before spawn, conflict on arguments and drain child/brief after a launching reply',async()=>{
 const f=fixture();
 try {
  const request={name:'worker',workspace:f.directory,prompt:'brief'}, original={...request};let spawns=0,release;
  const pending=new Promise(r=>{release=r;});
  const launched=f.journal.launch(request,async enriched=>{
   spawns++; assert.equal(f.journal.memos()[0].state,'launching');
   assert.ok(enriched.launchAuthority.token); enriched.launchAuthority.onSpawn(identity);
   await pending; return {state:'started',ok:true,prompt:{delivered:true}};
  });
  assert.equal((await f.journal.launch(original,()=>{spawns++;})).state,'launching');
  assert.throws(()=>f.journal.launch({...request,prompt:'other'},()=>{}),/launch_arguments_conflict/);
  assert.equal(f.ledger.drain().children,1);assert.equal(f.ledger.drain().briefs,1);
  f.registry.freeze(f.token,'h');
  release(); const result=await launched;
  assert.equal(result.state,'started'); assert.equal(spawns,1);
  assert.equal(f.ledger.drain().complete,true);
  assert.equal(f.journal.memos()[0].briefReceipt.delivered,true);
  const restarted=new LaunchJournal({registry:f.registry,token:f.token,ledger:f.ledger,root:f.directory});
  assert.deepEqual(await restarted.launch(original,()=>{spawns++;}),result);
  assert.equal(spawns,1);
 }finally{fs.rmSync(f.directory,{recursive:true,force:true});}
});

test('should reconcile token-bound existing launch.json without a second spawn or brief',async()=>{
 const f=fixture();
 try {
  const request={name:'worker',workspace:f.directory,prompt:'brief'};let token,spawns=0;
  const result=await f.journal.launch(request,async enriched=>{spawns++;token=enriched.launchAuthority.token;enriched.launchAuthority.onSpawn(identity);throw new Error('spawn ACK lost');});
  // The child spawned before the ACK was lost: the lane is started, and only
  // the post-spawn bookkeeping is flagged as incomplete. A  receipt
  // alone is not a brief-delivery receipt.
  assert.equal(result.state,'started');assert.equal(result.bookkeepingIncomplete,true);
  assert.equal(f.ledger.drain().complete,false);
  const receipt=join(f.directory,'.h2a','runs','worker','launch.json');fs.mkdirSync(join(receipt,'..'),{recursive:true});
  fs.writeFileSync(receipt,JSON.stringify({token:'foreign',state:'started',ownership:{}}));
  assert.equal(f.journal.reconcile(request).state,'started');
  fs.writeFileSync(receipt,JSON.stringify({token,state:'started',ownership:{host:'native',sessions:[]}}));
  const recovered=f.journal.reconcile(request);
  assert.equal(recovered.state,'started'); // started alone is not a brief-delivery receipt.
  assert.equal(recovered.bookkeepingIncomplete,true);
  assert.equal(f.journal.memos()[0].briefReceipt,null);
  assert.equal((await f.journal.launch(request,()=>{spawns++;})).state,'started');assert.equal(spawns,1);
  fs.writeFileSync(receipt,JSON.stringify({token,state:'stopped',ownership:{host:'native',sessions:[]}}));
  // The settled terminal is the launch reply: a later receipt never rewrites
  // it, so the replay answers the recorded `started` with its flag.
  assert.equal(f.journal.reconcile(request).state,'started');
  assert.equal(f.journal.reconcile(request).bookkeepingIncomplete,true);
  assert.equal((await f.journal.launch(request,()=>{spawns++;})).state,'started');assert.equal(spawns,1);
 }finally{fs.rmSync(f.directory,{recursive:true,force:true});}
});

test('should retain an unconfirmed PID rollback when the guard receipt claims stopped', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.directory, { recursive: true, force: true }));
  const request = { name: 'worker', workspace: f.directory, prompt: 'fixture brief' };
  const failure = { kind: 'h2a.run.failure', version: 1, launchId: request.name, state: 'unknown',
    code: 'launch-pid-unverified', stopped: false, retrySafe: false, prompt: { delivered: false } };
  const result = await f.journal.launchAsync(request, async ({ launchAuthority }) => {
    const directory = join(request.workspace, '.h2a', 'runs', request.name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(join(directory, 'launch.json'), JSON.stringify({ state: 'stopped', token: launchAuthority.token }));
    return failure;
  });
  assert.deepEqual(result, failure);
  assert.deepEqual(f.journal.reconcile(request), failure);
});

test('should normalize a stopped guard receipt on recovery with structured facts only', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.directory, { recursive: true, force: true }));
  const secret = 'FAKE-SECRET-TOKEN-873', brief = 'FAKE-BRIEF-TEXT-873';
  const request = { name: 'worker', workspace: f.directory, prompt: brief };
  await f.journal.launchAsync(request, async ({ launchAuthority }) => {
    const directory = join(request.workspace, '.h2a', 'runs', request.name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(join(directory, 'launch.json'), JSON.stringify({ state: 'stopped', token: launchAuthority.token,
      reason: { process: 'launcher', code: 'launcher-disconnected', detail: secret, output: brief },
      nativeExits: [{ process: 'worker', exitCode: 17, output: `${secret} ${brief}` }] }));
    throw new Error('spawn ACK lost');
  });
  const recovered = f.journal.reconcile(request);
  assert.equal(recovered.state, 'stopped');
  assert.equal(recovered.retrySafe, false);
  assert.deepEqual(recovered.reason, { process: 'launcher', code: 'launcher-disconnected' });
  assert.deepEqual(recovered.nativeExits, [{ process: 'worker', exitCode: 17 }]);
  assert.ok(!JSON.stringify(recovered).includes(secret));
  assert.ok(!JSON.stringify(recovered).includes(brief));
  assert.ok(!JSON.stringify(f.journal.memos()).includes(secret));
});

test('should release child and brief admissions after terminal launches without a delivery receipt', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.directory, { recursive: true, force: true }));
  const results = [{ state: 'started', ok: true }, { state: 'started', ok: true, prompt: { delivered: false } }];
  const requests = results.map((_, index) => ({ name: `worker-${index}`, workspace: f.directory, prompt: 'fixture brief' }));

  assert.deepEqual(f.journal.launch(requests[0], () => results[0]), results[0]);
  assert.deepEqual(await f.journal.launchAsync(requests[1], async () => results[1]), results[1]);

  const { children, briefs, effects, complete } = f.ledger.drain();
  assert.deepEqual({ children, briefs, effects, complete }, { children: 0, briefs: 0, effects: 0, complete: true });
  for (const memo of f.journal.memos()) {
    assert.equal(memo.briefReceipt, null);
    assert.equal(memo.retrySafe, false);
  }
  assert.deepEqual(f.journal.reconcile(requests[0]), results[0]);
  assert.deepEqual(f.journal.reconcile(requests[1]), results[1]);
});

test('should reconcile an existing unknown brief from the returned terminal launch result', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.directory, { recursive: true, force: true }));
  const request = { name: 'worker', workspace: f.directory, prompt: 'fixture brief' };
  const result = { state: 'started', ok: true };
  const launcher = await deadIdentity();
  assert.deepEqual(f.journal.launch(request, enriched => {
    enriched.launchAuthority.onSpawn(launcher);
    return result;
  }), result);
  const [memo] = f.journal.memos();
  const memoPath = f.journal.path(request.name);
  const observed = readState(memoPath, 'launchMemo');
  const path = f.ledger.path(`${memo.launchId}:brief`);
  const brief = readState(path, 'admittedOperation');
  const childPath = f.ledger.path(`${memo.launchId}:child`);
  const child = readState(childPath, 'admittedOperation');
  // Restore the complete old state the previous writer left for this exact
  // result: the open admissions and an unproven `unknown` reply. Only the
  // memo and briefs are rewound; the launcher really is dead, so the next
  // reconciliation must close them through the orphaned-admissions path.
  replaceState(memoPath, { ...observed.value, state: 'unknown', terminalResult: null }, 'launchMemo', observed);
  replaceState(path, { ...brief.value, revision: brief.value.revision + 1, state: 'unknown' }, 'admittedOperation', brief);
  replaceState(childPath, { ...child.value, revision: child.value.revision + 1, state: 'unknown' }, 'admittedOperation', child);
  const registry = new OwnershipRegistry({ directory: f.directory, generation: f.token.ownerGeneration, processIdentity: identity });
  const ledger = new OperationLedger(registry);

  // The admissions belong to this live central, so only reconciliation can
  // settle the memo; the launcher it can prove dead is what licenses closing
  // both, and a second pass must not write anything more.
  LaunchJournal.reconcileAll(registry, ledger);
  const effectsAfterFirstPass = ledger.effects(f.token.attachmentId).length;
  LaunchJournal.reconcileAll(registry, ledger);
  assert.equal(ledger.effects(f.token.attachmentId).length, effectsAfterFirstPass);
  const recovered = new LaunchJournal({ registry, token: f.token, ledger, root: f.directory });
  // No second spawn, no second brief: the admissions are settled and stay so.
  recovered.launch(request, () => assert.fail('must not launch again'));
  assert.equal(recovered.memos()[0].briefReceipt, null);
  // A dead launcher is the only reason this drain reaches complete: both
  // admissions carry the dead-owner trace.
  for (const operationId of [child.value.operationId, brief.value.operationId]) {
    assert.equal(ledger.getOperation(operationId).result.reason, 'execution_owner_dead');
    assert.ok(ledger.effects(f.token.attachmentId).some(effect => effect.operationId === operationId));
  }
});

const headlessCompletion = { kind: 'h2a.run.completion', version: 1, state: 'done', exitCode: 0 };

test('should settle confirmed headless completions on both launch paths and on replay', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.directory, { recursive: true, force: true }));
  for (const [method, profile] of [['launch', 'agy'], ['launchAsync', 'muse']]) {
    const request = { name: profile, profile, headless: true, workspace: f.directory };
    const result = { ...headlessCompletion, effectiveModel: 'unknown' };
    const execute = enriched => { writeStartedReceipt(request, enriched.launchAuthority); return result; };
    assert.deepEqual(await f.journal[method](request, execute), result);
    assert.equal(f.ledger.drain().complete, true);
  }

  const request = { name: 'older-muse', profile: 'muse', headless: true, workspace: f.directory };
  const failed = { ...headlessCompletion, exitCode: 1 };
  f.journal.launch(request, enriched => { writeStartedReceipt(request, enriched.launchAuthority); return failed; });
  assert.equal(f.ledger.drain().complete, false);
  LaunchJournal.reconcileAll(f.registry, f.ledger);
  assert.equal(f.ledger.drain().briefs, 1);
  // Recreate the old memo with a successful reply that the previous writer left open.
  const path = f.journal.path(request.name);
  const observed = readState(path, 'launchMemo');
  replaceState(path, { ...observed.value, terminalResult: headlessCompletion }, 'launchMemo', observed);
  f.registry.bump();

  LaunchJournal.reconcileAll(f.registry, f.ledger);
  assert.equal(f.ledger.drain().complete, true);
  assert.deepEqual(f.journal.launch(request, () => assert.fail('must not launch again')), headlessCompletion);
  for (const memo of f.journal.memos()) {
    assert.equal(memo.state, 'completed');
    assert.equal(memo.briefReceipt, null);
  }
});

test('should settle confirmed headless failures and preserve the failure on replay', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.directory, { recursive: true, force: true }));
  const failure = { kind: 'h2a.run.failure', version: 1, state: 'failed', exitCode: 1, retrySafe: false };
  const assertDrained = () => {
    const { children, briefs, effects, complete } = f.ledger.drain();
    assert.deepEqual({ children, briefs, effects, complete }, { children: 0, briefs: 0, effects: 0, complete: true });
  };
  for (const [method, profile] of [['launch', 'agy'], ['launchAsync', 'muse']]) {
    const request = { name: profile, profile, headless: true, workspace: f.directory };
    const result = { ...failure, code: `${profile}-process-failed` };
    assert.deepEqual(await f.journal[method](request, enriched => {
      writeStartedReceipt(request, enriched.launchAuthority);
      return result;
    }), result);
    assertDrained();
  }

  const request = { name: 'older-muse', profile: 'muse', headless: true, workspace: f.directory };
  const result = { ...failure, code: 'muse-process-failed' };
  f.journal.launch(request, enriched => {
    writeStartedReceipt(request, enriched.launchAuthority);
    return { state: 'unknown' };
  });
  f.journal.reconcile(request);
  // Recreate the memo written by a central that did not recognize this result.
  const path = f.journal.path(request.name);
  const observed = readState(path, 'launchMemo');
  replaceState(path, { ...observed.value, terminalResult: result }, 'launchMemo', observed);
  f.registry.bump();
  assert.equal(f.ledger.drain().briefs, 1);
  assert.equal(f.ledger.drain().effects, 1);

  LaunchJournal.reconcileAll(f.registry, f.ledger);
  LaunchJournal.reconcileAll(f.registry, f.ledger);
  assertDrained();
  assert.deepEqual(f.journal.launch(request, () => assert.fail('must not launch again')), result);
  for (const memo of f.journal.memos()) {
    assert.equal(memo.state, 'completed');
    assert.equal(memo.briefReceipt, null);
    assert.equal(memo.retrySafe, false);
  }
});

test('should close the brief without operation_result_conflict when reconciliation has closed the child', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.directory, { recursive: true, force: true }));
  const registry = new OwnershipRegistry({ directory: f.directory, generation: f.token.ownerGeneration, processIdentity: identity });
  const ledger = new OperationLedger(registry);
  for (const method of ['launch', 'launchAsync']) {
    const request = { name: method, workspace: f.directory };
    const result = { state: 'started', ok: true, prompt: { delivered: true } };
    const reconcileBeforeReturn = enriched => {
      writeStartedReceipt(request, enriched.launchAuthority);
      LaunchJournal.reconcileAll(registry, ledger);
      return result;
    };
    assert.deepEqual(await f.journal[method](request, reconcileBeforeReturn), result);
    assert.equal(ledger.drain().complete, true);
    const memo = f.journal.memos().find(entry => entry.launchName === request.name);
    const child = f.journal.operation(memo, 'child');
    assert.deepEqual(child.result, { state: 'started', receipt: memo.launchReceiptReference });
    assert.throws(() => ledger.finish(child, result), /operation_result_conflict/);
    assert.deepEqual(f.journal.operation(memo, 'brief').result, { delivered: true, launchId: memo.launchId });
    assert.equal(ledger.effects(f.token.attachmentId).filter(effect => effect.operationId === child.operationId).length, 1);
  }
});

test('should compact settled launch memos with undetermined delivery and write a checkpoint below 4 MiB', t => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'mh-l4-launch-checkpoint-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const stateDirectory = join(directory, 'state');
  fs.mkdirSync(stateDirectory, { mode: 0o700 });
  const participants = new Participants({ directory: stateDirectory, root: directory, marker: marker() });
  const attachment = participants.attach('fixture', { workspace: directory });
  attachment.bind({
    callTool: () => ({ content: [{ text: JSON.stringify({ state: 'identity_disabled' }) }] }),
    listTools: () => [],
    sessions: { list: () => [] },
    notifications: { checkpointState: () => ({ snapshots: [], notifications: [], truncation: {}, producedSequence: 0, deliveredSequence: 0 }) },
  });
  const result = { state: 'started', ok: true, fixtureOutput: 'x'.repeat(12 * 1024) };
  const interrupted = { name: 'fixture-0', workspace: directory };
  const finish = t.mock.method(participants.ledger, 'finish', () => { throw Error('fixture crash before closure'); });
  assert.deepEqual(attachment.executeLaunch(interrupted, () => result), { ...result,
    bookkeepingIncomplete: true, bookkeepingWarning: { code: 'launch_bookkeeping_failed' } });
  finish.mock.restore();
  for (let i = 1; i < 116; i++) {
    attachment.executeLaunch({ name: `fixture-${i}`, workspace: directory }, () => result);
  }
  assert.throws(() => attachment.snapshot(), /checkpoint_oversize/);

  participants.ledger.compactBatch();
  assert.ok(fs.existsSync(attachment.launches.path(interrupted.name)));
  assert.equal(participants.drain().complete, true);
  participants.ledger.compactBatch();
  participants.registry.freeze(attachment.token, 'fixture-handover');
  const { references: [reference] } = participants.checkpoint('fixture-handover');
  const checkpointPath = join(participants.directory, reference);
  assert.ok(fs.statSync(checkpointPath).size < 4 * 1024 * 1024);
  const checkpoint = readState(checkpointPath, 'checkpoint').value;
  assert.equal(checkpoint.launches.length, MAX_RETAINED_TERMINAL_PER_FAMILY);
  for (const memo of checkpoint.launches) {
    assert.equal(memo.briefReceipt, null);
    assert.equal(memo.state, 'completed');
  }
});
