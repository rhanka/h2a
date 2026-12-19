// H-4 (decision-dossier return flow, contracts C5 + C7): binding, signed `decision-answer`
// envelope and deposit into the requester inbox. Outbox entries are H-3-shaped fixtures; the
// relay and requester are fictitious local identities. No Pages endpoint, no Track write.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createLocalStore, verifyEnvelopeSignature } from "../dist/index.js";
import {
  decisionAnswerEnvelopeId, deliverDossierAnswers, parseResponseLine, validateDecisionAnswerBody
} from "../dist/runtime/mcp/focus-dossier-delivery.js";

const ARTIFACT_ID = "0b6f2d4e-1c3a-4f5e-9a7b-2d1e3f4a5b6c";
const RELAY = "focus:dossier-return:000000000000";
const REQUESTER = "workstation-a:fixture";
const T0 = Date.parse("2026-12-19T10:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

function keys() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString()
  };
}

const release = (releaseId, extra = {}) => ({
  releaseId, documentDigest: "sha256:fixture", publishedAt: iso(T0 - 3_600_000),
  questions: [
    { code: "D1", questionId: "q-alpha", trackDecisionId: "01JFIXTURE0000000000000001", proof: "claim-ok",
      options: [{ code: "A", optionId: "opt-alpha-1" }, { code: "B", optionId: "opt-alpha-2" }] },
    { code: "D2", questionId: "q-beta", trackDecisionId: null, proof: "native-required",
      options: [{ code: "A", optionId: "opt-beta-1" }, { code: "B", optionId: "opt-beta-2" }] }
  ],
  ...extra
});

function fixture(t, { role = "AGENTS", ledgerPatch = {} } = {}) {
  const base = join(realpathSync(process.cwd()), "tmp");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "h4-delivery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, ".h2a");
  const store = createLocalStore({ root });
  const relayKeys = keys();
  store.registerInstance({
    id: RELAY, instance: RELAY, name: "Dossier return relay", roles: [role], scopes: ["scope:default"],
    capabilities: [], endpoints: [{ kind: "local-files", uri: "file:///fixture" }],
    publicKeys: [relayKeys.publicKeyPem], acceptedPolicies: [], createdAt: iso(T0)
  });
  const ledgerDir = join(root, "dossier-return", "ledger");
  mkdirSync(ledgerDir, { recursive: true });
  const ledgerPath = join(ledgerDir, `${ARTIFACT_ID}.json`);
  writeFileSync(ledgerPath, JSON.stringify({
    v: 1, artifactId: ARTIFACT_ID, federation: "fixture-prod", workspaceRef: "ws-fixture",
    requester: { instance: REQUESTER, h2aSessionId: "sess-fixture-0001", repoRoot: "/fixture/repo" },
    allowedResponders: "owner", currentReleaseId: "rel-1", releases: [release("rel-0"), release("rel-1")],
    open: true, closeAfter: iso(T0 + 14 * 86_400_000), relay: RELAY, ...ledgerPatch
  }));
  const outbox = join(root, "dossier-return", "outbox", ARTIFACT_ID);
  const file = (key) => join(outbox, `${key.replace(/[^A-Za-z0-9.@_-]/g, "_")}.json`);
  return {
    root, store, relayKeys, outbox, ledgerPath,
    signer: { instance: RELAY, privateKeyPem: relayKeys.privateKeyPem },
    pull(c, patch = {}) {
      mkdirSync(outbox, { recursive: true });
      const key = `${c.commentId}@${c.editedAt ?? "orig"}`;
      writeFileSync(file(key), JSON.stringify({ v: 1, state: "pulled", pulledAt: iso(T0), dedupeKey: key, comment: c, ...patch }));
      return key;
    },
    entry: (key) => JSON.parse(readFileSync(file(key), "utf8")),
    rewrite: (key, value) => writeFileSync(file(key), JSON.stringify(value)),
    inbox: () => store.readInbox(REQUESTER)
  };
}

