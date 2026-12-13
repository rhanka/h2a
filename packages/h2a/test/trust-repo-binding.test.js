import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createLocalStore } from "../dist/index.js";
import { appendConductorClaim } from "../dist/runtime/governance/claims.js";
import { conductorFor } from "../dist/runtime/governance/conductor.js";
import { ensureDurableDirectory } from "../dist/runtime/identity/durable.js";
import { identityKeyPaths } from "../dist/runtime/identity/live.js";
import {
  durableWorkspaceId,
  resolveLocalRepoBinding,
  resolveLocalWorkspace,
} from "../dist/runtime/identity/workspace-id.js";
import {
  deriveTrustWorkspaceId,
  resolveLocalRepoBinding as resolveLocalRepoBindingCore,
} from "../dist/runtime/onboarding-core.js";
import {
  authorizeHarnessOperation,
  subcontractorPaths,
  writeHarnessGrant,
} from "../dist/runtime/subcontractors/grants.js";
import {
  runSubcontractorOperation,
  validateReserve,
} from "../dist/runtime/subcontractors/service.js";
import {
  checkConductorTargetScopeSync,
  resolveConductorTrustContextSync,
} from "@sentropic/h2a-runtime/conductor-trust";
import { fixtureIdentity } from "./helpers/identity-proof-fixture.mjs";

const MACHINE = "0123456789abcdef0123456789abcdef";
const REASON = "fictitious increment 1 test";
const privateKey = () =>
  generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });

function git(cwd, args, env = process.env) {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function initCommittedRepo(dir, msg = "fixture init") {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "--quiet"]);
  git(dir, [
    "-c",
    "user.name=Fixture Author",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    msg,
  ]);
}

function expectedCloneKey(machineId, gitCommonDir) {
  const hex = createHash("sha256")
    .update(machineId, "utf8")
    .update("\0", "utf8")
    .update(gitCommonDir, "utf8")
    .digest("hex");
  return `clone:${hex}`;
}

