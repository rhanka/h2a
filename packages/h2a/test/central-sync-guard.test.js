// MR-10 (MCP Reliability v1.1, INV-5): static guard against synchronous calls
// on the central's event loop.
//
// Plan r2 row MR-10: "Static guard: no *Sync, spawnSync, Atomics.wait reachable
// from central handlers or timers; audited allow-list | <= 120 (script) | RED:
// a seeded readFileSync in a fixture handler is not detected | GREEN: detected".
//
// The guard lives in scripts/check-central-sync.mjs. It scans the central's own
// event-loop files (the files whose code runs ON the central loop: the central
// entry, the attachment path, the MCP server, the tool handlers, the stdio
// serve path used in-process by context attachments) with the TypeScript AST
// and fails on any call whose base name ends with Sync, plus spawnSync,
// execSync, execFileSync and Atomics.wait, unless the exact site (file, line,
// callee) is on the audited allow-list inside the script.
//
// SCOPE DEVIATION, recorded for the owner: a literal transitive import-closure
// scan reaches ~1,175 sync sites in 92 files (measured on this base) — an
// allow-list of that size is unreviewable and exceeds the 120-line budget by an
// order of magnitude. The guard therefore covers the central loop surface
// files. Store/lock primitives reached from handlers (store.ts, mutation.js,
// locks.ts) stay out of the literal scan: they are bounded by the
// centralEventLoopMaxSyncWaitMs=25 cap and are the target of MR-13 and
// MR-23..MR-27b; runtime attribution of any section over 50 ms (including
// transitive stalls, which a literal scan cannot see) is MR-10b.
//
// The guard itself is the production script (<= 120 lines); this test file
// adds no production lines. RED on the base: the guard module does not exist
// yet, so the import fails (MR-07 pattern). Scratch dirs stay under the
// repository's gitignored tmp/ (never the system temp dir).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const SCRATCH = join(root, "tmp");
mkdirSync(SCRATCH, { recursive: true });
// Review MINOR-6: scratch dirs must not leak. Snapshot what exists at load so
// the exit check only sees what THIS run created.
const scratchAtLoad = new Set(readdirSync(SCRATCH).filter((d) => d.startsWith("central-sync-")));
const createdScratch = [];

function scratchDir() {
  const dir = mkdtempSync(join(SCRATCH, "central-sync-"));
  createdScratch.push(dir);
  return dir;
}

// MINOR-6: remove every scratch directory this run created, then assert none
// leaked (the assertion is the RED→GREEN witness for the cleanup).
after(() => {
  for (const dir of createdScratch) rmSync(dir, { recursive: true, force: true });
  const leftovers = readdirSync(SCRATCH).filter((d) => d.startsWith("central-sync-") && !scratchAtLoad.has(d));
  assert.deepEqual(leftovers, [], `scratch directories leaked in tmp/: ${leftovers.join(", ")}`);
});

async function loadGuard() {
  return import("../../../scripts/check-central-sync.mjs");
}

test("the guard detects a seeded readFileSync in a fixture handler", async () => {
  const guard = await loadGuard();
  const file = join(scratchDir(), "fixture-handler.ts");
  writeFileSync(file, [
    'import { readFileSync } from "node:fs";',
    "export function handler() {",
    '  const text = readFileSync("payload.json", "utf8");',
    "  return text;",
    "}",
    ""
  ].join("\n"));
  const sites = guard.scanFile(file);
  assert.deepEqual(sites.map((s) => s.name), ["readFileSync"]);
  const findings = guard.findUnlisted({ "fixture-handler.ts": sites }, {});
  assert.equal(findings.length, 1, "a seeded readFileSync must be reported");
  assert.match(findings[0], /fixture-handler\.ts:3 readFileSync/);
});

test("the guard detects spawnSync and Atomics.wait, and clears an allow-listed site", async () => {
  const guard = await loadGuard();
  const file = join(scratchDir(), "fixture-handler.ts");
  writeFileSync(file, [
    'import { spawnSync } from "node:child_process";',
    "export function handler(shared) {",
    '  spawnSync("tmux", ["display-message"]);',
    "  Atomics.wait(shared, 0, 0, 100);",
    "}",
    ""
  ].join("\n"));
  const sites = guard.scanFile(file);
  assert.deepEqual(sites.map((s) => s.name).sort(), ["Atomics.wait", "spawnSync"]);
  const key = (s) => `fixture-handler.ts:${s.line} ${s.name}`;
  const allowlist = Object.fromEntries(sites.map((s) => [key(s), "audited"]));
  assert.deepEqual(guard.findUnlisted({ "fixture-handler.ts": sites }, allowlist), []);
  assert.equal(guard.findUnlisted({ "fixture-handler.ts": sites }, {}).length, 2);
});

