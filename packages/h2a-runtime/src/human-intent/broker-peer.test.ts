import { describe, expect, it } from "vitest";
import {
  HUMAN_INTENT_DEFAULT_MAX_ANCESTRY_DEPTH,
  HUMAN_INTENT_DEFAULT_MAX_FRAME_BYTES,
  HUMAN_INTENT_SUPPORTED_PLATFORM,
  encodeBrokerFrame,
  handleBrokerPeerRequest,
  sendBrokerPeerRequest,
  verifyBrokerPeer,
  verifyBrokerServerPeer,
  type HumanIntentPeerCredentials,
  type HumanIntentPeerPolicy,
  type HumanIntentProcessInfo,
  type HumanIntentProcessReader,
  type HumanIntentServerPeerPolicy,
} from "./broker-peer.js";
import {
  createBrokerApprovedResponse,
  createBrokerRequest,
  serializeBrokerRequest,
} from "./broker-protocol.js";
import {
  HUMAN_INTENT_OPERATION_SCHEMA,
  digestEffectiveArgs,
  type HumanIntentOperationRecord,
} from "./operation.js";

const OWNER_UID = 1000;
const OWNER_GID = 1000;
const BROKER_UID = 998;
const BROKER_GID = 998;
const CLI_EXE = "/usr/bin/node";
const BROKER_EXE = "/usr/libexec/h2a-approval-broker";
const SAMPLE_NONCE = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function makeOperation(overrides: Partial<HumanIntentOperationRecord> = {}): HumanIntentOperationRecord {
  return {
    schema: HUMAN_INTENT_OPERATION_SCHEMA,
    operation: "run",
    machineId: "0123456789abcdef0123456789abcdef",
    repositoryBinding: "clone:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    workspaceId: "ws:11111111-2222-4333-8444-555555555555",
    canonicalInstance: "claude:h2a:abcdef012345",
    conversationId: null,
    launchId: "launch-0001",
    runtimeProfile: "claude",
    resolvedHost: "local-native",
    effectiveCwd: "/srv/work/h2a",
    effectiveArgsDigest: digestEffectiveArgs(["--model", "claude"]),
    attachmentMode: "attach",
    replacementIntent: "none",
    ...overrides,
  };
}

function makePeerPolicy(overrides: Partial<HumanIntentPeerPolicy> = {}): HumanIntentPeerPolicy {
  return {
    platform: HUMAN_INTENT_SUPPORTED_PLATFORM,
    brokerIsolated: true,
    brokerUid: BROKER_UID,
    allowedOwnerUid: OWNER_UID,
    allowedOwnerGid: OWNER_GID,
    allowedExecutables: [CLI_EXE],
    childCgroupPrefixes: ["/h2a.slice/agents", "/user.slice/h2a-agent.scope"],
    backgroundCgroupPrefixes: ["/h2a.slice/background", "/user.slice/h2a-bg.scope"],
    maxAncestryDepth: HUMAN_INTENT_DEFAULT_MAX_ANCESTRY_DEPTH,
    maxFrameBytes: HUMAN_INTENT_DEFAULT_MAX_FRAME_BYTES,
    ...overrides,
  };
}

function makeServerPolicy(overrides: Partial<HumanIntentServerPeerPolicy> = {}): HumanIntentServerPeerPolicy {
  return {
    platform: HUMAN_INTENT_SUPPORTED_PLATFORM,
    brokerIsolated: true,
    clientUid: OWNER_UID,
    expectedBrokerUid: BROKER_UID,
    expectedBrokerGid: BROKER_GID,
    allowedBrokerExecutables: [BROKER_EXE],
    maxFrameBytes: HUMAN_INTENT_DEFAULT_MAX_FRAME_BYTES,
    ...overrides,
  };
}

function makeProcTable(entries: readonly HumanIntentProcessInfo[]): HumanIntentProcessReader {
  const byPid = new Map<number, HumanIntentProcessInfo>();
  for (const entry of entries) {
    byPid.set(entry.pid, entry);
  }
  return (pid: number) => byPid.get(pid);
}

