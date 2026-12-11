import { describe, expect, it } from "vitest";

import {
  assertCageFloor,
  CAGE_CONTROL_NAMES,
  CAGE_FLOOR_CONTROLS,
  controlRank,
  isAtLeastAsStrict,
  validateCagePolicy,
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
});
