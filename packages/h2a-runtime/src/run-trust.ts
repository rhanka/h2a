import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import {
  agySettingsPath, appendJsonlPrivate, canonicalizeWorkspacePath, codexConfigLockPath, codexConfigPath,
  h2aTrustApprovalsPath, h2aTrustAuditPath, isPathUnderPrefix, isUnsupportedTrustRoot, museTrustConfigPath,
  museTrustLockPath, OnboardingLaunchError, safeRealpath, writeFileAtomicPrivate, type TrustAuditEvent,
} from "./onboarding-core.js";
import { coerceCliProfileName } from "./profiles.js";
import {
  buildCodexTrustContent, buildMuseTrustContent, claudeProject, nativeTrustPath, parseCodexTrustSync,
  readApprovalsMutable, readNativeTrustFile, vibeTrustLists, withTrustFileMutationLocksSync,
  withTrustMutationLocksSync, writeTrustConfigVerifiedSync, type TrustCliDeps,
} from "./trust-cli.js";

export type RunTrustProfile = "agy" | "muse" | "codex" | "claude" | "vibe";
export interface RunTrustResult { readonly profile: RunTrustProfile; readonly path: string; readonly file: string; readonly changed: boolean; }
export interface RunTrustOptions { readonly startLockPath?: string; readonly flockCandidates?: readonly string[]; readonly now?: () => number; }

const TRUST_PROFILES: ReadonlySet<string> = new Set<RunTrustProfile>(["agy", "muse", "codex", "claude", "vibe"]);
function failUnreadable(message: string): never {
  throw new OnboardingLaunchError({ code: "cli-trust-config-unreadable", phase: "onboarding", message, retrySafe: true });
}
const samePath = (a: string, realDir: string): boolean => (safeRealpath(a) ?? resolve(a)) === realDir;

function parseObject(raw: string, file: string): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { failUnreadable(`invalid JSON in trust config ${file}`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) failUnreadable(`trust config ${file} must be a JSON object`);
  return parsed as Record<string, unknown>;
}

/** Strict agy refusal: a refused root covers itself and every descendant; any unreadable approvals file fails closed. */
function agyIsRefused(env: Readonly<Record<string, string | undefined>>, realDir: string): boolean {
  const approvalsPath = h2aTrustApprovalsPath(env);
  if (readNativeTrustFile(approvalsPath) === undefined) return false;
  try {
    return readApprovalsMutable(approvalsPath).agy.refused.some((entry) => isPathUnderPrefix(realDir, safeRealpath(entry) ?? resolve(entry)));
  } catch (error) {
    if (error instanceof OnboardingLaunchError) throw error;
    failUnreadable(`invalid trust approvals ${approvalsPath}`);
  }
}

function trustFileFor(profile: RunTrustProfile, env: Readonly<Record<string, string | undefined>>): string {
  if (profile === "agy") return agySettingsPath(env);
  if (profile === "muse") return museTrustConfigPath(env);
  if (profile === "codex") return codexConfigPath(env);
  return nativeTrustPath(profile, env as NodeJS.ProcessEnv);
}

function nextTrustContent(
  profile: RunTrustProfile, file: string, raw: string | undefined, realDir: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (profile === "agy") {
    if (agyIsRefused(env, realDir)) return undefined;
    const obj = raw === undefined ? {} : parseObject(raw, file);
    const existing = obj["trustedWorkspaces"];
    if (existing !== undefined && (!Array.isArray(existing) || !existing.every((x): x is string => typeof x === "string"))) {
      failUnreadable(`${file} trustedWorkspaces must be string[]`);
    }
    const list = (existing as string[] | undefined) ?? [];
    return list.some((entry) => samePath(entry, realDir)) ? undefined : `${JSON.stringify({ ...obj, trustedWorkspaces: [...list, realDir] }, null, 2)}\n`;
  }
  if (profile === "muse") {
    const obj = raw === undefined ? {} : parseObject(raw, file);
    if (raw !== undefined && obj["schema_version"] !== 1) failUnreadable(`${file} schema_version must be 1`);
    const projects = obj["projects"];
    if (projects !== undefined && (!projects || typeof projects !== "object" || Array.isArray(projects))) failUnreadable(`${file} projects must be an object`);
    const entry = (projects as Record<string, unknown> | undefined)?.[realDir];
    const decision = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>)["decision"] : undefined;
    return decision === "untrusted" || decision === "trusted" ? undefined : buildMuseTrustContent(obj, realDir, "trusted");
  }
  if (profile === "codex") {
    const text = raw ?? "";
    const section = parseCodexTrustSync(text, realDir);
    if (section.headerCount === 1 && section.trustLevelLines.length === 1 && (section.value === "untrusted" || section.value === "trusted")) return undefined;
    return buildCodexTrustContent(text, raw !== undefined, section, realDir, "trusted");
  }
  if (profile === "claude") {
    let parsed: ReturnType<typeof claudeProject>;
    try { parsed = claudeProject(raw, realDir); } catch { failUnreadable(`invalid Claude trust config ${file}`); }
    const { config, projects, project } = parsed;
    if (project.hasTrustDialogAccepted === false || project.hasTrustDialogAccepted === true) return undefined;
    return `${JSON.stringify({ ...config, projects: { ...projects, [realDir]: { ...project, hasTrustDialogAccepted: true } } }, null, 2)}\n`;
  }
  let lists: ReturnType<typeof vibeTrustLists>;
  try { lists = vibeTrustLists(raw); } catch { failUnreadable(`invalid Vibe trust config ${file}`); }
  if (lists.untrusted.some((p) => samePath(p, realDir)) || lists.trusted.some((p) => samePath(p, realDir))) return undefined;
  return `trusted = ${JSON.stringify([...lists.trusted, realDir])}\nuntrusted = ${JSON.stringify(lists.untrusted)}\n`;
}

