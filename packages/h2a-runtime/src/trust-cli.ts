/**
 * Owner-only trust baseline, approval, refusal, and audit CLI (`h2a trust`).
 *
 * Security invariants (Q1-A, Q2-C):
 * - Refuses in non-TTY terminals or inside ANY h2a session (`H2A_SESSION_CLASS`
 *   set, `H2A_NATIVE_TERMINAL=1`, etc.) for all state-mutating operations.
 * - Requires owner to retype the folder basename before approving/refusing.
 * - Acquires double flock (`~/.local/state/h2a/trust-write.lock` -> `/run/user/<uid>/agy-start.lock`)
 *   and creates `settings.json.bak-<ts>` (`0600`) + atomic write before mutation.
 * - Never trusts `$HOME` or `/`; `init-baseline` never deletes absent entries without
 *   explicit agreement.
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { createInterface } from "node:readline/promises";
import { basename, dirname, join, resolve } from "node:path";
import { computeDurableWorkspaceId } from "@sentropic/track";
import { Command } from "commander";

import {
  agySettingsPath,
  appendJsonlPrivate,
  canonicalizeWorkspacePath,
  codexConfigLockPath,
  codexConfigPath,
  collectTrustAlertsReadOnly,
  conductorDelegationNoticeId,
  conductorGrantNoticeId,
  deriveTrustWorkspaceId,
  findEnclosingGitRoot,
  gitFailureDetail,
  h2aOwnerAlertsPath,
  h2aTrustApprovalsPath,
  h2aTrustAuditPath,
  h2aTrustWriteLockPath,
  hasBaselineImportInAuditSync,
  isPathUnderPrefix,
  isUnsupportedTrustRoot,
  museTrustConfigPath,
  museTrustLockPath,
  OnboardingLaunchError,
  readTrustAuditEventsStrict,
  readTrustMachineId,
  resolveAgyStartLockPath,
  resolveFlockTool,
  resolveHomeDir,
  resolveLocalRepoBinding,
  runScrubbedGitSync,
  safeRealpath,
  trustConductorsPath,
  trustDeniedNoticeId,
  TRUST_CONDUCTOR_PRESENCE_FRESHNESS_MS,
  writeFileAtomicPrivate,
  type OnboardingFailureCode,
  type TrustAuditEvent,
  type TrustOwnerAlert,
} from "./onboarding-core.js";
import { SESSION_CLASS_ENV } from "./session-class.js";
import { formatTrustOwnerAlertLine } from "./trust-alerts.js";
import { evaluateTrustPolicy, loadTrustPolicy, mutateTrustPolicy, type TrustPolicyDocument, type TrustPolicyProfile, type TrustPolicySetOptions } from "./trust-policy.js";
import { hasActiveProfileGrantSync } from "./trust-preflight.js";
import { captureTrustGrantTarget, readTrustLedgerSync, recordTrustGrantSync, revokeTrustGrantsSync, trustGrantState, type TrustGrantSelector } from "./trust-ledger.js";
export { captureTrustGrantTarget, readTrustLedgerSync, revokeTrustGrantsSync, trustGrantState } from "./trust-ledger.js";
import { readAgyGrantJournalSync, revokeAgyGrantSync, type AgyGrantJournalDeps, type AgyInFlightEffect } from "./agy-grant-journal.js";

export interface TrustCliDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdinIsTTY?: boolean;
  readonly stdoutIsTTY?: boolean;
  readonly promptLine?: (prompt: string) => Promise<string>;
  readonly startLockPath?: string;
  readonly flockCandidates?: readonly string[];
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly now?: () => number;
  /** Override for the `git worktree list` scope source (tests inject fakes; default shells out to git). */
  readonly worktreeLister?: (workspaceRootReal: string) => readonly string[];
  /** Override for the audit trail sink (default: append to the audit jsonl). */
  readonly auditSink?: (auditPath: string, event: TrustAuditEvent) => void;
  /** Override for the owner-alerts sink (default: append to owner-alerts jsonl). */
  readonly alertSink?: (alertsPath: string, alert: TrustOwnerAlert) => void;
  /**
   * Machine identity override (tests only): `undefined` reads machine-id(5);
   * `null` simulates an unreadable machine identity (fail closed).
   */
  readonly machineId?: string | null;
  /**
   * Already-loaded owner policy (tests only): production always reads the
   * protected `trust-policy.json`, and a denied policy still fails closed here.
   */
  readonly trustPolicy?: TrustPolicyDocument;
  /** #893 journal (inc 8b bridge): ledger revokes revoke bound journal runs best-effort. */
  readonly agyJournal?: AgyGrantJournalDeps;
}

export function isInsideH2aSessionEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (env[SESSION_CLASS_ENV]?.trim()) return true;
  if (env["H2A_NATIVE_TERMINAL"] === "1") return true;
  if (env["H2A_NATIVE_PTY_SESSION"]?.trim()) return true;
  if (env["H2A_SESSION_TOKEN"]?.trim()) return true;
  if (env["H2A_JOB_ID"]?.trim()) return true;
  return false;
}

function defaultPromptLine(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return rl.question(prompt).finally(() => rl.close());
}

