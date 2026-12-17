import { spawn, type ChildProcess } from "node:child_process";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { describe, expect, it } from "vitest";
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
  type HumanIntentSigningKeyPair,
} from "./incarnation.js";
import {
  HUMAN_INTENT_OPERATION_SCHEMA,
  computeHumanIntentOperationDigest,
  digestEffectiveArgs,
  type HumanIntentOperationRecord,
} from "./operation.js";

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

function makePolicy(overrides: Partial<HumanIntentIncarnationPolicy> = {}): HumanIntentIncarnationPolicy {
  return {
    platform: HUMAN_INTENT_SUPPORTED_PLATFORM,
    brokerIsolated: true,
    brokerUid: BROKER_UID,
    ownerUid: OWNER_UID,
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

function makeKeyPair(): HumanIntentSigningKeyPair {
  const pair = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { privateKeyPem: pair.privateKey, publicKeyPem: pair.publicKey };
}

function observeTestLinuxChild(pid: number): HumanIntentProcessObservation {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const kernelBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const nsLink = readlinkSync("/proc/self/ns/pid");
    const rp = stat.lastIndexOf(")");
    const fields = rp > 0 ? stat.slice(rp + 1).trim().split(/\s+/) : [];
    const state = fields[0] ?? "";
    const ticksRaw = fields[19] ?? "";
    const uidMatch = /^Uid:\s*(\d+)/m.exec(status);
    const nsMatch = /^pid:\[(\d+)\]$/.exec(nsLink);
    if (!state || "ZXx".includes(state) || !/^\d+$/.test(ticksRaw) || !uidMatch?.[1] || !nsMatch?.[1]) {
      return { alive: false };
    }
    const rawUid = Number(uidMatch[1]);
    return {
      alive: true,
      pid,
      uid: rawUid === BROKER_UID ? OWNER_UID : rawUid,
      startTimeTicks: Number(ticksRaw),
      kernelBootId,
      pidNamespaceId: nsMatch[1],
    };
  } catch {
    return { alive: false };
  }
}

async function reapChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    try {
      child.kill("SIGKILL");
    } catch {
      done();
    }
  });
}

