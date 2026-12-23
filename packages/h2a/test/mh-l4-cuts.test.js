import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {Participants} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/participants';
import {OwnershipRegistry,OperationLedger} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/ownership';
import {LaunchJournal} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/launch-memo';
import {writePresence,updatePresence,readPresence,deletePresence} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence';
import {localStorePaths,presenceFile} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/paths';
import {createMcpServer} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/server';
import {recordMcpRunDelegation,executeH2aRunWithAsyncSpawn} from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/agent-launch';
import {identity,marker,hash} from './helpers/mh-l0-fixtures.js';

test('should close admissions at barrier and bind presence mutations to the exact session',()=>{
 const directory=fs.mkdtempSync(join(tmpdir(),'mh-l4-cut-')),root=join(directory,'store');fs.mkdirSync(root,{mode:0o700});
 try{
 const p=new Participants({directory,root,marker:marker(),writerProof:{evidenceDigest:hash,verify:()=> 'qualified'}}),a=p.attach('a',{workspace:directory}),b=p.attach('b',{workspace:directory});
 const one=a.runOwner(()=>createMcpServer({root,participant:a})),two=b.runOwner(()=>createMcpServer({root,participant:b}));a.bind(one);b.bind(two);
 const s1=a.runOwner(()=>one.sessions.open({instance:'one'})),s2=b.runOwner(()=>two.sessions.open({instance:'two'}));
 assert.throws(()=>a.runOwner(()=>updatePresence(root,s2.sessionId,{state:'closed'})),/presence_ownership_mismatch/);
 assert.throws(()=>a.runOwner(()=>deletePresence(root,s2.sessionId)),/presence_ownership_mismatch/);
 assert.equal(readPresence(root,s2.sessionId).state,'live');
 p.barrier('h');assert.throws(()=>a.call(()=>{throw Error('must not run');}),/store_admission_closed/);
 assert.throws(()=>a.executeLaunch({name:'new',workspace:directory,prompt:'brief'},()=>{throw Error('must not spawn');}),/store_admission_closed/);
 p.abort('h');a.runOwner(()=>one.sessions.closeAll());
 const reopened=a.runOwner(()=>one.sessions.open({instance:'one'}));assert.notEqual(reopened.sessionId,s1.sessionId);
 a.runOwner(()=>one.sessions.closeAll());b.runOwner(()=>two.sessions.closeAll());
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('should propagate the reserved token through the real async subprocess seam',async()=>{
 const directory=fs.mkdtempSync(join(tmpdir(),'mh-l4-async-token-'));
 try{
 const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>{throw Error('unexpected kill');};
 const request={profile:'claude',name:'worker',workspace:directory,prompt:'brief',background:true,gateway:'off',headless:true,h2aSidecar:false,launchAuthority:{token:'reserved-token',launchId:'id',onSpawn:()=>{}}};
 const fake=(_command,_args,options)=>{
 assert.equal(options.env.H2A_RUN_LAUNCH_TOKEN,'reserved-token');
 queueMicrotask(()=>{child.stdout.write(JSON.stringify({kind:'h2a.run.failure',version:1,state:'not-started',code:'native-name-collision',phase:'admission',id:'worker',socketPath:join(directory,'socket'),launchId:'worker',creationAttempted:false,retrySafe:true,prompt:{delivered:false}}));child.emit('close',1);});return child;};
 const result=await executeH2aRunWithAsyncSpawn(request,fake,1000,{});assert.equal(result.state,'not-started');
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('should revalidate a replaced presence instance under the mutation lock for update and delete',()=>{
 const directory=fs.mkdtempSync(join(tmpdir(),'mh-l4-presence-cut-')),root=join(directory,'store');fs.mkdirSync(root,{mode:0o700});
 try{
 const p=new Participants({directory,root,marker:marker()}),a=p.attach('a',{workspace:directory});
 const mcp=a.runOwner(()=>createMcpServer({root,participant:a}));a.bind(mcp);
 const session=a.runOwner(()=>mcp.sessions.open({instance:'one'}));
 const file=presenceFile(localStorePaths(root),session.sessionId),assertOwner=p.registry.assertOwner.bind(p.registry);
 for(const mutate of [()=>updatePresence(root,session.sessionId,{state:'closed'}),()=>deletePresence(root,session.sessionId)]){
  fs.writeFileSync(file,JSON.stringify(session));let swapped=false;
  p.registry.assertOwner=(...args)=>{if(!swapped){swapped=true;fs.writeFileSync(file,JSON.stringify({...session,instance:'replacement'}));}return assertOwner(...args);};
  assert.throws(()=>a.runOwner(mutate),/presence_ownership_mismatch/);
  p.registry.assertOwner=assertOwner;assert.equal(readPresence(root,session.sessionId).instance,'replacement');assert.equal(readPresence(root,session.sessionId).state,'live');
 }
 fs.writeFileSync(file,JSON.stringify(session));mcp.notifications.stop();a.runOwner(()=>mcp.sessions.closeAll());
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('should detect conflicting launch parameters through the MCP server cache',async()=>{
 const directory=fs.mkdtempSync(join(process.env.XDG_CACHE_HOME,'mh-l4-cache-'));const root=join(directory,'store');fs.mkdirSync(root,{mode:0o700});
 try{
 const p=new Participants({directory,root,marker:marker()}),a=p.attach('a',{workspace:directory});let spawned=0;
 const mcp=a.runOwner(()=>createMcpServer({root,workspaceRoot:directory,participant:a,runExecutor:()=>{spawned++;return {state:'started',ok:true,prompt:{delivered:true}};}}));a.bind(mcp);
 const args={profile:'claude',name:'worker',prompt:'first',workspace:directory,background:true};
 await mcp.callTool('h2a_run',args);const conflict=await mcp.callTool('h2a_run',{...args,prompt:'second'});
 assert.match(JSON.stringify(conflict),/launch_arguments_conflict/);assert.equal(spawned,1);
 mcp.notifications.stop();mcp.sessions.closeAll();
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('should reconcile a final memo after a crash before operation closure without executing again',async()=>{
 const directory=fs.mkdtempSync(join(tmpdir(),'mh-l4-final-cut-'));
 try{
 const registry=new OwnershipRegistry({directory,generation:marker().generation,processIdentity:identity}),token=registry.claim({attachmentId:'a',presenceSessionId:'s',expectedInstance:'i'}),ledger=new OperationLedger(registry),journal=new LaunchJournal({registry,token,ledger,root:directory});
 const finish=ledger.finish.bind(ledger);ledger.finish=()=>{throw Error('crash after memo');};
 const request={name:'worker',workspace:directory,prompt:'brief'};let spawned=0;
 const started={state:'started',ok:true,prompt:{delivered:true}};
 assert.deepEqual(journal.launch(request,()=>{spawned++;return started;}),{...started,
  bookkeepingIncomplete:true,bookkeepingWarning:{code:'launch_bookkeeping_failed'}});
 ledger.finish=finish;
 assert.equal(journal.memos()[0].state,'completed');assert.equal(ledger.drain().children,1);
 const recovered=new LaunchJournal({registry,token,ledger,root:directory});assert.equal((await recovered.launch(request,()=>{spawned++;})).state,'started');
 assert.equal(ledger.drain().complete,true);assert.equal(spawned,1);
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});


test('should persist owner-directed delegation after freeze and deduplicate the eventual writer receipt',()=>{
 const directory=fs.mkdtempSync(join(tmpdir(),'mh-l4-delegation-')),root=join(directory,'store');fs.mkdirSync(root,{mode:0o700});
 try{
 const p=new Participants({directory,root,marker:marker(),writerProof:{evidenceDigest:hash,verify:()=> 'qualified'}}),a=p.attach('a',{workspace:directory});
 const mcp=a.runOwner(()=>createMcpServer({root,participant:a}));a.bind(mcp);
 const request={name:'worker',workspace:directory,prompt:'brief',delegation:{origin:'mcp:h2a_run',delegatorInstance:'parent',delegatorTmuxSession:'fixture-parent'}};
 const result=a.executeLaunch(request,()=>({state:'started',ok:true,prompt:{delivered:true},session:{tmuxSession:'fixture-child',pid:process.pid}}));
 p.barrier('h');p.freeze('h');let writes=0;
 const record=eventId=>{writes++;recordMcpRunDelegation(root,result,request.delegation,eventId);};
 a.completeLaunch(request,result,record);assert.equal(writes,0);
 const events=p.ledger.effects('a').filter(e=>e.result.type==='launch-delegation');assert.equal(events.length,1);assert.equal(events[0].result.delegation.delegatorInstance,'parent');
 p.abort('h');a.completeLaunch(request,result,record);a.completeLaunch(request,result,record);
 assert.equal(fs.readFileSync(join(root,'registry','mcp-delegations.jsonl'),'utf8').trim().split('\n').length,1);
 assert.equal(p.ledger.effects('a').filter(e=>e.result.type==='launch-delegation').length,1);
 mcp.notifications.stop();mcp.sessions.closeAll();
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('should recover the delegation event after final memo publication but before operation closure',()=>{
 const directory=fs.mkdtempSync(join(tmpdir(),'mh-l4-delegation-cut-')),root=join(directory,'store');fs.mkdirSync(root,{mode:0o700});
 try{
 const p=new Participants({directory,root,marker:marker()}),a=p.attach('a',{workspace:directory});
 const request={name:'worker',workspace:directory,prompt:'brief',delegation:{origin:'mcp:h2a_run',delegatorInstance:'parent'}};
 const publish=p.ledger.publishEffect.bind(p.ledger),finish=p.ledger.finish.bind(p.ledger);
 p.ledger.publishEffect=()=>{throw Error('crash before effect');};p.ledger.finish=()=>{throw Error('crash before closure');};
 const started={state:'started',ok:true,prompt:{delivered:true}};
 assert.deepEqual(a.executeLaunch(request,()=>started),{...started,
  bookkeepingIncomplete:true,bookkeepingWarning:{code:'launch_bookkeeping_failed'}});
 p.ledger.publishEffect=publish;p.ledger.finish=finish;assert.equal(a.launches.memos()[0].state,'completed');
 LaunchJournal.reconcileAll(p.registry,p.ledger);LaunchJournal.reconcileAll(p.registry,p.ledger);
 const events=p.ledger.effects('a').filter(e=>e.result.type==='launch-delegation');
 assert.equal(events.length,1);assert.equal(events[0].result.delegation.delegatorInstance,'parent');assert.equal(p.ledger.drain().complete,true);
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
