import { fixtureAttachment, fixtureCommit, seedClaimHistory, seedVerifiedClaim } from "./helpers/claim-history.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  activeConductorClaims,
  conductorFor,
  createLocalStore,
  createMcpServer,
  deriveWorkspaceId,
  listConductorClaims,
  runCli,
  writePresence
} from "../dist/index.js";
import { durableWorkspaceId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";


// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpRoot(prefix) {
  return join(mkdtempSync(join(tmpdir(), prefix)), ".h2a");
}

function captureStreams(cwd) {
  let stdout = "";
  let stderr = "";
  return {
    stdout: { write: (c) => void (stdout += c) },
    stderr: { write: (c) => void (stderr += c) },
    cwd: () => cwd,
    get stdoutText() { return stdout; },
    get stderrText() { return stderr; }
  };
}

const WS_A = "ws:aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa";
const WS_B = "ws:bbbbbbbb-bbbb-5bbb-8bbb-bbbbbbbbbbbb";

function makeSession(overrides) {
  return {
    sessionId: `sess:${Math.random().toString(36).slice(2)}`,
    instance: "claude:test:aaaaaaaaaaaa",
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    state: "live",
    interests: { scopes: ["scope:default"], negotiations: [] },
    subscribedTopics: [],
    ...overrides
  };
}

function registerInstance(store, id, roles) {
  store.registerInstance({
    id,
    instance: id,
    roles: roles ?? ["AGENTS"],
    scopes: ["scope:default"],
    capabilities: [],
    endpoints: [],
    publicKeys: [],
    acceptedPolicies: [],
    createdAt: new Date().toISOString()
  });
}

test("an rc.11 path claim with uncertain clone blocks election and unverified release", t => {
  const checkout = realpathSync(mkdtempSync(join(tmpdir(), "claim-upgrade-")));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: checkout };
  const git = (...args) => execFileSync("git", args, { cwd: checkout, env, stdio: "pipe" });
  git("init", "-q");
  fixtureCommit(checkout);

  const root = join(checkout, ".h2a");
  const store = createLocalStore({ root });
  const workspaceId = durableWorkspaceId(checkout);
  assert.match(workspaceId, /^ws:[a-f0-9]{64}$/);
  const machineId = ["/etc/machine-id", "/var/lib/dbus/machine-id"]
    .map(path => {
      try { return readFileSync(path, "utf8").trim(); } catch { return ""; }
    })
    .find(Boolean) || hostname() || "unknown-machine";
  const legacyId = deriveWorkspaceId({ machineId, path: checkout });
  const first = "claude:first:aaaaaaaaaaaa";
  const second = "codex:second:bbbbbbbbbbbb";
  for (const instance of [first, second]) {
    writePresence(root, makeSession({ instance, workspace: { id: workspaceId, path: checkout, host: "claude", label: "fixture" } }));
  }
  seedClaimHistory(root, { type: "claim", workspaceId: legacyId, instance: first, at: "2026-01-01T00:01:00.000Z" });
  seedClaimHistory(root, { type: "claim", workspaceId, instance: second, at: "2026-01-01T00:02:00.000Z" });
  // A delayed older release cannot erase the first claim across ids.
  seedClaimHistory(root, { type: "release", workspaceId, instance: first, at: "2026-01-01T00:00:00.000Z" });
  const mcp = createMcpServer({ root, store });
  const call = args => mcp.callTool("h2a_conductor", args);
  assert.equal(call({ workspacePath: checkout }).conductor, null);
  assert.equal(call({ workspaceId }).conductor, null);
  const streams = captureStreams(checkout);
  assert.equal(runCli(["conductor", "release", "--instance", first, "--workspace", checkout, "--root", root], streams), 2);
  assert.equal(listConductorClaims(root).length, 3);
});

