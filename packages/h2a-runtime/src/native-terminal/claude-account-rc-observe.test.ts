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
 * The *-synthetic-shape logged-in shapes are synthetic: field names
 * unverified. The *-verified-shape fixture carries fictitious values under
 * the key names and value types of one logged-in `claude auth status
 * --json` run (review q-781, blocker): no real value was recorded.
 */
import { chmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    fstatSync: vi.fn(fs.fstatSync),
    openSync: vi.fn(fs.openSync),
    fsyncSync: vi.fn(fs.fsyncSync),
  };
});

const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
const ROOT_STAT = realFs.lstatSync("/");
const USERNS_UNMAPPED_ROOT = (() => {
  if (ROOT_STAT.uid !== 65534) return false;
  try {
    return !realFs.readFileSync("/proc/self/uid_map", "utf8").split("\n").some((line) => /^\s*0\s+/.test(line));
  } catch {
    return false;
  }
})();
function withStat(stats: Stats, patch: Partial<Pick<Stats, "uid" | "dev" | "ino">>): Stats {
  return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, patch);
}
const defaultFstatSync = ((fd: number, options?: Parameters<typeof realFs.fstatSync>[1]) => {
  const stats = realFs.fstatSync(fd, options as never) as Stats;
  if (USERNS_UNMAPPED_ROOT && stats.dev === ROOT_STAT.dev && stats.ino === ROOT_STAT.ino && stats.uid === 65534) {
    return withStat(stats, { uid: 0 });
  }
  return stats;
}) as typeof fstatSync;
vi.mocked(fstatSync).mockImplementation(defaultFstatSync);

/** Durability barrier trace (step 5): every `fsyncSync` the audit sink
 * performs, in order, so a test can prove the record is synced BEFORE the
 * terminal action runs. Each barrier names the path its fd was opened on. */
const OPENED_AT = new Map<number, string>();
const openSyncTraced = ((path: unknown, flags: unknown, mode?: unknown) => {
  const real = realFs.openSync as (...args: unknown[]) => number;
  const fd = mode === undefined ? real(path, flags) : real(path, flags, mode);
  OPENED_AT.set(fd, String(path));
  return fd;
}) as typeof openSync;
vi.mocked(openSync).mockImplementation(openSyncTraced);
const FS_DURABILITY_CALLS: string[] = [];
vi.mocked(fsyncSync).mockImplementation((fd: number) => {
  FS_DURABILITY_CALLS.push(OPENED_AT.get(fd) ?? "unknown-fd");
  return realFs.fsyncSync(fd);
});

import { loadClaudeAccountOwnerPolicy } from "./claude-account-owner-policy-file.js";

