/**
 * #913 increment 8a — end-to-end AGY grant -> headless launch path (design r2
 * §3, §5 item 8).
 *
 * One harness (a claimed main-root conductor with a live presence and an active
 * registered key) drives the REAL code path in-process:
 *   1. `h2a_trust { action: "grant", profile: "agy" }` through the MCP dispatch
 *      (`createMcpServer` -> `subcontractors/service.ts`) on a REGISTERED
 *      internal worktree records the ledger grant;
 *   2. the launch preflight `h2a_run` itself calls
 *      (`checkProfileTrustPreflightSync`) accepts that worktree from the ledger
 *      alone (coverage `ledger-exact`), and `trustPreflightArgs` turns the
 *      verdict into the `--settings {"trustedWorkspaces":[<worktree>]}`
 *      override the runtime CLI appends to the AGY argv;
 *   3. the production run-once supervisor (`headlessCommand` ->
 *      `agy-headless.js`) executes a STUB `agy` executable, whose recorded argv
 *      is the proof that the trust arguments reach the provider.
 *
 * Every refusal below ATTEMPTS the launch and pins the coded error plus the
 * absence of the side effects: no ledger row, no `trust-approvals.json` mirror,
 * no `~/.gemini` settings.json, no run directory, no provider call.
 *
 * Scope of this increment: the grant -> launch path only. The #893 journal
 * bridge (`agy-grant-journal.ts`, `agy-run-trust.ts`) and the
 * `grant-conductor` / `revoke-conductor` deprecation already exist on
 * `origin/main` and are increment 8b's deliverable, not this suite's.
 *
 * Every root lives under the worktree `tmp/` (never `/tmp`, never the real host
 * trust state, never `~/.gemini`), and the only provider binary on PATH is the
 * stub.
 */
import { fixtureAttachment, fixtureCommit, seedVerifiedClaim } from "./helpers/claim-history.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { createLocalStore, createMcpServer } from "../dist/index.js";
import { agySettingsPath, h2aTrustApprovalsPath } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/onboarding-core";
import { identityKeyPaths } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/live";
import { ensureDurableDirectory } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/durable";
import { resolveLocalRepoBinding } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import { observeProcess } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { readBootId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/proc-identity";
import { subcontractorPaths } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/subcontractors/grants";
import { buildAgentLaunchArgs } from "../../h2a-runtime/dist/agent-launch-args.js";
import { headlessCommand } from "../../h2a-runtime/dist/tmux.js";
import { checkProfileTrustPreflightSync, hasActiveProfileGrantSync, trustPreflightArgs } from "../../h2a-runtime/dist/trust-preflight.js";
import { conductorFolderTrustSync } from "../../h2a-runtime/dist/trust-cli.js";
import { readTrustLedgerSync, recordTrustGrantSync } from "../../h2a-runtime/dist/trust-ledger.js";
import { loadTrustPolicy, TRUST_POLICY_BASE } from "../../h2a-runtime/dist/trust-policy.js";
import { fixtureIdentity } from "./helpers/identity-proof-fixture.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const MACHINE = "inc8fixturemachineid0123456789abc";
const HOLDER = "codex:conductor:inc80001";
const NAME = "Inc8-Conductor";
const SESSION = "sess-inc8-main";
const REASON = "agy approval for an internal worktree";
const PROMPT = "reply with OK";
const MODEL = "gemini-3.7-flash-high";
const RUN_NAME = "inc8-agy-run";
const WORKTREE_REL = join("tmp", "worktrees", "wt-agy");
const POLICY_REL = join("sentropic", "h2a", "trust-policy.json");
const TEST_TIMEOUT_MS = 120_000;
const LAUNCH_TIMEOUT_MS = 60_000;
const GIT_TIMEOUT_MS = 10_000;

function git(cwd, args) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  env.LC_ALL = "C";
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env, timeout: GIT_TIMEOUT_MS });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function initialCommit(repo) {
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "--quiet"]);
  fixtureCommit(repo);
}

function linkedWorktree(main, target) {
  mkdirSync(dirname(target), { recursive: true });
  git(main, ["worktree", "add", "--quiet", target, "HEAD"]);
}

function scratchBase() {
  const fromBarrier = process.env.H2A_TEST_STATE_ROOT?.trim();
  const base = fromBarrier ? join(fromBarrier, "trust-e2e-agy") : join(REPO_ROOT, "tmp", "trust-e2e-agy");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return base;
}

/** A stub `agy`: it records every argv it is handed and never contacts a provider. */
function stubAgy(binDir, argvFile) {
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const path = join(binDir, "agy");
  writeFileSync(
    path,
    `#!/bin/sh\n{ echo "==CALL=="; for arg in "$@"; do printf '%s\\n' "$arg"; done; } >> "${argvFile}"\n` +
      "case \"$1\" in --version|-v) echo \"0.99.0\" ;; esac\nexit 0\n",
    { mode: 0o755 },
  );
  chmodSync(path, 0o755);
  return path;
}

