import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HUMAN_INTENT_SUPPORTED_PLATFORM } from "./broker-peer.js";
import { HUMAN_INTENT_BROKER_RESPONSE_SCHEMA, HUMAN_INTENT_MAX_AUTH_TTL_MS } from "./broker-protocol.js";
import {
  HUMAN_INTENT_DEFAULT_AUTH_TTL_MS,
  HUMAN_INTENT_GRANT_SCHEMA,
  HUMAN_INTENT_STATE_DENIAL_DETAILS,
  HUMAN_INTENT_STATE_DIR_MODE,
  HUMAN_INTENT_STATE_FILE_MODE,
  HUMAN_INTENT_STATE_REFUSAL_REASONS,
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
const NONCE_3 = "3333333333333333333333333333333333333333333333333333333333333333";
const BOOT_1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BOOT_2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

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
  monoRef: { value: number } = nowRef,
): HumanIntentBrokerStateDeps {
  let nonceIdx = 0;
  return {
    nowMs: () => nowRef.value,
    monotonicNowMs: () => monoRef.value,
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

  it("CONCURRENT_CONSUME_ONCE: a consumer that arrives before the winner drops the pending name is refused as already_consumed", async () => {
    const stateRoot = createFictitiousStateRoot("midway-");
    const opened = openBrokerStateStore(makePolicy(stateRoot), makeDeps({ value: BASE_TIME_MS }));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const operationDigest = computeHumanIntentOperationDigest(makeOperation());
    expect((await opened.store.issue({ operationDigest, ownerUid: OWNER_UID })).ok).toBe(true);
    // The winner has linked the grant into consumed/ and has not unlinked it from pending/ yet.
    linkSync(join(stateRoot, "pending", `${NONCE_1}.json`), join(stateRoot, "consumed", `${NONCE_1}.json`));
    const late = await opened.store.consume({ nonce: NONCE_1, operationDigest, ownerUid: OWNER_UID });
    expect(late).toMatchObject({ ok: false, status: "refused", reason: "authorization_replayed", detail: "already_consumed" });
  });

  it("CONCURRENT_CONSUME_ONCE: exactly one winner among independent worker processes", async () => {
    const stateRoot = createFictitiousStateRoot("workers-");
    const scriptDir = dirname(stateRoot);
    const clock = { value: BASE_TIME_MS };
    const opened = openBrokerStateStore(makePolicy(stateRoot), makeDeps(clock));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const operationDigest = computeHumanIntentOperationDigest(makeOperation());
    const stateUrl = new URL("./broker-state.ts", import.meta.url).href;
    const loaderUrl = new URL(
      "../../../../node_modules/tsx/dist/loader.mjs",
      import.meta.url,
    ).href;
    const loaderPath = fileURLToPath(loaderUrl);
    const workerPath = join(scriptDir, "consume-worker.mjs");
    const workerSource = [
      "import { existsSync, writeFileSync } from 'node:fs';",
      "const [stateUrl, root, dir, nonce, digest, uid, boot, nowMs] = process.argv.slice(2);",
      "const mod = await import(stateUrl);",
      "const deps = { nowMs: () => Number(nowMs), createBootId: () => boot };",
      "const policy = { platform: 'linux', brokerIsolated: true,",
      "  brokerUid: process.getuid(), ownerUid: Number(uid), stateRoot: root, ttlMs: 60000 };",
      "const opened = mod.openBrokerStateStore(policy, deps);",
      "if (!opened.ok) { console.log(JSON.stringify({ ok: false, stage: 'open', detail: opened.detail }));",
      "  process.exit(3); }",
      "writeFileSync(dir + '/ready-' + process.pid, '');",
      "while (!existsSync(dir + '/barrier')) { /* spin until barrier */ }",
      "const res = await opened.store.consume({ nonce, operationDigest: digest, ownerUid: Number(uid) });",
      "const out = { ok: res.ok, status: res.status, detail: res.ok ? null : res.detail };",
      "console.log(JSON.stringify(out));",
      "",
    ].join("\n");
    writeFileSync(workerPath, workerSource, { mode: 0o600 });
    const runWorker = () =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise) => {
        const child = spawn(
          process.execPath,
          [
            "--import",
            loaderPath,
            workerPath,
            stateUrl,
            stateRoot,
            scriptDir,
            NONCE_1,
            operationDigest,
            String(OWNER_UID),
            BOOT_1,
            String(BASE_TIME_MS + 1_500),
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
      });
    const first = runWorker();
    const second = runWorker();
    const deadline = Date.now() + 25_000;
    const readyNames = () =>
      readdirSync(scriptDir).filter((name) => name.startsWith("ready-"));
    while (readyNames().length < 2 && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    }
    expect(readyNames().length).toBe(2);
    const issued = await opened.store.issue({ operationDigest, ownerUid: OWNER_UID });
    expect(issued.ok).toBe(true);
    writeFileSync(join(scriptDir, "barrier"), "", { mode: 0o600 });
    const results = await Promise.all([first, second]);
    const parsed = results.map((entry) => {
      expect(entry.code, entry.stderr).toBe(0);
      const line = entry.stdout.trim().split("\n").pop() ?? "";
      return JSON.parse(line) as { ok: boolean; status: string; detail: string | null };
    });
    expect(parsed.filter((entry) => entry.ok)).toHaveLength(1);
    expect(parsed.filter((entry) => !entry.ok)).toHaveLength(1);
    const loser = parsed.find((entry) => !entry.ok)!;
    expect(loser.status).toBe("refused");
    expect(loser.detail).toBe("already_consumed");
    const retry = await opened.store.consume({ nonce: NONCE_1, operationDigest, ownerUid: OWNER_UID });
    expect(retry.ok).toBe(false);
    if (retry.ok) return;
    expect(retry.detail).toBe("already_consumed");
  }, 30_000);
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

  it("EXPIRED_REFUSED: wall-clock forward jump does not expire within monotonic TTL", async () => {
    const stateRoot = createFictitiousStateRoot("wall-forward-");
    const clock = { value: BASE_TIME_MS };
    const mono = { value: BASE_TIME_MS };
    const opened = openBrokerStateStore(makePolicy(stateRoot), makeDeps(clock, [NONCE_1], BOOT_1, mono));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const op = computeHumanIntentOperationDigest(makeOperation());
    const issued = await opened.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
    expect(issued.ok).toBe(true);
    clock.value = BASE_TIME_MS + 600_000;
    mono.value = BASE_TIME_MS + 1_500;
    const consumed = await opened.store.consume({ nonce: NONCE_1, operationDigest: op, ownerUid: OWNER_UID });
    expect(consumed.ok).toBe(true);
    if (!consumed.ok) return;
    expect(consumed.consumedAtMs).toBe(BASE_TIME_MS + 600_000);
  });

  it("EXPIRED_REFUSED: wall-clock backward jump cannot extend monotonic TTL", async () => {
    const stateRoot = createFictitiousStateRoot("wall-backward-");
    const clock = { value: BASE_TIME_MS };
    const mono = { value: BASE_TIME_MS };
    const opened = openBrokerStateStore(makePolicy(stateRoot), makeDeps(clock, [NONCE_1], BOOT_1, mono));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const op = computeHumanIntentOperationDigest(makeOperation());
    const issued = await opened.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
    expect(issued.ok).toBe(true);
    clock.value = BASE_TIME_MS - 120_000;
    mono.value = BASE_TIME_MS + HUMAN_INTENT_MAX_AUTH_TTL_MS + 1_000;
    const res = await opened.store.consume({ nonce: NONCE_1, operationDigest: op, ownerUid: OWNER_UID });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.status).toBe("expired");
    if (res.status !== "expired") return;
    expect(res.expiredAtMs).toBe(BASE_TIME_MS + HUMAN_INTENT_MAX_AUTH_TTL_MS);
  });
});

