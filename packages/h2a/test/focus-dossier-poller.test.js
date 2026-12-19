// H-3 (decision-dossier return flow, contracts C3 and C6 up to `pulled`): root poller + durable outbox.
// Fake MCP client and fake clock only: no Pages endpoint is ever called. Fictitious data only.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { pollDossierOnce, runDossierPoller } from "../dist/runtime/mcp/focus-dossier-poller.js";

const ARTIFACT_ID = "0b6f2d4e-1c3a-4f5e-9a7b-2d1e3f4a5b6c";
const T0 = Date.parse("2026-12-19T10:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

function fixtureRoot(t, ledgerPatch = {}) {
  const base = join(realpathSync(process.cwd()), "tmp");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "h3-poller-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "dossier-return");
  mkdirSync(join(dir, "ledger"), { recursive: true });
  const ledgerPath = join(dir, "ledger", `${ARTIFACT_ID}.json`);
  writeFileSync(ledgerPath, JSON.stringify({
    v: 1, artifactId: ARTIFACT_ID, federation: "fixture-prod", workspaceRef: "ws-fixture",
    requester: { instance: "workstation-a:fixture", h2aSessionId: "sess-fixture-0001", repoRoot: "/fixture/repo" },
    allowedResponders: "owner", currentReleaseId: "rel-1", releases: [], open: true,
    closeAfter: iso(T0 + 14 * 86_400_000), relay: "focus:dossier-return:000000000000", ...ledgerPatch
  }));
  return {
    root, ledgerPath,
    outbox: join(dir, "outbox", ARTIFACT_ID),
    ledger: () => JSON.parse(readFileSync(ledgerPath, "utf8")),
    entries: () => existsSync(join(dir, "outbox", ARTIFACT_ID))
      ? readdirSync(join(dir, "outbox", ARTIFACT_ID)).filter((f) => f.endsWith(".json")).sort()
        .map((f) => JSON.parse(readFileSync(join(dir, "outbox", ARTIFACT_ID, f), "utf8")))
      : []
  };
}

function comment(commentId, createdAt, patch = {}) {
  return {
    commentId, threadId: "thr-1", anchor: "q-banner", threadReleaseId: "rel-1", principal: "owner@example.test",
    isOwner: true, attribution: { kind: "human" }, via: "pages-browser-session",
    createdAt: iso(createdAt), editedAt: null, archived: false, body: "D1 A", ...patch
  };
}

/** Fake `artifacts_comments_list` with the merged Pages semantics (oldest activity first, 120 s overlap). */
function fakePages(rows) {
  const calls = [];
  const activity = (c) => c.editedAt ?? c.createdAt;
  return {
    calls, rows,
    async list({ artifactId, since, limit }) {
      calls.push({ artifactId, since, limit });
      assert.equal(artifactId, ARTIFACT_ID);
      const sorted = rows.filter((c) => since === undefined || activity(c) >= since)
        .sort((a, b) => activity(a).localeCompare(activity(b)));
      const items = sorted.slice(0, limit).map((c) => ({ ...c }));
      const last = items.at(-1);
      const nextCursor = !last ? null
        : sorted.length > limit ? activity(last) : iso(Date.parse(activity(last)) - 120_000);
      return { items, nextCursor, truncated: false };
    }
  };
}

test("H-3: a crash after fetch and before the outbox write does not lose the item", async (t) => {
  const fx = fixtureRoot(t);
  const pages = fakePages([comment("c-1", T0)]);
  // Crash: the outbox directory cannot be created (a plain file sits where it must go).
  mkdirSync(join(fx.outbox, ".."), { recursive: true });
  writeFileSync(fx.outbox, "blocker");
  await assert.rejects(pollDossierOnce(fx.root, ARTIFACT_ID, pages, T0 + 1_000));
  assert.equal(pages.calls.length, 1, "the item was fetched before the crash");
  rmSync(fx.outbox);
  await pollDossierOnce(fx.root, ARTIFACT_ID, pages, T0 + 2_000);
  assert.equal(pages.calls[1].since, undefined, "cursor advanced past an item that never reached the outbox");
  const entries = fx.entries();
  assert.equal(entries.length, 1, "item lost or duplicated after the crash");
  assert.equal(entries[0].state, "pulled");
  assert.equal(entries[0].dedupeKey, "c-1@orig");
  assert.equal(entries[0].pulledAt, iso(T0 + 2_000));
  assert.deepEqual(entries[0].comment, comment("c-1", T0));
});

test("H-3: the 120 s overlap and a restart yield one entry per (commentId, editedAt)", async (t) => {
  const fx = fixtureRoot(t);
  const pages = fakePages([comment("c-1", T0), comment("c-2", T0 + 30_000)]);
  await pollDossierOnce(fx.root, ARTIFACT_ID, pages, T0 + 60_000);
  await pollDossierOnce(fx.root, ARTIFACT_ID, pages, T0 + 120_000); // fresh call = restart: state is on disk only
  await pollDossierOnce(fx.root, ARTIFACT_ID, pages, T0 + 180_000);
  assert.equal(pages.calls[1].since, iso(T0 + 30_000 - 120_000), "persisted cursor = the overlap hint");
  assert.deepEqual(fx.entries().map((e) => e.dedupeKey), ["c-1@orig", "c-2@orig"]);
});

test("H-3: a full page is drained in the same poll and the cursor follows nextCursor", async (t) => {
  const fx = fixtureRoot(t);
  const rows = Array.from({ length: 130 }, (_, i) => comment(`c-${String(i).padStart(3, "0")}`, T0 + i * 1_000));
  const pages = fakePages(rows);
  await pollDossierOnce(fx.root, ARTIFACT_ID, pages, T0 + 600_000);
  assert.deepEqual(pages.calls.map((c) => c.limit), [100, 100]);
  assert.equal(pages.calls[1].since, iso(T0 + 99_000));
  assert.equal(fx.entries().length, 130);
});

test("H-3: a non-responder's body never reaches the outbox; it is counted once on the ledger", async (t) => {
  const fx = fixtureRoot(t);
  const secret = "fixture-stranger-body-do-not-store";
  const pages = fakePages([
    comment("c-1", T0),
    comment("c-x", T0 + 10_000, { isOwner: false, principal: "stranger@example.test", body: secret })
  ]);
  await pollDossierOnce(fx.root, ARTIFACT_ID, pages, T0 + 60_000);
  await pollDossierOnce(fx.root, ARTIFACT_ID, pages, T0 + 120_000); // overlap redelivers c-x
  assert.deepEqual(fx.entries().map((e) => e.dedupeKey), ["c-1@orig"]);
  const walk = (dir) => readdirSync(dir, { withFileTypes: true })
    .flatMap((d) => d.isDirectory() ? walk(join(dir, d.name)) : [readFileSync(join(dir, d.name), "utf8")]);
  assert.equal(walk(join(fx.root, "dossier-return")).some((text) => text.includes(secret)), false);
  assert.equal(fx.ledger().otherComments, 1);
});

test("H-3: an explicit allowedResponders array admits listed principals only", async (t) => {
  const fx = fixtureRoot(t, { allowedResponders: ["delegate@example.test"] });
  const pages = fakePages([
    comment("c-own", T0), comment("c-del", T0 + 1_000, { isOwner: false, principal: "delegate@example.test" })
  ]);
  await pollDossierOnce(fx.root, ARTIFACT_ID, pages, T0 + 60_000);
  assert.deepEqual(fx.entries().map((e) => e.dedupeKey), ["c-del@orig"]);
  assert.equal(fx.ledger().otherComments, 1);
});

test("H-3: an edit creates a second entry with supersedes; the older one becomes superseded", async (t) => {
  const fx = fixtureRoot(t);
  const pages = fakePages([comment("c-1", T0)]);
  await pollDossierOnce(fx.root, ARTIFACT_ID, pages, T0 + 60_000);
  pages.rows[0] = comment("c-1", T0, { editedAt: iso(T0 + 300_000), body: "D1 B" });
  await pollDossierOnce(fx.root, ARTIFACT_ID, pages, T0 + 360_000);
  const [orig, edited] = [fx.entries().find((e) => e.dedupeKey === "c-1@orig"),
    fx.entries().find((e) => e.dedupeKey === `c-1@${iso(T0 + 300_000)}`)];
  assert.equal(fx.entries().length, 2);
  assert.equal(orig.state, "superseded");
  assert.equal(edited.state, "pulled");
  assert.deepEqual(edited.supersedes, { commentId: "c-1", editedAt: null });
  assert.equal(edited.notice, "edited");
  assert.equal(edited.comment.body, "D1 B");
});

test("H-3: truncated is recorded on the ledger; a closed ledger is not polled", async (t) => {
  const fx = fixtureRoot(t);
  const pages = fakePages([comment("c-1", T0)]);
  pages.list = async (input) => { pages.calls.push(input); return { items: [], nextCursor: null, truncated: true }; };
  await pollDossierOnce(fx.root, ARTIFACT_ID, pages, T0 + 60_000);
  assert.equal(fx.ledger().truncated, true);
  const closed = fixtureRoot(t, { closeAfter: iso(T0) });
  const quiet = fakePages([comment("c-1", T0)]);
  assert.equal((await pollDossierOnce(closed.root, ARTIFACT_ID, quiet, T0 + 1)).status, "closed");
  assert.equal(quiet.calls.length, 0);
});

test("H-3: tool errors back off exponentially (bounded), keep the cursor and flag auth-required", async (t) => {
  const fx = fixtureRoot(t);
  let now = T0;
  const sleeps = [];
  const attempts = [];
  const controller = new AbortController();
  const client = {
    async list(input) {
      attempts.push({ at: now, since: input.since });
      throw Object.assign(new Error("token expired"), { code: "auth_required" });
    }
  };
  const clock = {
    now: () => now,
    sleep: async (ms) => { sleeps.push(ms); now += ms; if (sleeps.length >= 40) controller.abort(); }
  };
  await runDossierPoller(fx.root, { client, clock, signal: controller.signal, intervalMs: 60_000, maxBackoffMs: 480_000 });
  const gaps = attempts.slice(1).map((a, i) => a.at - attempts[i].at);
  assert.deepEqual(gaps.slice(0, 5), [120_000, 240_000, 480_000, 480_000, 480_000]);
  assert.ok(attempts.every((a) => a.since === undefined), "cursor moved on a tool error");
  assert.equal(fx.ledger().authRequired, true);
  assert.equal(fx.entries().length, 0);
});
