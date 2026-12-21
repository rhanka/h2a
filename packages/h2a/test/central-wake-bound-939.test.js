import assert from 'node:assert/strict';
import fs from 'node:fs';
import {generateKeyPairSync} from 'node:crypto';
import {join} from 'node:path';
import test from 'node:test';
import {OwnershipRegistry,OperationLedger} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/ownership';
import {currentIdentity} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission';
import {WAKE_MAX_ATTEMPTS,WakeJournal} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/wake';
import {readState,publishState} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state';
import {digest} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/wire';
import {Participants} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/participants';
import {createInboxWakeHandler} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/drive/inbox-wake';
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

const reopenedRegistryFor=directory=>new OwnershipRegistry({directory,generation:marker().generation,processIdentity:currentIdentity()});
const resumedToken=(registry,id='a')=>registry.token(readState(registry.ownerPath(id),'ownership').value);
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
 assert.deepEqual(journal.residue(),[{attachmentId:'a',key:intent.key,envelopeIds:['self-1'],attempts:0,
  state:'undeliverable',reason:'self_addressed_unreachable'}]);
 // A reopened ledger reads the same durable record and stays drainable.
 const freshRegistry=reopenedRegistryFor(directory);
 const reopened=new OperationLedger(freshRegistry);
 assert.equal(reopened.drain().complete,true);
 assert.deepEqual(reopened.drainBlockers(),[]);
 const restarted=new WakeJournal({registry:freshRegistry,token:resumedToken(freshRegistry),ledger:reopened});
 assert.deepEqual(restarted.residue(),journal.residue(),'the refusal survives a restart on a fresh registry built from disk');
 assert.deepEqual(restarted.eligibleEnvelopeIds(['self-1','new']),['new']);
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
 const freshRegistry=reopenedRegistryFor(directory);
 const freshLedger=new OperationLedger(freshRegistry);
 const restarted=new WakeJournal({registry:freshRegistry,token:resumedToken(freshRegistry),ledger:freshLedger});
 assert.deepEqual(restarted.eligibleEnvelopeIds(['e','new']),['new']);
 assert.equal(await restarted.perform(['e'],'line',async()=>{drives++;return true;}),false);
 assert.equal(drives,3);
 assert.equal(freshLedger.drain().complete,true);
 // Status exposes the terminal attempt count.
 assert.deepEqual(journal.residue().map(r=>[r.attachmentId,r.state,r.attempts,r.reason]),[['a','undeliverable',3,'wake_attempts_exhausted']]);
 assert.deepEqual(restarted.residue(),journal.residue(),'a fresh registry hydrates the exhausted intent from disk');
});

test('#939 standalone handler without a journal refuses a self-addressed wake in memory, never drives',{timeout:120_000},async()=>{
 const inbox=[];let drives=0;const logs=[];
 const handler=createInboxWakeHandler({instance:'i',readInbox:()=>inbox,privateKeyPem:priv(),
  driver:{drive:()=>{drives++;return true;}},selfTargetReachable:()=>false,log:line=>logs.push(line)});
 inbox.push(envelope('solo-1'));
 assert.equal(await handler(),false,'a refused wake is not a delivered wake');
 assert.equal(drives,0,'standalone mcp-serve without a journal must not loop through the driver');
 assert.equal(await handler(),false);
 assert.equal(await handler(),false);
 assert.equal(drives,0,'repeated ticks still never drive the refused envelope');
 assert.deepEqual(handler.checkpointState().seen,[],'refused in memory is not seen/delivered in a checkpoint');
 assert.match(logs.join('\n'),/self_addressed_unreachable/);
});

test('#939 a legacy high-revision intent file without attempts settles undeliverable, preserving historical attempts',{timeout:120_000},async t=>{
 const {directory}=fixture(t,'legacy'); // fixture already claimed attachment 'a'
 const legacyKey=digest({attachmentId:'a',envelopeIds:['legacy-e']});
 const legacy={schemaVersion:1,revision:4400,attachmentId:'a',key:legacyKey,envelopeIds:['legacy-e'],
  instructionLine:'legacy line',state:'deferred',result:false};
 publishState(join(directory,`wake-${legacyKey.slice(7)}.json`),legacy,'wakeIntent');
 const freshRegistry=reopenedRegistryFor(directory);
 const freshLedger=new OperationLedger(freshRegistry);
 const journal=new WakeJournal({registry:freshRegistry,token:resumedToken(freshRegistry),ledger:freshLedger});
 assert.equal(journal.snapshot().intents[0].revision,4400,'the legacy file hydrates without crashing');
 assert.deepEqual(journal.residue(),[{attachmentId:'a',key:legacyKey,envelopeIds:['legacy-e'],attempts:2199,
  state:'deferred',reason:null}],'historical attempts are derived from revision, not reset to 0');
 let drives=0;
 assert.equal(await journal.perform(['legacy-e'],'line',async()=>{drives++;return false;}),false);
 assert.equal(drives,0,'an already-exhausted legacy intent settles without another driver attempt');
 const intent=intentOf(journal);
 assert.equal(intent.state,'undeliverable');
 assert.equal(intent.reason,'wake_attempts_exhausted');
 assert.equal(intent.attempts,2199);
 assert.equal(intent.result,false);
 assert.equal(freshLedger.drain().complete,true);
 assert.deepEqual(freshLedger.drainBlockers(),[]);
 const reopened=new OperationLedger(reopenedRegistryFor(directory));
 assert.equal(reopened.drain().complete,true);
 assert.deepEqual(journal.residue(),[{attachmentId:'a',key:legacyKey,envelopeIds:['legacy-e'],attempts:2199,
  state:'undeliverable',reason:'wake_attempts_exhausted'}]);
});

test('#939 wakeResidue survives a restart with no attachments, carries attachmentId, and filters by caller',{timeout:120_000},async t=>{
 const {directory,registry,token,ledger}=fixture(t,'residue');
 const tokenB=registry.claim({attachmentId:'b',presenceSessionId:'s2',expectedInstance:'i2'});
 const journalA=new WakeJournal({registry,token,ledger});
 assert.equal(await journalA.refuse(['ra'],'line','self_addressed_unreachable'),true);
 assert.equal(await new WakeJournal({registry,token:tokenB,ledger}).refuse(['rb'],'line','self_addressed_unreachable'),true);
 assert.equal(await journalA.perform(['retry'],'line',async()=>false),false);
 const freshRegistry=reopenedRegistryFor(directory);
 const freshLedger=new OperationLedger(freshRegistry);
 const participants=new Participants({root:directory,directory,marker:marker(),_registry:freshRegistry,_ledger:freshLedger});
 assert.equal(participants.attachments.size,0,'no attachment has reconnected after the restart');
 const rows=residue=>residue.map(r=>[r.attachmentId,r.envelopeIds[0],r.state,r.attempts,r.reason]).sort();
 const expected=[['a','ra','undeliverable',0,'self_addressed_unreachable'],
  ['a','retry','deferred',1,null],['b','rb','undeliverable',0,'self_addressed_unreachable']];
 assert.deepEqual(rows(participants.wakeResidue('control')),expected,'control sees every attachment residue after a restart');
 assert.deepEqual(rows(participants.wakeResidue()),expected);
 assert.deepEqual(rows(participants.wakeResidue('a')),expected.filter(r=>r[0]==='a'),'a non-control caller sees only its own attachment');
 assert.deepEqual(rows(participants.wakeResidue('b')),expected.filter(r=>r[0]==='b'));
 assert.deepEqual(participants.wakeResidue('nobody'),[]);
});
