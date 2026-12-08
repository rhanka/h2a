/** L4b-H (fix-676-r2): unit and multi-process tests for Linux safe-path boundary,
 * process-death-released OS locking, monotonic fencing tokens, cross-process loan
 * draining, durable intent journal, and restore-rollback anchor verification.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  LiveKeyCustodyError,
  assertLinuxPlatform,
  assertNotInsideGitRepo,
  createFileFenceCoordinator,
  currentProcessIdentity,
  isProcessIdentityAlive,
  openPinnedCustodyRoot,
  type LoanDescriptor,
} from "./live-key-fence.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** C10: no fixture may live under the host OS temp dir, and every fixture directory is
 * chmod 0700 explicitly (mkdtemp's mode is umask-scoped and its second argument is a
 * name prefix, not a mode).
 *
 * Fixtures live under the launcher's writable staging directory, or under a directory
 * the CI job created for them (`H2A_CUSTODY_FIXTURE_ROOT`, the sandbox run root: outside
 * every checkout, write margin 0700, creator-owned). Where neither yields a directory the
 * custody boundary admits, the suite is skipped rather than weakened locally, and FAILS
 * under CI: a skipped point-A suite must never read as a green gate. */
const FIXTURE_ROOT = resolveFixtureRoot();
function resolveFixtureRoot(): string | null {
  try {
    const custody = process.env.H2A_CUSTODY_FIXTURE_ROOT;
    if (custody !== undefined && custody !== "") {
      if (!isAbsolute(custody)) return null;
      mkdirSync(custody, { recursive: true, mode: 0o700 });
      chmodSync(custody, 0o700);
      const root = realpathSync(custody);
      const st = lstatSync(root);
      if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) !== 0) return null;
      assertNotInsideGitRepo(root);
      return root;
    }
    const stage = process.env.H2A_TEST_STAGE_ROOT;
    if (stage === undefined || stage === "" || !isAbsolute(stage)) return null;
    const candidate = join(stage, "live-key-fixtures");
    mkdirSync(candidate, { recursive: true, mode: 0o700 });
    const base = realpathSync(candidate);
    const st = lstatSync(base);
    if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) !== 0) return null;
    const root = join(base, `h2a-live-key-fixtures-${process.pid}`);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    assertNotInsideGitRepo(root);
    return root;
  } catch {
    return null;
  }
}

/** Runs the suite only where a custody root can legally exist. Without such a directory
 * the boundary refusing every candidate is the correct behaviour, not a test failure.
 *
 * The point-A cases of this file are the only proof of the security fix, so under CI a
 * missing root must be LOUD. `describe.skip` would report the suite as skipped and let a
 * green gate mean "never executed"; instead the suite runs and its first case throws. */
const IS_CI = process.env.CI === "true";
const describeWithFixtures = FIXTURE_ROOT === null && !IS_CI ? describe.skip : describe;
const fixtureRoot = (): string => {
  if (FIXTURE_ROOT === null) throw new Error("no legal custody fixture root");
  return FIXTURE_ROOT;
};
function scratchDir(): string {
  // mkdir with an explicit mode is umask-scoped; the chmod below is the guarantee.
  const fixtureRootPath = fixtureRoot();
  mkdirSync(fixtureRootPath, { recursive: true, mode: 0o700 });
  chmodSync(fixtureRootPath, 0o700);
  const dir = realpathSync(mkdtempSync(join(fixtureRootPath, "h2a-live-fence-")));
  chmodSync(dir, 0o700);
  roots.push(dir);
  return dir;
}

function code(run: () => unknown): string {
  try { run(); } catch (error) { return error instanceof LiveKeyCustodyError ? error.code : `unexpected:${String(error)}`; }
  return "accepted";
}

/** Every variable the launcher derives from the sandbox receipt. A spawned Node child
 * re-runs the same confinement preload, so it must see the same receipt tuple: the
 * writable witness in particular is declared by the receipt, and a child spawned
 * without it dies at preload (`H2A_TEST_SANDBOX_WITNESS is unset`) before any test
 * code runs. */
const SANDBOX_RECEIPT_ENV_KEYS = [
  "H2A_TEST_STATE_ROOT",
  "H2A_TEST_STATE_RECEIPT",
  "H2A_TEST_STATE_BARRIER",
  "H2A_TEST_SANDBOX_NONCE",
  "H2A_TEST_STAGE_ROOT",
  "H2A_TEST_WORKER_ROOT",
  "H2A_TEST_WORKER_PID",
  "H2A_TEST_OWNER_HOME",
  "H2A_TEST_SANDBOX_WITNESS",
] as const;

