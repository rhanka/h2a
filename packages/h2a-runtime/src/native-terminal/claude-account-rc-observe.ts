/** Lot 0 read-only observers for RULING claude-account-rc §6 (Refs #768 #769 #770).
 * Pure functions over strings: no spawn, no PTY write, no input ever sent.
 * Screen text is never authentic provenance; an RC title is never verified
 * from a screen. The caller runs `claude auth status` in the session's own
 * authentication context; this module only parses its stdout. */

import { createHash } from "node:crypto";
import { detectAccountSwitchDialog, type AccountSwitchMatch } from "./account-switch.js";
import { CLAUDE_RC_PRE_ACTION_AUDIT_SCHEMA, type ClaudeRcPreActionAuditRecord, type ClaudeRcPreActionAuditSink } from "./claude-account-rc-audit.js";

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
  return JSON.stringify([identity.email, identity.organizationId]);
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

// --- Lot 1: owner policy schema and validation (RULING R2). ---
/** Versioned owner policy: exact provider account and organization identities,
 * explicitly authorized transitions between them, and the sessions authorized
 * for automatic migration. Schema and validation only — protected loading
 * (Lot 2) is separate. Membership alone never authorizes a transition. */
export type ClaudeAccountOwnerPolicyAccount = Readonly<{ email: string; organizationId: string }>;
export type ClaudeAccountOwnerPolicyTransition = Readonly<{ from: ClaudeAccountOwnerPolicyAccount; to: ClaudeAccountOwnerPolicyAccount }>;
export type ClaudeAccountOwnerPolicySessionRef = Readonly<{ sessionId: string; hostGeneration: string; incarnation: string }>;
export type ClaudeAccountOwnerPolicySessionScope = Readonly<{ mode: "none" }> | Readonly<{ mode: "all" }>
  | Readonly<{ mode: "listed"; sessions: readonly ClaudeAccountOwnerPolicySessionRef[] }>;
export type ClaudeAccountOwnerPolicy = Readonly<{ version: 1; revision: number; accounts: readonly ClaudeAccountOwnerPolicyAccount[]; allowedTransitions: readonly ClaudeAccountOwnerPolicyTransition[]; sessionScope: ClaudeAccountOwnerPolicySessionScope }>;
export type ClaudeAccountOwnerPolicyRefusal = "not-an-object" | "unknown-field" | "missing-field" | "invalid-version" | "invalid-revision"
  | "invalid-accounts" | "invalid-account" | "duplicate-account"
  | "invalid-transitions" | "invalid-transition" | "duplicate-transition" | "unknown-account" | "invalid-session-scope" | "duplicate-session";
export type ClaudeAccountOwnerPolicyValidation = Readonly<{ ok: true; policy: ClaudeAccountOwnerPolicy }>
  | Readonly<{ ok: false; reason: ClaudeAccountOwnerPolicyRefusal }>;
type ParsedPolicy<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; reason: ClaudeAccountOwnerPolicyRefusal }>;
function policyRefusal(reason: ClaudeAccountOwnerPolicyRefusal): Readonly<{ ok: false; reason: ClaudeAccountOwnerPolicyRefusal }> { return { ok: false, reason }; }
function exactPolicyFields(record: Readonly<Record<string, unknown>>, fields: readonly string[]): ClaudeAccountOwnerPolicyRefusal | null {
  for (const key of Object.keys(record)) if (!fields.includes(key)) return "unknown-field";
  for (const field of fields) if (!Object.hasOwn(record, field)) return "missing-field";
  return null;
}
function exactStringRecord(value: unknown, fields: readonly string[], invalid: ClaudeAccountOwnerPolicyRefusal): ParsedPolicy<Readonly<Record<string, string>>> {
  const record = asRecord(value);
  if (!record) return policyRefusal(invalid);
  const fieldError = exactPolicyFields(record, fields);
  if (fieldError) return policyRefusal(fieldError);
  const out: Record<string, string> = {};
  for (const field of fields) {
    const fieldValue = record[field];
    if (typeof fieldValue !== "string" || !/^\S+$/.test(fieldValue)) return policyRefusal(invalid);
    out[field] = fieldValue;
  }
  return { ok: true, value: out };
}
function policyAccountFrom(value: unknown, invalid: ClaudeAccountOwnerPolicyRefusal): ParsedPolicy<ClaudeAccountOwnerPolicyAccount> {
  const parsed = exactStringRecord(value, ["email", "organizationId"], invalid);
  if (!parsed.ok) return parsed;
  const { email, organizationId } = parsed.value;
  // Parser-normalized form only (Lot 0): a lowercase, edge-trimmed email.
  if (!email || !organizationId || !EMAIL_RE.test(email) || email !== email.toLowerCase()) return policyRefusal(invalid);
  return { ok: true, value: { email, organizationId } };
}
function freezePolicyValue(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const nested of Object.values(value)) freezePolicyValue(nested);
  Object.freeze(value);
}
/** Strictly validate an untrusted owner-policy value. Unknown fields,
 * missing fields, duplicate identities, self or duplicate transitions
 * and transitions naming an account outside `accounts` are refused.
 * On success the returned policy is a deep-frozen copy, detached from
 * the input, so later mutation of the input cannot widen it. */
