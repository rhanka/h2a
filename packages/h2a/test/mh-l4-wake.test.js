import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {generateKeyPairSync} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {OwnershipRegistry,OperationLedger} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/ownership';
import {currentIdentity} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission';
import {WakeJournal} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/wake';
import {readState} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state';
import {createInboxWakeHandler} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/drive/inbox-wake';
import {identity,marker} from './helpers/mh-l0-fixtures.js';
const envelope=id=>({protocol:'sentropic.h2a',version:'0.1',id,type:'event',actor:{instance:'peer',role:'AGENTS',scope:'scope:default'},body:{kind:'message',topic:'MESSAGE',text:'hello'},createdAt:new Date().toISOString()});

test('should serialize wakes, persist intent before injection and suppress unknown envelopes after restart',async()=>{
 const directory=fs.mkdtempSync(join(tmpdir(),'mh-l4-wake-'));
 try {
  const registry=new OwnershipRegistry({directory,generation:marker().generation,processIdentity:identity});
  const token=registry.claim({attachmentId:'a',presenceSessionId:'s',expectedInstance:'i'}), ledger=new OperationLedger(registry);
  const journal=new WakeJournal({registry,token,ledger}); let injections=0, release;
  const gate=new Promise(r=>{release=r;}), inbox=[];
  const deps={instance:'i',readInbox:()=>inbox,privateKeyPem:generateKeyPairSync('ed25519').privateKey.export({format:'pem',type:'pkcs8'}).toString(),journal,driver:{drive:async()=>{
   injections++; assert.equal(journal.snapshot().intents[0].state,'unknown'); await gate; throw new Error('lost drive receipt');
  }}};
  const handler=createInboxWakeHandler(deps); inbox.push(envelope('e'));
  const one=handler(),two=handler(); release(); await Promise.all([one,two]);
  assert.equal(injections,1); assert.equal(ledger.drain().effects,1);
  const restarted=new WakeJournal({registry,token,ledger});
  assert.deepEqual(restarted.eligibleEnvelopeIds(['e','new']),['new']);
  assert.equal(await restarted.perform(['e'],'signed line',async()=>{injections++;return true;}),false);
  assert.equal(injections,1);
 } finally {fs.rmSync(directory,{recursive:true,force:true});}
});

