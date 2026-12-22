import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectTrustAlertsReadOnly } from "./onboarding-core.js";
import { assertRunWorkspaceTrustedSync, ensureRunWorkspaceTrustSync } from "./run-trust.js";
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
    const { home, ws, startLockPath, env } = makeSandbox();
    const opts = { startLockPath };
    const file = join(home, ".gemini", "antigravity-cli", "settings.json");
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(file, JSON.stringify({ model: "demo-model", nested: { theme: "dark" }, trustedWorkspaces: ["/fake/other"] }, null, 2));

    const first = ensureRunWorkspaceTrustSync("agy", ws, env, opts);
    expect(first).toEqual({ profile: "agy", path: ws, file, changed: true });
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(parsed.model).toBe("demo-model");
    expect(parsed.nested).toEqual({ theme: "dark" });
    expect(parsed.trustedWorkspaces).toEqual(["/fake/other", ws]);

    const second = ensureRunWorkspaceTrustSync("antigravity", ws, env, opts);
    expect(second).toEqual({ profile: "agy", path: ws, file, changed: false });
  });

  it("records an agy settings write in approvals and audit so it is not flagged out-of-band", () => {
    const { root, home, xdgConfig, xdgState, ws, startLockPath, env } = makeSandbox();
    const opts = { startLockPath };
    const approvalsFile = join(xdgConfig, "sentropic", "h2a", "trust-approvals.json");
    const auditFile = join(xdgState, "h2a", "trust-audit.jsonl");

    expect(ensureRunWorkspaceTrustSync("agy", ws, env, opts)?.changed).toBe(true);
    expect(JSON.parse(readFileSync(approvalsFile, "utf8")).agy.exact).toEqual([ws]);
    const events = readFileSync(auditFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      cli: "agy", action: "approve", path: ws, scope: "exact", actor: "h2a-run", settingsWritten: true,
    });
    expect(collectTrustAlertsReadOnly(env).alerts).toEqual([]);

    expect(ensureRunWorkspaceTrustSync("agy", ws, env, opts)?.changed).toBe(false);
    expect(readFileSync(auditFile, "utf8").trim().split("\n")).toHaveLength(1);

    // A pre-existing settings entry h2a did not write stays out-of-band:
    // ensuring it records nothing and the audit still flags it.
    const ws2Dir = join(root, "workspace-oob");
    mkdirSync(ws2Dir, { recursive: true });
    const ws2 = realpathSync(ws2Dir);
    const settingsFile = join(home, ".gemini", "antigravity-cli", "settings.json");
    writeFileSync(settingsFile, JSON.stringify({ trustedWorkspaces: [ws, ws2] }, null, 2));
    expect(ensureRunWorkspaceTrustSync("agy", ws2, env, opts)?.changed).toBe(false);
    expect(JSON.parse(readFileSync(approvalsFile, "utf8")).agy.exact).toEqual([ws]);
    expect(collectTrustAlertsReadOnly(env).alerts).toMatchObject([
      { kind: "out-of-band-trust", cli: "agy", path: ws2 },
    ]);
  });

  it("writes muse trust.json idempotently and preserves other keys", () => {
    const { xdgConfig, ws, startLockPath, env } = makeSandbox();
    const opts = { startLockPath };
    const file = join(xdgConfig, "muse", "trust.json");
    mkdirSync(join(xdgConfig, "muse"), { recursive: true });
    writeFileSync(file, JSON.stringify({
      schema_version: 1,
      extra_flag: true,
      projects: { "/fake/other": { decision: "trusted", note: "keep" }, [ws]: { note: "preserve-me" } },
    }, null, 2));

    const first = ensureRunWorkspaceTrustSync("muse", ws, env, opts);
    expect(first).toEqual({ profile: "muse", path: ws, file, changed: true });
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { extra_flag: boolean; schema_version: number; projects: Record<string, unknown> };
    expect(parsed.schema_version).toBe(1);
    expect(parsed.extra_flag).toBe(true);
    expect(parsed.projects["/fake/other"]).toEqual({ decision: "trusted", note: "keep" });
    expect(parsed.projects[ws]).toEqual({ note: "preserve-me", decision: "trusted" });

    expect(ensureRunWorkspaceTrustSync("muse-code", ws, env, opts)?.changed).toBe(false);
  });

  it("writes codex, claude, and vibe trust files idempotently while preserving other entries", () => {
    const { ws, startLockPath, env } = makeSandbox();
    const opts = { startLockPath };
    const codexFile = join(env.CODEX_HOME!, "config.toml");
    mkdirSync(env.CODEX_HOME!, { recursive: true });
    writeFileSync(codexFile, 'model = "gpt-demo"\n[projects."/fake/other"]\ntrust_level = "trusted"\n');
    expect(ensureRunWorkspaceTrustSync("codex", ws, env, opts)?.changed).toBe(true);
    const codexText = readFileSync(codexFile, "utf8");
    expect(codexText).toContain('model = "gpt-demo"');
    expect(codexText).toContain(`[projects."${ws}"]\ntrust_level = "trusted"`);
    expect(ensureRunWorkspaceTrustSync("codex", ws, env, opts)?.changed).toBe(false);

    const claudeFile = join(env.CLAUDE_CONFIG_DIR!, ".claude.json");
    mkdirSync(env.CLAUDE_CONFIG_DIR!, { recursive: true });
    writeFileSync(claudeFile, JSON.stringify({ theme: "light", projects: { "/fake/other": { hasTrustDialogAccepted: true }, [ws]: { notes: "ok" } } }));
    expect(ensureRunWorkspaceTrustSync("claude", ws, env, opts)?.changed).toBe(true);
    const claudeJson = JSON.parse(readFileSync(claudeFile, "utf8")) as { theme: string; projects: Record<string, unknown> };
    expect(claudeJson.theme).toBe("light");
    expect(claudeJson.projects[ws]).toEqual({ notes: "ok", hasTrustDialogAccepted: true });
    expect(ensureRunWorkspaceTrustSync("claude-code", ws, env, opts)?.changed).toBe(false);

    const vibeFile = join(env.VIBE_HOME!, "trusted_folders.toml");
    mkdirSync(env.VIBE_HOME!, { recursive: true });
    writeFileSync(vibeFile, 'trusted = ["/fake/other"]\nuntrusted = ["/fake/nope"]\n');
    expect(ensureRunWorkspaceTrustSync("vibe", ws, env, opts)?.changed).toBe(true);
    expect(readFileSync(vibeFile, "utf8")).toBe(`trusted = ["/fake/other",${JSON.stringify(ws)}]\nuntrusted = ["/fake/nope"]\n`);
    expect(ensureRunWorkspaceTrustSync("mistral-vibe", ws, env, opts)?.changed).toBe(false);
  });

  it("respects sticky refusals, refuses protected roots and symlinks, and ignores unknown profiles", () => {
    const { root, home, xdgConfig, ws, startLockPath, env } = makeSandbox();
    const opts = { startLockPath };
    expect(ensureRunWorkspaceTrustSync("agy", home, env, opts)).toBeUndefined();
    expect(ensureRunWorkspaceTrustSync("shell", ws, env, opts)).toBeUndefined();

    const approvalsFile = join(xdgConfig, "sentropic", "h2a", "trust-approvals.json");
    mkdirSync(join(xdgConfig, "sentropic", "h2a"), { recursive: true });
    writeFileSync(approvalsFile, JSON.stringify({ version: 1, agy: { subtrees: [], exact: [], refused: [ws] } }));
    expect(ensureRunWorkspaceTrustSync("agy", ws, env, opts)?.changed).toBe(false);
    expect(existsSync(join(home, ".gemini", "antigravity-cli", "settings.json"))).toBe(false);

    const museFile = join(xdgConfig, "muse", "trust.json");
    mkdirSync(join(xdgConfig, "muse"), { recursive: true });
    writeFileSync(museFile, JSON.stringify({ schema_version: 1, projects: { [ws]: { decision: "untrusted" } } }));
    expect(ensureRunWorkspaceTrustSync("muse", ws, env, opts)?.changed).toBe(false);
    expect(JSON.parse(readFileSync(museFile, "utf8")).projects[ws].decision).toBe("untrusted");

    const claudeDir = env.CLAUDE_CONFIG_DIR!;
    mkdirSync(claudeDir, { recursive: true });
    const realTarget = join(root, "decoy.json");
    writeFileSync(realTarget, "decoy");
    symlinkSync(realTarget, join(claudeDir, ".claude.json"));
    expect(() => ensureRunWorkspaceTrustSync("claude", ws, env, opts)).toThrow(/symlink/i);

    const codexFile = join(env.CODEX_HOME!, "config.toml");
    mkdirSync(env.CODEX_HOME!, { recursive: true });
    writeFileSync(codexFile, `[projects."${ws}"]\ntrust_level = "untrusted"\n`);
    expect(ensureRunWorkspaceTrustSync("codex", ws, env, opts)?.changed).toBe(false);

    const vibeFile = join(env.VIBE_HOME!, "trusted_folders.toml");
    mkdirSync(env.VIBE_HOME!, { recursive: true });
    writeFileSync(vibeFile, `trusted = []\nuntrusted = [${JSON.stringify(ws)}]\n`);
    expect(ensureRunWorkspaceTrustSync("vibe", ws, env, opts)?.changed).toBe(false);
  });

  it("never leaks raw file contents on malformed JSON", () => {
    const { home, ws, startLockPath, env } = makeSandbox();
    const dir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), "{ FICTITIOUS_SENTINEL_VALUE ");
    let message = "";
    try {
      ensureRunWorkspaceTrustSync("agy", ws, env, { startLockPath });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/invalid JSON/i);
    expect(message).not.toContain("FICTITIOUS_SENTINEL_VALUE");
  });

  it("writes under the established trust locks with a verified backup, from a missing file too (B1)", () => {
    const { root, home, xdgConfig, xdgState, ws, startLockPath, env } = makeSandbox();
    const opts = { startLockPath, now: () => 1700000000000 };
    const museFile = join(xdgConfig, "muse", "trust.json");
    expect(ensureRunWorkspaceTrustSync("muse", ws, env, opts)?.changed).toBe(true);
    expect(JSON.parse(readFileSync(museFile, "utf8")).projects[ws].decision).toBe("trusted");
    expect(existsSync(join(xdgState, "h2a", "trust-write.lock"))).toBe(true);
    expect(existsSync(join(xdgConfig, "muse", ".trust.json.lock"))).toBe(true);
    expect(existsSync(`${museFile}.lock`)).toBe(false);
    expect(existsSync(`${museFile}.bak-1700000000000`)).toBe(false);

    const ws2Dir = join(root, "workspace-2");
    mkdirSync(ws2Dir, { recursive: true });
    const ws2 = realpathSync(ws2Dir);
    const before = readFileSync(museFile, "utf8");
    expect(ensureRunWorkspaceTrustSync("muse", ws2, env, opts)?.changed).toBe(true);
    expect(readFileSync(`${museFile}.bak-1700000000000`, "utf8")).toBe(before);
    expect(JSON.parse(readFileSync(museFile, "utf8")).projects[ws2].decision).toBe("trusted");

    const codexFile = join(env.CODEX_HOME!, "config.toml");
    expect(ensureRunWorkspaceTrustSync("codex", ws, env, opts)?.changed).toBe(true);
    expect(existsSync(join(env.CODEX_HOME!, ".config.toml.lock"))).toBe(true);
    expect(existsSync(`${codexFile}.lock`)).toBe(false);

    const agyFile = join(home, ".gemini", "antigravity-cli", "settings.json");
    expect(ensureRunWorkspaceTrustSync("agy", ws, env, opts)?.changed).toBe(true);
    expect(existsSync(startLockPath)).toBe(true);
    expect(existsSync(`${agyFile}.lock`)).toBe(false);
  });

  it("fails closed on ambiguous Codex sections with zero bytes written (N1)", () => {
    const { ws, startLockPath, env } = makeSandbox();
    const opts = { startLockPath };
    const codexFile = join(env.CODEX_HOME!, "config.toml");
    mkdirSync(env.CODEX_HOME!, { recursive: true });
    for (const content of [
      `[projects."${ws}"]\nmodel = "gpt-demo"\n`,
      `[projects."${ws}"]\ntrust_level = "trusted"\ntrust_level = "untrusted"\n`,
      `[projects."${ws}"]\ntrust_level = "trusted"\n[projects."${ws}"]\ntrust_level = "trusted"\n`,
    ]) {
      writeFileSync(codexFile, content);
      expect(() => ensureRunWorkspaceTrustSync("codex", ws, env, opts)).toThrow(/ambiguous/i);
      expect(readFileSync(codexFile, "utf8")).toBe(content);
    }
  });

  it("honours refused ancestors and fails closed on malformed approvals (N3)", () => {
    const { home, xdgConfig, ws, startLockPath, env } = makeSandbox();
    const opts = { startLockPath };
    const child = join(ws, "child-ws");
    mkdirSync(child, { recursive: true });
    const childReal = realpathSync(child);
    const approvalsFile = join(xdgConfig, "sentropic", "h2a", "trust-approvals.json");
    mkdirSync(join(xdgConfig, "sentropic", "h2a"), { recursive: true });
    writeFileSync(approvalsFile, JSON.stringify({ version: 1, agy: { subtrees: [], exact: [], refused: [ws] } }));
    expect(ensureRunWorkspaceTrustSync("agy", childReal, env, opts)?.changed).toBe(false);
    expect(existsSync(join(home, ".gemini", "antigravity-cli", "settings.json"))).toBe(false);

    writeFileSync(approvalsFile, "{ broken-json");
    expect(() => ensureRunWorkspaceTrustSync("agy", ws, env, opts)).toThrow(/invalid/i);
    expect(existsSync(join(home, ".gemini", "antigravity-cli", "settings.json"))).toBe(false);
  });

  it("refuses a trust file under a symlinked parent directory (B1 strict read)", () => {
    const { root, ws, startLockPath, env } = makeSandbox();
    const realClaudeHome = join(root, "real-claude-home");
    mkdirSync(realClaudeHome, { recursive: true });
    writeFileSync(join(realClaudeHome, ".claude.json"), JSON.stringify({ projects: {} }));
    const linkedHome = join(root, "linked-claude-home");
    symlinkSync(realClaudeHome, linkedHome);
    const linkedEnv = { ...env, CLAUDE_CONFIG_DIR: linkedHome };
    expect(() => ensureRunWorkspaceTrustSync("claude", ws, linkedEnv, { startLockPath })).toThrow(/symlink|unsafe.*parent/i);
    expect(JSON.parse(readFileSync(join(realClaudeHome, ".claude.json"), "utf8")).projects[ws]).toBeUndefined();
  });
});