function comment(commentId, createdAt, patch = {}) {
  return {
    commentId, threadId: "thr-1", anchor: "q-banner", threadReleaseId: "rel-1", principal: "owner@example.test",
    isOwner: true, attribution: { kind: "human" }, via: "pages-browser-session",
    createdAt: iso(createdAt), editedAt: null, archived: false, body: "D1 A", ...patch
  };
}

test("H-4: a bound answer is signed by the relay and deposited in the dormant requester inbox", async (t) => {
  const fx = fixture(t);
  const key = fx.pull(comment("c-1", T0, { body: "D1 A — Keep the plan · D2 B (commentaire : fine)" }));
  const result = await deliverDossierAnswers(fx.store, ARTIFACT_ID, fx.signer, T0 + 5_000);

  const inbox = fx.inbox();
  assert.equal(inbox.length, 1, "no envelope in the requester inbox");
  const env = inbox[0];
  assert.equal(env.id, decisionAnswerEnvelopeId(ARTIFACT_ID, "c-1", null));
  assert.equal(env.id, `dra:${createHash("sha256").update(`${ARTIFACT_ID}|c-1|`).digest("hex").slice(0, 24)}`);
  assert.equal(env.type, "event");
  assert.equal(env.actor.instance, RELAY, "only the relay identity signs the transport");
  assert.notEqual(env.actor.role, "PRINCIPAL");
  assert.equal(env.target.instance, REQUESTER);
  assert.ok(verifyEnvelopeSignature(env, fx.relayKeys.publicKeyPem, { by: RELAY }), "signature does not verify with the relay key");

  const body = env.body;
  assert.deepEqual(validateDecisionAnswerBody(body), []);
  assert.equal(body.kind, "decision-answer");
  assert.equal(body.attestation, "none");
  assert.equal(body.ledgerReleaseId, "rel-1");
  assert.deepEqual(body.requester, { instance: REQUESTER, h2aSessionId: "sess-fixture-0001" });
  assert.equal(body.comment.principal, "owner@example.test");
  assert.equal(body.comment.via, "pages-browser-session");
  assert.equal(body.comment.body, "D1 A — Keep the plan · D2 B (commentaire : fine)");
  assert.equal("answeredBy" in body, false);
  assert.equal(body.dedupeKey, key);
  assert.deepEqual(body.decisions, [
    { code: "D1", optionCode: "A", questionId: "q-alpha", optionId: "opt-alpha-1",
      trackDecisionId: "01JFIXTURE0000000000000001", note: null, binding: "bound", proof: "claim-ok" },
    { code: "D2", optionCode: "B", questionId: "q-beta", optionId: "opt-beta-2",
      trackDecisionId: null, note: "fine", binding: "bound", proof: "native-required" }
  ]);

  const entry = fx.entry(key);
  assert.equal(entry.state, "deposited");
  assert.equal(entry.depositedAt, iso(T0 + 5_000));
  assert.equal(entry.envelopeId, env.id);
  // C9: the record request is emitted for the requester's single Track writer; nothing writes .track here.
  assert.deepEqual(result.recordRequests, [{
    trackDecisionId: "01JFIXTURE0000000000000001", optionId: "opt-alpha-1", outcome: "go",
    label: `pages-claim ${key}`, envelopeId: env.id
  }]);
  assert.deepEqual(entry.recordRequests, result.recordRequests);
  assert.equal(existsSync(join(fx.root, "..", ".track")), false);
  assert.equal(existsSync(join(fx.root, ".track")), false);
});

