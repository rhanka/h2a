import { describe, expect, it } from "vitest";

import {
  getSessionProxyAdapter,
  resolveSessionProxyTarget,
  SESSION_PROXY_CATALOGUE,
  type SessionProxyTargetRequest,
} from "./capability-catalog.js";

// #771 Lot 1 (RULING R9-R10): mandatory red tests first —
// unknown version, unsupported target/effort, no fallback.
// Every id below is a public model id; no credential, no live session.
const PILOT: SessionProxyTargetRequest = {
  hostCli: "claude-code",
  cliVersion: "2.1.341",
  requestedModel: "claude-opus-5-5",
  requestedEffort: "high",
  targetModel: "muse-ember-1.1",
  targetEffort: "max",
};

describe("session-proxy Lot 1: supported pilot (Lot 0 evidence, Claude Code 2.1.341)", () => {
  it("resolves the exact field-verified pairing", () => {
    const res = resolveSessionProxyTarget(PILOT);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status).toBe("supported");
    expect(res.entry).toMatchObject({
      hostCli: "claude-code",
      cliVersion: "2.1.341",
      requestedModel: "claude-opus-5-5",
      requestedEffort: "high",
      targetModel: "muse-ember-1.1",
      targetEffort: "max",
      status: "supported",
      reason: null,
      target: {
        protocol: "anthropic-messages",
        contextLimitTokens: null,
        streaming: "unverified",
        toolCalls: "supported",
        structuredResponses: "unverified",
        reasoningSemantics: "request-effort-high-served-as-max",
      },
    });
  });

  it("carries the Lot 0 adapter facts for Claude Code 2.1.341", () => {
    const adapter = getSessionProxyAdapter("claude-code", "2.1.341");
    expect(adapter).toMatchObject({
      hostCli: "claude-code",
      cliVersion: "2.1.341",
      resumeMechanism: "resume-by-exact-conversation-id",
      crossContextResume: "human-confirmation-required-forks-to-new-conversation-id",
      gatewayProtocols: ["anthropic-messages"],
      gatewayAuth: "bearer-token",
      remoteControlUnderGateway: "refused",
      connectorsUnderGateway: "disabled",
      scheduleRestoration: "unsupported-native-session-only",
      safeTermination: "unverified",
      readinessDetection: "unverified",
      reversible: false,
    });
    const res = resolveSessionProxyTarget(PILOT);
    expect(res.ok && res.adapter).toEqual(adapter);
  });
});

describe("session-proxy Lot 1: unknown version or host refuses (fail closed)", () => {
  it.each(["2.1.340", "2.1.342", "2.2.0", "2.1", ""])(
    "refuses Claude Code version %j even for the pilot pairing",
    (cliVersion) => {
      const res = resolveSessionProxyTarget({ ...PILOT, cliVersion });
      expect(res).toMatchObject({ ok: false, status: "unsupported", reason: "unsupported_host_cli" });
      expect("entry" in res).toBe(false);
      expect(getSessionProxyAdapter("claude-code", cliVersion)).toBeUndefined();
    },
  );

  it.each(["codex", "muse", "agy", "vibe", "claude", "unknown-cli"])(
    "refuses host %j: no adapter contract is established yet",
    (hostCli) => {
      const res = resolveSessionProxyTarget({ ...PILOT, hostCli });
      expect(res).toMatchObject({ ok: false, status: "unsupported", reason: "unsupported_host_cli" });
      expect("entry" in res).toBe(false);
    },
  );
});

