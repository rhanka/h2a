/**
 * #913 increment 7 — MCP `h2a_trust` grants on conductor role proof (#948
 * `verifyConductorRoleProofSync`), then owner policy, then the registered
 * internal-worktree scope check, then the increment-6 ledger writer
 * (`approveConductorFolderTrustSync`). RED first (design r2 §1/§3/§4, §5.7;
 * review #952 §3 step 3).
 *
 * Invariants pinned here:
 *   1. a claimed main-root conductor (live presence bound to the caller
 *      sessionId) grants `agy` on a registered internal worktree with NO
 *      owner-signed `folder.trust` grant anywhere in the store, and the grant
 *      lands in the trust ledger (`h2a.trust-grants.v1`) — never `settings.json`;
 *   2. refused without `caller.sessionId`, with a mismatched sessionId, for a
 *      subagent (`~`) instance, for a non-conductor (rival-claimed clone),
 *      outside the registered-worktree scope, and under the policy kill switch;
 *   3. `list`/`revoke` see and withdraw only this clone's ledger grants;
 *   4. the MCP tool schema carries `grant|list|revoke` (+ grantId/pathPrefix/
 *      includeInactive), `additionalProperties: false`.
 *
 * Every root lives under the worktree `tmp/` (never `/tmp`, never the real
 * host trust state) so no test can observe or mutate `~/.gemini`.
 */
import { fixtureAttachment, fixtureCommit, seedVerifiedClaim } from "./helpers/claim-history.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { createLocalStore, createMcpServer } from "../dist/index.js";
import { h2aTrustApprovalsPath, h2aTrustAuditPath } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/onboarding-core";
import { captureCentralAttachment, parseCentralAttachment } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-context";
import { identityKeyPaths } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/live";
import { ensureDurableDirectory } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/durable";
import { resolveLocalRepoBinding } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import { observeProcess } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { readBootId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/proc-identity";
import { H2A_CLI_MCP_TOOL_DESCRIPTORS } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/tools";
import { subcontractorPaths } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/subcontractors/grants";
import { runSubcontractorOperation } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/subcontractors/service";
import { readTrustLedgerSync, recordTrustGrantSync } from "../../h2a-runtime/dist/trust-ledger.js";
import { TRUST_POLICY_BASE } from "../../h2a-runtime/dist/trust-policy.js";
import { fixtureIdentity } from "./helpers/identity-proof-fixture.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const MACHINE = "inc7fixturemachineid0123456789abcd";
const HOLDER = "codex:conductor:inc70001";
const OTHER = "codex:rival:inc70002";
const NAME = "Inc7-Conductor";
const SESSION = "sess-inc7-main";
const REASON = "agy approval for an internal worktree";
const TEST_TIMEOUT_MS = 60_000;

function git(cwd, args) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  env.LC_ALL = "C";
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env, timeout: 10_000 });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function scratchBase() {
  const fromBarrier = process.env.H2A_TEST_STATE_ROOT?.trim();
  const base = fromBarrier ? join(fromBarrier, "trust-mcp-role") : join(REPO_ROOT, "tmp", "trust-mcp-role");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return base;
}

