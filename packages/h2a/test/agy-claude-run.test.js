import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { buildH2aRunInvocation, executeH2aRunWithSpawn, handleH2aRun, validateH2aRunRequest, createH2aRunLauncher } from "../dist/runtime/mcp/agent-launch.js";
import { runCli } from "../dist/cli.js";

function workspace(fn) {
  const base = join(process.cwd(), "tmp");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, ".agy-workspace-"));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const request = workspace => ({ profile: "agy", name: "agy-review", workspace, prompt: "challenge this; $(must-not-run)", background: true,
  gateway: "off", headless: true, h2aSidecar: false, model: "claude-opus-5-5-low" });

test("AGY MCP maps max to high in both the model suffix and effort, preserving stdin", () => workspace(dir => {
  const req = validateH2aRunRequest({ ...request(dir), effort: "max", role: "build", allowClaudeBuild: true, outputFile: join(dir,"review.md") }, dir);
  assert.equal(req.effort, "high");
  assert.equal(req.model, "claude-opus-5-5-high");
  const invocation = buildH2aRunInvocation(req);
  assert.equal(invocation.input, req.prompt);
  assert.ok(invocation.args.includes("--allow-claude-build"));
  assert.ok(invocation.args.includes("--output-file"));
  assert.ok(!invocation.args.some(arg => arg.includes(req.prompt)));
}));

test("AGY MCP normalizes bare and max model tokens and refuses unsupported suffixes before launch", () => workspace(dir => {
  for (const family of ["opus", "sonnet"]) {
    const model = `claude-${family}-5-5`;
    assert.equal(validateH2aRunRequest({...request(dir),model,effort:"max"},dir).model,`${model}-high`);
    assert.equal(validateH2aRunRequest({...request(dir),model:`${model}-max`},dir).model,`${model}-high`);
    for (const suffix of ["xhigh","extreme"]) {
      let calls=0;
      const result=handleH2aRun({...request(dir),model:`${model}-${suffix}`},dir,()=>{calls++;});
      assert.equal(result.code,"agy-effort-unsupported");
      assert.equal(calls,0);
    }
  }
}));

test("AGY MCP ignores an old completion when a headless name is reused", () => workspace(dir => {
  const req=validateH2aRunRequest(request(dir),dir);
  const path=join(dir,"result.json");
  const old={kind:"h2a.run.completion",version:1,state:"done",model:req.model,output:{state:"written"}};
  writeFileSync(path,JSON.stringify(old));
  utimesSync(path,new Date(0),new Date(0));
  let calls=0;
  const launch=createH2aRunLauncher(()=>{calls++;return {state:"started",result:{path}};});
  assert.equal(launch(req).state,"started");
  assert.equal(launch(req).state,"started");
  const fresh={kind:"h2a.run.failure",version:1,state:"failed",code:"agy-claude-quota-exhausted",retrySafe:false,model:req.model};
  writeFileSync(path,JSON.stringify(fresh));
  assert.equal(launch(req).code,fresh.code);
  assert.equal(calls,1);
}));

test("AGY MCP preserves a typed non-zero provider completion", () => workspace(dir => {
  const req=validateH2aRunRequest(request(dir),dir);
  const failure={kind:"h2a.run.failure",version:1,state:"failed",code:"agy-process-failed",retrySafe:false,retryable:false,exitCode:7,model:req.model};
  assert.equal(executeH2aRunWithSpawn(req,()=>({status:1,stdout:JSON.stringify(failure),stderr:""})).code,failure.code);
}));

test("AGY MCP reports the durable Gemini outcome on a same-name poll", () => workspace(dir => {
  const req = validateH2aRunRequest({ ...request(dir), model: "gemini-4-argon-high" }, dir);
  const path = join(dir, ".h2a", "runs", req.name, "result.json");
  mkdirSync(join(dir, ".h2a", "runs", req.name), { recursive: true });
  const previous = { kind: "h2a.run.completion", version: 1, state: "done", exitCode: 0 };
  writeFileSync(path, JSON.stringify(previous));
  let launches = 0;
  const launch = createH2aRunLauncher(() => {
    launches++;
    return { state: "started", result: { path } };
  });
  assert.equal(launch(req).state, "started");
  assert.equal(launch(req).state, "started");
  const failure = { kind: "h2a.run.failure", version: 1, state: "failed", exitCode: 1,
    code: "agy-auth-required", retrySafe: false };
  writeFileSync(path, JSON.stringify(failure));
  assert.equal(launch(req).code, failure.code);
  assert.equal(launch(req).state, "failed");
  assert.equal(launches, 1);
}));

