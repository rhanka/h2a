import { existsSync, lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { withFileLock } from "./file-lock.js";
import {
  agySettingsPath, canonicalizeWorkspacePath, codexConfigPath, h2aTrustApprovalsPath,
  isUnsupportedTrustRoot, museTrustConfigPath, OnboardingLaunchError, safeRealpath, writeFileAtomicPrivate,
} from "./onboarding-core.js";
import { coerceCliProfileName } from "./profiles.js";
import { buildCodexTrustContent, buildMuseTrustContent, claudeProject, nativeTrustPath, parseCodexTrustSync, vibeTrustLists } from "./trust-cli.js";

export type RunTrustProfile = "agy" | "muse" | "codex" | "claude" | "vibe";
export interface RunTrustResult { readonly profile: RunTrustProfile; readonly path: string; readonly file: string; readonly changed: boolean; }

const TRUST_PROFILES: ReadonlySet<string> = new Set<RunTrustProfile>(["agy", "muse", "codex", "claude", "vibe"]);
function failUnreadable(message: string): never {
  throw new OnboardingLaunchError({ code: "cli-trust-config-unreadable", phase: "onboarding", message, retrySafe: true });
}
const samePath = (a: string, realDir: string): boolean => (safeRealpath(a) ?? resolve(a)) === realDir;

function readRegularFile(file: string): string | undefined {
  let st;
  try { st = lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    failUnreadable(`cannot inspect trust config ${file}: ${(error as Error).message}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) failUnreadable(`refusing non-regular or symlinked trust config ${file}`);
  try { return readFileSync(file, "utf8"); } catch (error) { failUnreadable(`cannot read trust config ${file}: ${(error as Error).message}`); }
}

function parseObject(raw: string, file: string): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { failUnreadable(`invalid JSON in trust config ${file}`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) failUnreadable(`trust config ${file} must be a JSON object`);
  return parsed as Record<string, unknown>;
}

function agyIsRefused(env: Readonly<Record<string, string | undefined>>, realDir: string): boolean {
  const approvalsPath = h2aTrustApprovalsPath(env);
  if (!existsSync(approvalsPath)) return false;
  try {
    const raw = readRegularFile(approvalsPath);
    const refused = raw ? (parseObject(raw, approvalsPath)["agy"] as { refused?: unknown } | undefined)?.refused : undefined;
    return Array.isArray(refused) && refused.some((entry) => typeof entry === "string" && samePath(entry, realDir));
  } catch { return false; }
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
    if (section.headerCount === 1 && section.trustLevelLines.length === 1) {
      if (section.value === "untrusted" || section.value === "trusted") return undefined;
    } else if (section.headerCount > 0) return undefined;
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

/** Register `dir` as trusted in the launched CLI's native trust file, atomically, preserving all other keys. */
export function ensureRunWorkspaceTrustSync(
  profile: string, dir: string, env: Readonly<Record<string, string | undefined>> = process.env,
): RunTrustResult | undefined {
  const canonical = coerceCliProfileName(profile);
  if (!canonical || !TRUST_PROFILES.has(canonical)) return undefined;
  const realDir = canonicalizeWorkspacePath(dir);
  if (isUnsupportedTrustRoot(realDir, env)) return undefined;
  const target = canonical as RunTrustProfile;
  const file = trustFileFor(target, env);
  return withFileLock(file, () => {
    const next = nextTrustContent(target, file, readRegularFile(file), realDir, env);
    if (next === undefined) return { profile: target, path: realDir, file, changed: false };
    writeFileAtomicPrivate(file, next);
    return { profile: target, path: realDir, file, changed: true };
  });
}