describe("session-proxy Lot 1: unsupported target or effort refuses, never substitutes", () => {
  it("refuses the explicit effort downgrade of the pilot target", () => {
    const res = resolveSessionProxyTarget({ ...PILOT, targetEffort: "high" });
    expect(res).toMatchObject({ ok: false, status: "unsupported", reason: "unsupported_target" });
    if (!res.ok) expect(res.detail).toContain("no-downgrade");
  });

  it("refuses an unknown target model id", () => {
    const res = resolveSessionProxyTarget({ ...PILOT, targetModel: "muse-ember-9.9" });
    expect(res).toMatchObject({ ok: false, status: "unsupported", reason: "unsupported_target" });
  });

  it("refuses a known target model in an unlisted pairing as unverified", () => {
    const res = resolveSessionProxyTarget({ ...PILOT, targetModel: "muse-wonder-1.0" });
    expect(res).toMatchObject({ ok: false, status: "unverified", reason: "unverified_target" });
    expect("entry" in res).toBe(false);
  });

  it("refuses the explicitly unverified max pairing", () => {
    const res = resolveSessionProxyTarget({ ...PILOT, requestedEffort: "max" });
    expect(res).toMatchObject({ ok: false, status: "unverified", reason: "unverified_target" });
    if (!res.ok) expect(res.detail).toContain("no-lot0-field-evidence");
  });

  it("marks toolCalls unverified for combinations without specific evidence (R10)", () => {
    for (const entry of SESSION_PROXY_CATALOGUE) {
      expect(entry.target.toolCalls).toBe(entry.status === "supported" ? "supported" : "unverified");
    }
    const unverified = SESSION_PROXY_CATALOGUE.find((e) => e.status === "unverified");
    const unsupported = SESSION_PROXY_CATALOGUE.find((e) => e.status === "unsupported");
    expect(unverified?.target.toolCalls).toBe("unverified");
    expect(unsupported?.target.toolCalls).toBe("unverified");
  });

  it.each([
    { requestedEffort: "ultra" },
    { targetEffort: "ultra" },
    { requestedEffort: "" },
    { targetEffort: "" },
  ])("refuses unsupported effort in %j", (patch) => {
    const res = resolveSessionProxyTarget({ ...PILOT, ...patch });
    expect(res).toMatchObject({ ok: false, reason: "unsupported_effort" });
    expect("entry" in res).toBe(false);
  });
});

describe("session-proxy Lot 1: no fallback — near misses never reach the pilot entry", () => {
  it("refuses the gateway alias of the target instead of resolving it", () => {
    const res = resolveSessionProxyTarget({ ...PILOT, targetModel: "muse-ember" });
    expect(res.ok).toBe(false);
  });

  it("refuses the effort-suffixed requested model spelling", () => {
    const res = resolveSessionProxyTarget({ ...PILOT, requestedModel: "claude-opus-5-5-high" });
    expect(res.ok).toBe(false);
  });

  it("refuses the closest listed effort instead of the pilot effort", () => {
    const res = resolveSessionProxyTarget({ ...PILOT, requestedEffort: "medium" });
    expect(res).toMatchObject({ ok: false, reason: "unverified_target" });
  });

  it("refuses prototype-shaped keys without throwing or matching", () => {
    expect(resolveSessionProxyTarget({ ...PILOT, hostCli: "__proto__" }).ok).toBe(false);
    expect(resolveSessionProxyTarget({ ...PILOT, targetModel: "constructor" })).toMatchObject({
      ok: false,
      reason: "unsupported_target",
    });
    expect(resolveSessionProxyTarget({ ...PILOT, cliVersion: "constructor" }).ok).toBe(false);
  });

  it("keeps the catalogue frozen: caller mutation cannot poison a resolution", () => {
    const first = resolveSessionProxyTarget(PILOT);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(Object.isFrozen(first.entry)).toBe(true);
    expect(Object.isFrozen(first.adapter)).toBe(true);
    expect(Object.isFrozen(SESSION_PROXY_CATALOGUE)).toBe(true);
    const mutable = first.entry as unknown as { status: string };
    try {
      mutable.status = "unsupported";
    } catch {
      // Frozen objects throw in strict mode; either way the value must hold.
    }
    expect(first.entry.status).toBe("supported");
    expect(resolveSessionProxyTarget(PILOT)).toMatchObject({ ok: true, status: "supported" });
  });
});