function makeBox(t, options = {}) {
  const base = realpathSync(mkdtempSync(join(scratchBase(), "inc7-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home");
  const storeRoot = join(base, "store");
  const run = join(base, "run");
  for (const dir of [home, storeRoot, run]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const repo = join(base, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "--quiet"]);
  fixtureCommit(repo);
  const wtInternal = join(repo, "tmp", "wt-internal");
  mkdirSync(join(repo, "tmp"), { recursive: true });
  git(repo, ["worktree", "add", "--quiet", wtInternal, "HEAD"]);
  const otherRepo = join(base, "repo-other");
  mkdirSync(otherRepo, { recursive: true });
  git(otherRepo, ["init", "--quiet"]);
  fixtureCommit(otherRepo);

  const env = {
    PATH: process.env.PATH,
    HOME: home,
    CODEX_HOME: join(home, ".codex"),
    XDG_CONFIG_HOME: join(base, "config"),
    XDG_STATE_HOME: join(base, "state"),
    XDG_RUNTIME_DIR: run,
    H2A_ROOT: storeRoot,
    H2A_SESSION_CLASS: "agent",
  };
  const repoReal = realpathSync(repo);
  const binding = resolveLocalRepoBinding(repoReal, MACHINE);
  assert.ok(binding && !binding.isLinkedWorktree, "main-root binding");
  const now = Date.now();
  const at = new Date(now).toISOString();
  const store = createLocalStore({ root: storeRoot });
  ensureDurableDirectory(subcontractorPaths(store).dir);
  fixtureIdentity(storeRoot, HOLDER, "uuid-inc7-conductor");
  const signer = { instance: HOLDER, privateKeyPem: readFileSync(identityKeyPaths(storeRoot, HOLDER).privateKeyPath, "utf8") };

  const claimFor = options.claimFor === undefined ? HOLDER : options.claimFor;
  if (claimFor !== null) {
    seedVerifiedClaim(storeRoot, {
      type: "claim", workspaceId: binding.workspaceId, instance: claimFor, sessionId: SESSION, at, gitCommonDir: binding.gitCommonDir,
    });
  }
  mkdirSync(join(storeRoot, "presence"), { recursive: true });
  writeFileSync(join(storeRoot, "presence", `${SESSION}.json`), `${JSON.stringify({
    ...fixtureAttachment(HOLDER),
    instance: HOLDER, name: NAME, state: "live", sessionId: SESSION, heartbeatAt: at, startedAt: at,
    pid: process.pid, startTime: observeProcess(process.pid).startTime, bootId: readBootId(),
    interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
    workspace: { id: binding.workspaceId, path: repoReal, host: "codex", label: NAME },
  }, null, 2)}\n`, { mode: 0o600 });

  const trustPolicy = options.trustPolicy ?? TRUST_POLICY_BASE;
  const trustDeps = () => ({
    env, machineId: MACHINE, now: () => now, trustPolicy,
    startLockPath: join(run, "agy-start.lock"),
  });
  const caller = { signer, sessionId: SESSION };
  const actWith = (env, args, call = caller) => runSubcontractorOperation(
    { store, channel: "mcp", workspaceRoot: repoReal, trustDeps: { ...trustDeps(), env }, caller: () => call },
    { reason: REASON, ...args });
  const act = (args, call = caller) => actWith(env, args, call);
  const status = () => ({ state: "identity_ready", attemptId: "inc7", instance: HOLDER, sessionId: SESSION, signingAvailable: true });
  const server = (focusEnv = env) => createMcpServer({
    root: storeRoot, store, workspaceRoot: repoReal, sendContext: signer, focusEnv,
    identity: { status, start: () => {}, ensureReady: async () => status(), retry: () => false, cancel: () => {}, signer: () => signer },
    subcontractor: { trustDeps: { ...trustDeps(), env: focusEnv } },
  });
  const approvals = () => JSON.parse(readFileSync(h2aTrustApprovalsPath(env), "utf8")).agy.exact;
  const auditEvents = () => readFileSync(h2aTrustAuditPath(env), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const box = {
    base, home, env, store, storeRoot, repoReal, wtInternal, wtInternalReal: realpathSync(wtInternal),
    otherRepo, otherRepoReal: realpathSync(otherRepo), binding, now, signer, caller, act, actWith, server, approvals, auditEvents,
    ledger: () => readTrustLedgerSync({ env }).grants,
  };
  return box;
}

async function assertDenied(pending, pattern) {
  const result = await pending;
  assert.match(result.error ?? "", pattern, JSON.stringify(result));
  return result;
}

test("MCP agy grant on a registered internal worktree succeeds on role proof alone, with no folder.trust grant", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  const granted = await box.act({ action: "trust", workspace: box.wtInternal, profile: "agy" });
  assert.deepEqual(granted, { profile: "agy", trust: "trusted" });

  const grants = box.ledger();
  assert.equal(grants.length, 1, "exactly one ledger grant is recorded");
  assert.equal(grants[0].profile, "agy");
  assert.equal(grants[0].path, box.wtInternalReal);
  assert.equal(grants[0].state, "active");
  assert.equal(grants[0].grantor.kind, "conductor");
  assert.equal(grants[0].grantor.actor, HOLDER);
  assert.equal(grants[0].grantor.incarnation, SESSION);
  assert.equal(grants[0].localCloneKey, box.binding.localCloneKey);
  assert.equal(existsSync(join(box.home, ".gemini", "antigravity-cli", "settings.json")), false, "a conductor never writes agy settings.json");
});

test("MCP trust refuses without a sessionId and with a mismatched sessionId", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  await assertDenied(box.act({ action: "trust", workspace: box.wtInternal, profile: "agy" }, { signer: box.signer }), /live signing session|sessionId/);
  await assertDenied(box.act({ action: "trust", workspace: box.wtInternal, profile: "agy" }, { signer: box.signer, sessionId: "sess:other" }), /trust-caller-unverified/);
  assert.deepEqual(box.ledger(), [], "no grant is recorded on refusal");
});

test("MCP trust refuses a subagent caller and a non-conductor caller", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  const subagent = { signer: { instance: `${HOLDER}~sub`, privateKeyPem: box.signer.privateKeyPem }, sessionId: SESSION };
  await assertDenied(box.act({ action: "trust", workspace: box.wtInternal, profile: "agy" }, subagent), /trust-caller-subagent-forbidden/);

  const rival = makeBox(t, { claimFor: OTHER });
  await assertDenied(rival.act({ action: "trust", workspace: rival.wtInternal, profile: "agy" }), /trust-not-conductor/);
  assert.deepEqual(rival.ledger(), [], "no grant is recorded for a non-conductor");
});

