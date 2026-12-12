import { describe, expect, it } from "vitest";

import { CLI_UPGRADE_POLICY_BASE, parseCliUpgradePolicy, type CliUpgradePolicyDocument } from "./cli-upgrade-policy.js";
import {
  resolveCliUpgradeAct,
  scopeCandidates,
  type CliUpgradeCapabilityFacts,
} from "./cli-upgrade-event-resolver.js";

// Fictitious fixtures only. The resolver is pure: no policy file is read, no version is looked
// up, no process runs and no session is touched.
const owner = (decision: string) => ({ decision, by: "owner", at: "2027-01-12T09:14:00Z" });

function rules(answers: Record<string, Record<string, unknown>>): CliUpgradePolicyDocument {
  return parseCliUpgradePolicy(JSON.stringify({ schema: "h2a.cli-upgrade-policy.v1", answers })).policy;
}

const demonstrated: CliUpgradeCapabilityFacts = { installer: { claude: true }, restart: { claude: true } };
const undemonstrated: CliUpgradeCapabilityFacts = {};

describe("cli upgrade event resolver", () => {
  it("asks in first-event form when no rule answers a matching type", () => {
    const act = resolveCliUpgradeAct(
      CLI_UPGRADE_POLICY_BASE,
      { cli: "claude", eventTypes: ["restart.single", "restart.after-auto-install"] },
      undemonstrated,
    );

    expect(act.verdict).toBe("ask-first");
    expect(act.first).toBe(true);
    expect(act.types.map((entry) => [entry.eventType, entry.answer, entry.scope])).toEqual([
      ["restart.single", "unanswered", undefined],
      ["restart.after-auto-install", "unanswered", undefined],
    ]);
  });

  it("evaluates a recorded auto as ask when the capability is not demonstrated", () => {
    const act = resolveCliUpgradeAct(
      rules({ "install.available": { claude: owner("auto") } }),
      { cli: "claude", eventTypes: ["install.available"] },
      undemonstrated,
    );

    expect(act.verdict).toBe("ask");
    // A rule exists, so the question is not a first event: it offers no rule to record.
    expect(act.first).toBe(false);
    expect(act.types[0]).toMatchObject({ eventType: "install.available", answer: "auto", scope: "claude", notice: "auto-not-available" });
  });

  it("lets auto through only when the capability is demonstrated", () => {
    const act = resolveCliUpgradeAct(
      rules({ "install.available": { claude: owner("auto") } }),
      { cli: "claude", eventTypes: ["install.available"] },
      demonstrated,
    );

    expect(act.verdict).toBe("auto");
    expect(act.types[0]?.notice).toBeUndefined();
  });

  it("composes two types strictly: one ask among them asks", () => {
    const act = resolveCliUpgradeAct(
      rules({ "restart.single": { claude: owner("auto") }, "restart.after-auto-install": { claude: owner("ask") } }),
      { cli: "claude", eventTypes: ["restart.single", "restart.after-auto-install"] },
      demonstrated,
    );

    expect(act.verdict).toBe("ask");
    expect(act.types.map((entry) => entry.verdict)).toEqual(["auto", "ask"]);
  });

  it("refuses as soon as one matching type is never", () => {
    const act = resolveCliUpgradeAct(
      rules({ "restart.single": { claude: owner("auto") }, "restart.after-auto-install": { claude: owner("never") } }),
      { cli: "claude", eventTypes: ["restart.after-auto-install", "restart.single"] },
      demonstrated,
    );

    expect(act.verdict).toBe("never");
    expect(act.types.filter((entry) => entry.verdict === "never")).toHaveLength(1);
  });

  it("looks the exact CLI up first, then falls back to *", () => {
    const policy = rules({ "install.available": { "*": owner("never"), claude: owner("auto") }, "restart.single": { "*": owner("ask") } });

    expect(resolveCliUpgradeAct(policy, { cli: "claude", eventTypes: ["install.available"] }, demonstrated).verdict).toBe("auto");
    expect(resolveCliUpgradeAct(policy, { cli: "codex", eventTypes: ["install.available"] }, demonstrated).verdict).toBe("never");

    const fallback = resolveCliUpgradeAct(policy, { cli: "codex", eventTypes: ["restart.single"] }, demonstrated);
    expect(fallback.verdict).toBe("ask");
    // The reported scope is the one the rule was found at, so a notice can name it.
    expect(fallback.types[0]?.scope).toBe("*");
  });

  it("reads restart.fleet at * only, and needs no per-CLI capability for it", () => {
    expect(scopeCandidates("restart.fleet", "claude")).toEqual(["*"]);
    expect(scopeCandidates("install.available", "claude")).toEqual(["claude", "*"]);

    const act = resolveCliUpgradeAct(
      rules({ "restart.fleet": { "*": owner("auto") } }),
      { cli: "*", eventTypes: ["restart.fleet"] },
      undemonstrated,
    );

    expect(act.verdict).toBe("auto");
  });

  it("does not gate release.cli-undemonstrable on a capability: the proof is the fact", () => {
    const act = resolveCliUpgradeAct(
      rules({ "release.cli-undemonstrable": { claude: owner("auto") } }),
      { cli: "claude", eventTypes: ["release.cli-undemonstrable"] },
      undemonstrated,
    );

    expect(act.verdict).toBe("auto");
    expect(act.types[0]?.notice).toBeUndefined();
  });

  it("evaluates a repeated type once", () => {
    const act = resolveCliUpgradeAct(
      rules({ "restart.single": { claude: owner("never") } }),
      { cli: "claude", eventTypes: ["restart.single", "restart.single"] },
      demonstrated,
    );

    expect(act.types).toHaveLength(1);
    expect(act.verdict).toBe("never");
  });

  it("never reads an act that matches no type as a go-ahead", () => {
    const act = resolveCliUpgradeAct(CLI_UPGRADE_POLICY_BASE, { cli: "claude", eventTypes: [] }, demonstrated);

    expect(act.verdict).toBe("ask-first");
    expect(act.types).toEqual([]);
  });
});
