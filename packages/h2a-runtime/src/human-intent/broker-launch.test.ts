import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  HUMAN_INTENT_LAUNCH_AUTH_SCHEMA,
  authorizeBrokerLaunch,
  verifyFinalOperationBinding,
  type HumanIntentBrokerLaunchDeps,
  type HumanIntentBrokerLaunchPolicy,
  type HumanIntentBrokerLaunchRequest,
  type HumanIntentLaunchExecutionRequest,
} from "./broker-launch.js";
import { HUMAN_INTENT_SUPPORTED_PLATFORM } from "./broker-peer.js";
import {
  HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
  HUMAN_INTENT_MAX_AUTH_TTL_MS,
  parseBrokerResponse,
} from "./broker-protocol.js";
import { openBrokerStateStore, type HumanIntentBrokerStateStore } from "./broker-state.js";
import type { HumanIntentEligibilityInput } from "./eligibility.js";
import {
  HUMAN_INTENT_OPERATION_SCHEMA,
  computeHumanIntentOperationDigest,
  digestEffectiveArgs,
  type HumanIntentOperationField,
  type HumanIntentOperationRecord,
} from "./operation.js";

const WORKTREE_TMP_BASE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../tmp/.h2a-tmp/human-intent-h7",
);
const BROKER_UID = typeof process.getuid === "function" ? process.getuid() : 1000;
const OWNER_UID = BROKER_UID + 1;
const BASE_TIME_MS = 1_750_000_000_000;
const NONCE_1 = "1111111111111111111111111111111111111111111111111111111111111111";
const NONCE_2 = "2222222222222222222222222222222222222222222222222222222222222222";
const BOOT_1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFictitiousStateRoot(prefix = "launch-"): string {
  mkdirSync(WORKTREE_TMP_BASE, { recursive: true, mode: 0o700 });
  const parent = mkdtempSync(join(WORKTREE_TMP_BASE, prefix));
  chmodSync(parent, 0o700);
  createdDirs.push(parent);
  const root = join(realpathSync(parent), "broker-state");
  mkdirSync(root, { mode: 0o700 });
  chmodSync(root, 0o700);
  return root;
}

function makeOperation(overrides: Partial<HumanIntentOperationRecord> = {}): HumanIntentOperationRecord {
  return {
    schema: HUMAN_INTENT_OPERATION_SCHEMA,
    operation: "resume",
    machineId: "0123456789abcdef0123456789abcdef",
    repositoryBinding: "clone:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    workspaceId: "ws:11111111-2222-4333-8444-555555555555",
    canonicalInstance: "claude:h2a:abcdef012345",
    sessionSlug: "h2a-main",
    conversationId: "conv-001",
    launchId: "launch-0001",
    runtimeProfile: "claude",
    resolvedHost: "local-native",
    effectiveCwd: "/srv/work/h2a",
    effectiveArgsDigest: digestEffectiveArgs(["--resume", "conv-001"]),
    attachmentMode: "attach",
    replacementIntent: "none",
    ...overrides,
  };
}

function makeEligibility(
  op: HumanIntentOperationRecord,
  overrides: Partial<HumanIntentEligibilityInput> = {},
): HumanIntentEligibilityInput {
  return {
    operation: op.operation,
    attachmentMode: op.attachmentMode,
    interactive: true,
    stdinIsTty: true,
    stdoutIsTty: true,
    background: false,
    headless: false,
    inheritedClass: null,
    envChild: false,
    provenanceChild: false,
    provenanceBackground: false,
    ...overrides,
  };
}

function makePolicy(
  overrides: Partial<HumanIntentBrokerLaunchPolicy> = {},
): HumanIntentBrokerLaunchPolicy {
  return {
    platform: HUMAN_INTENT_SUPPORTED_PLATFORM,
    brokerIsolated: true,
    brokerUid: BROKER_UID,
    ownerUid: OWNER_UID,
    ...overrides,
  };
}

function openStore(
  nowRef: { value: number },
  nonces: string[] = [NONCE_1, NONCE_2],
  bootId = BOOT_1,
): HumanIntentBrokerStateStore {
  let nonceIdx = 0;
  const opened = openBrokerStateStore(
    {
      platform: HUMAN_INTENT_SUPPORTED_PLATFORM,
      brokerIsolated: true,
      brokerUid: BROKER_UID,
      ownerUid: OWNER_UID,
      stateRoot: createFictitiousStateRoot(),
      ttlMs: HUMAN_INTENT_MAX_AUTH_TTL_MS,
    },
    {
      nowMs: () => nowRef.value,
      createNonce: () => nonces[nonceIdx++] ?? NONCE_2,
      createBootId: () => bootId,
    },
  );
  if (!opened.ok) {
    throw new Error(`failed to open state store: ${opened.detail}`);
  }
  return opened.store;
}

