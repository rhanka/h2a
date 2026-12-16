import { describe, expect, it } from "vitest";
import { HUMAN_INTENT_SUPPORTED_PLATFORM } from "./broker-peer.js";
import {
  HUMAN_INTENT_CONFIRMATION_PROMPT_SCHEMA,
  HUMAN_INTENT_DEFAULT_CONFIRMATION_TIMEOUT_MS,
  HUMAN_INTENT_LINUX_PROTECTED_CHANNEL,
  HUMAN_INTENT_POLKIT_ACTION_ID,
  buildOwnerConfirmationPrompt,
  requestOwnerConfirmation,
  type HumanIntentConfirmationAgentResponse,
  type HumanIntentConfirmationPrompt,
  type HumanIntentOwnerConfirmationDeps,
  type HumanIntentOwnerConfirmationPolicy,
} from "./owner-confirmation.js";
import {
  HUMAN_INTENT_OPERATION_SCHEMA,
  computeHumanIntentOperationDigest,
  digestEffectiveArgs,
  type HumanIntentOperationRecord,
} from "./operation.js";

const OWNER_UID = 1000;
const BROKER_UID = 998;
const POLKIT_UID = 0;
const CHALLENGE_ID = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const BASE_TIME_MS = 1_750_000_000_000;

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

function makePolicy(overrides: Partial<HumanIntentOwnerConfirmationPolicy> = {}): HumanIntentOwnerConfirmationPolicy {
  return {
    platform: HUMAN_INTENT_SUPPORTED_PLATFORM,
    brokerIsolated: true,
    brokerUid: BROKER_UID,
    ownerUid: OWNER_UID,
    authAuthorityUid: POLKIT_UID,
    protectedUiIsolated: true,
    channel: HUMAN_INTENT_LINUX_PROTECTED_CHANNEL,
    graphicalSessionAvailable: true,
    timeoutMs: HUMAN_INTENT_DEFAULT_CONFIRMATION_TIMEOUT_MS,
    ...overrides,
  };
}

function makeDeps(times: readonly number[] = [BASE_TIME_MS, BASE_TIME_MS + 500]): HumanIntentOwnerConfirmationDeps {
  let idx = 0;
  return {
    nowMs: () => {
      const value = times[Math.min(idx, times.length - 1)]!;
      idx += 1;
      return value;
    },
    createChallengeId: () => CHALLENGE_ID,
  };
}

function makeConfirmedResponse(
  prompt: HumanIntentConfirmationPrompt,
  overrides: Partial<Extract<HumanIntentConfirmationAgentResponse, { status: "confirmed" }>> = {},
): HumanIntentConfirmationAgentResponse {
  return {
    status: "confirmed",
    challengeId: prompt.challengeId,
    operationDigest: prompt.operationDigest,
    channel: HUMAN_INTENT_LINUX_PROTECTED_CHANNEL,
    protectedUi: true,
    independentOfTerminal: true,
    freshInteraction: true,
    usedCachedAuth: false,
    usedKeyring: false,
    authenticatedUid: OWNER_UID,
    confirmedAtMs: BASE_TIME_MS + 250,
    ...overrides,
  };
}

describe("PTY_INPUT_CANNOT_CONFIRM", () => {
  it("PTY_INPUT_CANNOT_CONFIRM: refuses terminal/PTY channels before invoking any confirmation agent", async () => {
    const operation = makeOperation();
    const expectedDigest = computeHumanIntentOperationDigest(operation);
    const terminalChannels = ["pty", "tty", "stdin", "terminal", "native-terminal", "tmux-pane"] as const;

    for (const channel of terminalChannels) {
      let agentCalls = 0;
      const result = await requestOwnerConfirmation(
        operation,
        makePolicy({ channel }),
        (prompt: HumanIntentConfirmationPrompt) => {
          agentCalls += 1;
          return makeConfirmedResponse(prompt, { channel });
        },
        makeDeps(),
      );

      expect(agentCalls, `channel:${channel}`).toBe(0);
      expect(result, `channel:${channel}`).toEqual({
        ok: false,
        confirmed: false,
        sessionClass: "background",
        reason: "confirmation_unavailable",
        detail: "pty_input_rejected",
        operationDigest: expectedDigest,
      });
      expect(Object.isFrozen(result)).toBe(true);
    }
  });

  it("PTY_INPUT_CANNOT_CONFIRM: rejects confirmations backed by PTY, terminal stream, or unprotected UI", async () => {
    const operation = makeOperation();
    const expectedDigest = computeHumanIntentOperationDigest(operation);

    const prompt = buildOwnerConfirmationPrompt(operation, CHALLENGE_ID);
    expect(prompt.schema).toBe(HUMAN_INTENT_CONFIRMATION_PROMPT_SCHEMA);
    expect(prompt.actionId).toBe(HUMAN_INTENT_POLKIT_ACTION_ID);
    expect(prompt.channel).toBe(HUMAN_INTENT_LINUX_PROTECTED_CHANNEL);
    expect(prompt.allowTerminalFallback).toBe(false);
    expect(prompt.requireFreshInteraction).toBe(true);

    const ptyDowngrades: readonly Partial<Extract<HumanIntentConfirmationAgentResponse, { status: "confirmed" }>>[] = [
      { channel: "pty" },
      { channel: "tty" },
      { channel: "stdin" },
      { channel: "terminal" },
      { channel: "native-terminal" },
      { channel: "tmux-pane" },
      { independentOfTerminal: false },
      { protectedUi: false },
    ];

    for (const downgrade of ptyDowngrades) {
      let agentCalls = 0;
      const result = await requestOwnerConfirmation(
        operation,
        makePolicy(),
        (seenPrompt: HumanIntentConfirmationPrompt) => {
          agentCalls += 1;
          expect(seenPrompt.allowTerminalFallback).toBe(false);
          return makeConfirmedResponse(seenPrompt, downgrade);
        },
        makeDeps(),
      );

      expect(agentCalls).toBe(1);
      expect(result).toEqual({
        ok: false,
        confirmed: false,
        sessionClass: "background",
        reason: "confirmation_unavailable",
        detail: "pty_input_rejected",
        operationDigest: expectedDigest,
      });
      expect(Object.isFrozen(result)).toBe(true);
    }
  });
});