test("MCP trust refuses targets outside the registered internal-worktree scope", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  await assertDenied(box.act({ action: "trust", workspace: box.otherRepo, profile: "agy" }), /outside/);
  const plainSubdir = join(box.repoReal, "plain-subdir");
  mkdirSync(plainSubdir, { recursive: true });
  await assertDenied(box.act({ action: "trust", workspace: plainSubdir, profile: "agy" }), /registered worktree/);
  assert.deepEqual(box.ledger(), [], "no grant is recorded outside scope");
});

test("MCP trust refuses under the owner policy kill switch before any ledger write", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t, { trustPolicy: { ...TRUST_POLICY_BASE, enabled: false, allowedProfiles: [] } });
  await assertDenied(box.act({ action: "trust", workspace: box.wtInternal, profile: "agy" }), /trust-policy-disabled/);
  assert.deepEqual(box.ledger(), [], "the kill switch refuses before the writer");
});

test("MCP trust list and revoke operate only on this clone's ledger grants", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  assert.deepEqual(await box.act({ action: "trust", workspace: box.wtInternal, profile: "agy" }), { profile: "agy", trust: "trusted" });
  const foreign = recordTrustGrantSync(
    { profile: "agy", path: box.otherRepoReal, grantor: { kind: "conductor", actor: HOLDER }, reason: "other clone", expiresAtMs: box.now + 60_000, machineId: MACHINE },
    { env: box.env, now: () => box.now },
  );

  const listed = await box.act({ action: "trust.list" });
  assert.equal(listed.grants.length, 1, "the other clone's grant stays invisible");
  assert.equal(listed.grants[0].profile, "agy");
  assert.equal(listed.grants[0].path, box.wtInternalReal);
  assert.equal(listed.grants[0].state, "active");
  const grantId = listed.grants[0].grantId;
  assert.ok(grantId);

  await assertDenied(box.act({ action: "trust.revoke", grantId: foreign.grantId }), /clone/);

  const revoked = await box.act({ action: "trust.revoke", grantId });
  assert.deepEqual(revoked.revoked, [grantId]);
  assert.equal(revoked.alreadyInactive, false);
  assert.equal(box.ledger().find((grant) => grant.grantId === grantId).state, "revoked");
  assert.equal(box.ledger().find((grant) => grant.grantId === foreign.grantId).state, "active", "the other clone's grant is untouched");

  assert.deepEqual((await box.act({ action: "trust.list" })).grants, [], "a revoked grant is not active");
  const all = await box.act({ action: "trust.list", includeInactive: true });
  assert.equal(all.grants.length, 1);
  assert.equal(all.grants[0].state, "revoked");

  const replay = await box.act({ action: "trust.revoke", grantId });
  assert.deepEqual(replay.revoked, []);
  assert.equal(replay.alreadyInactive, true, "revoke is idempotent");
});

