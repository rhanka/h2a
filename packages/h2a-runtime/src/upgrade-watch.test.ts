import { describe, expect, it } from "vitest";

import {
  CLI_SOURCES,
  cliSource,
  compareSemver,
  compareToChannels,
  relationToChannel,
  type CliName,
} from "./upgrade-watch.js";

// Fictitious version values only.
describe("upgrade watch source table and comparator (W1, #838)", () => {
  it("installed equal to next and above latest gives ahead on latest and current on next", () => {
    expect(compareToChannels("2.1.346", { latest: "2.1.340", next: "2.1.346" })).toEqual({
      latest: "ahead",
      next: "current",
    });
    expect(relationToChannel("2.1.346", "2.1.340")).toBe("ahead");
    expect(relationToChannel("2.1.346", "2.1.346")).toBe("current");
    expect(relationToChannel("2.1.346", "2.1.350")).toBe("behind");
  });

  it("names, for each CLI, the registry followed and its dist-tags", () => {
    expect(CLI_SOURCES.map((source) => source.cli)).toEqual([
      "claude", "codex", "vibe", "muse", "agy", "h2a", "kiri",
    ]);
    expect(cliSource("claude")).toMatchObject({
      kind: "npm", packageName: "@anthropic-ai/claude-code",
      distTags: ["stable", "latest", "next"], versionScheme: "semver",
    });
    expect(cliSource("codex")).toMatchObject({
      kind: "npm", packageName: "@openai/codex", distTags: ["latest"],
    });
    expect(cliSource("h2a")).toMatchObject({
      kind: "npm", packageName: "@sentropic/h2a", distTags: ["latest", "next"],
    });
    expect(cliSource("vibe")).toMatchObject({
      kind: "pypi", packageName: "mistral-vibe", distTags: [],
    });
    expect(cliSource("kiri")).toMatchObject({
      kind: "apt", packageName: "kiri-lite", distTags: [], versionScheme: "debian",
    });
    expect(cliSource("muse")?.kind).toBe("source-gap");
    expect(cliSource("agy")?.kind).toBe("source-gap");
    expect(cliSource("unknown-cli")).toBeUndefined();
    const names: CliName[] = CLI_SOURCES.map((source) => source.cli);
    expect(names).toContain("claude");
  });

  it("compares strict semver, prerelease included, and refuses other strings", () => {
    expect(compareSemver("1.2.3", "1.2.3")).toBe(0);
    expect(compareSemver("1.2.4", "1.2.3")).toBe(1);
    expect(compareSemver("1.2.3", "1.2.4")).toBe(-1);
    expect(compareSemver("2.0.0-next.1", "1.9.9")).toBe(1);
    expect(compareSemver("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(compareSemver("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
    expect(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.beta")).toBe(-1);
    expect(compareSemver("not-a-version", "1.0.0")).toBeUndefined();
    expect(compareSemver("1.0", "1.0.0")).toBeUndefined();
    expect(relationToChannel("2.1.346", "next")).toBe("unknown");
    expect(relationToChannel("garbage", "2.1.346")).toBe("unknown");
    expect(compareToChannels("garbage", { latest: "1.0.0", next: "2.0.0" })).toEqual({
      latest: "unknown", next: "unknown",
    });
  });

  it("regression: accepts build metadata and ignores it in comparison", () => {
    expect(compareSemver("1.2.3+build.42", "1.2.3")).toBe(0);
    expect(compareSemver("1.2.3+build.42", "1.2.3+other.001-x")).toBe(0);
    expect(compareSemver("1.2.3-alpha+001", "1.2.3-alpha")).toBe(0);
    expect(compareSemver("1.2.3+", "1.2.3")).toBeUndefined();
    expect(compareSemver("1.2.3+build..42", "1.2.3")).toBeUndefined();
    expect(compareSemver("1.2.3+build_42", "1.2.3")).toBeUndefined();
    expect(relationToChannel("1.2.3+build.42", "1.2.3")).toBe("current");
  });

  it("regression: keeps integer precision beyond the safe-integer limit", () => {
    expect(compareSemver("9007199254740993.0.0", "9007199254740992.0.0")).toBe(1);
    expect(compareSemver("9007199254740992.0.0", "9007199254740993.0.0")).toBe(-1);
    expect(compareSemver("1.0.0-9007199254740993", "1.0.0-9007199254740992")).toBe(1);
    expect(compareSemver("1.0.0-9007199254740992", "1.0.0-9007199254740993")).toBe(-1);
  });

  it("regression: rejects versions surrounded by spaces", () => {
    expect(compareSemver(" 1.2.3", "1.2.3")).toBeUndefined();
    expect(compareSemver("1.2.3 ", "1.2.3")).toBeUndefined();
    expect(compareSemver("1.2.3", " 1.2.3")).toBeUndefined();
    expect(relationToChannel(" 1.2.3", "1.2.3")).toBe("unknown");
  });

  it("regression: cliSource returns undefined for inherited property names", () => {
    expect(cliSource("constructor")).toBeUndefined();
    expect(cliSource("toString")).toBeUndefined();
    expect(cliSource("__proto__")).toBeUndefined();
    expect(cliSource("hasOwnProperty")).toBeUndefined();
  });
});
