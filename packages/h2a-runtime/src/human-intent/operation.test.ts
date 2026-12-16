import { describe, expect, it } from "vitest";
import {
  HUMAN_INTENT_OPERATION_FIELDS,
  HUMAN_INTENT_OPERATION_SCHEMA,
  canonicalizeHumanIntentOperation,
  computeHumanIntentOperationDigest,
  digestEffectiveArgs,
  parseHumanIntentOperation,
  serializeHumanIntentOperation,
  type HumanIntentOperationRecord,
} from "./operation.js";

const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const SAMPLE_ARGS_DIGEST = "sha256:1111111111111111111111111111111111111111111111111111111111111111";

function makeBaseOperation(overrides: Partial<HumanIntentOperationRecord> = {}): HumanIntentOperationRecord {
  return {
    schema: HUMAN_INTENT_OPERATION_SCHEMA,
    operation: "run",
    machineId: "0123456789abcdef0123456789abcdef",
    repositoryBinding: "clone:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    workspaceId: "ws:11111111-2222-4333-8444-555555555555",
    canonicalInstance: "claude:h2a:abcdef012345",
    sessionSlug: "h2a-main",
    conversationId: "conv-0001",
    launchId: "launch-0001",
    runtimeProfile: "claude",
    resolvedHost: "local-native",
    effectiveCwd: "/srv/work/h2a",
    effectiveArgsDigest: SAMPLE_ARGS_DIGEST,
    attachmentMode: "attach",
    replacementIntent: "none",
    ...overrides,
  };
}