test("the h2a_trust MCP schema carries grant|list|revoke and stays closed", { timeout: TEST_TIMEOUT_MS }, () => {
  const tool = H2A_CLI_MCP_TOOL_DESCRIPTORS.find((entry) => entry.name === "h2a_trust");
  assert.ok(tool, "h2a_trust descriptor exists");
  assert.deepEqual(tool.inputSchema.properties.action.enum, ["grant", "list", "revoke"]);
  for (const field of ["grantId", "pathPrefix", "includeInactive", "workspace", "profile", "reason"]) {
    assert.ok(field in tool.inputSchema.properties, `schema carries ${field}`);
  }
  assert.equal(tool.inputSchema.additionalProperties, false);
});

// B2 (review #957): `tools/call` arguments reach `server.callTool` with no JSON-schema
// validation, so an unknown or misspelled verb must fail closed instead of granting.
test("a misspelled h2a_trust action is refused through the MCP dispatch, never granting", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  const mcp = box.server();
  for (const action of ["revok", "trust", "GRANT"]) {
    const refused = await mcp.callTool("h2a_trust", { action, workspace: box.wtInternal, profile: "agy", reason: REASON });
    assert.match(JSON.stringify(refused), /unsupported conductor operation/, `action ${action}: ${JSON.stringify(refused)}`);
    assert.deepEqual(box.ledger(), [], `action ${action} writes no grant`);
    assert.equal(existsSync(h2aTrustApprovalsPath(box.env)), false, `action ${action} writes no agy approval`);
  }
  const granted = await mcp.callTool("h2a_trust", { action: "grant", workspace: box.wtInternal, profile: "agy", reason: REASON });
  assert.doesNotMatch(JSON.stringify(granted), /unsupported conductor operation|\berror\b/);
  assert.equal(box.ledger().length, 1, "the documented verb still grants through the same dispatch");
});

// B4 (review #957): `mcp-central` forwards a closed env list; the background/child
// gate of `verifyConductorRoleProofSync` reads it, so the markers must survive.
test("the central attachment keeps the session class and child markers the background gate reads", { timeout: TEST_TIMEOUT_MS }, (t) => {
  const box = makeBox(t);
  const shimEnv = { ...box.env, H2A_SESSION_CLASS: "background", H2A_JOB_ID: "job-inc7", REMOTE_JOB_ID: "remote-inc7",
    CLAUDE_CODE_CHILD_SESSION: "1", H2A_SUBAGENT: "sub-inc7",
    H2A_NATIVE_PRESENCE_NAME: "agy-trust",
    H2A_NATIVE_PRESENCE_BINDING: "agy:22222222-2222-4222-8222-222222222222",
    H2A_NATIVE_PTY_SESSION: "h2a-agy-trust" };
  const context = captureCentralAttachment(box.storeRoot, box.repoReal, { host: "agy" }, shimEnv);
  assert.equal(context.env.H2A_SESSION_CLASS, "background");
  for (const marker of ["H2A_JOB_ID", "REMOTE_JOB_ID", "CLAUDE_CODE_CHILD_SESSION", "H2A_SUBAGENT"]) {
    assert.equal(context.env[marker], shimEnv[marker], `${marker} survives capture`);
  }
  const decoded = parseCentralAttachment(Buffer.from(JSON.stringify(context)).toString("base64url"), box.storeRoot);
  assert.deepEqual(decoded.env, context.env, "the recorded launch context round-trips through the shim");
});

