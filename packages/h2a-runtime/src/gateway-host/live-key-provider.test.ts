/** L4b-H (fix-676-r2, plan/09 row 22, LIVE §10): host key custody for the latest
 * local content. Every key, plaintext and identifier below is a synthetic fixture.
 * Sealing helpers stand in for downstream AEAD; SQLite orchestration stays downstream.
 */
import { spawn, spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { assertNotInsideGitRepo } from "./live-key-fence.js";
import {
  LiveKeyCustodyError, createLiveKeyCustody,
  type LiveDatabaseContinuityWitness, type LiveKeyBinding, type LiveKeyCustody,
  type LiveKeyCustodyOptions,
} from "./live-key-provider.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  // A killed holder leaves its record behind: never let a previous case poison the
  // host-wide lock a fixture that did not set `rootLockPath` would take.
  rmSync("/run/h2a/custody-root.lock", { force: true });
});

/** C10: no fixture may live under the host OS temp dir, and every fixture directory is
 * chmod 0700 explicitly (mkdtemp's mode is umask-scoped and its second argument is a
 * name prefix, not a mode).
 *
 * Fixtures live under the sandbox's attested root (`H2A_TEST_STATE_ROOT/custody-fixtures`,
 * created at run time with mode 0700: outside every checkout, creator-owned), or under an
 * explicit `H2A_CUSTODY_FIXTURE_ROOT`, or under the launcher's writable staging directory.
 * Where none yields a directory the custody boundary admits, the suite is skipped rather
 * than weakened locally, and FAILS under CI: a skipped point-A suite must never read as a
 * green gate. */
const FIXTURE_ROOT = resolveFixtureRoot();
function resolveFixtureRoot(): string | null {
  try {
    // Inside the D16 sandbox the launcher rewrites HOME/TMPDIR/H2A_TEST_STAGE_ROOT
    // to the attested run root, so with no explicit custody root the fixture root is
    // created HERE, under the run root: the one directory the guest may write and
    // that lives outside every checkout. The CI job supplies no root of its own.
    const stateRoot = process.env.H2A_TEST_STATE_ROOT;
    const candidates = [
      process.env.H2A_CUSTODY_FIXTURE_ROOT,
      stateRoot === undefined || stateRoot === "" ? undefined : join(stateRoot, "custody-fixtures"),
      process.env.H2A_TEST_STAGE_ROOT === undefined || process.env.H2A_TEST_STAGE_ROOT === ""
        ? undefined
        : join(process.env.H2A_TEST_STAGE_ROOT, "live-key-fixtures"),
    ];
    for (const candidate of candidates) {
      if (candidate === undefined || !isAbsolute(candidate)) continue;
      mkdirSync(candidate, { recursive: true, mode: 0o700 });
      chmodSync(candidate, 0o700);
      const base = realpathSync(candidate);
      const st = lstatSync(base);
      if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) !== 0) continue;
      const root = join(base, `h2a-live-key-fixtures-${process.pid}`);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      chmodSync(root, 0o700);
      assertNotInsideGitRepo(root);
      return root;
    }
    return null;
  } catch {
    return null;
  }
}

/** Runs the suite only where a custody root can legally exist. Without such a directory
 * the boundary refusing every candidate is the correct behaviour, not a test failure.
 *
 * The point-A cases of this file are the only proof of the security fix, so the suite
 * never disappears from the report: where it runs, its first case states whether a root
 * was resolved, and the gate's execution proof only tolerates a skip it explicitly
 * records. `CI` is still read so a CI box that somehow loses the attested root reports
 * the failure as a red case instead of as a green one. */
const IS_CI = process.env.CI === "true";
const describeWithFixtures = FIXTURE_ROOT === null && !IS_CI ? describe.skip : describe;
const fixtureRoot = (): string => {
  if (FIXTURE_ROOT === null) throw new Error("no legal custody fixture root");
  return FIXTURE_ROOT;
};
function fixtureDir(prefix: string): string {
  // mkdir with an explicit mode is umask-scoped; the chmod below is the guarantee.
  const fixtureRootPath = fixtureRoot();
  mkdirSync(fixtureRootPath, { recursive: true, mode: 0o700 });
  chmodSync(fixtureRootPath, 0o700);
  const dir = realpathSync(mkdtempSync(join(fixtureRootPath, prefix)));
  chmodSync(dir, 0o700);
  return dir;
}

const STRICT_KEY_REF = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const PLAINTEXT = "FIXTURE-UNCOMMITTED-LINE synthetic local content, not a secret";

const stagedStore: LiveKeyBinding = { tenant: "local:owner", clone: "clone:fixture", worktree: "wt:main", slot: "index.staged", surface: "store" };
const stagedSend: LiveKeyBinding = { tenant: "local:owner", clone: "clone:fixture", worktree: "wt:main", slot: "index.staged", surface: "send" };
const unstagedStore: LiveKeyBinding = { ...stagedStore, slot: "working-tree.unstaged" };
const otherWorktree: LiveKeyBinding = { ...stagedStore, worktree: "wt:job-1" };
const otherClone: LiveKeyBinding = { ...stagedStore, clone: "clone:other" };

function fixture(overrides: Partial<LiveKeyCustodyOptions> = {}) {
  const root = fixtureDir("h2a-live-keys-"); roots.push(root);
  const database = join(root, "db"); const worktree = join(root, "worktree"); const keys = join(root, "keys");
  mkdirSync(join(database, "backup"), { recursive: true }); mkdirSync(worktree);
  const options: LiveKeyCustodyOptions = {
    custodyMode: "filesystem",
    root: keys, databaseRoots: [database], observedRoots: [worktree],
    lockTimeoutMs: 10_000, drainTimeoutMs: 10_000, ...overrides,
  };
  return { root, database, worktree, keys, options, custody: createLiveKeyCustody(options) };
}

/** RAM custody fixture. A.2 gives one custody root ONE open holder host-wide, so every
 * concurrent or sequential instance here needs its own exclusion lock: `lockPath`. */
function ramFixture(overrides: Partial<LiveKeyCustodyOptions> = {}) {
  const root = fixtureDir("h2a-live-ram-"); roots.push(root);
  const database = join(root, "db"); const worktree = join(root, "worktree");
  mkdirSync(join(database, "backup"), { recursive: true }); mkdirSync(worktree);
  const lockPath = join(root, "custody-root.lock");
  const options: LiveKeyCustodyOptions = { databaseRoots: [database], observedRoots: [worktree], rootLockPath: lockPath, ...overrides };
  return { root, database, worktree, lockPath, options, custody: createLiveKeyCustody(options) };
}

interface Envelope { readonly keyRef: string; readonly nonce: string; readonly ciphertext: string; readonly tag: string }

