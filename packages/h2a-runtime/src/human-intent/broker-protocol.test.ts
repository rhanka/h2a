import { describe, expect, it } from "vitest";
import {
  HUMAN_INTENT_BROKER_EXPIRY_REASON,
  HUMAN_INTENT_BROKER_PROTOCOL_VERSION,
  HUMAN_INTENT_BROKER_REQUEST_SCHEMA,
  HUMAN_INTENT_BROKER_RESPONSE_SCHEMA,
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
const EXPIRES_AT_MS = ISSUED_AT_MS + 60_000;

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