test("h2a_trust refuses a background or child caller reached through the central attachment", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  for (const markers of [{ H2A_SESSION_CLASS: "background" }, { H2A_JOB_ID: "job-inc7" }, { H2A_SUBAGENT: "sub-inc7" }]) {
    const env = { ...box.env, ...markers };
    await assertDenied(box.actWith(env, { action: "trust", workspace: box.wtInternal, profile: "agy" }), /trust-caller-subagent-forbidden/);
  }
  assert.deepEqual(box.ledger(), [], "no grant is recorded for a background or child caller");
});

// B5 (review #957, design r2 §1 check 1): the role identity needs an ACTIVE
// registered key and proven Ed25519 possession — never just a claimed instance.
test("h2a_trust requires an active registered key and proven possession", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  const publicPem = readFileSync(join(box.storeRoot, "keys", `${HOLDER.replace(/[:/]/g, "-")}.pub.pem`), "utf8");
  const stranger = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
  await assertDenied(box.act({ action: "trust", workspace: box.wtInternal, profile: "agy" }, { signer: { instance: HOLDER, privateKeyPem: stranger }, sessionId: SESSION }),
    /trust-caller-unverified/);
  assert.deepEqual(box.ledger(), [], "an unregistered key proves nothing");

  box.store.revokeInstanceKey(HOLDER, publicPem);
  assert.deepEqual(box.store.listInstanceKeys(HOLDER), [], "the offboarded instance keeps no active key");
  await assertDenied(box.act({ action: "trust", workspace: box.wtInternal, profile: "agy" }), /trust-caller-unverified/);
  assert.deepEqual(box.ledger(), [], "an offboarded live MCP process can no longer grant");
});

// B3 (review #957, design r2 §3): a conductor never withdraws an owner grant, and
// its own revoke clears `agy.exact` and journals the revoke — never `settings.json`.
test("h2a_trust revoke refuses an owner-tty grant co-located in the same clone", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  const owner = recordTrustGrantSync(
    { profile: "agy", path: box.wtInternal, grantor: { kind: "owner-tty", actor: "owner-tty" }, reason: "owner grant", expiresAtMs: null, machineId: MACHINE },
    { env: box.env, now: () => box.now },
  );
  await assertDenied(box.act({ action: "trust.revoke", grantId: owner.grantId }), /owner/);
  await assertDenied(box.act({ action: "trust.revoke", profile: "agy", workspace: box.wtInternal }), /owner/);
  assert.equal(box.ledger().find((grant) => grant.grantId === owner.grantId).state, "active", "the owner grant survives");
});

test("h2a_trust revoke withdraws agy.exact and journals a settingsWritten:false revoke", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  assert.deepEqual(await box.act({ action: "trust", workspace: box.wtInternal, profile: "agy" }), { profile: "agy", trust: "trusted" });
  assert.deepEqual(box.approvals(), [box.wtInternalReal], "the grant mirrors into agy.exact");
  const [grant] = box.ledger();

  const revoked = await box.act({ action: "trust.revoke", grantId: grant.grantId });
  assert.deepEqual(revoked.revoked, [grant.grantId]);
  assert.deepEqual(box.approvals(), [], "the conductor revoke withdraws agy.exact");
  assert.equal(existsSync(join(box.home, ".gemini", "antigravity-cli", "settings.json")), false, "a conductor never writes agy settings.json");

  const events = box.auditEvents();
  assert.deepEqual(events.filter((event) => event.action === "revoke").map((event) => ({ grantId: event.grantId, path: event.path, scope: event.scope, channel: event.channel, settingsWritten: event.settingsWritten })),
    [{ grantId: grant.grantId, path: box.wtInternalReal, scope: "exact", channel: "mcp", settingsWritten: false }]);
});
