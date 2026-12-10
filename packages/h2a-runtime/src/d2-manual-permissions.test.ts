import { describe, expect, it } from "vitest";
import { buildAgentLaunchArgs } from "./agent-launch-args.js";
import { assertManualArgv, D2_MANUAL_SETTINGS, isD2ProxiedClaude } from "./protocol-local.js";
import { localResumeArgs, localStartArgs } from "./index.js";

describe("T8: manual permissions at launch and resume (R4)", () => {
  it("fresh and resumed proxied Claude argv enforce manual permissions", () => {
    expect(JSON.parse(D2_MANUAL_SETTINGS)).toEqual({
      permissions: { defaultMode: "default", disableAutoMode: "disable" },
      useAutoModeDuringPlan: false,
    });
    expect(isD2ProxiedClaude("claude", "gateway")).toBe(true);
    expect(isD2ProxiedClaude("claude-code", "gateway")).toBe(true);
    expect(isD2ProxiedClaude("claude", "direct")).toBe(false);
    expect(isD2ProxiedClaude("codex", "gateway")).toBe(false);
    const fresh = buildAgentLaunchArgs({ profile: "claude", prompt: "go", gatewayProxied: true });
    expect(fresh[fresh.indexOf("--permission-mode") + 1]).toBe("default");
    expect(fresh).toContain(D2_MANUAL_SETTINGS);
    const resumed = buildAgentLaunchArgs({ profile: "claude", resumeId: "conv-1", gatewayProxied: true });
    expect(resumed).toContain("--permission-mode");
    expect(resumed).toContain(D2_MANUAL_SETTINGS);
    expect(localResumeArgs("claude", "conv-1", { manual: true })).toContain(D2_MANUAL_SETTINGS);
    expect(localStartArgs("claude", { manual: true })).toContain("--permission-mode");
    expect(buildAgentLaunchArgs({ profile: "claude", prompt: "go" })).not.toContain("--permission-mode");
    expect(localResumeArgs("claude", "conv-1", {})).not.toContain("--permission-mode");
    expect(() => assertManualArgv(fresh, true)).not.toThrow();
  });

  it("conflicting permission configurations fail closed", () => {
    for (const bad of [
      ["--permission-mode", "bypassPermissions"],
      ["--permission-mode", "acceptEdits"],
      ["--permission-mode=bypassPermissions"],
      ["--dangerously-skip-permissions"],
      ["--settings", JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } })],
      ["--settings", JSON.stringify({ permissions: { disableAutoMode: "allow" } })],
      ["--settings", JSON.stringify({ useAutoModeDuringPlan: true })],
      ["--settings", "settings.json"],
    ]) {
      expect(() => assertManualArgv(bad)).toThrow();
    }
    expect(() => assertManualArgv(["--model", "x"], true)).toThrow();
  });
});
