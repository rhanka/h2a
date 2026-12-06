import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildVibeHeadlessArgs, createVibeIdleWatchdog, launchVibeHeadless, setVibeHeadlessSuspend, vibeTimeLimitSeconds } from "../dist/vibe-headless.js";

let root: string;
let checkout: string;
let lane: string;
let vibeHome: string;
const fixture = (workspace = lane, name = "fixture") => ({ workspace, name, prompt: "Fictitious brief",
  detached: true, h2aSidecar: false, idleTimeoutMs: 1000, model: "deepseek-4.1-flash" });
const authorize = () => {};

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: checkout, stdio: "pipe" });
}

async function receipt(path: string, budgetMs = 4000) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
    await delay(25);
  }
  throw new Error(`Missing Vibe result ${path}`);
}

function fakeVibe(code: string) {
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "vibe"), `#!${process.execPath}\n${code}\n`, { mode: 0o700 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
}

/** The live pid of a named descendant of `root`, once the kernel shows it. */
async function waitForDescendant(root: number, name: string): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    for (const pid of readProcTree(root)) {
      try {
        if (readFileSync(`/proc/${pid}/comm`, "utf8").trim() === name) return pid;
      } catch { /* Exited between the listing and the read. */ }
    }
    await delay(50);
  }
  throw new Error(`No live ${name} under ${root}`);
}

