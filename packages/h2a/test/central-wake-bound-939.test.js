import assert from 'node:assert/strict';
import fs from 'node:fs';
import {generateKeyPairSync} from 'node:crypto';
import {join} from 'node:path';
import test from 'node:test';
import {OwnershipRegistry,OperationLedger} from '../src/runtime/handover/ownership.js';
import {currentIdentity} from '../src/runtime/handover/admission.js';
import {WAKE_MAX_ATTEMPTS,WakeJournal} from '../src/runtime/handover/wake.js';
import {readState} from '../src/runtime/handover/state.js';
import {createInboxWakeHandler} from '../dist/runtime/drive/inbox-wake.js';
import {identity,marker} from './helpers/mh-l0-fixtures.js';
import {qualificationRoot} from './helpers/qual-env.js';

// #939 field case: one self-addressed wake was attempted ~2200 times for a
// single envelope (revision 4400, +2 per attempt) and pinned the central
// handover for hours. Both halves of the fix are pinned here: a self-addressed
// wake with no local target is refused with a code (never driven), and repeated
// attempts for one envelope set are bounded into a terminal state that a
// reopened ledger still reads as non-blocking.

const envelope=id=>({protocol:'sentropic.h2a',version:'0.1',id,type:'event',
 actor:{instance:'peer',role:'AGENTS',scope:'scope:default'},
 body:{kind:'message',topic:'MESSAGE',text:'hello'},createdAt:new Date().toISOString()});

function fixture(t,label){
 fs.mkdirSync(qualificationRoot,{recursive:true,mode:0o700});
 const directory=fs.mkdtempSync(join(qualificationRoot,`wake-${label}-`));
 t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const registry=new OwnershipRegistry({directory,generation:marker().generation,processIdentity:identity});
 const token=registry.claim({attachmentId:'a',presenceSessionId:'s',expectedInstance:'i'});
 const ledger=new OperationLedger(registry);
 return {directory,registry,token,ledger};
}

const storeRevision=directory=>readState(join(directory,'participant-revision.json'),'participantRevision').value.revision;
const intentOf=journal=>journal.snapshot().intents[0];
const priv=()=>generateKeyPairSync('ed25519').privateKey.export({format:'pem',type:'pkcs8'}).toString();

test('#939 a self-addressed wake with no local target is refused with a code, never driven',{timeout:120_000},async t=>{
 const {directory,registry,token,ledger}=fixture(t,'self');
 const journal=new WakeJournal({registry,token,ledger});
 const inbox=[];let drives=0;const logs=[];
 const handler=createInboxWakeHandler({instance:'i',readInbox:()=>inbox,privateKeyPem:priv(),journal,
  driver:{drive:()=>{drives++;return true;}},
  // from = to = this instance, and this process holds no pane/PTY of its own:
  // the only thing a driver could ever answer is a repeated `false`, which is
  // the field loop.
  selfTargetReachable:()=>false,
  log:line=>logs.push(line)});
 inbox.push(envelope('self-1'));
 assert.equal(await handler(),false,'a refused wake is not a delivered wake');
 assert.equal(drives,0,'the self-addressed wake is never handed to the wake driver');
 const intent=intentOf(journal);
 assert.equal(intent.state,'undeliverable');
 assert.equal(intent.reason,'self_addressed_unreachable');
 assert.equal(intent.result,null,'no effect was attempted, so none is claimed');
 assert.deepEqual(intent.envelopeIds,['self-1']);
 // Nothing was attempted, so nothing can block: no operation, no live wait.
 assert.equal(ledger.drain().complete,true);
 assert.deepEqual(ledger.drainBlockers(),[]);
 assert.equal(ledger.hasPendingForAttachment('a'),false);
 // The refusal is durable and terminal: the next tick must not move the store.
 const before=storeRevision(directory);
 assert.equal(await handler(),false);
 assert.equal(storeRevision(directory),before,'a terminal wake adds no revision to a later tick');
 assert.equal(drives,0);
 // Suppressed, not re-woken: the envelope never becomes eligible again.
 assert.deepEqual(journal.eligibleEnvelopeIds(['self-1','new']),['new']);
 assert.equal(await journal.perform(['self-1'],'line',async()=>{drives++;return true;}),false);
 assert.equal(drives,0);
 // Status exposes the coded refusal with its attempt count.
 assert.deepEqual(journal.residue(),[{key:intent.key,envelopeIds:['self-1'],attempts:0,
  state:'undeliverable',reason:'self_addressed_unreachable'}]);
 // A reopened ledger reads the same durable record and stays drainable.
 const reopened=new OperationLedger(new OwnershipRegistry({directory,generation:marker().generation,processIdentity:currentIdentity()}));
 assert.equal(reopened.drain().complete,true);
 assert.deepEqual(reopened.drainBlockers(),[]);
 assert.equal(new WakeJournal({registry,token,ledger}).residue().length,1,'the refusal survives a restart');
 assert.match(logs.join('\n'),/self_addressed_unreachable/,'the refusal is diagnosable in the log');
});

