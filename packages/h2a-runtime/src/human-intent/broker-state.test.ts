import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HUMAN_INTENT_SUPPORTED_PLATFORM } from "./broker-peer.js";
import { HUMAN_INTENT_BROKER_RESPONSE_SCHEMA, HUMAN_INTENT_MAX_AUTH_TTL_MS } from "./broker-protocol.js";
import {
  HUMAN_INTENT_DEFAULT_AUTH_TTL_MS,
  HUMAN_INTENT_GRANT_SCHEMA,
  openBrokerStateStore,
  type HumanIntentBrokerStateDeps,
  type HumanIntentBrokerStatePolicy,
} from "./broker-state.js";
import {
  HUMAN_INTENT_OPERATION_SCHEMA,
  computeHumanIntentOperationDigest,
  digestEffectiveArgs,
  type HumanIntentOperationRecord,
} from "./operation.js";

const WORKTREE_TMP_BASE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../tmp/.h2a-tmp/human-intent-h6",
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

function createFictitiousStateRoot(prefix = "state-"): string {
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
    operation: "run",
    machineId: "0123456789abcdef0123456789abcdef",
    repositoryBinding: "clone:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    workspaceId: "ws:11111111-2222-4333-8444-555555555555",
    canonicalInstance: "claude:h2a:abcdef012345",
    sessionSlug: "h2a-main",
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

function makePolicy(
  stateRoot: string,
  overrides: Partial<HumanIntentBrokerStatePolicy> = {},
): HumanIntentBrokerStatePolicy {
  return {
    platform: HUMAN_INTENT_SUPPORTED_PLATFORM,
    brokerIsolated: true,
    brokerUid: BROKER_UID,
    ownerUid: OWNER_UID,
    stateRoot,
    ttlMs: HUMAN_INTENT_DEFAULT_AUTH_TTL_MS,
    ...overrides,
  };
}

function makeDeps(
  nowRef: { value: number },
  nonces: readonly string[] = [NONCE_1, NONCE_2],
  bootId = BOOT_1,
): HumanIntentBrokerStateDeps {
  let nonceIdx = 0;
  return {
    nowMs: () => nowRef.value,
    createNonce: () => {
      const value = nonces[Math.min(nonceIdx, nonces.length - 1)]!;
      nonceIdx += 1;
      return value;
    },
    createBootId: () => bootId,
  };
}

describe("CONCURRENT_CONSUME_ONCE", () => {
  it("CONCURRENT_CONSUME_ONCE: authorizes exactly one winner among concurrent consumers", async () => {
    const stateRoot = createFictitiousStateRoot("concurrent-");
    const clock = { value: BASE_TIME_MS };
    const opened = openBrokerStateStore(makePolicy(stateRoot), makeDeps(clock));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const operationDigest = computeHumanIntentOperationDigest(makeOperation());
    const issued = await opened.store.issue({ operationDigest, ownerUid: OWNER_UID });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    expect(issued.status).toBe("issued");
    expect(issued.grant).toEqual({
      schema: HUMAN_INTENT_GRANT_SCHEMA,
      bootId: BOOT_1,
      nonce: NONCE_1,
      operationDigest,
      ownerUid: OWNER_UID,
      issuedAtMs: BASE_TIME_MS,
      expiresAtMs: BASE_TIME_MS + HUMAN_INTENT_MAX_AUTH_TTL_MS,
    });
    expect(issued.response).toEqual({
      schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
      version: 1,
      status: "approved",
      operationDigest,
      nonce: NONCE_1,
      issuedAtMs: BASE_TIME_MS,
      expiresAtMs: BASE_TIME_MS + HUMAN_INTENT_MAX_AUTH_TTL_MS,
    });

    clock.value = BASE_TIME_MS + 1_500;
    const attempts = Array.from({ length: 16 }, () =>
      opened.store.consume({ nonce: NONCE_1, operationDigest, ownerUid: OWNER_UID }),
    );
    const results = await Promise.all(attempts);
    const winners = results.filter((entry) => entry.ok);
    const losers = results.filter((entry) => !entry.ok);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(15);
    expect(winners[0]).toEqual({
      ok: true,
      status: "consumed",
      grant: issued.grant,
      consumedAtMs: BASE_TIME_MS + 1_500,
    });

    for (const loser of losers) {
      expect(loser).toEqual({
        ok: false,
        status: "refused",
        sessionClass: "background",
        reason: "authorization_replayed",
        detail: "already_consumed",
        response: {
          schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
          version: 1,
          status: "refused",
          operationDigest,
          reason: "authorization_replayed",
        },
      });
    }
  });

  it("CONCURRENT_CONSUME_ONCE: refuses sequential replay and unknown nonces", async () => {
    const stateRoot = createFictitiousStateRoot("replay-");
    const clock = { value: BASE_TIME_MS };
    const opened = openBrokerStateStore(makePolicy(stateRoot), makeDeps(clock));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const operationDigest = computeHumanIntentOperationDigest(makeOperation());
    const issued = await opened.store.issue({ operationDigest, ownerUid: OWNER_UID });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    const first = await opened.store.consume({ nonce: NONCE_1, operationDigest, ownerUid: OWNER_UID });
    expect(first.ok).toBe(true);

    const replay = await opened.store.consume({ nonce: NONCE_1, operationDigest, ownerUid: OWNER_UID });
    expect(replay).toEqual({
      ok: false,
      status: "refused",
      sessionClass: "background",
      reason: "authorization_replayed",
      detail: "already_consumed",
      response: {
        schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
        version: 1,
        status: "refused",
        operationDigest,
        reason: "authorization_replayed",
      },
    });

    const unknown = await opened.store.consume({ nonce: NONCE_2, operationDigest, ownerUid: OWNER_UID });
    expect(unknown).toEqual({
      ok: false,
      status: "refused",
      sessionClass: "background",
      reason: "authorization_replayed",
      detail: "unknown_nonce",
      response: {
        schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
        version: 1,
        status: "refused",
        operationDigest,
        reason: "authorization_replayed",
      },
    });
  });

  it("CONCURRENT_CONSUME_ONCE: refuses duplicate nonce issuance and burns grant on digest mismatch", async () => {
    const stateRoot = createFictitiousStateRoot("burn-");
    const clock = { value: BASE_TIME_MS };
    const opened = openBrokerStateStore(makePolicy(stateRoot), makeDeps(clock, [NONCE_1, NONCE_1]));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const opA = computeHumanIntentOperationDigest(makeOperation({ launchId: "launch-a" }));
    const opB = computeHumanIntentOperationDigest(makeOperation({ launchId: "launch-b" }));
    const firstIssue = await opened.store.issue({ operationDigest: opA, ownerUid: OWNER_UID });
    expect(firstIssue.ok).toBe(true);

    const dupIssue = await opened.store.issue({ operationDigest: opA, ownerUid: OWNER_UID });
    expect(dupIssue).toEqual({
      ok: false,
      status: "refused",
      sessionClass: "background",
      reason: "broker_failure",
      detail: "duplicate_nonce",
      response: {
        schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
        version: 1,
        status: "refused",
        operationDigest: opA,
        reason: "broker_failure",
      },
    });

    const mismatch = await opened.store.consume({ nonce: NONCE_1, operationDigest: opB, ownerUid: OWNER_UID });
    expect(mismatch).toEqual({
      ok: false,
      status: "refused",
      sessionClass: "background",
      reason: "digest_mismatch",
      detail: "digest_mismatch",
      response: {
        schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
        version: 1,
        status: "refused",
        operationDigest: opB,
        reason: "digest_mismatch",
      },
    });

    const retry = await opened.store.consume({ nonce: NONCE_1, operationDigest: opA, ownerUid: OWNER_UID });
    expect(retry.ok).toBe(false);
    if (retry.ok) return;
    expect(retry.reason).toBe("authorization_replayed");
    expect(retry.detail).toBe("already_consumed");
  });
});

describe("EXPIRED_REFUSED", () => {
  it("EXPIRED_REFUSED: refuses grants at and after the 60-second TTL boundary and burns them", async () => {
    const stateRoot = createFictitiousStateRoot("expired-");
    const clock = { value: BASE_TIME_MS };
    const opened = openBrokerStateStore(makePolicy(stateRoot), makeDeps(clock, [NONCE_1, NONCE_2]));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const op = computeHumanIntentOperationDigest(makeOperation());
    const issuedExact = await opened.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
    expect(issuedExact.ok).toBe(true);
    if (!issuedExact.ok) return;

    const expectedExpiry = BASE_TIME_MS + HUMAN_INTENT_MAX_AUTH_TTL_MS;
    clock.value = expectedExpiry;
    const atBoundary = await opened.store.consume({ nonce: NONCE_1, operationDigest: op, ownerUid: OWNER_UID });
    expect(atBoundary).toEqual({
      ok: false,
      status: "expired",
      sessionClass: "background",
      reason: "authorization_expired",
      detail: "authorization_expired",
      expiredAtMs: expectedExpiry,
      response: {
        schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
        version: 1,
        status: "expired",
        operationDigest: op,
        reason: "authorization_expired",
        expiredAtMs: expectedExpiry,
      },
    });

    const retryExpired = await opened.store.consume({ nonce: NONCE_1, operationDigest: op, ownerUid: OWNER_UID });
    expect(retryExpired.ok).toBe(false);
    if (retryExpired.ok) return;
    expect(retryExpired.reason).toBe("authorization_replayed");
    expect(retryExpired.detail).toBe("already_consumed");

    clock.value = BASE_TIME_MS + 100_000;
    const issuedPast = await opened.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
    expect(issuedPast.ok).toBe(true);
    if (!issuedPast.ok) return;

    clock.value = BASE_TIME_MS + 100_000 + HUMAN_INTENT_MAX_AUTH_TTL_MS + 5_000;
    const pastExpiry = await opened.store.consume({ nonce: NONCE_2, operationDigest: op, ownerUid: OWNER_UID });
    expect(pastExpiry.ok).toBe(false);
    if (pastExpiry.ok) return;
    expect(pastExpiry.status).toBe("expired");
    if (pastExpiry.status !== "expired") return;
    expect(pastExpiry.sessionClass).toBe("background");
    expect(pastExpiry.reason).toBe("authorization_expired");
    expect(pastExpiry.expiredAtMs).toBe(BASE_TIME_MS + 100_000 + HUMAN_INTENT_MAX_AUTH_TTL_MS);
  });

  it("EXPIRED_REFUSED: enforces custom TTL bounds and refuses TTL above 60 seconds or clock rollback", async () => {
    const stateRoot = createFictitiousStateRoot("ttl-bounds-");
    for (const badTtl of [0, -1, 1.5, HUMAN_INTENT_MAX_AUTH_TTL_MS + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const rejected = openBrokerStateStore(makePolicy(stateRoot, { ttlMs: badTtl }));
      expect(rejected, `ttl:${String(badTtl)}`).toEqual({
        ok: false,
        sessionClass: "background",
        reason: "broker_failure",
        detail: "invalid_input",
      });
    }

    const clock = { value: BASE_TIME_MS };
    const opened = openBrokerStateStore(makePolicy(stateRoot, { ttlMs: 5_000 }), makeDeps(clock, [NONCE_1, NONCE_2]));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const op = computeHumanIntentOperationDigest(makeOperation());
    const issuedValid = await opened.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
    expect(issuedValid.ok).toBe(true);

    clock.value = BASE_TIME_MS + 4_999;
    const consumedInWindow = await opened.store.consume({ nonce: NONCE_1, operationDigest: op, ownerUid: OWNER_UID });
    expect(consumedInWindow.ok).toBe(true);

    clock.value = BASE_TIME_MS + 10_000;
    const issuedRollback = await opened.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
    expect(issuedRollback.ok).toBe(true);

    clock.value = BASE_TIME_MS + 9_999;
    const rollback = await opened.store.consume({ nonce: NONCE_2, operationDigest: op, ownerUid: OWNER_UID });
    expect(rollback).toEqual({
      ok: false,
      status: "refused",
      sessionClass: "background",
      reason: "broker_failure",
      detail: "clock_regression",
      response: {
        schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
        version: 1,
        status: "refused",
        operationDigest: op,
        reason: "broker_failure",
      },
    });
  });
});
