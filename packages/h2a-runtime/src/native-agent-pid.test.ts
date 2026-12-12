import { describe, expect, it } from "vitest";

import { nativeAgentPid } from "./native-agent-presence.js";

/**
 * Review #698 point 5: the pid a native launch reports is the pty LEADER —
 * `/bin/bash -lc LOCAL_WRAPPER`, which runs the agent in a sub-shell and then
 * `exec /bin/bash -l` in the SAME pid with the SAME start-time. Persisting it
 * as the agent pid makes an empty login shell look like a live agent to every
 * pid-based guard (`proven = true`). Only the group the agent owns is the agent.
 */
describe("nativeAgentPid — never the wrapper shell", () => {
  const launchState = (over: Record<string, unknown> = {}) => ({
    pid: 7001,
    foregroundProcessGroup: 7001,
    applicationFacet: "cli" as const,
    applicationIncarnation: "inc-1",
    foregroundRevision: 1,
    ...over,
  });

  it("refuses the pty leader when the trusted agent owns its own group", () => {
    // forkpty guardian / wrapper exec into the agent: group == pid.
    expect(nativeAgentPid(launchState())).toBeUndefined();
  });

  it("returns the agent's own group when it differs from the leader", () => {
    expect(nativeAgentPid(launchState({ foregroundProcessGroup: 7002 }))).toBe(7002);
  });

  it("returns nothing for a session that already dropped to a shell", () => {
    expect(nativeAgentPid(launchState({
      foregroundProcessGroup: 7002,
      applicationFacet: "shell",
      applicationIncarnation: null,
    }))).toBeUndefined();
  });

  it("returns nothing when the host reports no application facet", () => {
    expect(nativeAgentPid(launchState({
      foregroundProcessGroup: 7002,
      applicationFacet: "unknown",
    }))).toBeUndefined();
  });

  it("returns nothing without a usable group", () => {
    expect(nativeAgentPid(launchState({ foregroundProcessGroup: null }))).toBeUndefined();
    expect(nativeAgentPid(launchState({ foregroundProcessGroup: 0 }))).toBeUndefined();
    expect(nativeAgentPid(undefined)).toBeUndefined();
  });

  it("returns nothing from a host that reports no foreground revision", () => {
    // A pre-facet host: its pid is the wrapper, and nothing proves otherwise.
    expect(nativeAgentPid({ pid: 7001, foregroundProcessGroup: 7002, applicationFacet: "cli" })).toBeUndefined();
  });
});