test('should bound a wake inject with a deadline, settle the intent unknown and release the drain (#938)',async()=>{
 const directory=fs.mkdtempSync(join(tmpdir(),'mh-l4-wake-'));
 // The deadline timer is unref'd (B2): keep this process alive while awaiting it.
 const keepAlive=setTimeout(()=>{},10_000);
 try {
  const registry=new OwnershipRegistry({directory,generation:marker().generation,processIdentity:identity});
  const token=registry.claim({attachmentId:'a',presenceSessionId:'s',expectedInstance:'i'}),ledger=new OperationLedger(registry);
  const journal=new WakeJournal({registry,token,ledger,injectDeadlineMs:60});
  let injections=0,late;
  const started=Date.now();
  // A driver whose inject never resolves: without a deadline this promise is
  // never settled, so the ledger operation stays pending under a live owner.
  const performed=journal.perform(['e'],'signed line',()=>{injections++;return new Promise(resolve=>{late=resolve;});});
  assert.equal(await performed,false);
  assert.ok(Date.now()-started<10_000,'the inject must be bounded by its deadline, not awaited forever');
  assert.equal(injections,1);
  // Never reported delivered: the intent stays unknown, so the envelope is
  // neither delivered nor replayed on this attachment.
  assert.equal(journal.snapshot().intents[0].state,'unknown');
  assert.deepEqual(journal.eligibleEnvelopeIds(['e','new']),['new']);
  assert.equal(ledger.drain().complete,true);
  assert.equal(ledger.drain().effects,0);
  assert.deepEqual(ledger.drainBlockers(),[]);
  // The durable record is honest: the operation is settled, its effect unknown.
  const operationFile=fs.readdirSync(directory).find(name=>name.startsWith('operation-'));
  const settled=readState(join(directory,operationFile),'admittedOperation').value;
  assert.equal(settled.state,'unknown');
  assert.deepEqual(settled.result,{state:'unknown',reason:'inject_deadline_exceeded'});
  // B1: reading the settled operation back on this live ledger must not
  // re-insert it into the active set and re-block the drain.
  assert.equal(ledger.getOperation(settled.operationId)?.state,'unknown');
  assert.equal(ledger.getOperation(settled.operationId)?.result?.reason,'inject_deadline_exceeded');
  assert.equal(ledger.drain().effects,0);
  assert.equal(ledger.drain().complete,true);
  assert.deepEqual(ledger.drainBlockers(),[]);
  assert.equal(ledger.hasPendingForAttachment('a'),false);
  assert.deepEqual(ledger.pendingOperationIdsForAttachment('a'),[]);
  // B1: a freshly reopened ledger (live current process) hydrates the same
  // durable record and must likewise leave the drain complete.
  const reopened=new OperationLedger(new OwnershipRegistry({directory,generation:marker().generation,processIdentity:currentIdentity()}));
  assert.equal(reopened.drain().complete,true);
  assert.equal(reopened.drain().effects,0);
  assert.deepEqual(reopened.drainBlockers(),[]);
  assert.equal(reopened.hasPendingForAttachment('a'),false);
  assert.deepEqual(reopened.pendingOperationIdsForAttachment('a'),[]);
  assert.equal(reopened.getOperation(settled.operationId)?.state,'unknown');
  assert.equal(reopened.drain().complete,true);
  // A late driver answer after expiry is dropped: it can never deliver the intent.
  late(true);
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(journal.snapshot().intents[0].state,'unknown');
  assert.equal(ledger.drain().complete,true);
  // No replay after a restart either.
  const restarted=new WakeJournal({registry,token,ledger});
  assert.deepEqual(restarted.eligibleEnvelopeIds(['e','new']),['new']);
  assert.equal(await restarted.perform(['e'],'line',async()=>{injections++;return true;}),false);
  assert.equal(injections,1);
  // M4: a late driver rejection after expiry is observed and dropped — no
  // unhandled rejection, and the drain stays released.
  const unhandled=[];
  const onUnhandled=error=>unhandled.push(error);
  process.on('unhandledRejection',onUnhandled);
  try {
   let lateReject;
   const rejected=journal.perform(['e2'],'signed line',()=>new Promise((_,reject)=>{lateReject=reject;}));
   assert.equal(await rejected,false);
   lateReject(new Error('late drive failure'));
   await new Promise(resolve=>setTimeout(resolve,25));
   assert.deepEqual(unhandled,[]);
   assert.equal(ledger.drain().effects,0);
   assert.equal(ledger.drain().complete,true);
   assert.deepEqual(ledger.drainBlockers(),[]);
  } finally {process.removeListener('unhandledRejection',onUnhandled);}
 } finally {clearTimeout(keepAlive);fs.rmSync(directory,{recursive:true,force:true});}
});

test('native wake journal retries only proven no-write deferrals and preserves uncertainty', async t => {
 const directory = fs.mkdtempSync(join(tmpdir(), 'mh-l4-native-'));
 t.after(() => fs.rmSync(directory, {recursive:true, force:true}));
 const registry = new OwnershipRegistry({directory, generation:marker().generation, processIdentity:identity});
 const token = registry.claim({attachmentId:'a', presenceSessionId:'s', expectedInstance:'i'});
 const ledger = new OperationLedger(registry);
 const journal = new WakeJournal({registry, token, ledger});
 const intent = id => journal.intents().find(item => item.envelopeIds.includes(id));
 for (const reason of ['controller-held', 'unavailable', 'deferred']) {
  assert.equal(await journal.perform([reason], 'line', () => reason), false);
  assert.equal(intent(reason).state, 'deferred');
  assert.equal(intent(reason).reason, reason);
  assert.equal(await journal.perform([reason], 'line', () => 'accepted'), true);
  assert.equal(intent(reason).state, 'delivered');
 }
 for (const reason of ['unknown', 'refused']) {
  assert.equal(await journal.perform([reason], 'line', () => reason), false);
  assert.equal(intent(reason).state, reason === 'unknown' ? 'unknown' : 'undeliverable');
  assert.equal(intent(reason).nextAttemptAt, 0);
  assert.deepEqual(journal.eligibleEnvelopeIds([reason, 'fresh']), ['fresh']);
 }
 assert.equal(ledger.hasPendingForAttachment('a'), false);
 assert.equal(ledger.drain().complete, true);
 const reopened = new OperationLedger(new OwnershipRegistry({directory, generation:marker().generation, processIdentity:currentIdentity()}));
 assert.equal(reopened.hasPendingForAttachment('a'), false);
 assert.equal(reopened.drain().complete, true);
});