function failNotTrusted(profile: RunTrustProfile, realDir: string): never {
  throw new OnboardingLaunchError({
    code: "cli-workspace-not-trusted", phase: "onboarding",
    message: `${profile} does not trust workspace ${realDir}`,
    hint: `run \`h2a trust ${profile} ${realDir}\`, then retry`,
    retrySafe: true,
  });
}

/**
 * Refuse a headless launch whose folder the launched CLI itself would refuse,
 * with the one typed refusal the run handler reports. Only a headless Muse
 * launch is enforced: with no terminal to answer its trust prompt, Muse
 * refuses a folder that was never trusted or is recorded `untrusted`, and
 * the run dies with no output and no report. Every other launch returns
 * unread — an interactive or background-PTY Muse keeps its own consent
 * flow, AGY is already refused by its own preflight, and the other profiles'
 * headless CLIs run in an untrusted folder — so this assertion never adds a
 * refusal the launched CLI would not make itself. Never writes trust;
 * registration stays with `ensureRunWorkspaceTrustSync`.
 */
export function assertRunWorkspaceTrustedSync(
  profile: string, dir: string, env: Readonly<Record<string, string | undefined>> = process.env,
  opts: { readonly headless?: boolean } = {},
): void {
  if (opts.headless !== true) return;
  if (coerceCliProfileName(profile) !== "muse") return;
  const realDir = canonicalizeWorkspacePath(dir);
  if (isUnsupportedTrustRoot(realDir, env)) return;
  const file = museTrustConfigPath(env);
  const raw = readNativeTrustFile(file);
  if (raw === undefined) failNotTrusted("muse", realDir);
  const obj = parseObject(raw, file);
  if (obj["schema_version"] !== 1) failUnreadable(`${file} schema_version must be 1`);
  const projects = obj["projects"];
  if (projects !== undefined && (!projects || typeof projects !== "object" || Array.isArray(projects))) failUnreadable(`${file} projects must be an object`);
  const entry = (projects as Record<string, unknown> | undefined)?.[realDir];
  const decision = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>)["decision"] : undefined;
  if (decision !== "trusted") failNotTrusted("muse", realDir);
}

/** Register `dir` as trusted in the launched CLI's native trust file, under the trust locks, preserving all other keys. */
export function ensureRunWorkspaceTrustSync(
  profile: string, dir: string, env: Readonly<Record<string, string | undefined>> = process.env, opts: RunTrustOptions = {},
): RunTrustResult | undefined {
  const canonical = coerceCliProfileName(profile);
  if (!canonical || !TRUST_PROFILES.has(canonical)) return undefined;
  const realDir = canonicalizeWorkspacePath(dir);
  if (isUnsupportedTrustRoot(realDir, env)) return undefined;
  const target = canonical as RunTrustProfile;
  const file = trustFileFor(target, env);
  const nowMs = (opts.now ?? Date.now)();
  const deps: TrustCliDeps = {
    env,
    ...(opts.startLockPath ? { startLockPath: opts.startLockPath } : {}),
    ...(opts.flockCandidates ? { flockCandidates: opts.flockCandidates } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  };
  const mutate = (): RunTrustResult => {
    const raw = readNativeTrustFile(file);
    const next = nextTrustContent(target, file, raw, realDir, env);
    if (next === undefined) return { profile: target, path: realDir, file, changed: false };
    writeTrustConfigVerifiedSync(file, raw, next, nowMs);
    if (target === "agy") {
      // Record the settings write h2a just made in its own trust trail (the
      // exact-approve shape `h2a trust agy` writes), still under the mutation
      // locks, so the audit does not flag h2a's own write as out-of-band.
      // Pre-existing settings entries are left alone: changed=false above
      // records nothing, and those stay auditable as out-of-band.
      const approvalsFile = h2aTrustApprovalsPath(env);
      const approvals = readApprovalsMutable(approvalsFile);
      approvals.agy.subtrees = approvals.agy.subtrees.filter((entry) => !samePath(entry, realDir));
      if (!approvals.agy.exact.some((entry) => samePath(entry, realDir))) approvals.agy.exact.push(realDir);
      writeFileAtomicPrivate(approvalsFile, `${JSON.stringify(approvals, null, 2)}\n`);
      const ev: TrustAuditEvent = {
        id: randomUUID(), timestamp: new Date(nowMs).toISOString(), cli: "agy", action: "approve",
        path: realDir, scope: "exact", actor: "h2a-run", settingsWritten: true,
      };
      appendJsonlPrivate(h2aTrustAuditPath(env), ev);
    }
    return { profile: target, path: realDir, file, changed: true };
  };
  if (target === "agy") return withTrustMutationLocksSync(deps, mutate);
  const lockPath = target === "muse" ? museTrustLockPath(env) : target === "codex" ? codexConfigLockPath(env)
    : join(dirname(file), `.${basename(file).replace(/^\./, "")}.lock`);
  return withTrustFileMutationLocksSync(deps, lockPath, mutate);
}
