import assert from "node:assert/strict";
import fs, {
  appendFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  appendJournalEntry,
  createJournalEntry,
  createLocalStore
} from "../dist/index.js";
import { negotiationJournalFile } from "../dist/runtime/local-files/paths.js";

// CENTRAL-BOUND-01 NOTIFY-TAIL-01 (#1011): the notification tick only needs a
// negotiation journal's count and last entry. The store must serve that tail
// from a stamp-cached verified head instead of re-reading and re-verifying
// the whole journal on every tick, must verify only appended records on
// append-only growth, and must never serve a stale verified tail after the
// journal file is replaced or corrupted.

function freshStore(t) {
  const root = mkdtempSync(join(tmpdir(), "h2a-notify-tail-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return createLocalStore({ root });
}

function payload(id) {
  return {
    id,
    type: "propose",
    actor: { instance: "conductor:01", role: "CONDUCTOR", scope: "scope:test" },
    body: { note: "good" },
    createdAt: "2026-05-18T00:00:00.000Z"
  };
}

function seed(store, negotiationId, ids) {
  let last;
  for (const id of ids) {
    last = store.appendNegotiationEvent(negotiationId, payload(id));
  }
  return last;
}

function journalFile(store, negotiationId) {
  return negotiationJournalFile(store.paths, negotiationId);
}

function journalText(entries) {
  return entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
}

function countJournalReads(t, file) {
  const originalReadFileSync = fs.readFileSync;
  const originalParse = JSON.parse;
  const counts = { fullReads: 0, parses: 0 };
  t.mock.method(fs, "readFileSync", function (p, ...args) {
    if (p === file) counts.fullReads++;
    return Reflect.apply(originalReadFileSync, this, [p, ...args]);
  });
  t.mock.method(JSON, "parse", function (...args) {
    counts.parses++;
    return Reflect.apply(originalParse, this, args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return counts;
}

function resetCounts(counts) {
  counts.fullReads = 0;
  counts.parses = 0;
}

test("unchangedStampAvoidsJournalRead", (t) => {
  const store = freshStore(t);
  const negotiationId = "nego-tail-unchanged";
  const file = journalFile(store, negotiationId);
  const missing = store.readNegotiationJournalTail("nego-tail-missing");
  assert.equal(missing.count, 0);
  assert.equal(missing.last, undefined);
  const seededLast = seed(store, negotiationId, ["evt-001", "evt-002", "evt-003"]);
  const counts = countJournalReads(t, file);
  const warm = store.readNegotiationJournalTail(negotiationId);
  assert.equal(warm.count, 3);
  assert.equal(warm.last.id, "evt-003");
  assert.equal(warm.last.contentHash, seededLast.contentHash);
  assert.equal(counts.fullReads, 1, "the first tail read verifies the full journal once");
  assert.equal(counts.parses, 3, "the first tail read parses every journal record once");
  resetCounts(counts);
  const repeat = store.readNegotiationJournalTail(negotiationId);
  assert.deepEqual(repeat, warm);
  assert.equal(counts.fullReads, 0, "an unchanged stamp must not re-read the journal");
  assert.equal(counts.parses, 0, "an unchanged stamp must not re-parse any journal record");
  repeat.last.body.note = "evil";
  repeat.last.id = "evt-forged";
  const afterMutation = store.readNegotiationJournalTail(negotiationId);
  assert.equal(afterMutation.last.id, "evt-003");
  assert.equal(afterMutation.last.body.note, "good");
  assert.equal(counts.fullReads, 0, "a mutated returned tail must not force or fake a re-read");
  assert.equal(counts.parses, 0, "the cached verified tail stays authoritative for unchanged stamps");
});

test("appendVerifiesOnlyNewRecords", (t) => {
  const store = freshStore(t);
  const negotiationId = "nego-tail-append";
  const file = journalFile(store, negotiationId);
  seed(store, negotiationId, ["evt-001", "evt-002", "evt-003"]);
  const counts = countJournalReads(t, file);
  const warm = store.readNegotiationJournalTail(negotiationId);
  assert.equal(warm.count, 3);
  const appended = appendJournalEntry(warm.last, payload("evt-004"));
  appendFileSync(file, JSON.stringify(appended) + "\n", "utf8");
  resetCounts(counts);
  const afterAppend = store.readNegotiationJournalTail(negotiationId);
  assert.equal(afterAppend.count, 4);
  assert.equal(afterAppend.last.id, "evt-004");
  assert.equal(afterAppend.last.contentHash, appended.contentHash);
  assert.equal(counts.fullReads, 0, "an append must be tailed, not re-read in full");
  assert.equal(counts.parses, 1, "an append must parse only the one appended record");
  const corrupt = appendJournalEntry(afterAppend.last, payload("evt-005"));
  const tampered = { ...corrupt, body: { note: "evil" } };
  appendFileSync(file, JSON.stringify(tampered) + "\n", "utf8");
  assert.throws(
    () => store.readNegotiationJournalTail(negotiationId),
    /corrupt journal chain at index 4/,
    "the appended record itself is verified against the cached head"
  );
});

test("replacementInvalidatesVerifiedTail", (t) => {
  const store = freshStore(t);
  const negotiationId = "nego-tail-replacement";
  const file = journalFile(store, negotiationId);
  seed(store, negotiationId, ["evt-001", "evt-002", "evt-003"]);
  const warm = store.readNegotiationJournalTail(negotiationId);
  assert.equal(warm.count, 3);
  assert.equal(warm.last.id, "evt-003");
  const replacementA = createJournalEntry(payload("evt-aaa"));
  const stagingA = file + ".replacement-a";
  writeFileSync(stagingA, journalText([replacementA]), "utf8");
  renameSync(stagingA, file);
  const afterRename = store.readNegotiationJournalTail(negotiationId);
  assert.equal(afterRename.count, 1);
  assert.equal(afterRename.last.id, "evt-aaa");
  const sizeA = statSync(file, { bigint: true }).size;
  const replacementB = createJournalEntry(payload("evt-bbb"));
  const stagingB = file + ".replacement-b";
  writeFileSync(stagingB, journalText([replacementB]), "utf8");
  assert.equal(statSync(stagingB, { bigint: true }).size, sizeA);
  renameSync(stagingB, file);
  const afterSameSizeRename = store.readNegotiationJournalTail(negotiationId);
  assert.equal(afterSameSizeRename.count, 1);
  assert.equal(afterSameSizeRename.last.id, "evt-bbb");
  const first = createJournalEntry(payload("evt-r01"));
  const second = appendJournalEntry(first, payload("evt-r02"));
  writeFileSync(file, journalText([first, second]), "utf8");
  const afterRewrite = store.readNegotiationJournalTail(negotiationId);
  assert.equal(afterRewrite.count, 2);
  assert.equal(afterRewrite.last.id, "evt-r02");
});

test("corruptJournalCannotUseStaleCache", (t) => {
  const store = freshStore(t);
  const negotiationId = "nego-tail-corrupt";
  const file = journalFile(store, negotiationId);
  seed(store, negotiationId, ["evt-001", "evt-002"]);
  const warm = store.readNegotiationJournalTail(negotiationId);
  assert.equal(warm.count, 2);
  assert.equal(warm.last.id, "evt-002");
  const intact = fs.readFileSync(file, "utf8");
  const corrupted = intact.replace('"good"', '"evil"');
  assert.notEqual(corrupted, intact);
  assert.equal(corrupted.length, intact.length);
  writeFileSync(file, corrupted, "utf8");
  assert.throws(
    () => store.readNegotiationJournalTail(negotiationId),
    /corrupt journal chain at index 0/,
    "in-place corruption must be re-verified, not served from the verified cache"
  );
  assert.throws(
    () => store.readNegotiationJournalTail(negotiationId),
    /corrupt journal chain/,
    "a corrupt journal keeps failing instead of falling back to the stale tail"
  );
  writeFileSync(file, intact, "utf8");
  const restored = store.readNegotiationJournalTail(negotiationId);
  assert.equal(restored.count, 2);
  assert.equal(restored.last.id, "evt-002");
  assert.equal(restored.last.contentHash, warm.last.contentHash);
});
