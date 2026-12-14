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
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { createLocalStore } from "../dist/index.js";
import { identityKeyPaths } from "../dist/runtime/identity/live.js";
import { ensureDurableDirectory } from "../dist/runtime/identity/durable.js";
import { appendConductorClaim } from "../dist/runtime/governance/claims.js";
import { resolveLocalRepoBinding } from "../dist/runtime/identity/workspace-id.js";
import { observeProcess } from "../dist/runtime/handover/admission.js";
import { readBootId } from "../dist/runtime/handover/proc-identity.js";
import { H2A_CLI_MCP_TOOL_DESCRIPTORS } from "../dist/runtime/mcp/tools.js";
import { subcontractorPaths } from "../dist/runtime/subcontractors/grants.js";
import { runSubcontractorOperation } from "../dist/runtime/subcontractors/service.js";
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
  git(repo, ["-c", "user.name=Fixture Author", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"]);
  const wtInternal = join(repo, "tmp", "wt-internal");
  mkdirSync(join(repo, "tmp"), { recursive: true });
  git(repo, ["worktree", "add", "--quiet", wtInternal, "HEAD"]);
  const otherRepo = join(base, "repo-other");
  mkdirSync(otherRepo, { recursive: true });
  git(otherRepo, ["init", "--quiet"]);
  git(otherRepo, ["-c", "user.name=Fixture Author", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"]);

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
    appendConductorClaim(storeRoot, {
      type: "claim", workspaceId: binding.workspaceId, instance: claimFor, at, gitCommonDir: binding.gitCommonDir,
    });
  }
  mkdirSync(join(storeRoot, "presence"), { recursive: true });
  writeFileSync(join(storeRoot, "presence", `${SESSION}.json`), `${JSON.stringify({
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
  const act = (args, call = caller) => runSubcontractorOperation(
    { store, channel: "mcp", workspaceRoot: repoReal, trustDeps: trustDeps(), caller: () => call },
    { reason: REASON, ...args });
  const box = {
    base, home, env, store, storeRoot, repoReal, wtInternal, wtInternalReal: realpathSync(wtInternal),
    otherRepo, otherRepoReal: realpathSync(otherRepo), binding, now, signer, caller, act,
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