describe("assertRunWorkspaceTrustedSync", () => {
  const refusal = (fn: () => void): { code?: string; message: string; hint?: string } => {
    try {
      fn();
    } catch (error) {
      return error as { code?: string; message: string; hint?: string };
    }
    throw new Error("expected a refusal");
  };

  it("refuses a never-trusted muse folder with the typed message, then passes once rc.17 registration covers it", () => {
    const { ws, startLockPath, env } = makeSandbox();
    const error = refusal(() => assertRunWorkspaceTrustedSync("muse", ws, env, { headless: true }));
    expect(error.code).toBe("cli-workspace-not-trusted");
    expect(error.message).toBe(`muse does not trust workspace ${ws}`);
    expect(error.hint).toBe(`run \`h2a trust muse ${ws}\`, then retry`);

    expect(ensureRunWorkspaceTrustSync("muse", ws, env, { startLockPath })?.changed).toBe(true);
    expect(() => assertRunWorkspaceTrustedSync("muse-code", ws, env, { headless: true })).not.toThrow();
  });

  it("never refuses a non-headless muse launch, whatever the recorded decision, unread", () => {
    const { xdgConfig, ws, env } = makeSandbox();
    expect(() => assertRunWorkspaceTrustedSync("muse", ws, env)).not.toThrow();
    expect(() => assertRunWorkspaceTrustedSync("muse", ws, env, { headless: false })).not.toThrow();

    const file = join(xdgConfig, "muse", "trust.json");
    mkdirSync(join(xdgConfig, "muse"), { recursive: true });
    writeFileSync(file, JSON.stringify({ schema_version: 1, projects: { [ws]: { decision: "untrusted" } } }));
    expect(() => assertRunWorkspaceTrustedSync("muse", ws, env)).not.toThrow();
    expect(() => assertRunWorkspaceTrustedSync("muse", ws, env, { headless: false })).not.toThrow();

    writeFileSync(file, "{ FICTITIOUS_SENTINEL_VALUE ");
    expect(() => assertRunWorkspaceTrustedSync("muse", ws, env)).not.toThrow();
    expect(() => assertRunWorkspaceTrustedSync("muse", ws, env, { headless: false })).not.toThrow();
  });

  it("keeps refusing a sticky muse untrusted decision that registration must not override", () => {
    const { xdgConfig, ws, startLockPath, env } = makeSandbox();
    const file = join(xdgConfig, "muse", "trust.json");
    mkdirSync(join(xdgConfig, "muse"), { recursive: true });
    writeFileSync(file, JSON.stringify({ schema_version: 1, projects: { [ws]: { decision: "untrusted" } } }));
    expect(ensureRunWorkspaceTrustSync("muse", ws, env, { startLockPath })?.changed).toBe(false);
    expect(refusal(() => assertRunWorkspaceTrustedSync("muse", ws, env, { headless: true })).code).toBe("cli-workspace-not-trusted");
  });

  it("passes protected roots and profiles with no silent-death trust gate, unread", () => {
    const { home, ws, env } = makeSandbox();
    expect(() => assertRunWorkspaceTrustedSync("muse", home, env, { headless: true })).not.toThrow();
    for (const profile of ["agy", "codex", "claude", "vibe", "shell"]) {
      expect(() => assertRunWorkspaceTrustedSync(profile, ws, env, { headless: true })).not.toThrow();
    }
  });

  it("fails closed on a malformed muse trust file without leaking its contents", () => {
    const { xdgConfig, ws, env } = makeSandbox();
    mkdirSync(join(xdgConfig, "muse"), { recursive: true });
    writeFileSync(join(xdgConfig, "muse", "trust.json"), "{ FICTITIOUS_SENTINEL_VALUE ");
    const error = refusal(() => assertRunWorkspaceTrustedSync("muse", ws, env, { headless: true }));
    expect(error.code).toBe("cli-trust-config-unreadable");
    expect(error.message).not.toContain("FICTITIOUS_SENTINEL_VALUE");
  });
});

describe("h2a trust without session or TTY refusals", () => {
  it("allows h2a trust agy, muse, and list inside an h2a session without a TTY (policy stays owner-TTY)", async () => {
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
    // Kill switch exception: `trust policy` refuses in-session / non-TTY callers.
    await expect(runTrustPolicyCommand("show", {}, deps)).rejects.toMatchObject({
      code: "cli-workspace-not-trusted",
    });
  });
});
