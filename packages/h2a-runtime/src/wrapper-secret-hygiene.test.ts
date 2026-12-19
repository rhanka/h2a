/**
 * #1140 Increment 3b: interactive PTY wrappers deliver an explicit-account credential through a one-shot
 * subshell handoff. The REAL wrapper strings run as real `bash -lc` children with a fictitious HOME whose
 * `.vibe/.env` is poisoned, a fake Vibe CLI that prefers `$VIBE_HOME/.env` over `$MISTRAL_API_KEY`, and a
 * fake `h2a` presence sidecar. No tmux server, no keyring, no owner state. Every value is fictitious.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { prepareLaneCredentialInjection, type LaneCredentialInjection } from "./lane-account-adapters.js";
import {
  LOCAL_WRAPPER,
  NATIVE_LOCAL_WRAPPER,
  NATIVE_STRUCTURED_LOCAL_WRAPPER,
  STRUCTURED_LOCAL_WRAPPER,
} from "./tmux.js";

const STALE = "fictitious-stale-ambient";
const AMBIENT = "fictitious-ambient-env-key";

let base: string;
let home: string;
let bin: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "wrapper-secret-hygiene-"));
  home = join(base, "home");
  bin = join(base, "bin");
  mkdirSync(join(base, "runtime"), { mode: 0o700 });
  mkdirSync(join(home, ".vibe"), { recursive: true, mode: 0o700 });
  mkdirSync(bin);
  writeFileSync(join(home, ".bash_profile"), "");
  writeFileSync(join(home, ".vibe", "config.toml"), 'active_model = "fixture"\n');
  writeFileSync(join(home, ".vibe", ".env"), `MISTRAL_API_KEY=${STALE}\n`);
  // Fake Vibe: a $VIBE_HOME/.env shadows MISTRAL_API_KEY. Reports what it sees, one fact per line.
  writeFileSync(join(bin, "fake-vibe"), `#!/bin/bash
out="$1"
if [ -f "$VIBE_HOME/.env" ]; then key="$(sed -n 's/^MISTRAL_API_KEY=//p' "$VIBE_HOME/.env")"; src=dotenv
else key="$MISTRAL_API_KEY"; src=env; fi
{
  printf 'KEY=[%s]\\nSRC=%s\\nVIBE_HOME=%s\\n' "$key" "$src" "$VIBE_HOME"
  [ -f "$VIBE_HOME/config.toml" ] && echo CONFIG=copied
  [ -e "$2" ] && echo SECRET_FILE=present
  [ -e "$3" ] && echo ENV_FILE=present
  env | grep -c '^H2A_CRED_' | sed 's/^/CRED_VARS=/'
} > "$out"
exit 7
`);
  chmodSync(join(bin, "fake-vibe"), 0o755);
  // Fake presence sidecar: dumps its env (no secret may be in it), then drains the PID line.
  writeFileSync(join(bin, "h2a"), '#!/bin/bash\nenv > "$H2A_TEST_SIDECAR_ENV"\ncat >/dev/null\n');
  chmodSync(join(bin, "h2a"), 0o755);
  vi.stubEnv("XDG_RUNTIME_DIR", join(base, "runtime"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

function inject(secret: string): LaneCredentialInjection {
  return prepareLaneCredentialInjection("vibe", { accessToken: secret, accountId: "acct-fixture-3b" },
    { laneId: "lane-3b", configEnv: { HOME: home }, verifiedProfiles: new Set(["vibe"]) });
}

/**
 * Runs a wrapper the way native-host does. An `exit` override records the OUTER wrapper env at the point where it
 * ends or would `exec /bin/bash -l` (cleanup must already have run), only in the top-level shell.
 */
function runWrapper(wrapper: string, args: readonly string[], env: Record<string, string>) {
  const postEnv = join(base, "post-env");
  const prefix = `exit() { if [ "$BASHPID" = "$$" ]; then env > "${postEnv}"; fi; builtin exit "$@"; }\n`;
  const r = spawnSync("/bin/bash", ["-lc", `${prefix}${wrapper}`, ...args], {
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, H2A_TEST_SIDECAR_ENV: join(base, "sidecar-env"), ...env },
  });
  return { status: r.status, stderr: r.stderr ?? "", postEnv: existsSync(postEnv) ? readFileSync(postEnv, "utf8") : undefined };
}