/** Claims a single exclusive encryption session, seals under that session, and returns envelope + key copy. */
async function seal(custody: LiveKeyCustody, binding: LiveKeyBinding, text: string): Promise<{ envelope: Envelope; key: Buffer; sessionId: string }> {
  const status = await custody.provider(binding).currentKeyRef();
  if (status.state !== "available") throw new Error(`fixture key unavailable: ${status.reason}`);
  const claim = await custody.claimEncryptionSession(binding, status.keyRef);
  let captured = Buffer.alloc(0);
  const used = await custody.withKey(binding, status.keyRef, (key) => {
    captured = Buffer.from(key);
    const nonce = randomBytes(12); const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(status.keyRef));
    const ciphertext = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return { keyRef: status.keyRef, nonce: nonce.toString("hex"), ciphertext: ciphertext.toString("hex"), tag: cipher.getAuthTag().toString("hex") };
  }, { purpose: "encrypt", sessionId: claim.sessionId });
  if (used.state !== "used") throw new Error(`fixture seal denied: ${used.reason}`);
  return { envelope: used.value, key: captured, sessionId: claim.sessionId };
}

/** Opens a stored row for decryption: custody decides, denial runs no decryption. */
async function open(custody: LiveKeyCustody, binding: LiveKeyBinding, envelope: Envelope) {
  let calls = 0;
  const result = await custody.withKey(binding, envelope.keyRef, (key) => {
    calls += 1;
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.nonce, "hex"));
    decipher.setAAD(Buffer.from(envelope.keyRef)); decipher.setAuthTag(Buffer.from(envelope.tag, "hex"));
    return Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "hex")), decipher.final()]).toString("utf8");
  });
  return { result, calls };
}

function files(path: string): string[] {
  if (!existsSync(path)) return [];
  return readdirSync(path).flatMap((name) => {
    const file = join(path, name);
    return lstatSync(file).isDirectory() ? files(file) : [file];
  });
}

function holds(path: string, secret: Buffer): boolean {
  const needles = [secret, Buffer.from(secret.toString("hex")), Buffer.from(secret.toString("base64"))];
  return files(path).some((file) => { const bytes = readFileSync(file); return needles.some((needle) => bytes.includes(needle)); });
}

function persist(database: string, envelope: Envelope): void {
  const row = JSON.stringify({ kind: "local-snapshot", sealed: envelope }) + "\n";
  for (const name of ["live.sqlite", "live.sqlite-wal", join("backup", "live.sqlite")]) writeFileSync(join(database, name), row, { flag: "a" });
}

const code = (run: () => unknown): string => {
  try { run(); } catch (error) { return error instanceof LiveKeyCustodyError ? error.code : `unexpected:${String(error)}`; }
  return "accepted";
};

const delay = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function waitForFlag(flagPath: string, child: { readonly exitCode: number | null }, stderrRef: () => string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(flagPath)) {
    if (child.exitCode !== null) {
      throw new Error(`child exited (${child.exitCode}) before creating ${flagPath}: ${stderrRef()}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${flagPath}: ${stderrRef()}`);
    }
    await delay(15);
  }
}

function withProperty<T extends object, K extends keyof T>(target: T, key: K, value: T[K], run: () => void): void {
  const original = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true });
  try { run(); } finally {
    if (original) Object.defineProperty(target, key, original);
    else delete (target as Record<PropertyKey, unknown>)[key];
  }
}

function providerModuleUrl(): string {
  const isTs = import.meta.url.endsWith(".ts");
  return new URL(isTs ? "./live-key-provider.ts" : "./live-key-provider.js", import.meta.url).href;
}

/** Every variable the launcher derives from the sandbox receipt. A spawned Node child
 * re-runs the same confinement preload, so it must see the same receipt tuple: the
 * fixture root is derived from `H2A_TEST_STATE_ROOT`, and a child spawned without the
 * tuple dies at preload before any test code runs. */
const SANDBOX_RECEIPT_ENV_KEYS = [
  "H2A_TEST_STATE_ROOT",
  "H2A_TEST_STATE_RECEIPT",
  "H2A_TEST_STATE_BARRIER",
  "H2A_TEST_SANDBOX_NONCE",
  "H2A_TEST_STAGE_ROOT",
  "H2A_TEST_WORKER_ROOT",
  "H2A_TEST_WORKER_PID",
  "H2A_TEST_OWNER_HOME",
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

function spawnChildScript(root: string, scriptBody: string, extraArgs: string[] = []) {
  const isTs = import.meta.url.endsWith(".ts");
  const scriptPath = join(root, `child-${randomBytes(6).toString("hex")}.mjs`);
  writeFileSync(scriptPath, scriptBody, { mode: 0o600 });
  const args = isTs
    ? ["--import", fileURLToPath(new URL("../../../../node_modules/tsx/dist/loader.mjs", import.meta.url)), scriptPath, ...extraArgs]
    : [scriptPath, ...extraArgs];
  const child = spawn(process.execPath, args, {
    env: { PATH: process.env.PATH, TMPDIR: root, HOME: root, ...sandboxReceiptEnv() },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = ""; let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const done = new Promise<{ stdout: string; stderr: string; status: number | null }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => resolve({ stdout, stderr, status }));
  });
  return { child, done, getStderr: () => stderr };
}

