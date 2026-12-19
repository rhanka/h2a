// H-4b (decision-dossier return flow, C6 + C6.1): hardening found by the isolated replay
// (LIVE-E2E-GAP.md §2, scenarios N1, E2/E3, X1). Poller + delivery against a fake Pages server that
// uses the real opaque cursor (base64url of [1, t, c]) and the 120 s overlap. Fictitious data only.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createLocalStore } from "../dist/index.js";
import { deliverDossierAnswers } from "../dist/runtime/mcp/focus-dossier-delivery.js";
import { pollDossierOnce } from "../dist/runtime/mcp/focus-dossier-poller.js";

const ARTIFACT_ID = "7d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const RELAY = "focus:dossier-return:000000000000";
const REQUESTER = "workstation-a:fixture";
const T0 = Date.parse("2026-12-19T22:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

const release = (releaseId) => ({
  releaseId, documentDigest: "sha256:fixture", publishedAt: iso(T0 - 3_600_000),
  questions: [
    { code: "D1", questionId: "q-1", trackDecisionId: null, proof: "claim-ok",
      options: [{ code: "A", optionId: "o-1a" }, { code: "B", optionId: "o-1b" }] },
    { code: "D2", questionId: "q-2", trackDecisionId: null, proof: "native-required",
      options: [{ code: "A", optionId: "o-2a" }, { code: "B", optionId: "o-2b" }] }
  ]
});

function fixture(t) {
  const base = join(realpathSync(process.cwd()), "tmp");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "h4b-hardening-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, ".h2a");
  const store = createLocalStore({ root });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  store.registerInstance({
    id: RELAY, instance: RELAY, name: "Dossier return relay", roles: ["AGENTS"], scopes: ["scope:default"],
    capabilities: [], endpoints: [{ kind: "local-files", uri: "file:///fixture" }],
    publicKeys: [publicKey.export({ format: "pem", type: "spki" }).toString()], acceptedPolicies: [], createdAt: iso(T0)
  });
  const ledgerPath = join(root, "dossier-return", "ledger", `${ARTIFACT_ID}.json`);
  mkdirSync(join(ledgerPath, ".."), { recursive: true });
  writeFileSync(ledgerPath, JSON.stringify({
    v: 1, artifactId: ARTIFACT_ID, federation: "fixture-prod", workspaceRef: "ws-fixture",
    requester: { instance: REQUESTER, h2aSessionId: "sess-fixture-0001", repoRoot: "/fixture/repo" },
    allowedResponders: "owner", currentReleaseId: "rel-1", releases: [release("rel-0"), release("rel-1")],
    open: true, closeAfter: iso(T0 + 14 * 86_400_000), relay: RELAY
  }));
  const outbox = join(root, "dossier-return", "outbox", ARTIFACT_ID);
  const signer = { instance: RELAY, privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString() };
  return {
    root, store,
    ledger: () => JSON.parse(readFileSync(ledgerPath, "utf8")),
    entry: (key) => JSON.parse(readFileSync(join(outbox, `${key.replace(/[^A-Za-z0-9.@_-]/g, "_")}.json`), "utf8")),
    entries: () => readdirSync(outbox).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(outbox, f), "utf8"))),
    inbox: () => store.readInbox(REQUESTER),
    cycle: async (pages, at) => {
      await pollDossierOnce(root, ARTIFACT_ID, pages, at);
      return deliverDossierAnswers(store, ARTIFACT_ID, signer, at + 1_000);
    }
  };
}

const row = (commentId, t, body, patch = {}) => ({
  commentId, threadId: "thr-1", anchor: "q-1", threadReleaseId: "rel-1", principal: "owner@example.test", isOwner: true,
  attribution: { kind: "human" }, createdAt: t, editedAt: null, archived: false, body, ...patch
});

/** Pages `artifacts_comments_list` cursor algorithm (sentropic-apps comments-tool.ts): opaque [1, t, c], 120 s overlap. */
function fakePages(rows) {
  const encode = (c) => Buffer.from(JSON.stringify([1, c.t, c.c])).toString("base64url");
  const decode = (s) => { const [v, t, c] = JSON.parse(Buffer.from(s, "base64url").toString("utf8")); return v === 1 ? { t, c } : null; };
  const activity = (r) => r.editedAt ?? r.createdAt;
  return {
    rows,
    async list({ since, limit }) {
      const cursor = since === undefined ? null : decode(since);
      const ordered = [...rows].sort((a, b) => activity(a) - activity(b) || (a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0));
      const fresh = ordered.filter((r) => !cursor || activity(r) > cursor.t || (activity(r) === cursor.t && r.commentId > cursor.c));
      const page = fresh.slice(0, limit), last = page.at(-1);
      const resume = last && (fresh.length > limit ? { t: activity(last), c: last.commentId } : { t: activity(last) - 120_000, c: "" });
      return {
        truncated: false, nextCursor: resume ? encode(resume) : since === undefined ? null : since,
        items: page.map((r) => ({ ...r, via: "pages-browser-session", createdAt: iso(r.createdAt), editedAt: r.editedAt === null ? null : iso(r.editedAt) }))
      };
    }
  };
}