export function validateClaudeAccountOwnerPolicy(input: unknown): ClaudeAccountOwnerPolicyValidation {
  const top = asRecord(input);
  if (!top) return policyRefusal("not-an-object");
  const topError = exactPolicyFields(top, ["version", "revision", "accounts", "allowedTransitions", "sessionScope"]);
  if (topError) return policyRefusal(topError);
  if (top.version !== 1) return policyRefusal("invalid-version");
  if (!Number.isSafeInteger(top.revision) || (top.revision as number) < 1) return policyRefusal("invalid-revision");
  if (!Array.isArray(top.accounts) || top.accounts.length === 0) return policyRefusal("invalid-accounts");
  const accounts: ClaudeAccountOwnerPolicyAccount[] = [];
  const declared = new Set<string>();
  for (const raw of top.accounts) {
    const parsed = policyAccountFrom(raw, "invalid-account");
    if (!parsed.ok) return parsed;
    const key = accountIdentityKey(parsed.value);
    if (declared.has(key)) return policyRefusal("duplicate-account");
    declared.add(key);
    accounts.push(parsed.value);
  }
  if (!Array.isArray(top.allowedTransitions)) return policyRefusal("invalid-transitions");
  const transitions: ClaudeAccountOwnerPolicyTransition[] = [];
  const seenPairs = new Set<string>();
  for (const raw of top.allowedTransitions) {
    const record = asRecord(raw);
    if (!record) return policyRefusal("invalid-transition");
    const fieldError = exactPolicyFields(record, ["from", "to"]);
    if (fieldError) return policyRefusal(fieldError);
    const from = policyAccountFrom(record.from, "invalid-transition");
    if (!from.ok) return from;
    const to = policyAccountFrom(record.to, "invalid-transition");
    if (!to.ok) return to;
    const fromKey = accountIdentityKey(from.value);
    const toKey = accountIdentityKey(to.value);
    if (fromKey === toKey) return policyRefusal("invalid-transition");
    if (!declared.has(fromKey) || !declared.has(toKey)) return policyRefusal("unknown-account");
    const pair = JSON.stringify([fromKey, toKey]);
    if (seenPairs.has(pair)) return policyRefusal("duplicate-transition");
    seenPairs.add(pair);
    transitions.push({ from: from.value, to: to.value });
  }
  const scopeRecord = asRecord(top.sessionScope);
  if (!scopeRecord) return policyRefusal("invalid-session-scope");
  const mode = scopeRecord.mode;
  let sessionScope: ClaudeAccountOwnerPolicySessionScope;
  if (mode === "none" || mode === "all") {
    const fieldError = exactPolicyFields(scopeRecord, ["mode"]);
    if (fieldError) return policyRefusal(fieldError);
    sessionScope = { mode };
  } else if (mode === "listed") {
    const fieldError = exactPolicyFields(scopeRecord, ["mode", "sessions"]);
    if (fieldError) return policyRefusal(fieldError);
    if (!Array.isArray(scopeRecord.sessions) || scopeRecord.sessions.length === 0) return policyRefusal("invalid-session-scope");
    const sessions: ClaudeAccountOwnerPolicySessionRef[] = [];
    const seenSessions = new Set<string>();
    for (const raw of scopeRecord.sessions) {
      const parsed = exactStringRecord(raw, ["sessionId", "hostGeneration", "incarnation"], "invalid-session-scope");
      if (!parsed.ok) return parsed;
      const { sessionId, hostGeneration, incarnation } = parsed.value;
      if (!sessionId || !hostGeneration || !incarnation) return policyRefusal("invalid-session-scope");
      const key = JSON.stringify([sessionId, hostGeneration, incarnation]);
      if (seenSessions.has(key)) return policyRefusal("duplicate-session");
      seenSessions.add(key);
      sessions.push({ sessionId, hostGeneration, incarnation });
    }
    sessionScope = { mode: "listed", sessions };
  } else {
    return policyRefusal("invalid-session-scope");
  }
  const policy: ClaudeAccountOwnerPolicy = { version: 1, revision: top.revision as number, accounts, allowedTransitions: transitions, sessionScope };
  freezePolicyValue(policy);
  return { ok: true, policy };
}
/** Exact-identity membership in the declared accounts. An unknown
 * identity (null, or no organization) is never allowlisted. */
export function isClaudeAccountInOwnerPolicy(policy: ClaudeAccountOwnerPolicy | null, identity: ClaudeAccountIdentity | null): boolean {
  if (!policy || !identity || identity.organizationId === null) return false;
  const key = accountIdentityKey(identity);
  return policy.accounts.some((account) => accountIdentityKey(account) === key);
}
/** True only for an explicitly listed ordered pair: membership of both
 * accounts in `accounts` is not enough (RULING R2). */
export function isClaudeAccountTransitionInOwnerPolicy(policy: ClaudeAccountOwnerPolicy | null, from: ClaudeAccountIdentity | null, to: ClaudeAccountIdentity | null): boolean {
  if (!policy || !from || !to || from.organizationId === null || to.organizationId === null) return false;
  const fromKey = accountIdentityKey(from);
  const toKey = accountIdentityKey(to);
  return policy.allowedTransitions.some((transition) => accountIdentityKey(transition.from) === fromKey && accountIdentityKey(transition.to) === toKey);
}
/** Exact session-scope membership: `all` admits any reference, `none`
 * admits none, and `listed` admits only an exact listed tuple. */
export function isClaudeSessionInOwnerPolicyScope(policy: ClaudeAccountOwnerPolicy | null, session: ClaudeAccountOwnerPolicySessionRef): boolean {
  if (!policy) return false;
  const scope = policy.sessionScope;
  if (scope.mode === "all") return true;
  if (scope.mode === "none") return false;
  return scope.sessions.some((listed) => listed.sessionId === session.sessionId && listed.hostGeneration === session.hostGeneration && listed.incarnation === session.incarnation);
}

// --- Step 3: bind Lot 3 evidence to source session and fork environment. ---
export type ClaudeAccountSourceSession = Readonly<{ sessionId: string; hostGeneration: string; incarnation: string; host: string; workspace: string }>;
export type ClaudeAccountEnvironmentBinding = Readonly<{ claudeConfigDir: string | null; effectiveHome: string; commandContext: string }>;
export type ClaudeAccountBindingRefusal =
  | "unbound-evidence" | "invalid-evidence" | "invalid-session-binding" | "invalid-environment-binding"
  | "unverified-identity" | "digest-mismatch" | "session-mismatch" | "environment-mismatch";
export type ClaudeBoundAccountEvidence = Readonly<{
  bindingVersion: 1; session: ClaudeAccountSourceSession; environment: ClaudeAccountEnvironmentBinding;
  contextKey: string; generation: number; identity: ClaudeAccountIdentity;
  previousIdentity: ClaudeAccountIdentity | null; outcome: "initial" | "unchanged" | "switched"; switched: boolean; bindingDigest: string;
}>;
export type ClaudeBoundAccountBindResult = Readonly<{ ok: true; evidence: ClaudeBoundAccountEvidence }> | Readonly<{ ok: false; reason: ClaudeAccountBindingRefusal }>;
export type ClaudeBoundAccountVerification =
  | Readonly<{
      ok: true; identity: ClaudeAccountIdentity; generation: number; previousIdentity: ClaudeAccountIdentity | null;
      outcome: "initial" | "unchanged" | "switched"; switched: boolean;
      session: ClaudeAccountSourceSession; environment: ClaudeAccountEnvironmentBinding; bindingDigest: string;
    }>
  | Readonly<{ ok: false; reason: ClaudeAccountBindingRefusal }>;
