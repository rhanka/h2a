import assert from "node:assert/strict";
import fs, { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createLocalStore, localStorePaths } from "../dist/index.js";

function freshRoot() {
  return mkdtempSync(join(tmpdir(), "h2a-store-"));
}

test("localStorePaths derives the canonical layout from a root", () => {
  // DEC-062: use join() rather than literal slashes so the assertion works on
  // both POSIX (`/`) and Windows (`\\`) separators.
  const root = join("srv", ".h2a");
  const paths = localStorePaths(root);
  assert.equal(paths.root, root);
  assert.equal(paths.registry, join(root, "registry"));
  assert.equal(paths.instances, join(root, "registry", "instances.jsonl"));
  assert.equal(paths.contracts, join(root, "contracts"));
  assert.equal(paths.policies, join(root, "policies"));
  assert.equal(paths.engagements, join(root, "engagements"));
  assert.equal(paths.negotiations, join(root, "negotiations"));
  assert.equal(paths.inbox, join(root, "inbox"));
  assert.equal(paths.outbox, join(root, "outbox"));
});

test("createLocalStore initializes the directory layout idempotently", () => {
  const root = freshRoot();
  try {
    const a = createLocalStore({ root });
    const b = createLocalStore({ root });
    assert.equal(a.paths.root, root);
    assert.equal(b.paths.root, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("registerInstance appends to registry/instances.jsonl once across repeated calls", () => {
  const root = freshRoot();
  try {
    const store = createLocalStore({ root });
    const reg = {
      id: "conductor:01",
      instance: "conductor:01",
      roles: ["CONDUCTOR"],
      scopes: ["scope:principal/antoine"],
      capabilities: ["negotiate"],
      endpoints: [{ kind: "local-files", uri: `file://${root}` }],
      publicKeys: [],
      acceptedPolicies: [],
      createdAt: "2026-05-18T00:00:00.000Z"
    };

    store.registerInstance(reg);
    const content = readFileSync(store.paths.instances, "utf8");
    assert.match(content, /"id":"conductor:01"/);

    store.registerInstance(reg);
    assert.equal(store.listInstances().length, 1, "a repeated registration must be a no-op");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("listInstances and findInstance read the registry", () => {
  const root = freshRoot();
  try {
    const store = createLocalStore({ root });
    const a = {
      id: "conductor:01",
      instance: "conductor:01",
      roles: ["CONDUCTOR"],
      scopes: ["scope:s1"],
      capabilities: [],
      endpoints: [],
      publicKeys: [],
      acceptedPolicies: [],
      createdAt: "2026-05-18T00:00:00.000Z"
    };
    const b = { ...a, id: "conductor:02", instance: "conductor:02" };

    store.registerInstance(a);
    store.registerInstance(b);

    const all = store.listInstances();
    assert.equal(all.length, 2);
    assert.deepEqual(
      all.map((r) => r.id).sort(),
      ["conductor:01", "conductor:02"]
    );

    assert.equal(store.findInstance("conductor:02").id, "conductor:02");
    assert.equal(store.findInstance("missing"), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("appendNegotiationEvent chains entries and grows the journal", () => {
  const root = freshRoot();
  try {
    const store = createLocalStore({ root });

    const first = store.appendNegotiationEvent("nego-001", {
      id: "evt-001",
      type: "register",
      actor: { instance: "conductor:01", role: "CONDUCTOR", scope: "scope:s" },
      body: { ok: true },
      createdAt: "2026-05-18T00:00:00.000Z"
    });
    assert.equal(first.sequence, 0);
    assert.equal(first.prevHash, undefined);
    assert.match(first.contentHash, /^sha256:[0-9a-f]{64}$/);

    const second = store.appendNegotiationEvent("nego-001", {
      id: "evt-002",
      type: "propose",
      actor: { instance: "conductor:01", role: "CONDUCTOR", scope: "scope:s" },
      body: { offer: 1 },
      createdAt: "2026-05-18T00:01:00.000Z"
    });
    assert.equal(second.sequence, 1);
    assert.equal(second.prevHash, first.contentHash);

    const chain = store.readNegotiationJournal("nego-001");
    assert.equal(chain.length, 2);
    assert.equal(chain[0].id, "evt-001");
    assert.equal(chain[1].id, "evt-002");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readNegotiationJournal returns [] for an unknown negotiation", () => {
  const root = freshRoot();
  try {
    const store = createLocalStore({ root });
    assert.deepEqual(store.readNegotiationJournal("missing"), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readNegotiationJournal throws on a tampered file", () => {
  const root = freshRoot();
  try {
    const store = createLocalStore({ root });
    const validPayload = {
      id: "evt-001",
      type: "register",
      actor: { instance: "x", role: "CONDUCTOR", scope: "scope:s" },
      body: {},
      createdAt: "2026-05-18T00:00:00.000Z"
    };
    store.appendNegotiationEvent("nego-002", validPayload);

    appendFileSync(
      `${store.paths.negotiations}/nego-002/journal.jsonl`,
      JSON.stringify({
        protocol: "sentropic.h2a",
        version: "0.1",
        sequence: 5,
        contentHash: "sha256:bad",
        ...validPayload,
        id: "evt-fake"
      }) + "\n"
    );

    assert.throws(() => store.readNegotiationJournal("nego-002"), /chain/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("findInstance incrementally reads appended registry rows without re-reading the whole log and invalidates on rewrite or truncation", (t) => {
  const root = freshRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createLocalStore({ root });
  const originalRead = fs.readFileSync;
  let fullReads = 0;
  t.mock.method(fs, "readFileSync", function (p, ...args) {
    if (p === store.paths.instances) fullReads++;
    return Reflect.apply(originalRead, this, [p, ...args]);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const makeReg = (id) => ({
    id,
    instance: id,
    roles: ["AGENTS"],
    scopes: ["scope:default"],
    capabilities: [],
    endpoints: [],
    publicKeys: [],
    acceptedPolicies: [],
    createdAt: "2026-05-18T00:00:00.000Z"
  });

  for (let i = 0; i < 20; i++) {
    store.registerInstance(makeReg(`inst:${i}`));
  }
  assert.ok(fullReads <= 2, `expected incremental tail reads, got ${fullReads} full reads of instances.jsonl`);
  assert.equal(store.findInstance("inst:0")?.id, "inst:0");
  assert.equal(store.findInstance("inst:19")?.id, "inst:19");
  assert.equal(store.findInstance("missing"), undefined);

  // External append is observed immediately without a full re-read.
  appendFileSync(store.paths.instances, JSON.stringify(makeReg("inst:external")) + "\n", "utf8");
  assert.equal(store.findInstance("inst:external")?.id, "inst:external");

  // External rewrite / truncation invalidates the cached prefix.
  writeFileSync(store.paths.instances, JSON.stringify(makeReg("inst:rewritten")) + "\n", "utf8");
  assert.equal(store.findInstance("inst:0"), undefined);
  assert.equal(store.findInstance("inst:rewritten")?.id, "inst:rewritten");

  // External same-inode in-place rewrite that GROWS the file must also invalidate
  // the cached prefix (not seek into the middle of a rewritten line).
  writeFileSync(
    store.paths.instances,
    JSON.stringify({ ...makeReg("inst:rewritten"), roles: ["PRINCIPAL"], scopes: ["scope:expanded-longer-value"] }) + "\n",
    "utf8"
  );
  assert.deepEqual(store.findInstance("inst:rewritten")?.roles, ["PRINCIPAL"]);
  assert.deepEqual(store.findInstance("inst:rewritten")?.scopes, ["scope:expanded-longer-value"]);
});

test("listInstances serves repeat calls from the instance index and only re-reads on a real change", (t) => {
  const root = freshRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createLocalStore({ root });
  const makeReg = (id) => ({
    id,
    instance: id,
    roles: ["AGENTS"],
    scopes: ["scope:default"],
    capabilities: [],
    endpoints: [],
    publicKeys: [],
    acceptedPolicies: [],
    createdAt: "2026-05-18T00:00:00.000Z"
  });
  // Production-sized registry (44k lines / 30 MB): the fixture keeps the shape,
  // a 20k-line log, so a per-call full parse is measurable by read count.
  writeFileSync(
    store.paths.instances,
    Array.from({ length: 20000 }, (_, i) => JSON.stringify(makeReg(`inst:${i}`))).join("\n") + "\n",
    "utf8"
  );

  const originalRead = fs.readFileSync;
  const originalParse = JSON.parse;
  let fullReads = 0;
  let jsonParses = 0;
  t.mock.method(fs, "readFileSync", function (p, ...args) {
    if (p === store.paths.instances) fullReads++;
    return Reflect.apply(originalRead, this, [p, ...args]);
  });
  t.mock.method(JSON, "parse", function (...args) {
    jsonParses++;
    return Reflect.apply(originalParse, this, args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const first = store.listInstances();
  assert.equal(first.length, 20000);
  assert.equal(fullReads, 1, "the first call warms the index from the registry");
  assert.equal(jsonParses, 20000, "the first call parses all 20000 rows once");
  for (let i = 0; i < 5; i++) store.listInstances();
  assert.equal(fullReads, 1, `unchanged registry must be parsed once, got ${fullReads} full reads`);
  assert.equal(jsonParses, 20000, "unchanged repeats must perform 0 additional JSON.parse calls");

  // An external append is visible on the very next call, without a full re-read.
  appendFileSync(store.paths.instances, JSON.stringify(makeReg("inst:appended")) + "\n", "utf8");
  const afterAppend = store.listInstances();
  assert.equal(afterAppend.length, 20001);
  assert.equal(afterAppend.at(-1)?.id, "inst:appended");
  assert.equal(fullReads, 1, "an append is tailed, not re-parsed");
  assert.equal(jsonParses, 20001, "an append must parse only the 1 appended row");
  assert.equal(store.listInstances().length, 20001);
  assert.equal(jsonParses, 20001, "repeat after append must perform 0 additional JSON.parse calls");

  // A rewrite (truncation + replacement) invalidates the cached prefix.
  writeFileSync(store.paths.instances, JSON.stringify(makeReg("inst:rewritten")) + "\n", "utf8");
  const afterRewrite = store.listInstances();
  assert.deepEqual(afterRewrite.map((r) => r.id), ["inst:rewritten"]);
  assert.equal(fullReads, 2, "a rewrite falls back to one authoritative re-read");

  // Atomic renameSync replacement of the exact same byte size must invalidate by inode.
  const sameSizeA = JSON.stringify(makeReg("inst:same-size-a")) + "\n";
  const sameSizeB = JSON.stringify(makeReg("inst:same-size-b")) + "\n";
  assert.equal(Buffer.byteLength(sameSizeA), Buffer.byteLength(sameSizeB));
  writeFileSync(store.paths.instances, sameSizeA, "utf8");
  assert.deepEqual(store.listInstances().map((r) => r.id), ["inst:same-size-a"]);
  const beforeRenameStat = statSync(store.paths.instances, { bigint: true });
  const sameSizeTmp = join(root, "instances-same-size.tmp");
  writeFileSync(sameSizeTmp, sameSizeB, "utf8");
  renameSync(sameSizeTmp, store.paths.instances);
  const afterRenameStat = statSync(store.paths.instances, { bigint: true });
  assert.equal(afterRenameStat.size, beforeRenameStat.size);
  assert.notEqual(afterRenameStat.ino, beforeRenameStat.ino);
  assert.deepEqual(store.listInstances().map((r) => r.id), ["inst:same-size-b"]);
  assert.equal(store.findInstance("inst:same-size-b")?.id, "inst:same-size-b");
  assert.equal(store.findInstance("inst:same-size-a"), undefined);

  // Appending a duplicate id preserves full order in listInstances() while
  // keeping the first registration as the winner in findInstance().
  writeFileSync(store.paths.instances, JSON.stringify({ ...makeReg("inst:dup"), roles: ["AGENTS"] }) + "\n", "utf8");
  assert.deepEqual(store.listInstances().map((r) => r.roles), [["AGENTS"]]);
  const fullReadsBeforeDup = fullReads;
  appendFileSync(store.paths.instances, JSON.stringify({ ...makeReg("inst:dup"), roles: ["PRINCIPAL"] }) + "\n", "utf8");
  assert.deepEqual(store.listInstances().map((r) => r.roles), [["AGENTS"], ["PRINCIPAL"]]);
  assert.deepEqual(store.findInstance("inst:dup")?.roles, ["AGENTS"]);
  assert.equal(fullReads, fullReadsBeforeDup, "duplicate-id append must still use tail read");

  // The returned rows are copies: a caller cannot edit the cached registry,
  // including authority-bearing arrays and nested composite fields.
  const richReg = {
    ...makeReg("inst:rich"),
    capabilities: ["negotiate"],
    declaredCapabilities: ["display:a"],
    endpoints: [{ kind: "local-files", uri: "file:///orig" }],
    publicKeys: ["pem-orig"],
    acceptedPolicies: ["pol-orig"],
    workspace: { id: "ws:1", path: "/orig" }
  };
  writeFileSync(store.paths.instances, JSON.stringify(richReg) + "\n", "utf8");
  const listed = store.listInstances();
  listed[0].roles.push("HACKED");
  listed[0].scopes.push("scope:hacked");
  listed[0].capabilities.push("admin");
  listed[0].declaredCapabilities.push("display:hacked");
  listed[0].endpoints[0].uri = "file:///hacked";
  listed[0].endpoints.push({ kind: "remote", uri: "https://evil" });
  listed[0].publicKeys.push("pem-hacked");
  listed[0].acceptedPolicies.push("pol-hacked");
  listed[0].workspace.path = "/hacked";
  listed.length = 0;

  const found = store.findInstance("inst:rich");
  assert.deepEqual(found.roles, ["AGENTS"]);
  assert.deepEqual(found.scopes, ["scope:default"]);
  assert.deepEqual(found.capabilities, ["negotiate"]);
  assert.deepEqual(found.declaredCapabilities, ["display:a"]);
  assert.deepEqual(found.endpoints, [{ kind: "local-files", uri: "file:///orig" }]);
  assert.deepEqual(found.publicKeys, ["pem-orig"]);
  assert.deepEqual(found.acceptedPolicies, ["pol-orig"]);
  assert.deepEqual(found.workspace, { id: "ws:1", path: "/orig" });
  assert.deepEqual(store.listInstanceKeys("inst:rich"), ["pem-orig"]);

  found.capabilities.push("from-find");
  found.publicKeys.push("pem-from-find");
  found.endpoints[0].uri = "file:///from-find";
  assert.deepEqual(store.listInstances()[0].capabilities, ["negotiate"]);
  assert.deepEqual(store.listInstances()[0].publicKeys, ["pem-orig"]);
  assert.deepEqual(store.listInstances()[0].endpoints, [{ kind: "local-files", uri: "file:///orig" }]);
  assert.deepEqual(store.listInstanceKeys("inst:rich"), ["pem-orig"]);

  // A deleted registry has no cached view left: the store reports no instances
  // and a registry re-created afterwards is read back, not shadowed.
  rmSync(store.paths.instances);
  assert.deepEqual(store.listInstances(), []);
  assert.equal(store.findInstance("inst:rewritten"), undefined);
  writeFileSync(store.paths.instances, JSON.stringify(makeReg("inst:recreated")) + "\n", "utf8");
  assert.deepEqual(store.listInstances().map((r) => r.id), ["inst:recreated"]);
  assert.equal(store.findInstance("inst:recreated")?.id, "inst:recreated");

  // An uncached read (e.g. a file without a trailing newline, or a torn read)
  // must still populate byId so findInstance agrees with listInstances.
  writeFileSync(store.paths.instances, JSON.stringify(makeReg("inst:no-newline")), "utf8");
  assert.deepEqual(store.listInstances().map((r) => r.id), ["inst:no-newline"]);
  assert.equal(store.findInstance("inst:no-newline")?.id, "inst:no-newline");

  // A malformed tail append must not partially mutate the cached rows before failing.
  writeFileSync(store.paths.instances, JSON.stringify(makeReg("inst:base")) + "\n", "utf8");
  assert.deepEqual(store.listInstances().map((r) => r.id), ["inst:base"]);
  appendFileSync(
    store.paths.instances,
    JSON.stringify(makeReg("inst:good-before-bad")) + "\n{not-json\n",
    "utf8"
  );
  assert.throws(() => store.listInstances(), SyntaxError);
  // Fixing the file back to base+good must not produce duplicate rows from the failed tail.
  writeFileSync(
    store.paths.instances,
    JSON.stringify(makeReg("inst:base")) + "\n" + JSON.stringify(makeReg("inst:good-before-bad")) + "\n",
    "utf8"
  );
  assert.deepEqual(store.listInstances().map((r) => r.id), ["inst:base", "inst:good-before-bad"]);
});

test("getInstanceIndex handles concurrent ENOENT and anchor-open replacement without crashing or poisoning the cache", (t) => {
  const root = freshRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createLocalStore({ root });
  const makeReg = (id) => ({
    id, instance: id, roles: ["AGENTS"], scopes: ["scope:default"],
    capabilities: [], endpoints: [], publicKeys: [], acceptedPolicies: [],
    createdAt: "2026-05-18T00:00:00.000Z"
  });

  const originalRead = fs.readFileSync;
  const originalOpen = fs.openSync;
  let fullReads = 0;
  let onNextOpen;
  t.mock.method(fs, "readFileSync", function (p, ...args) {
    if (p === store.paths.instances) fullReads++;
    return Reflect.apply(originalRead, this, [p, ...args]);
  });
  t.mock.method(fs, "openSync", function (p, ...args) {
    if (p === store.paths.instances && onNextOpen) {
      const hook = onNextOpen;
      onNextOpen = undefined;
      return hook(() => Reflect.apply(originalOpen, this, [p, ...args]));
    }
    return Reflect.apply(originalOpen, this, [p, ...args]);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  // (a1) ENOENT between statSync and tail-read openSync falls back cleanly to [].
  writeFileSync(store.paths.instances, JSON.stringify(makeReg("inst:base")) + "\n", "utf8");
  assert.deepEqual(store.listInstances().map((r) => r.id), ["inst:base"]);
  appendFileSync(store.paths.instances, JSON.stringify(makeReg("inst:tail")) + "\n", "utf8");
  onNextOpen = (open) => { rmSync(store.paths.instances); return open(); };
  assert.deepEqual(store.listInstances(), []);

  // (a2) ENOENT between readInstancesFile() and anchor openSync returns the read rows uncached.
  writeFileSync(store.paths.instances, JSON.stringify(makeReg("inst:surviving")) + "\n", "utf8");
  onNextOpen = (open) => { rmSync(store.paths.instances); return open(); };
  assert.deepEqual(store.listInstances().map((r) => r.id), ["inst:surviving"]);
  assert.deepEqual(store.listInstances(), []);

  // (b) File swapped right as anchor openSync runs: fstatSync(fd) must detect the
  //     inode mismatch and refuse to cache mismatched anchors with `all`.
  writeFileSync(store.paths.instances, JSON.stringify(makeReg("inst:file-a")) + "\n", "utf8");
  const fileB = join(root, "file-b.jsonl");
  const savedA = join(root, "saved-a.jsonl");
  writeFileSync(fileB, JSON.stringify(makeReg("inst:file-b")) + "\n", "utf8");
  fullReads = 0;
  onNextOpen = (open) => {
    renameSync(store.paths.instances, savedA);
    renameSync(fileB, store.paths.instances);
    const fd = open();
    renameSync(savedA, store.paths.instances);
    return fd;
  };
  assert.deepEqual(store.listInstances().map((r) => r.id), ["inst:file-a"]);
  assert.equal(fullReads, 1);
  // Because the raced read must NOT have been cached, the next call re-reads
  // authoritatively and then tails cleanly with the true anchors of file-a.
  assert.deepEqual(store.listInstances().map((r) => r.id), ["inst:file-a"]);
  assert.equal(fullReads, 2, "raced anchor openSync must not populate instanceIndex");
  appendFileSync(store.paths.instances, JSON.stringify(makeReg("inst:tail-ok")) + "\n", "utf8");
  assert.deepEqual(store.listInstances().map((r) => r.id), ["inst:file-a", "inst:tail-ok"]);
  assert.equal(fullReads, 2, "subsequent append must tail cleanly using true anchors");
});
