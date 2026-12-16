import { describe, expect, it } from "vitest";
import {
  HUMAN_INTENT_DEFAULT_MAX_ANCESTRY_DEPTH,
  HUMAN_INTENT_DEFAULT_MAX_FRAME_BYTES,
  HUMAN_INTENT_MANAGED_ROLES,
  HUMAN_INTENT_SUPPORTED_PLATFORM,
  decodeBrokerFrame,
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
  type HumanIntentVerifiedPeer,
} from "./broker-peer.js";
import {
  HUMAN_INTENT_BROKER_REQUEST_SCHEMA,
  HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
  createBrokerApprovedResponse,
  createBrokerExpiredResponse,
  createBrokerRefusedResponse,
  createBrokerRequest,
  parseBrokerResponse,
  serializeBrokerRequest,
  serializeBrokerResponse,
  type HumanIntentBrokerRequest,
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

  it("UNTRUSTED_PEER_REFUSED: never parses untrusted frames or calls handler, and rejects rogue broker", async () => {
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

function makeValidBrokerProc(overrides: Partial<HumanIntentProcessInfo> = {}): HumanIntentProcessInfo {
  return {
    pid: 700,
    ppid: 1,
    uid: BROKER_UID,
    gid: BROKER_GID,
    startTimeTicks: 50,
    executablePath: BROKER_EXE,
    cgroupPath: "/system.slice/h2a-approval-broker.service",
    hasControllingTty: false,
    managedRole: "none",
    ...overrides,
  };
}

describe("STRIPPED_CHILD_ENV_STILL_REFUSED", () => {
  it("STRIPPED_CHILD_ENV_STILL_REFUSED: refuses managed child ancestor when H2A env vars are stripped", async () => {
    // Simulated child environment has zero H2A_* markers (or even a spoofed H2A_SESSION_CLASS=human).
    const strippedEnv: Readonly<Record<string, string>> = {};
    const spoofedEnv: Readonly<Record<string, string>> = { H2A_SESSION_CLASS: "human" };
    expect(strippedEnv["H2A_SESSION_CLASS"]).toBeUndefined();
    expect(spoofedEnv["H2A_SESSION_CLASS"]).toBe("human");

    const base = makeCleanLineage();
    const childAncestorTable = makeProcTable([
      base[0]!,
      base[1]!,
      { ...base[2]!, managedRole: "child" },
      base[3]!,
    ]);

    const verified = verifyBrokerPeer(makeCleanCreds(), childAncestorTable, makePeerPolicy());
    expect(verified).toEqual({
      ok: false,
      reason: "child_veto",
      provenanceChild: true,
      provenanceBackground: false,
    });
    expect(Object.isFrozen(verified)).toBe(true);

    const req = createBrokerRequest(makeOperation());
    const frame = encodeBrokerFrame(serializeBrokerRequest(req));
    let handlerCalled = false;
    const handled = await handleBrokerPeerRequest(
      frame,
      { peerCredentials: makeCleanCreds(), readProcess: childAncestorTable },
      makePeerPolicy(),
      () => {
        handlerCalled = true;
        return createBrokerApprovedResponse(req.operationDigest, SAMPLE_NONCE, 1000, 61_000);
      },
    );
    expect(handlerCalled).toBe(false);
    expect(handled.peer).toBeNull();
    expect(handled.response).toEqual({
      schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
      version: 1,
      status: "refused",
      operationDigest: req.operationDigest,
      reason: "child_veto",
    });

    // Even if a vetoed authenticated peer sends malformed/forged payload, child_veto still wins.
    const forged = await handleBrokerPeerRequest(
      encodeBrokerFrame(JSON.stringify({ ...req, approved: true })),
      { peerCredentials: makeCleanCreds(), readProcess: childAncestorTable },
      makePeerPolicy(),
      () => {
        handlerCalled = true;
        return createBrokerApprovedResponse(req.operationDigest, SAMPLE_NONCE, 1000, 61_000);
      },
    );
    expect(handlerCalled).toBe(false);
    expect(forged.response).toEqual({
      schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
      version: 1,
      status: "refused",
      operationDigest: null,
      reason: "child_veto",
    });
  });

  it("STRIPPED_CHILD_ENV_STILL_REFUSED: refuses double-forked child via cgroup and avoids prefix collisions", () => {
    const base = makeCleanLineage();
    // Double-forked child reparented directly to PID 1, stripped env, still inside managed child cgroup.
    const reparentedChild = makeProcTable([
      base[0]!,
      {
        ...base[3]!,
        ppid: 1,
        cgroupPath: "/h2a.slice/agents/sess-42.scope",
        managedRole: "none",
      },
    ]);
    expect(verifyBrokerPeer(makeCleanCreds(), reparentedChild, makePeerPolicy())).toEqual({
      ok: false,
      reason: "child_veto",
      provenanceChild: true,
      provenanceBackground: false,
    });

    // Exact cgroup prefix match also triggers child_veto.
    const exactChildCgroup = makeProcTable([
      ...base.slice(0, 3),
      { ...base[3]!, cgroupPath: "/user.slice/h2a-agent.scope" },
    ]);
    expect(verifyBrokerPeer(makeCleanCreds(), exactChildCgroup, makePeerPolicy())).toEqual({
      ok: false,
      reason: "child_veto",
      provenanceChild: true,
      provenanceBackground: false,
    });

    // Sibling path with shared string prefix must NOT falsely match /h2a.slice/agents.
    const siblingCgroup = makeProcTable([
      ...base.slice(0, 3),
      { ...base[3]!, cgroupPath: "/h2a.slice/agents-unrelated" },
    ]);
    const okResult = verifyBrokerPeer(makeCleanCreds(), siblingCgroup, makePeerPolicy());
    expect(okResult.ok).toBe(true);
  });

  it("STRIPPED_CHILD_ENV_STILL_REFUSED: enforces background_veto via role, cgroup, or missing TTY", async () => {
    const base = makeCleanLineage();

    const bgAncestor = makeProcTable([
      base[0]!,
      { ...base[1]!, managedRole: "background" },
      base[2]!,
      base[3]!,
    ]);
    expect(verifyBrokerPeer(makeCleanCreds(), bgAncestor, makePeerPolicy())).toEqual({
      ok: false,
      reason: "background_veto",
      provenanceChild: false,
      provenanceBackground: true,
    });

    const bgCgroup = makeProcTable([
      ...base.slice(0, 3),
      { ...base[3]!, cgroupPath: "/h2a.slice/background/worker-1.scope" },
    ]);
    expect(verifyBrokerPeer(makeCleanCreds(), bgCgroup, makePeerPolicy())).toEqual({
      ok: false,
      reason: "background_veto",
      provenanceChild: false,
      provenanceBackground: true,
    });

    const noTtyPeer = makeProcTable([
      ...base.slice(0, 3),
      { ...base[3]!, hasControllingTty: false },
    ]);
    expect(verifyBrokerPeer(makeCleanCreds(), noTtyPeer, makePeerPolicy())).toEqual({
      ok: false,
      reason: "background_veto",
      provenanceChild: false,
      provenanceBackground: true,
    });

    // Combined child + background provenance records both flags and refuses with child_veto precedence.
    const bothVetoes = makeProcTable([
      base[0]!,
      { ...base[1]!, managedRole: "background" },
      { ...base[2]!, managedRole: "child" },
      { ...base[3]!, hasControllingTty: false },
    ]);
    expect(verifyBrokerPeer(makeCleanCreds(), bothVetoes, makePeerPolicy())).toEqual({
      ok: false,
      reason: "child_veto",
      provenanceChild: true,
      provenanceBackground: true,
    });

    const req = createBrokerRequest(makeOperation());
    const handled = await handleBrokerPeerRequest(
      encodeBrokerFrame(serializeBrokerRequest(req)),
      { peerCredentials: makeCleanCreds(), readProcess: bgCgroup },
      makePeerPolicy(),
      () => createBrokerApprovedResponse(req.operationDigest, SAMPLE_NONCE, 1000, 61_000),
    );
    expect(handled.response).toEqual({
      schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
      version: 1,
      status: "refused",
      operationDigest: req.operationDigest,
      reason: "background_veto",
    });
  });
});

describe("AUTHENTICATED_IPC_AND_H3_CONTRACT", () => {
  it("authenticates clean peer and round-trips H3 requests and responses over injected fake IPC", async () => {
    expect(HUMAN_INTENT_MANAGED_ROLES).toEqual(["none", "child", "background"]);
    const reader = makeProcTable(makeCleanLineage());
    const peerRes = verifyBrokerPeer(makeCleanCreds(), reader, makePeerPolicy());
    expect(peerRes).toEqual({
      ok: true,
      peer: {
        pid: 400,
        uid: OWNER_UID,
        gid: OWNER_GID,
        startTimeTicks: 300,
        executablePath: CLI_EXE,
        cgroupPath: "/user.slice/user-1000.slice/session-2.scope",
        ancestryPids: [400, 300, 200, 1],
      },
      provenanceChild: false,
      provenanceBackground: false,
    });
    expect(Object.isFrozen(peerRes)).toBe(true);
    if (peerRes.ok) {
      expect(Object.isFrozen(peerRes.peer)).toBe(true);
      expect(Object.isFrozen(peerRes.peer.ancestryPids)).toBe(true);
    }

    const brokerProc = makeValidBrokerProc();
    const srvRes = verifyBrokerServerPeer(
      { pid: 700, uid: BROKER_UID, gid: BROKER_GID },
      makeProcTable([brokerProc]),
      makeServerPolicy(),
    );
    expect(srvRes).toEqual({
      ok: true,
      peer: {
        pid: 700,
        uid: BROKER_UID,
        gid: BROKER_GID,
        startTimeTicks: 50,
        executablePath: BROKER_EXE,
      },
    });
    expect(Object.isFrozen(srvRes)).toBe(true);

    const req = createBrokerRequest(makeOperation());
    const approved = createBrokerApprovedResponse(req.operationDigest, SAMPLE_NONCE, 1000, 61_000);
    const clientResp = await sendBrokerPeerRequest(
      req,
      {
        peerCredentials: { pid: 700, uid: BROKER_UID, gid: BROKER_GID },
        readProcess: makeProcTable([brokerProc]),
        exchange: async (wireFrame: string) => {
          const handled = await handleBrokerPeerRequest(
            wireFrame,
            { peerCredentials: makeCleanCreds(), readProcess: reader },
            makePeerPolicy(),
            (parsedReq: HumanIntentBrokerRequest, peer: HumanIntentVerifiedPeer) => {
              expect(parsedReq).toEqual(req);
              expect(peer.pid).toBe(400);
              return approved;
            },
          );
          expect(handled.peer?.pid).toBe(400);
          return handled.frame;
        },
      },
      makeServerPolicy(),
    );
    expect(clientResp).toEqual(approved);

    const expired = createBrokerExpiredResponse(req.operationDigest, 61_000);
    const expiredHandled = await handleBrokerPeerRequest(
      encodeBrokerFrame(serializeBrokerRequest(req)),
      { peerCredentials: makeCleanCreds(), readProcess: reader },
      makePeerPolicy(),
      () => expired,
    );
    expect(expiredHandled.response).toEqual(expired);
    expect(parseBrokerResponse(JSON.parse(expiredHandled.frame.trim()), req.operationDigest)).toEqual({
      ok: true,
      value: expired,
    });
  });

  it("maps H3 protocol refusals, validates framing bounds, and guards against faulty handlers or brokers", async () => {
    const reader = makeProcTable(makeCleanLineage());
    const req = createBrokerRequest(makeOperation());
    const otherReq = createBrokerRequest(makeOperation({ operation: "resume", conversationId: "conv-1" }));
    let handlerCalls = 0;

    const badFrames: ReadonlyArray<readonly [unknown, string]> = [
      [encodeBrokerFrame(JSON.stringify({ ...req, version: 2 })), "unknown_version"],
      [encodeBrokerFrame(JSON.stringify({ ...req, approved: true })), "caller_supplied_approval"],
      [encodeBrokerFrame(JSON.stringify({ ...req, operationDigest: otherReq.operationDigest })), "digest_mismatch"],
      [encodeBrokerFrame(JSON.stringify({ ...req, extra: 1 })), "malformed_request"],
      ["not-newline-terminated", "malformed_request"],
      [`${serializeBrokerRequest(req)}\n${serializeBrokerRequest(req)}\n`, "malformed_request"],
      [`${serializeBrokerRequest(req)}\0\n`, "malformed_request"],
      [new Uint8Array([0xff, 0xfe, 0x0a]), "malformed_request"],
      [`${"a".repeat(HUMAN_INTENT_DEFAULT_MAX_FRAME_BYTES + 10)}\n`, "malformed_request"],
    ];

    for (const [wire, expectedReason] of badFrames) {
      const res = await handleBrokerPeerRequest(
        wire,
        { peerCredentials: makeCleanCreds(), readProcess: reader },
        makePeerPolicy(),
        () => {
          handlerCalls += 1;
          return createBrokerApprovedResponse(req.operationDigest, SAMPLE_NONCE, 1000, 61_000);
        },
      );
      expect(res.response).toEqual({
        schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
        version: 1,
        status: "refused",
        operationDigest: null,
        reason: expectedReason,
      });
    }
    expect(handlerCalls).toBe(0);

    // Handler throwing or returning a mismatched-digest response fails closed to broker_failure.
    const validFrame = encodeBrokerFrame(serializeBrokerRequest(req));
    const threw = await handleBrokerPeerRequest(
      validFrame,
      { peerCredentials: makeCleanCreds(), readProcess: reader },
      makePeerPolicy(),
      () => {
        throw new Error("downstream boom");
      },
    );
    expect(threw.response).toEqual(createBrokerRefusedResponse("broker_failure", req.operationDigest));

    const wrongDigestResp = await handleBrokerPeerRequest(
      validFrame,
      { peerCredentials: makeCleanCreds(), readProcess: reader },
      makePeerPolicy(),
      () => createBrokerApprovedResponse(otherReq.operationDigest, SAMPLE_NONCE, 1000, 61_000),
    );
    expect(wrongDigestResp.response).toEqual(createBrokerRefusedResponse("broker_failure", req.operationDigest));

    // Client-side guards against malformed/mismatched/throwing broker responses.
    const brokerProc = makeValidBrokerProc();
    const serverChan = (exchange: (f: string) => string | Promise<string>) => ({
      peerCredentials: { pid: 700, uid: BROKER_UID, gid: BROKER_GID },
      readProcess: makeProcTable([brokerProc]),
      exchange,
    });
    const wrongBrokerResp = await sendBrokerPeerRequest(
      req,
      serverChan(() =>
        encodeBrokerFrame(
          serializeBrokerResponse(createBrokerApprovedResponse(otherReq.operationDigest, SAMPLE_NONCE, 1000, 61_000)),
        ),
      ),
      makeServerPolicy(),
    );
    expect(wrongBrokerResp).toEqual(createBrokerRefusedResponse("digest_mismatch", req.operationDigest));

    const badVerBrokerResp = await sendBrokerPeerRequest(
      req,
      serverChan(() =>
        encodeBrokerFrame(
          JSON.stringify({
            schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
            version: 99,
            status: "refused",
            operationDigest: null,
            reason: "broker_failure",
          }),
        ),
      ),
      makeServerPolicy(),
    );
    expect(badVerBrokerResp).toEqual(createBrokerRefusedResponse("unknown_version", req.operationDigest));

    const throwingExchange = await sendBrokerPeerRequest(
      req,
      serverChan(() => {
        throw new Error("ECONNRESET");
      }),
      makeServerPolicy(),
    );
    expect(throwingExchange).toEqual(createBrokerRefusedResponse("broker_failure", req.operationDigest));

    expect(() => encodeBrokerFrame("")).toThrow(RangeError);
    expect(() => encodeBrokerFrame("a\nb")).toThrow(RangeError);
    expect(() => encodeBrokerFrame("a\0b")).toThrow(RangeError);
    expect(() => encodeBrokerFrame("x".repeat(300), 256)).toThrow(RangeError);
    expect(decodeBrokerFrame(`${JSON.stringify({ a: 1 })}\n`)).toEqual({ ok: true, value: { a: 1 } });
    expect(decodeBrokerFrame(new TextEncoder().encode(`${JSON.stringify({ a: 1 })}\n`))).toEqual({
      ok: true,
      value: { a: 1 },
    });
  });

  it("refuses hostile inputs, getters, empty allowlists, throwing probes, and revoked proxies safely", async () => {
    const reader = makeProcTable(makeCleanLineage());
    const policy = makePeerPolicy();
    const creds = makeCleanCreds();

    const revCreds = Proxy.revocable(creds, {});
    revCreds.revoke();
    const revPolicy = Proxy.revocable(policy, {});
    revPolicy.revoke();
    const revArr = Proxy.revocable<string[]>([], {});
    revArr.revoke();
    const revProc = Proxy.revocable(makeCleanLineage()[3]!, {});
    revProc.revoke();

    const credsGetter = { ...creds };
    Object.defineProperty(credsGetter, "uid", {
      enumerable: true,
      configurable: true,
      get: () => {
        throw new Error("getter must not run");
      },
    });
    const credsWithProto = Object.assign(Object.create(null) as Record<string, unknown>, creds);
    Object.defineProperty(credsWithProto, "__proto__", { enumerable: true, value: { polluted: true } });

    for (const badCreds of [
      null,
      undefined,
      42,
      [],
      revCreds.proxy,
      revArr.proxy,
      credsGetter,
      credsWithProto,
      { ...creds, extra: 1 },
      { ...creds, pid: 0 },
      { ...creds, pid: -1 },
      { ...creds, uid: -1 },
      { ...creds, [Symbol("k")]: 1 },
    ]) {
      expect(() => verifyBrokerPeer(badCreds, reader, policy)).not.toThrow();
      expect(verifyBrokerPeer(badCreds, reader, policy)).toEqual({
        ok: false,
        reason: "untrusted_peer",
        provenanceChild: false,
        provenanceBackground: false,
      });
    }

    for (const badPolicy of [
      null,
      revPolicy.proxy,
      makePeerPolicy({ allowedExecutables: [] }),
      makePeerPolicy({ allowedExecutables: revArr.proxy }),
      makePeerPolicy({ maxAncestryDepth: 0 }),
      makePeerPolicy({ maxFrameBytes: 10 }),
      { ...policy, extra: true },
    ]) {
      expect(() => verifyBrokerPeer(creds, reader, badPolicy)).not.toThrow();
      expect(verifyBrokerPeer(creds, reader, badPolicy)).toEqual({
        ok: false,
        reason: "broker_failure",
        provenanceChild: false,
        provenanceBackground: false,
      });
    }

    expect(() => verifyBrokerPeer(creds, () => revProc.proxy as unknown as HumanIntentProcessInfo, policy))
      .not.toThrow();
    expect(verifyBrokerPeer(creds, () => revProc.proxy as unknown as HumanIntentProcessInfo, policy)).toEqual({
      ok: false,
      reason: "untrusted_peer",
      provenanceChild: false,
      provenanceBackground: false,
    });

    const throwingReader: HumanIntentProcessReader = () => {
      throw new Error("EACCES");
    };
    expect(verifyBrokerPeer(creds, throwingReader, policy)).toEqual({
      ok: false,
      reason: "broker_failure",
      provenanceChild: false,
      provenanceBackground: false,
    });

    const revChan = Proxy.revocable({}, {});
    revChan.revoke();
    const badReq = { schema: HUMAN_INTENT_BROKER_REQUEST_SCHEMA, version: 1, approved: true };
    const hostileServer = await handleBrokerPeerRequest(
      encodeBrokerFrame(JSON.stringify(badReq)),
      revChan.proxy,
      policy,
      () => createBrokerRefusedResponse("broker_failure", null),
    );
    expect(hostileServer.response).toEqual(createBrokerRefusedResponse("broker_failure", null));

    const hostileClient = await sendBrokerPeerRequest(badReq, revChan.proxy, makeServerPolicy());
    expect(hostileClient).toEqual(createBrokerRefusedResponse("caller_supplied_approval", null));
  });
});
