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
 *      `agy` workspace the owner has not approved natively: the newest live
 *      grant supersedes older revoked, expired or stale history (the ledger is
 *      append-only), a revoke recorded AFTER that grant still wins, and
 *      `revoked` beats `expired` beats `stale` when no grant is live; an
 *      unreadable ledger refuses every profile, and a non-policy profile
 *      (`gemini`) is passed through untouched;
 *   3. `agy` honours an owner approval (`agy.exact` + `settings.json`) before any
 *      grant, refuses a sticky refusal even with an active grant, and accepts an
 *      active ledger grant as an exact in-memory `--settings` override; a human
 *      launch REPORTS an unapproved folder (`softNativeRefusals`) and gains no
 *      override, and `$HOME`/`/` stay that same reported root rather than a
 *      disabled policy;
 *   4. `conductorFolderTrustSync("agy")` accepts an active ledger grant, and stops
 *      accepting it once revoked; a grant a DENIED conductor issued (policy
 *      `denyConductors` or a legacy `trust-conductors.jsonl` revocation, and the
 *      delegated caller of the same instance) authorizes nothing;
 *   5. an INTERNAL linked worktree is a valid AGY run scope while a nested
 *      repository, a submodule, an alias and the main root are not;
 *   6. the runtime wires the preflight for every profile, never gates the
 *      exact-folder `--settings` override on `--headless`, and a CLI
 *      `h2a vibe --headless` run is refused by that same preflight.
 *
 * Every root lives under the worktree's `.tmp/` (never `/tmp`) so no test can
 * observe or mutate the real host trust state.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { inspectAgyWorktree } from "../../h2a-runtime/dist/agy-run-trust.js";
import { agySettingsPath, h2aTrustApprovalsPath, h2aTrustAuditPath, trustConductorsPath } from "../../h2a-runtime/dist/onboarding-core.js";
import { conductorFolderTrustSync } from "../../h2a-runtime/dist/trust-cli.js";
import { defaultTrustLedgerPath, recordTrustGrantSync, revokeTrustGrantsSync } from "../../h2a-runtime/dist/trust-ledger.js";
// RED: the module does not exist yet.
import { checkProfileTrustPreflightSync, hasActiveProfileGrantSync, trustPreflightArgs } from "../../h2a-runtime/dist/trust-preflight.js";
import { main } from "../../h2a-runtime/dist/index.js";
import { readMoved } from "../../../scripts/moved-source.mjs";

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