function makeEnv(dir, root) {
  const home = join(dir, "home");
  const xdgConfig = join(dir, "config");
  const xdgState = join(dir, "state");
  const xdgRuntime = join(dir, "run");
  for (const d of [home, join(home, ".codex"), xdgConfig, xdgState, xdgRuntime]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  return {
    PATH: process.env.PATH,
    HOME: home,
    CODEX_HOME: join(home, ".codex"),
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    XDG_RUNTIME_DIR: xdgRuntime,
    H2A_ROOT: root,
    H2A_SESSION_CLASS: "agent",
  };
}

function seedConductor(root, instance, name, workspacePath, workspaceId, at) {
  fixtureIdentity(root, instance, `uuid-${name}`);
  mkdirSync(join(root, "presence"), { recursive: true });
  const sessionId = `session-${instance.split(":").at(-1)}`;
  writeFileSync(
    join(root, "presence", `${sessionId}.json`),
    JSON.stringify({
      instance,
      name,
      state: "live",
      sessionId,
      heartbeatAt: at,
      startedAt: at,
      interests: { scopes: [], negotiations: [] },
      subscribedTopics: [],
      workspace: { id: workspaceId, path: workspacePath, host: "codex", label: name },
    }),
    { mode: 0o600 },
  );
  const signer = {
    instance,
    privateKeyPem: readFileSync(identityKeyPaths(root, instance).privateKeyPath, "utf8"),
  };
  return { signer, sessionId };
}

test("resolveLocalRepoBinding: two clones isolated, internal worktree shares clone key, existing IDs byte-identical", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "h2a-inc1-bind-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const repoA = join(dir, "repo-a");
  const repoB = join(dir, "repo-b");
  initCommittedRepo(repoA, "root-commit");
  const cloneRes = spawnSync("git", ["clone", "--quiet", repoA, repoB], { encoding: "utf8" });
  assert.equal(cloneRes.status, 0, cloneRes.stderr);

  const wtInternal = join(repoA, "tmp", "wt-x");
  git(repoA, ["worktree", "add", "--detach", wtInternal, "HEAD"]);
  const plainDir = join(dir, "non-git");
  const unbornDir = join(dir, "unborn-git");
  mkdirSync(plainDir, { recursive: true });
  mkdirSync(unbornDir, { recursive: true });
  git(unbornDir, ["init", "--quiet"]);

  const realA = realpathSync(repoA);
  const realB = realpathSync(repoB);
  const realWt = realpathSync(wtInternal);

  const bindA = resolveLocalRepoBinding(repoA, MACHINE);
  const bindACore = resolveLocalRepoBindingCore(repoA, MACHINE);
  const bindWt = resolveLocalRepoBinding(wtInternal, MACHINE);
  const bindB = resolveLocalRepoBinding(repoB, MACHINE);

  assert.deepEqual(bindACore, bindA);
  assert.ok(bindA && bindWt && bindB);

  const commonA = join(realA, ".git");
  const commonB = join(realB, ".git");
  const durableA = durableWorkspaceId(realA);
  const durableWt = durableWorkspaceId(realWt);

  assert.deepEqual(bindA, {
    workspaceId: durableA,
    repoWorkspaceId: durableA,
    localCloneKey: expectedCloneKey(MACHINE, commonA),
    legacyWorkspaceId: deriveTrustWorkspaceId(MACHINE, realA),
    gitCommonDir: commonA,
    repoMainRoot: realA,
    targetReal: realA,
    isLinkedWorktree: false,
    worktreeName: "",
  });
  assert.equal(bindA.workspaceId, resolveLocalWorkspace(realA).id);

  assert.deepEqual(bindWt, {
    workspaceId: durableWt,
    repoWorkspaceId: durableA,
    localCloneKey: bindA.localCloneKey,
    legacyWorkspaceId: deriveTrustWorkspaceId(MACHINE, realWt),
    gitCommonDir: commonA,
    repoMainRoot: realA,
    targetReal: realWt,
    isLinkedWorktree: true,
    worktreeName: "wt-x",
  });
  assert.equal(bindWt.workspaceId, resolveLocalWorkspace(realWt).id);
  assert.notEqual(bindWt.workspaceId, bindA.workspaceId);

  assert.deepEqual(bindB, {
    workspaceId: durableA,
    repoWorkspaceId: durableA,
    localCloneKey: expectedCloneKey(MACHINE, commonB),
    legacyWorkspaceId: deriveTrustWorkspaceId(MACHINE, realB),
    gitCommonDir: commonB,
    repoMainRoot: realB,
    targetReal: realB,
    isLinkedWorktree: false,
    worktreeName: "",
  });
  assert.notEqual(bindB.localCloneKey, bindA.localCloneKey);

  // Poisoned GIT_* env variables must be scrubbed and never alter binding.
  const poisonedEnv = {
    PATH: process.env.PATH,
    GIT_DIR: commonA,
    GIT_WORK_TREE: realA,
  };
  assert.deepEqual(resolveLocalRepoBinding(repoB, MACHINE, poisonedEnv), bindB);

  // Non-git, unborn git, nonexistent path, and empty machineId return undefined.
  assert.equal(resolveLocalRepoBinding(plainDir, MACHINE), undefined);
  assert.equal(resolveLocalRepoBinding(unbornDir, MACHINE), undefined);
  assert.equal(resolveLocalRepoBinding(join(dir, "missing"), MACHINE), undefined);
  assert.equal(resolveLocalRepoBinding(repoA, ""), undefined);
});

