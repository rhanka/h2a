import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LaneAccountSourceError, PROVIDER_ACCOUNT_SPECS, type LaneCredentialMaterial } from "../dist/lane-account-source.js";
import { prepareLaneCredentialInjection } from "../dist/lane-account-adapters.js";

// Fictitious values only: none of these is a real credential.
const TOKEN = "fixture-lane-adapter-token-0001";
const STALE = "fictitious-stale-ambient";
const MATERIAL: LaneCredentialMaterial = { accessToken: TOKEN, accountId: "acct-fixture-1", accountLabel: "Fixture Vibe (fx)" };
const PROFILES = Object.keys(PROVIDER_ACCOUNT_SPECS) as (keyof typeof PROVIDER_ACCOUNT_SPECS)[];

let base: string;
let runtimeBase: string;
let home: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "lane-adapters-"));
  runtimeBase = join(base, "runtime");
  home = join(base, "home");
  mkdirSync(runtimeBase, { mode: 0o700 });
  mkdirSync(join(home, ".vibe"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, ".vibe", "config.toml"), 'active_model = "fixture"\n');
  writeFileSync(join(home, ".vibe", "trusted_folders.toml"), "trusted = []\n");
  writeFileSync(join(home, ".vibe", ".env"), `MISTRAL_API_KEY=${STALE}\n`);
  writeFileSync(join(home, ".vibe", "work.env"), `MISTRAL_API_KEY=${STALE}\n`);
  vi.stubEnv("XDG_RUNTIME_DIR", runtimeBase);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
}

function reasonOf(run: () => unknown): string | undefined {
  try { run(); } catch (error) {
    expect(error).toBeInstanceOf(LaneAccountSourceError);
    expect(String((error as Error).message)).not.toContain(TOKEN);
    return (error as LaneAccountSourceError).reason;
  }
  return undefined;
}

const opts = (extra: Record<string, unknown> = {}) => ({ laneId: "lane-fx-1", configEnv: { HOME: home }, ...extra });