import {
  CLAUDE_RC_OBSERVATION_FRESHNESS_MS,
  LOT0_CAPABILITIES,
  accountIdentityKey,
  bindClaudeAccountObservation,
  checkClaudeRcOptInEligibility,
  claudeAccountEnvironmentKey,
  claudeGuardedExitSupport,
  computeClaudeAccountBindingDigest,
  createClaudeAccountGenerationTracker,
  isClaudeAccountInOwnerPolicy,
  isClaudeAccountTransitionInOwnerPolicy,
  isClaudeSessionInOwnerPolicyScope,
  observeAccountSwitchDialog,
  observeBoundClaudeAccount,
  observeRemoteControlScreen,
  parseClaudeAuthStatus,
  resolveCanonicalRcName,
  runClaudeGuardedExit,
  runClaudeRcForkAction,
  runClaudeRcTerminalAction,
  sameClaudeAccount,
  validateClaudeAccountOwnerPolicy,
  verifyBoundClaudeAccountEvidence,
  verifyLiveClaudeRcState,
  type ClaudeAccountEnvironmentBinding,
  type ClaudeAccountOwnerPolicy,
  type ClaudeAccountSourceSession,
  type ClaudeAuthStatusParse,
  type ClaudeAuthStatusRunner,
  type ClaudeGuardedExitAdvertRefusal,
  type ClaudeGuardedExitOwnerState,
  type ClaudeGuardedExitSupportInput,
  type ClaudeGuardedExitWiring,
  type ClaudeGuardedExitWrite,
  type ClaudeLiveRcStateObservation,
  type ClaudeLiveRcStateObserver,
  type ClaudeRcOptInTuple,
  type ClaudeRcPreActionAudit,
} from "./claude-account-rc-observe.js";
import { appendClaudeRcPreActionAudit, type ClaudeRcPreActionAuditRecord } from "./claude-account-rc-audit.js";
import { parseNativeTerminalRequest } from "./protocol.js";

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
    expect(accountIdentityKey(parsed.identity)).toBe(JSON.stringify(["alice@example.test", "org-fixture-0001"]));
  });

  it("extracts the identity from the verified logged-in key shape (q-781 blocker)", () => {
    const raw = JSON.parse(fixture("auth-status-logged-in-verified-shape.json")) as Record<string, unknown>;
    // Key names and value types only, from one logged-in
    // `claude auth status --json` run; every value here is fictitious.
    expect(Object.keys(raw).sort()).toEqual([
      "analyticsDisabled", "apiProvider", "authMethod", "configDirectory",
      "consoleProfileSignInOffered", "email", "loggedIn", "loginExpiresAt",
      "orgId", "orgName", "planTier", "projectsDirectory",
      "storedClaudeAiLogin", "storedLoginOrganizationUuid", "subscriptionType",
    ]);
    for (const key of ["loggedIn", "analyticsDisabled", "consoleProfileSignInOffered", "storedClaudeAiLogin"]) {
      expect(typeof raw[key]).toBe("boolean");
    }
    for (const key of Object.keys(raw)) {
      if (key !== "loggedIn" && key !== "analyticsDisabled" && key !== "consoleProfileSignInOffered" && key !== "storedClaudeAiLogin") {
        expect(typeof raw[key]).toBe("string");
      }
    }
    expect(parseClaudeAuthStatus(fixture("auth-status-logged-in-verified-shape.json"))).toEqual({
      ok: true,
      loggedIn: true,
      identity: { email: "alice@example.test", organizationId: "org-fixture-0001" },
    });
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

describe("Lot 3 — account observation and generation per authentication context", () => {
  // RULING R1: the tracker consumes only a parsed `claude auth status`
  // result produced in the caller-recorded authentication context. It
  // observes the authenticated account for that context; it says nothing
  // about the account a running session loaded at start, and nothing
  // about Remote Control state (independent states). A credential
  // refresh (expiry fields move, identity unchanged) is not a switch.
  const CTX_A = "fixture-context-a";
  const CTX_B = "fixture-context-b";
  const ALICE = { email: "alice@example.test", organizationId: "org-fixture-0001" } as const;
  const BOB = { email: "bob@example.test", organizationId: "org-fixture-0001" } as const;

  function parseFixture(name: string): ClaudeAuthStatusParse {
    return parseClaudeAuthStatus(fixture(name));
  }
  function loggedIn(email: string, organizationId: string): ClaudeAuthStatusParse {
    return parseClaudeAuthStatus(JSON.stringify({ loggedIn: true, email, orgId: organizationId }));
  }

  it("Credential refresh is not a switch", () => {
    const tracker = createClaudeAccountGenerationTracker();
    expect(tracker.observe(CTX_A, parseFixture("auth-status-logged-in-synthetic-shape.json"))).toEqual({
      contextKey: CTX_A,
      generation: 1,
      identity: ALICE,
      previousIdentity: null,
      outcome: "initial",
      switched: false,
    });
    // Expiry fields moved (refresh fixture); identity did not.
    expect(tracker.observe(CTX_A, parseFixture("auth-status-refresh-synthetic-shape.json"))).toEqual({
      contextKey: CTX_A,
      generation: 1,
      identity: ALICE,
      previousIdentity: null,
      outcome: "unchanged",
      switched: false,
    });
    const refreshedAgain = parseClaudeAuthStatus(JSON.stringify({
      loggedIn: true,
      email: "alice@example.test",
      orgId: "org-fixture-0001",
      expiresAt: 2000007200000,
      loginExpiresAt: 2000007200000,
    }));
    expect(tracker.observe(CTX_A, refreshedAgain)).toMatchObject({
      generation: 1,
      outcome: "unchanged",
      switched: false,
    });
  });

  it("a verified identity change increments the generation exactly once", () => {
    const tracker = createClaudeAccountGenerationTracker();
    tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"));
    expect(tracker.observe(CTX_A, loggedIn("bob@example.test", "org-fixture-0001"))).toEqual({
      contextKey: CTX_A,
      generation: 2,
      identity: BOB,
      previousIdentity: ALICE,
      outcome: "switched",
      switched: true,
    });
    // Re-observing the new identity does not switch or bump again.
    expect(tracker.observe(CTX_A, loggedIn("bob@example.test", "org-fixture-0001"))).toMatchObject({
      generation: 2,
      outcome: "unchanged",
      switched: false,
    });
    // Switching back is a new switch, exactly one more increment.
    expect(tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"))).toMatchObject({
      generation: 3,
      previousIdentity: BOB,
      outcome: "switched",
      switched: true,
    });
  });

  it("an organization change alone is a switch", () => {
    const tracker = createClaudeAccountGenerationTracker();
    tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"));
    expect(tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0002"))).toMatchObject({
      generation: 2,
      identity: { email: "alice@example.test", organizationId: "org-fixture-0002" },
      previousIdentity: ALICE,
      outcome: "switched",
      switched: true,
    });
  });

  it("generations are independent per authentication context", () => {
    const tracker = createClaudeAccountGenerationTracker();
    expect(tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"))).toMatchObject({
      generation: 1,
      outcome: "initial",
    });
    expect(tracker.observe(CTX_B, loggedIn("alice@example.test", "org-fixture-0001"))).toMatchObject({
      generation: 1,
      outcome: "initial",
    });
    tracker.observe(CTX_A, loggedIn("bob@example.test", "org-fixture-0001"));
    expect(tracker.observe(CTX_B, loggedIn("alice@example.test", "org-fixture-0001"))).toMatchObject({
      generation: 1,
      outcome: "unchanged",
      switched: false,
    });
    expect(tracker.observe(CTX_B, loggedIn("carol@example.test", "org-fixture-0001"))).toMatchObject({
      generation: 2,
      outcome: "switched",
      switched: true,
    });
  });

  it("an unknown identity never establishes nor moves a generation", () => {
    const tracker = createClaudeAccountGenerationTracker();
    expect(tracker.observe(CTX_A, parseFixture("auth-status-identity-missing-synthetic-shape.json"))).toEqual({
      contextKey: CTX_A,
      generation: null,
      identity: null,
      previousIdentity: null,
      outcome: "unknown",
      switched: false,
    });
    tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"));
    // Known email without an organization: never "same", never a switch,
    // and the last known identity is retained.
    const noOrg: ClaudeAuthStatusParse = {
      ok: true,
      loggedIn: true,
      identity: { email: "alice@example.test", organizationId: null },
    };
    expect(tracker.observe(CTX_A, noOrg)).toEqual({
      contextKey: CTX_A,
      generation: 1,
      identity: ALICE,
      previousIdentity: null,
      outcome: "unknown",
      switched: false,
    });
    expect(tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"))).toMatchObject({
      generation: 1,
      outcome: "unchanged",
      switched: false,
    });
  });

  it("a malformed auth status is invalid and moves nothing", () => {
    const tracker = createClaudeAccountGenerationTracker();
    expect(tracker.observe(CTX_A, parseFixture("auth-status-plain-text.txt"))).toEqual({
      contextKey: CTX_A,
      generation: null,
      identity: null,
      previousIdentity: null,
      outcome: "invalid",
      switched: false,
    });
    tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"));
    expect(tracker.observe(CTX_A, parseFixture("auth-status-plain-text.txt"))).toMatchObject({
      generation: 1,
      identity: ALICE,
      outcome: "invalid",
      switched: false,
    });
  });

  it("logged out is not a switch and does not move the generation", () => {
    const tracker = createClaudeAccountGenerationTracker();
    expect(tracker.observe(CTX_A, parseFixture("auth-status-logged-out.json"))).toMatchObject({
      generation: null,
      identity: null,
      outcome: "logged-out",
      switched: false,
    });
    tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"));
    expect(tracker.observe(CTX_A, parseFixture("auth-status-logged-out.json"))).toEqual({
      contextKey: CTX_A,
      generation: 1,
      identity: ALICE,
      previousIdentity: null,
      outcome: "logged-out",
      switched: false,
    });
    // Logging back in as the same account is not a switch; logging in
    // as a different account after a logout still is one.
    expect(tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"))).toMatchObject({
      generation: 1,
      outcome: "unchanged",
      switched: false,
    });
    expect(tracker.observe(CTX_A, loggedIn("bob@example.test", "org-fixture-0001"))).toMatchObject({
      generation: 2,
      outcome: "switched",
      switched: true,
    });
  });

  it("Remote Control state does not move the account generation", () => {
    const tracker = createClaudeAccountGenerationTracker();
    tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"));
    // A Remote Control disconnect observation is a separate state (R1);
    // interleaving it between identical auth observations changes nothing.
    expect(observeRemoteControlScreen(fixture("rc-screen-disconnected-bottom-synthetic.txt"))).toMatchObject({
      state: "unknown",
      nameOutcome: "unverified",
    });
    expect(tracker.observe(CTX_A, parseFixture("auth-status-refresh-synthetic-shape.json"))).toMatchObject({
      generation: 1,
      outcome: "unchanged",
      switched: false,
    });
  });

  it("an observation without an authentication context establishes nothing", () => {
    const tracker = createClaudeAccountGenerationTracker();
    for (const [blank, expectedKey] of [["", ""], ["   ", "   "]] as const) {
      expect(tracker.observe(blank, loggedIn("alice@example.test", "org-fixture-0001"))).toEqual({
        contextKey: expectedKey,
        generation: null,
        identity: null,
        previousIdentity: null,
        outcome: "unknown",
        switched: false,
      });
    }
    // The refused observations stored nothing: a keyed observation is initial.
    expect(tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"))).toMatchObject({
      contextKey: CTX_A,
      generation: 1,
      outcome: "initial",
    });
  });

  it("context keys differing only by edge whitespace are rejected, never merged (q-781)", () => {
    const tracker = createClaudeAccountGenerationTracker();
    expect(tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"))).toMatchObject({
      contextKey: CTX_A,
      generation: 1,
      outcome: "initial",
    });
    // Two identifiers differing only by a trailing space must never be
    // fused by trimming: the padded spelling is ambiguous, establishes
    // nothing, and leaves the exact key untouched.
    for (const padded of [`${CTX_A} `, ` ${CTX_A}`]) {
      expect(tracker.observe(padded, loggedIn("bob@example.test", "org-fixture-0001"))).toEqual({
        contextKey: padded,
        generation: null,
        identity: null,
        previousIdentity: null,
        outcome: "unknown",
        switched: false,
      });
    }
    expect(tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"))).toMatchObject({
      generation: 1,
      outcome: "unchanged",
      switched: false,
    });
  });

  it("mutation of a supplied or returned identity cannot falsify a generation (q-781)", () => {
    const tracker = createClaudeAccountGenerationTracker();
    const suppliedIdentity = { email: "alice@example.test", organizationId: "org-fixture-0001" };
    const supplied: ClaudeAuthStatusParse = {
      ok: true,
      loggedIn: true,
      identity: suppliedIdentity,
    };
    const first = tracker.observe(CTX_A, supplied);
    expect(first.identity).toEqual(ALICE);
    expect(first.identity).not.toBe(suppliedIdentity);
    expect(first.identity).not.toBeNull();
    expect(Object.isFrozen(first.identity)).toBe(true);
    const mutableSupplied = suppliedIdentity as { email: string; organizationId: string | null };
    mutableSupplied.email = "bob@example.test";
    mutableSupplied.organizationId = "org-fixture-9999";
    try {
      const mutableReturned = first.identity as { email: string } | null;
      if (mutableReturned) mutableReturned.email = "mallory@example.test";
    } catch {
      // Frozen identities reject writes in strict mode; either way the
      // assertions below pin that no later generation moved.
    }
    expect(first.identity).toEqual(ALICE);
    expect(tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"))).toMatchObject({
      generation: 1,
      identity: ALICE,
      outcome: "unchanged",
      switched: false,
    });
    expect(tracker.observe(CTX_A, loggedIn("bob@example.test", "org-fixture-0001"))).toMatchObject({
      generation: 2,
      identity: BOB,
      previousIdentity: ALICE,
      outcome: "switched",
      switched: true,
    });
  });

  it("parser-normalized identity spellings are unchanged, not switches", () => {
    const tracker = createClaudeAccountGenerationTracker();
    tracker.observe(CTX_A, loggedIn("alice@example.test", "org-fixture-0001"));
    const respelled = parseClaudeAuthStatus(
      JSON.stringify({ loggedIn: true, email: "  Alice@Example.TEST ", organizationId: "org-fixture-0001" }),
    );
    expect(tracker.observe(CTX_A, respelled)).toMatchObject({
      generation: 1,
      identity: ALICE,
      outcome: "unchanged",
      switched: false,
    });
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

describe("Lot 1 — owner policy schema and validation (RULING R2)", () => {
  // Strict schema only: this lot validates a policy value. It loads
  // nothing, persists nothing and protects nothing (Lot 2). Every value
  // below is fictitious.
  const ALICE = { email: "alice@example.test", organizationId: "org-fixture-0001" };
  const BOB = { email: "bob@example.test", organizationId: "org-fixture-0001" };
  const CAROL = { email: "carol@example.test", organizationId: "org-fixture-0002" };
  const DAVE = { email: "dave@example.test", organizationId: "org-fixture-0002" };
  const EVE = { email: "eve@example.test", organizationId: "org-fixture-0009" };
  const SESSION_A = { sessionId: "fixture-session-a", hostGeneration: "gen-fixture-1", incarnation: "inc-fixture-1" };
  const SESSION_B = { sessionId: "fixture-session-b", hostGeneration: "gen-fixture-1", incarnation: "inc-fixture-2" };

  function validInput() {
    return {
      version: 1,
      revision: 3,
      accounts: [{ ...ALICE }, { ...BOB }, { ...CAROL }, { ...DAVE }],
      allowedTransitions: [
        { from: { ...ALICE }, to: { ...BOB } },
        { from: { ...BOB }, to: { ...ALICE } },
      ],
      sessionScope: { mode: "listed", sessions: [{ ...SESSION_A }, { ...SESSION_B }] },
    };
  }
  function expectPolicy(input: unknown): ClaudeAccountOwnerPolicy {
    const result = validateClaudeAccountOwnerPolicy(input);
    if (!result.ok) throw new Error(`expected a valid policy, got refusal ${result.reason}`);
    return result.policy;
  }
  function expectRefusal(input: unknown, reason: string) {
    expect(validateClaudeAccountOwnerPolicy(input)).toEqual({ ok: false, reason });
  }

  describe("Lot 2 — protected owner policy loading", () => {
    let root: string;
    let operator: string;
    let lane: string;
    let path: string;

    beforeEach(() => {
      const stateRoot = process.env.H2A_TEST_STATE_ROOT;
      if (!stateRoot) throw new Error("H2A_TEST_STATE_ROOT is required");
      root = realpathSync(mkdtempSync(join(stateRoot, "claude-owner-policy-")));
      operator = join(root, "operator");
      lane = join(root, "lane");
      mkdirSync(operator, { mode: 0o700 });
      mkdirSync(lane, { mode: 0o700 });
      path = join(operator, "fixture.json");
      writeFileSync(path, JSON.stringify(validInput()), { mode: 0o600 });
    });

    afterEach(() => {
      vi.mocked(fstatSync).mockImplementation(defaultFstatSync);
      vi.mocked(openSync).mockImplementation(openSyncTraced);
      if (root) rmSync(root, { recursive: true, force: true });
    });

    const load = (configuredPath: string, laneWritableRoots = [lane]) =>
      loadClaudeAccountOwnerPolicy({ claudeAccountOwnerPolicy: { path: configuredPath } }, { laneWritableRoots });

    function expectNoPolicy(result: ReturnType<typeof load>, code: string) {
      expect(result).toEqual({ policy: null, diagnostics: [{ code, detail: expect.any(String) }] });
      expect(isClaudeAccountInOwnerPolicy(result.policy, ALICE)).toBe(false);
      expect(isClaudeAccountTransitionInOwnerPolicy(result.policy, ALICE, BOB)).toBe(false);
      expect(isClaudeSessionInOwnerPolicyScope(result.policy, SESSION_A)).toBe(false);
    }

    it("rejects a valid policy the agent can replace under the shared UID", () => {
      const agentPolicy = join(lane, "fixture.json");
      writeFileSync(agentPolicy, JSON.stringify(validInput()), { mode: 0o600 });
      expectNoPolicy(load(agentPolicy), "untrusted-file");
    });

    it("rejects a path covered by a lane-writable root spelled through a symlink", () => {
      const laneAlias = join(root, "lane-alias");
      symlinkSync(operator, laneAlias);
      expectNoPolicy(load(path, [lane, laneAlias]), "untrusted-file");
    });

    it("rejects symlinks at the file or an ancestor, and a hard link into the lane", () => {
      const fileLink = join(operator, "alias.json");
      symlinkSync(path, fileLink);
      expectNoPolicy(load(fileLink), "untrusted-file");
      const directoryLink = join(root, "operator-alias");
      symlinkSync(operator, directoryLink);
      expectNoPolicy(load(join(directoryLink, "fixture.json")), "untrusted-file");
      linkSync(path, join(lane, "linked.json"));
      expectNoPolicy(load(path), "untrusted-file");
    });

    it("rejects a group-writable file or ancestor", () => {
      chmodSync(path, 0o620);
      expectNoPolicy(load(path), "untrusted-file");
      chmodSync(path, 0o600);
      chmodSync(root, 0o770);
      expectNoPolicy(load(path), "untrusted-file");
    });

    it("rejects oversized input even when the document would validate", () => {
      writeFileSync(path, JSON.stringify(validInput()) + " ".repeat(64 * 1024));
      expectNoPolicy(load(path), "untrusted-file");
    });

    it("returns no policy for missing configuration, a relative path, a missing file or invalid input", () => {
      expectNoPolicy(loadClaudeAccountOwnerPolicy({}, { laneWritableRoots: [lane] }), "missing-path");
      expectNoPolicy(load("fixture.json"), "untrusted-file");
      expectNoPolicy(load(join(operator, "missing.json")), "untrusted-file");
      writeFileSync(path, "{");
      expectNoPolicy(load(path), "invalid-json");
      writeFileSync(path, JSON.stringify({ ...validInput(), allowedTransitions: [{ from: ALICE, to: EVE }] }));
      expectNoPolicy(load(path), "invalid-policy");
    });

    it("loads the configured protected policy and preserves its exact authorizations", () => {
      const result = load(path);
      expect(result).toEqual({ policy: expectPolicy(validInput()), diagnostics: [] });
      expect(isClaudeAccountTransitionInOwnerPolicy(result.policy, ALICE, BOB)).toBe(true);
      expect(isClaudeAccountTransitionInOwnerPolicy(result.policy, ALICE, CAROL)).toBe(false);
    });

    it("rejects a symlinked ancestor swapped before open, a bind-mount alias, an unresolvable lane root, and a foreign `/` UID", () => {
      // 1. TOCTOU: swap `operator` to a symlink pointing to `evil` right before open.
      const evil = join(root, "evil");
      mkdirSync(evil, { mode: 0o700 });
      writeFileSync(join(evil, "fixture.json"), JSON.stringify(validInput()), { mode: 0o600 });
      let swapped = false;
      vi.mocked(openSync).mockImplementation(((target: string, flags: number) => {
        if (!swapped && (target.endsWith("/operator") || target.endsWith("/fixture.json"))) {
          swapped = true;
          renameSync(operator, `${operator}.orig`);
          symlinkSync(evil, operator);
        }
        return realFs.openSync(target, flags);
      }) as typeof openSync);
      expectNoPolicy(load(path), "untrusted-file");
      expect(swapped).toBe(true);
      vi.mocked(openSync).mockImplementation(openSyncTraced);
      rmSync(operator);
      renameSync(`${operator}.orig`, operator);

      // 2. Bind-mount alias sharing dev/ino with `lane`, plus unresolvable lane root.
      const opStat = lstatSync(operator);
      const laneStat = lstatSync(lane);
      vi.mocked(fstatSync).mockImplementation(((fd: number) => {
        const stats = defaultFstatSync(fd);
        return stats.dev === opStat.dev && stats.ino === opStat.ino
          ? withStat(stats, { dev: laneStat.dev, ino: laneStat.ino })
          : stats;
      }) as typeof fstatSync);
      expectNoPolicy(load(path), "untrusted-file");
      vi.mocked(fstatSync).mockImplementation(defaultFstatSync);
      expectNoPolicy(load(path, [lane, join(root, "missing-lane")]), "untrusted-file");

      // 3. Filesystem root `/` owned by another UID.
      vi.mocked(fstatSync).mockImplementation(((fd: number) => {
        const stats = realFs.fstatSync(fd);
        return stats.dev === ROOT_STAT.dev && stats.ino === ROOT_STAT.ino ? withStat(stats, { uid: 4242 }) : stats;
      }) as typeof fstatSync);
      expectNoPolicy(load(path), "untrusted-file");
    });
  });

  it("accepts a four-account policy and returns a frozen copy detached from the input", () => {
    const input = validInput();
    const policy = expectPolicy(input);
    expect(policy).toEqual({
      version: 1,
      revision: 3,
      accounts: [ALICE, BOB, CAROL, DAVE],
      allowedTransitions: [
        { from: ALICE, to: BOB },
        { from: BOB, to: ALICE },
      ],
      sessionScope: { mode: "listed", sessions: [SESSION_A, SESSION_B] },
    });
    expect(Object.isFrozen(policy)).toBe(true);
    expect(Object.isFrozen(policy.accounts)).toBe(true);
    expect(Object.isFrozen(policy.accounts[0])).toBe(true);
    expect(Object.isFrozen(policy.allowedTransitions[0]?.to)).toBe(true);
    expect(Object.isFrozen(policy.sessionScope)).toBe(true);
    input.accounts[0]!.email = "eve@example.test";
    input.allowedTransitions.push({ from: { ...ALICE }, to: { ...DAVE } });
    expect(policy.accounts[0]?.email).toBe("alice@example.test");
    expect(policy.allowedTransitions).toHaveLength(2);
  });

  it("Unknown accounts rejected", () => {
    // A transition naming an account outside the declared `accounts`
    // list is refused, in either direction.
    expectRefusal({
      ...validInput(),
      allowedTransitions: [{ from: { ...ALICE }, to: { ...EVE } }],
    }, "unknown-account");
    expectRefusal({
      ...validInput(),
      allowedTransitions: [{ from: { ...EVE }, to: { ...ALICE } }],
    }, "unknown-account");
    // The same account identity under a different organization is a
    // different account, and is likewise unknown to this policy.
    expectRefusal({
      ...validInput(),
      allowedTransitions: [{ from: { ...ALICE }, to: { email: "bob@example.test", organizationId: "org-fixture-9999" } }],
    }, "unknown-account");
    // At lookup time an undeclared identity is never allowlisted, and
    // membership alone never authorizes a transition: only an explicit
    // `allowedTransitions` pair does (RULING R2).
    const policy = expectPolicy(validInput());
    expect(isClaudeAccountInOwnerPolicy(policy, EVE)).toBe(false);
    expect(isClaudeAccountInOwnerPolicy(policy, ALICE)).toBe(true);
    expect(isClaudeAccountTransitionInOwnerPolicy(policy, ALICE, BOB)).toBe(true);
    expect(isClaudeAccountTransitionInOwnerPolicy(policy, ALICE, CAROL)).toBe(false);
    expect(isClaudeAccountTransitionInOwnerPolicy(policy, CAROL, ALICE)).toBe(false);
    expect(isClaudeAccountTransitionInOwnerPolicy(policy, ALICE, EVE)).toBe(false);
    expect(isClaudeAccountTransitionInOwnerPolicy(policy, null, BOB)).toBe(false);
    expect(isClaudeAccountInOwnerPolicy(policy, null)).toBe(false);
    expect(isClaudeAccountInOwnerPolicy(policy, { email: "alice@example.test", organizationId: null })).toBe(false);
  });

  it("membership without any listed transition authorizes no transfer", () => {
    const policy = expectPolicy({ ...validInput(), allowedTransitions: [] });
    expect(isClaudeAccountInOwnerPolicy(policy, DAVE)).toBe(true);
    expect(isClaudeAccountTransitionInOwnerPolicy(policy, ALICE, BOB)).toBe(false);
  });

  it("rejects unknown fields at every level", () => {
    expectRefusal({ ...validInput(), override: true }, "unknown-field");
    const account = validInput();
    account.accounts[0] = { ...ALICE, label: "fixture" } as never;
    expectRefusal(account, "unknown-field");
    const transition = validInput();
    transition.allowedTransitions[0] = { from: { ...ALICE }, to: { ...BOB }, note: "fixture" } as never;
    expectRefusal(transition, "unknown-field");
    const endpoint = validInput();
    endpoint.allowedTransitions[0] = { from: { ...ALICE, label: "fixture" }, to: { ...BOB } } as never;
    expectRefusal(endpoint, "unknown-field");
    expectRefusal({ ...validInput(), sessionScope: { mode: "all", sessions: [] } }, "unknown-field");
    expectRefusal({
      ...validInput(),
      sessionScope: { mode: "listed", sessions: [{ ...SESSION_A, host: "fixture" }] },
    }, "unknown-field");
  });

  it("rejects missing fields at every level", () => {
    const noRevision = validInput() as Record<string, unknown>;
    delete noRevision.revision;
    expectRefusal(noRevision, "missing-field");
    const account = validInput();
    account.accounts[0] = { email: "alice@example.test" } as never;
    expectRefusal(account, "missing-field");
    const transition = validInput();
    transition.allowedTransitions[0] = { from: { ...ALICE } } as never;
    expectRefusal(transition, "missing-field");
    expectRefusal({ ...validInput(), sessionScope: { mode: "listed" } }, "missing-field");
  });

  it("rejects non-objects, unsupported versions and invalid revisions", () => {
    for (const input of [null, [], "fixture", 42]) expectRefusal(input, "not-an-object");
    for (const version of [2, 0, "1", 1.5]) {
      expectRefusal({ ...validInput(), version }, "invalid-version");
    }
    for (const revision of [0, -1, 1.5, "3", Number.NaN]) {
      expectRefusal({ ...validInput(), revision }, "invalid-revision");
    }
  });

  it("rejects duplicate accounts, malformed accounts and an empty account list", () => {
    const duplicate = validInput();
    duplicate.accounts.push({ ...BOB });
    expectRefusal(duplicate, "duplicate-account");
    expectRefusal({ ...validInput(), accounts: [] }, "invalid-accounts");
    expectRefusal({ ...validInput(), accounts: "fixture" }, "invalid-accounts");
    for (const account of [
      { email: "alice.example.test", organizationId: "org-fixture-0001" },
      { email: "Alice@Example.TEST", organizationId: "org-fixture-0001" },
      { email: " alice@example.test", organizationId: "org-fixture-0001" },
      { email: "alice@example.test ", organizationId: "org-fixture-0001" },
      { email: "alice@example.test", organizationId: "" },
      { email: "alice@example.test", organizationId: " org-fixture-0001 " },
      { email: "alice@example.test", organizationId: "org fixture 0001" },
      { email: 42, organizationId: "org-fixture-0001" },
      "alice@example.test",
    ]) {
      const input = validInput();
      input.accounts = [account as never, { ...BOB }];
      expectRefusal(input, "invalid-account");
    }
    // The same email under another organization is a distinct account.
    expectPolicy({
      ...validInput(),
      accounts: [ALICE, { email: "alice@example.test", organizationId: "org-fixture-0002" }],
      allowedTransitions: [],
    });
  });

  it("rejects self, duplicate and malformed transitions; the reverse pair is distinct", () => {
    expectRefusal({
      ...validInput(),
      allowedTransitions: [{ from: { ...ALICE }, to: { ...ALICE } }],
    }, "invalid-transition");
    expectRefusal({
      ...validInput(),
      allowedTransitions: [
        { from: { ...ALICE }, to: { ...BOB } },
        { from: { ...ALICE }, to: { ...BOB } },
      ],
    }, "duplicate-transition");
    expectRefusal({ ...validInput(), allowedTransitions: "fixture" }, "invalid-transitions");
    expectRefusal({ ...validInput(), allowedTransitions: ["fixture"] }, "invalid-transition");
    expectPolicy({
      ...validInput(),
      allowedTransitions: [
        { from: { ...ALICE }, to: { ...BOB } },
        { from: { ...BOB }, to: { ...ALICE } },
      ],
    });
  });

  it("validates sessionScope modes and listed session references strictly", () => {
    expectPolicy({ ...validInput(), sessionScope: { mode: "none" } });
    expectPolicy({ ...validInput(), sessionScope: { mode: "all" } });
    expectRefusal({ ...validInput(), sessionScope: { mode: "listed", sessions: [] } }, "invalid-session-scope");
    expectRefusal({ ...validInput(), sessionScope: { mode: "everyone" } }, "invalid-session-scope");
    expectRefusal({ ...validInput(), sessionScope: "fixture" }, "invalid-session-scope");
    expectRefusal({
      ...validInput(),
      sessionScope: { mode: "listed", sessions: [{ ...SESSION_A }, { ...SESSION_A }] },
    }, "duplicate-session");
    expectRefusal({
      ...validInput(),
      sessionScope: { mode: "listed", sessions: [{ sessionId: "fixture-session-a" }] },
    }, "missing-field");
    expectRefusal({
      ...validInput(),
      sessionScope: { mode: "listed", sessions: [{ ...SESSION_A, incarnation: "" }] },
    }, "invalid-session-scope");
  });

  it("session scope lookup is exact per mode", () => {
    const listed = expectPolicy(validInput());
    expect(isClaudeSessionInOwnerPolicyScope(listed, SESSION_A)).toBe(true);
    expect(isClaudeSessionInOwnerPolicyScope(listed, SESSION_B)).toBe(true);
    expect(isClaudeSessionInOwnerPolicyScope(listed, { ...SESSION_A, incarnation: "inc-fixture-other" })).toBe(false);
    expect(isClaudeSessionInOwnerPolicyScope(listed, { ...SESSION_A, hostGeneration: "gen-fixture-9" })).toBe(false);
    expect(isClaudeSessionInOwnerPolicyScope(listed, { ...SESSION_A, sessionId: "fixture-session-z" })).toBe(false);
    const all = expectPolicy({ ...validInput(), sessionScope: { mode: "all" } });
    expect(isClaudeSessionInOwnerPolicyScope(all, { ...SESSION_A, incarnation: "inc-fixture-other" })).toBe(true);
    const none = expectPolicy({ ...validInput(), sessionScope: { mode: "none" } });
    expect(isClaudeSessionInOwnerPolicyScope(none, SESSION_A)).toBe(false);
  });

  it("accounts differing only by a '|' placement are distinct accounts (q-791 blocker)", () => {
    const pipeA = { email: "alice@example.test|org-fixture-0001", organizationId: "org-fixture-0002" };
    const pipeB = { email: "alice@example.test", organizationId: "org-fixture-0001|org-fixture-0002" };
    // The old key concatenated with '|', so both identities yielded
    // "alice@example.test|org-fixture-0001|org-fixture-0002" and were
    // fused into one account. The serialized tuple keeps them apart,
    // and a missing organization never reads as an empty one.
    expect(accountIdentityKey(pipeA)).toBe(JSON.stringify([pipeA.email, pipeA.organizationId]));
    expect(accountIdentityKey(pipeA)).not.toBe(accountIdentityKey(pipeB));
    expect(sameClaudeAccount(pipeA, pipeB)).toBe(false);
    expect(accountIdentityKey({ email: "alice@example.test", organizationId: null }))
      .not.toBe(accountIdentityKey({ email: "alice@example.test", organizationId: "" }));
    // A distinct identity is refused despite the old collision: a
    // policy declaring only pipeA neither allowlists pipeB nor admits
    // a transition to it, while declaring both is no duplicate.
    const onlyA = expectPolicy({
      ...validInput(),
      accounts: [{ ...pipeA }],
      allowedTransitions: [],
    });
    expect(isClaudeAccountInOwnerPolicy(onlyA, pipeA)).toBe(true);
    expect(isClaudeAccountInOwnerPolicy(onlyA, pipeB)).toBe(false);
    expectRefusal({
      ...validInput(),
      accounts: [{ ...pipeA }],
      allowedTransitions: [{ from: { ...pipeA }, to: { ...pipeB } }],
    }, "unknown-account");
    const both = expectPolicy({
      ...validInput(),
      accounts: [{ ...pipeA }, { ...pipeB }],
      allowedTransitions: [{ from: { ...pipeA }, to: { ...pipeB } }],
    });
    expect(isClaudeAccountTransitionInOwnerPolicy(both, pipeA, pipeB)).toBe(true);
    expect(isClaudeAccountTransitionInOwnerPolicy(both, pipeB, pipeA)).toBe(false);
  });

  it("transitions colliding under NUL concatenation are distinct pairs (q-791 major)", () => {
    const fromA = { email: "alice@example.test", organizationId: "org-fixture-1" };
    const toB = { email: "bob@example.test", organizationId: "org-fixture-2\u0000dave@example.test|org-fixture-4" };
    const fromC = { email: "alice@example.test", organizationId: "org-fixture-1\u0000bob@example.test|org-fixture-2" };
    const toD = { email: "dave@example.test", organizationId: "org-fixture-4" };
    // The old pair key joined the two account keys with a NUL byte, so
    // FROM_A->TO_B and FROM_C->TO_D produced the same string and the
    // second pair was refused as a duplicate. Both pairs are distinct;
    // an exact repeat is still a duplicate.
    const input = {
      ...validInput(),
      accounts: [{ ...fromA }, { ...toB }, { ...fromC }, { ...toD }],
      allowedTransitions: [
        { from: { ...fromA }, to: { ...toB } },
        { from: { ...fromC }, to: { ...toD } },
      ],
    };
    const policy = expectPolicy(input);
    expect(isClaudeAccountTransitionInOwnerPolicy(policy, fromA, toB)).toBe(true);
    expect(isClaudeAccountTransitionInOwnerPolicy(policy, fromC, toD)).toBe(true);
    expect(isClaudeAccountTransitionInOwnerPolicy(policy, fromA, toD)).toBe(false);
    expectRefusal({
      ...input,
      allowedTransitions: [
        { from: { ...fromA }, to: { ...toB } },
        { from: { ...fromA }, to: { ...toB } },
      ],
    }, "duplicate-transition");
  });

  it("session references colliding under NUL concatenation are distinct (q-791 major)", () => {
    const sessions = [
      { sessionId: "fixture-session\u0000fixture-gen", hostGeneration: "fixture-inc", incarnation: "fixture-1" },
      { sessionId: "fixture-session", hostGeneration: "fixture-gen\u0000fixture-inc", incarnation: "fixture-1" },
      { sessionId: "fixture-session", hostGeneration: "fixture-gen", incarnation: "fixture-inc\u0000fixture-1" },
    ];
    // The old key joined the three fields with NUL bytes, so all three
    // distinct references produced the same string and were fused.
    const policy = expectPolicy({
      ...validInput(),
      sessionScope: { mode: "listed", sessions: sessions.map((s) => ({ ...s })) },
    });
    for (const session of sessions) {
      expect(isClaudeSessionInOwnerPolicyScope(policy, session)).toBe(true);
    }
    expect(isClaudeSessionInOwnerPolicyScope(policy, {
      sessionId: "fixture-session",
      hostGeneration: "fixture-gen",
      incarnation: "fixture-1",
    })).toBe(false);
    expectRefusal({
      ...validInput(),
      sessionScope: { mode: "listed", sessions: [{ ...sessions[0]! }, { ...sessions[0]! }] },
    }, "duplicate-session");
  });
});

describe("Step 3 — bind Lot 3 account evidence to source session and fork environment", () => {
  const SESSION_A: ClaudeAccountSourceSession = {
    sessionId: "fixture-conv-a",
    hostGeneration: "gen-fixture-1",
    incarnation: "inc-fixture-1",
    host: "fixture-host-1",
    workspace: "/fixture/workspace-a",
  };
  const SESSION_B: ClaudeAccountSourceSession = {
    sessionId: "fixture-conv-b",
    hostGeneration: "gen-fixture-1",
    incarnation: "inc-fixture-2",
    host: "fixture-host-1",
    workspace: "/fixture/workspace-a",
  };
  const ENV_X: ClaudeAccountEnvironmentBinding = {
    claudeConfigDir: "/fixture/claude-profile-x",
    effectiveHome: "/fixture/home-x",
    commandContext: "claude --resume fixture-conv-a --fork-session --remote-control alpha-fixture",
  };
  const ENV_HOST_GLOBAL: ClaudeAccountEnvironmentBinding = {
    claudeConfigDir: null,
    effectiveHome: "/fixture/host-global-home",
    commandContext: "claude auth status --json",
  };

  function fictitiousStatusJson(email: string, orgId: string, expiresAt = 2000000000000): string {
    return JSON.stringify({
      loggedIn: true,
      email,
      orgId,
      expiresAt,
      loginExpiresAt: expiresAt,
    });
  }

  it("Current login alone fails to establish the source", () => {
    const currentLogin = parseClaudeAuthStatus(fixture("auth-status-logged-in-verified-shape.json"));
    expect(verifyBoundClaudeAccountEvidence(currentLogin, SESSION_A, ENV_X)).toEqual({
      ok: false,
      reason: "unbound-evidence",
    });

    const tracker = createClaudeAccountGenerationTracker();
    const unboundObservation = tracker.observe("host-global", currentLogin);
    expect(verifyBoundClaudeAccountEvidence(unboundObservation, SESSION_A, ENV_X)).toEqual({
      ok: false,
      reason: "unbound-evidence",
    });
    expect(bindClaudeAccountObservation({
      session: SESSION_A,
      environment: ENV_X,
      observation: unboundObservation,
    })).toEqual({
      ok: false,
      reason: "environment-mismatch",
    });

    // An injected runner that actually executes in the host-global context
    // instead of the target fork environment cannot establish the source.
    expect(observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      runner: () => ({
        stdout: fictitiousStatusJson("user@example.invalid", "org-fixture-0001"),
        environment: ENV_HOST_GLOBAL,
      }),
    })).toEqual({
      ok: false,
      reason: "environment-mismatch",
    });
  });

  it("bare parsed auth status without an environment-scoped runner is refused", () => {
    const currentLogin = parseClaudeAuthStatus(fixture("auth-status-logged-in-verified-shape.json"));
    const inner = createClaudeAccountGenerationTracker();
    const observeSpy = vi.fn(inner.observe);
    const tracker = { observe: observeSpy };

    expect(observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      runner: currentLogin as unknown as ClaudeAuthStatusRunner,
    })).toEqual({
      ok: false,
      reason: "unbound-evidence",
    });

    expect(observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      statusOrRunner: currentLogin,
    } as unknown as Parameters<typeof observeBoundClaudeAccount>[0])).toEqual({
      ok: false,
      reason: "unbound-evidence",
    });

    expect(observeSpy).not.toHaveBeenCalled();
  });

  it("evidence for session A cannot be used for session B", () => {
    const tracker = createClaudeAccountGenerationTracker();
    const bound = observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      runner: () => fictitiousStatusJson("user@example.invalid", "org-fixture-0001"),
    });
    expect(bound.ok).toBe(true);
    if (!bound.ok) throw new Error(`expected bound evidence, got ${bound.reason}`);

    expect(verifyBoundClaudeAccountEvidence(bound.evidence, SESSION_B, ENV_X)).toEqual({
      ok: false,
      reason: "session-mismatch",
    });
    expect(verifyBoundClaudeAccountEvidence(bound.evidence, { ...SESSION_A, host: "fixture-host-2" }, ENV_X)).toEqual({
      ok: false,
      reason: "session-mismatch",
    });
    expect(verifyBoundClaudeAccountEvidence(bound.evidence, { ...SESSION_A, workspace: "/fixture/workspace-b" }, ENV_X)).toEqual({
      ok: false,
      reason: "session-mismatch",
    });
  });

  it("stale pane incarnation or host generation fails closed on session-mismatch and digest-mismatch", () => {
    const tracker = createClaudeAccountGenerationTracker();
    const bound = observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      runner: () => fictitiousStatusJson("user@example.invalid", "org-fixture-0001"),
    });
    expect(bound.ok).toBe(true);
    if (!bound.ok) throw new Error(`expected bound evidence, got ${bound.reason}`);

    const respawnedPane: ClaudeAccountSourceSession = { ...SESSION_A, incarnation: "inc-fixture-respawned" };
    const restartedHost: ClaudeAccountSourceSession = { ...SESSION_A, hostGeneration: "gen-fixture-2" };

    expect(verifyBoundClaudeAccountEvidence(bound.evidence, respawnedPane, ENV_X)).toEqual({
      ok: false,
      reason: "session-mismatch",
    });
    expect(verifyBoundClaudeAccountEvidence(bound.evidence, restartedHost, ENV_X)).toEqual({
      ok: false,
      reason: "session-mismatch",
    });

    // Digest binds both hostGeneration and incarnation; tampering fails closed.
    expect(verifyBoundClaudeAccountEvidence({
      ...bound.evidence,
      session: respawnedPane,
    }, respawnedPane, ENV_X)).toEqual({
      ok: false,
      reason: "digest-mismatch",
    });
    expect(verifyBoundClaudeAccountEvidence({
      ...bound.evidence,
      session: restartedHost,
    }, restartedHost, ENV_X)).toEqual({
      ok: false,
      reason: "digest-mismatch",
    });

    const baseInput = {
      session: SESSION_A,
      environment: ENV_X,
      contextKey: bound.evidence.contextKey,
      generation: bound.evidence.generation,
      identity: bound.evidence.identity,
      previousIdentity: bound.evidence.previousIdentity,
      outcome: bound.evidence.outcome,
      switched: bound.evidence.switched,
    };
    expect(computeClaudeAccountBindingDigest({ ...baseInput, session: respawnedPane })).not.toBe(bound.evidence.bindingDigest);
    expect(computeClaudeAccountBindingDigest({ ...baseInput, session: restartedHost })).not.toBe(bound.evidence.bindingDigest);

    // Missing, blank, or whitespace-padded hostGeneration/incarnation fail closed.
    const invalidSessions: readonly unknown[] = [
      { sessionId: SESSION_A.sessionId, host: SESSION_A.host, workspace: SESSION_A.workspace },
      { ...SESSION_A, hostGeneration: "" },
      { ...SESSION_A, hostGeneration: " gen-fixture-1" },
      { ...SESSION_A, incarnation: "" },
      { ...SESSION_A, incarnation: "inc-fixture-1 " },
    ];
    for (const badSession of invalidSessions) {
      expect(observeBoundClaudeAccount({
        tracker,
        session: badSession as ClaudeAccountSourceSession,
        environment: ENV_X,
        runner: () => fictitiousStatusJson("user@example.invalid", "org-fixture-0001"),
      })).toEqual({ ok: false, reason: "invalid-session-binding" });
      expect(verifyBoundClaudeAccountEvidence(
        bound.evidence,
        badSession as ClaudeAccountSourceSession,
        ENV_X,
      )).toEqual({ ok: false, reason: "invalid-session-binding" });
    }
  });

  it("evidence collected in environment X cannot authorize a fork in environment Y", () => {
    const tracker = createClaudeAccountGenerationTracker();
    const bound = observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      runner: () => fictitiousStatusJson("user@example.invalid", "org-fixture-0001"),
    });
    expect(bound.ok).toBe(true);
    if (!bound.ok) throw new Error(`expected bound evidence, got ${bound.reason}`);

    const envVariants: readonly ClaudeAccountEnvironmentBinding[] = [
      { ...ENV_X, claudeConfigDir: "/fixture/claude-profile-y" },
      { ...ENV_X, claudeConfigDir: null },
      { ...ENV_X, effectiveHome: "/fixture/home-y" },
      { ...ENV_X, commandContext: "claude --resume fixture-conv-a --fork-session --remote-control beta-fixture" },
    ];
    for (const envY of envVariants) {
      expect(claudeAccountEnvironmentKey(envY)).not.toBe(claudeAccountEnvironmentKey(ENV_X));
      expect(verifyBoundClaudeAccountEvidence(bound.evidence, SESSION_A, envY)).toEqual({
        ok: false,
        reason: "environment-mismatch",
      });
    }
  });

  it("a refresh with the same identity is not a switch", () => {
    const tracker = createClaudeAccountGenerationTracker();
    const envXKey = claudeAccountEnvironmentKey(ENV_X);
    expect(envXKey).not.toBeNull();
    if (!envXKey) throw new Error("expected canonical environment key");

    const responses = [
      fixture("auth-status-logged-in-synthetic-shape.json"),
      fixture("auth-status-refresh-synthetic-shape.json"),
    ];
    let call = 0;
    const runner = (env: ClaudeAccountEnvironmentBinding) => {
      expect(env).toEqual(ENV_X);
      const out = responses[call];
      call += 1;
      if (!out) throw new Error("unexpected runner call");
      return out;
    };

    const initial = observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      runner,
    });
    expect(initial.ok).toBe(true);
    if (!initial.ok) throw new Error(`expected initial evidence, got ${initial.reason}`);
    const initialPayload = {
      contextKey: envXKey,
      generation: 1,
      identity: { email: "alice@example.test", organizationId: "org-fixture-0001" },
      previousIdentity: null,
      outcome: "initial" as const,
      switched: false,
    };
    const initialDigest = computeClaudeAccountBindingDigest({
      session: SESSION_A,
      environment: ENV_X,
      ...initialPayload,
    });
    expect(initial.evidence).toEqual({
      bindingVersion: 1,
      session: SESSION_A,
      environment: ENV_X,
      ...initialPayload,
      bindingDigest: initialDigest,
    });

    const refreshed = observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      runner,
    });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) throw new Error(`expected refreshed evidence, got ${refreshed.reason}`);
    const refreshedPayload = {
      contextKey: envXKey,
      generation: 1,
      identity: { email: "alice@example.test", organizationId: "org-fixture-0001" },
      previousIdentity: null,
      outcome: "unchanged" as const,
      switched: false,
    };
    const refreshedDigest = computeClaudeAccountBindingDigest({
      session: SESSION_A,
      environment: ENV_X,
      ...refreshedPayload,
    });
    expect(refreshed.evidence).toEqual({
      bindingVersion: 1,
      session: SESSION_A,
      environment: ENV_X,
      ...refreshedPayload,
      bindingDigest: refreshedDigest,
    });
    expect(verifyBoundClaudeAccountEvidence(refreshed.evidence, SESSION_A, ENV_X)).toEqual({
      ok: true,
      identity: { email: "alice@example.test", organizationId: "org-fixture-0001" },
      generation: 1,
      previousIdentity: null,
      outcome: "unchanged",
      switched: false,
      session: SESSION_A,
      environment: ENV_X,
      bindingDigest: refreshedDigest,
    });

    const switched = observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      runner: () => fictitiousStatusJson("other@example.invalid", "org-fixture-0002"),
    });
    expect(switched.ok).toBe(true);
    if (!switched.ok) throw new Error(`expected switched evidence, got ${switched.reason}`);
    const switchedPayload = {
      contextKey: envXKey,
      generation: 2,
      identity: { email: "other@example.invalid", organizationId: "org-fixture-0002" },
      previousIdentity: { email: "alice@example.test", organizationId: "org-fixture-0001" },
      outcome: "switched" as const,
      switched: true,
    };
    const switchedDigest = computeClaudeAccountBindingDigest({
      session: SESSION_A,
      environment: ENV_X,
      ...switchedPayload,
    });
    expect(switched.evidence).toEqual({
      bindingVersion: 1,
      session: SESSION_A,
      environment: ENV_X,
      ...switchedPayload,
      bindingDigest: switchedDigest,
    });
  });

  it("malformed runner status fails closed before tracker.observe without mutating tracker state", () => {
    const inner = createClaudeAccountGenerationTracker();
    const observeSpy = vi.fn(inner.observe);
    const tracker = { observe: observeSpy };

    const malformedStatuses: readonly unknown[] = [
      // Scenario A: non-boolean truthy loggedIn must not fail open.
      { ok: true, loggedIn: "false", identity: { email: "user@example.invalid", organizationId: "org-fixture-0001" } },
      { ok: true, loggedIn: 1, identity: { email: "user@example.invalid", organizationId: "org-fixture-0001" } },
      // Scenario B: unvalidated identity must never write into tracker state.
      { ok: true, loggedIn: true, identity: { email: "Alice@Example.com", organizationId: "   " } },
      { ok: true, loggedIn: true, identity: { email: "Alice@Example.com", organizationId: "org-fixture-0001" } },
      { ok: true, loggedIn: true, identity: { email: "user@example.invalid", organizationId: "org-fixture-0001", extra: "leak" } },
      { ok: true, loggedIn: true, identity: { email: "user@example.invalid", organizationId: "org-fixture-0001" }, extra: "leak" },
      // Stdout with NUL in orgId fails parseBoundIdentity before tracker.observe.
      JSON.stringify({ loggedIn: true, email: "user@example.invalid", orgId: "org-fixture\u00001" }),
      // Extra field on stdout wrapper fails closed.
      { stdout: fictitiousStatusJson("user@example.invalid", "org-fixture-0001"), extra: "leak" },
    ];

    for (const bad of malformedStatuses) {
      expect(observeBoundClaudeAccount({
        tracker,
        session: SESSION_A,
        environment: ENV_X,
        runner: () => bad as ClaudeAuthStatusParse,
      })).toEqual({ ok: false, reason: "unverified-identity" });
    }
    expect(observeSpy).not.toHaveBeenCalled();

    // Because tracker state was never polluted, the first valid observation starts cleanly at generation 1 ("initial").
    const valid = observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      runner: () => parseClaudeAuthStatus(fictitiousStatusJson("alice@example.com", "org-fixture-0001")),
    });
    expect(observeSpy).toHaveBeenCalledTimes(1);
    expect(valid.ok).toBe(true);
    if (!valid.ok) throw new Error(`expected valid bound evidence, got ${valid.reason}`);
    const envXKey = claudeAccountEnvironmentKey(ENV_X)!;
    const expectedPayload = {
      contextKey: envXKey,
      generation: 1,
      identity: { email: "alice@example.com", organizationId: "org-fixture-0001" },
      previousIdentity: null,
      outcome: "initial" as const,
      switched: false,
    };
    expect(valid.evidence).toEqual({
      bindingVersion: 1,
      session: SESSION_A,
      environment: ENV_X,
      ...expectedPayload,
      bindingDigest: computeClaudeAccountBindingDigest({
        session: SESSION_A,
        environment: ENV_X,
        ...expectedPayload,
      }),
    });
  });

  it("well-bound evidence establishes the source", () => {
    const tracker = createClaudeAccountGenerationTracker();
    const runner = vi.fn((env: ClaudeAccountEnvironmentBinding) => {
      expect(env).toEqual(ENV_X);
      return fictitiousStatusJson("user@example.invalid", "org-fixture-0001");
    });

    const bound = observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      runner,
    });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(bound.ok).toBe(true);
    if (!bound.ok) throw new Error(`expected bound evidence, got ${bound.reason}`);
    expect(bound.evidence.bindingVersion).toBe(1);
    expect(bound.evidence.bindingDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(bound.evidence.bindingDigest).toBe(computeClaudeAccountBindingDigest({
      session: SESSION_A,
      environment: ENV_X,
      contextKey: bound.evidence.contextKey,
      generation: 1,
      identity: { email: "user@example.invalid", organizationId: "org-fixture-0001" },
      previousIdentity: null,
      outcome: "initial",
      switched: false,
    }));
    expect(Object.isFrozen(bound.evidence)).toBe(true);
    expect(Object.isFrozen(bound.evidence.session)).toBe(true);
    expect(Object.isFrozen(bound.evidence.environment)).toBe(true);
    expect(Object.isFrozen(bound.evidence.identity)).toBe(true);

    const verified = verifyBoundClaudeAccountEvidence(bound.evidence, SESSION_A, ENV_X);
    expect(verified).toEqual({
      ok: true,
      identity: { email: "user@example.invalid", organizationId: "org-fixture-0001" },
      generation: 1,
      previousIdentity: null,
      outcome: "initial",
      switched: false,
      session: SESSION_A,
      environment: ENV_X,
      bindingDigest: bound.evidence.bindingDigest,
    });
    expect(Object.isFrozen(verified)).toBe(true);
  });

  it("tampered digests, malformed bindings, and unverified observations fail closed", () => {
    const tracker = createClaudeAccountGenerationTracker();
    const bound = observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      runner: () => fictitiousStatusJson("user@example.invalid", "org-fixture-0001"),
    });
    if (!bound.ok) throw new Error(`expected bound evidence, got ${bound.reason}`);

    expect(verifyBoundClaudeAccountEvidence({
      ...bound.evidence,
      session: { ...SESSION_B },
    }, SESSION_B, ENV_X)).toEqual({ ok: false, reason: "digest-mismatch" });

    expect(verifyBoundClaudeAccountEvidence({
      ...bound.evidence,
      environment: { ...ENV_X, claudeConfigDir: "/fixture/claude-profile-y" },
    }, SESSION_A, { ...ENV_X, claudeConfigDir: "/fixture/claude-profile-y" })).toEqual({
      ok: false,
      reason: "digest-mismatch",
    });

    expect(verifyBoundClaudeAccountEvidence({
      ...bound.evidence,
      identity: { email: "spoof@example.invalid", organizationId: "org-fixture-9999" },
    }, SESSION_A, ENV_X)).toEqual({ ok: false, reason: "digest-mismatch" });

    expect(verifyBoundClaudeAccountEvidence({
      ...bound.evidence,
      bindingDigest: "0".repeat(64),
    }, SESSION_A, ENV_X)).toEqual({ ok: false, reason: "digest-mismatch" });

    // Even after a valid initial observation in tracker, logged-out / missing-org /
    // invalid / throwing runs cannot produce new bound evidence.
    expect(observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      runner: () => fixture("auth-status-logged-out.json"),
    })).toEqual({ ok: false, reason: "unverified-identity" });

    expect(observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      runner: () => fixture("auth-status-identity-missing-synthetic-shape.json"),
    })).toEqual({ ok: false, reason: "unverified-identity" });

    expect(observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: ENV_X,
      runner: () => { throw new Error("runner failed"); },
    })).toEqual({ ok: false, reason: "unverified-identity" });

    // Blank or edge-whitespace session/environment bindings fail closed.
    expect(observeBoundClaudeAccount({
      tracker,
      session: { ...SESSION_A, sessionId: ` ${SESSION_A.sessionId}` },
      environment: ENV_X,
      runner: () => fictitiousStatusJson("user@example.invalid", "org-fixture-0001"),
    })).toEqual({ ok: false, reason: "invalid-session-binding" });

    expect(observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: { ...ENV_X, effectiveHome: "" },
      runner: () => fictitiousStatusJson("user@example.invalid", "org-fixture-0001"),
    })).toEqual({ ok: false, reason: "invalid-environment-binding" });

    expect(observeBoundClaudeAccount({
      tracker,
      session: SESSION_A,
      environment: { ...ENV_X, claudeConfigDir: "" },
      runner: () => fictitiousStatusJson("user@example.invalid", "org-fixture-0001"),
    })).toEqual({ ok: false, reason: "invalid-environment-binding" });
  });
});

