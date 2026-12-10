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

// --- Lot 3: account observation and generation per authentication context. ---

export type ClaudeAccountGenerationOutcome =
  | "initial"
  | "unchanged"
  | "switched"
  | "unknown"
  | "logged-out"
  | "invalid";

/** One observation of the *authenticated* account for one authentication
 * context (RULING R1). `identity` is the last known identity bound to
 * `generation` for that context, so on `unknown` / `logged-out` /
 * `invalid` outcomes it is retained state, not a fresh observation;
 * `previousIdentity` is set only on `switched`. `switched` is true
 * exactly when `outcome` is `switched` — the single observation at
 * which the generation moved — so re-observing the new account never
 * re-triggers. This is only the first of R1's three independent
 * states: it is not the account a running session loaded at start,
 * and Remote Control state never feeds it. */
export type ClaudeAccountGenerationObservation = Readonly<{
  contextKey: string;
  generation: number | null;
  identity: ClaudeAccountIdentity | null;
  previousIdentity: ClaudeAccountIdentity | null;
  outcome: ClaudeAccountGenerationOutcome;
  switched: boolean;
}>;

export type ClaudeAccountGenerationTracker = Readonly<{
  observe: (
    contextKey: string,
    status: ClaudeAuthStatusParse,
  ) => ClaudeAccountGenerationObservation;
}>;

type AccountGenerationState = Readonly<{
  identity: ClaudeAccountIdentity;
  generation: number;
}>;

/** Copy and deep-freeze an identity at the tracker boundary, so mutating
 * the supplied (or a returned) object cannot falsify a generation. */
function frozenIdentityCopy(identity: ClaudeAccountIdentity): ClaudeAccountIdentity {
  const freeze = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    for (const nested of Object.values(value)) freeze(nested);
    Object.freeze(value);
  };
  const copy = structuredClone(identity);
  freeze(copy);
  return copy;
}

/** Maintain an account generation per authentication context.
 *
 * Pure and in-memory: no spawn, no PTY write, no input ever sent. The
 * caller runs `claude auth status --json` in the context's own
 * authentication environment and passes the `parseClaudeAuthStatus`
 * result; the tracker only compares identities. The generation starts
 * at 1 on the first known identity for a context and increments by
 * exactly 1 on each later verified identity change. A credential
 * refresh (identity unchanged, expiry fields moved — the parser
 * ignores them) is `unchanged`, never a switch. Fail closed
 * everywhere: an unknown identity (including a known email without an
 * organization), a malformed status, a logged-out status, or a blank
 * or whitespace-padded context key establishes and moves nothing and
 * never overwrites the
 * last known identity — an observation with no recorded context is
 * not evidence for any context. State is not persisted: recreating
 * the tracker restarts generations at 1 (persistence and audit are
 * later lots), and a fresh auth-status process reads current files,
 * so this still does not bind a running session process to the
 * account it loaded at start (Lot 0 capability 1 stays partial). */
