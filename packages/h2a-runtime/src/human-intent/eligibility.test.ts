import { describe, expect, it } from "vitest";
import {
  HUMAN_INTENT_DENIAL_REASONS,
  HUMAN_INTENT_VETO_REASONS,
  classifyHumanIntent,
  detectHumanIntentVetoes,
  evaluateHumanIntentEligibility,
  type HumanIntentAuthorization,
  type HumanIntentClassificationInput,
  type HumanIntentDenialReason,
  type HumanIntentEligibilityInput,
} from "./eligibility.js";
import {
  HUMAN_INTENT_OPERATION_SCHEMA,
  computeHumanIntentOperationDigest,
  digestEffectiveArgs,
} from "./operation.js";

const VALID_DIGEST = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_DIGEST = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makeEligibilityInput(
  overrides: Partial<HumanIntentEligibilityInput> = {},
): HumanIntentEligibilityInput {
  return {
    operation: "run",
    attachmentMode: "attach",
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

function makeAuthorizedInput(
  overrides: Partial<HumanIntentClassificationInput> = {},
): HumanIntentClassificationInput {
  return {
    ...makeEligibilityInput(),
    expectedOperationDigest: VALID_DIGEST,
    authorization: {
      status: "authorized",
      operationDigest: VALID_DIGEST,
    },
    ...overrides,
  };
}

describe("CHILD_ALWAYS_VETO", () => {
  it("CHILD_ALWAYS_VETO: env child status unconditionally vetoes even with matching broker authorization", () => {
    for (const operation of ["run", "resume"] as const) {
      for (const inheritedClass of [null, "human"] as const) {
        const eligInput = makeEligibilityInput({
          operation,
          inheritedClass,
          envChild: true,
        });
        const classInput = makeAuthorizedInput({
          operation,
          inheritedClass,
          envChild: true,
        });

        const vetoes = detectHumanIntentVetoes(classInput);
        expect(vetoes).toEqual(["child_veto"]);
        expect(Object.isFrozen(vetoes)).toBe(true);

        const eligDecision = evaluateHumanIntentEligibility(eligInput);
        expect(eligDecision).toEqual({
          sessionClass: "background",
          eligibleForAuthorization: false,
          vetoed: true,
          vetoes: ["child_veto"],
          reasons: ["child_veto"],
        });
        expect(Object.isFrozen(eligDecision)).toBe(true);
        expect(Object.isFrozen(eligDecision.vetoes)).toBe(true);
        expect(Object.isFrozen(eligDecision.reasons)).toBe(true);

        const decision = classifyHumanIntent(classInput);
        expect(decision).toEqual({
          sessionClass: "background",
          eligibleForAuthorization: false,
          vetoed: true,
          vetoes: ["child_veto"],
          reasons: ["child_veto"],
        });
        expect(Object.isFrozen(decision)).toBe(true);
        expect(Object.isFrozen(decision.vetoes)).toBe(true);
        expect(Object.isFrozen(decision.reasons)).toBe(true);
      }
    }
  });

  it("CHILD_ALWAYS_VETO: provenance child veto overrides stripped env, inherited human, and authorization", () => {
    for (const inheritedClass of [null, "human"] as const) {
      const strippedEnvChild = makeAuthorizedInput({
        operation: "resume",
        inheritedClass,
        envChild: false,
        provenanceChild: true,
      });

      expect(detectHumanIntentVetoes(strippedEnvChild)).toEqual(["child_veto"]);
      const decision = classifyHumanIntent(strippedEnvChild);
      expect(decision.sessionClass).toBe("background");
      expect(decision.eligibleForAuthorization).toBe(false);
      expect(decision.vetoed).toBe(true);
      expect(decision.vetoes).toEqual(["child_veto"]);
      expect(decision.reasons).toEqual(["child_veto"]);
    }

    const bothChildSignals = makeAuthorizedInput({
      envChild: true,
      provenanceChild: true,
    });
    expect(detectHumanIntentVetoes(bothChildSignals)).toEqual(["child_veto"]);
    expect(classifyHumanIntent(bothChildSignals).reasons).toEqual(["child_veto"]);

    const childWithRefusal = makeAuthorizedInput({
      provenanceChild: true,
      authorization: { status: "refused" },
    });
    const refusedDecision = classifyHumanIntent(childWithRefusal);
    expect(refusedDecision.sessionClass).toBe("background");
    expect(refusedDecision.vetoed).toBe(true);
    expect(refusedDecision.vetoes).toEqual(["child_veto"]);
    expect(refusedDecision.reasons).toEqual(["child_veto", "authorization_refused"]);
  });
});

describe("BACKGROUND_ALWAYS_VETO", () => {
  it("BACKGROUND_ALWAYS_VETO: background, headless, inherited and provenance background veto authorization", () => {
    const cases: readonly { readonly name: string; readonly patch: Partial<HumanIntentEligibilityInput> }[] = [
      { name: "background (inherited null)", patch: { background: true, inheritedClass: null } },
      { name: "background (inherited human)", patch: { background: true, inheritedClass: "human" } },
      { name: "headless (inherited null)", patch: { headless: true, inheritedClass: null } },
      { name: "headless (inherited human)", patch: { headless: true, inheritedClass: "human" } },
      { name: "inherited background", patch: { inheritedClass: "background" } },
      { name: "provenance bg (inherited null)", patch: { provenanceBackground: true, inheritedClass: null } },
      { name: "provenance bg (inherited human)", patch: { provenanceBackground: true, inheritedClass: "human" } },
    ];

    for (const operation of ["run", "resume"] as const) {
      for (const testCase of cases) {
        const eligInput = makeEligibilityInput({
          operation,
          ...testCase.patch,
        });
        const classInput = makeAuthorizedInput({
          operation,
          ...testCase.patch,
        });

        expect(detectHumanIntentVetoes(classInput), `${operation}:${testCase.name}`).toEqual(["background_veto"]);

        const eligDecision = evaluateHumanIntentEligibility(eligInput);
        expect(eligDecision, `${operation}:${testCase.name}`).toEqual({
          sessionClass: "background",
          eligibleForAuthorization: false,
          vetoed: true,
          vetoes: ["background_veto"],
          reasons: ["background_veto"],
        });

        const decision = classifyHumanIntent(classInput);
        expect(decision, `${operation}:${testCase.name}`).toEqual({
          sessionClass: "background",
          eligibleForAuthorization: false,
          vetoed: true,
          vetoes: ["background_veto"],
          reasons: ["background_veto"],
        });
      }
    }
  });

  it("BACKGROUND_ALWAYS_VETO: combines deterministically with child veto and precedes auth denials", () => {
    const bothVetoes = makeAuthorizedInput({
      envChild: true,
      background: true,
      headless: true,
      inheritedClass: "background",
      provenanceBackground: true,
    });
    expect(detectHumanIntentVetoes(bothVetoes)).toEqual(["child_veto", "background_veto"]);
    const bothDecision = classifyHumanIntent(bothVetoes);
    expect(bothDecision).toEqual({
      sessionClass: "background",
      eligibleForAuthorization: false,
      vetoed: true,
      vetoes: ["child_veto", "background_veto"],
      reasons: ["child_veto", "background_veto"],
    });

    const bgWithExpired = makeAuthorizedInput({
      inheritedClass: "background",
      authorization: { status: "expired" },
    });
    const expiredDecision = classifyHumanIntent(bgWithExpired);
    expect(expiredDecision.sessionClass).toBe("background");
    expect(expiredDecision.vetoed).toBe(true);
    expect(expiredDecision.vetoes).toEqual(["background_veto"]);
    expect(expiredDecision.reasons).toEqual(["background_veto", "authorization_expired"]);

    const bgWithNoAuth = makeAuthorizedInput({
      provenanceBackground: true,
      inheritedClass: "human",
      authorization: null,
    });
    const noAuthDecision = classifyHumanIntent(bgWithNoAuth);
    expect(noAuthDecision.sessionClass).toBe("background");
    expect(noAuthDecision.vetoed).toBe(true);
    expect(noAuthDecision.reasons).toEqual(["background_veto", "authorization_required"]);
  });
});

describe("INHERITED_HUMAN_INSUFFICIENT", () => {
  it("INHERITED_HUMAN_INSUFFICIENT: inherited human grants nothing without matching broker authorization", () => {
    expect(HUMAN_INTENT_VETO_REASONS).toEqual(["child_veto", "background_veto"]);
    expect(HUMAN_INTENT_DENIAL_REASONS).toContain("authorization_required");

    const authFailures: readonly {
      readonly authorization: HumanIntentAuthorization | null;
      readonly expectedReason: HumanIntentDenialReason;
    }[] = [
      { authorization: null, expectedReason: "authorization_required" },
      { authorization: { status: "refused" }, expectedReason: "authorization_refused" },
      { authorization: { status: "expired" }, expectedReason: "authorization_expired" },
      { authorization: { status: "replayed" }, expectedReason: "authorization_replayed" },
      { authorization: { status: "mismatch" }, expectedReason: "authorization_mismatch" },
      { authorization: { status: "broker_failure" }, expectedReason: "broker_failure" },
      { authorization: { status: "unsupported_platform" }, expectedReason: "unsupported_platform" },
      {
        authorization: { status: "authorized", operationDigest: OTHER_DIGEST },
        expectedReason: "authorization_mismatch",
      },
    ];

    for (const operation of ["run", "resume"] as const) {
      const preAuth = evaluateHumanIntentEligibility(
        makeEligibilityInput({ operation, inheritedClass: "human" }),
      );
      expect(preAuth).toEqual({
        sessionClass: "background",
        eligibleForAuthorization: true,
        vetoed: false,
        vetoes: [],
        reasons: [],
      });

      for (const failure of authFailures) {
        const withInheritedHuman = classifyHumanIntent(
          makeAuthorizedInput({
            operation,
            inheritedClass: "human",
            authorization: failure.authorization,
          }),
        );
        const withNoInherited = classifyHumanIntent(
          makeAuthorizedInput({
            operation,
            inheritedClass: null,
            authorization: failure.authorization,
          }),
        );

        expect(withInheritedHuman).toEqual({
          sessionClass: "background",
          eligibleForAuthorization: true,
          vetoed: false,
          vetoes: [],
          reasons: [failure.expectedReason],
        });
        expect(withInheritedHuman).toEqual(withNoInherited);
      }
    }
  });

  it("INHERITED_HUMAN_INSUFFICIENT: inherited human cannot bypass TTY, interactive, or attach requirements", () => {
    const blockedCases: readonly {
      readonly patch: Partial<HumanIntentClassificationInput>;
      readonly expectedReason: HumanIntentDenialReason;
    }[] = [
      { patch: { inheritedClass: "human", stdinIsTty: false }, expectedReason: "missing_tty" },
      { patch: { inheritedClass: "human", stdoutIsTty: false }, expectedReason: "missing_tty" },
      { patch: { inheritedClass: "human", interactive: false }, expectedReason: "not_interactive" },
      {
        patch: { operation: "run", inheritedClass: "human", attachmentMode: "detach" },
        expectedReason: "not_interactive",
      },
      {
        patch: { operation: "resume", inheritedClass: "human", attachmentMode: "detach" },
        expectedReason: "not_interactive",
      },
    ];

    for (const testCase of blockedCases) {
      const decision = classifyHumanIntent(makeAuthorizedInput(testCase.patch));
      expect(decision.sessionClass).toBe("background");
      expect(decision.eligibleForAuthorization).toBe(false);
      expect(decision.vetoed).toBe(false);
      expect(decision.reasons).toEqual([testCase.expectedReason]);
    }

    const makeOperationDigest = (operation: "run" | "resume"): string =>
      computeHumanIntentOperationDigest({
        schema: HUMAN_INTENT_OPERATION_SCHEMA,
        operation,
        machineId: "0123456789abcdef0123456789abcdef",
        repositoryBinding: "clone:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        workspaceId: "ws:11111111-2222-4333-8444-555555555555",
        canonicalInstance: "claude:h2a:abcdef012345",
        sessionSlug: "h2a-main",
        conversationId: operation === "resume" ? "conv-0001" : null,
        launchId: "launch-0001",
        runtimeProfile: "claude",
        resolvedHost: "local-native",
        effectiveCwd: "/srv/work/h2a",
        effectiveArgsDigest: digestEffectiveArgs(["--attach"]),
        attachmentMode: "attach",
        replacementIntent: "none",
      });

    const digestsByOperation = {
      run: makeOperationDigest("run"),
      resume: makeOperationDigest("resume"),
    } as const;
    expect(digestsByOperation.run).not.toBe(digestsByOperation.resume);

    for (const operation of ["run", "resume"] as const) {
      const opDigest = digestsByOperation[operation];
      const otherDigest = digestsByOperation[operation === "run" ? "resume" : "run"];
      for (const inheritedClass of [null, "human"] as const) {
        const valid = makeAuthorizedInput({
          operation,
          inheritedClass,
          expectedOperationDigest: opDigest,
          authorization: { status: "authorized", operationDigest: opDigest },
        });
        const decision = classifyHumanIntent(valid);
        expect(decision).toEqual({
          sessionClass: "human",
          eligibleForAuthorization: true,
          vetoed: false,
          vetoes: [],
          reasons: [],
        });
        expect(Object.isFrozen(decision)).toBe(true);

        const crossOp = makeAuthorizedInput({
          operation,
          inheritedClass,
          expectedOperationDigest: opDigest,
          authorization: { status: "authorized", operationDigest: otherDigest },
        });
        const crossDecision = classifyHumanIntent(crossOp);
        expect(crossDecision).toEqual({
          sessionClass: "background",
          eligibleForAuthorization: true,
          vetoed: false,
          vetoes: [],
          reasons: ["authorization_mismatch"],
        });
        expect(Object.isFrozen(crossDecision)).toBe(true);
      }
    }

    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, makeAuthorizedInput());
    expect(classifyHumanIntent(nullProto).sessionClass).toBe("human");
  });

  it("INHERITED_HUMAN_INSUFFICIENT: missing, malformed, extra-key, or hostile evidence resolves to background", () => {
    const valid = makeAuthorizedInput({ inheritedClass: "human" });
    const requiredKeys = Object.keys(valid) as readonly (keyof HumanIntentClassificationInput)[];

    for (const omittedKey of requiredKeys) {
      const partial: Record<string, unknown> = { ...valid };
      delete partial[omittedKey];
      const decision = classifyHumanIntent(partial);
      expect(decision.sessionClass, `omitted:${omittedKey}`).toBe("background");
      expect(decision.reasons, `omitted:${omittedKey}`).toContain("missing_evidence");
    }

    class CustomEvidence {}
    const customObj = Object.assign(new CustomEvidence(), valid);
    const withGetter = { ...valid };
    Object.defineProperty(withGetter, "envChild", {
      enumerable: true,
      configurable: true,
      get: () => {
        throw new Error("getter must not run");
      },
    });
    const withNonEnum = { ...valid };
    Object.defineProperty(withNonEnum, "envChild", {
      enumerable: false,
      value: false,
    });
    const withSymbol = { ...valid, [Symbol("extra")]: true };
    const withOwnProto = Object.assign(Object.create(null) as Record<string, unknown>, valid);
    Object.defineProperty(withOwnProto, "__proto__", {
      enumerable: true,
      value: { polluted: true },
    });

    const hostileInputs: unknown[] = [
      undefined,
      null,
      42,
      "human",
      [],
      {},
      new Proxy(valid, {
        get() {
          throw new Error("proxy trap must not run");
        },
      }),
      Object.create(valid),
      customObj,
      withGetter,
      withNonEnum,
      withSymbol,
      withOwnProto,
      { ...valid, forceHuman: true },
      { ...valid, operation: "attach" },
      { ...valid, attachmentMode: "interactive" },
      { ...valid, inheritedClass: "admin" },
      { ...valid, stdinIsTty: "true" },
      { ...valid, expectedOperationDigest: `sha256:${"A".repeat(64)}` },
      { ...valid, expectedOperationDigest: "" },
      { ...valid, authorization: undefined },
      { ...valid, authorization: "authorized" },
      { ...valid, authorization: new Proxy({ status: "authorized", operationDigest: VALID_DIGEST }, {}) },
      { ...valid, authorization: { status: "authorized", operationDigest: VALID_DIGEST, extra: true } },
      { ...valid, authorization: { status: "authorized", operationDigest: "bad" } },
      { ...valid, authorization: { status: "refused", extra: true } },
      { ...valid, authorization: { status: "toString" } },
      { ...valid, authorization: { status: "unknown" } },
    ];

    for (const hostile of hostileInputs) {
      const decision = classifyHumanIntent(hostile);
      expect(decision.sessionClass).toBe("background");
      expect(decision.reasons).toContain("missing_evidence");
      expect(Object.isFrozen(decision)).toBe(true);
    }

    const partialChildVeto = classifyHumanIntent({ envChild: true });
    expect(partialChildVeto.sessionClass).toBe("background");
    expect(partialChildVeto.vetoed).toBe(true);
    expect(partialChildVeto.vetoes).toEqual(["child_veto"]);
    expect(partialChildVeto.reasons).toEqual(["child_veto", "missing_evidence"]);

    const partialBgVeto = classifyHumanIntent({ inheritedClass: "background" });
    expect(partialBgVeto.sessionClass).toBe("background");
    expect(partialBgVeto.vetoed).toBe(true);
    expect(partialBgVeto.vetoes).toEqual(["background_veto"]);
    expect(partialBgVeto.reasons).toEqual(["background_veto", "missing_evidence"]);
  });

  it("revoked proxies (top-level and nested authorization) resolve to background without throwing", () => {
    const valid = makeAuthorizedInput({ inheritedClass: "human" });
    const revokedObject = Proxy.revocable(valid, {});
    revokedObject.revoke();
    const revokedArray = Proxy.revocable([], {});
    revokedArray.revoke();
    const revokedAuth = Proxy.revocable({ status: "authorized", operationDigest: VALID_DIGEST }, {});
    revokedAuth.revoke();
    const revokedField = Proxy.revocable({}, {});
    revokedField.revoke();

    for (const topLevel of [revokedObject.proxy, revokedArray.proxy]) {
      expect(() => detectHumanIntentVetoes(topLevel)).not.toThrow();
      expect(detectHumanIntentVetoes(topLevel)).toEqual([]);

      const eligDecision = evaluateHumanIntentEligibility(topLevel);
      expect(eligDecision).toEqual({
        sessionClass: "background",
        eligibleForAuthorization: false,
        vetoed: false,
        vetoes: [],
        reasons: ["missing_evidence"],
      });
      expect(Object.isFrozen(eligDecision)).toBe(true);

      const classDecision = classifyHumanIntent(topLevel);
      expect(classDecision).toEqual({
        sessionClass: "background",
        eligibleForAuthorization: false,
        vetoed: false,
        vetoes: [],
        reasons: ["missing_evidence"],
      });
      expect(Object.isFrozen(classDecision)).toBe(true);
    }

    const nestedAuthDecision = classifyHumanIntent({
      ...valid,
      authorization: revokedAuth.proxy,
    });
    expect(nestedAuthDecision).toEqual({
      sessionClass: "background",
      eligibleForAuthorization: true,
      vetoed: false,
      vetoes: [],
      reasons: ["missing_evidence"],
    });
    expect(Object.isFrozen(nestedAuthDecision)).toBe(true);

    const nestedFieldDecision = classifyHumanIntent({
      ...valid,
      expectedOperationDigest: revokedField.proxy,
    });
    expect(nestedFieldDecision.sessionClass).toBe("background");
    expect(nestedFieldDecision.reasons).toContain("missing_evidence");
    expect(Object.isFrozen(nestedFieldDecision)).toBe(true);
  });
});
