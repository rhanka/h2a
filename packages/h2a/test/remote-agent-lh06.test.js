import assert from "node:assert/strict";
import test from "node:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { runRemoteSessionVerb } from "../dist/cli.js";
import { resolveNodeKeyDir } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/keyring";
import { RUNNER_LOCK_FILENAME } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-lock";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  runCli,
  createMcpServer,
  createLocalStore
} from "../dist/index.js";

import {
  isRemoteControlEnabled,
  runRemoteControlVerb,
  runRemoteControlVerbAsync,
  enableRemoteControlServing,
  setShareOptIn,
  clearShareOptIn,
  mintShareRevision,
  resolveShareAllowlistFilePath,
  readShareAllowlist,
  isShareOptedIn,
  signTrunkAuthPayload,
  projectCatalogueRow,
  projectBoundedCatalogue,
  planCatalogueUpdate,
  isTrunkRecord,
  containsForbiddenLocalField,
  isInternalCompanionNativeId,
  nativeCatalogueSid,
  presenceCatalogueSid,
  wireInstanceId,
  jcsEscapedLength,
  canonicalTrunkJson,
  readExclusions,
  setSessionExcluded,
  clearSessionExcluded,
  resolveExclusionsFilePath,
  resolveCatalogueIdsFilePath,
  createCatalogueProjector
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

import {
  FakeTrunkEndpoint,
  FakeEnrolmentVerifier,
  WET2_TEXT_HASH,
  FIXTURE_CONTRACT_METADATA,
  assertFixtureContractVersion
} from "./helpers/remote-trunk-fakes.js";
import {
  CatalogueSliceStager,
  createSimulatedTrunkContractProvider,
  provisionalWireRow
} from "./helpers/remote-trunk-peer.js";

import {
  listNativeInventoryForRemote,
  NativeTerminalHost
} from "../../h2a-runtime/dist/index.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const H2A_BIN = join(REPO_ROOT, "packages", "h2a", "dist", "bin.js");

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function makeFixtureEnv() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "lh06-"));
  const root = join(base, "store");
  const rootB = join(base, "store-b");
  const configHome = join(base, "config");
  const explicitConfigDir = join(base, "explicit-config");
  const runtimeDir = join(base, "run");
  const stateDir = join(base, "state");
  const home = join(base, "home");
  for (const dir of [root, rootB, configHome, explicitConfigDir, runtimeDir, stateDir, home]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: process.env.TMPDIR,
    TMP: process.env.TMPDIR,
    TEMP: process.env.TMPDIR,
    XDG_CONFIG_HOME: configHome,
    XDG_STATE_HOME: stateDir,
    XDG_RUNTIME_DIR: runtimeDir,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_TEST_FAKES: "1"
  };
  return { base, root, rootB, configHome, explicitConfigDir, runtimeDir, home, env };
}

function cleanupFixture(fx) {
  rmSync(fx.base, { recursive: true, force: true });
}

