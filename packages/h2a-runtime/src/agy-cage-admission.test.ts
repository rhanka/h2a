import { describe, expect, it } from "vitest";
import {
  evaluateAgyCageAdmission,
  parseComposeProjects,
  parseMemAvailableKiB,
  parseScopeUnits,
  statfsFreeBytes,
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
      scopeUnits: () => [...lanesOf("h-cond", 3), ...lanesOf("fixture-cond", 4)],
    }))).toMatchObject({ admitted: true });

    // Eighth active lane on the machine: resource refusal.
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({
      scopeUnits: () => [...lanesOf("h-cond", 3), ...lanesOf("fixture-cond", 5)],
    }))).toMatchObject({ admitted: false, outcome: "refuse", code: "lanes-total", exitCode: 75 });

    // Fifth lane for our conductor, below the machine cap: resource refusal.
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({
      scopeUnits: () => [...lanesOf("h-cond", 4), ...lanesOf("fixture-cond", 3)],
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

  it("nonlane-scopes-excluded: native terminal hosts, interactive sessions and MCP central are not lanes", () => {
    // Spread across conductors so the per-conductor cap is never the constraint here.
    const lanes = [
      ...Array.from({ length: 3 }, (_, index) => lane(`h2a-h-cond--lane${index}-010101.scope`)),
      ...Array.from({ length: 4 }, (_, index) => lane(`h2a-fixture-cond--lane${index}-010101.scope`)),
    ];
    const nonLane = [
      ...Array.from({ length: 20 }, (_, index) => lane(`h2a-native-${4_000 + index}-a1b2c3.scope`)),
      ...Array.from({ length: 20 }, (_, index) => lane(`h2a-session-${index}.scope`)),
      // MCP central in the canonical forms `CENTRAL_SYSTEMD_UNIT` and its generation
      // unit take on the host (packages/h2a/src/runtime/handover/central-scope.js:8,41).
      lane("h2a-mcp-central.scope"),
      lane("h2a-mcp-central-4242-b7c1d9e0.scope"),
      lane("h2a-mcp-central-1.scope"),
      lane("h2a-h-cond--stopped-010101.scope", "inactive"),
      lane("h2a-h-cond--failed-010101.scope", "failed"),
    ];

    // Seven real lanes plus every non-lane and inactive scope stay under the eight-lane cap.
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({
      scopeUnits: () => [...lanes, ...nonLane],
    }))).toMatchObject({ admitted: true });

    // The eighth real lane trips the cap although no non-lane scope changed.
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({
      scopeUnits: () => [...lanes, lane("h2a-fixture-cond--lane4-010101.scope"), ...nonLane],
    }))).toMatchObject({ admitted: false, code: "lanes-total" });
  });

  it("docker-4: refuses the fourth active Docker test or e2e stack", () => {
    const testStacks = (count: number): string[] => Array.from({ length: count }, (_, index) => `app-test-${index}`);
    const productionStacks = ["app-prod", "app-staging", "cache", "web", "metrics"];

    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({
      composeProjects: () => [...testStacks(3), ...productionStacks],
    }))).toMatchObject({ admitted: true });

    // Fourth classified stack, every other project unchanged.
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({
      composeProjects: () => [...testStacks(3), "api-e2e", ...productionStacks],
    }))).toMatchObject({ admitted: false, outcome: "refuse", code: "docker", exitCode: 75 });

    // Degraded preservation of the wrapper classification: e2e prefix and suffix
    // both count, ordinary stacks never do.
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({
      composeProjects: () => ["e2e-web", "api-test", ...productionStacks],
    }))).toMatchObject({ admitted: true });
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({
      composeProjects: () => ["e2e-web", "api-test", "test-db", "web-e2e"],
    }))).toMatchObject({ admitted: false, code: "docker" });
  });

  it("load-off-default: load never gates unless the owner enables it, and then it queues", () => {
    const loadedHost = hostDeps({ load1: () => 40, cores: () => 2 });

    // Owner decision 09/12 is preserved: a heavily loaded host still admits.
    expect(evaluateAgyCageAdmission(REQUEST, loadedHost)).toMatchObject({ admitted: true });
    expect(evaluateAgyCageAdmission(REQUEST, { ...loadedHost, loadGating: false })).toMatchObject({ admitted: true });

    // Optional gating queues FIFO for C3 instead of refusing with 75.
    const queued = evaluateAgyCageAdmission(REQUEST, { ...loadedHost, loadGating: true });
    expect(queued).toMatchObject({ admitted: false, outcome: "queue", code: "load" });
    expect(Object.hasOwn(queued, "exitCode")).toBe(false);

    // Load equal to the core count is saturated but not above it.
    expect(evaluateAgyCageAdmission(REQUEST, {
      ...hostDeps(), loadGating: true, load1: () => 2, cores: () => 2,
    })).toMatchObject({ admitted: true });
  });

  it("request-conductor: an invalid conductor is refused instead of counted", () => {
    // CONDUCTOR_RE, as agy-cage-policy.ts validates it: the caller cannot smuggle a unit name,
    // a path or a separator in and charge lanes to something that is not a conductor.
    for (const conductor of ["", "..", "a/b", " space", "x".repeat(65)]) {
      expect(evaluateAgyCageAdmission({ conductor }, hostDeps())).toMatchObject({
        admitted: false,
        outcome: "refuse",
        code: "invalid-request",
        exitCode: 75,
      });
    }

    expect(evaluateAgyCageAdmission({ conductor: "fixture-cond.2" }, hostDeps())).toMatchObject({ admitted: true });
  });

  it("self-unit-excluded: only trusted deps state can exclude the unit we run in", () => {
    const own = "h2a-h-cond--lane0-010101.scope";
    const ours = Array.from({ length: 4 }, (_, index) => lane(`h2a-h-cond--lane${index}-010101.scope`));

    // Four of our own lanes trip the per-conductor cap.
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({ scopeUnits: () => ours }))).toMatchObject({
      admitted: false,
      code: "lanes-conductor",
    });

    // The unit this very execution runs in is not a lane against its own cap.
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps({ scopeUnits: () => ours, selfUnit: own }))).toMatchObject({
      admitted: true,
      measurements: { totalLanes: 3, conductorLanes: 3 },
    });
  });

  it("default-probes: every default parser reads an injected host output, none guesses", () => {
    expect(parseMemAvailableKiB("MemTotal: 32768000 kB\nMemAvailable:  16384000 kB\n")).toBe(16_384_000);
    expect(parseMemAvailableKiB("MemFree: 1024 kB\n")).toBeUndefined();
    expect(parseMemAvailableKiB("MemAvailable: 16384000 MB\n")).toBeUndefined();
    expect(statfsFreeBytes({ bavail: 3, bsize: 4096 })).toBe(12_288);

    const laneLine = "h2a-h-cond--lane0-010101.scope loaded active running H2A lane";
    const sessionLine = "h2a-session-7.scope loaded active running Terminal session";
    expect(parseScopeUnits({ status: 0, stdout: `${laneLine}\n${sessionLine}\n` })).toEqual([
      { unit: "h2a-h-cond--lane0-010101.scope", active: "active" },
      { unit: "h2a-session-7.scope", active: "active" },
    ]);
    expect(parseScopeUnits({ status: 0, stdout: "" })).toEqual([]);
    expect(parseScopeUnits({ error: new Error("systemctl missing"), status: null })).toBeUndefined();
    expect(parseScopeUnits({ status: 1, stdout: laneLine })).toBeUndefined();
    // Fail closed: a line the expected UNIT LOAD ACTIVE SUB DESCRIPTION shape does not fit
    // leaves every scope unmeasured instead of being dropped from the count.
    expect(parseScopeUnits({ status: 0, stdout: "warning: user manager is degraded\n" })).toBeUndefined();
    expect(parseScopeUnits({ status: 0, stdout: `${laneLine}\nsystemd-1.slice loaded active active\n` })).toBeUndefined();

    expect(parseComposeProjects({ status: 0, stdout: '[{"Name":"app-test-1","Status":"running(2)"}]' })).toEqual(["app-test-1"]);
    expect(parseComposeProjects({ status: 0, stdout: "[]" })).toEqual([]);
    // An absent binary means no Docker test stack exists, exactly as `command -v docker` did.
    expect(parseComposeProjects({ error: Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" }), status: null }))
      .toEqual([]);
    expect(parseComposeProjects({ error: new Error("Cannot connect to the Docker daemon"), status: null })).toBeUndefined();
    expect(parseComposeProjects({ status: 1, stdout: "" })).toBeUndefined();
    expect(parseComposeProjects({ status: 0, stdout: '[{"name":"app-test-1"}]' })).toBeUndefined();
    expect(parseComposeProjects({ status: 0, stdout: "compose is not a docker command" })).toBeUndefined();
  });

  it("probe-failure-closed: an unavailable required measurement refuses instead of admitting", () => {
    const failures: Partial<AgyCageAdmissionDeps>[] = [
      { diskFreeBytes: () => { throw new Error("statfs(/) failed"); } },
      { diskFreeBytes: () => undefined },
      { diskFreeBytes: () => Number.NaN },
      { diskFreeBytes: () => -1 },
      { memAvailableKiB: () => { throw new Error("/proc/meminfo unreadable"); } },
      { memAvailableKiB: () => undefined },
      { memAvailableKiB: () => Number.POSITIVE_INFINITY },
      { scopeUnits: () => { throw new Error("systemctl --user unavailable"); } },
      { scopeUnits: () => undefined },
      { scopeUnits: () => null as unknown as undefined },
      { composeProjects: () => { throw new Error("docker compose ls failed"); } },
      { composeProjects: () => undefined },
    ];

    for (const failure of failures) {
      expect(evaluateAgyCageAdmission(REQUEST, hostDeps(failure))).toMatchObject({
        admitted: false,
        outcome: "refuse",
        code: "probe-unavailable",
        exitCode: 75,
      });
    }

    // Enabled load gating cannot degrade into an admission without its probes.
    expect(evaluateAgyCageAdmission(REQUEST, {
      ...hostDeps(), loadGating: true, load1: () => undefined,
    })).toMatchObject({ admitted: false, code: "probe-unavailable" });
    expect(evaluateAgyCageAdmission(REQUEST, {
      ...hostDeps(), loadGating: true, cores: () => { throw new Error("os.availableParallelism failed"); },
    })).toMatchObject({ admitted: false, code: "probe-unavailable" });

    // The same benign host admits once every required measurement is available.
    expect(evaluateAgyCageAdmission(REQUEST, hostDeps())).toMatchObject({ admitted: true });
  });
});
