import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import { runMuseHeadless } from "./muse-headless.js";
import {
  ensureInteractiveExitRecordDir,
  headlessCommand,
  interactiveExitRecordDir,
  readInteractiveExitRecord,
  sessionExitOutput,
  STRUCTURED_LOCAL_WRAPPER,
  WINDOW_WRAPPER,
} from "./tmux.js";

// Admitted-TMPDIR scratch, like every other runtime suite (the sandbox admits
// $TMPDIR; the checkout itself is never a scratch dir).
function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  return dir;
}

describe("muse headless supervisor (sanctioned contract)", () => {
  it("runs the prompt file through --prompt-file, keeps sandbox, writes journal + result", async () => {
    const dir = scratch(".tmp-muse-sup");
    try {
      const promptFile = join(dir, "result.json.prompt");
      const log = join(dir, "output.log");
      const result = join(dir, "result.json");
      const prompt = "Read package.json, write hello.txt, run git status and node --version.";
      writeFileSync(promptFile, prompt, { mode: 0o600 });
      expect((statSync(promptFile).mode & 0o777).toString(8)).toBe("600");
      const fake = join(dir, "fake-muse.mjs");
      writeFileSync(fake, `
import fs from "node:fs";
if (!process.env.TMPDIR?.endsWith("/tmp/.h2a-tmp/muse") ||
    process.env.TMP !== process.env.TMPDIR || process.env.TEMP !== process.env.TMPDIR) process.exit(48);
const args = process.argv.slice(2);
const idx = args.indexOf("--prompt-file");
if (idx < 0) { console.error("missing --prompt-file"); process.exit(2); }
const prompt = fs.readFileSync(args[idx + 1], "utf8");
if (!args.includes("--json")) { console.error("missing --json"); process.exit(2); }
const appr = args.indexOf("--approval-mode");
if (appr < 0 || args[appr + 1] !== "never") { console.error("bad approval"); process.exit(2); }
for (const bad of ["--disable-sandbox", "--disable-approval", "--yolo"]) {
  if (args.includes(bad)) { console.error("forbidden " + bad); process.exit(3); }
}
console.log(JSON.stringify({ type: "result", model: "muse-spark-1.3", message: "built " + prompt.slice(0, 20) }));
`);
      const completed = await runMuseHeadless({
        command: process.execPath,
        args: [fake, "exec", "--model", "muse-spark-1.3", "--reasoning-effort", "xhigh", "--json", "--approval-mode", "never"],
        model: "muse-spark-1.3",
        resultPath: result,
        logPath: log,
        promptFile,
        cwd: dir,
      }, () => undefined);
      expect(completed.state).toBe("done");
      expect(existsSync(promptFile)).toBe(false);
      const logged = readFileSync(log, "utf8");
      expect(logged).toContain('"type":"result"');
      const stored = JSON.parse(readFileSync(result, "utf8"));
      expect(stored.kind).toBe("h2a.run.completion");
      expect(stored.state).toBe("done");
      expect(stored.exitCode).toBe(0);
      expect(typeof stored.durationMs).toBe("number");
      expect(stored.lastMessage).toContain("built");
      expect(Array.isArray(stored.modifiedFiles)).toBe(true);
      expect(stored.model).toBe("muse-spark-1.3");
      expect(stored.effectiveModel).toBe("muse-spark-1.3");
      expect(stored.isolation).toBe("muse");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["--disable-sandbox", "--disable-sandbox=true", "--no-outer-isolation", "--isolation=off"])(
    "refuses caller isolation override %s before probing",
    async flag => {
    const dir = scratch(".tmp-muse-forbid");
    try {
      const promptFile = join(dir, "p");
      writeFileSync(promptFile, "hello", { mode: 0o600 });
      const result = await runMuseHeadless({
        command: process.execPath,
        args: ["exec", "--json", flag],
        model: "muse-spark-1.3",
        resultPath: join(dir, "result.json"),
        logPath: join(dir, "output.log"),
        promptFile,
        cwd: dir,
      }, () => { throw new Error("unexpected probe"); });
      expect(result.state).toBe("failed");
      expect(result.code).toBe("muse-sandbox-violation");
      expect(existsSync(promptFile)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a failed outer admission without invoking Muse", async () => {
    const dir = scratch(".tmp-muse-outer-refuse");
    try {
      const promptFile = join(dir, "prompt");
      writeFileSync(promptFile, "hello", { mode: 0o600 });
      const logPath = join(dir, "output.log");
      const resultPath = join(dir, "result.json");
      const result = await runMuseHeadless({
        command: process.execPath,
        args: ["-e", "console.log('Muse must not start')"],
        model: "",
        resultPath,
        logPath,
        promptFile,
        cwd: dir,
      }, () => "Muse sandbox unavailable on this host: RTM_NEWADDR");
      expect(result).toMatchObject({
        code: "muse-outer-isolation-failed", isolation: "h2a-outer",
        isolationVerified: false, state: "failed", retrySafe: false,
      });
      expect(JSON.parse(readFileSync(resultPath, "utf8"))).toEqual(result);
      const log = readFileSync(logPath, "utf8");
      expect(JSON.parse(log.split("\n")[0]!)).toMatchObject({
        type: "h2a.muse.isolation", isolation: "h2a-outer",
        isolationReason: expect.stringContaining("RTM_NEWADDR"),
      });
      expect(log).not.toContain("Muse must not start");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a missing prompt file", async () => {
    const dir = scratch(".tmp-muse-missing");
    try {
      const result = await runMuseHeadless({
        command: process.execPath,
        args: ["exec", "--json"],
        model: "muse-spark-1.3",
        resultPath: join(dir, "result.json"),
        logPath: join(dir, "output.log"),
        promptFile: join(dir, "nope.prompt"),
        cwd: dir,
      });
      expect(result.code).toBe("muse-prompt-missing");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists git-modified files in the result", async () => {
    const dir = scratch(".tmp-muse-git");
    try {
      spawnSync("git", ["init", "-q"], { cwd: dir });
      spawnSync("git", ["config", "user.email", "test@test"], { cwd: dir });
      spawnSync("git", ["config", "user.name", "test"], { cwd: dir });
      writeFileSync(join(dir, "tracked.txt"), "base");
      spawnSync("git", ["add", "tracked.txt"], { cwd: dir });
      spawnSync("git", ["commit", "-qm", "base"], { cwd: dir });
      writeFileSync(join(dir, "tracked.txt"), "modified");
      writeFileSync(join(dir, "new.txt"), "new");
      const promptFile = join(dir, "p");
      writeFileSync(promptFile, "hello", { mode: 0o600 });
      const fake = join(dir, "ok.mjs");
      writeFileSync(fake, `console.log(JSON.stringify({message:"done"}));`);
      const result = await runMuseHeadless({
        command: process.execPath,
        args: [fake],
        model: "",
        resultPath: join(dir, "result.json"),
        logPath: join(dir, "output.log"),
        promptFile,
        cwd: dir,
      }, () => undefined);
      expect(result.state).toBe("done");
      const stored = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
      expect(stored.modifiedFiles).toContain("tracked.txt");
      expect(stored.modifiedFiles).toContain("new.txt");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("muse headlessCommand", () => {
  it("routes through the muse supervisor with the prompt path, never the prompt", () => {
    const prompt = "secret prompt $(touch /tmp/x)";
    const [cmd, ...args] = headlessCommand(
      "muse",
      "muse",
      ["exec", "--model", "muse-spark-1.3", "--reasoning-effort", "xhigh", "--json", "--approval-mode", "never"],
      "/w/.h2a/runs/build/result.json",
      "/w/.h2a/runs/build/output.log",
      "/w/.h2a/runs/build/result.json.prompt",
    );
    expect(cmd).toBe(process.execPath);
    expect(args.join(" ")).toContain("muse-headless.js");
    expect(args).toContain("/w/.h2a/runs/build/result.json.prompt");
    for (const token of args) expect(token).not.toContain(prompt);
    expect(args).not.toContain("--disable-sandbox");
  });
});

describe("interactive end-record (muse-v0-wave2-fix)", () => {
  it("reads exit.json + exit.tail written by the wrapper", () => {
    const dir = scratch(".tmp-muse-exit");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "exit.json"), JSON.stringify({ state: "exited", exitCode: 3, at: "2026-11-30T00:00:00Z" }));
      writeFileSync(join(dir, "exit.tail"), "last line 1\nlast line 2\n");
      const record = readInteractiveExitRecord(dir);
      expect(record).toMatchObject({ exitCode: 3, at: "2026-11-30T00:00:00Z" });
      expect(record!.tail).toContain("last line 2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns undefined when no end-record exists", () => {
    const dir = scratch(".tmp-muse-noexit");
    try {
      expect(readInteractiveExitRecord(dir)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("STRUCTURED wrapper writes an end-record when H2A_EXIT_RECORD_DIR is set", () => {
    const dir = scratch(".tmp-muse-wrap");
    try {
      const runDir = join(dir, "runs", "muse-build");
      mkdirSync(runDir, { recursive: true });
      const r = spawnSync("bash", ["-lc", STRUCTURED_LOCAL_WRAPPER, "/bin/true"], {
        encoding: "utf8",
        env: { ...process.env, H2A_EXIT_RECORD_DIR: runDir },
      });
      expect(r.status).toBe(0);
      const record = readInteractiveExitRecord(runDir);
      expect(record?.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("STRUCTURED wrapper preserves a non-zero exit through the end-record path", () => {
    const dir = scratch(".tmp-muse-wrapfail");
    try {
      const runDir = join(dir, "runs", "muse-build");
      mkdirSync(runDir, { recursive: true });
      const r = spawnSync("bash", ["-lc", STRUCTURED_LOCAL_WRAPPER, "/bin/sh", "-c", "exit 7"], {
        encoding: "utf8",
        env: { ...process.env, H2A_EXIT_RECORD_DIR: runDir },
      });
      expect(r.status).toBe(7);
      expect(readInteractiveExitRecord(runDir)?.exitCode).toBe(7);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("end-record of an earlier launch of the same slug", () => {
  function staleRecord(cwd: string, slug: string, at: string): string {
    const dir = interactiveExitRecordDir(cwd, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "exit.json"), JSON.stringify({ state: "exited", exitCode: 1, at }));
    writeFileSync(join(dir, "exit.tail"), "output of the PREVIOUS launch\n");
    return dir;
  }

  it("should purge the previous launch's end-record when a new launch prepares its record dir", () => {
    const cwd = scratch(".tmp-exit-stale");
    try {
      const dir = staleRecord(cwd, "lane", "2026-11-30T00:00:00Z");
      expect(sessionExitOutput(cwd, "lane")).toContain("PREVIOUS launch");

      expect(ensureInteractiveExitRecordDir(cwd, "lane")).toBe(dir);

      expect(existsSync(join(dir, "exit.json"))).toBe(false);
      expect(existsSync(join(dir, "exit.tail"))).toBe(false);
      expect(sessionExitOutput(cwd, "lane", Date.now())).toBeUndefined();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("should never show an end-record dated before the current launch", () => {
    const cwd = scratch(".tmp-exit-dated");
    try {
      const launchedAtMs = Date.parse("2026-12-04T10:00:00.700Z");
      staleRecord(cwd, "lane", "2026-12-04T09:59:59Z");
      expect(sessionExitOutput(cwd, "lane", launchedAtMs)).toBeUndefined();

      // Same second as the launch: the wrapper's stamp has no milliseconds.
      staleRecord(cwd, "lane", "2026-12-04T10:00:00Z");
      expect(sessionExitOutput(cwd, "lane", launchedAtMs)).toContain("PREVIOUS launch");

      // A record without a readable date cannot be attributed to this launch.
      staleRecord(cwd, "lane", "");
      expect(sessionExitOutput(cwd, "lane", launchedAtMs)).toBeUndefined();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("side-window wrapper with a sidecar log", () => {
  it("should keep the exit notice on the window and send only the command's output to the log", () => {
    const dir = scratch(".tmp-window-wrap");
    try {
      const log = join(dir, "logs", "lane.sidecar.log");
      const r = spawnSync("bash", ["-c", WINDOW_WRAPPER, "h2a", "", 'echo "$((40+2))-out"; echo "$((40+2))-err" >&2; (exit 3)', log], {
        encoding: "utf8",
        cwd: dir,
      });

      // The command computes its output, so the notice (which quotes the command
      // line) cannot be mistaken for it.
      // stdin is not a terminal here, so the wrapper exits with the command's code.
      expect(r.status).toBe(3);
      // The notice is what the operator sees in the window: it is NOT in the log.
      expect(r.stdout).toContain("exited (code 3)");
      expect(r.stdout).toContain(log);
      const logged = readFileSync(log, "utf8");
      expect(logged).toContain("42-out");
      expect(logged).toContain("42-err");
      expect(logged).not.toContain("exited (code 3)");
      // The command's own output never reaches the window.
      expect(r.stdout).not.toContain("42-out");
      expect(r.stderr).not.toContain("42-err");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("should leave the fallback shell on the window's terminal, not on the log", () => {
    // The shell is exec'ed AFTER the command's redirection ended: the wrapper
    // must not redirect itself, or the shell would inherit the log as its tty.
    expect(WINDOW_WRAPPER).not.toMatch(/^\s*exec >>/m);
    expect(WINDOW_WRAPPER.indexOf('>>"$log_file" 2>&1')).toBeLessThan(WINDOW_WRAPPER.indexOf("exec /bin/bash -l"));
  });
});
