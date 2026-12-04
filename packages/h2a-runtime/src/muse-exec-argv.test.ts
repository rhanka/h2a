import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { buildAgentLaunchArgs } from "./agent-launch-args.js";
import { museExecArgv, runMuseHeadless } from "./muse-headless.js";
import {
  assertMuseExecArgv, maskedDirectories, museOuterChildArgv, museOuterMounts, ownInstallRoots,
} from "./muse-outer.js";

const BWRAP = "/usr/bin/bwrap";
const OUTER_SOURCE = fileURLToPath(new URL("./muse-outer.ts", import.meta.url));

// Admitted-TMPDIR scratch, like every other runtime suite.
function scratch(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `${prefix}-`)));
}

const MODEL = "muse-ember-1.0";

function launchArgs(effort?: "high"): string[] {
  return buildAgentLaunchArgs({
    profile: "muse", prompt: "toy prompt", model: MODEL, headless: true, ...(effort ? { effort } : {}),
  });
}

/**
 * A fake `muse` that parses its argv like Muse 1.4.25 (measured): options
 * before the `exec` subcommand belong to the interactive TUI parser, which
 * reads a late `exec` as its [PROMPT] and rejects the exec-only options with
 * exit 2. It records the argv of its last non-`--version` call.
 */
function fakeMuse(dir: string): { bin: string; argvFile: string } {
  const bin = join(dir, "muse");
  const script = join(dir, "fake-muse.cjs");
  const argvFile = join(dir, "argv.json");
  writeFileSync(script, `const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("fake-muse 1.4.25"); process.exit(0); }
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(args));
if (args[0] !== "exec") {
  const withValue = new Set(["--model", "--reasoning-effort", "--approval-mode"]);
  for (let i = 0; i < args.length; i++) {
    if (withValue.has(args[i])) { i++; continue; }
    if (args[i] === "--disable-sandbox" || !args[i].startsWith("-")) continue;
    console.log("invalid TUI options: error: unexpected argument '" + args[i] + "' found");
    process.exit(2);
  }
  console.log(args.includes("exec") ? "invalid TUI options: unknown argument \`exec\`" : "interactive TUI refused");
  process.exit(2);
}
const prompt = fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8");
console.log(JSON.stringify({ type: "result", model: args[args.indexOf("--model") + 1], message: "ran " + prompt }));
console.log(JSON.stringify({ temp: [process.env.TMPDIR, process.env.TMP, process.env.TEMP] }));
`);
  // A shell launcher, like the real ~/.local/bin/muse; the script stays CommonJS
  // whatever package.json type governs the scratch directory.
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(bin, 0o755);
  return { bin, argvFile };
}

