import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { runAgyHeadless } from "./agy-headless.js";
import { headlessCommand } from "../dist/tmux.js";

// Explicit fake transport lets a regression control OS-independent chunk boundaries.
const fakeOutput = vi.hoisted(() => ({ chunks: [] as ["stdout" | "stderr", string][], exit: 0 }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn: (command: string, ...args: unknown[]) => {
    if (command !== "fake-agy") throw new Error(`unexpected provider command: ${command}`);
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(),
    });
    queueMicrotask(() => {
      for (const [stream, chunk] of fakeOutput.chunks) child[stream].emit("data", Buffer.from(chunk));
      child.emit("close", fakeOutput.exit, null);
    });
    return child;
  } };
});

const quota = 'AGY_ERROR {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 156h32m24s.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}';

describe("AGY review completion", () => {
  const hydrogen = "gemini-4-hydrogen-high";
  const claude = "claude-opus-5-5-high";
  const init = JSON.stringify({ event: "init", conversation_id: "sample" }) + "\n";
  const terminal = JSON.stringify({ event: "result", result: {
    conversation_id: "sample", status: "SUCCESS", response: "sample verdict",
  } });

  async function supervise(model: string, chunks: typeof fakeOutput.chunks, exit = 0, review = true) {
    const dir = mkdtempSync(join(tmpdir(), "agy-review-"));
    vi.stubEnv("XDG_STATE_HOME", dir);
    try {
      fakeOutput.chunks = chunks;
      fakeOutput.exit = exit;
      const resultPath = join(dir, "result.json");
      const result = await runAgyHeadless({ command: "fake-agy", args: [], model, review,
        resultPath, logPath: join(dir, "output.log") });
      expect(JSON.parse(readFileSync(resultPath, "utf8"))).toEqual(result);
      return result;
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.each([
    [hydrogen, init + terminal, "", 7, "agy-process-failed"],
    [hydrogen, init + terminal, "Authentication required. Please visit the URL to log in:\n", 1, "agy-auth-required"],
    [claude, init + terminal, quota, 0, "agy-claude-quota-exhausted"],
    [claude, init + '{"event":"step_update","model":"other"}\n' + terminal, "", 0, "agy-model-mismatch"],
    [hydrogen, init, "", 7, "agy-process-failed"],
    [hydrogen, init, terminal, 0, "agy-review-answer-invalid"],
    [claude, init + terminal + "\n" + terminal, "", 0, "agy-review-answer-invalid"],
  ] as const)("providerFailureWinsOverText ($0, $4, case %#)", async (model, stdout, stderr, exit, code) => {
    const result = await supervise(model, [["stdout", stdout], ["stderr", stderr]], exit);
    expect(result).toMatchObject({ kind: "h2a.run.failure", state: "failed", code, retrySafe: false, retryable: false });
    expect(result).not.toHaveProperty("finalAnswer");
  });

  it.each([
    ["a single result", init + terminal, 0],
    ["duplicate results", init + terminal + "\n" + terminal, 1],
  ] as const)("runs the compiled Claude review supervisor with %s", (_label, frames, status) => {
    const dir = mkdtempSync(join(tmpdir(), "agy-review-"));
    try {
      const result = join(dir, "result.json");
      const provider = `if (process.argv.includes("--review")) process.exit(2);
        process.stdout.write(${JSON.stringify(frames)});`;
      const [command, ...args] = headlessCommand("agy", process.execPath,
        ["-e", provider, "--", "--model", claude], result, join(dir, "output.log"), "", undefined, true);
      expect(command).toBe(process.execPath);
      const child = spawnSync(command!, args, {
        cwd: dir, timeout: 8_000, encoding: "utf8",
        env: { ...process.env, HOME: dir, XDG_STATE_HOME: dir, XDG_RUNTIME_DIR: dir },
      });
      expect(child.status, child.stderr).toBe(status);
      const receipt = JSON.parse(readFileSync(result, "utf8"));
      expect(receipt).toMatchObject({ model: claude, exitCode: 0 });
      if (status === 0) {
        expect(receipt).toMatchObject({ kind: "h2a.run.completion", finalAnswer: "sample verdict" });
      } else {
        expect(receipt).toMatchObject({ kind: "h2a.run.failure", code: "agy-review-answer-invalid" });
        expect(receipt).not.toHaveProperty("finalAnswer");
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("publishes a Claude review and leaves ordinary completions unchanged", async () => {
    const chunks: typeof fakeOutput.chunks = [["stdout", init + terminal]];
    expect(await supervise(claude, chunks)).toMatchObject({
      kind: "h2a.run.completion", finalAnswer: "sample verdict", output: { state: "not-requested" },
    });
    const ordinary = await supervise(hydrogen, chunks, 0, false);
    expect(ordinary.kind).toBe("h2a.run.completion");
    expect(ordinary).not.toHaveProperty("finalAnswer");
  });
});

describe("AGY Claude run-once supervisor with an offline binary", () => {
  it.each(["gemini-4-argon-high", "claude-sonnet-5-5-high", undefined])(
    "terminates the unattended OAuth challenge for model %s", model => {
      const dir = mkdtempSync(join(tmpdir(), "agy-login-"));
      try {
        const prompt = join(dir, "prompt"), log = join(dir, "output.log"), result = join(dir, "result.json");
        const provider = join(dir, "provider.mjs");
        writeFileSync(prompt, "reply with OK");
        writeFileSync(provider, `
          if (!process.env.TMPDIR?.endsWith("/tmp/.h2a-tmp/agy") ||
              process.env.TMP !== process.env.TMPDIR || process.env.TEMP !== process.env.TMPDIR) process.exit(48);
          process.on("SIGTERM", () => process.exit(1));
          process.stderr.write("Authentication required. Please visit ");
          setTimeout(() => process.stderr.write("the URL to log in:\\nprivate-login-link\\n"), 10);
          setTimeout(() => process.exit(45), 1500);
        `);
        const [command, ...args] = headlessCommand("agy", process.execPath,
          [provider, ...(model ? ["--model", model] : [])], result, log, prompt);
        const child = spawnSync(command!, args, {
          cwd: dir, timeout: 8_000,
          env: { ...process.env, HOME: dir, XDG_STATE_HOME: join(dir, "state"), XDG_RUNTIME_DIR: dir },
        });
        expect(child.error).toBeUndefined();
        expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({
          kind: "h2a.run.failure", state: "failed", code: "agy-auth-required", exitCode: 1, retrySafe: false,
        });
        expect(readFileSync(log, "utf8")).not.toContain("private-login-link");
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  );

  it("keeps a successful Gemini response that quotes the login diagnostic", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-reply-"));
    try {
      const result = join(dir, "result.json"), log = join(dir, "output.log");
      const diagnostic = "Authentication required. Please visit the URL to log in:";
      const [command, ...args] = headlessCommand("agy", process.execPath,
        ["-e", `console.log(${JSON.stringify(diagnostic)})`], result, log, "");
      const child = spawnSync(command!, args, {
        cwd: dir, timeout: 8_000, env: { ...process.env, HOME: dir, XDG_STATE_HOME: dir, XDG_RUNTIME_DIR: dir },
      });
      expect(child.status).toBe(0);
      const completed = JSON.parse(readFileSync(result, "utf8"));
      expect(completed).toMatchObject({ kind: "h2a.run.completion", state: "done", exitCode: 0 });
      expect(completed).not.toHaveProperty("quota");
      expect(completed).not.toHaveProperty("model");
      expect(readFileSync(log, "utf8").trim()).toBe(diagnostic);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([
    ["model before a large event", [["stdout", JSON.stringify({model:"gemini-4-argon"})+'\n'+JSON.stringify({text:"x".repeat(80_000)})+'\n']], 0, "agy-model-mismatch"],
    ["preliminary quota then reset", [["stderr", 'Error: 429 quota exceeded\n'], ["stderr", quota+'\n']], 1, "agy-claude-quota-exhausted"],
    ["quota before a large event", [["stdout", quota+'\n'+'x'.repeat(80_000)+'\n']], 1, "agy-claude-quota-exhausted"],
    ["plain quota split before reset", [["stderr", 'Error: 429 quota exceeded. Resets in '], ["stderr", '2h.\n']], 1, "agy-claude-quota-exhausted"],
    ["ordinary non-zero exit", [], 7, "agy-process-failed"],
  ] as const)("preserves %s", async (_name, chunks, exit, code) => {
    const dir=mkdtempSync(join(tmpdir(),"agy-chunks-"));
    const previous=process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME=join(dir,"state");
    try {
      fakeOutput.chunks=chunks.map(([stream, text])=>[stream,text]);
      fakeOutput.exit=exit;
      const before=Date.now();
      const result=await runAgyHeadless({command:"fake-agy",args:[],model:"claude-opus-5-5-high",
        resultPath:join(dir,"result.json"),logPath:join(dir,"output.log")});
      expect(result.code).toBe(code);
      expect(result.kind).toBe("h2a.run.failure");
      expect(result.retrySafe).toBe(false);
      if(code==="agy-claude-quota-exhausted") {
        const duration=_name.startsWith("plain")?7_200_000:(156*3600+32*60+24)*1000;
        expect(Date.parse(result.resetsAt as string)).toBeGreaterThanOrEqual(before+duration);
        expect(Date.parse(result.resetsAt as string)).toBeLessThanOrEqual(Date.now()+duration);
      }
    } finally {
      if(previous===undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME=previous;
      rmSync(dir,{recursive:true,force:true});
    }
  });
  it("retains a split quota diagnostic when stdout arrives between stderr chunks", () => {
    const dir=mkdtempSync(join(tmpdir(),"agy-split-"));
    try {
      const split=quota.indexOf("156h")+4;
      writeFileSync(join(dir,"prompt"),"review this");
      writeFileSync(join(dir,"fake.mjs"),`process.stdin.resume();process.stdin.on('end',()=>{process.stderr.write(${JSON.stringify(quota.slice(0,split))});setTimeout(()=>{process.stdout.write('working\\n');setTimeout(()=>{process.stderr.write(${JSON.stringify(quota.slice(split)+"\n")});},20);},20);});`);
      const child=spawnSync(process.execPath,[fileURLToPath(new URL("../dist/agy-headless.js", import.meta.url)),
        join(dir,"result.json"),join(dir,"output.log"),join(dir,"prompt"),"claude-opus-5-5-high","",process.execPath,join(dir,"fake.mjs")],{
        env:{...process.env,HOME:dir,XDG_RUNTIME_DIR:dir,XDG_STATE_HOME:join(dir,"state")},encoding:"utf8",timeout:10_000});
      const result=JSON.parse(readFileSync(join(dir,"result.json"),"utf8"));
      expect(result.code).toBe("agy-claude-quota-exhausted");
      expect(result.quota.resetsAt).toBeTypeOf("string");
      expect(child.status,child.stderr).toBe(1);
    }finally{rmSync(dir,{recursive:true,force:true});}
  });
  it.each([
    ["written", "claude-sonnet-5-5-medium", undefined],
    ["missing", "claude-sonnet-5-5-medium", "agy-output-missing"],
    ["unchanged", "claude-sonnet-5-5-medium", "agy-output-missing"],
    ["written", "gemini-4-argon", "agy-model-mismatch"],
  ])("reports output=%s and observed model=%s", (outputState, reportedModel, code) => {
    const dir=mkdtempSync(join(tmpdir(),"agy-completion-"));
    try {
      const artifact=join(dir,"review.md");
      if(outputState==="unchanged") writeFileSync(artifact,"old review");
      writeFileSync(join(dir,"prompt"),"challenge this");
      writeFileSync(join(dir,"fake.mjs"),`import fs from 'node:fs'; process.stdin.resume(); process.stdin.on('end',()=>{${outputState==="written"?`fs.writeFileSync(${JSON.stringify(artifact)},'review');`:""} console.log(JSON.stringify({model:${JSON.stringify(reportedModel)}}));});`);
      const child=spawnSync(process.execPath,[fileURLToPath(new URL("../dist/agy-headless.js", import.meta.url)),
        join(dir,"result.json"),join(dir,"output.log"),join(dir,"prompt"),"claude-sonnet-5-5-medium",artifact,process.execPath,join(dir,"fake.mjs")],{
        env:{...process.env,HOME:dir,XDG_RUNTIME_DIR:dir,XDG_STATE_HOME:join(dir,"state")},encoding:"utf8",timeout:10_000});
      expect(child.status,child.stderr).toBe(code?1:0);
      const result=JSON.parse(readFileSync(join(dir,"result.json"),"utf8"));
      expect(result.code).toBe(code);
      expect(result.output.state).toBe(outputState);
      expect(result.effectiveModel).toBe(reportedModel);
      expect(result.quota).toEqual({status:"unknown"});
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
  it.each([0, 1])("returns quota-exhausted on provider exit %i with missing output and no fallback", exit => {
    const dir = mkdtempSync(join(tmpdir(), "agy-quota-"));
    try {
      const prompt = "challenge the design; $(must-not-run)";
      writeFileSync(join(dir, "prompt"), prompt, { mode: 0o600 });
      writeFileSync(join(dir, "fake.mjs"), `import fs from 'node:fs'; let input=''; process.stdin.on('data',c=>input+=c); process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(join(dir,"seen.json"))},JSON.stringify({args:process.argv.slice(2),input})); console.error(${JSON.stringify(quota)}); process.exit(${exit});});`);
      const before = Date.now();
      const child = spawnSync(process.execPath, [fileURLToPath(new URL("../dist/agy-headless.js", import.meta.url)),
        join(dir, "result.json"), join(dir, "output.log"), join(dir, "prompt"), "claude-opus-5-5-high", join(dir,"review.md"),
        process.execPath, join(dir,"fake.mjs"), "--model", "claude-opus-5-5-high"], {
        env: { ...process.env, XDG_STATE_HOME: join(dir,"state"), XDG_RUNTIME_DIR: dir, HOME: dir }, encoding: "utf8", timeout: 10_000 });
      expect(child.status, child.stderr).toBe(1);
      const result = JSON.parse(readFileSync(join(dir,"result.json"),"utf8"));
      expect(result.code).toBe("agy-claude-quota-exhausted");
      expect(result.exitCode).toBe(exit);
      expect(result.output).toEqual({ path: join(dir,"review.md"), state: "missing" });
      expect(result.retryable).toBe(false);
      expect(result.retrySafe).toBe(false);
      const reset = Date.parse(result.resetsAt);
      const duration = (156*3600+32*60+24)*1000;
      expect(reset).toBeGreaterThanOrEqual(before+duration);
      expect(reset).toBeLessThanOrEqual(Date.now()+duration);
      expect(result.quota.resetsAt).toBe(result.resetsAt);
      expect(JSON.parse(readFileSync(join(dir,"state/h2a/agy-claude-quota.json"),"utf8"))).toEqual(result.quota);
      expect(result.model).toBe("claude-opus-5-5-high");
      expect(result.effectiveModel).toBe("unknown");
      expect(JSON.parse(readFileSync(join(dir,"seen.json"),"utf8"))).toEqual({ args:["--model","claude-opus-5-5-high"],input:prompt });
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
});
