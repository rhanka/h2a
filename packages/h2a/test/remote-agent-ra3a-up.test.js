import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  createRemoteUpRunner,
  createWebSocketTrunkConnector,
  generateNodeKey,
  nativeCatalogueSid,
  resolveRemoteUpPaths,
  runRemoteControlVerb,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

import {
  FakeBinaryTrunkPeer,
  createSimulatedTrunkContractProvider
} from "./helpers/remote-trunk-peer.js";

// RA-3a (BRIEF §7.1, §7.5, §7.7): `h2a remote up` / `down` run on the trunk
// over a real byte-stream WebSocket transport (`createWebSocketTrunkConnector`,
// Node 22 global `WebSocket`), reusing `keyring.ts`, `trunk-client.ts` and the
// PTY bridges instead of the `{ state: "stubbed" }` fallthrough of
// `service.ts`. `down` stops the link, revokes every opt-in and writes the
// status the `status` verb reads back -- all with the trunk blackholed.
// Nothing here reaches a real broker.

const MESH = "ra3-mesh";
const TENANT = "ra3-tenant";
const ENDPOINT = "wss://ra3.example/trunk/v1";

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function eventually(read, accept, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    assert.ok(Date.now() < deadline, `${label}: ${JSON.stringify(value)}`);
    await delay(20);
  }
}

/**
 * Minimal binary-only WebSocket server: enough of RFC 6455 (server side, no
 * extension) to carry length-prefixed trunk frames in both directions.
 */
function createFrameServer() {
  const sockets = new Set();
  const received = [];
  const peerList = [];
  let onFrame = null;
  let onSocket = null;
  const server = createServer();
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    assert.equal(typeof key, "string", "upgrade without Sec-WebSocket-Key");
    const accept = createHash("sha1").update(key + WS_MAGIC).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.setNoDelay(true);
    sockets.add(socket);
    let buffered = Buffer.alloc(0);
    const peer = {
      send(bytes) {
        if (socket.destroyed) return;
        const payload = Buffer.from(bytes);
        let header;
        if (payload.byteLength < 126) {
          header = Buffer.from([0x82, payload.byteLength]);
        } else if (payload.byteLength < 65_536) {
          header = Buffer.allocUnsafe(4);
          header[0] = 0x82;
          header[1] = 126;
          header.writeUInt16BE(payload.byteLength, 2);
        } else {
          header = Buffer.allocUnsafe(10);
          header[0] = 0x82;
          header[1] = 127;
          header.writeBigUInt64BE(BigInt(payload.byteLength), 2);
        }
        socket.write(Buffer.concat([header, payload]));
      },
      sendText(text) {
        if (socket.destroyed) return;
        const payload = Buffer.from(text);
        socket.write(Buffer.concat([Buffer.from([0x81, payload.byteLength]), payload]));
      },
      close() {
        if (socket.destroyed) return;
        socket.write(Buffer.from([0x88, 0x00]));
        socket.destroy();
      }
    };
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        if (buffered.byteLength < 2) return;
        const opcode = buffered[0] & 0x0f;
        // Server-to-client frames are unmasked: read the length from the byte.
        const masked = (buffered[1] & 0x80) !== 0;
        let len = masked ? buffered[1] & 0x7f : buffered[1];
        let offset = 2;
        if (len === 126) {
          if (buffered.byteLength < 4) return;
          len = buffered.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buffered.byteLength < 10) return;
          len = Number(buffered.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buffered.byteLength < offset + maskLen + len) return;
        const maskKey = masked ? buffered.subarray(offset, offset + 4) : null;
        const start = offset + maskLen;
        const payload = Buffer.from(buffered.subarray(start, start + len));
        if (maskKey) {
          for (let i = 0; i < payload.byteLength; i++) payload[i] ^= maskKey[i % 4];
        }
        buffered = buffered.subarray(start + len);
        if (opcode === 0x2) {
          received.push(payload);
          onFrame?.(payload);
        } else if (opcode === 0x1) {
          onFrame?.(payload, "text");
        } else if (opcode === 0x9) {
          socket.write(Buffer.concat([Buffer.from([0x8a, payload.byteLength]), payload]));
        } else if (opcode === 0x8) {
          socket.destroy();
          sockets.delete(socket);
        }
      }
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
    peerList.push(peer);
    onSocket?.(peer, req);
  });
  return {
    server,
    received,
    sockets,
    listen() {
      return new Promise((done) => server.listen(0, "127.0.0.1", () => done(server.address().port)));
    },
    peers() {
      return [...peerList];
    },
    onSocket(handler) {
      onSocket = handler;
    },
    onFrame(handler) {
      onFrame = handler;
    },
    closeAll() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
    close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      return new Promise((done) => server.close(() => done()));
    }
  };
}

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "ra3a-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  const configDir = join(configHome, "sentropic", "h2a");
  for (const dir of [root, configHome, configDir, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home"),
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configHome,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_TEST_FAKES: "1",
    H2A_REMOTE_MESH_ID: MESH,
    H2A_REMOTE_TENANT_ID: TENANT,
    H2A_REMOTE_ENDPOINT: ENDPOINT,
    H2A_REMOTE_ENROLMENT_REF: "enr-ra3a"
  };
  const options = { root, configDir, env };
  return { base, root, configHome, configDir, env, options };
}

