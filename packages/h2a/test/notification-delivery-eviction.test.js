import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { NotificationDispatcher } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/notifications";

// CENTRAL-BOUND-01 CB01-05 (Q1): delivered notification payloads are evicted
// and replaced by compact digest-to-sequence tombstones retained for 24 hours
// capped at 4096 entries (oldest evicted first). Inside the window a replay
// reuses its sequence; beyond it a replay receives a new sequence. Truncation
// records are bounded the same way. Checkpoint serialization stays < 4 MiB.

const DAY_MS = 24 * 60 * 60 * 1000;

function harness(topics, negotiations = []) {
  const session = {
    sessionId: "sess:own",
    instance: "own:one",
    host: "host:test",
    interests: { scopes: [], negotiations },
    subscribedTopics: topics
  };
  let inbox = [];
  let tail = { count: 0, last: { seq: 0 } };
  const store = {
    scanInboxGroups: () => new Map(inbox.map(id => [id, []])),
    readNegotiationJournalTail: () => tail
  };
  const registry = { list: () => [session], scanFresh: () => [session] };
  return {
    registry,
    store,
    setInbox(ids) {
      inbox = ids;
    },
    setTail(next) {
      tail = next;
    }
  };
}

function replay(dispatcher, h, id) {
  h.setInbox([]);
  dispatcher.tick();
  h.setInbox([id]);
  dispatcher.tick();
}