describe("RESTART_INVALIDATES_PENDING", () => {
  it("RESTART_INVALIDATES_PENDING: invalidates pending grants on restart while preserving tombstones", async () => {
    const stateRoot = createFictitiousStateRoot("restart-");
    const clock = { value: BASE_TIME_MS };
    const op = computeHumanIntentOperationDigest(makeOperation());

    const firstBoot = openBrokerStateStore(makePolicy(stateRoot), makeDeps(clock, [NONCE_1, NONCE_2], BOOT_1));
    expect(firstBoot.ok).toBe(true);
    if (!firstBoot.ok) return;
    expect(firstBoot.store.bootId).toBe(BOOT_1);
    expect(firstBoot.store.invalidatedPendingCount).toBe(0);

    const pendingGrant = await firstBoot.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
    const consumedGrant = await firstBoot.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
    expect(pendingGrant.ok).toBe(true);
    expect(consumedGrant.ok).toBe(true);

    const consumedBeforeRestart = await firstBoot.store.consume({
      nonce: NONCE_2,
      operationDigest: op,
      ownerUid: OWNER_UID,
    });
    expect(consumedBeforeRestart.ok).toBe(true);

    clock.value = BASE_TIME_MS + 2_000;
    const secondBoot = openBrokerStateStore(makePolicy(stateRoot), makeDeps(clock, [NONCE_1, NONCE_3], BOOT_2));
    expect(secondBoot.ok).toBe(true);
    if (!secondBoot.ok) return;
    expect(secondBoot.store.bootId).toBe(BOOT_2);
    expect(secondBoot.store.invalidatedPendingCount).toBe(1);
    expect(readdirSync(join(stateRoot, "pending"))).toEqual([]);

    const consumePendingAfterRestart = await secondBoot.store.consume({
      nonce: NONCE_1,
      operationDigest: op,
      ownerUid: OWNER_UID,
    });
    expect(consumePendingAfterRestart).toEqual({
      ok: false,
      status: "refused",
      sessionClass: "background",
      reason: "authorization_replayed",
      detail: "invalidated_by_restart",
      response: {
        schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
        version: 1,
        status: "refused",
        operationDigest: op,
        reason: "authorization_replayed",
      },
    });

    const consumeOldAfterRestart = await secondBoot.store.consume({
      nonce: NONCE_2,
      operationDigest: op,
      ownerUid: OWNER_UID,
    });
    expect(consumeOldAfterRestart.ok).toBe(false);
    if (consumeOldAfterRestart.ok) return;
    expect(consumeOldAfterRestart.reason).toBe("authorization_replayed");
    expect(consumeOldAfterRestart.detail).toBe("already_consumed");

    const reissueOldNonce = await secondBoot.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
    expect(reissueOldNonce.ok).toBe(false);
    if (reissueOldNonce.ok) return;
    expect(reissueOldNonce.reason).toBe("broker_failure");
    expect(reissueOldNonce.detail).toBe("duplicate_nonce");

    const freshAfterRestart = await secondBoot.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
    expect(freshAfterRestart.ok).toBe(true);
    if (!freshAfterRestart.ok) return;
    expect(freshAfterRestart.grant.bootId).toBe(BOOT_2);
    expect(freshAfterRestart.grant.nonce).toBe(NONCE_3);

    const consumedFresh = await secondBoot.store.consume({
      nonce: NONCE_3,
      operationDigest: op,
      ownerUid: OWNER_UID,
    });
    expect(consumedFresh.ok).toBe(true);
  });

  it("RESTART_INVALIDATES_PENDING: refuses a foreign-boot pending file even if injected after open", async () => {
    const stateRoot = createFictitiousStateRoot("foreign-boot-");
    const clock = { value: BASE_TIME_MS };
    const op = computeHumanIntentOperationDigest(makeOperation());
    const opened = openBrokerStateStore(makePolicy(stateRoot), makeDeps(clock, [NONCE_1], BOOT_2));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const foreignPath = join(stateRoot, "pending", `${NONCE_1}.json`);
    const foreignPayload = JSON.stringify({
      schema: HUMAN_INTENT_GRANT_SCHEMA,
      bootId: BOOT_1,
      nonce: NONCE_1,
      operationDigest: op,
      ownerUid: OWNER_UID,
      issuedAtMs: BASE_TIME_MS,
      expiresAtMs: BASE_TIME_MS + HUMAN_INTENT_MAX_AUTH_TTL_MS,
    });
    writeFileSync(foreignPath, foreignPayload, { mode: 0o600 });
    chmodSync(foreignPath, 0o600);

    const res = await opened.store.consume({ nonce: NONCE_1, operationDigest: op, ownerUid: OWNER_UID });
    expect(res).toEqual({
      ok: false,
      status: "refused",
      sessionClass: "background",
      reason: "authorization_replayed",
      detail: "invalidated_by_restart",
      response: {
        schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
        version: 1,
        status: "refused",
        operationDigest: op,
        reason: "authorization_replayed",
      },
    });
  });
});