test('#939 repeated wake attempts for one envelope set are bounded and end undeliverable on a reopened ledger',{timeout:120_000},async t=>{
 const {directory,registry,token,ledger}=fixture(t,'bound');
 assert.ok(Number.isSafeInteger(WAKE_MAX_ATTEMPTS)&&WAKE_MAX_ATTEMPTS>=3);
 let clock=1_000_000;
 const journal=new WakeJournal({registry,token,ledger,now:()=>clock,maxAttempts:3,retryDelaysMs:[100]});
 let drives=0;
 const deferred=()=>async()=>{drives++;return false;};
 assert.equal(await journal.perform(['e'],'line 1',deferred()),false);
 assert.equal(intentOf(journal).attempts,1);
 assert.equal(intentOf(journal).state,'deferred','a proved-deferred wake is still retried, not refused');
 assert.equal(intentOf(journal).nextAttemptAt,1_000_100);
 // Inside the backoff window the retry is refused without touching the driver
 // and without moving the record: a storm cannot grow a revision per tick.
 clock+=50;
 const before=intentOf(journal).revision;
 assert.equal(await journal.perform(['e'],'line 2',async()=>{drives++;return true;}),false);
 assert.equal(drives,1,'the backoff window refuses the retry');
 assert.equal(intentOf(journal).revision,before,'a refused retry adds no revision');
 // Then the count runs out: the last attempt settles the intent terminally.
 clock+=50;
 assert.equal(await journal.perform(['e'],'line 2',deferred()),false);
 clock+=100;
 assert.equal(await journal.perform(['e'],'line 3',deferred()),false);
 assert.equal(drives,3,'the bound stops the storm');
 assert.equal(intentOf(journal).state,'undeliverable');
 assert.equal(intentOf(journal).reason,'wake_attempts_exhausted');
 assert.equal(intentOf(journal).attempts,3);
 assert.equal(intentOf(journal).result,false,'an undelivered wake is never reported delivered');
 // Terminal is not a wait: this ledger and a reopened one both drain clean.
 assert.equal(ledger.drain().complete,true);
 assert.deepEqual(ledger.drainBlockers(),[]);
 const reopened=new OperationLedger(new OwnershipRegistry({directory,generation:marker().generation,processIdentity:currentIdentity()}));
 assert.equal(reopened.drain().complete,true);
 assert.deepEqual(reopened.drainBlockers(),[]);
 assert.equal(reopened.hasPendingForAttachment('a'),false);
 // The durable settlement says why, and reuses the terminal-settlement predicate.
 const settled=fs.readdirSync(directory).filter(name=>name.startsWith('operation-'))
  .map(name=>readState(join(directory,name),'admittedOperation').value)
  .filter(op=>op.kind==='wake');
 assert.equal(settled.length,3);
 const terminal=settled.find(op=>op.result?.reason==='wake_attempts_exhausted');
 assert.equal(terminal.state,'unknown','the effect stays unknown, never delivered');
 assert.equal(reopened.getOperation(terminal.operationId)?.result?.reason,'wake_attempts_exhausted');
 assert.equal(reopened.drain().complete,true);
 // And the bound is durable: a restarted journal refuses without driving.
 const restarted=new WakeJournal({registry,token,ledger});
 assert.deepEqual(restarted.eligibleEnvelopeIds(['e','new']),['new']);
 assert.equal(await restarted.perform(['e'],'line',async()=>{drives++;return true;}),false);
 assert.equal(drives,3);
 // Status exposes the terminal attempt count.
 assert.deepEqual(journal.residue().map(r=>[r.state,r.attempts,r.reason]),[['undeliverable',3,'wake_attempts_exhausted']]);
});
