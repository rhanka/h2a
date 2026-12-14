/** Conductor-role trust grant ledger (#912, design r2 §3): one private `h2a.trust-grants.v1` document,
 * 0600 in 0700 behind symlink-free ancestors, atomic temp+rename then directory `fsync`, every mutation
 * under `<ledger>.lock`; 64-bit identities as bigint decimals; lock order: policy, ledger, config, AGY. */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants as fsConst, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isPathUnderPrefix, OnboardingLaunchError, readTrustMachineId, resolveFlockTool, resolveLocalRepoBinding, resolveXdgStateHome, safeRealpath, writeFileAtomicPrivate, type OnboardingFailureCode } from "./onboarding-core.js";
import { TRUST_POLICY_PROFILES, type TrustPolicyProfile } from "./trust-policy.js";

export const TRUST_LEDGER_SCHEMA = "h2a.trust-grants.v1" as const;
export const TRUST_LAST_USED_THROTTLE_MS = 60_000;
export type TrustGrantState = "active" | "expired" | "stale" | "revoked";
export type Env = Readonly<Record<string, string | undefined>>;
export interface TrustDirIdentity { readonly dev: string; readonly ino: string; readonly dotGitIno: string; readonly birthtimeNs?: string | undefined; readonly gitCommonDir: string; readonly worktreeName: string }
export interface TrustGrantor { readonly kind: "conductor" | "owner-tty"; readonly actor: string; readonly conductorName?: string | undefined; readonly incarnation?: string | undefined }
export interface TrustGrantRecord { readonly grantId: string; readonly profile: TrustPolicyProfile; readonly path: string; readonly scope: "exact"; readonly workspaceId: string; readonly localCloneKey: string; readonly dirIdentity: TrustDirIdentity; readonly grantor: TrustGrantor; readonly reason: string; readonly createdAtMs: number; readonly expiresAtMs: number | null; readonly lastUsedAtMs: number; readonly state: "active" | "revoked"; readonly revokedAtMs?: number | undefined; readonly revokedBy?: string | undefined }
export interface TrustGrantTarget { readonly path: string; readonly identity: TrustDirIdentity; readonly workspaceId: string; readonly localCloneKey: string; readonly repoMainRoot: string }
export interface TrustLedgerData { readonly schema: typeof TRUST_LEDGER_SCHEMA; readonly grants: readonly TrustGrantRecord[] }
export interface TrustLedgerDeps { readonly ledgerPath?: string | undefined; readonly env?: Env | undefined; readonly now?: (() => number) | undefined; readonly uid?: number | undefined; readonly flockCandidates?: readonly string[] | undefined; readonly lockTimeoutMs?: number | undefined }
export type TrustGrantInput = { readonly profile: TrustPolicyProfile; readonly path: string; readonly grantor: TrustGrantor; readonly reason: string; readonly expiresAtMs: number | null; readonly machineId?: string | undefined };
export type TrustGrantSelector = { readonly grantId?: string | undefined; readonly profile?: TrustPolicyProfile | undefined; readonly path?: string | undefined; readonly localCloneKey?: string | undefined };

const fail: (code: OnboardingFailureCode, message: string) => never = (code, message) => { throw new OnboardingLaunchError({ code, phase: "onboarding", message, retrySafe: true }); };
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isMs = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isDigits = (v: unknown): v is string => typeof v === "string" && /^\d+$/.test(v);
const ownerUid = (deps: TrustLedgerDeps): number => deps.uid ?? process.getuid?.() ?? 0;
export const defaultTrustLedgerPath = (env: Env = process.env): string => join(resolveXdgStateHome(env), "h2a", "trust-grants.json");
export const trustLedgerLockPath = (ledgerPath: string): string => `${ledgerPath}.lock`;
export const sameTrustDirIdentity = (a: TrustDirIdentity, b: TrustDirIdentity): boolean => a.dev === b.dev && a.ino === b.ino && a.dotGitIno === b.dotGitIno && (a.birthtimeNs ?? "") === (b.birthtimeNs ?? "") && a.gitCommonDir === b.gitCommonDir && a.worktreeName === b.worktreeName;

