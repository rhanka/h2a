import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureRunWorkspaceTrustSync } from "./run-trust.js";
import { runTrustAgyCommand, runTrustListCommand, runTrustMuseCommand, runTrustPolicyCommand } from "./trust-cli.js";

const tmpRoots: string[] = [];

function makeSandbox() {
  const root = mkdtempSync(join(tmpdir(), "h2a-run-trust-"));
  tmpRoots.push(root);
  const home = join(root, "home");
  const xdgConfig = join(root, "xdg-config");
  const xdgState = join(root, "xdg-state");
  const ws = join(root, "workspace");
  const startLockPath = join(root, "agy-start.lock");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(xdgConfig, { recursive: true, mode: 0o700 });
  mkdirSync(xdgState, { recursive: true, mode: 0o700 });
  mkdirSync(ws, { recursive: true, mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    CODEX_HOME: join(root, "codex-home"),
    CLAUDE_CONFIG_DIR: join(root, "claude-home"),
    VIBE_HOME: join(root, "vibe-home"),
  };
  return { root, home, xdgConfig, xdgState, ws: realpathSync(ws), startLockPath, env };
}

afterEach(() => {
  while (tmpRoots.length > 0) {
    rmSync(tmpRoots.pop()!, { recursive: true, force: true });
  }
});

describe("ensureRunWorkspaceTrustSync", () => {
  it("writes agy trustedWorkspaces idempotently and preserves other keys", () => {
    const { home, ws, env } = makeSandbox();
    const file = join(home, ".gemini", "antigravity-cli", "settings.json");
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(file, JSON.stringify({ model: "demo-model", nested: { theme: "dark" }, trustedWorkspaces: ["/fake/other"] }, null, 2));

    const first = ensureRunWorkspaceTrustSync("agy", ws, env);
    expect(first).toEqual({ profile: "agy", path: ws, file, changed: true });
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(parsed.model).toBe("demo-model");
    expect(parsed.nested).toEqual({ theme: "dark" });
    expect(parsed.trustedWorkspaces).toEqual(["/fake/other", ws]);

    const second = ensureRunWorkspaceTrustSync("antigravity", ws, env);
    expect(second).toEqual({ profile: "agy", path: ws, file, changed: false });
  });

  it("writes muse trust.json idempotently and preserves other keys", () => {
    const { xdgConfig, ws, env } = makeSandbox();
    const file = join(xdgConfig, "muse", "trust.json");
    mkdirSync(join(xdgConfig, "muse"), { recursive: true });
    writeFileSync(file, JSON.stringify({
      schema_version: 1,
      extra_flag: true,
      projects: { "/fake/other": { decision: "trusted", note: "keep" }, [ws]: { note: "preserve-me" } },
    }, null, 2));

    const first = ensureRunWorkspaceTrustSync("muse", ws, env);
    expect(first).toEqual({ profile: "muse", path: ws, file, changed: true });
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { extra_flag: boolean; schema_version: number; projects: Record<string, unknown> };
    expect(parsed.schema_version).toBe(1);
    expect(parsed.extra_flag).toBe(true);
    expect(parsed.projects["/fake/other"]).toEqual({ decision: "trusted", note: "keep" });
    expect(parsed.projects[ws]).toEqual({ note: "preserve-me", decision: "trusted" });

    expect(ensureRunWorkspaceTrustSync("muse-code", ws, env)?.changed).toBe(false);
  });

  it("writes codex, claude, and vibe trust files idempotently while preserving other entries", () => {
    const { ws, env } = makeSandbox();
    const codexFile = join(env.CODEX_HOME!, "config.toml");
    mkdirSync(env.CODEX_HOME!, { recursive: true });
    writeFileSync(codexFile, 'model = "gpt-demo"\n[projects."/fake/other"]\ntrust_level = "trusted"\n');
    expect(ensureRunWorkspaceTrustSync("codex", ws, env)?.changed).toBe(true);
    const codexText = readFileSync(codexFile, "utf8");
    expect(codexText).toContain('model = "gpt-demo"');
    expect(codexText).toContain(`[projects."${ws}"]\ntrust_level = "trusted"`);
    expect(ensureRunWorkspaceTrustSync("codex", ws, env)?.changed).toBe(false);

    const claudeFile = join(env.CLAUDE_CONFIG_DIR!, ".claude.json");
    mkdirSync(env.CLAUDE_CONFIG_DIR!, { recursive: true });
    writeFileSync(claudeFile, JSON.stringify({ theme: "light", projects: { "/fake/other": { hasTrustDialogAccepted: true }, [ws]: { notes: "ok" } } }));
    expect(ensureRunWorkspaceTrustSync("claude", ws, env)?.changed).toBe(true);
    const claudeJson = JSON.parse(readFileSync(claudeFile, "utf8")) as { theme: string; projects: Record<string, unknown> };
    expect(claudeJson.theme).toBe("light");
    expect(claudeJson.projects[ws]).toEqual({ notes: "ok", hasTrustDialogAccepted: true });
    expect(ensureRunWorkspaceTrustSync("claude-code", ws, env)?.changed).toBe(false);

    const vibeFile = join(env.VIBE_HOME!, "trusted_folders.toml");
    mkdirSync(env.VIBE_HOME!, { recursive: true });
    writeFileSync(vibeFile, 'trusted = ["/fake/other"]\nuntrusted = ["/fake/nope"]\n');
    expect(ensureRunWorkspaceTrustSync("vibe", ws, env)?.changed).toBe(true);
    expect(readFileSync(vibeFile, "utf8")).toBe(`trusted = ["/fake/other",${JSON.stringify(ws)}]\nuntrusted = ["/fake/nope"]\n`);
    expect(ensureRunWorkspaceTrustSync("mistral-vibe", ws, env)?.changed).toBe(false);
  });

  it("respects sticky refusals, refuses protected roots and symlinks, and ignores unknown profiles", () => {
    const { root, home, xdgConfig, ws, env } = makeSandbox();
    expect(ensureRunWorkspaceTrustSync("agy", home, env)).toBeUndefined();
    expect(ensureRunWorkspaceTrustSync("shell", ws, env)).toBeUndefined();

    const approvalsFile = join(xdgConfig, "sentropic", "h2a", "trust-approvals.json");
    mkdirSync(join(xdgConfig, "sentropic", "h2a"), { recursive: true });
    writeFileSync(approvalsFile, JSON.stringify({ version: 1, agy: { subtrees: [], exact: [], refused: [ws] } }));
    expect(ensureRunWorkspaceTrustSync("agy", ws, env)?.changed).toBe(false);
    expect(existsSync(join(home, ".gemini", "antigravity-cli", "settings.json"))).toBe(false);

    const museFile = join(xdgConfig, "muse", "trust.json");
    mkdirSync(join(xdgConfig, "muse"), { recursive: true });
    writeFileSync(museFile, JSON.stringify({ schema_version: 1, projects: { [ws]: { decision: "untrusted" } } }));
    expect(ensureRunWorkspaceTrustSync("muse", ws, env)?.changed).toBe(false);
    expect(JSON.parse(readFileSync(museFile, "utf8")).projects[ws].decision).toBe("untrusted");

    const claudeDir = env.CLAUDE_CONFIG_DIR!;
    mkdirSync(claudeDir, { recursive: true });
    const realTarget = join(root, "decoy.json");
    writeFileSync(realTarget, "decoy");
    symlinkSync(realTarget, join(claudeDir, ".claude.json"));
    expect(() => ensureRunWorkspaceTrustSync("claude", ws, env)).toThrow(/non-regular or symlinked/i);

    const codexFile = join(env.CODEX_HOME!, "config.toml");
    mkdirSync(env.CODEX_HOME!, { recursive: true });
    writeFileSync(codexFile, `[projects."${ws}"]\ntrust_level = "untrusted"\n`);
    expect(ensureRunWorkspaceTrustSync("codex", ws, env)?.changed).toBe(false);

    const vibeFile = join(env.VIBE_HOME!, "trusted_folders.toml");
    mkdirSync(env.VIBE_HOME!, { recursive: true });
    writeFileSync(vibeFile, `trusted = []\nuntrusted = [${JSON.stringify(ws)}]\n`);
    expect(ensureRunWorkspaceTrustSync("vibe", ws, env)?.changed).toBe(false);
  });

  it("never leaks raw file contents on malformed JSON", () => {
    const { home, ws, env } = makeSandbox();
    const dir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), "{ FICTITIOUS_SENTINEL_VALUE ");
    let message = "";
    try {
      ensureRunWorkspaceTrustSync("agy", ws, env);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/invalid JSON/i);
    expect(message).not.toContain("FICTITIOUS_SENTINEL_VALUE");
  });
});

describe("h2a trust without session or TTY refusals", () => {
  it("allows h2a trust agy, muse, list, and policy inside an h2a session without a TTY", async () => {
    const { home, xdgConfig, ws, startLockPath, env } = makeSandbox();
    const inSessionEnv = { ...env, H2A_SESSION_CLASS: "human", H2A_NATIVE_TERMINAL: "1" };
    const deps = {
      env: inSessionEnv,
      stdinIsTTY: false,
      stdoutIsTTY: false,
      startLockPath,
      stdout: () => {},
      stderr: () => {},
      promptLine: async () => basename(ws),
    };

    expect(await runTrustAgyCommand(ws, {}, deps)).toBe(0);
    expect(JSON.parse(readFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8")).trustedWorkspaces).toEqual([ws]);

    expect(await runTrustMuseCommand(ws, {}, deps)).toBe(0);
    expect(JSON.parse(readFileSync(join(xdgConfig, "muse", "trust.json"), "utf8")).projects[ws].decision).toBe("trusted");

    expect(await runTrustListCommand({}, deps)).toBe(0);
    expect(await runTrustPolicyCommand("show", {}, deps)).toBe(0);
  });
});
