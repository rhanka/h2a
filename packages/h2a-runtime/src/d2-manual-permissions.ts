import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { homedir, release } from "node:os";
import { join } from "node:path";
import { profileUsesLlmMeshGateway } from "./protocol-local.js";

/** D2 applies manual approval and disables hooks for proxied Claude Code sessions. */
export const D2_MANUAL_SETTINGS = '{"permissions":{"defaultMode":"default","disableAutoMode":"disable"},"useAutoModeDuringPlan":false,"sandbox":{"autoAllowBashIfSandboxed":false},"disableAllHooks":true}';
export const D2_MANUAL_ARGS: readonly string[] = ["--permission-mode", "default", "--settings", D2_MANUAL_SETTINGS];
export function isD2ProxiedClaude(profile: string, mode: "gateway" | "direct"): boolean {
  return profileUsesLlmMeshGateway(profile) && mode === "gateway";
}
type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | undefined => v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : undefined;
const fail = (m: string): never => { throw new Error(`D2 manual permissions: ${m}`); };

function assertPermissionHooks(settings: Rec): void {
  const hooks = rec(settings.hooks);
  for (const event of ["PreToolUse", "PermissionRequest"]) {
    const entries = hooks?.[event];
    if (entries !== undefined && (!Array.isArray(entries) || entries.length > 0)) fail(`unverifiable ${event} permission hook`);
  }
}
function assertSettingsObject(s: Rec, overridden = false): void {
  assertPermissionHooks(s);
  const p = rec(s.permissions);
  if (s.permissions !== undefined && !p) fail("unverifiable permissions settings");
  if (p?.allow !== undefined && (!Array.isArray(p.allow) || p.allow.length)) fail("permissions.allow must be empty");
  if (rec(s.env)?.ANTHROPIC_BASE_URL !== undefined) fail("settings can override the gateway and its managed policy");
  if (overridden) return;
  const sandbox = rec(s.sandbox);
  if (s.sandbox !== undefined && !sandbox) fail("unverifiable sandbox settings");
  for (const [key, actual, required] of [
    ["permissions.defaultMode", p?.defaultMode, "default"],
    ["permissions.disableAutoMode", p?.disableAutoMode, "disable"],
    ["useAutoModeDuringPlan", s.useAutoModeDuringPlan, false],
    ["sandbox.autoAllowBashIfSandboxed", sandbox?.autoAllowBashIfSandboxed, false],
    ["disableAllHooks", s.disableAllHooks, true],
  ]) {
    if (actual !== undefined && actual !== required) fail(`conflicting ${key}`);
  }
}
function parseSettings(text: string, source: string): Rec {
  try { return rec(JSON.parse(text)) ?? fail(`unverifiable ${source}`); }
  catch { return fail(`unverifiable ${source}`); }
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
    if (settings !== undefined) assertSettingsObject(parseSettings(settings, "--settings"));
    if (settings !== undefined) settingsEnforced = settings === D2_MANUAL_SETTINGS;
  }
  if (requireEnforced && (!enforced || !settingsEnforced)) fail("enforcement missing");
}
function assertSettingsLayer(path: string, scope: "local" | "managed" | "remote" = "local"): void {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    return fail(`unverifiable settings file ${path}`);
  }
  if (scope === "remote") fail(`unverifiable remote managed policy ${path}`);
  const s = parseSettings(text, `settings file ${path}`);
  // Managed settings outrank CLI settings, and managed hooks can survive a CLI disable.
  if (scope === "managed") {
    if (s.policyHelper !== undefined || s.forceRemoteSettingsRefresh === true) fail("unverifiable dynamic managed policy");
    const plugins = rec(s.enabledPlugins);
    if (s.disableAllHooks !== true && (s.allowManagedHooksOnly === true
      || (s.hooks !== undefined && Object.keys(rec(s.hooks) ?? { invalid: true }).length)
      || (s.enabledPlugins !== undefined && (!plugins || Object.values(plugins).some((value) => value !== false))))) {
      fail("managed policy can enable hooks");
    }
  }
  assertSettingsObject(s, scope === "local");
}
function managedDropIns(dir: string): string[] {
  try { return readdirSync(dir).filter((name) => name.endsWith(".json")); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    return fail(`unverifiable managed policy directory ${dir}`);
  }
}
function mainCheckout(cwd: string): string {
  const result = spawnSync("git", ["worktree", "list", "--porcelain", "-z"], {
    cwd, encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "C" },
  });
  if (result.status === 128 && result.stderr.startsWith("fatal: not a git repository")) return cwd;
  const first = result.stdout?.split("\0", 1)[0];
  if (result.status !== 0 || !first?.startsWith("worktree ")) return fail("unverifiable checkout root");
  return first.slice("worktree ".length);
}
export function assertEffectiveManualPermissions(cwd: string, opts: { home?: string; configDir?: string; managedDir?: string } = {}): void {
  const configDir = opts.configDir || process.env.CLAUDE_CONFIG_DIR?.trim() || join(opts.home ?? homedir(), ".claude");
  if (process.platform !== "linux" || /microsoft/i.test(release())) fail("unverifiable platform-managed policy");
  const managedDir = opts.managedDir ?? "/etc/claude-code";
  assertSettingsLayer(join(configDir, "remote-settings.json"), "remote");
  assertSettingsLayer(join(managedDir, "managed-settings.json"), "managed");
  const dropIns = join(managedDir, "managed-settings.d");
  for (const name of managedDropIns(dropIns)) assertSettingsLayer(join(dropIns, name), "managed");
  assertSettingsLayer(join(configDir, "settings.json"));
  assertSettingsLayer(join(cwd, ".claude", "settings.json"));
  for (const root of new Set([cwd, mainCheckout(cwd)])) {
    assertSettingsLayer(join(root, ".claude", "settings.local.json"));
  }
}
export function assertManualLaunch(args: readonly string[], cwd?: string): void {
  assertManualArgv(args, true);
  assertEffectiveManualPermissions(cwd ?? process.cwd());
}
/** Render structured argv as one shell command (retype only); no re-parsing, ever. */
export function quoteArgvForShell(argv: readonly string[]): string {
  return argv.map((t) => `'${t.replace(/'/g, "'\\''")}'`).join(" ");
}
