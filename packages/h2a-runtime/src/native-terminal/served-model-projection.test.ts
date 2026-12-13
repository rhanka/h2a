/**
 * Lot 11 (RULING session-proxy R18, §7) — served-model metadata projection.
 *
 * RED contract: the pane consumes CLI identity separately from the
 * inference identity actually served. The requested model and a
 * configured target are never evidence of the served model: only a
 * fresh trusted observation correlated with the current session and
 * incarnation verifies `servedModel`. Stale observations from a
 * previous incarnation are discarded, and an unknown gateway target
 * stays unknown. Read-only projection: no relaunch, no session input.
 */
import { describe, expect, it } from "vitest";

import {
  parseServedHeader,
  projectServedModel,
  type ServedModelIdentityInput,
} from "./served-model-projection.js";

const identity: ServedModelIdentityInput = {
  sessionId: "sess-1",
  incarnation: "inc-2",
  hostCli: "claude-code",
  requestedModel: "claude-opus-5-5",
  route: "gateway",
  intendedModel: "muse-ember-1.1",
  intendedEffort: "max",
};

describe("Lot 11 — Opus requested / Ember served", () => {
  it("projects CLI identity separately from the verified served identity", () => {
    const projected = projectServedModel(identity, {
      sessionId: "sess-1",
      incarnation: "inc-2",
      route: "gateway",
      servedHeader: "provider=muse; model=muse-ember-1.1; transport=muse",
      servedEffort: "max",
    });
    expect(projected).toEqual({
      sessionId: "sess-1",
      incarnation: "inc-2",
      hostCli: "claude-code",
      route: "gateway",
      requestedModel: "claude-opus-5-5",
      servedModel: "muse-ember-1.1",
      servedEffort: "max",
      intendedModel: "muse-ember-1.1",
      intendedEffort: "max",
      servedKnown: true,
      reason: "verified",
    });
  });

  it("the requested model is never evidence of the served model", () => {
    const projected = projectServedModel(identity, null);
    expect(projected.route).toBe("gateway");
    expect(projected.requestedModel).toBe("claude-opus-5-5");
    expect(projected.servedModel).toBeNull();
    expect(projected.servedEffort).toBeNull();
    expect(projected.servedKnown).toBe(false);
    expect(projected.reason).toBe("no-observation");
  });

  it("a configured target is intended routing only, never served", () => {
    const projected = projectServedModel(identity, undefined);
    expect(projected.intendedModel).toBe("muse-ember-1.1");
    expect(projected.intendedEffort).toBe("max");
    expect(projected.servedModel).toBeNull();
    expect(projected.servedKnown).toBe(false);
  });

  it("a direct observation verifies the direct served model", () => {
    const projected = projectServedModel(
      { ...identity, route: "direct", intendedModel: null, intendedEffort: null },
      {
        sessionId: "sess-1",
        incarnation: "inc-2",
        route: "direct",
        servedModel: "claude-opus-5-5",
        servedEffort: "high",
      },
    );
    expect(projected.route).toBe("direct");
    expect(projected.servedModel).toBe("claude-opus-5-5");
    expect(projected.servedEffort).toBe("high");
    expect(projected.servedKnown).toBe(true);
    expect(projected.reason).toBe("verified");
  });
});

