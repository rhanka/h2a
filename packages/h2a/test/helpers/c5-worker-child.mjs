/**
 * C5-DRN: a REAL detached runner worker, serving a REAL lease, with only the
 * broker transport and the PTY host doubled.
 *
 * The parent test spawns this file through the CLI entry point the production
 * `h2a remote up` spawns (`runRemoteRunnerWorkerCli`, i.e. `h2a remote
 * __runner-worker`), hands it its verdict over the IPC pipe exactly as `up`
 * does, and then stops it through the control socket or with `SIGTERM`.
 *
 * The point of the fixture is what it CANNOT fake: the control socket, the
 * runner record, the serving latch, the durable authority, the terminal bridge,
 * the lease port the bridge talks to, and the `bye` the trunk client writes.
 * Everything the drain test asserts is read from those, not from the private
 * state of a module in the parent process.
 *
 * Evidence is written to `<root>/c5-drain-evidence.json` on exit, so the parent
 * reads what the worker actually did rather than what it reported.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  createEmptyCatalogueSource,
  generateNodeKey,
  nativeCatalogueSid,
  runRemoteRunnerWorkerCli,
  setShareOptIn,
  writeCatalogueIdsIndex
} from "../../dist/runtime/remote-agent/index.js";
import {
  FakeBinaryTrunkPeer,
  FakeClock,
  createSimulatedTrunkContractProvider
} from "./remote-trunk-peer.js";

const NATIVE_ID = "c5-worker-session";
const MESH = "c5w-mesh";
const TENANT = "c5w-tenant";
const ENDPOINT = "wss://c5w.example/trunk/v1";
const ENROLMENT_REF = "c5w-enrolment";

const root = process.env.C5_ROOT;
const configDir = process.env.C5_CONFIG_DIR;
const releaseMode = process.env.C5_RELEASE_MODE ?? "resolve";
if (typeof root !== "string" || typeof configDir !== "string") {
  throw new Error("C5_ROOT and C5_CONFIG_DIR are required");
}

const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: process.env.HOME ?? "/nonexistent",
  TMPDIR: process.env.TMPDIR,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  H2A_ROOT: root,
  H2A_REMOTE_CONTROL: "1",
  H2A_TEST_FAKES: "1",
  H2A_REMOTE_MESH_ID: MESH,
  H2A_REMOTE_TENANT_ID: TENANT,
  H2A_REMOTE_ENDPOINT: ENDPOINT,
  H2A_REMOTE_ENROLMENT_REF: ENROLMENT_REF
};

const order = [];
const evidence = { released: 0, bye: false, order, granted: false };

function writeEvidence() {
  try {
    writeFileSync(join(root, "c5-drain-evidence.json"), JSON.stringify(evidence), { mode: 0o600 });
  } catch {
    // the parent reports a missing evidence file as its own failure
  }
}
process.on("exit", writeEvidence);

const sid = nativeCatalogueSid(NATIVE_ID);
writeCatalogueIdsIndex([sid], { root, configDir, env });
mkdirSync(join(root, "remote-control"), { recursive: true, mode: 0o700 });
// The parent waits on this file, so its existence says "the worker is up" and
// its absence says "the worker never got that far". The `granted` flag says
// which of the two the test is looking at.
writeEvidence();

const contract = createSimulatedTrunkContractProvider();
// The peer stamps absolute UTC deadlines (`authorityExpiresAtMs`) and the
// workstation judges them against its own wall-clock sample, so the two must
// share one epoch: a peer left on the helper's default start would hand out a
// deadline that is already past next to `Date.now()`.
const clock = new FakeClock(Date.now());
const key = generateNodeKey({ configDir, env });
if (key.state !== "present") throw new Error(`no node key: ${JSON.stringify(key)}`);
// Mark the peer's synchronous close so the parent can detect evidence
// recorded too late, even if the worker gets another turn before exit.
class DrainPeer extends FakeBinaryTrunkPeer {
  dropConnection(conn, reason) {
    if (!conn.closed) order.push("close");
    super.dropConnection(conn, reason);
  }
}

const peer = new DrainPeer({
  meshId: MESH,
  tenantId: TENANT,
  endpoint: ENDPOINT,
  contract,
  clock,
  env
});
peer.registerEnrolment({
  nodeId: key.nodeId,
  enrolmentRef: ENROLMENT_REF,
  publicKeyPem: key.publicKeyPem,
  fingerprint: key.fingerprint
});

/**
 * The PTY host. `release()` resolves on the "resolve" mode and never settles on
 * the "hang" mode, which is how the parent proves the drain is BOUNDED rather
 * than merely awaited.
 */
