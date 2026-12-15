import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants as fsConst, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { findEnclosingGitRoot, isPathUnderPrefix, OnboardingLaunchError, readAgyTrustPolicySync, resolveFlockTool, safeRealpath, writeFileAtomicPrivate, type OnboardingFailureCode, type StartQueueFailureCode } from "./onboarding-core.js";
import { assertAgyLedgerBridgeSync, inspectAgyWorktree, prepareAgyRunTrustSync, type AgyLedgerBridgeDeps, type AgyWorktreeCreation } from "./agy-run-trust.js";
const SCHEMA = "h2a.agy-grant-journal.v1" as const, SLOT_STATES = new Set<AgySlotState>(["reserved", "go-intent", "go-accepted", "stopping", "quarantined"]);
const ALLOWED_NEXT: Record<AgySlotState, ReadonlySet<AgySlotState>> = { reserved: new Set(["go-intent", "stopping", "quarantined"]), "go-intent": new Set(["go-accepted", "stopping", "quarantined"]), "go-accepted": new Set(["stopping", "quarantined"]), stopping: new Set(["quarantined"]), quarantined: new Set() };
export type AgySlotState = "reserved" | "go-intent" | "go-accepted" | "stopping" | "quarantined";
export type AgyInFlightEffect = "refused-at-next-fence" | "stopping-signaled" | "sync-pending";
export type StoredGrant = Omit<AgyWorktreeCreation, "dev" | "ino"> & { readonly dev: string; readonly ino: string; readonly boundAtMs: number; readonly consumedAtMs?: number; readonly revokedAtMs?: number };
export type AgyGrantTombstone = { readonly runId: string; readonly state: "consumed" | "revoked"; readonly atMs: number; readonly expiresAtMs: number; readonly incarnation?: string; readonly requestFingerprint?: string; readonly settledAtMs?: number };
export type AgySlotRecord = { readonly runId: string; readonly actor: string; readonly scopeRoot: string; readonly path: string; readonly dev: string; readonly ino: string; readonly requestFingerprint: string; readonly policyBinding: string; readonly settingsHash: string; readonly bootId: string; readonly unitName: string; readonly incarnation: string; readonly deadlineMs: number; readonly state: AgySlotState; readonly reservedAtMs: number; readonly updatedAtMs: number };
export type AgyGrantJournalData = { readonly schema: typeof SCHEMA; slot: AgySlotRecord | null; readonly grants: Record<string, StoredGrant>; readonly tombstones: Record<string, AgyGrantTombstone> };
export type AgyGrantJournalDeps = { readonly enabled?: boolean; readonly journalPath: string; readonly now?: () => number; readonly env?: Readonly<Record<string, string | undefined>>; readonly flockCandidates?: readonly string[]; readonly uid?: number; readonly lockTimeoutMs?: number; readonly persist?: (path: string, content: string) => void } & AgyLedgerBridgeDeps;
function fail(code: OnboardingFailureCode | StartQueueFailureCode, message: string, retrySafe = false): never { throw new OnboardingLaunchError({ code, phase: code.startsWith("cli-start-lock") ? "start-queue" : "onboarding", message, retrySafe }); }
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isDigits = (v: unknown): v is string => typeof v === "string" && /^\d+$/.test(v);
const isPrivate = (st: Stats, uid: number, dir = false): boolean => (dir ? st.isDirectory() && !st.isSymbolicLink() : st.isFile()) && st.uid === uid && (st.mode & 0o077) === 0;
const readNow = (d: AgyGrantJournalDeps): number => { const n = (d.now ?? Date.now)(); if (!Number.isFinite(n)) fail("agy-grant-journal-error", "Invalid clock"); return n; };
const toCreation = (g: StoredGrant | undefined): AgyWorktreeCreation | undefined => g ? { runId: g.runId, actor: g.actor, scopeRoot: g.scopeRoot, path: g.path, repo: g.repo, gitCommonDir: g.gitCommonDir, dev: BigInt(g.dev), ino: BigInt(g.ino), expiresAtMs: g.expiresAtMs, state: g.state, ...(g.ledgerGrantId === undefined ? {} : { ledgerGrantId: g.ledgerGrantId }) } : undefined;
const bridgeDeps = (d: AgyGrantJournalDeps, now: number): AgyLedgerBridgeDeps => ({ ...(d.env ? { env: d.env } : {}), now: () => now, ...(d.ledger ? { ledger: d.ledger } : {}), ...(d.policy ? { policy: d.policy } : {}) });
const bridgeWired = (d: AgyGrantJournalDeps): boolean => d.ledger !== undefined || d.policy !== undefined;
/** Mint the per-run id at `h2a_run` admission — never the ledger grant id (design r2 §3.4). */
export const mintAgyRunIdSync = (): string => `run:${randomUUID()}`;
const save = (d: AgyGrantJournalDeps, data: AgyGrantJournalData): void => (d.persist ?? persistDurablePrivate)(d.journalPath, `${JSON.stringify(data)}\n`);
export const persistDurablePrivate = (targetPath: string, content: string): void => { writeFileAtomicPrivate(targetPath, content); const dfd = openSync(dirname(targetPath), fsConst.O_RDONLY | fsConst.O_DIRECTORY); try { fsyncSync(dfd); } finally { closeSync(dfd); } };
function loadJournal(path: string, uid: number): AgyGrantJournalData {
  let fd: number, raw: string, p: unknown;
  try { fd = openSync(path, fsConst.O_RDONLY | fsConst.O_NOFOLLOW); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return { schema: SCHEMA, slot: null, grants: {}, tombstones: {} }; fail("agy-grant-journal-error", "Cannot open journal"); }
  try { if (!isPrivate(fstatSync(fd), uid)) fail("agy-grant-journal-error", "Unsafe journal"); raw = readFileSync(fd, "utf8"); } finally { closeSync(fd); }
  try { p = JSON.parse(raw); } catch { fail("agy-grant-journal-error", "Corrupt or truncated journal"); }
  if (!isObj(p) || p.schema !== SCHEMA || !isObj(p.grants) || !isObj(p.tombstones)) fail("agy-grant-journal-error", "Invalid journal schema");
  const slot = p.slot as AgySlotRecord | null, grants = p.grants as Record<string, StoredGrant>, tombstones = p.tombstones as Record<string, AgyGrantTombstone>;
  for (const [k, t] of Object.entries(tombstones)) if (!isObj(t) || t.runId !== k || (t.state !== "consumed" && t.state !== "revoked") || !Number.isSafeInteger(t.atMs) || !Number.isSafeInteger(t.expiresAtMs)) fail("agy-grant-journal-error", "Invalid tombstone");
  for (const [k, g] of Object.entries(grants)) if (!isObj(g) || g.runId !== k || !isStr(g.actor) || !isStr(g.scopeRoot) || !isStr(g.path) || !isStr(g.repo) || !isStr(g.gitCommonDir) || !isDigits(g.dev) || !isDigits(g.ino) || (g.ledgerGrantId !== undefined && (!isStr(g.ledgerGrantId) || g.ledgerGrantId === k)) || !Number.isSafeInteger(g.expiresAtMs) || !["available", "consumed", "revoked"].includes(g.state) || (g.state !== "available" && tombstones[k]?.state !== g.state)) fail("agy-grant-journal-error", "Inconsistent grant state");
  if (slot !== null) {
    const g = isObj(slot) && isStr(slot.runId) ? grants[slot.runId] : undefined;
    if (!isObj(slot) || !isStr(slot.runId) || !isStr(slot.actor) || !isStr(slot.scopeRoot) || !isStr(slot.path) || !isDigits(slot.dev) || !isDigits(slot.ino) || !isStr(slot.incarnation) || !SLOT_STATES.has(slot.state) || !Number.isSafeInteger(slot.deadlineMs) || tombstones[slot.runId]?.state !== "consumed" || !g || g.state !== "consumed" || g.path !== slot.path || g.scopeRoot !== slot.scopeRoot || g.actor !== slot.actor || g.dev !== slot.dev || g.ino !== slot.ino) fail("agy-grant-journal-error", "Invalid journal slot");
  }
  return { schema: SCHEMA, slot, grants, tombstones };
}
function assertNoSymlinkAncestors(dir: string): string {
  let cur = "/", deepest = "/";
  for (const part of dir.split("/").filter(Boolean)) {
    cur = cur === "/" ? `/${part}` : `${cur}/${part}`;
    let st: Stats | undefined;
    try { st = lstatSync(cur, { throwIfNoEntry: false }); } catch { fail("agy-grant-journal-error", "Invalid journal directory ancestor"); }
    if (!st) break;
    if (st.isSymbolicLink() || !st.isDirectory()) fail("agy-grant-journal-error", "Symlinked or non-directory journal ancestor");
    deepest = cur;
  }
  if (safeRealpath(deepest) !== deepest) fail("agy-grant-journal-error", "Symlinked journal ancestor");
  return deepest;
}
function assertJournalOutsideMounts(jDir: string, deepest: string, path: string, scopeRoot: string, wt?: { repo: string; gitCommonDir: string }): void {
  const roots = [...(isAbsolute(path) ? [resolve(path)] : []), ...(isAbsolute(scopeRoot) ? [resolve(scopeRoot)] : []), ...(wt ? [wt.repo, wt.gitCommonDir] : [])];
  if (roots.some((p) => isPathUnderPrefix(jDir, p))) fail("cli-workspace-not-trusted", "Journal must reside outside lane mounts", true);
  for (let cur = deepest; wt; cur = dirname(cur)) {
    const enc = findEnclosingGitRoot(cur); if (!enc) break;
    let gd: string | undefined;
    try { gd = readFileSync(join(enc, ".git"), "utf8").match(/^gitdir:\s*(.+)/)?.[1]?.trim(); } catch { /* not a linked worktree pointer file */ }
    if (enc === wt.repo || (gd && isPathUnderPrefix(safeRealpath(resolve(enc, gd)) ?? "", wt.gitCommonDir))) fail("cli-workspace-not-trusted", "Journal must reside outside lane mounts", true);
    if (enc === "/") break; cur = enc;
  }
}
function withJournal<T>(deps: AgyGrantJournalDeps, write: boolean, fn: (data: AgyGrantJournalData, now: number) => T, pre?: (deepest: string) => void): T {
  if (deps.enabled !== true) fail("agy-run-trust-disabled", "AGY grant journal is disabled");
  if (!isAbsolute(deps.journalPath) || resolve(deps.journalPath) !== deps.journalPath || /[*?\[\]{}\\\x00-\x1f\x7f]/.test(deps.journalPath)) fail("agy-grant-journal-error", "Invalid journal path");
  const uid = deps.uid ?? process.getuid?.() ?? 0, dir = dirname(deps.journalPath);
  const deepest = assertNoSymlinkAncestors(dir);
  if (lstatSync(deps.journalPath, { throwIfNoEntry: false })?.isSymbolicLink()) fail("agy-grant-journal-error", "Symlinked journal path");
  pre?.(deepest);
  if (!lstatSync(dir, { throwIfNoEntry: false })) { try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { fail("agy-grant-journal-error", "Cannot create journal directory"); } }
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (!dirStat || !isPrivate(dirStat, uid, true) || safeRealpath(dir) !== dir) fail("agy-grant-journal-error", "Unsafe journal directory");
  let fd: number; const tool = resolveFlockTool(deps.flockCandidates, uid);
  try { fd = openSync(`${deps.journalPath}.lock`, fsConst.O_CREAT | fsConst.O_RDWR | fsConst.O_NOFOLLOW, 0o600); } catch { fail("cli-start-lock-unavailable", "Cannot open journal lock", true); }
  try {
    if (!isPrivate(fstatSync(fd), uid)) fail("cli-start-lock-unavailable", "Unsafe journal lock", true);
    if (spawnSync(tool, ["--exclusive", "--timeout", Math.max(0.05, (deps.lockTimeoutMs ?? 10_000) / 1000).toFixed(3), "3"], { stdio: ["ignore", "ignore", "ignore", fd], env: {} }).status !== 0) fail("cli-start-lock-timeout", "Journal flock timeout", true);
    const now = readNow(deps), data = loadJournal(deps.journalPath, uid), out = fn(data, now); if (write) save(deps, data); return out;
  } finally { try { closeSync(fd); } catch { /* ignore */ } }
}
export function bindAgyProvisionerGrantSync(input: Pick<AgyWorktreeCreation, "actor" | "scopeRoot" | "path" | "expiresAtMs"> & { readonly runId?: string; readonly ledgerGrantId?: string }, deps: AgyGrantJournalDeps): AgyWorktreeCreation {
  const jDir = resolve(dirname(deps.journalPath));
  return withJournal(deps, true, (data, now) => {
    const runId = input.runId ?? mintAgyRunIdSync(), wt = inspectAgyWorktree(input.path, input.scopeRoot);
    if (!runId || runId === input.ledgerGrantId || (input.ledgerGrantId !== undefined && !isStr(input.ledgerGrantId)) || !input.actor || !wt || !Number.isSafeInteger(input.expiresAtMs) || input.expiresAtMs <= now) fail("cli-workspace-not-trusted", "Invalid worktree, identity or expiry", true);
    assertJournalOutsideMounts(jDir, jDir, input.path, input.scopeRoot, wt);
    readAgyTrustPolicySync(input.path, deps.env ?? process.env, true);
    if (data.grants[runId] || data.tombstones[runId]) fail("cli-workspace-not-trusted", "Grant runId already recorded or retired", true);
    const stored: StoredGrant = { runId, actor: input.actor, scopeRoot: input.scopeRoot, path: input.path, repo: wt.repo, gitCommonDir: wt.gitCommonDir, dev: wt.dev.toString(), ino: wt.ino.toString(), expiresAtMs: input.expiresAtMs, state: "available", boundAtMs: now, ...(input.ledgerGrantId === undefined ? {} : { ledgerGrantId: input.ledgerGrantId }) };
    if (stored.ledgerGrantId !== undefined || bridgeWired(deps)) assertAgyLedgerBridgeSync(toCreation(stored)!, bridgeDeps(deps, now));
    return toCreation(data.grants[runId] = stored)!;
  }, (deepest) => assertJournalOutsideMounts(jDir, deepest, input.path, input.scopeRoot, inspectAgyWorktree(input.path, input.scopeRoot)));
}
function verifyGoFence(data: AgyGrantJournalData, input: { readonly runId: string; readonly incarnation: string }, expected: "reserved" | "go-intent", deps: AgyGrantJournalDeps, now: number): AgySlotRecord {
  const slot = data.slot;
  if (!slot || slot.runId !== input.runId || slot.incarnation !== input.incarnation) fail("agy-grant-journal-error", "Slot does not match runId/incarnation");
  if (slot.state !== expected) fail("agy-grant-journal-error", `Invalid slot transition ${slot.state} -> ${expected === "reserved" ? "go-intent" : "go-accepted"}`);
  const g = data.grants[slot.runId];
  if (!g || g.state !== "consumed") fail("agy-grant-journal-error", "Missing consumed grant for slot");
  if (now >= slot.deadlineMs || now >= g.expiresAtMs) fail("agy-slot-unavailable", "Slot or grant expired before GO");
  const wt = inspectAgyWorktree(slot.path, slot.scopeRoot);
  if (!wt || wt.repo !== g.repo || wt.gitCommonDir !== g.gitCommonDir || wt.dev.toString() !== slot.dev || wt.ino.toString() !== slot.ino) fail("cli-workspace-not-trusted", "Worktree topology or identity changed before GO");
  readAgyTrustPolicySync(slot.path, deps.env ?? process.env, true);
  if (g.ledgerGrantId !== undefined || bridgeWired(deps)) assertAgyLedgerBridgeSync(toCreation(g)!, bridgeDeps(deps, now));
  return slot;
}
export const consumeAndReserveAgyGrantSync = (input: Pick<AgySlotRecord, "runId" | "actor" | "scopeRoot" | "path" | "requestFingerprint" | "policyBinding" | "bootId" | "unitName" | "incarnation" | "deadlineMs">, deps: AgyGrantJournalDeps) => withJournal(deps, true, (data, now) => {
  if (!input.requestFingerprint || !input.policyBinding || !input.bootId || !input.unitName || !input.incarnation || !Number.isSafeInteger(input.deadlineMs) || input.deadlineMs <= now) fail("cli-workspace-not-trusted", "Missing reservation binding or deadline", true);
  if (data.slot !== null) fail("agy-slot-unavailable", `AGY slot occupied (${data.slot.state})`);
  if (data.tombstones[input.runId]) fail("cli-workspace-not-trusted", "AGY grant already consumed or revoked");
  const trust = prepareAgyRunTrustSync({ runId: input.runId, actor: input.actor, scopeRoot: input.scopeRoot, path: input.path }, { enabled: true, ...bridgeDeps(deps, now), readCreation: (id) => toCreation(data.grants[id]) }), g = data.grants[input.runId]!;
  data.grants[input.runId] = { ...g, state: "consumed", consumedAtMs: now }; data.tombstones[input.runId] = { runId: input.runId, state: "consumed", atMs: now, expiresAtMs: g.expiresAtMs, incarnation: input.incarnation, requestFingerprint: input.requestFingerprint };
  return { trust, slot: (data.slot = { ...input, deadlineMs: Math.min(input.deadlineMs, g.expiresAtMs), dev: g.dev, ino: g.ino, settingsHash: trust.audit.settingsHash, state: "reserved", reservedAtMs: now, updatedAtMs: now }) } as const; });
