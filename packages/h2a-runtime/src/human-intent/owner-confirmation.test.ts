import { describe, expect, it, vi } from "vitest";
import { HUMAN_INTENT_SUPPORTED_PLATFORM } from "./broker-peer.js";
import {
  HUMAN_INTENT_CONFIRMATION_DENIAL_DETAILS,
  HUMAN_INTENT_CONFIRMATION_PROMPT_SCHEMA,
  HUMAN_INTENT_CONFIRMATION_REFUSAL_REASONS,
  HUMAN_INTENT_DEFAULT_CONFIRMATION_TIMEOUT_MS,
  HUMAN_INTENT_LINUX_PROTECTED_CHANNEL,
  HUMAN_INTENT_MIN_CONFIRMATION_TIMEOUT_MS,
  HUMAN_INTENT_POLKIT_ACTION_ID,
  HUMAN_INTENT_REPLACEMENT_DISCLOSURE_TEXT,
  HUMAN_INTENT_TRUST_ELIGIBILITY_NOTICE,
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

describe("UNSUPPORTED_OS_BACKGROUND", () => {
  it("UNSUPPORTED_OS_BACKGROUND: resolves non-Linux platforms to background without invoking agent", async () => {
    const operation = makeOperation();
    const expectedDigest = computeHumanIntentOperationDigest(operation);

    for (const platform of ["darwin", "win32", "freebsd", "openbsd", "sunos", ""]) {
      let agentCalls = 0;
      const result = await requestOwnerConfirmation(
        operation,
        makePolicy({ platform }),
        (prompt: HumanIntentConfirmationPrompt) => {
          agentCalls += 1;
          return makeConfirmedResponse(prompt);
        },
        makeDeps(),
      );

      expect(agentCalls, `platform:${platform}`).toBe(0);
      expect(result, `platform:${platform}`).toEqual({
        ok: false,
        confirmed: false,
        sessionClass: "background",
        reason: "unsupported_platform",
        detail: "unsupported_platform",
        operationDigest: expectedDigest,
      });
      expect(Object.isFrozen(result)).toBe(true);
    }
  });

  it("UNSUPPORTED_OS_BACKGROUND: refuses unisolated, same-user, headless, or unknown channels", async () => {
    const operation = makeOperation();
    const expectedDigest = computeHumanIntentOperationDigest(operation);

    const blockedPolicies: readonly {
      readonly name: string;
      readonly patch: Partial<HumanIntentOwnerConfirmationPolicy>;
      readonly expectedDetail: "insufficient_isolation" | "no_graphical_session" | "unprotected_channel";
    }[] = [
      { name: "broker not isolated", patch: { brokerIsolated: false }, expectedDetail: "insufficient_isolation" },
      {
        name: "protected UI not isolated",
        patch: { protectedUiIsolated: false },
        expectedDetail: "insufficient_isolation",
      },
      { name: "same-user broker", patch: { brokerUid: OWNER_UID }, expectedDetail: "insufficient_isolation" },
      {
        name: "same-user auth helper",
        patch: { authAuthorityUid: OWNER_UID },
        expectedDetail: "insufficient_isolation",
      },
      {
        name: "no graphical session",
        patch: { graphicalSessionAvailable: false },
        expectedDetail: "no_graphical_session",
      },
      { name: "unknown channel", patch: { channel: "custom-helper" }, expectedDetail: "unprotected_channel" },
      { name: "empty channel", patch: { channel: "" }, expectedDetail: "unprotected_channel" },
    ];

    for (const testCase of blockedPolicies) {
      let agentCalls = 0;
      const result = await requestOwnerConfirmation(
        operation,
        makePolicy(testCase.patch),
        (prompt: HumanIntentConfirmationPrompt) => {
          agentCalls += 1;
          return makeConfirmedResponse(prompt);
        },
        makeDeps(),
      );

      expect(agentCalls, testCase.name).toBe(0);
      expect(result, testCase.name).toEqual({
        ok: false,
        confirmed: false,
        sessionClass: "background",
        reason: "confirmation_unavailable",
        detail: testCase.expectedDetail,
        operationDigest: expectedDigest,
      });
      expect(Object.isFrozen(result)).toBe(true);
    }
  });
});

describe("LINUX_PROTECTED_CONFIRMATION_CONTRACT", () => {
  it("displays operation, target, repository, runtime, host, trust eligibility, and replacement", async () => {
    expect(HUMAN_INTENT_CONFIRMATION_REFUSAL_REASONS).toEqual([
      "unsupported_platform",
      "confirmation_unavailable",
      "owner_denied",
      "broker_failure",
    ]);
    expect(HUMAN_INTENT_CONFIRMATION_DENIAL_DETAILS).toContain("pty_input_rejected");
    expect(HUMAN_INTENT_CONFIRMATION_DENIAL_DETAILS).toContain("cached_auth_rejected");
    expect(HUMAN_INTENT_CONFIRMATION_DENIAL_DETAILS).toContain("unsupported_platform");
    expect(HUMAN_INTENT_MIN_CONFIRMATION_TIMEOUT_MS).toBe(1_000);

    const runOp = makeOperation({
      operation: "run",
      repositoryBinding: null,
      conversationId: null,
      replacementIntent: "none",
    });
    const runPrompt = buildOwnerConfirmationPrompt(runOp, CHALLENGE_ID);
    expect(Object.isFrozen(runPrompt)).toBe(true);
    expect(Object.isFrozen(runPrompt.display)).toBe(true);
    expect(runPrompt.display.operation).toBe("run");
    expect(runPrompt.display.target).toContain(runOp.sessionSlug);
    expect(runPrompt.display.target).toContain(runOp.canonicalInstance);
    expect(runPrompt.display.repository).toBe("none");
    expect(runPrompt.display.runtime).toBe("claude");
    expect(runPrompt.display.host).toBe("local-native");
    expect(runPrompt.display.trustEligibility).toBe(HUMAN_INTENT_TRUST_ELIGIBILITY_NOTICE);
    expect(runPrompt.display.replacementDisclosure).toBeNull();
    expect(runPrompt.display.summary).toContain("run");
    expect(runPrompt.display.summary).toContain(runOp.sessionSlug);
    expect(runPrompt.display.summary).toContain("claude");
    expect(runPrompt.display.summary).toContain("local-native");
    expect(runPrompt.display.summary).toContain(HUMAN_INTENT_TRUST_ELIGIBILITY_NOTICE);
    expect(runPrompt.display.summary).not.toContain(HUMAN_INTENT_REPLACEMENT_DISCLOSURE_TEXT);

    const replaceResumeOp = makeOperation({
      operation: "resume",
      conversationId: "conv-resume-77",
      resolvedHost: "local-tmux",
      runtimeProfile: "codex",
      replacementIntent: "replace",
    });
    const replaceDigest = computeHumanIntentOperationDigest(replaceResumeOp);
    let capturedPrompt: HumanIntentConfirmationPrompt | undefined;
    const confirmed = await requestOwnerConfirmation(
      replaceResumeOp,
      makePolicy(),
      async (prompt: HumanIntentConfirmationPrompt) => {
        capturedPrompt = prompt;
        return makeConfirmedResponse(prompt);
      },
      makeDeps(),
    );

    expect(confirmed.ok).toBe(true);
    expect(Object.isFrozen(confirmed)).toBe(true);
    if (confirmed.ok) {
      expect(confirmed.confirmed).toBe(true);
      expect(confirmed.operationDigest).toBe(replaceDigest);
      expect(confirmed.challengeId).toBe(CHALLENGE_ID);
      expect(confirmed.channel).toBe(HUMAN_INTENT_LINUX_PROTECTED_CHANNEL);
      expect(confirmed.authenticatedUid).toBe(OWNER_UID);
      expect(confirmed.confirmedAtMs).toBe(BASE_TIME_MS + 250);
      expect(confirmed.prompt).toEqual(capturedPrompt);
      expect(confirmed.prompt.display.operation).toBe("resume");
      expect(confirmed.prompt.display.target).toContain("conv-resume-77");
      expect(confirmed.prompt.display.repository).toBe(replaceResumeOp.repositoryBinding);
      expect(confirmed.prompt.display.runtime).toBe("codex");
      expect(confirmed.prompt.display.host).toBe("local-tmux");
      expect(confirmed.prompt.display.replacementDisclosure).toBe(HUMAN_INTENT_REPLACEMENT_DISCLOSURE_TEXT);
      expect(confirmed.prompt.display.summary).toContain(HUMAN_INTENT_REPLACEMENT_DISCLOSURE_TEXT);
    }

    // Default deps generate fresh unique 256-bit challenges without caller injection.
    const seenChallenges = new Set<string>();
    for (let i = 0; i < 2; i += 1) {
      const res = await requestOwnerConfirmation(runOp, makePolicy(), (prompt: HumanIntentConfirmationPrompt) => {
        seenChallenges.add(prompt.challengeId);
        return makeConfirmedResponse(prompt, { confirmedAtMs: Date.now() });
      });
      expect(res.ok).toBe(true);
    }
    expect(seenChallenges.size).toBe(2);
    for (const id of seenChallenges) {
      expect(id).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("maps owner denial, timeout, unavailability, binding mismatch, and UID mismatch without retries", async () => {
    const operation = makeOperation();
    const expectedDigest = computeHumanIntentOperationDigest(operation);
    const otherDigest = computeHumanIntentOperationDigest(makeOperation({ launchId: "launch-other" }));
    const otherChallenge = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

    const responseCases: readonly {
      readonly name: string;
      readonly build: (p: HumanIntentConfirmationPrompt) => unknown;
      readonly expectedReason: "owner_denied" | "confirmation_unavailable" | "broker_failure";
      readonly expectedDetail: "owner_denied" | "confirmation_timeout" | "agent_unavailable" | "binding_mismatch"
        | "uid_mismatch" | "unprotected_channel";
    }[] = [
      {
        name: "owner denied",
        build: (p) => ({ status: "denied", challengeId: p.challengeId, operationDigest: p.operationDigest }),
        expectedReason: "owner_denied",
        expectedDetail: "owner_denied",
      },
      {
        name: "prompt timed out",
        build: (p) => ({ status: "timed_out", challengeId: p.challengeId, operationDigest: p.operationDigest }),
        expectedReason: "owner_denied",
        expectedDetail: "confirmation_timeout",
      },
      {
        name: "agent unavailable",
        build: (p) => ({ status: "unavailable", challengeId: p.challengeId, operationDigest: p.operationDigest }),
        expectedReason: "confirmation_unavailable",
        expectedDetail: "agent_unavailable",
      },
      {
        name: "confirmed wrong digest",
        build: (p) => makeConfirmedResponse(p, { operationDigest: otherDigest }),
        expectedReason: "broker_failure",
        expectedDetail: "binding_mismatch",
      },
      {
        name: "confirmed wrong challengeId",
        build: (p) => makeConfirmedResponse(p, { challengeId: otherChallenge }),
        expectedReason: "broker_failure",
        expectedDetail: "binding_mismatch",
      },
      {
        name: "denied wrong challengeId",
        build: (p) => ({ status: "denied", challengeId: otherChallenge, operationDigest: p.operationDigest }),
        expectedReason: "broker_failure",
        expectedDetail: "binding_mismatch",
      },
      {
        name: "wrong authenticatedUid",
        build: (p) => makeConfirmedResponse(p, { authenticatedUid: 2000 }),
        expectedReason: "broker_failure",
        expectedDetail: "uid_mismatch",
      },
      {
        name: "unrecognized channel in response",
        build: (p) => makeConfirmedResponse(p, { channel: "x11-zenity" }),
        expectedReason: "confirmation_unavailable",
        expectedDetail: "unprotected_channel",
      },
    ];

    for (const testCase of responseCases) {
      let agentCalls = 0;
      const res = await requestOwnerConfirmation(
        operation,
        makePolicy(),
        (prompt: HumanIntentConfirmationPrompt) => {
          agentCalls += 1;
          return testCase.build(prompt);
        },
        makeDeps(),
      );

      expect(agentCalls, testCase.name).toBe(1);
      expect(res, testCase.name).toEqual({
        ok: false,
        confirmed: false,
        sessionClass: "background",
        reason: testCase.expectedReason,
        detail: testCase.expectedDetail,
        operationDigest: expectedDigest,
      });
    }
  });

  it("refuses incomplete H1 resumes, hostile inputs, throwing agents, and revoked proxies safely", async () => {
    const operation = makeOperation();
    const expectedDigest = computeHumanIntentOperationDigest(operation);
    const policy = makePolicy();

    const { sessionSlug: _s, ...missingSlug } = operation;
    for (const badOp of [
      missingSlug,
      makeOperation({ operation: "resume", conversationId: null }),
      makeOperation({ operation: "resume", conversationId: "conv-1", repositoryBinding: null }),
      null,
      undefined,
    ]) {
      let agentCalls = 0;
      const res = await requestOwnerConfirmation(
        badOp,
        policy,
        (p: HumanIntentConfirmationPrompt) => {
          agentCalls += 1;
          return makeConfirmedResponse(p);
        },
        makeDeps(),
      );
      expect(agentCalls).toBe(0);
      expect(res).toEqual({
        ok: false,
        confirmed: false,
        sessionClass: "background",
        reason: "broker_failure",
        detail: "invalid_request",
        operationDigest: null,
      });
    }

    expect(() => buildOwnerConfirmationPrompt(operation, "not-hex")).toThrow(RangeError);
    expect(() => buildOwnerConfirmationPrompt(operation, CHALLENGE_ID, 500)).toThrow(RangeError);
    expect(() => buildOwnerConfirmationPrompt(operation, CHALLENGE_ID, 60_001)).toThrow(RangeError);
    expect(() => buildOwnerConfirmationPrompt(missingSlug, CHALLENGE_ID)).toThrow(RangeError);

    const revOp = Proxy.revocable(operation, {});
    revOp.revoke();
    const revPolicy = Proxy.revocable(policy, {});
    revPolicy.revoke();
    const revDeps = Proxy.revocable(makeDeps(), {});
    revDeps.revoke();
    const revResp = Proxy.revocable(makeConfirmedResponse(buildOwnerConfirmationPrompt(operation, CHALLENGE_ID)), {});
    revResp.revoke();

    const respGetter = makeConfirmedResponse(buildOwnerConfirmationPrompt(operation, CHALLENGE_ID));
    Object.defineProperty(respGetter, "usedCachedAuth", {
      enumerable: true,
      configurable: true,
      get: () => {
        throw new Error("getter must not run");
      },
    });
    const respProto = Object.assign(
      Object.create(null) as Record<string, unknown>,
      makeConfirmedResponse(buildOwnerConfirmationPrompt(operation, CHALLENGE_ID)),
    );
    Object.defineProperty(respProto, "__proto__", { enumerable: true, value: { polluted: true } });

    expect(await requestOwnerConfirmation(revOp.proxy, policy, () => null, makeDeps())).toEqual({
      ok: false,
      confirmed: false,
      sessionClass: "background",
      reason: "broker_failure",
      detail: "invalid_request",
      operationDigest: null,
    });

    for (const badPolicy of [
      null,
      revPolicy.proxy,
      makePolicy({ timeoutMs: 500 }),
      makePolicy({ timeoutMs: 60_001 }),
      { ...policy, extra: true },
    ]) {
      const res = await requestOwnerConfirmation(operation, badPolicy, () => null, makeDeps());
      expect(res).toEqual({
        ok: false,
        confirmed: false,
        sessionClass: "background",
        reason: "broker_failure",
        detail: "invalid_request",
        operationDigest: expectedDigest,
      });
    }

    for (const badDeps of [
      revDeps.proxy,
      { extra: 1 },
      { nowMs: () => -1, createChallengeId: () => CHALLENGE_ID },
      { nowMs: () => BASE_TIME_MS, createChallengeId: () => "short" },
      {
        nowMs: () => {
          throw new Error("clock boom");
        },
        createChallengeId: () => CHALLENGE_ID,
      },
    ]) {
      const res = await requestOwnerConfirmation(operation, policy, () => null, badDeps);
      expect(res).toEqual({
        ok: false,
        confirmed: false,
        sessionClass: "background",
        reason: "broker_failure",
        detail: "invalid_request",
        operationDigest: expectedDigest,
      });
    }

    const hostileResponses: readonly unknown[] = [
      null,
      undefined,
      "confirmed",
      [],
      revResp.proxy,
      respGetter,
      respProto,
      { ...makeConfirmedResponse(buildOwnerConfirmationPrompt(operation, CHALLENGE_ID)), extra: 1 },
      { ...makeConfirmedResponse(buildOwnerConfirmationPrompt(operation, CHALLENGE_ID)), [Symbol("x")]: 1 },
      { status: "approved", challengeId: CHALLENGE_ID, operationDigest: expectedDigest },
    ];
    for (const hostile of hostileResponses) {
      const res = await requestOwnerConfirmation(operation, policy, () => hostile, makeDeps());
      expect(res).toEqual({
        ok: false,
        confirmed: false,
        sessionClass: "background",
        reason: "broker_failure",
        detail: "agent_error",
        operationDigest: expectedDigest,
      });
    }

    const threw = await requestOwnerConfirmation(
      operation,
      policy,
      () => {
        throw new Error("polkit D-Bus failed");
      },
      makeDeps(),
    );
    expect(threw).toEqual({
      ok: false,
      confirmed: false,
      sessionClass: "background",
      reason: "broker_failure",
      detail: "agent_error",
      operationDigest: expectedDigest,
    });

    const rejected = await requestOwnerConfirmation(
      operation,
      policy,
      async () => Promise.reject(new Error("agent disconnected")),
      makeDeps(),
    );
    expect(rejected).toEqual({
      ok: false,
      confirmed: false,
      sessionClass: "background",
      reason: "broker_failure",
      detail: "agent_error",
      operationDigest: expectedDigest,
    });
  });
});

describe("BROKER_SIDE_CONFIRMATION_DEADLINE", () => {
  it("resolves a never-resolving agent to background at the broker deadline", async () => {
    vi.useFakeTimers();
    try {
      const operation = makeOperation();
      const expectedDigest = computeHumanIntentOperationDigest(operation);
      let agentCalls = 0;
      const pending = requestOwnerConfirmation(operation, makePolicy({ timeoutMs: 1_000 }), () => {
        agentCalls += 1;
        return new Promise<unknown>(() => undefined);
      }, makeDeps());
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await pending;
      expect(agentCalls).toBe(1);
      expect(result).toEqual({
        ok: false,
        confirmed: false,
        sessionClass: "background",
        reason: "owner_denied",
        detail: "confirmation_timeout",
        operationDigest: expectedDigest,
      });
      expect(Object.isFrozen(result)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a late agent result arriving after the broker deadline", async () => {
    vi.useFakeTimers();
    try {
      const operation = makeOperation();
      const expectedDigest = computeHumanIntentOperationDigest(operation);
      let agentCalls = 0;
      const agent = async (prompt: HumanIntentConfirmationPrompt) => {
        agentCalls += 1;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 5_000);
        });
        return makeConfirmedResponse(prompt);
      };
      const pending = requestOwnerConfirmation(operation, makePolicy({ timeoutMs: 1_000 }), agent, makeDeps());
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await pending;
      expect(agentCalls).toBe(1);
      expect(result).toEqual({
        ok: false,
        confirmed: false,
        sessionClass: "background",
        reason: "owner_denied",
        detail: "confirmation_timeout",
        operationDigest: expectedDigest,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(agentCalls).toBe(1);
      expect(await pending).toEqual(result);
    } finally {
      vi.useRealTimers();
    }
  });
});