function makeNativeHost() {
  const calls = { attach: [], acquires: [], write: [], release: 0 };
  const state = () => ({
    id: NATIVE_ID,
    generation: "gen-1",
    incarnation: "inc-1",
    status: "running",
    latestSeq: 0,
    exit: null,
    stopSignal: null,
    controlled: true,
    holderKind: "remote",
    controllerEpoch: 1,
    cols: 80,
    rows: 24
  });
  return {
    calls,
    observer: async () => ({
      async attachObserver(id) {
        calls.attach.push(id);
        return { role: "observer", id, generation: "gen-1", incarnation: "inc-1", controllerEpoch: 1 };
      },
      async state() {
        return state();
      },
      async readOutput(_id, afterSeq) {
        return { generation: "gen-1", incarnation: "inc-1", chunks: [], gap: null, latestSeq: afterSeq };
      },
      close() {}
    }),
    control: async () => ({
      async acquire(id, controllerId) {
        calls.acquires.push(id);
        return {
          granted: true,
          lease: { role: "controller", id, generation: "gen-1", incarnation: "inc-1", controllerId, epoch: 1 }
        };
      },
      async write(_lease, data) {
        calls.write.push(data);
      },
      async resize() {},
      async release() {
        calls.release += 1;
        evidence.released = calls.release;
        order.push("release");
        if (releaseMode === "hang") return new Promise(() => undefined);
        return undefined;
      },
      async state() {
        return state();
      },
      async stopIfIncarnation() {
        return { status: "exited" };
      },
      close() {}
    })
  };
}

const host = makeNativeHost();

// Both clock readings advance with the wall clock and keep their offset, so the
// continuity check sees a clock that is merely far from boot and not one that
// jumped: a fixture that stalled `CLOCK_BOOTTIME` would be indistinguishable
// from a suspend, and the H7 recovery would tear the link down mid-test.
const BOOT_EPOCH_OFFSET_MS = 86_400_000;
const readBootMs = () => Date.now() - BOOT_EPOCH_OFFSET_MS;

const wiring = {
  connector: peer.createConnector("c5-worker"),
  contract,
  catalogue: {
    resolveOpen: async () => ({
      ok: true,
      nativeId: NATIVE_ID,
      socketPath: "/sim/native.sock",
      generation: "gen-1",
      incarnation: "inc-1"
    }),
    withShareAllowed: (_sid, enqueue) => {
      enqueue();
      return { allowed: true };
    },
    onUnavailable: () => () => {}
  },
  catalogueSource: createEmptyCatalogueSource(),
  bridge: { connectNativeClient: host.observer, readTimeoutMs: 20, pollIntervalMs: 5 },
  input: { connectControlPort: host.control },
  // The acquire needs a lease clock to judge the deadline it carries, and a
  // lease clock exists only under a qualified anchor: without these the worker
  // is refused `clock-anchor-absent` and never serves anything to drain.
  readBootMs,
  qualifiedClockSources: {
    bootTimeMs: readBootMs,
    utcMs: () => Date.now(),
    utcErrorBoundMs: () => 5
  }
};

/**
 * Once the link is ready, take a lease the way the broker would: open a
 * controlling channel, then forward an acquire with a deadline far enough out
 * that it cannot expire before the stop the test asks for.
 */
