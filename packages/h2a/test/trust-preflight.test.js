/**
 * #913 increment 5 — five-profile trust preflight and AGY worktree trust (design r2 §3/§5.5),
 * RED first.
 *
 * Invariants pinned here, in the order the design states them:
 *   1. the owner policy is evaluated FIRST for all five profiles: a kill switch
 *      (`enabled:false`), a denied profile, a denied conductor (legacy
 *      `trust-conductors.jsonl` revocation) and a denied path refuse with their
 *      codes, and no grant can override them;
 *   2. the grant ledger is authoritative for the four native profiles and for a
 *      `agy` workspace the owner has not approved natively: `revoked` beats
 *      `expired` beats `stale`, an unreadable ledger refuses every profile, and a
 *      non-policy profile (`gemini`) is passed through untouched;
 *   3. `agy` honours an owner approval (`agy.exact` + `settings.json`) before any
 *      grant, refuses a sticky refusal even with an active grant, and accepts an
 *      active ledger grant as an exact in-memory `--settings` override; a human
 *      launch REPORTS an unapproved folder (`softNativeRefusals`) and gains no override;
 *   4. `conductorFolderTrustSync("agy")` accepts an active ledger grant, and stops
 *      accepting it once revoked;
 *   5. an INTERNAL linked worktree is a valid AGY run scope while a nested
 *      repository, a submodule, an alias and the main root are not;
 *   6. the runtime wires the preflight for every profile and never gates the
 *      exact-folder `--settings` override on `--headless`.
 *
 * Every root lives under the worktree's `.tmp/` (never `/tmp`) so no test can
 * observe or mutate the real host trust state.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { inspectAgyWorktree } from "../../h2a-runtime/dist/agy-run-trust.js";
import { agySettingsPath, h2aTrustApprovalsPath, h2aTrustAuditPath, trustConductorsPath } from "../../h2a-runtime/dist/onboarding-core.js";
import { conductorFolderTrustSync } from "../../h2a-runtime/dist/trust-cli.js";
import { defaultTrustLedgerPath, recordTrustGrantSync, revokeTrustGrantsSync } from "../../h2a-runtime/dist/trust-ledger.js";
// RED: the module does not exist yet.
import { checkProfileTrustPreflightSync, hasActiveProfileGrantSync, trustPreflightArgs } from "../../h2a-runtime/dist/trust-preflight.js";

const PROFILES = ["codex", "muse", "claude", "vibe", "agy"];
const NATIVE_PROFILES = ["codex", "muse", "claude", "vibe"];
const MACHINE_ID = "inc5fixturemachineid0123456789ab";
const GIT_TIMEOUT_MS = 10_000;
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

function scrubbedGitEnv(env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) if (!key.startsWith("GIT_")) out[key] = value;
  out.LC_ALL = "C";
  return out;
}

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: scrubbedGitEnv(),
    timeout: GIT_TIMEOUT_MS,
  });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function initCommittedRepo(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  git(dir, ["init", "--quiet"]);
  git(dir, ["-c", "user.name=Fixture Author", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture init"]);
}

/** One throwaway HOME/XDG root per case, beside a fresh git workspace. */
function scratchBase() {
  const fromBarrier = process.env.H2A_TEST_STATE_ROOT?.trim();
  const base = fromBarrier ? join(fromBarrier, "trust-preflight") : join(REPO_ROOT, ".tmp", "trust-preflight");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return base;
}

