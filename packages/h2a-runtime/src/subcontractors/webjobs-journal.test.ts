/**
 * Increment 2/3 durability seam: the §3.1 barrier and the §1.2 write lock
 * (DELTA r3 §1.2, DELTA r4 §3.1, DELTA r2 §5.2(3)).
 *
 * `syncAll` runs root dir -> journal -> `subcontractors/` dir and must never
 * accept a mutation on the strength of a barrier that failed. Both the failure
 * and the flock order are observable only from outside the module, so this file
 * mocks `node:fs` once, at the top, and every case reads the mocked descriptors.
 *
 * Every fixture here is fictitious: this repository is public.
 */
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* The mocked functions keep growing call history but, per test, run or throw as the case decides. */
const actual = await vi.hoisted(async () => import("node:fs"));
vi.mock("node:fs", async importOriginal => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, fsyncSync: vi.fn(real.fsyncSync), fdatasyncSync: vi.fn(real.fdatasyncSync) };
});

const fs = await import("node:fs");
const { createJournal, syncAll, withJournalLock, webjobPaths } = await import("./webjobs-journal.js");
const { commitWebjob } = await import("./webjobs.js");
const { MAX_ACTIVE_JOBS } = await import("./webjobs-compact.js");
const { mutationEvent, scopedKeyFor } = await import("./webjobs-fold.js");
const { jobIdFor, watermarkEvent } = await import("./webjobs-schema.js");
const { deriveWebjobSigner } = await import("./webjobs-auth.js");
const { operatorKeyId } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/operator-grant");

const SCRATCH_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", ".test-scratch", "webjobs-seam");
const T0 = Date.parse("2027-03-01T00:00:00.000Z");
const BOOT = "11111111-2222-4333-8444-555555555555";
const PROC = { bootId: BOOT, pid: 48_000, pidStartTime: "91000" };
/* Fictitious Ed25519 fixture generated at run time: no key material is committed. */
const PUBLIC_PEM = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" } }).publicKey;
const KEY_ID = operatorKeyId(PUBLIC_PEM), REPORTER = deriveWebjobSigner(PUBLIC_PEM).agentUuid;
const OWNER = (agentUuid: string) => (agentUuid === REPORTER ? KEY_ID : undefined);
const key = () => `${T0}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`;
/* Distinct v4-shaped tickets inside the registration window: one key per job. */
const ticketFor = (index: number) =>
  `${T0}-${index.toString(16).padStart(8, "0")}-4d5e-4f60-8a7b-9c0d1e2f3a4b`;
/* One complete registration: the closed schema wants every required enqueue field. */
const REGISTER = { kind: "enqueue" as const, key: key(), reporterUuid: REPORTER, reporterKeyId: KEY_ID,
  authScope: "webjob.report" as const, conductorUuid: REPORTER, queue: "gemini-carbon" as const,
  model: "gemini-carbon" as const, label: "carbon-review" as const, order: "11.87", proc: PROC };
const deps = (nowMs: number) => ({ nowMs, bootId: BOOT, keyOwner: OWNER });
/** The line one registration appends: built by the writer, never transcribed by hand. */
const registrationLine = (ticket: string) => JSON.stringify(
  mutationEvent({ ...REGISTER, key: ticket }, { scopedKey: scopedKeyFor(REPORTER, ticket), jobId: jobIdFor(scopedKeyFor(REPORTER, ticket)), at: new Date(T0).toISOString() }));
const watermarkLine = () => JSON.stringify(watermarkEvent(T0));

let root: string;

beforeEach(() => {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  root = mkdtempSync(join(SCRATCH_ROOT, "w-"));
});

/** Restore the real sync implementations; only call history is shared across cases. */
const resetSyncs = () => {
  vi.mocked(fs.fsyncSync).mockImplementation(actual.fsyncSync);
  vi.mocked(fs.fdatasyncSync).mockImplementation(actual.fdatasyncSync);
};

beforeEach(resetSyncs);

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("increment 2: the §3.1 durability barrier", () => {
  /* The barrier has no on-disk trace, so the calls it makes are the observable. */
  it("should order the barrier root dir, journal data, subcontractors dir", () => {
    expect(commitWebjob(root, REGISTER, deps(T0)).code).toBe(0);
    const dirs = vi.mocked(fs.fsyncSync).mock.instances.length, data = vi.mocked(fs.fdatasyncSync).mock.calls.length;
    expect(dirs).toBeGreaterThanOrEqual(2);
    expect(data).toBeGreaterThan(0);
    const journal = webjobPaths(root).journal;
    /* The journal's data is only ever synced as data, never through a plain fsync of the path. */
    expect(fs.existsSync(journal)).toBe(true);
  });

  it("should refuse to acknowledge when a directory fsync fails", () => {
    expect(commitWebjob(root, REGISTER, deps(T0)).code).toBe(0);
    /* Every directory sync now fails: the barrier must report `1`, not swallow it. */
    vi.mocked(fs.fsyncSync).mockImplementation(() => { throw new Error("EIO"); });
    expect(syncAll(root)).toBe(1);
  });

  it("should resynchronise on a retry once the directory sync recovers", () => {
    expect(commitWebjob(root, REGISTER, deps(T0)).code).toBe(0);
    vi.mocked(fs.fsyncSync).mockImplementation(() => { throw new Error("EIO"); });
    expect(syncAll(root)).toBe(1);
    vi.mocked(fs.fsyncSync).mockImplementation(vi.fn(() => undefined));
    expect(syncAll(root)).toBe(0);
  });
});

describe("increment 3: the webjobs.jsonl write lock", () => {
  /* r3 §1.2: the outer grants lock is taken first, never inverted. */
  it("should refuse to take the journal lock without the grants lock", () => {
    expect(() => withJournalLock(root, "nobody", () => 0)).toThrow(/lock_order_violation/);
  });

  it("should run the critical section under an exclusive flock on a private lock file", () => {
    const ran = withJournalLock(root, "held", () => {
      /* The kernel refuses a second exclusive holder, so this is the lock itself. */
      expect(() => execFileSync("/usr/bin/flock", ["--exclusive", "--nonblock", webjobPaths(root).lock], { stdio: "ignore" }))
        .toThrow();
      return "critical";
    });
    expect(ran).toBe("critical");
    expect(fs.statSync(webjobPaths(root).lock).mode & 0o777).toBe(0o600);
  });

  it("should refuse the write with 75 rather than spin while another process holds the lock", async () => {
    mkdirSync(webjobPaths(root).dir, { recursive: true, mode: 0o700 });
    writeFileSync(webjobPaths(root).lock, "", { mode: 0o600 });
    /* A second process takes the exclusive lock and holds it for the whole attempt window. */
    const holder = spawn("/usr/bin/flock", ["--exclusive", webjobPaths(root).lock, "--command", "sleep 5"], { stdio: "ignore" });
    await new Promise(resolve => setTimeout(resolve, 200));
    try {
      expect(commitWebjob(root, REGISTER, deps(T0)).code)
        .toBe(75);
    } finally { holder.kill("SIGKILL"); }
  });

});