export type ClaudeAuthStatusRunnerResult = string | ClaudeAuthStatusParse | Readonly<{ stdout: string; environment?: ClaudeAccountEnvironmentBinding }>;
export type ClaudeAuthStatusRunner = (environment: ClaudeAccountEnvironmentBinding) => ClaudeAuthStatusRunnerResult;
type ObservationPayload = Omit<ClaudeBoundAccountEvidence, "bindingVersion" | "session" | "environment" | "bindingDigest">;
const BOUND_EVIDENCE_KEYS = ["bindingVersion", "session", "environment", "contextKey", "generation", "identity", "previousIdentity", "outcome", "switched", "bindingDigest"] as const;
const isExactStr = (v: unknown): v is string => typeof v === "string" && v !== "" && !/^\s|\s$/.test(v) && !v.includes("\0");
/** Exact source-session identity: the R5 triple, host and workspace. */
function sameSourceSession(a: ClaudeAccountSourceSession, b: ClaudeAccountSourceSession): boolean {
  return a.sessionId === b.sessionId && a.hostGeneration === b.hostGeneration && a.incarnation === b.incarnation
    && a.host === b.host && a.workspace === b.workspace;
}
const hasExactKeys = (rec: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean =>
  Object.keys(rec).length === keys.length && keys.every((k) => Object.hasOwn(rec, k));
function parseSourceSession(value: unknown): ClaudeAccountSourceSession | null {
  const rec = asRecord(value);
  if (!rec || !hasExactKeys(rec, ["sessionId", "hostGeneration", "incarnation", "host", "workspace"])) return null;
  if (!isExactStr(rec.sessionId) || !isExactStr(rec.hostGeneration) || !isExactStr(rec.incarnation) || !isExactStr(rec.host) || !isExactStr(rec.workspace)) return null;
  return { sessionId: rec.sessionId, hostGeneration: rec.hostGeneration, incarnation: rec.incarnation, host: rec.host, workspace: rec.workspace };
}
function parseEnvironmentBinding(value: unknown): ClaudeAccountEnvironmentBinding | null {
  const rec = asRecord(value);
  if (!rec || !hasExactKeys(rec, ["claudeConfigDir", "effectiveHome", "commandContext"])) return null;
  if ((rec.claudeConfigDir !== null && !isExactStr(rec.claudeConfigDir)) || !isExactStr(rec.effectiveHome) || !isExactStr(rec.commandContext)) return null;
  return { claudeConfigDir: rec.claudeConfigDir as string | null, effectiveHome: rec.effectiveHome, commandContext: rec.commandContext };
}
function parseBoundIdentity(value: unknown): ClaudeAccountIdentity | null {
  const rec = asRecord(value);
  if (!rec || !hasExactKeys(rec, ["email", "organizationId"]) || !isExactStr(rec.email) || rec.email !== rec.email.toLowerCase() || !EMAIL_RE.test(rec.email) || !isExactStr(rec.organizationId)) return null;
  return { email: rec.email, organizationId: rec.organizationId };
}
function parseBoundAuthStatus(value: unknown): ClaudeAuthStatusParse | null {
  const rec = asRecord(value);
  if (!rec || !hasExactKeys(rec, ["ok", "loggedIn", "identity"]) || rec.ok !== true || rec.loggedIn !== true) return null;
  const identity = parseBoundIdentity(rec.identity);
  return identity ? { ok: true, loggedIn: true, identity } : null;
}
function parseObservationPayload(raw: Readonly<Record<string, unknown>>): ObservationPayload | null {
  if (typeof raw.contextKey !== "string" || typeof raw.switched !== "boolean") return null;
  if (raw.outcome !== "initial" && raw.outcome !== "unchanged" && raw.outcome !== "switched") return null;
  if (raw.switched !== (raw.outcome === "switched") || typeof raw.generation !== "number" || !Number.isSafeInteger(raw.generation) || raw.generation < 1) return null;
  const identity = parseBoundIdentity(raw.identity);
  if (!identity) return null;
  const previousIdentity = raw.outcome === "switched" ? parseBoundIdentity(raw.previousIdentity) : (raw.previousIdentity === null ? null : undefined);
  if (previousIdentity === undefined || (raw.outcome === "switched" && (!previousIdentity || sameClaudeAccount(identity, previousIdentity)))) return null;
  return { contextKey: raw.contextKey, generation: raw.generation, identity, previousIdentity, outcome: raw.outcome, switched: raw.switched };
}
/** Canonical, collision-free context key for a fork/auth environment. */
export function claudeAccountEnvironmentKey(environment: ClaudeAccountEnvironmentBinding): string | null {
  const p = parseEnvironmentBinding(environment);
  return p ? JSON.stringify([p.claudeConfigDir, p.effectiveHome, p.commandContext]) : null;
}
/** SHA-256 digest binding a Lot 3 observation to its source session and fork environment. */
export function computeClaudeAccountBindingDigest(input: ObservationPayload & Readonly<{ session: ClaudeAccountSourceSession; environment: ClaudeAccountEnvironmentBinding }>): string {
  return createHash("sha256").update(JSON.stringify([
    "h2a.claude-account-binding.v1", input.session.sessionId, input.session.hostGeneration, input.session.incarnation, input.session.host, input.session.workspace,
    input.environment.claudeConfigDir, input.environment.effectiveHome, input.environment.commandContext,
    input.contextKey, input.generation, input.outcome, input.switched,
    input.identity.email, input.identity.organizationId, input.previousIdentity?.email ?? null, input.previousIdentity?.organizationId ?? null,
  ]), "utf8").digest("hex");
}
/** Bind a Lot 3 generation observation to its exact source session and environment. */
export function bindClaudeAccountObservation(params: Readonly<{
  session: ClaudeAccountSourceSession; environment: ClaudeAccountEnvironmentBinding; observation: ClaudeAccountGenerationObservation;
}>): ClaudeBoundAccountBindResult {
  const session = parseSourceSession(params?.session);
  if (!session) return { ok: false, reason: "invalid-session-binding" };
  const environment = parseEnvironmentBinding(params?.environment);
  if (!environment) return { ok: false, reason: "invalid-environment-binding" };
  const obsRecord = asRecord(params?.observation);
  if (!obsRecord || obsRecord.contextKey !== claudeAccountEnvironmentKey(environment)) return { ok: false, reason: "environment-mismatch" };
  const obs = parseObservationPayload(obsRecord);
  if (!obs) return { ok: false, reason: "unverified-identity" };
  const evidence: ClaudeBoundAccountEvidence = { bindingVersion: 1, session, environment, ...obs, bindingDigest: computeClaudeAccountBindingDigest({ session, environment, ...obs }) };
  freezePolicyValue(evidence);
  return { ok: true, evidence };
}
/** Observe `claude auth status` in `environment` via an environment-scoped runner and bind the result. */
export function observeBoundClaudeAccount(params: Readonly<{
  tracker: ClaudeAccountGenerationTracker; session: ClaudeAccountSourceSession; environment: ClaudeAccountEnvironmentBinding; runner: ClaudeAuthStatusRunner;
}>): ClaudeBoundAccountBindResult {
  const session = parseSourceSession(params?.session);
  if (!session) return { ok: false, reason: "invalid-session-binding" };
  const environment = parseEnvironmentBinding(params?.environment);
  if (!environment) return { ok: false, reason: "invalid-environment-binding" };
  if (typeof params?.runner !== "function") return { ok: false, reason: "unbound-evidence" };
  const contextKey = claudeAccountEnvironmentKey(environment)!;
  let raw: ClaudeAuthStatusRunnerResult;
  try { raw = params.runner(Object.freeze({ ...environment })); } catch { return { ok: false, reason: "unverified-identity" }; }
  let status: ClaudeAuthStatusParse | null;
  if (typeof raw === "string") status = parseBoundAuthStatus(parseClaudeAuthStatus(raw));
  else {
    const rec = asRecord(raw);
    if (rec && Object.hasOwn(rec, "stdout")) {
      if (!Object.keys(rec).every((k) => k === "stdout" || k === "environment") || typeof rec.stdout !== "string") return { ok: false, reason: "unverified-identity" };
      if (Object.hasOwn(rec, "environment")) {
        const actualEnv = parseEnvironmentBinding(rec.environment);
        if (!actualEnv) return { ok: false, reason: "invalid-environment-binding" };
        if (claudeAccountEnvironmentKey(actualEnv) !== contextKey) return { ok: false, reason: "environment-mismatch" };
      }
      status = parseBoundAuthStatus(parseClaudeAuthStatus(rec.stdout));
    } else status = parseBoundAuthStatus(raw);
  }
  if (!status) return { ok: false, reason: "unverified-identity" };
  return bindClaudeAccountObservation({ session, environment, observation: params.tracker.observe(contextKey, status) });
}
/** Verify bound evidence against the target source session and fork environment. Fails closed. */
export function verifyBoundClaudeAccountEvidence(
  evidence: unknown, expectedSession: ClaudeAccountSourceSession, expectedEnvironment: ClaudeAccountEnvironmentBinding,
): ClaudeBoundAccountVerification {
  const wantSession = parseSourceSession(expectedSession);
  if (!wantSession) return { ok: false, reason: "invalid-session-binding" };
  const wantEnv = parseEnvironmentBinding(expectedEnvironment);
  if (!wantEnv) return { ok: false, reason: "invalid-environment-binding" };
  const rec = asRecord(evidence);
  if (!rec || !("bindingVersion" in rec) || !("session" in rec) || !("environment" in rec) || !("bindingDigest" in rec)) return { ok: false, reason: "unbound-evidence" };
  if (!hasExactKeys(rec, BOUND_EVIDENCE_KEYS) || rec.bindingVersion !== 1 || typeof rec.bindingDigest !== "string") return { ok: false, reason: "invalid-evidence" };
  const boundSession = parseSourceSession(rec.session);
  if (!boundSession) return { ok: false, reason: "invalid-session-binding" };
  const boundEnv = parseEnvironmentBinding(rec.environment);
  if (!boundEnv) return { ok: false, reason: "invalid-environment-binding" };
  const obs = parseObservationPayload(rec);
  if (!obs) return { ok: false, reason: "unverified-identity" };
  const expectedKey = claudeAccountEnvironmentKey(boundEnv);
  const expectedDigest = expectedKey ? computeClaudeAccountBindingDigest({ session: boundSession, environment: boundEnv, ...obs }) : null;
  if (!expectedKey || obs.contextKey !== expectedKey || rec.bindingDigest !== expectedDigest) return { ok: false, reason: "digest-mismatch" };
  if (boundSession.sessionId !== wantSession.sessionId || boundSession.hostGeneration !== wantSession.hostGeneration || boundSession.incarnation !== wantSession.incarnation || boundSession.host !== wantSession.host || boundSession.workspace !== wantSession.workspace) return { ok: false, reason: "session-mismatch" };
  if (boundEnv.claudeConfigDir !== wantEnv.claudeConfigDir || boundEnv.effectiveHome !== wantEnv.effectiveHome || boundEnv.commandContext !== wantEnv.commandContext) return { ok: false, reason: "environment-mismatch" };
  const verified: ClaudeBoundAccountVerification = {
    ok: true, identity: obs.identity, generation: obs.generation, previousIdentity: obs.previousIdentity,
    outcome: obs.outcome, switched: obs.switched, session: boundSession, environment: boundEnv, bindingDigest: rec.bindingDigest,
  };
  freezePolicyValue(verified);
  return verified;
}

// --- Step 4: Lot 4 exact R5 eligibility before any terminal action. ---
export type ClaudeRcOptInTuple = ClaudeAccountOwnerPolicySessionRef;
export type ClaudeRcEligibilityRefusal =
  | "not_opted_in" | "invalid-opt-in" | "invalid-session-binding"
  | "session-mismatch" | "stale-host-generation" | "stale_incarnation" | "control-opt-in-forbidden"
  | "session-changed" | "audit-failed";
export type ClaudeRcEligibilityMatch = Readonly<{ eligible: true; optIn: ClaudeRcOptInTuple; session: ClaudeAccountSourceSession }>;
export type ClaudeRcEligibilityDecision = ClaudeRcEligibilityMatch | Readonly<{ eligible: false; reason: ClaudeRcEligibilityRefusal }>;
export type ClaudeRcTerminalActionResult<T> =
  | Readonly<{ ok: true; eligibility: ClaudeRcEligibilityMatch; result: T }>
  | Readonly<{ ok: false; reason: ClaudeRcEligibilityRefusal }>;

/** Where the durable pre-action record comes from (RULING R4). No audit, no action. */
export type ClaudeRcPreActionAudit = Readonly<{
  actor: string;
  action: string;
  write: ClaudeRcPreActionAuditSink;
  now?: () => number;
}>;

const CONTROL_OPT_IN_FIELDS = new Set(["optIn", "grantOptIn", "restoreOptIn", "optInOverride", "allowlist", "grant", "restore"]);
const CONTROL_OPT_IN_ACTIONS = new Set(["on", "opt-in", "grant-opt-in", "restore-opt-in", "enable-opt-in", "grant", "restore"]);

function parseOptInTuple(value: unknown): ClaudeRcOptInTuple | null {
  const rec = asRecord(value);
  if (!rec || !hasExactKeys(rec, ["sessionId", "hostGeneration", "incarnation"])) return null;
  if (!isExactStr(rec.sessionId) || !isExactStr(rec.hostGeneration) || !isExactStr(rec.incarnation)) return null;
  return { sessionId: rec.sessionId, hostGeneration: rec.hostGeneration, incarnation: rec.incarnation };
}

function hasForbiddenControlOptInMutation(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((item) => hasForbiddenControlOptInMutation(item, seen));
  const rec = value as Readonly<Record<string, unknown>>;
  for (const key of Object.keys(rec)) {
    if (CONTROL_OPT_IN_FIELDS.has(key) || hasForbiddenControlOptInMutation(rec[key], seen)) return true;
  }
  // Both spellings matter: `{verb: "reconcile", action: "opt-in"}` hides a
  // forbidden action behind an innocent verb (step-4 review minor 1).
  return [rec.verb, rec.action].some((candidate) => typeof candidate === "string" && CONTROL_OPT_IN_ACTIONS.has(candidate));
}

/** RULING R5 eligibility check: RC recovery requires the exact H2A-RA
 * opt-in tuple `(sessionId, hostGeneration, incarnation)` matching the
 * live session identity. Fails closed on missing, malformed, or stale
 * tuples; an opt-in never survives a hostGeneration or incarnation change. */
export function checkClaudeRcOptInEligibility(params: Readonly<{
  optIn: ClaudeRcOptInTuple | null | undefined;
  liveSession: ClaudeAccountSourceSession;
}>): ClaudeRcEligibilityDecision {
  const session = parseSourceSession(params?.liveSession);
  if (!session) return Object.freeze({ eligible: false, reason: "invalid-session-binding" });
  if (params?.optIn === null || params?.optIn === undefined) return Object.freeze({ eligible: false, reason: "not_opted_in" });
  const optIn = parseOptInTuple(params.optIn);
  if (!optIn) return Object.freeze({ eligible: false, reason: "invalid-opt-in" });
  if (optIn.sessionId !== session.sessionId) return Object.freeze({ eligible: false, reason: "session-mismatch" });
  if (optIn.hostGeneration !== session.hostGeneration) return Object.freeze({ eligible: false, reason: "stale-host-generation" });
  if (optIn.incarnation !== session.incarnation) return Object.freeze({ eligible: false, reason: "stale_incarnation" });
  const decision: ClaudeRcEligibilityMatch = { eligible: true, optIn, session };
  freezePolicyValue(decision);
  return decision;
}

/** Build the exact R4 record, or null when no decision can be recorded. */
function buildPreActionAuditRecord(audit: ClaudeRcPreActionAudit | undefined, optIn: ClaudeRcOptInTuple): ClaudeRcPreActionAuditRecord | null {
  if (!audit || typeof audit.write !== "function" || !isExactStr(audit.actor) || !isExactStr(audit.action)) return null;
  try {
    const record: ClaudeRcPreActionAuditRecord = {
      schema: CLAUDE_RC_PRE_ACTION_AUDIT_SCHEMA,
      actor: audit.actor,
      action: audit.action,
      decision: "allowed",
      decidedAt: new Date((audit.now ?? Date.now)()).toISOString(),
      optIn: { sessionId: optIn.sessionId, hostGeneration: optIn.hostGeneration, incarnation: optIn.incarnation },
    };
    freezePolicyValue(record);
    return record;
  } catch {
    return null;
  }
}

function executeGuardedRcAction<E extends ClaudeRcEligibilityMatch, R extends string, T>(params: Readonly<{
  readOptIn: () => ClaudeRcOptInTuple | null | undefined;
  readLiveSession: () => ClaudeAccountSourceSession;
  verifyExtra: (base: ClaudeRcEligibilityMatch) => Readonly<{ ok: true; match: E }> | Readonly<{ ok: false; reason: R }>;
  terminalAction: (verified: E) => T;
  controlRequest?: unknown;
  audit?: ClaudeRcPreActionAudit | undefined;
}>): Readonly<{ ok: true; eligibility: E; result: T }> | Readonly<{ ok: false; reason: ClaudeRcEligibilityRefusal | R }> {
  if (params?.controlRequest !== undefined && (!asRecord(params.controlRequest) || hasForbiddenControlOptInMutation(params.controlRequest))) {
    return Object.freeze({ ok: false, reason: "control-opt-in-forbidden" });
  }
  if (typeof params?.readLiveSession !== "function") return Object.freeze({ ok: false, reason: "invalid-session-binding" });
  let liveSession: ClaudeAccountSourceSession;
  try { liveSession = params.readLiveSession(); } catch { return Object.freeze({ ok: false, reason: "invalid-session-binding" }); }
  if (typeof params?.readOptIn !== "function") return Object.freeze({ ok: false, reason: "not_opted_in" });
  let optIn: ClaudeRcOptInTuple | null | undefined;
  try { optIn = params.readOptIn(); } catch { return Object.freeze({ ok: false, reason: "not_opted_in" }); }
  const eligibility = checkClaudeRcOptInEligibility({ optIn, liveSession });
  if (!eligibility.eligible) return Object.freeze({ ok: false, reason: eligibility.reason });
  const extra = params.verifyExtra(eligibility);
  if (!extra.ok) return Object.freeze({ ok: false, reason: extra.reason });
  if (typeof params?.terminalAction !== "function") return Object.freeze({ ok: false, reason: "invalid-session-binding" });
  // Identity fence (step-4/5/6): re-read live session and opt-in after observation.
  let fenced: ClaudeAccountSourceSession | null;
  try { fenced = parseSourceSession(params.readLiveSession()); } catch { fenced = null; }
  if (!fenced) return Object.freeze({ ok: false, reason: "invalid-session-binding" });
  if (!sameSourceSession(fenced, eligibility.session)) return Object.freeze({ ok: false, reason: "session-changed" });
  let fencedOptIn: ClaudeRcOptInTuple | null | undefined;
  try { fencedOptIn = params.readOptIn(); } catch { return Object.freeze({ ok: false, reason: "not_opted_in" }); }
  const rechecked = checkClaudeRcOptInEligibility({ optIn: fencedOptIn, liveSession: fenced });
  if (!rechecked.eligible) return Object.freeze({ ok: false, reason: rechecked.reason });
  // RULING R4: the authorization decision is durable BEFORE the action.
  const audit = params.audit, record = buildPreActionAuditRecord(audit, rechecked.optIn);
  if (!audit || !record) return Object.freeze({ ok: false, reason: "audit-failed" });
  let written: unknown;
  try { written = audit.write(record); } catch { return Object.freeze({ ok: false, reason: "audit-failed" }); }
  if (typeof (written as PromiseLike<unknown> | undefined)?.then === "function") { void Promise.resolve(written).catch(() => {}); return Object.freeze({ ok: false, reason: "audit-failed" }); }
  return { ok: true, eligibility: extra.match, result: params.terminalAction(extra.match) };
}

/** Revalidate exact R5 opt-in eligibility, fence the session identity and
 * persist the decision before any state-changing terminal action (RULING R4/R5). */
export function runClaudeRcTerminalAction<T>(params: Readonly<{
  readOptIn: () => ClaudeRcOptInTuple | null | undefined; readLiveSession: () => ClaudeAccountSourceSession;
  terminalAction: (verified: ClaudeRcEligibilityMatch) => T; controlRequest?: unknown; audit?: ClaudeRcPreActionAudit;
}>): ClaudeRcTerminalActionResult<T> {
  return executeGuardedRcAction({ ...params, verifyExtra: (match) => ({ ok: true, match }) });
}

// --- Step 6: Extend Lot 7 with proven live RC state (RULING R6/R7/R8/R10). ---

/** RULING R7 observation interval: observations older than 15 seconds are stale. */
export const CLAUDE_RC_OBSERVATION_FRESHNESS_MS = 15_000;
export type ClaudeLiveRcStateKind = "recoverable-disconnect" | "connected" | "reconnecting" | "manual-disconnect" | "unknown";
export type ClaudeLiveRcStateObservation = Readonly<{
  provenance: "live-rc-state"; state: ClaudeLiveRcStateKind; session: ClaudeAccountSourceSession; observedAt: number;
}>;
export type ClaudeRcLiveStateRefusal =
  | "history-only-rc-state" | "cached-rc-state" | "unproven-rc-state" | "unknown-rc-state" | "unparseable-rc-state" | "stale-rc-state"
  | "already_healthy" | "rc-reconnecting" | "manual_disconnect"
  | "invalid-session-binding" | "session-mismatch" | "stale-host-generation" | "stale_incarnation";
export type ClaudeLiveRcStateVerified = Readonly<{ ok: true; forkAuthorized: true; observation: ClaudeLiveRcStateObservation; ageMs: number }>;
export type ClaudeLiveRcStateDecision = ClaudeLiveRcStateVerified | Readonly<{ ok: false; forkAuthorized: false; reason: ClaudeRcLiveStateRefusal }>;
export type ClaudeLiveRcStateObserver = (session: ClaudeAccountSourceSession) => unknown;
export type ClaudeRcForkMatch = ClaudeRcEligibilityMatch & Readonly<{ rcState: ClaudeLiveRcStateVerified }>;
export type ClaudeRcForkActionRefusal = ClaudeRcEligibilityRefusal | ClaudeRcLiveStateRefusal;
export type ClaudeRcForkActionResult<T> = Readonly<{ ok: true; eligibility: ClaudeRcForkMatch; result: T }> | Readonly<{ ok: false; reason: ClaudeRcForkActionRefusal }>;

const HISTORY_PROVENANCES = new Set(["screen-text-only", "transcript-history", "history"]);
const LIVE_RC_STATES = new Set<ClaudeLiveRcStateKind>(["recoverable-disconnect", "connected", "reconnecting", "manual-disconnect", "unknown"]);
const NON_FORK_STATE_REFUSAL: Readonly<Partial<Record<ClaudeLiveRcStateKind, ClaudeRcLiveStateRefusal>>> = {
  connected: "already_healthy", reconnecting: "rc-reconnecting", "manual-disconnect": "manual_disconnect",
};
const rcStateRefused = (reason: ClaudeRcLiveStateRefusal): ClaudeLiveRcStateDecision => Object.freeze({ ok: false, forkAuthorized: false, reason });

/** Verify that an RC state observation is proven live, uncached, fresh under the
 * RULING R7 bound (15 s), bound to the exact live session and incarnation, and
 * in a confirmed recoverable disconnect before authorizing a fork. */
export function verifyLiveClaudeRcState(params: Readonly<{
  observation: unknown; liveSession: ClaudeAccountSourceSession; now?: (() => number) | undefined;
}>): ClaudeLiveRcStateDecision {
  let raw: unknown = params?.observation;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return rcStateRefused("unparseable-rc-state"); }
  }
  const rec = asRecord(raw);
  if (!rec) return rcStateRefused("unparseable-rc-state");
  const provenance = Object.hasOwn(rec, "provenance") ? rec.provenance : undefined;
  if ((Object.hasOwn(rec, "cached") && rec.cached === true) || provenance === "cached") return rcStateRefused("cached-rc-state");
  if (typeof provenance === "string" && HISTORY_PROVENANCES.has(provenance)) return rcStateRefused("history-only-rc-state");
  if (typeof provenance === "string" && provenance !== "live-rc-state") return rcStateRefused("unproven-rc-state");
  if (!hasExactKeys(rec, ["provenance", "state", "session", "observedAt"]) || provenance !== "live-rc-state") return rcStateRefused("unparseable-rc-state");
  const state = rec.state as ClaudeLiveRcStateKind;
  if (typeof state !== "string" || !LIVE_RC_STATES.has(state)) return rcStateRefused("unparseable-rc-state");
  if (state === "unknown") return rcStateRefused("unknown-rc-state");
  const observedAt = rec.observedAt;
  if (typeof observedAt !== "number" || !Number.isFinite(observedAt) || observedAt < 0) return rcStateRefused("unparseable-rc-state");
  const wantSession = parseSourceSession(params?.liveSession), observedSession = parseSourceSession(rec.session);
  if (!wantSession || !observedSession) return rcStateRefused("invalid-session-binding");
  if (observedSession.sessionId !== wantSession.sessionId) return rcStateRefused("session-mismatch");
  if (observedSession.hostGeneration !== wantSession.hostGeneration) return rcStateRefused("stale-host-generation");
  if (observedSession.incarnation !== wantSession.incarnation) return rcStateRefused("stale_incarnation");
  if (observedSession.host !== wantSession.host || observedSession.workspace !== wantSession.workspace) return rcStateRefused("session-mismatch");
  let nowMs: number;
  try { nowMs = (params.now ?? Date.now)(); } catch { return rcStateRefused("stale-rc-state"); }
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0) return rcStateRefused("stale-rc-state");
  const ageMs = nowMs - observedAt;
  if (ageMs < 0) return rcStateRefused("unparseable-rc-state");
  if (ageMs > CLAUDE_RC_OBSERVATION_FRESHNESS_MS) return rcStateRefused("stale-rc-state");
  if (state !== "recoverable-disconnect") {
    return rcStateRefused((Object.hasOwn(NON_FORK_STATE_REFUSAL, state) ? NON_FORK_STATE_REFUSAL[state] : undefined) ?? "unknown-rc-state");
  }
  const decision: ClaudeLiveRcStateVerified = {
    ok: true, forkAuthorized: true,
    observation: { provenance: "live-rc-state", state: "recoverable-disconnect", session: observedSession, observedAt },
    ageMs,
  };
  freezePolicyValue(decision);
  return decision;
}

