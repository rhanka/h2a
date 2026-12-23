// MR-22 (MCP Reliability v1.1, INV-13, Owner decision D8): writer inventory gate.
//
// Plan: INVENTORY-AND-PLAN-r2.md section 9.2 row MR-22 and the working rule of
// section 9.5: "no new process takes a store lock without an entry in the
// writer inventory and an architect review".
//
// The gate scans packages/h2a/src, and the h2a runtime that moved to
// @sentropic/cluster-mesh (installed package), for direct call sites of the store-lock
// primitives and requires every file that has one to be mapped, with its
// process role, in docs/contracts/writer-inventory.json. A file with lock call
// sites and no inventory entry fails CI: that is a new writer. An inventory
// entry with no call site left fails too (stale entry). The primitive
// definition files themselves (handover/mutation.js, local-files/locks.ts,
// local-files/identity-fence.ts, local-files/lease.ts) and the OwnershipRegistry
// wrapper (handover/ownership.js, whose withLock/withLockAsync delegate to
// mutationLock/mutationLockAsync) are excluded from the scan: their own entries
// in the inventory record them as primitives.
//
// Method calls (registry.withLock(...)) are not direct call sites: the registry
// wrapper is inventoried once, in handover/ownership.js. The scan is deliberately
// textual and fail-closed: an unparseable file fails the gate.
//
// The gate lives in this test file, so the increment adds no production lines
// (plan row MR-22: "0 (test)").
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MOVED_ROOT } from "../../../scripts/moved-source.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const SRC = "packages/h2a/src";
const INVENTORY = "docs/contracts/writer-inventory.json";

// Store-lock primitives, as declared by plan r2 section 4.1: the writer-control
// kernel locks (.mutation.lock / .presence.lock) through handover/mutation.js,
// the store's per-file advisory locks through local-files/locks.ts, the
// identity fence (identity/.lock) and the governance lock (governance/.lock).
const PRIMITIVES = [
  "mutationLock", "mutationLockAsync", "acquireAttachmentLock",
  "withWriterMutation", "withWriterMutationAsync",
  "withPresenceMutation", "withPresenceMutationAsync",
  "updateWriterControl", "updateWriterControlAsync",
  "establishWriterControl", "establishWriterControlAsync",
  "withGovernanceLock",
  "withIdentityFence", "withIdentityFenceSync",
  "withLock", "withLockSync", "withLocksAsync",
  "withLease", "withLeaseSync"
];

// Files that DEFINE the primitives or wrap them: scanned neither for call
// sites nor required to carry a per-call-site entry (their inventory entries
// record the role of the primitive itself).
const DEFINITION_FILES = new Set([
  "runtime/handover/mutation.js",
  "runtime/handover/ownership.js",
  "runtime/local-files/locks.ts",
  "runtime/local-files/identity-fence.ts",
  "runtime/local-files/lease.ts"
]);

const SKIP_DIRS = new Set(["node_modules", "dist", "test", "tests", "fixtures", "__fixtures__", "__tests__"]);

function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path, out);
    } else if (/\.(ts|js|mjs)$/.test(entry.name) && !/\.(test|spec)\.|\.d\.ts$/.test(entry.name)) {
      out.push(path);
    }
  }
}

// The inventory names source files; a compiled module maps back to its source
// extension through the source map published next to it.
function sourceName(file, rel) {
  if (!existsSync(`${file}.map`)) return rel;
  const [source] = JSON.parse(readFileSync(`${file}.map`, "utf8")).sources;
  return rel.slice(0, -extname(rel).length) + extname(source);
}

// Direct call sites only: the primitive name must not be preceded by a dot or
// a word character, so `registry.withLock(...)` and `this.withLock(...)` are
// method calls on the inventoried wrapper, not new direct sites.
export function scanCallSites(srcRoot) {
  const files = [];
  walk(srcRoot, files);
  const re = new RegExp(`(?<![.\\w])(${PRIMITIVES.join("|")})\\s*\\(`, "g");
  const sites = new Map();
  for (const file of files) {
    const rel = sourceName(file, file.slice(srcRoot.length + 1).split("\\").join("/"));
    if (DEFINITION_FILES.has(rel)) continue;
    const text = readFileSync(file, "utf8");
    const counts = {};
    let match;
    const scanner = new RegExp(re.source, "g");
    while ((match = scanner.exec(text))) counts[match[1]] = (counts[match[1]] ?? 0) + 1;
    if (Object.keys(counts).length > 0) sites.set(rel, counts);
  }
  return sites;
}