/** Every argv the stub recorded, one array per invocation. */
function stubCalls(argvFile) {
  if (!existsSync(argvFile)) return [];
  return readFileSync(argvFile, "utf8")
    .split("==CALL==\n")
    .filter((block) => block.trim().length > 0)
    .map((block) => block.trim().split("\n"));
}

function makeBox(t, options = {}) {
  const base = realpathSync(mkdtempSync(join(scratchBase(), "inc8-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home");
  const storeRoot = join(base, "store");
  const run = join(base, "run");
  const config = join(base, "config");
  const state = join(base, "state");
  for (const dir of [home, storeRoot, run, config, state]) mkdirSync(dir, { recursive: true, mode: 0o700 });

  const repo = join(base, "repo");
  if (options.cloneFrom) git(base, ["clone", "--quiet", options.cloneFrom, repo]);
  else initialCommit(repo);
  const repoReal = realpathSync(repo);
  const wt = join(repoReal, WORKTREE_REL);
  linkedWorktree(repoReal, wt);
  const wtReal = realpathSync(wt);
  // A directory under the worktree root that is NOT a registered git worktree.
  const plain = join(repoReal, "tmp", "worktrees", "plain-dir");
  mkdirSync(plain, { recursive: true });
  const otherRepo = join(base, "repo-other");
  initialCommit(otherRepo);

  // A SECOND clone of the same origin, with the same relative worktree path.
  let second;
  if (options.secondClone) {
    const secondRepo = join(base, "repo-b");
    git(base, ["clone", "--quiet", options.secondClone, secondRepo]);
    const secondReal = realpathSync(secondRepo);
    const secondWt = join(secondReal, WORKTREE_REL);
    linkedWorktree(secondReal, secondWt);
    second = { repo: secondReal, wt: realpathSync(secondWt), binding: resolveLocalRepoBinding(secondReal, MACHINE) };
  }

  const binDir = join(base, "bin");
  const argvFile = join(base, "agy-argv.log");
  const agy = stubAgy(binDir, argvFile);

  const env = {
    PATH: `${binDir}:${process.env.PATH}`,
    HOME: home,
    CODEX_HOME: join(home, ".codex"),
    XDG_CONFIG_HOME: config,
    XDG_STATE_HOME: state,
    XDG_RUNTIME_DIR: run,
    H2A_ROOT: storeRoot,
    H2A_SESSION_CLASS: "agent",
  };

  // The grant path must reach the REAL protected policy reader wherever the
  // host allows it. Probe with the production `loadTrustPolicy` itself (never a
  // hand-rolled ownership walk): only where it already fails closed does the
  // harness inject `TRUST_POLICY_BASE`, so the rest of the suite keeps testing
  // the ledger instead of the host's unmapped root.
  const requested = options.trustPolicy;
  const probe = loadTrustPolicy({ env, targetReal: wtReal, workspaceReal: repoReal });
  let trustPolicy;
  if (requested === "disk") trustPolicy = undefined;
  else if (requested !== undefined) trustPolicy = requested;
  else trustPolicy = probe.source === "fail-closed" ? TRUST_POLICY_BASE : undefined;
  const policySource = requested === undefined || requested === "disk" ? probe.source : "injected";

  const binding = resolveLocalRepoBinding(repoReal, MACHINE);
  assert.ok(binding && !binding.isLinkedWorktree, "the fixture conductor runs from a main root");
  const now = Date.now();
  const at = new Date(now).toISOString();
  const store = createLocalStore({ root: storeRoot });
  ensureDurableDirectory(subcontractorPaths(store).dir);
  fixtureIdentity(storeRoot, HOLDER, "uuid-inc8-conductor");
  const signer = { instance: HOLDER, privateKeyPem: readFileSync(identityKeyPaths(storeRoot, HOLDER).privateKeyPath, "utf8") };
  seedVerifiedClaim(storeRoot, {
    type: "claim", workspaceId: binding.workspaceId, instance: HOLDER, sessionId: SESSION, at, gitCommonDir: binding.gitCommonDir,
  });
  mkdirSync(join(storeRoot, "presence"), { recursive: true });
  writeFileSync(join(storeRoot, "presence", `${SESSION}.json`), `${JSON.stringify({
    instance: HOLDER, name: NAME, state: "live", sessionId: SESSION, heartbeatAt: at, startedAt: at,
    pid: process.pid, startTime: observeProcess(process.pid).startTime, bootId: readBootId(),
    ...fixtureAttachment(HOLDER),
    interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
    workspace: { id: binding.workspaceId, path: repoReal, host: "codex", label: NAME },
  }, null, 2)}\n`, { mode: 0o600 });

  const trustDeps = (focusEnv = env) => ({
    env: focusEnv, machineId: MACHINE, now: () => now, trustPolicy,
    startLockPath: join(run, "agy-start.lock"),
  });
  const status = (session) => () => ({ state: "identity_ready", attemptId: "inc8", instance: HOLDER,
    ...(session === null ? {} : { sessionId: session }), signingAvailable: true });
  const identity = (session) => {
    const state = status(session);
    return { status: state, start: () => {}, ensureReady: async () => state(), retry: () => false, cancel: () => {}, signer: () => signer };
  };
  const server = (focusEnv = env, session = SESSION) => createMcpServer({
    root: storeRoot, store, workspaceRoot: repoReal, sendContext: signer, focusEnv, identity: identity(session),
    subcontractor: { trustDeps: trustDeps(focusEnv) },
  });
  const ledger = () => readTrustLedgerSync({ env }).grants;
  return {
    base, home, config, env, storeRoot, repoReal, wt, wtReal, plain, otherRepo, second, binding, now, trustDeps, agy, argvFile,
    ledger, policySource,
    trust: (args, focusEnv = env) => server(focusEnv).callTool("h2a_trust", { reason: REASON, ...args }),
    trustWithoutSession: (args) => server(env, null).callTool("h2a_trust", { reason: REASON, ...args }),
    preflight: (extra = {}) => checkProfileTrustPreflightSync({ profile: "agy", cwd: wtReal, env, actor: { instance: HOLDER }, ...extra }),
  };
}

/** The owner policy file at the exact path the protected reader resolves for this box. */
function writePolicy(box, document) {
  const file = join(box.config, POLICY_REL);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ ...TRUST_POLICY_BASE, ...document }, null, 2)}\n`, { mode: 0o600 });
  // The reader refuses group/other-writable files; the umask must not decide it.
  chmodSync(file, 0o600);
  return file;
}

function writePresenceFile(box, sessionId, record) {
  const file = join(box.storeRoot, "presence", `${sessionId}.json`);
  writeFileSync(file, `${JSON.stringify({ ...record, sessionId }, null, 2)}\n`, { mode: 0o600 });
  return file;
}

function readPresenceFile(box, sessionId = SESSION) {
  return JSON.parse(readFileSync(join(box.storeRoot, "presence", `${sessionId}.json`), "utf8"));
}

/** The launch composition the runtime CLI performs for `h2a run agy <target> --headless`:
 * `checkProfileTrustPreflightSync` -> `buildAgentLaunchArgs` + `trustPreflightArgs` -> the
 * shared run-once supervisor. The preflight runs FIRST, so a refused launch creates no
 * run directory and never spawns the provider. */
function launchAgy(box, { target = box.wtReal, ledger, actor = { instance: HOLDER } } = {}) {
  const preflight = checkProfileTrustPreflightSync({ profile: "agy", cwd: target, env: box.env, actor, ...(ledger ? { ledger } : {}) });
  const args = [...buildAgentLaunchArgs({ profile: "agy", prompt: PROMPT, headless: true, model: MODEL }), ...trustPreflightArgs(preflight)];
  const runDir = join(target, ".h2a", "runs", RUN_NAME);
  mkdirSync(runDir, { recursive: true });
  const resultPath = join(runDir, "result.json");
  const logPath = join(runDir, "output.log");
  const promptPath = `${resultPath}.prompt`;
  writeFileSync(promptPath, PROMPT, { mode: 0o600 });
  const [command, ...rest] = headlessCommand("agy", box.agy, args, resultPath, logPath, promptPath);
  const child = spawnSync(command, rest, {
    cwd: target, encoding: "utf8", timeout: LAUNCH_TIMEOUT_MS,
    env: {
      PATH: box.env.PATH, HOME: box.env.HOME, XDG_CONFIG_HOME: box.env.XDG_CONFIG_HOME,
      XDG_STATE_HOME: box.env.XDG_STATE_HOME, XDG_RUNTIME_DIR: box.env.XDG_RUNTIME_DIR,
    },
  });
  return { preflight, args, child, resultPath, logPath, promptPath, runDir };
}

/** Attempt the launch that MUST refuse, and prove it refused before any side effect. */
function launchRefusal(box, options = {}) {
  const before = stubCalls(box.argvFile).length;
  let failure;
  try {
    launchAgy(box, options);
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, `the launch was expected to refuse, but it ran agy: ${JSON.stringify(stubCalls(box.argvFile).slice(before))}`);
  assert.equal(stubCalls(box.argvFile).length, before, "a refused launch never spawns the provider");
  const target = options.target ?? box.wtReal;
  assert.equal(existsSync(join(target, ".h2a", "runs", RUN_NAME)), false, "a refused launch writes no run directory");
  return failure;
}

/** No trust side effect at all: no approvals mirror, no provider settings file. */
function assertNoTrustFiles(box, label) {
  assert.equal(existsSync(h2aTrustApprovalsPath(box.env)), false, `${label} wrote no trust-approvals.json`);
  assert.equal(existsSync(agySettingsPath(box.env)), false, `${label} wrote no agy settings.json`);
}

async function trustRefusal(pending, pattern) {
  const result = await pending;
  assert.match(result.error ?? "", pattern, JSON.stringify(result));
  return result;
}

test("an MCP agy grant carries through the h2a_run headless preflight into the stub agy argv", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  t.diagnostic(`owner policy reader: ${box.policySource}`);

  const granted = await box.trust({ action: "grant", workspace: box.wt, profile: "agy" });
  assert.deepEqual(granted, { profile: "agy", trust: "trusted" });

  const [grant] = box.ledger();
  assert.equal(grant.path, box.wtReal);
  assert.equal(grant.state, "active");
  assert.equal(grant.grantor.kind, "conductor");
  assert.equal(grant.localCloneKey, box.binding.localCloneKey);

  // The preflight h2a_run calls: the ledger grant alone authorises the worktree.
  const preflight = box.preflight();
  assert.equal(preflight.profile, "agy");
  assert.equal(preflight.realCwd, box.wtReal);
  assert.equal(preflight.coverage, "ledger-exact", JSON.stringify(preflight));
  assert.equal(preflight.needsSettingsOverride, true);
  assert.equal(preflight.grantId, grant.grantId);
  assert.deepEqual(JSON.parse(preflight.settingsOverrideJson), { trustedWorkspaces: [box.wtReal] });
  assert.deepEqual(trustPreflightArgs(preflight), ["--settings", preflight.settingsOverrideJson]);

  // The supervisor executes the stub agy with exactly that argv.
  const launched = launchAgy(box);
  assert.equal(launched.child.status, 0, `launch failed: ${launched.child.stderr}\n${launched.child.stdout}`);
  const calls = stubCalls(box.argvFile);
  assert.equal(calls.length, 1, "the stub agy ran exactly once");
  const [call] = calls;
  const settingsAt = call.indexOf("--settings");
  assert.ok(settingsAt >= 0, `the trust override reached agy: ${JSON.stringify(call)}`);
  assert.deepEqual(JSON.parse(call[settingsAt + 1]), { trustedWorkspaces: [box.wtReal] });
  for (const expected of ["--model", MODEL, "--input-format", "stream-json", "--output-format", "stream-json"]) {
    assert.ok(call.includes(expected), `agy argv keeps ${expected}: ${JSON.stringify(call)}`);
  }
  assert.equal(JSON.parse(readFileSync(launched.resultPath, "utf8")).state, "done");
  assert.equal(existsSync(agySettingsPath(box.env)), false, "a conductor never writes agy settings.json");
  assert.deepEqual(JSON.parse(readFileSync(h2aTrustApprovalsPath(box.env), "utf8")).agy.exact, [box.wtReal], "the grant mirrors into agy.exact");

  // The grant is EXACT: the main root the worktree belongs to stays untrusted.
  assert.throws(() => box.preflight({ cwd: box.repoReal }), (error) => error?.code === "cli-workspace-not-trusted");
  assert.equal(launchRefusal(box, { target: box.repoReal }).code, "cli-workspace-not-trusted");
});

test("h2a_trust list reports this clone's grants and follows their state", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  assert.deepEqual(await box.trust({ action: "list" }), { grants: [] }, "an empty ledger lists no grants");

  assert.deepEqual(await box.trust({ action: "grant", workspace: box.wt, profile: "agy" }), { profile: "agy", trust: "trusted" });
  const [grant] = box.ledger();
  const active = await box.trust({ action: "list", profile: "agy" });
  assert.deepEqual(active.grants.map((entry) => entry.grantId), [grant.grantId]);
  assert.equal(active.grants[0].state, "active");
  assert.equal(active.grants[0].path, box.wtReal);

  assert.deepEqual((await box.trust({ action: "revoke", grantId: grant.grantId })).revoked, [grant.grantId]);
  assert.deepEqual((await box.trust({ action: "list", profile: "agy" })).grants, [], "a revoked grant leaves the active list");
  const every = await box.trust({ action: "list", profile: "agy", includeInactive: true });
  assert.deepEqual(every.grants.map((entry) => [entry.grantId, entry.state]), [[grant.grantId, "revoked"]]);
});

test("the same worktree is refused for a background lane and for a subagent caller", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  for (const markers of [{ H2A_SESSION_CLASS: "background" }, { H2A_SUBAGENT: "sub-inc8" }]) {
    await trustRefusal(
      box.trust({ action: "grant", workspace: box.wt, profile: "agy" }, { ...box.env, ...markers }),
      /trust-caller-subagent-forbidden: /,
    );
  }
  assert.deepEqual(box.ledger(), [], "no grant is recorded for a background lane or a subagent");
  assertNoTrustFiles(box, "a background/subagent caller");
  assert.throws(() => box.preflight(), (error) => error?.code === "cli-workspace-not-trusted");
  assert.equal(launchRefusal(box).code, "cli-workspace-not-trusted", "the launch still refuses the unauthorised worktree");
});

test("h2a_trust refuses a caller without a sessionId, and writes nothing", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  await trustRefusal(box.trustWithoutSession({ action: "grant", workspace: box.wt, profile: "agy" }), /a live signing session is required/);
  assert.deepEqual(box.ledger(), [], "no grant is recorded without a sessionId");
  assertNoTrustFiles(box, "a caller without a sessionId");
  assert.equal(launchRefusal(box).code, "cli-workspace-not-trusted");
});

test("h2a_trust refuses an unregistered path under the worktree root and a foreign repository", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  await trustRefusal(
    box.trust({ action: "grant", workspace: box.plain, profile: "agy" }),
    /refusing conductor trust: .+ is neither .+ nor a registered worktree of it/,
  );
  await trustRefusal(box.trust({ action: "grant", workspace: box.otherRepo, profile: "agy" }), /refusing conductor trust outside /);
  assert.deepEqual(box.ledger(), [], "no grant is recorded outside the registered-worktree scope");
  assert.equal(hasActiveProfileGrantSync("agy", realpathSync(box.plain), { env: box.env }), false);
  assertNoTrustFiles(box, "an out-of-scope grant");
  assert.equal(launchRefusal(box, { target: box.plain }).code, "cli-workspace-not-trusted", "the unregistered directory is never launchable");
  assert.equal(launchRefusal(box).code, "cli-workspace-not-trusted");
});

test("an expired grant no longer authorises the worktree at launch time", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  assert.deepEqual(await box.trust({ action: "grant", workspace: box.wt, profile: "agy" }), { profile: "agy", trust: "trusted" });
  const [grant] = box.ledger();
  assert.equal(grant.state, "active");
  assert.equal(box.preflight().coverage, "ledger-exact");

  // One second past the lease the ledger grant is expired, so the launch preflight refuses.
  const expiredAt = grant.expiresAtMs + 1_000;
  const expired = { ledger: { now: () => expiredAt } };
  assert.throws(() => box.preflight(expired), (error) => error?.code === "cli-trust-expired", "an expired grant refuses with cli-trust-expired");
  assert.equal(launchRefusal(box, expired).code, "cli-trust-expired", "the launch refuses the expired grant itself");
  assert.equal(hasActiveProfileGrantSync("agy", box.wtReal, { env: box.env, now: () => expiredAt }), false);
  // Expiry is a ledger state, not a mirror rewrite: the recorded approval stays
  // and only the launch-time ledger check withdraws the authorisation.
  assert.deepEqual(JSON.parse(readFileSync(h2aTrustApprovalsPath(box.env), "utf8")).agy.exact, [box.wtReal]);
});

test("a grant the conductor revoked no longer authorises the worktree at launch time", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  assert.deepEqual(await box.trust({ action: "grant", workspace: box.wt, profile: "agy" }), { profile: "agy", trust: "trusted" });
  const [grant] = box.ledger();
  assert.equal(box.preflight().coverage, "ledger-exact");

  const revoked = await box.trust({ action: "revoke", grantId: grant.grantId });
  assert.deepEqual(revoked.revoked, [grant.grantId], JSON.stringify(revoked));
  assert.equal(box.ledger().find((entry) => entry.grantId === grant.grantId).state, "revoked");
  assert.throws(() => box.preflight(), (error) => error?.code === "cli-trust-revoked", "a revoked grant refuses with cli-trust-revoked");
  assert.equal(hasActiveProfileGrantSync("agy", box.wtReal, { env: box.env }), false);
  // The revoke reached the native approval mirror: no stale exact entry is left behind.
  assert.deepEqual(JSON.parse(readFileSync(h2aTrustApprovalsPath(box.env), "utf8")).agy.exact, []);
  assert.equal(launchRefusal(box).code, "cli-trust-revoked", "replaying the launch refuses too");
});

test("a conductor cannot revoke an owner-tty grant, and that grant still authorises the launch", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  const owner = recordTrustGrantSync(
    { profile: "agy", path: box.wt, grantor: { kind: "owner-tty", actor: "owner-tty" }, reason: "owner grant", expiresAtMs: null, machineId: MACHINE },
    { env: box.env, now: () => box.now },
  );
  await trustRefusal(box.trust({ action: "revoke", grantId: owner.grantId }), /a conductor cannot revoke an owner trust grant/);
  await trustRefusal(box.trust({ action: "revoke", profile: "agy", workspace: box.wt }), /a conductor cannot revoke an owner trust grant/);
  assert.equal(box.ledger().find((entry) => entry.grantId === owner.grantId).state, "active", "the owner grant survives");

  const preflight = box.preflight();
  assert.equal(preflight.coverage, "ledger-exact");
  assert.equal(preflight.grantId, owner.grantId);
  const launched = launchAgy(box);
  assert.equal(launched.child.status, 0, `launch failed: ${launched.child.stderr}`);
  const [call] = stubCalls(box.argvFile);
  assert.deepEqual(JSON.parse(call[call.indexOf("--settings") + 1]), { trustedWorkspaces: [box.wtReal] });
});

// The pid/startTime/bootId proof is Linux-only in `verifyConductorRoleProofSync`;
// elsewhere the same presence is admitted, so the refusals below cannot be asserted.
test("a presence whose pid was recycled or whose bootId is foreign is refused with no side effect", { timeout: TEST_TIMEOUT_MS, skip: process.platform !== "linux" && "Linux presence proof" }, async (t) => {
  const box = makeBox(t);
  const genuine = readPresenceFile(box);

  // A recycled pid: the recorded startTime is not the one the kernel reports now.
  writePresenceFile(box, SESSION, { ...genuine, startTime: genuine.startTime + 1 });
  await trustRefusal(box.trust({ action: "grant", workspace: box.wt, profile: "agy" }), /trust-presence-not-live: presence pid was recycled/);
  assert.deepEqual(box.ledger(), [], "a recycled pid records no grant");
  assertNoTrustFiles(box, "a recycled-pid presence");
  assert.equal(launchRefusal(box).code, "cli-workspace-not-trusted", "nothing was granted, so the launch refuses");

  // A well-formed but foreign bootId: the record belongs to another boot, so the
  // presence listing (presenceFromAnotherBoot) drops it before the role proof.
  writePresenceFile(box, SESSION, { ...genuine, bootId: "11111111-2222-3333-4444-555555555555" });
  await trustRefusal(box.trust({ action: "grant", workspace: box.wt, profile: "agy" }), /trust-presence-not-live: expected exactly one live presence, found 0/);
  assert.deepEqual(box.ledger(), [], "a foreign bootId records no grant");
  assertNoTrustFiles(box, "a foreign-bootId presence");

  // An ill-formed bootId is a presence the proof cannot read at all.
  writePresenceFile(box, SESSION, { ...genuine, bootId: "not-a-boot-id" });
  await trustRefusal(box.trust({ action: "grant", workspace: box.wt, profile: "agy" }), /trust-presence-unproven: Linux presence lacks pid\/startTime\/bootId proof/);
  assert.deepEqual(box.ledger(), [], "an unprovable presence records no grant");
  assertNoTrustFiles(box, "an unprovable presence");

  // Restored: the same harness grants again, so the refusals above came from the proof.
  writePresenceFile(box, SESSION, genuine);
  assert.deepEqual(await box.trust({ action: "grant", workspace: box.wt, profile: "agy" }), { profile: "agy", trust: "trusted" });
  assert.equal(box.ledger().length, 1);
});

test("a duplicate live presence of the same conductor name is refused (#901 fork)", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  writePresenceFile(box, "sess-inc8-twin", { ...readPresenceFile(box), instance: "codex:conductor:inc80002" });
  await trustRefusal(box.trust({ action: "grant", workspace: box.wt, profile: "agy" }), /trust-presence-duplicate: duplicate live presence name: Inc8-Conductor/);
  assert.deepEqual(box.ledger(), [], "a forked presence records no grant");
  assertNoTrustFiles(box, "a duplicate presence");
  assert.equal(launchRefusal(box).code, "cli-workspace-not-trusted");
});

test("a grant on the main root itself authorises the main root and not its worktree", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  // Today's production contract, pinned rather than wished for:
  // `checkConductorTargetScopeSync` accepts `targetReal === workspaceReal`, the
  // grant is recorded for that exact realpath, and the launch preflight then
  // covers it from the ledger alone. The internal worktree is a DIFFERENT
  // exact path and stays untrusted.
  const box = makeBox(t);
  assert.deepEqual(await box.trust({ action: "grant", workspace: box.repoReal, profile: "agy" }), { profile: "agy", trust: "trusted" });
  const [grant] = box.ledger();
  assert.equal(grant.path, box.repoReal, "the main root is the granted path");
  assert.equal(grant.grantor.kind, "conductor");
  assert.deepEqual(JSON.parse(readFileSync(h2aTrustApprovalsPath(box.env), "utf8")).agy.exact, [box.repoReal]);
  assert.equal(existsSync(agySettingsPath(box.env)), false, "a main-root grant writes no agy settings.json");

  const preflight = box.preflight({ cwd: box.repoReal });
  assert.equal(preflight.realCwd, box.repoReal);
  assert.equal(preflight.coverage, "ledger-exact", JSON.stringify(preflight));
  assert.equal(preflight.grantId, grant.grantId);
  assert.deepEqual(JSON.parse(preflight.settingsOverrideJson), { trustedWorkspaces: [box.repoReal] });

  const launched = launchAgy(box, { target: box.repoReal });
  assert.equal(launched.child.status, 0, `launch failed: ${launched.child.stderr}\n${launched.child.stdout}`);
  const [call] = stubCalls(box.argvFile);
  assert.deepEqual(JSON.parse(call[call.indexOf("--settings") + 1]), { trustedWorkspaces: [box.repoReal] });

  // Exactness cuts both ways: the internal worktree is not covered by a main-root grant.
  assert.throws(() => box.preflight(), (error) => error?.code === "cli-workspace-not-trusted");
  assert.equal(launchRefusal(box).code, "cli-workspace-not-trusted");
  assert.deepEqual(box.ledger().map((entry) => entry.path), [box.repoReal], "no second grant was created by the launches");
});

test("a grant whose directory was recreated reads stale and refuses the launch", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  assert.deepEqual(await box.trust({ action: "grant", workspace: box.wt, profile: "agy" }), { profile: "agy", trust: "trusted" });
  const [grant] = box.ledger();
  assert.equal(box.preflight().coverage, "ledger-exact");

  // Same path, new inode: the ledger record's dirIdentity no longer matches.
  rmSync(box.wtReal, { recursive: true, force: true });
  git(box.repoReal, ["worktree", "prune"]);
  linkedWorktree(box.repoReal, box.wt);
  assert.equal(realpathSync(box.wt), box.wtReal, "the recreated worktree is at the same realpath");

  assert.equal(hasActiveProfileGrantSync("agy", box.wtReal, { env: box.env }), false, "a recreated directory is not the granted one");
  assert.throws(() => box.preflight(), (error) => error?.code === "cli-trust-stale", "the recreated directory reads cli-trust-stale");
  assert.equal(launchRefusal(box).code, "cli-trust-stale", "the launch refuses the stale grant itself");
  assert.equal(box.ledger().find((entry) => entry.grantId === grant.grantId).state, "active", "the ledger keeps the record; the identity is what moved");
});

test("a grant in one clone does not authorise the same relative path in a second clone", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const originBase = realpathSync(mkdtempSync(join(scratchBase(), "inc8-origin-")));
  t.after(() => rmSync(originBase, { recursive: true, force: true }));
  const origin = join(originBase, "origin");
  initialCommit(origin);

  const box = makeBox(t, { cloneFrom: origin, secondClone: origin });
  const firstBinding = resolveLocalRepoBinding(box.repoReal, MACHINE);
  const secondBinding = box.second.binding;
  assert.equal(join(box.repoReal, WORKTREE_REL), box.wtReal);
  assert.equal(join(box.second.repo, WORKTREE_REL), box.second.wt, "both clones carry the same relative worktree path");
  assert.equal(firstBinding.repoWorkspaceId, secondBinding.repoWorkspaceId, "both clones carry the same durable repository identity");
  assert.notEqual(firstBinding.localCloneKey, secondBinding.localCloneKey, "each clone has its own local clone key");
  assert.notEqual(firstBinding.gitCommonDir, secondBinding.gitCommonDir);

  assert.deepEqual(await box.trust({ action: "grant", workspace: box.wt, profile: "agy" }), { profile: "agy", trust: "trusted" });
  assert.equal(box.preflight().coverage, "ledger-exact", "the granting clone is authorised");
  assert.equal(hasActiveProfileGrantSync("agy", box.wtReal, { env: box.env }), true);

  // The granting clone really launches, once — the refusal below is not vacuous.
  const launched = launchAgy(box);
  assert.equal(launched.child.status, 0, `launch failed: ${launched.child.stderr}`);
  const [call] = stubCalls(box.argvFile);
  assert.deepEqual(JSON.parse(call[call.indexOf("--settings") + 1]), { trustedWorkspaces: [box.wtReal] });
  assert.equal(stubCalls(box.argvFile).length, 1);

  // Same HOME and same ledger file: only the exact path of the granting clone is bound.
  const [grant] = readTrustLedgerSync({ env: box.env }).grants;
  assert.equal(grant.localCloneKey, firstBinding.localCloneKey);
  assert.equal(hasActiveProfileGrantSync("agy", box.second.wt, { env: box.env }), false);
  assert.equal(conductorFolderTrustSync("agy", box.second.wt, box.trustDeps()), false);
  assert.throws(
    () => checkProfileTrustPreflightSync({ profile: "agy", cwd: box.second.wt, env: box.env, actor: { instance: HOLDER } }),
    (error) => error?.code === "cli-workspace-not-trusted",
    "the same relative path in another clone is not authorised",
  );
  assert.equal(launchRefusal(box, { target: box.second.wt }).code, "cli-workspace-not-trusted", "the second clone's worktree never launches");
  assert.equal(stubCalls(box.argvFile).length, 1, "no second provider run happened");

  // The granting clone cannot reach across clones through the MCP trust verb
  // either: the other clone's worktree is outside its own main root.
  await trustRefusal(box.trust({ action: "grant", workspace: box.second.wt, profile: "agy" }), /refusing conductor trust outside /);
  assert.deepEqual(readTrustLedgerSync({ env: box.env }).grants.map((entry) => entry.path), [box.wtReal], "no cross-clone grant was written");
});

test("an owner policy that denies agy refuses the grant with its code and writes nothing", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  // Unconditional: the policy document is injected, so this runs even where the
  // protected reader fails closed. A policy denial must beat the ledger writer.
  const killed = makeBox(t, { trustPolicy: { ...TRUST_POLICY_BASE, enabled: false } });
  await trustRefusal(killed.trust({ action: "grant", workspace: killed.wt, profile: "agy" }), /trust-policy-disabled: trust policy is disabled/);
  assert.deepEqual(killed.ledger(), [], "the kill switch records no grant");
  assertNoTrustFiles(killed, "a disabled policy");
  assert.equal(launchRefusal(killed).code, "cli-workspace-not-trusted");

  const denied = makeBox(t, { trustPolicy: { ...TRUST_POLICY_BASE, denyProfiles: ["agy"] } });
  await trustRefusal(denied.trust({ action: "grant", workspace: denied.wt, profile: "agy" }), /trust-profile-denied: profile agy is denied/);
  assert.deepEqual(denied.ledger(), [], "a denied profile records no grant");
  assertNoTrustFiles(denied, "a denied profile");
  assert.equal(launchRefusal(denied).code, "cli-workspace-not-trusted");
});

test("the grant path reads the real owner policy file, not an injected document", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t, { trustPolicy: "disk" });
  const readable = box.policySource !== "fail-closed";
  t.diagnostic(`protected policy reader: ${box.policySource}`);

  // The policy the reader must honour from disk. Where the host hides it (an
  // unmapped /home, a group-writable ancestor) the reader fails closed instead,
  // which is also a refusal — what must NOT happen is a silent `base` policy.
  const deniedAt = writePolicy(box, { denyProfiles: ["agy"] });
  await trustRefusal(box.trust({ action: "grant", workspace: box.wt, profile: "agy" }), readable ? /trust-profile-denied/ : /trust-policy-disabled/);
  assert.deepEqual(box.ledger(), [], "an on-disk denial records no grant");
  assertNoTrustFiles(box, "an on-disk policy denial");

  writePolicy(box, { enabled: false });
  await trustRefusal(box.trust({ action: "grant", workspace: box.wt, profile: "agy" }), /trust-policy-disabled/);
  assert.deepEqual(box.ledger(), [], "the on-disk kill switch records no grant");
  assertNoTrustFiles(box, "an on-disk kill switch");
  // The same policy also closes the LAUNCH: a readable kill switch refuses with
  // its own code, an unreadable one falls back to the native precheck refusal.
  assert.equal(launchRefusal(box).code, readable ? "trust-policy-disabled" : "cli-workspace-not-trusted");

  if (!readable) {
    t.diagnostic(`permissive-policy assertions skipped: ${deniedAt} is behind a root the reader cannot prove`);
    return;
  }
  writePolicy(box, {});
  assert.deepEqual(await box.trust({ action: "grant", workspace: box.wt, profile: "agy" }), { profile: "agy", trust: "trusted" }, "the same file, permissive, grants");
  assert.equal(box.ledger().length, 1);
  assert.equal(box.preflight().coverage, "ledger-exact");
});

test("the runtime CLI appends the preflight arguments to the AGY argv before the host launch", { timeout: TEST_TIMEOUT_MS }, () => {
  // The in-process launch above composes `buildAgentLaunchArgs` + `trustPreflightArgs`
  // exactly as the runtime does. Pin that order in the source: a later edit must not
  // hand the host a headless AGY argv the trust preflight never touched. Matched on
  // whitespace-tolerant patterns, so a reformat is not a test failure. The argv and
  // trust-append searches start at this run path's preflight: the `--into` swap
  // earlier in the file composes its own argv after its own preflight, and the
  // first file-wide match would pin that unrelated occurrence instead.
  const runtime = readFileSync(join(REPO_ROOT, "packages", "h2a-runtime", "src", "index.ts"), "utf8");
  const at = (pattern, from = 0) => {
    const offset = runtime.slice(from).search(pattern);
    return offset < 0 ? -1 : from + offset;
  };
  const preflight = at(/trustPreflight = sessionClass === "background"\s*\?\s*checkProfileTrustPreflightSync\(/);
  const args = at(/structuredLaunch\s*&&\s*isAgentLaunchProfile\(profile\)\s*\?\s*buildAgentLaunchArgs\(\{/, preflight);
  const trust = at(/args = \[\.\.\.args, \.\.\.trustPreflightArgs\(trustPreflight\)\];/, args);
  const native = runtime.indexOf("startNativeHeadlessSession(", trust);
  const headless = runtime.indexOf("startHeadlessSession(", trust);
  assert.ok(preflight > 0, "the runtime preflights the profile before composing the argv");
  assert.ok(args > preflight, "the runtime builds the agent argv with buildAgentLaunchArgs, after the preflight");
  assert.ok(trust > args, "the preflight arguments are appended to that argv");
  assert.ok(native > trust, "the native host launch receives the argv the preflight touched");
  assert.ok(headless > trust, "the tmux host launch receives the argv the preflight touched");
});