/** Authorize and run a fork terminal action only when R5 opt-in, a proven live
 * RC state observed now for the exact session/incarnation, the post-observation
 * identity fence and the R4 durable pre-action audit all succeed. */
export function runClaudeRcForkAction<T>(params: Readonly<{
  readOptIn: () => ClaudeRcOptInTuple | null | undefined; readLiveSession: () => ClaudeAccountSourceSession;
  observeRcState: ClaudeLiveRcStateObserver; terminalAction: (verified: ClaudeRcForkMatch) => T;
  controlRequest?: unknown; audit?: ClaudeRcPreActionAudit | undefined; now?: (() => number) | undefined;
}>): ClaudeRcForkActionResult<T> {
  return executeGuardedRcAction({
    ...params,
    verifyExtra: (base) => {
      if (typeof params?.observeRcState !== "function") return { ok: false, reason: "unproven-rc-state" };
      let observed: unknown;
      try { observed = params.observeRcState(Object.freeze({ ...base.session })); } catch { return { ok: false, reason: "unknown-rc-state" }; }
      if (typeof (observed as PromiseLike<unknown> | undefined)?.then === "function") {
        void Promise.resolve(observed).catch(() => {});
        return { ok: false, reason: "unproven-rc-state" };
      }
      const rcState = verifyLiveClaudeRcState({ observation: observed, liveSession: base.session, now: params.now });
      if (!rcState.ok) return { ok: false, reason: rcState.reason };
      const match: ClaudeRcForkMatch = { ...base, rcState };
      freezePolicyValue(match);
      return { ok: true, match };
    },
  });
}

