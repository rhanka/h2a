import { describe, expect, it } from "vitest";
import {
  HUMAN_INTENT_BROKER_EXPIRY_REASON,
  HUMAN_INTENT_BROKER_PROTOCOL_VERSION,
  HUMAN_INTENT_BROKER_REFUSAL_REASONS,
  HUMAN_INTENT_BROKER_REQUEST_SCHEMA,
  HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
  HUMAN_INTENT_BROKER_RESPONSE_STATUSES,
  HUMAN_INTENT_MAX_AUTH_TTL_MS,
  HUMAN_INTENT_PROTOCOL_ERROR_REASONS,
  createBrokerApprovedResponse,
  createBrokerExpiredResponse,
  createBrokerRefusedResponse,
  createBrokerRequest,
  parseBrokerRequest,
  parseBrokerResponse,
  serializeBrokerRequest,
  serializeBrokerResponse,
} from "./broker-protocol.js";
import {
  HUMAN_INTENT_OPERATION_SCHEMA,
  computeHumanIntentOperationDigest,
  digestEffectiveArgs,
  type HumanIntentOperationRecord,
} from "./operation.js";

const SAMPLE_NONCE = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const ISSUED_AT_MS = 1_750_000_000_000;
const EXPIRES_AT_MS = ISSUED_AT_MS + HUMAN_INTENT_MAX_AUTH_TTL_MS;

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

function makeRawRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const operation = makeOperation();
  return {
    schema: HUMAN_INTENT_BROKER_REQUEST_SCHEMA,
    version: HUMAN_INTENT_BROKER_PROTOCOL_VERSION,
    operation,
    operationDigest: computeHumanIntentOperationDigest(operation),
    ...overrides,
  };
}

function makeRawApproved(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const operationDigest = computeHumanIntentOperationDigest(makeOperation());
  return {
    schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
    version: HUMAN_INTENT_BROKER_PROTOCOL_VERSION,
    status: "approved",
    operationDigest,
    nonce: SAMPLE_NONCE,
    issuedAtMs: ISSUED_AT_MS,
    expiresAtMs: EXPIRES_AT_MS,
    ...overrides,
  };
}

function makeRawRefused(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const operationDigest = computeHumanIntentOperationDigest(makeOperation());
  return {
    schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
    version: HUMAN_INTENT_BROKER_PROTOCOL_VERSION,
    status: "refused",
    operationDigest,
    reason: "owner_denied",
    ...overrides,
  };
}

function makeRawExpired(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const operationDigest = computeHumanIntentOperationDigest(makeOperation());
  return {
    schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
    version: HUMAN_INTENT_BROKER_PROTOCOL_VERSION,
    status: "expired",
    operationDigest,
    reason: HUMAN_INTENT_BROKER_EXPIRY_REASON,
    expiredAtMs: EXPIRES_AT_MS,
    ...overrides,
  };
}

describe("UNKNOWN_VERSION_REFUSED", () => {
  it("UNKNOWN_VERSION_REFUSED: refuses unknown, invalid, or missing version and schema on requests", () => {
    const base = makeRawRequest();
    const { version: _v, ...withoutVersion } = base;
    const { schema: _s, ...withoutSchema } = base;
    const { schema: _opS, ...opWithoutSchema } = makeOperation();

    const badRequests: readonly unknown[] = [
      withoutVersion,
      withoutSchema,
      { ...base, version: 0 },
      { ...base, version: 2 },
      { ...base, version: -1 },
      { ...base, version: 1.5 },
      { ...base, version: Number.NaN },
      { ...base, version: "1" },
      { ...base, version: true },
      { ...base, version: null },
      { ...base, version: undefined },
      { ...base, version: 2, approved: true },
      { ...base, schema: "h2a.human-intent.broker-request.v2" },
      { ...base, schema: "h2a.human-intent.broker-request.v0" },
      { ...base, schema: "" },
      { ...base, schema: null },
      { ...base, schema: 1 },
      { ...base, operation: { ...makeOperation(), schema: "h2a.human-intent.operation.v2" } },
      { ...base, operation: opWithoutSchema },
    ];

    for (const candidate of badRequests) {
      const parsed = parseBrokerRequest(candidate);
      expect(parsed).toEqual({ ok: false, reason: "unknown_version" });
      expect(Object.isFrozen(parsed)).toBe(true);
      expect(() => serializeBrokerRequest(candidate)).toThrow(RangeError);
    }
  });

  it("UNKNOWN_VERSION_REFUSED: refuses unknown, invalid, or missing version and schema on responses", () => {
    const bases = [makeRawApproved(), makeRawRefused(), makeRawExpired()];

    for (const base of bases) {
      const { version: _v, ...withoutVersion } = base;
      const { schema: _s, ...withoutSchema } = base;

      const badResponses: readonly unknown[] = [
        withoutVersion,
        withoutSchema,
        { ...base, version: 0 },
        { ...base, version: 2 },
        { ...base, version: 1.1 },
        { ...base, version: "1" },
        { ...base, version: null },
        { ...base, version: undefined },
        { ...base, schema: "h2a.human-intent.broker-response.v2" },
        { ...base, schema: HUMAN_INTENT_BROKER_REQUEST_SCHEMA },
        { ...base, schema: "" },
        { ...base, schema: null },
      ];

      for (const candidate of badResponses) {
        const parsed = parseBrokerResponse(candidate);
        expect(parsed).toEqual({ ok: false, reason: "unknown_version" });
        expect(Object.isFrozen(parsed)).toBe(true);
        expect(() => serializeBrokerResponse(candidate)).toThrow(RangeError);
      }
    }
  });
});