export const advanceAgySlotSync = (input: { readonly runId: string; readonly incarnation: string; readonly target: AgySlotState | "settled"; readonly emptyProven?: boolean; readonly noStartProven?: boolean; readonly endpointsClosed?: boolean }, deps: AgyGrantJournalDeps): AgySlotRecord | null => withJournal(deps, true, (data, now) => {
  const slot = data.slot; if (!slot || slot.runId !== input.runId || slot.incarnation !== input.incarnation) fail("agy-grant-journal-error", "Slot does not match runId/incarnation");
  if (input.target === "settled") {
    if (input.endpointsClosed !== true || (input.emptyProven !== true && !(slot.state === "reserved" && input.noStartProven === true))) { data.slot = { ...slot, state: "quarantined", updatedAtMs: now }; save(deps, data); fail("agy-slot-unavailable", "Unproven settlement; slot quarantined"); }
    data.slot = null; const stone = data.tombstones[slot.runId]; if (stone) data.tombstones[slot.runId] = { ...stone, settledAtMs: now }; return null;
  }
  if (input.target === "go-intent" || input.target === "go-accepted") verifyGoFence(data, input, input.target === "go-intent" ? "reserved" : "go-intent", deps, now);
  else if (!SLOT_STATES.has(input.target) || !ALLOWED_NEXT[slot.state].has(input.target)) fail("agy-grant-journal-error", `Invalid slot transition ${slot.state} -> ${String(input.target)}`);
  return (data.slot = { ...slot, state: input.target, updatedAtMs: now });
});
export function handoffAgyGoSync<T>(input: { readonly runId: string; readonly incarnation: string }, acceptUnderFence: (intentSlot: AgySlotRecord, now: number) => T, deps: AgyGrantJournalDeps, onAccepted?: (slot: AgySlotRecord, accepted: T) => void): { readonly slot: AgySlotRecord; readonly accepted: T } {
  return withJournal(deps, false, (data, now) => {
    const slot = verifyGoFence(data, input, "reserved", deps, now);
    const intent: AgySlotRecord = (data.slot = { ...slot, state: "go-intent", updatedAtMs: now }); save(deps, data);
    const accepted = acceptUnderFence(intent, now);
    const afterNow = readNow(deps); verifyGoFence(data, input, "go-intent", deps, afterNow);
    const committed: AgySlotRecord = (data.slot = { ...intent, state: "go-accepted", updatedAtMs: afterNow }); save(deps, data);
    onAccepted?.(committed, accepted); return { slot: committed, accepted };
  });
}
/** Safe no-op when the journal is disabled, the run is absent/unknown, or already settled
 * (design r2 §3.4): callers revoke best-effort after the ledger write. Post-GO revocation
 * only records `stopping` — the supervisor stops at its next fence, never a silent kill. */
export const revokeAgyGrantSync = (runId: string, deps: AgyGrantJournalDeps): Exclude<AgyInFlightEffect, "sync-pending"> => {
  if (deps.enabled !== true || !runId) return "refused-at-next-fence";
  return withJournal(deps, false, (data, now) => {
    const g = data.grants[runId]; if (!g) return "refused-at-next-fence";
    let dirty = false;
    const prev = data.slot?.runId === runId ? data.slot.state : undefined;
    if (g.state === "available") { data.grants[runId] = { ...g, state: "revoked", revokedAtMs: now }; data.tombstones[runId] = { runId, state: "revoked", atMs: now, expiresAtMs: g.expiresAtMs }; dirty = true; }
    if (prev && prev !== "quarantined" && prev !== "stopping") { data.slot = { ...data.slot!, state: "stopping", updatedAtMs: now }; dirty = true; }
    if (dirty) save(deps, data);
    return prev === "go-accepted" || prev === "stopping" ? "stopping-signaled" : "refused-at-next-fence";
  });
};
export const readAgyGrantJournalSync = (deps: AgyGrantJournalDeps): AgyGrantJournalData => withJournal(deps, false, (data) => data);
