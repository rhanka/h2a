import { describe, expect, it } from "vitest";

import {
  CLI_UPGRADE_POLICY_BASE,
  CLI_UPGRADE_POLICY_SCHEMA,
  mergeCliUpgradePolicyDocument,
  parseCliUpgradePolicy,
} from "./cli-upgrade-policy.js";

// Fictitious fixtures only: no test reads the operator's real policy file.
const owner = { decision: "auto", by: "owner", at: "2027-01-12T09:14:00Z", questionId: "q-3f9a" };

function policy(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: CLI_UPGRADE_POLICY_SCHEMA,
    recipient: "swarm",
    default: { channel: "installed" },
    cli: { codex: { channel: "latest" } },
    restart: { cooldownHours: 6 },
    answers: { "install.available": { claude: { ...owner } } },
    grants: [],
    ...overrides,
  };
}

describe("CLI upgrade policy schema h2a.cli-upgrade-policy.v1 (W10)", () => {
  it("gives the answer-free base policy when no operator file exists", () => {
    const read = parseCliUpgradePolicy(undefined);
    expect(read.source).toBe("base");
    expect(read.ignored).toEqual([]);
    expect(read.policy).toEqual({
      schema: "h2a.cli-upgrade-policy.v1",
      recipient: "swarm",
      default: { channel: "installed" },
      cli: {},
      restart: { cooldownHours: 6 },
      answers: {},
      grants: [],
    });
    expect(read.policy.answers).toEqual({});
    expect(read.policy.grants).toEqual([]);
    expect(CLI_UPGRADE_POLICY_BASE.schema).toBe("h2a.cli-upgrade-policy.v1");
    // No answer is shipped: with no file every type is proposed, never applied.
    expect(Object.keys(CLI_UPGRADE_POLICY_BASE.answers)).toEqual([]);
  });

  it("ignores one invalid entry alone and keeps the valid ones", () => {
    const read = mergeCliUpgradePolicyDocument(
      policy({
        answers: {
          "install.available": {
            claude: { ...owner },
            kiri: { decision: "auto", by: "agent", at: "2027-01-12T09:20:00Z" },
          },
          "install.teleport": { claude: { ...owner } },
        },
      }),
    );
    expect(read.source).toBe("file");
    expect(Object.keys(read.policy.answers)).toEqual(["install.available"]);
    expect(Object.keys(read.policy.answers["install.available"])).toEqual(["claude"]);
    expect(read.policy.answers["install.available"].claude.decision).toBe("auto");
    expect(read.ignored.map((entry) => entry.path).sort()).toEqual([
      "answers.install.available.kiri",
      "answers.install.teleport",
    ]);
    expect(read.ignored.find((entry) => entry.path.endsWith("kiri"))?.reason).toMatch(/owner/i);
  });

  it("gives cooldownHours 6 when the operator value is not a finite positive number", () => {
    for (const cooldownHours of [0, -3, "6", null, Number.POSITIVE_INFINITY, Number.NaN]) {
      const read = mergeCliUpgradePolicyDocument(policy({ restart: { cooldownHours } }));
      expect(read.policy.restart.cooldownHours, String(cooldownHours)).toBe(6);
      expect(read.ignored.map((entry) => entry.path), String(cooldownHours)).toEqual(["restart.cooldownHours"]);
    }
    const valid = mergeCliUpgradePolicyDocument(policy({ restart: { cooldownHours: 2 } }));
    expect(valid.policy.restart.cooldownHours).toBe(2);
    expect(valid.ignored).toEqual([]);
  });

  it("ignores the whole file for any other schema id, including the superseded /1 form", () => {
    for (const schema of ["h2a.cli-upgrade-policy/1", "h2a.cli-upgrade-policy.v2", "", undefined, 1]) {
      const read = mergeCliUpgradePolicyDocument(policy({ schema }));
      expect(read.source, String(schema)).toBe("base");
      expect(read.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
      expect(read.ignored.map((entry) => entry.path), String(schema)).toEqual(["schema"]);
      expect(read.ignored[0].reason).toMatch(/cli-upgrade-policy\.v1/);
    }
    expect(parseCliUpgradePolicy("{ not json").source).toBe("base");
    expect(parseCliUpgradePolicy("{ not json").policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(parseCliUpgradePolicy("{ not json").ignored[0].path).toBe("file");
    expect(mergeCliUpgradePolicyDocument([]).source).toBe("base");
  });

  it("merges each valid field over the base, leaving the rest of the base intact", () => {
    const read = parseCliUpgradePolicy(
      JSON.stringify(
        policy({
          recipient: "demo-swarm",
          default: { channel: "latest" },
          cli: { codex: { channel: "latest" }, h2a: { channel: "next" } },
          restart: { cooldownHours: 2.5 },
          answers: {
            "install.version-age": {
              "*": { decision: "auto", by: "owner", at: "2027-01-13T08:02:00Z", params: { minAgeHours: 24 } },
            },
          },
          grants: [
            {
              id: "g-0007",
              eventType: "restart.single",
              scope: "claude",
              subject: "demo-lane-3",
              questionId: "q-b115",
              by: "owner",
              at: "2027-01-15T14:30:00Z",
              expiresAt: "2027-01-15T15:00:00Z",
            },
          ],
        }),
      ),
    );
    expect(read.source).toBe("file");
    expect(read.ignored).toEqual([]);
    expect(read.policy.recipient).toBe("demo-swarm");
    expect(read.policy.default.channel).toBe("latest");
    expect(read.policy.cli).toEqual({ codex: { channel: "latest" }, h2a: { channel: "next" } });
    expect(read.policy.restart.cooldownHours).toBe(2.5);
    expect(read.policy.answers["install.version-age"]["*"].params?.minAgeHours).toBe(24);
    expect(read.policy.grants.map((grant) => grant.id)).toEqual(["g-0007"]);
  });

  it("ignores a rule the schema forbids, alone, and keeps its siblings", () => {
    const read = mergeCliUpgradePolicyDocument(
      policy({
        answers: {
          "install.version-age": {
            claude: { decision: "never", by: "owner", at: "2027-01-12T09:14:00Z" },
            codex: { decision: "auto", by: "owner", at: "2027-01-12T09:14:00Z", params: { minAgeHours: 24 } },
          },
          "restart.fleet": {
            claude: { decision: "auto", by: "owner", at: "2027-01-12T09:14:00Z" },
            "*": { decision: "auto", by: "owner", at: "2027-01-12T09:14:00Z", note: "x".repeat(201) },
          },
        },
      }),
    );
    expect(Object.keys(read.policy.answers["install.version-age"])).toEqual(["codex"]);
    expect(read.policy.answers["restart.fleet"]).toBeUndefined();
    expect(read.ignored.map((entry) => entry.path).sort()).toEqual([
      "answers.install.version-age.claude",
      "answers.restart.fleet.*",
      "answers.restart.fleet.claude",
    ]);
  });

  it("ignores an invalid grant alone, including the latest expiry that can never be later", () => {
    const read = mergeCliUpgradePolicyDocument(
      policy({
        grants: [
          { id: "g-0007", eventType: "restart.single", scope: "claude", subject: "demo-lane-3", questionId: "q-1", by: "owner", at: "2027-01-15T14:30:00Z", expiresAt: "2027-01-15T15:00:00Z" },
          { id: "g-0007", eventType: "restart.single", scope: "claude", subject: "demo-lane-4", questionId: "q-2", by: "owner", at: "2027-01-15T14:30:00Z", expiresAt: "2027-01-15T15:00:00Z" },
          { id: "g-0008", eventType: "restart.single", scope: "claude", subject: "demo-lane-5", questionId: "q-3", by: "owner", at: "2027-01-15T14:30:00Z", expiresAt: "2027-01-15T14:30:00Z" },
          { id: "g-0009", eventType: "restart.single", scope: "claude", subject: "demo-lane-6", questionId: "q-4", by: "owner", at: "2027-01-15T14:30:00Z" },
        ],
      }),
    );
    expect(read.policy.grants.map((grant) => grant.id)).toEqual(["g-0007"]);
    expect(read.ignored.map((entry) => entry.path)).toEqual(["grants[1]", "grants[2]", "grants[3]"]);
  });

  it("ignores unknown top-level fields silently, for forward compatibility", () => {
    const read = mergeCliUpgradePolicyDocument(policy({ ceilings: { installs: 1 }, autoOffer: true }));
    expect(read.source).toBe("file");
    expect(read.ignored).toEqual([]);
    expect(read.policy).not.toHaveProperty("ceilings");
  });

  it("drops an invalid per-CLI or default channel alone and keeps the base default", () => {
    const read = mergeCliUpgradePolicyDocument(
      policy({ default: { channel: 3 }, cli: { codex: { channel: "latest" }, muse: { channel: "" }, agy: "latest" } }),
    );
    expect(read.policy.default.channel).toBe("installed");
    expect(read.policy.cli).toEqual({ codex: { channel: "latest" } });
    expect(read.ignored.map((entry) => entry.path).sort()).toEqual([
      "cli.agy",
      "cli.muse",
      "default.channel",
    ]);
  });

  it("falls back to the base when the schema value cannot be turned into text", () => {
    // JSON.parse keeps `toString` as an own, non-callable property: any String() call throws.
    const read = parseCliUpgradePolicy('{"schema": {"toString": "not callable"}}');
    expect(read.source).toBe("base");
    expect(read.policy).toEqual(CLI_UPGRADE_POLICY_BASE);
    expect(read.ignored.map((entry) => entry.path)).toEqual(["schema"]);
    expect(read.ignored[0].reason).toMatch(/cli-upgrade-policy\.v1/);
  });

  it("ignores a grant whose eventType cannot be turned into text, keeping its valid neighbours", () => {
    const read = mergeCliUpgradePolicyDocument(
      policy({
        grants: [
          { id: "g-0007", eventType: "restart.single", scope: "claude", subject: "demo-lane-3", questionId: "q-1", by: "owner", at: "2027-01-15T14:30:00Z", expiresAt: "2027-01-15T15:00:00Z" },
          { id: "g-0008", eventType: { toString: "not callable" }, scope: "claude", subject: "demo-lane-4", questionId: "q-2", by: "owner", at: "2027-01-15T14:30:00Z", expiresAt: "2027-01-15T15:00:00Z" },
          { id: "g-0009", eventType: "restart.single", scope: "claude", subject: "demo-lane-5", questionId: "q-3", by: "owner", at: "2027-01-15T14:30:00Z", expiresAt: "2027-01-15T15:00:00Z" },
        ],
      }),
    );
    expect(read.source).toBe("file");
    expect(read.policy.grants.map((grant) => grant.id)).toEqual(["g-0007", "g-0009"]);
    expect(read.policy.grants.map((grant) => grant.eventType)).toEqual(["restart.single", "restart.single"]);
    expect(read.ignored.map((entry) => entry.path)).toEqual(["grants[1]"]);
    expect(read.ignored[0].reason).toMatch(/event type/i);
  });

  it("ignores a __proto__ CLI key instead of mutating the dictionary prototype", () => {
    // JSON.parse makes `__proto__` an own property, so Object.entries lists it.
    const cli = JSON.parse('{"codex": {"channel": "latest"}, "__proto__": {"channel": "next"}}');
    const read = mergeCliUpgradePolicyDocument(policy({ cli }));
    expect(read.source).toBe("file");
    expect(read.policy.cli).toEqual({ codex: { channel: "latest" } });
    expect(Object.keys(read.policy.cli)).toEqual(["codex"]);
    expect(Object.getPrototypeOf(read.policy.cli)).toBeNull();
    expect(Object.getPrototypeOf(read.policy.answers)).toBeNull();
    expect(read.ignored.map((entry) => entry.path)).toEqual(["cli.__proto__"]);
  });
});