test("AGY MCP reads a legacy Gemini exit receipt written after handoff", () => workspace(dir => {
  const req = validateH2aRunRequest({ ...request(dir), model: "gemini-4-argon-high" }, dir);
  const path = join(dir, "result.json");
  const launch = createH2aRunLauncher(() => ({ state: "started", result: { path } }));
  assert.equal(launch(req).state, "started");
  writeFileSync(path, JSON.stringify({ state: "done", exitCode: 1 }));
  assert.equal(launch(req).state, "started");
  writeFileSync(path, JSON.stringify({ state: "failed", exitCode: 1 }));
  assert.deepEqual(launch(req), {
    kind: "h2a.run.failure", version: 1, state: "failed", exitCode: 1,
    launchId: req.name, result: { path }, logs: undefined,
    code: "agy-process-failed", error: "AGY exited with code 1", retrySafe: false,
  });
}));

test("AGY MCP accepts a new result whose filesystem timestamp lags the launch clock", () => workspace(dir => {
  const req=validateH2aRunRequest(request(dir),dir);
  const path=join(dir,".h2a/runs",req.name,"result.json");
  mkdirSync(join(dir,".h2a/runs",req.name),{recursive:true});
  const launch=createH2aRunLauncher(()=>({state:"started",result:{path}}));
  const filesystemTime=(Date.now()-4)/1000;
  assert.equal(launch(req).state,"started");
  const fresh={kind:"h2a.run.failure",version:1,state:"failed",code:"agy-claude-quota-exhausted",resetsAt:"2026-10-24T03:27:24Z"};
  writeFileSync(path,JSON.stringify(fresh));
  utimesSync(path,filesystemTime,filesystemTime);
  assert.equal(launch(req).code,fresh.code);
  assert.equal(launch(req).resetsAt,fresh.resetsAt);
}));

test("AGY MCP excludes an existing custom result path even with a future timestamp", () => workspace(dir => {
  const req=validateH2aRunRequest(request(dir),dir);
  const path=join(dir,"custom-result.json");
  writeFileSync(path,JSON.stringify({kind:"h2a.run.completion",version:1,state:"done"}));
  utimesSync(path,new Date(Date.now()+60_000),new Date(Date.now()+60_000));
  let calls=0;
  const launch=createH2aRunLauncher(()=>{calls++;return {state:"started",result:{path}};});
  assert.equal(launch(req).state,"started");
  assert.equal(launch(req).state,"started");
  const fresh={kind:"h2a.run.failure",version:1,state:"failed",code:"agy-claude-quota-exhausted"};
  writeFileSync(path,JSON.stringify(fresh));
  utimesSync(path,new Date(0),new Date(0));
  assert.equal(launch(req).code,fresh.code);
  assert.equal(calls,1);
}));

test("AGY MCP surfaces an auto-denied tool as a failed run, never as done", () => workspace(dir => {
  const req=validateH2aRunRequest(request(dir),dir);
  const runDir=join(dir,".h2a/runs",req.name);
  mkdirSync(runDir,{recursive:true});
  const path=join(runDir,"result.json");
  const launch=createH2aRunLauncher(()=>{
    return {state:"started",result:{path}};
  });
  assert.equal(launch(req).state,"started");
  // The supervisor exits 0 but records the auto-denial it observed.
  const denied={kind:"h2a.run.failure",version:1,state:"failed",exitCode:0,code:"agy-permission-denied",
    error:"AGY auto-denied a tool in headless mode",deniedActions:[{action:"command",display_name:"Bash"}],retrySafe:false};
  writeFileSync(path,JSON.stringify(denied));
  utimesSync(path,new Date(0),new Date(0));
  const result=launch(req);
  assert.equal(result.state,"failed");
  assert.equal(result.code,"agy-permission-denied");
  assert.deepEqual(result.deniedActions,[{action:"command",display_name:"Bash"}]);
  assert.notEqual(result.state,"done");
}));

test("AGY MCP reads a canonical completion published before the launch response", () => workspace(dir => {  const req=validateH2aRunRequest(request(dir),dir);
  const path=join(dir,".h2a/runs",req.name,"result.json");
  mkdirSync(join(dir,".h2a/runs",req.name),{recursive:true});
  const completed={kind:"h2a.run.completion",version:1,state:"done",model:req.model};
  const launch=createH2aRunLauncher(()=>{
    writeFileSync(path,JSON.stringify(completed));
    utimesSync(path,new Date(0),new Date(0));
    return {state:"started",result:{path}};
  });
  assert.equal(launch(req).state,"started");
  assert.equal(launch(req).state,"done");
}));