function makeBox(t) {
  const base = realpathSync(mkdtempSync(join(scratchBase(), "inc5-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home");
  const config = join(base, "config");
  const state = join(base, "state");
  for (const dir of [home, config, state, join(base, "run")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_STATE_HOME: state,
    H2A_SESSION_CLASS: "background",
  };
  const repo = join(base, "repo");
  initCommittedRepo(repo);
  const policyPath = join(config, "sentropic", "h2a", "trust-policy.json");
  const writePolicy = (document) => {
    mkdirSync(dirname(policyPath), { recursive: true, mode: 0o700 });
    writeFileSync(policyPath, `${JSON.stringify({ schema: "h2a.trust-policy.v1", allowedProfiles: PROFILES, ...document })}\n`);
    chmodSync(policyPath, 0o600);
  };
  const grant = (profile, path = realpathSync(repo), expiresAtMs = null) =>
    recordTrustGrantSync(
      { profile, path, grantor: { kind: "owner-tty", actor: "fixture-owner" }, reason: "increment 5 fixture", expiresAtMs, machineId: MACHINE_ID },
      { env },
    );
  const patchLedger = (mutate) => {
    const path = defaultTrustLedgerPath(env);
    const document = JSON.parse(readFileSync(path, "utf8"));
    mutate(document.grants);
    writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`);
    chmodSync(path, 0o600);
  };
  return { base, home, config, state, env, repo, policyPath, writePolicy, grant, patchLedger };
}

const preflight = (box, profile, extra = {}) =>
  checkProfileTrustPreflightSync({ profile, cwd: box.repo, env: box.env, ...extra });

const refusal = (box, profile, code, extra = {}) =>
  assert.throws(
    () => preflight(box, profile, extra),
    (error) => {
      assert.equal(error?.code, code, `${profile} expected ${code}, got ${error?.code}: ${error?.message}`);
      return true;
    },
    `${profile} must refuse with ${code}`,
  );

/**
 * The protected policy reader allows an ancestor directory only when it belongs to the
 * workstation user or to root. A container that maps the host root to an unmapped uid (this
 * sandbox presents `/` and `/home` as uid 65534) can therefore never read a policy file and
 * every profile fails closed by design. The policy assertions are skipped there; CI owns root
 * and runs them. The ledger and AGY assertions below never touch a policy file.
 */
function policyReadable(t, box) {
  let dir = box.base;
  for (;;) {
    const owner = statSync(dir).uid;
    if (owner !== process.getuid?.() && owner !== 0) {
      t.diagnostic(`policy assertions skipped: ${dir} is uid ${owner} (host root unmapped); the ledger assertions still run`);
      return false;
    }
    if (dir === "/") return true;
    dir = dirname(dir);
  }
}

test("policy is evaluated first for all five profiles: kill switch, denied profile, denied conductor, denied path", { timeout: 60_000 }, (t) => {
  const box = makeBox(t);
  // A non-policy CLI is outside the policy's scope, so it is passed through before any read.
  assert.equal(preflight(box, "gemini"), undefined);
  assert.equal(preflight(box, "shell"), undefined);
  if (!policyReadable(t, box)) return;

  for (const profile of NATIVE_PROFILES) {
    const result = preflight(box, profile);
    assert.ok(result, `${profile} has a preflight verdict`);
    assert.equal(result.profile, profile);
    assert.equal(result.realCwd, realpathSync(box.repo));
    assert.equal(result.coverage, "native");
    assert.deepEqual(result.alerts, []);
  }
  box.writePolicy({ enabled: false });
  const grant = box.grant("codex");
  refusal(box, "codex", "trust-policy-disabled");
  for (const profile of PROFILES) refusal(box, profile, "trust-policy-disabled");

  // A kill switch is not rescuable by a grant that is still active.
  box.writePolicy({ enabled: true, allowedProfiles: PROFILES.filter((profile) => profile !== "vibe"), denyProfiles: ["vibe"] });
  for (const profile of ["codex", "muse", "claude"]) assert.ok(preflight(box, profile));
  refusal(box, "vibe", "trust-profile-denied");

  box.writePolicy({ enabled: true, denyPaths: [realpathSync(box.repo)] });
  for (const profile of PROFILES) refusal(box, profile, "trust-path-denied");

  // A legacy trust-conductors.jsonl revocation only folds into the BASE policy.
  mkdirSync(dirname(trustConductorsPath(box.env)), { recursive: true, mode: 0o700 });
  writeFileSync(
    trustConductorsPath(box.env),
    `${JSON.stringify({ instance: "codex:legacy:deadbeefcafe", workspaceReal: realpathSync(box.repo), revoked: true })}\n`,
  );
  chmodSync(trustConductorsPath(box.env), 0o600);
  rmSync(box.policyPath, { force: true });
  refusal(box, "codex", "trust-conductor-denied", { actor: { instance: "codex:legacy:deadbeefcafe" } });
  assert.equal(preflight(box, "codex").coverage, "grant");
  assert.equal(grant.state, "active");
});

test("the ledger scan behind AGY folder trust reads active, revoked, expired and stale without a policy", { timeout: 60_000 }, (t) => {
  const box = makeBox(t);
  const grants = Object.fromEntries(PROFILES.map((profile) => [profile, box.grant(profile)]));
  const real = realpathSync(box.repo);
  const scan = (profile) => hasActiveProfileGrantSync(profile, real, { env: box.env });

  for (const profile of PROFILES) assert.equal(scan(profile), true, `${profile} active`);
  revokeTrustGrantsSync({ grantId: grants.codex.grantId }, "fixture-owner", { env: box.env });
  assert.equal(scan("codex"), false, "revoked is never active");
  assert.equal(scan("muse"), true, "a sibling grant is untouched");

  box.patchLedger((records) => {
    for (const record of records) if (record.grantId === grants.muse.grantId) record.expiresAtMs = Date.now() - 1_000;
  });
  assert.equal(scan("muse"), false, "an elapsed lease is never active");

  // A fresh grant beside a revoked one authorizes that folder again.
  revokeTrustGrantsSync({ grantId: grants.claude.grantId }, "fixture-owner", { env: box.env });
  assert.equal(scan("claude"), false);
  box.grant("claude");
  assert.equal(scan("claude"), true);

  rmSync(real, { recursive: true, force: true });
  initCommittedRepo(real);
  for (const profile of ["claude", "vibe", "agy"]) assert.equal(scan(profile), false, `${profile} reads stale after rm -rf && mkdir`);
  writeFileSync(defaultTrustLedgerPath(box.env), "{");
  chmodSync(defaultTrustLedgerPath(box.env), 0o600);
  assert.throws(() => scan("vibe"), (error) => error?.code === "cli-trust-config-unreadable", "an unreadable ledger refuses");
});

test("five profiles read the ledger before launch: active, revoked, expired and stale, withdrawn first", { timeout: 120_000 }, (t) => {
  const box = makeBox(t);
  if (!policyReadable(t, box)) return;
  const grants = Object.fromEntries(PROFILES.map((profile) => [profile, box.grant(profile)]));
  const real = realpathSync(box.repo);

  for (const profile of NATIVE_PROFILES) {
    const result = preflight(box, profile);
    assert.equal(result.coverage, "grant", `${profile} is authorized by its own active grant`);
    assert.equal(result.grantId, grants[profile].grantId);
    assert.deepEqual(trustPreflightArgs(result), []);
  }
  // AGY has no native approval here: the grant is its exact in-memory override.
  const agy = preflight(box, "agy");
  assert.equal(agy.coverage, "ledger-exact");
  assert.equal(agy.needsSettingsOverride, true);
  assert.equal(agy.grantId, grants.agy.grantId);
  assert.deepEqual(JSON.parse(agy.settingsOverrideJson), { trustedWorkspaces: [real] });
  assert.deepEqual(trustPreflightArgs(agy), ["--settings", agy.settingsOverrideJson]);

  assert.deepEqual(revokeTrustGrantsSync({ grantId: grants.codex.grantId }, "fixture-owner", { env: box.env }), {
    grantIds: [grants.codex.grantId],
    alreadyInactive: false,
  });
  refusal(box, "codex", "cli-trust-revoked");
  for (const profile of ["muse", "claude", "vibe", "agy"]) assert.ok(preflight(box, profile));

  box.patchLedger((records) => {
    for (const record of records) if (record.grantId === grants.muse.grantId) record.expiresAtMs = Date.now() - 1_000;
  });
  refusal(box, "muse", "cli-trust-expired");

  // `rm -rf` then recreate: the inode/birth identity of every remaining grant is gone.
  rmSync(real, { recursive: true, force: true });
  initCommittedRepo(real);
  for (const profile of ["claude", "vibe", "agy"]) refusal(box, profile, "cli-trust-stale");
  // revoked > expired > stale: the first recorded state still wins its own code.
  refusal(box, "codex", "cli-trust-revoked");
  refusal(box, "muse", "cli-trust-expired");

  // An unreadable ledger refuses instead of reading as empty.
  writeFileSync(defaultTrustLedgerPath(box.env), "{");
  chmodSync(defaultTrustLedgerPath(box.env), 0o600);
  for (const profile of PROFILES) refusal(box, profile, "cli-trust-config-unreadable");
});

test("agy honours owner approvals first, keeps sticky refusals, and folds an active grant into conductorFolderTrustSync", { timeout: 60_000 }, (t) => {
  const box = makeBox(t);
  const real = realpathSync(box.repo);
  const deps = { env: box.env };
  const approvalsPath = h2aTrustApprovalsPath(box.env);
  const auditPath = h2aTrustAuditPath(box.env);
  const settingsPath = agySettingsPath(box.env);
  const writeApprovals = (agy) => {
    mkdirSync(dirname(approvalsPath), { recursive: true, mode: 0o700 });
    writeFileSync(approvalsPath, JSON.stringify({ version: 1, agy }));
    chmodSync(approvalsPath, 0o600);
  };
  const writeSettings = () => {
    mkdirSync(dirname(settingsPath), { recursive: true, mode: 0o700 });
    writeFileSync(settingsPath, JSON.stringify({ trustedWorkspaces: [real] }));
  };

  // Nothing is approved yet: only the ledger grant can authorize this folder.
  const readable = policyReadable(t, box);
  assert.equal(conductorFolderTrustSync("agy", real, deps), false);
  const grant = box.grant("agy");
  assert.equal(conductorFolderTrustSync("agy", real, deps), true);
  if (readable) assert.equal(preflight(box, "agy").coverage, "ledger-exact");

  // An owner approval needs no override and outranks the grant.
  writeApprovals({ subtrees: [], exact: [real], refused: [] });
  writeSettings();
  mkdirSync(dirname(auditPath), { recursive: true, mode: 0o700 });
  writeFileSync(auditPath, `${JSON.stringify({ cli: "agy", action: "approve", scope: "exact", path: real })}\n`);
  if (readable) {
    const native = preflight(box, "agy");
    assert.equal(native.coverage, "native");
    assert.equal(native.needsSettingsOverride, false);
    assert.deepEqual(trustPreflightArgs(native), []);
  }

  // A sticky owner refusal is never rescued by an active grant, softened or not.
  writeApprovals({ subtrees: [], exact: [real], refused: [real] });
  if (readable) {
    refusal(box, "agy", "cli-trust-refused");
    assert.throws(
      () => checkProfileTrustPreflightSync({ profile: "agy", cwd: real, env: box.env, softNativeRefusals: true }),
      (error) => error?.code === "cli-trust-refused",
      "a human launch never softens a sticky refusal",
    );
  }
  assert.equal(conductorFolderTrustSync("agy", real, deps), false);

  // Revoking the grant removes the ledger authority it provided.
  writeApprovals({ subtrees: [], exact: [], refused: [] });
  rmSync(settingsPath, { force: true });
  revokeTrustGrantsSync({ grantId: grant.grantId }, "fixture-owner", { env: box.env });
  assert.equal(conductorFolderTrustSync("agy", real, deps), false);
  if (readable) refusal(box, "agy", "cli-trust-revoked");

  // A folder the owner never approved: refused for an automated run, REPORTED for a human one.
  const unapproved = join(box.base, "run");
  if (readable) {
    assert.throws(
      () => checkProfileTrustPreflightSync({ profile: "agy", cwd: unapproved, env: box.env }),
      (error) => error?.code === "cli-workspace-not-trusted",
    );
    const human = checkProfileTrustPreflightSync({ profile: "agy", cwd: unapproved, env: box.env, softNativeRefusals: true });
    assert.equal(human.coverage, "native");
    assert.equal(human.needsSettingsOverride, false);
    assert.equal(human.settingsOverrideJson, undefined);
    assert.deepEqual(trustPreflightArgs(human), [], "a reported folder never gains an override");
  }
});

test("AGY run scope: an internal linked worktree passes, nested repositories and submodules fail", { timeout: 180_000 }, (t) => {
  const box = makeBox(t);
  const main = realpathSync(box.repo);
  const internal = join(main, "tmp", "wt-internal");
  const external = join(box.base, "wt-external");
  git(main, ["worktree", "add", "--detach", internal, "HEAD"]);
  git(main, ["worktree", "add", "--detach", external, "HEAD"]);

  const inside = inspectAgyWorktree(realpathSync(internal), main);
  assert.ok(inside, "an internal linked worktree is a valid AGY run scope");
  assert.equal(inside.repo, main);
  assert.equal(inside.gitCommonDir, realpathSync(join(main, ".git")));
  assert.ok(inspectAgyWorktree(realpathSync(external), box.base), "an external worktree inside the scope still passes");
  assert.equal(inspectAgyWorktree(main, main), undefined, "the main root is not a run scope");
  assert.equal(inspectAgyWorktree(internal, internal), undefined, "a scope equal to the lane is refused");

  const nested = join(main, "nested-repo");
  initCommittedRepo(nested);
  assert.equal(inspectAgyWorktree(realpathSync(nested), main), undefined, "a nested repository is not a linked worktree");
  // A worktree of the trusted repository placed INSIDE a nested repository leaves its trust boundary.
  const nestedPlacement = join(nested, "wt-of-main");
  git(main, ["worktree", "add", "--detach", nestedPlacement, "HEAD"]);
  assert.equal(inspectAgyWorktree(realpathSync(nestedPlacement), main), undefined);

  const submoduleSource = join(box.base, "submodule-source");
  initCommittedRepo(submoduleSource);
  const added = spawnSync("git", ["-C", main, "-c", "protocol.file.allow=always", "submodule", "add", submoduleSource, "submod"], {
    encoding: "utf8",
    env: scrubbedGitEnv(),
    timeout: GIT_TIMEOUT_MS,
  });
  assert.equal(added.status, 0, added.stderr);
  assert.equal(inspectAgyWorktree(realpathSync(join(main, "submod")), main), undefined, "a submodule is not a linked worktree");

  const alias = join(box.base, "alias-link");
  symlinkSync(realpathSync(internal), alias);
  assert.equal(inspectAgyWorktree(alias, main), undefined, "an alias is never an exact canonical path");
});

test("wiring: the runtime preflights every profile and never gates the exact-folder override on headless", () => {
  const runtimeIndex = readFileSync(join(REPO_ROOT, "packages", "h2a-runtime", "src", "index.ts"), "utf8");
  const mcpServer = readFileSync(join(REPO_ROOT, "packages", "h2a", "src", "runtime", "mcp", "server.ts"), "utf8");
  assert.ok(
    (runtimeIndex.match(/checkProfileTrustPreflightSync\(/g) ?? []).length >= 4,
    "every runtime launch path asks the five-profile preflight",
  );
  assert.ok((runtimeIndex.match(/trustPreflightArgs\(/g) ?? []).length >= 2, "the AGY override comes from the preflight verdict");
  for (const line of runtimeIndex.split("\n")) {
    if (line.includes("needsSettingsOverride") || line.includes("trustPreflightArgs(")) {
      assert.ok(!/headless/.test(line), `an exact-folder override must not depend on --headless: ${line.trim()}`);
    }
  }
  assert.ok(mcpServer.includes("checkProfileTrustPreflightSync"), "the MCP launcher asks the same preflight");
});