function readProcTree(root: number): number[] {
  const seen = new Set<number>([root]);
  const pending = [root];
  while (pending.length > 0) {
    const pid = pending.pop()!;
    let children = "";
    try { children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8"); }
    catch { continue; }
    for (const child of children.trim().split(/\s+/).map(Number)) {
      if (!Number.isSafeInteger(child) || seen.has(child)) continue;
      seen.add(child);
      pending.push(child);
    }
  }
  return [...seen];
}

it.each(["deepseek-4.1-flash", "GLM"])("passes the exact model alias %s and keeps the prompt in a file", model => {
  expect(buildVibeHeadlessArgs("/fictional/lane/prompt", "/fictional/lane", model, "high")).toEqual([
    "--prompt-file", "/fictional/lane/prompt", "--model", model, "--thinking", "high", "--workdir", "/fictional/lane",
    "--auto-approve", "--output", "streaming", "--time-limit", "3600",
  ]);
  expect(() => buildVibeHeadlessArgs("/fictional/lane/prompt", "/fictional/lane", "--bad")).toThrow(/invalid model/);
});

it("defaults a build to 60 minutes and honours an explicit total budget", () => {
  // Vibe's own --time-limit is in seconds and must match the supervisor budget.
  expect(buildVibeHeadlessArgs("/fictional/lane/prompt", "/fictional/lane").slice(-2)).toEqual(["--time-limit", "3600"]);
  expect(buildVibeHeadlessArgs("/fictional/lane/prompt", "/fictional/lane", "GLM", "high", 45 * 60_000).slice(-2))
    .toEqual(["--time-limit", "2700"]);
  // The hard ceiling is reachable and is still refused above it.
  expect(buildVibeHeadlessArgs("/fictional/lane/prompt", "/fictional/lane", undefined, undefined, 180 * 60_000).slice(-2))
    .toEqual(["--time-limit", "10800"]);
  expect(() => buildVibeHeadlessArgs("/fictional/lane/prompt", "/fictional/lane", undefined, undefined, 180 * 60_000 + 1))
    .toThrow(/exceeds the 10800000 ms/);
});

it("gives Vibe a time limit that can never outlive the budget", () => {
  // Seconds are whole: rounding up would hand the child a longer budget than
  // the supervisor enforces, so a sub-second budget is bounded from below.
  expect(vibeTimeLimitSeconds(250)).toBe(1);
  expect(vibeTimeLimitSeconds(1_500)).toBe(1);
  expect(vibeTimeLimitSeconds(2_500)).toBe(2);
  expect(buildVibeHeadlessArgs("/fictional/lane/prompt", "/fictional/lane", undefined, undefined, 250).slice(-2))
    .toEqual(["--time-limit", "1"]);
});

it("keeps the stall watchdog independent of the total duration", () => {
  // A one-hour budget never lengthens the idle threshold: a live build that
  // stalls for two minutes still trips, however long its total budget is.
  const stalled = createVibeIdleWatchdog(120_000);
  expect(stalled(0, 10, 0)).toBe(false);
  expect(stalled(120_000, 20, 5)).toBe(false);
  expect(stalled(119_999, 20, 5)).toBe(false);
  expect(stalled(239_999, 20, 5)).toBe(false);
  expect(stalled(240_000, 20, 5)).toBe(true);
});

it("trips the Vibe watchdog only after a full interval without CPU or output progress", () => {
  const stalled = createVibeIdleWatchdog(1000);
  expect(stalled(0, 10, 0)).toBe(false);
  expect(stalled(900, 10, 5)).toBe(false);
  expect(stalled(1800, 20, 5)).toBe(false);
  expect(stalled(2799, 20, 5)).toBe(false);
  expect(stalled(2800, 20, 5)).toBe(true);
});

it("cannot certify that Vibe is idle without a CPU reading", () => {
  const stalled = createVibeIdleWatchdog(1000);
  expect(stalled(0, 0, 0)).toBe(false);
  expect(stalled(1200, undefined, 0)).toBe(false);
  expect(stalled(1800, 0, 0)).toBe(false);
  expect(stalled(2800, 0, 0)).toBe(true);
});

describe.runIf(process.platform === "linux")("delegated Vibe headless", () => {
  beforeEach(() => {
    const scratch = join(process.cwd(), ".tmp");
    mkdirSync(scratch, { recursive: true });
    root = realpathSync(mkdtempSync(join(scratch, "vibe-fixture-")));
    checkout = join(root, "checkout");
    lane = join(root, "lane");
    // The auto-approval guard reads the effective Vibe layers, so the fixture
    // owns its VIBE_HOME instead of depending on the developer's ~/.vibe.
    vibeHome = join(root, "vibe-home");
    mkdirSync(vibeHome);
    vi.stubEnv("VIBE_HOME", vibeHome);
    mkdirSync(checkout);
    git("init", "-q");
    git("-c", "user.name=Test Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
    git("worktree", "add", "-qb", "fixture-lane", lane);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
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

  it("refuses a second launch while the worktree is reserved", async () => {
    mkdirSync(join(lane, ".tmp", "vibe-active"), { recursive: true });
    expect(await launchVibeHeadless(fixture(lane, "concurrent"), authorize)).toMatchObject({
      state: "not-started", error: expect.stringMatching(/worktree already has a Vibe run/),
    });
  });

  it("reports a failed child exit with final output", async () => {
    fakeVibe("console.log('fixture failure'); process.exitCode = 7;");
    const launch = await launchVibeHeadless(fixture(), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await receipt(launch.result.path)).toMatchObject({ state: "failed", exitCode: 7 });
    expect(readFileSync(launch.logs.path, "utf8")).toMatch(/fixture failure/);
  });

  it("reports the effective total budget in the started receipt and in result.json", async () => {
    fakeVibe("console.log('bounded build');");
    for (const [name, maxDurationMs, expected] of [
      ["default-budget", undefined, 60 * 60_000],
      ["explicit-budget", 90 * 60_000, 90 * 60_000],
    ] as const) {
      const launch = await launchVibeHeadless({ ...fixture(lane, name), ...(maxDurationMs ? { maxDurationMs } : {}) }, authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(launch.limits).toEqual({ maxDurationMs: expected, effectiveMaxDurationMs: expected, idleTimeoutMs: 1000 });
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done", maxDurationMs: expected, idleTimeoutMs: 1000 });
    }
  });

  it("refuses an absent, zero, negative and above-ceiling total budget", async () => {
    for (const maxDurationMs of [0, -1, 180 * 60_000 + 1, 1.5, Number.NaN]) {
      expect(await launchVibeHeadless({ ...fixture(), maxDurationMs }, authorize)).toMatchObject({
        state: "not-started",
        error: expect.stringMatching(/max duration must be a positive integer|exceeds the 10800000 ms/),
      });
    }
    // Every refusal happens before anything is created in the lane.
    expect(existsSync(join(lane, ".h2a"))).toBe(false);
  });

  it("stops a build at its deadline and reports a timeout, never a success", async () => {
    const output = join(root, "kept-running.txt");
    // The fake build ignores SIGTERM and would keep succeeding past its budget.
    fakeVibe(`
      import { appendFileSync } from 'node:fs';
      process.on('SIGTERM', () => {});
      process.stdout.write('working');
      setInterval(() => appendFileSync(${JSON.stringify(output)}, 'still working\\n'), 50);
    `);
    const maxDurationMs = 1_500;
    // The watchdog must outlast the deadline: this test is about the budget,
    // and a 1000 ms idle threshold would trip first on a slow machine.
    const launch = await launchVibeHeadless({ ...fixture(lane, "deadline"), maxDurationMs, idleTimeoutMs: 10_000 }, authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    const record = await receipt(launch.result.path);
    // Vibe was handed a budget that ends with the deadline, not a second more.
    expect(record).toMatchObject({ kind: "h2a.run.failure", state: "failed", code: "vibe-process-failed",
      maxDurationMs, error: `Vibe stopped: time-limit (maxDurationMs=${maxDurationMs})` });
    expect(record.signal).toBe("SIGKILL");
    // A process that survives SIGTERM is SIGKILLed inside the fixed grace delay.
    const settled = readFileSync(output, "utf8").split("\n").filter(Boolean).length;
    await delay(400);
    expect(readFileSync(output, "utf8").split("\n").filter(Boolean).length).toBe(settled);
  }, 20_000);

  it("refuses an idle watchdog below the minimum", async () => {
    expect(await launchVibeHeadless({ ...fixture(), idleTimeoutMs: 999 }, authorize)).toMatchObject({
      state: "not-started", error: expect.stringMatching(/idle timeout must be an integer between 1000 and 899999 ms/),
    });
  });

  it("accepts the common watchdog ceiling of 899999 ms", async () => {
    fakeVibe("console.log('bounded watchdog');");
    const launch = await launchVibeHeadless({ ...fixture(lane, "watchdog-ceiling"), idleTimeoutMs: 899_999 }, authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(launch.limits.idleTimeoutMs).toBe(899_999);
    // The watchdog ceiling is not the run budget: idle 899999 is inside one hour.
    expect(launch.limits.maxDurationMs).toBe(60 * 60_000);
    for (const idleTimeoutMs of [900_000, 1_000_000, 1_800_000]) {
      expect(await launchVibeHeadless({ ...fixture(lane, `watchdog-${idleTimeoutMs}`), idleTimeoutMs }, authorize))
        .toMatchObject({ state: "not-started", error: expect.stringMatching(/between 1000 and 899999 ms/) });
    }
    expect(await receipt(launch.result.path)).toMatchObject({ state: "done", idleTimeoutMs: 899_999 });
  });

  // Pause and resume are a supervisor capability, not a caller's signal: a tree
  // that is merely SIGSTOPped keeps being timed and would be killed as a stall,
  // and a budget that keeps running while suspended is a budget the owner was
  // never given. These drive the real supervisor through its control file.
  it("freezes the idle watchdog while the owner has paused the run", async () => {
    const marker = join(root, "resumed.txt");
    // The build is silent for far longer than its watchdog, then proves it ran.
    fakeVibe(`
      import { writeFileSync } from 'node:fs';
      setTimeout(() => { writeFileSync(${JSON.stringify(marker)}, 'resumed'); console.log('finished'); }, 8000);
    `);
    const run = fixture(lane, "paused-watchdog");
    const launch = await launchVibeHeadless({ ...run, idleTimeoutMs: 3000 }, authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    // Pause well inside the watchdog delay, then hold the pause past it.
    const paused = setVibeHeadlessSuspend(lane, run.name, true);
    expect(paused.state).toBe("paused");
    await delay(6000);
    const stillRunning = !existsSync(launch.result.path);
    setVibeHeadlessSuspend(lane, run.name, false);
    // Silence far longer than the idle threshold must not be read as a stall.
    expect(stillRunning).toBe(true);
    expect(await receipt(launch.result.path, 30_000)).toMatchObject({ state: "done", exitCode: 0 });
    expect(readFileSync(marker, "utf8")).toBe("resumed");
    const record = JSON.parse(readFileSync(launch.result.path, "utf8"));
    // The frozen time is reported, never charged to the run.
    expect(record.pausedMs).toBeGreaterThanOrEqual(5000);
    expect(record.pausedIntervals).toHaveLength(1);
    expect(record.pausedIntervals[0]).toMatchObject({ from: expect.any(String), to: expect.any(String) });
  }, 40_000);

  it("does not let a suspended run outlive its total budget", async () => {
    fakeVibe(`
      import { appendFileSync } from 'node:fs';
      setInterval(() => appendFileSync(${JSON.stringify(join(root, "kept.txt"))}, 'tick\\n'), 100);
    `);
    const run = fixture(lane, "paused-budget");
    const launch = await launchVibeHeadless({ ...run, maxDurationMs: 4000, idleTimeoutMs: 60_000 }, authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    setVibeHeadlessSuspend(lane, run.name, true);
    // Twice the budget spent suspended: the run must still be alive.
    await delay(8000);
    expect(existsSync(launch.result.path)).toBe(false);
    setVibeHeadlessSuspend(lane, run.name, false);
    // Resumed, it still owes the budget it was given, measured on run time.
    expect(await receipt(launch.result.path, 30_000)).toMatchObject({ state: "failed", code: "vibe-process-failed",
      error: "Vibe stopped: time-limit (maxDurationMs=4000)" });
  }, 60_000);

  it("treats a kernel-suspended child tree as suspended, not as stalled", async () => {
    // Silence until well past the suspension, then output: only a supervisor
    // that reads the kernel's stop state can tell this from a stall.
    fakeVibe(`
      import { writeFileSync } from 'node:fs';
      setTimeout(() => { writeFileSync(${JSON.stringify(join(root, "woke.txt"))}, 'ok'); console.log('done'); }, 12000);
    `);
    const run = fixture(lane, "external-sigstop");
    const launch = await launchVibeHeadless({ ...run, idleTimeoutMs: 3000 }, authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    // A bare SIGSTOP on the agent's own process group: no control file, no
    // cooperation. The supervisor keeps running and must still read it right.
    const supervisor = Number((launch.session as { pid?: number }).pid);
    const vibePid = await waitForDescendant(supervisor, "vibe");
    process.kill(-vibePid, "SIGSTOP");
    await delay(6000);
    process.kill(-vibePid, "SIGCONT");
    // The watchdog reads /proc state, so the silence is not misread as a stall.
    expect(await receipt(launch.result.path, 30_000)).toMatchObject({ state: "done", exitCode: 0 });
    expect(readFileSync(join(root, "woke.txt"), "utf8")).toBe("ok");
  }, 40_000);

  it("reports a pause request on a finished run as a no-op", async () => {
    fakeVibe("console.log('already finished');");
    const run = fixture(lane, "pause-after-done");
    const launch = await launchVibeHeadless(run, authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await receipt(launch.result.path)).toMatchObject({ state: "done" });
    expect(setVibeHeadlessSuspend(lane, run.name, true)).toMatchObject({ state: "done", paused: false });
    expect(() => setVibeHeadlessSuspend(lane, "../escape", true)).toThrow(/valid run name/);
  });

  it("refuses a worktree that already hosts a live session", async () => {    const occupied = { ...fixture(), liveSessions: () => ["sess:interactive-owner"] };
    expect(await launchVibeHeadless(occupied, authorize)).toMatchObject({
      state: "not-started", error: expect.stringMatching(/already hosts a live session.*sess:interactive-owner/),
    });
    expect(existsSync(join(lane, ".h2a"))).toBe(false);
  });

  it("reaps a reservation whose holder is gone and keeps a live one", async () => {
    const claim = join(lane, ".tmp", "vibe-active");
    mkdirSync(claim, { recursive: true });
    const token = "a".repeat(32);
    writeFileSync(join(claim, "claim"), JSON.stringify({
      lane, main: checkout, holder: process.pid, token, delegation: { depth: 1 },
    }));
    expect(await launchVibeHeadless(fixture(), authorize)).toMatchObject({
      state: "not-started", error: expect.stringMatching(/worktree already has a Vibe run/),
    });
    // A claim left behind by a dead launcher must not wedge the worktree.
    writeFileSync(join(claim, "claim"), JSON.stringify({
      lane, main: checkout, holder: 2 ** 22 + 7, token, delegation: { depth: 1 },
    }));
    fakeVibe("console.log('recovered');");
    const launch = await launchVibeHeadless(fixture(lane, "recovered"), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
  });

  it("refuses auto-approval while a Vibe config layer still enables MCP", async () => {
    const reasons = [
      () => writeFileSync(join(vibeHome, "config.toml"), "enable_mcp = true\n"),
      () => writeFileSync(join(vibeHome, "config.toml"), '[[mcp_servers]]\nname = "h2a"\ntransport = "stdio"\n'),
      () => {
        mkdirSync(join(lane, ".vibe"), { recursive: true });
        writeFileSync(join(lane, ".vibe", "config.toml"), '[[mcp_servers]]\nname = "h2a"\n');
      },
      () => writeFileSync(join(vibeHome, "managed_config_cache.json"), JSON.stringify({
        state: "enabled", toml: '[[mcp_servers]]\nname = "h2a"\n',
      })),
    ];
    for (const configure of reasons) {
      rmSync(join(vibeHome, "config.toml"), { force: true });
      rmSync(join(vibeHome, "managed_config_cache.json"), { force: true });
      rmSync(join(lane, ".vibe"), { recursive: true, force: true });
      configure();
      expect(await launchVibeHeadless(fixture(), authorize)).toMatchObject({
        state: "not-started", error: expect.stringMatching(/still enables MCP servers/),
      });
    }
    // A server that is explicitly disabled is inert and lets the run proceed.
    rmSync(join(lane, ".vibe"), { recursive: true, force: true });
    writeFileSync(join(vibeHome, "managed_config_cache.json"), JSON.stringify({ state: "disabled" }));
    writeFileSync(join(vibeHome, "config.toml"), '[[mcp_servers]]\nname = "h2a"\ndisabled = true\ntransport = "stdio"\n');
    fakeVibe("console.log('mcp-free');");
    const launch = await launchVibeHeadless(fixture(lane, "mcp-free"), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
  });
});
