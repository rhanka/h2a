import { describe, expect, it } from "vitest";
import {
  evaluateAgyCageAdmission,
  type AgyCageAdmissionDeps,
  type AgyCageAdmissionRequest,
  type AgyCageScopeUnit,
} from "./agy-cage-admission.js";

const GIB = 1024 ** 3;
const REQUEST: AgyCageAdmissionRequest = { conductor: "h-cond" };

/** Benign host fixtures; each RED overrides only the measurement under test. */
function hostDeps(overrides: Partial<AgyCageAdmissionDeps> = {}): AgyCageAdmissionDeps {
  return {
    diskFreeBytes: () => 200 * GIB,
    memAvailableKiB: () => 16_777_216,
    scopeUnits: () => [],
    composeProjects: () => [],
    ...overrides,
  };
}

const lane = (unit: string, active = "active"): AgyCageScopeUnit => ({ unit, active });

describe("AGY-CAGE-01 C2 admission", () => {
  it("disk-50-boundary: admits at exactly 50 GiB free on / and refuses one byte below", () => {
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({ diskFreeBytes: () => 50 * GIB }))).toMatchObject({
      admitted: true,
    });

    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({ diskFreeBytes: () => 50 * GIB - 1 }))).toMatchObject({
      admitted: false,
      outcome: "refuse",
      code: "disk",
      exitCode: 75,
    });

    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({ diskFreeBytes: () => 49 * GIB }))).toMatchObject({
      admitted: false,
      code: "disk",
    });
  });

  it("memory-8-boundary: admits at exactly 8388608 KiB MemAvailable and refuses one KiB below", () => {
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({ memAvailableKiB: () => 8_388_608 }))).toMatchObject({
      admitted: true,
    });

    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({ memAvailableKiB: () => 8_388_607 }))).toMatchObject({
      admitted: false,
      outcome: "refuse",
      code: "memory",
      exitCode: 75,
    });

    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({ memAvailableKiB: () => 1_048_576 }))).toMatchObject({
      admitted: false,
      code: "memory",
    });
  });

  it("lanes-8-4: refuses the eighth active lane and the fifth lane of one conductor", () => {
    const lanesOf = (conductor: string, count: number): AgyCageScopeUnit[] =>
      Array.from({ length: count }, (_, index) => lane(`h2a-${conductor}--lane${index}-010101.scope`));

    // Seven active lanes, three of them ours: admitted.
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({
      scopeUnits: () => [...lanesOf("h-cond", 3), ...lanesOf("i-cond", 4)],
    }))).toMatchObject({ admitted: true });

    // Eighth active lane on the machine: resource refusal.
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({
      scopeUnits: () => [...lanesOf("h-cond", 3), ...lanesOf("i-cond", 5)],
    }))).toMatchObject({ admitted: false, outcome: "refuse", code: "lanes-total", exitCode: 75 });

    // Fifth lane for our conductor, below the machine cap: resource refusal.
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({
      scopeUnits: () => [...lanesOf("h-cond", 4), ...lanesOf("i-cond", 3)],
    }))).toMatchObject({ admitted: false, outcome: "refuse", code: "lanes-conductor", exitCode: 75 });

    // Legacy wrapper units carry no conductor in their name: counted once in the
    // total, charged to a conductor only from registered metadata.
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({
      scopeUnits: () => [...lanesOf("h-cond", 3), lane("h2a-legacy-a-010101.scope"), lane("h2a-legacy-b-010101.scope")],
    }))).toMatchObject({ admitted: true });
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({
      scopeUnits: () => [...lanesOf("h-cond", 3), lane("h2a-legacy-a-010101.scope")],
      scopeOwners: { "h2a-legacy-a-010101.scope": "h-cond" },
    }))).toMatchObject({ admitted: false, code: "lanes-conductor" });
  });
});