function makeCleanLineage(): readonly HumanIntentProcessInfo[] {
  return [
    {
      pid: 1,
      ppid: 0,
      uid: 0,
      gid: 0,
      startTimeTicks: 1,
      executablePath: "/usr/lib/systemd/systemd",
      cgroupPath: "/init.scope",
      hasControllingTty: false,
      managedRole: "none",
    },
    {
      pid: 200,
      ppid: 1,
      uid: OWNER_UID,
      gid: OWNER_GID,
      startTimeTicks: 100,
      executablePath: "/usr/bin/gnome-terminal-server",
      cgroupPath: "/user.slice/user-1000.slice/session-2.scope",
      hasControllingTty: false,
      managedRole: "none",
    },
    {
      pid: 300,
      ppid: 200,
      uid: OWNER_UID,
      gid: OWNER_GID,
      startTimeTicks: 200,
      executablePath: "/usr/bin/bash",
      cgroupPath: "/user.slice/user-1000.slice/session-2.scope",
      hasControllingTty: true,
      managedRole: "none",
    },
    {
      pid: 400,
      ppid: 300,
      uid: OWNER_UID,
      gid: OWNER_GID,
      startTimeTicks: 300,
      executablePath: CLI_EXE,
      cgroupPath: "/user.slice/user-1000.slice/session-2.scope",
      hasControllingTty: true,
      managedRole: "none",
    },
  ];
}

function makeCleanCreds(overrides: Partial<HumanIntentPeerCredentials> = {}): HumanIntentPeerCredentials {
  return {
    pid: 400,
    uid: OWNER_UID,
    gid: OWNER_GID,
    ...overrides,
  };
}