describe("CACHED_AUTH_INSUFFICIENT", () => {
  it("CACHED_AUTH_INSUFFICIENT: refuses keyring/cached channels before invoking the OS agent", async () => {
    const operation = makeOperation();
    const expectedDigest = computeHumanIntentOperationDigest(operation);

    for (const channel of ["keyring", "secret-service", "keychain"] as const) {
      let agentCalls = 0;
      const result = await requestOwnerConfirmation(
        operation,
        makePolicy({ channel }),
        (prompt: HumanIntentConfirmationPrompt) => {
          agentCalls += 1;
          return makeConfirmedResponse(prompt, { channel, usedKeyring: true });
        },
        makeDeps(),
      );

      expect(agentCalls, `channel:${channel}`).toBe(0);
      expect(result, `channel:${channel}`).toEqual({
        ok: false,
        confirmed: false,
        sessionClass: "background",
        reason: "confirmation_unavailable",
        detail: "keyring_auth_rejected",
        operationDigest: expectedDigest,
      });
      expect(Object.isFrozen(result)).toBe(true);
    }
  });

  it("CACHED_AUTH_INSUFFICIENT: rejects cached, non-fresh, keyring, stale, and timed-out confirmations", async () => {
    const operation = makeOperation();
    const expectedDigest = computeHumanIntentOperationDigest(operation);

    const prompt = buildOwnerConfirmationPrompt(operation, CHALLENGE_ID);
    expect(prompt.requireFreshInteraction).toBe(true);
    expect(prompt.allowCachedAuth).toBe(false);
    expect(prompt.allowKeyringFallback).toBe(false);

    const cachedCases: readonly {
      readonly name: string;
      readonly patch: Partial<Extract<HumanIntentConfirmationAgentResponse, { status: "confirmed" }>>;
      readonly times?: readonly number[];
      readonly expectedReason: "confirmation_unavailable" | "owner_denied";
      readonly expectedDetail: "cached_auth_rejected" | "keyring_auth_rejected" | "stale_confirmation"
        | "confirmation_timeout";
    }[] = [
      {
        name: "polkit keep / cached auth",
        patch: { usedCachedAuth: true },
        expectedReason: "confirmation_unavailable",
        expectedDetail: "cached_auth_rejected",
      },
      {
        name: "missing fresh interaction",
        patch: { freshInteraction: false },
        expectedReason: "confirmation_unavailable",
        expectedDetail: "cached_auth_rejected",
      },
      {
        name: "keyring lookup without fresh auth",
        patch: { usedKeyring: true },
        expectedReason: "confirmation_unavailable",
        expectedDetail: "keyring_auth_rejected",
      },
      {
        name: "keyring channel returned",
        patch: { channel: "keyring" },
        expectedReason: "confirmation_unavailable",
        expectedDetail: "keyring_auth_rejected",
      },
      {
        name: "pre-prompt cached timestamp",
        patch: { confirmedAtMs: BASE_TIME_MS - 1 },
        expectedReason: "confirmation_unavailable",
        expectedDetail: "stale_confirmation",
      },
      {
        name: "future-dated forged timestamp",
        patch: { confirmedAtMs: BASE_TIME_MS + 1_000 },
        times: [BASE_TIME_MS, BASE_TIME_MS + 500],
        expectedReason: "confirmation_unavailable",
        expectedDetail: "stale_confirmation",
      },
      {
        name: "clock moved backwards during confirmation",
        patch: { confirmedAtMs: BASE_TIME_MS },
        times: [BASE_TIME_MS, BASE_TIME_MS - 10],
        expectedReason: "confirmation_unavailable",
        expectedDetail: "stale_confirmation",
      },
      {
        name: "confirmation exceeded timeout window",
        patch: { confirmedAtMs: BASE_TIME_MS + HUMAN_INTENT_DEFAULT_CONFIRMATION_TIMEOUT_MS + 1 },
        times: [BASE_TIME_MS, BASE_TIME_MS + HUMAN_INTENT_DEFAULT_CONFIRMATION_TIMEOUT_MS + 1],
        expectedReason: "owner_denied",
        expectedDetail: "confirmation_timeout",
      },
    ];

    for (const testCase of cachedCases) {
      let agentCalls = 0;
      const result = await requestOwnerConfirmation(
        operation,
        makePolicy(),
        (seenPrompt: HumanIntentConfirmationPrompt) => {
          agentCalls += 1;
          expect(seenPrompt.allowCachedAuth).toBe(false);
          expect(seenPrompt.allowKeyringFallback).toBe(false);
          return makeConfirmedResponse(seenPrompt, testCase.patch);
        },
        makeDeps(testCase.times),
      );

      expect(agentCalls, testCase.name).toBe(1);
      expect(result, testCase.name).toEqual({
        ok: false,
        confirmed: false,
        sessionClass: "background",
        reason: testCase.expectedReason,
        detail: testCase.expectedDetail,
        operationDigest: expectedDigest,
      });
      expect(Object.isFrozen(result)).toBe(true);
    }
  });
});