type Case = { name: string; wrapper: string; native?: boolean; record?: boolean; presence?: boolean; structured?: boolean };
const CASES: Case[] = [
  { name: "NATIVE_LOCAL_WRAPPER (H2A_NATIVE_TERMINAL=1)", wrapper: NATIVE_LOCAL_WRAPPER, native: true, presence: true },
  { name: "non-native LOCAL_WRAPPER", wrapper: LOCAL_WRAPPER },
  { name: "LOCAL_WRAPPER native branch", wrapper: LOCAL_WRAPPER, native: true },
  { name: "STRUCTURED_LOCAL_WRAPPER with H2A_EXIT_RECORD_DIR", wrapper: STRUCTURED_LOCAL_WRAPPER, structured: true, record: true },
  { name: "STRUCTURED_LOCAL_WRAPPER without H2A_EXIT_RECORD_DIR", wrapper: STRUCTURED_LOCAL_WRAPPER, structured: true },
  { name: "NATIVE_STRUCTURED_LOCAL_WRAPPER with H2A_EXIT_RECORD_DIR", wrapper: NATIVE_STRUCTURED_LOCAL_WRAPPER, structured: true,
    record: true, native: true, presence: true },
  { name: "NATIVE_STRUCTURED_LOCAL_WRAPPER without H2A_EXIT_RECORD_DIR", wrapper: NATIVE_STRUCTURED_LOCAL_WRAPPER,
    structured: true, native: true, presence: true },
];

function launch(c: Case, cred: LaneCredentialInjection, extraEnv: Record<string, string> = {}) {
  const report = join(base, "report");
  const cliArgs = [report, cred.secretFile, cred.envPairsFile ?? ""];
  const presence = c.presence ? ["vibe", "lane-3b", "binding-fixture"] : [];
  const args = c.structured ? [join(bin, "fake-vibe"), ...presence, ...cliArgs]
    : ["h2a run vibe --account acct-fixture-3b", ...presence, join(bin, "fake-vibe"), ...cliArgs];
  const recordDir = join(base, "record");
  mkdirSync(recordDir, { recursive: true });
  const env: Record<string, string> = { ...cred.env, ...extraEnv,
    ...(c.native ? { H2A_NATIVE_TERMINAL: "1", H2A_NATIVE_PTY_SESSION: "lane-3b" } : {}),
    ...(c.record ? { H2A_EXIT_RECORD_DIR: recordDir } : {}) };
  const out = runWrapper(c.wrapper, args, env);
  return { ...out, report: existsSync(report) ? readFileSync(report, "utf8") : "" };
}