test("H-4: a stale, unknown or null release never binds an option; the raw text still travels", async (t) => {
  const fx = fixture(t);
  fx.pull(comment("c-stale", T0, { threadReleaseId: "rel-0", body: "D1 A" }));
  fx.pull(comment("c-unknown", T0 + 1, { threadReleaseId: "rel-9", body: "D1 B" }));
  fx.pull(comment("c-null", T0 + 2, { threadReleaseId: null, body: "D2 A" }));
  fx.pull(comment("c-code", T0 + 3, { body: "D7 A · D1 Z · D2 —" }));
  fx.pull(comment("c-prose", T0 + 4, { body: "Looks good to me, go ahead." }));
  fx.pull(comment("c-arch", T0 + 5, { archived: true, body: "D1 B" }));
  const result = await deliverDossierAnswers(fx.store, ARTIFACT_ID, fx.signer, T0 + 10_000);
  const by = Object.fromEntries(fx.inbox().map((e) => [e.body.comment.commentId, e.body]));
  assert.equal(Object.keys(by).length, 6);
  const pick = (id) => by[id].decisions.map((d) => [d.code, d.optionCode, d.optionId, d.binding]);
  assert.deepEqual(pick("c-stale"), [["D1", "A", null, "stale-release"]]);
  assert.deepEqual(pick("c-unknown"), [["D1", "B", null, "unknown-release"]]);
  assert.deepEqual(pick("c-null"), [["D2", "A", null, "unknown-release"]]);
  assert.deepEqual(pick("c-code"), [["D7", "A", null, "unknown-code"], ["D1", "Z", null, "unknown-code"], ["D2", null, null, "unanswered"]]);
  assert.deepEqual(by["c-prose"].decisions, []);
  assert.equal(by["c-prose"].comment.body, "Looks good to me, go ahead.");
  assert.deepEqual(pick("c-arch"), [["D1", "B", null, "archived"]]);
  for (const body of Object.values(by)) {
    assert.deepEqual(validateDecisionAnswerBody(body), []);
    for (const d of body.decisions) if (d.binding !== "unanswered") assert.equal(d.questionId, null);
  }
  assert.deepEqual(result.recordRequests, [], "an unbound answer must not reach Track");
});

test("H-4: a redelivery collapses on the deterministic id; the dedupe key is (commentId, editedAt)", async (t) => {
  const fx = fixture(t);
  const key = fx.pull(comment("c-1", T0, { editedAt: iso(T0 + 30_000), body: "D1 B" }));
  await deliverDossierAnswers(fx.store, ARTIFACT_ID, fx.signer, T0 + 40_000);
  const first = fx.inbox();
  assert.equal(first.length, 1);
  assert.equal(first[0].id, decisionAnswerEnvelopeId(ARTIFACT_ID, "c-1", iso(T0 + 30_000)));
  // Crash after the inbox write and before the outbox state moved: the entry is still `pulled`.
  fx.rewrite(key, { ...fx.entry(key), state: "pulled" });
  await deliverDossierAnswers(fx.store, ARTIFACT_ID, fx.signer, T0 + 50_000);
  const second = fx.inbox();
  assert.equal(second.length, 1, "a redelivery created a second inbox message");
  assert.equal(second[0].id, first[0].id);
  // A delivered entry is not delivered again.
  const again = await deliverDossierAnswers(fx.store, ARTIFACT_ID, fx.signer, T0 + 60_000);
  assert.equal(again.deposited.length, 0);
  assert.equal(fx.inbox().length, 1);
});

