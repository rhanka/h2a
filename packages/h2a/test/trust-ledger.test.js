/**
 * #912 grant ledger (design r2 §3) — RED first.
 *
 * Invariants pinned here, in the order the design states them:
 *   1. a `h2a.trust-grants.v1` document, 0600 inside a 0700 directory, whose
 *      `dirIdentity` carries FULL 64-bit dev/ino/dotGitIno/birthtimeNs as
 *      decimal strings (a Number would silently truncate above 2^53);
 *   2. `rm -rf && mkdir` at the same path therefore reads `stale`, never
 *      `active` — including inode reuse, which `birthtimeNs` still separates;
 *   3. `expiresAtMs` elapsing reads `expired`; an owner-tty grant is permanent
 *      while a conductor grant can never be;
 *   4. `lastUsedAtMs` is refreshed ONLY under `trust-grants.json.lock`, after a
 *      re-read, and a persisted `revoked` always wins over a concurrent touch;
 *      a contended lock makes the touch a silent skip but a revoke fail closed;
 *   5. two clones of one origin stay isolated: a grant bound to clone A never
 *      reads `active` for clone B;
 *   6. an unsafe document (symlink, loose mode, corrupt JSON, numeric inode)
 *      fails closed instead of reading as empty.
 *
 * Every root lives under the worktree's `tmp/` (never `/tmp`) so no test can
 * observe or mutate the real host trust state.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// RED: the module does not exist yet.
import {
  TRUST_LEDGER_SCHEMA,
  captureTrustGrantTarget,
  defaultTrustLedgerPath,
  markTrustGrantUsedSync,
  readTrustLedgerSync,
  recordTrustGrantSync,
  revokeTrustGrantsSync,
  sameTrustDirIdentity,
  trustGrantState,
} from "../../h2a-runtime/dist/trust-ledger.js";

const TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 10_000;
const STAGE_ROOT = process.env.H2A_TEST_STAGE_ROOT ?? join(process.cwd(), "tmp");
const MACHINE_ID = "fixture-machine-id";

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
  git(dir, [
    "-c",
    "user.name=Fixture Author",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "fixture init",
  ]);
}

/** One throwaway HOME/XDG root per case; the ledger path is the real default. */
function makeCase(t, name) {
  const parent = join(STAGE_ROOT, "trust-ledger");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(parent, `${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const xdgState = join(dir, "state");
  for (const d of [home, xdgState, join(dir, "config")]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: xdgState, XDG_CONFIG_HOME: join(dir, "config") };
  return { dir, env, xdgState, ledgerPath: defaultTrustLedgerPath(env) };
}

function record(box, repo, overrides = {}) {
  return recordTrustGrantSync(
    {
      profile: "muse",
      path: repo,
      grantor: { kind: "conductor", actor: "codex:c1", conductorName: "c1" },
      reason: "fixture grant",
      expiresAtMs: Date.now() + 3_600_000,
      machineId: MACHINE_ID,
      ...overrides,
    },
    { ledgerPath: box.ledgerPath },
  );
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function bigintIdentity(path) {
  const dir = lstatSync(path, { bigint: true });
  const dot = lstatSync(join(path, ".git"), { bigint: true });
  return { dev: dir.dev.toString(), ino: dir.ino.toString(), dotGitIno: dot.ino.toString(), birthtimeNs: dir.birthtimeNs };
}

test("ledger: v1 document is 0600 inside a 0700 dir and carries a bigint directory identity", { timeout: TIMEOUT_MS }, (t) => {
  const box = makeCase(t, "shape");
  const repo = join(box.dir, "repo");
  initCommittedRepo(repo);

  const stored = record(box, repo);

  assert.equal(stored.scope, "exact");
  assert.equal(stored.state, "active");
  assert.equal(stored.profile, "muse");
  assert.match(stored.grantId, /^tg:[0-9a-f-]{36}$/);
  assert.equal(stored.createdAtMs, stored.lastUsedAtMs);
  assert.equal(statSync(box.ledgerPath).mode & 0o777, 0o600, "ledger file is 0600");
  assert.equal(statSync(join(box.xdgState, "h2a")).mode & 0o777, 0o700, "ledger directory is 0700");

  const document = readJson(box.ledgerPath);
  assert.equal(document.schema, TRUST_LEDGER_SCHEMA);
  assert.equal(document.schema, "h2a.trust-grants.v1");
  assert.equal(document.grants.length, 1);

  const identity = document.grants[0].dirIdentity;
  const live = bigintIdentity(repo);
  assert.equal(typeof identity.dev, "string", "dev is a decimal string, never a Number");
  assert.equal(typeof identity.ino, "string", "ino is a decimal string, never a Number");
  assert.equal(identity.dev, live.dev);
  assert.equal(identity.ino, live.ino);
  assert.equal(identity.dotGitIno, live.dotGitIno);
  if (live.birthtimeNs > 0n) assert.equal(identity.birthtimeNs, live.birthtimeNs.toString());
  assert.match(identity.gitCommonDir, /\/repo\/\.git$/);
  assert.equal(identity.worktreeName, "");
  assert.match(stored.workspaceId, /^ws:[a-f0-9]{64}$/);
  assert.match(stored.localCloneKey, /^clone:[a-f0-9]{64}$/);

  const fresh = captureTrustGrantTarget(repo, { machineId: MACHINE_ID });
  assert.deepEqual(fresh.identity, identity, "re-capturing is byte-identical");
  assert.equal(trustGrantState(stored, fresh.identity, Date.now()), "active");
});

test("ledger: 64-bit identities survive the round trip; a float-truncating reader would collide", { timeout: TIMEOUT_MS }, (t) => {
  const box = makeCase(t, "bits");
  const repo = join(box.dir, "repo");
  initCommittedRepo(repo);
  record(box, repo);

  // Two inodes one apart, far above 2^53: both round to the SAME double.
  const aboveFloat = 9_223_372_036_854_775_000n;
  const twin = aboveFloat + 1n;
  assert.equal(Number(aboveFloat), Number(twin), "precondition: Number() collapses these");

  const document = readJson(box.ledgerPath);
  document.grants[0].dirIdentity = { ...document.grants[0].dirIdentity, ino: aboveFloat.toString() };
  writeFileSync(box.ledgerPath, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });

  const reloaded = readTrustLedgerSync({ ledgerPath: box.ledgerPath }).grants[0];
  assert.equal(reloaded.dirIdentity.ino, aboveFloat.toString(), "decimal string survives byte-exactly");
  assert.equal(typeof reloaded.dirIdentity.ino, "string");

  const same = { ...reloaded.dirIdentity };
  const sibling = { ...reloaded.dirIdentity, ino: twin.toString() };
  assert.equal(sameTrustDirIdentity(reloaded.dirIdentity, same), true);
  assert.equal(sameTrustDirIdentity(reloaded.dirIdentity, sibling), false, "one-ulp sibling is a different directory");
  const now = Date.now();
  assert.equal(trustGrantState(reloaded, same, now), "active");
  assert.equal(trustGrantState(reloaded, sibling, now), "stale");
  assert.equal(trustGrantState(reloaded, undefined, now), "stale", "no identity evidence is never active");
});

test("ledger: rm -rf then mkdir at the same path reads stale, never active", { timeout: TIMEOUT_MS }, (t) => {
  const box = makeCase(t, "reuse");
  const repo = join(box.dir, "repo");
  initCommittedRepo(repo);

  const stored = record(box, repo);
  const before = captureTrustGrantTarget(repo, { machineId: MACHINE_ID });
  assert.equal(trustGrantState(stored, before.identity, Date.now()), "active");

  rmSync(repo, { recursive: true, force: true });
  initCommittedRepo(repo);
  const after = captureTrustGrantTarget(repo, { machineId: MACHINE_ID });

  assert.notDeepEqual(after.identity, before.identity, "the recreated directory cannot present the same identity");
  assert.equal(trustGrantState(stored, after.identity, Date.now()), "stale");
  assert.equal(sameTrustDirIdentity(stored.dirIdentity, after.identity), false);
});

test("ledger: elapsed lease is expired, owner-tty never expires, conductor cannot be permanent", { timeout: TIMEOUT_MS }, (t) => {
  const box = makeCase(t, "expiry");
  const repo = join(box.dir, "repo");
  initCommittedRepo(repo);
  const identity = captureTrustGrantTarget(repo, { machineId: MACHINE_ID }).identity;
  const createdAtMs = Date.now();

  const leased = record(box, repo, { expiresAtMs: createdAtMs + 60_000 });
  assert.equal(trustGrantState(leased, identity, createdAtMs + 59_999), "active");
  assert.equal(trustGrantState(leased, identity, createdAtMs + 60_000), "expired");
  assert.equal(trustGrantState(leased, identity, createdAtMs + 3_600_000), "expired");

  const permanent = record(box, repo, {
    expiresAtMs: null,
    grantor: { kind: "owner-tty", actor: "owner" },
    reason: "owner approval",
  });
  assert.equal(permanent.expiresAtMs, null);
  assert.equal(trustGrantState(permanent, identity, createdAtMs + 3_600_000_000), "active");
  assert.equal(trustGrantState(permanent, undefined, createdAtMs + 3_600_000_000), "stale");

  const persisted = readJson(box.ledgerPath);
  assert.equal(persisted.grants.length, 2);
  assert.equal(
    persisted.grants.every((entry) => (entry.expiresAtMs === null ? entry.grantor.kind === "owner-tty" : Number.isSafeInteger(entry.expiresAtMs))),
    true,
  );

  assert.throws(() => record(box, repo, { expiresAtMs: null }), (error) => error.code === "cli-trust-refused");
  assert.throws(() => record(box, repo, { expiresAtMs: createdAtMs - 1_000 }), (error) => error.code === "cli-trust-refused");
});

test("ledger: locked lastUsedAtMs is throttled, re-read, and always loses to a persisted revoke", { timeout: TIMEOUT_MS }, (t) => {
  const box = makeCase(t, "touch");
  const repo = join(box.dir, "repo");
  initCommittedRepo(repo);
  const createdAtMs = Date.now();
  const stored = record(box, repo, { expiresAtMs: createdAtMs + 7_200_000 });
  const anchor = stored.lastUsedAtMs;

  assert.equal(markTrustGrantUsedSync(stored.grantId, { ledgerPath: box.ledgerPath, now: () => anchor + 59_999 }), false);
  assert.equal(markTrustGrantUsedSync(stored.grantId, { ledgerPath: box.ledgerPath, now: () => anchor + 60_000 }), true);
  assert.equal(readTrustLedgerSync({ ledgerPath: box.ledgerPath }).grants[0].lastUsedAtMs, anchor + 60_000);
  assert.equal(markTrustGrantUsedSync(stored.grantId, { ledgerPath: box.ledgerPath, now: () => anchor + 90_000 }), false);

  // Revoke persists first and is idempotent.
  const first = revokeTrustGrantsSync({ grantId: stored.grantId }, "owner", { ledgerPath: box.ledgerPath, now: () => createdAtMs + 120_000 });
  assert.deepEqual(first.grantIds, [stored.grantId]);
  assert.equal(first.alreadyInactive, false);
  const second = revokeTrustGrantsSync({ grantId: stored.grantId }, "owner", { ledgerPath: box.ledgerPath, now: () => createdAtMs + 130_000 });
  assert.deepEqual(second.grantIds, []);
  assert.equal(second.alreadyInactive, true);

  const revoked = readTrustLedgerSync({ ledgerPath: box.ledgerPath }).grants[0];
  assert.equal(revoked.state, "revoked");
  assert.equal(revoked.revokedAtMs, createdAtMs + 120_000);
  assert.equal(revoked.revokedBy, "owner");

  // A concurrent touch re-reads under the lock and must not resurrect usage.
  assert.equal(markTrustGrantUsedSync(stored.grantId, { ledgerPath: box.ledgerPath, now: () => createdAtMs + 600_000 }), false);
  assert.equal(readTrustLedgerSync({ ledgerPath: box.ledgerPath }).grants[0].lastUsedAtMs, anchor + 60_000);
  assert.equal(trustGrantState(revoked, captureTrustGrantTarget(repo, { machineId: MACHINE_ID }).identity, createdAtMs + 600_000), "revoked");
});

test("ledger: a contended lock skips a touch but fails a revoke closed", { timeout: TIMEOUT_MS }, async (t) => {
  const box = makeCase(t, "contend");
  const repo = join(box.dir, "repo");
  initCommittedRepo(repo);
  const createdAtMs = Date.now();
  const stored = record(box, repo, { expiresAtMs: createdAtMs + 7_200_000 });

  // Readiness handshake instead of a fixed sleep: a non-blocking probe stops
  // succeeding exactly when the holder owns the lock. The hold is short so a
  // SIGKILLed `flock` never leaves a `sleep` behind for long.
  const probe = () => spawnSync("flock", ["--exclusive", "--nonblock", `${box.ledgerPath}.lock`, "true"], { stdio: "ignore" }).status === 0;
  const holder = spawn("flock", ["--exclusive", `${box.ledgerPath}.lock`, "sleep", "2"], { stdio: "ignore" });
  t.after(() => holder.kill("SIGKILL"));
  const holdDeadline = Date.now() + 5_000;
  while (probe() && Date.now() < holdDeadline) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(probe(), false, "the fixture holder owns the lock before the contention assertions run");

  assert.equal(
    markTrustGrantUsedSync(stored.grantId, { ledgerPath: box.ledgerPath, now: () => createdAtMs + 600_000, lockTimeoutMs: 150 }),
    false,
    "a contended touch is a silent skip",
  );
  assert.throws(
    () => revokeTrustGrantsSync({ grantId: stored.grantId }, "owner", { ledgerPath: box.ledgerPath, lockTimeoutMs: 150 }),
    (error) => error.code === "cli-trust-config-unreadable",
    "a contended revoke fails closed instead of pretending to revoke",
  );
  const untouched = readTrustLedgerSync({ ledgerPath: box.ledgerPath }).grants[0];
  assert.equal(untouched.state, "active");
  assert.equal(untouched.lastUsedAtMs, stored.lastUsedAtMs);
});

test("ledger: two clones of one origin are isolated", { timeout: TIMEOUT_MS }, (t) => {
  const box = makeCase(t, "clones");
  const origin = join(box.dir, "origin");
  initCommittedRepo(origin);
  const cloneA = join(box.dir, "clone-a");
  const cloneB = join(box.dir, "clone-b");
  for (const clone of [cloneA, cloneB]) {
    const result = spawnSync("git", ["clone", "--quiet", origin, clone], { encoding: "utf8", env: scrubbedGitEnv(), timeout: GIT_TIMEOUT_MS });
    assert.equal(result.status, 0, `git clone failed: ${result.stderr}`);
  }

  const stored = record(box, cloneA);
  const identityA = captureTrustGrantTarget(cloneA, { machineId: MACHINE_ID });
  const identityB = captureTrustGrantTarget(cloneB, { machineId: MACHINE_ID });
  assert.notEqual(identityA.localCloneKey, identityB.localCloneKey, "clones have distinct clone keys");

  const now = Date.now();
  assert.equal(trustGrantState(stored, identityA.identity, now), "active");
  assert.equal(trustGrantState(stored, identityB.identity, now), "stale", "clone B never inherits clone A's grant");
  assert.equal(stored.localCloneKey, identityA.localCloneKey);
  // The durable repo id is deliberately SHARED by clones (#911); isolation is
  // carried by the clone key, the exact path and the directory identity.
  assert.equal(stored.workspaceId, identityB.workspaceId);
  assert.equal(stored.path, join(box.dir, "clone-a"));

  const crossClone = revokeTrustGrantsSync({ profile: "muse", path: cloneB }, "owner", { ledgerPath: box.ledgerPath });
  assert.equal(crossClone.alreadyInactive, true, "a clone B revoke selector never reaches clone A's grant");

  // Increment 6 will revoke by id; the clone key keeps that atomic and clone-scoped.
  const foreignKey = revokeTrustGrantsSync({ grantId: stored.grantId, localCloneKey: identityB.localCloneKey }, "owner", { ledgerPath: box.ledgerPath });
  assert.equal(foreignKey.alreadyInactive, true, "a foreign clone key never reaches this grant by id");
  assert.equal(readTrustLedgerSync({ ledgerPath: box.ledgerPath }).grants[0].state, "active");

  const ownKey = revokeTrustGrantsSync({ grantId: stored.grantId, localCloneKey: identityA.localCloneKey }, "owner", { ledgerPath: box.ledgerPath });
  assert.deepEqual(ownKey.grantIds, [stored.grantId], "the owning clone key revokes by id under the lock");
  assert.equal(readTrustLedgerSync({ ledgerPath: box.ledgerPath }).grants[0].state, "revoked");
});

test("ledger: an unsafe document (symlink, loose mode, corrupt JSON, numeric inode) fails closed", { timeout: TIMEOUT_MS }, (t) => {
  const box = makeCase(t, "unsafe");
  const repo = join(box.dir, "repo");
  initCommittedRepo(repo);
  record(box, repo);

  const symlinked = join(box.dir, "linked.json");
  symlinkSync(box.ledgerPath, symlinked);
  assert.throws(
    () => readTrustLedgerSync({ ledgerPath: symlinked }),
    (error) => error.code === "cli-trust-config-unreadable",
    "a symlinked ledger is never followed",
  );

  const loose = join(box.dir, "loose.json");
  writeFileSync(loose, readFileSync(box.ledgerPath), { mode: 0o600 });
  chmodSync(loose, 0o644);
  assert.throws(
    () => readTrustLedgerSync({ ledgerPath: loose }),
    (error) => error.code === "cli-trust-config-unreadable",
    "a group/world-readable ledger is refused",
  );

  const corrupt = join(box.dir, "corrupt.json");
  writeFileSync(corrupt, "{not json", { mode: 0o600 });
  assert.throws(
    () => readTrustLedgerSync({ ledgerPath: corrupt }),
    (error) => error.code === "cli-trust-config-unreadable",
    "corrupt JSON fails closed instead of reading as empty",
  );

  const foreign = join(box.dir, "foreign.json");
  const document = readJson(box.ledgerPath);
  document.grants[0].dirIdentity.ino = 42;
  writeFileSync(foreign, JSON.stringify(document), { mode: 0o600 });
  assert.throws(
    () => readTrustLedgerSync({ ledgerPath: foreign }),
    (error) => error.code === "cli-trust-config-unreadable",
    "a numeric inode is not a valid record",
  );
});

test("ledger: a read refuses a symlinked ancestor, a loose directory and a non-canonical path", { timeout: TIMEOUT_MS }, (t) => {
  const box = makeCase(t, "read-guard");
  const repo = join(box.dir, "repo");
  initCommittedRepo(repo);
  record(box, repo);

  // The document is a plain 0600 file in a 0700 directory, but the only way in
  // now traverses `state -> state-real`. POSIX O_NOFOLLOW stops at the last
  // component, so every ancestor has to be walked explicitly.
  const stateReal = join(box.dir, "state-real");
  renameSync(box.xdgState, stateReal);
  symlinkSync(stateReal, box.xdgState);
  assert.throws(
    () => readTrustLedgerSync({ ledgerPath: box.ledgerPath }),
    (error) => error.code === "cli-trust-config-unreadable",
    "a symlinked ancestor is never followed on read",
  );
  rmSync(box.xdgState);
  renameSync(stateReal, box.xdgState);

  // 0600 in a 0755 directory is still a disclosure: refused on read, tightened on write.
  const ledgerDir = join(box.xdgState, "h2a");
  chmodSync(ledgerDir, 0o755);
  assert.throws(
    () => readTrustLedgerSync({ ledgerPath: box.ledgerPath }),
    (error) => error.code === "cli-trust-config-unreadable",
    "a group/world-readable ledger directory is refused on read",
  );
  record(box, repo);
  assert.equal(statSync(ledgerDir).mode & 0o777, 0o700, "a write tightens the directory back to 0700");
  assert.equal(readTrustLedgerSync({ ledgerPath: box.ledgerPath }).grants.length, 2);

  // The write path has always refused these; the read path must agree.
  for (const bad of ["relative/trust-grants.json", `${box.xdgState}/h2a/../h2a/trust-grants.json`, `${box.dir}/belligerent\u0007.json`]) {
    assert.throws(
      () => readTrustLedgerSync({ ledgerPath: bad }),
      (error) => error.code === "cli-trust-config-unreadable",
      `read must refuse ${JSON.stringify(bad)} exactly as write does`,
    );
  }
});

test("ledger: a malformed grant is refused, so one bad record cannot brick the document", { timeout: TIMEOUT_MS }, (t) => {
  const box = makeCase(t, "malformed");
  const repo = join(box.dir, "repo");
  initCommittedRepo(repo);
  const good = record(box, repo);
  const expiresAtMs = Date.now() + 3_600_000;
  const refused = (error) => error.code === "cli-trust-refused";

  // `JSON.stringify(NaN)` and `JSON.stringify(Infinity)` are both `null`: for a
  // conductor grant that fails validRecord on EVERY later read, and for an
  // owner-tty grant it silently turns a lease into a permanent grant.
  for (const malformed of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, expiresAtMs + 0.5]) {
    assert.throws(() => record(box, repo, { expiresAtMs: malformed }), refused, `expiresAtMs ${String(malformed)} must be refused`);
  }
  assert.throws(
    () => record(box, repo, { expiresAtMs: Number.NaN, grantor: { kind: "owner-tty", actor: "owner" } }),
    refused,
    "a malformed lease is refused for owner-tty too",
  );
  assert.throws(() => record(box, repo, { reason: "" }), refused, "an empty reason must be refused");
  assert.throws(() => record(box, repo, { grantor: { kind: "conductor", actor: "" } }), refused, "an empty actor must be refused");
  assert.throws(() => record(box, repo, { profile: "not-a-profile" }), refused, "an unknown profile must be refused");

  const after = readTrustLedgerSync({ ledgerPath: box.ledgerPath });
  assert.equal(after.grants.length, 1, "no refused attempt reached the document");
  assert.equal(after.grants[0].grantId, good.grantId);

  // A broken injected clock would persist `null` milliseconds; refuse it first.
  assert.throws(
    () =>
      recordTrustGrantSync(
        {
          profile: "muse",
          path: repo,
          grantor: { kind: "conductor", actor: "codex:c1", conductorName: "c1" },
          reason: "fixture grant",
          expiresAtMs,
          machineId: MACHINE_ID,
        },
        { ledgerPath: box.ledgerPath, now: () => Number.NaN },
      ),
    (error) => error.code === "cli-trust-config-unreadable",
    "an invalid ledger clock fails closed",
  );
  assert.equal(readTrustLedgerSync({ ledgerPath: box.ledgerPath }).grants.length, 1);
});

test("ledger: a throttled touch or a no-op revoke leaves the document untouched", { timeout: TIMEOUT_MS }, (t) => {
  const box = makeCase(t, "no-write");
  assert.equal(markTrustGrantUsedSync("tg:missing", { ledgerPath: box.ledgerPath }), false, "an unknown grant is a skip");
  assert.equal(existsSync(box.ledgerPath), false, "a skip never materializes an empty ledger");

  const repo = join(box.dir, "repo");
  initCommittedRepo(repo);
  const createdAtMs = Date.now();
  const stored = record(box, repo, { expiresAtMs: createdAtMs + 7_200_000 });
  const before = statSync(box.ledgerPath);

  assert.equal(markTrustGrantUsedSync(stored.grantId, { ledgerPath: box.ledgerPath, now: () => stored.lastUsedAtMs + 1_000 }), false);
  assert.equal(revokeTrustGrantsSync({ grantId: "tg:unknown" }, "owner", { ledgerPath: box.ledgerPath }).alreadyInactive, true);

  const after = statSync(box.ledgerPath);
  assert.equal(after.ino, before.ino, "a no-op must not rewrite the ledger (an atomic rename would change the inode)");
  assert.equal(after.mtimeMs, before.mtimeMs, "a no-op must not touch the ledger");
});

test("ledger: a ledger inside the granted lane, its git dir or the main checkout is refused before anything is created", { timeout: TIMEOUT_MS }, (t) => {
  const box = makeCase(t, "mounts");
  const repo = join(box.dir, "repo");
  initCommittedRepo(repo);

  const insideRepo = join(repo, "state", "trust-grants.json");
  assert.throws(
    () => recordTrustGrantSync(
      { profile: "muse", path: repo, grantor: { kind: "conductor", actor: "codex:c1" }, reason: "fixture grant", expiresAtMs: Date.now() + 3_600_000, machineId: MACHINE_ID },
      { ledgerPath: insideRepo },
    ),
    (error) => error.code === "cli-trust-config-unreadable",
    "the ledger may not live inside the lane it grants",
  );
  assert.equal(existsSync(join(repo, "state")), false, "a refused ledger leaves no directory and no .lock inside the lane");

  // A linked worktree grant also spans the main checkout, which sits outside
  // the worktree directory: `repoMainRoot` is the root the guard was missing.
  const worktree = join(box.dir, "wt");
  const added = spawnSync("git", ["-C", repo, "worktree", "add", "--quiet", "-b", "wt-branch", worktree], { encoding: "utf8", env: scrubbedGitEnv(), timeout: GIT_TIMEOUT_MS });
  assert.equal(added.status, 0, `git worktree add failed: ${added.stderr}`);
  assert.equal(captureTrustGrantTarget(worktree, { machineId: MACHINE_ID }).identity.worktreeName, "wt", "precondition: a linked worktree target");

  const mainCheckoutLedger = join(repo, "ledger", "trust-grants.json");
  assert.throws(
    () => recordTrustGrantSync(
      { profile: "muse", path: worktree, grantor: { kind: "conductor", actor: "codex:c1" }, reason: "fixture grant", expiresAtMs: Date.now() + 3_600_000, machineId: MACHINE_ID },
      { ledgerPath: mainCheckoutLedger },
    ),
    (error) => error.code === "cli-trust-config-unreadable",
    "the main root of a linked worktree is a lane mount too",
  );
  assert.equal(existsSync(join(repo, "ledger")), false);
});
