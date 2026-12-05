/** L4b-H (plan/09 row 22, LIVE §10): host key custody for the latest local
 * content. Every key, plaintext and identifier below is a synthetic fixture.
 * The sealing helpers stand in for the storage seat: the envelope and its
 * algorithm belong to cluster-mesh, custody and revocation belong to h2a.
 */
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  LiveKeyCustodyError, createLiveKeyCustody,
  type LiveKeyBinding, type LiveKeyCustody, type LiveKeyCustodyOptions,
} from "./live-key-provider.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

// The neutral charset of a key reference (engram-live `isStrictKeyRef`).
const STRICT_KEY_REF = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const PLAINTEXT = "FIXTURE-UNCOMMITTED-LINE synthetic local content, not a secret";

const staged: LiveKeyBinding = { tenant: "local:owner", clone: "clone:fixture", worktree: "wt:main", slot: "index.staged" };
const unstaged: LiveKeyBinding = { ...staged, slot: "working-tree.unstaged" };
const otherWorktree: LiveKeyBinding = { ...staged, worktree: "wt:job-1" };
const otherClone: LiveKeyBinding = { ...staged, clone: "clone:other" };

function fixture(overrides: Partial<LiveKeyCustodyOptions> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "h2a-live-keys-"))); roots.push(root);
  const database = join(root, "db"); const worktree = join(root, "worktree"); const keys = join(root, "keys");
  mkdirSync(join(database, "backup"), { recursive: true }); mkdirSync(worktree);
  const options: LiveKeyCustodyOptions = {
    root: keys, databaseRoots: [database], observedRoots: [worktree],
    lockTimeoutMs: 2_000, drainTimeoutMs: 1_000, ...overrides,
  };
  return { root, database, worktree, keys, options, custody: createLiveKeyCustody(options) };
}

interface Envelope { readonly keyRef: string; readonly nonce: string; readonly ciphertext: string; readonly tag: string }

/** Seals under the current key and returns the row a database would hold. */
async function seal(custody: LiveKeyCustody, binding: LiveKeyBinding, text: string): Promise<{ envelope: Envelope; key: Buffer }> {
  const status = await custody.provider(binding).currentKeyRef();
  if (status.state !== "available") throw new Error(`fixture key unavailable: ${status.reason}`);
  let captured = Buffer.alloc(0);
  const used = await custody.withKey(binding, status.keyRef, (key) => {
    captured = Buffer.from(key);
    const nonce = randomBytes(12); const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(status.keyRef));
    const ciphertext = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return { keyRef: status.keyRef, nonce: nonce.toString("hex"), ciphertext: ciphertext.toString("hex"), tag: cipher.getAuthTag().toString("hex") };
  });
  if (used.state !== "used") throw new Error(`fixture seal denied: ${used.reason}`);
  return { envelope: used.value, key: captured };
}

/** Opens a stored row: the custody decides, and a denial runs no decryption. */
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
  return readdirSync(path).flatMap((name) => {
    const file = join(path, name);
    return lstatSync(file).isDirectory() ? files(file) : [file];
  });
}
/** Every encoding a careless writer could persist: raw, hex and base64. */
function holds(path: string, secret: Buffer): boolean {
  const needles = [secret, Buffer.from(secret.toString("hex")), Buffer.from(secret.toString("base64"))];
  return files(path).some((file) => { const bytes = readFileSync(file); return needles.some((needle) => bytes.includes(needle)); });
}
/** A database write: the main file, its WAL and a backup copy. */
function persist(database: string, envelope: Envelope): void {
  const row = JSON.stringify({ kind: "local-snapshot", sealed: envelope }) + "\n";
  for (const name of ["live.sqlite", "live.sqlite-wal", join("backup", "live.sqlite")]) writeFileSync(join(database, name), row, { flag: "a" });
}
const code = (run: () => unknown): string => {
  try { run(); } catch (error) { return error instanceof LiveKeyCustodyError ? error.code : `unexpected:${String(error)}`; }
  return "accepted";
};
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const delay = (ms: number) => new Promise((done) => setTimeout(done, ms));

function withProperty<T extends object, K extends keyof T>(target: T, key: K, value: T[K], run: () => void): void {
  const original = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true });
  try { run(); } finally {
    if (original) Object.defineProperty(target, key, original);
    else delete (target as Record<PropertyKey, unknown>)[key];
  }
}

/** Runs a child OS process that executes one custody operation against the same root. */
function spawnChildProvision(root: string, options: LiveKeyCustodyOptions, binding: LiveKeyBinding): Promise<{ ok: boolean; keyRef?: string; code?: string; stderr: string }> {
  const isTs = import.meta.url.endsWith(".ts");
  const moduleUrl = new URL(isTs ? "./live-key-provider.ts" : "./live-key-provider.js", import.meta.url).href;
  const scriptPath = join(root, `child-${randomBytes(6).toString("hex")}.mjs`);
  writeFileSync(scriptPath, `
    import { createLiveKeyCustody } from ${JSON.stringify(moduleUrl)};
    const options = JSON.parse(process.argv[2]);
    const binding = JSON.parse(process.argv[3]);
    try {
      const custody = createLiveKeyCustody(options);
      const receipt = await custody.provision(binding);
      process.stdout.write(JSON.stringify({ ok: true, keyRef: receipt.keyRef }) + "\\n");
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? String(error) }) + "\\n");
    }
  `, { mode: 0o600 });
  const args = isTs
    ? ["--import", fileURLToPath(new URL("../../../../node_modules/tsx/dist/loader.mjs", import.meta.url)), scriptPath, JSON.stringify(options), JSON.stringify(binding)]
    : [scriptPath, JSON.stringify(options), JSON.stringify(binding)];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env: { PATH: process.env.PATH, TMPDIR: root, HOME: root },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (status) => {
      if (status !== 0 && stdout.trim() === "") return reject(new Error(`child exited ${status}: ${stderr}`));
      try { resolve({ ...JSON.parse(stdout.trim()), stderr }); } catch (error) { reject(new Error(`invalid child output (${stdout}): ${stderr} (${String(error)})`)); }
    });
  });
}