describe("Step 4 — Lot 4 exact R5 opt-in eligibility before any terminal action", () => {
  const LIVE_SESSION: ClaudeAccountSourceSession = {
    sessionId: "fixture-conv-a",
    hostGeneration: "gen-fixture-2",
    incarnation: "inc-fixture-2",
    host: "fixture-host-1",
    workspace: "/fixture/workspace-a",
  };
  const EXACT_OPT_IN: ClaudeRcOptInTuple = {
    sessionId: "fixture-conv-a",
    hostGeneration: "gen-fixture-2",
    incarnation: "inc-fixture-2",
  };
  /** Step 5 makes a durable pre-action record a precondition of any action. */
  const STEP4_AUDIT = {
    actor: "owner@example.invalid",
    action: "guarded-exit",
    now: () => Date.parse("2026-12-13T09:00:00.000Z"),
    write: () => {},
  } as const;

  it("Stale opt-in produces zero terminal actions", () => {
    const staleTuples: ReadonlyArray<readonly [ClaudeRcOptInTuple, "stale_incarnation" | "stale-host-generation" | "session-mismatch"]> = [
      [{ ...EXACT_OPT_IN, incarnation: "inc-fixture-1" }, "stale_incarnation"],
      [{ ...EXACT_OPT_IN, hostGeneration: "gen-fixture-1" }, "stale-host-generation"],
      [{ ...EXACT_OPT_IN, sessionId: "fixture-conv-other" }, "session-mismatch"],
    ];

    for (const [staleOptIn, expectedReason] of staleTuples) {
      expect(checkClaudeRcOptInEligibility({
        optIn: staleOptIn,
        liveSession: LIVE_SESSION,
      })).toEqual({ eligible: false, reason: expectedReason });

      const terminalSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcTerminalAction({
        readOptIn: () => staleOptIn,
        readLiveSession: () => LIVE_SESSION,
        terminalAction: terminalSpy,
      })).toEqual({ ok: false, reason: expectedReason });
      expect(terminalSpy.mock.calls).toEqual([]);
    }
  });

  it("missing or malformed opt-in and invalid live session refuse fail-closed with zero terminal actions", () => {
    for (const missingOptIn of [null, undefined]) {
      expect(checkClaudeRcOptInEligibility({
        optIn: missingOptIn,
        liveSession: LIVE_SESSION,
      })).toEqual({ eligible: false, reason: "not_opted_in" });

      const terminalSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcTerminalAction({
        readOptIn: () => missingOptIn,
        readLiveSession: () => LIVE_SESSION,
        terminalAction: terminalSpy,
      })).toEqual({ ok: false, reason: "not_opted_in" });
      expect(terminalSpy.mock.calls).toEqual([]);
    }

    const malformedOptIns: readonly unknown[] = [
      "fixture-conv-a",
      [],
      { sessionId: LIVE_SESSION.sessionId, hostGeneration: LIVE_SESSION.hostGeneration },
      { ...EXACT_OPT_IN, extra: "leak" },
      { ...EXACT_OPT_IN, sessionId: "" },
      { ...EXACT_OPT_IN, hostGeneration: " gen-fixture-2" },
      { ...EXACT_OPT_IN, incarnation: "inc-fixture-2\u0000" },
    ];
    for (const badOptIn of malformedOptIns) {
      expect(checkClaudeRcOptInEligibility({
        optIn: badOptIn as ClaudeRcOptInTuple,
        liveSession: LIVE_SESSION,
      })).toEqual({ eligible: false, reason: "invalid-opt-in" });

      const terminalSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcTerminalAction({
        readOptIn: () => badOptIn as ClaudeRcOptInTuple,
        readLiveSession: () => LIVE_SESSION,
        terminalAction: terminalSpy,
      })).toEqual({ ok: false, reason: "invalid-opt-in" });
      expect(terminalSpy.mock.calls).toEqual([]);
    }

    const badSession = { ...LIVE_SESSION, incarnation: "" } as ClaudeAccountSourceSession;
    expect(checkClaudeRcOptInEligibility({
      optIn: EXACT_OPT_IN,
      liveSession: badSession,
    })).toEqual({ eligible: false, reason: "invalid-session-binding" });

    const throwingReadSpy = vi.fn(() => "should-not-run");
    expect(runClaudeRcTerminalAction({
      readOptIn: () => { throw new Error("store unavailable"); },
      readLiveSession: () => LIVE_SESSION,
      terminalAction: throwingReadSpy,
    })).toEqual({ ok: false, reason: "not_opted_in" });
    expect(throwingReadSpy.mock.calls).toEqual([]);
  });

  it("an opt-in cannot be granted or restored through the CONTROL path", () => {
    const controlMutationAttempts: readonly unknown[] = [
      { role: "CONTROL", verb: "on" },
      { role: "CONTROL", verb: "opt-in" },
      { role: "CONTROL", verb: "grant-opt-in" },
      { role: "CONTROL", verb: "restore-opt-in" },
      { role: "CONTROL", action: "enable-opt-in" },
      { role: "CONTROL", verb: "reconcile", optIn: EXACT_OPT_IN },
      { role: "CONTROL", verb: "reconcile", grantOptIn: true },
      { role: "CONTROL", verb: "reconcile", restoreOptIn: true },
      { role: "CONTROL", verb: "reconcile", optInOverride: EXACT_OPT_IN },
      { role: "CONTROL", verb: "reconcile", args: { restoreOptIn: EXACT_OPT_IN } },
      null,
      "grant-opt-in",
    ];

    for (const controlRequest of controlMutationAttempts) {
      const readOptInSpy = vi.fn(() => EXACT_OPT_IN);
      const terminalSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcTerminalAction({
        readOptIn: readOptInSpy,
        readLiveSession: () => LIVE_SESSION,
        terminalAction: terminalSpy,
        controlRequest,
      })).toEqual({ ok: false, reason: "control-opt-in-forbidden" });
      expect(readOptInSpy.mock.calls).toEqual([]);
      expect(terminalSpy.mock.calls).toEqual([]);
    }

    // Even a valid CONTROL reconcile request cannot restore a stale incarnation opt-in.
    const staleSpy = vi.fn(() => "should-not-run");
    expect(runClaudeRcTerminalAction({
      readOptIn: () => ({ ...EXACT_OPT_IN, incarnation: "inc-fixture-1" }),
      readLiveSession: () => LIVE_SESSION,
      terminalAction: staleSpy,
      controlRequest: { role: "CONTROL", verb: "reconcile", sessionId: LIVE_SESSION.sessionId },
    })).toEqual({ ok: false, reason: "stale_incarnation" });
    expect(staleSpy.mock.calls).toEqual([]);

    // Extra grant/restore fields on the tuple itself fail closed.
    expect(checkClaudeRcOptInEligibility({
      optIn: { ...EXACT_OPT_IN, restoredBy: "CONTROL" } as unknown as ClaudeRcOptInTuple,
      liveSession: LIVE_SESSION,
    })).toEqual({ eligible: false, reason: "invalid-opt-in" });
  });

  it("re-checks eligibility immediately before each state-changing operation", () => {
    let currentOptIn: ClaudeRcOptInTuple | null = { ...EXACT_OPT_IN };
    let currentSession: ClaudeAccountSourceSession = { ...LIVE_SESSION };
    const exitSpy = vi.fn(() => "exit-submitted");
    const respawnSpy = vi.fn(() => "respawned");

    const first = runClaudeRcTerminalAction({
      readOptIn: () => currentOptIn,
      readLiveSession: () => currentSession,
      terminalAction: exitSpy,
      audit: STEP4_AUDIT,
    });
    expect(first).toEqual({
      ok: true,
      eligibility: { eligible: true, optIn: EXACT_OPT_IN, session: LIVE_SESSION },
      result: "exit-submitted",
    });
    expect(exitSpy.mock.calls).toEqual([
      [{ eligible: true, optIn: EXACT_OPT_IN, session: LIVE_SESSION }],
    ]);

    // Revocation between operation 1 and operation 2 stops the second.
    currentOptIn = null;
    const secondAfterRevoke = runClaudeRcTerminalAction({
      readOptIn: () => currentOptIn,
      readLiveSession: () => currentSession,
      terminalAction: respawnSpy,
    });
    expect(secondAfterRevoke).toEqual({ ok: false, reason: "not_opted_in" });
    expect(respawnSpy.mock.calls).toEqual([]);

    // Incarnation change between operation 1 and operation 2 also stops the second.
    currentOptIn = { ...EXACT_OPT_IN };
    currentSession = { ...LIVE_SESSION, incarnation: "inc-fixture-3" };
    const secondAfterIncarnationChange = runClaudeRcTerminalAction({
      readOptIn: () => currentOptIn,
      readLiveSession: () => currentSession,
      terminalAction: respawnSpy,
    });
    expect(secondAfterIncarnationChange).toEqual({ ok: false, reason: "stale_incarnation" });
    expect(respawnSpy.mock.calls).toEqual([]);
  });

  it("the exact matching tuple is eligible and returns frozen verified identity", () => {
    const eligibility = checkClaudeRcOptInEligibility({
      optIn: EXACT_OPT_IN,
      liveSession: LIVE_SESSION,
    });
    expect(eligibility).toEqual({
      eligible: true,
      optIn: EXACT_OPT_IN,
      session: LIVE_SESSION,
    });
    if (!eligibility.eligible) throw new Error("expected eligible tuple");
    expect(Object.isFrozen(eligibility)).toBe(true);
    expect(Object.isFrozen(eligibility.optIn)).toBe(true);
    expect(Object.isFrozen(eligibility.session)).toBe(true);

    const terminalSpy = vi.fn(() => "rc-reconnected");
    const outcome = runClaudeRcTerminalAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      terminalAction: terminalSpy,
      audit: STEP4_AUDIT,
      controlRequest: { role: "CONTROL", verb: "reconcile", sessionId: LIVE_SESSION.sessionId },
    });
    expect(outcome).toEqual({
      ok: true,
      eligibility: { eligible: true, optIn: EXACT_OPT_IN, session: LIVE_SESSION },
      result: "rc-reconnected",
    });
    expect(terminalSpy.mock.calls).toEqual([
      [{ eligible: true, optIn: EXACT_OPT_IN, session: LIVE_SESSION }],
    ]);
  });
});