describe("CALLER_SUPPLIED_APPROVAL_REFUSED", () => {
  it("CALLER_SUPPLIED_APPROVAL_REFUSED: refuses any approval, decision, grant, nonce, or expiry on requests", () => {
    const base = makeRawRequest();
    const approvalKeys = [
      "approval",
      "approved",
      "authorization",
      "authorized",
      "confirmation",
      "confirmed",
      "decision",
      "expiredAtMs",
      "expiresAtMs",
      "expiry",
      "grant",
      "granted",
      "issuedAtMs",
      "nonce",
      "outcome",
      "ownerConfirmed",
      "preApproved",
      "proof",
      "reason",
      "receipt",
      "sessionClass",
      "signature",
      "status",
      "token",
    ] as const;

    for (const key of approvalKeys) {
      const topLevel = parseBrokerRequest({ ...base, [key]: true });
      expect(topLevel, `top:${key}`).toEqual({ ok: false, reason: "caller_supplied_approval" });
      expect(Object.isFrozen(topLevel)).toBe(true);

      const nested = parseBrokerRequest({
        ...base,
        operation: { ...makeOperation(), [key]: true },
      });
      expect(nested, `nested:${key}`).toEqual({ ok: false, reason: "caller_supplied_approval" });
      expect(Object.isFrozen(nested)).toBe(true);
    }

    for (const responseAsRequest of [makeRawApproved(), makeRawRefused(), makeRawExpired()]) {
      const parsed = parseBrokerRequest(responseAsRequest);
      expect(parsed).toEqual({ ok: false, reason: "caller_supplied_approval" });
      expect(Object.isFrozen(parsed)).toBe(true);
    }

    const withGetterApproval = { ...base };
    Object.defineProperty(withGetterApproval, "approved", {
      enumerable: true,
      configurable: true,
      get: () => {
        throw new Error("approval getter must not run");
      },
    });
    expect(parseBrokerRequest(withGetterApproval)).toEqual({
      ok: false,
      reason: "caller_supplied_approval",
    });

    const withHiddenApproval = { ...base };
    Object.defineProperty(withHiddenApproval, "authorization", {
      enumerable: false,
      value: { status: "approved" },
    });
    expect(parseBrokerRequest(withHiddenApproval)).toEqual({
      ok: false,
      reason: "caller_supplied_approval",
    });

    expect(() => createBrokerRequest({ ...makeOperation(), approved: true })).toThrow(RangeError);
  });

  it("CALLER_SUPPLIED_APPROVAL_REFUSED: refuses arbitrary unknown keys on closed request and response schemas", () => {
    expect(parseBrokerRequest({ ...makeRawRequest(), extraField: "nope" })).toEqual({
      ok: false,
      reason: "unknown_field",
    });
    expect(parseBrokerResponse({ ...makeRawApproved(), reason: "owner_denied" })).toEqual({
      ok: false,
      reason: "unknown_field",
    });
    expect(parseBrokerResponse({ ...makeRawApproved(), extra: 1 })).toEqual({
      ok: false,
      reason: "unknown_field",
    });
    expect(parseBrokerResponse({ ...makeRawRefused(), nonce: SAMPLE_NONCE })).toEqual({
      ok: false,
      reason: "unknown_field",
    });
    expect(parseBrokerResponse({ ...makeRawExpired(), nonce: SAMPLE_NONCE })).toEqual({
      ok: false,
      reason: "unknown_field",
    });
  });
});

