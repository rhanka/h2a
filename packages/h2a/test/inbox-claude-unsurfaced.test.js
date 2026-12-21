// A signed h2a_send to a live Claude Code session is stored in its inbox, but
// Claude hosts arm no inbox-wake (b354140ec) and Claude Code drops the custom
// `notifications/h2a` push. Without an explicit status the sender is told
// `recipientLive: true` and the envelope is silently never surfaced.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLocalStore, writePresence } from "../dist/index.js";
import { handleSend } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/handlers";
import { NotificationDispatcher } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/notifications";
import { SessionRegistry } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/sessions";

const SENDER = "claude:sender:111111111111";
const TARGET = "claude:h2a:222222222222";

function fixture(t, host) {
  const root = mkdtempSync(join(tmpdir(), "h2a-unsurfaced-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createLocalStore({ root });
  const keys = {};
  for (const instance of [SENDER, TARGET]) {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    store.registerInstance({ id: instance, instance, roles: ["AGENTS"], scopes: ["scope:test"], capabilities: [],
      endpoints: [], acceptedPolicies: [], createdAt: new Date().toISOString(),
      publicKeys: [publicKey.export({ type: "spki", format: "pem" }).toString()] });
    keys[instance] = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  }
  const now = new Date().toISOString();
  writePresence(root, { instance: TARGET, sessionId: "sess:target", pid: process.pid, host, startedAt: now,
    heartbeatAt: now, state: "live", interests: { scopes: [], negotiations: [] },
    subscribedTopics: ["inbox.envelope_arrived"] });
  const send = () => handleSend(store, { instance: SENDER, privateKeyPem: keys[SENDER] }, { to: TARGET, message: "fixture" });
  return { root, store, send };
}

test("signed send to a live Claude session is never reported as a plain silent success", t => {
  const f = fixture(t, "claude");
  const sent = f.send();
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(f.store.readInbox(TARGET).length, 1, "the envelope is stored in the target inbox");

  // Evidence: the only push for the arrival is the custom notifications/h2a
  // method, which Claude Code does not surface into the conversation.
  const pushed = [];
  const dispatcher = new NotificationDispatcher(new SessionRegistry(f.root), f.store, f.root,
    (n) => { pushed.push(n.method); }, 1000);
  dispatcher.tick();
  assert.ok(pushed.every((method) => method === "notifications/h2a"), JSON.stringify(pushed));

  // Contract: no silent drop — the sender sees an explicit not-surfaced status.
  assert.equal(sent.surfaced, false, JSON.stringify(sent));
  assert.equal(sent.delivery, "stored_unsurfaced");
  assert.match(sent.notice, /h2a_inbox/);
});

test("signed send to a wakeable live host keeps the plain delivered result", t => {
  const f = fixture(t, "codex");
  const sent = f.send();
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.surfaced, undefined);
  assert.equal(sent.delivery, undefined);
});