function withProcessEnv(overrides, fn) {
  const saved = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function captureStreams() {
  let stdout = "";
  let stderr = "";
  return {
    streams: {
      stdout: { write: (c) => void (stdout += c) },
      stderr: { write: (c) => void (stderr += c) },
      cwd: () => process.cwd()
    },
    out: () => stdout,
    err: () => stderr
  };
}

class FakeClock {
  #now;
  #nextId = 1;
  #timers = new Map();

  constructor(startMs) {
    this.#now = startMs;
  }

  now() {
    return this.#now;
  }

  setTimeout(fn, ms) {
    const id = this.#nextId++;
    const due = this.#now + Math.max(0, ms);
    const handle = { id, unref() {} };
    this.#timers.set(id, { id, due, fn });
    return handle;
  }

  clearTimeout(handle) {
    if (handle && typeof handle.id === "number") {
      this.#timers.delete(handle.id);
    }
  }

  pendingCount() {
    return this.#timers.size;
  }

  async flushMicrotasks(rounds = 6) {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  async advance(ms) {
    const target = this.#now + ms;
    for (;;) {
      await this.flushMicrotasks();
      let next = null;
      for (const timer of this.#timers.values()) {
        if (timer.due <= target && (next === null || timer.due < next.due || (timer.due === next.due && timer.id < next.id))) {
          next = timer;
        }
      }
      if (next === null) break;
      this.#timers.delete(next.id);
      this.#now = next.due;
      next.fn();
      await this.flushMicrotasks();
    }
    this.#now = target;
    await this.flushMicrotasks();
  }
}

function writePresenceFile(root, session) {
  const dir = join(root, "presence");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${session.sessionId}.json`), `${JSON.stringify(session)}\n`, "utf8");
}

function removePresenceFile(root, sessionId) {
  rmSync(join(root, "presence", `${sessionId}.json`), { force: true });
}

function makePresence(sessionId, overrides = {}) {
  return {
    sessionId,
    instance: overrides.instance ?? `claude:${sessionId}:abcdef123456`,
    host: overrides.host ?? "claude",
    name: overrides.name ?? `session-${sessionId}`,
    startedAt: overrides.startedAt ?? "2026-11-21T10:00:00.000Z",
    heartbeatAt: overrides.heartbeatAt ?? "2026-11-21T10:00:30.000Z",
    state: overrides.state ?? "live",
    interests: overrides.interests ?? { scopes: [], negotiations: [] },
    subscribedTopics: overrides.subscribedTopics ?? [],
    workStatus: overrides.workStatus ?? "working",
    ...(overrides.workspace === undefined ? {} : { workspace: overrides.workspace }),
    ...(overrides.launchContext === undefined ? {} : { launchContext: overrides.launchContext }),
    ...(overrides.pid === undefined ? {} : { pid: overrides.pid }),
    ...(overrides.mirroredAt === undefined ? {} : { mirroredAt: overrides.mirroredAt })
  };
}

function makeNativeSession(id, overrides = {}) {
  return {
    id,
    generation: overrides.generation ?? "gen-1",
    incarnation: overrides.incarnation ?? "inc-1",
    pid: overrides.pid ?? 12345,
    cols: overrides.cols ?? 120,
    rows: overrides.rows ?? 40,
    lastLocalSize: overrides.lastLocalSize ?? null,
    status: overrides.status ?? "running",
    latestSeq: overrides.latestSeq ?? 1,
    exit: overrides.exit ?? null,
    stopSignal: overrides.stopSignal ?? null,
    controlled: overrides.controlled ?? false,
    holderKind: overrides.holderKind ?? "none",
    socketPath: overrides.socketPath ?? "/private/sock-1"
  };
}

// The process lineage proofs of the owner terminal depend on where the tests run (an agent CLI or an
// h2a session has agent ancestors). Only they are replaced; the TTY and variable checks stay real.
const NO_AGENT_LINEAGE = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from "node:module";
  registerHooks({
    load(url, context, next) {
      if (!url.endsWith("/dist/bin-routing.js")) return next(url, context);
      return { format: "module", shortCircuit: true, source:
        'export * from ' + JSON.stringify(url + '?original') + '; ' +
        'export const evaluateInteractiveOwnerBareContext = () => ({ allowed: true });' };
    }
  });
`)}`;

async function runInRealPty(args, env) {
  const ptyMod = await import("node-pty");
  const spawnPty = ptyMod.spawn ?? ptyMod.default?.spawn;
  assert.equal(typeof spawnPty, "function", "node-pty must be available for real PTY test");
  return new Promise((resolvePromise, rejectPromise) => {
    let output = "";
    const term = spawnPty(process.execPath, ["--import", NO_AGENT_LINEAGE, H2A_BIN, ...args], {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: REPO_ROOT,
      env
    });
    const timer = setTimeout(() => {
      try { term.kill(); } catch { /* ignore */ }
      rejectPromise(new Error(`PTY command timed out: ${args.join(" ")}; output=${output}`));
    }, 10_000);
    term.onData((chunk) => {
      output += chunk;
    });
    term.onExit(({ exitCode }) => {
      clearTimeout(timer);
      resolvePromise({ exitCode, output });
    });
  });
}

function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
}

async function startFakeNativeSocketServer(socketPath, handler) {
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  chmodSync(dirname(socketPath), 0o700);
  rmSync(socketPath, { force: true });
  let activeConnections = 0;
  let totalConnections = 0;
  const openSockets = new Set();
  const server = createServer((socket) => {
    activeConnections += 1;
    totalConnections += 1;
    openSockets.add(socket);
    socket.on("close", () => {
      openSockets.delete(socket);
      activeConnections -= 1;
    });
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buf += chunk;
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        Promise.resolve(handler(req, socket)).then((result) => {
          if (result === "__HOLD__") return;
          if (!socket.destroyed) {
            socket.write(`${JSON.stringify({ version: 1, id: req.id, ok: true, result })}\n`);
          }
        }).catch((err) => {
          if (!socket.destroyed) {
            socket.write(`${JSON.stringify({ version: 1, id: req.id, ok: false, error: { code: "E_TEST", message: String(err) } })}\n`);
          }
        });
      }
    });
  });
  await new Promise((res, rej) => {
    server.once("error", rej);
    server.listen(socketPath, () => {
      chmodSync(socketPath, 0o600);
      res();
    });
  });
  return {
    activeConnections: () => activeConnections,
    totalConnections: () => totalConnections,
    async close() {
      for (const s of openSockets) s.destroy();
      await new Promise((res) => server.close(() => res()));
      rmSync(socketPath, { force: true });
    }
  };
}

// ---------------------------------------------------------------------------
// 1. Common fixture contract version (wet2TextHash)
// ---------------------------------------------------------------------------

test("LH-06 step 1: common fake fixture pins wet2TextHash and rejects foreign version", () => {
  assert.equal(FIXTURE_CONTRACT_METADATA?.wet2TextHash, WET2_TEXT_HASH);
  assert.equal(assertFixtureContractVersion({ wet2TextHash: WET2_TEXT_HASH }).ok, true);
  const badMeta = assertFixtureContractVersion({ wet2TextHash: "0000000000000000000000000000000000000000000000000000000000000000" });
  assert.equal(badMeta.ok, false);
  assert.equal(badMeta.reason, "wet2-hash-mismatch");

  const pair = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" }
  });
  const env = { H2A_REMOTE_CONTROL: "1", H2A_TEST_FAKES: "1" };
  const trunk = new FakeTrunkEndpoint({
    meshId: "m1",
    tenantId: "t1",
    endpoint: "https://remote.example/trunk/v1",
    env,
    wet2TextHash: WET2_TEXT_HASH
  });
  assert.equal(trunk.metadata().wet2TextHash, WET2_TEXT_HASH);

  const foreignTrunk = new FakeTrunkEndpoint({
    meshId: "m1",
    tenantId: "t1",
    endpoint: "https://remote.example/trunk/v1",
    env,
    wet2TextHash: "deadbeef".repeat(8)
  });
  foreignTrunk.registerFixtureKey({ nodeId: "n1", publicKeyPem: pair.publicKey, enrolmentRef: "e1" });
  const ch = { nonce: "n-1", meshId: "m1", tenantId: "t1", endpoint: "https://remote.example/trunk/v1", serverTime: 1000, nodeId: "n1", enrolmentRef: "e1" };
  foreignTrunk.issueChallenge(ch);
  const payload = { ...ch, protocolVersions: [1], clientTime: 1000 };
  const sig = signTrunkAuthPayload(payload, pair.privateKey);
  const refused = foreignTrunk.openLink({ challenge: ch, payload, signature: sig });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "wet2-hash-mismatch");

  const foreignVerifier = new FakeEnrolmentVerifier({
    meshId: "m1",
    tenantId: "t1",
    endpoint: "https://remote.example/trunk/v1",
    env,
    wet2TextHash: "deadbeef".repeat(8)
  });
  foreignVerifier.registerNode({ nodeId: "n1", publicKeyPem: pair.publicKey, fingerprint: "fp" });
  const ep = { nodeId: "n1", publicKeyPem: pair.publicKey, deviceName: "d", nonce: "nn", meshId: "m1", tenantId: "t1", endpoint: "https://remote.example/trunk/v1" };
  const vRefused = foreignVerifier.verifyRequest({ payload: ep, signature: signTrunkAuthPayload(ep, pair.privateKey) });
  assert.equal(vRefused.ok, false);
  assert.equal(vRefused.reason, "wet2-hash-mismatch");
});

// ---------------------------------------------------------------------------
// 2. Join & identity (5 contract rows, transitions, ambiguity, incomplete)
// ---------------------------------------------------------------------------

test("LH-06 join & identity: 5 states, sid stability, freshness boundary 14999/15000ms, ambiguity & incomplete inventory", async () => {
  const fx = makeFixtureEnv();
  try {
    const T0 = Date.parse("2026-11-21T10:00:30.000Z");
    const clock = new FakeClock(T0);

    // Presence P names nativePty.session = "N", tmux T, unknown U, plus mirrored presence (ignored).
    const presN = makePresence("P", {
      instance: "inst-P",
      host: "claude",
      name: "alpha-agent",
      workspace: { id: "ws-1", host: "claude", label: "h2a-repo" },
      startedAt: "2026-11-21T10:00:00.000Z",
      heartbeatAt: new Date(T0).toISOString(),
      workStatus: "working",
      launchContext: { cwd: "/secret/cwd", command: "claude", nativePty: { session: "N" } }
    });
    const presTmux = makePresence("P-tmux", {
      instance: "inst-tmux",
      host: "codex",
      name: "tmux-agent",
      heartbeatAt: new Date(T0).toISOString(),
      launchContext: { cwd: "/secret/tmux", command: "codex", tmux: { session: "h2a-t", pane: "%1" } }
    });
    const presUnknown = makePresence("P-unk", {
      instance: "inst-unk",
      host: "gemini",
      name: "bare-agent",
      heartbeatAt: new Date(T0).toISOString(),
      launchContext: { cwd: "/secret/unk", command: "gemini" }
    });
    const presMirrored = makePresence("P-mirrored", {
      instance: "inst-mir",
      heartbeatAt: new Date(T0).toISOString(),
      mirroredAt: new Date(T0).toISOString()
    });
    const presFuture = makePresence("P-future", {
      instance: "inst-fut",
      heartbeatAt: new Date(T0 + 60_000).toISOString()
    });
    const presInvalid = makePresence("P-invalid", {
      instance: "inst-inv",
      heartbeatAt: "not-a-timestamp"
    });
    for (const p of [presN, presTmux, presUnknown, presMirrored, presFuture, presInvalid]) {
      writePresenceFile(fx.root, p);
    }

    // Native inventory: live PTY N + plain user shell S (no presence!)
    let currentInventory = {
      complete: true,
      sessions: [
        makeNativeSession("N", { generation: "g1", incarnation: "i1", socketPath: join(fx.runtimeDir, "s1.sock") }),
        makeNativeSession("S", { generation: "g1", incarnation: "i2", socketPath: join(fx.runtimeDir, "s1.sock") })
      ]
    };

    const sidN = nativeCatalogueSid("N");
    const sidS = nativeCatalogueSid("S");
    const sidTmux = presenceCatalogueSid("P-tmux");
    const sidUnk = presenceCatalogueSid("P-unk");
    // V9: only sessions with a live share enter the catalogue.
    assert.equal(setShareOptIn({ sid: sidN, hostGeneration: "g1", incarnation: "i1", configDir: fx.explicitConfigDir, env: fx.env }).ok, true);
    assert.equal(setShareOptIn({ sid: sidS, hostGeneration: "g1", incarnation: "i2", configDir: fx.explicitConfigDir, env: fx.env }).ok, true);

    const messages = [];
    const unavailableEvents = [];
    const projector = createCatalogueProjector({
      root: fx.root,
      configDir: fx.explicitConfigDir,
      env: fx.env,
      clock,
      readNativeInventory: async () => currentInventory
    });
    projector.onUnavailable((ev) => unavailableEvents.push(ev));

    // Zero catalogue before watch.start
    assert.equal(messages.length, 0);

    projector.startWatch((msg) => messages.push(msg));
    await clock.flushMicrotasks();

    assert.equal(messages.length, 1, "first watch.start must emit initial snapshot immediately");
    const snap1 = messages[0];
    assert.equal(snap1.truncatedRows, 0);

    assert.match(sidN, /^n-[0-9a-f]{32}$/);
    assert.match(sidTmux, /^p-[0-9a-f]{32}$/);

    const byId = (rows) => new Map(rows.map((r) => [r.sessionId, r]));
    const rows1 = byId(snap1.rows);

    // State 1: shared plain user shell S without presence
    const rowS = rows1.get(sidS);
    assert.ok(rowS, "shared plain user PTY S without presence must be listed");
    assert.equal(rowS.hostKind, "native");
    assert.equal(rowS.operable, true);
    assert.equal(rowS.workStatus, "unknown");
    assert.equal(rowS.instance, undefined, "native-only row must not fabricate instance");
    assert.equal(rowS.instanceId, undefined, "native-only row must not fabricate instanceId");
    assert.equal(rowS.startedAt, undefined, "native-only row must not fabricate startedAt");
    assert.equal(rowS.heartbeatAt, undefined, "native-only row must not fabricate heartbeatAt");

    // State 2: V9 — unshared non-native presences (tmux/unknown) and mirrored/future/invalid are excluded
    assert.equal(rows1.has(sidTmux), false, "unshared tmux presence must not enter catalogue");
    assert.equal(rows1.has(sidUnk), false, "unshared unknown presence must not enter catalogue");

    assert.equal(rows1.has(presenceCatalogueSid("P-mirrored")), false, "mirrored presence must be ignored");
    assert.equal(rows1.has(presenceCatalogueSid("P-future")), false, "future heartbeat must not extend freshness");
    assert.equal(rows1.has(presenceCatalogueSid("P-invalid")), false, "invalid heartbeat must not be fresh");

    // State 3: live PTY N + fresh presence P -> ONE row
    const rowN = rows1.get(sidN);
    assert.ok(rowN, "joined PTY N + presence P must produce one row under n-<hash>");
    assert.equal(rows1.has(presenceCatalogueSid("P")), false, "presence naming nativePty must not produce duplicate p- row");
    assert.equal(rowN.hostKind, "native");
    assert.equal(rowN.operable, true);
    assert.equal(rowN.instanceId, wireInstanceId("inst-P"));
    assert.equal(rowN.instanceStatus, "live");
    assert.equal(rowN.host, "claude");
    assert.equal(rowN.name, "alpha-agent");
    assert.equal(rowN.workspaceLabel, "h2a-repo");
    assert.equal(rowN.workStatus, "working");
    assert.equal(rowN.startedAt, "2026-11-21T10:00:00.000Z");
    assert.equal(rowN.heartbeatAt, new Date(T0).toISOString());

    // Multiple presences for same PTY N: newer valid heartbeat wins, tie picks lexicographically smallest sessionId
    writePresenceFile(fx.root, makePresence("P-b", {
      instance: "inst-Pb",
      name: "tie-b",
      heartbeatAt: new Date(T0 + 500).toISOString(),
      launchContext: { cwd: "/secret", command: "claude", nativePty: { session: "N" } }
    }));
    writePresenceFile(fx.root, makePresence("P-a", {
      instance: "inst-Pa",
      name: "tie-a",
      heartbeatAt: new Date(T0 + 500).toISOString(),
      launchContext: { cwd: "/secret", command: "claude", nativePty: { session: "N" } }
    }));
    await clock.advance(2_250);
    let view = messages[messages.length - 1].rows;
    assert.equal(byId(view).get(sidN).name, "tie-a", "most recent valid heartbeat tie must pick lexicographically smallest sessionId");

    // Clean up tie presences so N uses original P with T0 heartbeat for boundary check
    removePresenceFile(fx.root, "P-a");
    removePresenceFile(fx.root, "P-b");
    await clock.advance(2_250); // now = T0 + 4500

    // Freshness boundary: at T0 + 14_999 ms, N still has workStatus=working
    await clock.advance(T0 + 14_999 - clock.now());
    view = messages[messages.length - 1].rows;
    assert.equal(byId(view).get(sidN).workStatus, "working", "joined presence must still be fresh at 14999 ms");

    // Advance 1 ms -> T0 + 15_000 ms (exact expiry!)
    const countBeforeExpiry = messages.length;
    await clock.advance(1); // T0 + 15_000
    await clock.advance(249); // T0 + 15_249 -> NO projection yet inside 250 ms window
    assert.equal(messages.length, countBeforeExpiry, "removal/degrade projection must NOT emit at 249 ms");

    await clock.advance(1); // T0 + 15_250 -> projection emits!
    assert.equal(messages.length, countBeforeExpiry + 1, "removal/degrade projection must emit at 250 ms");
    view = messages[messages.length - 1].rows;

    // State 4: stale presence + live PTY N -> same sid, operable=true, workStatus=unknown, heartbeatAt preserved
    const staleN = byId(view).get(sidN);
    assert.ok(staleN, "live PTY N must stay visible when its presence goes stale");
    assert.equal(staleN.sessionId, sidN);
    assert.equal(staleN.operable, true);
    assert.equal(staleN.workStatus, "unknown");
    assert.equal(staleN.heartbeatAt, new Date(T0).toISOString(), "stale joined row must keep observed heartbeatAt");

    // Presence disappears completely while PTY N lives -> sid stays identical
    removePresenceFile(fx.root, "P");
    await clock.advance(2_250);
    view = messages[messages.length - 1].rows;
    const bareN = byId(view).get(sidN);
    assert.ok(bareN, "live PTY N must stay under same sid after presence disappears");
    assert.equal(bareN.operable, true);
    assert.equal(bareN.workStatus, "unknown");
    assert.equal(bareN.heartbeatAt, undefined);

    // Presence re-arrives -> same sid!
    writePresenceFile(fx.root, makePresence("P-reborn", {
      instance: "inst-reborn",
      heartbeatAt: new Date(clock.now()).toISOString(),
      launchContext: { cwd: "/secret", command: "claude", nativePty: { session: "N" } }
    }));
    await clock.advance(2_250);
    view = messages[messages.length - 1].rows;
    assert.equal(byId(view).get(sidN).instanceId, wireInstanceId("inst-reborn"));

    // Ambiguous owner: two sockets claim N -> NOT operable, resolveOpen refuses not-operable
    currentInventory = {
      complete: true,
      sessions: [
        makeNativeSession("N", { generation: "g1", incarnation: "i1", socketPath: join(fx.runtimeDir, "s1.sock") }),
        makeNativeSession("N", { generation: "g2", incarnation: "i9", socketPath: join(fx.runtimeDir, "s2.sock") }),
        makeNativeSession("S", { generation: "g1", incarnation: "i2", socketPath: join(fx.runtimeDir, "s1.sock") })
      ]
    };
    await clock.advance(2_250);
    view = messages[messages.length - 1].rows;
    assert.equal(byId(view).has(sidN), false, "V9: ambiguous native owner must be absent from catalogue");
    const openAmbig = await projector.resolveOpen(sidN);
    assert.equal(openAmbig.ok, false);
    assert.equal(openAmbig.reason, "not-operable");

    // Restore single owner for N, then an incomplete inventory where its host is silent
    currentInventory = {
      complete: true,
      sessions: [
        makeNativeSession("N", { generation: "g1", incarnation: "i1", socketPath: join(fx.runtimeDir, "s1.sock") }),
        makeNativeSession("S", { generation: "g1", incarnation: "i2", socketPath: join(fx.runtimeDir, "s1.sock") })
      ]
    };
    await clock.advance(2_250);

    currentInventory = {
      complete: false,
      sessions: []
    };
    await clock.advance(2_250);
    assert.equal(unavailableEvents.length, 0, "a silent host must NOT emit any false exit notification");
    const openIncomp = await projector.resolveOpen(sidN);
    assert.equal(openIncomp.ok, false);
    assert.equal(openIncomp.reason, "not-operable");

    // The host that owns N answers without N: that is an exit, even while another
    // host is failing.
    currentInventory = {
      complete: true,
      sessions: [
        makeNativeSession("N", { generation: "g1", incarnation: "i1", socketPath: join(fx.runtimeDir, "s1.sock") }),
        makeNativeSession("S", { generation: "g1", incarnation: "i2", socketPath: join(fx.runtimeDir, "s1.sock") })
      ]
    };
    await clock.advance(2_250);
    assert.equal(unavailableEvents.length, 0);
    currentInventory = { complete: false, sessions: [currentInventory.sessions[1]] };
    await clock.advance(2_250);
    assert.equal(unavailableEvents.length, 1, "the owning host's answer must emit the exit");
    assert.equal(unavailableEvents[0].sid, sidN);
    // cluster-mesh 0.52.0 keeps a shared session that just ended as a "done" row for
    // 30 minutes. It is a trace only: nothing can be opened or sent on it.
    const assertEnded = async (rows, message) => {
      const row = byId(rows).get(sidN);
      assert.equal(row?.operable, false, message);
      assert.equal(row.workStatus, "done", message);
      assert.equal((await projector.resolveOpen(sidN)).ok, false, message);
      const gate = projector.withShareAllowed(sidN, () => assert.fail("an ended terminal must run no effect"));
      assert.equal(gate.allowed, false, message);
    };
    await assertEnded(messages[messages.length - 1].rows, "the ended terminal must give no access");

    // State 5: PTY N exits (even while residual fresh presence P-reborn remains on disk!)
    writePresenceFile(fx.root, makePresence("P-reborn", {
      instance: "inst-reborn",
      heartbeatAt: new Date(clock.now()).toISOString(),
      launchContext: { cwd: "/secret", command: "claude", nativePty: { session: "N" } }
    }));
    currentInventory = {
      complete: true,
      sessions: [
        makeNativeSession("N", { generation: "g1", incarnation: "i1", status: "exited", exit: { exitCode: 0 } }),
        makeNativeSession("S", { generation: "g1", incarnation: "i2", socketPath: join(fx.runtimeDir, "s1.sock") })
      ]
    };
    await clock.advance(2_250);
    view = messages[messages.length - 1].rows;
    await assertEnded(view, "residual presence must not resurrect an exited PTY");
    assert.equal(unavailableEvents.length, 1, "must emit exactly one exit notification for (g1, i1)");
    assert.equal(unavailableEvents[0].sid, sidN);
    assert.equal(unavailableEvents[0].reason, "exit");
    assert.equal(unavailableEvents[0].generation, "g1");
    assert.equal(unavailableEvents[0].incarnation, "i1");

    // Next poll with N absent & residual presence still there -> still removed, NO duplicate exit event
    currentInventory = {
      complete: true,
      sessions: [
        makeNativeSession("S", { generation: "g1", incarnation: "i2", socketPath: join(fx.runtimeDir, "s1.sock") })
      ]
    };
    await clock.advance(2_250);
    assert.equal(unavailableEvents.length, 1, "exit notification must be emitted only once for old incarnation");

    // New live incarnation (g1, i3) of N: stale share for i1 does not publish it until re-shared.
    currentInventory = {
      complete: true,
      sessions: [
        makeNativeSession("N", { generation: "g1", incarnation: "i3", status: "running", socketPath: join(fx.runtimeDir, "s1.sock") }),
        makeNativeSession("S", { generation: "g1", incarnation: "i2", socketPath: join(fx.runtimeDir, "s1.sock") })
      ]
    };
    await clock.advance(2_250);
    view = messages[messages.length - 1].rows;
    assert.equal(byId(view).has(sidN), false, "V9: stale share for old incarnation must not publish new incarnation");
    assert.equal(setShareOptIn({ sid: sidN, hostGeneration: "g1", incarnation: "i3", configDir: fx.explicitConfigDir, env: fx.env }).ok, true);
    await clock.advance(2_250);
    view = messages[messages.length - 1].rows;
    assert.ok(byId(view).has(sidN), "newly shared live incarnation must reappear");
    const openReborn = await projector.resolveOpen(sidN);
    assert.equal(openReborn.ok, true);
    assert.equal(openReborn.incarnation, "i3");

    // Presence naming nativePty BEFORE host discovery stays absent under V9 (no verified share)
    writePresenceFile(fx.root, makePresence("P-early", {
      instance: "inst-early",
      heartbeatAt: new Date(clock.now()).toISOString(),
      launchContext: { cwd: "/secret", command: "claude", nativePty: { session: "N-future" } }
    }));
    await clock.advance(2_250);
    view = messages[messages.length - 1].rows;
    const sidEarly = nativeCatalogueSid("N-future");
    assert.equal(byId(view).has(sidEarly), false, "V9: unconfirmed native target without share must stay absent");

    // Withdrawing the share of an ended terminal removes its last row too.
    currentInventory = { complete: true, sessions: [currentInventory.sessions[0]] };
    await clock.advance(2_250);
    assert.equal(byId(messages[messages.length - 1].rows).get(sidS)?.operable, false, "S ended");
    assert.equal(clearShareOptIn(sidS, { configDir: fx.explicitConfigDir, env: fx.env }).ok, true);
    await clock.advance(2_250);
    assert.equal(byId(messages[messages.length - 1].rows).has(sidS), false, "a withdrawn share leaves no row");

    projector.stopWatch();
  } finally {
    cleanupFixture(fx);
  }
});

// ---------------------------------------------------------------------------
// 3. MCP companion *.h2a exclusion
// ---------------------------------------------------------------------------

test("LH-06 MCP companion *.h2a is invisible in catalogue and refused with unknown-session everywhere", async () => {
  const fx = makeFixtureEnv();
  try {
    const T0 = Date.parse("2026-11-21T11:00:00.000Z");
    const clock = new FakeClock(T0);
    const parentSid = nativeCatalogueSid("h2a-x");
    const companionSid = nativeCatalogueSid("h2a-x.h2a");

    assert.equal(isInternalCompanionNativeId("h2a-x.h2a"), true);
    assert.equal(isInternalCompanionNativeId("h2a-x"), false);

    let inventory = {
      complete: true,
      sessions: [
        makeNativeSession("h2a-x", { generation: "g1", incarnation: "i1", socketPath: join(fx.runtimeDir, "s1.sock") }),
        makeNativeSession("h2a-x.h2a", { generation: "g1", incarnation: "i-sidecar", socketPath: join(fx.runtimeDir, "s1.sock") })
      ]
    };

    assert.equal(setShareOptIn({ sid: parentSid, hostGeneration: "g1", incarnation: "i1", configDir: fx.explicitConfigDir, env: fx.env }).ok, true);
    const messages = [];
    const projector = createCatalogueProjector({
      root: fx.root,
      configDir: fx.explicitConfigDir,
      env: fx.env,
      clock,
      readNativeInventory: async () => inventory
    });
    projector.startWatch((m) => messages.push(m));
    await clock.flushMicrotasks();

    assert.equal(messages.length, 1);
    assert.equal(messages[0].rows.length, 1);
    assert.equal(messages[0].rows[0].sessionId, parentSid);
    assert.equal(messages[0].truncatedRows, 0);

    // Arrival of a presence pointing at h2a-x.h2a (even when host is absent!)
    writePresenceFile(fx.root, makePresence("pres-sidecar", {
      instance: "inst-sidecar",
      heartbeatAt: new Date(clock.now()).toISOString(),
      launchContext: { cwd: "/x", command: "mcp-serve", nativePty: { session: "h2a-x.h2a" } }
    }));
    await clock.advance(2_250);
    assert.equal(messages.length, 1, "companion presence arrival must produce zero delta");

    // Host absent at next cycle, companion presence still present
    const savedInv = inventory;
    inventory = { complete: true, sessions: [savedInv.sessions[0]] };
    await clock.advance(2_250);
    assert.equal(messages.length, 1, "companion presence with host absent must still be excluded");

    // Removal of companion presence
    removePresenceFile(fx.root, "pres-sidecar");
    await clock.advance(2_250);
    assert.equal(messages.length, 1, "companion presence removal must produce zero delta");

    // Re-add companion presence to test off/on via alias, raw internal name, and computed sid
    writePresenceFile(fx.root, makePresence("pres-sidecar", {
      instance: "inst-sidecar",
      heartbeatAt: new Date(clock.now()).toISOString(),
      launchContext: { cwd: "/x", command: "mcp-serve", nativePty: { session: "h2a-x.h2a" } }
    }));

    const exclPath = resolveExclusionsFilePath({ configDir: fx.explicitConfigDir, env: fx.env });
    // The opt-in store only addresses canonical catalogue sids, so a raw native
    // name or a presence id is refused before any store work. A canonical
    // COMPANION sid addresses the store fine and simply removes nothing: the
    // companion was never opted in. Both shapes must leave the store untouched
    // and must never make a companion shareable -- which is what the
    // `resolveOpen` assertion below pins.
    // `on` consults the serving latch before it looks at the session, and a
    // REFUSED `off` latches the runner closed on purpose (a deny that could not
    // commit leaves nothing else enforcing). The latch is therefore re-armed
    // before each `on`, and `on` runs before `off` for each target: the subject
    // of the case is the session target, not the latch.
    for (const target of ["h2a-x.h2a", "pres-sidecar"]) {
      enableRemoteControlServing(fx.root);
      const onRes = await runRemoteControlVerbAsync("on", {
        root: fx.root,
        configDir: fx.explicitConfigDir,
        env: fx.env,
        isInteractive: true,
        confirm: "on",
        // The inventory the assertion below reasons about. Without it `on`
        // answers `native-inventory-unavailable` -- true, but about this
        // fixture rather than about the target, so it would say nothing about
        // whether `pres-sidecar` is admissible. This is the same inventory the
        // projector above was built from: it names `h2a-x` and not the
        // presence's own id, which is what makes `invalid-session` the answer.
        readNativeInventory: async () => inventory,
        session: target
      });
      assert.equal(onRes.ok, false, `on(${target}) must refuse`);
      // The companion is refused BY NAME, `unknown-session`, before any
      // inventory read: it is not an admissible session at all. A plain
      // non-canonical name has no digest to match, so it answers
      // `invalid-session` once the inventory is consulted.
      assert.equal(
        onRes.reason,
        target.endsWith(".h2a") ? "unknown-session" : "invalid-session",
        `on(${target}) must refuse a target the catalogue never admits`
      );

      const offRes = await runRemoteControlVerbAsync("off", {
        root: fx.root,
        configDir: fx.explicitConfigDir,
        env: fx.env,
        isInteractive: false,
        session: target
      });
      assert.equal(offRes.ok, false, `off(${target}) must refuse`);
      assert.equal(
        offRes.reason,
        target.endsWith(".h2a") ? "unknown-session" : "invalid-session",
        `off(${target}) must refuse a target the catalogue never admits`
      );
    }
    // Re-arm the latch the refused `off`s closed, so the canonical-companion
    // case below meets a serving runner and exercises the store, not the latch.
    enableRemoteControlServing(fx.root);
    const companionOff = await runRemoteControlVerbAsync("off", {
      root: fx.root,
      configDir: fx.explicitConfigDir,
      env: fx.env,
      isInteractive: false,
      session: companionSid
    });
    assert.equal(companionOff.ok, true, "a canonical companion sid is a valid store target");
    assert.equal(companionOff.entryRemoved, false, "a companion was never opted in, so nothing is removed");
    assert.equal(existsSync(exclPath), false, "companion refusals must write zero exclusion state");

    // resolveOpen on companion sid -> unknown-session without touching socket
    let openProbeCalls = 0;
    const probeProjector = createCatalogueProjector({
      root: fx.root,
      configDir: fx.explicitConfigDir,
      env: fx.env,
      clock,
      readNativeInventory: async () => {
        openProbeCalls += 1;
        return savedInv;
      }
    });
    probeProjector.startWatch(() => {});
    await clock.flushMicrotasks();
    assert.equal(openProbeCalls, 1, "the watch reads the inventory once");
    openProbeCalls = 0;
    const compOpen = await probeProjector.resolveOpen(companionSid);
    probeProjector.stopWatch();
    assert.equal(compOpen.ok, false);
    assert.equal(compOpen.reason, "unknown-session");
    assert.equal(openProbeCalls, 0, "companion resolveOpen must not touch native sockets");

    // Parent h2a-x remains openable
    inventory = savedInv;
    const parentOpen = await projector.resolveOpen(parentSid);
    assert.equal(parentOpen.ok, true);
    assert.equal(parentOpen.nativeId, "h2a-x");

    projector.stopWatch();
  } finally {
    cleanupFixture(fx);
  }
});

// ---------------------------------------------------------------------------
// 4. Privacy & hostile sentinels
// ---------------------------------------------------------------------------

test("LH-06 privacy: strips sentinels, paths, file:// URIs, controls, coordinates and rejects foreign keys", async () => {
  const fx = makeFixtureEnv();
  try {
    const T0 = Date.parse("2026-11-21T12:00:00.000Z");
    const clock = new FakeClock(T0);

    const SENTINELS = [
      "SENTINEL_CWD_9182",
      "SENTINEL_CMD_8374",
      "SENTINEL_RESUME_7463",
      "9876543",
      "SENTINEL_TTY_pts99",
      "SENTINEL_TMUX_SESS",
      "SENTINEL_TMUX_PANE_99",
      "SENTINEL_FILE_URI_4412",
      "SENTINEL_ENV_SECRET_5512",
      "SENTINEL_WS_PATH_6612",
      "SENTINEL_WS_REPO_7712",
      "SENTINEL_WS_EXTRA_8812",
      "SENTINEL_NAME_PATH_1111",
      "SENTINEL_LABEL_URI_2222",
      "SENTINEL_WIN_PATH_3333",
      "SENTINEL_UNC_PATH_4444"
    ];

    writePresenceFile(fx.root, makePresence("P-clean", {
      instance: "inst-priv-1",
      host: "claude",
      name: "clean-display-name",
      workspace: {
        id: "ws-priv",
        host: "claude",
        label: "safe-ws-label",
        path: "/home/alice/SENTINEL_WS_PATH_6612",
        repo: "https://git.internal/SENTINEL_WS_REPO_7712",
        extraSubObject: { nested: "SENTINEL_WS_EXTRA_8812" }
      },
      pid: 9876543,
      heartbeatAt: new Date(T0).toISOString(),
      launchContext: {
        cwd: "/home/alice/SENTINEL_CWD_9182",
        command: "SENTINEL_CMD_8374 --flag",
        resumeCommand: "SENTINEL_RESUME_7463",
        tty: "/dev/SENTINEL_TTY_pts99",
        tmux: { session: "SENTINEL_TMUX_SESS", window: "w0", pane: "%SENTINEL_TMUX_PANE_99" },
        nativePty: { session: "h2a-priv-1" }
      }
    }));

    // Session whose name has Unix abs path and workspace.label has file:// URI
    writePresenceFile(fx.root, makePresence("P-hostile-display", {
      instance: "inst-priv-2",
      host: "codex",
      name: "/home/bob/SENTINEL_NAME_PATH_1111",
      workspace: { id: "ws-2", host: "codex", label: "file:///var/SENTINEL_LABEL_URI_2222" },
      heartbeatAt: new Date(T0).toISOString(),
      launchContext: { cwd: "/x", command: "codex", nativePty: { session: "h2a-priv-2" } }
    }));

    // Session whose name has Windows path and label has UNC path
    writePresenceFile(fx.root, makePresence("P-win-unc", {
      instance: "inst-priv-3",
      host: "gemini",
      name: "C:\\Users\\bob\\SENTINEL_WIN_PATH_3333",
      workspace: { id: "ws-3", host: "gemini", label: "\\\\srv\\share\\SENTINEL_UNC_PATH_4444" },
      heartbeatAt: new Date(T0).toISOString(),
      launchContext: { cwd: "/x", command: "gemini", nativePty: { session: "h2a-priv-3" } }
    }));

    // Session whose name copies command verbatim and label has control char
    writePresenceFile(fx.root, makePresence("P-ctrl-cmd", {
      instance: "inst-priv-4",
      host: "claude",
      name: "SENTINEL_CMD_8374",
      workspace: { id: "ws-4", host: "claude", label: "bad\x1blabel" },
      heartbeatAt: new Date(T0).toISOString(),
      launchContext: { cwd: "/x", command: "SENTINEL_CMD_8374", nativePty: { session: "h2a-priv-4" } }
    }));

    for (const name of ["h2a-priv-1", "h2a-priv-2", "h2a-priv-3", "h2a-priv-4"]) {
      assert.equal(setShareOptIn({ sid: nativeCatalogueSid(name), hostGeneration: "gen-1", incarnation: "inc-1", configDir: fx.explicitConfigDir, env: fx.env }).ok, true);
    }
    const envWithSecret = { ...fx.env, MY_SECRET_TOKEN: "SENTINEL_ENV_SECRET_5512", FILE_URL: "file:///SENTINEL_FILE_URI_4412" };
    const messages = [];
    const audits = [];
    const projector = createCatalogueProjector({
      root: fx.root,
      configDir: fx.explicitConfigDir,
      env: envWithSecret,
      clock,
      onAudit: (ev) => audits.push(ev),
      readNativeInventory: async () => ({
        complete: true,
        sessions: [
          makeNativeSession("h2a-priv-1", { pid: 9876543, socketPath: join(fx.runtimeDir, "s1.sock") }),
          makeNativeSession("h2a-priv-2", { pid: 9876543, socketPath: join(fx.runtimeDir, "s1.sock") }),
          makeNativeSession("h2a-priv-3", { pid: 9876543, socketPath: join(fx.runtimeDir, "s1.sock") }),
          makeNativeSession("h2a-priv-4", { pid: 9876543, socketPath: join(fx.runtimeDir, "s1.sock") })
        ]
      })
    });

    projector.startWatch((m) => messages.push(m));
    await clock.flushMicrotasks();

    assert.equal(messages.length, 1);
    const snap = messages[0];
    const provider = createSimulatedTrunkContractProvider();
    const stager = new CatalogueSliceStager({ expectedNodeId: "node-lh06-sec" });
    const wireRecords = [];
    let cursor = null;
    let catSeq = 1;
    let seq = 1;
    for (;;) {
      const prepared = provider.prepareNextCatalogueRecord({
        mode: "snapshot",
        nodeId: "node-lh06-sec",
        snapId: "snap-lh06-sec",
        rows: snap.rows,
        truncatedRows: snap.truncatedRows,
        cursor,
        nextCatSeq: catSeq,
        nextSeq: seq
      });
      if (!prepared) break;
      const decoded = provider.decodeFrame(provider.encodeFrame(prepared.record));
      assert.equal(decoded.ok, true);
      assert.equal(isTrunkRecord(decoded.record), true);
      assert.equal(stager.ingest(decoded.record, decoded.encodedBodyBytes).ok, true);
      wireRecords.push(canonicalTrunkJson(decoded.record));
      catSeq += 1;
      seq += 1;
      if (!prepared.nextCursor) break;
      cursor = prepared.nextCursor;
    }
    const wire = wireRecords.join("\n");
    const diagText = JSON.stringify(audits);

    for (const sentinel of SENTINELS) {
      assert.equal(wire.includes(sentinel), false, `wire bytes leaked sentinel: ${sentinel}`);
      assert.equal(diagText.includes(sentinel), false, `diagnostics leaked sentinel: ${sentinel}`);
    }
    assert.equal(containsForbiddenLocalField(snap), false);

    const row1 = snap.rows.find((r) => r.sessionId === nativeCatalogueSid("h2a-priv-1"));
    assert.equal(row1.workspaceLabel, "safe-ws-label");
    assert.equal(row1.name, "clean-display-name");
    assert.equal("workspace" in row1, false);

    const row2 = snap.rows.find((r) => r.sessionId === nativeCatalogueSid("h2a-priv-2"));
    assert.equal(row2.name, undefined, "Unix path in name must be omitted");
    assert.equal(row2.workspaceLabel, undefined, "file:// URI in workspaceLabel must be omitted");

    const row3 = snap.rows.find((r) => r.sessionId === nativeCatalogueSid("h2a-priv-3"));
    assert.equal(row3.name, undefined, "Windows path in name must be omitted");
    assert.equal(row3.workspaceLabel, undefined, "UNC path in workspaceLabel must be omitted");

    const row4 = snap.rows.find((r) => r.sessionId === nativeCatalogueSid("h2a-priv-4"));
    assert.equal(row4.name, undefined, "exact copy of launch command must be omitted");
    assert.equal(row4.workspaceLabel, "badlabel", "C0 control char in workspaceLabel must be stripped");

    // Round-trip & foreign node/sequence/size checks on paginated records and stager
    assert.equal(stager.getSlice().rows.length, snap.rows.length);
    const badDelta = {
      v: 1,
      t: "cat.delta",
      ch: 1,
      s: seq,
      catSeq,
      nodeId: "node-lh06-sec",
      upserts: [provisionalWireRow({ ...row1, instanceStatus: "revoked" })],
      removes: []
    };
    assert.equal(isTrunkRecord(badDelta), true);
    assert.equal(isTrunkRecord({ ...badDelta, t: "cat.snapshot" }), false);
    assert.equal(isTrunkRecord({ ...badDelta, removes: ["x".repeat(37)] }), false);
    assert.equal(stager.ingest({ ...badDelta, nodeId: "wrong-node" }, 100).ok, false);

    projector.stopWatch();
  } finally {
    cleanupFixture(fx);
  }
});

// ---------------------------------------------------------------------------
// 5. Owner choice: CLI, MCP, real PTY `on`, syntax variants, concurrency, errors
// ---------------------------------------------------------------------------

test("LH-06 owner choice: CLI/MCP off, real PTY on, syntax guards, persistence, concurrency, alias & errors", async () => {
  const fx = makeFixtureEnv();
  try {
    const T0 = Date.parse("2026-11-21T13:00:00.000Z");
    const clock = new FakeClock(T0);

    writePresenceFile(fx.root, makePresence("sess-one", {
      instance: "inst-one",
      heartbeatAt: new Date(T0).toISOString(),
      launchContext: { cwd: "/x", command: "claude", nativePty: { session: "h2a-one" } }
    }));
    writePresenceFile(fx.root, makePresence("sess-two", {
      instance: "inst-two",
      heartbeatAt: new Date(T0).toISOString(),
      launchContext: { cwd: "/x", command: "claude", nativePty: { session: "h2a-two" } }
    }));

    const sidOne = nativeCatalogueSid("h2a-one");
    const sidTwo = nativeCatalogueSid("h2a-two");

    // `off`/`on` toggle the OPT-IN store (`share-allowlist.json`), not
    // `exclusions.json` (see `f1430f6a78`): `off` removes the entry and writes no
    // exclusion, `on` records a fresh opt-in. Both sessions are shared first so
    // the verbs have something to revoke.
    const allowPath = join(fx.configHome, "sentropic", "h2a", "remote-control", "share-allowlist.json");
    for (const [sid, generation, incarnation] of [
      [sidOne, "g1", "i1"],
      [sidTwo, "g1", "i2"]
    ]) {
      assert.equal(setShareOptIn({ sid, hostGeneration: generation, incarnation, env: fx.env }).ok, true);
    }
    // The same two opt-ins in the store this process addresses explicitly.
    // Step 12 below rewrites the account store from a snapshot; a denier that
    // shared only the account copy would then take a deny with it.
    for (const [sid, generation, incarnation] of [
      [sidOne, "g1", "i1"],
      [sidTwo, "g1", "i2"]
    ]) {
      assert.equal(
        setShareOptIn({ sid, hostGeneration: generation, incarnation, configDir: fx.explicitConfigDir, env: fx.env }).ok,
        true
      );
    }

    // 1. CLI `off <session>` on sess-one (positional, --root after)
    //    The target is the canonical sid: the store addresses only canonical sids.
    const cliOff = captureStreams();
    const rcOff = await runCli(["remote", "off", sidOne, "--root", fx.root], cliOff.streams, { env: fx.env });
    assert.equal(rcOff, 0, `CLI off failed: ${cliOff.err()}`);
    const parsedOff = JSON.parse(cliOff.out());
    assert.equal(parsedOff.ok, true);
    assert.equal(parsedOff.state, "ok");
    assert.equal(parsedOff.sessionId, sidOne);
    assert.equal(parsedOff.entryRemoved, true, "off must remove the opt-in entry");
    assert.equal(isShareOptedIn(readShareAllowlist({ env: fx.env }).file, { sid: sidOne, hostGeneration: "g1", incarnation: "i1" }), false);

    // 2. MCP `h2a_remote_off` on sess-two (async: it reaches the live runner)
    const mcpOff = await withProcessEnv(fx.env, async () => {
      const store = createLocalStore({ root: fx.root });
      const server = createMcpServer({ root: fx.root, store });
      return server.callTool("h2a_remote_off", { session: sidTwo });
    });
    assert.equal(mcpOff.ok, true, `MCP off failed: ${JSON.stringify(mcpOff)}`);
    assert.equal(mcpOff.state, "ok");
    assert.equal(mcpOff.sessionId, sidTwo);
    assert.equal(mcpOff.entryRemoved, true, "off must remove the opt-in entry");

    // Check file permissions (dir 0700, file 0600) on the opt-in store
    assert.equal(existsSync(allowPath), true);
    assert.equal(statSync(dirname(allowPath)).mode & 0o777, 0o700);
    assert.equal(statSync(allowPath).mode & 0o777, 0o600);

    // 3. Re-read from a fresh projector instance AND from a second presence root
    //    sharing the same configHome AND from a separate Node process.
    //
    //    Neither session is shared any more, so neither row is operable. The
    //    rows are NOT `excluded`: `off` removed an opt-in rather than writing a
    //    deny, and `excluded` now reflects `exclusions.json` alone.
    const inv = {
      complete: true,
      sessions: [
        makeNativeSession("h2a-one", { socketPath: join(fx.runtimeDir, "s1.sock") }),
        makeNativeSession("h2a-two", { socketPath: join(fx.runtimeDir, "s1.sock") })
      ]
    };
    const msgsRootA = [];
    const projA = createCatalogueProjector({ root: fx.root, env: fx.env, clock, readNativeInventory: async () => inv });
    projA.startWatch((m) => msgsRootA.push(m));
    await clock.flushMicrotasks();
    // V9: neither session is shared any more, so neither appears in the catalogue.
    assert.equal(msgsRootA[0].rows.length, 0, "off removed opt-ins; V9 omits unshared rows");
    projA.stopWatch();

    // Second presence root B sharing the same account XDG_CONFIG_HOME sees the
    // same (empty) share store: the store is per account, not per root.
    const msgsRootB = [];
    const projB = createCatalogueProjector({ root: fx.rootB, env: fx.env, clock, readNativeInventory: async () => inv });
    projB.startWatch((m) => msgsRootB.push(m));
    await clock.flushMicrotasks();
    assert.equal(msgsRootB[0].rows.length, 0, "second presence root sharing account configDir sees the same empty share store");
    projB.stopWatch();

    // Separate Node process reading the opt-in store: both entries are gone, and
    // this is the same file a second process sees.
    const childCheck = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { readShareAllowlist } from ${JSON.stringify(join(REPO_ROOT, "node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/remote-agent/index.js"))};
         const res = readShareAllowlist({ env: process.env });
         console.log(JSON.stringify(res));`
      ],
      { env: fx.env, encoding: "utf8" }
    );
    assert.equal(childCheck.status, 0, childCheck.stderr);
    const childParsed = JSON.parse(childCheck.stdout);
    assert.equal(childParsed.ok, true);
    assert.equal(childParsed.file.entries.length, 0, "both sessions were un-shared");

    // 4. Pipe (non-TTY) `on` MUST be refused!
    const pipeOn = spawnSync(process.execPath, [H2A_BIN, "remote", "on", "sess-one", "--confirm", "on", "--root", fx.root], {
      env: fx.env,
      encoding: "utf8"
    });
    assert.equal(pipeOn.status, 1, "piped remote on must refuse");
    assert.match(pipeOn.stderr, /remote-terminal-required/);

    // 5. Real private PTY: `on <sid> --confirm on` reaches the identity
    //    resolution step.
    //
    //    `on` records an opt-in for the CURRENT native identity, so it reads the
    //    native inventory of the process it runs in. This fixture has no live
    //    native host, so the verb must reach that step and refuse because no
    //    single current native session answers -- which is the furthest this
    //    harness can drive it, and is itself the contract: a session that is not
    //    running can never be shared.
    const ptyGood = await (async () => {
      // The `off`s above latched the runner closed (they could not confirm the
      // cleanup acknowledgement). Only a fresh interactive `up` clears that
      // latch, and `on` refuses while it is set, so it is re-armed here to reach
      // the identity step rather than stopping at the latch.
      enableRemoteControlServing(fx.root);
      return runInRealPty(["remote", "on", sidOne, "--confirm", "on", "--root", fx.root], fx.env);
    })();
    assert.equal(ptyGood.exitCode, 1, `real PTY on must refuse with no live native session: ${ptyGood.output}`);
    assert.match(ptyGood.output, /invalid-session/, "on must refuse when no native session answers");

    // Nothing was shared, so the store is still empty.
    const afterOneOn = readShareAllowlist({ env: fx.env });
    assert.equal(afterOneOn.ok, true);
    assert.deepEqual(
      afterOneOn.file.entries.map((e) => e.sid),
      [],
      "a refused on must share nothing"
    );

    // 6. Real PTY negative cases: wrong confirm word, missing target, two targets
    const ptyWrongWord = await runInRealPty(["remote", "on", "sess-two", "--confirm", "yes", "--root", fx.root], fx.env);
    assert.equal(ptyWrongWord.exitCode, 1);
    assert.match(ptyWrongWord.output, /site-side approval/);

    const ptyMissing = await runInRealPty(["remote", "on", "--confirm", "on", "--root", fx.root], fx.env);
    assert.equal(ptyMissing.exitCode, 1);
    assert.match(ptyMissing.output, /invalid-session/);

    const ptyTwoTargets = await runInRealPty(["remote", "on", "sess-one", "sess-two", "--confirm", "on", "--root", fx.root], fx.env);
    assert.equal(ptyTwoTargets.exitCode, 1);
    assert.match(ptyTwoTargets.output, /invalid-session/);

    // 7. Aliases: `--session <sid>` with `--root` before and after the target.
    //    The store is shared first so `off` has an entry to remove each time.
    for (const argv of [
      ["remote", "off", "--root", fx.root, "--session", sidOne],
      ["remote", "off", "--session", sidOne, "--root", fx.root]
    ]) {
      assert.equal(setShareOptIn({ sid: sidOne, hostGeneration: "g1", incarnation: "i1", env: fx.env }).ok, true);
      const cap = captureStreams();
      const rc = await runCli(argv, cap.streams, { env: fx.env });
      assert.equal(rc, 0, `off via alias failed for ${JSON.stringify(argv)}: ${cap.err()}`);
      const parsed = JSON.parse(cap.out());
      assert.equal(parsed.sessionId, sidOne);
      assert.equal(parsed.entryRemoved, true);
    }

    // 8. CLI validation rejections: mixed positional+alias, repeated alias, alias
    //    without value, unknown options --foo and -x -> invalid-session & ZERO
    //    writes. The store is snapshotted (not the exclusion file, which these
    //    verbs no longer touch).
    const snapshotBeforeBad = readFileSync(allowPath, "utf8");
    const badArgvs = [
      ["remote", "off", sidOne, "--session", sidOne, "--root", fx.root],
      ["remote", "off", "--session", sidOne, "--session", sidTwo, "--root", fx.root],
      ["remote", "off", "--session", "--root", fx.root],
      ["remote", "off", "--session"],
      ["remote", "off", sidOne, "--foo", "--root", fx.root],
      ["remote", "off", sidOne, "-x", "--root", fx.root],
      ["remote", "off", "--foo", sidOne, "--root", fx.root],
      ["remote", "off", "-x", sidOne, "--root", fx.root],
      ["remote", "off", "--root", fx.root],
      ["remote", "off", sidOne, sidTwo, "--root", fx.root],
      ["remote", "off", "", "--root", fx.root]
    ];
    for (const argv of badArgvs) {
      const cap = captureStreams();
      const rc = await runCli(argv, cap.streams, { env: fx.env });
      assert.equal(rc, 1, `expected failure for ${JSON.stringify(argv)}`);
      assert.match(cap.err(), /invalid-session/, `expected invalid-session for ${JSON.stringify(argv)}, got ${cap.err()}`);
    }
    assert.equal(readFileSync(allowPath, "utf8"), snapshotBeforeBad, "rejected CLI calls must perform zero writes");

    // 9. Canonical sid via catalogue-ids.json in another process + unknown hash
    //    -> invalid-session / no fallback to a raw name.
    const idsFile = resolveCatalogueIdsFilePath({ env: fx.env });
    assert.equal(existsSync(idsFile), true, "complete inventory watch must persist catalogue-ids.json");
    assert.equal(statSync(idsFile).mode & 0o777, 0o600);
    // Sharing again first, so the cross-process `off` removes a real entry.
    assert.equal(setShareOptIn({ sid: sidOne, hostGeneration: "g1", incarnation: "i1", env: fx.env }).ok, true);
    const offBySid = spawnSync(process.execPath, [H2A_BIN, "remote", "off", sidOne, "--root", fx.rootB], {
      env: fx.env,
      encoding: "utf8"
    });
    assert.equal(offBySid.status, 0, `off by canonical sid failed: ${offBySid.stderr}`);
    assert.equal(JSON.parse(offBySid.stdout).sessionId, sidOne);

    // A canonical sid nobody ever shared is a valid store target that removes
    // nothing: the store answers about the ENTRY, not about a live session.
    //
    // The answer lands where the operator's config dir is. This fixture's CLI
    // child processes use the account XDG_CONFIG_HOME while this process
    // passes an explicit `configDir`, so the un-share is asserted on the store
    // this call actually addresses.
    const unknownHash = nativeCatalogueSid("never-existed-anywhere");
    const offUnknownHash = await runRemoteControlVerbAsync("off", { root: fx.root, configDir: fx.explicitConfigDir, env: fx.env, isInteractive: false, session: unknownHash });
    assert.equal(offUnknownHash.ok, true);
    assert.equal(offUnknownHash.sessionId, unknownHash);
    assert.equal(offUnknownHash.entryRemoved, false);

    // 10. Repeated `off` is idempotent
    const repeat1 = setSessionExcluded("h2a-one", { root: fx.root, env: fx.env });
    const repeat2 = setSessionExcluded("h2a-one", { root: fx.root, env: fx.env });
    assert.equal(repeat1.ok, true);
    assert.equal(repeat2.ok, true);
    const afterRepeat = readExclusions({ env: fx.env });
    assert.equal(afterRepeat.file.entries.filter((e) => e.sid === sidOne).length, 1);

    // 11. Two concurrent `off` writes from separate processes BOTH take
    //     effect.
    //
    //     `off` addresses an OPT-IN, so it takes the canonical sid both
    //     processes address; a raw native name is refused by name (pinned in
    //     the companion case above). The subject here is the shared lock over
    //     the store: the two writers run concurrently, so the property that
    //     matters is that neither loses the other's work -- both opt-ins are
    //     gone when both exit 0.
    //
    //     `off` has no `--config-dir` option: a child process reaches the same
    //     store through `XDG_CONFIG_HOME`, and `H2A_ROOT` so it addresses the
    //     same revocation channel. Without both, the child would write to the
    //     account's real config dir -- which the fixture must never touch --
    //     and its revocation would be invisible here.
    //
    //     The opt-ins are SEEDED first: `off` on a sid nobody shared removes
    //     nothing (that is the ordinary case, pinned in the companion case),
    //     and two no-op removals would prove nothing about the lock.
    //
    //     This case reaches step 12, which REPLACES the exclusions file
    //     wholesale once it clears the `P-promote` entry
    //     (`clearSessionExcluded` rewrites v2 from a snapshot). The concurrent
    //     outcome is therefore read here, before that step, where it is still
    //     the last word.
    const concEnv = { ...fx.env, XDG_CONFIG_HOME: fx.configHome, H2A_ROOT: fx.root };
    const concArgv = (target) => [
      "remote",
      "off",
      nativeCatalogueSid(target),
      "--root",
      fx.root
    ];
    for (const target of ["h2a-conc-a", "h2a-conc-b"]) {
      const seeded = setShareOptIn({
        sid: nativeCatalogueSid(target),
        hostGeneration: "gen-1",
        incarnation: "inc-1",
        env: concEnv
      });
      assert.equal(seeded.ok, true, `seed ${target}: ${JSON.stringify(seeded)}`);
    }
    const p1 = new Promise((res) => {
      const c = spawn(process.execPath, [H2A_BIN, ...concArgv("h2a-conc-a")], { env: concEnv });
      let errText = "";
      c.stderr.on("data", (d) => (errText += d));
      c.on("exit", (code) => res({ code, errText }));
    });
    const p2 = new Promise((res) => {
      const c = spawn(process.execPath, [H2A_BIN, ...concArgv("h2a-conc-b")], { env: concEnv });
      let errText = "";
      c.stderr.on("data", (d) => (errText += d));
      c.on("exit", (code) => res({ code, errText }));
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.code, 0, `concurrent off h2a-conc-a: ${r1.errText}`);
    assert.equal(r2.code, 0, `concurrent off h2a-conc-b: ${r2.errText}`);
    // Both writers exited 0, so BOTH opt-ins must be gone: a lost update would
    // leave one of them shared while its `off` reported success, which is the
    // one outcome the shared lock exists to make impossible.
    const afterConc = readShareAllowlist({ env: concEnv });
    assert.equal(afterConc.ok, true);
    const concSids = new Set(afterConc.file.entries.map((e) => e.sid));
    assert.equal(concSids.has(nativeCatalogueSid("h2a-conc-a")), false, "the first concurrent off must take effect");
    assert.equal(concSids.has(nativeCatalogueSid("h2a-conc-b")), false, "the second concurrent off must take effect");
    // AND in the store this test process addresses: the two writers and this
    // reader must agree on where the opt-in lives, or the fixture proves nothing.
    const afterConcExplicit = readShareAllowlist({ configDir: fx.explicitConfigDir, env: fx.env });
    assert.equal(afterConcExplicit.ok, true);
    assert.equal(
      afterConcExplicit.file.entries.some((e) => e.sid === nativeCatalogueSid("h2a-conc-a")),
      false,
      "the concurrent writers must land in the same store this process reads"
    );
    assert.equal(
      afterConcExplicit.file.entries.some((e) => e.sid === nativeCatalogueSid("h2a-conc-b")),
      false,
      "the concurrent writers must land in the same store this process reads"
    );
    // Both children exited 0 through an UNACKNOWLEDGED revocation -- no runner
    // is up to acknowledge it -- and `off` answers that by latching the runner
    // closed (§6.3). Nothing between here and step 13's `on` re-arms it, and
    // `on` consults the latch BEFORE it reads exclusions, so the latch is
    // re-armed once, here, where it is actually closed: step 13 then reasons
    // about the corrupt exclusion store it names.
    enableRemoteControlServing(fx.root);

    // 12. p- exclusion promoted with alias when presence acquires n- target, then `on` removes entry + alias
    writePresenceFile(fx.root, makePresence("P-promote", {
      instance: "inst-promote",
      heartbeatAt: new Date(clock.now()).toISOString(),
      launchContext: { cwd: "/x", command: "claude" }
    }));
    const offProm = setSessionExcluded("P-promote", { root: fx.root, configDir: fx.explicitConfigDir, env: fx.env });
    assert.equal(offProm.ok, true);
    assert.equal(offProm.sessionId, presenceCatalogueSid("P-promote"));

    // Now P-promote acquires native target h2a-promoted
    writePresenceFile(fx.root, makePresence("P-promote", {
      instance: "inst-promote",
      heartbeatAt: new Date(clock.now()).toISOString(),
      launchContext: { cwd: "/x", command: "claude", nativePty: { session: "h2a-promoted" } }
    }));
    const promMsgs = [];
    const promProj = createCatalogueProjector({
      root: fx.root,
      configDir: fx.explicitConfigDir,
      env: fx.env,
      clock,
      readNativeInventory: async () => ({
        complete: true,
        sessions: [makeNativeSession("h2a-promoted", { socketPath: join(fx.runtimeDir, "s1.sock") })]
      })
    });
    promProj.startWatch((m) => promMsgs.push(m));
    await clock.flushMicrotasks();
    const promSid = nativeCatalogueSid("h2a-promoted");
    const promRow = promMsgs[0].rows.find((r) => r.sessionId === promSid);
    assert.equal(promRow, undefined, "V9 cluster-mesh catalogue-privacy suppresses excluded rows from the wire");
    const promOpen = await promProj.resolveOpen(promSid);
    assert.equal(promOpen.ok, false);
    assert.equal(promOpen.reason, "excluded", "p- exclusion must carry over when presence acquires n- target");
    const clearedProm = clearSessionExcluded(promSid, { root: fx.root, configDir: fx.explicitConfigDir, env: fx.env });
    assert.equal(clearedProm.ok, true);
    const afterClear = readExclusions({ configDir: fx.explicitConfigDir, env: fx.env });
    assert.equal(afterClear.file.entries.length, 0, "on must remove entry and all its aliases");
    promProj.stopWatch();

    // 13. Unreadable / corrupt exclusions file -> exclusion-state-unavailable
    const corruptDir = join(fx.base, "corrupt-config");
    const corruptRcDir = join(corruptDir, "remote-control");
    mkdirSync(corruptRcDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(corruptRcDir, "exclusions.json"), "{corrupt-json", { mode: 0o600 });
    const badRead = readExclusions({ configDir: corruptDir, env: fx.env });
    assert.equal(badRead.ok, false);
    assert.equal(badRead.reason, "exclusion-state-unavailable");
    // `on` records an OPT-IN, and that store refuses while the exclusions it
    // must consult are unreadable: the opt-in is only admissible for a session
    // that is not excluded, so a corrupt exclusion state is fail-closed here.
    // `off` is the other direction and never reads exclusions (it removes an
    // allowlist entry), which is pinned right below rather than assumed.
    const onSid = nativeCatalogueSid("h2a-one");
    const badOn = await runRemoteControlVerbAsync("on", {
      root: fx.root,
      configDir: corruptDir,
      env: fx.env,
      isInteractive: true,
      confirm: "on",
      readNativeInventory: async () => ({
        complete: true,
        sessions: [makeNativeSession("h2a-one", { socketPath: join(fx.runtimeDir, "s1.sock") })]
      }),
      session: onSid
    });
    assert.equal(badOn.ok, false);
    assert.equal(badOn.reason, "exclusion-state-unavailable");
    // AND `off` still answers: it addresses the allowlist, so a corrupt
    // exclusions file is not its concern and must not turn an unknown entry
    // into a failure.
    const offOnCorrupt = await runRemoteControlVerbAsync("off", { root: fx.root, configDir: corruptDir, env: fx.env, isInteractive: false, session: onSid });
    assert.equal(offOnCorrupt.ok, true, "off addresses the allowlist, not exclusions");

    // 14. Flag off: zero exclusion writes, zero catalogue reads, help shows new syntax when enabled
    const offEnv = { ...fx.env, H2A_REMOTE_CONTROL: "0" };
    const offConfigDir = join(fx.base, "flag-off-config");
    mkdirSync(offConfigDir, { recursive: true, mode: 0o700 });
    const flagOffRes = await runRemoteControlVerbAsync("off", { root: fx.root, configDir: offConfigDir, env: offEnv, session: "h2a-one" });
    assert.equal(flagOffRes.ok, false);
    assert.equal(flagOffRes.reason, "remote-control-disabled");
    assert.equal(existsSync(join(offConfigDir, "remote-control", "exclusions.json")), false);

    const helpOn = captureStreams();
    assert.equal(runCli(["--help"], helpOn.streams, { env: fx.env }), 0);
    assert.ok(helpOn.out().includes("h2a remote off <session>"));
    assert.ok(helpOn.out().includes("h2a remote on <session> --confirm on"));
  } finally {
    cleanupFixture(fx);
  }
});