export function createClaudeAccountGenerationTracker(): ClaudeAccountGenerationTracker {
  const byContext = new Map<string, AccountGenerationState>();
  const observe = (
    contextKey: string,
    status: ClaudeAuthStatusParse,
  ): ClaudeAccountGenerationObservation => {
    // Exact comparison only: no trimming or other normalization of the
    // Map key, so distinct identifiers can never fuse. An empty or
    // edge-whitespace key is ambiguous and is refused as-is.
    const ambiguous = contextKey === "" || /^\s|\s$/.test(contextKey);
    const state = ambiguous ? undefined : byContext.get(contextKey);
    const retained = (
      outcome: ClaudeAccountGenerationOutcome,
    ): ClaudeAccountGenerationObservation => ({
      contextKey,
      generation: state?.generation ?? null,
      identity: state?.identity ?? null,
      previousIdentity: null,
      outcome,
      switched: false,
    });
    if (ambiguous) return retained("unknown");
    if (!status.ok) return retained("invalid");
    if (!status.loggedIn) return retained("logged-out");
    const identity = status.identity;
    if (!identity || identity.organizationId === null) return retained("unknown");
    const frozen = frozenIdentityCopy(identity);
    if (!state) {
      byContext.set(contextKey, { identity: frozen, generation: 1 });
      return {
        contextKey,
        generation: 1,
        identity: frozen,
        previousIdentity: null,
        outcome: "initial",
        switched: false,
      };
    }
    if (sameClaudeAccount(state.identity, frozen)) return retained("unchanged");
    const generation = state.generation + 1;
    byContext.set(contextKey, { identity: frozen, generation });
    return {
      contextKey,
      generation,
      identity: frozen,
      previousIdentity: state.identity,
      outcome: "switched",
      switched: true,
    };
  };
  return Object.freeze({ observe });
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

/** Retained for the observation shape below. No screen lines are
 * currently eligible as a current status (see the observer), so this
 * value bounds nothing until a reserved-zone capture establishes one. */
export const RC_OBSERVE_BOTTOM_ZONE_LINES = 12;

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

/** Lot 7 current-state rule (reviews q-776 / q-776b): only a status
 * rendered in a reserved UI zone that the transcript cannot write to —
 * a status line below the input box — could count as current. Anything
 * above the input box is scrollable transcript text, including a
 * historical notification that is the last transcript line immediately
 * above the prompt: proximity to the prompt is not proof, so it yields
 * `unknown` (RULING: historical disconnect text ignored; ambiguity is
 * unknown).
 *
 * No such reserved RC status zone is identified by the Lot 0 fixtures:
 * every fixture places RC statuses above the `❯` input line, and the
 * only below-input content evidenced is the `· ? for shortcuts` hint —
 * no RC status form below the input box is captured anywhere. This
 * observer also receives a flat screen string with no row or layout
 * provenance, and printed text can reproduce a prompt line followed by
 * a status line (Lot 0 spoofing lesson), so a below-prompt position in
 * the string cannot be promoted to a reserved-zone claim by guesswork.
 *
 * The capability is therefore not established: every screen returns
 * `unknown`. The `*-visible` states stay in the type for a future
 * channel, but they are unreachable from screen text until a real
 * capture establishes the reserved zone and the status form rendered
 * there. The title is always null/unverified (no authoritative RC
 * readback is evidenced) and provenance stays `screen-text-only`, so
 * this observation never authorizes an action by itself. */
export function observeRemoteControlScreen(_screen: string): RemoteControlScreenObservation {
  return {
    state: "unknown",
    bottomZoneLines: RC_OBSERVE_BOTTOM_ZONE_LINES,
    title: null,
    nameOutcome: "unverified",
    provenance: "screen-text-only",
  };
}

// --- Lot 9: canonical Remote Control name resolution (RULING R9/R10). ---

/** The three reads of the one session name. `metadataName` is the existing
 * h2a session metadata name, the authoritative source; `paneName` and
 * `walletName` are its pane and wallet projections. There is deliberately
 * no caller/replacement field and no RC-specific field: a launch pin is
 * spawn-time intent and a screen title is unverified (Lot 0/7), so neither
 * is an input here and neither can supply or veto the canonical name. */
export type CanonicalRcNameInput = Readonly<{
  metadataName?: string | null;
  paneName?: string | null;
  walletName?: string | null;
}>;

export type CanonicalRcNameResolution =
  | Readonly<{ ok: true; canonicalName: string; source: "session-metadata" }>
  | Readonly<{ ok: false; reason: "name_conflict" | "missing-canonical-name" | "unrepresentable-name" }>;

/** Same representability rule the existing `--remote-control <name>` argv
 * enforces (1-128 chars, no leading '-'): a name passing it also survives
 * losslessly as the single argument of `/remote-control <name>`. */
const CANONICAL_RC_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/** Resolve the canonical name before any reconnect (Lot 10 supplies it).
 * Fail closed, in this order:
 * - no authoritative metadata name: `missing-canonical-name` (agreeing
 *   projections are only projections, never a source);
 * - a metadata name that is not a representable RC name:
 *   `unrepresentable-name` — rejected as-is, never trimmed, truncated or
 *   sanitized into a different name (R10 losslessness);
 * - any present projection that differs from the metadata name, by any
 *   amount: `name_conflict` (R8 reason) — conflicting metadata is not
 *   settled by majority or by metadata priority, it must be resolved
 *   upstream first. An absent projection simply was not read, so it is
 *   not a conflict. Extra runtime fields are ignored: no caller-supplied
 *   replacement name exists in this contract. */
export function resolveCanonicalRcName(input: CanonicalRcNameInput): CanonicalRcNameResolution {
  const metadata = input?.metadataName;
  if (metadata === undefined || metadata === null) {
    return { ok: false, reason: "missing-canonical-name" };
  }
  if (typeof metadata !== "string" || !CANONICAL_RC_NAME_RE.test(metadata)) {
    return { ok: false, reason: "unrepresentable-name" };
  }
  for (const projection of [input.paneName, input.walletName]) {
    if (projection === undefined || projection === null) continue;
    if (typeof projection !== "string" || projection !== metadata) {
      return { ok: false, reason: "name_conflict" };
    }
  }
  return { ok: true, canonicalName: metadata, source: "session-metadata" };
}