test("deliveredPayloadEvictedTombstoneReusesSequence", (t) => {
  const root = mkdtempSync(join(tmpdir(), "h2a-cb01-05-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = harness(["inbox.envelope_arrived"]);
  const seen = [];
  const sink = (_n, sequence) => {
    seen.push(sequence);
    return { accepted: true };
  };
  const dispatcher = new NotificationDispatcher(h.registry, h.store, root, sink, 1000);
  h.setInbox(["e1"]);
  dispatcher.tick();
  assert.equal(seen.at(-1), 1);
  const outstanding = dispatcher.checkpointState();
  assert.notEqual(outstanding.notifications[0].notification, undefined);
  dispatcher.markDelivered(1);
  const delivered = dispatcher.checkpointState();
  assert.equal(delivered.deliveredSequence, 1);
  assert.equal(delivered.notifications.length, 1);
  const tombstone = delivered.notifications[0];
  assert.equal(tombstone.sequence, 1);
  assert.equal(tombstone.delivered, true);
  assert.equal(tombstone.applicationAcknowledged, false);
  assert.equal(typeof tombstone.key, "string");
  assert.equal(tombstone.notification, undefined, "delivered payload must be evicted");
  replay(dispatcher, h, "e1");
  assert.equal(seen.at(-1), 1, "replay inside the window reuses the sequence");
  assert.equal(dispatcher.checkpointState().producedSequence, 1);
});

test("tombstoneCapEvictsOldestFirst", (t) => {
  const root = mkdtempSync(join(tmpdir(), "h2a-cb01-05-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = harness(["inbox.envelope_arrived"]);
  const seen = [];
  const sink = (_n, sequence) => {
    seen.push(sequence);
    return { accepted: true, delivered: true };
  };
  const dispatcher = new NotificationDispatcher(h.registry, h.store, root, sink, 1000);
  for (let i = 0; i < 4097; i++) {
    h.setInbox([`e${i}`]);
    dispatcher.tick();
  }
  const state = dispatcher.checkpointState();
  assert.equal(state.producedSequence, 4097);
  assert.equal(state.deliveredSequence, 4097);
  assert.equal(state.notifications.length, 4096, "tombstones capped at 4096");
  replay(dispatcher, h, "e0");
  assert.notEqual(seen.at(-1), 1, "the oldest tombstone was evicted, replay is new");
  assert.equal(seen.at(-1), 4098);
  replay(dispatcher, h, "e4096");
  assert.equal(seen.at(-1), 4097, "the newest tombstone still reuses its sequence");
});

test("tombstoneExpiresAfter24Hours", (t) => {
  const root = mkdtempSync(join(tmpdir(), "h2a-cb01-05-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let clock = 1_700_000_000_000;
  t.mock.method(Date, "now", () => clock);
  const h = harness(["inbox.envelope_arrived"]);
  const seen = [];
  const sink = (_n, sequence) => {
    seen.push(sequence);
    return { accepted: true };
  };
  const dispatcher = new NotificationDispatcher(h.registry, h.store, root, sink, 1000);
  h.setInbox(["e1"]);
  dispatcher.tick();
  dispatcher.markDelivered(1);
  clock += 23 * 60 * 60 * 1000;
  replay(dispatcher, h, "e1");
  assert.equal(seen.at(-1), 1, "23h after delivery the sequence is still reused");
  clock += 60 * 60 * 1000 + 1;
  assert.equal(dispatcher.checkpointState().notifications.length, 0, "expired tombstone pruned");
  replay(dispatcher, h, "e1");
  assert.equal(seen.at(-1), 2, "beyond 24h a replay receives a new sequence");
  assert.equal(dispatcher.checkpointState().producedSequence, 2);
});

test("checkpointSizeStaysBelow4MiBAfterManyDeliveries", (t) => {
  const root = mkdtempSync(join(tmpdir(), "h2a-cb01-05-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = harness(["inbox.envelope_arrived"]);
  const padding = "x".repeat(8000);
  const sink = () => ({ accepted: true, delivered: true });
  const dispatcher = new NotificationDispatcher(h.registry, h.store, root, sink, 1000);
  for (let i = 0; i < 600; i++) {
    h.setInbox([`e${i}-${padding}`]);
    dispatcher.tick();
  }
  const state = dispatcher.checkpointState();
  assert.equal(state.notifications.length, 600);
  for (const entry of state.notifications) {
    assert.equal(entry.notification, undefined, "no delivered payload retained");
  }
  const bytes = Buffer.byteLength(JSON.stringify(state));
  assert.ok(bytes < 4 * 1024 * 1024, `checkpoint ${bytes} bytes must stay below 4 MiB`);
});

test("outOfOrderDeliveryAdvancesWatermarkOnce", (t) => {
  const root = mkdtempSync(join(tmpdir(), "h2a-cb01-05-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = harness(["inbox.envelope_arrived"]);
  const sink = () => ({ accepted: false });
  const dispatcher = new NotificationDispatcher(h.registry, h.store, root, sink, 1000);
  h.setInbox(["e1", "e2", "e3"]);
  dispatcher.tick();
  assert.equal(dispatcher.checkpointState().producedSequence, 3);
  dispatcher.markDelivered(3);
  assert.equal(dispatcher.checkpointState().deliveredSequence, 0);
  dispatcher.markDelivered(3);
  assert.equal(dispatcher.checkpointState().deliveredSequence, 0, "repeat delivery is a no-op");
  dispatcher.markDelivered(1);
  assert.equal(dispatcher.checkpointState().deliveredSequence, 1);
  dispatcher.markDelivered(2);
  assert.equal(dispatcher.checkpointState().deliveredSequence, 3);
  assert.throws(() => dispatcher.markDelivered(99), /notification_sequence_unknown/);
  assert.throws(() => dispatcher.markDelivered(1.5), /notification_sequence_unknown/);
});

test("watermarkAfterTombstoneCapEviction", (t) => {
  const root = mkdtempSync(join(tmpdir(), "h2a-cb01-05-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = harness(["inbox.envelope_arrived"]);
  let autoDeliver = false;
  const sink = () => autoDeliver
    ? { accepted: true, delivered: true }
    : { accepted: true };
  const dispatcher = new NotificationDispatcher(h.registry, h.store, root, sink, 1000);
  h.setInbox(["e1", "e2"]);
  dispatcher.tick();
  assert.equal(dispatcher.checkpointState().producedSequence, 2);
  dispatcher.markDelivered(2);
  assert.equal(dispatcher.checkpointState().deliveredSequence, 0);
  autoDeliver = true;
  for (let i = 3; i <= 4098; i++) {
    h.setInbox([`f${i}`]);
    dispatcher.tick();
  }
  const evicted = dispatcher.checkpointState();
  assert.equal(evicted.producedSequence, 4098);
  assert.equal(evicted.deliveredSequence, 0, "sequence 1 still outstanding");
  assert.equal(evicted.notifications.some((n) => n.sequence === 2), false);
  dispatcher.markDelivered(1);
  assert.equal(dispatcher.checkpointState().deliveredSequence, 4098);
});

test("watermarkAfterTombstoneTtlEviction", (t) => {
  const root = mkdtempSync(join(tmpdir(), "h2a-cb01-05-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let clock = 1_700_000_000_000;
  t.mock.method(Date, "now", () => clock);
  const h = harness(["inbox.envelope_arrived"]);
  const sink = () => ({ accepted: true });
  const dispatcher = new NotificationDispatcher(h.registry, h.store, root, sink, 1000);
  h.setInbox(["e1", "e2"]);
  dispatcher.tick();
  dispatcher.markDelivered(2);
  assert.equal(dispatcher.checkpointState().deliveredSequence, 0);
  clock += DAY_MS + 1;
  const pruned = dispatcher.checkpointState();
  assert.equal(pruned.notifications.some((n) => n.sequence === 2), false);
  assert.equal(pruned.deliveredSequence, 0);
  dispatcher.markDelivered(1);
  assert.equal(dispatcher.checkpointState().deliveredSequence, 2);
});

test("truncationsBoundedAndExpiring", (t) => {
  const root = mkdtempSync(join(tmpdir(), "h2a-cb01-05-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let clock = 1_700_000_000_000;
  t.mock.method(Date, "now", () => clock);
  const h = harness(["negotiation.event_appended"], ["neg:1"]);
  const sink = () => ({ accepted: true, delivered: true });
  const dispatcher = new NotificationDispatcher(h.registry, h.store, root, sink, 1000);
  h.setTail({ count: 5000, last: { seq: 0 } });
  dispatcher.tick();
  assert.equal(dispatcher.checkpointState().truncation.length, 0);
  for (let i = 1; i <= 4097; i++) {
    h.setTail({ count: 5000 - i, last: { seq: i } });
    dispatcher.tick();
  }
  const bounded = dispatcher.checkpointState().truncation;
  assert.equal(bounded.length, 4096, "truncations capped like tombstones");
  assert.equal(bounded[0].previousCount, 4999, "oldest truncation evicted first");
  assert.equal(bounded.at(-1).count, 903);
  clock += DAY_MS + 1;
  assert.equal(dispatcher.checkpointState().truncation.length, 0, "expired truncations pruned");
});