describe("CLOSED_CONTRACT_AND_BINDING", () => {
  it("creates, validates, freezes, and deterministically serializes run and resume requests", () => {
    expect(HUMAN_INTENT_BROKER_RESPONSE_STATUSES).toEqual(["approved", "refused", "expired"]);
    expect(HUMAN_INTENT_PROTOCOL_ERROR_REASONS).toContain("unknown_version");
    expect(HUMAN_INTENT_PROTOCOL_ERROR_REASONS).toContain("caller_supplied_approval");
    expect(HUMAN_INTENT_MAX_AUTH_TTL_MS).toBe(60_000);

    const runOp = makeOperation({ operation: "run", conversationId: null });
    const resumeOp = makeOperation({ operation: "resume", conversationId: "conv-0001" });

    const runReq = createBrokerRequest(runOp);
    const resumeReq = createBrokerRequest(resumeOp);
    expect(runReq.operationDigest).not.toBe(resumeReq.operationDigest);
    expect(Object.isFrozen(runReq)).toBe(true);
    expect(Object.isFrozen(runReq.operation)).toBe(true);

    const reversedKeys = {
      operationDigest: runReq.operationDigest,
      operation: runOp,
      version: HUMAN_INTENT_BROKER_PROTOCOL_VERSION,
      schema: HUMAN_INTENT_BROKER_REQUEST_SCHEMA,
    };
    const parsed = parseBrokerRequest(reversedKeys);
    expect(parsed).toEqual({ ok: true, value: runReq });
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(serializeBrokerRequest(reversedKeys)).toBe(serializeBrokerRequest(runReq));

    const crossOpRequest = {
      schema: HUMAN_INTENT_BROKER_REQUEST_SCHEMA,
      version: HUMAN_INTENT_BROKER_PROTOCOL_VERSION,
      operation: runOp,
      operationDigest: resumeReq.operationDigest,
    };
    expect(parseBrokerRequest(crossOpRequest)).toEqual({
      ok: false,
      reason: "digest_mismatch",
    });
  });

  it("validates approved, refused, and expired responses, TTL bounds, nonce format, and digest binding", () => {
    const runDigest = computeHumanIntentOperationDigest(makeOperation({ operation: "run" }));
    const resumeDigest = computeHumanIntentOperationDigest(
      makeOperation({ operation: "resume", conversationId: "conv-0001" }),
    );

    const approved = createBrokerApprovedResponse(runDigest, SAMPLE_NONCE, ISSUED_AT_MS, EXPIRES_AT_MS);
    expect(Object.isFrozen(approved)).toBe(true);
    expect(parseBrokerResponse(approved, runDigest)).toEqual({ ok: true, value: approved });
    expect(parseBrokerResponse(approved, resumeDigest)).toEqual({ ok: false, reason: "digest_mismatch" });

    const reversedApproved = {
      expiresAtMs: EXPIRES_AT_MS,
      issuedAtMs: ISSUED_AT_MS,
      nonce: SAMPLE_NONCE,
      operationDigest: runDigest,
      status: "approved",
      version: HUMAN_INTENT_BROKER_PROTOCOL_VERSION,
      schema: HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
    };
    expect(serializeBrokerResponse(reversedApproved)).toBe(serializeBrokerResponse(approved));

    for (const reason of HUMAN_INTENT_BROKER_REFUSAL_REASONS) {
      const withDigest = createBrokerRefusedResponse(reason, runDigest);
      expect(parseBrokerResponse(withDigest, runDigest)).toEqual({ ok: true, value: withDigest });
      expect(parseBrokerResponse(withDigest, resumeDigest)).toEqual({
        ok: false,
        reason: "digest_mismatch",
      });

      const withoutDigest = createBrokerRefusedResponse(reason, null);
      expect(parseBrokerResponse(withoutDigest, runDigest)).toEqual({ ok: true, value: withoutDigest });
    }

    const expired = createBrokerExpiredResponse(runDigest, EXPIRES_AT_MS);
    expect(Object.isFrozen(expired)).toBe(true);
    expect(parseBrokerResponse(expired, runDigest)).toEqual({ ok: true, value: expired });
    expect(parseBrokerResponse(expired, resumeDigest)).toEqual({ ok: false, reason: "digest_mismatch" });

    for (const badNonce of ["", "abcd", "0".repeat(63), "0".repeat(65), "A".repeat(64), "g".repeat(64)]) {
      expect(parseBrokerResponse(makeRawApproved({ nonce: badNonce }))).toEqual({
        ok: false,
        reason: "invalid_nonce",
      });
    }

    const badExpiries: readonly Record<string, unknown>[] = [
      makeRawApproved({ issuedAtMs: ISSUED_AT_MS, expiresAtMs: ISSUED_AT_MS }),
      makeRawApproved({ issuedAtMs: ISSUED_AT_MS, expiresAtMs: ISSUED_AT_MS - 1 }),
      makeRawApproved({ issuedAtMs: ISSUED_AT_MS, expiresAtMs: ISSUED_AT_MS + 60_001 }),
      makeRawApproved({ issuedAtMs: -1, expiresAtMs: 1000 }),
      makeRawApproved({ issuedAtMs: 1.5, expiresAtMs: 2000 }),
      makeRawApproved({ issuedAtMs: ISSUED_AT_MS, expiresAtMs: Number.NaN }),
      makeRawExpired({ expiredAtMs: -1 }),
      makeRawExpired({ expiredAtMs: 1.25 }),
      makeRawExpired({ expiredAtMs: "1750000000000" }),
    ];
    for (const candidate of badExpiries) {
      expect(parseBrokerResponse(candidate)).toEqual({ ok: false, reason: "invalid_expiry" });
    }

    expect(parseBrokerResponse(makeRawApproved({ operationDigest: null }))).toEqual({
      ok: false,
      reason: "malformed_message",
    });
    expect(parseBrokerResponse(makeRawExpired({ operationDigest: null }))).toEqual({
      ok: false,
      reason: "malformed_message",
    });
    expect(parseBrokerResponse(makeRawRefused({ reason: "not_a_reason" }))).toEqual({
      ok: false,
      reason: "invalid_reason",
    });
    expect(parseBrokerResponse(makeRawExpired({ reason: "owner_denied" }))).toEqual({
      ok: false,
      reason: "invalid_reason",
    });
    expect(parseBrokerResponse(makeRawRefused({ status: "pending" }))).toEqual({
      ok: false,
      reason: "invalid_status",
    });
    expect(parseBrokerResponse(approved, "not-a-digest")).toEqual({
      ok: false,
      reason: "malformed_message",
    });
  });

  it("refuses hostile inputs and revoked proxies without throwing", () => {
    const validReq = makeRawRequest();
    const validResp = makeRawApproved();

    const revokedReq = Proxy.revocable(validReq, {});
    revokedReq.revoke();
    const revokedResp = Proxy.revocable(validResp, {});
    revokedResp.revoke();
    const revokedOp = Proxy.revocable(makeOperation(), {});
    revokedOp.revoke();
    const revokedArr = Proxy.revocable([], {});
    revokedArr.revoke();

    class CustomMsg {}
    const customReq = Object.assign(new CustomMsg(), validReq);
    const customResp = Object.assign(new CustomMsg(), validResp);

    const reqWithGetter = { ...validReq };
    Object.defineProperty(reqWithGetter, "version", {
      enumerable: true,
      configurable: true,
      get: () => {
        throw new Error("getter must not run");
      },
    });
    const respWithGetter = { ...validResp };
    Object.defineProperty(respWithGetter, "status", {
      enumerable: true,
      configurable: true,
      get: () => {
        throw new Error("getter must not run");
      },
    });
    const reqWithOwnProto = Object.assign(Object.create(null) as Record<string, unknown>, validReq);
    Object.defineProperty(reqWithOwnProto, "__proto__", {
      enumerable: true,
      value: { polluted: true },
    });
    const respWithOwnProto = Object.assign(Object.create(null) as Record<string, unknown>, validResp);
    Object.defineProperty(respWithOwnProto, "__proto__", {
      enumerable: true,
      value: { polluted: true },
    });

    const hostileReqs: readonly unknown[] = [
      undefined,
      null,
      42,
      "req",
      [],
      new Proxy(validReq, {
        get() {
          throw new Error("trap must not run");
        },
      }),
      revokedReq.proxy,
      revokedArr.proxy,
      Object.create(validReq),
      customReq,
      reqWithGetter,
      { ...validReq, [Symbol("x")]: 1 },
      reqWithOwnProto,
    ];
    for (const hostile of hostileReqs) {
      expect(() => parseBrokerRequest(hostile)).not.toThrow();
      expect(parseBrokerRequest(hostile)).toEqual({ ok: false, reason: "malformed_message" });
    }

    expect(() => parseBrokerRequest({ ...validReq, operation: revokedOp.proxy })).not.toThrow();
    expect(parseBrokerRequest({ ...validReq, operation: revokedOp.proxy })).toEqual({
      ok: false,
      reason: "invalid_operation",
    });
    expect(() => createBrokerRequest(revokedOp.proxy)).toThrow(RangeError);

    const hostileResps: readonly unknown[] = [
      undefined,
      null,
      42,
      "resp",
      [],
      new Proxy(validResp, {
        get() {
          throw new Error("trap must not run");
        },
      }),
      revokedResp.proxy,
      revokedArr.proxy,
      Object.create(validResp),
      customResp,
      respWithGetter,
      { ...validResp, [Symbol("x")]: 1 },
      respWithOwnProto,
    ];
    for (const hostile of hostileResps) {
      expect(() => parseBrokerResponse(hostile)).not.toThrow();
      expect(parseBrokerResponse(hostile)).toEqual({ ok: false, reason: "malformed_message" });
    }
  });
});
