import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { signEnvelope } from "@sentropic/h2a";
import { createLocalStore, createMcpServer } from "../dist/index.js";
import { recordIdentityAlias } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/migration";
import { inboxDir } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/paths";
import { sharedNotificationPoller } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/notifications";

const self = "claude:orchard:111111111111", sibling = "claude:orchard:222222222222";
const unknown = { pending: null, asOf: null };
const intervalMs = 5000;
const observed = pending => ({ pending, asOf: new Date(Date.now()).toISOString() });
const by = "claude:garden:333333333333";
const privateKeyPem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
function message(id) {
  return signEnvelope({
    id, type: "event", protocol: "sentropic.h2a", version: "0.1",
    actor: { instance: by, role: "AGENTS", scope: "scope:default" }, target: { instance: self },
    body: { kind: "message", text: "fixture mail" }, createdAt: "2026-01-01T00:00:00.000Z"
  }, { by, privateKeyPem });
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "h2a-mail-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createLocalStore({ root });
  function attach(instance, sessionId, sink) {
    const binding = { state: "identity_ready", instance, sessionId, attemptId: "one", signingAvailable: true };
    const server = createMcpServer({ root, store, notifications: { intervalMs, sink },
      identity: { status: () => ({ ...binding }), retry: () => false } });
    server.sessions.open({ instance, sessionId, subscribedTopics: ["inbox.envelope_arrived"] });
    t.after(() => server.notifications.stop());
    const status = () => JSON.parse(server.callTool("h2a_identity_status", {}).content[0].text).inbox;
    const discover = () => server.callTool("h2a_discover_sessions", { instance: sibling });
    return { server, status, discover, binding };
  }
  return { root, store, attach };
}

test("pending_unknown_zero_backlog_error_and_sibling_share_one_scan", t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { root, store, attach } = fixture(t);
  const legacy = "claude:orchard";
  for (const [index, instance] of [self, sibling].entries()) {
    recordIdentityAlias(root, { legacyInstance: legacy, instance, adoptedKeyring: false,
      at: new Date(now + index).toISOString() });
  }
  store.putInboxMessage(self, message("first"));
  store.putInboxMessage(legacy, message("first"));
  store.putInboxMessage(legacy, message("second"));
  const copies = store.scanInboxGroups(self).get("first");
  assert.equal(copies.length, 2);
  assert.notEqual(copies[0].file, copies[1].file);
  assert.deepEqual(copies[0].bytes, copies[1].bytes);
  const arrivals = [], duringDelivery = [];
  const owner = attach(self, "sess:owner", n => {
    arrivals.push(n.params.data.envelopeId);
    duringDelivery.push(owner.status(), other.status());
  });
  const other = attach(sibling, "sess:other", () => assert.fail("sibling received owner mail"));
  const twin = attach(self, "sess:twin", () => ({ accepted: false }));
  const poller = sharedNotificationPoller(store, intervalMs);
  for (const { server } of [owner, other, twin]) server.notifications.useSharedPoller(poller);
  const scan = t.mock.method(store, "scanInboxGroups");
  assert.deepEqual(owner.status(), unknown);
  assert.deepEqual(owner.discover().inbox, unknown);
  assert.equal(scan.mock.callCount(), 0);
  poller.poll();
  assert.deepEqual(duringDelivery, [observed(2), observed(0), observed(2), observed(0)]);
  assert.deepEqual(twin.status(), observed(2), "rejected delivery does not suppress backlog");
  const filtered = owner.discover();
  assert.deepEqual(filtered.sessions.map(s => s.instance), [sibling]);
  assert.deepEqual(filtered.inbox, observed(2));
  assert.deepEqual(other.discover().inbox, observed(0));
  assert.deepEqual(scan.mock.calls.map(c => c.arguments[0]), [self, sibling]);
  assert.ok(!JSON.stringify(poller.current, (_, value) => value instanceof Map ? [...value] : value).includes("fixture mail"));

  const broken = join(inboxDir(store.paths, legacy), "broken.json");
  for (const bytes of ["{", "{}"]) {
    now += intervalMs;
    writeFileSync(broken, bytes);
    poller.poll();
    assert.deepEqual(owner.status(), unknown);
    assert.deepEqual(other.status(), observed(0));
  }
  rmSync(broken);
  now += intervalMs;
  poller.poll();
  assert.deepEqual(arrivals, ["first", "second"], "failed scans preserved the previous diff");
  assert.deepEqual(owner.status(), observed(2));
  assert.equal(scan.mock.callCount(), 8);
  assert.equal(store.popInboxMessage(self, "first").id, "first");
  assert.deepEqual(owner.status(), unknown);
  assert.deepEqual(twin.status(), unknown);
  assert.deepEqual(other.status(), observed(0));
  now += intervalMs;
  poller.poll();
  assert.deepEqual(owner.status(), observed(1));
  twin.server.notifications.stop();
  assert.deepEqual(twin.status(), unknown);
  assert.deepEqual(owner.status(), observed(1));
  const resumed = attach(self, "sess:resumed");
  resumed.server.notifications.useSharedPoller(poller);
  assert.deepEqual(resumed.status(), unknown);
  now += intervalMs;
  poller.poll();
  assert.deepEqual(resumed.status(), observed(1));
  now += 2 * intervalMs + 1;
  assert.deepEqual(owner.status(), unknown);
});

