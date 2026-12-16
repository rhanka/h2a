import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HUMAN_INTENT_SUPPORTED_PLATFORM } from "./broker-peer.js";
import { HUMAN_INTENT_MAX_AUTH_TTL_MS } from "./broker-protocol.js";
import { HUMAN_INTENT_GRANT_SCHEMA, type HumanIntentAuthorizationGrant } from "./broker-state.js";
import {
  HUMAN_INTENT_RECEIPT_SCHEMA,
  openIncarnationStore,
  verifyLaunchReceiptSignature,
  type HumanIntentIncarnationDeps,
  type HumanIntentIncarnationPolicy,
  type HumanIntentProcessObservation,
  type HumanIntentReceiptSessionField,
  type HumanIntentReceiptVerifyQuery,
  type HumanIntentRecordReceiptInput,
} from "./incarnation.js";
import {
  HUMAN_INTENT_OPERATION_SCHEMA,
  computeHumanIntentOperationDigest,
  digestEffectiveArgs,
  type HumanIntentOperationRecord,
} from "./operation.js";

const WORKTREE_TMP_BASE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../tmp/.h2a-tmp/human-intent-h8",
);
const BROKER_UID = typeof process.getuid === "function" ? process.getuid() : 1000;
const OWNER_UID = BROKER_UID + 1;
const BASE_TIME_MS = 1_750_000_000_000;
const BROKER_BOOT_1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NONCE_1 = "1111111111111111111111111111111111111111111111111111111111111111";
const NONCE_2 = "2222222222222222222222222222222222222222222222222222222222222222";
const KERNEL_BOOT_1 = "11111111-2222-4333-8444-555555555555";
const KERNEL_BOOT_2 = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const PID_NS_1 = "4026531836";
const PID_NS_2 = "4026539999";

