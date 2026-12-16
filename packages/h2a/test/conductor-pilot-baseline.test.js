// Conductor-switch lot 00 baseline (fakes only, no real agent CLI):
// the existing h2a_run headless Muse launch path and the native
// resume path used by the planned conductor pilot must keep their
// current behaviour. Reuses the fixtures of mcp-run.test.js
// (createMcpServer runExecutor, runtimeResult shape,
// buildH2aRunInvocation) and m07-relaunch-characterization.test.js
// (headlessRelauncher with a fake runtime).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  H2A_RUN_API_VERSION,
  buildH2aRunInvocation,
  createMcpServer,
  headlessRelauncher
} from "../dist/index.js";

function runtimeResult(req) {
  return {
    kind: "h2a.run.result",
    version: 1,
    apiVersion: H2A_RUN_API_VERSION,
    runtimeVersion: "0.0.0-fixture",
    ok: true,
    state: "started",
    session: {
      id: req.name,
      tmuxSession: `h2a-${req.name}`,
      pane: "%7",
      profile: req.profile,
      workspace: req.workspace,
      mode: req.headless ? "headless" : "interactive",
      background: true,
      gateway: "direct",
      h2aSidecar: req.h2aSidecar,
      pid: 4242
    },
    attach: req.headless ? null : { command: "h2a", args: ["attach", req.name] }
  };
}

test("conductorPilotPreservesNativeRunAndResume", async () => {
  const workspaceRoot = realpathSync(process.cwd());
  mkdirSync(join(workspaceRoot, "tmp"), { recursive: true });
  const workspace = mkdtempSync(join(workspaceRoot, "tmp", ".h2a-conductor-pilot-"));
  const storeRoot = mkdtempSync(join(workspaceRoot, "tmp", ".h2a-conductor-pilot-store-"));
  try {
    const args = {
      profile: "muse",
      name: "example-pilot",
      workspace,
      prompt: "example conductor brief",
      background: true,
      gateway: "off",
      headless: true,
      h2aSidecar: false,
      model: "muse-ember-1.1",
      effort: "xhigh"
    };
    const captured = [];
    const server = createMcpServer({
      root: storeRoot,
      workspaceRoot,
      runExecutor: (req) => { captured.push(req); return runtimeResult(req); }
    });
    const result = await server.callTool("h2a_run", args);
    assert.equal(result.error, undefined);
    assert.equal(result.state, "started");
    assert.equal(result.session.profile, "muse");
    assert.equal(result.session.mode, "headless");
    // The validated launch request reaches the executor unchanged.
    assert.deepEqual(captured, [args]);

    // The headless Muse invocation is byte-for-byte the existing one:
    // existing lane runner argv, prompt on stdin (never in argv).
    const invocation = buildH2aRunInvocation(captured[0], "/opt/h2a/bin.js");
    assert.deepEqual(invocation.args, [
      "/opt/h2a/bin.js", "run", "muse", workspace,
      "--no-attach", "--background", "--json",
      "--name", "example-pilot", "--prompt-stdin", "--no-h2a", "--no-gw",
      "--model", "muse-ember-1.1", "--effort", "xhigh", "--headless"
    ]);
    assert.equal(invocation.cwd, workspace);
    assert.equal(invocation.input, "example conductor brief");
    assert.ok(!invocation.args.includes("example conductor brief"));

    // Native resume is unchanged: the stored native resume command is
    // relaunched verbatim, detached, in the original workspace. It
    // never goes through h2a_run again and never starts a fresh run.
    const detached = [];
    const runCalls = [];
    const relauncher = headlessRelauncher({
      runtime: {
        run: (...call) => { runCalls.push(call); return true; },
        spawnDetached: (command, options) => { detached.push({ command, options }); return true; }
      }
    });
    const finding = {
      instance: "muse:example-pilot",
      reason: "stopped",
      workStatus: "paused",
      relanceCount: 0,
      launchContext: {
        cwd: workspace,
        command: "muse fresh",
        resumeCommand: "muse resume example-conversation-1"
      }
    };
    assert.equal(await relauncher.relance(finding), true);
    assert.deepEqual(detached, [
      { command: "muse resume example-conversation-1", options: { cwd: workspace } }
    ]);
    assert.deepEqual(runCalls, []);
    assert.deepEqual(captured, [args]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(storeRoot, { recursive: true, force: true });
  }
});