describe("interactive wrapper one-shot credential handoff", () => {
  it("delivers credential (including trailing-space token via IFS= read -r) + isolated VIBE_HOME via one-shot subshell handoff across NATIVE_LOCAL_WRAPPER, non-native LOCAL_WRAPPER, and STRUCTURED_LOCAL_WRAPPER (with H2A_EXIT_RECORD_DIR) with zero leak into presence sidecar, fallback /bin/bash -l, or post-exit env", () => {
    for (const [i, c] of CASES.entries()) {
      const secret = i === 1 ? "fictitious-space-token " : `fixture-keyring-token-3b-${i}`;
      const cred = inject(secret);
      rmSync(join(base, "sidecar-env"), { force: true });
      // An ambient conflicting key in the launch env must never reach the CLI.
      const out = launch(c, cred, { MISTRAL_API_KEY: AMBIENT, H2A_VIBE_ENV_FILE: join(home, ".vibe", ".env") });
      expect(out.status, `${c.name}: ${out.stderr}`).toBe(7);
      expect(out.report, c.name).toContain(`KEY=[${secret}]\n`);
      expect(out.report, c.name).toContain("SRC=env\n");
      expect(out.report, c.name).toContain(`VIBE_HOME=${cred.laneAuthDir}/vibe-home\n`);
      expect(out.report, c.name).toContain("CONFIG=copied\n");
      expect(out.report, c.name).not.toContain("SECRET_FILE=present");
      expect(out.report, c.name).not.toContain("ENV_FILE=present");
      expect(out.report, c.name).toContain("CRED_VARS=0\n");
      expect(existsSync(cred.laneAuthDir), `${c.name}: lane auth dir removed on exit`).toBe(false);
      if (out.postEnv !== undefined) {
        expect(out.postEnv, c.name).not.toMatch(/^(MISTRAL_API_KEY|H2A_CRED_[A-Z_]*|H2A_VIBE_ENV_FILE)=/m);
        expect(out.postEnv, c.name).not.toContain(secret);
      } else {
        expect(c.structured && !c.record, `${c.name}: post-exit env recorded`).toBe(true);
      }
      if (c.presence) {
        const sidecar = readFileSync(join(base, "sidecar-env"), "utf8");
        expect(sidecar, c.name).not.toContain(secret);
        expect(sidecar, c.name).not.toMatch(/^(MISTRAL_API_KEY|H2A_CRED_[A-Z_]*)=/m);
      }
      if (c.record) expect(JSON.parse(readFileSync(join(base, "record", "exit.json"), "utf8")).exitCode).toBe(7);
    }
  });

  it("fails closed with exit 126 before the CLI runs on a tampered or replayed handoff, never deleting outside the lane dir", () => {
    const decoy = join(base, "decoy");
    mkdirSync(decoy);
    writeFileSync(join(decoy, "secret"), "fixture-decoy-token\n");
    writeFileSync(join(decoy, "keep"), "keep\n");
    const tamper: [string, (cred: LaneCredentialInjection) => Record<string, string>][] = [
      ["dir outside the lane-auth handoff", () => ({ H2A_CRED_DIR: decoy, H2A_CRED_FILE: join(decoy, "secret") })],
      ["secret file outside the lane dir", () => ({ H2A_CRED_FILE: join(decoy, "secret") })],
      ["invalid credential variable", () => ({ H2A_CRED_VAR: "PATH;x" })],
      ["invalid unset name", () => ({ H2A_CRED_UNSET: "MISTRAL_API_KEY,*" })],
      ["env-pairs value outside the lane dir", (cred) => {
        writeFileSync(cred.envPairsFile!, `VIBE_HOME=${join(home, ".vibe")}\n`);
        return {};
      }],
      ["env-pairs reserved key", (cred) => {
        writeFileSync(cred.envPairsFile!, `MISTRAL_API_KEY=${cred.laneAuthDir}/x\n`);
        return {};
      }],
      ["replayed handoff (secret already consumed)", (cred) => {
        rmSync(cred.secretFile);
        return {};
      }],
      ["oversized secret", (cred) => {
        writeFileSync(cred.secretFile, `${"x".repeat(70_000)}\n`);
        return {};
      }],
    ];
    for (const c of [CASES[0]!, CASES[1]!, CASES[3]!, CASES[4]!]) {
      for (const [label, mutate] of tamper) {
        const cred = inject("fixture-keyring-token-3b-tamper");
        const out = launch(c, cred, mutate(cred));
        expect(out.status, `${c.name} / ${label}: ${out.stderr}`).toBe(126);
        expect(out.report, `${c.name} / ${label}: CLI never ran`).toBe("");
        expect(readFileSync(join(decoy, "secret"), "utf8"), label).toBe("fixture-decoy-token\n");
        expect(existsSync(join(decoy, "keep")), label).toBe(true);
        // A forged H2A_CRED_DIR hides the real lane dir from the wrapper: the launcher rollback owns that one.
        expect(existsSync(cred.laneAuthDir), `${c.name} / ${label}: lane dir removed`).toBe(label === tamper[0]![0]);
        cred.cleanup();
        if (out.postEnv !== undefined) expect(out.postEnv, label).not.toMatch(/^(MISTRAL_API_KEY|H2A_CRED_[A-Z_]*)=/m);
      }
    }
  });

  it("leaves a launch without handoff metadata unchanged (no credential vars, CLI runs, ambient env kept)", () => {
    for (const c of CASES) {
      const report = join(base, "report");
      const presence = c.presence ? ["vibe", "lane-3b", "binding-fixture"] : [];
      const cli = [join(bin, "fake-vibe"), report, join(base, "none-1"), join(base, "none-2")];
      const args = c.structured ? [cli[0]!, ...presence, ...cli.slice(1)] : ["relaunch-hint", ...presence, ...cli];
      const out = runWrapper(c.wrapper, args, { MISTRAL_API_KEY: AMBIENT, VIBE_HOME: join(home, ".vibe"),
        ...(c.native ? { H2A_NATIVE_TERMINAL: "1" } : {}), ...(c.record ? { H2A_EXIT_RECORD_DIR: join(base) } : {}) });
      expect(out.status, `${c.name}: ${out.stderr}`).toBe(7);
      expect(readFileSync(report, "utf8"), c.name).toContain("SRC=dotenv\n");
    }
  });
});