describe("HUMAN-INTENT-01 H7: TARGET_CHANGED_REFUSED", () => {
  it("authorizes a single matching launch when final re-resolution matches the bound operation", async () => {
    const now = { value: BASE_TIME_MS };
    const store = openStore(now);
    const bound = makeOperation();
    const digest = computeHumanIntentOperationDigest(bound);
    const issued = await store.issue({ operationDigest: digest, ownerUid: OWNER_UID });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }

    now.value = BASE_TIME_MS + 5_000;
    const seenLaunchRequests: HumanIntentLaunchExecutionRequest[] = [];
    const deps: HumanIntentBrokerLaunchDeps = {
      store,
      resolveFinalOperation: async () => ({
        replacementIntent: bound.replacementIntent,
        attachmentMode: bound.attachmentMode,
        effectiveArgsDigest: bound.effectiveArgsDigest,
        effectiveCwd: bound.effectiveCwd,
        resolvedHost: bound.resolvedHost,
        runtimeProfile: bound.runtimeProfile,
        launchId: bound.launchId,
        conversationId: bound.conversationId,
        sessionSlug: bound.sessionSlug,
        canonicalInstance: bound.canonicalInstance,
        workspaceId: bound.workspaceId,
        repositoryBinding: bound.repositoryBinding,
        machineId: bound.machineId,
        operation: bound.operation,
        schema: bound.schema,
      }),
      launch: async (launchReq) => {
        seenLaunchRequests.push(launchReq);
        return { ok: true, pid: 4242, startTimeTicks: 9001, launchedAtMs: now.value + 10 };
      },
    };
    const request: HumanIntentBrokerLaunchRequest = {
      boundOperation: bound,
      nonce: issued.grant.nonce,
      ownerUid: OWNER_UID,
      eligibility: makeEligibility(bound),
    };

    const result = await authorizeBrokerLaunch(request, makePolicy(), deps);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.authorized).toBe(true);
    expect(result.status).toBe("authorized");
    expect(result.sessionClass).toBe("human");
    expect(result.grantBurned).toBe(true);
    expect(result.operationDigest).toBe(digest);
    expect(result.consumedAtMs).toBe(BASE_TIME_MS + 5_000);
    expect(result.launch).toEqual({ pid: 4242, startTimeTicks: 9001, launchedAtMs: BASE_TIME_MS + 5_010 });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.launch)).toBe(true);
    expect(seenLaunchRequests).toHaveLength(1);
    expect(seenLaunchRequests[0]?.schema).toBe(HUMAN_INTENT_LAUNCH_AUTH_SCHEMA);
    expect(seenLaunchRequests[0]?.sessionClass).toBe("human");
    expect(seenLaunchRequests[0]?.operationDigest).toBe(digest);
    expect(Object.isFrozen(seenLaunchRequests[0])).toBe(true);
    expect(Object.isFrozen(seenLaunchRequests[0]?.operation)).toBe(true);
  });

  const fieldMutations: ReadonlyArray<
    readonly [HumanIntentOperationField, Partial<HumanIntentOperationRecord>]
  > = [
    ["operation", { operation: "run" }],
    ["machineId", { machineId: "fedcba9876543210fedcba9876543210" }],
    [
      "repositoryBinding",
      { repositoryBinding: "clone:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
    ],
    ["workspaceId", { workspaceId: "ws:22222222-3333-4444-8555-666666666666" }],
    ["canonicalInstance", { canonicalInstance: "claude:h2a:999999999999" }],
    ["sessionSlug", { sessionSlug: "h2a-other" }],
    ["conversationId", { conversationId: "conv-002" }],
    ["launchId", { launchId: "launch-0002" }],
    ["runtimeProfile", { runtimeProfile: "codex" }],
    ["resolvedHost", { resolvedHost: "local-tmux" }],
    ["effectiveCwd", { effectiveCwd: "/srv/work/other" }],
    ["effectiveArgsDigest", { effectiveArgsDigest: digestEffectiveArgs(["--resume", "conv-001", "--danger"]) }],
    ["attachmentMode", { attachmentMode: "detach" }],
    ["replacementIntent", { replacementIntent: "replace" }],
  ];

  for (const [field, mutation] of fieldMutations) {
    it(`TARGET_CHANGED_REFUSED: refuses launch and burns grant when ${field} changes on re-resolution`, async () => {
      const now = { value: BASE_TIME_MS };
      const store = openStore(now);
      const bound = makeOperation();
      const digest = computeHumanIntentOperationDigest(bound);
      const issued = await store.issue({ operationDigest: digest, ownerUid: OWNER_UID });
      expect(issued.ok).toBe(true);
      if (!issued.ok) {
        return;
      }

      let launchCalls = 0;
      const mutated = makeOperation(mutation);
      const request: HumanIntentBrokerLaunchRequest = {
        boundOperation: bound,
        nonce: issued.grant.nonce,
        ownerUid: OWNER_UID,
        eligibility: makeEligibility(bound),
      };
      const result = await authorizeBrokerLaunch(request, makePolicy(), {
        store,
        resolveFinalOperation: async () => mutated,
        launch: async () => {
          launchCalls += 1;
          return { ok: true, pid: 5000, startTimeTicks: 100, launchedAtMs: now.value };
        },
      });

      expect(launchCalls).toBe(0);
      expect(result.ok).toBe(false);
      if (result.ok || result.status !== "refused") {
        throw new Error("expected refused result");
      }
      expect(result.authorized).toBe(false);
      expect(result.sessionClass).toBe("background");
      expect(result.reason).toBe("digest_mismatch");
      expect(result.detail).toBe("target_changed");
      expect(result.grantBurned).toBe(true);
      expect(result.requiresNewConfirmation).toBe(true);
      expect(result.changedFields).toEqual([field]);
      expect(result.response.schema).toBe(HUMAN_INTENT_BROKER_RESPONSE_SCHEMA);
      expect(result.response.reason).toBe("digest_mismatch");
      expect(parseBrokerResponse(result.response, digest).ok).toBe(true);

      const replay = await authorizeBrokerLaunch(request, makePolicy(), {
        store,
        resolveFinalOperation: async () => bound,
        launch: async () => {
          launchCalls += 1;
          return { ok: true, pid: 5001, startTimeTicks: 101, launchedAtMs: now.value };
        },
      });
      expect(launchCalls).toBe(0);
      expect(replay.ok).toBe(false);
      if (replay.ok || replay.status !== "refused") {
        throw new Error("expected replay refusal");
      }
      expect(replay.reason).toBe("authorization_replayed");
      expect(replay.sessionClass).toBe("background");
      expect(replay.requiresNewConfirmation).toBe(true);
    });
  }

  it("TARGET_CHANGED_REFUSED: refuses when stored grant digest differs from boundOperation", async () => {
    const now = { value: BASE_TIME_MS };
    const store = openStore(now);
    const original = makeOperation({ effectiveCwd: "/srv/work/original" });
    const swapped = makeOperation({ effectiveCwd: "/srv/work/swapped" });
    const issued = await store.issue({
      operationDigest: computeHumanIntentOperationDigest(original),
      ownerUid: OWNER_UID,
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }

    let resolveCalls = 0;
    let launchCalls = 0;
    const result = await authorizeBrokerLaunch(
      {
        boundOperation: swapped,
        nonce: issued.grant.nonce,
        ownerUid: OWNER_UID,
        eligibility: makeEligibility(swapped),
      },
      makePolicy(),
      {
        store,
        resolveFinalOperation: async () => {
          resolveCalls += 1;
          return swapped;
        },
        launch: async () => {
          launchCalls += 1;
          return { ok: true, pid: 5100, startTimeTicks: 200, launchedAtMs: now.value };
        },
      },
    );

    expect(resolveCalls).toBe(0);
    expect(launchCalls).toBe(0);
    expect(result.ok).toBe(false);
    if (result.ok || result.status !== "refused") {
      throw new Error("expected refused result");
    }
    expect(result.reason).toBe("digest_mismatch");
    expect(result.detail).toBe("target_changed");
    expect(result.grantBurned).toBe(true);
    expect(result.requiresNewConfirmation).toBe(true);
    expect(result.sessionClass).toBe("background");
  });

  it(
    "TARGET_CHANGED_REFUSED: burns grant and refuses launch when re-resolution throws or returns invalid op",
    async () => {
    const now = { value: BASE_TIME_MS };
    const store = openStore(now);
    const bound = makeOperation();
    const digest = computeHumanIntentOperationDigest(bound);
    const issued1 = await store.issue({ operationDigest: digest, ownerUid: OWNER_UID });
    const issued2 = await store.issue({ operationDigest: digest, ownerUid: OWNER_UID });
    expect(issued1.ok && issued2.ok).toBe(true);
    if (!issued1.ok || !issued2.ok) {
      return;
    }

    let launchCalls = 0;
    const thrown = await authorizeBrokerLaunch(
      {
        boundOperation: bound,
        nonce: issued1.grant.nonce,
        ownerUid: OWNER_UID,
        eligibility: makeEligibility(bound),
      },
      makePolicy(),
      {
        store,
        resolveFinalOperation: async () => {
          throw new Error("resolver boom");
        },
        launch: async () => {
          launchCalls += 1;
          return { ok: true, pid: 5200, startTimeTicks: 300, launchedAtMs: now.value };
        },
      },
    );
    expect(launchCalls).toBe(0);
    expect(thrown.ok).toBe(false);
    if (thrown.ok || thrown.status !== "refused") {
      throw new Error("expected refused result");
    }
    expect(thrown.reason).toBe("broker_failure");
    expect(thrown.detail).toBe("resolution_failed");
    expect(thrown.grantBurned).toBe(true);
    expect(thrown.requiresNewConfirmation).toBe(true);

    const invalidOp = await authorizeBrokerLaunch(
      {
        boundOperation: bound,
        nonce: issued2.grant.nonce,
        ownerUid: OWNER_UID,
        eligibility: makeEligibility(bound),
      },
      makePolicy(),
      {
        store,
        resolveFinalOperation: async () => ({ ...bound, extraField: "injected" }),
        launch: async () => {
          launchCalls += 1;
          return { ok: true, pid: 5201, startTimeTicks: 301, launchedAtMs: now.value };
        },
      },
    );
    expect(launchCalls).toBe(0);
    expect(invalidOp.ok).toBe(false);
    if (invalidOp.ok || invalidOp.status !== "refused") {
      throw new Error("expected refused result");
    }
    expect(invalidOp.reason).toBe("broker_failure");
    expect(invalidOp.detail).toBe("invalid_resolved_operation");
    expect(invalidOp.grantBurned).toBe(true);
    expect(invalidOp.requiresNewConfirmation).toBe(true);
  });

  it("verifyFinalOperationBinding fails closed on proxies and revoked proxies without throwing", () => {
    const bound = makeOperation();
    const { proxy, revoke } = Proxy.revocable(bound, {});
    revoke();
    const revRes = verifyFinalOperationBinding(bound, proxy);
    expect(revRes.ok).toBe(false);
    if (revRes.ok) {
      return;
    }
    expect(revRes.reason).toBe("broker_failure");
    expect(revRes.detail).toBe("invalid_resolved_operation");

    const liveProxy = new Proxy(bound, {});
    const liveRes = verifyFinalOperationBinding(liveProxy, bound);
    expect(liveRes.ok).toBe(false);
    if (liveRes.ok) {
      return;
    }
    expect(liveRes.reason).toBe("broker_failure");
    expect(liveRes.detail).toBe("invalid_input");
  });
});