describe("OPERATION_CANONICAL", () => {
  it("OPERATION_CANONICAL: canonicalizes valid run and resume records into frozen objects with sorted keys", () => {
    const runInput = makeBaseOperation({
      operation: "run",
      conversationId: null,
      replacementIntent: "none",
    });
    const resumeInput = makeBaseOperation({
      operation: "resume",
      repositoryBinding: "clone:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      conversationId: "conv-resume-42",
      resolvedHost: "local-tmux",
      effectiveCwd: "/",
      attachmentMode: "detach",
      replacementIntent: "replace",
    });

    for (const input of [runInput, resumeInput]) {
      const parsed = parseHumanIntentOperation(input);
      expect(parsed).toBeDefined();
      expect(parsed).toEqual(input);
      expect(parsed?.schema).toBe(HUMAN_INTENT_OPERATION_SCHEMA);
      expect(Object.isFrozen(parsed)).toBe(true);
      expect(Object.keys(parsed!)).toEqual([...HUMAN_INTENT_OPERATION_FIELDS]);
      expect(() => {
        (parsed as { machineId: string }).machineId = "mutated";
      }).toThrow(TypeError);
      expect(() => {
        (parsed as unknown as Record<string, unknown>)["extra"] = "bad";
      }).toThrow(TypeError);

      const roundTripped = canonicalizeHumanIntentOperation(parsed);
      expect(roundTripped).toEqual(parsed);
      expect(serializeHumanIntentOperation(roundTripped)).toBe(serializeHumanIntentOperation(input));
      expect(computeHumanIntentOperationDigest(roundTripped)).toBe(computeHumanIntentOperationDigest(input));
    }
  });

  it("OPERATION_CANONICAL: produces deterministic, field-order-independent JSON and sha256 digest", () => {
    const base = makeBaseOperation();
    const reversed: Record<string, unknown> = {};
    for (const key of Object.keys(base).reverse()) {
      reversed[key] = base[key as keyof HumanIntentOperationRecord];
    }
    const nullProto = Object.create(null) as Record<string, unknown>;
    const shuffledKeys = [
      "workspaceId",
      "schema",
      "launchId",
      "operation",
      "attachmentMode",
      "machineId",
      "effectiveArgsDigest",
      "runtimeProfile",
      "conversationId",
      "canonicalInstance",
      "sessionSlug",
      "replacementIntent",
      "effectiveCwd",
      "resolvedHost",
      "repositoryBinding",
    ] as const;
    for (const key of shuffledKeys) {
      nullProto[key] = base[key];
    }

    const s1 = serializeHumanIntentOperation(base);
    const s2 = serializeHumanIntentOperation(reversed);
    const s3 = serializeHumanIntentOperation(nullProto);
    expect(s1).toBe(s2);
    expect(s1).toBe(s3);
    expect(Object.keys(JSON.parse(s1) as Record<string, unknown>)).toEqual([...HUMAN_INTENT_OPERATION_FIELDS]);

    const d1 = computeHumanIntentOperationDigest(base);
    const d2 = computeHumanIntentOperationDigest(reversed);
    const d3 = computeHumanIntentOperationDigest(nullProto);
    expect(d1).toMatch(SHA256_RE);
    expect(d2).toBe(d1);
    expect(d3).toBe(d1);
    expect(computeHumanIntentOperationDigest(base)).toBe(d1);
  });

  it("OPERATION_CANONICAL: digests effective arguments deterministically and injectively", () => {
    const emptyDigest = digestEffectiveArgs([]);
    expect(emptyDigest).toMatch(SHA256_RE);
    expect(digestEffectiveArgs([])).toBe(emptyDigest);

    const a = digestEffectiveArgs(["--model", "claude"]);
    const b = digestEffectiveArgs(["--model", "claude"]);
    expect(a).toMatch(SHA256_RE);
    expect(b).toBe(a);
    expect(digestEffectiveArgs(["a", "b"])).not.toBe(digestEffectiveArgs(["a b"]));
    expect(digestEffectiveArgs(["ab", ""])).not.toBe(digestEffectiveArgs(["a", "b"]));
    expect(digestEffectiveArgs(["a", "b"])).not.toBe(digestEffectiveArgs(["b", "a"]));

    const sparse = new Array<string>(2);
    sparse[0] = "ok";
    const withExtraProp = Object.assign(["ok"], { extra: "bad" });
    const proxied = new Proxy(["ok"], {});
    const revokedArgs = Proxy.revocable(["ok"], {});
    revokedArgs.revoke();
    expect(() => digestEffectiveArgs(revokedArgs.proxy)).toThrow("effective args must be a dense plain array");
    const invalidArgs: unknown[] = [
      null,
      "not-an-array",
      {},
      sparse,
      withExtraProp,
      proxied,
      [123],
      ["has\0nul"],
    ];
    for (const bad of invalidArgs) {
      expect(() => digestEffectiveArgs(bad as readonly string[])).toThrow();
    }
  });

  it("OPERATION_CANONICAL: refuses malformed fields, wrong schema, non-canonical paths, and hostile objects", () => {
    const base = makeBaseOperation();
    expect(parseHumanIntentOperation(base)).toBeDefined();

    class CustomRecord {}
    const customInstance = Object.assign(new CustomRecord(), base);
    const withGetter = { ...base };
    Object.defineProperty(withGetter, "launchId", {
      enumerable: true,
      configurable: true,
      get: () => "launch-0001",
    });
    const withNonEnum = { ...base };
    Object.defineProperty(withNonEnum, "launchId", {
      enumerable: false,
      value: "launch-0001",
    });
    const inherited = Object.create(base);
    const revokedRecord = Proxy.revocable(base, {});
    revokedRecord.revoke();

    const invalidInputs: unknown[] = [
      null,
      "string",
      42,
      [],
      new Proxy(base, {}),
      revokedRecord.proxy,
      customInstance,
      withGetter,
      withNonEnum,
      inherited,
      { ...base, schema: "h2a.human-intent.operation.v2" },
      { ...base, operation: "attach" },
      { ...base, runtimeProfile: "unknown-profile" },
      { ...base, resolvedHost: "tmux" },
      { ...base, attachmentMode: "interactive" },
      { ...base, replacementIntent: true },
      { ...base, effectiveCwd: "" },
      { ...base, effectiveCwd: "relative/path" },
      { ...base, effectiveCwd: "/srv/work/" },
      { ...base, effectiveCwd: "/srv//work" },
      { ...base, effectiveCwd: "/srv/./work" },
      { ...base, effectiveCwd: "/srv/../work" },
      { ...base, effectiveCwd: "/srv/work\n" },
      { ...base, effectiveCwd: "/srv/work\0" },
      { ...base, effectiveArgsDigest: "" },
      { ...base, effectiveArgsDigest: "sha256:1234" },
      { ...base, effectiveArgsDigest: `sha256:${"A".repeat(64)}` },
      { ...base, machineId: "" },
      { ...base, machineId: " padded " },
      { ...base, machineId: "bad\nid" },
      { ...base, workspaceId: "" },
      { ...base, canonicalInstance: "bad\0inst" },
      { ...base, sessionSlug: "" },
      { ...base, sessionSlug: " padded " },
      { ...base, sessionSlug: "bad\nslug" },
      { ...base, sessionSlug: null },
      { ...base, launchId: "   " },
      { ...base, repositoryBinding: "" },
      { ...base, repositoryBinding: undefined },
      { ...base, conversationId: "" },
      { ...base, conversationId: undefined },
      { ...base, operation: "resume", conversationId: null },
      { ...base, operation: "resume", repositoryBinding: null },
      { ...base, operation: "resume", conversationId: null, repositoryBinding: null },
    ];

    for (const bad of invalidInputs) {
      expect(parseHumanIntentOperation(bad)).toBeUndefined();
      expect(() => canonicalizeHumanIntentOperation(bad)).toThrow();
      expect(() => serializeHumanIntentOperation(bad)).toThrow();
      expect(() => computeHumanIntentOperationDigest(bad)).toThrow();
    }
  });

  it("OPERATION_CANONICAL: refuses resume descriptors with null conversationId or null repositoryBinding", () => {
    const runNoConv = makeBaseOperation({ operation: "run", conversationId: null });
    const runNoRepo = makeBaseOperation({ operation: "run", repositoryBinding: null });
    expect(parseHumanIntentOperation(runNoConv)).toBeDefined();
    expect(parseHumanIntentOperation(runNoRepo)).toBeDefined();

    for (const badResume of [
      makeBaseOperation({ operation: "resume", conversationId: null }),
      makeBaseOperation({ operation: "resume", repositoryBinding: null }),
      makeBaseOperation({ operation: "resume", conversationId: null, repositoryBinding: null }),
    ]) {
      expect(parseHumanIntentOperation(badResume)).toBeUndefined();
      expect(() => canonicalizeHumanIntentOperation(badResume)).toThrow();
      expect(() => serializeHumanIntentOperation(badResume)).toThrow();
      expect(() => computeHumanIntentOperationDigest(badResume)).toThrow();
    }
  });
});