describe("Muse headless argv: every exec option after the exec subcommand", () => {
  it("launch args lead with exec", () => {
    expect(launchArgs("high")).toEqual([
      "exec", "--model", MODEL, "--reasoning-effort", "high", "--json", "--approval-mode", "never",
    ]);
    expect(launchArgs()).toEqual(["exec", "--model", MODEL, "--json", "--approval-mode", "never"]);
  });

  it("Muse-sandbox path: the spawned argv is exactly exec + options, no --disable-sandbox", async () => {
    for (const effort of ["high", undefined] as const) {
      const dir = scratch(".tmp-muse-exec-argv");
      try {
        const { bin, argvFile } = fakeMuse(dir);
        const promptFile = join(dir, "result.json.prompt");
        writeFileSync(promptFile, "toy prompt", { mode: 0o600 });
        const result = await runMuseHeadless({
          command: bin, args: launchArgs(effort), model: MODEL,
          resultPath: join(dir, "result.json"), logPath: join(dir, "output.log"), promptFile, cwd: dir,
        }, () => undefined);
        expect(JSON.parse(readFileSync(argvFile, "utf8"))).toEqual([
          "exec", "--model", MODEL, ...(effort ? ["--reasoning-effort", effort] : []),
          "--prompt-file", promptFile, "--json", "--approval-mode", "never",
        ]);
        expect(result).toMatchObject({ state: "done", exitCode: 0, isolation: "muse", effectiveModel: MODEL });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("outer-isolation path: --disable-sandbox is appended after the exec options", () => {
    const promptFile = "/w/.h2a/runs/muse-toy/result.json.prompt";
    expect(museOuterChildArgv(museExecArgv(launchArgs("high"), promptFile))).toEqual([
      "exec", "--model", MODEL, "--reasoning-effort", "high",
      "--prompt-file", promptFile, "--json", "--approval-mode", "never", "--disable-sandbox",
    ]);
  });

  it("outer-isolation path end to end: the in-jail guard spawns Muse with exec first", () => {
    const probe = spawnSync(BWRAP, ["--unshare-pid", "--die-with-parent", "--ro-bind", "/", "/", "--", "/bin/true"], {
      stdio: "ignore", timeout: 5_000,
    });
    if (probe.status !== 0) {
      console.warn("[muse-exec-argv.test] nested bwrap unavailable: the in-jail argv leg is not exercised on this host");
      return;
    }
    const base = scratch(".tmp-muse-exec-outer");
    try {
      const home = join(base, "home");
      const install = join(base, "install");
      mkdirSync(home, { recursive: true });
      mkdirSync(install, { recursive: true });
      writeFileSync(join(install, "package.json"), JSON.stringify({ name: "@sentropic/h2a-runtime", type: "module" }));
      const guard = join(install, "muse-outer.js");
      writeFileSync(guard, ts.transpileModule(readFileSync(OUTER_SOURCE, "utf8"), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText);
      copyFileSync(new URL("./scoped-temp.mjs", import.meta.url), join(install, "scoped-temp.mjs"));
      const workspace = join(base, "ws");
      const runDir = join(workspace, ".h2a/runs/muse-toy");
      const privateState = join(runDir, "muse-outer-state");
      mkdirSync(privateState, { recursive: true });
      const temp = join(workspace, "tmp", ".h2a-tmp", "muse-toy");
      mkdirSync(temp, { recursive: true });
      const { bin, argvFile } = fakeMuse(workspace);
      const promptFile = join(runDir, "result.json.prompt");
      writeFileSync(promptFile, "toy prompt", { mode: 0o600 });
      const execArgv = museExecArgv(launchArgs("high"), promptFile);
      const { mounts, isolationBinds } = museOuterMounts({
        workspace, runDir, privateState, masks: maskedDirectories(home, {}),
        installRoots: ownInstallRoots(guard), dockerSocket: false,
      });
      const run = spawnSync(BWRAP, [
        "--unshare-pid", "--new-session", "--die-with-parent", ...mounts, "--chdir", workspace,
        "--", process.execPath, guard, readlinkSync("/proc/self/ns/pid"), home,
        JSON.stringify(isolationBinds), bin, ...execArgv,
      ], {
        cwd: workspace, env: { PATH: process.env.PATH, HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp },
        encoding: "utf8", timeout: 20_000,
      });
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(JSON.parse(readFileSync(argvFile, "utf8"))).toEqual([
        "exec", "--model", MODEL, "--reasoning-effort", "high",
        "--prompt-file", promptFile, "--json", "--approval-mode", "never", "--disable-sandbox",
      ]);
      expect(run.stdout).toContain('"message":"ran toy prompt"');
      expect(run.stdout).toContain(JSON.stringify({ temp: [temp, temp, temp] }));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("refuses the rc.3 shape (options before exec) without spawning Muse", async () => {
    const legacy = ["--model", MODEL, "exec", "--json", "--approval-mode", "never"];
    expect(() => assertMuseExecArgv(legacy)).toThrow(/follow the exec subcommand/);
    expect(() => museOuterChildArgv(legacy)).toThrow(/follow the exec subcommand/);
    expect(() => assertMuseExecArgv(["--model", MODEL, "--json"])).toThrow(/follow the exec subcommand/);
    const dir = scratch(".tmp-muse-exec-legacy");
    try {
      const { bin, argvFile } = fakeMuse(dir);
      const promptFile = join(dir, "p");
      writeFileSync(promptFile, "toy", { mode: 0o600 });
      // The rc.3 argv reproduces the measured Muse 1.4.25 refusal.
      const rc3 = spawnSync(bin, [...legacy, "--prompt-file", promptFile, "--disable-sandbox"], { encoding: "utf8" });
      expect(rc3.status).toBe(2);
      expect(rc3.stdout).toContain("invalid TUI options: error: unexpected argument '--json' found");
      rmSync(argvFile);
      const result = await runMuseHeadless({
        command: bin, args: legacy, model: MODEL,
        resultPath: join(dir, "result.json"), logPath: join(dir, "output.log"), promptFile, cwd: dir,
      }, () => { throw new Error("unexpected probe"); });
      expect(result).toMatchObject({ state: "failed", code: "muse-argv-invalid" });
      expect(existsSync(argvFile)).toBe(false);
      expect(existsSync(promptFile)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Muse headless argv contract against the real `muse exec --help`", () => {
  it("lists every flag h2a emits after exec, and parses the full argv as exec options", () => {
    const env = { ...process.env, MUSE_NO_AUTO_UPDATE: "1" };
    const help = spawnSync("muse", ["exec", "--help"], { encoding: "utf8", env, timeout: 15_000 });
    if ((help.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      console.warn("[muse-exec-argv.test] SKIPPED: `muse` is not on PATH; the real exec --help contract is not checked on this host");
      return;
    }
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: muse exec [OPTIONS] [PROMPT]");
    const argv = museOuterChildArgv(museExecArgv(launchArgs("high"), "/nonexistent/result.json.prompt"));
    expect(argv[0]).toBe("exec");
    const flags = argv.filter(token => token.startsWith("--"));
    expect(flags).toEqual([
      "--model", "--reasoning-effort", "--prompt-file", "--json", "--approval-mode", "--disable-sandbox",
    ]);
    for (const flag of flags) {
      expect(help.stdout, `${flag} missing from muse exec --help`).toMatch(new RegExp(`^\\s+(-\\w, )?${flag}\\b`, "m"));
    }
    // A trailing --help is reached only when every earlier token parsed: the
    // exec help (not the top-level TUI help) proves the order is accepted.
    const parsed = spawnSync("muse", [...argv, "--help"], { encoding: "utf8", env, timeout: 15_000 });
    expect(parsed.status).toBe(0);
    expect(parsed.stdout.split("\n", 1)[0]).toMatch(/^muse exec\b/);
  });
});