// --- Step 7: complete native guarded exit and advertise working support (RULING R6, AMEND-1). ---

/** The one host operation the guarded exit submits: the first and only write. */
export const CLAUDE_GUARDED_EXIT_OPERATION = "submit-claude-exit";
/** The one session profile that runs a standard direct native Claude pane. */
const CLAUDE_GUARDED_EXIT_PROFILE = "claude";

/** Owner-side state read twice per attempt — at preflight and at the last moment
 * before the write. `inputRevision` is a monotonic count of owner input into the
 * session, so any movement between the two reads means input arrived. */
export type ClaudeGuardedExitOwnerState = Readonly<{ questionPending: boolean; inputRevision: number }>;
export type ClaudeGuardedExitOwnerStateReader = (session: ClaudeAccountSourceSession) => unknown;
export type ClaudeGuardedExitRefusal =
  | "missing-guarded-path" | "owner-state-unproven" | "question_pending" | "input_after_preflight" | "session-changed";
export type ClaudeGuardedExitWrite = Readonly<{
  operation: typeof CLAUDE_GUARDED_EXIT_OPERATION;
  session: ClaudeAccountSourceSession;
  ownerState: ClaudeGuardedExitOwnerState;
}>;
export type ClaudeGuardedExitResult<T> =
  | Readonly<{ ok: true; eligibility: ClaudeRcForkMatch; preflight: ClaudeGuardedExitOwnerState; result: T }>
  | Readonly<{ ok: false; reason: ClaudeRcForkActionRefusal | ClaudeGuardedExitRefusal }>;
