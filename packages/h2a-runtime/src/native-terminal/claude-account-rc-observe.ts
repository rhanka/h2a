/** Lot 0 read-only observers for RULING claude-account-rc §6 (Refs #768 #769 #770).
 * Pure functions over strings: no spawn, no PTY write, no input ever sent.
 * Screen text is never authentic provenance; an RC title is never verified
 * from a screen. The caller runs `claude auth status` in the session's own
 * authentication context; this module only parses its stdout. */

import { detectAccountSwitchDialog, type AccountSwitchMatch } from "./account-switch.js";

export type Lot0CapabilityVerdict = "partial" | "not-established";

/** §6 verdicts, pinned by tests: identity query primitive exists but carries
 * no generation or running-process binding yet; dialog provenance and RC
 * title readback have no authentic channel on screen evidence alone. */
export const LOT0_CAPABILITIES = Object.freeze({
  perSessionAccountIdentity: "partial",
  dialogProvenance: "not-established",
  remoteControlTitleReadback: "not-established",
} as const satisfies Readonly<Record<string, Lot0CapabilityVerdict>>);

// --- Capability 1: identity from `claude auth status --json` stdout. ---

export type ClaudeAccountIdentity = Readonly<{ email: string; organizationId: string | null }>;

export type ClaudeAuthStatusParse =
  | Readonly<{ ok: true; loggedIn: false; identity: null }>
  | Readonly<{ ok: true; loggedIn: true; identity: ClaudeAccountIdentity | null }>
  | Readonly<{ ok: false; reason: "invalid-json" | "not-an-object" | "missing-logged-in" | "logged-in-not-boolean" }>;

const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function stringField(record: Readonly<Record<string, unknown>>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

/** Parse auth-status JSON. Identity fields are read narrowly and fail
 * closed: logged in without a usable email yields `identity: null`
 * (unknown account), never a guessed account. Expiry/refresh fields are
 * deliberately ignored, so a credential refresh keeps the same identity. */
export function parseClaudeAuthStatus(stdout: string): ClaudeAuthStatusParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: "invalid-json" };
  }
  const record = asRecord(parsed);
  if (!record) return { ok: false, reason: "not-an-object" };
  if (!("loggedIn" in record)) return { ok: false, reason: "missing-logged-in" };
  if (typeof record.loggedIn !== "boolean") return { ok: false, reason: "logged-in-not-boolean" };
  if (!record.loggedIn) return { ok: true, loggedIn: false, identity: null };
  const email = stringField(record, ["email", "emailAddress"])?.toLowerCase() ?? null;
  if (!email || !EMAIL_RE.test(email)) return { ok: true, loggedIn: true, identity: null };
  return {
    ok: true,
    loggedIn: true,
    identity: { email, organizationId: stringField(record, ["orgId", "organizationId"]) },
  };
}

export function accountIdentityKey(identity: ClaudeAccountIdentity): string {
  return `${identity.email}|${identity.organizationId ?? ""}`;
}

/** True only when both identities are known and equal. Unknown (null) is
 * never "same": an unverifiable account cannot prove "no switch". */
export function sameClaudeAccount(
  a: ClaudeAccountIdentity | null,
  b: ClaudeAccountIdentity | null,
): boolean {
  return a !== null && b !== null
    && a.organizationId !== null && b.organizationId !== null
    && accountIdentityKey(a) === accountIdentityKey(b);
}

// --- Capability 2: account-boundary dialog observation (detection only). ---

export type ClaudeAccountDialogObservation = Readonly<{
  match: AccountSwitchMatch;
  provenance: "screen-text-only";
  authentic: false;
  automationEligible: false;
}>;

/** Wraps the strict AS-01 detector. `authentic` and `automationEligible`
 * are always false in Lot 0: conversation output reaches the same screen
 * and can print an identical imitation, so a match proves shape only. */
export function observeAccountSwitchDialog(screen: string, version: string): ClaudeAccountDialogObservation {
  return {
    match: detectAccountSwitchDialog(screen, version),
    provenance: "screen-text-only",
    authentic: false,
    automationEligible: false,
  };
}

// --- Capability 3 / Lot 7: Remote Control screen observation (no title readback). ---

export const RC_OBSERVE_BOTTOM_ZONE_LINES = 12;
const RC_DISCONNECTED_RE = /^remote control disconnected\b/i;
const RC_RECONNECTING_RE = /^remote control reconnecting\b/i;
const RC_CONNECTED_RE = /^remote control connected\b/i;
const RC_STATUS_CONNECTED_RE = /^status:\s*connected\.?$/i;
const RC_HEADER_RE = /^remote control$/i;

export type RemoteControlObservedState =
  | "connected-visible"
  | "disconnected-visible"
  | "reconnecting-visible"
  | "unknown";

export type RemoteControlScreenObservation = Readonly<{
  state: RemoteControlObservedState;
  bottomZoneLines: number;
  title: null;
  nameOutcome: "unverified";
  provenance: "screen-text-only";
}>;

/** Lot 7 current-state rule, built on the Lot 0 bottom zone: only the
 * last 12 nonempty lines count as current, and within them the LAST
 * standalone status line wins — an earlier disconnect notice superseded
 * by a later connected line is historical text, not current state.
 * Status phrases must stand alone at line start; the same words quoted
 * in conversation prose are not UI status. A bare `Status: Connected`
 * counts only under a `Remote Control` header within the previous
 * three lines. Everything else fails closed to `unknown`.
 * The title is always null/unverified: no authoritative RC readback
 * channel is evidenced, and screen text is not one. Provenance stays
 * `screen-text-only`: printed text can imitate a status line, so this
 * observation never authorizes an action by itself. */
export function observeRemoteControlScreen(screen: string): RemoteControlScreenObservation {
  const lines = screen.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
  const start = Math.max(0, lines.length - RC_OBSERVE_BOTTOM_ZONE_LINES);
  let state: RemoteControlObservedState = "unknown";
  for (let i = lines.length - 1; i >= start; i -= 1) {
    const line = lines[i]!;
    if (RC_DISCONNECTED_RE.test(line)) { state = "disconnected-visible"; break; }
    if (RC_RECONNECTING_RE.test(line)) { state = "reconnecting-visible"; break; }
    if (RC_CONNECTED_RE.test(line)) { state = "connected-visible"; break; }
    if (
      RC_STATUS_CONNECTED_RE.test(line)
      && lines.slice(Math.max(0, i - 3), i).some((prev) => RC_HEADER_RE.test(prev))
    ) { state = "connected-visible"; break; }
  }
  return {
    state,
    bottomZoneLines: RC_OBSERVE_BOTTOM_ZONE_LINES,
    title: null,
    nameOutcome: "unverified",
    provenance: "screen-text-only",
  };
}