describe("prepareLaneCredentialInjection", () => {
  it("fails closed with account-source-adapter-unverified by default for all 5 profiles and refuses gateway-required conflict before writing any file", () => {
    expect(PROFILES.sort()).toEqual(["agy", "claude", "codex", "muse", "vibe"]);
    for (const profile of PROFILES) {
      expect(reasonOf(() => prepareLaneCredentialInjection(profile, MATERIAL, opts()))).toBe("account-source-adapter-unverified");
      // Gateway conflict wins before any adapter lookup, even for a verified profile.
      expect(reasonOf(() => prepareLaneCredentialInjection(profile, MATERIAL,
        opts({ gateway: "required", verifiedProfiles: new Set(PROFILES) })))).toBe("account-source-gateway-conflict");
    }
    // Profiles without an implemented adapter stay closed even when the test seam marks them verified.
    for (const profile of PROFILES.filter(p => p !== "vibe")) {
      expect(reasonOf(() => prepareLaneCredentialInjection(profile, MATERIAL, opts({ verifiedProfiles: new Set(PROFILES) }))))
        .toBe("account-source-adapter-unverified");
    }
    expect(reasonOf(() => prepareLaneCredentialInjection("gemini-cli", MATERIAL, opts({ verifiedProfiles: new Set(["gemini-cli"]) }))))
      .toBe("account-source-invalid");
    const verified = { verifiedProfiles: new Set(["vibe"]) };
    expect(reasonOf(() => prepareLaneCredentialInjection("vibe", { ...MATERIAL, accessToken: `${TOKEN}\n` }, opts(verified))))
      .toBe("account-source-malformed");
    for (const laneId of ["", "..", "a/b", "lane\nx", "x".repeat(65)]) {
      expect(reasonOf(() => prepareLaneCredentialInjection("vibe", MATERIAL, opts({ ...verified, laneId })))).toBe("account-source-invalid");
    }
    expect(walk(runtimeBase)).toEqual([]);
    expect(walk(home)).toEqual([".vibe", ".vibe/.env", ".vibe/config.toml", ".vibe/trusted_folders.toml", ".vibe/work.env"]);
  });

  it("prepares 0700/0600 handoff + redactFile + isolated VIBE_HOME (zero .env) for vibe so a poisoned ambient $HOME/.vibe/.env is never copied or visible", () => {
    const homeBefore = walk(home);
    const injection = prepareLaneCredentialInjection("vibe", MATERIAL, opts({ verifiedProfiles: new Set(["vibe"]) }));
    const dir = injection.laneAuthDir;
    expect(relative(join(runtimeBase, "h2a-lane-auth"), dir)).toMatch(/^lane-fx-1-[0-9a-f]{16}$/);
    expect(dir.startsWith("/tmp/")).toBe(false);
    expect(dir.startsWith(fileURLToPath(new URL(".", import.meta.url)))).toBe(false);
    const mode = (path: string) => statSync(path).mode & 0o777;
    expect(mode(dir)).toBe(0o700);
    expect(injection.secretFile).toBe(join(dir, "secret"));
    expect(injection.redactFile).toBe(join(dir, "redact"));
    expect(readFileSync(injection.secretFile, "utf8")).toBe(`${TOKEN}\n`);
    expect(readFileSync(injection.redactFile, "utf8")).toBe(`${TOKEN}\n`);
    expect(mode(injection.secretFile)).toBe(0o600);
    expect(mode(injection.redactFile)).toBe(0o600);

    const vibeHome = join(dir, "vibe-home");
    expect(mode(vibeHome)).toBe(0o700);
    expect(walk(vibeHome)).toEqual(["config.toml", "trusted_folders.toml"]);
    expect(readFileSync(join(vibeHome, "config.toml"), "utf8")).toBe('active_model = "fixture"\n');
    expect(mode(join(vibeHome, "config.toml"))).toBe(0o600);
    expect(existsSync(join(vibeHome, ".env"))).toBe(false);
    expect(injection.envPairsFile).toBe(join(dir, "env-pairs"));
    expect(readFileSync(injection.envPairsFile!, "utf8")).toBe(`VIBE_HOME=${vibeHome}\n`);
    expect(mode(injection.envPairsFile!)).toBe(0o600);
    expect(injection.pairs).toEqual({ VIBE_HOME: vibeHome });
    expect(injection.env).toEqual({ H2A_CRED_DIR: dir, H2A_CRED_FILE: injection.secretFile, H2A_CRED_VAR: "MISTRAL_API_KEY",
      H2A_CRED_UNSET: injection.unsetVars.join(","), H2A_CRED_ENV_FILE: injection.envPairsFile });
    expect(injection.unsetVars).toContain("MISTRAL_API_KEY");
    expect(injection.unsetVars).toContain("H2A_VIBE_ENV_FILE");

    // No secret and no stale ambient key anywhere in the public description or the isolated home.
    expect(JSON.stringify(injection)).not.toContain(TOKEN);
    for (const name of walk(vibeHome)) expect(readFileSync(join(vibeHome, name), "utf8")).not.toContain(STALE);
    expect(walk(dir).filter(n => !n.startsWith("vibe-home/") && n !== "vibe-home").sort()).toEqual(["env-pairs", "redact", "secret"]);
    expect(walk(home)).toEqual(homeBefore);

    injection.cleanup();
    expect(existsSync(dir)).toBe(false);
    injection.cleanup();
  });

  it("honours an explicit VIBE_HOME from the config env, never process.env", () => {
    const custom = join(base, "custom-vibe");
    mkdirSync(custom, { mode: 0o700 });
    writeFileSync(join(custom, "hooks.toml"), "# fixture hooks\n");
    vi.stubEnv("VIBE_HOME", join(home, ".vibe"));
    const injection = prepareLaneCredentialInjection("vibe", MATERIAL,
      { laneId: "lane-fx-2", configEnv: { HOME: home, VIBE_HOME: custom }, verifiedProfiles: new Set(["vibe"]) });
    expect(walk(join(injection.laneAuthDir, "vibe-home"))).toEqual(["hooks.toml"]);
    injection.cleanup();
  });

  it("refuses a symlinked or non-regular allowlisted Vibe file and rolls back the lane dir", () => {
    symlinkSync(join(home, ".vibe", ".env"), join(home, ".vibe", "hooks.toml"));
    expect(reasonOf(() => prepareLaneCredentialInjection("vibe", MATERIAL, opts({ verifiedProfiles: new Set(["vibe"]) }))))
      .toBe("account-source-unreadable");
    expect(walk(join(runtimeBase, "h2a-lane-auth"))).toEqual([]);
    rmSync(join(home, ".vibe", "hooks.toml"));
    mkdirSync(join(home, ".vibe", "managed_config_cache.json"));
    expect(reasonOf(() => prepareLaneCredentialInjection("vibe", MATERIAL, opts({ verifiedProfiles: new Set(["vibe"]) }))))
      .toBe("account-source-unreadable");
    expect(walk(join(runtimeBase, "h2a-lane-auth"))).toEqual([]);
  });

  it("refuses an oversized allowlisted Vibe file instead of reading it unbounded", () => {
    writeFileSync(join(home, ".vibe", "managed_config_cache.json"), Buffer.alloc((1 << 20) + 1, 0x61));
    expect(reasonOf(() => prepareLaneCredentialInjection("vibe", MATERIAL, opts({ verifiedProfiles: new Set(["vibe"]) }))))
      .toBe("account-source-unreadable");
    expect(walk(join(runtimeBase, "h2a-lane-auth"))).toEqual([]);
  });
});