const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFictitiousReceiptRoot(prefix = "incarnation-"): string {
  mkdirSync(WORKTREE_TMP_BASE, { recursive: true, mode: 0o700 });
  const parent = mkdtempSync(join(WORKTREE_TMP_BASE, prefix));
  chmodSync(parent, 0o700);
  createdDirs.push(parent);
  const root = join(realpathSync(parent), "receipts");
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

function makeGrant(
  operationDigest: string,
  overrides: Partial<HumanIntentAuthorizationGrant> = {},
): HumanIntentAuthorizationGrant {
  return {
    schema: HUMAN_INTENT_GRANT_SCHEMA,
    bootId: BROKER_BOOT_1,
    nonce: NONCE_1,
    operationDigest,
    ownerUid: OWNER_UID,
    issuedAtMs: BASE_TIME_MS,
    expiresAtMs: BASE_TIME_MS + HUMAN_INTENT_MAX_AUTH_TTL_MS,
    ...overrides,
  };
}

function makeRecordInput(
  opOverrides: Partial<HumanIntentOperationRecord> = {},
  options: {
    nonce?: string;
    pid?: number;
    startTimeTicks?: number;
    consumedAtMs?: number;
    launchedAtMs?: number;
    ownerUid?: number;
  } = {},
): HumanIntentRecordReceiptInput {
  const operation = makeOperation(opOverrides);
  const operationDigest = computeHumanIntentOperationDigest(operation);
  const grant = makeGrant(operationDigest, {
    ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
    ...(options.ownerUid !== undefined ? { ownerUid: options.ownerUid } : {}),
  });
  return {
    operation,
    operationDigest,
    grant,
    consumedAtMs: options.consumedAtMs ?? BASE_TIME_MS + 100,
    launch: {
      pid: options.pid ?? 4242,
      startTimeTicks: options.startTimeTicks ?? 90_000,
      launchedAtMs: options.launchedAtMs ?? BASE_TIME_MS + 150,
    },
  };
}

function makePolicy(
  receiptRoot: string,
  overrides: Partial<HumanIntentIncarnationPolicy> = {},
): HumanIntentIncarnationPolicy {
  return {
    platform: HUMAN_INTENT_SUPPORTED_PLATFORM,
    brokerIsolated: true,
    brokerUid: BROKER_UID,
    ownerUid: OWNER_UID,
    receiptRoot,
    ...overrides,
  };
}

function makeQuery(
  receiptId: string,
  input: HumanIntentRecordReceiptInput,
  overrides: Partial<HumanIntentReceiptVerifyQuery> = {},
): HumanIntentReceiptVerifyQuery {
  return {
    receiptId,
    ownerUid: input.grant.ownerUid,
    machineId: input.operation.machineId,
    repositoryBinding: input.operation.repositoryBinding,
    workspaceId: input.operation.workspaceId,
    canonicalInstance: input.operation.canonicalInstance,
    sessionSlug: input.operation.sessionSlug,
    conversationId: input.operation.conversationId,
    launchId: input.operation.launchId,
    pid: input.launch.pid,
    ...overrides,
  };
}

function makeLiveObservation(
  pid: number,
  startTimeTicks: number,
  overrides: Partial<Extract<HumanIntentProcessObservation, { alive: true }>> = {},
): HumanIntentProcessObservation {
  return {
    alive: true,
    pid,
    uid: OWNER_UID,
    startTimeTicks,
    kernelBootId: KERNEL_BOOT_1,
    pidNamespaceId: PID_NS_1,
    ...overrides,
  };
}

describe("HUMAN-INTENT-01 H8: protected launch receipt and incarnation lifecycle", () => {
  describe("PID_REUSE_REFUSED", () => {
    it("records and verifies a live matching incarnation with an Ed25519 signature", async () => {
      const root = createFictitiousReceiptRoot();
      const nowRef = { value: BASE_TIME_MS + 200 };
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const deps: HumanIntentIncarnationDeps = {
        nowMs: () => nowRef.value,
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
      };
      const opened = openIncarnationStore(makePolicy(root), deps);
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }

      const input = makeRecordInput();
      const recorded = await opened.store.record(input);
      expect(recorded.ok).toBe(true);
      if (!recorded.ok) {
        return;
      }
      expect(recorded.status).toBe("recorded");
      expect(recorded.sessionClass).toBe("human");
      expect(recorded.receipt.schema).toBe(HUMAN_INTENT_RECEIPT_SCHEMA);
      expect(recorded.receipt.pid).toBe(4242);
      expect(recorded.receipt.startTimeTicks).toBe(90_000);
      expect(recorded.receipt.kernelBootId).toBe(KERNEL_BOOT_1);
      expect(recorded.receipt.pidNamespaceId).toBe(PID_NS_1);
      expect(Object.isFrozen(recorded.receipt)).toBe(true);
      expect("privateKeyPem" in opened.store).toBe(false);

      const sigCheck = verifyLaunchReceiptSignature(recorded.receipt, opened.store.publicKeyPem);
      expect(sigCheck.ok).toBe(true);

      const verified = await opened.store.verify(makeQuery(recorded.receipt.receiptId, input));
      expect(verified.ok).toBe(true);
      if (!verified.ok) {
        return;
      }
      expect(verified.valid).toBe(true);
      expect(verified.status).toBe("valid");
      expect(verified.sessionClass).toBe("human");
      expect(verified.receipt.receiptId).toBe(recorded.receipt.receiptId);
    });

    it("refuses and permanently revokes a receipt when the PID is recycled with a new startTimeTicks", async () => {
      const root = createFictitiousReceiptRoot();
      const nowRef = { value: BASE_TIME_MS + 200 };
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(root), {
        nowMs: () => nowRef.value,
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }

      const input = makeRecordInput();
      const recorded = await opened.store.record(input);
      expect(recorded.ok).toBe(true);
      if (!recorded.ok) {
        return;
      }

      // Same PID, same UID, same kernel boot & PID namespace, but recycled process has newer startTimeTicks.
      procTable.set(4242, makeLiveObservation(4242, 99_999));
      nowRef.value += 5_000;

      const recycled = await opened.store.verify(makeQuery(recorded.receipt.receiptId, input));
      expect(recycled.ok).toBe(false);
      if (recycled.ok) {
        return;
      }
      expect(recycled.valid).toBe(false);
      expect(recycled.status).toBe("revoked");
      expect(recycled.sessionClass).toBe("background");
      expect(recycled.detail).toBe("pid_reused");
      expect(recycled.revoked).toBe(true);
      expect(recycled.mismatchedFields).toEqual([]);

      // Even if a buggy or hostile observer later reports the original startTimeTicks again, revocation sticks.
      procTable.set(4242, makeLiveObservation(4242, 90_000));
      const afterRevoke = await opened.store.verify(makeQuery(recorded.receipt.receiptId, input));
      expect(afterRevoke.ok).toBe(false);
      if (afterRevoke.ok) {
        return;
      }
      expect(afterRevoke.status).toBe("revoked");
      expect(afterRevoke.sessionClass).toBe("background");
      expect(afterRevoke.detail).toBe("receipt_revoked");
      expect(afterRevoke.revoked).toBe(true);
    });

    it("refuses PID reuse across a host reboot even when pid and startTimeTicks collide", async () => {
      const root = createFictitiousReceiptRoot();
      const nowRef = { value: BASE_TIME_MS + 200 };
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000, { kernelBootId: KERNEL_BOOT_1 })],
      ]);
      const opened = openIncarnationStore(makePolicy(root), {
        nowMs: () => nowRef.value,
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }

      const input = makeRecordInput();
      const recorded = await opened.store.record(input);
      expect(recorded.ok).toBe(true);
      if (!recorded.ok) {
        return;
      }

      // Same pid and identical startTimeTicks after reboot -> different kernelBootId.
      procTable.set(4242, makeLiveObservation(4242, 90_000, { kernelBootId: KERNEL_BOOT_2 }));
      nowRef.value += 10_000;

      const rebooted = await opened.store.verify(makeQuery(recorded.receipt.receiptId, input));
      expect(rebooted.ok).toBe(false);
      if (rebooted.ok) {
        return;
      }
      expect(rebooted.status).toBe("revoked");
      expect(rebooted.sessionClass).toBe("background");
      expect(rebooted.detail).toBe("boot_mismatch");
      expect(rebooted.revoked).toBe(true);
    });

    it("refuses PID reuse when observed owner UID changes on the same PID", async () => {
      const root = createFictitiousReceiptRoot();
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000, { uid: OWNER_UID })],
      ]);
      const opened = openIncarnationStore(makePolicy(root), {
        nowMs: () => BASE_TIME_MS + 200,
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }

      const input = makeRecordInput();
      const recorded = await opened.store.record(input);
      expect(recorded.ok).toBe(true);
      if (!recorded.ok) {
        return;
      }

      procTable.set(4242, makeLiveObservation(4242, 90_000, { uid: OWNER_UID + 50 }));
      const verified = await opened.store.verify(makeQuery(recorded.receipt.receiptId, input));
      expect(verified.ok).toBe(false);
      if (verified.ok) {
        return;
      }
      expect(verified.status).toBe("revoked");
      expect(verified.sessionClass).toBe("background");
      expect(verified.detail).toBe("pid_reused");
      expect(verified.revoked).toBe(true);
    });

    it("refuses verification when pidNamespaceId does not match the recorded namespace", async () => {
      const root = createFictitiousReceiptRoot();
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000, { pidNamespaceId: PID_NS_1 })],
      ]);
      const opened = openIncarnationStore(makePolicy(root), {
        nowMs: () => BASE_TIME_MS + 200,
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }

      const input = makeRecordInput();
      const recorded = await opened.store.record(input);
      expect(recorded.ok).toBe(true);
      if (!recorded.ok) {
        return;
      }

      procTable.set(4242, makeLiveObservation(4242, 90_000, { pidNamespaceId: PID_NS_2 }));
      const verified = await opened.store.verify(makeQuery(recorded.receipt.receiptId, input));
      expect(verified.ok).toBe(false);
      if (verified.ok) {
        return;
      }
      expect(verified.status).toBe("refused");
      expect(verified.sessionClass).toBe("background");
      expect(verified.detail).toBe("pid_namespace_mismatch");
      expect(verified.revoked).toBe(false);
    });

    it("refuses recording a receipt when PID was already recycled or exited before recording", async () => {
      const root = createFictitiousReceiptRoot();
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 95_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(root), {
        nowMs: () => BASE_TIME_MS + 200,
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }

      const recycledAtRecord = await opened.store.record(makeRecordInput({}, { pid: 4242, startTimeTicks: 90_000 }));
      expect(recycledAtRecord.ok).toBe(false);
      if (recycledAtRecord.ok) {
        return;
      }
      expect(recycledAtRecord.sessionClass).toBe("background");
      expect(recycledAtRecord.detail).toBe("pid_reused");

      const deadAtRecord = await opened.store.record(
        makeRecordInput({ launchId: "launch-0002" }, { nonce: NONCE_2, pid: 5555, startTimeTicks: 10_000 }),
      );
      expect(deadAtRecord.ok).toBe(false);
      if (deadAtRecord.ok) {
        return;
      }
      expect(deadAtRecord.sessionClass).toBe("background");
      expect(deadAtRecord.detail).toBe("process_exited");
    });

    it("fails closed without throwing when observeProcess throws or returns a malformed observation", async () => {
      const root = createFictitiousReceiptRoot();
      let mode: "live" | "throw" | "bad" = "live";
      const opened = openIncarnationStore(makePolicy(root), {
        nowMs: () => BASE_TIME_MS + 200,
        observeProcess: (pid: number) => {
          if (mode === "throw") {
            throw new Error("procfs unavailable");
          }
          if (mode === "bad") {
            return { alive: true, pid, startTimeTicks: "not-a-number" };
          }
          return makeLiveObservation(pid, 90_000);
        },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }

      const input = makeRecordInput();
      const recorded = await opened.store.record(input);
      expect(recorded.ok).toBe(true);
      if (!recorded.ok) {
        return;
      }

      mode = "throw";
      const threw = await opened.store.verify(makeQuery(recorded.receipt.receiptId, input));
      expect(threw.ok).toBe(false);
      if (!threw.ok) {
        expect(threw.sessionClass).toBe("background");
        expect(threw.detail).toBe("process_observation_failed");
        expect(threw.revoked).toBe(false);
      }

      mode = "bad";
      const malformed = await opened.store.verify(makeQuery(recorded.receipt.receiptId, input));
      expect(malformed.ok).toBe(false);
      if (!malformed.ok) {
        expect(malformed.sessionClass).toBe("background");
        expect(malformed.detail).toBe("process_observation_failed");
        expect(malformed.revoked).toBe(false);
      }
    });
  });

  describe("RECEIPT_WRONG_SESSION_REFUSED", () => {
    const mutations: readonly (readonly [
      HumanIntentReceiptSessionField,
      Partial<HumanIntentReceiptVerifyQuery>,
    ])[] = [
      ["machineId", { machineId: "fedcba9876543210fedcba9876543210" }],
      [
        "repositoryBinding",
        { repositoryBinding: "clone:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
      ],
      ["repositoryBinding", { repositoryBinding: null }],
      ["workspaceId", { workspaceId: "ws:99999999-2222-4333-8444-555555555555" }],
      ["canonicalInstance", { canonicalInstance: "claude:h2a:999999999999" }],
      ["sessionSlug", { sessionSlug: "rival-session" }],
      ["conversationId", { conversationId: "conv-999" }],
      ["conversationId", { conversationId: null }],
      ["launchId", { launchId: "launch-9999" }],
      ["pid", { pid: 9999 }],
    ];

    it("refuses receipt reuse across any mismatched session-identity field without revoking live owner", async () => {
      const root = createFictitiousReceiptRoot();
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(root), {
        nowMs: () => BASE_TIME_MS + 200,
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }

      const input = makeRecordInput();
      const recorded = await opened.store.record(input);
      expect(recorded.ok).toBe(true);
      if (!recorded.ok) {
        return;
      }

      for (const [field, override] of mutations) {
        const res = await opened.store.verify(makeQuery(recorded.receipt.receiptId, input, override));
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.valid).toBe(false);
          expect(res.status).toBe("refused");
          expect(res.sessionClass).toBe("background");
          expect(res.detail).toBe("session_mismatch");
          expect(res.revoked).toBe(false);
          expect(res.mismatchedFields).toEqual([field]);
        }
      }

      // Rival wrong-session probes must NOT DoS or revoke the legitimate live session's receipt.
      const legit = await opened.store.verify(makeQuery(recorded.receipt.receiptId, input));
      expect(legit.ok).toBe(true);
      if (legit.ok) {
        expect(legit.sessionClass).toBe("human");
      }
    });

    it("reports all mismatched session fields when multiple fields differ and refuses wrong ownerUid", async () => {
      const root = createFictitiousReceiptRoot();
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(root), {
        nowMs: () => BASE_TIME_MS + 200,
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }

      const input = makeRecordInput();
      const recorded = await opened.store.record(input);
      expect(recorded.ok).toBe(true);
      if (!recorded.ok) {
        return;
      }

      const multi = await opened.store.verify(
        makeQuery(recorded.receipt.receiptId, input, {
          canonicalInstance: "codex:other:111111111111",
          sessionSlug: "other-slug",
          launchId: "launch-other",
        }),
      );
      expect(multi.ok).toBe(false);
      if (!multi.ok) {
        expect(multi.detail).toBe("session_mismatch");
        expect(multi.mismatchedFields).toEqual(["canonicalInstance", "sessionSlug", "launchId"]);
      }

      const wrongUid = await opened.store.verify(
        makeQuery(recorded.receipt.receiptId, input, { ownerUid: OWNER_UID + 1 }),
      );
      expect(wrongUid.ok).toBe(false);
      if (!wrongUid.ok) {
        expect(wrongUid.sessionClass).toBe("background");
        expect(wrongUid.detail).toBe("uid_mismatch");
        expect(wrongUid.revoked).toBe(false);
      }
    });

    it("refuses tampered receipts (signature check & on-disk tampering) and unknown receipt IDs", async () => {
      const root = createFictitiousReceiptRoot();
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(root), {
        nowMs: () => BASE_TIME_MS + 200,
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }

      const input = makeRecordInput();
      const recorded = await opened.store.record(input);
      expect(recorded.ok).toBe(true);
      if (!recorded.ok) {
        return;
      }

      // Mutating session identity in the signed receipt breaks its Ed25519 signature.
      const tampered = { ...recorded.receipt, canonicalInstance: "claude:h2a:ffffffffffff" };
      const sigRes = verifyLaunchReceiptSignature(tampered, opened.store.publicKeyPem);
      expect(sigRes.ok).toBe(false);
      if (!sigRes.ok) {
        expect(sigRes.detail).toBe("invalid_signature");
      }

      // Unknown receiptId is refused as missing_receipt.
      const missing = await opened.store.verify(makeQuery("f".repeat(64), input));
      expect(missing.ok).toBe(false);
      if (!missing.ok) {
        expect(missing.sessionClass).toBe("background");
        expect(missing.detail).toBe("missing_receipt");
      }

      // Tampering with the active receipt file on disk is caught by signature verification.
      const activeFile = join(root, "active", `${recorded.receipt.receiptId}.json`);
      const onDisk = JSON.parse(readFileSync(activeFile, "utf8")) as Record<string, unknown>;
      onDisk.sessionSlug = "forged-slug";
      writeFileSync(activeFile, JSON.stringify(onDisk), { mode: 0o600 });
      chmodSync(activeFile, 0o600);

      const diskTampered = await opened.store.verify(
        makeQuery(recorded.receipt.receiptId, input, { sessionSlug: "forged-slug" }),
      );
      expect(diskTampered.ok).toBe(false);
      if (!diskTampered.ok) {
        expect(diskTampered.sessionClass).toBe("background");
        expect(diskTampered.detail).toBe("invalid_signature");
      }
    });

    it("refuses duplicate grant nonces, duplicate active incarnations, and duplicate active launchIds", async () => {
      const root = createFictitiousReceiptRoot();
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
        [4343, makeLiveObservation(4343, 91_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(root), {
        nowMs: () => BASE_TIME_MS + 200,
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }

      const first = await opened.store.record(makeRecordInput());
      expect(first.ok).toBe(true);

      const dupNonce = await opened.store.record(
        makeRecordInput({ launchId: "launch-0002" }, { nonce: NONCE_1, pid: 4343, startTimeTicks: 91_000 }),
      );
      expect(dupNonce.ok).toBe(false);
      if (!dupNonce.ok) {
        expect(dupNonce.sessionClass).toBe("background");
        expect(dupNonce.detail).toBe("duplicate_receipt");
      }

      const dupPid = await opened.store.record(
        makeRecordInput({ launchId: "launch-0003" }, { nonce: NONCE_2, pid: 4242, startTimeTicks: 90_000 }),
      );
      expect(dupPid.ok).toBe(false);
      if (!dupPid.ok) {
        expect(dupPid.sessionClass).toBe("background");
        expect(dupPid.detail).toBe("duplicate_incarnation");
      }

      const dupLaunchId = await opened.store.record(
        makeRecordInput({ launchId: "launch-0001" }, { nonce: NONCE_2, pid: 4343, startTimeTicks: 91_000 }),
      );
      expect(dupLaunchId.ok).toBe(false);
      if (!dupLaunchId.ok) {
        expect(dupLaunchId.sessionClass).toBe("background");
        expect(dupLaunchId.detail).toBe("duplicate_incarnation");
      }
    });
  });
});