test("H-4: a newer owner answer on the same code supersedes the delivered one with a notice", async (t) => {
  const fx = fixture(t);
  const older = fx.pull(comment("c-1", T0, { body: "D1 A" }));
  await deliverDossierAnswers(fx.store, ARTIFACT_ID, fx.signer, T0 + 1_000);
  const newer = fx.pull(comment("c-2", T0 + 60_000, { threadId: "thr-2", body: "D1 B" }));
  const unrelated = fx.pull(comment("c-3", T0 + 70_000, { body: "D2 A" }));
  await deliverDossierAnswers(fx.store, ARTIFACT_ID, fx.signer, T0 + 80_000);
  const by = Object.fromEntries(fx.inbox().map((e) => [e.body.comment.commentId, e.body]));
  assert.deepEqual(by["c-2"].supersedes, { commentId: "c-1", editedAt: null });
  assert.equal(by["c-2"].notice, "newer-answer");
  assert.equal(by["c-3"].supersedes, null);
  assert.equal(by["c-3"].notice, null);
  assert.equal(fx.entry(older).state, "superseded");
  assert.equal(fx.entry(newer).state, "deposited");
  assert.equal(fx.entry(unrelated).state, "deposited");
  // An H-3 edit entry keeps its own supersedes/notice.
  const edit = fx.pull(comment("c-3", T0 + 70_000, { editedAt: iso(T0 + 90_000), body: "D2 B" }),
    { supersedes: { commentId: "c-3", editedAt: null }, notice: "edited" });
  await deliverDossierAnswers(fx.store, ARTIFACT_ID, fx.signer, T0 + 95_000);
  const edited = fx.inbox().find((e) => e.body.dedupeKey === edit).body;
  assert.deepEqual(edited.supersedes, { commentId: "c-3", editedAt: null });
  assert.equal(edited.notice, "edited");
});

test("H-4: the decision-answer schema is closed and never claims owner proof", () => {
  const body = {
    kind: "decision-answer", v: 1, source: "pages", federation: "fixture-prod", workspaceRef: "ws-fixture",
    artifactId: ARTIFACT_ID, ledgerReleaseId: "rel-1", requester: { instance: REQUESTER, h2aSessionId: "s" },
    comment: { ...comment("c-1", T0) },
    decisions: [{ code: "D1", optionCode: "A", questionId: "q", optionId: "o", trackDecisionId: null, note: null,
      binding: "bound", proof: "claim-ok" }],
    supersedes: null, notice: null, otherCommentsSinceLast: 0, dedupeKey: "c-1@orig", attestation: "none"
  };
  assert.deepEqual(validateDecisionAnswerBody(body), []);
  assert.notDeepEqual(validateDecisionAnswerBody({ ...body, ownerProof: { verified: true } }), [], "ownerProof accepted");
  assert.notDeepEqual(validateDecisionAnswerBody({ ...body, answeredBy: { principal: "x" } }), []);
  assert.notDeepEqual(validateDecisionAnswerBody({ ...body, attestation: "owner-verified" }), []);
  assert.notDeepEqual(validateDecisionAnswerBody({ ...body, comment: { ...body.comment, verified: true } }), []);
  assert.notDeepEqual(validateDecisionAnswerBody({ ...body, decisions: [{ ...body.decisions[0], ownerProof: 1 }] }), []);
  assert.notDeepEqual(validateDecisionAnswerBody({ ...body, decisions: [{ ...body.decisions[0], binding: "verified" }] }), []);
  const { dedupeKey, ...missing } = body;
  assert.notDeepEqual(validateDecisionAnswerBody(missing), []);
});

test("H-4: a PRINCIPAL relay or a signer other than the ledger relay deposits nothing", async (t) => {
  const principal = fixture(t, { role: "PRINCIPAL" });
  const key = principal.pull(comment("c-1", T0));
  await assert.rejects(deliverDossierAnswers(principal.store, ARTIFACT_ID, principal.signer, T0 + 1_000), /PRINCIPAL/);
  assert.equal(principal.inbox().length, 0);
  assert.equal(principal.entry(key).state, "pulled");

  const other = fixture(t);
  const otherKey = other.pull(comment("c-1", T0));
  const owner = keys();
  await assert.rejects(deliverDossierAnswers(other.store, ARTIFACT_ID,
    { instance: "workstation-a:owner", privateKeyPem: owner.privateKeyPem }, T0 + 1_000), /relay/);
  // The relay instance with a key that is not its registered one cannot sign either.
  await assert.rejects(deliverDossierAnswers(other.store, ARTIFACT_ID,
    { instance: RELAY, privateKeyPem: owner.privateKeyPem }, T0 + 1_000), /not active/);
  assert.equal(other.inbox().length, 0);
  assert.equal(other.entry(otherKey).state, "pulled");
});