export function captureTrustGrantTarget(targetPath: string, opts: { readonly machineId?: string | undefined; readonly env?: Env | undefined } = {}): TrustGrantTarget | undefined {
  const real = safeRealpath(targetPath), machineId = opts.machineId ?? readTrustMachineId(), binding = real && machineId ? resolveLocalRepoBinding(real, machineId, opts.env ?? process.env) : undefined;
  if (!real || !binding) return undefined;
  try { const dir = lstatSync(real, { bigint: true }), dot = lstatSync(join(real, ".git"), { bigint: true }); return { path: binding.targetReal, workspaceId: binding.workspaceId, localCloneKey: binding.localCloneKey, repoMainRoot: binding.repoMainRoot, identity: { dev: dir.dev.toString(), ino: dir.ino.toString(), dotGitIno: dot.ino.toString(), ...(dir.birthtimeNs > 0n ? { birthtimeNs: dir.birthtimeNs.toString() } : {}), gitCommonDir: binding.gitCommonDir, worktreeName: binding.worktreeName } }; } catch { return undefined; }
}

/** revoked wins over everything; then expiry; then the directory identity must still match. */
export const trustGrantState = (record: TrustGrantRecord, identity: TrustDirIdentity | undefined, now: number): TrustGrantState => record.state === "revoked" ? "revoked" : record.expiresAtMs !== null && now >= record.expiresAtMs ? "expired" : identity !== undefined && sameTrustDirIdentity(record.dirIdentity, identity) ? "active" : "stale";

function validRecord(v: unknown): v is TrustGrantRecord {
  const id = isRec(v) ? v["dirIdentity"] : undefined, grantor = isRec(v) ? v["grantor"] : undefined, exp = isRec(v) ? v["expiresAtMs"] : undefined;
  const identityOk = isRec(id) && isDigits(id["dev"]) && isDigits(id["ino"]) && isDigits(id["dotGitIno"]) && isStr(id["gitCommonDir"]) && typeof id["worktreeName"] === "string" && (id["birthtimeNs"] === undefined || isDigits(id["birthtimeNs"])), grantorOk = isRec(grantor) && (grantor["kind"] === "conductor" || grantor["kind"] === "owner-tty") && isStr(grantor["actor"]);
  if (!isRec(v) || !identityOk || !grantorOk || !(exp === null ? grantor!["kind"] === "owner-tty" : isMs(exp)) || !isStr(v["grantId"]) || typeof v["profile"] !== "string" || !(TRUST_POLICY_PROFILES as readonly string[]).includes(v["profile"]) || !isStr(v["path"]) || v["scope"] !== "exact" || !isStr(v["workspaceId"]) || !isStr(v["localCloneKey"]) || !isStr(v["reason"]) || !isMs(v["createdAtMs"]) || !isMs(v["lastUsedAtMs"])) return false;
  return v["state"] === "revoked" ? isMs(v["revokedAtMs"]) && isStr(v["revokedBy"]) : v["state"] === "active";
}

function ledgerAncestorDir(path: string, expectedUid: number, privateDir: boolean): string {
  try {
    const dir = dirname(path), real = safeRealpath(dir);
    if (!isAbsolute(path) || resolve(path) !== path || /[\u0000-\u001f\u007f]/.test(path)) fail("cli-trust-config-unreadable", `invalid trust ledger path ${path}`);
    if ((real !== undefined && real !== dir) || lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) fail("cli-trust-config-unreadable", `symlinked trust ledger path ${path}`);
    const info = real === undefined ? undefined : lstatSync(dir, { throwIfNoEntry: false });
    if (privateDir && info !== undefined && (!info.isDirectory() || info.uid !== expectedUid || (info.mode & 0o077) !== 0)) fail("cli-trust-config-unreadable", `unsafe trust ledger directory ${dir}`);
    return dir;
  } catch (error) { if (error instanceof OnboardingLaunchError) throw error; return fail("cli-trust-config-unreadable", `cannot inspect trust ledger path ${path}`); }
}

const ledgerInsideMounts = (path: string, roots: readonly string[]): boolean => roots.some((root) => isAbsolute(root) && isPathUnderPrefix(dirname(path), root));