// Review BLOCKING-2 (REVIEW-1208): the allow-list must count occurrences per
// "<file>:<line> <callee>" key, so an extra sync call on an already
// allow-listed line is reported instead of being masked by the first one.
test("the guard reports a second sync call on an allow-listed line", async () => {
  const guard = await loadGuard();
  const file = join(scratchDir(), "probe.ts");
  writeFileSync(file, [
    'import { readFileSync } from "node:fs";',
    'const a = readFileSync("x"); const b = readFileSync("y");',
    ""
  ].join("\n"));
  const sites = guard.scanFile(file);
  assert.equal(sites.length, 2, "both calls on line 2 must be scanned");
  // One audited occurrence: the extra call on the same line is reported.
  const one = guard.findUnlisted({ "probe.ts": sites }, { "probe.ts:2 readFileSync": "audited" });
  assert.equal(one.length, 1, "an extra call on an allow-listed line must be reported, not masked");
  assert.match(one[0], /probe\.ts:2 readFileSync/);
  // Both occurrences audited (the entry carries count 2): the line clears.
  const two = guard.findUnlisted({ "probe.ts": sites }, {
    "probe.ts:2 readFileSync": { count: 2, reason: "audited" }
  });
  assert.deepEqual(two, []);
});

// MR-10 scope ruling (2026-12-19) addition A1: an allow-list entry carries a
// count (default 1) of audited occurrences per "<file>:<line> <callee>" key.
// More sites than the count is a finding; fewer is a stale finding.
test("an allow-list entry carries a count of audited occurrences per site", async () => {
  const guard = await loadGuard();
  const file = join(scratchDir(), "probe.ts");
  writeFileSync(file, [
    'import { readFileSync } from "node:fs";',
    'const a = readFileSync("x"); const b = readFileSync("y");',
    ""
  ].join("\n"));
  const sites = guard.scanFile(file);
  assert.equal(sites.length, 2);
  // The ruling's shape: { count, reason } per site, count defaults to 1.
  const one = guard.findUnlisted({ "probe.ts": sites }, { "probe.ts:2 readFileSync": { count: 1, reason: "audited" } });
  assert.equal(one.length, 1, "a second call beyond the entry count must be reported");
  assert.match(one[0], /probe\.ts:2 readFileSync/);
  // count 2 audits both occurrences on the line: the line clears.
  const two = guard.findUnlisted({ "probe.ts": sites }, { "probe.ts:2 readFileSync": { count: 2, reason: "audited" } });
  assert.deepEqual(two, []);
  // A missing count defaults to 1: the plain string form still audits one call.
  const dflt = guard.findUnlisted({ "probe.ts": sites }, { "probe.ts:2 readFileSync": "audited" });
  assert.equal(dflt.length, 1, "an entry without count defaults to 1");
  // Fewer sites than the count is a stale finding, not silence.
  const stale = guard.findUnlisted({ "probe.ts": sites.slice(0, 1) }, { "probe.ts:2 readFileSync": { count: 2, reason: "audited" } });
  assert.equal(stale.length, 1, "fewer sites than the audited count must be reported as stale");
  assert.match(stale[0], /stale/);
});

// MR-10 scope ruling addition A2 (review MINOR-5): the matcher must also see
// element access with a string literal (fs["readFileSync"], Atomics["wait"])
// and globalThis.Atomics.wait. Aliased calls (const r = fs.readFileSync; r())
// stay out of scope: MR-10b attributes them at runtime.
test("the guard detects element access with a string literal and globalThis.Atomics.wait", async () => {
  const guard = await loadGuard();
  const file = join(scratchDir(), "probe.ts");
  writeFileSync(file, [
    'import * as fs from "node:fs";',
    "declare const shared: SharedArrayBuffer;",
    'fs["readFileSync"]("x", "utf8");',
    'Atomics["wait"](shared, 0, 0, 100);',
    "globalThis.Atomics.wait(shared, 0, 0, 100);",
    ""
  ].join("\n"));
  const sites = guard.scanFile(file);
  assert.deepEqual(
    sites.map((s) => `${s.line} ${s.name}`).sort(),
    ["3 readFileSync", "4 Atomics.wait", "5 Atomics.wait"].sort(),
    "bracket string-literal access and globalThis.Atomics.wait must be flagged"
  );
});

// MR-10 scope ruling addition A3 (review MINOR-9, first part): the four
// runtime/mcp-central-* helpers imported directly by mcp-central.ts are scope
// files too, with audited allow-list entries (20 sites: policy 5, context 2,
// discovery 4, operator 9 incl. a spawnSync). Tier rule: every
// runtime/mcp-central*.ts module imported directly by a scope file.
test("the four direct mcp-central-* helpers are scope files with audited entries", async () => {
  const guard = await loadGuard();
  const helpers = [
    "runtime/mcp-central-policy.ts",
    "runtime/mcp-central-context.ts",
    "runtime/mcp-central-discovery.ts",
    "runtime/mcp-central-operator.ts"
  ];
  for (const rel of helpers) {
    assert.ok(guard.SCOPE_FILES.includes(rel), `${rel} must be a scope file (ruling A3)`);
  }
  // Each helper's real sites are exactly the audited allow-list entries.
  const allowlist = guard.loadAllowlist(root);
  for (const rel of helpers) {
    const sites = guard.scanFile(join(root, "packages/h2a/src", rel));
    assert.ok(sites.length > 0, `${rel} must have sync sites`);
    // Only this file's entries: findUnlisted flags allow-list keys with no
    // scanned site as stale, so the other files' entries must stay out.
    const own = Object.fromEntries(Object.entries(allowlist).filter(([k]) => k.startsWith(`${rel}:`)));
    assert.ok(Object.keys(own).length > 0, `${rel} must have audited allow-list entries`);
    const findings = guard.findUnlisted({ [rel]: sites }, own);
    assert.deepEqual(findings, [], `${rel} sites must all be allow-listed with a reason`);
  }
  // The operator helper carries the spawnSync the ruling calls out.
  const operator = guard.scanFile(join(root, "packages/h2a/src/runtime/mcp-central-operator.ts"));
  assert.ok(operator.some((s) => s.name === "spawnSync"), "mcp-central-operator.ts must have its spawnSync audited");
});