describe("HUMAN-INTENT-01 H7: FAILED_LAUNCH_BURNS_GRANT", () => {
  it("FAILED_LAUNCH_BURNS_GRANT: structured launch failure burns grant and blocks retry", async () => {
    const now = { value: BASE_TIME_MS };
    const store = openStore(now);
    const bound = makeOperation();
    const digest = computeHumanIntentOperationDigest(bound);
    const issued = await store.issue({ operationDigest: digest, ownerUid: OWNER_UID });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }

    let launchCalls = 0;
    const request: HumanIntentBrokerLaunchRequest = {
      boundOperation: bound,
      nonce: issued.grant.nonce,
      ownerUid: OWNER_UID,
      eligibility: makeEligibility(bound),
    };
    const failed = await authorizeBrokerLaunch(request, makePolicy(), {
      store,
      resolveFinalOperation: async () => bound,
      launch: async () => {
        launchCalls += 1;
        return { ok: false, error: "exec ENOENT" };
      },
    });

    expect(launchCalls).toBe(1);
    expect(failed.ok).toBe(false);
    if (failed.ok || failed.status !== "refused") {
      throw new Error("expected refused result");
    }
    expect(failed.authorized).toBe(false);
    expect(failed.sessionClass).toBe("background");
    expect(failed.reason).toBe("broker_failure");
    expect(failed.detail).toBe("launch_failed");
    expect(failed.grantBurned).toBe(true);
    expect(failed.requiresNewConfirmation).toBe(true);
    expect(parseBrokerResponse(failed.response, digest).ok).toBe(true);

    const retry = await authorizeBrokerLaunch(request, makePolicy(), {
      store,
      resolveFinalOperation: async () => bound,
      launch: async () => {
        launchCalls += 1;
        return { ok: true, pid: 6001, startTimeTicks: 500, launchedAtMs: now.value };
      },
    });
    expect(launchCalls).toBe(1);
    expect(retry.ok).toBe(false);
    if (retry.ok || retry.status !== "refused") {
      throw new Error("expected replay refusal");
    }
    expect(retry.reason).toBe("authorization_replayed");
    expect(retry.detail).toBe("authorization_replayed");
    expect(retry.sessionClass).toBe("background");
    expect(retry.requiresNewConfirmation).toBe(true);
  });

  it("FAILED_LAUNCH_BURNS_GRANT: throwing or rejecting launcher burns grant without silent retry", async () => {
    const now = { value: BASE_TIME_MS };
    const store = openStore(now);
    const bound = makeOperation();
    const digest = computeHumanIntentOperationDigest(bound);
    const issued = await store.issue({ operationDigest: digest, ownerUid: OWNER_UID });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }

    let launchCalls = 0;
    const request: HumanIntentBrokerLaunchRequest = {
      boundOperation: bound,
      nonce: issued.grant.nonce,
      ownerUid: OWNER_UID,
      eligibility: makeEligibility(bound),
    };
    const failed = await authorizeBrokerLaunch(request, makePolicy(), {
      store,
      resolveFinalOperation: async () => bound,
      launch: async () => {
        launchCalls += 1;
        throw new Error("spawn crash");
      },
    });
    expect(launchCalls).toBe(1);
    expect(failed.ok).toBe(false);
    if (failed.ok || failed.status !== "refused") {
      throw new Error("expected refused result");
    }
    expect(failed.reason).toBe("broker_failure");
    expect(failed.detail).toBe("launch_failed");
    expect(failed.grantBurned).toBe(true);
    expect(failed.requiresNewConfirmation).toBe(true);

    const retry = await authorizeBrokerLaunch(request, makePolicy(), {
      store,
      resolveFinalOperation: async () => bound,
      launch: async () => {
        launchCalls += 1;
        return { ok: true, pid: 6002, startTimeTicks: 501, launchedAtMs: now.value };
      },
    });
    expect(launchCalls).toBe(1);
    expect(retry.ok).toBe(false);
    if (retry.ok || retry.status !== "refused") {
      throw new Error("expected replay refusal");
    }
    expect(retry.reason).toBe("authorization_replayed");
  });

  it("FAILED_LAUNCH_BURNS_GRANT: invalid launch result or clock regression burns grant", async () => {
    const now = { value: BASE_TIME_MS + 1_000 };
    const store = openStore(now);
    const bound = makeOperation();
    const digest = computeHumanIntentOperationDigest(bound);
    const issued1 = await store.issue({ operationDigest: digest, ownerUid: OWNER_UID });
    const issued2 = await store.issue({ operationDigest: digest, ownerUid: OWNER_UID });
    expect(issued1.ok && issued2.ok).toBe(true);
    if (!issued1.ok || !issued2.ok) {
      return;
    }

    const badResult = await authorizeBrokerLaunch(
      {
        boundOperation: bound,
        nonce: issued1.grant.nonce,
        ownerUid: OWNER_UID,
        eligibility: makeEligibility(bound),
      },
      makePolicy(),
      {
        store,
        resolveFinalOperation: async () => bound,
        launch: async () => ({ ok: true, pid: 0, startTimeTicks: 10, launchedAtMs: now.value }),
      },
    );
    expect(badResult.ok).toBe(false);
    if (badResult.ok || badResult.status !== "refused") {
      throw new Error("expected refused result");
    }
    expect(badResult.reason).toBe("broker_failure");
    expect(badResult.detail).toBe("invalid_launch_result");
    expect(badResult.grantBurned).toBe(true);

    const replay1 = await store.consume({
      nonce: issued1.grant.nonce,
      operationDigest: digest,
      ownerUid: OWNER_UID,
    });
    expect(replay1.ok).toBe(false);
    if (!replay1.ok && replay1.status === "refused") {
      expect(replay1.reason).toBe("authorization_replayed");
    }

    const rollback = await authorizeBrokerLaunch(
      {
        boundOperation: bound,
        nonce: issued2.grant.nonce,
        ownerUid: OWNER_UID,
        eligibility: makeEligibility(bound),
      },
      makePolicy(),
      {
        store,
        resolveFinalOperation: async () => bound,
        launch: async () => ({ ok: true, pid: 7777, startTimeTicks: 50, launchedAtMs: now.value - 1 }),
      },
    );
    expect(rollback.ok).toBe(false);
    if (rollback.ok || rollback.status !== "refused") {
      throw new Error("expected refused result");
    }
    expect(rollback.reason).toBe("broker_failure");
    expect(rollback.detail).toBe("clock_regression");
    expect(rollback.grantBurned).toBe(true);
  });
});

