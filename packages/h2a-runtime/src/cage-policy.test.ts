import { describe, expect, it } from "vitest";

import {
  assertCageFloor,
  CAGE_CONTROL_NAMES,
  CAGE_CONTROL_VALUES,
  CAGE_FLOOR_CONTROLS,
  controlRank,
  isAtLeastAsStrict,
  validateCagePolicy,
  type CageControl,
  type CagePolicyDocument,
} from "./cage-policy.js";

// Fictitious fixtures only (r3: all sample names and values are fictitious).
function policy(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "h2a.cage-policy.v1",
    name: "demo-open",
    version: "1",
    controls: {
      engineSockets: "masked",
      jobs: "api",
      spool: "isolated",
      network: "shared",
      userBus: "shared",
    },
    ...overrides,
  };
}

describe("cage policy schema h2a.cage-policy.v1 (A1)", () => {
  it("a policy exposing an engine socket, or with an unknown control, is accepted", () => {
    const exposingSocket = policy({
      controls: { ...policy().controls as Record<string, string>, engineSockets: "exposed" },
    });
    expect(() => validateCagePolicy(exposingSocket)).toThrow(/engineSockets.*floor/i);

    const unknownControl = policy({
      controls: { ...(policy().controls as Record<string, string>), turbo: "on" },
    });
    expect(() => validateCagePolicy(unknownControl)).toThrow(/unknown control.*turbo/i);
  });

  it("refuses every attempt to configure the floor away", () => {
    for (const [control, value] of [
      ["engineSockets", "exposed"],
      ["engineSockets", "shared"],
      ["jobs", "raw"],
      ["jobs", "shell"],
      ["spool", "shared"],
      ["spool", "host"],
    ] as const) {
      const doc = policy({
        controls: { ...(policy().controls as Record<string, string>), [control]: value },
      });
      expect(() => validateCagePolicy(doc), `${control}=${value}`).toThrow(/floor/i);
      expect(() => assertCageFloor({ [control]: value } as never), `${control}=${value}`).toThrow(/floor/i);
    }
    expect(CAGE_FLOOR_CONTROLS).toEqual(["engineSockets", "jobs", "spool"]);
    expect(() => assertCageFloor({ engineSockets: "masked", jobs: "api", spool: "isolated" })).not.toThrow();
  });

  it("accepts a valid policy and returns a normalized copy", () => {
    const doc = validateCagePolicy(policy({ version: 2 }));
    expect(doc.schema).toBe("h2a.cage-policy.v1");
    expect(doc.name).toBe("demo-open");
    expect(doc.version).toBe("2");
    expect(doc.controls.network).toBe("shared");
    expect(doc.controls.engineSockets).toBe("masked");
  });

  it("refuses an unknown control value, a wrong schema and unknown top-level keys", () => {
    const badValue = policy({
      controls: { ...(policy().controls as Record<string, string>), userBus: "sometimes" },
    });
    expect(() => validateCagePolicy(badValue)).toThrow(/unknown value.*userBus.*sometimes/i);
    expect(() => validateCagePolicy(policy({ schema: "h2a.cage-policy.v9" }))).toThrow(/schema/i);
    expect(() => validateCagePolicy(policy({ surprise: true }))).toThrow(/unknown field.*surprise/i);
    expect(() => validateCagePolicy(null)).toThrow(/policy/i);
    expect(() => validateCagePolicy(policy({ controls: [] }))).toThrow(/controls/i);
    expect(() => validateCagePolicy(policy({ name: "" }))).toThrow(/name/i);
    expect(() => validateCagePolicy(policy({ version: "next" }))).toThrow(/version/i);
  });

  it("requires a host allowlist for the relay network value only", () => {
    const relayNoAllow = policy({
      controls: { ...(policy().controls as Record<string, string>), network: "relay" },
    });
    expect(() => validateCagePolicy(relayNoAllow)).toThrow(/relayAllow/i);

    const relayOk: CagePolicyDocument = validateCagePolicy({
      ...relayNoAllow,
      relayAllow: ["registry.example.invalid"],
    });
    expect(relayOk.controls.network).toBe("relay");
    expect(relayOk.relayAllow).toEqual(["registry.example.invalid"]);

    expect(() => validateCagePolicy({ ...relayNoAllow, relayAllow: ["bad host!"] })).toThrow(/relayAllow/i);
    expect(() => validateCagePolicy({ ...relayNoAllow, relayAllow: [] })).toThrow(/relayAllow/i);
  });

  it("orders every control from open to strict", () => {
    expect(controlRank("network", "shared")).toBe(0);
    expect(controlRank("network", "relay")).toBe(1);
    expect(controlRank("home", "host-readonly")).toBeLessThan(controlRank("home", "allowlist"));
    expect(controlRank("engineSockets", "masked")).toBe(0);
    expect(() => controlRank("userBus", "sometimes" as never)).toThrow(/unknown value/i);
    expect(() => controlRank("turbo" as never, "on" as never)).toThrow(/unknown control/i);
    expect(CAGE_CONTROL_NAMES).toContain("secrets");
    expect(CAGE_CONTROL_NAMES).toContain("account");
  });

  it("compares policies control by control (at least as strict)", () => {
    const open = { network: "shared", home: "host-readonly" } as const;
    const stricter = { network: "relay", home: "host-readonly" } as const;
    const looser = { network: "shared", home: "host-readonly", userBus: "shared" } as const;
    expect(isAtLeastAsStrict(stricter, open)).toBe(true);
    expect(isAtLeastAsStrict(open, stricter)).toBe(false);
    expect(isAtLeastAsStrict(open, open)).toBe(true);
    // A missing control never counts as at least as strict (fail closed).
    expect(isAtLeastAsStrict({ network: "relay" }, { ...open, userBus: "masked" } as const)).toBe(false);
    expect(isAtLeastAsStrict(looser, open)).toBe(true);
  });

  it("freezes the exported floor tables, so no policy can widen them at runtime (P1)", () => {
    expect(Object.isFrozen(CAGE_CONTROL_VALUES)).toBe(true);
    for (const control of CAGE_CONTROL_NAMES) expect(Object.isFrozen(CAGE_CONTROL_VALUES[control])).toBe(true);
    expect(Object.isFrozen(CAGE_CONTROL_NAMES)).toBe(true);
    expect(Object.isFrozen(CAGE_FLOOR_CONTROLS)).toBe(true);

    const table = CAGE_CONTROL_VALUES as unknown as Record<string, string[]>;
    expect(() => { table.jobs = ["raw"]; }).toThrow(TypeError);
    expect(() => { table.jobs[0] = "raw"; }).toThrow(TypeError);
    expect(() => { (CAGE_CONTROL_NAMES as CageControl[]).push("turbo" as CageControl); }).toThrow(TypeError);
    expect(() => { (CAGE_FLOOR_CONTROLS as CageControl[]).pop(); }).toThrow(TypeError);
    expect(CAGE_CONTROL_VALUES.jobs).toEqual(["api"]);
    expect(CAGE_CONTROL_VALUES.spool).toEqual(["isolated"]);
    expect(CAGE_FLOOR_CONTROLS).toEqual(["engineSockets", "jobs", "spool"]);
  });

  it("validates both control sets before comparing, including unreferenced controls (P1)", () => {
    const reference = { network: "shared" } as const;
    expect(isAtLeastAsStrict(reference, reference)).toBe(true);
    expect(isAtLeastAsStrict({ network: "shared", engineSockets: "masked" }, reference)).toBe(true);
    // A floor breach on a control the reference never mentions must still refuse.
    expect(() => isAtLeastAsStrict({ engineSockets: "exposed" } as never, reference)).toThrow(/floor/i);
    expect(() => isAtLeastAsStrict({ network: "relay", userBus: "sometimes" } as never, reference)).toThrow(/unknown value.*userBus/i);
    expect(() => isAtLeastAsStrict(reference, { network: "shared", turbo: "on" } as never)).toThrow(/unknown control.*turbo/i);
    expect(() => isAtLeastAsStrict(null as never, reference)).toThrow(/controls/i);
  });

  it("refuses non-plain documents and prototype-inherited required fields (P2)", () => {
    class Shaped {
      schema = "h2a.cage-policy.v1";
      name = "demo-open";
      version = "1";
      controls = { network: "shared" };
    }
    expect(() => validateCagePolicy(new Shaped())).toThrow(/plain object/i);
    expect(() => validateCagePolicy(new Date())).toThrow(/plain object/i);
    expect(() => validateCagePolicy(new Map())).toThrow(/plain object/i);

    const inherited = Object.create({ schema: "h2a.cage-policy.v1", name: "demo-open", version: "1" }) as Record<string, unknown>;
    inherited.controls = { network: "shared" };
    expect(() => validateCagePolicy(inherited)).toThrow(/plain object/i);

    const noOwnSchema: Record<string, unknown> = Object.assign(Object.create(null) as Record<string, unknown>, {
      name: "demo-open",
      version: "1",
      controls: { network: "shared" },
    });
    expect(() => validateCagePolicy(noOwnSchema)).toThrow(/schema/i);
  });

  it("normalizes only safe integer versions and always honours VERSION_RE (P2)", () => {
    for (const version of [1e21, 2 ** 53, 1.5, -1, 0, Number.POSITIVE_INFINITY]) {
      expect(() => validateCagePolicy(policy({ version })), `version=${String(version)}`).toThrow(/version/i);
    }
    const max = validateCagePolicy(policy({ version: Number.MAX_SAFE_INTEGER }));
    expect(max.version).toBe("9007199254740991");
    expect(max.version).toMatch(/^\d+(\.\d+)*$/);
    expect(validateCagePolicy(policy({ version: 7 })).version).toBe("7");
  });
});
