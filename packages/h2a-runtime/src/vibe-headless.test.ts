import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildVibeHeadlessArgs, launchVibeHeadless } from "../dist/vibe-headless.js";

let root: string;
let checkout: string;
let lane: string;
const fixture = (workspace = lane, name = "fixture") => ({ workspace, name, prompt: "Fictitious brief",
  detached: true, h2aSidecar: false, idleTimeoutMs: 1000, model: "deepseek-4.1-flash" });
const authorize = () => {};

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: checkout, stdio: "pipe" });
}

async function receipt(path: string) {
  for (let attempt = 0; attempt < 160; attempt++) {
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
    await delay(25);
  }
  throw new Error(`Missing Vibe result ${path}`);
}

beforeEach(() => {
  const scratch = join(process.cwd(), ".tmp");
  mkdirSync(scratch, { recursive: true });
  root = realpathSync(mkdtempSync(join(scratch, "vibe-fixture-")));
  checkout = join(root, "checkout");
  lane = join(root, "lane");
  mkdirSync(checkout);
  git("init", "-q");
  git("-c", "user.name=Test Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
  git("worktree", "add", "-qb", "fixture-lane", lane);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function fakeVibe(code: string) {
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "vibe"), `#!${process.execPath}\n${code}\n`, { mode: 0o700 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
}

describe.runIf(process.platform === "linux")("delegated Vibe headless", () => {
  it.each(["deepseek-4.1-flash", "GLM"])("passes the exact model alias %s and keeps the prompt in a file", model => {
    expect(buildVibeHeadlessArgs("/fictional/lane/prompt", "/fictional/lane", model, "high")).toEqual([
      "--prompt-file", "/fictional/lane/prompt", "--model", model, "--thinking", "high", "--workdir", "/fictional/lane",
      "--auto-approve", "--output", "streaming", "--time-limit", "900",
    ]);
    expect(() => buildVibeHeadlessArgs("/fictional/lane/prompt", "/fictional/lane", "--bad")).toThrow(/invalid model/);
  });

  it("refuses main, a plain directory, MCP-enabled and attached launches before creating output", async () => {
    for (const [run, message] of [
      [fixture(checkout), /dedicated linked Git worktree/],
      [fixture(root), /dedicated linked Git worktree/],
      [{ ...fixture(), h2aSidecar: true }, /MCP.*disabled/],
      [{ ...fixture(), detached: false }, /--no-attach/],
    ] as const) {
      expect(await launchVibeHeadless(run, authorize)).toMatchObject({ state: "not-started", error: expect.stringMatching(message) });
    }
    expect(await launchVibeHeadless(fixture())).toMatchObject({ state: "not-started", error: expect.stringMatching(/authorized conductor or swarm/) });
    expect(await launchVibeHeadless(fixture(), () => { throw new Error("workspace permission missing"); }))
      .toMatchObject({ state: "not-started", error: "workspace permission missing" });
    vi.stubEnv("REMOTE_DELEGATE_DEPTH", "0");
    expect(await launchVibeHeadless(fixture(), authorize)).toMatchObject({ state: "not-started", error: expect.stringMatching(/delegation budget/) });
    expect(existsSync(join(lane, ".h2a"))).toBe(false);
  });

  it("refuses a symlinked temporary directory", async () => {
    symlinkSync(root, join(lane, ".tmp"));
    expect(await launchVibeHeadless(fixture(), authorize)).toMatchObject({ state: "not-started", error: expect.stringMatching(/local directory/) });
  });

  it("routes temp variables inside the worktree, disables MCP on Vibe itself and publishes final output", async () => {
    fakeVibe(`
      import { readFileSync } from 'node:fs';
      const argv = process.argv.slice(2);
      const { TMPDIR, TMP, TEMP, VIBE_ENABLE_MCP, VIBE_MCP_SERVERS } = process.env;
      process.stdout.write(JSON.stringify({ argv, prompt: readFileSync(argv[1], 'utf8'), cwd: process.cwd(),
        TMPDIR, TMP, TEMP, VIBE_ENABLE_MCP, VIBE_MCP_SERVERS }));
    `);
    vi.stubEnv("VIBE_ENABLE_MCP", "true");
    vi.stubEnv("vibe_enable_mcp", "true");
    vi.stubEnv("VIBE_MCP_SERVERS", '[{"name":"h2a"}]');
    const launch = await launchVibeHeadless(fixture(), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(launch.session.h2aSidecar).toBe(false);
    expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
    const result = JSON.parse(readFileSync(launch.logs.path, "utf8"));
    expect(result).toMatchObject({ cwd: lane, prompt: "Fictitious brief", TMPDIR: join(lane, ".tmp"),
      TMP: join(lane, ".tmp"), TEMP: join(lane, ".tmp"), VIBE_ENABLE_MCP: "false", VIBE_MCP_SERVERS: "[]" });
    expect(result.argv).toEqual(buildVibeHeadlessArgs(result.argv[1], lane, "deepseek-4.1-flash"));
    expect(existsSync(result.argv[1])).toBe(false);
  });

  it("stalls only after the process stops producing output and using CPU", async () => {
    fakeVibe(`
      const started = Date.now();
      const timer = setInterval(() => {
        process.stdout.write('fixture progress\\n');
        if (Date.now() - started > 1300) clearInterval(timer);
      }, 150);
      setInterval(() => {}, 10_000);
    `);
    const launch = await launchVibeHeadless(fixture(), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await launchVibeHeadless(fixture(lane, "concurrent"), authorize)).toMatchObject({
      state: "not-started", error: expect.stringMatching(/worktree already has a Vibe run/),
    });
    await delay(1250);
    expect(existsSync(launch.result.path)).toBe(false);
    expect(await receipt(launch.result.path)).toMatchObject({ state: "stalled", code: "vibe-stalled", signal: "SIGTERM" });
    expect(readFileSync(launch.logs.path, "utf8")).toMatch(/fixture progress/);
  }, 8_000);

  it("keeps a busy process alive before a silent successful exit", async () => {
    fakeVibe(`
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {}
      console.log('fixture done');
    `);
    const launch = await launchVibeHeadless(fixture(), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
  });

  it("reports a failed child exit with final output", async () => {
    fakeVibe("console.log('fixture failure'); process.exitCode = 7;");
    const launch = await launchVibeHeadless(fixture(), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await receipt(launch.result.path)).toMatchObject({ state: "failed", exitCode: 7 });
    expect(readFileSync(launch.logs.path, "utf8")).toMatch(/fixture failure/);
  });
});