test("AGY MCP rejects the previous result generation even with a future timestamp", () => workspace(dir => {
  const req=validateH2aRunRequest(request(dir),dir);
  const runDir=join(dir,".h2a/runs",req.name);
  mkdirSync(runDir,{recursive:true});
  const path=join(runDir,"result.json");
  const old={kind:"h2a.run.completion",version:1,state:"done",model:req.model};
  writeFileSync(path,JSON.stringify(old));
  utimesSync(path,new Date(Date.now()+60_000),new Date(Date.now()+60_000));
  const launch=createH2aRunLauncher(()=>({state:"started",result:{path}}));
  assert.equal(launch(req).state,"started");
  assert.equal(launch(req).state,"started");
  const fresh={kind:"h2a.run.failure",version:1,state:"failed",code:"agy-claude-quota-exhausted",retrySafe:false,model:req.model};
  writeFileSync(path,JSON.stringify(fresh));
  assert.equal(launch(req).code,fresh.code);
}));

test("AGY MCP refuses xhigh and builds without opt-in before executing", () => workspace(dir => {
  let calls = 0;
  for (const [extra, code] of [[{ effort: "xhigh" }, "agy-effort-unsupported"], [{ role: "build" }, "agy-claude-build-requires-opt-in"]]) {
    const result = handleH2aRun({ ...request(dir), ...extra }, dir, () => { calls++; });
    assert.equal(result.code, code);
  }
  assert.equal(calls, 0);
}));

test("AGY MCP accepts all six Claude models and preserves review and challenge roles", () => workspace(dir => {
  for (const family of ["opus", "sonnet"]) for (const effort of ["low", "medium", "high"]) for (const role of ["review", "challenge"]) {
    const model = `claude-${family}-5-5-${effort}`;
    const req = validateH2aRunRequest({ ...request(dir), model, role, effort }, dir);
    assert.equal(req.model, model);
    assert.equal(req.role, role);
  }
}));

test("AGY MCP rejects a result that reports Argon instead of the launched Claude", () => workspace(dir => {
  const req = validateH2aRunRequest(request(dir),dir);
  const value = { kind:"h2a.run.result", version:1,apiVersion:"h2a.run/v1",runtimeVersion:"0.98.6",ok:true,state:"started",
    session:{id:req.name,tmuxSession:"h2a-agy-review",profile:"agy",workspace:dir,host:"native",mode:"headless",background:true,gateway:"direct",h2aSidecar:false,pid:123,
      model:req.model,modelSource:"launch-argument",effectiveModel:"unknown"},attach:null };
  const run = () => executeH2aRunWithSpawn(req,() => ({ status:0,stdout:JSON.stringify(value),stderr:"" }));
  assert.equal(run().session.model, req.model);
  value.session.model = "gemini-4-argon";
  assert.throws(run,/invalid h2a.run.result/);
}));

test("AGY MCP polls a late quota failure without launching again", () => workspace(dir => {
  const req = validateH2aRunRequest(request(dir),dir);
  const path = join(dir,"result.json");
  let calls = 0;
  const launch = createH2aRunLauncher(() => { calls++; return {state:"started",result:{path}}; });
  assert.equal(launch(req).state,"started");
  const failure = {kind:"h2a.run.failure",version:1,state:"failed",code:"agy-claude-quota-exhausted",retrySafe:false,retryable:false,
    quota:{status:"exhausted",resetsAt:"2026-10-24T03:27:24Z"},output:{state:"missing"}};
  writeFileSync(path,JSON.stringify(failure));
  assert.equal(launch(req).code,failure.code);
  assert.equal(launch(req).output.state,"missing");
  assert.equal(calls,1);
  assert.equal(executeH2aRunWithSpawn(req,()=>({status:1,stdout:JSON.stringify(failure),stderr:""})).code,failure.code);
}));

test("AGY MCP accepts a fast headless completion and refuses a different completion model", () => workspace(dir => {
  const req=validateH2aRunRequest(request(dir),dir);
  const completed={kind:"h2a.run.completion",version:1,state:"done",exitCode:0,model:req.model,
    modelSource:"launch-argument",effectiveModel:req.model,quota:{status:"unknown"},output:{state:"written"}};
  const run=()=>executeH2aRunWithSpawn(req,()=>({status:0,stdout:JSON.stringify(completed),stderr:""}));
  assert.equal(run().model,req.model);
  completed.model="gemini-4-argon";
  assert.throws(run,/invalid h2a.run.result/);
}));

