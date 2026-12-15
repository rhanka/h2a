/** #913 increment 8b (design r2 §3.4/§5.8): the #893 journal bridged to the #912 ledger —
 * per-run runId minted at admission and bound to the ledger grant id (never the same
 * string), policy and ledger re-checked in prepare/verifyGoFence, safe no-op revoke,
 * pre-GO ledger revoke fails the fence, post-GO revoke sets `stopping`.
 * Roots live under the attested sandbox root (worktree `tmp/`) or the worktree
 * `.tmp/` on an unconfined run; HOME/XDG are fixture-local; no real agy binary. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  advanceAgySlotSync,
  bindAgyProvisionerGrantSync,
  consumeAndReserveAgyGrantSync,
  handoffAgyGoSync,
  readAgyGrantJournalSync,
  revokeAgyGrantSync,
  type AgyGrantJournalDeps,
} from "./agy-grant-journal.js";
import { prepareAgyRunTrustSync } from "./agy-run-trust.js";
import { type TrustAuditEvent } from "./onboarding-core.js";
import { readTrustLedgerSync, recordTrustGrantSync, revokeTrustGrantsSync } from "./trust-ledger.js";
import { TRUST_POLICY_BASE, type TrustPolicyDocument } from "./trust-policy.js";
import { revokeConductorFolderTrustSync, runTrustRevokeCommand } from "./trust-cli.js";

// Confined runs write under the attested state root; unconfined local runs fall back
// to the worktree `.tmp/` — never the host temp dir. (`dirname` on a trailing-slash
// `.tmp/` URL silently dropped the `.tmp` segment and wrote at the repo root, which
// the sandbox does not bind: mkdir failed there before any test body ran.)
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SCRATCH = join(process.env.H2A_TEST_STATE_ROOT?.trim() || join(REPO_ROOT, ".tmp"), "agy-bridge");
const tempDirs: string[] = [];
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function makeFixture() {
  mkdirSync(SCRATCH, { recursive: true });
  const root = realpathSync(mkdtempSync(join(SCRATCH, "fx-")));
  tempDirs.push(root);
  const home = join(root, "home"), xdgConfig = join(root, "config"), xdgState = join(root, "state");
  const repoDir = join(home, "src", "repo");
  mkdirSync(repoDir, { recursive: true, mode: 0o755 });
  for (const dir of [xdgConfig, xdgState]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env: Record<string, string> = { HOME: home, XDG_CONFIG_HOME: xdgConfig, XDG_STATE_HOME: xdgState, PATH: process.env.PATH ?? "" };
  const repo = realpathSync(repoDir), scopeRoot = realpathSync(dirname(repo));
  const git = (args: string[], input?: string) => execFileSync("git", ["-C", repo, ...args], { env: { ...env, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8", input }).trim();
  git(["init", "--quiet"]);
  const tree = git(["mktree"], "");
  const identity = "Fixture <fixture@example.invalid> 1700000000 +0000";
  const commit = git(["hash-object", "-t", "commit", "-w", "--stdin"], `tree ${tree}\nauthor ${identity}\ncommitter ${identity}\n\nfixture\n`);
  const lane = join(scopeRoot, "lane-a");
  git(["worktree", "add", "--quiet", "--detach", lane, commit]);
  const laneReal = realpathSync(lane);
  let nowMs = 1_700_000_000_000;
  const ledgerPath = join(xdgState, "h2a", "trust-grants.json");
  const journalPath = join(root, "supervisor-state", "agy-grant-journal.json");
  const ledgerGrant = recordTrustGrantSync(
    { profile: "agy", path: laneReal, grantor: { kind: "conductor", actor: "fixture-conductor" }, reason: "bridge fixture", expiresAtMs: nowMs + 3_600_000, machineId: "fixture-machine" },
    { ledgerPath, env, now: () => nowMs },
  );
  let policy: TrustPolicyDocument = TRUST_POLICY_BASE;
  const deps = (overrides: Partial<AgyGrantJournalDeps> = {}): AgyGrantJournalDeps => ({
    enabled: true, journalPath, now: () => nowMs, env,
    ledger: { ledgerPath, env, now: () => nowMs }, policy, ...overrides,
  });
  const reserveInput = (runId: string, incarnation = "inc-1") => ({
    runId, actor: "fixture-conductor", scopeRoot, path: laneReal,
    requestFingerprint: `fp-${runId}`, policyBinding: "agy-fixture@1",
    bootId: "boot-fixture-0001", unitName: `h2a-agy-${runId}.scope`,
    incarnation, deadlineMs: nowMs + 1_800_000,
  });
  const bind = (runId?: string, d: Partial<AgyGrantJournalDeps> = {}) => bindAgyProvisionerGrantSync(
    { ...(runId === undefined ? {} : { runId }), actor: "fixture-conductor", scopeRoot, path: laneReal, expiresAtMs: nowMs + 3_600_000, ledgerGrantId: ledgerGrant.grantId },
    deps(d),
  );
  return {
    root, env, laneReal, scopeRoot, now: () => nowMs, ledgerPath, journalPath, ledgerGrant, deps, reserveInput, bind,
    setPolicy: (next: TrustPolicyDocument) => { policy = next; },
    revokeLedger: () => revokeTrustGrantsSync({ grantId: ledgerGrant.grantId }, "owner-tty", { ledgerPath, env, now: () => nowMs }),
  };
}

describe("AGY ledger bridge (#913 inc 8b)", () => {
  it("mints a per-run runId at admission bound to the ledger grant id, never reusing it", () => {
    const fx = makeFixture();
    const creation = fx.bind();
    expect(creation.runId).not.toBe(fx.ledgerGrant.grantId);
    expect(creation.runId.length).toBeGreaterThan(0);
    expect(readAgyGrantJournalSync(fx.deps()).grants[creation.runId]).toMatchObject({ ledgerGrantId: fx.ledgerGrant.grantId, state: "available" });
  });

  it("refuses a runId equal to the ledger grant id", () => {
    const fx = makeFixture();
    expect(() => fx.bind(fx.ledgerGrant.grantId)).toThrowError(expect.objectContaining({ code: "cli-workspace-not-trusted" }));
  });

  it("refuses admission when the ledger grant is revoked", () => {
    const fx = makeFixture();
    fx.revokeLedger();
    expect(() => fx.bind()).toThrowError(expect.objectContaining({ code: "cli-trust-revoked" }));
  });

  it("refuses admission when policy denies the agy profile", () => {
    const fx = makeFixture();
    fx.setPolicy({ ...TRUST_POLICY_BASE, denyProfiles: ["agy"] });
    expect(() => fx.bind()).toThrowError(expect.objectContaining({ code: "trust-profile-denied" }));
  });

  it("fails the next verifyGoFence when the ledger grant is revoked before GO", () => {
    const fx = makeFixture();
    const creation = fx.bind();
    consumeAndReserveAgyGrantSync(fx.reserveInput(creation.runId), fx.deps());
    fx.revokeLedger();
    let accepted = false;
    expect(() => handoffAgyGoSync({ runId: creation.runId, incarnation: "inc-1" }, () => { accepted = true; return "ack"; }, fx.deps()))
      .toThrowError(expect.objectContaining({ code: "cli-trust-revoked" }));
    expect(accepted).toBe(false);
  });

  it("fails the next verifyGoFence when policy denies agy before GO", () => {
    const fx = makeFixture();
    const creation = fx.bind();
    consumeAndReserveAgyGrantSync(fx.reserveInput(creation.runId), fx.deps());
    fx.setPolicy({ ...TRUST_POLICY_BASE, enabled: false });
    expect(() => handoffAgyGoSync({ runId: creation.runId, incarnation: "inc-1" }, () => "ack", fx.deps()))
      .toThrowError(expect.objectContaining({ code: "trust-policy-disabled" }));
  });

  it("revokeAgyGrantSync is a safe no-op with zero writes when disabled, unknown, already revoked, or settled", () => {
    const fx = makeFixture();
    let writes = 0;
    const noWritePersist = () => { writes += 1; throw new Error("unexpected journal write on no-op"); };
    expect(revokeAgyGrantSync("run-x", { journalPath: fx.journalPath, env: fx.env, now: fx.now, persist: noWritePersist })).toBe("refused-at-next-fence");
    expect(existsSync(fx.journalPath)).toBe(false);
    expect(revokeAgyGrantSync("unknown-run-id", fx.deps({ persist: noWritePersist }))).toBe("refused-at-next-fence");
    expect(existsSync(fx.journalPath)).toBe(false);
    expect(writes).toBe(0);

    const creation = fx.bind();
    expect(revokeAgyGrantSync(creation.runId, fx.deps())).toBe("refused-at-next-fence");
    expect(readAgyGrantJournalSync(fx.deps()).grants[creation.runId]?.state).toBe("revoked");
    // Repeating revocation of an already-revoked grant must not rewrite the journal.
    expect(revokeAgyGrantSync(creation.runId, fx.deps({ persist: noWritePersist }))).toBe("refused-at-next-fence");
    expect(writes).toBe(0);
    expect(() => consumeAndReserveAgyGrantSync(fx.reserveInput(creation.runId), fx.deps()))
      .toThrowError(expect.objectContaining({ code: "cli-workspace-not-trusted" }));

    // Really settled run: bound -> consumed -> go-accepted -> stopping -> settled; revoke is a zero-write no-op.
    const settled = fx.bind();
    consumeAndReserveAgyGrantSync(fx.reserveInput(settled.runId), fx.deps());
    handoffAgyGoSync({ runId: settled.runId, incarnation: "inc-1" }, () => "ack", fx.deps());
    advanceAgySlotSync({ runId: settled.runId, incarnation: "inc-1", target: "stopping" }, fx.deps());
    expect(advanceAgySlotSync({ runId: settled.runId, incarnation: "inc-1", target: "settled", emptyProven: true, endpointsClosed: true }, fx.deps())).toBeNull();
    const settledJournal = readAgyGrantJournalSync(fx.deps());
    expect(settledJournal.slot).toBeNull();
    expect(settledJournal.tombstones[settled.runId]?.settledAtMs).toBeTypeOf("number");
    expect(revokeAgyGrantSync(settled.runId, fx.deps({ persist: noWritePersist }))).toBe("refused-at-next-fence");
    expect(writes).toBe(0);
  });

  it("a ledger revoke via h2a trust revoke revokes the bound journal run best-effort", async () => {
    const fx = makeFixture();
    const creation = fx.bind();
    consumeAndReserveAgyGrantSync(fx.reserveInput(creation.runId), fx.deps());
    mkdirSync(join(fx.root, "run"), { recursive: true, mode: 0o700 });
    const out: string[] = [];
    const audited: TrustAuditEvent[] = [];
    await runTrustRevokeCommand(fx.ledgerGrant.grantId, { reason: "bridge hook" }, {
      env: fx.env, stdinIsTTY: true, stdoutIsTTY: true, now: fx.now, startLockPath: join(fx.root, "run", "agy-start.lock"),
      stdout: (line) => { out.push(line); }, auditSink: (_path, ev) => { audited.push(ev); }, agyJournal: fx.deps(),
    });
    const journal = readAgyGrantJournalSync(fx.deps());
    expect(journal.slot?.state).toBe("stopping");
    expect(journal.grants[creation.runId]?.ledgerGrantId).toBe(fx.ledgerGrant.grantId);
    expect(out.join("")).toContain(`inFlightEffect=refused-at-next-fence`);
    expect(out.join("")).toContain(`${creation.runId}:refused-at-next-fence`);
    expect(audited.at(-1)?.inFlightEffect).toBe("refused-at-next-fence");
    expect(audited.at(-1)?.journalSyncPending).toBeUndefined();
  });

  it("revoke after GO sets stopping and never kills silently", () => {
    const fx = makeFixture();
    const creation = fx.bind();
    consumeAndReserveAgyGrantSync(fx.reserveInput(creation.runId), fx.deps());
    handoffAgyGoSync({ runId: creation.runId, incarnation: "inc-1" }, () => "ack", fx.deps());
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("go-accepted");
    expect(revokeAgyGrantSync(creation.runId, fx.deps())).toBe("stopping-signaled");
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("stopping");
  });

  it("refuses fail-closed when ledger dependency is missing at admission, preparation, and GO for a bound record (B2)", () => {
    const fx = makeFixture();
    const noBridge: AgyGrantJournalDeps = { enabled: true, journalPath: fx.journalPath, now: fx.now, env: fx.env };
    const policyOnly: AgyGrantJournalDeps = { ...noBridge, policy: TRUST_POLICY_BASE };

    // Admission with ledgerGrantId refuses when ledger dep is missing (both bare and policy-only).
    for (const missing of [noBridge, policyOnly]) {
      expect(() => bindAgyProvisionerGrantSync(
        { actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.laneReal, expiresAtMs: fx.now() + 3_600_000, ledgerGrantId: fx.ledgerGrant.grantId },
        missing,
      )).toThrowError(expect.objectContaining({ code: "cli-trust-config-unreadable" }));
    }
    expect(existsSync(fx.journalPath)).toBe(false);

    // Valid admission, then preparation refuses without ledger dep (both via journal consume and direct prepare).
    const creation = fx.bind();
    for (const missing of [noBridge, policyOnly]) {
      expect(() => consumeAndReserveAgyGrantSync(fx.reserveInput(creation.runId), missing))
        .toThrowError(expect.objectContaining({ code: "cli-trust-config-unreadable" }));
      expect(() => prepareAgyRunTrustSync(
        { runId: creation.runId, actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.laneReal },
        { enabled: true, now: fx.now, env: fx.env, ...(missing.policy ? { policy: missing.policy } : {}), readCreation: () => creation },
      )).toThrowError(expect.objectContaining({ code: "cli-trust-config-unreadable" }));
    }
    const afterPrepRefusal = readAgyGrantJournalSync(fx.deps());
    expect(afterPrepRefusal.slot).toBeNull();
    expect(afterPrepRefusal.grants[creation.runId]?.state).toBe("available");
    expect(afterPrepRefusal.tombstones[creation.runId]).toBeUndefined();

    // Valid reservation, then GO fences (both reserved->go-intent and go-intent->go-accepted) refuse without ledger dep.
    consumeAndReserveAgyGrantSync(fx.reserveInput(creation.runId), fx.deps());
    for (const missing of [noBridge, policyOnly]) {
      let accepted = false;
      expect(() => handoffAgyGoSync({ runId: creation.runId, incarnation: "inc-1" }, () => { accepted = true; return "ack"; }, missing))
        .toThrowError(expect.objectContaining({ code: "cli-trust-config-unreadable" }));
      expect(accepted).toBe(false);
    }
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("reserved");

    advanceAgySlotSync({ runId: creation.runId, incarnation: "inc-1", target: "go-intent" }, fx.deps());
    for (const missing of [noBridge, policyOnly]) {
      expect(() => advanceAgySlotSync({ runId: creation.runId, incarnation: "inc-1", target: "go-accepted" }, missing))
        .toThrowError(expect.objectContaining({ code: "cli-trust-config-unreadable" }));
    }
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("go-intent");
  });

  it("refuses at preparation time when the ledger grant is revoked or policy denies after bind (M2)", () => {
    const fx = makeFixture();
    const runRevoked = fx.bind();
    fx.revokeLedger();
    expect(() => consumeAndReserveAgyGrantSync(fx.reserveInput(runRevoked.runId), fx.deps()))
      .toThrowError(expect.objectContaining({ code: "cli-trust-revoked" }));
    const afterRevoke = readAgyGrantJournalSync(fx.deps());
    expect(afterRevoke.slot).toBeNull();
    expect(afterRevoke.grants[runRevoked.runId]?.state).toBe("available");
    expect(afterRevoke.tombstones[runRevoked.runId]).toBeUndefined();

    const fx2 = makeFixture();
    const runDenied = fx2.bind();
    fx2.setPolicy({ ...TRUST_POLICY_BASE, enabled: false });
    expect(() => consumeAndReserveAgyGrantSync(fx2.reserveInput(runDenied.runId), fx2.deps()))
      .toThrowError(expect.objectContaining({ code: "trust-policy-disabled" }));
    fx2.setPolicy({ ...TRUST_POLICY_BASE, denyProfiles: ["agy"] });
    expect(() => consumeAndReserveAgyGrantSync(fx2.reserveInput(runDenied.runId), fx2.deps()))
      .toThrowError(expect.objectContaining({ code: "trust-profile-denied" }));
    const afterDeny = readAgyGrantJournalSync(fx2.deps());
    expect(afterDeny.slot).toBeNull();
    expect(afterDeny.grants[runDenied.runId]?.state).toBe("available");
  });

  it("ledger revoke after GO lands in stopping and surfaces stopping-signaled via CLI and conductor revoke (B3/M2)", async () => {
    const fx = makeFixture();
    const creation = fx.bind();
    consumeAndReserveAgyGrantSync(fx.reserveInput(creation.runId), fx.deps());
    handoffAgyGoSync({ runId: creation.runId, incarnation: "inc-1" }, () => "ack", fx.deps());
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("go-accepted");

    mkdirSync(join(fx.root, "run"), { recursive: true, mode: 0o700 });
    const out: string[] = [];
    const audited: TrustAuditEvent[] = [];
    const rc = await runTrustRevokeCommand(fx.ledgerGrant.grantId, { reason: "post-go revoke" }, {
      env: fx.env, stdinIsTTY: true, stdoutIsTTY: true, now: fx.now, startLockPath: join(fx.root, "run", "agy-start.lock"),
      stdout: (line) => { out.push(line); }, auditSink: (_path, ev) => { audited.push(ev); }, agyJournal: fx.deps(),
    });
    expect(rc).toBe(0);
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("stopping");
    expect(readTrustLedgerSync({ ledgerPath: fx.ledgerPath, env: fx.env }).grants[0]?.state).toBe("revoked");
    expect(out.join("")).toContain(`inFlightEffect=stopping-signaled`);
    expect(out.join("")).toContain(`${creation.runId}:stopping-signaled`);
    expect(audited.at(-1)?.inFlightEffect).toBe("stopping-signaled");
    expect(audited.at(-1)?.journalSyncPending).toBeUndefined();

    // Same post-GO path via conductor revoke returns structured per-run inFlightEffect directly.
    const fx2 = makeFixture();
    const creation2 = fx2.bind();
    consumeAndReserveAgyGrantSync(fx2.reserveInput(creation2.runId), fx2.deps());
    handoffAgyGoSync({ runId: creation2.runId, incarnation: "inc-1" }, () => "ack", fx2.deps());
    mkdirSync(join(fx2.root, "run"), { recursive: true, mode: 0o700 });
    const audited2: TrustAuditEvent[] = [];
    const res = revokeConductorFolderTrustSync(
      { grantId: fx2.ledgerGrant.grantId, localCloneKey: fx2.ledgerGrant.localCloneKey },
      { instance: "fixture-conductor", workspaceId: fx2.ledgerGrant.workspaceId, sessionId: "sess-1" },
      "conductor post-go revoke",
      { env: fx2.env, now: fx2.now, startLockPath: join(fx2.root, "run", "agy-start.lock"), auditSink: (_p, ev) => { audited2.push(ev); }, agyJournal: fx2.deps() },
    );
    expect(res.inFlightEffect).toBe("stopping-signaled");
    expect(res.journalSyncPending).toBe(false);
    expect(res.inFlightEffects).toEqual([{ runId: creation2.runId, ledgerGrantId: fx2.ledgerGrant.grantId, inFlightEffect: "stopping-signaled" }]);
    expect(readAgyGrantJournalSync(fx2.deps()).slot?.state).toBe("stopping");
    expect(audited2.at(-1)?.inFlightEffect).toBe("stopping-signaled");
    expect(audited2.at(-1)?.journalSyncPending).toBeUndefined();
  });

  it("records journalSyncPending:true and surfaces sync-pending without rolling back ledger revoke on journal failure (B3)", async () => {
    // 1. Per-run persist failure during runTrustRevokeCommand: ledger stays revoked, audit + stdout/stderr report sync-pending.
    const fx = makeFixture();
    const creation = fx.bind();
    consumeAndReserveAgyGrantSync(fx.reserveInput(creation.runId), fx.deps());
    handoffAgyGoSync({ runId: creation.runId, incarnation: "inc-1" }, () => "ack", fx.deps());
    mkdirSync(join(fx.root, "run"), { recursive: true, mode: 0o700 });
    const out: string[] = [], errOut: string[] = [], audited: TrustAuditEvent[] = [];
    const rc = await runTrustRevokeCommand(fx.ledgerGrant.grantId, { reason: "journal write fail" }, {
      env: fx.env, stdinIsTTY: true, stdoutIsTTY: true, now: fx.now, startLockPath: join(fx.root, "run", "agy-start.lock"),
      stdout: (line) => { out.push(line); }, stderr: (line) => { errOut.push(line); },
      auditSink: (_p, ev) => { audited.push(ev); },
      agyJournal: fx.deps({ persist: () => { throw new Error("simulated journal EIO"); } }),
    });
    expect(rc).toBe(0);
    expect(readTrustLedgerSync({ ledgerPath: fx.ledgerPath, env: fx.env }).grants[0]?.state).toBe("revoked");
    expect(audited.at(-1)).toMatchObject({ action: "revoke", grantId: fx.ledgerGrant.grantId, journalSyncPending: true, inFlightEffect: "sync-pending" });
    expect(out.join("")).toContain(`inFlightEffect=sync-pending`);
    expect(out.join("")).toContain(`${creation.runId}:sync-pending`);
    expect(errOut.join("")).toContain("journalSyncPending=true");
    expect(errOut.join("")).toContain("simulated journal EIO");

    // 2. Journal read failure (corrupt journal) during revokeConductorFolderTrustSync: ledger stays revoked, caller + audit get sync-pending.
    const fx2 = makeFixture();
    const creation2 = fx2.bind();
    consumeAndReserveAgyGrantSync(fx2.reserveInput(creation2.runId), fx2.deps());
    writeFileSync(fx2.journalPath, "{corrupt", { mode: 0o600 });
    mkdirSync(join(fx2.root, "run"), { recursive: true, mode: 0o700 });
    const audited2: TrustAuditEvent[] = [];
    const res = revokeConductorFolderTrustSync(
      { grantId: fx2.ledgerGrant.grantId, localCloneKey: fx2.ledgerGrant.localCloneKey },
      { instance: "fixture-conductor", workspaceId: fx2.ledgerGrant.workspaceId, sessionId: "sess-2" },
      "journal read fail",
      { env: fx2.env, now: fx2.now, startLockPath: join(fx2.root, "run", "agy-start.lock"), auditSink: (_p, ev) => { audited2.push(ev); }, agyJournal: fx2.deps() },
    );
    expect(readTrustLedgerSync({ ledgerPath: fx2.ledgerPath, env: fx2.env }).grants[0]?.state).toBe("revoked");
    expect(res.journalSyncPending).toBe(true);
    expect(res.inFlightEffect).toBe("sync-pending");
    expect(res.inFlightEffects).toEqual([expect.objectContaining({ ledgerGrantId: fx2.ledgerGrant.grantId, inFlightEffect: "sync-pending", error: expect.any(String) })]);
    expect(audited2.at(-1)).toMatchObject({ action: "revoke", grantId: fx2.ledgerGrant.grantId, journalSyncPending: true, inFlightEffect: "sync-pending" });
  });
});