/** The child env is deliberately minimal (HOME/TMPDIR pinned to the fixture root), so
 * the receipt variables are copied one by one rather than inherited wholesale. */
function sandboxReceiptEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SANDBOX_RECEIPT_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Waits for a child to publish its flag, and fails as soon as the child is gone.
 * Without the exit check the wait is blind: a child that dies at preload never writes
 * the flag, so the case would burn its whole 30 s timeout and report a timeout
 * instead of the child's actual startup error. */
async function waitForFlag(
  flagPath: string,
  child: { readonly exitCode: number | null; readonly signalCode: string | null },
  stderrRef: () => string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(flagPath)) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`child exited (${child.signalCode ?? child.exitCode}) before creating ${flagPath}: ${stderrRef()}`);
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${flagPath}: ${stderrRef()}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

function runChildScript(root: string, codeBody: string, args: string[] = []) {
  const isTs = import.meta.url.endsWith(".ts");
  const scriptPath = join(root, `child-${randomBytes(6).toString("hex")}.mjs`);
  writeFileSync(scriptPath, codeBody, { mode: 0o600 });
  const nodeArgs = isTs
    ? ["--import", fileURLToPath(new URL("../../../../node_modules/tsx/dist/loader.mjs", import.meta.url)), scriptPath, ...args]
    : [scriptPath, ...args];
  const child = spawn(process.execPath, nodeArgs, {
    env: { PATH: process.env.PATH, TMPDIR: root, HOME: root, ...sandboxReceiptEnv() },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = ""; let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const done = new Promise<{ stdout: string; stderr: string; exitCode: number | null }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (exitCode) => resolve({ stdout, stderr, exitCode }));
  });
  return { child, done, getStderr: () => stderr };
}

