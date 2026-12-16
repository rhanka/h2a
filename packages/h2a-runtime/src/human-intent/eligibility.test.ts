import { describe, expect, it } from "vitest";
import {
  classifyHumanIntent,
  detectHumanIntentVetoes,
  evaluateHumanIntentEligibility,
  type HumanIntentClassificationInput,
  type HumanIntentEligibilityInput,
} from "./eligibility.js";

const VALID_DIGEST = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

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