function openPrivateWriteLock(lockPath: string, expectedUid: number): number {
  const dir = resolve(lockPath, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirInfo = lstatSync(dir);
  if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink() || dirInfo.uid !== expectedUid) {
    throw new OnboardingLaunchError({
      code: "cli-trust-config-unreadable",
      phase: "onboarding",
      message: `unsafe trust lock parent directory: ${dir}`,
      retrySafe: true,
    });
  }
  const fd = openSync(
    lockPath,
    fsConstants.O_CREAT | fsConstants.O_RDWR | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== expectedUid) {
      throw new OnboardingLaunchError({
        code: "cli-trust-config-unreadable",
        phase: "onboarding",
        message: `trust lock ${lockPath} is not a regular file owned by uid ${expectedUid}`,
        retrySafe: true,
      });
    }
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

function acquireFlockExclusiveSync(fd: number, lockPath: string, flockTool: string): void {
  const r = spawnSync(flockTool, ["--exclusive", "--timeout", "10.000", "3"], {
    stdio: ["ignore", "ignore", "ignore", fd],
    env: {},
  });
  if (r.status !== 0) {
    throw new OnboardingLaunchError({
      code: "cli-start-lock-timeout",
      phase: "start-queue",
      message: `failed to acquire lock ${lockPath} before timeout`,
      retrySafe: true,
    });
  }
}

export function withTrustMutationLocksSync<T>(
  deps: TrustCliDeps,
  fn: () => T,
): T {
  const env = deps.env ?? process.env;
  const uid = process.getuid?.() ?? 0;
  const flockTool = resolveFlockTool(deps.flockCandidates, uid);
  const writeLockPath = h2aTrustWriteLockPath(env);
  const startLockPath = deps.startLockPath ?? resolveAgyStartLockPath(uid);

  const writeFd = openPrivateWriteLock(writeLockPath, uid);
  let startFd: number | undefined;
  try {
    acquireFlockExclusiveSync(writeFd, writeLockPath, flockTool);
    // Validate and hold agy-start.lock without sleeping or modifying start spacing timestamp.
    const startParent = resolve(startLockPath, "..");
    let parentInfo: ReturnType<typeof lstatSync>;
    try {
      parentInfo = lstatSync(startParent);
    } catch (error) {
      throw new OnboardingLaunchError({
        code: "cli-start-lock-unavailable",
        phase: "start-queue",
        message: `start lock directory unavailable (${startParent}): ${error instanceof Error ? error.message : String(error)}`,
        retrySafe: true,
      });
    }
    if (
      !parentInfo.isDirectory() ||
      parentInfo.isSymbolicLink() ||
      parentInfo.uid !== uid ||
      (parentInfo.mode & 0o777) !== 0o700
    ) {
      throw new OnboardingLaunchError({
        code: "cli-start-lock-unavailable",
        phase: "start-queue",
        message: `start lock parent ${startParent} has unsafe ownership or mode`,
        retrySafe: true,
      });
    }
    startFd = openSync(
      startLockPath,
      fsConstants.O_CREAT | fsConstants.O_RDWR | fsConstants.O_NOFOLLOW,
      0o600,
    );
    const startInfo = fstatSync(startFd);
    if (!startInfo.isFile() || startInfo.uid !== uid) {
      throw new OnboardingLaunchError({
        code: "cli-start-lock-unavailable",
        phase: "start-queue",
        message: `start lock ${startLockPath} has unsafe type or ownership`,
        retrySafe: true,
      });
    }
    acquireFlockExclusiveSync(startFd, startLockPath, flockTool);
    return fn();
  } finally {
    if (startFd !== undefined) {
      try {
        closeSync(startFd);
      } catch {
        /* ignore */
      }
    }
    try {
      closeSync(writeFd);
    } catch {
      /* ignore */
    }
  }
}

export function assertOwnerTerminalAccess(deps: TrustCliDeps = {}): void {
  const env = deps.env ?? process.env;
  const stdinIsTTY = deps.stdinIsTTY ?? (process.stdin.isTTY === true);
  const stdoutIsTTY = deps.stdoutIsTTY ?? (process.stdout.isTTY === true);
  if (isInsideH2aSessionEnv(env)) {
    throw new OnboardingLaunchError({
      code: "cli-workspace-not-trusted",
      phase: "onboarding",
      message: "refusing `h2a trust`: command is restricted to the owner's terminal and forbidden inside any h2a session",
      hint: "run `h2a trust` directly from your standalone host terminal",
      retrySafe: false,
    });
  }
  if (!stdinIsTTY || !stdoutIsTTY) {
    throw new OnboardingLaunchError({
      code: "cli-workspace-not-trusted",
      phase: "onboarding",
      message: "refusing `h2a trust`: interactive owner TTY required (stdin and stdout must be terminals)",
      hint: "run `h2a trust` directly from your interactive terminal",
      retrySafe: false,
    });
  }
}

function readSettingsRawStrict(settingsFile: string): Record<string, unknown> {
  if (!existsSync(settingsFile)) return {};
  const raw = readFileSync(settingsFile, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new OnboardingLaunchError({
      code: "cli-trust-config-unreadable",
      phase: "onboarding",
      message: `${settingsFile} must be a JSON object`,
      retrySafe: true,
    });
  }
  const obj = parsed as Record<string, unknown>;
  if (
    "trustedWorkspaces" in obj &&
    obj["trustedWorkspaces"] !== undefined &&
    (!Array.isArray(obj["trustedWorkspaces"]) || !obj["trustedWorkspaces"].every((x) => typeof x === "string"))
  ) {
    throw new OnboardingLaunchError({
      code: "cli-trust-config-unreadable",
      phase: "onboarding",
      message: `${settingsFile} trustedWorkspaces must be string[]`,
      retrySafe: true,
    });
  }
  return obj;
}

function readApprovalsMutable(approvalsFile: string): {
  version: 1;
  agy: { subtrees: string[]; exact: string[]; refused: string[] };
} {
  if (!existsSync(approvalsFile)) {
    return { version: 1, agy: { subtrees: [], exact: [], refused: [] } };
  }
  const raw = readFileSync(approvalsFile, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new OnboardingLaunchError({
      code: "cli-trust-config-unreadable",
      phase: "onboarding",
      message: `${approvalsFile} must be a JSON object`,
      retrySafe: true,
    });
  }
  const agy = (parsed as Record<string, unknown>)["agy"] as Record<string, unknown> | undefined;
  const arr = (k: string): string[] => {
    const v = agy?.[k];
    if (v === undefined) return [];
    if (!Array.isArray(v) || !v.every((x): x is string => typeof x === "string")) {
      throw new OnboardingLaunchError({
        code: "cli-trust-config-unreadable",
        phase: "onboarding",
        message: `${approvalsFile} agy.${k} must be string[]`,
        retrySafe: true,
      });
    }
    return [...v];
  };
  return {
    version: 1,
    agy: { subtrees: arr("subtrees"), exact: arr("exact"), refused: arr("refused") },
  };
}

function backupSettingsIfPresent(settingsFile: string, nowMs: number): string | undefined {
  if (!existsSync(settingsFile)) return undefined;
  const content = readFileSync(settingsFile, "utf8");
  const backupPath = `${settingsFile}.bak-${nowMs}`;
  writeFileAtomicPrivate(backupPath, content);
  return backupPath;
}

function emitAlertsHeader(deps: TrustCliDeps): readonly TrustOwnerAlert[] {
  const env = deps.env ?? process.env;
  const stderr = deps.stderr ?? ((s: string) => { process.stderr.write(s); });
  const { alerts } = collectTrustAlertsReadOnly(env);
  for (const alert of alerts) {
    stderr(`[h2a trust] ${formatTrustOwnerAlertLine(alert)}\n`);
  }
  return alerts;
}

// ============================================================================
// Lot T0 — Muse/Codex writers + conductor delegation by declared roles.
// Owner approves (TTY + basename retype, exact scope only); a verified
// workspace conductor approves its own W_real and its REGISTERED worktrees
// only (`--as <instance> --reason <text>` from inside its h2a session).
// MCP h2a_trust, import-prior, status/ls banners, agy/claude and global
// register/claim hardening are explicitly out of T0.
// ============================================================================

export type TrustConductorCli = "muse" | "codex";

export interface TrustConductorGrantRecord {
  readonly instance?: string;
  readonly conductorName?: string;
  readonly role: string;
  readonly scope: string;
  readonly by?: string;
  readonly at: string;
  readonly workspaceReal: string;
  readonly revoked?: boolean;
}

export interface TrustCliTargetOptions {
  readonly refuse?: boolean | undefined;
  readonly exact?: boolean | undefined;
  readonly asInstance?: string | undefined;
  readonly reason?: string | undefined;
  readonly rootFlag?: string | undefined;
}

function failTrust(code: OnboardingFailureCode, message: string, hint?: string): never {
  throw new OnboardingLaunchError({
    code,
    phase: "onboarding",
    message,
    ...(hint ? { hint } : {}),
    retrySafe: code !== "owner-only-command",
  });
}

function trustUid(): number {
  return process.getuid?.() ?? 0;
}

function assertPrivateRegularFile(targetPath: string, expectedUid: number, label: string): void {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(targetPath);
  } catch (error) {
    failTrust(
      "cli-trust-config-unreadable",
      `cannot stat ${label} (${targetPath}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (info.isSymbolicLink()) {
    failTrust("cli-trust-config-unreadable", `refusing ${label} (${targetPath}): symlinks are never trusted`);
  }
  if (!info.isFile() || info.uid !== expectedUid) {
    failTrust(
      "cli-trust-config-unreadable",
      `refusing ${label} (${targetPath}): not a regular file owned by uid ${expectedUid}`,
    );
  }
  if (lstatSync(dirname(targetPath)).isSymbolicLink()) {
    failTrust("cli-trust-config-unreadable", `refusing ${label} (${targetPath}): parent directory is a symlink`);
  }
}

function openTrustCliLockFd(lockPath: string, expectedUid: number): number {
  const dir = dirname(lockPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirInfo = lstatSync(dir);
  if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink() || dirInfo.uid !== expectedUid) {
    failTrust("cli-trust-config-unreadable", `unsafe trust lock parent directory: ${dir}`);
  }
  const fd = openSync(
    lockPath,
    fsConstants.O_CREAT | fsConstants.O_RDWR | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== expectedUid) {
      failTrust(
        "cli-trust-config-unreadable",
        `trust lock ${lockPath} is not a regular file owned by uid ${expectedUid}`,
      );
    }
    const mode = info.mode & 0o777;
    if (mode === 0o664 || mode === 0o640 || mode === 0o644) {
      fchmodSync(fd, 0o600);
    } else if (mode !== 0o600) {
      failTrust("cli-trust-config-unreadable", `trust lock ${lockPath} has unsafe mode ${mode.toString(8)}`);
    }
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

export function withTrustFileMutationLocksSync<T>(
  deps: TrustCliDeps,
  cliLockPath: string,
  fn: () => T,
): T {
  const env = deps.env ?? process.env;
  const uid = trustUid();
  const flockTool = resolveFlockTool(deps.flockCandidates, uid);
  const writeLockPath = h2aTrustWriteLockPath(env);
  const writeFd = openPrivateWriteLock(writeLockPath, uid);
  let cliFd: number | undefined;
  try {
    acquireFlockExclusiveSync(writeFd, writeLockPath, flockTool);
    cliFd = openTrustCliLockFd(cliLockPath, uid);
    acquireFlockExclusiveSync(cliFd, cliLockPath, flockTool);
    return fn();
  } finally {
    if (cliFd !== undefined) {
      try {
        closeSync(cliFd);
      } catch {
        /* ignore */
      }
    }
    try {
      closeSync(writeFd);
    } catch {
      /* ignore */
    }
  }
}

/**
 * R3 write probe: the audit trail and owner alerts must be provably writable
 * BEFORE any config mutation, so a later append failure can never leave an
 * active trust without a trace. Throws `trust-audit-unwritable` fail-closed.
 */
function probeTrustAuditSinksSync(
  env: Readonly<Record<string, string | undefined>>,
  uid: number,
): void {
  for (const trailPath of [h2aTrustAuditPath(env), h2aOwnerAlertsPath(env)]) {
    try {
      mkdirSync(dirname(trailPath), { recursive: true, mode: 0o700 });
      const fd = openSync(
        trailPath,
        fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW,
        0o600,
      );
      try {
        const info = fstatSync(fd);
        if (!info.isFile() || info.uid !== uid) {
          throw new Error(`not a regular file owned by uid ${uid}`);
        }
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      failTrust(
        "trust-audit-unwritable",
        `trust audit trail is not writable (${trailPath}): ${error instanceof Error ? error.message : String(error)}`,
        "repair the audit directory ownership and permissions, then retry (no trust config was modified)",
      );
    }
  }
}

function defaultAuditSink(auditPath: string, event: TrustAuditEvent): void {
  appendJsonlPrivate(auditPath, event);
}

function defaultAlertSink(alertsPath: string, alert: TrustOwnerAlert): void {
  appendJsonlPrivate(alertsPath, alert);
}

interface MuseTrustFile {
  readonly exists: boolean;
  readonly obj: Record<string, unknown>;
  readonly raw: string;
}

function readMuseTrustSync(configPath: string, uid: number): MuseTrustFile {
  if (!existsSync(configPath)) return { exists: false, obj: {}, raw: "" };
  assertPrivateRegularFile(configPath, uid, "muse trust config");
  const raw = readFileSync(configPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    failTrust(
      "cli-trust-config-unreadable",
      `${configPath} contains invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    failTrust("cli-trust-config-unreadable", `${configPath} must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj["schema_version"] !== 1) {
    failTrust(
      "cli-trust-config-unreadable",
      `${configPath} schema_version must be 1 (found ${JSON.stringify(obj["schema_version"]) ?? "absent"})`,
    );
  }
  const projects = obj["projects"];
  if (projects !== undefined && (!projects || typeof projects !== "object" || Array.isArray(projects))) {
    failTrust("cli-trust-config-unreadable", `${configPath} projects must be an object`);
  }
  return { exists: true, obj, raw };
}

function museDecisionFor(obj: Record<string, unknown>, realPath: string): unknown {
  const projects = obj["projects"] as Record<string, unknown> | undefined;
  const entry = projects?.[realPath];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  return (entry as Record<string, unknown>)["decision"];
}

function buildMuseTrustContent(obj: Record<string, unknown>, realPath: string, decision: string): string {
  const projects = { ...((obj["projects"] as Record<string, unknown> | undefined) ?? {}) };
  const existing = projects[realPath];
  const existingObj =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  projects[realPath] = { ...existingObj, decision };
  return `${JSON.stringify({ ...obj, schema_version: 1, projects }, null, 2)}\n`;
}

const CODEX_SECTION_HEADER_RE = /^\s*\[([^\]]*)\]\s*(?:#.*)?\r?$/;
const CODEX_PROJECT_RE = /^projects\.(?:"((?:[^"\\\r]|\\.)*)"|'([^'\r]*)')$/;
const CODEX_TRUST_LEVEL_RE = /^(\s*trust_level\s*=\s*)("[^"\r]*"|'[^'\r]*'|[^\s#\r]+)([ \t]*(?:#.*)?)\r?$/;

function unescapeCodexProjectName(raw: string): string {
  return raw.replace(/\\(.)/g, "$1");
}

function unquoteCodexValue(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1);
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  return raw;
}

interface CodexTrustSection {
  /** Number of `[projects."<P>"]` headers found. */
  readonly headerCount: number;
  /** Line indices of `trust_level` assignments inside the (single) target section. */
  readonly trustLevelLines: readonly number[];
  readonly value: string | undefined;
}

/**
 * Bounded surgical analysis of a Codex `config.toml` for one project path.
 * Ambiguity (duplicate sections, zero/multiple `trust_level` lines) is a
 * fail-closed refusal: zero bytes written.
 */
function parseCodexTrustSync(raw: string, targetPath: string): CodexTrustSection {
  if (/["\r\n]/.test(targetPath)) {
    failTrust("cli-trust-config-unreadable", `refusing codex trust for unrepresentable path ${targetPath}`);
  }
  const lines = raw.split("\n");
  let headerCount = 0;
  let inTarget = false;
  const trustLevelLines: number[] = [];
  let value: string | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const header = CODEX_SECTION_HEADER_RE.exec(line);
    if (header) {
      inTarget = false;
      const project = CODEX_PROJECT_RE.exec(header[1]!.trim());
      if (project) {
        const name = project[1] !== undefined ? unescapeCodexProjectName(project[1]) : project[2]!;
        if (name === targetPath) {
          headerCount += 1;
          inTarget = true;
        }
      }
      continue;
    }
    if (!inTarget) continue;
    const assignment = CODEX_TRUST_LEVEL_RE.exec(line);
    if (assignment) {
      trustLevelLines.push(index);
      value = unquoteCodexValue(assignment[2]!);
    }
  }
  return { headerCount, trustLevelLines, value };
}

function buildCodexTrustContent(
  raw: string,
  exists: boolean,
  section: CodexTrustSection,
  targetPath: string,
  trustLevel: string,
): string {
  if (!exists || section.headerCount === 0) {
    const base =
      raw.length === 0 ? "" : raw.endsWith("\n") ? `${raw}\n` : `${raw}\n\n`;
    return `${base}[projects."${targetPath}"]\ntrust_level = "${trustLevel}"\n`;
  }
  if (section.headerCount !== 1 || section.trustLevelLines.length !== 1) {
    failTrust(
      "cli-trust-config-unreadable",
      `refusing codex trust for ${targetPath}: ambiguous config (duplicate section or ambiguous trust_level); zero bytes written`,
    );
  }
  const lines = raw.split("\n");
  const at = section.trustLevelLines[0]!;
  const match = CODEX_TRUST_LEVEL_RE.exec(lines[at]!)!;
  lines[at] = `${match[1]}"${trustLevel}"${match[3] ?? ""}`;
  return lines.join("\n");
}

/**
 * Atomic verified config write (R3): backup `0600`, atomic replace,
 * re-read verification. Returns the backup path (if any) for audit-failure
 * restoration.
 */
function writeTrustConfigVerifiedSync(
  configPath: string,
  previousRaw: string | undefined,
  nextContent: string,
  nowMs: number,
): string | undefined {
  let backupPath: string | undefined;
  if (previousRaw !== undefined) {
    backupPath = `${configPath}.bak-${nowMs}`;
    writeFileAtomicPrivate(backupPath, previousRaw);
  }
  writeFileAtomicPrivate(configPath, nextContent);
  const reread = readFileSync(configPath, "utf8");
  if (reread !== nextContent) {
    try {
      if (previousRaw !== undefined) writeFileAtomicPrivate(configPath, previousRaw);
      else unlinkSync(configPath);
    } catch {
      /* best effort: the mismatch error below already fails closed */
    }
    failTrust(
      "cli-trust-config-unreadable",
      `trust config re-read mismatch after write (${configPath}); restored previous content`,
    );
  }
  return backupPath;
}

function restoreTrustConfigSync(configPath: string, previousRaw: string | undefined): void {
  try {
    if (previousRaw !== undefined) writeFileAtomicPrivate(configPath, previousRaw);
    else unlinkSync(configPath);
  } catch {
    /* best effort: the audit failure that triggered the restore already fails closed */
  }
}

function defaultWorktreeLister(
  workspaceRootReal: string,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const result = runScrubbedGitSync(workspaceRootReal, ["worktree", "list", "--porcelain"], env);
  if (result.error || result.signal || result.status !== 0) {
    failTrust(
      "trust-scope-foreign-repo",
      `git worktree list failed under ${workspaceRootReal} (${gitFailureDetail(result)}); refusing (non-git workspaces are not supported)`,
    );
  }
  const roots: string[] = [];
  for (const line of String(result.stdout ?? "").split(/\r?\n/)) {
    const match = /^worktree (.*)$/.exec(line.trim());
    if (match) roots.push(match[1]!);
  }
  return roots;
}

/**
 * Derive the presence-form workspace id (`ws:<64-hex>` for git repos with commits)
 * using the caller-provided `env` with every `GIT_*` variable scrubbed.
 * Fails closed on any git invocation failure (missing/unexecutable/timed-out git,
 * damaged `.git`, corrupt refs/objects); only a genuinely non-git directory (or an
 * unborn `git init` repo with 0 commits, where `resolveLocalWorkspace` also emits
 * the legacy path id) falls back to `fallbackWorkspaceId`.
 */
function derivePresenceWorkspaceIdSync(
  workspaceReal: string,
  env: Readonly<Record<string, string | undefined>>,
  fallbackWorkspaceId: string,
  instance: string,
): string {
  const fail = (reason: string): never =>
    failTrust("trust-caller-not-conductor", `cannot verify conductor workspace id for ${instance} (${workspaceReal}): ${reason}`);
  const enclosing = findEnclosingGitRoot(workspaceReal);
  const revParseRes = runScrubbedGitSync(workspaceReal, ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"], env);
  if (revParseRes.error || revParseRes.signal) return fail(`git unavailable (${gitFailureDetail(revParseRes)})`);
  if (revParseRes.status !== 0) {
    const stderr = String(revParseRes.stderr ?? "").trim();
    if (
      revParseRes.status === 128 &&
      /not a git repository \(or any (?:of the parent directories|parent up to mount point)/i.test(stderr) &&
      enclosing === undefined
    ) {
      return fallbackWorkspaceId;
    }
    return fail(`git failed (${gitFailureDetail(revParseRes)})`);
  }
  const [topLevel, gitDir, commonDir] = String(revParseRes.stdout ?? "").split(/\r?\n/).map((line) => line.trim());
  const canon = (dir: string) => {
    const abs = resolve(workspaceReal, dir);
    return safeRealpath(abs) ?? abs;
  };
  if (!topLevel || !gitDir || !commonDir || (enclosing !== undefined && canon(topLevel) !== enclosing)) {
    return fail(`damaged or mismatched git metadata (${topLevel || "empty toplevel"})`);
  }
  const revListRes = runScrubbedGitSync(workspaceReal, ["rev-list", "--max-parents=0", "HEAD"], env);
  if (revListRes.error || revListRes.signal) return fail(`git rev-list unavailable (${gitFailureDetail(revListRes)})`);
  if (revListRes.status !== 0) {
    const symRef = runScrubbedGitSync(workspaceReal, ["symbolic-ref", "-q", "HEAD"], env);
    const headRef = String(symRef.stdout ?? "").trim();
    if (!symRef.error && !symRef.signal && symRef.status === 0 && headRef.startsWith("refs/heads/")) {
      const showRef = runScrubbedGitSync(workspaceReal, ["show-ref", "--verify", "-q", headRef], env);
      if (!showRef.error && !showRef.signal && showRef.status === 1 && String(showRef.stderr ?? "").trim() === "") {
        return fallbackWorkspaceId;
      }
    }
    return fail(`git rev-list failed (${gitFailureDetail(revListRes)})`);
  }
  const roots = String(revListRes.stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).sort();
  if (roots.length === 0) return fail("git rev-list returned no root commits");
  const worktreeRelPath = canon(gitDir) === canon(commonDir) ? "" : basename(gitDir.replace(/[\\/]+$/, ""));
  return computeDurableWorkspaceId(roots.join(","), worktreeRelPath);
}

interface ConductorPresence {
  readonly instance: string;
  readonly name?: string;
  readonly sessionId?: string;
  readonly heartbeatMs: number;
  readonly workspaceId: string;
  readonly workspacePath: string;
}

function readFreshConductorPresencesSync(root: string, nowMs: number): ConductorPresence[] {
  let entries: string[];
  try {
    entries = readdirSync(join(root, "presence"));
  } catch {
    return [];
  }
  const presences: ConductorPresence[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(root, "presence", entry), "utf8"));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const record = parsed as Record<string, unknown>;
    const instance = record["instance"];
    if (typeof instance !== "string" || record["state"] === "closed" || record["state"] === "expired") continue;
    if (typeof record["heartbeatAt"] !== "string") continue;
    const heartbeatMs = Date.parse(record["heartbeatAt"] as string);
    if (!Number.isFinite(heartbeatMs)) continue;
    const ageMs = nowMs - heartbeatMs;
    if (!(ageMs >= 0 && ageMs <= TRUST_CONDUCTOR_PRESENCE_FRESHNESS_MS)) continue;
    const workspace = record["workspace"];
    if (!workspace || typeof workspace !== "object") continue;
    const workspaceRecord = workspace as Record<string, unknown>;
    if (typeof workspaceRecord["id"] !== "string" || typeof workspaceRecord["path"] !== "string") continue;
    if ((workspaceRecord["path"] as string).length === 0) continue;
    presences.push({
      instance,
      ...(typeof record["name"] === "string" ? { name: record["name"] } : {}),
      ...(typeof record["sessionId"] === "string" ? { sessionId: record["sessionId"] } : {}),
      heartbeatMs,
      workspaceId: workspaceRecord["id"] as string,
      workspacePath: workspaceRecord["path"] as string,
    });
  }
  return presences;
}

export function validConductorName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && !/[~:\s\p{Cc}]/u.test(name);
}

function readConductorGrantsSync(grantsPath: string, uid: number): TrustConductorGrantRecord[] {
  if (!existsSync(grantsPath)) return [];
  assertPrivateRegularFile(grantsPath, uid, "conductor grants log");
  const records: TrustConductorGrantRecord[] = [];
  const raw = readFileSync(grantsPath, "utf8");
  raw.split(/\r?\n/).forEach((line, index) => {
    if (line.trim().length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      failTrust("cli-trust-config-unreadable", `${grantsPath} line ${index + 1} is corrupt`);
    }
    if (!parsed || typeof parsed !== "object") {
      failTrust("cli-trust-config-unreadable", `${grantsPath} line ${index + 1} is not an object`);
    }
    const record = parsed as Record<string, unknown>;
    if (
      (record["instance"] === undefined && record["conductorName"] === undefined) ||
      (record["instance"] !== undefined && (typeof record["instance"] !== "string" || !record["instance"])) ||
      (record["conductorName"] !== undefined && !validConductorName(record["conductorName"])) ||
      typeof record["role"] !== "string" ||
      typeof record["scope"] !== "string" ||
      typeof record["at"] !== "string" ||
      typeof record["workspaceReal"] !== "string" ||
      (record["by"] !== undefined && typeof record["by"] !== "string") ||
      (record["revoked"] !== undefined && typeof record["revoked"] !== "boolean")
    ) {
      failTrust("cli-trust-config-unreadable", `${grantsPath} line ${index + 1} has an invalid grant shape`);
    }
    records.push(record as unknown as TrustConductorGrantRecord);
  });
  return records;
}

export interface ConductorTrustContext {
  readonly instance: string;
  readonly conductorName?: string;
  readonly sessionId?: string;
  readonly root: string;
  readonly workspaceReal: string;
  readonly workspaceId: string;
  readonly localCloneKey?: string;
  readonly legacyWorkspaceId?: string;
  readonly repoWorkspaceId?: string;
  readonly gitCommonDir?: string;
}

/**
 * T0 garde conductor (point 3): session h2a requise, instance déclarée sans
 * `~`, présence fraîche ≤ 90 s, `workspace.id` vérifié avec la dérivation de
 * présence (`derivePresenceWorkspaceIdSync`: git avec `env` purgé de `GIT_*`,
 * échec git ou `.git` endommagé = refus ; seul un dossier sans `.git` ou dépôt
 * vierge sans commit retombe sur `deriveTrustWorkspaceId`), et grant CONDUCTOR
 * déclaré sur le scope `deriveTrustWorkspaceId(machineId, workspaceReal)`.
 */
export function resolveConductorTrustContextSync(
  env: Readonly<Record<string, string | undefined>>,
  instance: string,
  nowMs: number,
  rootFlag: string | undefined,
  machineIdOverride?: string | null,
  requireTrustGrant = true,
): ConductorTrustContext {
  const rootRaw = (rootFlag ?? env["H2A_ROOT"] ?? "").trim() || join(resolveHomeDir(env), "h2a-workspace", ".h2a");
  const root = resolve(rootRaw);
  if (isPathUnderPrefix(root, "/tmp")) {
    failTrust(
      "cli-trust-unsupported-cwd",
      `refusing conductor trust with store root under /tmp (${root})`,
      "point H2A_ROOT (or --root) at the shared h2a store outside /tmp",
    );
  }
  if (!instance || instance.includes("~")) {
    failTrust("trust-caller-subagent-forbidden", "a top-level session is required");
  }
  const presences = readFreshConductorPresencesSync(root, nowMs);
  const presence = presences.filter(entry => entry.instance === instance)
    .sort((left, right) => right.heartbeatMs - left.heartbeatMs)[0];
  if (!presence) {
    failTrust(
      "trust-caller-not-conductor",
      `no fresh presence for instance ${instance} under ${root} (heartbeat ≤ 90 s required)`,
      "open the conductor session on this machine first, then retry",
    );
  }
  let workspaceReal: string;
  try {
    workspaceReal = realpathSync(resolve(presence.workspacePath));
  } catch (error) {
    failTrust(
      "trust-caller-not-conductor",
      `conductor workspace path does not resolve (${presence.workspacePath}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const machineId = machineIdOverride === undefined ? readTrustMachineId() : machineIdOverride;
  if (!machineId) {
    failTrust(
      "trust-caller-not-conductor",
      "cannot verify conductor workspace: machine identity is unavailable (machine-id(5) unreadable)",
    );
  }
  const workspaceId = deriveTrustWorkspaceId(machineId, workspaceReal);
  const presenceWorkspaceId = derivePresenceWorkspaceIdSync(workspaceReal, env, workspaceId, instance);
  if (presence.workspaceId !== presenceWorkspaceId) {
    failTrust(
      "trust-caller-not-conductor",
      `conductor workspace id mismatch for ${instance} (presence ${presence.workspaceId} !== derived ${presenceWorkspaceId})`,
    );
  }
  const grants = readConductorGrantsSync(trustConductorsPath(env), trustUid());
  const relevant = grants.filter(
    (grant) => (grant.conductorName !== undefined ? grant.conductorName === presence.name : grant.instance === instance) &&
      (safeRealpath(grant.workspaceReal) ?? resolve(grant.workspaceReal)) === workspaceReal,
  );
  const latest = relevant[relevant.length - 1];
  if ((!latest && requireTrustGrant) || (latest &&
      (latest.role !== "CONDUCTOR" || latest.scope !== workspaceId || latest.revoked === true))) {
    failTrust(
      "trust-caller-not-conductor",
      `instance ${instance} holds no active CONDUCTOR grant for ${workspaceReal}`,
      "ask the owner to run `h2a trust <profile> <workspace> --as <instance> --reason <text>` or grant via the MCP `h2a_trust` tool",
    );
  }
  if ((latest?.conductorName || !requireTrustGrant) && (!validConductorName(presence.name) || presences.some(entry =>
    entry.instance !== instance && entry.name === presence.name &&
    safeRealpath(entry.workspacePath) === workspaceReal))) {
    failTrust("trust-caller-not-conductor", "conductor name is missing or claimed by multiple fresh sessions in this workspace");
  }
  const binding = resolveLocalRepoBinding(workspaceReal, machineId, env);
  if (/^ws:[a-f0-9]{64}$/.test(presenceWorkspaceId) && !binding) failTrust("trust-caller-not-conductor", `cannot verify local repo binding for ${instance} (${workspaceReal})`);
  return { instance, root, workspaceReal, workspaceId,
    ...(binding ? { localCloneKey: binding.localCloneKey, legacyWorkspaceId: binding.legacyWorkspaceId, repoWorkspaceId: binding.repoWorkspaceId, gitCommonDir: binding.gitCommonDir } : {}),
    ...(presence.name ? { conductorName: presence.name } : {}),
    ...(presence.sessionId ? { sessionId: presence.sessionId } : {}),
  };
}

export interface ConductorTargetScope {
  readonly targetReal: string;
}

/**
 * T0 portée (point 4, plus étroite que §2) + R4 : `P_real == W_real` ou worktree
 * enregistré de W_real (`git worktree list --porcelain`, env `GIT_*` purgé,
 * échec git = refus) ; denylist ; `lstat` anti-symlink ; premier `.git`
 * englobant tenu vers W_real ou un worktree enregistré, partout ; submodules
 * refusés. Exact seulement.
 */
export function checkConductorTargetScopeSync(
  env: Readonly<Record<string, string | undefined>>,
  ctx: ConductorTrustContext,
  targetDir: string,
  lister: (workspaceRootReal: string) => readonly string[] = root => defaultWorktreeLister(root, env),
): ConductorTargetScope {
  const { workspaceReal } = ctx;
  if (!existsSync(resolve(targetDir))) {
    failTrust("trust-scope-foreign-workspace", `refusing conductor trust: ${targetDir} does not exist`);
  }
  const resolved = resolve(targetDir);
  const parts = resolved.split("/").filter((part) => part.length > 0);
  let cursor = "/";
  for (const part of parts) {
    cursor = join(cursor, part);
    let isLink = false;
    try {
      isLink = lstatSync(cursor).isSymbolicLink();
    } catch {
      break;
    }
    if (!isLink) continue;
    let escaped = true;
    try {
      const targetReal = realpathSync(cursor);
      escaped = !(targetReal === workspaceReal || targetReal.startsWith(`${workspaceReal}/`));
    } catch {
      escaped = true;
    }
    if (escaped) {
      failTrust(
        "trust-scope-symlink-escape",
        `refusing conductor trust: ${resolved} escapes ${workspaceReal} through symlink ${cursor}`,
      );
    }
  }
  const targetReal = realpathSync(resolved);
  if (isUnsupportedTrustRoot(targetReal, env)) {
    failTrust(
      "cli-trust-unsupported-cwd",
      `refusing to trust protected root directory ${targetReal} ($HOME and / can never be trusted)`,
      "pass the conductor workspace or one of its registered worktrees instead",
    );
  }
  if (!isPathUnderPrefix(targetReal, workspaceReal) || !lstatSync(targetReal).isDirectory()) {
    failTrust("trust-scope-foreign-workspace", `refusing conductor trust outside ${workspaceReal}: ${targetReal}`);
  }
  let worktreeSet = new Set<string>();
  if (targetReal !== workspaceReal) {
    let listed: readonly string[];
    try {
      listed = lister(workspaceReal);
    } catch (error) {
      if (error instanceof OnboardingLaunchError) throw error;
      failTrust(
        "trust-scope-foreign-repo",
        `cannot list worktrees under ${workspaceReal}: ${error instanceof Error ? error.message : String(error)}; refusing (non-git workspaces are not supported)`,
      );
    }
    worktreeSet = new Set(
      listed.map((entry) => {
        try {
          return realpathSync(resolve(entry));
        } catch {
          return resolve(entry);
        }
      }),
    );
    if (!worktreeSet.has(targetReal)) {
      failTrust(
        "trust-scope-foreign-workspace",
        `refusing conductor trust: ${targetReal} is neither ${workspaceReal} nor a registered worktree of it`,
      );
    }
  } else {
    try {
      for (const entry of lister(workspaceReal)) {
        try {
          worktreeSet.add(realpathSync(resolve(entry)));
        } catch {
          worktreeSet.add(resolve(entry));
        }
      }
    } catch (error) {
      if (error instanceof OnboardingLaunchError) throw error;
      failTrust(
        "trust-scope-foreign-repo",
        `cannot list worktrees under ${workspaceReal}: ${error instanceof Error ? error.message : String(error)}; refusing (non-git workspaces are not supported)`,
      );
    }
  }
  const enclosing = findEnclosingGitRoot(targetReal);
  if (!enclosing || (enclosing !== workspaceReal && !worktreeSet.has(enclosing))) {
    failTrust(
      "trust-scope-foreign-repo",
      `refusing conductor trust: enclosing git root ${enclosing ?? "(none)"} of ${targetReal} is not ${workspaceReal} or a registered worktree`,
    );
  }
  const dotGit = join(targetReal, ".git");
  if (existsSync(dotGit)) {
    try {
      if (!lstatSync(dotGit).isDirectory()) {
        const content = readFileSync(dotGit, "utf8");
        const gitdir = /^gitdir:\s*(.+?)\s*$/.exec(content.trim())?.[1];
        const resolvedGitdir = gitdir ? resolve(targetReal, gitdir) : undefined;
        if (!gitdir || !resolvedGitdir || !existsSync(resolvedGitdir) || /[\\/]modules([\\/]|$)/.test(`${gitdir}/${resolvedGitdir}`)) {
          failTrust(
            "trust-scope-foreign-repo",
            `refusing conductor trust: submodule or foreign gitdir at ${targetReal} (submodules are refused)`,
          );
        }
      }
    } catch (error) {
      if (error instanceof OnboardingLaunchError) throw error;
      failTrust("trust-scope-foreign-repo", `cannot inspect gitlink at ${targetReal}; refusing`);
    }
  }
  return { targetReal };
}

/** Latest owner decision for (cli, path): an owner `refuse` sticks until a later owner `approve`. */
function latestTrustDecisionSync(
  env: Readonly<Record<string, string | undefined>>,
  cli: TrustConductorCli,
  targetReal: string,
): "approve" | "refuse" | undefined {
  const auditPath = h2aTrustAuditPath(env);
  if (!existsSync(auditPath)) return undefined;
  const events = readTrustAuditEventsStrict(auditPath);
  let decision: "approve" | "refuse" | undefined;
  for (const event of events) {
    if (event.cli !== cli || event.actor !== "owner-tty") continue;
    if (event.action !== "approve" && event.action !== "refuse") continue;
    if ((safeRealpath(event.path) ?? resolve(event.path)) !== targetReal) continue;
    decision = event.action;
  }
  return decision;
}

/** Conductor grants never override an owner refusal: native `untrusted` or audited `refuse` sticks. */
function assertTrustNotRefusedSync(
  cli: TrustConductorCli,
  targetReal: string,
  env: Readonly<Record<string, string | undefined>>,
  uid: number,
): void {
  if (cli === "muse") {
    const parsed = readMuseTrustSync(museTrustConfigPath(env), uid);
    if (museDecisionFor(parsed.obj, targetReal) === "untrusted") {
      failTrust(
        "cli-trust-refused",
        `workspace ${targetReal} is marked as untrusted for muse (owner refusal is sticky)`,
        "ask the owner to re-approve it explicitly",
      );
    }
  } else {
    const configPath = codexConfigPath(env);
    if (existsSync(configPath)) {
      assertPrivateRegularFile(configPath, uid, "codex config");
      const section = parseCodexTrustSync(readFileSync(configPath, "utf8"), targetReal);
      if (section.headerCount === 1 && section.trustLevelLines.length === 1 && section.value === "untrusted") {
        failTrust(
          "cli-trust-refused",
          `workspace ${targetReal} is marked as untrusted for codex (owner refusal is sticky)`,
          "ask the owner to re-approve it explicitly",
        );
      }
    }
  }
  if (latestTrustDecisionSync(env, cli, targetReal) === "refuse") {
    failTrust(
      "cli-trust-refused",
      `workspace ${targetReal} carries an audited owner refusal for ${cli} (sticky until owner re-approval)`,
      "ask the owner to re-approve it explicitly",
    );
  }
}

interface CurrentTrustContent {
  readonly configPath: string;
  readonly previousRaw: string | undefined;
  readonly muse: MuseTrustFile | undefined;
  readonly codexRaw: string | undefined;
}

function readCurrentTrustContentSync(
  cli: TrustConductorCli,
  env: Readonly<Record<string, string | undefined>>,
  uid: number,
): CurrentTrustContent {
  if (cli === "muse") {
    const configPath = museTrustConfigPath(env);
    const parsed = readMuseTrustSync(configPath, uid);
    return { configPath, previousRaw: parsed.exists ? parsed.raw : undefined, muse: parsed, codexRaw: undefined };
  }
  const configPath = codexConfigPath(env);
  if (!existsSync(configPath)) {
    return { configPath, previousRaw: undefined, muse: undefined, codexRaw: "" };
  }
  assertPrivateRegularFile(configPath, uid, "codex config");
  const raw = readFileSync(configPath, "utf8");
  return { configPath, previousRaw: raw, muse: undefined, codexRaw: raw };
}

function recordTrustDeniedSync(
  deps: TrustCliDeps,
  env: Readonly<Record<string, string | undefined>>,
  input: {
    readonly cli: TrustConductorCli;
    readonly actor: string;
    readonly path: string;
    readonly workspaceId?: string;
    readonly reason: string;
  },
): void {
  const auditSink = deps.auditSink ?? defaultAuditSink;
  const alertSink = deps.alertSink ?? defaultAlertSink;
  const ts = new Date((deps.now ?? Date.now)()).toISOString();
  auditSink(h2aTrustAuditPath(env), {
    id: randomUUID(),
    timestamp: ts,
    cli: input.cli,
    action: "denied",
    path: input.path,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    actor: input.actor,
    reason: input.reason,
  });
  alertSink(h2aOwnerAlertsPath(env), {
    id: trustDeniedNoticeId(input.cli, input.actor, input.path),
    severity: "warning",
    kind: "trust-denied-attempt",
    cli: input.cli,
    path: input.path,
    message: `denied ${input.cli} trust for ${input.path} by ${input.actor} (${input.reason}); owner command: h2a trust ${input.cli} ${input.path}`,
  });
}

function buildNextTrustContentSync(
  cli: TrustConductorCli,
  current: CurrentTrustContent,
  targetReal: string,
  decision: "trusted" | "untrusted",
): string {
  if (cli === "muse") {
    return buildMuseTrustContent(current.muse!.obj, targetReal, decision);
  }
  const raw = current.codexRaw ?? "";
  const exists = current.previousRaw !== undefined;
  const section = parseCodexTrustSync(raw, targetReal);
  return buildCodexTrustContent(raw, exists, section, targetReal, decision);
}

function appendTrustTrailSync(
  deps: TrustCliDeps,
  env: Readonly<Record<string, string | undefined>>,
  event: TrustAuditEvent,
  alert: TrustOwnerAlert | undefined,
  configPath: string,
  previousRaw: string | undefined,
): void {
  const auditSink = deps.auditSink ?? defaultAuditSink;
  const alertSink = deps.alertSink ?? defaultAlertSink;
  try {
    auditSink(h2aTrustAuditPath(env), event);
    if (alert) alertSink(h2aOwnerAlertsPath(env), alert);
  } catch (sinkError) {
    restoreTrustConfigSync(configPath, previousRaw);
    throw sinkError;
  }
}

function trustDecision(current: CurrentTrustContent, cli: TrustConductorCli, targetReal: string): unknown {
  if (cli === "muse") return museDecisionFor(current.muse!.obj, targetReal);
  return parseCodexTrustSync(current.codexRaw ?? "", targetReal).value;
}

export type NativeTrustHost = TrustConductorCli | "agy" | "claude" | "vibe";

function nativeTrustPath(cli: "claude" | "vibe", env: NodeJS.ProcessEnv): string {
  const home = resolveHomeDir(env);
  if (cli === "claude") return join(env.CLAUDE_CONFIG_DIR || home, ".claude.json");
  return join(env.VIBE_HOME || join(home, ".vibe"), "trusted_folders.toml");
}

function readNativeTrustFile(file: string): string | undefined {
  try {
    if (!lstatSync(file)) return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  assertPrivateRegularFile(file, trustUid(), "native trust config");
  return readFileSync(file, "utf8");
}

function claudeProject(raw: string | undefined, target: string) {
  const config: Record<string, unknown> = raw === undefined ? {} : JSON.parse(raw);
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("invalid Claude trust config");
  const projects = config.projects ?? {};
  if (typeof projects !== "object" || Array.isArray(projects)) throw new Error("invalid Claude projects");
  const project = (projects as Record<string, Record<string, unknown>>)[target] ?? {};
  if (typeof project !== "object" || Array.isArray(project)) throw new Error("invalid Claude project trust");
  return { config, projects, project };
}

function vibeTrustLists(raw: string | undefined): { trusted: string[]; untrusted: string[] } {
  const lists = { trusted: [] as string[], untrusted: [] as string[] };
  const seen = new Set<string>();
  const input = raw ?? "";
  const array = /(?:\s|#[^\r\n]*)*(trusted|untrusted)\s*=\s*\[((?:\s|#[^\r\n]*|"(?:\\.|[^"\\\r\n])*"|,)*)\]/gy;
  let offset = 0;
  while (input.slice(offset).replace(/#[^\r\n]*/g, "").trim()) {
    const entry = array.exec(input);
    if (!entry || seen.has(entry[1]!)) throw new Error("unsupported Vibe trust config format");
    offset = array.lastIndex;
    seen.add(entry[1]!);
    const tokens = (entry[2]!.match(/"(?:\\.|[^"\\\r\n])*"|,|#[^\r\n]*/g) ?? []).filter(token => !token.startsWith("#"));
    const paths: string[] = [];
    for (const [index, token] of tokens.entries()) {
      if (index % 2 === 0 && token.startsWith('"')) paths.push(JSON.parse(token) as string);
      else if (index % 2 !== 1 || token !== ",") throw new Error("invalid Vibe trust paths");
    }
    lists[entry[1] as keyof typeof lists] = paths;
  }
  return lists;
}

export function conductorFolderTrustSync(cli: NativeTrustHost, targetReal: string, deps: TrustCliDeps): boolean {
  const env = deps.env ?? process.env;
  if (cli === "agy") {
    const { agy } = readApprovalsMutable(h2aTrustApprovalsPath(env));
    if (agy.refused.some(path => (safeRealpath(path) ?? resolve(path)) === targetReal)) return false;
    if (hasActiveProfileGrantSync(cli, targetReal, { env })) return true;
    const native = readSettingsRawStrict(agySettingsPath(env)).trustedWorkspaces as string[] | undefined;
    return agy.exact.includes(targetReal) && native?.includes(targetReal) === true;
  }
  if (cli === "claude" || cli === "vibe") {
    const raw = readNativeTrustFile(nativeTrustPath(cli, env));
    if (cli === "claude") return claudeProject(raw, targetReal).project.hasTrustDialogAccepted === true;
    const lists = vibeTrustLists(raw);
    return lists.trusted.includes(targetReal) && !lists.untrusted.includes(targetReal);
  }
  assertTrustNotRefusedSync(cli, targetReal, env, trustUid());
  return trustDecision(readCurrentTrustContentSync(cli, env, trustUid()), cli, targetReal) === "trusted";
}

export function enforceTrustPolicySync(cli: NativeTrustHost, targetReal: string, actor: { instance?: string; conductorName?: string; workspaceReal?: string }, deps: TrustCliDeps): TrustPolicyDocument {
  const env = deps.env ?? process.env;
  const res: { policy: TrustPolicyDocument; alert?: TrustOwnerAlert } = deps.trustPolicy !== undefined ? { policy: deps.trustPolicy }
    : loadTrustPolicy({ env, ...(actor.workspaceReal ? { workspaceReal: actor.workspaceReal } : {}), targetReal });
  if (res.alert) try { (deps.alertSink ?? defaultAlertSink)(h2aOwnerAlertsPath(env), res.alert); } catch { /* fail closed below */ }
  const ev = evaluateTrustPolicy(res.policy, { profile: cli as TrustPolicyProfile, targetReal, ...actor });
  if (!ev.allowed) failTrust("cli-trust-refused", `${ev.code}: ${ev.reason}`);
  return res.policy;
}

export function approveConductorFolderTrustSync(
  cli: NativeTrustHost, targetReal: string, ctx: ConductorTrustContext, reason: string, deps: TrustCliDeps = {},
): { before: unknown; after: "trusted" } {
  const policy = enforceTrustPolicySync(cli, targetReal, ctx, deps);
  const env = deps.env ?? process.env;
  const uid = trustUid();
  const nowMs = (deps.now ?? Date.now)();
  const instance = ctx.instance;
  if (cli === "agy") {
    // Design r2 §3 (AGY 1): a conductor writes the LEDGER, `agy.exact` and the
    // audit trail — never the agy `settings.json`. Lock order: policy read,
    // ledger lock, then the trust-file mutation locks; the ledger grant is
    // written last under that lock, so a failure leaves no partial grant or tombstone.
    const approvalsPath = h2aTrustApprovalsPath(env);
    if (readApprovalsMutable(approvalsPath).agy.refused.some(path => (safeRealpath(path) ?? resolve(path)) === targetReal)) {
      failTrust("cli-trust-refused", "the owner has refused this agy folder");
    }
    const before = conductorFolderTrustSync(cli, targetReal, deps);
    probeTrustAuditSinksSync(env, uid);
    if (deps.machineId === null) failTrust("trust-caller-unverified", "machine identity is unreadable; refusing to record a trust grant");
    const ledgerDeps = { env, ...(deps.now ? { now: deps.now } : {}), ...(deps.flockCandidates ? { flockCandidates: deps.flockCandidates } : {}) };
    const expiresAtMs = nowMs + policy.defaultLeaseSeconds * 1000;
    recordTrustGrantSync({
      profile: "agy", path: targetReal, reason, expiresAtMs,
      grantor: { kind: "conductor", actor: instance, ...(ctx.conductorName ? { conductorName: ctx.conductorName } : {}), ...(ctx.sessionId ? { incarnation: ctx.sessionId } : {}) },
      ...(deps.machineId ? { machineId: deps.machineId } : {}),
    }, ledgerDeps,
      (grant) => withTrustMutationLocksSync(deps, () => {
        const previousApprovals = readNativeTrustFile(approvalsPath);
        const approvals = readApprovalsMutable(approvalsPath);
        if (approvals.agy.refused.some(path => (safeRealpath(path) ?? resolve(path)) === targetReal)) {
          failTrust("cli-trust-refused", "the owner has refused this agy folder");
        }
        if (!approvals.agy.exact.includes(targetReal)) approvals.agy.exact.push(targetReal);
        writeFileAtomicPrivate(approvalsPath, JSON.stringify(approvals, null, 2) + "\n");
        try {
          (deps.auditSink ?? defaultAuditSink)(h2aTrustAuditPath(env), {
            id: randomUUID(), timestamp: new Date(nowMs).toISOString(), cli, action: "approve",
            path: targetReal, scope: "exact", actor: instance, workspaceId: ctx.workspaceId, reason,
            ...(ctx.conductorName ? { conductorName: ctx.conductorName } : {}), before, after: "trusted", settingsWritten: false,
            grantId: grant.grantId, localCloneKey: grant.localCloneKey,
            dirIdentity: `${grant.dirIdentity.dev}:${grant.dirIdentity.ino}:${grant.dirIdentity.dotGitIno}`,
            ...(ctx.sessionId ? { incarnation: ctx.sessionId } : {}), expiresAt: new Date(expiresAtMs).toISOString(),
          });
        } catch (error) {
          restoreTrustConfigSync(approvalsPath, previousApprovals);
          throw error;
        }
      }));
    return { before, after: "trusted" as const };
  }
  if (cli === "claude" || cli === "vibe") {
    const file = nativeTrustPath(cli, env);
    return withTrustFileMutationLocksSync(deps, join(dirname(file), `.${basename(file).replace(/^\./, "")}.lock`), () => {
      const raw = readNativeTrustFile(file);
      const before = conductorFolderTrustSync(cli, targetReal, deps);
      let content: string;
      if (cli === "claude") {
        const { config, projects, project } = claudeProject(raw, targetReal);
        if (project.hasTrustDialogAccepted === false) failTrust("cli-trust-refused", "the Claude folder was explicitly refused");
        content = JSON.stringify({ ...config, projects: { ...projects, [targetReal]: { ...project, hasTrustDialogAccepted: true } } }, null, 2);
      } else {
        const lists = vibeTrustLists(raw);
        if (lists.untrusted.some(path => (safeRealpath(path) ?? resolve(path)) === targetReal)) {
          failTrust("cli-trust-refused", "the Vibe folder was explicitly refused");
        }
        content = `trusted = ${JSON.stringify([...new Set([...lists.trusted, targetReal])])}\nuntrusted = ${JSON.stringify(lists.untrusted)}`;
      }
      writeTrustConfigVerifiedSync(file, raw, content + "\n", nowMs);
      return { before, after: "trusted" };
    });
  }
  const lockPath = cli === "muse" ? museTrustLockPath(env) : codexConfigLockPath(env);
  probeTrustAuditSinksSync(env, uid);
  const ts = new Date(nowMs).toISOString();
  return withTrustFileMutationLocksSync(deps, lockPath, () => {
    const current = readCurrentTrustContentSync(cli, env, uid);
    assertTrustNotRefusedSync(cli, targetReal, env, uid);
    const nextContent = buildNextTrustContentSync(cli, current, targetReal, "trusted");
    writeTrustConfigVerifiedSync(current.configPath, current.previousRaw, nextContent, nowMs);
    appendTrustTrailSync(
      deps,
      env,
      {
        id: randomUUID(),
        timestamp: ts,
        cli,
        action: "approve",
        path: targetReal,
        scope: "exact",
        actor: instance,
        workspaceId: ctx.workspaceId,
        ...(ctx.conductorName ? { conductorName: ctx.conductorName } : {}),
        before: trustDecision(current, cli, targetReal) ?? null,
        after: "trusted",
        reason,
        settingsWritten: true,
      },
      {
        id: conductorGrantNoticeId(cli, instance, targetReal),
        severity: "warning",
        kind: "conductor-grant",
        cli,
        path: targetReal,
        message: `conductor ${instance} granted ${cli} trust for ${targetReal} (${reason}); revoke with: h2a trust ${cli} ${targetReal} --refuse`,
      },
      current.configPath,
      current.previousRaw,
    );
    return { before: trustDecision(current, cli, targetReal) ?? null, after: "trusted" as const };
  });
}

async function runTrustConductorCliFlow(
  cli: TrustConductorCli,
  targetDir: string,
  options: TrustCliTargetOptions,
  deps: TrustCliDeps,
): Promise<number> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((s: string) => { process.stdout.write(s); });
  const stderr = deps.stderr ?? ((s: string) => { process.stderr.write(s); });
  const promptLine = deps.promptLine ?? defaultPromptLine;
  const nowMs = (deps.now ?? Date.now)();
  const uid = trustUid();
  const lister = deps.worktreeLister ?? ((root) => defaultWorktreeLister(root, env));
  const lockPath = cli === "muse" ? museTrustLockPath(env) : codexConfigLockPath(env);

  if ((options.asInstance ?? "") !== "") {
    const instance = (options.asInstance ?? "").trim();
    const displayPath = resolve(targetDir);
    const deny = (code: OnboardingFailureCode, message: string, hint?: string, deniedPath?: string, workspaceId?: string): never => {
      try {
        recordTrustDeniedSync(deps, env, {
          cli,
          actor: instance,
          path: deniedPath ?? displayPath,
          ...(workspaceId ? { workspaceId } : {}),
          reason: code,
        });
      } catch (trailError) {
        throw trailError;
      }
      failTrust(code, message, hint);
    };
    if (!instance) deny("trust-caller-not-conductor", "conductor approval requires --as <instance>");
    if (instance.includes("~")) {
      deny(
        "trust-caller-subagent-forbidden",
        `refusing conductor trust for subagent address ${instance}: subagents never approve trust`,
      );
    }
    if (!isInsideH2aSessionEnv(env)) {
      deny(
        "trust-caller-unverified",
        "refusing conductor trust outside any h2a session (conductor approvals run inside the conductor session, never from an owner terminal)",
      );
    }
    const reason = (options.reason ?? "").trim();
    if (!reason) deny("trust-caller-unverified", "conductor approval requires --reason <text>");
    if (options.refuse) {
      deny(
        "owner-only-command",
        "refusing: conductors cannot record refusals; ask the owner to run `h2a trust --refuse`",
      );
    }
    let ctx: ConductorTrustContext;
    try {
      ctx = resolveConductorTrustContextSync(env, instance, nowMs, options.rootFlag, deps.machineId);
    } catch (error) {
      if (error instanceof OnboardingLaunchError) deny(error.code as OnboardingFailureCode, error.message, error.hint);
      throw error;
    }
    try {
      probeTrustAuditSinksSync(env, uid);
    } catch (probeError) {
      try {
        recordTrustDeniedSync(deps, env, { cli, actor: instance, path: displayPath, reason: "trust-audit-unwritable" });
      } catch {
        /* the probe error already fails closed */
      }
      throw probeError;
    }
    let scope: ConductorTargetScope;
    try {
      scope = checkConductorTargetScopeSync(env, ctx, targetDir, lister);
    } catch (error) {
      if (error instanceof OnboardingLaunchError) deny(error.code as OnboardingFailureCode, error.message, error.hint, undefined, ctx.workspaceId);
      throw error;
    }
    try {
      enforceTrustPolicySync(cli, scope.targetReal, ctx, deps);
      assertTrustNotRefusedSync(cli, scope.targetReal, env, uid);
    } catch (error) {
      if (error instanceof OnboardingLaunchError) deny(error.code as OnboardingFailureCode, error.message, error.hint, scope.targetReal, ctx.workspaceId);
      throw error;
    }
    approveConductorFolderTrustSync(cli, scope.targetReal, ctx, reason, deps);
    stdout(`[h2a trust] approved ${cli} workspace trust: ${scope.targetReal} (conductor ${instance})\n`);
    return 0;
  }

  emitAlertsHeader(deps);
  assertOwnerTerminalAccess(deps);
  const realDir = canonicalizeWorkspacePath(targetDir);
  if (isUnsupportedTrustRoot(realDir, env)) {
    failTrust(
      "cli-trust-unsupported-cwd",
      `refusing to trust protected root directory ${realDir} ($HOME and / can never be trusted)`,
      "pass a specific project directory instead",
    );
  }
  const expectedName = basename(realDir);
  const verb = options.refuse ? "REFUSE" : "APPROVE";
  stdout(`Target: ${realDir}\nScope:  exact directory only\n`);
  const reply = (await promptLine(`Type folder name "${expectedName}" to ${verb} ${cli} trust: `)).trim();
  if (reply !== expectedName) {
    stderr(`[h2a trust] confirmation mismatch (expected "${expectedName}"); aborted with no changes.\n`);
    return 1;
  }
  probeTrustAuditSinksSync(env, uid);
  const ts = new Date(nowMs).toISOString();
  const decision = options.refuse ? "untrusted" : "trusted";
  withTrustFileMutationLocksSync(deps, lockPath, () => {
    const current = readCurrentTrustContentSync(cli, env, uid);
    const nextContent = buildNextTrustContentSync(cli, current, realDir, decision);
    writeTrustConfigVerifiedSync(current.configPath, current.previousRaw, nextContent, nowMs);
    appendTrustTrailSync(
      deps,
      env,
      {
        id: randomUUID(),
        timestamp: ts,
        cli,
        action: options.refuse ? "refuse" : "approve",
        path: realDir,
        scope: "exact",
        actor: "owner-tty",
        ...(options.reason?.trim() ? { reason: options.reason.trim() } : {}),
        settingsWritten: true,
      },
      undefined,
      current.configPath,
      current.previousRaw,
    );
  });
  stdout(`[h2a trust] ${options.refuse ? "refused" : "approved"} ${cli} workspace trust: ${realDir}\n`);
  return 0;
}

export async function runTrustMuseCommand(
  targetDir: string,
  options: TrustCliTargetOptions = {},
  deps: TrustCliDeps = {},
): Promise<number> {
  return runTrustConductorCliFlow("muse", targetDir, options, deps);
}

export async function runTrustCodexCommand(
  targetDir: string,
  options: TrustCliTargetOptions = {},
  deps: TrustCliDeps = {},
): Promise<number> {
  return runTrustConductorCliFlow("codex", targetDir, options, deps);
}

export async function runTrustGrantConductorCommand(
  instanceArg: string,
  workspaceDir: string,
  options: { readonly revoke?: boolean; readonly name?: boolean } = {},
  deps: TrustCliDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((s: string) => { process.stdout.write(s); });
  const stderr = deps.stderr ?? ((s: string) => { process.stderr.write(s); });
  const promptLine = deps.promptLine ?? defaultPromptLine;
  const nowMs = (deps.now ?? Date.now)();
  const uid = trustUid();
  const auditSink = deps.auditSink ?? defaultAuditSink;
  const alertSink = deps.alertSink ?? defaultAlertSink;

  emitAlertsHeader(deps);
  assertOwnerTerminalAccess(deps);

  const instance = (instanceArg ?? "").trim();
  if (!instance) failTrust("trust-caller-not-conductor", "revoke-conductor requires an instance id");
  if (options.name && (!validConductorName(instanceArg) || instance !== instanceArg)) {
    failTrust("trust-caller-not-conductor", "a conductor name cannot contain whitespace, controls, a colon or a tilde");
  }
  if (instance.includes("~")) {
    failTrust(
      "trust-caller-subagent-forbidden",
      `refusing conductor delegation for subagent address ${instance}: subagents never hold CONDUCTOR`,
    );
  }
  const workspaceReal = canonicalizeWorkspacePath(workspaceDir);
  if (isUnsupportedTrustRoot(workspaceReal, env)) {
    failTrust(
      "cli-trust-unsupported-cwd",
      `refusing conductor delegation on protected root directory ${workspaceReal} ($HOME and / can never be trusted)`,
      "delegate a specific project workspace instead",
    );
  }
  const expectedName = basename(workspaceReal);
  // #913 inc 8b (design r2 §4): `grant-conductor` is deprecated — delegation now flows
  // through the five-profile ledger grant (`h2a trust --as` / MCP `h2a_trust`).
  // The deprecation is a FALLBACK, never a shortcut: the owner-TTY gate, the
  // caller-not-conductor checks and the policy (kill switch, profile/instance/path
  // deny lists) all decide FIRST, and nothing is written before any of them.
  // `revoke-conductor` stays as the deny alias for legacy delegations.
  if (!options.revoke) {
    const actor = { ...(options.name ? { conductorName: instance } : { instance }), workspaceReal };
    for (const cli of ["muse", "codex"] as const) enforceTrustPolicySync(cli, workspaceReal, actor, deps);
    failTrust(
      "cli-trust-refused",
      "`grant-conductor` is deprecated: delegate folder trust with `h2a trust <profile> <workspace> --as <instance> --reason <text>` or the MCP `h2a_trust` grant action",
      "revoke-conductor remains available as a deny alias for existing delegations",
    );
  }
  const verb = options.revoke ? "REVOKE" : "GRANT";
  stdout(`Target: ${workspaceReal}\nScope:  conductor delegation (muse, codex; exact directory only)\n`);
  const reply = (await promptLine(`Type folder name "${expectedName}" to ${verb} CONDUCTOR delegation: `)).trim();
  if (reply !== expectedName) {
    stderr(`[h2a trust] confirmation mismatch (expected "${expectedName}"); aborted with no changes.\n`);
    return 1;
  }
  const machineId = deps.machineId === undefined ? readTrustMachineId() : deps.machineId;
  if (!machineId) {
    failTrust(
      "cli-trust-config-unreadable",
      "cannot record conductor delegation: machine identity is unavailable (machine-id(5) unreadable)",
    );
  }
  const scope = deriveTrustWorkspaceId(machineId, workspaceReal);
  const ts = new Date(nowMs).toISOString();
  const action = options.revoke ? "revoke-conductor" : "grant-conductor";

  withTrustMutationLocksSync(deps, () => {
    probeTrustAuditSinksSync(env, uid);
    const grantsPath = trustConductorsPath(env);
    readConductorGrantsSync(grantsPath, uid);
    appendJsonlPrivate(grantsPath, {
      ...(options.name ? { conductorName: instance } : { instance }),
      role: "CONDUCTOR",
      scope,
      by: "owner-tty",
      at: ts,
      workspaceReal,
      ...(options.revoke ? { revoked: true } : {}),
    } satisfies TrustConductorGrantRecord);
    for (const cli of ["muse", "codex"] as const) {
      auditSink(h2aTrustAuditPath(env), {
        id: randomUUID(),
        timestamp: ts,
        cli,
        action,
        path: workspaceReal,
        scope: "exact",
        actor: "owner-tty",
        workspaceId: scope,
        reason: `conductor delegation ${options.revoke ? "revoked" : "granted"} for ${instance}`,
      });
    }
    if (options.revoke) {
      // Same precedent as `runTrustAuditCommand --ack`: ack events always carry
      // cli "agy" (the reader only honors acks on that cli), whatever they ack.
      auditSink(h2aTrustAuditPath(env), {
        id: randomUUID(),
        timestamp: ts,
        cli: "agy",
        action: "ack",
        path: workspaceReal,
        actor: "owner-tty",
        ackedAlertId: conductorDelegationNoticeId(instance, workspaceReal),
      });
    } else {
      alertSink(h2aOwnerAlertsPath(env), {
        id: conductorDelegationNoticeId(instance, workspaceReal),
        severity: "warning",
        kind: "conductor-grant",
        cli: "muse",
        path: workspaceReal,
        message: `conductor delegation granted to ${instance} on ${workspaceReal} (muse, codex; exact only); revoke with: h2a trust revoke-conductor ${options.name ? "--name " : ""}${instance} ${workspaceReal}`,
      });
    }
  });

  stdout(`[h2a trust] ${options.revoke ? "revoked" : "granted"} CONDUCTOR delegation: ${instance} on ${workspaceReal}\n`);
  return 0;
}

export async function runTrustAgyCommand(
  targetDir: string,
  options: { readonly refuse?: boolean; readonly exact?: boolean } = {},
  deps: TrustCliDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((s: string) => { process.stdout.write(s); });
  const stderr = deps.stderr ?? ((s: string) => { process.stderr.write(s); });
  const promptLine = deps.promptLine ?? defaultPromptLine;
  const nowMs = (deps.now ?? Date.now)();

  emitAlertsHeader(deps);
  assertOwnerTerminalAccess(deps);

  const realDir = canonicalizeWorkspacePath(targetDir);
  if (isUnsupportedTrustRoot(realDir, env)) {
    throw new OnboardingLaunchError({
      code: "cli-trust-unsupported-cwd",
      phase: "onboarding",
      message: `refusing to trust protected root directory ${realDir} ($HOME and / can never be trusted)`,
      hint: "pass a specific project directory instead",
      retrySafe: false,
    });
  }

  const expectedName = basename(realDir);
  const verb = options.refuse ? "REFUSE" : "APPROVE";
  const scopeLabel = options.refuse
    ? "refusal (never trusted even via ancestor subtree)"
    : options.exact
      ? "exact directory only"
      : "directory and internal subdirectories (Q2-C)";
  stdout(`Target: ${realDir}\nScope:  ${scopeLabel}\n`);
  const reply = (await promptLine(`Type folder name "${expectedName}" to ${verb} agy trust: `)).trim();
  if (reply !== expectedName) {
    stderr(`[h2a trust] confirmation mismatch (expected "${expectedName}"); aborted with no changes.\n`);
    return 1;
  }

  const settingsFile = agySettingsPath(env);
  const approvalsFile = h2aTrustApprovalsPath(env);
  const auditFile = h2aTrustAuditPath(env);
  const ts = new Date(nowMs).toISOString();

  withTrustMutationLocksSync(deps, () => {
    const settingsObj = readSettingsRawStrict(settingsFile);
    const approvals = readApprovalsMutable(approvalsFile);
    const existingList = Array.isArray(settingsObj["trustedWorkspaces"])
      ? [...(settingsObj["trustedWorkspaces"] as string[])]
      : [];

    if (options.refuse) {
      approvals.agy.subtrees = approvals.agy.subtrees.filter((p) => (safeRealpath(p) ?? resolve(p)) !== realDir);
      approvals.agy.exact = approvals.agy.exact.filter((p) => (safeRealpath(p) ?? resolve(p)) !== realDir);
      if (!approvals.agy.refused.includes(realDir)) approvals.agy.refused.push(realDir);
      const filteredSettings = existingList.filter((p) => (safeRealpath(p) ?? resolve(p)) !== realDir);
      let settingsWritten = false;
      if (filteredSettings.length !== existingList.length) {
        backupSettingsIfPresent(settingsFile, nowMs);
        settingsObj["trustedWorkspaces"] = filteredSettings;
        writeFileAtomicPrivate(settingsFile, `${JSON.stringify(settingsObj, null, 2)}\n`);
        settingsWritten = true;
      }
      writeFileAtomicPrivate(approvalsFile, `${JSON.stringify(approvals, null, 2)}\n`);
      const ev: TrustAuditEvent = {
        id: randomUUID(),
        timestamp: ts,
        cli: "agy",
        action: "refuse",
        path: realDir,
        actor: "owner-tty",
        settingsWritten,
      };
      appendJsonlPrivate(auditFile, ev);
      return;
    }

    approvals.agy.refused = approvals.agy.refused.filter((p) => (safeRealpath(p) ?? resolve(p)) !== realDir);
    if (options.exact) {
      approvals.agy.subtrees = approvals.agy.subtrees.filter((p) => (safeRealpath(p) ?? resolve(p)) !== realDir);
      if (!approvals.agy.exact.includes(realDir)) approvals.agy.exact.push(realDir);
    } else {
      approvals.agy.exact = approvals.agy.exact.filter((p) => (safeRealpath(p) ?? resolve(p)) !== realDir);
      if (!approvals.agy.subtrees.includes(realDir)) approvals.agy.subtrees.push(realDir);
    }
    const nextSettingsList = Array.from(new Set([...existingList, realDir]));
    backupSettingsIfPresent(settingsFile, nowMs);
    settingsObj["trustedWorkspaces"] = nextSettingsList;
    writeFileAtomicPrivate(settingsFile, `${JSON.stringify(settingsObj, null, 2)}\n`);
    writeFileAtomicPrivate(approvalsFile, `${JSON.stringify(approvals, null, 2)}\n`);
    const ev: TrustAuditEvent = {
      id: randomUUID(),
      timestamp: ts,
      cli: "agy",
      action: "approve",
      path: realDir,
      scope: options.exact ? "exact" : "subtree",
      actor: "owner-tty",
      settingsWritten: true,
    };
    appendJsonlPrivate(auditFile, ev);
  });

  stdout(`[h2a trust] ${options.refuse ? "refused" : "approved"} agy workspace trust: ${realDir}\n`);
  return 0;
}

/** Remove the owner's native agy entries for a folder (design r2 §3, revoke ordering). */
function withdrawAgyTrustSync(env: Readonly<Record<string, string | undefined>>, targetReal: string, nowMs: number): boolean {
  const settingsFile = agySettingsPath(env), approvalsFile = h2aTrustApprovalsPath(env), same = (path: string) => (safeRealpath(path) ?? resolve(path)) === targetReal;
  const settingsObj = readSettingsRawStrict(settingsFile), approvals = readApprovalsMutable(approvalsFile);
  approvals.agy.subtrees = approvals.agy.subtrees.filter((path) => !same(path)); approvals.agy.exact = approvals.agy.exact.filter((path) => !same(path));
  const existing = Array.isArray(settingsObj["trustedWorkspaces"]) ? (settingsObj["trustedWorkspaces"] as string[]) : [], filtered = existing.filter((path) => !same(path));
  if (filtered.length !== existing.length) { backupSettingsIfPresent(settingsFile, nowMs); settingsObj["trustedWorkspaces"] = filtered; writeFileAtomicPrivate(settingsFile, `${JSON.stringify(settingsObj, null, 2)}\n`); }
  writeFileAtomicPrivate(approvalsFile, `${JSON.stringify(approvals, null, 2)}\n`);
  return filtered.length !== existing.length;
}

export interface AgyJournalRevokeRunEffect { readonly runId?: string; readonly ledgerGrantId: string; readonly inFlightEffect: AgyInFlightEffect; readonly error?: string }
export interface AgyJournalRevokeResult { readonly journalSyncPending: boolean; readonly inFlightEffect: AgyInFlightEffect; readonly runs: readonly AgyJournalRevokeRunEffect[] }

/** Best-effort #893 journal revocation after the ledger write (design r2 §3 lock order):
 * keeps the ledger revoke authoritative, records any journal failure as `journalSyncPending:true`
 * + `inFlightEffect:"sync-pending"`, and surfaces the actual per-run effect to callers. */
export function revokeBoundJournalRunsSync(deps: TrustCliDeps, ledgerGrantIds: readonly string[]): AgyJournalRevokeResult {
  const journal = deps.agyJournal;
  if (journal?.enabled !== true || ledgerGrantIds.length === 0) return { journalSyncPending: false, inFlightEffect: "refused-at-next-fence", runs: [] };
  const bound = new Set(ledgerGrantIds), runs: AgyJournalRevokeRunEffect[] = [];
  let grants: ReturnType<typeof readAgyGrantJournalSync>["grants"];
  try { grants = readAgyGrantJournalSync(journal).grants; } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { journalSyncPending: true, inFlightEffect: "sync-pending", runs: [...bound].map((ledgerGrantId) => ({ ledgerGrantId, inFlightEffect: "sync-pending" as const, error: msg })) };
  }
  let journalSyncPending = false;
  for (const grant of Object.values(grants)) {
    if (grant.ledgerGrantId === undefined || !bound.has(grant.ledgerGrantId)) continue;
    try { runs.push({ runId: grant.runId, ledgerGrantId: grant.ledgerGrantId, inFlightEffect: revokeAgyGrantSync(grant.runId, journal) }); } catch (error) {
      journalSyncPending = true;
      runs.push({ runId: grant.runId, ledgerGrantId: grant.ledgerGrantId, inFlightEffect: "sync-pending", error: error instanceof Error ? error.message : String(error) });
    }
  }
  const inFlightEffect: AgyInFlightEffect = journalSyncPending ? "sync-pending" : runs.some((r) => r.inFlightEffect === "stopping-signaled") ? "stopping-signaled" : "refused-at-next-fence";
  return { journalSyncPending, inFlightEffect, runs };
}

/** Conductor revoke (#913 inc 7, design r2 §3): ledger `revoked` FIRST, then `agy.exact`, then the audit
 *  event — never `settings.json`, never an `owner-tty` grant, never a non-agy config it cannot withdraw. */
export function revokeConductorFolderTrustSync(selector: TrustGrantSelector, ctx: ConductorTrustContext, reason: string, deps: TrustCliDeps = {}): { readonly grantIds: readonly string[]; readonly alreadyInactive: boolean; readonly inFlightEffect: AgyInFlightEffect; readonly inFlightEffects: readonly AgyJournalRevokeRunEffect[]; readonly journalSyncPending: boolean } {
  const env = deps.env ?? process.env, nowMs = (deps.now ?? Date.now)(), owned = readTrustLedgerSync({ env }).grants.filter((grant) => grant.localCloneKey === selector.localCloneKey && (selector.grantId !== undefined ? grant.grantId === selector.grantId : grant.profile === selector.profile && grant.path === selector.path));
  if (owned.length === 0) failTrust("cli-trust-refused", selector.grantId !== undefined ? `unknown trust grant ${selector.grantId} in this clone` : "no trust grant for this profile and workspace in this clone");
  const selected = owned.filter((grant) => grant.state === "active");
  for (const grant of selected) { if (grant.grantor.kind !== "conductor") failTrust("cli-trust-refused", "a conductor cannot revoke an owner trust grant"); if (grant.profile !== "agy") failTrust("cli-trust-refused", `a ${grant.profile} grant also lives in the native config; withdraw it with: h2a trust ${grant.profile} ${grant.path} --refuse`); }
  probeTrustAuditSinksSync(env, trustUid());
  const out = revokeTrustGrantsSync(selector, ctx.instance, { env, ...(deps.now ? { now: deps.now } : {}), ...(deps.flockCandidates ? { flockCandidates: deps.flockCandidates } : {}) });
  const sync = revokeBoundJournalRunsSync(deps, [...out.grantIds, ...selected.map((grant) => grant.grantId)]);
  const result = { ...out, inFlightEffect: sync.inFlightEffect, inFlightEffects: sync.runs, journalSyncPending: sync.journalSyncPending };
  if (out.alreadyInactive) return result;
  withTrustMutationLocksSync(deps, () => {
    const approvalsPath = h2aTrustApprovalsPath(env), previous = readNativeTrustFile(approvalsPath), approvals = readApprovalsMutable(approvalsPath);
    const active = new Set(readTrustLedgerSync({ env }).grants.filter((other) => trustGrantState(other, captureTrustGrantTarget(other.path, { env, ...(deps.machineId ? { machineId: deps.machineId } : {}) })?.identity, nowMs) === "active").map((other) => other.path));
    try {
      for (const grant of selected) {
        if (!active.has(grant.path)) approvals.agy.exact = approvals.agy.exact.filter((path) => (safeRealpath(path) ?? resolve(path)) !== grant.path);
        const grantRuns = sync.runs.filter((r) => r.ledgerGrantId === grant.grantId), pending = grantRuns.some((r) => r.inFlightEffect === "sync-pending");
        const inFlightEffect: AgyInFlightEffect = pending ? "sync-pending" : grantRuns.some((r) => r.inFlightEffect === "stopping-signaled") ? "stopping-signaled" : "refused-at-next-fence";
        (deps.auditSink ?? defaultAuditSink)(h2aTrustAuditPath(env), { id: randomUUID(), timestamp: new Date(nowMs).toISOString(), cli: "agy", action: "revoke", path: grant.path, scope: "exact", actor: ctx.instance, channel: "mcp", ...(ctx.conductorName ? { conductorName: ctx.conductorName } : {}), ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}), ...(ctx.sessionId ? { incarnation: ctx.sessionId } : {}), reason, settingsWritten: false, grantId: grant.grantId, localCloneKey: grant.localCloneKey, inFlightEffect, ...(pending ? { journalSyncPending: true } : {}) });
      }
      writeFileAtomicPrivate(approvalsPath, `${JSON.stringify(approvals, null, 2)}\n`);
    } catch (error) { restoreTrustConfigSync(approvalsPath, previous); throw error; }
  });
  return result;
}

export async function runTrustListCommand(
  options: { readonly profile?: string; readonly prefix?: string; readonly all?: boolean; readonly json?: boolean } = {}, deps: TrustCliDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env, stdout = deps.stdout ?? ((s: string) => { process.stdout.write(s); }), nowMs = (deps.now ?? Date.now)();
  emitAlertsHeader(deps); assertOwnerTerminalAccess(deps);
  const prefix = options.prefix === undefined ? undefined : (safeRealpath(options.prefix) ?? resolve(options.prefix));
  const grants = readTrustLedgerSync({ env }).grants.filter((grant) => (options.profile === undefined || grant.profile === options.profile) && (prefix === undefined || isPathUnderPrefix(grant.path, prefix)))
    .map((grant) => ({ ...grant, state: trustGrantState(grant, captureTrustGrantTarget(grant.path, { env, ...(deps.machineId ? { machineId: deps.machineId } : {}) })?.identity, nowMs) })).filter((grant) => options.all === true || grant.state === "active");
  if (options.json) { stdout(`${JSON.stringify({ grants }, null, 2)}\n`); return 0; }
  if (grants.length === 0) stdout("[h2a trust] no grants.\n");
  else stdout(`Trust grants (${grants.length}):\n${grants.map((grant) => `  ${grant.state} ${grant.profile} ${grant.path} ${grant.grantId} expires=${grant.expiresAtMs === null ? "never" : new Date(grant.expiresAtMs).toISOString()}\n`).join("")}`);
  return 0;
}

/** Revoke persists `revoked` in the ledger FIRST, then withdraws the native entry, then audits. */
export async function runTrustRevokeCommand(grantId: string, options: { readonly reason?: string } = {}, deps: TrustCliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env, stdout = deps.stdout ?? ((s: string) => { process.stdout.write(s); }), stderr = deps.stderr ?? ((s: string) => { process.stderr.write(s); }), nowMs = (deps.now ?? Date.now)();
  emitAlertsHeader(deps); assertOwnerTerminalAccess(deps);
  const grant = readTrustLedgerSync({ env }).grants.find((record) => record.grantId === grantId);
  if (!grant) failTrust("cli-trust-refused", `unknown trust grant ${grantId}`);
  if (grant.profile !== "agy") failTrust("cli-trust-refused", `a ${grant.profile} grant also lives in the native config; withdraw it with: h2a trust ${grant.profile} ${grant.path} --refuse`);
  probeTrustAuditSinksSync(env, trustUid());
  const { alreadyInactive } = revokeTrustGrantsSync({ grantId }, "owner-tty", { env, ...(deps.now ? { now: deps.now } : {}), ...(deps.flockCandidates ? { flockCandidates: deps.flockCandidates } : {}) });
  const sync = revokeBoundJournalRunsSync(deps, [grantId]);
  const settingsWritten = withTrustMutationLocksSync(deps, () => withdrawAgyTrustSync(env, grant.path, nowMs));
  (deps.auditSink ?? defaultAuditSink)(h2aTrustAuditPath(env), { id: randomUUID(), timestamp: new Date(nowMs).toISOString(), cli: "agy", action: "revoke", path: grant.path, scope: "exact", actor: "owner-tty", channel: "owner-tty", grantId, settingsWritten, inFlightEffect: sync.inFlightEffect, ...(sync.journalSyncPending ? { journalSyncPending: true } : {}), ...(options.reason?.trim() ? { reason: options.reason.trim() } : {}) });
  stdout(`[h2a trust] ${alreadyInactive ? "already revoked" : "revoked"} agy grant ${grantId}: ${grant.path}${sync.runs.length > 0 ? ` (inFlightEffect=${sync.inFlightEffect}; runs=${sync.runs.map((r) => `${r.runId ?? "*"}:${r.inFlightEffect}`).join(",")})` : ""}\n`);
  if (sync.journalSyncPending) stderr(`[h2a trust] warning: journalSyncPending=true for grant ${grantId} (${sync.runs.filter((r) => r.error).map((r) => r.error).join("; ")})\n`);
  return 0;
}

export async function runTrustInitBaselineCommand(
  deps: TrustCliDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((s: string) => { process.stdout.write(s); });
  const stderr = deps.stderr ?? ((s: string) => { process.stderr.write(s); });
  const promptLine = deps.promptLine ?? defaultPromptLine;
  const nowMs = (deps.now ?? Date.now)();

  emitAlertsHeader(deps);
  assertOwnerTerminalAccess(deps);

  const settingsFile = agySettingsPath(env);
  const auditFile = h2aTrustAuditPath(env);
  const ts = new Date(nowMs).toISOString();

  const alreadyInitialized = hasBaselineImportInAuditSync(env);
  if (alreadyInitialized) {
    stderr(
      `[h2a trust] initial baseline already recorded in ${auditFile}; re-running init-baseline will NOT clear out-of-band alerts or approve new entries.\n`,
    );
    const confirmReplay = (
      await promptLine("Re-run init-baseline maintenance (absent-path cleanup only)? [y/N]: ")
    )
      .trim()
      .toLowerCase();
    if (confirmReplay !== "y" && confirmReplay !== "yes") {
      stderr("[h2a trust] init-baseline aborted (already initialized).\n");
      return 1;
    }
  }

  const initialSettings = readSettingsRawStrict(settingsFile);
  const configured = Array.isArray(initialSettings["trustedWorkspaces"])
    ? [...(initialSettings["trustedWorkspaces"] as string[])]
    : [];

  const validPaths: string[] = [];
  const absentPaths: string[] = [];
  const protectedPaths: string[] = [];
  for (const rawEntry of configured) {
    const resolved = resolve(rawEntry);
    if (!existsSync(resolved)) {
      absentPaths.push(rawEntry);
      continue;
    }
    let real: string;
    try {
      real = realpathSync(resolved);
    } catch {
      absentPaths.push(rawEntry);
      continue;
    }
    if (isUnsupportedTrustRoot(real, env)) {
      protectedPaths.push(rawEntry);
      continue;
    }
    validPaths.push(real);
  }

  if (!alreadyInitialized) {
    stdout(`Discovered ${configured.length} entry(ies) in ${settingsFile}:\n`);
    for (const p of validPaths) stdout(`  [valid]     ${p}\n`);
    for (const p of protectedPaths) stdout(`  [protected] ${p}\n`);
    for (const p of absentPaths) stdout(`  [absent]    ${p}\n`);
  }

  for (const prot of protectedPaths) {
    stderr(`[h2a trust] protected root (${prot}) will not be granted subtree inheritance\n`);
  }

  let removeAbsent = false;
  if (absentPaths.length > 0) {
    stdout(`Found ${absentPaths.length} absent path(s) in ${settingsFile}:\n`);
    for (const p of absentPaths) stdout(`  - ${p}\n`);
    const ans = (await promptLine("Remove these absent paths from settings.json? [y/N]: ")).trim().toLowerCase();
    removeAbsent = ans === "y" || ans === "yes";
    if (!removeAbsent) {
      stdout("[h2a trust] keeping absent paths untouched in settings.json.\n");
    }
  }

  if (!alreadyInitialized) {
    const importAns = (
      await promptLine(
        `Confirm one-time baseline audit import of ${configured.length} settings.json entry(ies) into ${auditFile}? [y/N]: `,
      )
    )
      .trim()
      .toLowerCase();
    if (importAns !== "y" && importAns !== "yes") {
      stderr("[h2a trust] baseline import cancelled; no files modified.\n");
      return 1;
    }
  }

  const importedEntries = alreadyInitialized
    ? []
    : [
        ...validPaths,
        ...protectedPaths.map((p) => safeRealpath(p) ?? resolve(p)),
        ...(removeAbsent ? [] : absentPaths.map((p) => resolve(p))),
      ];

  withTrustMutationLocksSync(deps, () => {
    const settingsObj = readSettingsRawStrict(settingsFile);
    const existingList = Array.isArray(settingsObj["trustedWorkspaces"])
      ? [...(settingsObj["trustedWorkspaces"] as string[])]
      : [];

    // Initial baseline records pre-existing settings.json entries only in the
    // audit log; it must NEVER populate or authorize entries in trust-approvals.json.
    for (const real of importedEntries) {
      const ev: TrustAuditEvent = {
        id: randomUUID(),
        timestamp: ts,
        cli: "agy",
        action: "baseline-import",
        path: real,
        scope: "exact",
        actor: "owner-tty",
        settingsWritten: false,
      };
      appendJsonlPrivate(auditFile, ev);
    }

    if (removeAbsent && absentPaths.length > 0) {
      const absentSet = new Set(absentPaths);
      backupSettingsIfPresent(settingsFile, nowMs);
      settingsObj["trustedWorkspaces"] = existingList.filter((item) => !absentSet.has(item));
      writeFileAtomicPrivate(settingsFile, `${JSON.stringify(settingsObj, null, 2)}\n`);
      for (const removed of absentPaths) {
        appendJsonlPrivate(auditFile, {
          id: randomUUID(),
          timestamp: ts,
          cli: "agy",
          action: "remove",
          path: resolve(removed),
          actor: "owner-tty",
          settingsWritten: true,
        } satisfies TrustAuditEvent);
      }
    }
  });

  stdout(
    `[h2a trust] ${alreadyInitialized ? "baseline maintenance complete" : `baseline initialized (${importedEntries.length} audited)`}` +
      `${removeAbsent ? `, ${absentPaths.length} absent removed` : absentPaths.length > 0 ? `, ${absentPaths.length} absent kept` : ""}.\n`,
  );
  return 0;
}

export async function runTrustAuditCommand(
  options: { readonly ack?: string; readonly json?: boolean } = {},
  deps: TrustCliDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((s: string) => { process.stdout.write(s); });
  const stderr = deps.stderr ?? ((s: string) => { process.stderr.write(s); });
  const nowMs = (deps.now ?? Date.now)();
  const auditFile = h2aTrustAuditPath(env);

  if (options.ack) {
    assertOwnerTerminalAccess(deps);
    const alerts = collectTrustAlertsReadOnly(env).alerts;
    const match = alerts.find((a) => a.id === options.ack);
    if (!match) {
      stderr(`[h2a trust] alert id "${options.ack}" not found among active alerts.\n`);
      return 1;
    }
    const ts = new Date(nowMs).toISOString();
    withTrustMutationLocksSync(deps, () => {
      appendJsonlPrivate(auditFile, {
        id: randomUUID(),
        timestamp: ts,
        cli: "agy",
        action: "ack",
        path: match.path ?? "",
        actor: "owner-tty",
        ackedAlertId: match.id,
      } satisfies TrustAuditEvent);
    });
    stdout(`[h2a trust] acknowledged alert ${match.id}\n`);
    return 0;
  }

  const alerts = collectTrustAlertsReadOnly(env).alerts;
  let events: TrustAuditEvent[] = [];
  if (existsSync(auditFile)) {
    const raw = readFileSync(auditFile, "utf8");
    events = raw
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as TrustAuditEvent);
  }
  if (options.json) {
    stdout(`${JSON.stringify({ alerts, events: events.slice(-50) }, null, 2)}\n`);
    return 0;
  }
  if (alerts.length === 0) {
    stdout("[h2a trust] no active trust alerts.\n");
  } else {
    stdout(`Active trust alerts (${alerts.length}):\n`);
    for (const a of alerts) stdout(`  ${formatTrustOwnerAlertLine(a)}\n`);
  }
  stdout(`Audit entries recorded: ${events.length}\n`);
  for (const ev of events.slice(-10)) {
    stdout(`  ${ev.timestamp} ${ev.action} ${ev.cli} ${ev.path}${ev.ackedAlertId ? ` (ack ${ev.ackedAlertId})` : ""}\n`);
  }
  return 0;
}

export async function runTrustPolicyCommand(action: "show" | "disable" | "enable" | "set", opts: TrustPolicySetOptions & { readonly json?: boolean } = {}, deps: TrustCliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env, stdout = deps.stdout ?? ((s: string) => { process.stdout.write(s); });
  emitAlertsHeader(deps); assertOwnerTerminalAccess(deps);
  if (action === "show") { const r = loadTrustPolicy({ env }); stdout(opts.json ? `${JSON.stringify(r, null, 2)}\n` : `enabled=${r.policy.enabled} source=${r.source} path=${r.path} profiles=${r.policy.allowedProfiles.join(",")}\n`); return 0; }
  withTrustMutationLocksSync(deps, () => { try { mutateTrustPolicy(action, opts, { env }); } catch (e) { failTrust("cli-trust-config-unreadable", e instanceof Error ? e.message : String(e)); } });
  stdout(`[h2a trust] policy ${action} applied\n`);
  return 0;
}

export function registerTrustCommand(program: Command, deps: TrustCliDeps = {}): void {
  const trust = program
    .command("trust")
    .description(
      "CLI workspace trust approvals, conductor delegations, and audit log (owner TTY, or workspace conductor via --as/--reason).",
    );

  trust
    .command("agy <dir>")
    .description("Approve or refuse agy workspace trust for <dir> (with Q2-C subtree scope unless --exact)")
    .option("--refuse", "explicitly refuse <dir> so neither exact nor parent approvals cover it")
    .option("--exact", "approve only <dir> instead of its internal subdirectories")
    .action(async (dir: string, opts: { refuse?: boolean; exact?: boolean }) => {
      try {
        process.exitCode = await runTrustAgyCommand(dir, opts, deps);
      } catch (err) {
        process.stderr.write(`[h2a trust] ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 1;
      }
    });

  for (const cli of ["muse", "codex"] as const) {
    trust
      .command(`${cli} <dir>`)
      .description(
        `Approve or refuse ${cli} workspace trust for <dir> (exact scope only; owner TTY + retype, or conductor via --as/--reason)`,
      )
      .option("--refuse", "explicitly refuse <dir> (owner only; sticky until owner re-approval)")
      .option("--exact", "no-op: T0 approvals are always exact-directory scope")
      .option("--as <instance>", "conductor instance requesting approval (conductor flow only)")
      .option("--reason <text>", "why this workspace is trusted (conductor flow only, required)")
      .option("--root <path>", "h2a store root override (conductor flow only; defaults to H2A_ROOT)")
      .action(
        async (
          dir: string,
          opts: { refuse?: boolean; exact?: boolean; as?: string; reason?: string; root?: string },
        ) => {
          try {
            const run = cli === "muse" ? runTrustMuseCommand : runTrustCodexCommand;
            process.exitCode = await run(
              dir,
              { refuse: opts.refuse, exact: opts.exact, asInstance: opts.as, reason: opts.reason, rootFlag: opts.root },
              deps,
            );
          } catch (err) {
            process.stderr.write(`[h2a trust] ${err instanceof Error ? err.message : String(err)}\n`);
            process.exitCode = 1;
          }
        },
      );
  }

  for (const verb of ["grant-conductor", "revoke-conductor"] as const) {
    trust.command(`${verb} <instanceOrWorkspace> [workspaceDir]`)
      .description(verb === "grant-conductor"
        ? "Deprecated: refuses; delegate with `h2a trust <profile> <workspace> --as <instance> --reason <text>` or the MCP `h2a_trust` grant"
        : "Deny alias: record a legacy conductor-delegation withdrawal (owner terminal); prefer `h2a trust revoke <grantId>`")
      .option("--name <name>", "stable conductor name, scoped to the workspace")
      .action(async (first: string, second: string | undefined, opts: { name?: string }) => {
        try {
          if ((opts.name === undefined) === (second === undefined)) {
            throw new Error(`usage: h2a trust ${verb} <instance> <workspace> or --name <name> <workspace>`);
          }
          process.exitCode = await runTrustGrantConductorCommand(opts.name ?? first, second ?? first,
            { revoke: verb === "revoke-conductor", name: opts.name !== undefined }, deps);
        } catch (err) {
          process.stderr.write(`[h2a trust] ${err instanceof Error ? err.message : String(err)}\n`);
          process.exitCode = 1;
        }
      });
  }

  const runVerb = (fn: () => Promise<number>) => fn().then((code) => { process.exitCode = code; }, (err) => { process.stderr.write(`[h2a trust] ${err instanceof Error ? err.message : String(err)}\n`); process.exitCode = 1; });
  trust.command("list").description("List ledger trust grants (five profiles; active by default)")
    .option("--profile <profile>", "only this profile").option("--prefix <dir>", "only grants under <dir>")
    .option("--all", "include expired, stale and revoked grants").option("--json", "output JSON")
    .action((opts: { profile?: string; prefix?: string; all?: boolean; json?: boolean }) => runVerb(() => runTrustListCommand(opts, deps)));
  trust.command("revoke <grantId>").description("Revoke a ledger trust grant (owner TTY); the agy grant leaves no native trust behind")
    .option("--reason <text>", "why the grant is revoked")
    .action((grantId: string, opts: { reason?: string }) => runVerb(() => runTrustRevokeCommand(grantId, opts, deps)));

  trust
    .command("init-baseline")
    .description("Import existing settings.json trustedWorkspaces into the owner audit baseline")
    .action(async () => {
      try {
        process.exitCode = await runTrustInitBaselineCommand(deps);
      } catch (err) {
        process.stderr.write(`[h2a trust] ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 1;
      }
    });

  trust
    .command("audit")
    .description("Show active out-of-band trust alerts and audit history, or acknowledge an alert")
    .option("--ack <id>", "acknowledge an active out-of-band alert id (owner terminal only)")
    .option("--json", "output JSON summary")
    .action(async (opts: { ack?: string; json?: boolean }) => {
      try {
        process.exitCode = await runTrustAuditCommand(opts, deps);
      } catch (err) {
        process.stderr.write(`[h2a trust] ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 1;
      }
    });

  const pol = trust.command("policy").description("Inspect or update owner-level trust policy and kill switch");
  const runPol = (a: "show" | "disable" | "enable" | "set", o: Record<string, unknown> = {}) =>
    runTrustPolicyCommand(a, o, deps).then((c) => { process.exitCode = c; }, (e) => { process.stderr.write(`[h2a trust] ${e instanceof Error ? e.message : String(e)}\n`); process.exitCode = 1; });
  pol.command("show").option("--json", "output JSON").action((o) => runPol("show", o));
  pol.command("disable").action(() => runPol("disable"));
  pol.command("enable").action(() => runPol("enable"));
  pol.command("set").option("--profiles <list>").option("--deny-profile <p...>").option("--deny-conductor <id...>")
    .option("--allow-conductor <id...>").option("--deny-path <p...>").option("--default-ttl <sec>").option("--max-ttl <sec>").option("--reset")
    .action((o) => runPol("set", o));
}