describe("Step 5 — Lot 4 durable pre-action audit before any RC terminal action", () => {
  const LIVE_SESSION: ClaudeAccountSourceSession = {
    sessionId: "fixture-conv-a",
    hostGeneration: "gen-fixture-2",
    incarnation: "inc-fixture-2",
    host: "fixture-host-1",
    workspace: "/fixture/workspace-a",
  };
  const EXACT_OPT_IN: ClaudeRcOptInTuple = {
    sessionId: "fixture-conv-a",
    hostGeneration: "gen-fixture-2",
    incarnation: "inc-fixture-2",
  };
  const NOW = Date.parse("2026-12-13T09:00:00.000Z");
  const EXPECTED_RECORD = {
    schema: "h2a.claude-rc-pre-action-audit.v1",
    actor: "owner@example.invalid",
    action: "rc-reconnect",
    decision: "allowed",
    decidedAt: "2026-12-13T09:00:00.000Z",
    optIn: {
      sessionId: "fixture-conv-a",
      hostGeneration: "gen-fixture-2",
      incarnation: "inc-fixture-2",
    },
  };

  let root: string;
  let auditPath: string;
  beforeEach(() => {
    const stateRoot = process.env.H2A_TEST_STATE_ROOT;
    if (!stateRoot) throw new Error("H2A_TEST_STATE_ROOT is required");
    root = realpathSync(mkdtempSync(join(stateRoot, "claude-rc-audit-")));
    auditPath = join(root, "audit", "claude-rc-pre-action.jsonl");
  });
  afterEach(() => {
    FS_DURABILITY_CALLS.length = 0;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  /** The production sink: one JSONL line per decision, fsynced as it lands. */
  const durableWrite = (record: ClaudeRcPreActionAuditRecord): void => appendClaudeRcPreActionAudit(auditPath, record);
  const auditWith = (write: (record: ClaudeRcPreActionAuditRecord) => void) =>
    ({ actor: "owner@example.invalid", action: "rc-reconnect", now: () => NOW, write });

  it("Audit failure prevents exit: zero terminal actions and a typed refusal", () => {
    const blockedParent = join(root, "blocked");
    writeFileSync(blockedParent, "not-a-directory", { mode: 0o600 });
    const failingWrites: ReadonlyArray<[(record: ClaudeRcPreActionAuditRecord) => void, string]> = [
      [() => { throw new Error("audit store unavailable"); }, "throwing sink"],
      [(record) => appendClaudeRcPreActionAudit(join(blockedParent, "audit.jsonl"), record), "unwritable sink"],
    ];

    for (const [write, label] of failingWrites) {
      const actionSpy = vi.fn(() => "should-not-run");
      expect(
        runClaudeRcTerminalAction({
          readOptIn: () => EXACT_OPT_IN,
          readLiveSession: () => LIVE_SESSION,
          terminalAction: actionSpy,
          audit: auditWith(write),
        }),
        label,
      ).toEqual({ ok: false, reason: "audit-failed" });
      expect(actionSpy.mock.calls, label).toEqual([]);
    }

    // No sink at all, an empty actor, an empty action and a non-finite clock
    // are all "no durable record could be written": same typed refusal.
    const unwritableAudits: ReadonlyArray<ClaudeRcPreActionAudit | undefined> = [
      undefined,
      { actor: "", action: "rc-reconnect", now: () => NOW, write: durableWrite } as ClaudeRcPreActionAudit,
      { actor: "owner@example.invalid", action: "", now: () => NOW, write: durableWrite } as ClaudeRcPreActionAudit,
      { actor: "owner@example.invalid", action: "rc-reconnect", now: () => Number.NaN, write: durableWrite } as ClaudeRcPreActionAudit,
      { actor: "owner@example.invalid", action: "rc-reconnect", now: () => NOW } as ClaudeRcPreActionAudit,
    ];
    for (const audit of unwritableAudits) {
      const actionSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcTerminalAction({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        terminalAction: actionSpy,
        audit,
      })).toEqual({ ok: false, reason: "audit-failed" });
      expect(actionSpy.mock.calls).toEqual([]);
    }
  });

  it("the durable record carries who, the exact opt-in tuple, the action, when and the decision", () => {
    const sessionSpy = vi.fn(() => LIVE_SESSION);
    const actionSpy = vi.fn(() => "rc-reconnected");
    expect(runClaudeRcTerminalAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: sessionSpy,
      terminalAction: actionSpy,
      audit: auditWith(durableWrite),
    })).toEqual({
      ok: true,
      eligibility: { eligible: true, optIn: EXACT_OPT_IN, session: LIVE_SESSION },
      result: "rc-reconnected",
    });
    expect(actionSpy.mock.calls).toEqual([
      [{ eligible: true, optIn: EXACT_OPT_IN, session: LIVE_SESSION }],
    ]);
    // The live session is re-read after the opt-in store read (step-4 review
    // minor 2: the identity fence spans both reads).
    expect(sessionSpy.mock.calls).toEqual([[], []]);

    const raw = readFileSync(auditPath, "utf8");
    expect(raw.endsWith("\n")).toEqual(true);
    expect(raw).toEqual(`${JSON.stringify(JSON.parse(raw))}\n`, "one compact JSONL line");
    expect(raw.trimEnd().split("\n").length).toEqual(1);
    expect(JSON.parse(raw)).toEqual(EXPECTED_RECORD);
    expect(statSync(auditPath).mode & 0o777).toEqual(0o600);

    // A later decision appends: the journal is never truncated or rewritten.
    expect(runClaudeRcTerminalAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      terminalAction: () => "rc-reconnected",
      audit: auditWith(durableWrite),
    }).ok).toEqual(true);
    expect(readFileSync(auditPath, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line))).toEqual([
      EXPECTED_RECORD,
      EXPECTED_RECORD,
    ]);
    // A durability barrier is I/O-bound: the default 5 s is not a budget.
  }, 30_000);

  it.skipIf(process.platform === "win32")("the record is written and fsynced BEFORE the action runs", () => {
    FS_DURABILITY_CALLS.length = 0;
    const actionSpy = vi.fn(() => {
      FS_DURABILITY_CALLS.push("action");
      return "guarded-exit-submitted";
    });
    expect(runClaudeRcTerminalAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      terminalAction: actionSpy,
      audit: auditWith(durableWrite),
    })).toEqual({
      ok: true,
      eligibility: { eligible: true, optIn: EXACT_OPT_IN, session: LIVE_SESSION },
      result: "guarded-exit-submitted",
    });
    // Ancestor entry barrier, then the file barrier, then the file's own
    // directory barrier, then — only then — the action (finding 2).
    expect(FS_DURABILITY_CALLS).toEqual([root, auditPath, dirname(auditPath), "action"]);
    expect(actionSpy.mock.calls.length).toEqual(1);
  }, 30_000);

  it("a CONTROL request cannot smuggle an opt-in action beside its verb", () => {
    const mutationAttempts: readonly unknown[] = [
      { role: "CONTROL", verb: "reconcile", action: "opt-in" },
      { role: "CONTROL", verb: "reconcile", action: "grant-opt-in" },
      { role: "CONTROL", verb: "status", action: "restore-opt-in" },
      { role: "CONTROL", verb: "reconcile", args: { action: "enable-opt-in" } },
    ];

    for (const controlRequest of mutationAttempts) {
      const readOptInSpy = vi.fn(() => EXACT_OPT_IN);
      const actionSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcTerminalAction({
        readOptIn: readOptInSpy,
        readLiveSession: () => LIVE_SESSION,
        terminalAction: actionSpy,
        audit: auditWith(durableWrite),
        controlRequest,
      })).toEqual({ ok: false, reason: "control-opt-in-forbidden" });
      expect(readOptInSpy.mock.calls).toEqual([]);
      expect(actionSpy.mock.calls).toEqual([]);
    }

    // A CONTROL request whose action is not an opt-in verb still proceeds.
    const actionSpy = vi.fn(() => "rc-reconnected");
    expect(runClaudeRcTerminalAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      terminalAction: actionSpy,
      audit: auditWith(durableWrite),
      controlRequest: { role: "CONTROL", verb: "reconcile", action: "reconnect" },
    })).toEqual({
      ok: true,
      eligibility: { eligible: true, optIn: EXACT_OPT_IN, session: LIVE_SESSION },
      result: "rc-reconnected",
    });
  });

  it("refuses when the live session moves while the opt-in store was read", () => {
    const movedSessions: ReadonlyArray<readonly [ClaudeAccountSourceSession, ClaudeAccountSourceSession]> = [
      [LIVE_SESSION, { ...LIVE_SESSION, incarnation: "inc-fixture-9" }],
      [LIVE_SESSION, { ...LIVE_SESSION, hostGeneration: "gen-fixture-9" }],
      [LIVE_SESSION, { ...LIVE_SESSION, sessionId: "fixture-conv-other" }],
    ];

    for (const [firstRead, secondRead] of movedSessions) {
      const sessions = [firstRead, secondRead];
      let reads = 0;
      const actionSpy = vi.fn(() => "should-not-run");
      const auditSpy = vi.fn();
      expect(runClaudeRcTerminalAction({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => sessions[reads++]!,
        terminalAction: actionSpy,
        audit: auditWith(auditSpy),
      })).toEqual({ ok: false, reason: "session-changed" });
      expect(reads).toEqual(2);
      expect(actionSpy.mock.calls).toEqual([]);
      // No record for an action that never runs.
      expect(auditSpy.mock.calls).toEqual([]);
    }

    // A fence read that throws or cannot be parsed refuses the other way.
    const unreadableFences: ReadonlyArray<() => ClaudeAccountSourceSession> = [
      () => { throw new Error("session store unavailable"); },
      () => ({ ...LIVE_SESSION, incarnation: "" }),
    ];
    for (const secondRead of unreadableFences) {
      let reads = 0;
      const actionSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcTerminalAction({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => (reads++ === 0 ? LIVE_SESSION : secondRead()),
        terminalAction: actionSpy,
        audit: auditWith(durableWrite),
      })).toEqual({ ok: false, reason: "invalid-session-binding" });
      expect(actionSpy.mock.calls).toEqual([]);
    }
  });

  it("refuses a sink whose durability cannot be observed before the action", async () => {
    // `(record) => void` accepts any return type in TypeScript, so an async
    // sink type-checks while its write/fsync is still in flight: the action
    // must not run on a promise nobody awaited (step-5 review minor 3).
    const asyncSink = async (): Promise<void> => {
      await Promise.resolve();
    };
    const rejectingSink = async (): Promise<void> => {
      await Promise.resolve();
      throw new Error("audit store unavailable asynchronously");
    };

    for (const [write, label] of [[asyncSink, "async sink"], [rejectingSink, "rejecting async sink"]] as const) {
      const actionSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcTerminalAction({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        terminalAction: actionSpy,
        audit: auditWith(write),
      }), label).toEqual({ ok: false, reason: "audit-failed" });
      expect(actionSpy.mock.calls, label).toEqual([]);
    }
    // The refused sink's own settlement must not escape as an unhandled
    // rejection once the caller has already been refused.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("the identity fence holds host and workspace, not only the opt-in triple", () => {
    const movedSessions: ReadonlyArray<ClaudeAccountSourceSession> = [
      { ...LIVE_SESSION, host: "fixture-host-2" },
      { ...LIVE_SESSION, workspace: "/fixture/workspace-b" },
    ];

    for (const secondRead of movedSessions) {
      let reads = 0;
      const actionSpy = vi.fn(() => "should-not-run");
      const auditSpy = vi.fn();
      expect(runClaudeRcTerminalAction({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => (reads++ === 0 ? LIVE_SESSION : secondRead),
        terminalAction: actionSpy,
        audit: auditWith(auditSpy),
      })).toEqual({ ok: false, reason: "session-changed" });
      expect(reads).toEqual(2);
      expect(actionSpy.mock.calls).toEqual([]);
      // No record for a stale host/workspace the action would have received.
      expect(auditSpy.mock.calls).toEqual([]);
    }
  });
});