describe("RESTART_RECOVERY_INTERMEDIATE_STATES", () => {
  const grantPayload = (op: string) =>
    JSON.stringify({
      schema: HUMAN_INTENT_GRANT_SCHEMA,
      bootId: BOOT_1,
      nonce: NONCE_1,
      operationDigest: op,
      ownerUid: OWNER_UID,
      issuedAtMs: BASE_TIME_MS,
      expiresAtMs: BASE_TIME_MS + HUMAN_INTENT_MAX_AUTH_TTL_MS,
    });

  async function setupIntermediate(kind: string) {
    const stateRoot = createFictitiousStateRoot(`recover-${kind}-`);
    const clock = { value: BASE_TIME_MS };
    const op = computeHumanIntentOperationDigest(makeOperation());
    const first = openBrokerStateStore(makePolicy(stateRoot), makeDeps(clock, [NONCE_1], BOOT_1));
    expect(first.ok).toBe(true);
    const pendingPath = join(stateRoot, "pending", `${NONCE_1}.json`);
    const consumedPath = join(stateRoot, "consumed", `${NONCE_1}.json`);
    if (kind !== "consumed-only") {
      writeFileSync(pendingPath, grantPayload(op), { mode: 0o600 });
      chmodSync(pendingPath, 0o600);
    }
    if (kind === "hardlink-grant") {
      linkSync(pendingPath, consumedPath);
    } else if (kind === "tombstone") {
      const tomb = JSON.stringify({ outcome: "invalidated_by_restart", bootId: BOOT_1 });
      writeFileSync(consumedPath, tomb, { mode: 0o600 });
      chmodSync(consumedPath, 0o600);
    } else if (kind === "empty-consumed") {
      writeFileSync(consumedPath, "", { mode: 0o600 });
      chmodSync(consumedPath, 0o600);
    } else if (kind === "partial-consumed") {
      writeFileSync(consumedPath, '{"outcome":"inval', { mode: 0o600 });
      chmodSync(consumedPath, 0o600);
    } else if (kind === "consumed-only") {
      writeFileSync(consumedPath, grantPayload(op), { mode: 0o600 });
      chmodSync(consumedPath, 0o600);
    }
    clock.value = BASE_TIME_MS + 2_000;
    const second = openBrokerStateStore(makePolicy(stateRoot), makeDeps(clock, [NONCE_3], BOOT_2));
    return { stateRoot, clock, op, second };
  }

  async function expectRecovered(kind: string, detail: string, pendingCount: number) {
    const { stateRoot, op, second } = await setupIntermediate(kind);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.store.invalidatedPendingCount).toBe(pendingCount);
    expect(readdirSync(join(stateRoot, "pending"))).toEqual([]);
    const res = await second.store.consume({ nonce: NONCE_1, operationDigest: op, ownerUid: OWNER_UID });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe("authorization_replayed");
    expect(res.detail).toBe(detail);
    const fresh = await second.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
    expect(fresh.ok).toBe(true);
    const consumedFresh = await second.store.consume({
      nonce: NONCE_3,
      operationDigest: op,
      ownerUid: OWNER_UID,
    });
    expect(consumedFresh.ok).toBe(true);
  }

  it("RESTART_INVALIDATES_PENDING: pending-only intermediate is invalidated", async () => {
    await expectRecovered("pending-only", "invalidated_by_restart", 1);
  });

  it("RESTART_INVALIDATES_PENDING: hard-linked grant intermediate is burned", async () => {
    await expectRecovered("hardlink-grant", "already_consumed", 1);
  });

  it("RESTART_INVALIDATES_PENDING: pending plus tombstone intermediate is invalidated", async () => {
    await expectRecovered("tombstone", "invalidated_by_restart", 1);
  });

  it("RESTART_INVALIDATES_PENDING: pending plus empty consumed intermediate is invalidated", async () => {
    await expectRecovered("empty-consumed", "invalidated_by_restart", 1);
  });

  it("RESTART_INVALIDATES_PENDING: pending plus partial consumed intermediate is invalidated", async () => {
    await expectRecovered("partial-consumed", "invalidated_by_restart", 1);
  });

  it("RESTART_INVALIDATES_PENDING: consumed-only grant stays burned, broker available", async () => {
    await expectRecovered("consumed-only", "already_consumed", 0);
  });
});