describe("ANY_BOUND_FIELD_INVALIDATES", () => {
  it("ANY_BOUND_FIELD_INVALIDATES: changing any single bound field changes the canonical digest", () => {
    const base = makeBaseOperation({
      effectiveArgsDigest: digestEffectiveArgs(["--model", "claude"]),
    });
    const baseDigest = computeHumanIntentOperationDigest(base);
    expect(baseDigest).toMatch(SHA256_RE);

    const altArgsDigest = digestEffectiveArgs(["--model", "agy"]);
    expect(altArgsDigest).toMatch(SHA256_RE);
    expect(altArgsDigest).not.toBe(base.effectiveArgsDigest);

    const singleFieldMutations: Record<
      Exclude<keyof HumanIntentOperationRecord, "schema">,
      HumanIntentOperationRecord[Exclude<keyof HumanIntentOperationRecord, "schema">]
    > = {
      operation: "resume",
      machineId: "fedcba9876543210fedcba9876543210",
      repositoryBinding: "clone:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      workspaceId: "ws:99999999-8888-4777-8666-555555555555",
      canonicalInstance: "claude:h2a:999999999999",
      sessionSlug: "h2a-other",
      conversationId: "conv-0002",
      launchId: "launch-0002",
      runtimeProfile: "agy",
      resolvedHost: "local-tmux",
      effectiveCwd: "/srv/work/h2a-other",
      effectiveArgsDigest: altArgsDigest,
      attachmentMode: "detach",
      replacementIntent: "replace",
    };

    const expectedBoundFields = HUMAN_INTENT_OPERATION_FIELDS.filter((field) => field !== "schema");
    expect(Object.keys(singleFieldMutations).sort()).toEqual(expectedBoundFields);

    const digests = [baseDigest];
    for (const field of expectedBoundFields) {
      const mutated = {
        ...base,
        [field]: singleFieldMutations[field],
      };
      const mutatedDigest = computeHumanIntentOperationDigest(mutated);
      expect(mutatedDigest).toMatch(SHA256_RE);
      expect(mutatedDigest).not.toBe(baseDigest);
      digests.push(mutatedDigest);
    }

    const nullRepoDigest = computeHumanIntentOperationDigest({
      ...base,
      repositoryBinding: null,
    });
    expect(nullRepoDigest).toMatch(SHA256_RE);
    expect(nullRepoDigest).not.toBe(baseDigest);
    digests.push(nullRepoDigest);

    const nullConvDigest = computeHumanIntentOperationDigest({
      ...base,
      conversationId: null,
    });
    expect(nullConvDigest).toMatch(SHA256_RE);
    expect(nullConvDigest).not.toBe(baseDigest);
    digests.push(nullConvDigest);

    expect(new Set(digests).size).toBe(digests.length);
  });

  it("ANY_BOUND_FIELD_INVALIDATES: changing sessionSlug while retaining canonicalInstance changes the digest", () => {
    const base = makeBaseOperation({
      operation: "resume",
      canonicalInstance: "claude:h2a:abcdef012345",
      sessionSlug: "slug-alpha",
    });
    const mutated = makeBaseOperation({
      operation: "resume",
      canonicalInstance: "claude:h2a:abcdef012345",
      sessionSlug: "slug-beta",
    });
    expect(computeHumanIntentOperationDigest(mutated)).not.toBe(
      computeHumanIntentOperationDigest(base),
    );
  });

  it("ANY_BOUND_FIELD_INVALIDATES: refuses unknown or extra fields including H6 nonce and expiry", () => {
    const base = makeBaseOperation();
    expect(parseHumanIntentOperation(base)).toBeDefined();
    expect(computeHumanIntentOperationDigest(base)).toMatch(SHA256_RE);

    const withNonEnumExtra = { ...base };
    Object.defineProperty(withNonEnumExtra, "hiddenExtra", {
      enumerable: false,
      value: "secret",
    });

    const withSymbolKey = {
      ...base,
      [Symbol("extra")]: "bad",
    };

    const withOwnProto = Object.assign(Object.create(null) as Record<string, unknown>, base);
    Object.defineProperty(withOwnProto, "__proto__", {
      enumerable: true,
      value: { polluted: true },
    });

    const { launchId: _dropped, ...withoutLaunch } = base;
    const swappedUnknownKey = {
      ...withoutLaunch,
      unknownLaunchId: "launch-0001",
    };

    const extraFieldInputs: unknown[] = [
      { ...base, extra: "unexpected" },
      { ...base, nonce: "00".repeat(32) },
      { ...base, expiry: 1_800_000_000_000 },
      { ...base, expiresAtMs: 1_800_000_000_000 },
      { ...base, extra: undefined },
      withNonEnumExtra,
      withSymbolKey,
      withOwnProto,
      swappedUnknownKey,
    ];

    for (const bad of extraFieldInputs) {
      expect(parseHumanIntentOperation(bad)).toBeUndefined();
      expect(() => canonicalizeHumanIntentOperation(bad)).toThrow();
      expect(() => serializeHumanIntentOperation(bad)).toThrow();
      expect(() => computeHumanIntentOperationDigest(bad)).toThrow();
    }
  });
});