test("AGY doctor exposes only last observed quota, otherwise unknown", async () => {
  const { readAgyClaudeQuotaStatus, writeAgyClaudeQuotaStatus } = await import("../dist/runtime/agy-claude.js");
  workspace(dir => {
  const path=join(dir,"quota.json");
  assert.deepEqual(readAgyClaudeQuotaStatus(path),{status:"unknown"});
  const observation={status:"exhausted",observedAt:"2026-10-17T14:55:00Z",resetsAt:"2026-10-24T03:27:24Z"};
  writeAgyClaudeQuotaStatus(observation);
  let stdout="";
  runCli(["doctor","--root",dir,"--skip-hosts"],{stdout:{write:s=>stdout+=s},stderr:{write:()=>{}},cwd:()=>dir});
  assert.deepEqual(JSON.parse(stdout).agyClaudeQuota,observation);
  });
});

test("AGY CLI refuses xhigh and unapproved builds before consulting a terminal host", () => workspace(dir => {
  for (const [extra,code] of [
    [["--effort","xhigh"],"agy-effort-unsupported"],
    [["--model","gemini-4-carbon","--effort","max"],"agy-effort-unsupported"],
    [["--role","build"],"agy-claude-build-requires-opt-in"],
  ]) {
    const baseModel = extra.includes("--model") ? [] : ["--model","claude-opus-5-5-high"];
    const result=spawnSync(process.execPath,["--input-type=module","-e",
      'import {main} from "./packages/h2a-runtime/dist/index.js"; process.exitCode=await main([process.execPath,"h2a",...process.argv.slice(1)]);',
      "run","agy",dir,"--background","--no-attach","--json",...baseModel,...extra],{
      cwd:process.cwd(),env:{...process.env,HOME:dir,XDG_RUNTIME_DIR:dir,XDG_CONFIG_HOME:dir,XDG_STATE_HOME:dir},encoding:"utf8",timeout:10_000});
    assert.equal(result.status,2,result.stderr);
    assert.equal(JSON.parse(result.stdout).code,code);
    assert.doesNotMatch(result.stderr,/native PTY host|tmux is not installed/);
  }
}));

test("h2a_run accepts gemini-4-carbon on agy, preserves embedded Gemini effort, refuses effort max for it, and resolves claude-fable-5-2 and its alias", () => workspace(dir => {
  for (const effort of ["low", "medium", "high"]) {
    const req = validateH2aRunRequest({ ...request(dir), model: "gemini-4-carbon", effort }, dir);
    assert.equal(req.model, "gemini-4-carbon");
    assert.equal(req.effort, effort);
  }
  const aliasReq = validateH2aRunRequest({ ...request(dir), model: "carbon", effort: "high" }, dir);
  assert.equal(aliasReq.model, "gemini-4-carbon");
  assert.equal(aliasReq.effort, "high");

  for (const [embeddedModel, expectedModel, expectedEffort] of [
    ["gemini-4-carbon-high", "gemini-4-carbon", "high"],
    ["gemini-4-carbon-low", "gemini-4-carbon", "low"],
    ["carbon-high", "gemini-4-carbon", "high"],
    ["gemini-4-argon-high", "gemini-4-argon-high", "high"],
    ["gemini-4-argon-low", "gemini-4-argon-low", "low"],
    ["argon-high", "gemini-4-argon-high", "high"],
  ]) {
    const embeddedReq = validateH2aRunRequest({ ...request(dir), model: embeddedModel }, dir);
    assert.equal(embeddedReq.model, expectedModel);
    assert.equal(embeddedReq.effort, expectedEffort);
    const inv = buildH2aRunInvocation(embeddedReq, "/opt/h2a/bin.js");
    const modelIdx = inv.args.indexOf("--model");
    const effortIdx = inv.args.indexOf("--effort");
    assert.ok(modelIdx >= 0 && inv.args[modelIdx + 1] === expectedModel);
    assert.ok(effortIdx >= 0 && inv.args[effortIdx + 1] === expectedEffort);
  }

  assert.throws(
    () => validateH2aRunRequest({ ...request(dir), model: "gemini-4-carbon", effort: "max" }, dir),
    (err) => err?.code === "agy-effort-unsupported" && /gemini-4-carbon.*low\|medium\|high.*max/i.test(err.message),
  );
  assert.throws(
    () => validateH2aRunRequest({ ...request(dir), model: "gemini-4-carbon-max", effort: "high" }, dir),
    (err) => err?.code === "agy-effort-unsupported" && /gemini-4-carbon.*low\|medium\|high.*max/i.test(err.message),
  );

  for (const fableInput of ["claude-fable-5-2", "fable-5.2", "fable-5-2", "fable"]) {
    const fableReq = validateH2aRunRequest(
      { ...request(dir), profile: "claude", model: fableInput, effort: "high" },
      dir,
    );
    assert.equal(fableReq.model, "claude-fable-5-2");
    assert.equal(fableReq.effort, "high");
  }
}));