test("legacy-only pop and corrupt alias evidence invalidate the observation", t => {
  const { root, store, attach } = fixture(t);
  const legacy = "claude:orchard";
  recordIdentityAlias(root, { instance: self, legacyInstance: legacy, adoptedKeyring: false, at: new Date().toISOString() });
  const { server, status } = attach(self, "sess:legacy");
  const tick = () => server.notifications.tick();
  store.putInboxMessage(legacy, message("older"));
  tick();
  assert.equal(status().pending, 1);
  assert.equal(store.popInboxMessage(self, "older").id, "older");
  assert.deepEqual(status(), unknown);
  tick();
  assert.equal(status().pending, 0);
  const aliases = join(root, "identity", "aliases.jsonl");
  rmSync(aliases);
  mkdirSync(aliases); // an alias log that is not a regular file cannot be read at all
  assert.throws(() => store.scanInboxGroups(self), { message: "Incomplete inbox scan" });
  tick();
  assert.deepEqual(status(), unknown);
});

test("a garbage alias row is skipped and the status keeps a dated count", t => {
  const { root, store, attach } = fixture(t);
  const legacy = "claude:orchard", aliases = join(root, "identity", "aliases.jsonl");
  recordIdentityAlias(root, { instance: self, legacyInstance: legacy, adoptedKeyring: false, at: new Date().toISOString() });
  const { server, status } = attach(self, "sess:garbage");
  const tick = () => server.notifications.tick();
  store.putInboxMessage(self, message("own"));
  store.putInboxMessage(legacy, message("older"));
  appendFileSync(aliases, "private fixture text\n");
  assert.deepEqual([...store.scanInboxGroups(self).keys()].sort(), ["older", "own"]);
  tick();
  assert.equal(status().pending, 2, "the valid claim beside the garbage row still counts");
  assert.notEqual(status().asOf, null);
  // When the damaged row was the only claim, its legacy mail is not counted and the status does not say so.
  writeFileSync(aliases, "private fixture text\n");
  assert.deepEqual([...store.scanInboxGroups(self).keys()], ["own"]);
  tick();
  assert.equal(status().pending, 1);
  assert.notEqual(status().asOf, null);
});

test("standalone count follows the current subscribed binding even without a sink", t => {
  const { store, attach } = fixture(t);
  const { server, binding, status } = attach(self, "sess:solo");
  const tick = () => server.notifications.tick();
  store.putInboxMessage(self, message("old"));
  tick();
  assert.equal(status().pending, 1);
  binding.attemptId = "two";
  assert.deepEqual(status(), unknown);
  tick();
  assert.equal(status().pending, 1);
  server.sessions.open({ ...binding, subscribedTopics: [] });
  assert.deepEqual(status(), unknown);
  tick();
  assert.deepEqual(status(), unknown);
  server.sessions.open({ ...binding, subscribedTopics: ["inbox.envelope_arrived"] });
  assert.deepEqual(status(), unknown);
  tick();
  assert.equal(status().pending, 1);
  binding.instance = sibling;
  assert.deepEqual(status(), unknown);
  binding.instance = self;
  server.sessions.close(binding.sessionId);
  assert.deepEqual(status(), unknown);
});

test("claude_skill_checks_pending_on_resume_without_push", () => {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\s+/g, " ");
  for (const doc of [read("../skills/h2a/SKILL.md"), read("../../../docs/tutorial-cross-cli.md")]) {
    for (const rule of [/h2a_identity_status/, /inbox\.pending/, /active .*turn/i, /resume/i, /reconnect/i,
      /unknown/i, /cached zero/i, /unverified/i, /h2a_send/, /recipient_not_live/]) {
      assert.ok(rule.test(doc), `missing receive guidance ${rule}`);
    }
    assert.ok(!/notifications\/h2a|push fires|deposited for (?:its )?wake|calls `h2a_inbox put`|pop as soon/i.test(doc));
  }
});