describe("HUMAN-INTENT-01 H7: launch-time expiry recheck", () => {
  it("LAUNCH_EXPIRY_RECHECK: monotonic crossing during re-resolution refuses before launch", async () => {
    const now = { value: BASE_TIME_MS };
    const store = openStore(now);
    const bound = makeOperation();
    const digest = computeHumanIntentOperationDigest(bound);
    const issued = await store.issue({ operationDigest: digest, ownerUid: OWNER_UID });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }
    now.value = BASE_TIME_MS + 5_000;
    const mono = { value: 10_000 };
    let launchCalls = 0;
    const request: HumanIntentBrokerLaunchRequest = {
      boundOperation: bound,
      nonce: issued.grant.nonce,
      ownerUid: OWNER_UID,
      eligibility: makeEligibility(bound),
    };
    const result = await authorizeBrokerLaunch(request, makePolicy(), {
      store,
      monotonicNowMs: () => mono.value,
      resolveFinalOperation: async () => {
        mono.value = 10_000 + (issued.grant.expiresAtMs - now.value);
        return bound;
      },
      launch: async () => {
        launchCalls += 1;
        return { ok: true, pid: 6100, startTimeTicks: 600, launchedAtMs: now.value };
      },
    });
    expect(launchCalls).toBe(0);
    expect(result.ok).toBe(false);
    if (result.ok || result.status !== "expired") {
      throw new Error("expected expired result");
    }
    expect(result.sessionClass).toBe("background");
    expect(result.reason).toBe("authorization_expired");
    expect(result.grantBurned).toBe(true);
    expect(result.requiresNewConfirmation).toBe(true);
    const replay = await authorizeBrokerLaunch(request, makePolicy(), {
      store,
      monotonicNowMs: () => mono.value,
      resolveFinalOperation: async () => bound,
      launch: async () => {
        launchCalls += 1;
        return { ok: true, pid: 6101, startTimeTicks: 601, launchedAtMs: now.value };
      },
    });
    expect(launchCalls).toBe(0);
    expect(replay.ok).toBe(false);
    if (replay.ok || replay.status !== "refused") {
      throw new Error("expected replay refusal");
    }
    expect(replay.reason).toBe("authorization_replayed");
    expect(replay.sessionClass).toBe("background");
  });

  it("LAUNCH_EXPIRY_RECHECK: launchedAtMs at or beyond expiry is never human", async () => {
    const now = { value: BASE_TIME_MS };
    const store = openStore(now);
    const bound = makeOperation();
    const digest = computeHumanIntentOperationDigest(bound);
    const issued1 = await store.issue({ operationDigest: digest, ownerUid: OWNER_UID });
    const issued2 = await store.issue({ operationDigest: digest, ownerUid: OWNER_UID });
    expect(issued1.ok && issued2.ok).toBe(true);
    if (!issued1.ok || !issued2.ok) {
      return;
    }
    now.value = BASE_TIME_MS + 5_000;
    for (const [issued, launchedAtMs] of [
      [issued1.grant, issued1.grant.expiresAtMs],
      [issued2.grant, issued2.grant.expiresAtMs + 1],
    ] as const) {
      const result = await authorizeBrokerLaunch(
        {
          boundOperation: bound,
          nonce: issued.nonce,
          ownerUid: OWNER_UID,
          eligibility: makeEligibility(bound),
        },
        makePolicy(),
        {
          store,
          monotonicNowMs: () => 10_000,
          resolveFinalOperation: async () => bound,
          launch: async () => ({ ok: true, pid: 6200, startTimeTicks: 700, launchedAtMs }),
        },
      );
      expect(result.ok).toBe(false);
      if (result.ok || result.status !== "expired") {
        throw new Error("expected expired result");
      }
      expect(result.sessionClass).toBe("background");
      expect(result.reason).toBe("authorization_expired");
      expect(result.grantBurned).toBe(true);
      const replay = await store.consume({
        nonce: issued.nonce,
        operationDigest: digest,
        ownerUid: OWNER_UID,
      });
      expect(replay.ok).toBe(false);
      if (!replay.ok && replay.status === "refused") {
        expect(replay.reason).toBe("authorization_replayed");
      }
    }
  });
});