function makeBox(t, { homeRooted = false } = {}) {
  const base = realpathSync(mkdtempSync(join(scratchBase(), "inc5-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home");
  // The default box keeps XDG outside HOME; `homeRooted` puts the operator configuration inside
  // it, so a launch from HOME reads `~/.config` as a folder under the launch cwd (the B2 shape).
  const config = homeRooted ? join(home, ".config") : join(base, "config");
  const state = homeRooted ? join(home, ".local", "state") : join(base, "state");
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
  const conductorGrant = (profile, grantor, path = realpathSync(repo)) =>
    recordTrustGrantSync(
      { profile, path, grantor, reason: "increment 5 conductor fixture", expiresAtMs: Date.now() + 604_800_000, machineId: MACHINE_ID },
      { env },
    );
  const patchLedger = (mutate) => {
    const path = defaultTrustLedgerPath(env);
    const document = JSON.parse(readFileSync(path, "utf8"));
    mutate(document.grants);
    writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`);
    chmodSync(path, 0o600);
  };
  const writeConductorRevocation = (record) => {
    const path = trustConductorsPath(env);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify(record)}\n`);
    chmodSync(path, 0o600);
  };
  return { base, home, config, state, env, repo, policyPath, writePolicy, grant, conductorGrant, patchLedger, writeConductorRevocation };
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

/** Run `fn` with the process environment the launch path reads, then restore every key. */
async function withEnv(pairs, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(pairs)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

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

test("the newest live grant supersedes older revoked, expired and stale history, and a later revoke still wins", { timeout: 120_000 }, (t) => {
  const box = makeBox(t);
  const real = realpathSync(box.repo);
  const readable = policyReadable(t, box);
  const scan = (profile) => hasActiveProfileGrantSync(profile, real, { env: box.env });

  // B1: the ledger is append-only, so a re-granted folder carries its old withdrawal beside it.
  for (const profile of PROFILES) {
    const first = box.grant(profile);
    revokeTrustGrantsSync({ grantId: first.grantId }, "fixture-owner", { env: box.env });
    assert.equal(scan(profile), false, `${profile} is not live while its only grant is revoked`);
    if (readable) refusal(box, profile, "cli-trust-revoked");
    const second = box.grant(profile);
    assert.equal(scan(profile), true, `${profile} is live again beside its own revoked history`);
    if (!readable) continue;
    const result = preflight(box, profile);
    assert.equal(result.grantId, second.grantId, `${profile} runs on its newest grant`);
    assert.equal(result.coverage, profile === "agy" ? "ledger-exact" : "grant");
  }
  if (!readable) return;

  // An elapsed lease leaves the same history: a fresh grant outranks it.
  const leased = makeBox(t);
  const leasedAt = leased.grant("codex");
  leased.patchLedger((records) => {
    for (const record of records) if (record.grantId === leasedAt.grantId) record.expiresAtMs = Date.now() - 1_000;
  });
  refusal(leased, "codex", "cli-trust-expired");
  const reletted = leased.grant("codex");
  assert.equal(preflight(leased, "codex").grantId, reletted.grantId, "a grant recorded after the lease elapsed is live");

  // A recreated directory reads `stale`, and a fresh grant over it is live again.
  const recreated = makeBox(t);
  const recreatedAt = realpathSync(recreated.repo);
  recreated.grant("claude");
  rmSync(recreatedAt, { recursive: true, force: true });
  initCommittedRepo(recreatedAt);
  refusal(recreated, "claude", "cli-trust-stale");
  const regranted = recreated.grant("claude");
  assert.equal(preflight(recreated, "claude").grantId, regranted.grantId, "a grant recorded after the recreation is live");

  // The other direction is unchanged: a revoke recorded AFTER a live grant still wins over it.
  const revokedLater = makeBox(t);
  const older = revokedLater.grant("vibe");
  const newer = revokedLater.grant("vibe");
  revokeTrustGrantsSync({ grantId: older.grantId }, "fixture-owner", { env: revokedLater.env });
  revokedLater.patchLedger((records) => {
    const record = records.find((entry) => entry.grantId === older.grantId);
    record.revokedAtMs = newer.createdAtMs + 1;
  });
  refusal(revokedLater, "vibe", "cli-trust-revoked");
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

test("a human launch from $HOME or / keeps the host consent flow instead of a disabled trust policy", { timeout: 60_000 }, (t) => {
  // The operator configuration really does live inside HOME here, which is what used to make the
  // policy path look lane-writable and fail closed before any profile was even looked at.
  const box = makeBox(t, { homeRooted: true });
  if (!policyReadable(t, box)) return;
  const home = realpathSync(box.home);

  for (const profile of PROFILES) {
    const human = checkProfileTrustPreflightSync({ profile, cwd: home, env: box.env, softNativeRefusals: true });
    assert.ok(human, `${profile} in $HOME is REPORTED, not refused`);
    assert.equal(human.coverage, "native");
    assert.equal(human.needsSettingsOverride, false, `${profile} gains no override in a protected root`);
    assert.equal(human.settingsOverrideJson, undefined);
    assert.deepEqual(trustPreflightArgs(human), []);
  }
  // An automated launch of a native profile has nothing to refuse either: only AGY owns this root code.
  for (const profile of NATIVE_PROFILES) {
    assert.equal(checkProfileTrustPreflightSync({ profile, cwd: home, env: box.env }).coverage, "native");
  }
  assert.throws(
    () => checkProfileTrustPreflightSync({ profile: "agy", cwd: home, env: box.env }),
    (error) => error?.code === "cli-trust-unsupported-cwd",
    "an automated AGY launch from $HOME still refuses with its own code",
  );
  assert.throws(
    () => checkProfileTrustPreflightSync({ profile: "agy", cwd: "/", env: box.env }),
    (error) => error?.code === "cli-trust-unsupported-cwd",
  );
  assert.equal(checkProfileTrustPreflightSync({ profile: "codex", cwd: "/", env: box.env, softNativeRefusals: true }).coverage, "native");
});

test("a folder that no longer resolves is passed through for a native profile, and AGY still refuses it", { timeout: 30_000 }, (t) => {
  // A registry row outlives the directory it names (`h2a resume <slug>` after a cleanup): the cwd
  // cannot be re-identified, so no grant can hold an identity there, and only AGY — whose precheck
  // refuses an absent workspace — holds closed. Refusing the four native profiles here turned every
  // ordinary resume of a dead folder into a trust refusal of a profile that has no native check.
  const box = makeBox(t);
  const gone = join(box.base, "gone");
  assert.equal(existsSync(gone), false);

  for (const profile of NATIVE_PROFILES) {
    const human = checkProfileTrustPreflightSync({ profile, cwd: gone, env: box.env, softNativeRefusals: true });
    assert.equal(human.realCwd, gone);
    assert.equal(human.coverage, "native");
    assert.deepEqual(trustPreflightArgs(human), [], `${profile} gains no override from an absent folder`);
    assert.equal(checkProfileTrustPreflightSync({ profile, cwd: gone, env: box.env }).coverage, "native");
  }
  assert.throws(
    () => checkProfileTrustPreflightSync({ profile: "agy", cwd: gone, env: box.env }),
    (error) => error?.code === "cli-workspace-not-trusted",
    "an automated AGY launch of an absent workspace still refuses",
  );
});

test("an unreadable policy is reported rather than refused, and a strict path still holds closed", { timeout: 60_000 }, (t) => {
  // An owner policy nobody can trust fails closed on every host: a corrupt file here, a foreign
  // ancestor elsewhere (this sandbox and the CI shard both present `/` as an unmapped uid). So
  // these assertions never depend on who owns `/`, unlike the policy cases above.
  const box = makeBox(t);
  mkdirSync(dirname(box.policyPath), { recursive: true, mode: 0o700 });
  writeFileSync(box.policyPath, "{");
  chmodSync(box.policyPath, 0o600);

  // The owner's own launch is REPORTED, with the reader's own alert, instead of refused.
  const human = preflight(box, "codex");
  assert.equal(human.coverage, "native");
  assert.deepEqual(human.alerts.map((alert) => alert.id), ["trust-policy-untrusted"]);
  assert.deepEqual(human.alerts.map((alert) => alert.kind), ["trust-config-unreadable"]);
  assert.equal(preflight(box, "agy", { softNativeRefusals: true }).coverage, "native");
  // A delegated launch reads the same host fault and keeps the same consent flow: an owner denial
  // only exists in a policy that could be read.
  assert.equal(preflight(box, "codex", { actor: { instance: "codex:conductor:0123456789ab" } }).coverage, "native");
  // A path that asked to hold closed still fails closed.
  refusal(box, "vibe", "trust-policy-disabled", { strictPolicy: true });
  // The ledger is never softened with the policy: a withdrawn grant still refuses the owner's launch.
  const grant = box.grant("claude");
  revokeTrustGrantsSync({ grantId: grant.grantId }, "fixture-owner", { env: box.env });
  refusal(box, "claude", "cli-trust-revoked");
});

test("a denied conductor authorizes nothing with the grant it issued, and its delegated launches refuse", { timeout: 60_000 }, (t) => {
  const box = makeBox(t);
  if (!policyReadable(t, box)) return;
  const real = realpathSync(box.repo);
  const conductor = { kind: "conductor", actor: "codex:conductor:0123456789ab", conductorName: "lane-eleven" };

  box.conductorGrant("agy", conductor);
  box.conductorGrant("codex", conductor);
  box.grant("vibe");
  assert.equal(preflight(box, "agy").coverage, "ledger-exact", "an allowed conductor grant authorizes the folder");

  // B3: the owner denies the conductor, and every grant that conductor wrote loses its authority.
  box.writePolicy({ enabled: true, denyConductors: { instances: [conductor.actor] } });
  refusal(box, "agy", "trust-conductor-denied");
  refusal(box, "codex", "trust-conductor-denied");
  assert.equal(preflight(box, "vibe").coverage, "grant", "an owner-tty grant is not a conductor grant");

  box.writePolicy({ enabled: true, denyConductors: { conductorNames: [conductor.conductorName] } });
  refusal(box, "agy", "trust-conductor-denied");

  // A delegated launch by that conductor refuses even where no grant names it.
  box.writePolicy({ enabled: true, denyConductors: { instances: [conductor.actor] } });
  assert.equal(preflight(box, "muse").coverage, "native");
  refusal(box, "muse", "trust-conductor-denied", { actor: { instance: conductor.actor } });

  // The legacy revocation log folds into the base policy and denies the same grant.
  rmSync(box.policyPath, { force: true });
  box.writeConductorRevocation({ instance: conductor.actor, conductorName: conductor.conductorName, workspaceReal: real, revoked: true });
  refusal(box, "agy", "trust-conductor-denied");
  refusal(box, "codex", "trust-conductor-denied");
  assert.equal(preflight(box, "vibe").coverage, "grant");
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

test("a CLI headless Vibe run is refused by the same preflight before it creates anything", { timeout: 60_000 }, async (t) => {
  const box = makeBox(t);
  const workspace = realpathSync(box.repo);
  // A kill switch is the sharpest probe: the refusal can only come from the preflight.
  box.writePolicy({ enabled: false });
  const stderr = [];
  const previousWrite = process.stderr.write;
  const previousExitCode = process.exitCode;
  let refused;
  try {
    process.stderr.write = (chunk) => { stderr.push(String(chunk)); return true; };
    await withEnv({ HOME: box.home, XDG_CONFIG_HOME: box.config, XDG_STATE_HOME: box.state }, () =>
      main(["node", "h2a", "run", "vibe", workspace, "--headless", "--prompt-stdin", "--no-h2a", "--name", "inc5-fixture"]),
    );
    refused = { exitCode: process.exitCode, stderr: stderr.join("") };
  } finally {
    process.stderr.write = previousWrite;
    process.exitCode = previousExitCode;
  }
  assert.equal(refused.exitCode, 1, `headless Vibe asks the preflight first, got exit ${refused.exitCode}: ${refused.stderr}`);
  assert.match(refused.stderr, /trust policy/i);
  assert.equal(existsSync(join(workspace, ".h2a")), false, "a refused launch creates no run tree");
  assert.equal(existsSync(join(workspace, ".tmp")), false, "a refused launch reserves no worktree");
});

test("wiring: the runtime preflights every profile and never gates the exact-folder override on headless", () => {
  const runtimeIndex = readFileSync(join(REPO_ROOT, "packages", "h2a-runtime", "src", "index.ts"), "utf8");
  const mcpServer = readMoved("runtime/mcp/server.ts");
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
  assert.ok(mcpServer.includes("h2a_run: runtime does not support the trust preflight"), "an old runtime fails closed instead of launching unvetted");
  assert.ok(mcpServer.includes("env: delegationEnv"), "the MCP executor hands the delegation env and caller to the preflight");
});
