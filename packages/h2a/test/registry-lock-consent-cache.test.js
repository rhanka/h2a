import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendJournalEntry, createJournalEntry, createLocalStore, signCanonical } from "../dist/index.js";
import { consentPairId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/drive/consent";
import { preparePossession } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/possession";
import { observeLocks } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/locks";
import { negotiationJournalFile } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/paths";

test("R2: stamp-keyed consent cache avoids rescan, detects tamper, and keeps registry/.lock free of scans", (t) => {
  const root = fs.mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "h2a-r2-"));
  const origRead = fs.readFileSync;
  t.after(() => { fs.readFileSync = origRead; syncBuiltinESMExports(); fs.rmSync(root, { recursive: true, force: true }); });
  const k = generateKeyPairSync("ed25519");
  const priv = k.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const pub = k.publicKey.export({ format: "pem", type: "spki" }).toString();
  const from = "agent:r2-a", to = "agent:r2-b", baseMs = Date.UTC(2026, 11, 1);
  const store = createLocalStore({ root, deferConsentHistoryVerification: true });
  for (const [i, id] of [from, to].entries()) {
    store.registerInstance({ id, instance: id, agentUuid: `u-${i}`, roles: ["AGENTS"], scopes: ["s"],
      capabilities: [], endpoints: [], publicKeys: [pub], acceptedPolicies: [], createdAt: new Date(baseMs).toISOString() });
  }
  const pairId = consentPairId(from, to), file = negotiationJournalFile(store.paths, pairId);
  fs.mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  const payload = { v: 1, kind: "h2a.drive.consent.request", from, to, fromAgentUuid: "u-0", toAgentUuid: "u-1",
    requestId: randomUUID(), scope: { action: "drive.instruction", direction: "from->to" },
    createdAt: new Date(baseMs - 10_000).toISOString(), answerBy: new Date(baseMs + 60_000).toISOString(),
    requestedNotAfter: new Date(baseMs + 120_000).toISOString() };
  const ev = { id: "e1", type: "event", actor: { instance: from, role: "AGENTS", scope: "drive-consent" },
    negotiationId: pairId, createdAt: new Date(baseMs).toISOString(),
    body: { kind: payload.kind, payload, signature: signCanonical(payload, { by: from, privateKeyPem: priv }) } };
  fs.writeFileSync(file, `${JSON.stringify(createJournalEntry(ev))}\n`);

  let journalReads = 0, lockedReads = 0, held = false;
  fs.readFileSync = (p, ...a) => {
    if (p === file) journalReads++;
    if (held && (p === file || p === store.paths.instances)) lockedReads++;
    return origRead(p, ...a);
  };
  syncBuiltinESMExports();
  createLocalStore({ root, initialize: false });
  assert.equal(journalReads, 1);
  createLocalStore({ root, initialize: false });
  assert.equal(journalReads, 1, "second store reuses stamp-keyed verified consent cache");
  fs.mkdirSync(join(root, "keys"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(root, "keys", "agent-r2-a.key.pem"), priv, { mode: 0o600 });
  fs.writeFileSync(join(root, "keys", "agent-r2-a.pub.pem"), pub);
  assert.ok(observeLocks((e) => { if (e.lock === "registry") held = e.event === "acquired"; }, () => preparePossession(root, from)));
  assert.equal(lockedReads, 0, "preparePossession must not read full instances.jsonl under registry/.lock");
  const bad = appendJournalEntry(createJournalEntry(ev), { ...ev, id: "e2" });
  fs.appendFileSync(file, `${JSON.stringify({ ...bad, contentHash: "0".repeat(64) })}\n`);
  assert.equal(createLocalStore({ root, initialize: false }).findDriveConsent(from, to, baseMs).decision.reason, "consent-invalid");
});