test("topology refusals: external worktree, nested repo, submodule, symlink escape, and non-git refused", (t) => {
  const stage = process.env.H2A_TEST_STATE_ROOT ?? resolve(import.meta.dirname, "../../../.tmp/subcontractor-tests");
  mkdirSync(stage, { recursive: true });
  const dir = mkdtempSync(join(stage, "h2a-inc1-topo-"));
  const nonGit = mkdtempSync(join(tmpdir(), "h2a-inc1-nongit-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(nonGit, { recursive: true, force: true });
  });

  const storeDir = join(dir, "store-parent");
  const root = join(storeDir, ".h2a");
  const env = makeEnv(dir, root);
  createLocalStore({ root });

  const repoA = join(dir, "repo-a");
  const submodSrc = join(dir, "submod-src");
  const outsideDir = join(dir, "outside");
  initCommittedRepo(repoA, "main");
  initCommittedRepo(submodSrc, "submod");
  mkdirSync(outsideDir, { recursive: true });

  const wtInternal = join(repoA, "tmp", "wt-internal");
  const wtExternal = join(dir, "wt-external");
  git(repoA, ["worktree", "add", "--detach", wtInternal, "HEAD"]);
  git(repoA, ["worktree", "add", "--detach", wtExternal, "HEAD"]);

  const nestedRepo = join(repoA, "nested-repo");
  initCommittedRepo(nestedRepo, "nested");

  const submodAdd = spawnSync(
    "git",
    ["-C", repoA, "-c", "protocol.file.allow=always", "submodule", "add", submodSrc, "submod"],
    { encoding: "utf8" },
  );
  assert.equal(submodAdd.status, 0, submodAdd.stderr);
  git(repoA, [
    "-c",
    "user.name=Fixture Author",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "add submodule",
  ]);
  const submodTarget = join(repoA, "submod");

  const symlinkEscape = join(repoA, "escape-link");
  symlinkSync(outsideDir, symlinkEscape);

  const instance = "codex:topo:111111111111";
  const at = new Date().toISOString();
  const bindA = resolveLocalRepoBinding(repoA, MACHINE);
  assert.ok(bindA);
  seedConductor(root, instance, "Topo-Conductor", repoA, bindA.workspaceId, at);

  const ctx = resolveConductorTrustContextSync(env, instance, Date.now(), root, MACHINE, false);
  assert.equal(ctx.workspaceId, bindA.legacyWorkspaceId);
  assert.equal(ctx.localCloneKey, bindA.localCloneKey);
  assert.equal(ctx.legacyWorkspaceId, bindA.legacyWorkspaceId);
  assert.equal(ctx.repoWorkspaceId, bindA.repoWorkspaceId);
  assert.equal(ctx.gitCommonDir, bindA.gitCommonDir);

  assert.equal(checkConductorTargetScopeSync(env, ctx, repoA).targetReal, realpathSync(repoA));
  assert.equal(
    checkConductorTargetScopeSync(env, ctx, wtInternal).targetReal,
    realpathSync(wtInternal),
  );

  assert.throws(
    () => checkConductorTargetScopeSync(env, ctx, wtExternal),
    (err) => err?.code === "trust-scope-foreign-workspace",
  );
  assert.throws(
    () => checkConductorTargetScopeSync(env, ctx, nestedRepo),
    (err) => err?.code === "trust-scope-foreign-workspace",
  );
  assert.throws(
    () => checkConductorTargetScopeSync(env, ctx, submodTarget),
    (err) => err?.code === "trust-scope-foreign-workspace",
  );
  assert.throws(
    () =>
      checkConductorTargetScopeSync(env, ctx, submodTarget, () => [
        realpathSync(repoA),
        realpathSync(submodTarget),
      ]),
    (err) => err?.code === "trust-scope-foreign-repo",
  );
  assert.throws(
    () => checkConductorTargetScopeSync(env, ctx, symlinkEscape),
    (err) => err?.code === "trust-scope-symlink-escape",
  );
  assert.throws(
    () => checkConductorTargetScopeSync(env, { ...ctx, workspaceReal: realpathSync(nonGit) }, nonGit),
    (err) => err?.code === "trust-scope-foreign-repo",
  );
});