test("H-4b N1: with the opaque Pages cursor, overlap redeliveries count each non-responder once", async (t) => {
  const fx = fixture(t);
  const pages = fakePages([
    row("c-own-1", T0 + 10_000, "D1 A"),
    ...Array.from({ length: 105 }, (_, i) => row(`c-noise-${String(i).padStart(3, "0")}`, T0 + 60_000 + i * 1_000,
      `reader body ${i}`, { principal: "reader@example.test", isOwner: false }))
  ]);
  await fx.cycle(pages, T0 + 300_000);
  assert.equal(fx.ledger().otherComments, 105);
  await fx.cycle(pages, T0 + 900_000);
  await fx.cycle(pages, T0 + 1_500_000);
  assert.equal(fx.ledger().otherComments, 105, "overlap redelivery counted the same non-responders again");
  for (const env of fx.inbox()) assert.equal(env.body.otherCommentsSinceLast <= 105, true);
});

test("H-4b E2/E3: an owner edit after delivery supersedes its own delivered original with notice edited", async (t) => {
  const fx = fixture(t);
  const rows = [row("c-own-1", T0 + 10_000, "D1 A · D2 B"), row("c-own-2", T0 + 20_000, "Noted, thanks.")];
  const pages = fakePages(rows);
  await fx.cycle(pages, T0 + 300_000);
  assert.equal(fx.entry("c-own-1@orig").state, "deposited");
  rows[0].editedAt = T0 + 400_000; rows[0].body = "D1 B · D2 B";
  await fx.cycle(pages, T0 + 900_000);
  const edit = fx.inbox().find((e) => e.body.comment.commentId === "c-own-1" && e.body.comment.editedAt !== null);
  assert.ok(edit, "no envelope for the edit");
  assert.deepEqual(edit.body.supersedes, { commentId: "c-own-1", editedAt: null });
  assert.equal(edit.body.notice, "edited");
  const original = fx.entry("c-own-1@orig");
  assert.equal(original.state, "superseded");
  assert.ok(Date.parse(original.supersededAt) >= T0 + 900_000);
  assert.equal(fx.entry("c-own-2@orig").state, "deposited", "the edit superseded another comment");
  // An archive after delivery is linked the same way.
  rows[1].editedAt = T0 + 1_000_000; rows[1].archived = true;
  await fx.cycle(pages, T0 + 1_500_000);
  const archived = fx.inbox().find((e) => e.body.comment.commentId === "c-own-2" && e.body.comment.archived);
  assert.deepEqual(archived.body.supersedes, { commentId: "c-own-2", editedAt: null });
  assert.equal(archived.body.notice, "archived");
  assert.equal(fx.entry("c-own-2@orig").state, "superseded");
});

test("H-4b X1: a comment that binds no option never supersedes a bound answer (C6.1)", async (t) => {
  const fx = fixture(t);
  const pages = fakePages([
    row("c-own-1", T0 + 10_000, "D1 A · D2 B"),
    row("c-own-stale", T0 + 30_000, "D1 B", { threadReleaseId: "rel-0" }),
    row("c-own-unanswered", T0 + 35_000, "D2 —"),
    row("c-own-prose", T0 + 40_000, "Thanks, this reads well."),
    row("c-own-arch", T0 + 50_000, "D1 B", { archived: true })
  ]);
  await fx.cycle(pages, T0 + 300_000);
  assert.equal(fx.entry("c-own-1@orig").state, "deposited", "a non-bound comment superseded the bound answer");
  for (const e of fx.entries()) assert.equal(e.state, "deposited", `${e.dedupeKey} is ${e.state}`);
  for (const env of fx.inbox()) {
    assert.equal(env.body.supersedes, null, `${env.body.dedupeKey} supersedes ${JSON.stringify(env.body.supersedes)}`);
    assert.equal(env.body.notice, null);
  }
  // A later bound answer on the same code still supersedes the bound one (C6 unchanged).
  pages.rows.push(row("c-own-3", T0 + 600_000, "D1 B"));
  await fx.cycle(pages, T0 + 900_000);
  const newer = fx.inbox().find((e) => e.body.comment.commentId === "c-own-3");
  assert.deepEqual(newer.body.supersedes, { commentId: "c-own-1", editedAt: null });
  assert.equal(newer.body.notice, "newer-answer");
  assert.equal(fx.entry("c-own-1@orig").state, "superseded");
});
