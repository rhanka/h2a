/**
 * #913 increment 6 — a conductor's agy folder approval writes the trust ledger,
 * never `~/.gemini/antigravity-cli/settings.json` (design r2 §3, review #952 §3
 * step 5), RED first.
 *
 * Invariants pinned here:
 *   1. `approveConductorFolderTrustSync("agy", …)` records an ACTIVE grant in
 *      `trust-grants.json` (`h2a.trust-grants.v1`) bound to the target's
 *      `dirIdentity` and `localCloneKey`, writes `trust-approvals.json`
 *      `agy.exact`, and appends ONE audit event with `settingsWritten: false`
 *      carrying `grantId`, `localCloneKey`, `incarnation` and `expiresAt`;
 *   2. it never writes the told-apart agy `settings.json`: a pre-existing
 *      settings document keeps its exact bytes and never learns the folder;
 *   3. an approval failure (audit sink down) rolls back to no partial state: no
 *      approval entry, NO grant record at all (not even a `revoked` tombstone,
 *      which PR #952's preflight would read as a revocation) and no audit event,
 *      and an aborted re-approval leaves the earlier active grant untouched;
 *   4. an owner refusal wins over any conductor approval, and the owner policy
 *      kill switch refuses BEFORE the ledger write;
 *   5. the owner-TTY agy gesture keeps writing `settings.json`
 *      (`settingsWritten: true`, `actor: "owner-tty"`);
 *   6. audit integrity honours the new fields: an approve that wrote no settings
 *      never authorizes a `settings.json` entry, and a `revoke` withdraws the
 *      path from the approved sets, so later tampering still raises alerts.
 *
 * Every root lives under the worktree's `.tmp/` (never `/tmp`, never the real
 * host trust state) so no test can observe or mutate `~/.gemini`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { agySettingsPath, collectTrustAlertsReadOnly, deriveTrustWorkspaceId, h2aTrustApprovalsPath, h2aTrustAuditPath } from "../../h2a-runtime/dist/onboarding-core.js";
import { approveConductorFolderTrustSync, runTrustAgyCommand, runTrustListCommand, runTrustRevokeCommand } from "../../h2a-runtime/dist/trust-cli.js";
import { readTrustLedgerSync, recordTrustGrantSync } from "../../h2a-runtime/dist/trust-ledger.js";
import { TRUST_POLICY_BASE } from "../../h2a-runtime/dist/trust-policy.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const MACHINE_ID = "inc6fixturemachineid0123456789abcd";
const CONDUCTOR_INSTANCE = "h2a:conductor:ledgerdemo1";
const CONDUCTOR_SESSION = "sess-ledger-demo-1";
const REASON = "approved worktree for the ledger writer";
const GIT_TIMEOUT_MS = 10_000;
const TEST_TIMEOUT_MS = 60_000;

function scrubbedGitEnv(env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) if (!key.startsWith("GIT_")) out[key] = value;
  out.LC_ALL = "C";
  return out;
}

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: scrubbedGitEnv(), timeout: GIT_TIMEOUT_MS });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function scratchBase() {
  const fromBarrier = process.env.H2A_TEST_STATE_ROOT?.trim();
  const base = fromBarrier ? join(fromBarrier, "trust-ledger-writer") : join(REPO_ROOT, ".tmp", "trust-ledger-writer");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return base;
}

/** One throwaway HOME/XDG root per case, with a committed git workspace inside it. */
function makeBox(t) {
  const base = realpathSync(mkdtempSync(join(scratchBase(), "inc6-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home");
  const config = join(base, "config");
  const state = join(base, "state");
  const run = join(base, "run");
  const store = join(base, "store");
  for (const dir of [home, config, state, run, store]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const repo = join(home, "workspace");
  mkdirSync(repo, { recursive: true, mode: 0o700 });
  git(repo, ["init", "--quiet"]);
  git(repo, ["-c", "user.name=Fixture Author", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture init"]);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_STATE_HOME: state,
    H2A_ROOT: store,
    H2A_SESSION_CLASS: "human",
  };
  const repoReal = realpathSync(repo);
  const deps = (extra = {}) => ({
    env,
    stdinIsTTY: false,
    stdoutIsTTY: false,
    startLockPath: join(run, "agy-start.lock"),
    machineId: MACHINE_ID,
    trustPolicy: TRUST_POLICY_BASE,
    now: () => box.now,
    promptLine: async () => { throw new Error("the conductor flow must never prompt"); },
    stdout: () => {},
    stderr: () => {},
    ...extra,
  });
  const ownerDeps = (answers = []) => {
    const { H2A_SESSION_CLASS: _drop, ...ownerEnv } = env;
    let index = 0;
    return { ...deps(), env: ownerEnv, stdinIsTTY: true, stdoutIsTTY: true, promptLine: async () => answers[index++] ?? "" };
  };
  const ctx = (path = repoReal) => ({
    instance: CONDUCTOR_INSTANCE,
    sessionId: CONDUCTOR_SESSION,
    root: store,
    workspaceReal: path,
    workspaceId: deriveTrustWorkspaceId(MACHINE_ID, path),
  });
  const box = { base, home, config, state, store, repo, repoReal, env, deps, ownerDeps, ctx, now: Date.now() };
  return box;
}

const sha256File = (path) => (existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "ABSENT");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const auditEvents = (box) => {
  const file = h2aTrustAuditPath(box.env);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
};
const approvals = (box) => readJson(h2aTrustApprovalsPath(box.env));
const ledgerGrants = (box) => readTrustLedgerSync({ env: box.env }).grants;

function seedSettings(box, document) {
  const file = agySettingsPath(box.env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

function seedApprovals(box, agy) {
  const file = h2aTrustApprovalsPath(box.env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ version: 1, agy: { subtrees: [], exact: [], refused: [], ...agy } }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

test("a conductor agy approval records an active ledger grant and never touches settings.json", { timeout: TEST_TIMEOUT_MS }, (t) => {
  const box = makeBox(t);
  const settings = seedSettings(box, { trustedWorkspaces: ["/elsewhere"] });
  const settingsBefore = sha256File(settings);

  const result = approveConductorFolderTrustSync("agy", box.repoReal, box.ctx(), REASON, box.deps());

  assert.deepEqual(result, { before: false, after: "trusted" });
  assert.equal(sha256File(settings), settingsBefore, "settings.json must keep its exact bytes");
  assert.ok(!readFileSync(settings, "utf8").includes(box.repoReal), "settings.json must never learn the conductor folder");

  assert.ok(approvals(box).agy.exact.includes(box.repoReal), "agy.exact records the approval");

  const grants = ledgerGrants(box);
  assert.equal(grants.length, 1, "exactly one grant is recorded");
  const grant = grants[0];
  assert.equal(grant.profile, "agy");
  assert.equal(grant.path, box.repoReal);
  assert.equal(grant.scope, "exact");
  assert.equal(grant.state, "active");
  assert.equal(grant.reason, REASON);
  assert.equal(grant.grantor.kind, "conductor");
  assert.equal(grant.grantor.actor, CONDUCTOR_INSTANCE);
  assert.equal(grant.grantor.incarnation, CONDUCTOR_SESSION);
  assert.match(grant.localCloneKey, /^clone:[a-f0-9]{64}$/);
  assert.match(grant.dirIdentity.dev, /^\d+$/);
  assert.notEqual(grant.expiresAtMs, null, "conductor grants carry a finite expiry");
  assert.ok(grant.expiresAtMs > box.now, "the grant is in the future");

  const event = auditEvents(box).at(-1);
  assert.equal(event.cli, "agy");
  assert.equal(event.action, "approve");
  assert.equal(event.path, box.repoReal);
  assert.equal(event.actor, CONDUCTOR_INSTANCE);
  assert.equal(event.scope, "exact");
  assert.equal(event.settingsWritten, false);
  assert.equal(event.grantId, grant.grantId);
  assert.equal(event.localCloneKey, grant.localCloneKey);
  assert.equal(event.incarnation, CONDUCTOR_SESSION);
  assert.equal(event.expiresAt, new Date(grant.expiresAtMs).toISOString());
});

test("a failed approval rolls back to no partial state and no revoked tombstone", { timeout: TEST_TIMEOUT_MS }, (t) => {
  const box = makeBox(t);

  assert.throws(
    () => approveConductorFolderTrustSync("agy", box.repoReal, box.ctx(), REASON, box.deps({ auditSink: () => { throw new Error("audit sink down"); } })),
    /audit sink down/,
  );

  const approvalsFile = h2aTrustApprovalsPath(box.env);
  assert.deepEqual(existsSync(approvalsFile) ? approvals(box).agy.exact : [], [], "no approval survives the rollback");
  assert.deepEqual(ledgerGrants(box), [], "no grant record (active or revoked) survives the rollback");
  assert.deepEqual(auditEvents(box), [], "no audit event is recorded");
  assert.equal(sha256File(agySettingsPath(box.env)), "ABSENT", "settings.json is still absent");
});

test("a failed re-approval keeps the earlier active grant and appends no tombstone", { timeout: TEST_TIMEOUT_MS }, (t) => {
  const box = makeBox(t);
  seedSettings(box, { trustedWorkspaces: [] });

  approveConductorFolderTrustSync("agy", box.repoReal, box.ctx(), REASON, box.deps());
  const first = { ...ledgerGrants(box)[0] };
  assert.equal(first.state, "active");
  const eventsBefore = auditEvents(box).length;
  const approvalsBefore = sha256File(h2aTrustApprovalsPath(box.env));

  assert.throws(
    () => approveConductorFolderTrustSync("agy", box.repoReal, box.ctx(), REASON, box.deps({ auditSink: () => { throw new Error("audit sink down"); } })),
    /audit sink down/,
  );

  const grants = ledgerGrants(box);
  assert.deepEqual(grants.map((grant) => [grant.grantId, grant.state]), [[first.grantId, "active"]], "the earlier grant stays active and the aborted grant leaves no record");
  assert.equal(sha256File(h2aTrustApprovalsPath(box.env)), approvalsBefore, "trust-approvals.json keeps its exact bytes");
  assert.equal(auditEvents(box).length, eventsBefore, "no audit event for the aborted grant");
});

test("audit integrity counts neither a conductor settings-free approval nor a revoke as a settings write", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  const owner = { ...box.ownerDeps(), stdout: () => {} };
  seedSettings(box, { trustedWorkspaces: [] });

  approveConductorFolderTrustSync("agy", box.repoReal, box.ctx(), REASON, box.deps());
  seedSettings(box, { trustedWorkspaces: [box.repoReal] });
  const outOfBand = collectTrustAlertsReadOnly(box.env).alerts;
  assert.ok(
    outOfBand.some((alert) => alert.kind === "out-of-band-trust" && alert.path === box.repoReal),
    "a conductor approval never wrote settings.json, so the entry is out of band",
  );

  const [grant] = ledgerGrants(box);
  assert.equal(await runTrustRevokeCommand(grant.grantId, {}, owner), 0);
  assert.deepEqual(approvals(box).agy.exact, []);

  seedApprovals(box, { exact: [box.repoReal] });
  const relisted = collectTrustAlertsReadOnly(box.env).alerts;
  assert.ok(
    relisted.some((alert) => alert.kind === "trust-audit-mismatch" && alert.path === box.repoReal),
    "a revoked folder cannot be re-listed in trust-approvals.json without an approval audit entry",
  );
  seedSettings(box, { trustedWorkspaces: [box.repoReal] });
  const relistedSettings = collectTrustAlertsReadOnly(box.env).alerts;
  assert.ok(
    relistedSettings.some((alert) => alert.kind === "out-of-band-trust" && alert.path === box.repoReal),
    "a revoked folder cannot reappear in settings.json as an audited trust entry",
  );
});

test("the ledger grant is committed only after approvals and audit are durable", { timeout: TEST_TIMEOUT_MS }, (t) => {
  const box = makeBox(t);
  seedSettings(box, { trustedWorkspaces: [] });
  const seen = [];

  approveConductorFolderTrustSync("agy", box.repoReal, box.ctx(), REASON, box.deps({
    auditSink: (file, event) => {
      seen.push({ grants: ledgerGrants(box), approvals: approvals(box).agy.exact, action: event.action });
      appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    },
  }));

  assert.deepEqual(seen.map((snapshot) => [snapshot.action, snapshot.grants, snapshot.approvals]), [["approve", [], [box.repoReal]]], "no grant record is visible before the approvals and audit writes land");
  assert.deepEqual(ledgerGrants(box).map((grant) => grant.state), ["active"], "the committed grant is active once all three writes returned");
  assert.equal(auditEvents(box).length, 1);
});

test("an owner refusal wins and writes nothing", { timeout: TEST_TIMEOUT_MS }, (t) => {
  const box = makeBox(t);
  seedApprovals(box, { refused: [box.repoReal] });

  assert.throws(
    () => approveConductorFolderTrustSync("agy", box.repoReal, box.ctx(), REASON, box.deps()),
    (error) => {
      assert.equal(error?.code, "cli-trust-refused");
      assert.match(error.message, /refused this agy folder/);
      return true;
    },
  );
  assert.ok(!approvals(box).agy.exact.includes(box.repoReal));
  assert.deepEqual(ledgerGrants(box), []);
  assert.equal(sha256File(agySettingsPath(box.env)), "ABSENT");
});

test("a denied owner policy refuses before the ledger write", { timeout: TEST_TIMEOUT_MS }, (t) => {
  const box = makeBox(t);
  const denied = { ...TRUST_POLICY_BASE, enabled: false, allowedProfiles: [] };

  assert.throws(
    () => approveConductorFolderTrustSync("agy", box.repoReal, box.ctx(), REASON, box.deps({ trustPolicy: denied })),
    (error) => {
      assert.equal(error?.code, "cli-trust-refused");
      assert.match(error.message, /trust-policy-disabled/);
      return true;
    },
  );
  assert.deepEqual(ledgerGrants(box), []);
  assert.equal(existsSync(h2aTrustApprovalsPath(box.env)), false);
  assert.equal(sha256File(agySettingsPath(box.env)), "ABSENT");

  const deniedProfile = { ...TRUST_POLICY_BASE, allowedProfiles: ["codex"] };
  assert.throws(
    () => approveConductorFolderTrustSync("agy", box.repoReal, box.ctx(), REASON, box.deps({ trustPolicy: deniedProfile })),
    /trust-profile-denied/,
  );
  assert.deepEqual(ledgerGrants(box), []);
});

test("the owner TTY agy gesture keeps writing settings.json", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);

  assert.equal(await runTrustAgyCommand(box.repoReal, { exact: true }, box.ownerDeps([basename(box.repoReal)])), 0);

  assert.ok(readFileSync(agySettingsPath(box.env), "utf8").includes(box.repoReal), "the owner gesture still writes settings.json");
  assert.ok(approvals(box).agy.exact.includes(box.repoReal));
  const event = auditEvents(box).at(-1);
  assert.equal(event.cli, "agy");
  assert.equal(event.action, "approve");
  assert.equal(event.settingsWritten, true);
  assert.equal(event.actor, "owner-tty");
});

test("list shows the five-profile ledger and revoke withdraws the agy grant end to end", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  const other = "/elsewhere";
  seedSettings(box, { trustedWorkspaces: [other] });
  const grant = approveConductorFolderTrustSync("agy", box.repoReal, box.ctx(), REASON, box.deps());
  assert.equal(grant.after, "trusted");
  const listed = JSON.parse(readFileSync(h2aTrustApprovalsPath(box.env), "utf8")).agy.exact.includes(box.repoReal);
  assert.ok(listed);

  const output = [];
  const owner = { ...box.ownerDeps(), stdout: (chunk) => output.push(chunk) };
  assert.equal(await runTrustListCommand({ json: true }, owner), 0);
  const active = JSON.parse(output.join(""));
  assert.equal(active.grants.length, 1, "the conductor grant is listed");
  assert.equal(active.grants[0].profile, "agy");
  assert.equal(active.grants[0].state, "active");
  assert.equal(active.grants[0].path, box.repoReal);
  const grantId = active.grants[0].grantId;

  // The owner ALSO approved the folder natively: revoke must withdraw both sides.
  seedSettings(box, { trustedWorkspaces: [other, box.repoReal] });
  output.length = 0;
  assert.equal(await runTrustRevokeCommand(grantId, { reason: "no longer needed" }, owner), 0);
  assert.deepEqual(ledgerGrants(box).map((record) => record.state), ["revoked"]);
  assert.deepEqual(approvals(box).agy.exact, [], "the agy.exact entry is withdrawn");
  const settings = readJson(agySettingsPath(box.env));
  assert.deepEqual(settings.trustedWorkspaces, [other], "only the revoked folder leaves settings.json");
  const revokeEvent = auditEvents(box).at(-1);
  assert.equal(revokeEvent.action, "revoke");
  assert.equal(revokeEvent.grantId, grantId);
  assert.equal(revokeEvent.actor, "owner-tty");
  assert.equal(revokeEvent.channel, "owner-tty");
  assert.equal(revokeEvent.settingsWritten, true);
  assert.equal(revokeEvent.reason, "no longer needed");

  output.length = 0;
  assert.equal(await runTrustListCommand({ json: true }, owner), 0);
  assert.deepEqual(JSON.parse(output.join("")).grants, [], "a revoked grant is not active");
  output.length = 0;
  assert.equal(await runTrustListCommand({ json: true, all: true }, owner), 0);
  assert.equal(JSON.parse(output.join("")).grants[0].state, "revoked");
  assert.equal(await runTrustRevokeCommand(grantId, {}, owner), 0, "revoke is idempotent");
});

test("revoke refuses an unknown grant and a native-profile grant it cannot withdraw", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const box = makeBox(t);
  const owner = { ...box.ownerDeps(), stdout: () => {} };
  await assert.rejects(() => runTrustRevokeCommand("tg:missing", {}, owner), (error) => {
    assert.equal(error?.code, "cli-trust-refused");
    assert.match(error.message, /unknown trust grant/);
    return true;
  });

  const codexGrant = recordTrustGrantSync(
    { profile: "codex", path: box.repoReal, grantor: { kind: "owner-tty", actor: "fixture-owner" }, reason: "native profile", expiresAtMs: null, machineId: MACHINE_ID },
    { env: box.env },
  );
  await assert.rejects(() => runTrustRevokeCommand(codexGrant.grantId, {}, owner), /--refuse/);
  assert.deepEqual(ledgerGrants(box).map((record) => record.state), ["active"], "a refused revoke changes nothing");
});