// ---------------------------------------------------------------------------
// 6. Open decision, view close on off, withShareAllowed, instance status delta
// ---------------------------------------------------------------------------

test("LH-06 open decision: excluded refuses before socket, view closes on off, reopens after on, instance status delta", async () => {
  const fx = makeFixtureEnv();
  try {
    const T0 = Date.parse("2026-11-21T14:00:00.000Z");
    const clock = new FakeClock(T0);

    writePresenceFile(fx.root, makePresence("P-open", {
      instance: "inst-A",
      heartbeatAt: new Date(T0).toISOString(),
      launchContext: { cwd: "/x", command: "claude", nativePty: { session: "h2a-open" } }
    }));
    writePresenceFile(fx.root, makePresence("P-tmux-open", {
      instance: "inst-B",
      heartbeatAt: new Date(T0).toISOString(),
      launchContext: { cwd: "/x", command: "codex", tmux: { session: "t1", pane: "%1" } }
    }));

    const sidOpen = nativeCatalogueSid("h2a-open");
    const sidTmux = presenceCatalogueSid("P-tmux-open");
    // The gate this case ends on is the SHARE gate, not only the exclusion
    // list: `withShareAllowed` refuses a sid the workstation never opted in to,
    // and the opt-in names the triple (sid, generation, incarnation). Recorded
    // here, exactly as `h2a remote on` would, so "lift the exclusion and the
    // session opens again" is decided by the exclusion and by nothing else.
    assert.equal(
      setShareOptIn({ sid: sidOpen, hostGeneration: "g1", incarnation: "i1", configDir: fx.explicitConfigDir, env: fx.env }).ok,
      true,
      "the fixture must opt the session in before it can assert the share gate"
    );

    let inventoryCalls = 0;
    let openSpyCalls = 0;
    const messages = [];
    const unavailable = [];

    const projector = createCatalogueProjector({
      root: fx.root,
      configDir: fx.explicitConfigDir,
      env: fx.env,
      clock,
      readNativeInventory: async () => {
        inventoryCalls += 1;
        return {
          complete: true,
          sessions: [makeNativeSession("h2a-open", { generation: "g1", incarnation: "i1", socketPath: join(fx.runtimeDir, "s1.sock") })]
        };
      }
    });
    projector.applyRevokedInstances(["inst-pre-revoked"]);
    projector.onUnavailable((ev) => unavailable.push(ev));
    projector.startWatch((m) => messages.push(m));
    await clock.flushMicrotasks();

    // Verify initially operable in snapshot
    assert.equal(messages[0].rows.find((r) => r.sessionId === sidOpen).operable, true);

    async function guardedOpen(sid) {
      const res = await projector.resolveOpen(sid);
      if (res.ok) openSpyCalls += 1;
      return res;
    }

    // Open works initially
    const firstOpen = await guardedOpen(sidOpen);
    assert.equal(firstOpen.ok, true);
    assert.equal(openSpyCalls, 1);

    // Exclude session while last snapshot STILL shows it operable!
    const offRes = setSessionExcluded(sidOpen, { root: fx.root, configDir: fx.explicitConfigDir, env: fx.env });
    assert.equal(offRes.ok, true);

    const invCallsBeforeExcludedOpen = inventoryCalls;
    const openWhileExcluded = await guardedOpen(sidOpen);
    assert.equal(openWhileExcluded.ok, false);
    assert.equal(openWhileExcluded.reason, "excluded");
    assert.equal(openSpyCalls, 1, "instrumented open callback must count zero new calls when excluded");
    assert.equal(inventoryCalls, invCallsBeforeExcludedOpen, "excluded resolveOpen must refuse BEFORE touching native sockets");

    // withShareAllowed blocks enqueue synchronously after off
    let enqueued = 0;
    const shareBlocked = projector.withShareAllowed(sidOpen, () => { enqueued += 1; });
    assert.equal(shareBlocked.allowed, false);
    assert.equal(shareBlocked.reason, "excluded");
    assert.equal(enqueued, 0);

    // Next poll observes exclusion -> spy view receives onUnavailable("excluded")
    await clock.advance(2_250);
    assert.ok(unavailable.some((ev) => ev.sid === sidOpen && ev.reason === "excluded"), "open view must be notified of local exclusion");

    // Unknown session & tmux session
    const unkOpen = await guardedOpen(nativeCatalogueSid("does-not-exist"));
    assert.equal(unkOpen.ok, false);
    assert.equal(unkOpen.reason, "unknown-session");

    const tmuxOpen = await guardedOpen(sidTmux);
    assert.equal(tmuxOpen.ok, false);
    assert.equal(tmuxOpen.reason, "not-operable");

    // Lift exclusion via `on` -> reopen and withShareAllowed succeed again
    const onRes = clearSessionExcluded(sidOpen, { root: fx.root, configDir: fx.explicitConfigDir, env: fx.env });
    assert.equal(onRes.ok, true);
    const shareOk = projector.withShareAllowed(sidOpen, () => { enqueued += 1; });
    assert.equal(shareOk.allowed, true);
    assert.equal(enqueued, 1);
    const reopened = await guardedOpen(sidOpen);
    assert.equal(reopened.ok, true);
    assert.equal(openSpyCalls, 2);

    // setInstanceStatus emits status-only partial delta { sessionId, instanceId, instanceStatus }
    await clock.advance(2_250);
    const msgBeforeRevoke = messages.length;
    const wireInstA = wireInstanceId("inst-A");
    projector.setInstanceStatus(wireInstA, "revoked");
    await clock.advance(249);
    assert.equal(messages.length, msgBeforeRevoke);
    await clock.advance(1);
    assert.equal(messages.length, msgBeforeRevoke + 1);
    const updatedProj = messages[messages.length - 1];
    const revokedRow = updatedProj.rows.find((r) => r.sessionId === sidOpen);
    assert.equal(revokedRow.instanceId, wireInstA);
    assert.equal(revokedRow.instanceStatus, "revoked");

    // Plan produces a complete wire row upsert and stager applies it atomically
    const prevProj = messages[msgBeforeRevoke - 1];
    const plan = planCatalogueUpdate(prevProj, updatedProj);
    assert.equal(plan.kind, "delta");
    assert.equal(plan.upserts.length, 1);
    assert.equal(plan.upserts[0].instanceStatus, "revoked");

    const stager = new CatalogueSliceStager({ expectedNodeId: "node-rev-check" });
    assert.equal(stager.ingest({
      v: 1, t: "cat.snapshot.part", ch: 1, s: 1, catSeq: 1, nodeId: "node-rev-check", snapId: "s1", part: 0,
      rows: [provisionalWireRow({ sessionId: sidOpen, instanceId: wireInstA, instanceStatus: "live", state: "live", hostKind: "native", operable: true })]
    }, 150).ok, true);
    assert.equal(stager.ingest({
      v: 1, t: "cat.snapshot.end", ch: 1, s: 2, catSeq: 2, nodeId: "node-rev-check", snapId: "s1", partCount: 1, totalRows: 1, truncatedRows: 0
    }, 90).ok, true);
    assert.equal(stager.ingest({
      v: 1, t: "cat.delta", ch: 1, s: 3, catSeq: 3, nodeId: "node-rev-check", upserts: [provisionalWireRow(revokedRow)], removes: []
    }, 180).ok, true);
    assert.equal(stager.getSlice().rows[0].instanceStatus, "revoked");

    projector.stopWatch();
  } finally {
    cleanupFixture(fx);
  }
});