test("conductorFor & ConductorClaimEvent: two clones isolated by gitCommonDir and legacy claims still honoured", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "h2a-inc1-elect-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const repoA = join(dir, "clone-a");
  const repoB = join(dir, "clone-b");
  initCommittedRepo(repoA, "shared-root");
  assert.equal(spawnSync("git", ["clone", "--quiet", repoA, repoB], { encoding: "utf8" }).status, 0);

  const bindA = resolveLocalRepoBinding(repoA, MACHINE);
  const bindB = resolveLocalRepoBinding(repoB, MACHINE);
  assert.ok(bindA && bindB);
  assert.equal(bindA.workspaceId, bindB.workspaceId);
  assert.notEqual(bindA.gitCommonDir, bindB.gitCommonDir);

  const root = join(dir, "store");
  createLocalStore({ root });
  const now = Date.now();
  const at = new Date(now).toISOString();
  const instA = "codex:clone-a:aaaaaaaaaaaa";
  const instB = "codex:clone-b:bbbbbbbbbbbb";
  const instMirrored = "codex:remote-a:cccccccccccc";

  seedConductor(root, instA, "Cond-A", repoA, bindA.workspaceId, at);
  seedConductor(root, instB, "Cond-B", repoB, bindB.workspaceId, at);
  // Mirrored presence pointing at repoA path must be excluded when gitCommonDir is set.
  writeFileSync(
    join(root, "presence", "session-mirrored.json"),
    JSON.stringify({
      instance: instMirrored,
      name: "Remote-A",
      state: "live",
      sessionId: "sess-mirrored",
      heartbeatAt: at,
      startedAt: at,
      mirroredAt: at,
      interests: { scopes: [], negotiations: [] },
      subscribedTopics: [],
      workspace: { id: bindA.workspaceId, path: repoA, host: "codex", label: "Remote-A" },
    }),
    { mode: 0o600 },
  );

  // Claims stamped with each clone's gitCommonDir stay strictly isolated even on shared workspaceId.
  appendConductorClaim(root, {
    type: "claim",
    workspaceId: bindA.workspaceId,
    instance: instA,
    at: "2026-01-01T00:00:00.000Z",
    gitCommonDir: bindA.gitCommonDir,
  });
  appendConductorClaim(root, {
    type: "claim",
    workspaceId: bindB.workspaceId,
    instance: instB,
    at: "2026-01-01T00:01:00.000Z",
    gitCommonDir: bindB.gitCommonDir,
  });

  const resA = conductorFor({
    root,
    workspaceId: bindA.workspaceId,
    gitCommonDir: bindA.gitCommonDir,
    now,
  });
  assert.equal(resA.conductor, instA);
  assert.equal(resA.claimedBy, instA);
  assert.deepEqual(
    resA.candidates.map((c) => c.instance),
    [instA],
  );

  const resB = conductorFor({
    root,
    workspaceId: bindB.workspaceId,
    gitCommonDir: bindB.gitCommonDir,
    now,
  });
  assert.equal(resB.conductor, instB);
  assert.equal(resB.claimedBy, instB);
  assert.deepEqual(
    resB.candidates.map((c) => c.instance),
    [instB],
  );

  // Legacy claim (no gitCommonDir) for instA is still honoured in clone A and never leaks to clone B.
  const legacyRoot = join(dir, "legacy-store");
  createLocalStore({ root: legacyRoot });
  seedConductor(legacyRoot, instA, "Cond-A", repoA, bindA.workspaceId, at);
  seedConductor(legacyRoot, instB, "Cond-B", repoB, bindB.workspaceId, at);
  appendConductorClaim(legacyRoot, {
    type: "claim",
    workspaceId: bindA.workspaceId,
    instance: instA,
    at: "2026-01-01T00:00:00.000Z",
  });
  const legA = conductorFor({
    root: legacyRoot,
    workspaceId: bindA.workspaceId,
    gitCommonDir: bindA.gitCommonDir,
    now,
  });
  assert.equal(legA.conductor, instA);
  assert.equal(legA.claimedBy, instA);
  const legB = conductorFor({
    root: legacyRoot,
    workspaceId: bindB.workspaceId,
    gitCommonDir: bindB.gitCommonDir,
    now,
  });
  assert.equal(legB.conductor, null);
  assert.equal(legB.claimedBy, null);
});