export function inventoryRefusals({ sites, inventory }) {
  const refusals = [];
  if (!inventory || !Array.isArray(inventory.entries)) {
    return [`${INVENTORY} is absent or has no entries array: the writer inventory gate cannot run`];
  }
  const entries = new Map();
  for (const entry of inventory.entries) {
    if (typeof entry.file !== "string" || !entry.file) {
      refusals.push(`inventory entry without a file: ${JSON.stringify(entry)}`);
      continue;
    }
    if (entries.has(entry.file)) refusals.push(`duplicate inventory entry for ${entry.file}`);
    entries.set(entry.file, entry);
    if (!Array.isArray(entry.roles) || entry.roles.length === 0 || entry.roles.some((r) => typeof r !== "string" || !r.trim())) {
      refusals.push(`${entry.file}: roles must be a non-empty array of process roles`);
    }
    if (typeof entry.note !== "string" || !entry.note.trim()) {
      refusals.push(`${entry.file}: note is required (which lock domain, why this role)`);
    }
  }
  for (const [file, counts] of sites) {
    const entry = entries.get(file);
    if (!entry) {
      refusals.push(`${file}: ${Object.values(counts).reduce((a, b) => a + b, 0)} store-lock call site(s) (${Object.keys(counts).join(", ")}) with no writer-inventory entry: a new writer fails CI (MR-22)`);
      continue;
    }
    for (const primitive of Object.keys(counts)) {
      if (!(entry.primitives ?? []).includes(primitive)) {
        refusals.push(`${file}: call site of ${primitive} is not declared in the inventory entry primitives`);
      }
    }
  }
  for (const [file, entry] of entries) {
    if (DEFINITION_FILES.has(file)) continue;
    if (!sites.has(file)) refusals.push(`${file}: inventory entry has no call site left in the source (stale entry)`);
    for (const primitive of entry.primitives ?? []) {
      if (!PRIMITIVES.includes(primitive)) refusals.push(`${file}: unknown primitive ${primitive} in the inventory entry`);
    }
  }
  return refusals;
}

function readInventory() {
  const path = join(root, INVENTORY);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

test("the writer inventory exists and maps every store-lock call site to its process role", () => {
  const inventory = readInventory();
  assert.ok(inventory, `${INVENTORY} does not exist: the MR-22 writer inventory is absent`);
  const moved = scanCallSites(join(root, MOVED_ROOT));
  assert.ok(moved.size > 0, "the scan found no store-lock call site in the installed runtime; the declared scope is stale");
  const sites = new Map([...scanCallSites(join(root, SRC)), ...moved]);
  assert.ok(sites.size > 0, "the scan found no store-lock call site; the declared scope is stale");
  const refusals = inventoryRefusals({ sites, inventory });
  assert.deepEqual(refusals, [], `writer inventory gate (INV-13, MR-22) refusals:\n  ${refusals.join("\n  ")}`);
});

test("the gate refuses a new writer file and a stale entry", () => {
  const sites = new Map([
    ["runtime/local-files/store.ts", { withWriterMutation: 20 }],
    ["runtime/new-writer.ts", { withWriterMutation: 1 }]
  ]);
  const inventory = {
    entries: [
      { file: "runtime/local-files/store.ts", roles: ["central", "cli"], primitives: ["withWriterMutation"], note: "store mutators" },
      { file: "runtime/gone.ts", roles: ["cli"], primitives: ["withLockSync"], note: "removed file" }
    ]
  };
  const refusals = inventoryRefusals({ sites, inventory });
  assert.ok(refusals.some((r) => /runtime\/new-writer\.ts.*no writer-inventory entry/.test(r)), `new writer not refused: ${JSON.stringify(refusals)}`);
  assert.ok(refusals.some((r) => /runtime\/gone\.ts.*stale entry/.test(r)), `stale entry not refused: ${JSON.stringify(refusals)}`);
  assert.ok(!refusals.some((r) => /store\.ts/.test(r)), `inventoried file wrongly refused: ${JSON.stringify(refusals)}`);
});

test("the gate refuses an absent inventory", () => {
  const refusals = inventoryRefusals({ sites: new Map([["a.ts", { withLockSync: 1 }]]), inventory: null });
  assert.ok(refusals.some((r) => /absent/.test(r)), `absent inventory not refused: ${JSON.stringify(refusals)}`);
});