function loadLedger(path: string, expectedUid: number): TrustGrantRecord[] {
  ledgerAncestorDir(path, expectedUid, true);
  let raw = "", parsed: unknown;
  try { const fd = openSync(path, fsConst.O_RDONLY | fsConst.O_NOFOLLOW); try { const info = fstatSync(fd); if (!info.isFile() || info.uid !== expectedUid || (info.mode & 0o077) !== 0) fail("cli-trust-config-unreadable", `unsafe trust ledger ${path}`); raw = readFileSync(fd, "utf8"); } finally { closeSync(fd); } } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; if (!(error instanceof OnboardingLaunchError)) return fail("cli-trust-config-unreadable", `cannot read trust ledger ${path}`); throw error; }
  try { parsed = JSON.parse(raw); } catch { return fail("cli-trust-config-unreadable", `corrupt trust ledger ${path}`); }
  if (!isRec(parsed) || parsed["schema"] !== TRUST_LEDGER_SCHEMA || !Array.isArray(parsed["grants"]) || !parsed["grants"].every(validRecord)) return fail("cli-trust-config-unreadable", `invalid trust ledger ${path}`);
  const grants = parsed["grants"] as TrustGrantRecord[];
  if (new Set(grants.map((grant) => grant.grantId)).size !== grants.length) return fail("cli-trust-config-unreadable", `duplicate grant id in trust ledger ${path}`);
  return grants;
}

function ensureLedgerDirectory(dir: string, expectedUid: number): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 }); const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info || !info.isDirectory() || info.uid !== expectedUid || safeRealpath(dir) !== dir) fail("cli-trust-config-unreadable", `unsafe trust ledger directory ${dir}`);
    if ((info.mode & 0o077) !== 0) chmodSync(dir, 0o700);
  } catch (error) { if (error instanceof OnboardingLaunchError) throw error; return fail("cli-trust-config-unreadable", `cannot secure trust ledger directory ${dir}`); }
}

function acquireLedgerLock(path: string, deps: TrustLedgerDeps): { readonly fd: number; readonly tool: string } {
  const uid = ownerUid(deps), lockPath = trustLedgerLockPath(path), tool = resolveFlockTool(deps.flockCandidates, uid);
  let fd: number; try { fd = openSync(lockPath, fsConst.O_CREAT | fsConst.O_RDWR | fsConst.O_NOFOLLOW, 0o600); } catch { return fail("cli-trust-config-unreadable", `cannot open trust ledger lock ${lockPath}`); }
  const info = fstatSync(fd);
  if (info.isFile() && info.uid === uid && (info.mode & 0o077) === 0) return { fd, tool };
  closeSync(fd); return fail("cli-trust-config-unreadable", `unsafe trust ledger lock ${lockPath}`);
}

class LedgerLockTimeoutError extends OnboardingLaunchError {}

function withLedgerLock<T>(deps: TrustLedgerDeps, shouldWrite: (out: T) => boolean, fn: (grants: TrustGrantRecord[], now: number) => T): T {
  const path = deps.ledgerPath ?? defaultTrustLedgerPath(deps.env ?? process.env), uid = ownerUid(deps), dir = ledgerAncestorDir(path, uid, false);
  ensureLedgerDirectory(dir, uid); const lock = acquireLedgerLock(path, deps);
  try {
    const timeout = Math.max(0.05, (deps.lockTimeoutMs ?? 10_000) / 1000).toFixed(3), flock = spawnSync(lock.tool, ["--exclusive", "--timeout", timeout, "3"], { stdio: ["ignore", "ignore", "ignore", lock.fd], env: {} });
    if (flock.status !== 0) throw new LedgerLockTimeoutError({ code: "cli-trust-config-unreadable", phase: "onboarding", message: `trust ledger lock timeout ${trustLedgerLockPath(path)}`, retrySafe: true });
    const now = (deps.now ?? Date.now)(); if (!isMs(now)) fail("cli-trust-config-unreadable", "invalid trust ledger clock");
    const grants = loadLedger(path, uid), out = fn(grants, now);
    if (shouldWrite(out)) {
      if (ledgerInsideMounts(path, grants.flatMap((grant) => [grant.path, grant.dirIdentity.gitCommonDir]))) fail("cli-trust-config-unreadable", `trust ledger must reside outside lane mounts: ${dirname(path)}`);
      writeFileAtomicPrivate(path, `${JSON.stringify({ schema: TRUST_LEDGER_SCHEMA, grants }, null, 2)}\n`);
      const dirFd = openSync(dir, fsConst.O_RDONLY | fsConst.O_DIRECTORY | fsConst.O_NOFOLLOW); try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    }
    return out;
  } finally { try { closeSync(lock.fd); } catch { /* lock fd already closed */ } }
}