describe("Step 6 — Extend Lot 7 with proven live RC state", () => {
  const LIVE_SESSION: ClaudeAccountSourceSession = {
    sessionId: "fixture-conv-a",
    hostGeneration: "gen-fixture-2",
    incarnation: "inc-fixture-2",
    host: "fixture-host-1",
    workspace: "/fixture/workspace-a",
  };
  const EXACT_OPT_IN: ClaudeRcOptInTuple = {
    sessionId: "fixture-conv-a",
    hostGeneration: "gen-fixture-2",
    incarnation: "inc-fixture-2",
  };
  const NOW = Date.parse("2026-12-13T10:00:00.000Z");
  const PROVEN_DISCONNECT: ClaudeLiveRcStateObservation = {
    provenance: "live-rc-state",
    state: "recoverable-disconnect",
    session: LIVE_SESSION,
    observedAt: NOW,
  };

  let root: string;
  let auditPath: string;
  beforeEach(() => {
    const stateRoot = process.env.H2A_TEST_STATE_ROOT;
    if (!stateRoot) throw new Error("H2A_TEST_STATE_ROOT is required");
    root = realpathSync(mkdtempSync(join(stateRoot, "claude-rc-live-")));
    auditPath = join(root, "audit", "claude-rc-pre-action.jsonl");
  });
  afterEach(() => {
    FS_DURABILITY_CALLS.length = 0;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const durableWrite = (record: ClaudeRcPreActionAuditRecord): void => appendClaudeRcPreActionAudit(auditPath, record);
  const auditWith = (write: (record: ClaudeRcPreActionAuditRecord) => void): ClaudeRcPreActionAudit => ({
    actor: "owner@example.invalid",
    action: "rc-fork",
    now: () => NOW,
    write,
  });

  it("History and unknown state cannot authorize a fork", () => {
    const screenFixtures = [
      "rc-screen-disconnected-bottom-synthetic.txt",
      "rc-screen-disconnected-scrollback-synthetic.txt",
      "rc-screen-disconnected-then-connected-synthetic.txt",
      "rc-screen-historical-just-above-prompt-synthetic.txt",
      "rc-screen-isolated-historical-synthetic.txt",
      "rc-screen-title-visible-synthetic.txt",
    ];

    for (const name of screenFixtures) {
      const screenObs = observeRemoteControlScreen(fixture(name));
      expect(verifyLiveClaudeRcState({
        observation: screenObs,
        liveSession: LIVE_SESSION,
        now: () => NOW,
      })).toEqual({
        ok: false,
        forkAuthorized: false,
        reason: "history-only-rc-state",
      });

      const auditSpy = vi.fn();
      const actionSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcForkAction({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => screenObs,
        terminalAction: actionSpy,
        audit: auditWith(auditSpy),
        now: () => NOW,
      })).toEqual({ ok: false, reason: "history-only-rc-state" });
      expect(auditSpy.mock.calls).toEqual([]);
      expect(actionSpy.mock.calls).toEqual([]);

      // Raw screen/transcript text without live provenance also refuses.
      const rawAuditSpy = vi.fn();
      const rawActionSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcForkAction({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => fixture(name),
        terminalAction: rawActionSpy,
        audit: auditWith(rawAuditSpy),
        now: () => NOW,
      })).toEqual({ ok: false, reason: "unparseable-rc-state" });
      expect(rawAuditSpy.mock.calls).toEqual([]);
      expect(rawActionSpy.mock.calls).toEqual([]);
    }

    // Even a transcript-history object claiming recoverable-disconnect is refused.
    for (const provenance of ["screen-text-only", "transcript-history", "history"] as const) {
      const auditSpy = vi.fn();
      const actionSpy = vi.fn(() => "should-not-run");
      expect(verifyLiveClaudeRcState({
        observation: {
          provenance,
          state: "recoverable-disconnect",
          session: LIVE_SESSION,
          observedAt: NOW,
        },
        liveSession: LIVE_SESSION,
        now: () => NOW,
      })).toEqual({
        ok: false,
        forkAuthorized: false,
        reason: "history-only-rc-state",
      });
      expect(runClaudeRcForkAction({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => ({
          provenance,
          state: "recoverable-disconnect",
          session: LIVE_SESSION,
          observedAt: NOW,
        }),
        terminalAction: actionSpy,
        audit: auditWith(auditSpy),
        now: () => NOW,
      })).toEqual({ ok: false, reason: "history-only-rc-state" });
      expect(auditSpy.mock.calls).toEqual([]);
      expect(actionSpy.mock.calls).toEqual([]);
    }

    // Proven live unknown state refuses with zero audits and zero actions.
    const unknownObs = {
      provenance: "live-rc-state",
      state: "unknown",
      session: LIVE_SESSION,
      observedAt: NOW,
    } as const;
    expect(verifyLiveClaudeRcState({
      observation: unknownObs,
      liveSession: LIVE_SESSION,
      now: () => NOW,
    })).toEqual({
      ok: false,
      forkAuthorized: false,
      reason: "unknown-rc-state",
    });
    const unknownAuditSpy = vi.fn();
    const unknownActionSpy = vi.fn(() => "should-not-run");
    expect(runClaudeRcForkAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => unknownObs,
      terminalAction: unknownActionSpy,
      audit: auditWith(unknownAuditSpy),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "unknown-rc-state" });
    expect(unknownAuditSpy.mock.calls).toEqual([]);
    expect(unknownActionSpy.mock.calls).toEqual([]);

    // Throwing observer refuses as unknown-rc-state with zero actions.
    const throwActionSpy = vi.fn(() => "should-not-run");
    expect(runClaudeRcForkAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => { throw new Error("rc probe unavailable"); },
      terminalAction: throwActionSpy,
      audit: auditWith(durableWrite),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "unknown-rc-state" });
    expect(throwActionSpy.mock.calls).toEqual([]);
  });

  it("unknown/unparseable payloads and non-forkable live states refuse with typed reasons", async () => {
    const unparseableInputs: readonly unknown[] = [
      null,
      undefined,
      42,
      [],
      "not-json",
      "{}",
      "\"recoverable-disconnect\"",
      "null",
      { provenance: "live-rc-state", state: "recoverable-disconnect", session: LIVE_SESSION },
      { ...PROVEN_DISCONNECT, extra: "leak" },
      { ...PROVEN_DISCONNECT, state: "disconnected-visible" },
      { ...PROVEN_DISCONNECT, state: "bogus" },
      { ...PROVEN_DISCONNECT, observedAt: Number.NaN },
      { ...PROVEN_DISCONNECT, observedAt: Number.POSITIVE_INFINITY },
      { ...PROVEN_DISCONNECT, observedAt: -1 },
      { ...PROVEN_DISCONNECT, observedAt: NOW + 1 },
      { ...PROVEN_DISCONNECT, observedAt: "2026-12-13T10:00:00.000Z" },
    ];

    for (const bad of unparseableInputs) {
      expect(verifyLiveClaudeRcState({
        observation: bad,
        liveSession: LIVE_SESSION,
        now: () => NOW,
      })).toEqual({
        ok: false,
        forkAuthorized: false,
        reason: "unparseable-rc-state",
      });

      const auditSpy = vi.fn();
      const actionSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcForkAction({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => bad,
        terminalAction: actionSpy,
        audit: auditWith(auditSpy),
        now: () => NOW,
      })).toEqual({ ok: false, reason: "unparseable-rc-state" });
      expect(auditSpy.mock.calls).toEqual([]);
      expect(actionSpy.mock.calls).toEqual([]);
    }

    // Missing or async observer fails closed without unhandled rejections.
    const asyncRejectObserver = async (): Promise<ClaudeLiveRcStateObservation> => {
      await Promise.resolve();
      throw new Error("async observer failed");
    };
    const missingAuditSpy = vi.fn();
    const missingActionSpy = vi.fn(() => "should-not-run");
    expect(runClaudeRcForkAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: undefined as unknown as ClaudeLiveRcStateObserver,
      terminalAction: missingActionSpy,
      audit: auditWith(missingAuditSpy),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "unproven-rc-state" });
    expect(runClaudeRcForkAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: asyncRejectObserver,
      terminalAction: missingActionSpy,
      audit: auditWith(missingAuditSpy),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "unproven-rc-state" });
    expect(runClaudeRcForkAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => ({ ...PROVEN_DISCONNECT, provenance: "untrusted-probe" }),
      terminalAction: missingActionSpy,
      audit: auditWith(missingAuditSpy),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "unproven-rc-state" });
    expect(missingAuditSpy.mock.calls).toEqual([]);
    expect(missingActionSpy.mock.calls).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Non-recoverable live states refuse per RULING R6/R8/R10.
    const nonForkableStates = [
      ["connected", "already_healthy"],
      ["reconnecting", "rc-reconnecting"],
      ["manual-disconnect", "manual_disconnect"],
    ] as const;
    for (const [state, expectedReason] of nonForkableStates) {
      const obs = { ...PROVEN_DISCONNECT, state };
      expect(verifyLiveClaudeRcState({
        observation: obs,
        liveSession: LIVE_SESSION,
        now: () => NOW,
      })).toEqual({
        ok: false,
        forkAuthorized: false,
        reason: expectedReason,
      });

      const auditSpy = vi.fn();
      const actionSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcForkAction({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => obs,
        terminalAction: actionSpy,
        audit: auditWith(auditSpy),
        now: () => NOW,
      })).toEqual({ ok: false, reason: expectedReason });
      expect(auditSpy.mock.calls).toEqual([]);
      expect(actionSpy.mock.calls).toEqual([]);
    }
  });

  it("cached or stale observation (older incarnation or older than RULING 15s freshness bound) is refused", () => {
    expect(CLAUDE_RC_OBSERVATION_FRESHNESS_MS).toEqual(15_000);

    // Explicitly cached observations are always refused.
    const cachedPayloads: readonly unknown[] = [
      { ...PROVEN_DISCONNECT, provenance: "cached" },
      { ...PROVEN_DISCONNECT, cached: true },
    ];
    for (const cached of cachedPayloads) {
      const auditSpy = vi.fn();
      const actionSpy = vi.fn(() => "should-not-run");
      expect(verifyLiveClaudeRcState({
        observation: cached,
        liveSession: LIVE_SESSION,
        now: () => NOW,
      })).toEqual({
        ok: false,
        forkAuthorized: false,
        reason: "cached-rc-state",
      });
      expect(runClaudeRcForkAction({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => cached,
        terminalAction: actionSpy,
        audit: auditWith(auditSpy),
        now: () => NOW,
      })).toEqual({ ok: false, reason: "cached-rc-state" });
      expect(auditSpy.mock.calls).toEqual([]);
      expect(actionSpy.mock.calls).toEqual([]);
    }

    // Stale observations: older than 15s freshness bound (RULING R7).
    const staleObs: ClaudeLiveRcStateObservation = {
      ...PROVEN_DISCONNECT,
      observedAt: NOW - (CLAUDE_RC_OBSERVATION_FRESHNESS_MS + 1),
    };
    expect(verifyLiveClaudeRcState({
      observation: staleObs,
      liveSession: LIVE_SESSION,
      now: () => NOW,
    })).toEqual({
      ok: false,
      forkAuthorized: false,
      reason: "stale-rc-state",
    });

    const staleAuditSpy = vi.fn();
    const staleActionSpy = vi.fn(() => "should-not-run");
    expect(runClaudeRcForkAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => staleObs,
      terminalAction: staleActionSpy,
      audit: auditWith(staleAuditSpy),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "stale-rc-state" });
    expect(staleAuditSpy.mock.calls).toEqual([]);
    expect(staleActionSpy.mock.calls).toEqual([]);

    // Reusing an earlier observation after time advances past 15s is stale.
    let clock = NOW;
    expect(runClaudeRcForkAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => PROVEN_DISCONNECT,
      terminalAction: staleActionSpy,
      audit: auditWith(staleAuditSpy),
      now: () => (clock += 15_001),
    })).toEqual({ ok: false, reason: "stale-rc-state" });
    expect(staleAuditSpy.mock.calls).toEqual([]);
    expect(staleActionSpy.mock.calls).toEqual([]);

    // Non-finite clock cannot prove freshness.
    expect(verifyLiveClaudeRcState({
      observation: PROVEN_DISCONNECT,
      liveSession: LIVE_SESSION,
      now: () => Number.NaN,
    })).toEqual({
      ok: false,
      forkAuthorized: false,
      reason: "stale-rc-state",
    });

    // Older incarnation, hostGeneration, or mismatched session/host/workspace refuses.
    const sessionMismatches: ReadonlyArray<readonly [ClaudeAccountSourceSession, "stale_incarnation" | "stale-host-generation" | "session-mismatch" | "invalid-session-binding"]> = [
      [{ ...LIVE_SESSION, incarnation: "inc-fixture-1" }, "stale_incarnation"],
      [{ ...LIVE_SESSION, hostGeneration: "gen-fixture-1" }, "stale-host-generation"],
      [{ ...LIVE_SESSION, sessionId: "fixture-conv-other" }, "session-mismatch"],
      [{ ...LIVE_SESSION, host: "fixture-host-2" }, "session-mismatch"],
      [{ ...LIVE_SESSION, workspace: "/fixture/workspace-b" }, "session-mismatch"],
      [{ ...LIVE_SESSION, incarnation: "" }, "invalid-session-binding"],
    ];
    for (const [badSession, expectedReason] of sessionMismatches) {
      const obs = { ...PROVEN_DISCONNECT, session: badSession };
      expect(verifyLiveClaudeRcState({
        observation: obs,
        liveSession: LIVE_SESSION,
        now: () => NOW,
      })).toEqual({
        ok: false,
        forkAuthorized: false,
        reason: expectedReason,
      });

      const auditSpy = vi.fn();
      const actionSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcForkAction({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => obs,
        terminalAction: actionSpy,
        audit: auditWith(auditSpy),
        now: () => NOW,
      })).toEqual({ ok: false, reason: expectedReason });
      expect(auditSpy.mock.calls).toEqual([]);
      expect(actionSpy.mock.calls).toEqual([]);
    }

    // Incarnation moving during observation trips the post-observation identity fence.
    let sessionReads = 0;
    const fencedAuditSpy = vi.fn();
    const fencedActionSpy = vi.fn(() => "should-not-run");
    expect(runClaudeRcForkAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => (sessionReads++ === 0 ? LIVE_SESSION : { ...LIVE_SESSION, incarnation: "inc-fixture-3" }),
      observeRcState: () => PROVEN_DISCONNECT,
      terminalAction: fencedActionSpy,
      audit: auditWith(fencedAuditSpy),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "session-changed" });
    expect(sessionReads).toEqual(2);
    expect(fencedAuditSpy.mock.calls).toEqual([]);
    expect(fencedActionSpy.mock.calls).toEqual([]);
  });

  it("proven live state for the exact session authorizes a fork", () => {
    const boundaryAge = CLAUDE_RC_OBSERVATION_FRESHNESS_MS;
    const boundaryObs: ClaudeLiveRcStateObservation = {
      ...PROVEN_DISCONNECT,
      observedAt: NOW - boundaryAge,
    };
    const boundaryVerified = verifyLiveClaudeRcState({
      observation: JSON.stringify(boundaryObs),
      liveSession: LIVE_SESSION,
      now: () => NOW,
    });
    expect(boundaryVerified).toEqual({
      ok: true,
      forkAuthorized: true,
      observation: boundaryObs,
      ageMs: boundaryAge,
    });
    if (!boundaryVerified.ok) throw new Error("expected verified live RC state");
    expect(Object.isFrozen(boundaryVerified)).toBe(true);
    expect(Object.isFrozen(boundaryVerified.observation)).toBe(true);
    expect(Object.isFrozen(boundaryVerified.observation.session)).toBe(true);

    // Mutating the caller's object does not leak into or alter verified output.
    const mutableObs = {
      provenance: "live-rc-state",
      state: "recoverable-disconnect",
      session: { ...LIVE_SESSION },
      observedAt: NOW,
    };
    const freshVerified = verifyLiveClaudeRcState({
      observation: mutableObs,
      liveSession: LIVE_SESSION,
      now: () => NOW,
    });
    mutableObs.session.incarnation = "inc-fixture-tampered";
    expect(freshVerified).toEqual({
      ok: true,
      forkAuthorized: true,
      observation: PROVEN_DISCONNECT,
      ageMs: 0,
    });

    // End-to-end fork action: opt-in + live RC observation + identity fence + durable audit -> terminal action.
    FS_DURABILITY_CALLS.length = 0;
    const observedSessions: ClaudeAccountSourceSession[] = [];
    const forkSpy = vi.fn((verified) => {
      FS_DURABILITY_CALLS.push("action");
      return `forked:${verified.session.incarnation}`;
    });
    const result = runClaudeRcForkAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: (session) => {
        observedSessions.push(session);
        return PROVEN_DISCONNECT;
      },
      terminalAction: forkSpy,
      audit: auditWith(durableWrite),
      now: () => NOW,
    });
    expect(observedSessions).toEqual([LIVE_SESSION]);
    expect(result).toEqual({
      ok: true,
      eligibility: {
        eligible: true,
        optIn: EXACT_OPT_IN,
        session: LIVE_SESSION,
        rcState: {
          ok: true,
          forkAuthorized: true,
          observation: PROVEN_DISCONNECT,
          ageMs: 0,
        },
      },
      result: "forked:inc-fixture-2",
    });
    expect(forkSpy.mock.calls).toEqual([
      [{
        eligible: true,
        optIn: EXACT_OPT_IN,
        session: LIVE_SESSION,
        rcState: {
          ok: true,
          forkAuthorized: true,
          observation: PROVEN_DISCONNECT,
          ageMs: 0,
        },
      }],
    ]);
    expect(FS_DURABILITY_CALLS).toEqual([root, auditPath, dirname(auditPath), "action"]);

    // Ineligible opt-in refuses before probing RC state or running the fork.
    const skippedProbeSpy = vi.fn(() => PROVEN_DISCONNECT);
    const skippedActionSpy = vi.fn(() => "should-not-run");
    expect(runClaudeRcForkAction({
      readOptIn: () => ({ ...EXACT_OPT_IN, incarnation: "inc-fixture-1" }),
      readLiveSession: () => LIVE_SESSION,
      observeRcState: skippedProbeSpy,
      terminalAction: skippedActionSpy,
      audit: auditWith(durableWrite),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "stale_incarnation" });
    expect(skippedProbeSpy.mock.calls).toEqual([]);
    expect(skippedActionSpy.mock.calls).toEqual([]);
  }, 30_000);

  it("refuses with session-changed when a mutable liveSession object is mutated in place during observation (B1)", () => {
    const mutableFields: ReadonlyArray<readonly [keyof ClaudeAccountSourceSession, string]> = [
      ["incarnation", "inc-fixture-3"],
      ["hostGeneration", "gen-fixture-3"],
      ["sessionId", "fixture-conv-b"],
      ["host", "fixture-host-2"],
      ["workspace", "/fixture/workspace-b"],
    ];

    for (const [field, nextValue] of mutableFields) {
      const mutableSession: ClaudeAccountSourceSession = { ...LIVE_SESSION };
      const auditSpy = vi.fn();
      const actionSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcForkAction({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => mutableSession,
        observeRcState: () => {
          (mutableSession as Record<string, string>)[field] = nextValue;
          return PROVEN_DISCONNECT;
        },
        terminalAction: actionSpy,
        audit: auditWith(auditSpy),
        now: () => NOW,
      }), field).toEqual({ ok: false, reason: "session-changed" });
      expect(auditSpy.mock.calls, field).toEqual([]);
      expect(actionSpy.mock.calls, field).toEqual([]);
    }
  });

  it("refuses with zero audit records and zero actions when opt-in is revoked or changed during observeRcState (B2)", async () => {
    // 1. Revocation to null during observation.
    let currentOptIn: ClaudeRcOptInTuple | null = { ...EXACT_OPT_IN };
    const revokeAuditSpy = vi.fn((record: ClaudeRcPreActionAuditRecord) => durableWrite(record));
    const revokeActionSpy = vi.fn(() => "should-not-run");
    expect(runClaudeRcForkAction({
      readOptIn: () => currentOptIn,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => {
        currentOptIn = null;
        return PROVEN_DISCONNECT;
      },
      terminalAction: revokeActionSpy,
      audit: auditWith(revokeAuditSpy),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "not_opted_in" });
    expect(revokeAuditSpy.mock.calls).toEqual([]);
    expect(revokeActionSpy.mock.calls).toEqual([]);
    expect(realFs.existsSync(auditPath)).toBe(false);

    // 2. Opt-in replaced with a stale incarnation during observation.
    let rotatedOptIn: ClaudeRcOptInTuple | null = { ...EXACT_OPT_IN };
    const staleAuditSpy = vi.fn((record: ClaudeRcPreActionAuditRecord) => durableWrite(record));
    const staleActionSpy = vi.fn(() => "should-not-run");
    expect(runClaudeRcForkAction({
      readOptIn: () => rotatedOptIn,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => {
        rotatedOptIn = { ...EXACT_OPT_IN, incarnation: "inc-fixture-1" };
        return PROVEN_DISCONNECT;
      },
      terminalAction: staleActionSpy,
      audit: auditWith(staleAuditSpy),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "stale_incarnation" });
    expect(staleAuditSpy.mock.calls).toEqual([]);
    expect(staleActionSpy.mock.calls).toEqual([]);
    expect(realFs.existsSync(auditPath)).toBe(false);

    // 3. Opt-in store starts throwing on post-observation re-read.
    let optInReadCount = 0;
    const throwAuditSpy = vi.fn((record: ClaudeRcPreActionAuditRecord) => durableWrite(record));
    const throwActionSpy = vi.fn(() => "should-not-run");
    expect(runClaudeRcForkAction({
      readOptIn: () => {
        optInReadCount += 1;
        if (optInReadCount > 1) throw new Error("opt-in store unavailable");
        return EXACT_OPT_IN;
      },
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => PROVEN_DISCONNECT,
      terminalAction: throwActionSpy,
      audit: auditWith(throwAuditSpy),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "not_opted_in" });
    expect(throwAuditSpy.mock.calls).toEqual([]);
    expect(throwActionSpy.mock.calls).toEqual([]);
    expect(realFs.existsSync(auditPath)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("enforces Step 4/5 audit, controlRequest, and throwing-clock guards on runClaudeRcForkAction (M3)", async () => {
    // 1. Missing, throwing, and async audit sinks refuse before terminalAction.
    const asyncSink = async () => {
      await Promise.resolve();
      throw new Error("async audit failed");
    };
    for (const badAudit of [undefined, auditWith(() => { throw new Error("disk full"); }), auditWith(asyncSink)]) {
      const actionSpy = vi.fn(() => "should-not-run");
      expect(runClaudeRcForkAction({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => PROVEN_DISCONNECT,
        terminalAction: actionSpy,
        audit: badAudit,
        now: () => NOW,
      })).toEqual({ ok: false, reason: "audit-failed" });
      expect(actionSpy.mock.calls).toEqual([]);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 2. Forbidden controlRequest opt-in mutation refuses before probing RC state.
    const probeSpy = vi.fn(() => PROVEN_DISCONNECT);
    const controlAuditSpy = vi.fn();
    const controlActionSpy = vi.fn(() => "should-not-run");
    expect(runClaudeRcForkAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: probeSpy,
      terminalAction: controlActionSpy,
      audit: auditWith(controlAuditSpy),
      controlRequest: { role: "CONTROL", verb: "reconcile", grantOptIn: true },
      now: () => NOW,
    })).toEqual({ ok: false, reason: "control-opt-in-forbidden" });
    expect(probeSpy.mock.calls).toEqual([]);
    expect(controlAuditSpy.mock.calls).toEqual([]);
    expect(controlActionSpy.mock.calls).toEqual([]);

    // 3. Throwing now() clock refuses as stale-rc-state with zero audit/terminal actions.
    const clockAuditSpy = vi.fn();
    const clockActionSpy = vi.fn(() => "should-not-run");
    expect(verifyLiveClaudeRcState({
      observation: PROVEN_DISCONNECT,
      liveSession: LIVE_SESSION,
      now: () => { throw new Error("clock unavailable"); },
    })).toEqual({ ok: false, forkAuthorized: false, reason: "stale-rc-state" });
    expect(runClaudeRcForkAction({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => PROVEN_DISCONNECT,
      terminalAction: clockActionSpy,
      audit: auditWith(clockAuditSpy),
      now: () => { throw new Error("clock unavailable"); },
    })).toEqual({ ok: false, reason: "stale-rc-state" });
    expect(clockAuditSpy.mock.calls).toEqual([]);
    expect(clockActionSpy.mock.calls).toEqual([]);
  });
});

describe("Step 7 — complete native guarded exit and advertise working support", () => {
  const LIVE_SESSION: ClaudeAccountSourceSession = {
    sessionId: "fixture-conv-a",
    hostGeneration: "gen-fixture-2",
    incarnation: "inc-fixture-2",
    host: "fixture-host-1",
    workspace: "/fixture/workspace-a",
  };
  const EXACT_OPT_IN: ClaudeRcOptInTuple = {
    sessionId: "fixture-conv-a",
    hostGeneration: "gen-fixture-2",
    incarnation: "inc-fixture-2",
  };
  const NOW = Date.parse("2026-12-13T11:00:00.000Z");
  const PROVEN_DISCONNECT: ClaudeLiveRcStateObservation = {
    provenance: "live-rc-state",
    state: "recoverable-disconnect",
    session: LIVE_SESSION,
    observedAt: NOW,
  };
  const CLEAN_OWNER_STATE: ClaudeGuardedExitOwnerState = { questionPending: false, inputRevision: 7 };

  /** The ping the merged host answers today (native-terminal/server.ts): it
   * does not advertise `claudeGuardedExit`, so nothing may advertise it. */
  const MERGED_HOST_PING = Object.freeze({
    applicationFacetVersion: 1,
    launchFence: true,
    softRespawn: true,
    shellGuardedRespawn: true,
    hostIsolated: true,
    screenSnapshot: true,
    generation: "gen-fixture-2",
    hostPid: 4242,
    protocolVersion: 1,
  });
  /** The operations the merged protocol parser accepts; `submit-claude-exit`
   * is absent, so no merged host can serve the guarded exit. */
  const MERGED_HOST_SERVED_OPERATIONS = [
    "ping", "create", "list", "state", "read-output", "attach-observer",
    "acquire-controller", "set-controller-responder", "acquire-controller-if-no-recent-human",
    "acquire-remote-controller-if-no-recent-human", "release-controller", "write", "resize",
    "stop", "stop-if-incarnation", "respawn-if-incarnation", "snapshot", "read-history",
  ] as const;

  let root: string;
  let auditPath: string;
  beforeEach(() => {
    const stateRoot = process.env.H2A_TEST_STATE_ROOT;
    if (!stateRoot) throw new Error("H2A_TEST_STATE_ROOT is required");
    root = realpathSync(mkdtempSync(join(stateRoot, "claude-rc-guarded-exit-")));
    auditPath = join(root, "audit", "claude-rc-pre-action.jsonl");
    FS_DURABILITY_CALLS.length = 0;
  });
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const durableWrite = (record: ClaudeRcPreActionAuditRecord): void => appendClaudeRcPreActionAudit(auditPath, record);
  const auditWith = (write: (record: ClaudeRcPreActionAuditRecord) => void): ClaudeRcPreActionAudit => ({
    actor: "owner@example.invalid",
    action: "rc-fork",
    now: () => NOW,
    write,
  });
  /** First read is the preflight, second read is the last moment before the write. */
  const ownerStateSequence = (...states: readonly unknown[]) => {
    let index = 0;
    return (): unknown => states[Math.min(index++, states.length - 1)];
  };
  /** The exact guarded exit wiring: every reader and the single write. */
  const guardedExitWiring = (): ClaudeGuardedExitWiring => ({
    readOptIn: () => EXACT_OPT_IN,
    readLiveSession: () => LIVE_SESSION,
    observeRcState: () => PROVEN_DISCONNECT,
    readOwnerState: () => CLEAN_OWNER_STATE,
    exit: () => "exited",
    audit: auditWith(durableWrite),
  });

  it("a question arriving after preflight yields zero terminal writes", () => {
    const exitSpy = vi.fn(() => "should-not-run");
    const auditSpy = vi.fn(durableWrite);
    expect(runClaudeGuardedExit({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => PROVEN_DISCONNECT,
      readOwnerState: ownerStateSequence(CLEAN_OWNER_STATE, { questionPending: true, inputRevision: 7 }),
      exit: exitSpy,
      audit: auditWith(auditSpy),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "question_pending" });
    expect(exitSpy.mock.calls).toEqual([]);
    // The refusal is the LAST gate: the durable pre-action record exists before it, no write does.
    expect(auditSpy.mock.calls).toHaveLength(1);
    expect(auditSpy.mock.calls[0]?.[0].decision).toBe("allowed");
    expect(realFs.existsSync(auditPath)).toBe(true);

    // A question that arrives together with input is still reported as a question.
    const bothExitSpy = vi.fn(() => "should-not-run");
    expect(runClaudeGuardedExit({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => PROVEN_DISCONNECT,
      readOwnerState: ownerStateSequence(CLEAN_OWNER_STATE, { questionPending: true, inputRevision: 8 }),
      exit: bothExitSpy,
      audit: auditWith(durableWrite),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "question_pending" });
    expect(bothExitSpy.mock.calls).toEqual([]);
  });

  it("refuses a pending question at preflight with zero audits, zero RC checks, and zero writes (B1)", () => {
    for (const sequence of [
      [{ questionPending: true, inputRevision: 7 }, { questionPending: true, inputRevision: 7 }],
      [{ questionPending: true, inputRevision: 7 }, { questionPending: false, inputRevision: 7 }],
    ]) {
      const observeSpy = vi.fn(() => PROVEN_DISCONNECT);
      const auditSpy = vi.fn(durableWrite);
      const exitSpy = vi.fn(() => "should-not-run");
      expect(runClaudeGuardedExit({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: observeSpy,
        readOwnerState: ownerStateSequence(...sequence),
        exit: exitSpy,
        audit: auditWith(auditSpy),
        now: () => NOW,
      }), JSON.stringify(sequence)).toEqual({ ok: false, reason: "question_pending" });
      expect(observeSpy.mock.calls, JSON.stringify(sequence)).toEqual([]);
      expect(auditSpy.mock.calls, JSON.stringify(sequence)).toEqual([]);
      expect(realFs.existsSync(auditPath), JSON.stringify(sequence)).toBe(false);
      expect(exitSpy.mock.calls, JSON.stringify(sequence)).toEqual([]);
    }
  });

  it("input arriving after preflight yields zero terminal writes", () => {
    for (const inputRevision of [8, 6]) {
      const exitSpy = vi.fn(() => "should-not-run");
      const auditSpy = vi.fn(durableWrite);
      expect(runClaudeGuardedExit({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => PROVEN_DISCONNECT,
        readOwnerState: ownerStateSequence(CLEAN_OWNER_STATE, { questionPending: false, inputRevision }),
        exit: exitSpy,
        audit: auditWith(auditSpy),
        now: () => NOW,
      }), String(inputRevision)).toEqual({ ok: false, reason: "input_after_preflight" });
      expect(exitSpy.mock.calls, String(inputRevision)).toEqual([]);
      expect(auditSpy.mock.calls, String(inputRevision)).toHaveLength(1);
    }

    // Multiple inputs between preflight and write (7 -> 9), and a repeat attempt (8 -> 9), both refuse.
    for (const [firstRev, secondRev] of [[7, 9], [8, 9]] as const) {
      const multiExitSpy = vi.fn(() => "should-not-run");
      const multiAuditSpy = vi.fn(durableWrite);
      expect(runClaudeGuardedExit({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => PROVEN_DISCONNECT,
        readOwnerState: ownerStateSequence(
          { questionPending: false, inputRevision: firstRev },
          { questionPending: false, inputRevision: secondRev },
        ),
        exit: multiExitSpy,
        audit: auditWith(multiAuditSpy),
        now: () => NOW,
      }), `${firstRev}->${secondRev}`).toEqual({ ok: false, reason: "input_after_preflight" });
      expect(multiExitSpy.mock.calls).toEqual([]);
      expect(multiAuditSpy.mock.calls).toHaveLength(1);
    }
  });

  it("a session that changes after preflight yields zero terminal writes", () => {
    // The step-6 identity fence read is stable; only the last-moment 4th read moves.
    const lateSession: ClaudeAccountSourceSession = { ...LIVE_SESSION, incarnation: "inc-fixture-3" };
    const reads: ClaudeAccountSourceSession[] = [LIVE_SESSION, LIVE_SESSION, LIVE_SESSION, lateSession];
    let index = 0;
    const exitSpy = vi.fn(() => "should-not-run");
    const lateAuditSpy = vi.fn(durableWrite);
    expect(runClaudeGuardedExit({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => reads[Math.min(index++, reads.length - 1)]!,
      observeRcState: () => PROVEN_DISCONNECT,
      readOwnerState: () => CLEAN_OWNER_STATE,
      exit: exitSpy,
      audit: auditWith(lateAuditSpy),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "session-changed" });
    expect(index).toBe(4);
    expect(lateAuditSpy.mock.calls).toHaveLength(1);
    expect(exitSpy.mock.calls).toEqual([]);

    // A preflight snapshot that no longer matches the authorized session refuses up front after audit.
    const movedPreflight: ClaudeAccountSourceSession[] = [{ ...LIVE_SESSION, hostGeneration: "gen-fixture-3" }, LIVE_SESSION, LIVE_SESSION, LIVE_SESSION];
    let movedIndex = 0;
    const movedExitSpy = vi.fn(() => "should-not-run");
    const movedAuditSpy = vi.fn(durableWrite);
    expect(runClaudeGuardedExit({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => movedPreflight[Math.min(movedIndex++, movedPreflight.length - 1)]!,
      observeRcState: () => PROVEN_DISCONNECT,
      readOwnerState: () => CLEAN_OWNER_STATE,
      exit: movedExitSpy,
      audit: auditWith(movedAuditSpy),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "session-changed" });
    expect(movedIndex).toBe(3);
    expect(movedAuditSpy.mock.calls).toHaveLength(1);
    expect(movedExitSpy.mock.calls).toEqual([]);
  });

  it("revalidates opt-in and live session after audit and owner-state reads before the write (B3)", () => {
    for (const [thirdOptIn, expectedReason] of [
      [() => null, "not_opted_in"],
      [() => ({ ...EXACT_OPT_IN, incarnation: "inc-fixture-3" }), "stale_incarnation"],
      [() => { throw new Error("opt-in store unavailable"); }, "not_opted_in"],
    ] as const) {
      let optInReads = 0;
      const auditSpy = vi.fn(durableWrite);
      const exitSpy = vi.fn(() => "should-not-run");
      expect(runClaudeGuardedExit({
        readOptIn: () => (++optInReads >= 3 ? thirdOptIn() : EXACT_OPT_IN),
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => PROVEN_DISCONNECT,
        readOwnerState: () => CLEAN_OWNER_STATE,
        exit: exitSpy,
        audit: auditWith(auditSpy),
        now: () => NOW,
      }), expectedReason).toEqual({ ok: false, reason: expectedReason });
      expect(optInReads, expectedReason).toBe(3);
      expect(auditSpy.mock.calls, expectedReason).toHaveLength(1);
      expect(exitSpy.mock.calls, expectedReason).toEqual([]);
    }

    // If the session incarnation changes while the second readOwnerState executes, the post-owner readLiveSession catches it.
    let currentSession: ClaudeAccountSourceSession = LIVE_SESSION;
    let ownerReads = 0;
    let sessionReads = 0;
    const overlapAuditSpy = vi.fn(durableWrite);
    const overlapExitSpy = vi.fn(() => "should-not-run");
    expect(runClaudeGuardedExit({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => { sessionReads++; return currentSession; },
      observeRcState: () => PROVEN_DISCONNECT,
      readOwnerState: () => {
        if (++ownerReads === 2) currentSession = { ...LIVE_SESSION, incarnation: "inc-fixture-3" };
        return CLEAN_OWNER_STATE;
      },
      exit: overlapExitSpy,
      audit: auditWith(overlapAuditSpy),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "session-changed" });
    expect(sessionReads).toBe(4);
    expect(overlapAuditSpy.mock.calls).toHaveLength(1);
    expect(overlapExitSpy.mock.calls).toEqual([]);
  });

  it("a clean guarded exit performs exactly the one expected write", () => {
    const writes: ClaudeGuardedExitWrite[] = [];
    const ownerStateSessions: ClaudeAccountSourceSession[] = [];
    const exitSpy = vi.fn((write: ClaudeGuardedExitWrite) => {
      FS_DURABILITY_CALLS.push("exit-write");
      writes.push(write);
      return "exited";
    });
    const result = runClaudeGuardedExit({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => PROVEN_DISCONNECT,
      readOwnerState: (session) => {
        ownerStateSessions.push(session);
        return CLEAN_OWNER_STATE;
      },
      exit: exitSpy,
      audit: auditWith(durableWrite),
      now: () => NOW,
    });

    expect(result).toEqual({
      ok: true,
      eligibility: {
        eligible: true,
        optIn: EXACT_OPT_IN,
        session: LIVE_SESSION,
        rcState: { ok: true, forkAuthorized: true, observation: PROVEN_DISCONNECT, ageMs: 0 },
      },
      preflight: CLEAN_OWNER_STATE,
      result: "exited",
    });
    expect(exitSpy.mock.calls).toEqual([[
      { operation: "submit-claude-exit", session: LIVE_SESSION, ownerState: CLEAN_OWNER_STATE },
    ]]);
    expect(writes).toHaveLength(1);
    expect(Object.isFrozen(writes[0])).toBe(true);
    expect(Object.isFrozen(writes[0]!.session)).toBe(true);
    expect(Object.isFrozen(writes[0]!.ownerState)).toBe(true);
    if (!result.ok) throw new Error("expected a guarded exit");
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.preflight)).toBe(true);
    // Both owner-state reads receive the frozen snapshot; preflight comes first.
    expect(ownerStateSessions).toEqual([LIVE_SESSION, LIVE_SESSION]);
    expect(ownerStateSessions.every((session) => Object.isFrozen(session))).toBe(true);
    // The durable record is synced before the single terminal write.
    expect(FS_DURABILITY_CALLS).toEqual([root, auditPath, dirname(auditPath), "exit-write"]);

    // A holistic no-write: one write per attempt, never a second one on a refusal.
    exitSpy.mockClear();
    expect(runClaudeGuardedExit({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => PROVEN_DISCONNECT,
      readOwnerState: ownerStateSequence(CLEAN_OWNER_STATE, { questionPending: true, inputRevision: 7 }),
      exit: exitSpy,
      audit: auditWith(durableWrite),
      now: () => NOW,
    })).toEqual({ ok: false, reason: "question_pending" });
    expect(exitSpy.mock.calls).toEqual([]);
  });

  it("an unproven owner state refuses with zero writes and zero audits", () => {
    const unprovableStates: readonly unknown[] = [
      null, undefined, 42, "clean", [], {},
      { questionPending: false },
      { inputRevision: 7 },
      { questionPending: "no", inputRevision: 7 },
      { questionPending: false, inputRevision: 7.5 },
      { questionPending: false, inputRevision: -1 },
      { questionPending: false, inputRevision: "7" },
      { questionPending: false, inputRevision: 7, extra: "leak" },
    ];
    for (const state of unprovableStates) {
      const exitSpy = vi.fn(() => "should-not-run");
      const auditSpy = vi.fn(durableWrite);
      expect(runClaudeGuardedExit({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => PROVEN_DISCONNECT,
        readOwnerState: () => state,
        exit: exitSpy,
        audit: auditWith(auditSpy),
        now: () => NOW,
      }), JSON.stringify(state) ?? String(state)).toEqual({ ok: false, reason: "owner-state-unproven" });
      expect(exitSpy.mock.calls, JSON.stringify(state)).toEqual([]);
      expect(auditSpy.mock.calls, JSON.stringify(state)).toEqual([]);
      expect(realFs.existsSync(auditPath), JSON.stringify(state)).toBe(false);
    }

    // A reader that throws, or answers asynchronously, proves nothing.
    for (const readOwnerState of [() => { throw new Error("question watcher unavailable"); }, async () => CLEAN_OWNER_STATE]) {
      const exitSpy = vi.fn(() => "should-not-run");
      expect(runClaudeGuardedExit({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => PROVEN_DISCONNECT,
        readOwnerState,
        exit: exitSpy,
        audit: auditWith(durableWrite),
        now: () => NOW,
      })).toEqual({ ok: false, reason: "owner-state-unproven" });
      expect(exitSpy.mock.calls).toEqual([]);
    }

    // An exit with no wired write or no wired reader is not a guarded path at all.
    for (const wiringPatch of [{ exit: undefined }, { readOwnerState: undefined }]) {
      const auditSpy = vi.fn(durableWrite);
      expect(runClaudeGuardedExit({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => PROVEN_DISCONNECT,
        readOwnerState: () => CLEAN_OWNER_STATE,
        exit: () => "exited",
        audit: auditWith(auditSpy),
        now: () => NOW,
        ...wiringPatch,
      } as never)).toEqual({ ok: false, reason: "missing-guarded-path" });
      expect(auditSpy.mock.calls).toEqual([]);
    }
  });

  it("fails closed on throwing owner-state getters, flipping questionPending getter, and last-moment owner-state failures (B2, M3)", () => {
    const throwingRaw = (field: "then" | "questionPending" | "inputRevision") => {
      const obj: Record<string, unknown> = { questionPending: false, inputRevision: 7 };
      Object.defineProperty(obj, field, {
        enumerable: field !== "then",
        configurable: true,
        get() { throw new Error(`getter ${field} boom`); },
      });
      return obj;
    };
    for (const field of ["then", "questionPending", "inputRevision"] as const) {
      const preAuditSpy = vi.fn(durableWrite);
      const preExitSpy = vi.fn(() => "should-not-run");
      expect(runClaudeGuardedExit({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => PROVEN_DISCONNECT,
        readOwnerState: () => throwingRaw(field),
        exit: preExitSpy,
        audit: auditWith(preAuditSpy),
        now: () => NOW,
      }), `preflight-${field}`).toEqual({ ok: false, reason: "owner-state-unproven" });
      expect(preAuditSpy.mock.calls).toEqual([]);
      expect(preExitSpy.mock.calls).toEqual([]);

      const lateAuditSpy = vi.fn(durableWrite);
      const lateExitSpy = vi.fn(() => "should-not-run");
      expect(runClaudeGuardedExit({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => PROVEN_DISCONNECT,
        readOwnerState: ownerStateSequence(CLEAN_OWNER_STATE, throwingRaw(field)),
        exit: lateExitSpy,
        audit: auditWith(lateAuditSpy),
        now: () => NOW,
      }), `last-moment-${field}`).toEqual({ ok: false, reason: "owner-state-unproven" });
      expect(lateAuditSpy.mock.calls).toHaveLength(1);
      expect(lateExitSpy.mock.calls).toEqual([]);
    }

    // Flipping questionPending getter is read once (no double-read TOCTOU) and -0 revision normalizes to 0.
    let getterReads = 0;
    const flippingState = {
      get questionPending(): unknown {
        getterReads++;
        return getterReads === 1 ? false : true;
      },
      inputRevision: -0,
    };
    const exitSpy = vi.fn((write: ClaudeGuardedExitWrite) => write.ownerState);
    const result = runClaudeGuardedExit({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => PROVEN_DISCONNECT,
      readOwnerState: ownerStateSequence(flippingState, { questionPending: false, inputRevision: 0 }),
      exit: exitSpy,
      audit: auditWith(durableWrite),
      now: () => NOW,
    });
    expect(getterReads).toBe(1);
    expect(result).toEqual({
      ok: true,
      eligibility: {
        eligible: true,
        optIn: EXACT_OPT_IN,
        session: LIVE_SESSION,
        rcState: { ok: true, forkAuthorized: true, observation: PROVEN_DISCONNECT, ageMs: 0 },
      },
      preflight: { questionPending: false, inputRevision: 0 },
      result: { questionPending: false, inputRevision: 0 },
    });
    if (!result.ok) throw new Error("expected clean guarded exit");
    expect(Object.is(result.preflight.inputRevision, 0)).toBe(true);

    // Last-moment throwing, async (resolved or rejected), and malformed owner-state reads all fail closed.
    let lateCall = 0;
    const lastMomentFailures: readonly (() => unknown)[] = [
      () => { throw new Error("late watcher unavailable"); },
      () => Promise.resolve(CLEAN_OWNER_STATE),
      () => Promise.reject(new Error("late watcher rejected")),
      () => ({ questionPending: false, inputRevision: 7, extra: "leak" }),
    ];
    for (const lateReader of lastMomentFailures) {
      lateCall = 0;
      const failAuditSpy = vi.fn(durableWrite);
      const failExitSpy = vi.fn(() => "should-not-run");
      expect(runClaudeGuardedExit({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => LIVE_SESSION,
        observeRcState: () => PROVEN_DISCONNECT,
        readOwnerState: () => (++lateCall === 1 ? CLEAN_OWNER_STATE : lateReader()),
        exit: failExitSpy,
        audit: auditWith(failAuditSpy),
        now: () => NOW,
      })).toEqual({ ok: false, reason: "owner-state-unproven" });
      expect(failAuditSpy.mock.calls).toHaveLength(1);
      expect(failExitSpy.mock.calls).toEqual([]);
    }
  });

  it("fails closed with invalid-session-binding and suppresses rejected Promises on readLiveSession (M2, M3, M4)", () => {
    for (const badReader of [
      () => { throw new Error("session vanished"); },
      () => Promise.reject(new Error("async session error")) as never,
    ]) {
      const preAuditSpy = vi.fn(durableWrite);
      const preExitSpy = vi.fn(() => "should-not-run");
      expect(runClaudeGuardedExit({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: badReader,
        observeRcState: () => PROVEN_DISCONNECT,
        readOwnerState: () => CLEAN_OWNER_STATE,
        exit: preExitSpy,
        audit: auditWith(preAuditSpy),
        now: () => NOW,
      })).toEqual({ ok: false, reason: "invalid-session-binding" });
      expect(preAuditSpy.mock.calls).toEqual([]);
      expect(preExitSpy.mock.calls).toEqual([]);

      let reads = 0;
      const lateAuditSpy = vi.fn(durableWrite);
      const lateExitSpy = vi.fn(() => "should-not-run");
      expect(runClaudeGuardedExit({
        readOptIn: () => EXACT_OPT_IN,
        readLiveSession: () => (++reads < 4 ? LIVE_SESSION : badReader()),
        observeRcState: () => PROVEN_DISCONNECT,
        readOwnerState: () => CLEAN_OWNER_STATE,
        exit: lateExitSpy,
        audit: auditWith(lateAuditSpy),
        now: () => NOW,
      })).toEqual({ ok: false, reason: "invalid-session-binding" });
      expect(reads).toBe(4);
      expect(lateAuditSpy.mock.calls).toHaveLength(1);
      expect(lateExitSpy.mock.calls).toEqual([]);
    }

    // M4: explicit `undefined` optional properties are accepted under exactOptionalPropertyTypes.
    expect(runClaudeGuardedExit({
      readOptIn: () => EXACT_OPT_IN,
      readLiveSession: () => LIVE_SESSION,
      observeRcState: () => ({ ...PROVEN_DISCONNECT, observedAt: Date.now() }),
      readOwnerState: () => CLEAN_OWNER_STATE,
      exit: () => "should-not-run",
      audit: undefined,
      now: undefined,
    })).toEqual({ ok: false, reason: "audit-failed" });
  });

  it("advertises working support only where the full guarded path exists", () => {
    const wiring = guardedExitWiring();
    const servedWithExit = [...MERGED_HOST_SERVED_OPERATIONS, "submit-claude-exit"];
    const supportedPing = { shellGuardedRespawn: true };

    expect(claudeGuardedExitSupport({
      ping: supportedPing, servedOperations: servedWithExit, profile: "claude", wiring,
    })).toEqual({ claudeGuardedExit: true });
    expect(claudeGuardedExitSupport({
      ping: { claudeGuardedExit: false, shellGuardedRespawn: true }, servedOperations: servedWithExit, profile: "claude", wiring,
    })).toEqual({ claudeGuardedExit: true });

    // The merged host advertises shellGuardedRespawn, does not serve submit-claude-exit (step 7b),
    // and the parser rejects the operation: so the gate computes host-does-not-serve.
    for (const operation of MERGED_HOST_SERVED_OPERATIONS) {
      expect(() => parseNativeTerminalRequest({ version: 1, id: "req-1", operation, params: {} }), operation).not.toThrow();
    }
    expect(() => parseNativeTerminalRequest({ version: 1, id: "req-1", operation: "submit-claude-exit", params: {} }))
      .toThrow("unknown terminal operation");
    expect(claudeGuardedExitSupport({
      ping: MERGED_HOST_PING, servedOperations: MERGED_HOST_SERVED_OPERATIONS, profile: "claude", wiring,
    })).toEqual({ claudeGuardedExit: false, reason: "host-does-not-serve" });

    // Without guarded shell respawn after exit, or via prototype inheritance, the host does not advertise.
    const protoPing = Object.create({ shellGuardedRespawn: true });
    for (const ping of [
      {},
      { claudeGuardedExit: true },
      { claudeGuardedExit: true, shellGuardedRespawn: false },
      { shellGuardedRespawn: false },
      { shellGuardedRespawn: "true" },
      protoPing,
    ]) {
      expect(claudeGuardedExitSupport({ ping, servedOperations: servedWithExit, profile: "claude", wiring }), JSON.stringify(ping))
        .toEqual({ claudeGuardedExit: false, reason: "host-does-not-advertise" });
    }

    // A host that does not serve the operation is not working support.
    expect(claudeGuardedExitSupport({
      ping: supportedPing, servedOperations: MERGED_HOST_SERVED_OPERATIONS, profile: "claude", wiring,
    })).toEqual({ claudeGuardedExit: false, reason: "host-does-not-serve" });

    // No profile other than a standard direct native Claude pane.
    const unsupportedProfiles: readonly unknown[] = ["codex", "agy", "muse", "vibe", "shell", "", undefined, null, 42];
    for (const profile of unsupportedProfiles) {
      expect(claudeGuardedExitSupport({ ping: supportedPing, servedOperations: servedWithExit, profile, wiring }), String(profile))
        .toEqual({ claudeGuardedExit: false, reason: "unsupported-profile" });
    }

    // Any missing, prototype-inherited, or malformed reader/writer leaves the guarded path incomplete.
    for (const missing of ["readOptIn", "readLiveSession", "observeRcState", "readOwnerState", "exit", "audit"]) {
      const partial: ClaudeGuardedExitWiring = { ...wiring };
      delete partial[missing];
      expect(claudeGuardedExitSupport({
        ping: supportedPing, servedOperations: servedWithExit, profile: "claude", wiring: partial,
      }), missing).toEqual({ claudeGuardedExit: false, reason: "incomplete-wiring" });
    }
    const protoWiring = Object.assign(Object.create({ exit: wiring.exit }), { ...wiring });
    delete protoWiring.exit;
    const protoAudit = Object.assign(Object.create({ write: durableWrite }), { actor: "owner@example.invalid", action: "rc-fork" });
    for (const badWiring of [protoWiring, { ...wiring, audit: protoAudit }]) {
      expect(claudeGuardedExitSupport({
        ping: supportedPing, servedOperations: servedWithExit, profile: "claude", wiring: badWiring,
      })).toEqual({ claudeGuardedExit: false, reason: "incomplete-wiring" });
    }
    for (const audit of [
      { actor: "owner@example.invalid", action: "rc-fork" },
      { actor: "owner@example.invalid", action: "rc-fork", write: "not-a-function" },
      { actor: "", action: "rc-fork", write: durableWrite },
      "not-an-audit",
    ]) {
      expect(claudeGuardedExitSupport({
        ping: supportedPing, servedOperations: servedWithExit, profile: "claude", wiring: { ...wiring, audit },
      }), JSON.stringify(audit)).toEqual({ claudeGuardedExit: false, reason: "incomplete-wiring" });
    }

    // Throwing getters fail closed under their corresponding typed refusal (M1).
    const throwingPing = Object.defineProperty({}, "shellGuardedRespawn", { get() { throw new Error("ping getter"); } });
    const throwingServed = Object.defineProperty([], 0, { get() { throw new Error("served getter"); } });
    const throwingWiring = Object.defineProperty({ ...wiring }, "exit", { get() { throw new Error("exit getter"); } });
    const throwingAudit = Object.defineProperty({ actor: "owner@example.invalid", action: "rc-fork" }, "write", { get() { throw new Error("audit getter"); } });
    const getterRefusals: ReadonlyArray<readonly [ClaudeGuardedExitSupportInput, ClaudeGuardedExitAdvertRefusal]> = [
      [{ ping: throwingPing, servedOperations: servedWithExit, profile: "claude", wiring }, "host-does-not-advertise"],
      [{ ping: supportedPing, servedOperations: throwingServed, profile: "claude", wiring }, "host-does-not-serve"],
      [{ ping: supportedPing, servedOperations: servedWithExit, profile: "claude", wiring: throwingWiring }, "incomplete-wiring"],
      [{ ping: supportedPing, servedOperations: servedWithExit, profile: "claude", wiring: { ...wiring, audit: throwingAudit } }, "incomplete-wiring"],
    ];
    for (const [input, expectedReason] of getterRefusals) {
      expect(claudeGuardedExitSupport(input), expectedReason).toEqual({ claudeGuardedExit: false, reason: expectedReason });
    }

    // Malformed inputs never advertise: no ping proves nothing, a ping without a
    // served operation list is not serving the guarded exit.
    const malformed: readonly ClaudeGuardedExitSupportInput[] = [
      undefined as never, null as never, 42 as never, {} as never, { wiring } as never,
    ];
    for (const input of malformed) {
      expect(claudeGuardedExitSupport(input)).toEqual({ claudeGuardedExit: false, reason: "host-does-not-advertise" });
    }
    expect(claudeGuardedExitSupport({ ping: supportedPing } as never))
      .toEqual({ claudeGuardedExit: false, reason: "host-does-not-serve" });
    expect(Object.isFrozen(claudeGuardedExitSupport({
      ping: supportedPing, servedOperations: servedWithExit, profile: "claude", wiring,
    }))).toBe(true);

    // The publication value is exactly the protocol field the fork client requires.
    expect(Object.keys(claudeGuardedExitSupport({
      ping: supportedPing, servedOperations: servedWithExit, profile: "claude", wiring,
    }))).toEqual(["claudeGuardedExit"]);
  });
});
