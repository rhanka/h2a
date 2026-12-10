/**
 * Lot 0 (RULING claude-account-rc §6) — read-only capability observers.
 *
 * RED contract for the three blocking capabilities:
 *  1. Per-session account identity from `claude auth status --json` stdout:
 *     a credential refresh (expiry fields move) is NOT an account switch;
 *     missing identity fields fail closed to `identity: null` (unknown).
 *  2. Account-boundary dialog: the strict screen detector may match, but
 *     screen text can be printed by conversation output, so provenance is
 *     never authentic and automation is never eligible in Lot 0 — even on a
 *     perfect capture, and even on an agent-printed imitation.
 *  3. Remote Control title: no authoritative readback channel is evidenced,
 *     so the title stays `null` / `unverified` whatever the screen shows,
 *     and historical disconnect text in scrollback is ignored.
 *
 * All fixtures are fictitious (see ../fixtures/claude-account-rc/README.md).
 * The logged-in auth-status shapes are synthetic: field names unverified.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  LOT0_CAPABILITIES,
  accountIdentityKey,
  observeAccountSwitchDialog,
  observeRemoteControlScreen,
  parseClaudeAuthStatus,
  resolveCanonicalRcName,
  sameClaudeAccount,
} from "./claude-account-rc-observe.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "..", "fixtures", "claude-account-rc");
const ACCOUNT_SWITCH_FIXTURES = join(HERE, "..", "fixtures", "account-switch");

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}
function accountSwitchFixture(name: string): string {
  return readFileSync(join(ACCOUNT_SWITCH_FIXTURES, name), "utf8");
}

describe("Lot 0 capability 1 — auth status identity (fail closed)", () => {
  it("reads the observed logged-out shape", () => {
    expect(parseClaudeAuthStatus(fixture("auth-status-logged-out.json"))).toEqual({
      ok: true,
      loggedIn: false,
      identity: null,
    });
  });

  it("extracts the identity from a synthetic logged-in shape", () => {
    const parsed = parseClaudeAuthStatus(fixture("auth-status-logged-in-synthetic-shape.json"));
    expect(parsed).toEqual({
      ok: true,
      loggedIn: true,
      identity: { email: "alice@example.test", organizationId: "org-fixture-0001" },
    });
    if (!parsed.ok || !parsed.identity) throw new Error("expected an identity");
    expect(accountIdentityKey(parsed.identity)).toBe("alice@example.test|org-fixture-0001");
  });

  it("accepts the organizationId alias and normalizes the email", () => {
    const parsed = parseClaudeAuthStatus(
      JSON.stringify({ loggedIn: true, email: "  Alice@Example.TEST ", organizationId: "org-fixture-9" }),
    );
    expect(parsed.ok && parsed.identity).toEqual({
      email: "alice@example.test",
      organizationId: "org-fixture-9",
    });
  });

  it("a credential refresh alone is not an account switch", () => {
    const before = parseClaudeAuthStatus(fixture("auth-status-logged-in-synthetic-shape.json"));
    const after = parseClaudeAuthStatus(fixture("auth-status-refresh-synthetic-shape.json"));
    if (!before.ok || !after.ok || !before.identity || !after.identity) {
      throw new Error("expected identities");
    }
    expect(sameClaudeAccount(before.identity, after.identity)).toBe(true);
    expect(accountIdentityKey(before.identity)).toBe(accountIdentityKey(after.identity));
  });

  it("a different account is a switch; unknown identity is never 'same'", () => {
    const alice = parseClaudeAuthStatus(fixture("auth-status-logged-in-synthetic-shape.json"));
    if (!alice.ok || !alice.identity) throw new Error("expected an identity");
    const bob = { email: "bob@example.test", organizationId: "org-fixture-0001" } as const;
    expect(sameClaudeAccount(alice.identity, bob)).toBe(false);
    expect(sameClaudeAccount(alice.identity, null)).toBe(false);
    expect(sameClaudeAccount(null, null)).toBe(false);
    expect(sameClaudeAccount(null, alice.identity)).toBe(false);
  });

  it("an unknown organization is never 'same'", () => {
    const noOrg = { email: "alice@example.test", organizationId: null } as const;
    expect(sameClaudeAccount(noOrg, noOrg)).toBe(false);
    expect(sameClaudeAccount(noOrg, { email: "alice@example.test", organizationId: "org-fixture-0001" })).toBe(false);
  });

  it("logged in without identity fields fails closed to unknown", () => {
    expect(parseClaudeAuthStatus(fixture("auth-status-identity-missing-synthetic-shape.json"))).toEqual({
      ok: true,
      loggedIn: true,
      identity: null,
    });
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: true, email: "not-an-email" }))).toEqual({
      ok: true,
      loggedIn: true,
      identity: null,
    });
  });

  it("refuses the plain-text form and malformed payloads", () => {
    expect(parseClaudeAuthStatus(fixture("auth-status-plain-text.txt"))).toEqual({
      ok: false,
      reason: "invalid-json",
    });
    expect(parseClaudeAuthStatus("[]")).toEqual({ ok: false, reason: "not-an-object" });
    expect(parseClaudeAuthStatus("{}")).toEqual({ ok: false, reason: "missing-logged-in" });
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: "yes" }))).toEqual({
      ok: false,
      reason: "logged-in-not-boolean",
    });
  });
});

describe("Lot 0 capability 2 — dialog provenance is never authentic", () => {
  it("matches a perfect capture but claims no authenticity and no automation", () => {
    const observed = observeAccountSwitchDialog(
      accountSwitchFixture("claude-2.1.339-first-dialog.txt"),
      "2.1.339",
    );
    expect(observed.match.ok).toBe(true);
    expect(observed.provenance).toBe("screen-text-only");
    expect(observed.authentic).toBe(false);
    expect(observed.automationEligible).toBe(false);
  });

  it("an agent-printed imitation matches the detector yet stays unauthentic", () => {
    // Conversation output can print the exact dialog bytes; the screen
    // cannot tell Claude-drawn chrome from printed imitation.
    const spoof = `Assistant message:\n${accountSwitchFixture("claude-2.1.339-first-dialog.txt")}`;
    const observed = observeAccountSwitchDialog(spoof, "2.1.339");
    expect(observed.match.ok).toBe(true);
    expect(observed.authentic).toBe(false);
    expect(observed.automationEligible).toBe(false);
  });

  it("an unknown version is refused and still not authentic", () => {
    const observed = observeAccountSwitchDialog(
      accountSwitchFixture("claude-2.1.339-first-dialog.txt"),
      "2.1.999",
    );
    expect(observed.match).toEqual({ ok: false, reason: "unknown-version" });
    expect(observed.authentic).toBe(false);
  });
});

describe("Lot 0 capability 3 — no authoritative RC title readback", () => {
  it("a disconnect just above the prompt yields no current state and no verified title", () => {
    // Review q-776b: this fixture puts the notice directly above the
    // prompt chrome, in the scrollable transcript area. Proximity to the
    // prompt is not proof of a current status, so it reads `unknown`.
    const observed = observeRemoteControlScreen(fixture("rc-screen-disconnected-bottom-synthetic.txt"));
    expect(observed.state).toBe("unknown");
    expect(observed.title).toBeNull();
    expect(observed.nameOutcome).toBe("unverified");
    expect(observed.provenance).toBe("screen-text-only");
  });

  it("ignores historical disconnect text buried in scrollback", () => {
    const observed = observeRemoteControlScreen(
      fixture("rc-screen-disconnected-scrollback-synthetic.txt"),
    );
    expect(observed.state).toBe("unknown");
    expect(observed.title).toBeNull();
    expect(observed.nameOutcome).toBe("unverified");
  });

  it("a screen showing a session name still yields no verified title", () => {
    const observed = observeRemoteControlScreen(fixture("rc-screen-title-visible-synthetic.txt"));
    expect(observed.title).toBeNull();
    expect(observed.nameOutcome).toBe("unverified");
  });

  it("an empty screen is unknown with an unverified title", () => {
    expect(observeRemoteControlScreen("")).toMatchObject({
      state: "unknown",
      title: null,
      nameOutcome: "unverified",
    });
  });
});

describe("Lot 7 — current RC state observation (historical text ignored)", () => {
  // Rule after review q-776b: only a status rendered in a reserved UI zone
  // the transcript cannot write to (a status line below the input box)
  // could count as current. No Lot 0/Lot 7 fixture establishes such a zone:
  // every fixture places RC statuses above the `❯` input line (scrollable
  // transcript area) and only the `· ? for shortcuts` hint below it. The
  // capability is therefore not established and every screen reads
  // `unknown`; anything above the input box, including the line right
  // above the prompt, is transcript text, never current state.
  it("Historical disconnect text ignored", () => {
    // Short screen: the disconnect notice sits within the last 12 lines,
    // above the prompt and superseded by a later connected line there.
    // Both lines are above the input box, so neither is a current status.
    const observed = observeRemoteControlScreen(
      fixture("rc-screen-disconnected-then-connected-synthetic.txt"),
    );
    expect(observed.state).toBe("unknown");
    expect(observed.title).toBeNull();
    expect(observed.nameOutcome).toBe("unverified");
    expect(observed.provenance).toBe("screen-text-only");
  });

  it("a historical notification immediately followed by the prompt is unknown, not a current state", () => {
    // Exact case named by review q-776b (BLOCKER + MAJOR): an exact
    // historical notification is the last transcript line, immediately
    // followed by the prompt. Proximity to the prompt is not a structural
    // separation from conversation text, so the result is `unknown`.
    const observed = observeRemoteControlScreen(
      fixture("rc-screen-historical-just-above-prompt-synthetic.txt"),
    );
    expect(observed.state).toBe("unknown");
    expect(observed.title).toBeNull();
    expect(observed.nameOutcome).toBe("unverified");
    expect(observed.provenance).toBe("screen-text-only");
    const minimal = [
      "Remote Control disconnected. Reconnecting…",
      "❯ Try a prompt",
    ].join("\n");
    expect(observeRemoteControlScreen(minimal).state).toBe("unknown");
  });

  it("status ordering above the prompt never yields a current state", () => {
    const screen = [
      "Remote Control connected",
      "Remote Control disconnected. Reconnecting…",
      "❯ Try a prompt",
    ].join("\n");
    expect(observeRemoteControlScreen(screen).state).toBe("unknown");
  });

  it("a disconnect quoted in conversation prose is not a current status", () => {
    const screen = [
      "Alice wrote: Remote Control disconnected. Reconnecting… was the old log line.",
      "❯ Try a prompt",
      "· ? for shortcuts",
    ].join("\n");
    expect(observeRemoteControlScreen(screen).state).toBe("unknown");
  });

  it("a standalone reconnecting line above the prompt is not a current state", () => {
    const screen = ["Remote Control reconnecting…", "❯ Try a prompt"].join("\n");
    const observed = observeRemoteControlScreen(screen);
    expect(observed.state).toBe("unknown");
    expect(observed.title).toBeNull();
    expect(observed.nameOutcome).toBe("unverified");
  });

  it("a panel status above the prompt is not current, and the title stays unverified", () => {
    // The Lot 0 title fixture renders its panel above the input line, in
    // the transcript area; per q-776b it cannot count as current state.
    const observed = observeRemoteControlScreen(fixture("rc-screen-title-visible-synthetic.txt"));
    expect(observed.state).toBe("unknown");
    expect(observed.title).toBeNull();
    expect(observed.nameOutcome).toBe("unverified");
  });

  it("no established reserved zone: even a status below the prompt line reads unknown", () => {
    // The fixtures place no RC status below the `❯` input line, and this
    // observer receives a flat screen string with no row/layout
    // provenance, so a below-prompt status shape cannot be raised to a
    // reserved-zone claim by guesswork (printed text can reproduce a
    // prompt line followed by a status line). Until a real capture
    // establishes that zone and its status form, every screen is unknown.
    const screens = [
      ["❯ Try a prompt", "Remote Control disconnected. Reconnecting…"].join("\n"),
      [
        "❯ Try a prompt",
        "Remote Control connected",
        "· ? for shortcuts",
      ].join("\n"),
      [
        "Alice (fictitious): transcript above",
        "❯ Try a prompt",
        "Remote Control reconnecting…",
        "· ? for shortcuts",
      ].join("\n"),
    ];
    for (const screen of screens) {
      expect(observeRemoteControlScreen(screen).state).toBe("unknown");
    }
  });

  it("a bare Status: Connected without a Remote Control header stays unknown", () => {
    const screen = ["Status: Connected", "❯ Try a prompt"].join("\n");
    expect(observeRemoteControlScreen(screen).state).toBe("unknown");
  });

  it("an isolated historical notification within the last 12 lines is not current", () => {
    // Blocker fix: the notice sits inside the last 12 nonempty lines, but
    // later conversation lines separate it from the prompt chrome — it is
    // transcript history, not a current status zone. Only a structurally
    // identified current zone counts; otherwise fail closed to unknown.
    const observed = observeRemoteControlScreen(
      fixture("rc-screen-isolated-historical-synthetic.txt"),
    );
    expect(observed.state).toBe("unknown");
    expect(observed.title).toBeNull();
    expect(observed.nameOutcome).toBe("unverified");
    expect(observed.provenance).toBe("screen-text-only");
  });

  it("a status line with no prompt chrome anchoring the screen end is not current", () => {
    // Without the trailing prompt chrome there is no structural current
    // zone: a trailing transcript line ending in status words is
    // indistinguishable from printed conversation text. Fail closed.
    const screen = ["Alice (fictitious): hello", "Remote Control connected"].join("\n");
    expect(observeRemoteControlScreen(screen).state).toBe("unknown");
  });

  it("no status wording above the prompt counts, exact or with extra words", () => {
    const lines = [
      "Remote Control connected yesterday",
      "Remote Control disconnected eventually",
      "Remote Control reconnecting soon",
      // An otherwise exact full-line status is still transcript text here.
      "Remote Control connected.",
      "Remote Control connected",
      "Remote Control disconnected",
    ];
    for (const line of lines) {
      const screen = [line, "❯ Try a prompt"].join("\n");
      expect(observeRemoteControlScreen(screen).state).toBe("unknown");
    }
  });

  it("an unrecognized current status returns unknown instead of an older recognized status", () => {
    const screens = [
      // Unrecognized standalone Remote Control line above the prompt chrome.
      ["Remote Control connected", "Remote Control upgrading…", "❯ Try a prompt"].join("\n"),
      // Unrecognized panel Status value above the prompt chrome.
      [
        "Remote Control connected",
        "Remote Control",
        "Session: demo-session",
        "Status: Upgrading",
        "❯ Try a prompt",
      ].join("\n"),
      // A prefix-only (non-full-line) status above the prompt chrome.
      [
        "Remote Control disconnected. Reconnecting…",
        "Remote Control connected yesterday",
        "❯ Try a prompt",
      ].join("\n"),
    ];
    for (const screen of screens) {
      expect(observeRemoteControlScreen(screen).state).toBe("unknown");
    }
  });
});

describe("Lot 9 — canonical name resolution (conflicting metadata rejected)", () => {
  // RULING R9: the existing h2a session metadata name is authoritative;
  // the pane and wallet values are projections of that same value, and
  // there is no RC-specific persistent name. Any present projection that
  // disagrees is conflicting metadata: rejected before any reconnect,
  // never settled by majority, metadata priority, or a caller-supplied
  // replacement (R10: no lossy fix-up of an unrepresentable name).
  it("Conflicting metadata rejected", () => {
    expect(resolveCanonicalRcName({
      metadataName: "alpha-fixture",
      paneName: "beta-fixture",
      walletName: "alpha-fixture",
    })).toEqual({ ok: false, reason: "name_conflict" });
    expect(resolveCanonicalRcName({
      metadataName: "alpha-fixture",
      paneName: "alpha-fixture",
      walletName: "beta-fixture",
    })).toEqual({ ok: false, reason: "name_conflict" });
    // Two agreeing projections do not outvote the authoritative metadata,
    // and a stale projection does not silently lose to it either.
    expect(resolveCanonicalRcName({
      metadataName: "alpha-fixture",
      paneName: "beta-fixture",
      walletName: "beta-fixture",
    })).toEqual({ ok: false, reason: "name_conflict" });
  });

  it("agreeing metadata, pane and wallet resolve to the metadata name", () => {
    expect(resolveCanonicalRcName({
      metadataName: "alpha-fixture",
      paneName: "alpha-fixture",
      walletName: "alpha-fixture",
    })).toEqual({ ok: true, canonicalName: "alpha-fixture", source: "session-metadata" });
  });

  it("an absent projection is not a conflict, but a present one must match exactly", () => {
    expect(resolveCanonicalRcName({ metadataName: "alpha-fixture" })).toEqual({
      ok: true, canonicalName: "alpha-fixture", source: "session-metadata",
    });
    expect(resolveCanonicalRcName({
      metadataName: "alpha-fixture", paneName: null, walletName: "alpha-fixture",
    })).toEqual({ ok: true, canonicalName: "alpha-fixture", source: "session-metadata" });
    expect(resolveCanonicalRcName({
      metadataName: "alpha-fixture", paneName: "Alpha-fixture",
    })).toEqual({ ok: false, reason: "name_conflict" });
  });

  it("missing authoritative metadata is rejected even when projections agree", () => {
    expect(resolveCanonicalRcName({
      paneName: "alpha-fixture", walletName: "alpha-fixture",
    })).toEqual({ ok: false, reason: "missing-canonical-name" });
    expect(resolveCanonicalRcName({
      metadataName: null, paneName: "alpha-fixture", walletName: "alpha-fixture",
    })).toEqual({ ok: false, reason: "missing-canonical-name" });
  });

  it("an unrepresentable canonical name is rejected, never trimmed or truncated into one", () => {
    const unrepresentable = [
      "",
      " alpha-fixture",
      "alpha-fixture ",
      "alpha fixture",
      "-alpha-fixture",
      "alpha\nbeta-fixture",
      "a".repeat(129),
    ];
    for (const name of unrepresentable) {
      expect(resolveCanonicalRcName({
        metadataName: name, paneName: name, walletName: name,
      })).toEqual({ ok: false, reason: "unrepresentable-name" });
    }
    expect(resolveCanonicalRcName({
      metadataName: "a".repeat(128), paneName: "a".repeat(128),
    })).toEqual({ ok: true, canonicalName: "a".repeat(128), source: "session-metadata" });
    expect(resolveCanonicalRcName({
      metadataName: "a.b_c:d/e-f",
    })).toEqual({ ok: true, canonicalName: "a.b_c:d/e-f", source: "session-metadata" });
  });

  it("no caller-supplied replacement name can override or settle a conflict", () => {
    const withCallerName = {
      metadataName: "alpha-fixture",
      paneName: "alpha-fixture",
      walletName: "alpha-fixture",
      callerName: "beta-fixture",
    } as unknown as Parameters<typeof resolveCanonicalRcName>[0];
    expect(resolveCanonicalRcName(withCallerName)).toEqual({
      ok: true, canonicalName: "alpha-fixture", source: "session-metadata",
    });
    const settlingAttempt = {
      metadataName: "alpha-fixture",
      paneName: "beta-fixture",
      walletName: "alpha-fixture",
      callerName: "alpha-fixture",
    } as unknown as Parameters<typeof resolveCanonicalRcName>[0];
    expect(resolveCanonicalRcName(settlingAttempt)).toEqual({ ok: false, reason: "name_conflict" });
  });

  it("non-string runtime values fail closed", () => {
    expect(resolveCanonicalRcName({
      metadataName: 42 as unknown as string, paneName: "alpha-fixture",
    })).toEqual({ ok: false, reason: "unrepresentable-name" });
    expect(resolveCanonicalRcName({
      metadataName: "alpha-fixture", paneName: 42 as unknown as string,
    })).toEqual({ ok: false, reason: "name_conflict" });
  });
});

describe("Lot 0 — capability verdicts are pinned, not upgraded by accident", () => {
  it("records partial / not-established / not-established (RULING §6)", () => {
    expect(LOT0_CAPABILITIES).toEqual({
      perSessionAccountIdentity: "partial",
      dialogProvenance: "not-established",
      remoteControlTitleReadback: "not-established",
    });
  });
});