async function serveOneLease() {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const conn = peer.allConnections().find((c) => c.phase === "ready");
    if (conn !== undefined) {
      peer.sendTermOpen(conn, { ch: 2, sid, mode: "control", cols: 80, rows: 24 });
      // `term.open` attaches the channel ASYNCHRONOUSLY: an acquire that arrives
      // before the attach completed is refused `channel-not-ready`, which is a
      // correctness answer, not the lease this fixture is here to hold.
      while (host.calls.attach.length === 0) {
        if (Date.now() > deadline) throw new Error("the channel never attached");
        await new Promise((r) => setTimeout(r, 5));
      }
      // The worker's own `start` revoked every opt-in with the runner lock claim,
      // so the share the broker is serving goes in AFTER that claim, exactly as
      // `on` would have written it. Written any earlier it is revoked, and the
      // effect gate then refuses the acquire as `stale-incarnation` -- leaving
      // no lease for the drain to release.
      const opted = setShareOptIn({ sid, hostGeneration: "gen-1", incarnation: "inc-1", configDir, env });
      if (opted.ok !== true) throw new Error(`share opt-in refused: ${JSON.stringify(opted)}`);
      peer.sendRecord(conn, {
        t: "term.ctl",
        ch: 2,
        sid,
        generation: "gen-1",
        incarnation: "inc-1",
        action: "acquire",
        // Judged against the qualified anchor above, which reads the wall clock:
        // a deadline minted from the peer's own fake epoch would already be past.
        leaseExpiresAtMs: Date.now() + 600_000
      });
      // The lease is granted when the boundary answers on this channel.
      while (Date.now() < deadline) {
        const answered = conn.decodedClientRecords.some(
          (r) => r.t === "term.ctl.state" && r.state === "granted"
        );
        if (answered && host.calls.acquires.length > 0) {
          evidence.granted = true;
          writeEvidence();
          return;
        }
        // A refusal is evidence too: the parent then reports the boundary's own
        // code instead of a bare timeout.
        const refused = conn.decodedClientRecords.find((r) => r.t === "err");
        if (refused !== undefined) {
          evidence.refusal = refused;
          writeEvidence();
          return;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error("the lease was never granted");
    }
    if (Date.now() > deadline) throw new Error("the link never reached ready");
    await new Promise((r) => setTimeout(r, 10));
  }
}

// The `bye` is written by the trunk client during the drain; recording it at the
// moment the peer decodes it is what lets the evidence state the ORDER.
const byeWatcher = setInterval(() => {
  for (const conn of peer.allConnections()) {
    if (conn.decodedClientRecords.some((r) => r.t === "bye") && !evidence.bye) {
      evidence.bye = true;
      order.push("bye");
      writeEvidence();
    }
  }
}, 5);
byeWatcher.unref();

void serveOneLease().catch((err) => {
  evidence.error = err instanceof Error ? err.message : String(err);
  writeEvidence();
  process.exit(1);
});

// The broker's `kill` on demand: the parent cannot reach this process's peer, so
// it signals, and the REAL record goes out on the live link exactly as
// `trunk-v1-static.ts:998-1145` emits it. What the worker does next is the thing
// under test -- the kill path is the one with a 1 000 ms budget.
process.on("SIGUSR2", () => {
  const conn = peer.allConnections().find((c) => c.phase === "ready");
  if (conn === undefined) return;
  peer.sendRecord(conn, { t: "kill", ch: 0, killId: "c5d-kill-1", reason: "owner-kill" });
});

// The REAL worker entry: IPC verdict, control socket, runner record, serving
// latch, drain on `down`/`SIGTERM`.
//
// NO `parentPid`: production workers outlive `up`, so the test-only
// parent-death guard must not arm here either. It would fire on the
// `process.disconnect()` that follows the startup verdict and kill the worker
// before it ever serves -- which is not the drain this test is about.
const code = await runRemoteRunnerWorkerCli({
  root,
  configDir,
  env,
  wiring
});
process.exit(code);
