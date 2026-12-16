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
