import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { createLocalStore, writePresence } from "../dist/index.js";
import * as notificationsModule from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/notifications";
import { runMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/stdio";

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
    scanInboxGroups(instance) {
      counts.inbox += 1;
      return new Map([[`env:${instance}`, []]]);
    },
    readNegotiationJournalTail() {
      counts.journal += 1;
      return { count: 2, last: { seq: 2 } };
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

test("throwingSubscriberDoesNotAbortFanoutOrSuppressRetries", () => {
  const Poller = sharedPoller();
  let clock = 4_000_000;
  const counts = { presence: 0, inbox: 0, journal: 0 };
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

  const rawConsumer = { followedSessions: [], tick() { throw new Error("raw consumer boom"); } };
  poller.subscribe(rawConsumer);

  let failFirst = true;
  const receivedA = [], errorsA = [], receivedB = [];
  const makeDisp = (sessionId, sink, onError) => new NotificationDispatcher(
    { list: () => [session({ sessionId, instance: "shared:inbox", topics: ["presence.peer_joined"] })], scanFresh: () => [] },
    store, ROOT, sink, 5000, onError
  );
  const dispA = makeDisp("sess:a", (n) => {
    if (failFirst) { failFirst = false; throw new Error("sink A boom"); }
    receivedA.push(n);
  }, (err) => errorsA.push(err));
  const dispB = makeDisp("sess:b", (n) => receivedB.push(n));
  dispA.useSharedPoller(poller);
  dispB.useSharedPoller(poller);

  // Neither the raw throwing subscriber nor dispA throwing may abort fan-out to dispB.
  assert.doesNotThrow(() => poller.poll());
  assert.equal(counts.presence, 1);
  assert.equal(receivedB.length, 1, "healthy subscriber still receives the snapshot");
  assert.equal(errorsA.length, 1, "throwing dispatcher reports its error");
  assert.equal(receivedA.length, 0);

  // Retries within the same cadence must NOT be suppressed, and must NOT rescan.
  clock += 100;
  assert.doesNotThrow(() => poller.poll());
  assert.equal(counts.presence, 1, "retry within cadence reuses the current snapshot");
  assert.equal(receivedA.length, 1, "previously throwing subscriber retries and succeeds");
  assert.equal(receivedB.length, 1, "healthy subscriber is not re-notified");
});

test("journalReadFailurePreservesBaselineAndReportsError", () => {
  const Poller = sharedPoller();
  let clock = 5_000_000;
  let shouldThrow = false;
  let journal = [{ seq: 1 }, { seq: 2 }];
  const store = {
    scanInboxGroups: () => new Map(),
    readNegotiationJournalTail() {
      if (shouldThrow) throw new Error("EIO journal read");
      return { count: journal.length, last: journal.at(-1) };
    }
  };
  const runCase = (drive, dispatcher, errors, received) => {
    drive();
    assert.equal(received.length, 1);
    assert.equal(received[0].params.data.totalEntries, 2);

    shouldThrow = true;
    clock += 5000;
    assert.doesNotThrow(drive);
    assert.equal(errors.length, 1, "journal read failure is reported");
    assert.equal(received.length, 1, "no fabricated truncation notification emitted");
    assert.equal(dispatcher.checkpointState().truncation.length, 0, "no fabricated truncation recorded");
    assert.equal(dispatcher.checkpointState().snapshots[0].negotiations[0].count, 2, "previous baseline preserved");

    shouldThrow = false;
    clock += 5000;
    drive();
    assert.equal(received.length, 1, "no false append emitted upon recovery");

    journal = [{ seq: 1 }, { seq: 2 }, { seq: 3 }];
    clock += 5000;
    drive();
    assert.equal(received.length, 2);
    assert.equal(received[1].params.data.newEntries, 1);
    assert.equal(received[1].params.data.totalEntries, 3);
  };

  // Shared poller mode
  const poller = new Poller({ store, root: ROOT, now: () => clock, scanFreshPeers: () => [] }, 5000);
  const sharedRec = [], sharedErr = [];
  const sharedDisp = new NotificationDispatcher(
    { list: () => [session({ sessionId: "sess:shared", instance: "i:1", topics: ["negotiation.event_appended"], negotiations: ["neg:1"] })], scanFresh: () => [] },
    store, ROOT, (n) => sharedRec.push(n), 5000, (e) => sharedErr.push(e)
  );
  sharedDisp.useSharedPoller(poller);
  runCase(() => poller.poll(), sharedDisp, sharedErr, sharedRec);

  // Standalone mode (no shared poller)
  journal = [{ seq: 1 }, { seq: 2 }];
  const soloRec = [], soloErr = [];
  const soloDisp = new NotificationDispatcher(
    { list: () => [session({ sessionId: "sess:solo", instance: "i:2", topics: ["negotiation.event_appended"], negotiations: ["neg:1"] })], scanFresh: () => [] },
    store, ROOT, (n) => soloRec.push(n), 5000, (e) => soloErr.push(e)
  );
  runCase(() => soloDisp.tick(), soloDisp, soloErr, soloRec);
});

test("publishedSnapshotIsDeeplyImmutableAcrossSubscribers", () => {
  const Poller = sharedPoller();
  const counts = { inbox: 0, journal: 0 };
  const store = countingStore(counts);
  const peer = session({ sessionId: "sess:peer", instance: "peer:one", scopes: ["scope:a"], negotiations: ["neg:1"] });
  const poller = new Poller({ store, root: ROOT, now: () => 6_000_000, scanFreshPeers: () => [peer] }, 5000);

  const seenBySub2 = [];
  const sub1 = new NotificationDispatcher(
    { list: () => [session({ sessionId: "sess:1", instance: "shared:inbox", topics: ["presence.peer_joined", "inbox.envelope_arrived", "negotiation.event_appended"], negotiations: ["neg:1"] })], scanFresh: () => [] },
    store, ROOT, (n) => {
      if (n.params.topic === "presence.peer_joined") {
        assert.throws(() => n.params.data.peer.interests.scopes.push("tampered"), TypeError);
        assert.throws(() => n.params.data.peer.interests.negotiations.push("neg:tampered"), TypeError);
      }
    }, 5000
  );
  const sub2 = new NotificationDispatcher(
    { list: () => [session({ sessionId: "sess:2", instance: "shared:inbox", topics: ["presence.peer_joined"] })], scanFresh: () => [] },
    store, ROOT, (n) => seenBySub2.push(n), 5000
  );
  sub1.useSharedPoller(poller);
  sub2.useSharedPoller(poller);
  poller.poll();

  assert.equal(Object.isFrozen(poller.current), true);
  assert.equal(Object.isFrozen(poller.current.peers), true);
  assert.equal(Object.isFrozen(poller.current.peers[0]), true);
  assert.equal(Object.isFrozen(poller.current.peers[0].interests), true);
  assert.equal(Object.isFrozen(poller.current.peers[0].interests.scopes), true);
  assert.equal(Object.isFrozen(poller.current.peers[0].interests.negotiations), true);
  assert.equal(Object.isFrozen(poller.current.blockages), true);
  assert.throws(() => poller.current.inboxIds.set("x", []), TypeError);
  assert.throws(() => poller.current.inboxIds.get("shared:inbox").push("tampered"), TypeError);
  assert.throws(() => poller.current.journals.set("x", { count: 9 }), TypeError);
  assert.deepEqual(seenBySub2[0].params.data.peer.interests.scopes, ["scope:a"]);
  assert.deepEqual(seenBySub2[0].params.data.peer.interests.negotiations, ["neg:1"]);
});

test("sharedPollerUsesCentralPresenceAndDoesNotRetainDetachedServer", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "h2a-notify-poll-r2-detach-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createLocalStore({ root, initialize: true });
  writePresence(root, {
    sessionId: "sess:peer-1",
    instance: "peer:one",
    pid: process.pid,
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date(Date.now() - 2000).toISOString(),
    state: "live",
    interests: { scopes: [], negotiations: [] },
    subscribedTopics: []
  });

  const ac1 = new AbortController(), stdin1 = new PassThrough(), stdout1 = new PassThrough(), stderr1 = new PassThrough();
  let server1;
  const run1 = runMcpStdio({
    root, workspaceRoot: root, store, centralAttachment: true,
    expiryMs: 1, notifyIntervalMs: 60_000,
    stdin: stdin1, stdout: stdout1, stderr: stderr1, signal: ac1.signal,
    onServer(s) { server1 = s; }
  });
  let scanFreshCalls = 0;
  const origScanFresh = server1.sessions.scanFresh.bind(server1.sessions);
  server1.sessions.scanFresh = (...args) => { scanFreshCalls += 1; return origScanFresh(...args); };

  const ac2 = new AbortController(), stdin2 = new PassThrough(), stdout2 = new PassThrough(), stderr2 = new PassThrough();
  const lines2 = [];
  stdout2.on("data", (chunk) => {
    for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) lines2.push(JSON.parse(line));
  });
  let server2;
  const run2 = runMcpStdio({
    root, workspaceRoot: root, store, centralAttachment: true,
    notifyIntervalMs: 60_000,
    stdin: stdin2, stdout: stdout2, stderr: stderr2, signal: ac2.signal,
    onServer(s) { server2 = s; }
  });
  t.after(async () => {
    ac2.abort(); stdin2.end();
    await Promise.race([run2.catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
  });

  // Detach the first attachment completely before driving the second.
  ac1.abort(); stdin1.end();
  await run1;

  server2.sessions.open({ instance: "att:two", pid: process.pid, subscribedTopics: ["presence.peer_joined"] });
  server2.notifications.tick();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(scanFreshCalls, 0, "shared poller must use central-owned presence, never attachment 1 server");
  assert.ok(
    lines2.some((n) => n.params?.topic === "presence.peer_joined" && n.params?.data?.peer?.sessionId === "sess:peer-1"),
    "attachment 1's short expiryMs must not poison the central poller after detach"
  );
});

test("productionStoreSharingAndMeshWiringIntegration", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "h2a-notify-poll-r2-mesh-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createLocalStore({ root, initialize: true });
  const reads = { inbox: 0, journal: 0 };
  const origInbox = store.scanInboxGroups.bind(store);
  const origJournal = store.readNegotiationJournalTail.bind(store);
  store.scanInboxGroups = (instance) => { reads.inbox += 1; return origInbox(instance); };
  store.readNegotiationJournalTail = (id) => { reads.journal += 1; return origJournal(id); };

  const startAttachment = (extra = {}) => {
    const ac = new AbortController(), stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const out = [];
    stdout.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) out.push(JSON.parse(line));
    });
    let server;
    const done = runMcpStdio({
      root, workspaceRoot: root, store, centralAttachment: true,
      agentPid: process.pid, stdin, stdout, stderr, signal: ac.signal,
      onServer(s) { server = s; }, ...extra
    });
    t.after(async () => {
      ac.abort(); stdin.end();
      await Promise.race([done.catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
    });
    return { server, out };
  };

  let meshDrains = 0, releaseFirstDrain, allowDrain;
  const drainGate = new Promise((r) => { allowDrain = r; });
  const firstDrainReady = new Promise((r) => { releaseFirstDrain = r; });
  const att1 = startAttachment({ notifyIntervalMs: 60_000 });
  const att2 = startAttachment({ notifyIntervalMs: 60_000 });
  const attMesh = startAttachment({
    autoOpen: { instance: "claude:mesh", host: "claude" },
    messageBackend: "cluster-mesh",
    clusterMesh: {
      instance: "claude:mesh",
      async drain() {
        await drainGate;
        meshDrains += 1;
        releaseFirstDrain?.();
        return { accepted: [], rejected: [] };
      }
    }
  });

  att1.server.callTool("h2a_register_instance", {
    registration: {
      id: "conductor:mesh", instance: "conductor:mesh", roles: ["CONDUCTOR"],
      scopes: ["scope:default"], capabilities: ["negotiate"], endpoints: [],
      publicKeys: [], acceptedPolicies: [], createdAt: new Date().toISOString()
    }
  });
  att1.server.callTool("h2a_open_negotiation", {
    record: {
      id: "neg:mesh-1", scope: "scope:default", parties: ["conductor:mesh"],
      subject: "mesh", status: "draft", requiredSigners: ["conductor:mesh"]
    }
  });
  att1.server.callTool("h2a_append_journal", {
    negotiationId: "neg:mesh-1",
    payload: { type: "event", actor: "conductor:mesh", body: { kind: "tick" }, createdAt: new Date().toISOString() }
  });
  att1.server.sessions.open({
    instance: "claude:shared", pid: process.pid,
    interests: { scopes: [], negotiations: ["neg:mesh-1"] },
    subscribedTopics: ["presence.peer_joined", "inbox.envelope_arrived", "negotiation.event_appended"]
  });
  att2.server.sessions.open({
    instance: "claude:shared", pid: process.pid,
    interests: { scopes: [], negotiations: ["neg:mesh-1"] },
    subscribedTopics: ["presence.peer_joined", "inbox.envelope_arrived", "negotiation.event_appended"]
  });
  att1.server.callTool("h2a_inbox", {
    action: "put",
    instance: "claude:shared",
    envelope: {
      protocol: "sentropic.h2a", version: "0.1", id: "env:mesh-int-1", type: "event",
      actor: { instance: "codex:sender", role: "CONDUCTOR", scope: "scope:default" },
      body: { kind: "test" }, createdAt: new Date().toISOString()
    }
  });

  attMesh.server.sessions.open({ instance: "claude:mesh", pid: process.pid, subscribedTopics: [] });

  reads.inbox = 0;
  reads.journal = 0;
  allowDrain();
  await firstDrainReady;
  await new Promise((r) => setTimeout(r, 50));

  assert.ok(meshDrains >= 1, "mesh receive loop drained");
  assert.equal(reads.inbox, 1, "mesh poll shared ONE store inbox read across attachments");
  assert.equal(reads.journal, 1, "mesh poll shared ONE store journal read across attachments");
  for (const att of [att1, att2]) {
    assert.ok(att.out.some((n) => n.params?.topic === "inbox.envelope_arrived" && n.params?.data?.envelopeId === "env:mesh-int-1"));
    assert.ok(att.out.some((n) => n.params?.topic === "negotiation.event_appended" && n.params?.data?.negotiationId === "neg:mesh-1"));
    assert.ok(att.out.some((n) => n.params?.topic === "presence.peer_joined" && n.params?.data?.peer?.instance === "claude:mesh"));
  }

  // Subsequent attachment tick inside the 1000 ms mesh cadence must reuse the shared snapshot.
  att2.server.notifications.tick(1000);
  assert.equal(reads.inbox, 1, "attachment tick inside mesh cadence triggers no duplicate store scan");
  assert.equal(reads.journal, 1, "attachment tick inside mesh cadence triggers no duplicate journal read");
  assert.ok(attMesh.server);
});
