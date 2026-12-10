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
  it("reports a bottom-zone disconnect, but never a verified title", () => {
    const observed = observeRemoteControlScreen(fixture("rc-screen-disconnected-bottom-synthetic.txt"));
    expect(observed.state).toBe("disconnected-visible");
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
  it("Historical disconnect text ignored", () => {
    // Short screen: the disconnect notice sits within the last 12 lines,
    // but a later connected status supersedes it — it is history, not state.
    const observed = observeRemoteControlScreen(
      fixture("rc-screen-disconnected-then-connected-synthetic.txt"),
    );
    expect(observed.state).toBe("connected-visible");
    expect(observed.title).toBeNull();
    expect(observed.nameOutcome).toBe("unverified");
    expect(observed.provenance).toBe("screen-text-only");
  });

  it("the latest current status wins in the other direction", () => {
    const screen = [
      "Remote Control connected",
      "Remote Control disconnected. Reconnecting…",
      "❯ Try a prompt",
    ].join("\n");
    expect(observeRemoteControlScreen(screen).state).toBe("disconnected-visible");
  });

  it("a disconnect quoted in conversation prose is not a current status", () => {
    const screen = [
      "Alice wrote: Remote Control disconnected. Reconnecting… was the old log line.",
      "❯ Try a prompt",
      "· ? for shortcuts",
    ].join("\n");
    expect(observeRemoteControlScreen(screen).state).toBe("unknown");
  });

  it("reports a standalone reconnecting status without claiming disconnected", () => {
    const screen = ["Remote Control reconnecting…", "❯ Try a prompt"].join("\n");
    const observed = observeRemoteControlScreen(screen);
    expect(observed.state).toBe("reconnecting-visible");
    expect(observed.title).toBeNull();
    expect(observed.nameOutcome).toBe("unverified");
  });

  it("a current connected status is visible, yet the title stays unverified", () => {
    const observed = observeRemoteControlScreen(fixture("rc-screen-title-visible-synthetic.txt"));
    expect(observed.state).toBe("connected-visible");
    expect(observed.title).toBeNull();
    expect(observed.nameOutcome).toBe("unverified");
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

  it("status phrases must fill the whole line, with only authorized suffixes", () => {
    const rejected = [
      "Remote Control connected yesterday",
      "Remote Control disconnected eventually",
      "Remote Control reconnecting soon",
    ];
    for (const line of rejected) {
      const screen = [line, "❯ Try a prompt"].join("\n");
      expect(observeRemoteControlScreen(screen).state).toBe("unknown");
    }
    // Authorized suffix: a single final period on an otherwise exact line.
    const allowed = ["Remote Control connected.", "❯ Try a prompt"].join("\n");
    expect(observeRemoteControlScreen(allowed).state).toBe("connected-visible");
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

describe("Lot 0 — capability verdicts are pinned, not upgraded by accident", () => {
  it("records partial / not-established / not-established (RULING §6)", () => {
    expect(LOT0_CAPABILITIES).toEqual({
      perSessionAccountIdentity: "partial",
      dialogProvenance: "not-established",
      remoteControlTitleReadback: "not-established",
    });
  });
});