test("H-4: body capped at 8 KiB with bodyTruncated; otherCommentsSinceLast counts only new non-responders", async (t) => {
  const fx = fixture(t, { ledgerPatch: { otherComments: 2 } });
  fx.pull(comment("c-1", T0, { body: `D1 A\n${"x".repeat(9_000)}` }));
  await deliverDossierAnswers(fx.store, ARTIFACT_ID, fx.signer, T0 + 1_000);
  const ledger = JSON.parse(readFileSync(fx.ledgerPath, "utf8"));
  writeFileSync(fx.ledgerPath, JSON.stringify({ ...ledger, otherComments: 5 }));
  fx.pull(comment("c-2", T0 + 5_000, { body: "D2 A" }));
  await deliverDossierAnswers(fx.store, ARTIFACT_ID, fx.signer, T0 + 6_000);
  const by = Object.fromEntries(fx.inbox().map((e) => [e.body.comment.commentId, e.body]));
  assert.equal(by["c-1"].comment.bodyTruncated, true);
  assert.ok(Buffer.byteLength(by["c-1"].comment.body, "utf8") <= 8 * 1024);
  assert.equal(by["c-1"].decisions.length, 0, "an over-long prose body yields no decision");
  assert.equal("bodyTruncated" in by["c-2"].comment, false);
  assert.equal(by["c-1"].otherCommentsSinceLast, 2);
  assert.equal(by["c-2"].otherCommentsSinceLast, 3);
  for (const body of Object.values(by)) assert.deepEqual(validateDecisionAnswerBody(body), []);
  assert.deepEqual(readdirSync(fx.outbox).filter((f) => f.includes(".tmp.")), []);
});

test("F-4: the real owner answer « Réponse : D1 A · D2 B » binds both decisions", async (t) => {
  const fx = fixture(t);
  fx.pull(comment("c-real", T0, { body: "Réponse : D1 A · D2 B" }));
  fx.pull(comment("c-prose", T0 + 1, { body: "Réponse : merci" }));
  const result = await deliverDossierAnswers(fx.store, ARTIFACT_ID, fx.signer, T0 + 5_000);
  const by = Object.fromEntries(fx.inbox().map((e) => [e.body.comment.commentId, e.body]));
  assert.deepEqual(by["c-real"].decisions.map((d) => [d.code, d.optionCode, d.optionId, d.binding]),
    [["D1", "A", "opt-alpha-1", "bound"], ["D2", "B", "opt-beta-2", "bound"]]);
  assert.deepEqual(by["c-prose"].decisions, []);
  assert.deepEqual(result.recordRequests.map((r) => r.optionId), ["opt-alpha-1"]);
});

test("F-4: h2a reads answers with the H-1 parser itself, mirrored byte for byte (single source)", async () => {
  const source = new URL("../../focus-interactive/src/response-line.ts", import.meta.url);
  const mirror = new URL("../src/vendor/focus-interactive/response-line.ts", import.meta.url);
  assert.equal(readFileSync(mirror, "utf8"), readFileSync(source, "utf8"),
    "stale mirror: cp packages/focus-interactive/src/response-line.ts packages/h2a/src/vendor/focus-interactive/response-line.ts");
  const delivery = readFileSync(new URL("../src/runtime/mcp/focus-dossier-delivery.ts", import.meta.url), "utf8");
  assert.doesNotMatch(delivery, /const (ANSWER|SEPARATOR) =/, "focus-dossier-delivery must not carry its own parser");
  const vendored = await import("../dist/vendor/focus-interactive/response-line.js");
  assert.equal(parseResponseLine, vendored.parseResponseLine);
});