describe("Lot 11 — stale observation discarded", () => {
  it("an observation from a previous incarnation is discarded", () => {
    const projected = projectServedModel(identity, {
      sessionId: "sess-1",
      incarnation: "inc-1",
      route: "gateway",
      servedHeader: "provider=muse; model=muse-ember-1.1; transport=muse",
      servedEffort: "max",
    });
    expect(projected.servedModel).toBeNull();
    expect(projected.servedEffort).toBeNull();
    expect(projected.servedKnown).toBe(false);
    expect(projected.reason).toBe("stale-observation");
    expect(projected.requestedModel).toBe("claude-opus-5-5");
    expect(projected.hostCli).toBe("claude-code");
  });

  it("an observation predating the incarnation start is stale", () => {
    const projected = projectServedModel(
      { ...identity, incarnationStartedAt: 2_000 },
      {
        sessionId: "sess-1",
        incarnation: "inc-2",
        route: "gateway",
        servedModel: "muse-ember-1.1",
        observedAt: 1_000,
      },
    );
    expect(projected.servedModel).toBeNull();
    expect(projected.servedKnown).toBe(false);
    expect(projected.reason).toBe("stale-observation");
  });

  it("an observation for another session is not this session's served model", () => {
    const projected = projectServedModel(identity, {
      sessionId: "sess-2",
      incarnation: "inc-2",
      route: "gateway",
      servedModel: "muse-ember-1.1",
    });
    expect(projected.servedModel).toBeNull();
    expect(projected.servedKnown).toBe(false);
    expect(projected.reason).toBe("session-mismatch");
  });
});

describe("Lot 11 — unknown target stays unknown", () => {
  it("an unknown gateway target yields no served model, gateway route kept", () => {
    const projected = projectServedModel(identity, {
      sessionId: "sess-1",
      incarnation: "inc-2",
      route: "gateway",
      servedHeader: "provider=muse; model=totally-unknown-model; transport=muse",
      servedEffort: "max",
    });
    expect(projected.route).toBe("gateway");
    expect(projected.servedModel).toBeNull();
    expect(projected.servedEffort).toBeNull();
    expect(projected.servedKnown).toBe(false);
    expect(projected.reason).toBe("unknown-target");
  });

  it("a gateway observation without any served model is an unknown target", () => {
    const projected = projectServedModel(identity, {
      sessionId: "sess-1",
      incarnation: "inc-2",
      route: "gateway",
      servedModel: "unknown",
    });
    expect(projected.servedModel).toBeNull();
    expect(projected.servedKnown).toBe(false);
    expect(projected.reason).toBe("unknown-target");
  });

  it("a gateway alias canonicalizes through the catalog, never by substring", () => {
    const projected = projectServedModel(identity, {
      sessionId: "sess-1",
      incarnation: "inc-2",
      route: "gateway",
      servedModel: "muse-ember",
    });
    expect(projected.servedModel).toBe("muse-ember-1.0");
    expect(projected.servedKnown).toBe(true);
    expect(projected.reason).toBe("verified");
  });
});

