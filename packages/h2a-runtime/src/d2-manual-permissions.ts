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
type LayerScope = "argv" | "local" | "managed" | "remote";
type LayerCtx = { layer: string; path: string; scope: LayerScope };
export type EffectiveManualPermissionsOptions = {
  home?: string;
  configDir?: string;
  managedDir?: string;
  hooksDisabled?: boolean;
};
const rec = (v: unknown): Rec | undefined => v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : undefined;
const fail = (m: string): never => { throw new Error(`D2 manual permissions: ${m}`); };
const failAt = (ctx: LayerCtx, reason: string, remediation: string): never =>
  fail(`${reason} (layer: ${ctx.layer}, file: ${ctx.path}). Remediation: ${remediation}`);

function assertPermissionHooks(settings: Rec, ctx: LayerCtx): void {
  const hooks = rec(settings.hooks);
  for (const event of ["PreToolUse", "PermissionRequest"]) {
    const entries = hooks?.[event];
    if (entries !== undefined && (!Array.isArray(entries) || entries.length > 0)) {
      const action = ctx.scope === "local"
        ? `remove hooks.${event}, launch with --settings containing "disableAllHooks": true, or run direct`
        : ctx.scope === "argv"
          ? `remove hooks.${event} from --settings or run direct`
          : `remove hooks.${event} from managed policy or run direct`;
      failAt(ctx, `unverifiable ${event} permission hook`, action);
    }
  }
}
function assertSettingsObject(s: Rec, ctx: LayerCtx, opts: { overridden?: boolean; allowHooks?: boolean } = {}): void {
  const hooks = rec(s.hooks);
  if (s.hooks !== undefined && !hooks) failAt(ctx, "unverifiable hooks settings", "set hooks to a JSON object (or remove hooks) or run direct");
  if (!opts.allowHooks) assertPermissionHooks(s, ctx);
  const p = rec(s.permissions);
  if (s.permissions !== undefined && !p) failAt(ctx, "unverifiable permissions settings", "set permissions to a JSON object (or remove permissions) or run direct");
  if (p?.allow !== undefined && (!Array.isArray(p.allow) || p.allow.length)) failAt(ctx, "permissions.allow must be empty", "remove permissions.allow entries or run direct");
  if (rec(s.env)?.ANTHROPIC_BASE_URL !== undefined) failAt(ctx, "settings can override the gateway and its managed policy", "remove env.ANTHROPIC_BASE_URL or run direct");
  if (opts.overridden) return;
  const sandbox = rec(s.sandbox);
  if (s.sandbox !== undefined && !sandbox) failAt(ctx, "unverifiable sandbox settings", "set sandbox to a JSON object (or remove sandbox) or run direct");
  for (const [key, actual, required] of [
    ["permissions.defaultMode", p?.defaultMode, "default"],
    ["permissions.disableAutoMode", p?.disableAutoMode, "disable"],
    ["useAutoModeDuringPlan", s.useAutoModeDuringPlan, false],
    ["sandbox.autoAllowBashIfSandboxed", sandbox?.autoAllowBashIfSandboxed, false],
    ["disableAllHooks", s.disableAllHooks, true],
  ] as const) {
    if (actual !== undefined && actual !== required) failAt(ctx, `conflicting ${key}`, `set ${key} to ${JSON.stringify(required)} (or remove it) or run direct`);
  }
}
function parseSettings(text: string, ctx: LayerCtx): Rec {
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { return failAt(ctx, "unverifiable settings JSON", "fix the JSON object syntax or run direct"); }
  return rec(parsed) ?? failAt(ctx, "unverifiable settings JSON", "fix the JSON object syntax or run direct");
}
function flagValue(args: readonly string[], i: number, flag: string): string | undefined {
  const t = args[i]!;
  return t === flag ? args[i + 1] : t.startsWith(`${flag}=`) ? t.slice(flag.length + 1) : undefined;
}
const AUTO_FLAGS = ["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--allowedTools", "--allowed-tools"];
const ARGV_CTX: LayerCtx = { layer: "cli --settings", path: "argv", scope: "argv" };
export function assertManualArgv(args: readonly string[], requireEnforced = false): void {
  let enforced = false;
  let settingsEnforced = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (t === "--") break;
    const auto = AUTO_FLAGS.find((f) => t === f || t.startsWith(`${f}=`));
    if (auto) failAt(ARGV_CTX, `auto-approval flag refused (${auto})`, `remove ${auto} from launch arguments or run direct`);
    if ((t === "--permission-mode" || t === "--settings") && i + 1 >= args.length) {
      failAt(ARGV_CTX, `dangling ${t} flag`, `pass a value after ${t} (or remove it) or run direct`);
    }
    const mode = flagValue(args, i, "--permission-mode");
    if (mode !== undefined) {
      if (mode !== "default") failAt(ARGV_CTX, "conflicting --permission-mode", "pass --permission-mode default or run direct");
      enforced = true;
      if (t === "--permission-mode") i++;
      continue;
    }
    const settings = flagValue(args, i, "--settings");
    if (settings !== undefined) {
      assertSettingsObject(parseSettings(settings, ARGV_CTX), ARGV_CTX, { overridden: false, allowHooks: false });
      settingsEnforced = settings === D2_MANUAL_SETTINGS;
      if (t === "--settings") i++;
    }
  }
  if (requireEnforced && (!enforced || !settingsEnforced)) {
    failAt(ARGV_CTX, "enforcement missing", 'pass --permission-mode default and --settings with "disableAllHooks": true (D2_MANUAL_SETTINGS) or run direct');
  }
}
function assertSettingsLayer(ctx: LayerCtx, hooksDisabled: boolean): void {
  let text: string;
  try { text = readFileSync(ctx.path, "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    return failAt(ctx, "unverifiable settings file", "make the settings file readable (or remove it) or run direct");
  }
  if (ctx.scope === "remote") failAt(ctx, "unverifiable remote managed policy", "remove remote-settings.json or run direct");
  const s = parseSettings(text, ctx);
  // Managed settings outrank CLI settings, and managed hooks can survive a CLI disable.
  if (ctx.scope === "managed") {
    if (s.policyHelper !== undefined || s.forceRemoteSettingsRefresh === true) {
      failAt(ctx, "unverifiable dynamic managed policy", "remove policyHelper and forceRemoteSettingsRefresh from managed policy or run direct");
    }
    const plugins = rec(s.enabledPlugins);
    if (s.disableAllHooks !== true && (s.allowManagedHooksOnly === true
      || (s.hooks !== undefined && Object.keys(rec(s.hooks) ?? { invalid: true }).length)
      || (s.enabledPlugins !== undefined && (!plugins || Object.values(plugins).some((value) => value !== false))))) {
      failAt(ctx, "managed policy can enable hooks", 'remove managed hooks, allowManagedHooksOnly, and enabledPlugins (or set "disableAllHooks": true without permission hooks) or run direct');
    }
  }
  const local = ctx.scope === "local";
  assertSettingsObject(s, ctx, { overridden: local, allowHooks: local && hooksDisabled });
}
function managedDropIns(dir: string): string[] {
  try { return readdirSync(dir).filter((name) => name.endsWith(".json")).sort(); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    return failAt({ layer: "managed drop-in", path: dir, scope: "managed" }, "unverifiable managed policy directory", "make managed-settings.d readable or run direct");
  }
}
function mainCheckout(cwd: string): string {
  const result = spawnSync("git", ["worktree", "list", "--porcelain", "-z"], {
    cwd, encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "C" },
  });
  if (result.status === 128 && result.stderr.startsWith("fatal: not a git repository")) return cwd;
  const first = result.stdout?.split("\0", 1)[0];
  if (result.status !== 0 || !first?.startsWith("worktree ")) {
    return failAt({ layer: "checkout local", path: cwd, scope: "local" }, "unverifiable checkout root", "ensure git can inspect the checkout worktree or run direct");
  }
  return first.slice("worktree ".length);
}
export function assertEffectiveManualPermissions(cwd: string, opts: EffectiveManualPermissionsOptions = {}): void {
  const configDir = opts.configDir || process.env.CLAUDE_CONFIG_DIR?.trim() || join(opts.home ?? homedir(), ".claude");
  if (process.platform !== "linux" || /microsoft/i.test(release())) {
    failAt({ layer: "platform managed", path: process.platform, scope: "managed" }, "unverifiable platform-managed policy", "run on native Linux so /etc/claude-code can be verified, or run direct");
  }
  const hooksDisabled = opts.hooksDisabled === true;
  const managedDir = opts.managedDir ?? "/etc/claude-code";
  assertSettingsLayer({ layer: "remote managed", path: join(configDir, "remote-settings.json"), scope: "remote" }, hooksDisabled);
  assertSettingsLayer({ layer: "managed", path: join(managedDir, "managed-settings.json"), scope: "managed" }, hooksDisabled);
  const dropIns = join(managedDir, "managed-settings.d");
  for (const name of managedDropIns(dropIns)) assertSettingsLayer({ layer: "managed drop-in", path: join(dropIns, name), scope: "managed" }, hooksDisabled);
  assertSettingsLayer({ layer: "user", path: join(configDir, "settings.json"), scope: "local" }, hooksDisabled);
  assertSettingsLayer({ layer: "project", path: join(cwd, ".claude", "settings.json"), scope: "local" }, hooksDisabled);
  assertSettingsLayer({ layer: "project local", path: join(cwd, ".claude", "settings.local.json"), scope: "local" }, hooksDisabled);
  const checkout = mainCheckout(cwd);
  if (checkout !== cwd) assertSettingsLayer({ layer: "checkout local", path: join(checkout, ".claude", "settings.local.json"), scope: "local" }, hooksDisabled);
}
export function assertManualLaunch(
  args: readonly string[],
  cwd?: string,
  opts?: Omit<EffectiveManualPermissionsOptions, "hooksDisabled">,
): void {
  assertManualArgv(args, true);
  assertEffectiveManualPermissions(cwd ?? process.cwd(), { ...opts, hooksDisabled: true });
}
/** Render structured argv as one shell command (retype only); no re-parsing, ever. */
export function quoteArgvForShell(argv: readonly string[]): string {
  return argv.map((t) => `'${t.replace(/'/g, "'\\''")}'`).join(" ");
}