describe("HUMAN-INTENT-01 H7: concurrency, expiry, vetoes, isolation, and hostile inputs", () => {
  it("allows strictly one launch across concurrent attempts sharing a nonce", async () => {
    const now = { value: BASE_TIME_MS };
    const store = openStore(now);
    const bound = makeOperation({ operation: "run", conversationId: null, repositoryBinding: null });
    const digest = computeHumanIntentOperationDigest(bound);
    const issued = await store.issue({ operationDigest: digest, ownerUid: OWNER_UID });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }

    let launchCalls = 0;
    const req: HumanIntentBrokerLaunchRequest = {
      boundOperation: bound,
      nonce: issued.grant.nonce,
      ownerUid: OWNER_UID,
      eligibility: makeEligibility(bound),
    };
    const deps: HumanIntentBrokerLaunchDeps = {
      store,
      resolveFinalOperation: async () => bound,
      launch: async () => {
        launchCalls += 1;
        return { ok: true, pid: 8000 + launchCalls, startTimeTicks: 100, launchedAtMs: now.value };
      },
    };
    const outcomes = await Promise.all([
      authorizeBrokerLaunch(req, makePolicy(), deps),
      authorizeBrokerLaunch(req, makePolicy(), deps),
      authorizeBrokerLaunch(req, makePolicy(), deps),
    ]);
    const winners = outcomes.filter((o) => o.ok);
    const losers = outcomes.filter((o) => !o.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(2);
    expect(launchCalls).toBe(1);
    for (const loser of losers) {
      expect(loser.sessionClass).toBe("background");
      expect(loser.reason).toBe("authorization_replayed");
    }
  });

  it("refuses expired grants and restart-invalidated grants without invoking resolver or launcher", async () => {
    const now = { value: BASE_TIME_MS };
    const stateRoot = createFictitiousStateRoot("restart-");
    let nonceIdx = 0;
    const nonces = [NONCE_1, NONCE_2];
    const opened1 = openBrokerStateStore(
      {
        platform: HUMAN_INTENT_SUPPORTED_PLATFORM,
        brokerIsolated: true,
        brokerUid: BROKER_UID,
        ownerUid: OWNER_UID,
        stateRoot,
        ttlMs: HUMAN_INTENT_MAX_AUTH_TTL_MS,
      },
      {
        nowMs: () => now.value,
        createNonce: () => nonces[nonceIdx++] ?? NONCE_2,
        createBootId: () => BOOT_1,
      },
    );
    expect(opened1.ok).toBe(true);
    if (!opened1.ok) {
      return;
    }
    const bound = makeOperation();
    const digest = computeHumanIntentOperationDigest(bound);
    const issued1 = await opened1.store.issue({ operationDigest: digest, ownerUid: OWNER_UID });
    const issued2 = await opened1.store.issue({ operationDigest: digest, ownerUid: OWNER_UID });
    expect(issued1.ok && issued2.ok).toBe(true);
    if (!issued1.ok || !issued2.ok) {
      return;
    }

    now.value = BASE_TIME_MS + HUMAN_INTENT_MAX_AUTH_TTL_MS;
    let resolverCalls = 0;
    let launchCalls = 0;
    const expiredRes = await authorizeBrokerLaunch(
      {
        boundOperation: bound,
        nonce: issued1.grant.nonce,
        ownerUid: OWNER_UID,
        eligibility: makeEligibility(bound),
      },
      makePolicy(),
      {
        store: opened1.store,
        resolveFinalOperation: async () => {
          resolverCalls += 1;
          return bound;
        },
        launch: async () => {
          launchCalls += 1;
          return { ok: true, pid: 9001, startTimeTicks: 10, launchedAtMs: now.value };
        },
      },
    );
    expect(resolverCalls).toBe(0);
    expect(launchCalls).toBe(0);
    expect(expiredRes.ok).toBe(false);
    if (expiredRes.ok || expiredRes.status !== "expired") {
      throw new Error("expected expired result");
    }
    expect(expiredRes.sessionClass).toBe("background");
    expect(expiredRes.reason).toBe("authorization_expired");
    expect(expiredRes.grantBurned).toBe(true);
    expect(expiredRes.requiresNewConfirmation).toBe(true);
    expect(parseBrokerResponse(expiredRes.response, digest).ok).toBe(true);

    const opened2 = openBrokerStateStore(
      {
        platform: HUMAN_INTENT_SUPPORTED_PLATFORM,
        brokerIsolated: true,
        brokerUid: BROKER_UID,
        ownerUid: OWNER_UID,
        stateRoot,
        ttlMs: HUMAN_INTENT_MAX_AUTH_TTL_MS,
      },
      { nowMs: () => BASE_TIME_MS + 100 },
    );
    expect(opened2.ok).toBe(true);
    if (!opened2.ok) {
      return;
    }
    const afterRestart = await authorizeBrokerLaunch(
      {
        boundOperation: bound,
        nonce: issued2.grant.nonce,
        ownerUid: OWNER_UID,
        eligibility: makeEligibility(bound),
      },
      makePolicy(),
      {
        store: opened2.store,
        resolveFinalOperation: async () => bound,
        launch: async () => {
          launchCalls += 1;
          return { ok: true, pid: 9002, startTimeTicks: 11, launchedAtMs: BASE_TIME_MS + 100 };
        },
      },
    );
    expect(launchCalls).toBe(0);
    expect(afterRestart.ok).toBe(false);
    if (afterRestart.ok || afterRestart.status !== "refused") {
      throw new Error("expected refused result");
    }
    expect(afterRestart.reason).toBe("authorization_replayed");
    expect(afterRestart.sessionClass).toBe("background");
  });

  it("enforces child and background veto precedence over authorization and refuses ineligible launches", async () => {
    const bound = makeOperation();
    let consumeCalls = 0;
    let launchCalls = 0;
    const deps: HumanIntentBrokerLaunchDeps = {
      store: {
        consume: async () => {
          consumeCalls += 1;
          return { ok: false, status: "refused", reason: "authorization_replayed", detail: "unknown_nonce" };
        },
      },
      resolveFinalOperation: async () => bound,
      launch: async () => {
        launchCalls += 1;
        return { ok: true, pid: 9100, startTimeTicks: 1, launchedAtMs: BASE_TIME_MS };
      },
    };

    const childVeto = await authorizeBrokerLaunch(
      {
        boundOperation: bound,
        nonce: NONCE_1,
        ownerUid: OWNER_UID,
        eligibility: makeEligibility(bound, { provenanceChild: true, inheritedClass: "human" }),
      },
      makePolicy(),
      deps,
    );
    expect(consumeCalls).toBe(0);
    expect(launchCalls).toBe(0);
    expect(childVeto.ok).toBe(false);
    if (!childVeto.ok && childVeto.status === "refused") {
      expect(childVeto.reason).toBe("child_veto");
      expect(childVeto.detail).toBe("child_veto");
      expect(childVeto.sessionClass).toBe("background");
    }

    const bgVeto = await authorizeBrokerLaunch(
      {
        boundOperation: bound,
        nonce: NONCE_1,
        ownerUid: OWNER_UID,
        eligibility: makeEligibility(bound, { inheritedClass: "background" }),
      },
      makePolicy(),
      deps,
    );
    expect(bgVeto.ok).toBe(false);
    if (!bgVeto.ok && bgVeto.status === "refused") {
      expect(bgVeto.reason).toBe("background_veto");
      expect(bgVeto.detail).toBe("background_veto");
      expect(bgVeto.sessionClass).toBe("background");
    }

    const noTty = await authorizeBrokerLaunch(
      {
        boundOperation: bound,
        nonce: NONCE_1,
        ownerUid: OWNER_UID,
        eligibility: makeEligibility(bound, { stdoutIsTty: false }),
      },
      makePolicy(),
      deps,
    );
    expect(noTty.ok).toBe(false);
    if (!noTty.ok && noTty.status === "refused") {
      expect(noTty.reason).toBe("broker_failure");
      expect(noTty.detail).toBe("not_eligible");
      expect(noTty.sessionClass).toBe("background");
    }

    const mismatchedElig = await authorizeBrokerLaunch(
      {
        boundOperation: bound,
        nonce: NONCE_1,
        ownerUid: OWNER_UID,
        eligibility: makeEligibility(bound, { operation: "run" }),
      },
      makePolicy(),
      deps,
    );
    expect(mismatchedElig.ok).toBe(false);
    if (!mismatchedElig.ok && mismatchedElig.status === "refused") {
      expect(mismatchedElig.reason).toBe("digest_mismatch");
      expect(mismatchedElig.detail).toBe("eligibility_mismatch");
      expect(mismatchedElig.sessionClass).toBe("background");
    }
    expect(consumeCalls).toBe(0);
    expect(launchCalls).toBe(0);
  });

  it(
    "enforces Linux platform, broker isolation, UID binding without digest leak, and fake store validation",
    async () => {
    const bound = makeOperation();
    const digest = computeHumanIntentOperationDigest(bound);
    let launchCalls = 0;
    const baseDeps: HumanIntentBrokerLaunchDeps = {
      store: { consume: async () => ({ ok: false }) },
      resolveFinalOperation: async () => bound,
      launch: async () => {
        launchCalls += 1;
        return { ok: true, pid: 9200, startTimeTicks: 1, launchedAtMs: BASE_TIME_MS };
      },
    };
    const req: HumanIntentBrokerLaunchRequest = {
      boundOperation: bound,
      nonce: NONCE_1,
      ownerUid: OWNER_UID,
      eligibility: makeEligibility(bound),
    };

    const macRes = await authorizeBrokerLaunch(req, makePolicy({ platform: "darwin" }), baseDeps);
    expect(macRes.ok).toBe(false);
    if (!macRes.ok && macRes.status === "refused") {
      expect(macRes.reason).toBe("unsupported_platform");
      expect(macRes.detail).toBe("unsupported_platform");
      expect(macRes.sessionClass).toBe("background");
    }

    const sameUid = await authorizeBrokerLaunch(req, makePolicy({ brokerUid: OWNER_UID }), baseDeps);
    expect(sameUid.ok).toBe(false);
    if (!sameUid.ok && sameUid.status === "refused") {
      expect(sameUid.reason).toBe("broker_failure");
      expect(sameUid.detail).toBe("insufficient_isolation");
    }

    const wrongUid = await authorizeBrokerLaunch(
      { ...req, ownerUid: OWNER_UID + 99 },
      makePolicy(),
      baseDeps,
    );
    expect(wrongUid.ok).toBe(false);
    if (!wrongUid.ok && wrongUid.status === "refused") {
      expect(wrongUid.reason).toBe("untrusted_peer");
      expect(wrongUid.detail).toBe("uid_mismatch");
      expect(wrongUid.operationDigest).toBeNull();
      expect(wrongUid.response.operationDigest).toBeNull();
    }

    const forgedStore = await authorizeBrokerLaunch(req, makePolicy(), {
      ...baseDeps,
      store: {
        consume: async () => ({
          ok: true,
          status: "consumed",
          consumedAtMs: BASE_TIME_MS + 100,
          grant: {
            schema: "h2a.human-intent.broker-grant.v1",
            bootId: BOOT_1,
            nonce: NONCE_1,
            operationDigest: "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
            ownerUid: OWNER_UID,
            issuedAtMs: BASE_TIME_MS,
            expiresAtMs: BASE_TIME_MS + HUMAN_INTENT_MAX_AUTH_TTL_MS,
          },
        }),
      },
    });
    expect(forgedStore.ok).toBe(false);
    if (!forgedStore.ok && forgedStore.status === "refused") {
      expect(forgedStore.reason).toBe("digest_mismatch");
      expect(forgedStore.detail).toBe("target_changed");
      expect(forgedStore.operationDigest).toBe(digest);
    }
    expect(launchCalls).toBe(0);
  });

  it("fails closed without throwing on hostile inputs, getters, and live or revoked proxies", async () => {
    const bound = makeOperation();
    const req: HumanIntentBrokerLaunchRequest = {
      boundOperation: bound,
      nonce: NONCE_1,
      ownerUid: OWNER_UID,
      eligibility: makeEligibility(bound),
    };
    const { proxy: revReq, revoke: revokeReq } = Proxy.revocable(req, {});
    revokeReq();
    const { proxy: revPol, revoke: revokePol } = Proxy.revocable(makePolicy(), {});
    revokePol();
    const getterTrap = Object.defineProperty(
      { ...req },
      "nonce",
      {
        enumerable: true,
        get() {
          throw new Error("getter trap");
        },
      },
    );
    const deps: HumanIntentBrokerLaunchDeps = {
      store: { consume: async () => ({ ok: false }) },
      resolveFinalOperation: async () => bound,
      launch: async () => ({ ok: true, pid: 9300, startTimeTicks: 1, launchedAtMs: BASE_TIME_MS }),
    };

    for (const [r, p, d] of [
      [null, makePolicy(), deps],
      [revReq, makePolicy(), deps],
      [req, revPol, deps],
      [getterTrap, makePolicy(), deps],
      [{ ...req, extra: true }, makePolicy(), deps],
      [req, { ...makePolicy(), extra: true }, deps],
      [req, makePolicy(), { ...deps, extra: true }],
    ] as const) {
      const res = await authorizeBrokerLaunch(r, p, d);
      expect(res.ok).toBe(false);
      expect(res.sessionClass).toBe("background");
      expect(Object.isFrozen(res)).toBe(true);
    }
  });
});