test("RA-3a WebSocket connector carries binary trunk frames and refuses text frames", { timeout: 30_000 }, async () => {
  const fx = makeFixture();
  const contract = createSimulatedTrunkContractProvider();
  const frames = createFrameServer();
  try {
    const port = await frames.listen();
    frames.onSocket((peer) =>
      peer.send(
        contract.encodeFrame({
          v: 1,
          t: "hello",
          ch: 0,
          s: 1,
          protocolVersions: [1],
          nonce: "ra3a-nonce-000000000000",
          meshId: MESH,
          endpoint: ENDPOINT,
          tenantId: TENANT,
          serverTime: 1_700_000_000_000
        })
      )
    );
    const seen = [];
    const closed = [];
    const errors = [];
    const endpoint = `ws://127.0.0.1:${port}/trunk/v1`;
    const conn = createWebSocketTrunkConnector().open(endpoint, {
      onMessage: (frame) => seen.push(Uint8Array.from(frame)),
      onClose: (reason) => closed.push(reason ?? "closed"),
      onError: (error) => errors.push(error)
    });
    await eventually(() => seen.length, (n) => n > 0, "server frame reaches the connector");
    const decoded = contract.decodeFrame(seen[0]);
    assert.equal(decoded.ok, true);
    assert.equal(decoded.record.t, "hello");

    conn.send(contract.encodeFrame({ v: 1, t: "watch.start", ch: 1, s: 1 }));
    await eventually(() => frames.received.length, (n) => n > 0, "client frame reaches the server");
    const echoed = contract.decodeFrame(frames.received[0]);
    assert.equal(echoed.ok, true);

    const peer = frames.peers()[0];
    peer.sendText(JSON.stringify({ t: "hello", ch: 0, s: 2 }));
    await eventually(
      () => errors.length + closed.length,
      (n) => n > 0,
      "a text frame is refused instead of being dispatched"
    );
    conn.close("done");
  } finally {
    await frames.close();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-3a up runner drives a real trunk handshake and down stops it", { timeout: 30_000 }, async () => {
  const fx = makeFixture();
  const contract = createSimulatedTrunkContractProvider();
  const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
  assert.equal(key.state, "present");
  const peer = new FakeBinaryTrunkPeer({
    meshId: MESH,
    tenantId: TENANT,
    endpoint: ENDPOINT,
    contract,
    env: fx.env
  });
  peer.registerEnrolment({
    nodeId: key.nodeId,
    enrolmentRef: "enr-ra3a",
    publicKeyPem: key.publicKeyPem,
    fingerprint: key.fingerprint
  });

  const paths = resolveRemoteUpPaths(fx.options);
  assert.equal(paths.ok, true, JSON.stringify(paths));
  assert.equal(paths.enrolment.meshId, MESH);
  assert.equal(paths.enrolment.tenantId, TENANT);
  assert.equal(paths.enrolment.endpoint, ENDPOINT);
  assert.equal(paths.enrolment.enrolmentRef, "enr-ra3a");
  assert.equal(paths.enrolment.nodeId, key.nodeId);

  const runner = createRemoteUpRunner({
    ...fx.options,
    connector: peer.createConnector("ra3a-runner"),
    contract,
    readNativeInventory: async () => ({ complete: true, sessions: [] })
  });
  const started = runner.start();
  assert.equal(started.ok, true, JSON.stringify(started));

  const conn = await eventually(() => peer.allConnections()[0], Boolean, "the runner opened one link");
  await eventually(() => conn.phase, (p) => p === "ready", "the runner reached ready");

  const status = runner.status();
  assert.equal(status.state, "ready");
  assert.equal(status.linkGeneration, conn.linkGeneration);

  runner.stop("requested-by-test");
  assert.equal(runner.status().state, "stopped");
  assert.equal(peer.liveLinkCount(), 0, "down closed the trunk link");
  rmSync(fx.base, { recursive: true, force: true });
});

test("RA-3a remote up runs the agent, down stops it, and neither is stubbed", { timeout: 30_000 }, async () => {
  const fx = makeFixture();
  const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
  assert.equal(key.state, "present");
  const sid = nativeCatalogueSid("ra3a-session");
  writeCatalogueIdsIndex([sid], fx.options);

  const up = await runRemoteControlVerb("up", {
    ...fx.options,
    isInteractive: true,
    confirm: "up",
    isAgentRunning: () => false,
    startAgent: () => ({ ok: true, pid: process.pid })
  });
  assert.notEqual(up.state, "stubbed", "up must not fall through to the stub");
  assert.equal(up.ok, true, JSON.stringify(up));
  assert.equal(up.verb, "up");
  assert.equal(up.agentRunning, true);

  // A second `up` while the agent runs is reported, not started twice.
  const again = await runRemoteControlVerb("up", {
    ...fx.options,
    isInteractive: true,
    confirm: "up",
    isAgentRunning: () => true,
    startAgent: () => assert.fail("must not start a second agent")
  });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.alreadyRunning, true);

  const linkStatus = join(fx.root, "remote-control", "link-status.json");
  const stopped = await runRemoteControlVerb("down", {
    ...fx.options,
    stopAgent: () => {
      mkdirSync(join(fx.root, "remote-control"), { recursive: true, mode: 0o700 });
      return true;
    }
  });
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.equal(stopped.verb, "down");
  assert.equal(stopped.agentRunning, false);
  const persisted = JSON.parse(readFileSync(linkStatus, "utf8"));
  assert.equal(persisted.state, "stopped");
  assert.equal(persisted.reason, "down");

  // `status` reads the persisted link state instead of reporting nothing.
  const status = await runRemoteControlVerb("status", fx.options);
  assert.equal(status.ok, true, JSON.stringify(status));
  assert.equal(status.link.state, "stopped");
  rmSync(fx.base, { recursive: true, force: true });
});