test("the real central loop files produce exactly the audited allow-list", async () => {
  const guard = await loadGuard();
  const { unlisted, listed } = guard.checkRepo(root);
  assert.deepEqual(unlisted, [], "every sync site on the central loop must be allow-listed with a reason");
  assert.ok(listed > 0, "the allow-list must not be empty: it pins the known sites so drift fails");
});

test("a new sync call on a real scope file fails the repo check", async () => {
  const guard = await loadGuard();
  // A fake repo root: the real scope files, plus one seeded readFileSync in
  // the handlers file. The guard must report exactly the seeded site.
  const fake = scratchDir();
  const srcDir = join(fake, "packages/h2a/src");
  mkdirSync(join(srcDir, "runtime/mcp"), { recursive: true });
  for (const rel of guard.SCOPE_FILES) {
    const target = join(srcDir, rel);
    mkdirSync(join(target, ".."), { recursive: true });
    const real = join(root, "packages/h2a/src", rel);
    let text = readFileSync(real, "utf8");
    if (rel === "runtime/mcp/handlers.ts") {
      text = 'import { readFileSync } from "node:fs";\n' + text.replace(
        "export ", 'const seeded = readFileSync("x", "utf8");\nexport ');
    }
    writeFileSync(target, text);
  }
  // The fake root needs the audited allow-list contract the loader reads.
  mkdirSync(join(fake, "docs/contracts"), { recursive: true });
  writeFileSync(join(fake, "docs/contracts/central-sync-allowlist.json"),
    readFileSync(join(root, "docs/contracts/central-sync-allowlist.json"), "utf8"));
  const { unlisted } = guard.checkRepo(fake);
  const seeded = unlisted.filter((f) => f.includes("readFileSync"));
  assert.equal(seeded.length, 1, "the seeded readFileSync must be the only new finding");
  assert.match(seeded[0], /runtime\/mcp\/handlers\.ts:\d+ readFileSync/);
});

// MR-10 scope ruling addition A4: the audited allow-list lives in
// docs/contracts/central-sync-allowlist.json (docs is excluded from the
// production-line budget, same precedent as MR-22's writer-inventory.json),
// one entry per site as { count, reason }. The script keeps no inline copy.
test("the audited allow-list lives in docs/contracts/central-sync-allowlist.json", async () => {
  const guard = await loadGuard();
  const contractPath = join(root, "docs/contracts/central-sync-allowlist.json");
  const contract = JSON.parse(readFileSync(contractPath, "utf8"));
  assert.ok(contract.entries && typeof contract.entries === "object", "the contract file must carry an entries object");
  for (const [site, entry] of Object.entries(contract.entries)) {
    assert.match(site, /^runtime\/.*:\d+ [A-Za-z]+/, `entry key ${site} must be "<file>:<line> <callee>"`);
    assert.ok(entry && typeof entry === "object", `entry ${site} must be an object`);
    assert.ok(Number.isInteger(entry.count) && entry.count >= 1, `entry ${site} must carry an integer count >= 1`);
    assert.ok(typeof entry.reason === "string" && entry.reason.length > 0, `entry ${site} must carry a non-empty reason`);
  }
  // The loader reads the contract file: same entries the gate enforces.
  const loaded = guard.loadAllowlist(root);
  assert.deepEqual(Object.keys(loaded).sort(), Object.keys(contract.entries).sort());
  for (const [site, entry] of Object.entries(contract.entries)) {
    assert.equal(loaded[site].count ?? 1, entry.count, `loader must carry the count of ${site}`);
  }
  // The contract covers exactly the real scope files' sites: no drift.
  const { unlisted, listed } = guard.checkRepo(root);
  assert.deepEqual(unlisted, [], "the contract file must match the real scope files exactly");
  assert.equal(listed, Object.values(contract.entries).reduce((n, e) => n + e.count, 0),
    "listed sites must equal the sum of the audited counts");
  // The script carries no inline allow-list copy anymore.
  const script = readFileSync(join(root, "scripts/check-central-sync.mjs"), "utf8");
  assert.ok(!script.includes("runtime/mcp-central.ts:901"), "the script must not keep an inline allow-list copy (ruling A4)");
});