describe("Lot 11 — fail closed on malformed trusted metadata", () => {
  it("a header contradicting the served field discards the served model", () => {
    const projected = projectServedModel(identity, {
      sessionId: "sess-1",
      incarnation: "inc-2",
      route: "gateway",
      servedHeader: "provider=muse; model=muse-ember-1.1; transport=muse",
      servedModel: "muse-ember-1.0",
    });
    expect(projected.servedModel).toBeNull();
    expect(projected.servedKnown).toBe(false);
    expect(projected.reason).toBe("invalid-observation");
  });

  it("a malformed served header discards the served model", () => {
    const projected = projectServedModel(identity, {
      sessionId: "sess-1",
      incarnation: "inc-2",
      route: "gateway",
      servedHeader: "provider=muse; model",
    });
    expect(projected.servedModel).toBeNull();
    expect(projected.reason).toBe("invalid-observation");
  });

  it("an empty served header is malformed, not absent", () => {
    const projected = projectServedModel(identity, {
      sessionId: "sess-1",
      incarnation: "inc-2",
      route: "gateway",
      servedHeader: "",
      servedModel: "muse-ember-1.1",
    });
    expect(projected.route).toBe("gateway");
    expect(projected.servedModel).toBeNull();
    expect(projected.servedKnown).toBe(false);
    expect(projected.reason).toBe("invalid-observation");
  });

  it("a whitespace-only served header is malformed, not absent", () => {
    const projected = projectServedModel(identity, {
      sessionId: "sess-1",
      incarnation: "inc-2",
      route: "gateway",
      servedHeader: "   ",
    });
    expect(projected.servedModel).toBeNull();
    expect(projected.servedKnown).toBe(false);
    expect(projected.reason).toBe("invalid-observation");
  });

  it("a malformed served model is refused even with a valid header", () => {
    const projected = projectServedModel(identity, {
      sessionId: "sess-1",
      incarnation: "inc-2",
      route: "gateway",
      servedHeader: "provider=muse; model=muse-ember-1.1; transport=muse",
      servedModel: "not a model",
    });
    expect(projected.route).toBe("gateway");
    expect(projected.servedModel).toBeNull();
    expect(projected.servedKnown).toBe(false);
    expect(projected.reason).toBe("invalid-observation");
  });

  it("an empty served model is malformed even with a valid header", () => {
    const projected = projectServedModel(identity, {
      sessionId: "sess-1",
      incarnation: "inc-2",
      route: "gateway",
      servedHeader: "provider=muse; model=muse-ember-1.1; transport=muse",
      servedModel: "",
    });
    expect(projected.servedModel).toBeNull();
    expect(projected.servedKnown).toBe(false);
    expect(projected.reason).toBe("invalid-observation");
  });

  it("a malformed served model without a header is invalid, not unknown", () => {
    const projected = projectServedModel(
      { ...identity, route: "direct", intendedModel: null, intendedEffort: null },
      {
        sessionId: "sess-1",
        incarnation: "inc-2",
        route: "direct",
        servedModel: "not a model",
      },
    );
    expect(projected.route).toBe("direct");
    expect(projected.servedModel).toBeNull();
    expect(projected.servedKnown).toBe(false);
    expect(projected.reason).toBe("invalid-observation");
  });

  it("a direct observation contradicting a gateway header fails closed", () => {
    const projected = projectServedModel(identity, {
      sessionId: "sess-1",
      incarnation: "inc-2",
      route: "direct",
      servedHeader: "provider=muse; model=muse-ember-1.1; transport=muse",
      servedModel: "muse-ember-1.1",
    });
    expect(projected.route).toBe("gateway");
    expect(projected.servedModel).toBeNull();
    expect(projected.servedKnown).toBe(false);
    expect(projected.reason).toBe("invalid-observation");
  });

  it("parseServedHeader reads the gateway served header strictly", () => {
    expect(parseServedHeader("provider=muse; model=muse-ember-1.1; transport=muse")).toEqual({
      provider: "muse",
      model: "muse-ember-1.1",
      transport: "muse",
    });
    expect(parseServedHeader("provider=muse; model")).toBeNull();
    expect(parseServedHeader("model=muse-ember-1.1")).toBeNull();
    expect(parseServedHeader("")).toBeNull();
  });

  it("unknown host CLI and garbage runtime fields fail closed without throwing", () => {
    const projected = projectServedModel(
      {
        sessionId: "sess-1",
        incarnation: "inc-2",
        hostCli: "some-other-cli",
        requestedModel: "not a model",
        route: "sideways",
      },
      {
        sessionId: "sess-1",
        incarnation: "inc-2",
        route: "gateway",
        servedModel: "muse-ember-1.1",
        servedEffort: " MAX ",
      },
    );
    expect(projected.hostCli).toBe("unknown");
    expect(projected.requestedModel).toBeNull();
    expect(projected.route).toBe("gateway");
    expect(projected.servedModel).toBe("muse-ember-1.1");
    expect(projected.servedEffort).toBe("max");
    expect(projected.reason).toBe("verified");
  });

  it("missing identity fields never throw and never verify", () => {
    const projected = projectServedModel({}, null);
    expect(projected.sessionId).toBeNull();
    expect(projected.incarnation).toBeNull();
    expect(projected.hostCli).toBe("unknown");
    expect(projected.route).toBe("unknown");
    expect(projected.servedModel).toBeNull();
    expect(projected.servedKnown).toBe(false);
    expect(projected.reason).toBe("no-observation");
  });
});