// ---------------------------------------------------------------------------
// 7. Watch lifecycle, coalescing, async cancel, 65 real reads, bounds & truncation
// ---------------------------------------------------------------------------

test("LH-06 watch lifecycle: 249/250ms coalesce, suspended list + stopWatch, 65 real reads with 0 leaked clients, bounds 512/512/256KiB", async () => {
  const fx = makeFixtureEnv();
  try {
    const T0 = Date.parse("2026-11-21T15:00:00.000Z");
    const clock = new FakeClock(T0);

    // --- Part A: 249/250ms coalescing + suspended list + stopWatch + late response ignored ---
    let pendingListResolve = null;
    let activeMockClients = 0;
    let readCount = 0;

    const messages = [];
    const projector = createCatalogueProjector({
      root: fx.root,
      configDir: fx.explicitConfigDir,
      env: fx.env,
      clock,
      readNativeInventory: async ({ signal }) => {
        readCount += 1;
        if (readCount === 1) {
          return {
            complete: true,
            sessions: [makeNativeSession("h2a-w1", { socketPath: join(fx.runtimeDir, "s1.sock") })]
          };
        }
        if (readCount === 2) {
          activeMockClients += 1;
          return new Promise((resolvePromise, rejectPromise) => {
            const onAbort = () => {
              activeMockClients -= 1;
              rejectPromise(Object.assign(new Error("aborted"), { name: "AbortError" }));
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            pendingListResolve = () => {
              signal?.removeEventListener("abort", onAbort);
              resolvePromise({
                complete: true,
                sessions: [makeNativeSession("h2a-LATE-STALE", { socketPath: join(fx.runtimeDir, "s1.sock") })]
              });
            };
          });
        }
        return {
          complete: true,
          sessions: [makeNativeSession("h2a-w2", { socketPath: join(fx.runtimeDir, "s1.sock") })]
        };
      }
    });

    // Zero catalogue before watch.start
    assert.equal(messages.length, 0);
    projector.startWatch((m) => messages.push(m));
    // Idempotent second startWatch
    projector.startWatch((m) => messages.push(m));
    await clock.flushMicrotasks();
    assert.equal(messages.length, 1);

    // Repeated changes within 250ms fixed window
    writePresenceFile(fx.root, makePresence("P-w1", {
      instance: "inst-w1",
      name: "first-name",
      heartbeatAt: new Date(T0).toISOString(),
      launchContext: { cwd: "/x", command: "claude", nativePty: { session: "h2a-w1" } }
    }));
    projector.setInstanceStatus("inst-w1", "revoked");
    projector.setInstanceStatus("inst-w1", "live");

    // Advance to trigger poll #2 (which suspends!), verify link timer still advances freely
    await clock.advance(2_000);
    assert.equal(readCount, 2);
    assert.equal(activeMockClients, 1);

    let linkTimerFired = false;
    clock.setTimeout(() => { linkTimerFired = true; }, 100);
    await clock.advance(100);
    assert.equal(linkTimerFired, true, "suspended list must not block timers");

    // stopWatch during suspended list cancels emission and closes acquired clients
    projector.stopWatch();
    assert.equal(activeMockClients, 0, "stopWatch must immediately abort & close acquired clients");

    // Restart watch -> emits fresh projection for readCount=3
    const beforeRestart = messages.length;
    projector.startWatch((m) => messages.push(m));
    await clock.flushMicrotasks();
    assert.equal(messages.length, beforeRestart + 1);
    assert.ok(Array.isArray(messages[messages.length - 1].rows));

    // Release late response from cancelled cycle -> MUST NOT publish anything!
    const countBeforeLate = messages.length;
    pendingListResolve?.();
    await clock.advance(500);
    assert.equal(messages.length, countBeforeLate, "late response from cancelled cycle must never publish into new watch");
    assert.equal(
      messages[messages.length - 1].rows.some((r) => r.sessionId === nativeCatalogueSid("h2a-LATE-STALE")),
      false
    );
    projector.stopWatch();

    // --- Part B: Real listNativeInventoryForRemote — 65 consecutive reads + partial failure + cancellation -> 0 leaked clients ---
    const sockDir = join(fx.base, "s");
    const sock1 = join(sockDir, "a.sock");
    const sock2 = join(sockDir, "b.sock");
    const srv1 = await startFakeNativeSocketServer(sock1, (req) => {
      if (req.operation === "list") return [makeNativeSession("h2a-real-1", { socketPath: sock1 })];
      return {};
    });
    let holdSecond = false;
    const srv2 = await startFakeNativeSocketServer(sock2, (req) => {
      if (req.operation === "list") {
        if (holdSecond) return "__HOLD__";
        return [makeNativeSession("h2a-real-2", { socketPath: sock2 })];
      }
      return {};
    });

    try {
      for (let i = 0; i < 65; i++) {
        const res = await listNativeInventoryForRemote({
          socketPaths: [sock1, sock2],
          connectTimeoutMs: 250,
          requestTimeoutMs: 250
        });
        assert.equal(res.complete, true, `read #${i + 1} must be complete`);
        assert.equal(res.sessions.length, 2);
      }
      // Wait one tick for socket close events on server side
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(srv1.activeConnections(), 0, "srv1 must have 0 open clients after 65 consecutive inventories");
      assert.equal(srv2.activeConnections(), 0, "srv2 must have 0 open clients after 65 consecutive inventories");

      // Partial inventory (srv2 stalls and times out at 250 ms) -> srv1 client ALSO closed!
      holdSecond = true;
      const partial = await listNativeInventoryForRemote({
        socketPaths: [sock1, sock2],
        connectTimeoutMs: 250,
        requestTimeoutMs: 120
      });
      assert.equal(partial.complete, false, "timeout on second endpoint must yield incomplete inventory");
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(srv1.activeConnections(), 0, "srv1 client must be closed after partial failure on srv2");
      assert.equal(srv2.activeConnections(), 0, "srv2 client must be closed after timeout");

      // Cancellation via AbortSignal during stalled list on srv2 -> returns immediately & 0 open clients
      const ac = new AbortController();
      const cancelPromise = listNativeInventoryForRemote({
        socketPaths: [sock1, sock2],
        connectTimeoutMs: 250,
        requestTimeoutMs: 250,
        signal: ac.signal
      });
      setTimeout(() => ac.abort(), 30);
      await assert.rejects(cancelPromise, (err) => err && (err.name === "AbortError" || err.code === "ABORT_ERR"));
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(srv1.activeConnections(), 0, "srv1 client must be closed after abort");
      assert.equal(srv2.activeConnections(), 0, "srv2 client must be closed after abort");
    } finally {
      await srv1.close();
      await srv2.close();
    }

    // --- Part C: Bounds — 513 rows -> 512 rows, truncatedRows=1, audit event; multi-byte + quotes/backslashes ---
    const audits = [];
    const boundMsgs = [];
    const sessions513 = Array.from({ length: 513 }, (_, idx) =>
      makeNativeSession(`h2a-row-${String(idx).padStart(4, "0")}`, { socketPath: join(fx.runtimeDir, "s1.sock") })
    );
    const allow513Path = resolveShareAllowlistFilePath({ configDir: fx.explicitConfigDir, env: fx.env });
    mkdirSync(dirname(allow513Path), { recursive: true, mode: 0o700 });
    writeFileSync(allow513Path, `${JSON.stringify({
      version: 1,
      entries: sessions513.map((s) => ({
        hostGeneration: s.generation,
        incarnation: s.incarnation,
        optedInAt: "2026-11-21T10:00:00.000Z",
        shareRevision: mintShareRevision(),
        sid: nativeCatalogueSid(s.id)
      }))
    })}\n`, { mode: 0o600 });
    let activeSessions = sessions513;
    const boundRoot = join(fx.base, "store-bounds");
    mkdirSync(boundRoot, { recursive: true, mode: 0o700 });
    const boundClock = new FakeClock(T0);
    const boundProj = createCatalogueProjector({
      root: boundRoot,
      configDir: fx.explicitConfigDir,
      env: fx.env,
      clock: boundClock,
      onAudit: (ev) => audits.push(ev),
      readNativeInventory: async () => ({ complete: true, sessions: activeSessions })
    });
    boundProj.startWatch((m) => boundMsgs.push(m));
    await boundClock.flushMicrotasks();

    assert.equal(boundMsgs.length, 1);
    const snap512 = boundMsgs[0];
    assert.equal(snap512.rows.length, 512, "513 rows must cap to 512 rows");
    assert.equal(snap512.truncatedRows, 1, "513 rows must report truncatedRows=1");
    assert.equal(audits.length, 1);
    assert.equal(audits[0].kind, "catalogue-truncated");
    assert.equal(audits[0].truncatedRows, 1);

    // Trunk provider passage (8 192-byte record cap) reconstructs all 512 rows
    const provider = createSimulatedTrunkContractProvider({ maxCatalogueRecordBytes: 8192 });
    const plan512 = provider.planCatalogueSnapshot({
      nodeId: "node-bound-1",
      snapId: "snap-bound-1",
      rows: snap512.rows,
      truncatedRows: snap512.truncatedRows
    });
    assert.equal(plan512.partCount, 32);
    assert.ok(plan512.totalEncodedBytes <= 262_144);
    const stager = new CatalogueSliceStager({ expectedNodeId: "node-bound-1" });
    let cursor = null;
    let catSeq = 1;
    let seq = 1;
    let frameCount = 0;
    for (;;) {
      const prep = provider.prepareNextCatalogueRecord({
        mode: "snapshot",
        nodeId: "node-bound-1",
        snapId: "snap-bound-1",
        rows: snap512.rows,
        truncatedRows: snap512.truncatedRows,
        cursor,
        nextCatSeq: catSeq,
        nextSeq: seq
      });
      if (!prep) break;
      assert.ok(prep.encodedBytes <= 8192, `trunk record exceeded 8192 bytes: ${prep.encodedBytes}`);
      assert.equal(stager.ingest(prep.record, prep.encodedBytes).ok, true);
      frameCount += 1;
      catSeq += 1;
      seq += 1;
      if (!prep.nextCursor) break;
      cursor = prep.nextCursor;
    }
    assert.equal(frameCount, 33);
    assert.equal(stager.getSlice().rows.length, 512);
    assert.deepEqual(stager.getSlice().rows.map((r) => r.sid), snap512.rows.map((r) => r.sessionId));

    // Multi-byte UTF-8 labels with quotes and backslashes near 512-byte wire row cap & 256 KiB snapshot cap
    const heavySessions = [];
    for (let i = 0; i < 520; i++) {
      const id = `h2a-heavy-${String(i).padStart(4, "0")}`;
      heavySessions.push(makeNativeSession(id, { socketPath: join(fx.runtimeDir, "s1.sock") }));
      writePresenceFile(boundRoot, makePresence(`P-heavy-${i}`, {
        instance: `inst-heavy-${i}`,
        host: "claude",
        name: i % 2 === 0 ? `é🚀\\"`.repeat(120) : `short-${i}`,
        workspace: { id: `ws-${i}`, host: "claude", label: i % 2 === 1 ? `日本語\\"label\\`.repeat(80) : `ws-${i}` },
        heartbeatAt: new Date(boundClock.now()).toISOString(),
        launchContext: { cwd: "/x", command: "claude", nativePty: { session: id } }
      }));
    }
    writeFileSync(allow513Path, `${JSON.stringify({
      version: 1,
      entries: heavySessions.map((s) => ({
        hostGeneration: s.generation,
        incarnation: s.incarnation,
        optedInAt: "2026-11-21T10:00:00.000Z",
        shareRevision: mintShareRevision(),
        sid: nativeCatalogueSid(s.id)
      }))
    })}\n`, { mode: 0o600 });
    activeSessions = heavySessions;
    await boundClock.advance(2_250);

    const lastMsg = boundMsgs[boundMsgs.length - 1];
    assert.ok(lastMsg.rows.length <= 512);
    assert.equal(lastMsg.rows.length + lastMsg.truncatedRows, 520);
    const heavyPlan = provider.planCatalogueSnapshot({
      nodeId: "node-bound-1",
      snapId: "snap-heavy-1",
      rows: lastMsg.rows,
      truncatedRows: lastMsg.truncatedRows
    });
    assert.ok(heavyPlan.totalEncodedBytes <= 262_144, `snapshot exceeded 256 KiB: ${heavyPlan.totalEncodedBytes}`);
    for (const row of lastMsg.rows) {
      if (row.name !== undefined) {
        assert.equal(row.name.isWellFormed(), true, "truncated name must respect code-point boundaries");
        assert.ok(Buffer.byteLength(row.name, "utf8") <= 64, "name must fit in 64 UTF-8 bytes");
        assert.ok(jcsEscapedLength(row.name) <= 64, "name must fit in 64 JCS-escaped bytes");
      }
      if (row.workspaceLabel !== undefined) {
        assert.equal(row.workspaceLabel.isWellFormed(), true, "truncated workspaceLabel must respect code-point boundaries");
        assert.ok(Buffer.byteLength(row.workspaceLabel, "utf8") <= 64, "workspaceLabel must fit in 64 UTF-8 bytes");
        assert.ok(jcsEscapedLength(row.workspaceLabel) <= 64, "workspaceLabel must fit in 64 JCS-escaped bytes");
      }
      const wireBytes = Buffer.byteLength(canonicalTrunkJson(provisionalWireRow(row)), "utf8");
      assert.ok(wireBytes <= 512, `provisional wire row exceeded 512 bytes: ${wireBytes}`);
    }
    assert.ok(audits.length >= 2 && audits[audits.length - 1].truncatedRows === lastMsg.truncatedRows);

    // Bounded projection & codec guards (>512 rows capped, >8192B refused by codec, >32 parts refused by stager/isTrunkRecord)
    const rows513 = Array.from({ length: 513 }, (_, i) =>
      projectCatalogueRow({
        sessionId: `n-${String(i).padStart(4, "0")}`,
        instance: "inst-0",
        host: "claude",
        startedAt: "2026-11-21T10:00:00.000Z",
        heartbeatAt: "2026-11-21T10:00:30.000Z",
        state: "live"
      })
    );
    const capped513 = projectBoundedCatalogue(rows513);
    assert.equal(capped513.rows.length, 512);
    assert.equal(capped513.truncatedRows, 1);

    assert.equal(
      isTrunkRecord({
        v: 1,
        t: "cat.snapshot.end",
        ch: 1,
        s: 1,
        catSeq: 1,
        nodeId: "node-1",
        snapId: "snap-1",
        partCount: 33,
        totalRows: 512,
        truncatedRows: 0
      }),
      false,
      "partCount > 32 must be rejected"
    );

    const over8192 = {
      v: 1,
      t: "cat.delta",
      ch: 1,
      s: 1,
      catSeq: 1,
      nodeId: "node-1",
      upserts: [{ sid: "s-1", name: "x".repeat(8200), operable: true }],
      removes: []
    };
    assert.throws(() => provider.encodeFrame(over8192), /catalogue-record-too-large/);

    boundProj.stopWatch();
  } finally {
    cleanupFixture(fx);
  }
});

test("R11 inc-2: 34-byte sids, v1->v2 exclusions migration, and 66-byte CLI/API target normalization", async () => {
  const fx = makeFixtureEnv();
  try {
    const T0 = Date.parse("2026-11-21T10:00:00.000Z");
    const clock = new FakeClock(T0);
    const oldNativeSid = `n-${sha256Hex("h2a-x")}`;
    const oldPresenceSid = `p-${sha256Hex("pres-only")}`;
    const oldAliasSid = `p-${sha256Hex("pres-alias-x")}`;
    assert.equal(oldNativeSid.length, 66);

    // 1. Short sid projection (34 bytes = first 34 chars of old 66-byte sid)
    writePresenceFile(fx.root, makePresence("pres-only", {
      instance: "claude:inst:1",
      heartbeatAt: new Date(T0).toISOString(),
      launchContext: { cwd: "/secret", command: "claude", tmux: { session: "t", pane: "%1" } }
    }));
    assert.equal(setShareOptIn({ sid: oldNativeSid.slice(0, 34), hostGeneration: "gen-1", incarnation: "inc-1", configDir: fx.explicitConfigDir, env: fx.env }).ok, true);
    const proj = createCatalogueProjector({
      root: fx.root,
      configDir: fx.explicitConfigDir,
      env: fx.env,
      clock,
      readNativeInventory: async () => ({
        complete: true,
        sessions: [makeNativeSession("h2a-x")]
      })
    });
    const emitted = [];
    proj.startWatch((m) => emitted.push(m));
    await clock.flushMicrotasks();
    const snap = emitted[0];
    const rowNative = snap.rows.find((r) => r.sessionId.startsWith("n-"));
    const rowPres = snap.rows.find((r) => r.sessionId.startsWith("p-"));
    assert.ok(rowNative);
    assert.equal(rowPres, undefined, "V9: unshared non-native presence must not appear");
    assert.match(rowNative.sessionId, /^n-[0-9a-f]{32}$/);
    assert.equal(rowNative.sessionId, oldNativeSid.slice(0, 34));
    proj.stopWatch();

    // 2. Hand-crafted v1 exclusions.json with old 66-byte sid and alias + duplicate entries merging
    const exclPath = resolveExclusionsFilePath({ configDir: fx.explicitConfigDir, env: fx.env });
    mkdirSync(dirname(exclPath), { recursive: true, mode: 0o700 });
    writeFileSync(exclPath, JSON.stringify({
      version: 1,
      entries: [
        { sid: oldNativeSid, aliases: [oldAliasSid], updatedAt: "2026-11-21T09:00:00.000Z" },
        { sid: oldNativeSid, aliases: [`p-${sha256Hex("pres-extra")}`], updatedAt: "2026-11-21T09:30:00.000Z" }
      ]
    }, null, 2) + "\n", { mode: 0o600 });

    const readV1 = readExclusions({ configDir: fx.explicitConfigDir, env: fx.env });
    assert.equal(readV1.ok, true);
    assert.equal(readV1.file.version, 2);
    assert.equal(readV1.file.entries.length, 1);
    assert.equal(readV1.file.entries[0].sid, oldNativeSid.slice(0, 34));
    assert.equal(readV1.file.entries[0].updatedAt, "2026-11-21T09:30:00.000Z");
    assert.deepEqual(readV1.file.entries[0].aliases, [oldAliasSid.slice(0, 34), `p-${sha256Hex("pres-extra")}`.slice(0, 34)].sort());

    const proj2 = createCatalogueProjector({
      root: fx.root,
      configDir: fx.explicitConfigDir,
      env: fx.env,
      clock,
      readNativeInventory: async () => ({
        complete: true,
        sessions: [makeNativeSession("h2a-x")]
      })
    });
    const emitted2 = [];
    proj2.startWatch((m) => emitted2.push(m));
    await clock.flushMicrotasks();
    const rowExcl = emitted2[0].rows.find((r) => r.sessionId === oldNativeSid.slice(0, 34));
    assert.equal(rowExcl, undefined, "V9 cluster-mesh catalogue-privacy suppresses excluded rows from the wire");
    let socketOpened = false;
    const openRes = await proj2.resolveOpen(oldNativeSid.slice(0, 34));
    assert.equal(openRes.ok, false);
    assert.equal(openRes.reason, "excluded");
    assert.equal(socketOpened, false);
    proj2.stopWatch();

    // Lift the exclusion, then `on h2a-x --confirm on` -> rewrites the v2 file
    //
    //    The deny lives in `exclusions.json`: `on` records an OPT-IN and
    //    refuses to opt in a sid that is excluded (`excluded`, pinned above),
    //    so the exclusion is lifted with the documented verb for it. The
    //    rewrite that follows is the one this case is named for, and it is
    //    still reached through the CLI path, not through a block write.
    //    `on` also verifies the native session it shares, so it reads the
    //    inventory of the process it runs in; this fixture holds no native
    //    host, so the inventory is supplied here -- the same way every other
    //    case in this file and lh02 do it -- rather than by skipping the
    //    identity step.
    const lifted = clearSessionExcluded(oldNativeSid.slice(0, 34), {
      root: fx.root,
      configDir: fx.explicitConfigDir,
      env: fx.env
    });
    assert.equal(lifted.ok, true);
    enableRemoteControlServing(fx.root);
    const onCli = await runRemoteControlVerbAsync("on", {
      root: fx.root,
      configDir: fx.explicitConfigDir,
      env: fx.env,
      session: "h2a-x",
      confirm: "on",
      isInteractive: true,
      readNativeInventory: async () => ({
        complete: true,
        sessions: [makeNativeSession("h2a-x")]
      })
    });
    assert.equal(onCli.ok, true, `lift via on failed: ${onCli.reason} ${onCli.message}`);
    const writtenAfterOn = JSON.parse(readFileSync(exclPath, "utf8"));
    assert.equal(writtenAfterOn.version, 2);
    assert.equal(writtenAfterOn.entries.length, 0);

    // 3. `off` given old 66-byte sid -> returns 34-byte sid and writes v2
    const offOld = setSessionExcluded(oldNativeSid, {
      root: fx.root,
      configDir: fx.explicitConfigDir,
      env: fx.env
    });
    assert.equal(offOld.ok, true);
    assert.equal(offOld.sessionId, oldNativeSid.slice(0, 34));
    const writtenAfterOff = JSON.parse(readFileSync(exclPath, "utf8"));
    assert.equal(writtenAfterOff.version, 2);
    assert.equal(writtenAfterOff.entries[0].sid, oldNativeSid.slice(0, 34));
  } finally {
    cleanupFixture(fx);
  }
});

// Owner decision of 2026-12-28: an older agent cannot stop one share alone, so every share stops and the answer says so.
for (const caller of ["runCli", "runRemoteSessionVerb", "h2a_remote_off"]) {
  test(`off for one session under an older agent stops every share and says so (${caller})`, async () => {
    const fx = makeFixtureEnv();
    try {
      const sids = ["h2a-one", "h2a-two"].map(nativeCatalogueSid);
      const configDir = resolveNodeKeyDir({ env: fx.env });
      mkdirSync(configDir, { recursive: true, mode: 0o700 });
      for (const sid of sids) assert.equal(setShareOptIn({ sid, hostGeneration: "g1", incarnation: "i1", configDir, env: fx.env }).ok, true);
      // A lock that carries no share list version counts as an older agent.
      writeFileSync(join(configDir, RUNNER_LOCK_FILENAME), "{", { mode: 0o600 });

      let result;
      if (caller === "h2a_remote_off") {
        result = await withProcessEnv(fx.env, () =>
          createMcpServer({ root: fx.root, store: createLocalStore({ root: fx.root }) }).callTool("h2a_remote_off", { session: sids[0] }));
      } else {
        const cli = captureStreams();
        const args = ["remote", "off", sids[0], "--root", fx.root];
        const code = caller === "runCli"
          ? await runCli(args, cli.streams, { env: fx.env })
          : await runRemoteSessionVerb("off", args, {}, cli.streams, { env: fx.env });
        result = JSON.parse(cli.out());
        assert.equal(code, 1, "no agent confirmed the stop");
        assert.ok(cli.err().includes(result.message), "the message is shown as is");
      }
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.stoppedAll, true);
      assert.equal(result.stoppedCount, 2);
      assert.equal(result.acked, false);
      assert.equal(result.enforcement, "committed-cleanup-unconfirmed");
      assert.deepEqual(readShareAllowlist({ configDir, env: fx.env }).file.entries, []);
    } finally {
      cleanupFixture(fx);
    }
  });
}
