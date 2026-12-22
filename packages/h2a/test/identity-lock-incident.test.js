// Loads on 0.98.5 too: the red is a behavioral timeout, never an import error.
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { reclaimOrMint, reclaimOrMintAsync } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/bindings';
import { proofDeps } from './helpers/identity-proof-fixture.mjs';
import { simulatedReboot } from './helpers/legacy-proc-fixture.mjs';
for(const mode of ['sync','async'])test(`incident: ${mode} public binding path recovers a previous-boot legacy and preserves its existing identity`,async t=>{
 const dir=fs.mkdtempSync(join(tmpdir(),'incident-0985-'));const root=join(dir,'store');let restore=()=>{};
 try{const key={host:'claude',providerSessionId:'incident',workspaceId:'ws'};const deps=proofDeps(root,{verifyProof:()=>true,mint:()=>({instance:'claude:incident:id',agentUuid:'incident'}),now:()=>Date.now()});
   const first=reclaimOrMint(root,key,deps);const old=pathToFileURL(join(process.env.IDLOCK_LANE,'base/node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/identity/bindings.js')).href;
   const code=`import {reclaimOrMint} from ${JSON.stringify(old)};reclaimOrMint(${JSON.stringify(root)},${JSON.stringify(key)},{verifyProof:()=>false,mint:()=>process.exit(0),now:()=>Date.now()});`;
   const child=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8'});assert.equal(child.status,0,child.stderr);assert.equal(JSON.parse(fs.readFileSync(join(root,'identity','.lock'))).pid,child.pid);
   restore=simulatedReboot(dir);
   // Same logical budget as the legacy-v6 incident cases: under contention the
   // runner is descheduled between the registry wait (bindings.ts) and the
   // legacy proof pass (identity-fence.ts), and the recovery deadline is read
   // on both sides of a few real milliseconds. Advance the budget by logical
   // ticks instead, keeping the proof and the recovery real.
   let tick=performance.now();t.mock.method(performance,'now',()=>tick++);
   const options={deadlineMs:1000,pollMs:1,onBlocker:blocker=>assert.fail(`${mode} recovery waited on ${blocker.reasonCode}`)};
   const result=mode==='sync'?reclaimOrMint(root,key,deps,options):await reclaimOrMintAsync(root,key,deps,options);
   assert.equal(result.action,'reclaim');assert.equal(result.instance,first.instance);
 }finally{restore();fs.rmSync(dir,{recursive:true,force:true});}
});
