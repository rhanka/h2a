import assert from "node:assert/strict";
import fs from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_QUARANTINE_RETENTION,
  pruneLockQuarantines,
  withLockSync
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/locks";

function seedQuarantines(lockPath, count) {
  const created = [];
  const baseSec = Math.floor(Date.now() / 1000) - count * 10;
  for (let i = 0; i < count; i++) {
    const p = `${lockPath}.quarantine-${String(i).padStart(4, "0")}`;
    fs.writeFileSync(p, `{"i":${i}}`, { mode: 0o600 });
    fs.utimesSync(p, baseSec + i * 10, baseSec + i * 10);
    created.push(p);
  }
  return created;
}

const listRegularQuarantines = (lockPath) => {
  const dir = join(lockPath, "..");
  return fs.readdirSync(dir).filter((n) => {
    if (!n.startsWith(".lock.quarantine-")) return false;
    const st = fs.lstatSync(join(dir, n));
    return st.isFile() && !st.isSymbolicLink();
  });
};

test("R4: stale-lock recovery retains default 20 newest quarantine files and leaves non-regular entries untouched", (t) => {
  const dir = fs.mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "h2a-qret-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = join(dir, ".lock");
  const seeded = seedQuarantines(lockPath, 25);
  const sibling = join(dir, "instances.jsonl");
  fs.writeFileSync(sibling, "{}\n");
  const sym = `${lockPath}.quarantine-symlink`;
  fs.symlinkSync(sibling, sym);
  const subDir = `${lockPath}.quarantine-dir`;
  fs.mkdirSync(subDir);

  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, hostname: hostname(), startedAt: "2020-01-01T00:00:00.000Z" }));
  assert.equal(withLockSync(lockPath, () => "ok", { timeoutMs: 15_000, pollMs: 10 }), "ok");

  const remaining = listRegularQuarantines(lockPath);
  assert.equal(remaining.length, DEFAULT_QUARANTINE_RETENTION);
  for (let i = 0; i < 6; i++) assert.equal(fs.existsSync(seeded[i]), false, `oldest quarantine ${i} pruned`);
  for (let i = 6; i < 25; i++) assert.equal(fs.existsSync(seeded[i]), true, `recent quarantine ${i} kept`);
  assert.equal(fs.existsSync(sibling), true);
  assert.equal(fs.lstatSync(sym).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(subDir).isDirectory(), true);
});

test("R4: H2A_LOCK_QUARANTINE_RETENTION and maxQuarantineFiles override cap safely", (t) => {
  const dir = fs.mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "h2a-qret-env-"));
  const prev = process.env.H2A_LOCK_QUARANTINE_RETENTION;
  t.after(() => {
    if (prev === undefined) delete process.env.H2A_LOCK_QUARANTINE_RETENTION;
    else process.env.H2A_LOCK_QUARANTINE_RETENTION = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const lockPath = join(dir, ".lock");
  const seeded = seedQuarantines(lockPath, 10);
  process.env.H2A_LOCK_QUARANTINE_RETENTION = "4";
  assert.equal(pruneLockQuarantines(lockPath), 6);
  assert.equal(listRegularQuarantines(lockPath).length, 4);
  assert.equal(fs.existsSync(seeded[9]), true);
  assert.equal(fs.existsSync(seeded[5]), false);

  // Explicit option and invalid env fallback
  process.env.H2A_LOCK_QUARANTINE_RETENTION = "0";
  assert.equal(pruneLockQuarantines(lockPath, undefined), 0);
  assert.equal(pruneLockQuarantines(lockPath, 2, seeded[6]), 2);
  assert.equal(fs.existsSync(seeded[6]), true, "protected backup is never pruned");
  assert.equal(listRegularQuarantines(lockPath).length, 2);
});
