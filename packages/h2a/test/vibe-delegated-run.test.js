import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { appendConductorClaim } from "../dist/runtime/governance/claims.js";
import { authorizeMcpVibeDelegation } from "../dist/runtime/governance/vibe-delegation.js";
import { createLocalStore } from "../dist/runtime/local-files/store.js";
import { writePresence } from "../dist/runtime/local-files/presence.js";
import { buildH2aRunInvocation, createH2aRunLauncher, handleH2aRun, validateH2aRunRequest } from "../dist/runtime/mcp/agent-launch.js";

function fixture(t) {
  const scratch = join(process.cwd(), ".tmp");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "vibe-mcp-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "lane");
  const main = join(root, "checkout");
  const bus = join(root, "bus");
  mkdirSync(workspace);
  mkdirSync(main);
  return { root, workspace, main, bus };
}

const delegation = { origin: "mcp:h2a_run", delegatorInstance: "codex:fixture:aaaaaaaaaaaa", delegatorTmuxSession: "h2a-fixture" };
const workspaceId = "ws:aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa";

test("headless Vibe needs an explicit build role and keeps the interactive default", t => {
  const { root, workspace } = fixture(t);
  const args = { profile: "vibe", name: "fixture-vibe", workspace, prompt: "Fictitious brief", background: true, model: "GLM" };
  // No role: a plain detached session stays interactive, so a resume remains possible.
  const plain = validateH2aRunRequest(args, root);
  assert.equal(plain.headless, false);
  assert.equal(plain.h2aSidecar, true);
  assert.ok(buildH2aRunInvocation(plain, "/fictional/h2a").args.includes("--interactive"));
  assert.equal(validateH2aRunRequest({ ...args, role: "review" }, root).headless, false);
  const request = validateH2aRunRequest({ ...args, role: "build" }, root);
  assert.equal(request.headless, true);
  assert.equal(request.h2aSidecar, false);
  assert.equal(request.model, "GLM");
  assert.equal(validateH2aRunRequest({ ...args, role: "build", headless: false }, root).headless, false);
  assert.throws(() => validateH2aRunRequest({ ...args, role: "build", h2aSidecar: true }, root), /sidecar/);
  assert.throws(() => validateH2aRunRequest({ ...args, role: "review", headless: true }, root), /delegated builds/);
  assert.throws(() => validateH2aRunRequest({ ...args, role: "build", idleTimeoutMs: 1 }, root), /idleTimeoutMs/);
  assert.match(handleH2aRun({ ...args, role: "build" }, root, () => assert.fail("must not launch without delegation")).error, /authenticated conductor or swarm/);
  const interactive = validateH2aRunRequest({ ...args, headless: false }, root);
  assert.equal(interactive.h2aSidecar, true);
  assert.ok(buildH2aRunInvocation(interactive, "/fictional/h2a").args.includes("--interactive"));
});

for (const role of ["claim", "CONTROL"]) {
  test(`Vibe delegation resolves a live ${role} only in the authorized workspace`, t => {
    const { root, workspace, main, bus } = fixture(t);
    const store = createLocalStore({ root: bus });
    const instance = delegation.delegatorInstance;
    const at = new Date().toISOString();
    writePresence(bus, {
      sessionId: "sess:fixture", instance, startedAt: at, heartbeatAt: at, state: "live",
      workspace: { id: workspaceId, path: main, host: "codex", label: "fixture" },
      launchContext: { cwd: main, command: "fixture", nativePty: { session: delegation.delegatorTmuxSession } },
      interests: { scopes: ["scope:default"], negotiations: [] }, subscribedTopics: [],
    });
    assert.throws(() => authorizeMcpVibeDelegation(bus, workspace, main, delegation), /authorized/);
    if (role === "claim") appendConductorClaim(bus, { type: "claim", workspaceId, instance, at });
    else store.registerInstance({ id: instance, instance, roles: [role], scopes: ["scope:default"], capabilities: [],
      endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: at });
    assert.doesNotThrow(() => authorizeMcpVibeDelegation(bus, workspace, main, delegation));
    assert.throws(() => authorizeMcpVibeDelegation(bus, workspace, root, delegation), /authorized/);
    assert.throws(() => authorizeMcpVibeDelegation(bus, workspace, main,
      { ...delegation, delegatorTmuxSession: "h2a-other-fixture" }), /authorized/);
  });
}

test("the same MCP request returns the Vibe stalled receipt with output paths", t => {
  const { root, workspace } = fixture(t);
  const runDir = join(workspace, ".h2a", "runs", "fixture-vibe");
  mkdirSync(runDir, { recursive: true });
  const logs = { path: join(runDir, "output.log") };
  const result = { path: join(runDir, "result.json") };
  let starts = 0;
  const launch = createH2aRunLauncher(() => { starts++; return { state: "started", logs, result }; });
  const args = { profile: "vibe", name: "fixture-vibe", workspace, prompt: "Fictitious brief", background: true, role: "build" };
  assert.equal(handleH2aRun(args, root, launch, delegation).state, "started");
  writeFileSync(result.path, JSON.stringify({ kind: "h2a.run.failure", version: 1, state: "stalled", code: "vibe-stalled" }));
  assert.deepEqual(handleH2aRun(args, root, launch, delegation), {
    kind: "h2a.run.failure", version: 1, state: "stalled", code: "vibe-stalled", launchId: "fixture-vibe", logs, result,
  });
  assert.equal(starts, 1);
});
