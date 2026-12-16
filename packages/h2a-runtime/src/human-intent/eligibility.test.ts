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
