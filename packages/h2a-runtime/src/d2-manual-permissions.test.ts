import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAgentLaunchArgs } from "./agent-launch-args.js";
import {
  assertEffectiveManualPermissions,
  assertManualArgv,
  assertManualLaunch,
  D2_MANUAL_ARGS,
  D2_MANUAL_SETTINGS,
  isD2ProxiedClaude,
  quoteArgvForShell,
} from "./d2-manual-permissions.js";
import { localResumeArgs, localStartArgs } from "./index.js";

// Scratch in the sandbox-writable temp dir, like classifier-guard.test
// (the confined test sandbox mounts src read-only, so no in-package scratch).
let scratch = "";
let proj = "";
let configDir = "";
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "h2a-d2-manual-"));
  proj = join(scratch, "proj");
  configDir = join(scratch, "config");
  mkdirSync(join(proj, ".claude"), { recursive: true });
  mkdirSync(configDir, { recursive: true });
  vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = "";
});
function writeLayer(path: string, value: unknown): void {
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}
const userSettings = () => join(configDir, "settings.json");
const projectSettings = () => join(proj, ".claude", "settings.json");
const localSettings = () => join(proj, ".claude", "settings.local.json");

describe("T8: manual permissions at launch and resume (R4, B1, B2)", () => {
  it("fresh and resumed proxied Claude argv enforce manual permissions", () => {
    expect(JSON.parse(D2_MANUAL_SETTINGS)).toEqual({
      permissions: { defaultMode: "default", disableAutoMode: "disable" },
      sandbox: { autoAllowBashIfSandboxed: false },
      useAutoModeDuringPlan: false,
      disableAllHooks: true,
    });
    expect(isD2ProxiedClaude("claude", "gateway")).toBe(true);
    expect(isD2ProxiedClaude("claude-code", "gateway")).toBe(true);
    expect(isD2ProxiedClaude("claude", "direct")).toBe(false);
    expect(isD2ProxiedClaude("codex", "gateway")).toBe(false);
    const fresh = buildAgentLaunchArgs({ profile: "claude", prompt: "go", gatewayProxied: true, cwd: proj });
    expect(fresh[fresh.indexOf("--permission-mode") + 1]).toBe("default");
    expect(fresh).toContain(D2_MANUAL_SETTINGS);
    const resumed = buildAgentLaunchArgs({ profile: "claude", resumeId: "conv-1", gatewayProxied: true, cwd: proj });
    expect(resumed).toContain("--permission-mode");
    expect(resumed).toContain(D2_MANUAL_SETTINGS);
    expect(localResumeArgs("claude", "conv-1", { manual: true, cwd: proj })).toEqual([
      "--resume", "conv-1", ...D2_MANUAL_ARGS,
    ]);
    expect(localStartArgs("claude", { manual: true, cwd: proj })).toEqual([...D2_MANUAL_ARGS]);
    // Direct (non-proxied) launches are untouched.
    expect(buildAgentLaunchArgs({ profile: "claude", prompt: "go" })).not.toContain("--permission-mode");
    expect(localResumeArgs("claude", "conv-1", {})).not.toContain("--permission-mode");
    expect(() => assertManualArgv(fresh, true)).not.toThrow();
  });

  it("refuses proxied launches when managed permission policy conflicts or cannot be read", () => {
    const managedDir = join(scratch, "managed");
    mkdirSync(join(managedDir, "managed-settings.d"), { recursive: true });
    const base = join(managedDir, "managed-settings.json");
    const dropIn = join(managedDir, "managed-settings.d", "10-policy.json");
    const check = () => assertEffectiveManualPermissions(proj, { managedDir });
    writeLayer(base, { permissions: { defaultMode: "default", allow: [] } });
    expect(check).not.toThrow();
    for (const policy of [
      { permissions: { defaultMode: "acceptEdits" } },
      { permissions: { disableAutoMode: "allow" } },
      { permissions: { allow: ["Bash"] } },
      { useAutoModeDuringPlan: true },
      { sandbox: { autoAllowBashIfSandboxed: true } },
      "{invalid JSON",
    ]) {
      writeLayer(dropIn, policy);
      expect(check).toThrow(/D2 manual permissions/);
    }
    writeLayer(join(configDir, "remote-settings.json"), { permissions: { defaultMode: "auto" } });
    rmSync(dropIn);
    expect(check).toThrow(/unverifiable.*managed/);
  });

  it("refuses managed policy that can re-enable hooks, including force-enabled plugins", () => {
    const managedDir = join(scratch, "managed");
    mkdirSync(managedDir);
    const base = join(managedDir, "managed-settings.json");
    const check = () => assertEffectiveManualPermissions(proj, { managedDir });
    for (const policy of [
      { disableAllHooks: false },
      { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "true" }] }] } },
      { enabledPlugins: { "example@managed": true } },
    ]) {
      writeLayer(base, policy);
      expect(check).toThrow(/hook/i);
      writeLayer(base, { ...policy, disableAllHooks: true });
      expect(check).not.toThrow();
    }
  });

  it("conflicting argv permission configurations fail closed, including auto-allow forms", () => {
    for (const bad of [
      ["--permission-mode", "bypassPermissions"],
      ["--permission-mode", "acceptEdits"],
      ["--permission-mode=bypassPermissions"],
      ["--dangerously-skip-permissions"],
      ["--allow-dangerously-skip-permissions"],
      ["--allowedTools", "Bash"],
      ["--allowed-tools=Bash,Edit"],
      ["--settings", JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } })],
      ["--settings", JSON.stringify({ permissions: { disableAutoMode: "allow" } })],
      ["--settings", JSON.stringify({ useAutoModeDuringPlan: true })],
      ["--settings", JSON.stringify({ disableAllHooks: false })],
      ["--settings", JSON.stringify({ permissions: { allow: ["Bash"] } })],
      ["--settings", JSON.stringify({ permissions: { allow: "Bash" } })],
      ["--settings", "settings.json"],
    ]) {
      expect(() => assertManualArgv(bad), bad.join(" ")).toThrow();
    }
    expect(() => assertManualArgv(["--settings", JSON.stringify({ permissions: { allow: [] } })])).not.toThrow();
    expect(() => assertManualArgv(["--model", "x"], true)).toThrow();
    expect(() => assertManualArgv(["--", ...D2_MANUAL_ARGS], true)).toThrow();
    expect(() => assertManualArgv(["--permission-mode", "default", D2_MANUAL_SETTINGS], true)).toThrow();
    expect(() => assertManualArgv([...D2_MANUAL_ARGS, "--settings", "{}"], true)).toThrow(/enforcement missing/);
  });

  it("B1: effective settings merge user/project/local layers; any auto-allow fails closed", () => {
    expect(() => assertEffectiveManualPermissions(proj)).not.toThrow();
    // permissions.allow in ANY layer auto-authorizes: arrays merge across
    // layers, so a later empty allow never clears an earlier entry.
    for (const layer of [userSettings(), projectSettings(), localSettings()]) {
      writeLayer(layer, { permissions: { allow: ["Bash"] } });
      expect(() => assertEffectiveManualPermissions(proj), layer).toThrow(/allow/);
      rmSync(layer);
    }
    writeLayer(userSettings(), { permissions: { allow: ["Read"] } });
    writeLayer(localSettings(), { permissions: { allow: [] } });
    expect(() => assertEffectiveManualPermissions(proj)).toThrow(/allow/);
    rmSync(userSettings());
    // Scalar conflicts in files are overridden by the launch payload
    // (command-line settings rank above every file layer), so the
    // EFFECTIVE values are the manual ones and the launch may proceed.
    writeLayer(localSettings(), {
      permissions: { defaultMode: "bypassPermissions", disableAutoMode: "allow" },
      useAutoModeDuringPlan: true,
    });
    expect(() => assertEffectiveManualPermissions(proj)).not.toThrow();
    // Unverifiable layers fail closed.
    writeLayer(localSettings(), "{not json");
    expect(() => assertEffectiveManualPermissions(proj)).toThrow();
    writeLayer(localSettings(), { permissions: "opaque" });
    expect(() => assertEffectiveManualPermissions(proj)).toThrow();
    writeLayer(localSettings(), { permissions: { allow: "Bash" } });
    expect(() => assertEffectiveManualPermissions(proj)).toThrow();
  });

  it("B1: builders verify effective permissions at launch/resume, before any argv is handed out", () => {
    writeLayer(localSettings(), { permissions: { allow: ["Bash"] } });
    expect(() => buildAgentLaunchArgs({ profile: "claude", prompt: "go", gatewayProxied: true, cwd: proj })).toThrow(/allow/);
    expect(() => localStartArgs("claude", { manual: true, cwd: proj })).toThrow(/allow/);
    expect(() => localResumeArgs("claude", "conv-1", { manual: true, cwd: proj })).toThrow(/allow/);
    // The user layer is part of the effective configuration too.
    rmSync(localSettings());
    writeLayer(userSettings(), { permissions: { allow: ["Edit"] } });
    expect(() => localStartArgs("claude", { manual: true, cwd: proj })).toThrow(/allow/);
    // Non-proxied builders never consult the layers.
    expect(() => localStartArgs("claude", { cwd: proj })).not.toThrow();
  });

  it("B1: direct assertEffectiveManualPermissions stays fail-closed on hooks across user, project, project local, and checkout local", () => {
    const preTool = { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "true" }] }] } };
    const permReq = { hooks: { PermissionRequest: [{ hooks: [{ type: "command", command: "true" }] }] } };
    const expectHookError = (fn: () => void, event: string, layer: string, file: string) => {
      expect(fn).toThrowError(
        new Error(
          `D2 manual permissions: unverifiable ${event} permission hook (layer: ${layer}, file: ${file}). Remediation: remove hooks.${event}, launch with --settings containing "disableAllHooks": true, or run direct`,
        ),
      );
    };

    writeLayer(userSettings(), permReq);
    writeLayer(localSettings(), { hooks: { PermissionRequest: [] } });
    expectHookError(() => assertEffectiveManualPermissions(proj), "PermissionRequest", "user", userSettings());
    rmSync(userSettings());
    rmSync(localSettings());

    for (const [layer, file, payload, event] of [
      ["user", userSettings(), preTool, "PreToolUse"],
      ["project", projectSettings(), permReq, "PermissionRequest"],
      ["project local", localSettings(), preTool, "PreToolUse"],
    ] as const) {
      writeLayer(file, payload);
      expectHookError(() => assertEffectiveManualPermissions(proj), event, layer, file);
      rmSync(file);
    }

    execFileSync("git", ["init", "--quiet", proj]);
    const subdir = join(proj, "subdirectory");
    mkdirSync(subdir);
    writeLayer(localSettings(), permReq);
    expectHookError(() => assertEffectiveManualPermissions(subdir), "PermissionRequest", "checkout local", localSettings());
  });

  it("921: user PreToolUse hook is accepted by proxied launch builders when D2 disables all hooks", () => {
    const hookEntry = [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }];
    for (const payload of [
      { hooks: { PreToolUse: hookEntry } },
      { hooks: { PreToolUse: hookEntry }, disableAllHooks: false },
    ]) {
      writeLayer(userSettings(), payload);
      expect(buildAgentLaunchArgs({ profile: "claude", prompt: "go", gatewayProxied: true, cwd: proj })).toEqual([
        ...D2_MANUAL_ARGS,
      ]);
      expect(localStartArgs("claude", { manual: true, cwd: proj })).toEqual([...D2_MANUAL_ARGS]);
      expect(localResumeArgs("claude", "conv-1", { manual: true, cwd: proj })).toEqual([
        "--resume", "conv-1", ...D2_MANUAL_ARGS,
      ]);
    }
  });

  it("921: project, project local, and checkout local permission hooks pass assertManualLaunch", () => {
    const preTool = { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "true" }] }] } };
    const permReq = { hooks: { PermissionRequest: [{ hooks: [{ type: "command", command: "true" }] }] } };

    for (const [file, payload] of [
      [projectSettings(), preTool],
      [projectSettings(), permReq],
      [localSettings(), preTool],
      [localSettings(), permReq],
    ] as const) {
      writeLayer(file, payload);
      expect(() => assertManualLaunch(D2_MANUAL_ARGS, proj)).not.toThrow();
      rmSync(file);
    }

    execFileSync("git", ["init", "--quiet", proj]);
    const subdir = join(proj, "subdirectory");
    mkdirSync(subdir);
    for (const payload of [preTool, permReq]) {
      writeLayer(localSettings(), payload);
      expect(() => assertManualLaunch(D2_MANUAL_ARGS, subdir)).not.toThrow();
    }
  });

  it("921: non-hook guards remain intact in user layer even when launch disables hooks", () => {
    const hookEntry = [{ hooks: [{ type: "command", command: "true" }] }];
    const cases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      [
        { hooks: { PreToolUse: hookEntry }, permissions: { allow: ["Bash"] } },
        `D2 manual permissions: permissions.allow must be empty (layer: user, file: ${userSettings()}). Remediation: remove permissions.allow entries or run direct`,
      ],
      [
        { hooks: { PreToolUse: hookEntry }, env: { ANTHROPIC_BASE_URL: "https://example.invalid" } },
        `D2 manual permissions: settings can override the gateway and its managed policy (layer: user, file: ${userSettings()}). Remediation: remove env.ANTHROPIC_BASE_URL or run direct`,
      ],
      [
        { hooks: "opaque" },
        `D2 manual permissions: unverifiable hooks settings (layer: user, file: ${userSettings()}). Remediation: set hooks to a JSON object (or remove hooks) or run direct`,
      ],
    ];
    for (const [payload, expected] of cases) {
      writeLayer(userSettings(), payload);
      expect(() => assertManualLaunch(D2_MANUAL_ARGS, proj)).toThrowError(new Error(expected));
    }
  });

  it("921: managed, managed drop-in, remote, and dynamic policies still refuse under assertManualLaunch", () => {
    const managedDir = join(scratch, "managed");
    mkdirSync(join(managedDir, "managed-settings.d"), { recursive: true });
    const base = join(managedDir, "managed-settings.json");
    const dropIn = join(managedDir, "managed-settings.d", "10-hooks.json");
    const remote = join(configDir, "remote-settings.json");
    const hookEntry = [{ hooks: [{ type: "command", command: "true" }] }];

    // A user hook is present, yet higher-precedence managed/remote refusals must never weaken.
    writeLayer(userSettings(), { hooks: { PreToolUse: hookEntry } });
    const launch = () => assertManualLaunch(D2_MANUAL_ARGS, proj, { managedDir });

    const managedCases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      [
        { hooks: { PreToolUse: hookEntry } },
        `D2 manual permissions: managed policy can enable hooks (layer: managed, file: ${base}). Remediation: remove managed hooks, allowManagedHooksOnly, and enabledPlugins (or set "disableAllHooks": true without permission hooks) or run direct`,
      ],
      [
        { hooks: { PreToolUse: hookEntry }, disableAllHooks: true },
        `D2 manual permissions: unverifiable PreToolUse permission hook (layer: managed, file: ${base}). Remediation: remove hooks.PreToolUse from managed policy or run direct`,
      ],
      [
        { allowManagedHooksOnly: true },
        `D2 manual permissions: managed policy can enable hooks (layer: managed, file: ${base}). Remediation: remove managed hooks, allowManagedHooksOnly, and enabledPlugins (or set "disableAllHooks": true without permission hooks) or run direct`,
      ],
      [
        { disableAllHooks: false },
        `D2 manual permissions: conflicting disableAllHooks (layer: managed, file: ${base}). Remediation: set disableAllHooks to true (or remove it) or run direct`,
      ],
      [
        { policyHelper: "/usr/local/bin/policy-example" },
        `D2 manual permissions: unverifiable dynamic managed policy (layer: managed, file: ${base}). Remediation: remove policyHelper and forceRemoteSettingsRefresh from managed policy or run direct`,
      ],
      [
        { forceRemoteSettingsRefresh: true },
        `D2 manual permissions: unverifiable dynamic managed policy (layer: managed, file: ${base}). Remediation: remove policyHelper and forceRemoteSettingsRefresh from managed policy or run direct`,
      ],
      [
        { enabledPlugins: { "example@managed": true } },
        `D2 manual permissions: managed policy can enable hooks (layer: managed, file: ${base}). Remediation: remove managed hooks, allowManagedHooksOnly, and enabledPlugins (or set "disableAllHooks": true without permission hooks) or run direct`,
      ],
    ];
    for (const [policy, expected] of managedCases) {
      writeLayer(base, policy);
      expect(launch).toThrowError(new Error(expected));
    }

    writeLayer(base, { disableAllHooks: true });
    const dropInCases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      [
        { hooks: { PermissionRequest: hookEntry } },
        `D2 manual permissions: managed policy can enable hooks (layer: managed drop-in, file: ${dropIn}). Remediation: remove managed hooks, allowManagedHooksOnly, and enabledPlugins (or set "disableAllHooks": true without permission hooks) or run direct`,
      ],
      [
        { hooks: { PermissionRequest: hookEntry }, disableAllHooks: true },
        `D2 manual permissions: unverifiable PermissionRequest permission hook (layer: managed drop-in, file: ${dropIn}). Remediation: remove hooks.PermissionRequest from managed policy or run direct`,
      ],
      [
        { policyHelper: "/usr/local/bin/policy-example" },
        `D2 manual permissions: unverifiable dynamic managed policy (layer: managed drop-in, file: ${dropIn}). Remediation: remove policyHelper and forceRemoteSettingsRefresh from managed policy or run direct`,
      ],
    ];
    for (const [policy, expected] of dropInCases) {
      writeLayer(dropIn, policy);
      expect(launch).toThrowError(new Error(expected));
    }
    rmSync(dropIn);
    expect(launch).not.toThrow();

    writeLayer(remote, { permissions: { defaultMode: "default" } });
    expect(launch).toThrowError(
      new Error(
        `D2 manual permissions: unverifiable remote managed policy (layer: remote managed, file: ${remote}). Remediation: remove remote-settings.json or run direct`,
      ),
    );
  });

  it("921: CLI --settings permission hooks and dangling flags refuse with cli --settings layer and remediation", () => {
    expect(() => assertManualArgv(["--settings", '{"hooks":{"PreToolUse":[{}]}}', ...D2_MANUAL_ARGS], true)).toThrowError(
      new Error(
        "D2 manual permissions: unverifiable PreToolUse permission hook (layer: cli --settings, file: argv). Remediation: remove hooks.PreToolUse from --settings or run direct",
      ),
    );
    expect(() => assertManualArgv([...D2_MANUAL_ARGS, "--settings"], true)).toThrowError(
      new Error(
        "D2 manual permissions: dangling --settings flag (layer: cli --settings, file: argv). Remediation: pass a value after --settings (or remove it) or run direct",
      ),
    );
    expect(() => assertManualArgv([...D2_MANUAL_ARGS, "--permission-mode"], true)).toThrowError(
      new Error(
        "D2 manual permissions: dangling --permission-mode flag (layer: cli --settings, file: argv). Remediation: pass a value after --permission-mode (or remove it) or run direct",
      ),
    );
  });

  it("B1: launch from a subdirectory checks the checkout-root local settings", () => {
    execFileSync("git", ["init", "--quiet", proj]);
    const subdir = join(proj, "subdirectory");
    mkdirSync(subdir);
    writeLayer(localSettings(), { permissions: { allow: ["Bash"] } });
    expect(() => localStartArgs("claude", { manual: true, cwd: subdir })).toThrow(/allow/);
  });

  it("B2: the retype launch config is built structurally from argv, never parsed from text", () => {
    const argv = ["claude", "--resume", "conv-1", ...D2_MANUAL_ARGS];
    expect(() => assertManualArgv(argv.slice(1), true)).not.toThrow();
    // The settings JSON (spaces, quotes) stays exactly one shell token.
    expect(quoteArgvForShell(argv)).toBe(
      `'claude' '--resume' 'conv-1' '--permission-mode' 'default' '--settings' '${D2_MANUAL_SETTINGS}'`,
    );
    expect(quoteArgvForShell(["a'b"])).toBe(`'a'\\''b'`);
    // A textual smuggle inside one token is still just a value, never a flag:
    // structural validation sees the real flag positions only.
    expect(() => assertManualArgv(["--resume", "x --permission-mode bypassPermissions", ...D2_MANUAL_ARGS], true)).not.toThrow();
    expect(() => assertManualArgv(["--resume", "conv-1", "--permission-mode", "bypassPermissions"])).toThrow();
  });
});