test('should retry a proven deferred wake but never inject from a frozen owner',async()=>{
 const directory=fs.mkdtempSync(join(tmpdir(),'mh-l4-wake-'));
 try {
  const registry=new OwnershipRegistry({directory,generation:marker().generation,processIdentity:identity});
  const token=registry.claim({attachmentId:'a',presenceSessionId:'s',expectedInstance:'i'}),ledger=new OperationLedger(registry), journal=new WakeJournal({registry,token,ledger});let calls=0;
  assert.equal(await journal.perform(['e'],'old signed line',async line=>{calls++;assert.equal(line,'old signed line');return false;}),false);
  assert.equal(await journal.perform(['e'],'fresh signed line',async line=>{calls++;assert.equal(line,'fresh signed line');return true;}),true);
  assert.equal(calls,2);assert.equal(ledger.drain().complete,true);
  assert.equal(await journal.perform(['e'],'line',async()=>{calls++;return true;}),false);
  registry.freeze(token,'h');
  await assert.rejects(()=>journal.perform(['new'],'line',async()=>{calls++;return true;}),/ownership_fenced/);
  assert.equal(calls,2);
 } finally {fs.rmSync(directory,{recursive:true,force:true});}
});

test('should not keep a process alive on a pending wake deadline timer (B2, #938)',{timeout:15_000},async()=>{
 // A child whose only pending handle is the deadline timer must exit at
 // once when that timer is unref'd, not linger until the 4 s deadline.
 const wakePath=fileURLToPath(new URL('../src/runtime/handover/wake.js',import.meta.url));
 const code=`import {settleWithinDeadline} from ${JSON.stringify(wakePath)};\nsettleWithinDeadline(()=>new Promise(()=>{}),4_000).then(()=>console.log('settled'));\n`;
 const started=Date.now();
 const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','-e',code],{timeout:12_000});
 const elapsed=Date.now()-started;
 assert.ok(elapsed<2_500,`child lingered ${elapsed}ms on the ref'd deadline timer`);
 assert.equal(stdout.includes('settled'),false,'child exited before the deadline instead of being held by it');
});

for (const guard of ['helper-expired', 'helper-unknown']) {
  test(`${guard} leaves an unknown wake without pinning the drain`, async t => {
    const directory = fs.mkdtempSync(join(tmpdir(), 'wake-uncertain-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const registry = new OwnershipRegistry({ directory, generation: marker().generation, processIdentity: identity });
    const token = registry.claim({ attachmentId: 'a', presenceSessionId: 's', expectedInstance: 'i' });
    const ledger = new OperationLedger(registry);
    const journal = new WakeJournal({ registry, token, ledger });
    const inbox = [];
    const handler = createInboxWakeHandler({
      instance: 'i', readInbox: () => inbox, journal,
      privateKeyPem: generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      driver: { drive(request) { request.onGuard?.(guard); return false; } }
    });
    inbox.push(envelope('e'));
    assert.equal(await handler(), false);
    assert.equal(journal.snapshot().intents[0].state, 'unknown');
    assert.deepEqual(journal.eligibleEnvelopeIds(['e', 'next']), ['next']);
    assert.equal(ledger.drain().complete, true);
    assert.equal(ledger.drain().effects, 0);
  });
}
