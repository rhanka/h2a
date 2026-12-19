/**
 * #1140 Increment 3b: interactive PTY wrappers deliver an explicit-account credential through a one-shot
 * subshell handoff. The REAL wrapper strings run as real `bash -lc` children with a fictitious HOME whose
 * `.vibe/.env` is poisoned, a fake Vibe CLI that prefers `$VIBE_HOME/.env` over `$MISTRAL_API_KEY`, and a
 * fake `h2a` presence sidecar. No tmux server, no keyring, no owner state. Every value is fictitious.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  // Helper probes: every rm/stat the wrapper execs records its environment (the credential must never be in it).
  for (const tool of ["rm", "stat"]) {
    writeFileSync(join(bin, tool), `#!/bin/bash\nenv >> "$H2A_TEST_HELPER_ENV"\nexec /usr/bin/${tool} "$@"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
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
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, H2A_TEST_SIDECAR_ENV: join(base, "sidecar-env"),
      H2A_TEST_HELPER_ENV: join(base, "helper-env"), XDG_RUNTIME_DIR: join(base, "runtime"), ...env },
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", postEnv: existsSync(postEnv) ? readFileSync(postEnv, "utf8") : undefined };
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

function launch(c: Case, cred: LaneCredentialInjection, extraEnv: Record<string, string> = {}, drop: readonly string[] = []) {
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
  for (const key of drop) delete env[key];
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
  }, 60_000);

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
  }, 60_000);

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
  }, 60_000);
});

describe("interactive wrapper handoff boundaries (#1191 review)", () => {
  const TOKEN = "fixture-keyring-token-3b-review";
  const refused = (c: Case, label: string, out: ReturnType<typeof launch>) => {
    expect(out.status, `${c.name} / ${label}: ${out.stderr}`).toBe(126);
    expect(out.report, `${c.name} / ${label}: CLI never ran`).toBe("");
  };
  const WRAPPERS = [CASES[0]!, CASES[1]!, CASES[3]!, CASES[4]!];

  it("keeps the credential out of every helper process env, even with an exported `val` or allexport in the login shell", () => {
    for (const profile of ["export val=fixture-ambient-val\n", "set -a\n"]) {
      writeFileSync(join(home, ".bash_profile"), profile);
      for (const c of WRAPPERS) {
        rmSync(join(base, "helper-env"), { force: true });
        const cred = inject(TOKEN);
        const out = launch(c, cred);
        const helperEnv = existsSync(join(base, "helper-env")) ? readFileSync(join(base, "helper-env"), "utf8") : "";
        expect(helperEnv, `${c.name} / ${profile}: helper ran`).not.toBe("");
        expect(helperEnv, `${c.name} / ${profile}`).not.toContain(TOKEN);
        expect(out.status, `${c.name} / ${profile}: ${out.stderr}`).toBe(7);
        expect(out.report, `${c.name} / ${profile}`).toContain(`KEY=[${TOKEN}]\n`);
      }
    }
  }, 60_000);

  it("refuses a valid-looking handoff outside the approved runtime base, under a symlinked ancestor, or with permissive modes", () => {
    const outside = join(base, "elsewhere", "h2a-lane-auth", `lane-3b-${"c".repeat(16)}`);
    mkdirSync(join(outside, "vibe-home"), { recursive: true, mode: 0o700 });
    chmodSync(join(base, "elsewhere", "h2a-lane-auth"), 0o700);
    chmodSync(outside, 0o700);
    writeFileSync(join(outside, "secret"), "fixture-outside-token\n", { mode: 0o600 });
    writeFileSync(join(outside, "env-pairs"), `VIBE_HOME=${outside}/vibe-home\n`, { mode: 0o600 });
    symlinkSync(join(base, "runtime"), join(base, "runtime-link"));
    const cases: [string, (cred: LaneCredentialInjection) => Record<string, string>, boolean][] = [
      ["outside-base lookalike", () => ({ H2A_CRED_DIR: outside, H2A_CRED_FILE: join(outside, "secret"),
        H2A_CRED_ENV_FILE: join(outside, "env-pairs") }), true],
      ["symlinked ancestor", (cred) => {
        const linked = cred.laneAuthDir.replace(join(base, "runtime"), join(base, "runtime-link"));
        return { XDG_RUNTIME_DIR: join(base, "runtime-link"), H2A_CRED_DIR: linked, H2A_CRED_FILE: join(linked, "secret"),
          H2A_CRED_ENV_FILE: join(linked, "env-pairs") };
      }, true],
      ["group-accessible lane dir", (cred) => { chmodSync(cred.laneAuthDir, 0o750); return {}; }, true],
      ["world-readable secret", (cred) => { chmodSync(cred.secretFile, 0o644); return {}; }, false],
      ["world-readable env-pairs", (cred) => { chmodSync(cred.envPairsFile!, 0o644); return {}; }, false],
    ];
    for (const c of WRAPPERS) {
      for (const [label, mutate, kept] of cases) {
        const cred = inject(TOKEN);
        refused(c, label, launch(c, cred, mutate(cred)));
        expect(readFileSync(join(outside, "secret"), "utf8"), label).toBe("fixture-outside-token\n");
        expect(existsSync(join(outside, "env-pairs")), label).toBe(true);
        if (kept) expect(readFileSync(cred.secretFile, "utf8"), `${c.name} / ${label}: out-of-bound kept`).toBe(`${TOKEN}\n`);
        if (existsSync(cred.laneAuthDir)) chmodSync(cred.laneAuthDir, 0o700);
        cred.cleanup();
      }
    }
  }, 60_000);

  it("fails closed on an incomplete Vibe handoff or an environment change Bash refuses, with a poisoned ambient VIBE_HOME", () => {
    const ambient = { MISTRAL_API_KEY: AMBIENT, VIBE_HOME: join(home, ".vibe") };
    const cases: [string, (cred: LaneCredentialInjection) => readonly string[], string?][] = [
      ["missing env-pairs metadata", () => ["H2A_CRED_ENV_FILE"]],
      ["empty env-pairs", (cred) => { writeFileSync(cred.envPairsFile!, ""); return []; }],
      ["readonly VIBE_HOME", () => [], `readonly VIBE_HOME=${join(home, ".vibe")}\n`],
      ["readonly conflicting key", () => [], `readonly MISTRAL_API_KEY=${AMBIENT}\n`],
    ];
    for (const c of WRAPPERS) {
      for (const [label, mutate, profile] of cases) {
        writeFileSync(join(home, ".bash_profile"), profile ?? "");
        const cred = inject(TOKEN);
        refused(c, label, launch(c, cred, ambient, mutate(cred)));
        cred.cleanup();
      }
    }
  }, 60_000);

  it("refuses malformed secret records and lets at most one consumer launch", async () => {
    const cases: [string, (cred: LaneCredentialInjection) => void][] = [
      ["trailing record", (cred) => writeFileSync(cred.secretFile, `${TOKEN}\nfixture-second-record\n`)],
      ["embedded NUL", (cred) => writeFileSync(cred.secretFile, `fixture-to\u0000ken\n`)],
      ["handoff already being consumed", (cred) => mkdirSync(join(cred.laneAuthDir, "consumed"), { mode: 0o700 })],
    ];
    for (const c of WRAPPERS) {
      for (const [label, mutate] of cases) {
        const cred = inject(TOKEN);
        mutate(cred);
        refused(c, label, launch(c, cred));
        cred.cleanup();
      }
    }
    const cred = inject(TOKEN);
    const runs = await Promise.all([0, 1, 2].map((i) => new Promise<string>((done) => {
      const report = join(base, `race-${i}`);
      const child = spawn("/bin/bash", ["-lc", STRUCTURED_LOCAL_WRAPPER, join(bin, "fake-vibe"), report, "", ""], {
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, H2A_TEST_HELPER_ENV: join(base, "helper-env"),
          XDG_RUNTIME_DIR: join(base, "runtime"), ...cred.env }, stdio: "ignore" });
      child.on("close", () => done(existsSync(report) ? readFileSync(report, "utf8") : ""));
    })));
    expect(runs.filter((r) => r.includes(`KEY=[${TOKEN}]`)).length).toBeLessThanOrEqual(1);
    cred.cleanup();
  }, 60_000);
});

describe("interactive wrapper handoff fail-closed contract (#1191 review 2)", () => {
  const TOKEN = "fixture-keyring-token-3b-review2";
  // A refused handoff whose scrub succeeded may still reach the clean persistent shell; a refused scrub never does.
  const refusedClean = (c: Case, label: string, out: ReturnType<typeof launch>, scrubRefused = false) => {
    expect(out.status, `${c.name} / ${label}: ${out.stderr}`).toBe(126);
    expect(out.report, `${c.name} / ${label}: CLI never ran`).toBe("");
    if (scrubRefused) expect(out.stdout, `${c.name} / ${label}: no fallback shell`).not.toContain("shell on");
  };

  for (const name of ["H2A_CRED_FILE", "H2A_CRED_UNSET"]) {
    it(`never launches the CLI, sidecar or fallback shell with readonly ${name} metadata`, () => {
      writeFileSync(join(home, ".bash_profile"), `readonly ${name}\n`);
      for (const c of CASES) {
        rmSync(join(base, "sidecar-env"), { force: true });
        const cred = inject(TOKEN);
        refusedClean(c, name, launch(c, cred), true);
        if (existsSync(join(base, "sidecar-env"))) {
          expect(readFileSync(join(base, "sidecar-env"), "utf8"), c.name).not.toMatch(/^H2A_CRED_[A-Z_]*=/m);
        }
        cred.cleanup();
      }
    }, 60_000);
  }

  const vibeCases: [string, Record<string, string>, readonly string[]][] = [
    ["absent conflict list", {}, ["H2A_CRED_UNSET"]],
    ["empty conflict list", { H2A_CRED_UNSET: "" }, []],
    ["incomplete conflict list", { H2A_CRED_UNSET: "MISTRAL_API_KEY,mistral_api_key" }, []],
    ["mismatched credential target", { H2A_CRED_VAR: "OTHER_API_KEY" }, []],
  ];
  for (const [label, extra, drop] of vibeCases) {
    it(`refuses Vibe handoff metadata with an ${label} under a poisoned ambient config`, () => {
      const poisoned = { MISTRAL_API_KEY: AMBIENT, H2A_VIBE_ENV_FILE: join(home, ".vibe", ".env"), VIBE_HOME: join(home, ".vibe") };
      for (const c of CASES) {
        const cred = inject(TOKEN);
        refusedClean(c, label, launch(c, cred, { ...poisoned, ...extra }, drop));
        cred.cleanup();
      }
    }, 60_000);
  }

  it("refuses a handoff below an XDG candidate laneAuthBase() rejects, even with private descendants", () => {
    const rej = join(base, "rejected-xdg");
    const lane = join(rej, "h2a-lane-auth", `lane-3b-${"d".repeat(16)}`);
    mkdirSync(join(lane, "vibe-home"), { recursive: true, mode: 0o700 });
    for (const d of [rej, join(rej, "h2a-lane-auth"), lane]) chmodSync(d, 0o700);
    writeFileSync(join(rej, "h2a-claude-runtime"), "not a directory\n");
    writeFileSync(join(lane, "secret"), `${TOKEN}\n`, { mode: 0o600 });
    writeFileSync(join(lane, "env-pairs"), `VIBE_HOME=${lane}/vibe-home\n`, { mode: 0o600 });
    for (const c of CASES) {
      const cred = inject(TOKEN);
      refusedClean(c, "rejected XDG", launch(c, cred, { XDG_RUNTIME_DIR: rej, H2A_CRED_DIR: lane,
        H2A_CRED_FILE: join(lane, "secret"), H2A_CRED_ENV_FILE: join(lane, "env-pairs") }));
      expect(readFileSync(join(lane, "secret"), "utf8"), c.name).toBe(`${TOKEN}\n`);
      cred.cleanup();
    }
  }, 60_000);

  it("accepts the normalized handoff when XDG_RUNTIME_DIR is spelled with a trailing slash", () => {
    for (const c of CASES) {
      const cred = inject(TOKEN);
      const out = launch(c, cred, { XDG_RUNTIME_DIR: `${join(base, "runtime")}/` });
      expect(out.status, `${c.name}: ${out.stderr}`).toBe(7);
      expect(out.report, c.name).toContain(`KEY=[${TOKEN}]\n`);
      expect(existsSync(cred.laneAuthDir), c.name).toBe(false);
    }
  }, 60_000);

  for (const profile of ["set -e", "set -u", "set -eu"]) {
    it(`delivers a valid handoff under login-shell \`${profile}\``, () => {
      writeFileSync(join(home, ".bash_profile"), `${profile}\n`);
      for (const c of CASES) {
        const cred = inject(TOKEN);
        const out = launch(c, cred);
        expect(out.status, `${c.name}: ${out.stderr}`).toBe(7);
        expect(out.report, c.name).toContain(`KEY=[${TOKEN}]\n`);
        expect(existsSync(cred.laneAuthDir), c.name).toBe(false);
      }
    }, 60_000);
  }

  it("preserves the CLI status of a launch without handoff metadata under nounset", () => {
    writeFileSync(join(home, ".bash_profile"), "set -u\n");
    for (const c of CASES) {
      const report = join(base, "report");
      const presence = c.presence ? ["vibe", "lane-3b", "binding-fixture"] : [];
      const cli = [join(bin, "fake-vibe"), report, join(base, "none-1"), join(base, "none-2")];
      const args = c.structured ? [cli[0]!, ...presence, ...cli.slice(1)] : ["relaunch-hint", ...presence, ...cli];
      const out = runWrapper(c.wrapper, args, { ...(c.native ? { H2A_NATIVE_TERMINAL: "1" } : {}),
        ...(c.record ? { H2A_EXIT_RECORD_DIR: base } : {}) });
      expect(out.status, `${c.name}: ${out.stderr}`).toBe(7);
    }
  }, 60_000);

  it("a losing consumer never removes the winner's isolated home; the winner cleans up after its CLI exits", async () => {
    const gate = join(base, "gate");
    const started = join(base, "started");
    writeFileSync(join(bin, "slow-vibe"), `#!/bin/bash
printf 'KEY=[%s]\\n' "$MISTRAL_API_KEY" > "$1"; : > "${started}"
for _ in $(seq 400); do [ -e "${gate}" ] && break; sleep 0.05; done
[ -d "$VIBE_HOME" ] && echo HOME=kept >> "$1"
exit 7
`);
    chmodSync(join(bin, "slow-vibe"), 0o755);
    const cred = inject(TOKEN);
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, H2A_TEST_HELPER_ENV: join(base, "helper-env"),
      XDG_RUNTIME_DIR: join(base, "runtime"), ...cred.env };
    const winnerReport = join(base, "winner");
    const winner = spawn("/bin/bash", ["-lc", STRUCTURED_LOCAL_WRAPPER, join(bin, "slow-vibe"), winnerReport], { env, stdio: "ignore" });
    const winnerExit = new Promise<number | null>((done) => winner.on("close", done));
    for (let i = 0; i < 400 && !existsSync(started); i++) await new Promise((r) => setTimeout(r, 25));
    expect(existsSync(started), "winner CLI started").toBe(true);
    const loserReport = join(base, "loser");
    const loser = spawnSync("/bin/bash", ["-lc", STRUCTURED_LOCAL_WRAPPER, join(bin, "slow-vibe"), loserReport],
      { env, encoding: "utf8" });
    expect(loser.status, loser.stderr).toBe(126);
    expect(existsSync(loserReport), "loser CLI never ran").toBe(false);
    expect(existsSync(join(cred.laneAuthDir, "vibe-home")), "winner home kept while the winner runs").toBe(true);
    writeFileSync(gate, "");
    expect(await winnerExit).toBe(7);
    const report = readFileSync(winnerReport, "utf8");
    expect(report).toContain(`KEY=[${TOKEN}]\n`);
    expect(report).toContain("HOME=kept\n");
    expect(existsSync(cred.laneAuthDir), "winner removed the lane dir after its CLI exited").toBe(false);
  }, 60_000);
});
