import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { scopedMkdtemp } from "@sentropic/h2a-runtime/scoped-temp";
import { readMoved } from "../../../scripts/moved-source.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

function scratchDir(prefix) {
  return scopedMkdtemp(prefix, REPO_ROOT, "journal-bounds-test");
}

function dirBytes(dir) {
  return readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
}

test("journal bounds: writes one 0600 file per process with host and population and no locks", async () => {
  const mod = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/reliability-journal");
  assert.equal(mod.JOURNAL_MAX_LINE_BYTES, 4096);
  assert.equal(mod.JOURNAL_MAX_FILE_BYTES, 1024 * 1024);
  assert.equal(mod.JOURNAL_MAX_DIR_BYTES, 10 * 1024 * 1024);

  const stateDir = scratchDir("jb-basic-");
  try {
    const journal = mod.createReliabilityJournal({
      stateDir,
      role: "bridge",
      host: "muse",
      population: "canary",
      pid: 4242,
      startTime: "999"
    });
    const written = journal.append({
      criterion: "A1",
      code: "boot_ok",
      durationMs: 120,
      count: 1
    });
    journal.close();

    assert.equal(written.host, "muse");
    assert.equal(written.population, "canary");
    assert.equal(written.role, "bridge");
    assert.equal(written.truncated, false);

    const relDir = join(stateDir, "reliability");
    assert.equal(statSync(relDir).mode & 0o777, 0o700);
    const files = readdirSync(relDir);
    assert.deepEqual(files, ["bridge-4242-999.jsonl"]);
    assert.equal(files.some((f) => f.includes("lock")), false);
    const filePath = join(relDir, files[0]);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const lines = readFileSync(filePath, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    const record = JSON.parse(lines[0]);
    assert.equal(record.host, "muse");
    assert.equal(record.population, "canary");
    assert.equal(record.role, "bridge");
    assert.equal(record.criterion, "A1");
    assert.equal(record.code, "boot_ok");
    assert.equal(record.durationMs, 120);
    assert.equal(typeof record.ts, "number");

    assert.throws(
      () => mod.createReliabilityJournal({ stateDir, role: "../evil", host: "claude" }),
      /role/i
    );
    assert.throws(
      () => mod.createReliabilityJournal({ stateDir, role: "central", population: "beta" }),
      /population/i
    );
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("journal bounds: strips sensitive fields and enforces 4 KiB atomic line cap", async () => {
  const mod = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/reliability-journal");
  const stateDir = scratchDir("jb-cap-");
  try {
    const journal = mod.createReliabilityJournal({ stateDir, role: "central", population: "fleet" });
    journal.append({
      code: "send_recorded",
      body: "SECRET_MESSAGE_BODY",
      token: "SECRET_TOKEN",
      nested: { password: "SECRET_PASSWORD", privateKey: "SECRET_KEY", ok: true },
      id: "env-1"
    });
    journal.append({
      code: "oversized_event",
      detail: "x".repeat(12_000)
    });
    journal.close();

    const relDir = join(stateDir, "reliability");
    const raw = readFileSync(join(relDir, readdirSync(relDir)[0]), "utf8");
    assert.equal(raw.includes("SECRET_"), false);
    const lines = raw.trim().split("\n");
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.ok(Buffer.byteLength(`${line}\n`, "utf8") <= 4096);
    }
    const first = JSON.parse(lines[0]);
    assert.equal(first.host, "central");
    assert.equal(first.population, "fleet");
    assert.equal(first.nested.ok, true);
    assert.equal("body" in first, false);
    assert.equal("token" in first, false);
    assert.equal("password" in first.nested, false);
    assert.equal("privateKey" in first.nested, false);

    const second = JSON.parse(lines[1]);
    assert.equal(second.truncated, true);
    assert.equal(second.code, "oversized_event");
    assert.equal(second.host, "central");
    assert.equal(second.population, "fleet");
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("journal bounds: flood rotates files and keeps directory within cap by dropping oldest", async () => {
  const mod = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/reliability-journal");
  const stateDir = scratchDir("jb-flood-");
  try {
    const maxFileBytes = 2048;
    const maxDirBytes = 6144;
    const journal = mod.createReliabilityJournal({
      stateDir,
      role: "central",
      host: "central",
      population: "fleet",
      pid: 700,
      startTime: "100",
      maxFileBytes,
      maxDirBytes
    });
    for (let i = 0; i < 120; i++) {
      journal.append({ criterion: "A9", code: "lag_sample", seq: i, detail: "d".repeat(120) });
    }
    journal.close();

    const relDir = join(stateDir, "reliability");
    const files = readdirSync(relDir).filter((f) => f.endsWith(".jsonl"));
    assert.ok(files.length >= 2, `expected rotation to produce multiple files, got ${files.length}`);
    const total = dirBytes(relDir);
    assert.ok(total <= maxDirBytes, `journal dir ${total} exceeded cap ${maxDirBytes}`);
    assert.equal(readdirSync(relDir).some((f) => f.includes("lock")), false);

    const seenSeqs = files.flatMap((f) =>
      readFileSync(join(relDir, f), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).seq)
    );
    assert.equal(seenSeqs.includes(119), true, "newest record must be kept");
    assert.equal(seenSeqs.includes(0), false, "oldest records must have been pruned");
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("journal bounds: separate processes write separate files with no lock dependency", async () => {
  const modUrl = pathToFileURL(resolve(import.meta.dirname, "../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/reliability-journal.js")).href;
  const stateDir = scratchDir("jb-multi-");
  try {
    const runWriter = (role, host) =>
      spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { createReliabilityJournal } from ${JSON.stringify(modUrl)};
           const j = createReliabilityJournal({ stateDir: ${JSON.stringify(stateDir)}, role: ${JSON.stringify(role)}, host: ${JSON.stringify(host)}, population: "fleet" });
           for (let i = 0; i < 5; i++) j.append({ code: "tick", count: i });
           j.close();`
        ],
        { encoding: "utf8" }
      );
    const a = runWriter("bridge", "claude");
    const b = runWriter("bridge", "muse");
    assert.equal(a.status, 0, a.stderr);
    assert.equal(b.status, 0, b.stderr);
    const relDir = join(stateDir, "reliability");
    const files = readdirSync(relDir);
    assert.equal(files.length, 2);
    assert.equal(files.some((f) => f.includes("lock")), false);
    const hosts = new Set(
      files.flatMap((f) =>
        readFileSync(join(relDir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l).host)
      )
    );
    assert.deepEqual([...hosts].sort(), ["claude", "muse"]);

    const src = readMoved("runtime/reliability-journal.ts");
    assert.doesNotMatch(src, /withWriterMutation|mutationLock|flock|locks\.js/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("journal bounds: refuses a single record that exceeds maxFileBytes on an empty file", async () => {
  const mod = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/reliability-journal");
  const stateDir = scratchDir("jb-single-cap-");
  try {
    const maxFileBytes = 256;
    const journal = mod.createReliabilityJournal({
      stateDir,
      role: "central",
      host: "central",
      population: "fleet",
      pid: 701,
      startTime: "101",
      maxFileBytes,
      maxDirBytes: 1024
    });
    assert.throws(
      () => journal.append({ criterion: "A9", code: "single_oversized", detail: "x".repeat(400) }),
      /maxFileBytes/
    );
    journal.close();

    const relDir = join(stateDir, "reliability");
    const files = readdirSync(relDir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    assert.equal(statSync(join(relDir, files[0])).size, 0);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
