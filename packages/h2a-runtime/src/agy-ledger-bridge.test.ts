/** #913 increment 8b (design r2 §3.4/§5.8): the #893 journal bridged to the #912 ledger —
 * per-run runId minted at admission and bound to the ledger grant id (never the same
 * string), policy and ledger re-checked in prepare/verifyGoFence, safe no-op revoke,
 * pre-GO ledger revoke fails the fence, post-GO revoke sets `stopping`.
 * Roots live under the attested sandbox root (worktree `tmp/`) or the worktree
 * `.tmp/` on an unconfined run; HOME/XDG are fixture-local; no real agy binary. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  bindAgyProvisionerGrantSync,
  consumeAndReserveAgyGrantSync,
  handoffAgyGoSync,
  readAgyGrantJournalSync,
  revokeAgyGrantSync,
  type AgyGrantJournalDeps,
} from "./agy-grant-journal.js";
import { recordTrustGrantSync, revokeTrustGrantsSync } from "./trust-ledger.js";
import { TRUST_POLICY_BASE, type TrustPolicyDocument } from "./trust-policy.js";
import { runTrustRevokeCommand } from "./trust-cli.js";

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

  it("revokeAgyGrantSync is a safe no-op when disabled, unknown, or settled", () => {
    const fx = makeFixture();
    expect(() => revokeAgyGrantSync("run-x", { journalPath: fx.journalPath, env: fx.env, now: fx.now })).not.toThrow();
    expect(() => revokeAgyGrantSync("unknown-run-id", fx.deps())).not.toThrow();
    const creation = fx.bind();
    revokeAgyGrantSync(creation.runId, fx.deps());
    expect(readAgyGrantJournalSync(fx.deps()).grants[creation.runId]?.state).toBe("revoked");
    expect(() => revokeAgyGrantSync(creation.runId, fx.deps())).not.toThrow();
    expect(() => consumeAndReserveAgyGrantSync(fx.reserveInput(creation.runId), fx.deps()))
      .toThrowError(expect.objectContaining({ code: "cli-workspace-not-trusted" }));
  });

  it("a ledger revoke via h2a trust revoke revokes the bound journal run best-effort", async () => {
    const fx = makeFixture();
    const creation = fx.bind();
    consumeAndReserveAgyGrantSync(fx.reserveInput(creation.runId), fx.deps());
    mkdirSync(join(fx.root, "run"), { recursive: true, mode: 0o700 });
    await runTrustRevokeCommand(fx.ledgerGrant.grantId, { reason: "bridge hook" }, {
      env: fx.env, stdinIsTTY: true, stdoutIsTTY: true, now: fx.now, startLockPath: join(fx.root, "run", "agy-start.lock"),
      stdout: () => undefined, auditSink: () => undefined, agyJournal: fx.deps(),
    });
    const journal = readAgyGrantJournalSync(fx.deps());
    expect(journal.slot?.state).toBe("stopping");
    expect(journal.grants[creation.runId]?.ledgerGrantId).toBe(fx.ledgerGrant.grantId);
  });

  it("revoke after GO sets stopping and never kills silently", () => {
    const fx = makeFixture();
    const creation = fx.bind();
    consumeAndReserveAgyGrantSync(fx.reserveInput(creation.runId), fx.deps());
    handoffAgyGoSync({ runId: creation.runId, incarnation: "inc-1" }, () => "ack", fx.deps());
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("go-accepted");
    revokeAgyGrantSync(creation.runId, fx.deps());
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("stopping");
  });
});