describe("UNTRUSTED_PEER_REFUSED", () => {
  it("UNTRUSTED_PEER_REFUSED: refuses wrong UID/GID, same-user helper, unisolated broker, and bad platform", () => {
    const reader = makeProcTable(makeCleanLineage());
    const policy = makePeerPolicy();

    const wrongUid = verifyBrokerPeer(makeCleanCreds({ uid: 2000 }), reader, policy);
    expect(wrongUid).toEqual({
      ok: false,
      reason: "untrusted_peer",
      provenanceChild: false,
      provenanceBackground: false,
    });
    expect(Object.isFrozen(wrongUid)).toBe(true);

    const wrongGid = verifyBrokerPeer(makeCleanCreds({ gid: 2000 }), reader, policy);
    expect(wrongGid).toEqual({
      ok: false,
      reason: "untrusted_peer",
      provenanceChild: false,
      provenanceBackground: false,
    });

    const sameUserBroker = verifyBrokerPeer(
      makeCleanCreds(),
      reader,
      makePeerPolicy({ brokerUid: OWNER_UID }),
    );
    expect(sameUserBroker).toEqual({
      ok: false,
      reason: "untrusted_peer",
      provenanceChild: false,
      provenanceBackground: false,
    });

    const unisolatedBroker = verifyBrokerPeer(
      makeCleanCreds(),
      reader,
      makePeerPolicy({ brokerIsolated: false }),
    );
    expect(unisolatedBroker).toEqual({
      ok: false,
      reason: "untrusted_peer",
      provenanceChild: false,
      provenanceBackground: false,
    });

    for (const platform of ["darwin", "win32", "freebsd", ""]) {
      const unsupported = verifyBrokerPeer(makeCleanCreds(), reader, makePeerPolicy({ platform }));
      expect(unsupported).toEqual({
        ok: false,
        reason: "unsupported_platform",
        provenanceChild: false,
        provenanceBackground: false,
      });
    }
  });

  it("UNTRUSTED_PEER_REFUSED: refuses disallowed/deleted executables, UID/PID mismatch, and broken ancestry", () => {
    const policy = makePeerPolicy();
    const base = makeCleanLineage();

    const untrusted = {
      ok: false,
      reason: "untrusted_peer",
      provenanceChild: false,
      provenanceBackground: false,
    };

    const badExe = makeProcTable([
      ...base.slice(0, 3),
      { ...base[3]!, executablePath: "/opt/rogue/binary" },
    ]);
    expect(verifyBrokerPeer(makeCleanCreds(), badExe, policy)).toEqual(untrusted);

    const deletedExe = makeProcTable([
      ...base.slice(0, 3),
      { ...base[3]!, executablePath: `${CLI_EXE} (deleted)` },
    ]);
    expect(verifyBrokerPeer(makeCleanCreds(), deletedExe, policy)).toEqual(untrusted);

    const uidDrift = makeProcTable([
      ...base.slice(0, 3),
      { ...base[3]!, uid: 2000 },
    ]);
    expect(verifyBrokerPeer(makeCleanCreds(), uidDrift, policy)).toEqual(untrusted);

    const missingPeer = makeProcTable(base.slice(0, 3));
    expect(verifyBrokerPeer(makeCleanCreds(), missingPeer, policy)).toEqual(untrusted);

    const brokenChain = makeProcTable([base[0]!, base[2]!, base[3]!]);
    expect(verifyBrokerPeer(makeCleanCreds(), brokenChain, policy)).toEqual(untrusted);

    const cyclicChain = makeProcTable([
      base[0]!,
      { ...base[1]!, ppid: 300 },
      { ...base[2]!, ppid: 200 },
      base[3]!,
    ]);
    expect(verifyBrokerPeer(makeCleanCreds(), cyclicChain, policy)).toEqual(untrusted);

    const pidReuse = makeProcTable([
      base[0]!,
      base[1]!,
      { ...base[2]!, startTimeTicks: 999 },
      base[3]!,
    ]);
    expect(verifyBrokerPeer(makeCleanCreds(), pidReuse, policy)).toEqual(untrusted);

    const shallowPolicy = makePeerPolicy({ maxAncestryDepth: 2 });
    expect(verifyBrokerPeer(makeCleanCreds(), makeProcTable(base), shallowPolicy)).toEqual(untrusted);
  });

  it("UNTRUSTED_PEER_REFUSED: never parses untrusted frames or calls handler, and rejects rogue broker peers", async () => {
    let handlerCalled = false;
    const req = createBrokerRequest(makeOperation());
    const reader = makeProcTable(makeCleanLineage());

    const result = await handleBrokerPeerRequest(
      "{not-even-valid-json",
      { peerCredentials: makeCleanCreds({ uid: 2000 }), readProcess: reader },
      makePeerPolicy(),
      () => {
        handlerCalled = true;
        return createBrokerApprovedResponse(req.operationDigest, SAMPLE_NONCE, 1000, 61_000);
      },
    );
    expect(handlerCalled).toBe(false);
    expect(result.peer).toBeNull();
    expect(result.response).toEqual({
      schema: "h2a.human-intent.broker-response.v1",
      version: 1,
      status: "refused",
      operationDigest: null,
      reason: "untrusted_peer",
    });

    const rogueBrokerProc: HumanIntentProcessInfo = {
      pid: 700,
      ppid: 1,
      uid: OWNER_UID,
      gid: OWNER_GID,
      startTimeTicks: 50,
      executablePath: BROKER_EXE,
      cgroupPath: "/user.slice/user-1000.slice/session-2.scope",
      hasControllingTty: false,
      managedRole: "none",
    };
    const sameUserServer = verifyBrokerServerPeer(
      { pid: 700, uid: OWNER_UID, gid: OWNER_GID },
      makeProcTable([rogueBrokerProc]),
      makeServerPolicy({ expectedBrokerUid: OWNER_UID }),
    );
    expect(sameUserServer).toEqual({ ok: false, reason: "untrusted_peer" });

    let exchanged = false;
    const clientResp = await sendBrokerPeerRequest(
      req,
      {
        peerCredentials: { pid: 700, uid: OWNER_UID, gid: OWNER_GID },
        readProcess: makeProcTable([rogueBrokerProc]),
        exchange: () => {
          exchanged = true;
          return encodeBrokerFrame(serializeBrokerRequest(req));
        },
      },
      makeServerPolicy(),
    );
    expect(exchanged).toBe(false);
    expect(clientResp).toEqual({
      schema: "h2a.human-intent.broker-response.v1",
      version: 1,
      status: "refused",
      operationDigest: req.operationDigest,
      reason: "untrusted_peer",
    });
  });
});