describe("L4b-H local key provider", () => {
  it("keeps keys outside the database and distinguishes logical revocation from unverified absence", async () => {
    const f = fixture(); const { custody } = f;
    expect(await custody.provider(staged).currentKeyRef()).toEqual({ state: "unavailable", reason: "key-not-provisioned" });

    const minted = await custody.provision(staged);
    const status = await custody.provider(staged).currentKeyRef();
    expect(status).toEqual({ state: "available", keyRef: minted.keyRef });
    expect(minted.keyRef).toMatch(STRICT_KEY_REF);
    expect(minted.generation).toBe(1);
    expect(minted.predecessor).toBeNull();

    // Custody: the database holds the reference and the ciphertext only.
    const first = await seal(custody, staged, PLAINTEXT); persist(f.database, first.envelope);
    expect(first.key).toHaveLength(32);
    expect(holds(f.keys, first.key)).toBe(true); // positive control of the scan
    expect(holds(f.database, first.key)).toBe(false);
    expect(holds(f.database, Buffer.from(PLAINTEXT))).toBe(false);
    expect(readFileSync(join(f.database, "live.sqlite"), "utf8")).toContain(minted.keyRef);
    expect(files(f.keys).every((file) => file.endsWith(".key"))).toBe(true);
    expect(lstatSync(f.keys).mode & 0o777).toBe(0o700);
    for (const file of files(f.keys)) expect(lstatSync(file).mode & 0o777).toBe(0o600);
    expect(custody.custodyManifest()).toEqual({ keyDirectory: f.keys, keyFileSuffix: ".key", databaseBackup: "excluded" });
    expect(await open(custody, staged, first.envelope)).toEqual({ result: { state: "used", value: PLAINTEXT }, calls: 1 });

    // Missing key: unexplained absence is NEVER proof of cryptographic destruction.
    await custody.provision(unstaged);
    const lost = await seal(custody, unstaged, PLAINTEXT); persist(f.database, lost.envelope);
    for (const file of files(f.keys)) if (readFileSync(file).includes(lost.key)) rmSync(file);
    expect(await open(custody, unstaged, lost.envelope)).toEqual({ result: { state: "denied", reason: "key-missing" }, calls: 0 });
    expect(await custody.provider(unstaged).currentKeyRef()).toEqual({ state: "unavailable", reason: "key-not-provisioned" });
    expect(await custody.revoke(unstaged, lost.envelope.keyRef)).toEqual({
      erasureStatus: "unverified-absent",
      logicalRevocation: false,
      verifiedCryptographicErasure: false,
      reason: "superseded",
      revoked: [],
      drainedLoans: 0,
      storageOverwrite: "none",
    });
    expect((await custody.provision(unstaged)).keyRef).not.toBe(lost.envelope.keyRef);
    expect(await open(custody, unstaged, lost.envelope)).toEqual({ result: { state: "denied", reason: "key-missing" }, calls: 0 });

    // Missing custody: a database restored next to another host's empty key directory cannot claim erasure.
    const restored = createLiveKeyCustody({ ...f.options, root: join(f.root, "keys-of-another-host") });
    expect(await open(restored, staged, first.envelope)).toEqual({ result: { state: "denied", reason: "key-missing" }, calls: 0 });
    expect((await restored.provision(staged)).keyRef).not.toBe(minted.keyRef);
    expect(await open(restored, staged, first.envelope)).toEqual({ result: { state: "denied", reason: "key-missing" }, calls: 0 });
    expect(await restored.revoke(staged, minted.keyRef)).toEqual({
      erasureStatus: "unverified-absent",
      logicalRevocation: false,
      verifiedCryptographicErasure: false,
      reason: "superseded",
      revoked: [],
      drainedLoans: 0,
      storageOverwrite: "none",
    });
    expect((await restored.provider(staged).currentKeyRef()).state).toBe("available");

    // Logical revocation: removed from active custody with best-effort overwrite, never claiming verified physical erasure.
    expect(await custody.revoke(staged, minted.keyRef)).toEqual({
      erasureStatus: "logical-revocation",
      logicalRevocation: true,
      verifiedCryptographicErasure: false,
      reason: "superseded",
      revoked: [minted.keyRef],
      drainedLoans: 0,
      storageOverwrite: "best-effort",
    });
    expect(await open(custody, staged, first.envelope)).toEqual({ result: { state: "denied", reason: "key-revoked" }, calls: 0 });
    expect(await custody.provider(staged).currentKeyRef()).toEqual({ state: "unavailable", reason: "key-revoked" });
    expect(holds(f.keys, first.key)).toBe(false);
    expect(readFileSync(join(f.database, "live.sqlite-wal"), "utf8")).toContain(first.envelope.ciphertext);
    // A second handle on the same directory (a restart) reads the same revocation.
    expect(await open(createLiveKeyCustody(f.options), staged, first.envelope)).toEqual({ result: { state: "denied", reason: "key-revoked" }, calls: 0 });
    // Re-revoking an already-revoked ref from this incarnation stays logical, without pretending a fresh overwrite occurred.
    expect(await custody.revoke(staged, minted.keyRef)).toEqual({
      erasureStatus: "logical-revocation",
      logicalRevocation: true,
      verifiedCryptographicErasure: false,
      reason: "superseded",
      revoked: [],
      drainedLoans: 0,
      storageOverwrite: "none",
    });
  });

  it("refuses provisioning at the two-key cap instead of evicting and conditions retirement on binding and generation", async () => {
    const f = fixture(); const { custody } = f;
    const one = await custody.provision(staged);
    const sealedOne = await seal(custody, staged, PLAINTEXT);
    const two = await custody.provision(staged, { expectedCurrentKeyRef: one.keyRef, expectedCurrentGeneration: 1 });
    expect(two).toEqual({ keyRef: two.keyRef, generation: 2, predecessor: one.keyRef });
    expect(two.keyRef).not.toBe(one.keyRef);
    expect(await custody.provider(staged).currentKeyRef()).toEqual({ state: "available", keyRef: two.keyRef });
    // Until the replacement commits, the superseded payload stays readable.
    expect((await open(custody, staged, sealedOne.envelope)).result).toEqual({ state: "used", value: PLAINTEXT });

    // At the cap of 2 keys, repeated provisioning MUST be refused rather than evicting the oldest key.
    const sealedTwo = await seal(custody, staged, PLAINTEXT);
    await expect(custody.provision(staged)).rejects.toMatchObject({ code: "key_capacity_reached" });
    expect((await open(custody, staged, sealedOne.envelope)).result).toEqual({ state: "used", value: PLAINTEXT });
    expect((await open(custody, staged, sealedTwo.envelope)).result).toEqual({ state: "used", value: PLAINTEXT });
    expect(holds(f.keys, sealedOne.key)).toBe(true);
    expect(await custody.provider(staged).currentKeyRef()).toEqual({ state: "available", keyRef: two.keyRef });

    // Explicit removal is conditioned on expected binding and generation (stale requests fail closed).
    await expect(custody.revoke(otherWorktree, one.keyRef)).rejects.toMatchObject({ code: "key_scope_mismatch" });
    await expect(custody.revoke(staged, one.keyRef, { expectedGeneration: 2 })).rejects.toMatchObject({ code: "key_generation_mismatch" });
    await expect(custody.revoke(staged, one.keyRef, { expectedCurrentGeneration: 1 })).rejects.toMatchObject({ code: "stale_key_generation" });
    await expect(custody.revoke(staged, one.keyRef, { expectedCurrentKeyRef: one.keyRef })).rejects.toMatchObject({ code: "stale_key_generation" });
    // None of those rejected requests disturbed gen 1 or gen 2.
    expect((await open(custody, staged, sealedOne.envelope)).result).toEqual({ state: "used", value: PLAINTEXT });

    // Retirement succeeds once expected binding, target generation and current generation match.
    expect(await custody.revoke(staged, one.keyRef, {
      expectedGeneration: 1,
      expectedCurrentGeneration: 2,
      expectedCurrentKeyRef: two.keyRef,
    })).toEqual({
      erasureStatus: "logical-revocation",
      logicalRevocation: true,
      verifiedCryptographicErasure: false,
      reason: "superseded",
      revoked: [one.keyRef],
      drainedLoans: 0,
      storageOverwrite: "best-effort",
    });
    expect((await open(custody, staged, sealedOne.envelope)).result).toEqual({ state: "denied", reason: "key-revoked" });
    expect(holds(f.keys, sealedOne.key)).toBe(false);
    expect((await open(custody, staged, sealedTwo.envelope)).result).toEqual({ state: "used", value: PLAINTEXT });

    // A stale provision request (expecting gen 1 or no key) is rejected even when below cap.
    await expect(custody.provision(staged, { expectedCurrentGeneration: 1 })).rejects.toMatchObject({ code: "stale_key_generation" });
    await expect(custody.provision(staged, { expectedCurrentKeyRef: one.keyRef })).rejects.toMatchObject({ code: "stale_key_generation" });
    await expect(custody.provision(staged, { expectedCurrentKeyRef: null })).rejects.toMatchObject({ code: "stale_key_generation" });

    // Now that gen 1 was explicitly retired, gen 3 can be provisioned cleanly.
    const three = await custody.provision(staged, { expectedCurrentKeyRef: two.keyRef, expectedCurrentGeneration: 2 });
    expect(three).toEqual({ keyRef: three.keyRef, generation: 3, predecessor: two.keyRef });

    // References stay strictly monotone across restarts and revocations.
    await custody.revoke(staged, two.keyRef, { expectedGeneration: 2, expectedCurrentGeneration: 3 });
    await custody.revoke(staged, three.keyRef, { expectedGeneration: 3, expectedCurrentGeneration: 3 });
    const four = await createLiveKeyCustody(f.options).provision(staged, { expectedCurrentKeyRef: null, expectedCurrentGeneration: null });
    const refs = [one.keyRef, two.keyRef, three.keyRef, four.keyRef];
    expect(new Set(refs).size).toBe(4);
    expect([...refs].sort()).toEqual(refs);
    for (const ref of refs) expect(ref).toMatch(STRICT_KEY_REF);

    // A reference that was never minted is unknown, not revocable.
    const never = four.keyRef.replace(/\d{10}$/, "9999999999");
    expect((await custody.withKey(staged, never, () => "used")).state).toBe("denied");
    await expect(custody.revoke(staged, never)).rejects.toMatchObject({ code: "unknown_key_ref" });
  });

  it("preserves the committed predecessor across an interrupted replacement until explicit reconciliation", async () => {
    const f = fixture();
    const committed = await f.custody.provision(staged);
    const sealedCommitted = await seal(f.custody, staged, PLAINTEXT);

    // Replacement begins: gen 2 is provisioned, then the worker crashes before committing or revoking.
    const uncommitted = await f.custody.provision(staged, { expectedCurrentKeyRef: committed.keyRef });
    expect(uncommitted.predecessor).toBe(committed.keyRef);

    // After restart, a blind retry cannot evict the committed predecessor.
    const restarted = createLiveKeyCustody(f.options);
    await expect(restarted.provision(staged)).rejects.toMatchObject({ code: "key_capacity_reached" });
    expect((await open(restarted, staged, sealedCommitted.envelope)).result).toEqual({ state: "used", value: PLAINTEXT });

    // Reconciler explicitly retires the uncommitted replacement key; the committed predecessor remains readable and current.
    const retired = await restarted.revoke(staged, uncommitted.keyRef, {
      expectedGeneration: uncommitted.generation,
      expectedCurrentGeneration: uncommitted.generation,
    });
    expect(retired.erasureStatus).toBe("logical-revocation");
    expect(retired.verifiedCryptographicErasure).toBe(false);
    expect(retired.revoked).toEqual([uncommitted.keyRef]);
    expect(await restarted.provider(staged).currentKeyRef()).toEqual({ state: "available", keyRef: committed.keyRef });
    expect((await open(restarted, staged, sealedCommitted.envelope)).result).toEqual({ state: "used", value: PLAINTEXT });

    // A fresh replacement can now proceed cleanly.
    const retry = await restarted.provision(staged, { expectedCurrentKeyRef: committed.keyRef });
    expect(retry.predecessor).toBe(committed.keyRef);
    expect(retry.generation).toBe(3);
  });

  it("fences concurrent loans and provisioning during worktree/clone revocation and drains in-flight loans before completion", async () => {
    const f = fixture(); const { custody } = f;
    const sealed = new Map<LiveKeyBinding, { envelope: Envelope; key: Buffer }>();
    for (const binding of [staged, unstaged, otherWorktree, otherClone]) {
      await custody.provision(binding); sealed.set(binding, await seal(custody, binding, PLAINTEXT));
    }
    const readable = async (binding: LiveKeyBinding) => (await open(custody, binding, sealed.get(binding)!.envelope)).result.state;

    // Start an in-flight loan on `staged` and hold it open while revokeWorktree runs.
    const loanStarted = deferred();
    const releaseLoan = deferred();
    let lentCopy: Uint8Array | undefined;
    const inFlight = custody.withKey(staged, sealed.get(staged)!.envelope.keyRef, async (key) => {
      lentCopy = key;
      loanStarted.resolve();
      await releaseLoan.promise;
      return "completed-in-flight";
    });
    await loanStarted.promise;

    let revocationResolved = false;
    const revokingWorktree = custody.revokeWorktree({ tenant: staged.tenant, clone: staged.clone, worktree: staged.worktree })
      .then((receipt) => { revocationResolved = true; return receipt; });
    await delay(25);

    // While draining: revocation has NOT completed; new loans and provisions in the worktree are fenced!
    expect(revocationResolved).toBe(false);
    let newLoanCalls = 0;
    expect(await custody.withKey(staged, sealed.get(staged)!.envelope.keyRef, () => { newLoanCalls += 1; return "nope"; }))
      .toEqual({ state: "denied", reason: "custody-fenced" });
    expect(await custody.withKey(unstaged, sealed.get(unstaged)!.envelope.keyRef, () => { newLoanCalls += 1; return "nope"; }))
      .toEqual({ state: "denied", reason: "custody-fenced" });
    expect(newLoanCalls).toBe(0);
    await expect(custody.provision(staged)).rejects.toMatchObject({ code: "custody_fenced" });
    await expect(custody.provision(unstaged)).rejects.toMatchObject({ code: "custody_fenced" });
    expect(await custody.provider(staged).currentKeyRef()).toEqual({ state: "unavailable", reason: "key-revoked" });
    // Another handle on the same root also observes the fence.
    const observer = createLiveKeyCustody(f.options);
    expect(await observer.withKey(staged, sealed.get(staged)!.envelope.keyRef, () => "nope"))
      .toEqual({ state: "denied", reason: "custody-fenced" });
    // Unrelated worktree and clone continue operating without blocking.
    expect(await readable(otherWorktree)).toBe("used");
    expect(await readable(otherClone)).toBe("used");

    // Finish the in-flight loan: its key copy is zeroed and revocation now completes.
    releaseLoan.resolve();
    expect(await inFlight).toEqual({ state: "used", value: "completed-in-flight" });
    expect(Buffer.from(lentCopy!).equals(Buffer.alloc(32))).toBe(true);

    const unregistered = await revokingWorktree;
    expect(unregistered).toEqual({
      erasureStatus: "logical-revocation",
      logicalRevocation: true,
      verifiedCryptographicErasure: false,
      reason: "unregistered",
      revoked: [sealed.get(staged)!.envelope.keyRef, sealed.get(unstaged)!.envelope.keyRef].sort(),
      drainedLoans: 1,
      storageOverwrite: "best-effort",
    });
    expect(await readable(staged)).toBe("denied"); expect(await readable(unstaged)).toBe("denied");
    expect(await readable(otherWorktree)).toBe("used"); expect(await readable(otherClone)).toBe("used");
    expect(holds(f.keys, sealed.get(staged)!.key)).toBe(false);
    expect(holds(f.keys, sealed.get(unstaged)!.key)).toBe(false);
    expect(await custody.provider(staged).currentKeyRef()).toEqual({ state: "unavailable", reason: "key-revoked" });
    // Fence artifact is cleaned at rest.
    expect(readdirSync(f.keys).filter((name) => !name.endsWith(".key"))).toEqual([]);

    // A later registration after revocation completes can provision a fresh key.
    const again = await custody.provision(staged);
    expect(again.predecessor).toBeNull();
    expect(again.keyRef > sealed.get(staged)!.envelope.keyRef).toBe(true);
    expect(await readable(staged)).toBe("denied");

    // Clone revocation also fences concurrent loans and provisioning and drains in-flight loans.
    const cloneLoanStarted = deferred();
    const releaseCloneLoan = deferred();
    const cloneInFlight = custody.withKey(otherWorktree, sealed.get(otherWorktree)!.envelope.keyRef, async () => {
      cloneLoanStarted.resolve();
      await releaseCloneLoan.promise;
      return "done";
    });
    await cloneLoanStarted.promise;

    const revokingClone = custody.revokeClone({ tenant: staged.tenant, clone: staged.clone });
    await delay(25);
    await expect(custody.provision(otherWorktree)).rejects.toMatchObject({ code: "custody_fenced" });
    await expect(custody.provision(staged)).rejects.toMatchObject({ code: "custody_fenced" });
    expect(await custody.withKey(otherWorktree, sealed.get(otherWorktree)!.envelope.keyRef, () => "nope"))
      .toEqual({ state: "denied", reason: "custody-fenced" });
    expect(await readable(otherClone)).toBe("used");

    releaseCloneLoan.resolve();
    await cloneInFlight;
    const revoked = await revokingClone;
    expect(revoked).toEqual({
      erasureStatus: "logical-revocation",
      logicalRevocation: true,
      verifiedCryptographicErasure: false,
      reason: "clone-revoked",
      revoked: [again.keyRef, sealed.get(otherWorktree)!.envelope.keyRef].sort(),
      drainedLoans: 1,
      storageOverwrite: "best-effort",
    });
    expect(await readable(otherWorktree)).toBe("denied");
    expect(await readable(otherClone)).toBe("used");

    // A scope that never existed in custody is reported as unverified-absent, not destroyed.
    expect(await custody.revokeWorktree({ tenant: "local:owner", clone: "clone:fixture", worktree: "wt:never-registered" }))
      .toEqual({
        erasureStatus: "unverified-absent",
        logicalRevocation: false,
        verifiedCryptographicErasure: false,
        reason: "unregistered",
        revoked: [],
        drainedLoans: 0,
        storageOverwrite: "none",
      });

    // If an in-flight loan exceeds drainTimeoutMs, revocation refuses to report completion.
    const shortDrain = createLiveKeyCustody({ ...f.options, drainTimeoutMs: 60 });
    const stuckStarted = deferred();
    const releaseStuck = deferred();
    const stuckLoan = shortDrain.withKey(otherClone, sealed.get(otherClone)!.envelope.keyRef, async () => {
      stuckStarted.resolve();
      await releaseStuck.promise;
      return "late";
    });
    await stuckStarted.promise;
    try {
      await expect(shortDrain.revoke(otherClone, sealed.get(otherClone)!.envelope.keyRef))
        .rejects.toMatchObject({ code: "revocation_drain_timeout" });
      expect(await shortDrain.withKey(otherClone, sealed.get(otherClone)!.envelope.keyRef, () => "nope"))
        .toEqual({ state: "denied", reason: "custody-fenced" });
    } finally {
      releaseStuck.resolve();
      await stuckLoan;
    }

    // Interrupted worktree revocation (durable fence left on disk by a crashed revoker) fails closed until completed.
    const durable = fixture();
    await durable.custody.provision(staged);
    const sealedDurable = await seal(durable.custody, staged, PLAINTEXT);
    writeFileSync(join(durable.keys, "custody.fence"), JSON.stringify({
      v: 1,
      fences: [{ token: "crash-fixture", kind: "worktree", tenant: staged.tenant, clone: staged.clone, worktree: staged.worktree }],
    }) + "\n", { mode: 0o600 });
    const afterCrash = createLiveKeyCustody(durable.options);
    expect(await afterCrash.withKey(staged, sealedDurable.envelope.keyRef, () => "nope"))
      .toEqual({ state: "denied", reason: "custody-fenced" });
    expect(await afterCrash.provider(staged).currentKeyRef()).toEqual({ state: "unavailable", reason: "key-revoked" });
    await expect(afterCrash.provision(staged)).rejects.toMatchObject({ code: "custody_fenced" });
    const completed = await afterCrash.revokeWorktree(staged);
    expect(completed.erasureStatus).toBe("logical-revocation");
    expect(completed.revoked).toEqual([sealedDurable.envelope.keyRef]);
    expect(readdirSync(durable.keys).filter((name) => !name.endsWith(".key"))).toEqual([]);
  });

  it("recovers orphan temp and retiring files from interrupted publish writes without damaging live keys", async () => {
    const f = fixture(); const { custody } = f;
    await custody.provision(staged);
    const sealedOne = await seal(custody, staged, PLAINTEXT);
    const liveFile = files(f.keys).find((file) => file.endsWith(".key"))!;
    const liveName = liveFile.slice(f.keys.length + 1, -4);

    // Case A: crash BEFORE renameSync — `.retiring` shares the live `.key` inode, plus an orphan `.tmp`.
    const preRenameRetiring = join(f.keys, `${liveName}.pre-rename.retiring`);
    const preRenameTmp = join(f.keys, `${liveName}.pre-rename.tmp`);
    linkSync(liveFile, preRenameRetiring);
    writeFileSync(preRenameTmp, Buffer.from("FIXTURE-ORPHAN-TMP-BYTES"), { mode: 0o600 });
    const tmpObserver = join(f.root, "tmp-observer");
    linkSync(preRenameTmp, tmpObserver);

    const recoveredA = createLiveKeyCustody(f.options);
    expect(existsSync(preRenameRetiring)).toBe(false);
    expect(existsSync(preRenameTmp)).toBe(false);
    // Orphan `.tmp` bytes were overwritten before unlink.
    expect(readFileSync(tmpObserver).equals(Buffer.alloc(readFileSync(tmpObserver).length))).toBe(true);
    // Live `.key` was NOT scrubbed because `.retiring` shared its inode!
    expect(await open(recoveredA, staged, sealedOne.envelope)).toEqual({ result: { state: "used", value: PLAINTEXT }, calls: 1 });

    // Case B: crash AFTER renameSync before scrub — `.retiring` points to a superseded inode distinct from live `.key`.
    const postRenameRetiring = join(f.keys, `${liveName}.post-rename.retiring`);
    const supersededBytes = Buffer.from("FIXTURE-SUPERSEDED-KEY-BYTES-0123456789");
    writeFileSync(postRenameRetiring, supersededBytes, { mode: 0o600 });
    const retiringObserver = join(f.root, "retiring-observer");
    linkSync(postRenameRetiring, retiringObserver);

    const recoveredB = createLiveKeyCustody(f.options);
    expect(existsSync(postRenameRetiring)).toBe(false);
    // Superseded inode was best-effort overwritten with zeros before unlink!
    expect(readFileSync(retiringObserver).equals(Buffer.alloc(supersededBytes.length))).toBe(true);
    expect(await open(recoveredB, staged, sealedOne.envelope)).toEqual({ result: { state: "used", value: PLAINTEXT }, calls: 1 });

    // Case C: when a live writer holds `custody.lock`, opening custody does NOT remove its active `.tmp`.
    const lock = join(f.keys, "custody.lock");
    const activeTmp = join(f.keys, `${liveName}.active.tmp`);
    writeFileSync(lock, JSON.stringify({ v: 1, pid: process.pid, token: "active-writer" }) + "\n", { mode: 0o600 });
    writeFileSync(activeTmp, Buffer.from("FIXTURE-ACTIVE-WRITER-TMP"), { mode: 0o600 });
    createLiveKeyCustody(f.options);
    expect(existsSync(activeTmp)).toBe(true);
    // Once the lock becomes stale, the next mutation takes over and scrubs+removes the orphan `.tmp`.
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, old, old);
    expect((await custody.provision(unstaged)).keyRef).toMatch(STRICT_KEY_REF);
    expect(readdirSync(f.keys).filter((name) => !name.endsWith(".key"))).toEqual([]);
  });

  it("serializes mutations across concurrent handles and OS processes using the custody file lock", async () => {
    const f = fixture({ lockTimeoutMs: 25_000 });
    const second = createLiveKeyCustody(f.options);

    // Four concurrent in-process provisions on one binding: exactly 2 succeed (cap), 2 fail with key_capacity_reached.
    const inProc = await Promise.allSettled([
      f.custody.provision(staged),
      second.provision(staged),
      f.custody.provision(staged),
      second.provision(staged),
    ]);
    const inProcOk = inProc.filter((r): r is PromiseFulfilledResult<{ keyRef: string; generation: number; predecessor: string | null }> => r.status === "fulfilled");
    const inProcErr = inProc.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(inProcOk).toHaveLength(2);
    expect(new Set(inProcOk.map((r) => r.value.keyRef)).size).toBe(2);
    expect(inProcErr).toHaveLength(2);
    for (const err of inProcErr) expect(err.reason).toMatchObject({ code: "key_capacity_reached" });
    expect(readdirSync(f.keys).filter((name) => !name.endsWith(".key"))).toEqual([]);

    // Four concurrent OS child processes provisioning `unstaged`: file lock serializes them across processes.
    const multiProc = await Promise.all([
      spawnChildProvision(f.root, f.options, unstaged),
      spawnChildProvision(f.root, f.options, unstaged),
      spawnChildProvision(f.root, f.options, unstaged),
      spawnChildProvision(f.root, f.options, unstaged),
    ]);
    const procOk = multiProc.filter((r) => r.ok);
    const procErr = multiProc.filter((r) => !r.ok);
    expect(procOk).toHaveLength(2);
    expect(new Set(procOk.map((r) => r.keyRef)).size).toBe(2);
    expect(procErr).toHaveLength(2);
    for (const err of procErr) expect(err.code).toBe("key_capacity_reached");
    expect(readdirSync(f.keys).filter((name) => !name.endsWith(".key"))).toEqual([]);

    // Held file lock refuses writers with custody_busy, never blocks readers, and yields once stale.
    const busyFixture = fixture({ lockTimeoutMs: 120 });
    await busyFixture.custody.provision(staged);
    const lock = join(busyFixture.keys, "custody.lock");
    writeFileSync(lock, JSON.stringify({ v: 1, pid: process.pid, token: "held-by-fixture" }) + "\n", { mode: 0o600 });
    await expect(busyFixture.custody.provision(staged)).rejects.toMatchObject({ code: "custody_busy" });
    await expect(busyFixture.custody.revokeWorktree(staged)).rejects.toMatchObject({ code: "custody_busy" });
    expect((await busyFixture.custody.provider(staged).currentKeyRef()).state).toBe("available");

    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, old, old);
    expect((await busyFixture.custody.provision(staged)).keyRef).toMatch(STRICT_KEY_REF);
    expect(existsSync(lock)).toBe(false);
  });

  it("enforces Linux-only platform boundary and verifies owner, permissions, file types, symlinks, and safe paths", async () => {
    const f = fixture();
    const at = (root: string, extra: Partial<LiveKeyCustodyOptions> = {}) =>
      code(() => createLiveKeyCustody({ ...f.options, root, ...extra }));

    // Unsupported platforms fail closed immediately before creating any directory.
    const winRoot = join(f.root, "win-keys");
    withProperty(process, "platform", "win32", () => {
      expect(at(winRoot)).toBe("unsupported_platform");
    });
    expect(existsSync(winRoot)).toBe(false);

    const macRoot = join(f.root, "mac-keys");
    withProperty(process, "platform", "darwin", () => {
      expect(at(macRoot)).toBe("unsupported_platform");
    });
    expect(existsSync(macRoot)).toBe(false);

    // Overlap and safe path validation at the custody boundary.
    expect(at(f.database)).toBe("custody_overlap");
    expect(at(join(f.database, "keys"))).toBe("custody_overlap");
    expect(at(join(f.database, "backup", "keys"))).toBe("custody_overlap");
    expect(at(f.root)).toBe("custody_overlap"); // database sits inside the requested root
    expect(at(join(f.worktree, ".keys"))).toBe("custody_overlap");
    expect(at(join(f.root, "elsewhere"), { databaseRoots: [] })).toBe("database_roots_required");
    expect(at("relative/keys")).toBe("invalid_root");
    expect(at("/")).toBe("invalid_root");
    expect(at(join(f.root, "bad\0path"))).toBe("invalid_root");
    expect(at(join(f.root, "bad\npath"))).toBe("invalid_root");
    expect(at(`${f.root}/a/../escape`)).toBe("invalid_root");
    expect(existsSync(join(f.database, "keys"))).toBe(false);
    expect(existsSync(join(f.worktree, ".keys"))).toBe(false);

    // Later-declared paths checked against the same rules.
    expect(code(() => f.custody.assertSeparate(f.root))).toBe("custody_overlap");
    expect(code(() => f.custody.assertSeparate(join(f.keys, "nested")))).toBe("custody_overlap");
    expect(code(() => f.custody.assertSeparate(`${f.root}/x/../y`))).toBe("invalid_root");
    expect(code(() => f.custody.assertSeparate(join(f.root, "another-worktree")))).toBe("accepted");

    // Symlinks (including dangling symlinks) cannot hide an overlap or stand for the custody root.
    symlinkSync(f.database, join(f.root, "link-to-db"));
    expect(at(join(f.root, "link-to-db", "keys"))).toBe("custody_overlap");
    symlinkSync(join(f.database, "nonexistent-subdir"), join(f.root, "dangling-to-db"));
    expect(at(join(f.root, "dangling-to-db", "keys"))).toBe("custody_overlap");
    symlinkSync(f.keys, join(f.root, "link-to-keys"));
    expect(at(join(f.root, "link-to-keys"))).toBe("insecure_root");
    symlinkSync(join(f.root, "missing-target"), join(f.root, "dangling-root"));
    expect(at(join(f.root, "dangling-root"))).toBe("insecure_root");

    // Non-directory at root path is rejected.
    const regularAtRoot = join(f.root, "file-not-dir");
    writeFileSync(regularAtRoot, "not-a-dir", { mode: 0o600 });
    expect(at(regularAtRoot)).toBe("insecure_root");

    // Root directory permissions and ownership checks.
    const openDir = join(f.root, "open-keys"); mkdirSync(openDir, { mode: 0o755 }); chmodSync(openDir, 0o755);
    expect(at(openDir)).toBe("insecure_root");
    const groupDir = join(f.root, "group-keys"); mkdirSync(groupDir, { mode: 0o770 }); chmodSync(groupDir, 0o770);
    expect(at(groupDir)).toBe("insecure_root");

    const realUid = process.getuid!();
    withProperty(process, "getuid", () => realUid + 1, () => {
      expect(at(f.keys)).toBe("insecure_root");
    });

    // File type, symlink, permissions and owner checks for entries INSIDE custody root.
    await f.custody.provision(staged);
    const sealed = await seal(f.custody, staged, PLAINTEXT);
    const keyFile = files(f.keys).find((file) => file.endsWith(".key"))!;

    // Loose file permissions on a key file fail closed on open, read, and mutation.
    chmodSync(keyFile, 0o644);
    expect(at(f.keys)).toBe("insecure_root");
    expect(await f.custody.provider(staged).currentKeyRef()).toEqual({ state: "unavailable", reason: "custody-unreadable" });
    expect(await open(f.custody, staged, sealed.envelope)).toEqual({ result: { state: "denied", reason: "custody-unreadable" }, calls: 0 });
    await expect(f.custody.provision(staged)).rejects.toMatchObject({ code: "insecure_root" });
    await expect(f.custody.revoke(staged, sealed.envelope.keyRef)).rejects.toMatchObject({ code: "insecure_root" });
    chmodSync(keyFile, 0o600);

    // Unexpected subdirectory inside custody root fails closed.
    const nestedDir = join(f.keys, "unexpected-dir");
    mkdirSync(nestedDir, { mode: 0o700 });
    expect(at(f.keys)).toBe("insecure_root");
    rmSync(nestedDir, { recursive: true });

    // Symlink placed inside custody root (e.g. replacing a key file or lock file) fails closed.
    const outsideTarget = join(f.root, "outside-target");
    writeFileSync(outsideTarget, readFileSync(keyFile), { mode: 0o600 });
    rmSync(keyFile);
    symlinkSync(outsideTarget, keyFile);
    expect(at(f.keys)).toBe("insecure_root");
    expect(await open(f.custody, staged, sealed.envelope)).toEqual({ result: { state: "denied", reason: "custody-unreadable" }, calls: 0 });
    await expect(f.custody.provision(staged)).rejects.toMatchObject({ code: "insecure_root" });
    rmSync(keyFile);

    // Symlink at custody.lock fails closed.
    const lockLink = join(f.keys, "custody.lock");
    symlinkSync(outsideTarget, lockLink);
    expect(at(f.keys)).toBe("insecure_root");
    await expect(f.custody.provision(unstaged)).rejects.toMatchObject({ code: "insecure_root" });
    rmSync(lockLink);
  });

  it("denies a reference presented under another scope, a malformed reference and a malformed binding", async () => {
    const { custody } = fixture();
    const minted = await custody.provision(staged); await custody.provision(otherWorktree);
    let calls = 0; const use = () => { calls += 1; return "used"; };
    expect(await custody.withKey(otherWorktree, minted.keyRef, use)).toEqual({ state: "denied", reason: "key-scope-mismatch" });
    expect(await custody.withKey(unstaged, minted.keyRef, use)).toEqual({ state: "denied", reason: "key-scope-mismatch" });
    for (const bad of ["", "lk1", `${minted.keyRef}0`, minted.keyRef.toUpperCase(), `../${minted.keyRef}`, "lk2." + minted.keyRef.slice(4)]) {
      expect(await custody.withKey(staged, bad, use)).toEqual({ state: "denied", reason: "invalid-key-ref" });
    }
    expect(await custody.withKey(staged, 7 as unknown as string, use)).toEqual({ state: "denied", reason: "invalid-key-ref" });
    expect(calls).toBe(0);
    await expect(custody.revoke(otherWorktree, minted.keyRef)).rejects.toMatchObject({ code: "key_scope_mismatch" });
    for (const bad of [{ ...staged, slot: "" }, { ...staged, worktree: "../escape" }, { ...staged, tenant: 3 }, null]) {
      await expect(custody.provision(bad as unknown as LiveKeyBinding)).rejects.toMatchObject({ code: "invalid_binding" });
      expect(() => custody.provider(bad as unknown as LiveKeyBinding)).toThrow(LiveKeyCustodyError);
    }
  });

  it("lends a zeroed-after-use copy and keeps key material and local paths out of receipts, statuses and errors", async () => {
    const f = fixture(); const { custody } = f;
    const minted = await custody.provision(staged);
    let lent: Uint8Array | undefined; let copy = Buffer.alloc(0);
    const used = await custody.withKey(staged, minted.keyRef, async (key) => { lent = key; copy = Buffer.from(key); await Promise.resolve(); return key.length; });
    expect(used).toEqual({ state: "used", value: 32 });
    expect(Buffer.from(lent!).equals(Buffer.alloc(32))).toBe(true);
    expect(copy.equals(Buffer.alloc(32))).toBe(false);
    // A caller mutating its loan does not reach the custody copy.
    await custody.withKey(staged, minted.keyRef, (key) => { key.fill(0xff); });
    expect((await custody.withKey(staged, minted.keyRef, (key) => Buffer.from(key).equals(copy)))).toEqual({ state: "used", value: true });
    // A failing use still gets its loan zeroed, and its error is the caller's own.
    let failed: Uint8Array | undefined;
    await expect(custody.withKey(staged, minted.keyRef, (key) => { failed = key; throw new Error("fixture-use-failure"); })).rejects.toThrow("fixture-use-failure");
    expect(Buffer.from(failed!).equals(Buffer.alloc(32))).toBe(true);

    const surfaces = JSON.stringify([
      minted, await custody.provision(staged), await custody.provider(staged).currentKeyRef(),
      await custody.revoke(staged, minted.keyRef), await custody.revokeWorktree(staged), custody.custodyManifest(),
    ]);
    for (const encoding of ["hex", "base64"] as const) expect(surfaces).not.toContain(copy.toString(encoding));
    const refused = await custody.provision({ ...staged, slot: "has space" }).catch((error: Error) => error);
    expect(String((refused as Error).message)).toBe("invalid_binding");
    expect(String((refused as Error).message)).not.toContain(f.keys);
  });

  it("fails closed on corrupt or unreadable key state and never treats it as proof of destruction", async () => {
    const f = fixture(); const { custody } = f;
    const minted = await custody.provision(staged); await custody.provision(otherWorktree);
    const sealed = await seal(custody, staged, PLAINTEXT);
    const target = files(f.keys).find((file) => readFileSync(file).includes(sealed.key))!;
    for (const corrupt of [Buffer.from("not a key state"), readFileSync(target).subarray(0, readFileSync(target).length - 1), Buffer.alloc(0)]) {
      writeFileSync(target, corrupt);
      expect(await custody.provider(staged).currentKeyRef()).toEqual({ state: "unavailable", reason: "custody-unreadable" });
      expect(await open(custody, staged, sealed.envelope)).toEqual({ result: { state: "denied", reason: "custody-unreadable" }, calls: 0 });
    }
    await expect(custody.provision(staged)).rejects.toMatchObject({ code: "custody_corrupt" });
    await expect(custody.revoke(staged, minted.keyRef)).rejects.toMatchObject({ code: "custody_corrupt" });
    // Scope revocation MUST fail closed on unattributable/corrupt state rather than silently deleting it and claiming destruction.
    await expect(custody.revokeWorktree({ tenant: "local:owner", clone: "clone:fixture", worktree: "wt:unrelated" }))
      .rejects.toMatchObject({ code: "custody_corrupt" });
    await expect(custody.revokeClone({ tenant: "local:owner", clone: "clone:fixture" }))
      .rejects.toMatchObject({ code: "custody_corrupt" });
    expect(existsSync(target)).toBe(true);
    expect((await custody.provider(otherWorktree).currentKeyRef()).state).toBe("available");
  });
});