test("validateReserve, caps resolution, and grants.ts: two-clone isolation and legacy grants honoured", async (t) => {
  const stage = process.env.H2A_TEST_STATE_ROOT ?? resolve(import.meta.dirname, "../../../.tmp/subcontractor-tests");
  mkdirSync(stage, { recursive: true });
  const dir = mkdtempSync(join(stage, "h2a-inc1-grants-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const repoA = join(dir, "clone-a");
  const repoB = join(dir, "clone-b");
  const control = join(dir, "control");
  initCommittedRepo(repoA, "shared-root");
  assert.equal(spawnSync("git", ["clone", "--quiet", repoA, repoB], { encoding: "utf8" }).status, 0);
  initCommittedRepo(control, "control");

  const bindA = resolveLocalRepoBinding(repoA, MACHINE);
  const bindB = resolveLocalRepoBinding(repoB, MACHINE);
  const bindCtrl = resolveLocalRepoBinding(control, MACHINE);
  assert.ok(bindA && bindB && bindCtrl);

  const root = join(dir, "store");
  const env = makeEnv(dir, root);
  const store = createLocalStore({ root });
  const paths = subcontractorPaths(store);
  ensureDurableDirectory(paths.dir);
  const owner = privateKey();
  const now = Date.now();
  const at = new Date(now).toISOString();
  const expiresAt = new Date(now + 86_400_000).toISOString();

  const instA = "codex:clone-a:aaaaaaaaaaaa";
  const instB = "codex:clone-b:bbbbbbbbbbbb";
  const officer = "codex:officer:cccccccccccc";
  const sessA = seedConductor(root, instA, "Cond-A", repoA, bindA.workspaceId, at);
  const sessB = seedConductor(root, instB, "Cond-B", repoB, bindB.workspaceId, at);
  const sessOff = seedConductor(root, officer, "Officer", control, bindCtrl.workspaceId, at);

  const ctxA = resolveConductorTrustContextSync(env, instA, now, root, MACHINE, false);
  const ctxB = resolveConductorTrustContextSync(env, instB, now, root, MACHINE, false);
  const ctxOff = resolveConductorTrustContextSync(env, officer, now, root, MACHINE, false);

  // validateReserve accepts ws:<uuid>, ws:<64-hex>, and clone:<64-hex>; refuses malformed ids.
  const validReserve = validateReserve(
    {
      pools: { codex: 5 },
      caps: {
        [bindA.legacyWorkspaceId]: 1,
        [bindA.workspaceId]: 2,
        [bindA.localCloneKey]: 2,
        [bindB.localCloneKey]: 1,
      },
    },
    [],
    [],
  );
  assert.equal(validReserve.caps[bindA.localCloneKey], 2);
  assert.throws(
    () => validateReserve({ pools: { codex: 1 }, caps: { "clone:bad": 1 } }, [], []),
    /workspace cap must use a derived workspace ID/,
  );

  // Legacy grant keyed on legacyWorkspaceId (ws:<uuid>) is honoured for clone A and refused for clone B.
  writeHarnessGrant(store, paths, owner, at, {
    identity: { ...ctxA, workspaceId: bindA.legacyWorkspaceId },
    capability: "seat.read",
    expiresAt,
  });
  // Clone-keyed grant for clone A (seat.request) and clone B (seat.read, seat.request)
  writeHarnessGrant(store, paths, owner, at, {
    identity: { ...ctxA, workspaceId: bindA.localCloneKey },
    capability: "seat.request",
    expiresAt,
  });
  writeHarnessGrant(store, paths, owner, at, {
    identity: { ...ctxB, workspaceId: bindB.localCloneKey },
    capability: "seat.read",
    expiresAt,
  });
  writeHarnessGrant(store, paths, owner, at, {
    identity: { ...ctxB, workspaceId: bindB.localCloneKey },
    capability: "seat.request",
    expiresAt,
  });
  writeHarnessGrant(store, paths, owner, at, {
    identity: ctxOff,
    capability: "seat.assign",
    expiresAt,
  });

  // authorizeHarnessOperation matches { workspaceId, localCloneKey, legacyWorkspaceId } directly.
  writeHarnessGrant(store, paths, owner, at, {
    identity: { ...ctxA, workspaceId: bindA.localCloneKey },
    capability: "folder.trust",
    expiresAt,
  });
  const grants = writeHarnessGrant(store, paths, owner, at, {
    reserve: {
      pools: { codex: 5 },
      caps: {
        [bindA.localCloneKey]: 2,
        [bindA.legacyWorkspaceId]: 9,
        [bindB.localCloneKey]: 1,
      },
    },
  });
  assert.equal(grants.kind, "RESERVE");

  // Direct authorizeHarnessOperation check: clone A with workspaceId=bindA.workspaceId still honours legacy grant
  // and internal worktree shares localCloneKey; clone B is isolated from clone A's grants.
  const wtInternal = join(repoA, "tmp", "wt-internal");
  git(repoA, ["worktree", "add", "--detach", wtInternal, "HEAD"]);
  const bindWt = resolveLocalRepoBinding(wtInternal, MACHINE);
  assert.ok(bindWt);
  assert.equal(bindWt.localCloneKey, bindA.localCloneKey);

  const { readGrants } = await import("../dist/runtime/subcontractors/grants.js");
  const allGrants = readGrants(paths);
  const authA = authorizeHarnessOperation(
    store,
    paths,
    allGrants,
    sessA.signer,
    { ...ctxA, workspaceId: bindA.workspaceId, localCloneKey: bindA.localCloneKey, legacyWorkspaceId: bindA.legacyWorkspaceId },
    "seat.read",
    { id: "op-1", at, action: "seat.read", target: bindA.targetReal, digest: "d1" },
  );
  assert.equal(authA.admission.actor.scope, bindA.legacyWorkspaceId);

  const authWt = authorizeHarnessOperation(
    store,
    paths,
    allGrants,
    sessA.signer,
    { ...ctxA, workspaceId: bindWt.workspaceId, localCloneKey: bindWt.localCloneKey, legacyWorkspaceId: bindWt.legacyWorkspaceId },
    "folder.trust",
    { id: "op-wt", at, action: "trust", target: bindWt.targetReal, digest: "dwt" },
  );
  assert.equal(authWt.admission.actor.scope, bindA.localCloneKey);

  assert.throws(
    () =>
      authorizeHarnessOperation(
        store,
        paths,
        allGrants,
        sessB.signer,
        { ...ctxB, workspaceId: bindB.workspaceId, localCloneKey: bindB.localCloneKey, legacyWorkspaceId: bindB.legacyWorkspaceId },
        "folder.trust",
        { id: "op-2", at, action: "trust", target: bindB.targetReal, digest: "d2" },
      ),
    (err) => err?.message === "an active owner-signed folder.trust grant is required",
  );

  // End-to-end cap precedence: localCloneKey (2) overrides legacyWorkspaceId (9) for clone A, while clone B has cap 1.
  const trustDeps = { env, machineId: MACHINE, now: () => now, startLockPath: join(env.XDG_RUNTIME_DIR, "agy.lock") };
  const actA = (action, args = {}) =>
    runSubcontractorOperation(
      { store, channel: "mcp", trustDeps, caller: () => ({ signer: sessA.signer, sessionId: sessA.sessionId }) },
      { action, reason: REASON, ...args },
    );
  const actB = (action, args = {}) =>
    runSubcontractorOperation(
      { store, channel: "mcp", trustDeps, caller: () => ({ signer: sessB.signer, sessionId: sessB.sessionId }) },
      { action, reason: REASON, ...args },
    );
  const actOff = (action, args = {}) =>
    runSubcontractorOperation(
      { store, channel: "mcp", trustDeps, caller: () => ({ signer: sessOff.signer, sessionId: sessOff.sessionId }) },
      { action, reason: REASON, ...args },
    );

  const readA = await actA("seat.read");
  assert.equal(readA.cap, 2);
  const readB = await actB("seat.read");
  assert.equal(readB.cap, 1);

  const seatA1 = await actA("seat.request", { profile: "codex", name: "a-one" });
  assert.equal(seatA1.state, "requested");
  assert.equal((await actOff("seat.apply", { lease: seatA1.id })).state, "assigned");

  const seatB1 = await actB("seat.request", { profile: "codex", name: "b-one" });
  assert.equal(seatB1.state, "requested");
  assert.equal((await actOff("seat.apply", { lease: seatB1.id })).state, "assigned");

  // Clone B's cap is 1 (isolated from Clone A's cap 2).
  const seatB2 = await actB("seat.request", { profile: "codex", name: "b-two" });
  assert.match(seatB2.error ?? "", /exceeds the workspace cap/);
});