type ClaudeGuardedExitWriteOutcome<T> =
  | Readonly<{ ok: true; result: T }> | Readonly<{ ok: false; reason: ClaudeRcEligibilityRefusal | ClaudeGuardedExitRefusal }>;

function readSyncValue(read: unknown, arg?: ClaudeAccountSourceSession): unknown {
  if (typeof read !== "function") return undefined;
  try {
    const raw = arg !== undefined ? (read as (s: ClaudeAccountSourceSession) => unknown)(arg) : (read as () => unknown)();
    if (typeof (raw as PromiseLike<unknown> | undefined)?.then === "function") { void Promise.resolve(raw).catch(() => {}); return undefined; }
    return raw;
  } catch { return undefined; }
}
const readSafeSourceSession = (read: unknown): ClaudeAccountSourceSession | null => { try { return parseSourceSession(readSyncValue(read)); } catch { return null; } };

/** Exact, fail-closed owner state: a boolean question flag and a non-negative
 * integer revision, no extra field, no async answer — anything else proves nothing. */
function parseGuardedExitOwnerState(value: unknown): ClaudeGuardedExitOwnerState | null {
  const rec = asRecord(value);
  if (!rec || !hasExactKeys(rec, ["questionPending", "inputRevision"])) return null;
  const questionPending = rec.questionPending, revision = rec.inputRevision;
  if (typeof questionPending !== "boolean" || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return null;
  return Object.freeze({ questionPending, inputRevision: revision === 0 ? 0 : revision });
}

const readGuardedExitOwnerState = (read: unknown, session: ClaudeAccountSourceSession): ClaudeGuardedExitOwnerState | null => { try { return parseGuardedExitOwnerState(readSyncValue(read, session)); } catch { return null; } };

/** Run the step 4-6 authorization, then re-check at the last moment before the
 * first terminal write that no owner question is pending and no input arrived
 * since preflight, fenced against the same frozen session snapshot that step 6
 * fenced. Any change, an unprovable owner state or a missing write yields zero
 * terminal writes and a typed refusal; a clean attempt performs exactly one. */
export function runClaudeGuardedExit<T>(params: Readonly<{
  readOptIn: () => ClaudeRcOptInTuple | null | undefined; readLiveSession: () => ClaudeAccountSourceSession;
  observeRcState: ClaudeLiveRcStateObserver; readOwnerState: ClaudeGuardedExitOwnerStateReader;
  exit: (write: ClaudeGuardedExitWrite) => T;
  controlRequest?: unknown; audit?: ClaudeRcPreActionAudit | undefined; now?: (() => number) | undefined;
}>): ClaudeGuardedExitResult<T> {
  if (typeof params?.exit !== "function" || typeof params?.readOwnerState !== "function") return Object.freeze({ ok: false, reason: "missing-guarded-path" });
  const preflightRead = readSafeSourceSession(params.readLiveSession);
  if (!preflightRead) return Object.freeze({ ok: false, reason: "invalid-session-binding" });
  const preflightSession: ClaudeAccountSourceSession = Object.freeze(preflightRead);
  const preflight = readGuardedExitOwnerState(params.readOwnerState, preflightSession);
  if (!preflight) return Object.freeze({ ok: false, reason: "owner-state-unproven" });
  if (preflight.questionPending) return Object.freeze({ ok: false, reason: "question_pending" });
  const authorized = runClaudeRcForkAction({
    readOptIn: params.readOptIn, readLiveSession: params.readLiveSession, observeRcState: params.observeRcState,
    controlRequest: params.controlRequest, audit: params.audit, now: params.now,
    terminalAction: (verified: ClaudeRcForkMatch): ClaudeGuardedExitWriteOutcome<T> => {
      if (!sameSourceSession(preflightSession, verified.session)) return Object.freeze({ ok: false, reason: "session-changed" });
      const state = readGuardedExitOwnerState(params.readOwnerState, verified.session);
      if (!state) return Object.freeze({ ok: false, reason: "owner-state-unproven" });
      if (state.questionPending) return Object.freeze({ ok: false, reason: "question_pending" });
      if (state.inputRevision !== preflight.inputRevision) return Object.freeze({ ok: false, reason: "input_after_preflight" });
      const current = readSafeSourceSession(params.readLiveSession);
      if (!current) return Object.freeze({ ok: false, reason: "invalid-session-binding" });
      if (!sameSourceSession(current, verified.session)) return Object.freeze({ ok: false, reason: "session-changed" });
      let rechecked: ClaudeRcEligibilityDecision;
      try { rechecked = checkClaudeRcOptInEligibility({ optIn: readSyncValue(params.readOptIn) as ClaudeRcOptInTuple | null | undefined, liveSession: current }); }
      catch { return Object.freeze({ ok: false, reason: "not_opted_in" }); }
      if (!rechecked.eligible) return Object.freeze({ ok: false, reason: rechecked.reason });
      const write = Object.freeze({ operation: CLAUDE_GUARDED_EXIT_OPERATION, session: verified.session, ownerState: state });
      return Object.freeze({ ok: true, result: params.exit(write) });
    },
  });
  if (!authorized.ok) return Object.freeze({ ok: false, reason: authorized.reason });
  if (!authorized.result.ok) return Object.freeze({ ok: false, reason: authorized.result.reason });
  return Object.freeze({ ok: true, eligibility: authorized.eligibility, preflight, result: authorized.result.result });
}

// --- Step 7: advertise the guarded exit only where the whole path exists. ---

export type ClaudeGuardedExitAdvertRefusal =
  | "host-does-not-advertise" | "host-does-not-serve" | "unsupported-profile" | "incomplete-wiring";
export type ClaudeGuardedExitSupport =
  | Readonly<{ claudeGuardedExit: true }> | Readonly<{ claudeGuardedExit: false; reason: ClaudeGuardedExitAdvertRefusal }>;
export type ClaudeGuardedExitWiring = Readonly<{
  readOptIn?: unknown; readLiveSession?: unknown; observeRcState?: unknown; readOwnerState?: unknown; exit?: unknown; audit?: unknown;
}>;
export type ClaudeGuardedExitSupportInput = Readonly<{
  ping?: unknown; servedOperations?: unknown; profile?: unknown; wiring?: ClaudeGuardedExitWiring | undefined;
}>;

const ownProp = (rec: Readonly<Record<string, unknown>>, key: string): unknown => Object.hasOwn(rec, key) ? rec[key] : undefined;

function isCompleteGuardedExitWiring(wiring: unknown): boolean {
  try {
    const rec = asRecord(wiring);
    if (!rec || !["readOptIn", "readLiveSession", "observeRcState", "readOwnerState", "exit"].every((k) => typeof ownProp(rec, k) === "function")) return false;
    const audit = asRecord(ownProp(rec, "audit"));
    return !!audit && typeof ownProp(audit, "write") === "function" && isExactStr(ownProp(audit, "actor")) && isExactStr(ownProp(audit, "action"));
  } catch { return false; }
}

/** The exact `claudeGuardedExit` value to publish for one host and profile.
 * `true` only where the host advertises guarded shell respawn and serves
 * `submit-claude-exit`, the pane is a standard direct native Claude pane, and
 * every reader and the single write are wired. Every other host, profile or
 * partial wiring publishes `false`: a host that cannot prove the whole path
 * never advertises working support. */
export function claudeGuardedExitSupport(params: ClaudeGuardedExitSupportInput): ClaudeGuardedExitSupport {
  const guard = (reason: ClaudeGuardedExitAdvertRefusal, ok: () => boolean): ClaudeGuardedExitSupport | null => {
    try { return ok() ? null : Object.freeze({ claudeGuardedExit: false, reason }); } catch { return Object.freeze({ claudeGuardedExit: false, reason }); }
  };
  return guard("host-does-not-advertise", () => { const p = asRecord(params?.ping); return !!p && ownProp(p, "shellGuardedRespawn") === true; })
    ?? guard("host-does-not-serve", () => Array.isArray(params?.servedOperations) && params.servedOperations.includes(CLAUDE_GUARDED_EXIT_OPERATION))
    ?? guard("unsupported-profile", () => params?.profile === CLAUDE_GUARDED_EXIT_PROFILE)
    ?? guard("incomplete-wiring", () => isCompleteGuardedExitWiring(params?.wiring))
    ?? Object.freeze({ claudeGuardedExit: true });
}
