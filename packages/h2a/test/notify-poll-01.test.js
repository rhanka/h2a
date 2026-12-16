import assert from "node:assert/strict";
import test from "node:test";

import * as notificationsModule from "../dist/runtime/mcp/notifications.js";

const { NotificationDispatcher } = notificationsModule;

/**
 * NOTIFY-POLL-01 (CENTRAL-BOUND-01 §4B): one central-level poller per store/root
 * scans presence, blockages, inboxes and negotiation journals ONCE per cadence and
 * publishes one immutable snapshot to every attachment dispatcher. Today each
 * attachment's dispatcher repeats the whole scan on its own timer.
 */
const ROOT = "/nonexistent-h2a-notify-poll-root";

function sharedPoller() {
  const Poller = notificationsModule.NotificationSnapshotPoller;
  assert.equal(typeof Poller, "function", "central NotificationSnapshotPoller is not implemented");
  return Poller;
}

function session({ sessionId, instance, topics = [], negotiations = [], scopes = [] }) {
  return {
    sessionId,
    instance,
    host: "host:test",
    interests: { scopes, negotiations },
    subscribedTopics: topics
  };
}

function countingStore(counts) {
  return {
    readInbox(instance) {
      counts.inbox += 1;
      return [{ id: `env:${instance}` }];
    },
    readNegotiationJournal() {
      counts.journal += 1;
      return [{ seq: 1 }, { seq: 2 }];
    }
  };
}

/** Thirty attachment dispatchers, each with one session on the same demand. */
function attachThirty(poller, store, counts, peerOf) {
  const sinks = [];
  for (let index = 0; index < 30; index++) {
    const received = [];
    sinks.push(received);
    const own = session({
      sessionId: `sess:attachment-${index}`,
      instance: "shared:inbox",
      topics: ["presence.peer_joined", "inbox.envelope_arrived", "negotiation.event_appended"],
      negotiations: ["neg:1"]
    });
    const registry = {
      list: () => [own],
      scanFresh: () => {
        counts.registry += 1;
        return peerOf();
      }
    };
    const dispatcher = new NotificationDispatcher(registry, store, ROOT, (n) => received.push(n), 5000);
    dispatcher.useSharedPoller(poller);
  }
  return sinks;
}

test("thirtyAttachmentsShareOnePresenceScan", () => {
  const Poller = sharedPoller();
  let clock = 1_000_000;
  const counts = { presence: 0, registry: 0, inbox: 0, journal: 0 };
  const peer = session({ sessionId: "sess:peer", instance: "peer:one" });
  const store = countingStore(counts);
  const poller = new Poller({
    store,
    root: ROOT,
    now: () => clock,
    scanFreshPeers: () => {
      counts.presence += 1;
      return [peer];
    }
  }, 5000);

  const sinks = attachThirty(poller, store, counts, () => [peer]);

  poller.poll();
  assert.equal(counts.presence, 1, "one shared presence scan per cadence for every attachment");
  assert.equal(counts.registry, 0, "no attachment scans presence on its own once it shares the poller");
  assert.equal(counts.inbox, 1, "one shared inbox read for the shared instance");
  assert.equal(counts.journal, 1, "one shared negotiation tail read");
  for (const received of sinks) {
    assert.equal(received.length, 3, "every attachment consumed the one snapshot");
  }

  clock += 4000;
  poller.poll();
  assert.equal(counts.presence, 1, "a poll inside the cadence reuses the published snapshot");

  clock += 2000;
  poller.poll();
  assert.equal(counts.presence, 2, "the next cadence scans once for all thirty attachments");
  assert.equal(counts.registry, 0, "still no per-attachment presence scan");
});

test("meshPollDoesNotTriggerDuplicateTick", () => {
  const Poller = sharedPoller();
  let clock = 2_000_000;
  const counts = { presence: 0, registry: 0, inbox: 0, journal: 0 };
  const first = session({ sessionId: "sess:peer-1", instance: "peer:one" });
  const second = session({ sessionId: "sess:peer-2", instance: "peer:two" });
  let peers = [first];
  const store = countingStore(counts);
  const poller = new Poller({
    store,
    root: ROOT,
    now: () => clock,
    scanFreshPeers: () => {
      counts.presence += 1;
      return peers;
    }
  }, 5000);
  const sinks = attachThirty(poller, store, counts, () => peers);

  // The attachment's own 5 s timer publishes the shared snapshot.
  poller.poll();
  assert.equal(counts.presence, 1);

  // The cluster-mesh poll (stdio.ts) arrives inside the mesh cadence: it must
  // consume the published snapshot, not start another complete scan.
  clock += 250;
  poller.poll(1000);
  assert.equal(counts.presence, 1, "mesh poll inside the cadence triggers no duplicate scan");

  // At the mesh cadence it drives ONE shared scan for all attachments, never one each.
  peers = [first, second];
  clock += 1000;
  poller.poll(1000);
  assert.equal(counts.presence, 2, "mesh cadence scans once for the whole central");
  assert.equal(counts.registry, 0, "no attachment re-ticks itself on the mesh poll");
  for (const received of sinks) {
    assert.equal(received.filter((n) => n.params.topic === "presence.peer_joined").length, 2);
  }
});

test("detachedSubscriberStopsReceivingSnapshots", () => {
  const Poller = sharedPoller();
  let clock = 3_000_000;
  const counts = { presence: 0, registry: 0, inbox: 0, journal: 0 };
  let peers = [session({ sessionId: "sess:peer-1", instance: "peer:one" })];
  const store = countingStore(counts);
  const poller = new Poller({
    store,
    root: ROOT,
    now: () => clock,
    scanFreshPeers: () => {
      counts.presence += 1;
      return peers;
    }
  }, 1000);

  const keptReceived = [];
  const droppedReceived = [];
  const build = (sessionId, received) => {
    const own = session({ sessionId, instance: "shared:inbox", topics: ["presence.peer_joined"] });
    const registry = { list: () => [own], scanFresh: () => [] };
    return new NotificationDispatcher(registry, store, ROOT, (n) => received.push(n), 5000);
  };
  const kept = build("sess:kept", keptReceived);
  const dropped = build("sess:dropped", droppedReceived);
  kept.useSharedPoller(poller);
  dropped.useSharedPoller(poller);

  poller.poll();
  assert.equal(keptReceived.length, 1);
  assert.equal(droppedReceived.length, 1);

  // A detached attachment (closed transport) hands its dispatcher back: the
  // central poller must drop the subscription, not keep publishing to it.
  dropped.start();
  dropped.stop();

  peers = [...peers, session({ sessionId: "sess:peer-2", instance: "peer:two" })];
  clock += 1000;
  poller.poll();
  assert.equal(counts.presence, 2);
  assert.equal(droppedReceived.length, 1, "a detached subscriber receives no further snapshot");
  assert.equal(keptReceived.length, 2, "the live subscriber still consumes the shared snapshot");
});