describe("persistence permissions, location, isolation, and hostile inputs", () => {
  it("enforces 0700 dirs, 0600 files, ownership, no symlinks, and rejects /tmp or non-canonical roots", async () => {
    const stateRoot = createFictitiousStateRoot("perms-");
    const clock = { value: BASE_TIME_MS };
    const op = computeHumanIntentOperationDigest(makeOperation());
    const opened = openBrokerStateStore(makePolicy(stateRoot), makeDeps(clock, [NONCE_1, NONCE_2], BOOT_1));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    expect(lstatSync(stateRoot).mode & 0o7777).toBe(HUMAN_INTENT_STATE_DIR_MODE);
    expect(lstatSync(join(stateRoot, "pending")).mode & 0o7777).toBe(HUMAN_INTENT_STATE_DIR_MODE);
    expect(lstatSync(join(stateRoot, "consumed")).mode & 0o7777).toBe(HUMAN_INTENT_STATE_DIR_MODE);

    const issued = await opened.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
    expect(issued.ok).toBe(true);
    expect(lstatSync(join(stateRoot, "pending", `${NONCE_1}.json`)).mode & 0o7777).toBe(HUMAN_INTENT_STATE_FILE_MODE);

    const consumed = await opened.store.consume({ nonce: NONCE_1, operationDigest: op, ownerUid: OWNER_UID });
    expect(consumed.ok).toBe(true);
    expect(lstatSync(join(stateRoot, "consumed", `${NONCE_1}.json`)).mode & 0o7777).toBe(HUMAN_INTENT_STATE_FILE_MODE);

    for (const badRoot of ["/tmp", "/tmp/h2a-broker", "/var/tmp", "/var/tmp/h2a-broker", "/", "relative/state",
      `${stateRoot}/`, `${stateRoot}/../escape`]) {
      const res = openBrokerStateStore(makePolicy(badRoot));
      expect(res, `root:${badRoot}`).toEqual({
        ok: false,
        sessionClass: "background",
        reason: "broker_failure",
        detail: "insecure_state_root",
      });
    }

    const looseRoot = createFictitiousStateRoot("loose-");
    chmodSync(looseRoot, 0o755);
    const looseRes = openBrokerStateStore(makePolicy(looseRoot));
    expect(looseRes).toEqual({
      ok: false,
      sessionClass: "background",
      reason: "broker_failure",
      detail: "insecure_permissions",
    });
    expect(lstatSync(looseRoot).mode & 0o7777).toBe(0o755);

    const wrongOwnerRoot = createFictitiousStateRoot("owner-");
    const wrongOwner = openBrokerStateStore(makePolicy(wrongOwnerRoot, { brokerUid: BROKER_UID + 50 }));
    expect(wrongOwner).toEqual({
      ok: false,
      sessionClass: "background",
      reason: "broker_failure",
      detail: "insecure_ownership",
    });

    const linkParent = createFictitiousStateRoot("symlink-");
    const linkRoot = join(linkParent, "linked-root");
    symlinkSync(stateRoot, linkRoot);
    const linkRes = openBrokerStateStore(makePolicy(linkRoot));
    expect(linkRes).toEqual({
      ok: false,
      sessionClass: "background",
      reason: "broker_failure",
      detail: "symlink_rejected",
    });
  });

  it("refuses post-open permission tampering, symlinked grant files, and corrupt grant payloads", async () => {
    const stateRoot = createFictitiousStateRoot("tamper-");
    const clock = { value: BASE_TIME_MS };
    const op = computeHumanIntentOperationDigest(makeOperation());
    const opened = openBrokerStateStore(makePolicy(stateRoot), makeDeps(clock, [NONCE_1, NONCE_2, NONCE_3], BOOT_1));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const issued = await opened.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
    expect(issued.ok).toBe(true);
    const grantPath = join(stateRoot, "pending", `${NONCE_1}.json`);
    chmodSync(grantPath, 0o644);

    const badFilePerms = await opened.store.consume({ nonce: NONCE_1, operationDigest: op, ownerUid: OWNER_UID });
    expect(badFilePerms.ok).toBe(false);
    if (badFilePerms.ok) return;
    expect(badFilePerms.reason).toBe("broker_failure");
    expect(badFilePerms.detail).toBe("insecure_permissions");

    const corruptPath = join(stateRoot, "pending", `${NONCE_2}.json`);
    writeFileSync(corruptPath, "{not-valid-json", { mode: 0o600 });
    chmodSync(corruptPath, 0o600);
    const corruptRes = await opened.store.consume({ nonce: NONCE_2, operationDigest: op, ownerUid: OWNER_UID });
    expect(corruptRes.ok).toBe(false);
    if (corruptRes.ok) return;
    expect(corruptRes.reason).toBe("broker_failure");
    expect(corruptRes.detail).toBe("corrupt_state");

    const decoyPath = join(stateRoot, "decoy.json");
    writeFileSync(decoyPath, "{}", { mode: 0o600 });
    chmodSync(decoyPath, 0o600);
    symlinkSync(decoyPath, join(stateRoot, "pending", `${NONCE_3}.json`));
    const symGrantRes = await opened.store.consume({ nonce: NONCE_3, operationDigest: op, ownerUid: OWNER_UID });
    expect(symGrantRes.ok).toBe(false);
    if (symGrantRes.ok) return;
    expect(symGrantRes.reason).toBe("broker_failure");
    expect(symGrantRes.detail).toBe("symlink_rejected");

    chmodSync(stateRoot, 0o755);
    const tamperedRootIssue = await opened.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
    expect(tamperedRootIssue.ok).toBe(false);
    if (tamperedRootIssue.ok) return;
    expect(tamperedRootIssue.reason).toBe("broker_failure");
    expect(tamperedRootIssue.detail).toBe("insecure_permissions");
    chmodSync(stateRoot, 0o700);
  });

  it("enforces Linux platform gate, broker isolation, owner UID binding, default 256-bit nonces, and freezes outputs",
    async () => {
      const stateRoot = createFictitiousStateRoot("iso-");
      const op = computeHumanIntentOperationDigest(makeOperation());

      for (const platform of ["darwin", "win32", "freebsd"]) {
        const nonLinux = openBrokerStateStore(makePolicy(stateRoot, { platform }));
        expect(nonLinux, `platform:${platform}`).toEqual({
          ok: false,
          sessionClass: "background",
          reason: "unsupported_platform",
          detail: "unsupported_platform",
        });
      }

      const unisolated = openBrokerStateStore(makePolicy(stateRoot, { brokerIsolated: false }));
      expect(unisolated).toEqual({
        ok: false,
        sessionClass: "background",
        reason: "broker_failure",
        detail: "insufficient_isolation",
      });

      const sameUser = openBrokerStateStore(makePolicy(stateRoot, { ownerUid: BROKER_UID }));
      expect(sameUser).toEqual({
        ok: false,
        sessionClass: "background",
        reason: "broker_failure",
        detail: "insufficient_isolation",
      });

      const opened = openBrokerStateStore(makePolicy(stateRoot));
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      expect(Object.isFrozen(opened)).toBe(true);
      expect(Object.isFrozen(opened.store)).toBe(true);
      expect(opened.store.bootId).toMatch(/^[0-9a-f]{64}$/);

      const issueA = await opened.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
      const issueB = await opened.store.issue({ operationDigest: op, ownerUid: OWNER_UID });
      expect(issueA.ok).toBe(true);
      expect(issueB.ok).toBe(true);
      if (!issueA.ok || !issueB.ok) return;
      expect(issueA.grant.nonce).toMatch(/^[0-9a-f]{64}$/);
      expect(issueB.grant.nonce).toMatch(/^[0-9a-f]{64}$/);
      expect(issueA.grant.nonce).not.toBe(issueB.grant.nonce);
      expect(Object.isFrozen(issueA)).toBe(true);
      expect(Object.isFrozen(issueA.grant)).toBe(true);
      expect(Object.isFrozen(issueA.response)).toBe(true);

      const wrongUidIssue = await opened.store.issue({ operationDigest: op, ownerUid: OWNER_UID + 1 });
      expect(wrongUidIssue.ok).toBe(false);
      if (wrongUidIssue.ok) return;
      expect(wrongUidIssue.reason).toBe("untrusted_peer");
      expect(wrongUidIssue.detail).toBe("uid_mismatch");

      const wrongUidConsume = await opened.store.consume({
        nonce: issueA.grant.nonce,
        operationDigest: op,
        ownerUid: OWNER_UID + 1,
      });
      expect(wrongUidConsume.ok).toBe(false);
      if (wrongUidConsume.ok) return;
      expect(wrongUidConsume.reason).toBe("untrusted_peer");
      expect(wrongUidConsume.detail).toBe("uid_mismatch");
      expect(wrongUidConsume.response.operationDigest).toBeNull();

      const retryBurned = await opened.store.consume({
        nonce: issueA.grant.nonce,
        operationDigest: op,
        ownerUid: OWNER_UID,
      });
      expect(retryBurned.ok).toBe(false);
      if (retryBurned.ok) return;
      expect(retryBurned.reason).toBe("authorization_replayed");
      expect(retryBurned.detail).toBe("already_consumed");
    });

  it("fails closed on hostile inputs, unknown keys, getters, and live or revoked proxies without throwing",
    async () => {
    const stateRoot = createFictitiousStateRoot("hostile-");
    const op = computeHumanIntentOperationDigest(makeOperation());
    const basePolicy = makePolicy(stateRoot);
    const liveProxy = new Proxy(basePolicy, {});
    const revPolicy = Proxy.revocable(basePolicy, {});
    revPolicy.revoke();
    const revDeps = Proxy.revocable({}, {});
    revDeps.revoke();
    const withGetter = Object.defineProperty({ ...basePolicy }, "ttlMs", {
      enumerable: true,
      get: () => HUMAN_INTENT_MAX_AUTH_TTL_MS,
    });
    const withExtra = { ...basePolicy, extra: true };
    const withProto = JSON.parse(`{"__proto__":{},"platform":"linux"}`);

    for (const hostile of [null, undefined, [], "linux", liveProxy, revPolicy.proxy, withGetter, withExtra,
      withProto]) {
      const res = openBrokerStateStore(hostile);
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.sessionClass).toBe("background");
      expect(res.reason).toBe("broker_failure");
    }

    for (const badDeps of [null, [], revDeps.proxy, { extra: () => 1 }, { nowMs: "not-a-fn" }]) {
      const res = openBrokerStateStore(basePolicy, badDeps);
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.sessionClass).toBe("background");
      expect(res.reason).toBe("broker_failure");
      expect(res.detail).toBe("invalid_input");
    }

    const opened = openBrokerStateStore(basePolicy);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const revInput = Proxy.revocable({ operationDigest: op, ownerUid: OWNER_UID }, {});
    revInput.revoke();
    const badIssue = await opened.store.issue(revInput.proxy);
    expect(badIssue.ok).toBe(false);
    if (badIssue.ok) return;
    expect(badIssue.sessionClass).toBe("background");
    expect(badIssue.reason).toBe("broker_failure");
    expect(badIssue.detail).toBe("invalid_input");

    const badConsume = await opened.store.consume(revInput.proxy);
    expect(badConsume.ok).toBe(false);
    if (badConsume.ok) return;
    expect(badConsume.sessionClass).toBe("background");
    expect(badConsume.reason).toBe("broker_failure");
    expect(badConsume.detail).toBe("invalid_input");

    expect(HUMAN_INTENT_STATE_REFUSAL_REASONS.length).toBeGreaterThan(0);
    expect(HUMAN_INTENT_STATE_DENIAL_DETAILS.length).toBeGreaterThan(0);
  });
});