function parseChildJson(label: string, out: { stdout: string; stderr: string; status: number | null }) {
  const text = out.stdout.trim();
  if (text === "") {
    throw new Error(`child ${label} produced empty stdout (exit ${out.status}); stderr:\n${out.stderr}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`child ${label} stdout is not JSON (${String(err)}): ${text}; stderr:\n${out.stderr}`);
  }
}

describeWithFixtures("L4b-H local key provider (fix-676-r2)", () => {
  it("resolves a fixture root from the sandbox's attested root", () => {
    // Not a CI fail-fast but a required case: the gate's execution proof tolerates no
    // unrecorded skip, so a box that cannot host the point-A proofs must say so in the
    // report instead of vanishing from it. In CI the attested root always exists and
    // the root is created under it, so this case passes there by construction.
    expect(FIXTURE_ROOT, "no legal custody fixture root (needs H2A_TEST_STATE_ROOT or a 0700 directory outside every checkout)").not.toBeNull();
  });

  it("defaults to volatile RAM custody (K3) with zero key material written to disk", async () => {
    const root = fixtureDir("h2a-live-ram-"); roots.push(root);
    const database = join(root, "db"); const worktree = join(root, "worktree");
    mkdirSync(database, { recursive: true }); mkdirSync(worktree);

    // Default mode (custodyMode omitted, root omitted) MUST be RAM custody!
    const ram = createLiveKeyCustody({ databaseRoots: [database], observedRoots: [worktree], rootLockPath: join(root, "custody-root.lock") });
    expect(ram.custodyMode).toBe("ram");
    expect(ram.custodyManifest()).toEqual({
      custodyMode: "ram",
      keyLifetime: "process-memory",
      keyDirectory: null,
      keyFileSuffix: ".key",
      databaseBackup: "excluded",
    });

    const minted = await ram.provision(stagedStore);
    const sealed = await seal(ram, stagedStore, PLAINTEXT);
    expect(await open(ram, stagedStore, sealed.envelope)).toEqual({ result: { state: "used", value: PLAINTEXT }, calls: 1 });
    // Nothing written to disk anywhere under root.
    expect(holds(root, sealed.key)).toBe(false);

    // Revocation receipt in RAM mode reports volatile-buffer-zeroed, never physical erasure.
    const receipt = await ram.revoke(stagedStore, minted.keyRef, { expectedGeneration: 1 });
    ram.close();

    // A fresh default RAM custody (process restart) has lost volatile keys -> key-missing.
    const restartedRam = createLiveKeyCustody({ databaseRoots: [database], observedRoots: [worktree], rootLockPath: join(root, "custody-root.lock") });
    expect(await open(restartedRam, stagedStore, sealed.envelope)).toEqual({ result: { state: "denied", reason: "key-missing" }, calls: 0 });
    expect(await restartedRam.provider(stagedStore).currentKeyRef()).toEqual({ state: "unavailable", reason: "key-not-provisioned" });
    restartedRam.close();

    expect(receipt).toMatchObject({
      custodyMode: "ram",
      outcome: "revoked",
      logicalRevocation: true,
      loansDrained: true,
      drainedLoans: 0,
      erasure: {
        guarantee: "volatile-buffer-zeroed",
        managedKeyCopiesRemoved: true,
        physicalErasureProven: false,
      },
      reason: "superseded",
      revoked: [minted.keyRef],
    });
    // A restarted custody never saw that revocation: its own memory holds no key at
    // all, so the denial it can justify is key-missing, not key-revoked.
    expect(await open(restartedRam, stagedStore, sealed.envelope)).toEqual({ result: { state: "denied", reason: "key-missing" }, calls: 0 });
  });

  it("isolates store and send surfaces (K2) with distinct keys and independent revocation", async () => {
    const { custody } = fixture();
    const storeKey = await custody.provision(stagedStore);
    const sendKey = await custody.provision(stagedSend);
    expect(storeKey.surface).toBe("store");
    expect(sendKey.surface).toBe("send");
    expect(storeKey.keyRef).not.toBe(sendKey.keyRef);

    const sealedStore = await seal(custody, stagedStore, "FIXTURE-FULL-STORE-DRAFT");
    const sealedSend = await seal(custody, stagedSend, "FIXTURE-SEND-EXCERPT");
    expect(sealedStore.key.equals(sealedSend.key)).toBe(false);

    // Cross-surface presentation is refused with key-scope-mismatch.
    expect(await custody.withKey(stagedSend, storeKey.keyRef, () => "nope")).toEqual({ state: "denied", reason: "key-scope-mismatch" });
    expect(await custody.withKey(stagedStore, sendKey.keyRef, () => "nope")).toEqual({ state: "denied", reason: "key-scope-mismatch" });

    // Revoking ONLY the send surface (e.g. unstable capture) leaves the store snapshot key completely readable!
    const sendRevoked = await custody.revokeSurface(stagedSend, "send");
    expect(sendRevoked).toMatchObject({
      outcome: "revoked",
      logicalRevocation: true,
      loansDrained: true,
      reason: "surface-revoked",
      revoked: [sendKey.keyRef],
      erasure: { physicalErasureProven: false },
    });
    expect(await open(custody, stagedSend, sealedSend.envelope)).toEqual({ result: { state: "denied", reason: "scope-revoked" }, calls: 0 });
    expect(await open(custody, stagedStore, sealedStore.envelope)).toEqual({ result: { state: "used", value: "FIXTURE-FULL-STORE-DRAFT" }, calls: 1 });

    // Reprovisioning send requires explicit re-authorization; store remains unaffected.
    await expect(custody.provision(stagedSend)).rejects.toMatchObject({ code: "scope_revoked" });
    await custody.reauthorizeSurface(stagedSend, "send");
    const nextSend = await custody.provision(stagedSend);
    expect(nextSend.keyRef).not.toBe(sendKey.keyRef);
  });

  it("drains in-flight loans across TWO separate OS processes (1, F1/F8) with typed timeout and reentrancy guard", async () => {
    const f = fixture({ drainTimeoutMs: 10_000 });
    const minted = await f.custody.provision(stagedStore);
    const modUrl = providerModuleUrl();

    // Case 1: Child A holds an active withKey loan; Child B invokes revoke().
    // Child B MUST block until Child A finishes, and Child C trying a new loan MUST be fenced!
    const loanAcquired = join(f.root, "child-a-loan-acquired.flag");
    const releaseChildA = join(f.root, "release-child-a.flag");
    const childBStarted = join(f.root, "child-b-started.flag");

    const childA = spawnChildScript(f.root, `
      import { existsSync, writeFileSync } from "node:fs";
      import { createLiveKeyCustody } from ${JSON.stringify(modUrl)};
      const options = JSON.parse(process.argv[2]);
      const binding = JSON.parse(process.argv[3]);
      const keyRef = process.argv[4];
      const custody = createLiveKeyCustody(options);
      const res = await custody.withKey(binding, keyRef, async (key) => {
        writeFileSync(${JSON.stringify(loanAcquired)}, String(key.length), { mode: 0o600 });
        while (!existsSync(${JSON.stringify(releaseChildA)})) await new Promise((r) => setTimeout(r, 15));
        return "child-a-done";
      });
      process.stdout.write(JSON.stringify(res) + "\\n");
    `, [JSON.stringify(f.options), JSON.stringify(stagedStore), minted.keyRef]);

    await waitForFlag(loanAcquired, childA.child, childA.getStderr);

    const childB = spawnChildScript(f.root, `
      import { writeFileSync } from "node:fs";
      import { createLiveKeyCustody } from ${JSON.stringify(modUrl)};
      const options = JSON.parse(process.argv[2]);
      const binding = JSON.parse(process.argv[3]);
      const keyRef = process.argv[4];
      const custody = createLiveKeyCustody(options);
      writeFileSync(${JSON.stringify(childBStarted)}, "started", { mode: 0o600 });
      const receipt = await custody.revoke(binding, keyRef, { expectedGeneration: 1 });
      process.stdout.write(JSON.stringify(receipt) + "\\n");
    `, [JSON.stringify(f.options), JSON.stringify(stagedStore), minted.keyRef]);

    let secondKey!: { keyRef: string; generation: number };
    try {
      await waitForFlag(childBStarted, childB.child, childB.getStderr);
      // Poll briefly until Child B's Phase-1 durable fence is visible in custody.fence.
      let probe = await f.custody.withKey(stagedStore, minted.keyRef, () => "nope");
      const fenceDeadline = Date.now() + 2_000;
      while (probe.state !== "denied" && Date.now() < fenceDeadline) {
        await delay(20);
        probe = await f.custody.withKey(stagedStore, minted.keyRef, () => "nope");
      }

      // While Child A still holds the loan: Child B has NOT exited, and new loans in parent are FENCED!
      expect(childB.child.exitCode).toBeNull();
      expect(probe).toEqual({ state: "denied", reason: "custody-fenced" });
      // Pending-revocation key STILL counts toward the two-key cap!
      secondKey = await f.custody.provision(stagedStore);
      expect(secondKey.generation).toBe(2);
      await expect(f.custody.provision(stagedStore)).rejects.toMatchObject({ code: "key_capacity_reached" });
    } finally {
      writeFileSync(releaseChildA, "go", { mode: 0o600 });
    }
    const [resA, resB] = await Promise.all([childA.done, childB.done]);
    expect(JSON.parse(resA.stdout.trim())).toEqual({ state: "used", value: "child-a-done" });
    const receiptB = JSON.parse(resB.stdout.trim());
    expect(receiptB).toMatchObject({
      outcome: "revoked",
      logicalRevocation: true,
      loansDrained: true,
      drainedLoans: 1,
      revoked: [minted.keyRef],
      erasure: { guarantee: "filesystem-best-effort-overwrite", managedKeyCopiesRemoved: true, physicalErasureProven: false },
    });

    // Case 2: Cross-process drain timeout -> Child B refuses to claim completion and leaves key fenced.
    const stuckAcquired = join(f.root, "stuck-a.flag");
    const stuckRelease = join(f.root, "stuck-release.flag");
    const stuckA = spawnChildScript(f.root, `
      import { existsSync, writeFileSync } from "node:fs";
      import { createLiveKeyCustody } from ${JSON.stringify(modUrl)};
      const custody = createLiveKeyCustody(JSON.parse(process.argv[2]));
      const res = await custody.withKey(JSON.parse(process.argv[3]), process.argv[4], async () => {
        writeFileSync(${JSON.stringify(stuckAcquired)}, "held", { mode: 0o600 });
        while (!existsSync(${JSON.stringify(stuckRelease)})) await new Promise((r) => setTimeout(r, 15));
        return "late";
      });
      process.stdout.write(JSON.stringify(res) + "\\n");
    `, [JSON.stringify(f.options), JSON.stringify(stagedStore), secondKey.keyRef]);

    await waitForFlag(stuckAcquired, stuckA.child, stuckA.getStderr);
    const shortDrain = createLiveKeyCustody({ ...f.options, drainTimeoutMs: 80 });
    try {
      await expect(shortDrain.revoke(stagedStore, secondKey.keyRef, { expectedGeneration: 2 }))
        .rejects.toMatchObject({ code: "revocation_drain_timeout" });
      // Key remains fenced until the loan ends and revocation completes!
      expect(await shortDrain.withKey(stagedStore, secondKey.keyRef, () => "nope")).toEqual({ state: "denied", reason: "custody-fenced" });
    } finally {
      writeFileSync(stuckRelease, "go", { mode: 0o600 });
      await stuckA.done;
    }
    // Retry now drains and completes cleanly.
    const completedAfterTimeout = await f.custody.revoke(stagedStore, secondKey.keyRef, { expectedGeneration: 2 });
    expect(completedAfterTimeout).toMatchObject({ outcome: "revoked", logicalRevocation: true, loansDrained: true, revoked: [secondKey.keyRef] });

    // Case 3: Reentrant custody call inside withKey is refused immediately without deadlocking.
    const reentrantKey = await f.custody.provision(stagedStore);
    await expect(
      f.custody.withKey(stagedStore, reentrantKey.keyRef, async () => {
        await f.custody.revoke(stagedStore, reentrantKey.keyRef, { expectedGeneration: reentrantKey.generation });
      }),
    ).rejects.toMatchObject({ code: "reentrant_custody_call" });

    // Case 4: Child process holding a loan is SIGKILLed -> revoker reaps its dead loan immediately and succeeds!
    const killAcquired = join(f.root, "kill-loan.flag");
    const doomed = spawnChildScript(f.root, `
      import { writeFileSync } from "node:fs";
      import { createLiveKeyCustody } from ${JSON.stringify(modUrl)};
      const custody = createLiveKeyCustody(JSON.parse(process.argv[2]));
      await custody.withKey(JSON.parse(process.argv[3]), process.argv[4], async () => {
        writeFileSync(${JSON.stringify(killAcquired)}, "held", { mode: 0o600 });
        await new Promise((r) => setTimeout(r, 30000));
      });
    `, [JSON.stringify(f.options), JSON.stringify(stagedStore), reentrantKey.keyRef]);
    await waitForFlag(killAcquired, doomed.child, doomed.getStderr);
    doomed.child.kill("SIGKILL");
    await doomed.done;
    const reapedReceipt = await f.custody.revoke(stagedStore, reentrantKey.keyRef, { expectedGeneration: reentrantKey.generation });
    expect(reapedReceipt).toMatchObject({ outcome: "revoked", logicalRevocation: true, loansDrained: true, drainedLoans: 1 });
  }, 30_000);

  it("refuses a stale RAM-mode writer instead of letting it replace another instance's committed state (F2)", async () => {
    // A.2 gives one root to one open holder, so the only way two RAM writers overlap is
    // a holder that keeps writing after it released the root. That writer is stale by
    // construction: its state lives in its own memory and cannot see the new holder's
    // commits, so it must be refused rather than allowed to publish over them.
    let park!: () => void;
    let release!: () => void;
    const parked = new Promise<void>((resolve) => { park = resolve; });
    const resumed = new Promise<void>((resolve) => { release = resolve; });
    let armPark = false;
    const f = ramFixture({
      onLockTurnObserved: async () => {
        if (armPark) { armPark = false; park(); await resumed; }
      },
    });
    const a = f.custody;
    let staleWrite: Promise<{ value?: unknown; error?: Error }> | null = null;
    try {
      const seedKey = await a.provision(stagedStore, { operationId: "op-seed-ram-writer" });
      expect(seedKey.generation).toBe(1);

      // A's writer takes the state snapshot it believes current, then parks.
      armPark = true;
      staleWrite = a.provision(stagedSend, { operationId: "op-stale-ram-writer" })
        .then((value) => ({ value }), (error: Error) => ({ error }));
      await parked;

      // A releases the root while that writer is still in flight; B takes it and commits.
      a.close();
      const b = createLiveKeyCustody(f.options);
      try {
        const bKey = await b.provision(stagedStore, { operationId: "op-fresh-ram-writer" });
        expect(bKey.generation).toBe(1);
        const revoked = await b.revokeSurface(stagedStore, "store");
        expect(revoked).toMatchObject({ outcome: "revoked", reason: "surface-revoked" });
        expect(await b.provider(stagedStore).currentKeyRef()).toEqual({ state: "unavailable", reason: "scope-revoked" });
      } finally {
        b.close();
      }

      // A resumes holding a snapshot the new holder already replaced: refused, and it
      // never publishes over B's committed state.
      release();
      expect(await staleWrite).toMatchObject({ error: { code: "stale_fence_token" } });

      // B's committed revocation is what a fresh holder sees, not A's stale availability.
      const c = createLiveKeyCustody(f.options);
      try {
        expect(await c.provider(stagedStore).currentKeyRef()).toEqual({ state: "unavailable", reason: "key-not-provisioned" });
      } finally {
        c.close();
      }
    } finally {
      release();
      if (staleWrite !== null) await staleWrite;
      a.close();
    }
  }, 30_000);

  it("enforces monotonic fencing tokens, persistent scope fences, and mandatory conditional retirement (2, F2)", async () => {
    const f = fixture(); const { custody } = f;

    // Writer A and Writer B both acquire fencing tokens; B supersedes A.
    const fenceA = await custody.acquireFenceToken();
    const fenceB = await custody.acquireFenceToken();
    expect(fenceB).toBeGreaterThan(fenceA);

    // Stale writer A is refused on provision!
    await expect(custody.provision(stagedStore, { fenceToken: fenceA })).rejects.toMatchObject({ code: "stale_fence_token" });

    // Current writer B succeeds and advances fence.
    const k1 = await custody.provision(stagedStore, { fenceToken: fenceB });
    expect(k1.fenceToken).toBeGreaterThan(fenceB);

    // Normal retirement WITHOUT expectedGeneration or destructivePurge is refused.
    await expect(custody.revoke(stagedStore, k1.keyRef)).rejects.toMatchObject({ code: "conditional_retirement_required" });

    // Stale fence token on revoke is refused even when expectedGeneration matches.
    await expect(custody.revoke(stagedStore, k1.keyRef, { fenceToken: fenceA, expectedGeneration: 1 }))
      .rejects.toMatchObject({ code: "stale_fence_token" });

    // Conditional retirement with current fence succeeds.
    const retired = await custody.revoke(stagedStore, k1.keyRef, { fenceToken: k1.fenceToken, expectedGeneration: 1 });
    expect(retired.outcome).toBe("revoked");
    expect(retired.fenceToken).toBeGreaterThan(k1.fenceToken);

    // Persistent worktree scope fence refuses reprovisioning until explicit reauthorizeWorktree().
    const k2 = await custody.provision(stagedStore);
    const wtRevoked = await custody.revokeWorktree(stagedStore);
    expect(wtRevoked).toMatchObject({ outcome: "revoked", logicalRevocation: true, loansDrained: true, reason: "unregistered", revoked: [k2.keyRef] });
    await expect(custody.provision(stagedStore)).rejects.toMatchObject({ code: "scope_revoked" });
    // Even after reopening custody (restart), the scope revocation fence persists!
    const reopened = createLiveKeyCustody(f.options);
    await expect(reopened.provision(stagedStore)).rejects.toMatchObject({ code: "scope_revoked" });
    await reopened.reauthorizeWorktree(stagedStore);
    const k3 = await reopened.provision(stagedStore);
    expect(k3.generation).toBeGreaterThan(k2.generation);

    // Persistent clone scope fence refuses reprovisioning across all worktrees of the clone until reauthorizeClone().
    await reopened.revokeClone({ tenant: stagedStore.tenant, clone: stagedStore.clone });
    await expect(reopened.provision(stagedStore)).rejects.toMatchObject({ code: "scope_revoked" });
    await expect(reopened.provision(otherWorktree)).rejects.toMatchObject({ code: "scope_revoked" });
    await reopened.reauthorizeClone({ tenant: stagedStore.tenant, clone: stagedStore.clone });
    expect((await reopened.provision(otherWorktree)).generation).toBe(1);
  });

  it("supports idempotent intent-journaled operations, abortOperation, and automatic reconciliation at open (3/4, F3)", async () => {
    const f = fixture(); const { custody } = f;

    // Idempotent provisioning with caller-supplied operationId replays the exact same receipt without double-minting.
    const p1 = await custody.provision(stagedStore, { operationId: "op-provision-1" });
    const p1Replay = await custody.provision(stagedStore, { operationId: "op-provision-1" });
    expect(p1Replay).toEqual({ ...p1, idempotentReplay: true });
    expect(p1Replay.generation).toBe(1);

    // Aborting an operation durably revokes its candidate key and prevents stale replay.
    const p2 = await custody.provision(stagedStore, { operationId: "op-provision-2", expectedCurrentGeneration: 1 });
    const aborted = await custody.abortOperation("op-provision-2");
    expect(aborted).toMatchObject({ opId: "op-provision-2", aborted: true, revoked: [p2.keyRef] });
    await expect(custody.provision(stagedStore, { operationId: "op-provision-2" })).rejects.toMatchObject({ code: "operation_aborted" });
    expect(await custody.withKey(stagedStore, p2.keyRef, () => "nope")).toEqual({ state: "denied", reason: "key-revoked" });
    // Predecessor gen 1 remains intact.
    expect(await custody.provider(stagedStore).currentKeyRef()).toMatchObject({ state: "available", keyRef: p1.keyRef });

    // Simulate crash BETWEEN writing an intent record and mutating the key file (unapplied provision intent)
    // AND a crash during a `purge-pending` revocation intent before removing key bytes.
    const fencePath = join(f.keys, "custody.fence");
    const fenceState = JSON.parse(readFileSync(fencePath, "utf8"));
    const bindingIdHex = p1.keyRef.split(".")[1]!;
    const epochHex = p1.keyRef.split(".")[2]!;
    fenceState.intents.push(
      {
        opId: "op-crashed-before-mutate",
        kind: "provision",
        status: "intent",
        fenceToken: fenceState.fenceToken,
        bindingId: bindingIdHex,
        tenant: stagedStore.tenant,
        clone: stagedStore.clone,
        worktree: stagedStore.worktree,
        surface: "store",
        slot: stagedStore.slot,
        candidateGeneration: 3,
        candidateKeyRef: `lk1.${bindingIdHex}.${epochHex}.0000000003`,
        createdAtFence: fenceState.fenceToken,
        updatedAtFence: fenceState.fenceToken,
      },
      {
        opId: "op-crashed-purge-pending",
        kind: "revoke-key",
        status: "purge-pending",
        fenceToken: fenceState.fenceToken,
        bindingId: bindingIdHex,
        tenant: stagedStore.tenant,
        clone: stagedStore.clone,
        worktree: stagedStore.worktree,
        surface: "store",
        slot: stagedStore.slot,
        targetKeyRef: p1.keyRef,
        createdAtFence: fenceState.fenceToken,
        updatedAtFence: fenceState.fenceToken,
      },
    );
    writeFileSync(fencePath, JSON.stringify(fenceState) + "\n", { mode: 0o600 });

    // Opening custody MUST reconcile both interrupted operations automatically!
    const reconciled = createLiveKeyCustody(f.options);
    const report = reconciled.reconciliationReport();
    expect(report).toEqual(expect.arrayContaining([
      { opId: "op-crashed-before-mutate", kind: "provision", action: "rolled-back-unapplied-provision" },
      { opId: "op-crashed-purge-pending", kind: "revoke-key", action: "completed-purge-pending" },
    ]));
    // Unapplied provision intent was rolled back (refused on stale retry); purge-pending key p1 is now revoked!
    await expect(reconciled.provision(stagedStore, { operationId: "op-crashed-before-mutate" })).rejects.toMatchObject({ code: "operation_aborted" });
    expect(await reconciled.withKey(stagedStore, p1.keyRef, () => "nope")).toEqual({ state: "denied", reason: "key-revoked" });
  });

  it("guarantees a single exclusive encryption writer per key generation and decrypt-only after commit (6, F5)", async () => {
    const f = fixture(); const { custody } = f;
    const minted = await custody.provision(stagedStore);

    // First claim succeeds and declares writerExclusive: true.
    const claim1 = await custody.claimEncryptionSession(stagedStore, minted.keyRef);
    expect(claim1).toMatchObject({ keyRef: minted.keyRef, generation: 1, writerExclusive: true });

    // Second claim in same process OR after restart OR from another process MUST fail!
    await expect(custody.claimEncryptionSession(stagedStore, minted.keyRef))
      .rejects.toMatchObject({ code: "encryption_session_already_claimed" });
    const reopened = createLiveKeyCustody(f.options);
    await expect(reopened.claimEncryptionSession(stagedStore, minted.keyRef))
      .rejects.toMatchObject({ code: "encryption_session_already_claimed" });

    // Encrypt use requires the exact claimed sessionId.
    expect(await custody.withKey(stagedStore, minted.keyRef, () => "nope", { purpose: "encrypt", sessionId: "wrong-session" }))
      .toEqual({ state: "denied", reason: "encryption-session-exhausted" });
    const sealed = await custody.withKey(stagedStore, minted.keyRef, (key) => key.length, { purpose: "encrypt", sessionId: claim1.sessionId });
    expect(sealed).toEqual({ state: "used", value: 32 });

    // Once marked committed, key is permanently decrypt-only!
    const committed = await custody.markKeyCommitted(stagedStore, minted.keyRef);
    expect(committed.committed).toBe(true);
    expect(await custody.withKey(stagedStore, minted.keyRef, () => "nope", { purpose: "encrypt", sessionId: claim1.sessionId }))
      .toEqual({ state: "denied", reason: "key-commit-decrypt-only" });
    expect(await custody.withKey(stagedStore, minted.keyRef, (key) => key.length, { purpose: "decrypt" }))
      .toEqual({ state: "used", value: 32 });

    // Two separate OS child processes racing to claim the SAME key generation: exactly one wins!
    const k2 = await custody.provision(stagedStore, { expectedCurrentGeneration: 1 });
    const modUrl = providerModuleUrl();
    const claimScript = `
      import { createLiveKeyCustody } from ${JSON.stringify(modUrl)};
      let stage = "construct";
      try {
        const custody = createLiveKeyCustody(JSON.parse(process.argv[2]));
        stage = "claim";
        const claim = await custody.claimEncryptionSession(JSON.parse(process.argv[3]), process.argv[4]);
        process.stdout.write(JSON.stringify({ ok: true, sessionId: claim.sessionId, writerExclusive: claim.writerExclusive }) + "\\n");
      } catch (err) {
        process.stdout.write(JSON.stringify({ ok: false, stage, code: err?.code ?? String(err) }) + "\\n");
      }
    `;
    const rA = spawnChildScript(f.root, claimScript, [JSON.stringify(f.options), JSON.stringify(stagedStore), k2.keyRef]);
    const rB = spawnChildScript(f.root, claimScript, [JSON.stringify(f.options), JSON.stringify(stagedStore), k2.keyRef]);
    const [outA, outB] = await Promise.all([rA.done, rB.done]);
    // Diagnostics: a child that died (non-zero exit / empty stdout) must name its cause via stderr.
    expect(outA.status, `child A exited ${outA.status}; stderr:\n${outA.stderr}`).toBe(0);
    expect(outB.status, `child B exited ${outB.status}; stderr:\n${outB.stderr}`).toBe(0);
    const parsedClaims = [parseChildJson("A", outA), parseChildJson("B", outB)];
    // A custody constructor error is not a claim outcome: report its code explicitly.
    const constructorErrors = parsedClaims.filter((c) => !c.ok && c.stage === "construct");
    expect(constructorErrors, `custody constructor failed in a child: ${JSON.stringify(constructorErrors)}`).toEqual([]);
    expect(parsedClaims.filter((c) => c.ok && c.writerExclusive)).toHaveLength(1);
    expect(parsedClaims.filter((c) => !c.ok && c.code === "encryption_session_already_claimed")).toHaveLength(1);
  }, 30_000);

  it("detects restore rollback (raw file replacement, same-UUID rollback, simultaneous DB+custody restore) and invalidates all keys before any read (10, F7, K1)", async () => {
    const f = fixture();
    const dbFile = join(f.database, "live.sqlite");
    const dbBackup = join(f.database, "backup", "live.sqlite");
    const anchorDir = join(f.root, "external-anchor");
    mkdirSync(anchorDir, { mode: 0o700 });
    const externalAnchorPath = join(anchorDir, "restore.anchor");

    writeFileSync(dbFile, "db-v1\n", { mode: 0o600 });
    copyFileSync(dbFile, dbBackup);

    let liveWitness: LiveDatabaseContinuityWitness = {
      databaseId: "db-uuid-constant-1111",
      commitSequence: 1,
      databaseFilePath: dbFile,
      externalRestoreEpoch: "epoch-1",
    };

    const opts: LiveKeyCustodyOptions = {
      ...f.options,
      externalAnchorPath,
      continuityWitness: () => liveWitness,
    };

    // Scenario A: Same-UUID commitSequence rollback (older backup shares the exact same DB UUID!).
    const c1 = createLiveKeyCustody(opts);
    const k1 = await c1.provision(stagedStore);
    const s1 = await seal(c1, stagedStore, PLAINTEXT);
    await c1.recordDatabaseCheckpoint({ ...liveWitness, commitSequence: 10 });
    liveWitness = { ...liveWitness, commitSequence: 10 };
    expect(await open(c1, stagedStore, s1.envelope)).toEqual({ result: { state: "used", value: PLAINTEXT }, calls: 1 });

    // Roll back DB to commitSequence 4 (SAME databaseId UUID, SAME file inode!).
    liveWitness = { ...liveWitness, commitSequence: 4 };
    // Before ANY read succeeds, custody detects rollback and invalidates all draft keys!
    expect(await open(c1, stagedStore, s1.envelope)).toEqual({ result: { state: "denied", reason: "restore-invalidated" }, calls: 0 });
    expect(await c1.provider(stagedStore).currentKeyRef()).toEqual({ state: "unavailable", reason: "key-revoked" });

    // Scenario B: Raw same-host DB file replacement (different inode via mv/copy, even with same UUID & seq).
    const k2 = await c1.provision(stagedStore);
    const s2 = await seal(c1, stagedStore, PLAINTEXT);
    liveWitness = { ...liveWitness, commitSequence: 11 };
    await c1.recordDatabaseCheckpoint(liveWitness);
    const replacedTmp = join(f.database, "live.sqlite.restored");
    writeFileSync(replacedTmp, "db-restored-copy\n", { mode: 0o600 });
    renameSync(replacedTmp, dbFile); // replaces inode!
    expect(await open(c1, stagedStore, s2.envelope)).toEqual({ result: { state: "denied", reason: "restore-invalidated" }, calls: 0 });
    expect(k2.keyRef).not.toBe(k1.keyRef);

    // Scenario C: Simultaneous restoration of BOTH database AND custody directory from an older backup
    // is caught by the external non-rollbackable anchor!
    liveWitness = { ...liveWitness, commitSequence: 12 };
    const k3 = await c1.provision(stagedStore);
    const s3 = await seal(c1, stagedStore, PLAINTEXT);
    await c1.recordDatabaseCheckpoint(liveWitness);

    // Snapshot the custody directory (simulating an improper backup that captured keys+fence).
    const fenceSnapshot = readFileSync(join(f.keys, "custody.fence"));
    const keyFileName = readdirSync(f.keys).find((n) => n.endsWith(".key"))!;
    const keySnapshot = readFileSync(join(f.keys, keyFileName));

    // Later, an explicit restore advances the external non-rollbackable anchor (and invalidates keys).
    await c1.invalidateForRestore();

    // Now an attacker/restore-job rolls back BOTH custody.fence and the .key file to the earlier snapshot!
    writeFileSync(join(f.keys, "custody.fence"), fenceSnapshot, { mode: 0o600 });
    writeFileSync(join(f.keys, keyFileName), keySnapshot, { mode: 0o600 });

    // Opening custody checks the external non-rollbackable anchor -> detects simultaneous rollback and wipes keys BEFORE any read!
    const afterSimRestore = createLiveKeyCustody(opts);
    expect(afterSimRestore.reconciliationReport()).toEqual(expect.arrayContaining([
      { opId: "restore-anchor-check", kind: "restore-invalidate", action: "invalidated-on-restore-anchor" },
    ]));
    expect(await open(afterSimRestore, stagedStore, s3.envelope)).toEqual({ result: { state: "denied", reason: "key-revoked" }, calls: 0 });
    expect(k3.keyRef).toMatch(STRICT_KEY_REF);
  });

  it("enforces Linux-only refusal, exact 0700/0600, O_NOFOLLOW ancestors, nlink===1, UID, and git-repo isolation (11, F9, K4)", async () => {
    const f = fixture();
    const at = (root: string, extra: Partial<LiveKeyCustodyOptions> = {}) =>
      code(() => createLiveKeyCustody({ ...f.options, root, ...extra }));

    // Non-Linux refused immediately before creating any directory (even in RAM default mode!).
    const winRoot = join(f.root, "win-keys");
    withProperty(process, "platform", "win32", () => {
      expect(at(winRoot)).toBe("unsupported_platform");
      expect(code(() => createLiveKeyCustody({ databaseRoots: [f.database], observedRoots: [f.worktree] }))).toBe("unsupported_platform");
    });
    expect(existsSync(winRoot)).toBe(false);

    // Overlap with database, observed worktree, or any git repo refused.
    expect(at(f.database)).toBe("custody_overlap");
    expect(at(join(f.worktree, "keys"))).toBe("custody_overlap");
    const repo = join(f.root, "a-git-repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    expect(at(join(repo, "keys"))).toBe("custody_overlap");

    // Wrong UID refused.
    const realUid = process.getuid!();
    withProperty(process, "getuid", () => realUid + 1, () => {
      expect(at(f.keys)).toBe("insecure_root");
    });

    // Wrong modes (0755, 01700 on dir; 0644, 0400, 0700 on file) refused.
    const badDir = join(f.root, "bad-dir"); mkdirSync(badDir, { mode: 0o755 }); chmodSync(badDir, 0o755);
    expect(at(badDir)).toBe("insecure_root");
    chmodSync(badDir, 0o1700);
    expect(at(badDir)).toBe("insecure_root");

    await f.custody.provision(stagedStore);
    const keyFile = files(f.keys).find((file) => file.endsWith(".key"))!;
    chmodSync(keyFile, 0o644);
    expect(at(f.keys)).toBe("insecure_root");
    chmodSync(keyFile, 0o400);
    expect(at(f.keys)).toBe("insecure_root");
    chmodSync(keyFile, 0o600);

    // Hardlink (nlink === 2) on key file refused!
    const outsideHardlink = join(f.root, "hardlink-to-key");
    linkSync(keyFile, outsideHardlink);
    expect(at(f.keys)).toBe("insecure_root");
    await expect(f.custody.provision(stagedStore)).rejects.toMatchObject({ code: "insecure_root" });
    rmSync(outsideHardlink);

    // Symlink at ancestor component refused!
    const symParent = join(f.root, "sym-parent");
    symlinkSync(f.root, symParent);
    expect(at(join(symParent, "keys"))).toBe("insecure_root");

    // Symlink inside custody root refused!
    const outside = join(f.root, "outside");
    writeFileSync(outside, "x", { mode: 0o600 });
    const badLink = join(f.keys, "evil.key");
    symlinkSync(outside, badLink);
    expect(at(f.keys)).toBe("insecure_root");
    rmSync(badLink);

    // Special file (FIFO / named pipe) inside custody root refused!
    const fifoPath = join(f.keys, "pipe.key");
    const mk = spawnSync("mkfifo", ["-m", "600", fifoPath]);
    if (mk.status === 0) {
      expect(at(f.keys)).toBe("insecure_root");
      rmSync(fifoPath);
    }
  });

  it("persists revocation evidence truthfully, zeroes lent copies, recovers orphan files, and fails closed on corruption (7, F7/F8)", async () => {
    const f = fixture(); const { custody } = f;
    const minted = await custody.provision(stagedStore);
    const sealed = await seal(custody, stagedStore, PLAINTEXT);
    persist(f.database, sealed.envelope);
    expect(holds(f.database, sealed.key)).toBe(false);
    expect(holds(f.keys, sealed.key)).toBe(true);

    // Logical revocation produces a truthful receipt separating logicalRevocation & loansDrained from erasure.
    const r1 = await custody.revoke(stagedStore, minted.keyRef, { expectedGeneration: 1 });
    expect(r1).toMatchObject({
      custodyMode: "filesystem",
      outcome: "revoked",
      logicalRevocation: true,
      loansDrained: true,
      drainedLoans: 0,
      erasure: { guarantee: "filesystem-best-effort-overwrite", managedKeyCopiesRemoved: true, physicalErasureProven: false },
      reason: "superseded",
      revoked: [minted.keyRef],
    });
    // Retry distinguishes persisted revocation evidence ("already-revoked") from unexplained absence!
    const r2 = await custody.revoke(stagedStore, minted.keyRef, { expectedGeneration: 1 });
    expect(r2).toMatchObject({
      outcome: "already-revoked",
      logicalRevocation: true,
      loansDrained: true,
      erasure: { guarantee: "none", managedKeyCopiesRemoved: true, physicalErasureProven: false },
      revoked: [],
    });

    // Unexplained absence (missing file on disk) is NEVER claimed as revoked or erased.
    const absentKey = await custody.provision(unstagedStore);
    const absentFile = files(f.keys).find((file) => file.endsWith(".key") && file.includes(absentKey.keyRef.split(".")[1]!))!;
    rmSync(absentFile);
    const absentReceipt = await custody.revoke(unstagedStore, absentKey.keyRef, { expectedGeneration: 1 });
    expect(absentReceipt).toMatchObject({
      outcome: "unverified-absent",
      logicalRevocation: false,
      loansDrained: true,
      erasure: { guarantee: "none", managedKeyCopiesRemoved: false, physicalErasureProven: false },
      revoked: [],
    });

    // Orphan .tmp scrubbing verified via open fd (without creating a hardlink!).
    const kLive = await custody.provision(otherClone);
    const liveFile = files(f.keys).find((file) => file.includes(kLive.keyRef.split(".")[1]!))!;
    const orphanTmp = join(f.keys, "orphan.crash.tmp");
    const orphanBytes = Buffer.from("FIXTURE-ORPHAN-TMP-BYTES-123456");
    writeFileSync(orphanTmp, orphanBytes, { mode: 0o600 });
    const obsFd = openSync(orphanTmp, 0);
    try {
      createLiveKeyCustody(f.options);
      expect(existsSync(orphanTmp)).toBe(false);
      const after = Buffer.alloc(orphanBytes.length);
      readSync(obsFd, after, 0, after.length, 0);
      expect(after.equals(Buffer.alloc(orphanBytes.length))).toBe(true);
    } finally {
      closeSync(obsFd);
    }

    // Corrupt key file fails closed and never leaks paths or key bytes.
    writeFileSync(liveFile, Buffer.from("corrupted-bytes"), { mode: 0o600 });
    expect(await custody.provider(otherClone).currentKeyRef()).toEqual({ state: "unavailable", reason: "custody-unreadable" });
    await expect(custody.provision(otherClone)).rejects.toMatchObject({ code: "custody_corrupt" });
    const err = await custody.provision({ ...stagedStore, slot: "bad slot" }).catch((e: Error) => e);
    expect(err.message).toBe("invalid_binding");
    expect(err.message).not.toContain(f.keys);
  });

  it("claims no overwrite erasure for a revocation that overwrote nothing (B, F8)", async () => {
    const f = fixture(); const { custody } = f;

    // A key whose bytes are already gone: the retirement removes the slot and records
    // revocation evidence, but no file exists to overwrite. The receipt must not claim
    // the filesystem overwrite guarantee it never performed, and it must not claim a
    // logical revocation that the missing bytes leave unverifiable.
    const minted = await custody.provision(stagedStore);
    const mintedFile = files(f.keys).find((file) => file.includes(minted.keyRef.split(".")[1]!))!;
    rmSync(mintedFile);
    const byteGone = await custody.revoke(stagedStore, minted.keyRef, { expectedGeneration: 1 });
    expect(byteGone).toMatchObject({
      outcome: "unverified-absent",
      logicalRevocation: false,
      erasure: { guarantee: "none", physicalErasureProven: false },
    });

    // A second binding retires normally: its managed copy is overwritten, so the very
    // same operation may claim the overwrite it performed. Replaying it destroys
    // nothing, and the receipt drops back to "none".
    const other = await custody.provision(unstagedStore);
    const otherFile = files(f.keys).find((file) => file.includes(other.keyRef.split(".")[1]!))!;
    const firstRetirement = await custody.revoke(unstagedStore, other.keyRef, { expectedGeneration: 1 });
    expect(firstRetirement.erasure).toMatchObject({ guarantee: "filesystem-best-effort-overwrite", physicalErasureProven: false });
    expect(existsSync(otherFile)).toBe(true);
    const replay = await custody.revoke(unstagedStore, other.keyRef, { expectedGeneration: 1 });
    expect(replay).toMatchObject({
      outcome: "already-revoked",
      erasure: { guarantee: "none", managedKeyCopiesRemoved: true },
    });

    // RAM mode reports the volatile zeroing it actually performs, and "none" for nothing.
    const ram = createLiveKeyCustody({ databaseRoots: [f.database], observedRoots: [f.worktree], rootLockPath: join(f.root, "ram-root.lock") });
    try {
      const ramKey = await ram.provision(stagedStore);
      const deleted = await ram.revoke(stagedStore, ramKey.keyRef, { expectedGeneration: 1 });
      expect(deleted.erasure).toMatchObject({ guarantee: "volatile-buffer-zeroed", managedKeyCopiesRemoved: true });
      const nothing = await ram.revoke(stagedStore, ramKey.keyRef, { expectedGeneration: 1 });
      expect(nothing.erasure).toMatchObject({ guarantee: "none", managedKeyCopiesRemoved: true });
    } finally {
      ram.close();
    }
  }, 30_000);

  it("gives a custody root one holder across instances in one process, freeing it on close (A.2, F2)", async () => {
    const f = ramFixture();

    // Second instance in this very process, same root: refused with a typed code.
    expect(code(() => createLiveKeyCustody(f.options))).toBe("custody_root_busy");

    // The holder still works, and its lock record carries no key material.
    const minted = await f.custody.provision(stagedStore);
    expect(await f.custody.provider(stagedStore).currentKeyRef()).toMatchObject({ state: "available", keyRef: minted.keyRef });
    const lockRecord = JSON.parse(readFileSync(f.lockPath, "utf8")) as Record<string, unknown>;
    expect(Object.keys(lockRecord).sort()).toEqual(["bootId", "pid", "startTimeTicks", "v"]);
    expect(lockRecord).toMatchObject({ v: 1, pid: process.pid });
    expect(JSON.stringify(lockRecord)).not.toContain(minted.keyRef.split(".")[1]!);

    // Close releases: the next open on that root is accepted, a third one is not.
    f.custody.close();
    const reopened = createLiveKeyCustody(f.options);
    try {
      expect(reopened.custodyMode).toBe("ram");
      expect(code(() => createLiveKeyCustody(f.options))).toBe("custody_root_busy");
    } finally {
      reopened.close();
    }
    // Close is idempotent and the root stays free afterwards.
    f.custody.close();
    createLiveKeyCustody(f.options).close();
  }, 30_000);

  it("refuses a second OS process on the same root and frees it once the holder dies (A.2, F2)", async () => {
    const f = ramFixture();
    const modUrl = providerModuleUrl();
    const acquired = join(f.root, "holder-acquired.flag");

    // The first open in this process holds the root; a child process is refused.
    const refused = spawnChildScript(f.root, `
      import { createLiveKeyCustody } from ${JSON.stringify(modUrl)};
      try {
        createLiveKeyCustody(JSON.parse(process.argv[2]));
        process.stdout.write("accepted");
      } catch (error) {
        process.stdout.write(String(error.code ?? error.message));
      }
    `, [JSON.stringify(f.options)]);
    const refusedRun = await refused.done;
    expect(refusedRun.stderr).toBe("");
    expect(refusedRun.stdout).toBe("custody_root_busy");

    // Only one holder at a time: the root is free again once we close.
    f.custody.close();
    const holder = spawnChildScript(f.root, `
      import { writeFileSync } from "node:fs";
      import { createLiveKeyCustody } from ${JSON.stringify(modUrl)};
      const custody = createLiveKeyCustody(JSON.parse(process.argv[2]));
      writeFileSync(${JSON.stringify(acquired)}, "held", { mode: 0o600 });
      process.stdout.write("ready");
      await new Promise((r) => setTimeout(r, 30000));
    `, [JSON.stringify(f.options)]);
    await waitForFlag(acquired, holder.child, holder.getStderr);
    expect(code(() => createLiveKeyCustody(f.options))).toBe("custody_root_busy");

    // SIGKILL, no clean shutdown: the record names a dead process, so the next open
    // reclaims the lock immediately, with no timer-based staleness heuristic.
    holder.child.kill("SIGKILL");
    await holder.done;
    const afterDeath = createLiveKeyCustody(f.options);
    try {
      expect(afterDeath.custodyMode).toBe("ram");
    } finally {
      afterDeath.close();
    }
  }, 30_000);

  it("accepts a custody-root marker inside the root only when explicitly opted in (A.2)", () => {
    const f = ramFixture();
    const noHostLock = { ...f.options, rootLockPath: join(f.root, "absent-dir", "custody-root.lock") };

    // No host-wide lock file can exist and the in-root marker was not opted into: refuse.
    expect(code(() => createLiveKeyCustody(noHostLock))).toBe("custody_root_busy");

    // Opted in: the marker lives under the root, exclusive like the host-wide lock.
    const inRoot = { ...noHostLock, rootLockMarkerInRoot: true, root: join(f.root, "keys") };
    const marker = join(f.root, "keys", "custody.root.lock");
    const holder = createLiveKeyCustody(inRoot);
    try {
      expect(existsSync(marker)).toBe(true);
      expect(code(() => createLiveKeyCustody(inRoot))).toBe("custody_root_busy");
    } finally {
      holder.close();
    }
    expect(existsSync(marker)).toBe(false);
    createLiveKeyCustody(inRoot).close();
  }, 30_000);
});
