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

  it("B4: the profile is immutable per bearer - a conflicting re-acquisition mints a new token", async () => {
    const first = await acquireSession("session-b4", { profile: "claude" });
    const same = await acquireSession("session-b4", { profile: "claude" });
    expect(same.gatewayToken).toBe(first.gatewayToken);
    const other = await acquireSession("session-b4", { profile: "codex" });
    expect(other.gatewayToken).not.toBe(first.gatewayToken);
    // The old bearer keeps the policy it was minted with.
    expect((await lookupToken(first.gatewayToken))?.profile).toBe("claude");
    expect((await lookupToken(other.gatewayToken))?.profile).toBe("codex");
    const again = await acquireSession("session-b4", { profile: "codex" });
    expect(again.gatewayToken).toBe(other.gatewayToken);
    // A legacy profile-less bearer is never upgraded in place either.
    const legacy = await acquireSession("session-b4-legacy", {});
    const upgraded = await acquireSession("session-b4-legacy", { profile: "claude" });
    expect(upgraded.gatewayToken).not.toBe(legacy.gatewayToken);
    expect((await lookupToken(legacy.gatewayToken))?.profile).toBeUndefined();
    expect((await lookupToken(upgraded.gatewayToken))?.profile).toBe("claude");
  });

  it("does not accept a fabricated bearer", async () => {
    expect(await lookupToken("gw-v2-fabricated")).toBeUndefined();
  });
});