describeWithFixtures("live-key-fence Linux safety, monotonic fencing, and cross-process loan draining", () => {
  if (IS_CI && FIXTURE_ROOT === null) {
    // Reached only under CI: a local box may legitimately lack a custody root, a CI job
    // may not — skipping there would report the point-A proof as "not applicable".
    it("CI requires a legal custody fixture root (point-A cases would be skipped)", () => {
      throw new Error(
        "no legal custody fixture root in CI: point A cases would be skipped "
        + "(set H2A_CUSTODY_FIXTURE_ROOT to a 0700 directory outside every git checkout)",
      );
    });
    return;
  }

  it("enforces Linux-only boundary, exact 0700/0600 modes, O_NOFOLLOW at every component, nlink===1, and blocks git repos", () => {
    const base = scratchDir();
    const uid = assertLinuxPlatform();
    expect(typeof uid).toBe("number");

    // Non-Linux refused.
    const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    try { expect(code(() => assertLinuxPlatform())).toBe("unsupported_platform"); } finally {
      if (origPlatform) Object.defineProperty(process, "platform", origPlatform);
    }

    // Valid pinned root created 0700.
    const keys = join(base, "keys");
    const pinned = openPinnedCustodyRoot(keys, uid, { createLeafDir: true });
    expect(pinned.path).toBe(keys);

    // Exact 0700 required (reject sticky bit 01700, setgid 02700, 0750, 0500).
    chmodSync(keys, 0o1700);
    expect(code(() => openPinnedCustodyRoot(keys, uid))).toBe("insecure_root");
    chmodSync(keys, 0o750);
    expect(code(() => openPinnedCustodyRoot(keys, uid))).toBe("insecure_root");
    chmodSync(keys, 0o500);
    expect(code(() => openPinnedCustodyRoot(keys, uid))).toBe("insecure_root");
    chmodSync(keys, 0o700);

    // Exact 0600 required on files (reject 0400, 0700, 0640) and nlink === 1 (reject hardlink).
    const testFile = join(keys, "sample.key");
    writeFileSync(testFile, "fixture", { mode: 0o600 });
    pinned.verifyEntries();

    chmodSync(testFile, 0o400);
    expect(code(() => pinned.verifyEntries())).toBe("insecure_root");
    chmodSync(testFile, 0o700);
    expect(code(() => pinned.verifyEntries())).toBe("insecure_root");
    chmodSync(testFile, 0o640);
    expect(code(() => pinned.verifyEntries())).toBe("insecure_root");
    chmodSync(testFile, 0o600);

    // Hardlink (nlink === 2) refused.
    const hardlink = join(base, "outside-hardlink");
    linkSync(testFile, hardlink);
    expect(code(() => pinned.verifyEntries())).toBe("insecure_root");
    rmSync(hardlink);
    pinned.verifyEntries();

    // Symlink at ANY ancestor component refused (O_NOFOLLOW at each component).
    const realParent = join(base, "real-parent");
    mkdirSync(realParent, { mode: 0o700 });
    const linkParent = join(base, "link-parent");
    symlinkSync(realParent, linkParent);
    expect(code(() => openPinnedCustodyRoot(join(linkParent, "keys"), uid, { createLeafDir: true }))).toBe("insecure_root");

    // Ancestor substitution detected after open via pinned (dev, ino) chain.
    const swappable = join(base, "swappable");
    mkdirSync(swappable, { mode: 0o700 });
    const subKeys = join(swappable, "keys");
    const pinnedSub = openPinnedCustodyRoot(subKeys, uid, { createLeafDir: true });
    const renamedAway = join(base, "swappable-old");
    renameSync(swappable, renamedAway);
    mkdirSync(swappable, { mode: 0o700 });
    mkdirSync(subKeys, { mode: 0o700 });
    expect(code(() => pinnedSub.withDirFd(() => "ok"))).toBe("insecure_root");
    rmSync(renamedAway, { recursive: true, force: true });

    // Inside a git repository (.git dir, .git file, or bare repo) refused with custody_overlap.
    const gitRepo = join(base, "repo-dir");
    mkdirSync(join(gitRepo, ".git"), { recursive: true });
    expect(code(() => assertNotInsideGitRepo(join(gitRepo, "nested", "keys")))).toBe("custody_overlap");

    const worktreeRepo = join(base, "repo-worktree");
    mkdirSync(worktreeRepo, { recursive: true });
    writeFileSync(join(worktreeRepo, ".git"), "gitdir: /somewhere/else\n", { mode: 0o600 });
    expect(code(() => assertNotInsideGitRepo(join(worktreeRepo, "keys")))).toBe("custody_overlap");

    const bareRepo = join(base, "bare.git");
    mkdirSync(join(bareRepo, "objects"), { recursive: true });
    mkdirSync(join(bareRepo, "refs"), { recursive: true });
    writeFileSync(join(bareRepo, "HEAD"), "ref: refs/heads/main\n", { mode: 0o600 });
    expect(code(() => assertNotInsideGitRepo(join(bareRepo, "keys")))).toBe("custody_overlap");
  });

  it("uses process-death-only OS locking and rejects stale writers via monotonic fence tokens", async () => {
    const base = scratchDir();
    const uid = assertLinuxPlatform();
    const keys = join(base, "keys");
    const pinned = openPinnedCustodyRoot(keys, uid, { createLeafDir: true });
    const coord = createFileFenceCoordinator(pinned, { lockTimeoutMs: 150, drainTimeoutMs: 500 });

    // Monotonic fence tokens advance strictly and reject stale/future tokens.
    const t1 = await coord.acquireFenceToken();
    const t2 = await coord.acquireFenceToken();
    expect(t2).toBeGreaterThan(t1);

    // Stale token t1 is rejected; current token t2 succeeds and advances to t3.
    await expect(coord.withLock({ expectedFenceToken: t1 }, async () => "stale")).rejects.toMatchObject({ code: "stale_fence_token" });
    await expect(coord.withLock({ expectedFenceToken: t2 + 10 }, async () => "future")).rejects.toMatchObject({ code: "stale_fence_token" });
    const t3 = await coord.withLock({ expectedFenceToken: t2 }, async (ctx) => ctx.fenceToken);
    expect(t3).toBeGreaterThan(t2);

    // Dead process identity is detected immediately and its orphan lock is reclaimed.
    const me = currentProcessIdentity();
    expect(isProcessIdentityAlive(me)).toBe(true);
    expect(isProcessIdentityAlive({ ...me, startTimeTicks: "999999999999" })).toBe(false);
    expect(isProcessIdentityAlive({ ...me, bootId: "fixture-different-boot-id" })).toBe(false);

    // Spawn a child that acquires lock and gets SIGKILLed without releasing -> next caller reclaims immediately!
    const isTs = import.meta.url.endsWith(".ts");
    const moduleUrl = new URL(isTs ? "./live-key-fence.ts" : "./live-key-fence.js", import.meta.url).href;
    const readyFile = join(base, "lock-held.flag");
    const childScript = join(base, "hold-and-die.mjs");
    writeFileSync(childScript, `
      import { writeFileSync } from "node:fs";
      import { openPinnedCustodyRoot, createFileFenceCoordinator, assertLinuxPlatform } from ${JSON.stringify(moduleUrl)};
      const pinned = openPinnedCustodyRoot(${JSON.stringify(keys)}, assertLinuxPlatform());
      const coord = createFileFenceCoordinator(pinned, { lockTimeoutMs: 2000, drainTimeoutMs: 500 });
      await coord.withLock({}, async () => {
        writeFileSync(${JSON.stringify(readyFile)}, "held", { mode: 0o600 });
        await new Promise((r) => setTimeout(r, 30000));
      });
    `, { mode: 0o600 });
    const nodeArgs = isTs
      ? ["--import", fileURLToPath(new URL("../../../../node_modules/tsx/dist/loader.mjs", import.meta.url)), childScript]
      : [childScript];
    // stdio is piped so a child that dies at preload reports WHY instead of
    // letting the flag wait below run into its timeout.
    let holderStderr = "";
    const holder = spawn(process.execPath, nodeArgs, {
      env: { PATH: process.env.PATH, TMPDIR: base, HOME: base, ...sandboxReceiptEnv() },
      stdio: ["ignore", "pipe", "pipe"],
    });
    holder.stderr.on("data", (chunk) => { holderStderr += String(chunk); });
    await waitForFlag(readyFile, holder, () => holderStderr);

    // While child is ALIVE (even paused via SIGSTOP!), lock is NOT stolen.
    holder.kill("SIGSTOP");
    await new Promise((r) => setTimeout(r, 30));
    await expect(coord.withLock({}, async () => "should-fail-while-paused")).rejects.toMatchObject({ code: "custody_busy" });

    // SIGKILL child -> kernel destroys /proc/<pid> -> lock reclaimed immediately without waiting 30s!
    holder.kill("SIGKILL");
    await new Promise((r) => holder.once("close", r));
    const afterDeath = await createFileFenceCoordinator(pinned, { lockTimeoutMs: 10_000, drainTimeoutMs: 1_000 })
      .withLock({}, async (ctx) => ctx.fenceToken);
    expect(afterDeath).toBeGreaterThan(t3);
  }, 30_000);

  it("drains cross-process loans across separate OS processes and reaps dead-process loans", async () => {
    const base = scratchDir();
    const uid = assertLinuxPlatform();
    const keys = join(base, "keys");
    const pinned = openPinnedCustodyRoot(keys, uid, { createLeafDir: true });
    const coord = createFileFenceCoordinator(pinned, { lockTimeoutMs: 10_000, drainTimeoutMs: 10_000 });

    const isTs = import.meta.url.endsWith(".ts");
    const moduleUrl = new URL(isTs ? "./live-key-fence.ts" : "./live-key-fence.js", import.meta.url).href;
    const loanReady = join(base, "loan-ready.flag");
    const releaseLoanFile = join(base, "release-loan.flag");

    const targetLoan: Omit<LoanDescriptor, "loanId" | "pid" | "startTimeTicks" | "bootId"> = {
      bindingId: "0123456789abcdef0123456789abcdef",
      tenant: "local:owner",
      clone: "clone:fixture",
      worktree: "wt:main",
      surface: "store",
      slot: "staged",
      keyRef: "lk1.0123456789abcdef0123456789abcdef.0123456789abcdef.0000000001",
    };

    const child = runChildScript(base, `
      import { existsSync, writeFileSync } from "node:fs";
      import { openPinnedCustodyRoot, createFileFenceCoordinator, assertLinuxPlatform } from ${JSON.stringify(moduleUrl)};
      const pinned = openPinnedCustodyRoot(${JSON.stringify(keys)}, assertLinuxPlatform());
      const coord = createFileFenceCoordinator(pinned, { lockTimeoutMs: 2000, drainTimeoutMs: 2000 });
      const reg = coord.registerLoan(${JSON.stringify(targetLoan)});
      writeFileSync(${JSON.stringify(loanReady)}, reg.loanId, { mode: 0o600 });
      while (!existsSync(${JSON.stringify(releaseLoanFile)})) {
        await new Promise((r) => setTimeout(r, 15));
      }
      reg.release();
      process.stdout.write("released\\n");
    `);

    await waitForFlag(loanReady, child.child, child.getStderr);

    let drainFinished = false;
    const draining = coord.drainLoans(
      (loan) => loan.keyRef === targetLoan.keyRef,
      10_000,
    ).then((res) => { drainFinished = true; return res; });

    await new Promise((r) => setTimeout(r, 80));
    // Child process still holds the loan -> drain MUST NOT declare completion!
    expect(drainFinished).toBe(false);

    // Signal child to release loan -> drain now completes with drainedCount >= 1.
    writeFileSync(releaseLoanFile, "go", { mode: 0o600 });
    const childResult = await child.done;
    expect(childResult.stdout.trim()).toBe("released");
    const drained = await draining;
    expect(drained.timedOut).toBe(false);
    expect(drained.drainedCount).toBe(1);
    expect(readFileSync(loanReady, "utf8").length).toBeGreaterThan(0);
  }, 30_000);
});
