/** L4b-H (plan/09 row 22, LIVE §10): host key custody for the latest local
 * content. Every key, plaintext and identifier below is a synthetic fixture.
 * The sealing helpers stand in for the storage seat: the envelope and its
 * algorithm belong to cluster-mesh, custody and revocation belong to h2a.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LiveKeyCustodyError, createLiveKeyCustody,
  type LiveKeyBinding, type LiveKeyCustody,
} from "./live-key-provider.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

// The neutral charset of a key reference (engram-live `isStrictKeyRef`).
const STRICT_KEY_REF = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const PLAINTEXT = "FIXTURE-UNCOMMITTED-LINE synthetic local content, not a secret";
const posix = process.platform !== "win32";

const staged: LiveKeyBinding = { tenant: "local:owner", clone: "clone:fixture", worktree: "wt:main", slot: "index.staged" };
const unstaged: LiveKeyBinding = { ...staged, slot: "working-tree.unstaged" };
const otherWorktree: LiveKeyBinding = { ...staged, worktree: "wt:job-1" };
const otherClone: LiveKeyBinding = { ...staged, clone: "clone:other" };

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "h2a-live-keys-"))); roots.push(root);
  const database = join(root, "db"); const worktree = join(root, "worktree"); const keys = join(root, "keys");
  mkdirSync(join(database, "backup"), { recursive: true }); mkdirSync(worktree);
  const options = { root: keys, databaseRoots: [database], observedRoots: [worktree], lockTimeoutMs: 150 };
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

describe("L4b-H local key provider", () => {
  it("keys remain outside the database and missing or revoked keys deny decryption", async () => {
    const f = fixture(); const { custody } = f;
    expect(await custody.provider(staged).currentKeyRef()).toEqual({ state: "unavailable", reason: "key-not-provisioned" });

    const minted = await custody.provision(staged);
    const status = await custody.provider(staged).currentKeyRef();
    expect(status).toEqual({ state: "available", keyRef: minted.keyRef });
    expect(minted.keyRef).toMatch(STRICT_KEY_REF);

    // Custody: the database holds the reference and the ciphertext only.
    const first = await seal(custody, staged, PLAINTEXT); persist(f.database, first.envelope);
    expect(first.key).toHaveLength(32);
    expect(holds(f.keys, first.key)).toBe(true); // positive control of the scan
    expect(holds(f.database, first.key)).toBe(false);
    expect(holds(f.database, Buffer.from(PLAINTEXT))).toBe(false);
    expect(readFileSync(join(f.database, "live.sqlite"), "utf8")).toContain(minted.keyRef);
    expect(files(f.keys).every((file) => file.endsWith(".key"))).toBe(true);
    if (posix) {
      expect(lstatSync(f.keys).mode & 0o777).toBe(0o700);
      for (const file of files(f.keys)) expect(lstatSync(file).mode & 0o777).toBe(0o600);
    }
    expect(custody.custodyManifest()).toEqual({ keyDirectory: f.keys, keyFileSuffix: ".key", databaseBackup: "excluded" });
    expect(await open(custody, staged, first.envelope)).toEqual({ result: { state: "used", value: PLAINTEXT }, calls: 1 });

    // Missing key: the row survives, its key file does not.
    await custody.provision(unstaged);
    const lost = await seal(custody, unstaged, PLAINTEXT); persist(f.database, lost.envelope);
    for (const file of files(f.keys)) if (readFileSync(file).includes(lost.key)) rmSync(file);
    expect(await open(custody, unstaged, lost.envelope)).toEqual({ result: { state: "denied", reason: "key-missing" }, calls: 0 });
    expect(await custody.provider(unstaged).currentKeyRef()).toEqual({ state: "unavailable", reason: "key-not-provisioned" });
    // Nothing is left to revoke, and a new key never answers to the lost reference.
    expect(await custody.revoke(unstaged, lost.envelope.keyRef)).toEqual({ revokedDecryptability: true, reason: "superseded", destroyed: [] });
    expect((await custody.provision(unstaged)).keyRef).not.toBe(lost.envelope.keyRef);
    expect(await open(custody, unstaged, lost.envelope)).toEqual({ result: { state: "denied", reason: "key-missing" }, calls: 0 });

    // Missing custody: the same database restored next to an empty key directory.
    const restored = createLiveKeyCustody({ ...f.options, root: join(f.root, "keys-of-another-host") });
    expect(await open(restored, staged, first.envelope)).toEqual({ result: { state: "denied", reason: "key-missing" }, calls: 0 });
    expect((await restored.provision(staged)).keyRef).not.toBe(minted.keyRef);
    expect(await open(restored, staged, first.envelope)).toEqual({ result: { state: "denied", reason: "key-missing" }, calls: 0 });
    expect(await restored.revoke(staged, minted.keyRef)).toEqual({ revokedDecryptability: true, reason: "superseded", destroyed: [] });
    expect((await restored.provider(staged).currentKeyRef()).state).toBe("available");

    // Revoked key: destroyed in custody while the ciphertext remains in the database.
    expect(await custody.revoke(staged, minted.keyRef)).toEqual({ revokedDecryptability: true, reason: "superseded", destroyed: [minted.keyRef] });
    expect(await open(custody, staged, first.envelope)).toEqual({ result: { state: "denied", reason: "key-revoked" }, calls: 0 });
    expect(await custody.provider(staged).currentKeyRef()).toEqual({ state: "unavailable", reason: "key-revoked" });
    expect(holds(f.keys, first.key)).toBe(false);
    expect(readFileSync(join(f.database, "live.sqlite-wal"), "utf8")).toContain(first.envelope.ciphertext);
    // A second handle on the same directory (a restart) reads the same revocation.
    expect(await open(createLiveKeyCustody(f.options), staged, first.envelope)).toEqual({ result: { state: "denied", reason: "key-revoked" }, calls: 0 });
    // Revoking again stays true and destroys nothing more.
    expect(await custody.revoke(staged, minted.keyRef)).toEqual({ revokedDecryptability: true, reason: "superseded", destroyed: [] });
  });

  it("refuses a key directory that overlaps a database or an observed worktree", () => {
    const f = fixture();
    const at = (root: string, extra: object = {}) => code(() => createLiveKeyCustody({ ...f.options, root, ...extra }));
    expect(at(f.database)).toBe("custody_overlap");
    expect(at(join(f.database, "keys"))).toBe("custody_overlap");
    expect(at(join(f.database, "backup", "keys"))).toBe("custody_overlap");
    expect(at(f.root)).toBe("custody_overlap"); // the database would sit inside the key directory
    expect(at(join(f.worktree, ".keys"))).toBe("custody_overlap");
    expect(at(join(f.root, "elsewhere"), { databaseRoots: [] })).toBe("database_roots_required");
    expect(at("relative/keys")).toBe("invalid_root");
    // Nothing was created inside the refused locations.
    expect(existsSync(join(f.database, "keys"))).toBe(false);
    expect(existsSync(join(f.worktree, ".keys"))).toBe(false);

    // A worktree declared later is checked against the same rule.
    expect(code(() => f.custody.assertSeparate(f.root))).toBe("custody_overlap");
    expect(code(() => f.custody.assertSeparate(join(f.keys, "nested")))).toBe("custody_overlap");
    expect(code(() => f.custody.assertSeparate(join(f.root, "another-worktree")))).toBe("accepted");

    if (posix) {
      // A symbolic link cannot relocate the directory into the database.
      symlinkSync(f.database, join(f.root, "link-to-db"));
      expect(at(join(f.root, "link-to-db", "keys"))).toBe("custody_overlap");
      symlinkSync(f.keys, join(f.root, "link-to-keys"));
      expect(at(join(f.root, "link-to-keys"))).toBe("insecure_root");
      // A directory readable by group or others is not a custody.
      const open = join(f.root, "open-keys"); mkdirSync(open, { mode: 0o755 }); chmodSync(open, 0o755);
      expect(at(open)).toBe("insecure_root");
    }
  });

  it("holds the current key and one predecessor at most and never mints a reference twice", async () => {
    const f = fixture(); const { custody } = f;
    const one = await custody.provision(staged);
    const sealedOne = await seal(custody, staged, PLAINTEXT);
    const two = await custody.provision(staged);
    expect(two).toEqual({ keyRef: two.keyRef, predecessor: one.keyRef, destroyed: [] });
    expect(two.keyRef).not.toBe(one.keyRef);
    expect((await custody.provider(staged).currentKeyRef())).toEqual({ state: "available", keyRef: two.keyRef });
    // Until the replacement commits, the superseded payload stays readable.
    expect((await open(custody, staged, sealedOne.envelope)).result).toEqual({ state: "used", value: PLAINTEXT });

    // A third key evicts the oldest: no decryptable history accumulates.
    const sealedTwo = await seal(custody, staged, PLAINTEXT);
    const three = await custody.provision(staged);
    expect(three).toEqual({ keyRef: three.keyRef, predecessor: two.keyRef, destroyed: [one.keyRef] });
    expect((await open(custody, staged, sealedOne.envelope)).result).toEqual({ state: "denied", reason: "key-revoked" });
    expect(holds(f.keys, sealedOne.key)).toBe(false);
    expect((await open(custody, staged, sealedTwo.envelope)).result).toEqual({ state: "used", value: PLAINTEXT });

    // The replacement committed: the superseded key is revoked, the current one survives.
    expect(await custody.revoke(staged, two.keyRef)).toEqual({ revokedDecryptability: true, reason: "superseded", destroyed: [two.keyRef] });
    expect((await open(custody, staged, sealedTwo.envelope)).result).toEqual({ state: "denied", reason: "key-revoked" });
    expect(await custody.provider(staged).currentKeyRef()).toEqual({ state: "available", keyRef: three.keyRef });

    // References are monotone across restarts and across revocations.
    await custody.revoke(staged, three.keyRef);
    const four = await createLiveKeyCustody(f.options).provision(staged);
    const refs = [one.keyRef, two.keyRef, three.keyRef, four.keyRef];
    expect(new Set(refs).size).toBe(4);
    expect([...refs].sort()).toEqual(refs);
    for (const ref of refs) expect(ref).toMatch(STRICT_KEY_REF);
    // A reference that was never minted is unknown, not revocable.
    const never = four.keyRef.replace(/\d{10}$/, "9999999999");
    expect((await custody.withKey(staged, never, () => "used")).state).toBe("denied");
    await expect(custody.revoke(staged, never)).rejects.toMatchObject({ code: "unknown_key_ref" });
  });

  it("unregister revokes one worktree and explicit clone revocation one clone, leaving other scopes readable", async () => {
    const f = fixture(); const { custody } = f;
    const sealed = new Map<LiveKeyBinding, { envelope: Envelope; key: Buffer }>();
    for (const binding of [staged, unstaged, otherWorktree, otherClone]) {
      await custody.provision(binding); sealed.set(binding, await seal(custody, binding, PLAINTEXT));
    }
    const readable = async (binding: LiveKeyBinding) => (await open(custody, binding, sealed.get(binding)!.envelope)).result.state;

    const unregistered = await custody.revokeWorktree({ tenant: staged.tenant, clone: staged.clone, worktree: staged.worktree });
    expect(unregistered).toEqual({ revokedDecryptability: true, reason: "unregistered",
      destroyed: [sealed.get(staged)!.envelope.keyRef, sealed.get(unstaged)!.envelope.keyRef].sort() });
    expect(await readable(staged)).toBe("denied"); expect(await readable(unstaged)).toBe("denied");
    expect(await readable(otherWorktree)).toBe("used"); expect(await readable(otherClone)).toBe("used");
    expect(holds(f.keys, sealed.get(staged)!.key)).toBe(false);
    expect(holds(f.keys, sealed.get(unstaged)!.key)).toBe(false);
    expect(await custody.provider(staged).currentKeyRef()).toEqual({ state: "unavailable", reason: "key-revoked" });

    // A later registration of the same root has no key until the host provisions one.
    const again = await custody.provision(staged);
    expect(again.predecessor).toBeNull();
    expect(again.keyRef > sealed.get(staged)!.envelope.keyRef).toBe(true);
    expect(await readable(staged)).toBe("denied");

    const revoked = await custody.revokeClone({ tenant: staged.tenant, clone: staged.clone });
    expect(revoked).toEqual({ revokedDecryptability: true, reason: "clone-revoked",
      destroyed: [again.keyRef, sealed.get(otherWorktree)!.envelope.keyRef].sort() });
    expect(await readable(otherWorktree)).toBe("denied");
    expect(await readable(otherClone)).toBe("used");
    // A scope that holds no key still gets a truthful receipt.
    expect(await custody.revokeWorktree({ tenant: "local:owner", clone: "clone:fixture", worktree: "wt:never-registered" }))
      .toEqual({ revokedDecryptability: true, reason: "unregistered", destroyed: [] });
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

  it("lends a zeroed-after-use copy and keeps key material out of receipts, statuses and errors", async () => {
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
  });

  it("fails closed on corrupt key state and discards it on revocation", async () => {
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
    // A scope revocation cannot attribute a corrupt state: it destroys it rather than keep doubt.
    await custody.revokeWorktree({ tenant: "local:owner", clone: "clone:fixture", worktree: "wt:unrelated" });
    expect(existsSync(target)).toBe(false);
    expect(await open(custody, staged, sealed.envelope)).toEqual({ result: { state: "denied", reason: "key-missing" }, calls: 0 });
    expect((await custody.provider(otherWorktree).currentKeyRef()).state).toBe("available");
  });

  it("serializes writers across handles, refuses a held lock and takes over a stale one", async () => {
    const f = fixture(); const second = createLiveKeyCustody(f.options);
    const minted = await Promise.all([f.custody.provision(staged), second.provision(staged), f.custody.provision(staged)]);
    expect(new Set(minted.map((receipt) => receipt.keyRef)).size).toBe(3);
    expect(readdirSync(f.keys).filter((name) => !name.endsWith(".key"))).toEqual([]);

    const lock = join(f.keys, "custody.lock"); mkdirSync(lock); writeFileSync(join(lock, "held-by-fixture"), "");
    await expect(f.custody.provision(staged)).rejects.toMatchObject({ code: "custody_busy" });
    await expect(f.custody.revokeWorktree(staged)).rejects.toMatchObject({ code: "custody_busy" });
    // Readers never wait on the writer lock.
    expect((await f.custody.provider(staged).currentKeyRef()).state).toBe("available");

    const old = new Date(Date.now() - 10 * 60_000); utimesSync(lock, old, old);
    expect((await f.custody.provision(staged)).keyRef).toMatch(STRICT_KEY_REF);
    expect(existsSync(lock)).toBe(false);

    // A crash between write and publication leaves a temporary file: a later handle
    // removes it once it is old, and leaves the recent file of a live writer alone.
    const orphan = join(f.keys, "0123.tmp"); writeFileSync(orphan, "FIXTURE-ORPHAN-KEY-BYTES");
    createLiveKeyCustody(f.options);
    expect(existsSync(orphan)).toBe(true);
    utimesSync(orphan, old, old); createLiveKeyCustody(f.options);
    expect(readdirSync(f.keys).filter((name) => !name.endsWith(".key"))).toEqual([]);
  });
});
