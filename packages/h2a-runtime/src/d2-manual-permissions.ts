import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { profileUsesLlmMeshGateway } from "./protocol-local.js";

/** D2 manual-permission enforcement for proxied Claude Code sessions (#783):
 * force manual approval in argv, and fail every proxied launch/resume whose
 * EFFECTIVE configuration (user/project/local layers under the command-line
 * payload) or final structured argv auto-authorizes anything. */
export const D2_MANUAL_SETTINGS = '{"permissions":{"defaultMode":"default","disableAutoMode":"disable"},"useAutoModeDuringPlan":false,"sandbox":{"autoAllowBashIfSandboxed":false}}';
export const D2_MANUAL_ARGS: readonly string[] = ["--permission-mode", "default", "--settings", D2_MANUAL_SETTINGS];
export function isD2ProxiedClaude(profile: string, mode: "gateway" | "direct"): boolean {
  return profileUsesLlmMeshGateway(profile) && mode === "gateway";
}
type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | undefined => v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : undefined;
const fail = (m: string): never => { throw new Error(`D2 manual permissions: ${m}`); };
const badAllow = (v: unknown): boolean => !Array.isArray(v) || v.some((e) => typeof e !== "string");

function assertPermissionHooks(settings: Rec): void {
  const hooks = rec(settings.hooks);
  for (const event of ["PreToolUse", "PermissionRequest"]) {
    const entries = hooks?.[event];
    if (entries !== undefined && (!Array.isArray(entries) || entries.length > 0)) fail(`unverifiable ${event} permission hook`);
  }
}
function assertSettingsObject(s: Rec): void {
  assertPermissionHooks(s);
  const p = rec(s.permissions);
  if (s.permissions !== undefined && !p) fail("unverifiable permissions settings");
  if (p?.defaultMode !== undefined && p.defaultMode !== "default") fail("conflicting permissions.defaultMode");
  if (p?.disableAutoMode !== undefined && p.disableAutoMode !== "disable") fail("conflicting permissions.disableAutoMode");
  if (s.useAutoModeDuringPlan !== undefined && s.useAutoModeDuringPlan !== false) fail("conflicting useAutoModeDuringPlan");
  const allow = Array.isArray(p?.allow) ? p.allow : undefined;
  if (p?.allow !== undefined && !allow) fail("unverifiable permissions.allow");
  if (allow && allow.length > 0) fail("permissions.allow auto-authorizes actions; manual approval required");
}
function assertSettings(value: string): void {
  let parsed: unknown;
  try { parsed = JSON.parse(value) as unknown; } catch { return fail("unverifiable --settings (JSON required)"); }
  const s = rec(parsed);
  if (!s) return fail("unverifiable --settings (JSON object required)");
  assertSettingsObject(s);
}
function flagValue(args: readonly string[], i: number, flag: string): string | undefined {
  const t = args[i]!;
  return t === flag ? args[i + 1] : t.startsWith(`${flag}=`) ? t.slice(flag.length + 1) : undefined;
}
const AUTO_FLAGS = ["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--allowedTools", "--allowed-tools"];
export function assertManualArgv(args: readonly string[], requireEnforced = false): void {
  let enforced = false;
  let settingsEnforced = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (t === "--") break;
    const auto = AUTO_FLAGS.find((f) => t === f || t.startsWith(`${f}=`));
    if (auto) fail(`auto-approval flag refused (${auto})`);
    const mode = flagValue(args, i, "--permission-mode");
    if (mode !== undefined && mode !== "default") fail("conflicting --permission-mode");
    if (mode === "default") enforced = true;
    const settings = flagValue(args, i, "--settings");
    if (settings !== undefined) assertSettings(settings);
    if (settings === D2_MANUAL_SETTINGS) settingsEnforced = true;
  }
  if (requireEnforced && (!enforced || !settingsEnforced)) fail("enforcement missing");
}
function readSettingsLayer(path: string): Rec | undefined {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return fail(`unverifiable settings file ${path}`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text) as unknown; } catch { return fail(`unverifiable settings file ${path}`); }
  const s = rec(parsed);
  if (!s) return fail(`unverifiable settings file ${path} (JSON object required)`);
  assertPermissionHooks(s);
  const p = rec(s.permissions);
  if (s.permissions !== undefined && !p) return fail(`unverifiable permissions settings in ${path}`);
  if (p?.allow !== undefined && badAllow(p.allow)) return fail(`unverifiable permissions.allow in ${path}`);
  return s;
}
export function assertEffectiveManualPermissions(cwd: string, opts: { home?: string; configDir?: string } = {}): void {
  const configDir = opts.configDir || process.env.CLAUDE_CONFIG_DIR?.trim() || join(opts.home ?? homedir(), ".claude");
  let eff: Rec = {};
  let perms: Rec = {};
  const allow: string[] = [];
  for (const path of [join(configDir, "settings.json"), join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")]) {
    const s = readSettingsLayer(path);
    if (!s) continue;
    eff = { ...eff, ...s };
    const p = rec(s.permissions) ?? {};
    perms = { ...perms, ...p };
    if (Array.isArray(p.allow)) allow.push(...(p.allow as string[]));
  }
  // The command-line payload outranks file scalars; allow arrays merge, so the union stands.
  assertSettingsObject({ ...eff, useAutoModeDuringPlan: false, permissions: { ...perms, defaultMode: "default", disableAutoMode: "disable", allow } });
}
/** Full pre-launch gate: final structured argv + effective settings. */
export function assertManualLaunch(args: readonly string[], cwd?: string): void {
  assertManualArgv(args, true);
  assertEffectiveManualPermissions(cwd ?? process.cwd());
}
/** Render structured argv as one shell command (retype only); no re-parsing, ever. */
export function quoteArgvForShell(argv: readonly string[]): string {
  return argv.map((t) => `'${t.replace(/'/g, "'\\''")}'`).join(" ");
}
