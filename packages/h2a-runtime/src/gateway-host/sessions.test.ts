import { beforeEach, describe, expect, it } from "vitest";
import { acquireSession, lookupToken, resetSessions, sessionCount } from "./sessions.js";

beforeEach(resetSessions);

describe("local gateway bearers", () => {
  it("are process-local, opaque and idempotent per session", async () => {
    const first = await acquireSession("session-a", { clientSessionId: "client-a" });
    const second = await acquireSession("session-a", { clientSessionId: "ignored" });
    expect(second.gatewayToken).toBe(first.gatewayToken);
    expect(sessionCount()).toBe(1);
    expect(await lookupToken(first.gatewayToken)).toMatchObject({
      sessionId: "session-a", clientSessionId: "client-a",
    });
    expect(first.gatewayToken).not.toContain("session-a");
  });

  it("B4: the established profile is immutable per session - a contradictory re-acquisition is refused and mints nothing", async () => {
    const first = await acquireSession("session-b4", { profile: "claude" });
    const same = await acquireSession("session-b4", { profile: "claude" });
    expect(same.gatewayToken).toBe(first.gatewayToken);
    // A re-acquisition naming another profile is refused, never a new token:
    // the profile established server-side at first mint is the only source.
    await expect(acquireSession("session-b4", { profile: "codex" })).rejects.toThrow(/profile/);
    await expect(acquireSession("session-b4", { profile: "codex" })).rejects.toThrow(/profile/);
    expect(sessionCount()).toBe(1);
    expect((await lookupToken(first.gatewayToken))?.profile).toBe("claude");
    // A re-acquisition with no profile claim keeps the established bearer.
    const unclaimed = await acquireSession("session-b4", {});
    expect(unclaimed.gatewayToken).toBe(first.gatewayToken);
    expect((await lookupToken(first.gatewayToken))?.profile).toBe("claude");
    // A legacy profile-less session is established too: claiming a profile
    // afterwards is contradictory and refused, never an in-place upgrade
    // and never a replacement token.
    const legacy = await acquireSession("session-b4-legacy", {});
    await expect(acquireSession("session-b4-legacy", { profile: "claude" })).rejects.toThrow(/profile/);
    expect(sessionCount()).toBe(2);
    expect((await lookupToken(legacy.gatewayToken))?.profile).toBeUndefined();
  });

  it("does not accept a fabricated bearer", async () => {
    expect(await lookupToken("gw-v2-fabricated")).toBeUndefined();
  });
});