describe("HUMAN-INTENT-01 H8: protected launch receipt and incarnation lifecycle", () => {
  describe("PID_REUSE_REFUSED", () => {
    it("records and verifies a live matching incarnation with an Ed25519 signature", async () => {
      const nowRef = { value: BASE_TIME_MS + 200 };
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const deps: HumanIntentIncarnationDeps = {
        nowMs: () => nowRef.value,
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
      };
      const opened = openIncarnationStore(makePolicy(), deps);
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
      const nowRef = { value: BASE_TIME_MS + 200 };
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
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
      const nowRef = { value: BASE_TIME_MS + 200 };
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000, { kernelBootId: KERNEL_BOOT_1 })],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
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
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000, { uid: OWNER_UID })],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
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
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000, { pidNamespaceId: PID_NS_1 })],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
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
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 95_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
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
      let mode: "live" | "throw" | "bad" = "live";
      const opened = openIncarnationStore(makePolicy(), {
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
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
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
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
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

    it("refuses tampered receipts, wrong public keys, and unknown receipt IDs", async () => {
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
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

      // Verifying against a different Ed25519 public key fails closed.
      const otherKey = makeKeyPair();
      const wrongKeyRes = verifyLaunchReceiptSignature(recorded.receipt, otherKey.publicKeyPem);
      expect(wrongKeyRes.ok).toBe(false);
      if (!wrongKeyRes.ok) {
        expect(wrongKeyRes.detail).toBe("invalid_signature");
      }

      // Unknown receiptId is refused as missing_receipt.
      const missing = await opened.store.verify(makeQuery("f".repeat(64), input));
      expect(missing.ok).toBe(false);
      if (!missing.ok) {
        expect(missing.sessionClass).toBe("background");
        expect(missing.detail).toBe("missing_receipt");
      }
    });

    it("refuses duplicate grant nonces, duplicate active incarnations, and duplicate active launchIds", async () => {
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
        [4343, makeLiveObservation(4343, 91_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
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

  describe("EXIT_REVOKES_RECEIPT", () => {
    it("revokes receipt permanently on observed process exit and blocks subsequent reuse", async () => {
      const nowRef = { value: BASE_TIME_MS + 200 };
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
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
      const id = recorded.receipt.receiptId;

      // Process exits.
      procTable.delete(4242);
      nowRef.value += 1_000;

      const onExit = await opened.store.verify(makeQuery(id, input));
      expect(onExit.ok).toBe(false);
      if (!onExit.ok) {
        expect(onExit.valid).toBe(false);
        expect(onExit.status).toBe("revoked");
        expect(onExit.sessionClass).toBe("background");
        expect(onExit.detail).toBe("process_exited");
        expect(onExit.revoked).toBe(true);
      }

      // Even if a process later reappears with the same PID, the revoked tombstone permanently refuses.
      procTable.set(4242, makeLiveObservation(4242, 90_000));
      const replayed = await opened.store.verify(makeQuery(id, input));
      expect(replayed.ok).toBe(false);
      if (!replayed.ok) {
        expect(replayed.status).toBe("revoked");
        expect(replayed.sessionClass).toBe("background");
        expect(replayed.detail).toBe("receipt_revoked");
        expect(replayed.revoked).toBe(true);
      }

      // Re-recording with the same grant nonce after revocation is refused.
      const reRecord = await opened.store.record(input);
      expect(reRecord.ok).toBe(false);
      if (!reRecord.ok) {
        expect(reRecord.detail).toBe("duplicate_receipt");
      }
    });

    it("handles explicit revoke idempotently under concurrency and refuses unknown receiptId", async () => {
      const nowRef = { value: BASE_TIME_MS + 200 };
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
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
      const id = recorded.receipt.receiptId;

      nowRef.value += 500;
      const [r1, r2] = await Promise.all([
        opened.store.revoke({ receiptId: id, reason: "process_exited" }),
        opened.store.revoke({ receiptId: id, reason: "process_exited" }),
      ]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      if (r1.ok && r2.ok) {
        const flags = [r1.alreadyRevoked, r2.alreadyRevoked].sort();
        expect(flags).toEqual([false, true]);
      }

      const after = await opened.store.verify(makeQuery(id, input));
      expect(after.ok).toBe(false);
      if (!after.ok) {
        expect(after.status).toBe("revoked");
        expect(after.detail).toBe("receipt_revoked");
      }

      const unknown = await opened.store.revoke({ receiptId: "e".repeat(64), reason: "explicit_revocation" });
      expect(unknown.ok).toBe(false);
      if (!unknown.ok) {
        expect(unknown.detail).toBe("missing_receipt");
      }
    });

    it("reconciles exited and PID-reused receipts while keeping still-live receipts valid", async () => {
      const keyPair = makeKeyPair();
      const nowRef = { value: BASE_TIME_MS + 200 };
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
        [4343, makeLiveObservation(4343, 91_000)],
        [4444, makeLiveObservation(4444, 92_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
        nowMs: () => nowRef.value,
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
        signingKeyPair: keyPair,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }

      const inputLive = makeRecordInput(
        { launchId: "launch-live" },
        { nonce: NONCE_1, pid: 4242, startTimeTicks: 90_000 },
      );
      const inputDead = makeRecordInput(
        { launchId: "launch-dead" },
        { nonce: NONCE_2, pid: 4343, startTimeTicks: 91_000 },
      );
      const inputRecycled = makeRecordInput(
        { launchId: "launch-recycled" },
        { nonce: "3".repeat(64), pid: 4444, startTimeTicks: 92_000 },
      );
      const recLive = await opened.store.record(inputLive);
      const recDead = await opened.store.record(inputDead);
      const recRecycled = await opened.store.record(inputRecycled);
      expect(recLive.ok).toBe(true);
      expect(recDead.ok).toBe(true);
      expect(recRecycled.ok).toBe(true);
      if (!recLive.ok || !recDead.ok || !recRecycled.ok) {
        return;
      }

      procTable.delete(4343);
      procTable.set(4444, makeLiveObservation(4444, 93_000));
      nowRef.value += 2_000;

      const reconciled = await opened.store.reconcile();
      expect(reconciled.ok).toBe(true);
      if (reconciled.ok) {
        expect(reconciled.checkedCount).toBe(3);
        expect(reconciled.revokedCount).toBe(2);
        expect(reconciled.revokedReceiptIds).toEqual([
          recDead.receipt.receiptId,
          recRecycled.receipt.receiptId,
        ]);
      }

      const stillLive = await opened.store.verify(makeQuery(recLive.receipt.receiptId, inputLive));
      expect(stillLive.ok).toBe(true);

      const deadAfter = await opened.store.verify(makeQuery(recDead.receipt.receiptId, inputDead));
      expect(deadAfter.ok).toBe(false);
      if (!deadAfter.ok) {
        expect(deadAfter.status).toBe("revoked");
        expect(deadAfter.detail).toBe("receipt_revoked");
      }

      const recycledAfter = await opened.store.verify(
        makeQuery(recRecycled.receipt.receiptId, inputRecycled),
      );
      expect(recycledAfter.ok).toBe(false);
      if (!recycledAfter.ok) {
        expect(recycledAfter.status).toBe("revoked");
        expect(recycledAfter.detail).toBe("receipt_revoked");
        expect(recycledAfter.revoked).toBe(true);
      }

      // Revocation is permanent: restoring the original observation does not revive it.
      procTable.set(4444, makeLiveObservation(4444, 92_000));
      const recycledRestored = await opened.store.verify(
        makeQuery(recRecycled.receipt.receiptId, inputRecycled),
      );
      expect(recycledRestored.ok).toBe(false);
      if (!recycledRestored.ok) {
        expect(recycledRestored.status).toBe("revoked");
        expect(recycledRestored.detail).toBe("receipt_revoked");
      }
    });

    it("observes a real spawned-and-reaped Linux child process and revokes its receipt on exit", async () => {
      if (process.platform !== "linux") {
        return;
      }
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
      try {
        expect(typeof child.pid).toBe("number");
        const childPid = child.pid!;
        const realObs = observeTestLinuxChild(childPid);
        expect(realObs.alive).toBe(true);
        if (!realObs.alive) {
          return;
        }

        const opened = openIncarnationStore(makePolicy(), {
          nowMs: () => BASE_TIME_MS + 200,
          observeProcess: observeTestLinuxChild,
        });
        expect(opened.ok).toBe(true);
        if (!opened.ok) {
          return;
        }

        const input = makeRecordInput(
          { launchId: "launch-real-child" },
          { pid: childPid, startTimeTicks: realObs.startTimeTicks },
        );
        const recorded = await opened.store.record(input);
        expect(recorded.ok).toBe(true);
        if (!recorded.ok) {
          return;
        }

        const liveCheck = await opened.store.verify(makeQuery(recorded.receipt.receiptId, input));
        expect(liveCheck.ok).toBe(true);

        await reapChild(child);
        expect(observeTestLinuxChild(childPid).alive).toBe(false);

        const exitedCheck = await opened.store.verify(makeQuery(recorded.receipt.receiptId, input));
        expect(exitedCheck.ok).toBe(false);
        if (!exitedCheck.ok) {
          expect(exitedCheck.status).toBe("revoked");
          expect(exitedCheck.sessionClass).toBe("background");
          expect(exitedCheck.detail).toBe("process_exited");
          expect(exitedCheck.revoked).toBe(true);
        }
      } finally {
        await reapChild(child);
      }
    });
  });

  describe("EXIT_REVOKES_RECEIPT despite clock failure, and public-only keys", () => {
    it("revokes permanently on reconcile after observed exit even when nowMs throws", async () => {
      const nowRef = { value: BASE_TIME_MS + 200 };
      const clock = { mode: "ok" as "ok" | "throw" | "invalid" };
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
        [4343, makeLiveObservation(4343, 91_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
        nowMs: () => {
          if (clock.mode === "throw") {
            throw new Error("clock boom");
          }
          return clock.mode === "invalid" ? Number.NaN : nowRef.value;
        },
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }
      const inputA = makeRecordInput({}, { nonce: NONCE_1, pid: 4242, startTimeTicks: 90_000 });
      const inputB = makeRecordInput(
        { launchId: "launch-clock-b" },
        { nonce: NONCE_2, pid: 4343, startTimeTicks: 91_000 },
      );
      const recA = await opened.store.record(inputA);
      const recB = await opened.store.record(inputB);
      expect(recA.ok && recB.ok).toBe(true);
      if (!recA.ok || !recB.ok) {
        return;
      }

      procTable.delete(4242);
      procTable.delete(4343);
      clock.mode = "throw";
      const reconciled = await opened.store.reconcile();
      expect(reconciled.ok).toBe(true);
      if (reconciled.ok) {
        expect(reconciled.revokedCount).toBe(2);
        expect(reconciled.revokedReceiptIds).toEqual([
          recA.receipt.receiptId,
          recB.receipt.receiptId,
        ]);
      }

      clock.mode = "ok";
      procTable.set(4242, makeLiveObservation(4242, 90_000));
      const afterA = await opened.store.verify(makeQuery(recA.receipt.receiptId, inputA));
      expect(afterA.ok).toBe(false);
      if (!afterA.ok) {
        expect(afterA.status).toBe("revoked");
        expect(afterA.detail).toBe("receipt_revoked");
      }
    });

    it("revokes permanently on verify after observed exit when nowMs returns an invalid value", async () => {
      const nowRef = { value: BASE_TIME_MS + 200 };
      const clock = { mode: "ok" as "ok" | "throw" | "invalid" };
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
        nowMs: () => {
          if (clock.mode === "throw") {
            throw new Error("clock boom");
          }
          return clock.mode === "invalid" ? Number.NaN : nowRef.value;
        },
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }
      const input = makeRecordInput({}, { nonce: NONCE_1, pid: 4242, startTimeTicks: 90_000 });
      const recorded = await opened.store.record(input);
      expect(recorded.ok).toBe(true);
      if (!recorded.ok) {
        return;
      }

      procTable.delete(4242);
      clock.mode = "invalid";
      const verified = await opened.store.verify(makeQuery(recorded.receipt.receiptId, input));
      expect(verified.ok).toBe(false);
      if (!verified.ok) {
        expect(verified.valid).toBe(false);
        expect(verified.status).toBe("revoked");
        expect(verified.sessionClass).toBe("background");
        expect(verified.detail).toBe("process_exited");
        expect(verified.revoked).toBe(true);
      }

      clock.mode = "throw";
      procTable.set(4242, makeLiveObservation(4242, 90_000));
      const after = await opened.store.verify(makeQuery(recorded.receipt.receiptId, input));
      expect(after.ok).toBe(false);
      if (!after.ok) {
        expect(after.status).toBe("revoked");
        expect(after.detail).toBe("receipt_revoked");
      }
    });

    it("exposes only SPKI public key material, never private signing material", async () => {
      const keyPair = makeKeyPair();
      const expectedSpki = createPublicKey(keyPair.publicKeyPem)
        .export({ type: "spki", format: "pem" })
        .toString();
      const nowRef = { value: BASE_TIME_MS + 200 };
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
        nowMs: () => nowRef.value,
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
        signingKeyPair: { privateKeyPem: keyPair.privateKeyPem, publicKeyPem: keyPair.privateKeyPem },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }
      expect(opened.store.publicKeyPem.startsWith("-----BEGIN PUBLIC KEY-----")).toBe(true);
      expect(opened.store.publicKeyPem).toBe(expectedSpki);
      expect(opened.store.publicKeyPem).not.toContain("PRIVATE");
      expect(opened.store.publicKeyPem).not.toBe(keyPair.privateKeyPem);
      expect("privateKeyPem" in opened.store).toBe(false);
      const exposedValues = Object.values(opened.store).filter((v) => typeof v === "string");
      expect(exposedValues.join("\n")).not.toContain("PRIVATE");

      const input = makeRecordInput({}, { nonce: NONCE_1, pid: 4242, startTimeTicks: 90_000 });
      const recorded = await opened.store.record(input);
      expect(recorded.ok).toBe(true);
      if (!recorded.ok) {
        return;
      }
      expect(verifyLaunchReceiptSignature(recorded.receipt, opened.store.publicKeyPem).ok).toBe(true);
    });
  });

  describe("isolation, key validation, and hostile-input defense", () => {
    it("enforces Linux platform, broker isolation, and valid Ed25519 signing keypairs", () => {
      const darwin = openIncarnationStore(makePolicy({ platform: "darwin" }));
      expect(darwin.ok).toBe(false);
      if (!darwin.ok) {
        expect(darwin.reason).toBe("unsupported_platform");
        expect(darwin.detail).toBe("unsupported_platform");
        expect(darwin.sessionClass).toBe("background");
      }

      const sameUid = openIncarnationStore(makePolicy({ ownerUid: BROKER_UID }));
      expect(sameUid.ok).toBe(false);
      if (!sameUid.ok) {
        expect(sameUid.detail).toBe("insufficient_isolation");
      }

      const unisolated = openIncarnationStore(makePolicy({ brokerIsolated: false }));
      expect(unisolated.ok).toBe(false);
      if (!unisolated.ok) {
        expect(unisolated.detail).toBe("insufficient_isolation");
      }

      const k1 = makeKeyPair();
      const k2 = makeKeyPair();
      const badKeys = openIncarnationStore(makePolicy(), {
        signingKeyPair: { privateKeyPem: k1.privateKeyPem, publicKeyPem: k2.publicKeyPem },
      });
      expect(badKeys.ok).toBe(false);
      if (!badKeys.ok) {
        expect(badKeys.detail).toBe("invalid_keypair");
      }
    });

    it("fails closed without throwing on digest/UID/clock violations and live or revoked proxies", async () => {
      const procTable = new Map<number, HumanIntentProcessObservation>([
        [4242, makeLiveObservation(4242, 90_000)],
      ]);
      const opened = openIncarnationStore(makePolicy(), {
        nowMs: () => BASE_TIME_MS + 200,
        observeProcess: (pid: number) => procTable.get(pid) ?? { alive: false },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }

      const base = makeRecordInput();
      const badDig = await opened.store.record({ ...base, operationDigest: `sha256:${"0".repeat(64)}` });
      expect(badDig.ok).toBe(false);
      if (!badDig.ok) {
        expect(badDig.detail).toBe("digest_mismatch");
      }

      const badUid = await opened.store.record(makeRecordInput({}, { ownerUid: OWNER_UID + 5 }));
      expect(badUid.ok).toBe(false);
      if (!badUid.ok) {
        expect(badUid.detail).toBe("uid_mismatch");
      }

      const rollback = await opened.store.record(makeRecordInput({}, { launchedAtMs: BASE_TIME_MS + 500 }));
      expect(rollback.ok).toBe(false);
      if (!rollback.ok) {
        expect(rollback.detail).toBe("clock_regression");
      }

      const revocable = Proxy.revocable({}, {});
      revocable.revoke();
      expect(openIncarnationStore(revocable.proxy).ok).toBe(false);
      expect(verifyLaunchReceiptSignature(revocable.proxy, opened.store.publicKeyPem).ok).toBe(false);
      expect((await opened.store.record(revocable.proxy)).ok).toBe(false);
      expect((await opened.store.verify(revocable.proxy)).ok).toBe(false);
      expect((await opened.store.revoke(revocable.proxy)).ok).toBe(false);
    });
  });
});
