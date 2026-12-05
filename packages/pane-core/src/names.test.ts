import { describe, expect, it } from "vitest";
import { checkLaunchName, displayNameOf, parsePaneName, suggestPaneName } from "./index.js";

describe("pane-core names", () => {
  it("reads the grammar <ws>-<role>[-<topic>][-<n>]", () => {
    expect(parsePaneName("stp-build-cp1a")).toEqual({ ws: "stp", role: "build", topic: "cp1a" });
    expect(parsePaneName("h2a-cond")).toEqual({ ws: "h2a", role: "cond" });
    expect(parsePaneName("h2a-review-2")).toEqual({ ws: "h2a", role: "review", n: 2 });
    expect(parsePaneName("orchard-ops-frost-watch-12")).toEqual({ ws: "orchard", role: "ops", topic: "frost-watch", n: 12 });
    for (const name of ["muse-cp1a", "stp-builder-cp1a", "STP-build-cp1a", "stp_build_cp1a", "stp-build-", "stp--build", "7up-build", "build", "",
      `stp-build-${"a".repeat(60)}`]) expect(parsePaneName(name)).toBeUndefined();
  });

  it("suggests a conforming name from the launch context and leaves tool and model words out", () => {
    const tools = ["muse", "claude", "codex", "fable"];
    expect(suggestPaneName("muse-cp1a", { ws: "stp", role: "build", tools })).toBe("stp-build-cp1a");
    expect(suggestPaneName("Reviewer_Frost Watch", { ws: "orchard", tools })).toBe("orchard-review-frost-watch");
    expect(suggestPaneName("claude", { ws: "orchard", tools })).toBe("orchard-assist");
    expect(suggestPaneName("orchard-conductor-2", { ws: "orchard" })).toBe("orchard-cond-2");
    const long = suggestPaneName(`graft-${"x".repeat(80)}`, { ws: "orchard", role: "ops" });
    expect([long.length, parsePaneName(long)?.role]).toEqual([64, "ops"]);
  });

  it("refuses a launch name outside the grammar or under another workspace, and lets a resumed session keep its name", () => {
    expect(checkLaunchName("stp-build-cp1a", { ws: "stp" })).toEqual({ ok: true });
    expect(checkLaunchName("muse-cp1a", { ws: "stp", role: "build", tools: ["muse"] })).toEqual({ ok: false, reason: "nonconforming-name", suggestion: "stp-build-cp1a" });
    expect(checkLaunchName("grove-build-cp1a", { ws: "stp" })).toEqual({ ok: false, reason: "foreign-workspace", suggestion: "stp-build-cp1a" });
    expect(checkLaunchName("muse-cp1a", { ws: "stp", resumed: true })).toEqual({ ok: true });
  });

  it("derives a display name for a row with no conforming name, first match wins", () => {
    expect(displayNameOf({ subagent: { id: "a0994bcaf3a0e3801", description: "Map the orchard", agentType: "Explore" } })).toEqual({ text: "sub · Map the orchard · Explore", source: "derived" });
    expect(displayNameOf({ subagent: { id: "a0994bcaf3a0e3801" }, name: "stp-build-cp1a" }).text).toBe("sub · a0994bcaf3");
    expect(displayNameOf({ laneName: "prune-row-7", external: { worktree: "frost" } })).toEqual({ text: "prune-row-7", source: "derived" });
    expect(displayNameOf({ name: "stp-build-cp1a", ws: "stp" })).toEqual({ text: "stp-build-cp1a", source: "conforming" });
    expect(displayNameOf({ name: "muse-cp1a", ws: "stp", role: "build" })).toEqual({ text: "≠ stp-build · muse-cp1a", source: "derived" });
    expect(displayNameOf({ name: "muse-cp1a" }).text).toBe("≠ muse-cp1a");
    expect(displayNameOf({ external: { recordName: "frost survey", nameSource: "user", mission: "ignored" } }).text).toBe("frost survey");
    expect(displayNameOf({ external: { recordName: "auto title", nameSource: "generated", worktree: "frost-watch" } }).text).toBe("ext · frost-watch");
    expect(displayNameOf({ external: { mission: "survey the north rows", worktree: "frost-watch" } }).text).toBe("ext · survey the north rows");
    expect(displayNameOf({ external: {} })).toEqual({ text: "", source: "unknown" });
  });
});