// ---------------------------------------------------------------------------
// Test 1: Claim then release → no active claim
// ---------------------------------------------------------------------------
test("claims store: claim then release → no active claim for that instance", () => {
  const root = tmpRoot("h2a-claim-t1-");
  try {
    createLocalStore({ root });
    const instance = "claude:a:aaaaaaaaaaaa";

    seedClaimHistory(root, { type: "claim", workspaceId: WS_A, instance, at: "2026-01-01T00:00:00.000Z" });
    seedClaimHistory(root, { type: "release", workspaceId: WS_A, instance, at: "2026-01-01T00:01:00.000Z" });

    const all = listConductorClaims(root);
    assert.equal(all.length, 2, "both events persisted");

    const active = activeConductorClaims(root, WS_A);
    assert.equal(active.length, 0, "after release, no active claim");
  } finally {
    rmSync(root.replace("/.h2a", ""), { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 2: Two claims both live → activeConductorClaims returns [A, B] (A first);
//          conductorFor → conductor = null
// ---------------------------------------------------------------------------
test("claims store: two claims (A earlier, B later) both live → conductor = null", () => {
  const root = tmpRoot("h2a-claim-t2-");
  try {
    const store = createLocalStore({ root });
    const instanceA = "claude:a:aaaaaaaaaaaa";
    const instanceB = "codex:b:bbbbbbbbbbbb";
    registerInstance(store, instanceA, ["AGENTS"]);
    registerInstance(store, instanceB, ["AGENTS"]);

    // A claims first (earlier `at`)
    seedClaimHistory(root, { type: "claim", workspaceId: WS_A, instance: instanceA, at: "2026-01-01T00:00:00.000Z" });
    // B claims second (later `at`)
    seedClaimHistory(root, { type: "claim", workspaceId: WS_A, instance: instanceB, at: "2026-01-01T00:01:00.000Z" });

    const active = activeConductorClaims(root, WS_A);
    assert.equal(active.length, 2, "two active claimants");
    assert.equal(active[0].instance, instanceA, "A is first (earlier claim)");
    assert.equal(active[1].instance, instanceB, "B is second");

    // Both instances are live in workspace
    writePresence(root, makeSession({ sessionId: "sess:a1", instance: instanceA, workspace: { id: WS_A, path: "/fake/ws-a", host: "claude", label: "ws-a" } }));
    writePresence(root, makeSession({ sessionId: "sess:b1", instance: instanceB, workspace: { id: WS_A, path: "/fake/ws-a", host: "codex", label: "ws-a" } }));

    const result = conductorFor({ root, workspaceId: WS_A });
    assert.equal(result.conductor, null, "multiple standing claims require reconciliation");
    assert.equal(result.claimedBy, null);
    assert.equal(result.live, true);
    assert.equal(result.candidates.length, 2);
  } finally {
    rmSync(root.replace("/.h2a", ""), { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 3: A releases → conductor = B
// ---------------------------------------------------------------------------
test("claims store: A releases → conductor = B", () => {
  const root = tmpRoot("h2a-claim-t3-");
  try {
    const repo = realpathSync(join(root.replace("/.h2a", "")));
    const gitEnv = { PATH: process.env.PATH, HOME: repo };
    execFileSync("git", ["init", "-q", repo], { env: gitEnv, stdio: "pipe" });
    fixtureCommit(repo);
    const workspaceId = durableWorkspaceId(repo);
    const gitCommonDir = join(repo, ".git");
    const store = createLocalStore({ root });
    const instanceA = "claude:a:aaaaaaaaaaaa";
    const instanceB = "codex:b:bbbbbbbbbbbb";
    registerInstance(store, instanceA, ["AGENTS"]);
    registerInstance(store, instanceB, ["AGENTS"]);

    seedVerifiedClaim(root, { type: "claim", workspaceId, gitCommonDir, instance: instanceA, sessionId: "sess:a1", at: "2026-01-01T00:00:00.000Z" });
    seedVerifiedClaim(root, { type: "claim", workspaceId, gitCommonDir, instance: instanceB, sessionId: "sess:b1", at: "2026-01-01T00:01:00.000Z" });

    // Both live
    writePresence(root, makeSession({ ...fixtureAttachment(instanceA), sessionId: "sess:a1", instance: instanceA, workspace: { id: workspaceId, path: repo, host: "claude", label: "ws-a" } }));
    writePresence(root, makeSession({ ...fixtureAttachment(instanceB), sessionId: "sess:b1", instance: instanceB, workspace: { id: workspaceId, path: repo, host: "codex", label: "ws-a" } }));

    // Verify A is conductor initially
    const before = conductorFor({ root, workspaceId, workspacePath: repo, gitCommonDir });
    assert.equal(before.conductor, null);

    // A releases
    seedVerifiedClaim(root, { type: "release", workspaceId, gitCommonDir, instance: instanceA, sessionId: "sess:a1", at: "2026-01-01T00:02:00.000Z" });

    const after = conductorFor({ root, workspaceId, workspacePath: repo, gitCommonDir });
    assert.equal(after.conductor, instanceB, "after A releases, B becomes conductor");
    assert.equal(after.claimedBy, instanceB, "claimedBy = instanceB");
  } finally {
    rmSync(root.replace("/.h2a", ""), { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 4: A claim by a NON-live instance is ignored by conductorFor
// ---------------------------------------------------------------------------
test("conductorFor: claim by non-live instance is ignored (must be live candidate)", () => {
  const root = tmpRoot("h2a-claim-t4-");
  try {
    const store = createLocalStore({ root });
    const instanceA = "claude:a:aaaaaaaaaaaa";
    const instanceB = "codex:b:bbbbbbbbbbbb";
    registerInstance(store, instanceA, ["AGENTS"]);
    registerInstance(store, instanceB, ["AGENTS"]);

    // instanceA claims but is NOT live
    seedClaimHistory(root, { type: "claim", workspaceId: WS_A, instance: instanceA, at: "2026-01-01T00:00:00.000Z" });

    // Only instanceB is live
    writePresence(root, makeSession({ sessionId: "sess:b1", instance: instanceB, workspace: { id: WS_A, path: "/fake/ws-a", host: "codex", label: "ws-a" } }));

    const result = conductorFor({ root, workspaceId: WS_A });
    // instanceA's claim is ignored because it's not a live in-workspace candidate
    assert.equal(result.conductor, null, "non-live claimant is ignored → null conductor");
    assert.equal(result.claimedBy, null, "claimedBy = null when no live claimant");
    assert.equal(result.candidates.length, 1, "only instanceB is a candidate");
  } finally {
    rmSync(root.replace("/.h2a", ""), { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
test("CLI refuses unverified claim and release without mutation", t => {
  const root = tmpRoot("h2a-claim-cli-");
  t.after(() => rmSync(root.replace("/.h2a", ""), { recursive: true, force: true }));
  createLocalStore({ root });
  for (const verb of ["claim", "release"]) {
    const streams = captureStreams(root);
    assert.equal(runCli(["conductor", verb, "--instance", "claude:self:cccccccccccc", "--workspace", WS_A, "--root", root], streams), 2);
    assert.match(streams.stderrText, /unverified/);
    assert.deepEqual(listConductorClaims(root), []);
  }
});

// Test 5b: CLI conductor claim without --instance returns exit 1
// ---------------------------------------------------------------------------
test("CLI conductor claim without --instance exits 1", () => {
  const root = tmpRoot("h2a-claim-cli-err-");
  const dir = root.replace("/.h2a", "");
  try {
    createLocalStore({ root });
    const streams = captureStreams(dir);
    const rc = runCli(
      ["conductor", "claim", "--workspace", WS_A, "--root", root],
      streams
    );
    assert.equal(rc, 1, "missing --instance → exit 1");
    assert.ok(streams.stderrText.includes("--instance"), "stderr mentions --instance");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
test("MCP without verified identity has no write path", t => {
  const root = tmpRoot("h2a-claim-mcp-");
  t.after(() => rmSync(root.replace("/.h2a", ""), { recursive: true, force: true }));
  const server = createMcpServer({ root, focusEnv: { H2A_SESSION_CLASS: "human" } });
  for (const verb of ["claim", "release"]) {
    const result = server.callTool("h2a_conductor_" + verb, { instance: "claude:self:cccccccccccc", workspaceId: WS_A });
    assert.match(result.error, /unverified/);
    assert.deepEqual(listConductorClaims(root), []);
  }
});

// Test 6b: MCP h2a_conductor_claim without instance returns error
// ---------------------------------------------------------------------------
test("MCP h2a_conductor_claim without instance returns error", () => {
  const root = tmpRoot("h2a-claim-mcp-err-");
  const dir = root.replace("/.h2a", "");
  try {
    createLocalStore({ root });
    const server = createMcpServer({ root });
    const result = server.callTool("h2a_conductor_claim", { workspaceId: WS_A });
    assert.ok("error" in result, "must return an error when no instance given");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 7: claimedBy is null for role-based resolution (back-compat)
// ---------------------------------------------------------------------------
test("conductorFor: role-based resolution sets claimedBy=null", () => {
  const root = tmpRoot("h2a-claim-t7-");
  try {
    const store = createLocalStore({ root });
    const conductor = "claude:conductor:cccccccccccc";
    registerInstance(store, conductor, ["CONDUCTOR"]);

    writePresence(root, makeSession({
      sessionId: "sess:c1",
      instance: conductor,
      workspace: { id: WS_A, path: "/fake/ws-a", host: "claude", label: "ws-a" }
    }));

    const result = conductorFor({ root, workspaceId: WS_A });
    assert.equal(result.conductor, null, "registration alone cannot elect");
    assert.equal(result.claimedBy, null, "claimedBy=null for role-based resolution");
  } finally {
    rmSync(root.replace("/.h2a", ""), { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 8: claims are scoped to workspaceId — WS_B claim does not affect WS_A
// ---------------------------------------------------------------------------
test("claims are workspace-scoped: WS_B claim does not affect WS_A resolution", () => {
  const root = tmpRoot("h2a-claim-t8-");
  try {
    const store = createLocalStore({ root });
    const instance = "claude:a:aaaaaaaaaaaa";
    registerInstance(store, instance, ["AGENTS"]);

    // Claim in WS_B
    seedClaimHistory(root, { type: "claim", workspaceId: WS_B, instance, at: "2026-01-01T00:00:00.000Z" });

    writePresence(root, makeSession({
      sessionId: "sess:a1",
      instance,
      workspace: { id: WS_A, path: "/fake/ws-a", host: "claude", label: "ws-a" }
    }));

    const result = conductorFor({ root, workspaceId: WS_A });
    assert.equal(result.conductor, null, "WS_B claim has no effect on WS_A");
    assert.equal(result.claimedBy, null);
    assert.equal(result.candidates.length, 1);
  } finally {
    rmSync(root.replace("/.h2a", ""), { recursive: true, force: true });
  }
});