export const readTrustLedgerSync = (deps: TrustLedgerDeps = {}): TrustLedgerData => ({ schema: TRUST_LEDGER_SCHEMA, grants: loadLedger(deps.ledgerPath ?? defaultTrustLedgerPath(deps.env ?? process.env), ownerUid(deps)) });

/** `commit` runs under the ledger lock and before the ledger write, so a throw leaves no record. */
export function recordTrustGrantSync(input: TrustGrantInput, deps: TrustLedgerDeps = {}, commit?: (record: TrustGrantRecord) => void): TrustGrantRecord {
  const target = captureTrustGrantTarget(input.path, { machineId: input.machineId, env: deps.env });
  if (!target) return fail("trust-scope-foreign-repo", `cannot bind trust target to a git worktree: ${input.path}`);
  if (ledgerInsideMounts(deps.ledgerPath ?? defaultTrustLedgerPath(deps.env ?? process.env), [target.path, target.identity.gitCommonDir, target.repoMainRoot])) fail("cli-trust-config-unreadable", "trust ledger must reside outside lane mounts");
  return withLedgerLock(deps, () => true, (grants, now) => {
    if (input.expiresAtMs === null && input.grantor.kind !== "owner-tty") fail("cli-trust-refused", "conductor trust grants require a finite expiry");
    if (input.expiresAtMs !== null && (!isMs(input.expiresAtMs) || input.expiresAtMs <= now)) fail("cli-trust-refused", "trust grant expiry must be a future timestamp");
    const record: TrustGrantRecord = { grantId: `tg:${randomUUID()}`, profile: input.profile, path: target.path, scope: "exact", workspaceId: target.workspaceId, localCloneKey: target.localCloneKey, dirIdentity: target.identity, grantor: input.grantor, reason: input.reason, createdAtMs: now, expiresAtMs: input.expiresAtMs, lastUsedAtMs: now, state: "active" };
    if (!validRecord(record)) fail("cli-trust-refused", "invalid trust grant record");
    commit?.(record); grants.push(record); return record;
  });
}

/** Persist `revoked` FIRST, under the lock; idempotent, so a replayed revoke is a no-op. */
export function revokeTrustGrantsSync(selector: TrustGrantSelector, revokedBy: string, deps: TrustLedgerDeps = {}): { readonly grantIds: readonly string[]; readonly alreadyInactive: boolean } {
  const target = selector.path === undefined ? undefined : safeRealpath(selector.path) ?? resolve(selector.path);
  return withLedgerLock(deps, (result) => !result.alreadyInactive, (grants, now) => {
    if (!revokedBy) fail("cli-trust-refused", "revoking a trust grant needs an actor");
    if (selector.grantId === undefined && (selector.profile === undefined || target === undefined)) fail("cli-trust-refused", "revoke needs a grant id or a profile and a path");
    const grantIds: string[] = [];
    for (let index = 0; index < grants.length; index += 1) { const grant = grants[index]!; if (grant.state !== "active") continue; if (selector.localCloneKey !== undefined && grant.localCloneKey !== selector.localCloneKey) continue; if (selector.grantId !== undefined ? grant.grantId !== selector.grantId : (grant.profile !== selector.profile || grant.path !== target)) continue; grants[index] = { ...grant, state: "revoked", revokedAtMs: now, revokedBy }; grantIds.push(grant.grantId); }
    return { grantIds, alreadyInactive: grantIds.length === 0 };
  });
}

export function markTrustGrantUsedSync(grantId: string, deps: TrustLedgerDeps = {}): boolean {
  try {
    return withLedgerLock(deps, (updated) => updated, (grants, now) => {
      const index = grants.findIndex((grant) => grant.grantId === grantId), record = index < 0 ? undefined : grants[index]!;
      if (!record || record.state !== "active" || (record.expiresAtMs !== null && now >= record.expiresAtMs) || now - record.lastUsedAtMs < TRUST_LAST_USED_THROTTLE_MS) return false;
      grants[index] = { ...record, lastUsedAtMs: now }; return true;
    });
  } catch (error) { if (!(error instanceof LedgerLockTimeoutError)) throw error; return false; }
}
