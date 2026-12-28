import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { headlessCommand } from "../dist/tmux.js";
import { buildVibeHeadlessArgs, buildVibeHeadlessResumeArgs, createVibeIdleWatchdog, launchVibeHeadless, reapVibeGroup, resolveVibeApiKey, vibeOutputHasCompletionMarker, vibeTimeLimitSeconds } from "../dist/vibe-headless.js";
import { assertVibeKeyringSupervised, loadVibeKeyringHome } from "../dist/vibe-keyring.js";

let root: string;
let checkout: string;
let lane: string;
let vibeHome: string;
let configDirectory: string;
let supervisorEntrypoint: string;
// 60 s, not 1 s: a fake Vibe is a whole node process, and on a loaded runner
// its boot alone can idle past a one-second watchdog and report a stall.
const FIXTURE_IDLE_MS = 60_000;
const fixture = (workspace = lane, name = "fixture") => ({ workspace, name, prompt: "Fictitious brief",
  detached: true, h2aSidecar: false, idleTimeoutMs: FIXTURE_IDLE_MS, model: "deepseek-4.1-flash" });
const authorize = () => {};
/** Supervisor pids started by the current case; teardown awaits every one. */
const supervisors = new Set<number>();

async function waitProcessExit(pid: number): Promise<void> {
  // 500 x 10 ms: bounded well inside the hook timeout, so a hung supervisor is
  // SIGKILLed by the fallback below instead of timing the hook out first.
  for (let attempt = 0; attempt < 500; attempt++) {
    try { process.kill(pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return; }
    await delay(10);
  }
  try { process.kill(-pid, "SIGKILL"); } catch { /* Already gone. */ }
  for (let attempt = 0; attempt < 200; attempt++) {
    try { process.kill(pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return; }
    await delay(10);
  }
}

function launchTracked(run: Parameters<typeof launchVibeHeadless>[0],
  authorizeFn: Parameters<typeof launchVibeHeadless>[1]) {
  return launchVibeHeadless(run, authorizeFn, pid => { supervisors.add(pid); }, { configDirectory, supervisorEntrypoint });
}

function configureSupervisor(directory: string, before = "") {
  configDirectory = directory;
  supervisorEntrypoint = join(root, "supervisor.mjs");
  const supervisor = new URL("../dist/vibe-headless.js", import.meta.url).href;
  writeFileSync(supervisorEntrypoint, `
    import { runVibeSupervisor } from ${JSON.stringify(supervisor)};
    ${before}
    await runVibeSupervisor(process.argv.slice(2), ${JSON.stringify(directory)});
  `, { mode: 0o600 });
}

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: checkout, stdio: "pipe" });
}

async function receipt(path: string) {
  // 400 x 25 ms: a deadline run legitimately needs its budget plus the 2 s
  // SIGKILL grace before it can publish, so 4 s was a false failure waiting
  // to happen on a loaded runner.
  for (let attempt = 0; attempt < 400; attempt++) {
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
    await delay(25);
  }
  throw new Error(`Missing Vibe result ${path}`);
}

/** Wait until the supervised child has written something: it is up from then on. */
async function childOutput(path: string) {
  for (let attempt = 0; attempt < 160; attempt++) {
    try { const text = readFileSync(path, "utf8"); if (text) return text; } catch { /* Not opened yet. */ }
    await delay(25);
  }
  throw new Error(`Missing Vibe output ${path}`);
}

function fakeVibe(code: string, symlinked = false) {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const executable = join(symlinked ? root : bin, "vibe");
  writeFileSync(executable, `#!${process.execPath}\n${code}\n`, { mode: 0o700 });
  if (symlinked) symlinkSync(executable, join(bin, "vibe"));
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
}

it.each(["deepseek-4.1-flash", "GLM"])("passes the exact model alias %s and keeps the prompt in a file", model => {
  expect(buildVibeHeadlessArgs("/fictional/lane/prompt", "/fictional/lane", model, "high")).toEqual([
    "--prompt-file", "/fictional/lane/prompt", "--model", model, "--thinking", "high", "--workdir", "/fictional/lane",
    "--auto-approve", "--output", "streaming", "--time-limit", "3600",
  ]);
  expect(() => buildVibeHeadlessArgs("/fictional/lane/prompt", "/fictional/lane", "--bad")).toThrow(/invalid model/);
  const sid = "11111111-2222-4333-8444-555555555555";
  expect(buildVibeHeadlessArgs("/fictional/lane/prompt", "/fictional/lane", model, "high", 3600_000, sid)).toEqual([
    "--prompt-file", "/fictional/lane/prompt", "--model", model, "--thinking", "high", "--workdir", "/fictional/lane",
    "--auto-approve", "--output", "streaming", "--time-limit", "3600", "--session-id", sid,
  ]);
  expect(() => buildVibeHeadlessArgs("/fictional/lane/prompt", "/fictional/lane", model, "high", 3600_000, "not-a-uuid")).toThrow(/UUID/);
  expect(buildVibeHeadlessResumeArgs("/fictional/lane/resume", "/fictional/lane", sid, 120_000)).toEqual([
    "--prompt-file", "/fictional/lane/resume", "--resume", sid, "--workdir", "/fictional/lane",
    "--auto-approve", "--output", "streaming", "--time-limit", "120",
  ]);
  expect(() => buildVibeHeadlessResumeArgs("/fictional/lane/resume", "/fictional/lane", "bad-id")).toThrow(/UUID/);
});

it("detects the completion marker only on the final non-empty assistant line", () => {
  expect(vibeOutputHasCompletionMarker("All done.\nDONE\n")).toBe(true);
  expect(vibeOutputHasCompletionMarker("DONE")).toBe(true);
  expect(vibeOutputHasCompletionMarker("Let me redo the tests.")).toBe(false);
  expect(vibeOutputHasCompletionMarker("DONE\nLet me redo the tests.")).toBe(false);
  expect(vibeOutputHasCompletionMarker("I will emit DONE when finished.")).toBe(false);
  expect(vibeOutputHasCompletionMarker("")).toBe(false);
  expect(vibeOutputHasCompletionMarker('{"role":"assistant","content":"Fixed.\\nDONE"}\n')).toBe(true);
  expect(vibeOutputHasCompletionMarker('{"role":"assistant","content":"Let me redo..."}')).toBe(false);
  expect(vibeOutputHasCompletionMarker('{"role":"assistant","content":"Fixed.\\nDONE"}\n{"type":"summary","ok":true}')).toBe(true);
  expect(vibeOutputHasCompletionMarker('{"role":"assistant","content":"DONE"}\n{"role":"tool","content":"DONE"}')).toBe(false);
  expect(vibeOutputHasCompletionMarker('{"role":"user","content":"DONE"}')).toBe(false);
  expect(vibeOutputHasCompletionMarker("DONE", "ALL_DONE")).toBe(false);
  expect(vibeOutputHasCompletionMarker("ALL_DONE\n", "ALL_DONE")).toBe(true);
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

it("reaps the Vibe process group fail-closed on a monotonic clock", async () => {
  const failure = (code: string) => Object.assign(new Error(code), { code });
  // Nothing was spawned, so there is no group to prove gone.
  expect(await reapVibeGroup(undefined)).toBe(true);
  // ESRCH is the only answer that proves the group is empty.
  expect(await reapVibeGroup(4_000_000, { probe: () => { throw failure("ESRCH"); } })).toBe(true);
  // A persistent EPERM never proves it: the caller must be told reaping failed.
  let clock = 0;
  expect(await reapVibeGroup(4_000_000, { now: () => clock,
    sleep: ms => { clock += ms; return Promise.resolve(); }, probe: () => { throw failure("EPERM"); } })).toBe(false);
  // An unexpected probe error is not a proof of death either.
  expect(await reapVibeGroup(4_000_000, { probe: () => { throw failure("EIO"); } })).toBe(false);
  // The bound is measured on the injected monotonic clock: one wait that jumps
  // past it ends the loop at once, where a wall clock would keep re-probing.
  let jumped = 0;
  let probes = 0;
  expect(await reapVibeGroup(4_000_000, { now: () => jumped,
    sleep: () => { jumped += 60_000; return Promise.resolve(); }, probe: () => { probes++; throw failure("EPERM"); } }))
    .toBe(false);
  expect(probes).toBe(1);
});

describe.runIf(process.platform === "linux")("delegated Vibe headless", () => {
  beforeEach(() => {
    supervisors.clear();
    const scratch = join(process.cwd(), ".tmp");
    mkdirSync(scratch, { recursive: true });
    root = realpathSync(mkdtempSync(join(scratch, "vibe-fixture-")));
    configureSupervisor(root);
    vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), homedir: root });
    checkout = join(root, "checkout");
    lane = join(root, "lane");
    // The auto-approval guard reads the effective Vibe layers, so the fixture
    // owns its VIBE_HOME instead of depending on the developer's ~/.vibe.
    vibeHome = join(root, "vibe-home");
    mkdirSync(vibeHome);
    vi.stubEnv("VIBE_HOME", vibeHome);
    vi.stubEnv("MISTRAL_API_KEY", "fictitious-launch-key");
    // The workstation .env pointer is fixture-owned too: without this, the
    // no-key refusal could resolve the developer's real .env on this machine.
    vi.stubEnv("H2A_VIBE_ENV_FILE", "");
    mkdirSync(checkout);
    git("init", "-q");
    git("-c", "user.name=Test Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
    git("worktree", "add", "-qb", "fixture-lane", lane);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    // A supervisor outlives its launch receipt by design and may still be
    // exiting when the case ends: never delete the fixture from under a
    // live writer. Await every tracked supervisor first; the bounded
    // rmSync retry is a last resort, never a substitute for the wait.
    await Promise.all([...supervisors].map(waitProcessExit));
    supervisors.clear();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    // The teardown itself is bounded by waitProcessExit; the explicit hook
    // timeout keeps a hung supervisor inside this hook instead of Vitest's 10 s.
  }, 20_000);

  describe("workstation keyring", () => {
    const canary = "fictitious-keyring-leak-canary";
    let station: string;
    let settings: string;
    let home: string;
    const writeSettings = (value: unknown = { home }) =>
      writeFileSync(settings, JSON.stringify(value), { mode: 0o600 });

    beforeEach(() => {
      // Policy and Vibe home must live outside a checkout.
      station = realpathSync(mkdtempSync(join(process.env.H2A_TEST_QUALIFICATION_ROOT ?? "/tmp", "h2a-vibe-keyring-")));
      vi.mocked(os.userInfo).mockReturnValue({ ...os.userInfo(), homedir: station });
      const configDir = join(station, ".config", "sentropic", "h2a");
      mkdirSync(configDir, { recursive: true, mode: 0o700 });
      configureSupervisor(configDir);
      settings = join(configDir, "vibe-keyring.json");
      home = join(station, ".vibe-test");
      mkdirSync(home, { mode: 0o700 });
      vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:abstract=fixture-user-bus");
    });

    afterEach(() => rmSync(station, { recursive: true, force: true }));

    it.each([
      ["process", () => { vi.stubEnv("H2A_VIBE_ENV_FILE", "/fictional/missing"); return {}; }],
      ["delegation", () => ({ delegationEnv: { H2A_VIBE_ENV_FILE: "/fictional/missing" } })],
      ["launch", () => ({ envFile: "/fictional/missing" })],
    ] as const)("refuses a %s legacy pointer when the policy exists, before looking for a key", async (_source, override) => {
      writeSettings({});
      vi.stubEnv("MISTRAL_API_KEY", "invalid\nkey");
      expect(await launchTracked({ ...fixture(), ...override() }, authorize)).toMatchObject({
        state: "not-started", code: "vibe-unverified-failure", error: expect.stringContaining("conflicts"),
      });
      expect(existsSync(join(lane, ".h2a", "runs"))).toBe(false);
    });

    it("uses the legacy launch key first, then the configured file, without the policy", async () => {
      const pointer = join(station, "legacy-fixture");
      writeFileSync(pointer, "MISTRAL_API_KEY=fictitious-file-key\n", { mode: 0o600 });
      fakeVibe(`console.log(process.env.MISTRAL_API_KEY === "fictitious-launch-key" ? "launch" :
        process.env.MISTRAL_API_KEY === "fictitious-file-key" ? "file" : "missing");
        console.log("DONE");`);
      vi.stubEnv("H2A_VIBE_ENV_FILE", pointer);
      for (const source of ["launch", "file"]) {
        if (source === "file") vi.stubEnv("MISTRAL_API_KEY", undefined);
        const launch = await launchTracked(fixture(lane, source), authorize);
        if (launch.state !== "started") throw new Error(launch.error);
        expect(await receipt(launch.result.path)).toMatchObject({ state: "done" });
        expect(readFileSync(launch.logs.path, "utf8")).toBe(`${source}\nDONE\n`);
      }
    });

    it("uses the launch key or refuses a missing key without either file", async () => {
      fakeVibe('if (process.env.MISTRAL_API_KEY === "fictitious-launch-key") console.log("DONE");');
      const launch = await launchTracked(fixture(), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done" });
      vi.stubEnv("MISTRAL_API_KEY", undefined);
      expect(await launchTracked(fixture(lane, "missing"), authorize)).toMatchObject({
        state: "not-started", code: "vibe-headless-refused", error: expect.stringContaining("MISTRAL_API_KEY is missing"),
      });
    });

    it.each([
      ["malformed JSON", () => writeFileSync(settings, "{", { mode: 0o600 })],
      ["unknown field", () => writeSettings({ home, model: "fake" })],
      ["missing home", () => writeSettings({})],
      ["non-string home", () => writeSettings({ home: 123 })],
      ["oversized file", () => writeSettings({ home: "x".repeat(4096) })],
      ["file permissions", () => { writeSettings(); chmodSync(settings, 0o640); }],
      ["directory policy", () => mkdirSync(settings, { mode: 0o700 })],
      ["FIFO policy", () => execFileSync("mkfifo", [settings])],
      ["dangling policy", () => symlinkSync(join(station, "absent"), settings)],
      ["linked policy", () => { writeSettings(); renameSync(settings, settings + ".real"); symlinkSync(settings + ".real", settings); }],
      ["hardlinked policy", () => { writeSettings(); linkSync(settings, settings + ".extra"); }],
      ["policy parent symlink", () => {
        writeSettings();
        const parent = join(settings, "..");
        renameSync(parent, parent + ".real");
        symlinkSync(parent + ".real", parent);
      }],
      ["wrong effective owner", () => { writeSettings(); vi.spyOn(process, "geteuid").mockReturnValue(123456); }],
      ["relative home", () => writeSettings({ home: "vibe-test" })],
      ["missing home directory", () => writeSettings({ home: join(station, "missing") })],
      ["home file", () => { rmSync(home, { recursive: true }); writeFileSync(home, "", { mode: 0o700 }); writeSettings(); }],
      ["noncanonical home", () => writeSettings({ home: `${station}/./.vibe-test` })],
      ["home permissions", () => { writeSettings(); chmodSync(home, 0o750); }],
      ["home symlink", () => { writeSettings(); renameSync(home, home + "-real"); symlinkSync(home + "-real", home); }],
      ["home parent symlink", () => {
        const alias = join(station, "alias");
        symlinkSync(station, alias);
        writeSettings({ home: join(alias, ".vibe-test") });
      }],
      ["writable home parent", () => {
        const parent = join(station, "shared");
        mkdirSync(parent);
        renameSync(home, join(parent, ".vibe-test"));
        chmodSync(parent, 0o777);
        writeSettings({ home: join(parent, ".vibe-test") });
      }],
      ["home in a checkout", () => { writeSettings(); writeFileSync(join(home, ".git"), "gitdir: fixture\n"); }],
      ["unsafe folder name", () => {
        const address = join(station, "example@invalid");
        renameSync(home, address);
        writeSettings({ home: address });
      }],
    ] as const)("refuses %s before creating a run", async (_case, invalidate) => {
      try {
        invalidate();
        expect(await launchTracked(fixture(), authorize)).toMatchObject({
          state: "not-started", code: "vibe-unverified-failure",
        });
        expect(existsSync(join(lane, ".h2a", "runs"))).toBe(false);
      } finally { vi.restoreAllMocks(); }
    });

    it.each(["file", "dangling link", "FIFO", "directory"])("refuses .env as a %s", async type => {
      writeSettings();
      const dotenv = join(home, ".env");
      if (type === "file") writeFileSync(dotenv, "", { mode: 0o600 });
      if (type === "dangling link") symlinkSync(join(station, "missing"), dotenv);
      if (type === "FIFO") execFileSync("mkfifo", [dotenv]);
      if (type === "directory") mkdirSync(dotenv, { mode: 0o700 });
      expect(await launchTracked(fixture(), authorize)).toMatchObject({
        state: "not-started", code: "vibe-unverified-failure", error: "Vibe folder .vibe-test. Remove .env before launching with the system keyring.",
      });
    });

    it("passes only the selected folder and service bus through the gate", async () => {
      writeSettings();
      for (const name of ["MISTRAL_API_KEY", "mIsTrAl_ApI_KeY", "VIBE_HOME", "VIBE_TOKEN_STORE", "VIBE_AUTH_MECHANISM",
        "VIBE_TEST_DISABLE_KEYRING", "VIBE_EXTENSION_KEY_FALLBACK", "VIBE_EXPERIMENTAL_SHARED_APP_SERVER",
        "VIBE_APP_SERVER_CMD", "CLAUDE_CODE_SESSION_ID"]) vi.stubEnv(name, canary);
      vi.stubEnv("H2A_VIBE_ENV_FILE", " ");
      const gate = join(station, "gate");
      writeFileSync(gate, '#!/bin/sh\n[ "$1" = vibe ] || exit 2\nexec "$@"\n', { mode: 0o700 });
      vi.stubEnv("VIBE_GATE", gate);
      fakeVibe(`
        import { existsSync, readFileSync } from "node:fs";
        const argv = process.argv.slice(2);
        const handoff = argv[argv.indexOf("--prompt-file") + 1].replace(/prompt$/, "api-key");
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
          /^(VIBE_|H2A_CRED_|MISTRAL_API_KEY$|H2A_VIBE_ENV_FILE$|CLAUDE_CODE_SESSION_ID$)/i.test(key)));
        console.log(JSON.stringify({ argv, env, handoff: existsSync(handoff), path: process.env.PATH,
          bus: process.env.DBUS_SESSION_BUS_ADDRESS, runtime: process.env.XDG_RUNTIME_DIR,
          claimHome: JSON.parse(readFileSync(".tmp/vibe-active/claim", "utf8")).keyringHome }));
        console.error("Reading API keys from the system keyring");
        console.log("DONE");
      `);
      const launch = await launchTracked({ ...fixture(), delegationEnv: {
        HOME: "/fictional/caller", REMOTE_CLI_CONFIG_HOME: "/fictional/caller", VIBE_HOME: "/fictional/poison",
        DBUS_SESSION_BUS_ADDRESS: "unix:abstract=caller",
      } }, authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done", resumes: 0 });
      const out = readFileSync(launch.logs.path, "utf8");
      const seen = JSON.parse(out.split("\n")[0]!);
      expect(seen).toMatchObject({
        env: { VIBE_HOME: home, VIBE_TOKEN_STORE: "keyring", VIBE_EXPERIMENTAL_SHARED_APP_SERVER: "0", VIBE_GATE: gate },
        claimHome: home, bus: "unix:abstract=fixture-user-bus", runtime: process.env.XDG_RUNTIME_DIR, handoff: false,
      });
      expect(Object.keys(seen.env).sort()).toEqual(["VIBE_EXPERIMENTAL_SHARED_APP_SERVER", "VIBE_GATE", "VIBE_HOME", "VIBE_TOKEN_STORE"]);
      expect(seen.path).not.toContain("vibe-shim");
      expect(readFileSync(launch.logs.stderr, "utf8")).toBe("");
      for (const value of [out, JSON.stringify(launch), readFileSync(launch.result.path, "utf8")]) expect(value).not.toContain(canary);
      expect(existsSync(join(launch.result.path, "..", "api-key"))).toBe(false);
    });

    it.each(["closes", "reopens"])("completes when the gate %s fd 3", async operation => {
      writeSettings();
      const gate = join(station, "gate");
      const lock = join(station, "gate-lock");
      const redirect = operation === "closes" ? "exec 3>&-" : `exec 3>"${lock}"\nprintf 'locked\\n' >&3`;
      writeFileSync(gate, `#!/bin/sh\n[ "$1" = vibe ] || exit 2\n${redirect}\nexec "$@"\n`, { mode: 0o700 });
      vi.stubEnv("VIBE_GATE", gate);
      fakeVibe('console.log("DONE");');
      const launch = await launchTracked(fixture(), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0, attempts: [{ markerFound: true }] });
      expect(readFileSync(launch.logs.path, "utf8")).toBe("DONE\n");
      expect(existsSync(join(launch.result.path, "..", "vibe-shim"))).toBe(false);
      if (operation === "reopens") expect(readFileSync(lock, "utf8")).toBe("locked\n");
    });

    it("refuses a missing service bus before spawning", async () => {
      writeSettings();
      vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", `unix:path=${join(station, "missing-bus")}`);
      expect(await launchTracked(fixture(), authorize)).toMatchObject({
        state: "not-started", code: "vibe-keyring-unavailable", error: expect.stringContaining("Vibe folder .vibe-test"),
      });
      expect(existsSync(join(lane, ".h2a", "runs"))).toBe(false);
    });

    it.each([
      ["vibe-keyring-unavailable", "Error: The system keyring is locked", 1],
      ["vibe-login-required", "Missing MISTRAL_API_KEY environment variable for mistral provider", 1],
      ["vibe-login-required", '{"code":"sign_in_expired"}', 0],
      ["vibe-quota-exhausted", '{"reason":"usage_limit"}', 0],
      ["vibe-quota-exhausted", '{"code":"model_billing_denied"}', 0],
      ["vibe-quota-exhausted", "HTTP 402 Payment Required", 0],
      ["vibe-unverified-failure", "HTTP 429 Too Many Requests", 0],
      ["vibe-unverified-failure", "Unknown provider failure", 1],
    ] as const)("classifies %s from %s without persisting stderr or resuming", async (code, diagnostic, exitCode) => {
      writeSettings();
      const split = Math.floor(diagnostic.length / 2);
      fakeVibe(`
        console.log("Working.");
        process.stderr.write("x".repeat(20000) + "\\n" + ${JSON.stringify(diagnostic.slice(0, split))});
        setTimeout(() => {
          process.stderr.write(${JSON.stringify(diagnostic.slice(split) + "\n" + canary + "\n")});
          process.exitCode = ${exitCode};
        }, 30);
      `);
      const launch = await launchTracked(fixture(), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({
        state: "failed", code, exitCode, retrySafe: false, resumes: 0,
        error: expect.stringContaining("Vibe folder .vibe-test"),
        attempts: [{ mode: "initial", exitCode }],
      });
      expect(readFileSync(launch.logs.stderr, "utf8")).toBe("");
      expect(readFileSync(launch.result.path, "utf8")).not.toContain(canary);
    });

    it("spawns once when Vibe exits zero without a marker after running out of allowance", async () => {
      writeSettings();
      const calls = join(root, "vibe-calls");
      fakeVibe(`
        import { appendFileSync } from "node:fs";
        appendFileSync(${JSON.stringify(calls)}, "spawn\\n");
        console.log("Working.");
        console.error("You're out of Vibe allowance.");
      `);
      const launch = await launchTracked(fixture(), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({
        state: "failed", exitCode: 0, code: "vibe-unverified-failure", retrySafe: false, maxResumes: 0, resumes: 0,
        error: expect.stringContaining("Exhausted quota is one possible cause"),
        attempts: [{ mode: "initial", markerFound: false }],
      });
      expect(readFileSync(calls, "utf8")).toBe("spawn\n");
      expect(readFileSync(launch.logs.stderr, "utf8")).toBe("");
    });

    it("resolves the policy from the passwd home despite caller overrides", () => {
      writeSettings();
      const other = join(station, "elsewhere");
      const otherConfig = join(other, ".config", "sentropic", "h2a");
      mkdirSync(otherConfig, { recursive: true, mode: 0o700 });
      writeFileSync(join(otherConfig, "vibe-keyring.json"), JSON.stringify({ home: other }), { mode: 0o600 });
      vi.stubEnv("HOME", other);
      vi.stubEnv("REMOTE_CLI_CONFIG_HOME", other);
      expect(loadVibeKeyringHome()).toBe(home);
      rmSync(settings);
      expect(loadVibeKeyringHome()).toBeUndefined();
    });

    it("keeps launch, gate, stall and time limit diagnostics in keyring mode", async () => {
      writeSettings();
      const name = join(lane, ".h2a", "runs", "fixture");
      mkdirSync(name, { recursive: true });
      expect(await launchTracked(fixture(), authorize)).toMatchObject({ state: "not-started", code: "vibe-headless-refused",
        error: "Vibe headless name already exists in this worktree; choose a new name" });
      const active = join(lane, ".tmp", "vibe-active");
      mkdirSync(active);
      expect(await launchTracked(fixture(), authorize)).toMatchObject({ state: "not-started", code: "vibe-headless-refused",
        error: "This worktree already has a Vibe run reservation in .tmp/vibe-active" });
      rmSync(active, { recursive: true });
      const gate = join(root, "gate");
      vi.stubEnv("VIBE_GATE", gate);
      expect(await launchTracked(fixture(), authorize)).toMatchObject({ state: "not-started", code: "vibe-headless-refused",
        error: "the configured Vibe gate is not an executable file" });
      fakeVibe(`
        console.error("HTTP 402 Payment Required");
        setInterval(() => {}, 10_000);
      `);
      writeFileSync(gate, '#!/bin/sh\necho "HTTP 402 Payment Required" >&2\nexit 75\n', { mode: 0o700 });
      const gated = await launchTracked(fixture(lane, "gated"), authorize);
      if (gated.state !== "started") throw new Error(gated.error);
      expect(await receipt(gated.result.path)).toMatchObject({ state: "failed", code: "vibe-gate-timeout",
        error: "the Vibe fleet gate waited past its timeout (exit 75); Vibe was not started, wait for a lane to finish and launch again" });
      vi.stubEnv("VIBE_GATE", undefined);
      for (const [name, idleTimeoutMs, maxDurationMs, expected] of [
        ["stall", 1_500, 30_000, { state: "stalled", code: "vibe-stalled", error: "Vibe stalled for 1500 ms with no CPU or output progress" }],
        ["deadline", FIXTURE_IDLE_MS, 1_500, { state: "failed", code: "vibe-process-failed", error: "Vibe stopped: time-limit (maxDurationMs=1500)" }],
      ] as const) {
        const launch = await launchTracked({ ...fixture(lane, name), idleTimeoutMs, maxDurationMs }, authorize);
        if (launch.state !== "started") throw new Error(launch.error);
        expect(await receipt(launch.result.path)).toMatchObject(expected);
      }
    }, 20_000);

    it("removes a legacy handoff when the policy appears before reservation proof fails", async () => {
      fakeVibe('console.log("Should never run");');
      configureSupervisor(configDirectory, `
        import { rmSync, writeFileSync } from "node:fs";
        writeFileSync(${JSON.stringify(settings)}, ${JSON.stringify(JSON.stringify({ home }))}, { mode: 0o600 });
        rmSync(".tmp/vibe-active/claim");
      `);
      const launch = await launchTracked(fixture(), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({
        state: "failed", code: "vibe-process-failed", error: "Vibe headless supervisor requires a valid worktree reservation",
      });
      expect(existsSync(join(launch.result.path, "..", "api-key"))).toBe(false);
      expect(existsSync(launch.logs.path)).toBe(false);
    });

    it("accepts a completion marker and zero exit after a transient 429", async () => {
      writeSettings();
      fakeVibe('console.error("HTTP 429 Too Many Requests"); console.log("DONE");');
      const launch = await launchTracked(fixture(), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0, resumes: 0 });
      expect(readFileSync(launch.logs.stderr, "utf8")).toBe("");
    });

    it("checks .env after a gate wait before spawning Vibe", async () => {
      writeSettings();
      const gate = join(root, "gate");
      const waiting = join(root, "waiting");
      const admitted = join(root, "admitted");
      writeFileSync(gate, `#!/bin/sh\ntouch '${waiting}'\nwhile [ ! -e '${admitted}' ]; do sleep 0.05; done\nexec "$@"\n`, { mode: 0o700 });
      vi.stubEnv("VIBE_GATE", gate);
      fakeVibe('console.log("Should never run");');
      const launch = await launchTracked(fixture(), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      try {
        for (let attempt = 0; attempt < 160 && !existsSync(waiting); attempt++) await delay(25);
        expect(existsSync(waiting)).toBe(true);
        symlinkSync(join(station, "absent"), join(home, ".env"));
      } finally { writeFileSync(admitted, ""); }
      expect(await receipt(launch.result.path)).toMatchObject({ state: "failed", code: "vibe-unverified-failure",
        error: "Vibe folder .vibe-test. Verify that .env is absent before launching with the system keyring." });
      expect(readFileSync(launch.logs.path, "utf8")).toBe("");
    });

    it("keeps the inherited credential pointer outside the Vibe denylist", async () => {
      writeSettings();
      vi.stubEnv("H2A_CRED_ENV_FILE", "/fictional/h2a-credential-pointer");
      fakeVibe('console.log(process.env.H2A_CRED_ENV_FILE); console.log("DONE");');
      const launch = await launchTracked(fixture(), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done" });
      expect(readFileSync(launch.logs.path, "utf8")).toBe("/fictional/h2a-credential-pointer\nDONE\n");
    });

    it("keeps legacy key launches when the caller config path cannot be traversed", async () => {
      const blocked = join(root, "config-home-file");
      writeFileSync(blocked, "");
      vi.stubEnv("REMOTE_CLI_CONFIG_HOME", blocked);
      configureSupervisor(blocked);
      expect(loadVibeKeyringHome()).toBeUndefined();
      expect(loadVibeKeyringHome(false, blocked)).toBeUndefined();
      fakeVibe('if (process.env.MISTRAL_API_KEY === "fictitious-launch-key") console.log("DONE");');
      const launch = await launchTracked(fixture(), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done" });
    });

    it("refuses structured and delegate launch guards whenever the file exists", async () => {
      writeSettings({});
      expect(assertVibeKeyringSupervised).toThrow(/requires a supervised headless launch/);
      const resultPath = join(station, "delegate-result");
      const outputPath = join(station, "delegate-output");
      expect(() => headlessCommand("vibe", "fake-vibe", [], resultPath, outputPath, ""))
        .toThrow(/requires a supervised headless launch/);
      const wrapper = supervisorEntrypoint;
      const result = spawnSync(process.execPath, [wrapper, "--delegate", resultPath, outputPath, "", "fake-vibe"], {
        cwd: lane, stdio: "pipe", timeout: 5_000,
      });
      expect(result.status).toBe(1);
      expect(await receipt(resultPath)).toMatchObject({ state: "failed", code: "vibe-unverified-failure", retrySafe: false });
      expect(existsSync(outputPath)).toBe(false);
    });
  });

  it("refuses main, a plain directory, MCP-enabled and attached launches before creating output", async () => {
    for (const [run, message] of [
      [fixture(checkout), /dedicated linked Git worktree/],
      [fixture(root), /dedicated linked Git worktree/],
      [{ ...fixture(), h2aSidecar: true }, /MCP.*disabled/],
      [{ ...fixture(), detached: false }, /--no-attach/],
    ] as const) {
      expect(await launchTracked(run, authorize)).toMatchObject({ state: "not-started", error: expect.stringMatching(message) });
    }
    expect(await launchTracked(fixture())).toMatchObject({ state: "not-started", error: expect.stringMatching(/authorized conductor or swarm/) });
    expect(await launchTracked(fixture(), () => { throw new Error("workspace permission missing"); }))
      .toMatchObject({ state: "not-started", error: "workspace permission missing" });
    vi.stubEnv("REMOTE_DELEGATE_DEPTH", "0");
    expect(await launchTracked(fixture(), authorize)).toMatchObject({ state: "not-started", error: expect.stringMatching(/delegation budget/) });
    expect(existsSync(join(lane, ".h2a"))).toBe(false);
  });

  it("refuses a symlinked temporary directory", async () => {
    symlinkSync(root, join(lane, ".tmp"));
    expect(await launchTracked(fixture(), authorize)).toMatchObject({ state: "not-started", error: expect.stringMatching(/local directory/) });
  });

  it("routes temp variables inside the worktree, keeps Vibe MCP env and publishes final output", async () => {
    fakeVibe(`
      import { readFileSync } from 'node:fs';
      const argv = process.argv.slice(2);
      const { TMPDIR, TMP, TEMP, VIBE_ENABLE_MCP, vibe_enable_mcp, VIBE_MCP_SERVERS } = process.env;
      process.stdout.write(JSON.stringify({ argv, prompt: readFileSync(argv[1], 'utf8'), cwd: process.cwd(),
        TMPDIR, TMP, TEMP, VIBE_ENABLE_MCP, vibe_enable_mcp, VIBE_MCP_SERVERS }) + '\\nDONE\\n');
    `);
    vi.stubEnv("VIBE_ENABLE_MCP", "true");
    vi.stubEnv("vibe_enable_mcp", "true");
    vi.stubEnv("VIBE_MCP_SERVERS", '[{"name":"h2a"}]');
    const launch = await launchTracked(fixture(), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(launch.session.h2aSidecar).toBe(false);
    const done = await receipt(launch.result.path);
    expect(done).toMatchObject({ state: "done", exitCode: 0, completionMarker: "DONE", maxResumes: 4, resumes: 0 });
    const result = JSON.parse(readFileSync(launch.logs.path, "utf8").split("\n")[0]!);
    expect(result).toMatchObject({ cwd: lane, TMPDIR: join(lane, ".tmp"),
      TMP: join(lane, ".tmp"), TEMP: join(lane, ".tmp"),
      VIBE_ENABLE_MCP: "true", vibe_enable_mcp: "true", VIBE_MCP_SERVERS: '[{"name":"h2a"}]' });
    expect(result.prompt).toContain("Fictitious brief");
    expect(result.prompt).toContain("DONE");
    expect(result.argv).toEqual(buildVibeHeadlessArgs(result.argv[1], lane, "deepseek-4.1-flash", undefined, undefined, done.sessionId));
    expect(existsSync(result.argv[1])).toBe(false);
  });

  it("refuses a second launch while the worktree is reserved", async () => {
    mkdirSync(join(lane, ".tmp", "vibe-active"), { recursive: true });
    expect(await launchTracked(fixture(lane, "concurrent"), authorize)).toMatchObject({
      state: "not-started", error: expect.stringMatching(/worktree already has a Vibe run/),
    });
  });

  it("reports a failed child exit with final output", async () => {
    fakeVibe("console.log('fixture failure'); process.exitCode = 7;");
    const launch = await launchTracked(fixture(), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await receipt(launch.result.path)).toMatchObject({ state: "failed", exitCode: 7 });
    expect(readFileSync(launch.logs.path, "utf8")).toMatch(/fixture failure/);
  });

  it("reports the effective total budget in the started receipt and in result.json", async () => {
    fakeVibe("console.log('bounded build'); console.log('DONE');");
    for (const [name, maxDurationMs, expected] of [
      ["default-budget", undefined, 60 * 60_000],
      ["explicit-budget", 90 * 60_000, 90 * 60_000],
    ] as const) {
      const launch = await launchTracked({ ...fixture(lane, name), ...(maxDurationMs ? { maxDurationMs } : {}) }, authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(launch.limits).toEqual({ maxDurationMs: expected, effectiveMaxDurationMs: expected, idleTimeoutMs: FIXTURE_IDLE_MS });
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done", maxDurationMs: expected, idleTimeoutMs: FIXTURE_IDLE_MS });
    }
  });

  it("releases the reservation before the receipt and leaves no writer behind (50 sequential runs)", async () => {
    // A slow `git` widens every auxiliary-command window the supervisor has,
    // including the lane journal it appends around the child. A writer shim
    // also appends to a marker inside the fixture on each call, like the
    // git-propagation case that raced teardown with ENOTEMPTY (#767).
    const realGit = (process.env.PATH ?? "").split(":").filter(Boolean)
      .map(dir => join(dir, "git")).find(path => existsSync(path));
    if (!realGit) throw new Error("fixture requires a real git on PATH");
    const shimDir = join(root, "slow-git-shim");
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, "git"),
      `#!/bin/sh\nprintf x >> '${join(root, "git-marker")}' 2>/dev/null\nsleep 0.06\nexec '${realGit}' "$@"\n`, { mode: 0o700 });
    vi.stubEnv("PATH", `${shimDir}:${process.env.PATH}`);
    fakeVibe("console.log('sequential ok'); console.log('DONE');");
    const active = join(lane, ".tmp", "vibe-active");
    for (let iteration = 0; iteration < 50; iteration++) {
      const launch = await launchTracked(fixture(lane, `seq-${iteration}`), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
      // The receipt is the contract: whoever observes it may launch the
      // next run and tear the fixture down without racing this supervisor.
      expect(existsSync(active)).toBe(false);
      await waitProcessExit(launch.session.pid);
    }
    rmSync(root, { recursive: true, force: true });
  }, 240_000);

  it("refuses an absent, zero, negative and above-ceiling total budget", async () => {
    for (const maxDurationMs of [0, -1, 180 * 60_000 + 1, 1.5, Number.NaN]) {
      expect(await launchTracked({ ...fixture(), maxDurationMs }, authorize)).toMatchObject({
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
    const launch = await launchTracked({ ...fixture(lane, "deadline"), maxDurationMs, idleTimeoutMs: 10_000 }, authorize);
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
    expect(await launchTracked({ ...fixture(), idleTimeoutMs: 999 }, authorize)).toMatchObject({
      state: "not-started", error: expect.stringMatching(/idle timeout must be an integer between 1000 and 899999 ms/),
    });
  });

  it("accepts the common watchdog ceiling of 899999 ms", async () => {
    fakeVibe("console.log('bounded watchdog'); console.log('DONE');");
    const launch = await launchTracked({ ...fixture(lane, "watchdog-ceiling"), idleTimeoutMs: 899_999 }, authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(launch.limits.idleTimeoutMs).toBe(899_999);
    // The watchdog ceiling is not the run budget: idle 899999 is inside one hour.
    expect(launch.limits.maxDurationMs).toBe(60 * 60_000);
    for (const idleTimeoutMs of [900_000, 1_000_000, 1_800_000]) {
      expect(await launchTracked({ ...fixture(lane, `watchdog-${idleTimeoutMs}`), idleTimeoutMs }, authorize))
        .toMatchObject({ state: "not-started", error: expect.stringMatching(/between 1000 and 899999 ms/) });
    }
    expect(await receipt(launch.result.path)).toMatchObject({ state: "done", idleTimeoutMs: 899_999 });
  });

  it("refuses a worktree that already hosts a live session", async () => {
    const occupied = { ...fixture(), liveSessions: () => ["sess:interactive-owner"] };
    expect(await launchTracked(occupied, authorize)).toMatchObject({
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
    expect(await launchTracked(fixture(), authorize)).toMatchObject({
      state: "not-started", error: expect.stringMatching(/worktree already has a Vibe run/),
    });
    // A claim left behind by a dead launcher must not wedge the worktree.
    writeFileSync(join(claim, "claim"), JSON.stringify({
      lane, main: checkout, holder: 2 ** 22 + 7, token, delegation: { depth: 1 },
    }));
    fakeVibe("console.log('recovered'); console.log('DONE');");
    const launch = await launchTracked(fixture(lane, "recovered"), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
  });

  it("reaps by supervisor liveness, not the launcher's, once the claim is stamped", async () => {
    const claim = join(lane, ".tmp", "vibe-active", "claim");
    mkdirSync(join(lane, ".tmp", "vibe-active"), { recursive: true });
    const stamp = (holder: number, supervisor: number) => writeFileSync(claim, JSON.stringify({
      lane, main: checkout, holder, token: "b".repeat(32), delegation: { depth: 1 }, supervisor,
    }));
    // A live supervisor blocks even after the launcher that reserved it exited.
    stamp(2 ** 22 + 7, process.pid);
    expect(await launchTracked(fixture(lane, "supervisor-live"), authorize)).toMatchObject({
      state: "not-started", error: "This worktree already has a Vibe run reservation in .tmp/vibe-active",
    });
    // A dead supervisor is reaped even while its launcher is still alive.
    stamp(process.pid, 2 ** 22 + 7);
    fakeVibe("console.log('orphaned by a dead supervisor'); console.log('DONE');");
    const launch = await launchTracked(fixture(lane, "supervisor-dead"), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
  });

  it("stamps the supervisor pid into the claim it proved, never trusting the launcher", async () => {
    const directory = join(lane, ".h2a", "runs", "stamped");
    const active = join(lane, ".tmp", "vibe-active");
    mkdirSync(directory, { recursive: true });
    mkdirSync(active, { recursive: true });
    // A directly invoked supervisor was never stamped by a launcher: only the
    // process that proves the reservation may record its own pid in it.
    const claim = JSON.stringify({ lane, main: checkout, holder: process.pid,
      token: "c".repeat(32), delegation: { depth: 1 } });
    writeFileSync(join(active, "claim"), claim);
    fakeVibe(`
      import { readFileSync } from 'node:fs';
      const claim = JSON.parse(readFileSync('.tmp/vibe-active/claim', 'utf8'));
      process.stdout.write(JSON.stringify({ stampedByParent: claim.supervisor === process.ppid,
        alive: claim.supervisor > 1, holder: claim.holder }));
    `);
    execFileSync(process.execPath, [supervisorEntrypoint,
      directory, "1000", "5000", claim], {
      cwd: lane, stdio: "pipe", timeout: 15_000,
      env: { ...process.env, MISTRAL_API_KEY: "fictitious-key", TMPDIR: join(lane, ".tmp"),
        TMP: join(lane, ".tmp"), TEMP: join(lane, ".tmp") },
    });
    expect(await receipt(join(directory, "result.json"))).toMatchObject({ state: "done", exitCode: 0 });
    expect(JSON.parse(readFileSync(join(directory, "output.log"), "utf8")))
      .toEqual({ stampedByParent: true, alive: true, holder: process.pid });
    expect(existsSync(active)).toBe(false);
  });

  it("never clobbers a foreign reservation when the handed token differs", async () => {
    const directory = join(lane, ".h2a", "runs", "foreign-token");
    const active = join(lane, ".tmp", "vibe-active");
    mkdirSync(directory, { recursive: true });
    mkdirSync(active, { recursive: true });
    // A live claim belonging to someone else, and a supervisor handed a
    // different token: the proof must refuse and the claim must survive as is.
    const foreign = JSON.stringify({ lane, main: checkout, holder: 2 ** 22 + 7,
      token: "d".repeat(32), delegation: { depth: 1 } });
    writeFileSync(join(active, "claim"), foreign);
    const handed = JSON.stringify({ lane, main: checkout, holder: process.pid,
      token: "e".repeat(32), delegation: { depth: 1 } });
    execFileSync(process.execPath, [supervisorEntrypoint,
      directory, "1000", "5000", handed], {
      cwd: lane, stdio: "pipe", timeout: 15_000,
      env: { ...process.env, MISTRAL_API_KEY: "fictitious-key" },
    });
    expect(await receipt(join(directory, "result.json"))).toMatchObject({
      state: "failed", error: expect.stringMatching(/valid worktree reservation/),
    });
    expect(readFileSync(join(active, "claim"), "utf8")).toBe(foreign);
  });

  it("releases the reservation when its own cleanup throws after the child exits", async () => {
    const directory = join(lane, ".h2a", "runs", "cleanup-throws");
    const active = join(lane, ".tmp", "vibe-active");
    mkdirSync(directory, { recursive: true });
    // rmSync(force) on a directory throws EISDIR: the supervisor's cleanup
    // fails after a successful child, and the reservation must still be freed.
    mkdirSync(join(directory, "prompt"), { recursive: true });
    writeFileSync(join(directory, "prompt", "kept"), "not a file");
    mkdirSync(active, { recursive: true });
    const claim = JSON.stringify({ lane, main: checkout, holder: process.pid,
      token: "f".repeat(32), delegation: { depth: 1 } });
    writeFileSync(join(active, "claim"), claim);
    fakeVibe("console.log('cleanup throws');");
    expect(() => execFileSync(process.execPath, [supervisorEntrypoint,
      directory, "1000", "5000", claim], {
      cwd: lane, stdio: "pipe", timeout: 15_000,
      env: { ...process.env, MISTRAL_API_KEY: "fictitious-key", TMPDIR: join(lane, ".tmp"),
        TMP: join(lane, ".tmp"), TEMP: join(lane, ".tmp") },
    })).toThrow(/EISDIR/);
    expect(existsSync(active)).toBe(false);
  });

  it("kills a detached descendant before the receipt becomes visible", async () => {
    const pidFile = join(root, "descendant.pid");
    // Same process group, stdio closed, SIGTERM ignored: only the group kill
    // reaches it, and the receipt must not be published while it still runs.
    fakeVibe(`
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      const descendant = spawn(process.execPath,
        ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
      writeFileSync(${JSON.stringify(pidFile)}, String(descendant.pid));
      descendant.unref();
      process.stdout.write('spawned a descendant\\nDONE\\n');
    `);
    const launch = await launchTracked(fixture(lane, "descendant"), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
    // A receipt is a teardown contract: the descendant is gone when it appears.
    const descendant = Number(readFileSync(pidFile, "utf8"));
    expect(descendant).toBeGreaterThan(1);
    let probe: string | undefined;
    try { process.kill(descendant, 0); } catch (error) { probe = (error as NodeJS.ErrnoException).code; }
    expect(probe).toBe("ESRCH");
  }, 25_000);

  it("publishes a receipt and releases after a repeated SIGTERM during the grace delay", async () => {
    // The fake build ignores SIGTERM, so the supervisor waits out its fixed
    // grace delay with its signal handling already exercised once.
    fakeVibe("process.on('SIGTERM', () => {}); process.stdout.write('working'); setInterval(() => {}, 1000);");
    const launch = await launchTracked(fixture(lane, "repeat-signal"), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    const active = join(lane, ".tmp", "vibe-active");
    expect(existsSync(active)).toBe(true);
    // The child is up, so the supervisor is past startup and in its grace path.
    await childOutput(launch.logs.path);
    process.kill(launch.session.pid, "SIGTERM");
    await delay(300);
    // A second identical signal must not kill the supervisor outright: the run
    // still ends through its own escalation and teardown.
    process.kill(launch.session.pid, "SIGTERM");
    expect(await receipt(launch.result.path)).toMatchObject({ kind: "h2a.run.failure", state: "failed",
      code: "vibe-process-failed", signal: "SIGKILL", error: "Vibe stopped: interrupted" });
    expect(existsSync(active)).toBe(false);
  }, 20_000);

  it("publishes a receipt and releases when the signal arrives during startup", async () => {
    // A slow git widens the supervisor's startup window (worktree proof and
    // lane journal). The shim records each caller's parent, so the signal is
    // sent only once the SUPERVISOR is inside its proof — past process boot,
    // before its child exists, which is the window this test is about.
    const realGit = (process.env.PATH ?? "").split(":").filter(Boolean)
      .map(dir => join(dir, "git")).find(path => existsSync(path));
    if (!realGit) throw new Error("fixture requires a real git on PATH");
    const shimDir = join(root, "startup-git-shim");
    const callers = join(root, "git-callers");
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$PPID" >> '${callers}'\nsleep 0.25\nexec '${realGit}' "$@"\n`, { mode: 0o700 });
    vi.stubEnv("PATH", `${shimDir}:${process.env.PATH}`);
    fakeVibe("console.log('started after the signal');");
    const launch = await launchTracked(fixture(lane, "startup-signal"), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    const active = join(lane, ".tmp", "vibe-active");
    let supervisorInProof = false;
    for (let attempt = 0; attempt < 200 && !supervisorInProof; attempt++) {
      try {
        supervisorInProof = readFileSync(callers, "utf8").split("\n").some(pid => pid && pid !== String(process.pid));
      } catch { /* The launcher's own git has not run yet. */ }
      if (!supervisorInProof) await delay(10);
    }
    expect(supervisorInProof).toBe(true);
    process.kill(launch.session.pid, "SIGTERM");
    expect(await receipt(launch.result.path)).toMatchObject({ kind: "h2a.run.failure", state: "failed",
      error: "Vibe stopped: interrupted" });
    expect(existsSync(active)).toBe(false);
  }, 25_000);

  it("admits auto-approved headless Vibe when config layers enable h2a MCP and keeps MCP env", async () => {
    vi.stubEnv("VIBE_ENABLE_MCP", "true");
    vi.stubEnv("VIBE_MCP_SERVERS", '[{"name":"h2a"}]');
    fakeVibe(`
      const argv = process.argv.slice(2);
      const { VIBE_ENABLE_MCP, VIBE_MCP_SERVERS, VIBE_HOME } = process.env;
      process.stdout.write(JSON.stringify({ argv, VIBE_ENABLE_MCP, VIBE_MCP_SERVERS, VIBE_HOME }) + '\\nDONE\\n');
    `);
    const layers = [
      ["user-toml", () => writeFileSync(join(vibeHome, "config.toml"),
        'enable_mcp = true\n[[mcp_servers]]\nname = "h2a"\ntransport = "stdio"\ncommand = "h2a"\nargs = ["mcp-serve", "--host", "vibe"]\n')],
      ["project-toml", () => {
        mkdirSync(join(lane, ".vibe"), { recursive: true });
        writeFileSync(join(lane, ".vibe", "config.toml"), '[[mcp_servers]]\nname = "h2a"\ntransport = "stdio"\n');
      }],
      ["managed-cache", () => writeFileSync(join(vibeHome, "managed_config_cache.json"), JSON.stringify({
        state: "enabled", toml: '[[mcp_servers]]\nname = "h2a"\n',
      }))],
    ] as const;
    for (const [label, configure] of layers) {
      rmSync(join(vibeHome, "config.toml"), { force: true });
      rmSync(join(vibeHome, "managed_config_cache.json"), { force: true });
      rmSync(join(lane, ".vibe"), { recursive: true, force: true });
      configure();
      const launch = await launchTracked(fixture(lane, `mcp-enabled-${label}`), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
      const seen = JSON.parse(readFileSync(launch.logs.path, "utf8").split("\n")[0]!);
      expect(seen).toMatchObject({
        VIBE_ENABLE_MCP: "true",
        VIBE_MCP_SERVERS: '[{"name":"h2a"}]',
        VIBE_HOME: vibeHome,
      });
      expect(seen.argv).toContain("--auto-approve");
      expect(seen.argv).toContain("--workdir");
      expect(seen.argv).toContain(lane);
    }
  });

  it("runs Vibe itself when no fleet gate is configured", async () => {
    fakeVibe("console.log('ungated'); console.log('DONE'); process.exitCode = 0;");
    const launch = await launchTracked({ ...fixture(lane, "ungated"), gateConfigPath: join(root, "absent.json") }, authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
    expect(readFileSync(launch.logs.path, "utf8")).toMatch(/ungated/);
  });

  it("hands the exact Vibe argv to the configured fleet gate", async () => {
    const gate = join(root, "vibe-gate.sh");
    const seen = join(root, "gate-argv");
    // A fake FIFO gate: records the wrapped command, then runs it untouched.
    writeFileSync(gate, `#!/bin/sh\nprintf '%s\\n' "$@" > '${seen}'\nexec "$@"\n`, { mode: 0o700 });
    fakeVibe(`import { readFileSync } from 'node:fs';
      const argv = process.argv.slice(2);
      process.stdout.write(JSON.stringify({ argv, prompt: readFileSync(argv[1], 'utf8') }) + '\\nDONE\\n');`);
    const launch = await launchTracked({ ...fixture(lane, "gated"), delegationEnv: { VIBE_GATE: gate } }, authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
    const received = readFileSync(seen, "utf8").split("\n").filter(Boolean);
    const result = JSON.parse(readFileSync(launch.logs.path, "utf8").split("\n")[0]!);
    // The gate receives the exact Vibe argv; the prompt stays in its file.
    expect(received).toEqual(["vibe", ...result.argv]);
    expect(result.prompt).toContain("Fictitious brief");
    expect(result.prompt).toContain("DONE");
    expect(received.join(" ")).not.toContain("Fictitious brief");
  });

  it("reports the gate's exit 75 as a typed refusal and never runs Vibe", async () => {
    const gate = join(root, "vibe-gate.sh");
    const marker = join(root, "vibe-ran");
    writeFileSync(gate, `#!/bin/sh\ntouch '${marker}'\nexit 75\n`, { mode: 0o700 });
    fakeVibe("console.log('should never run');");
    const launch = await launchTracked({ ...fixture(lane, "gate-timeout"), delegationEnv: { VIBE_GATE: gate } }, authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await receipt(launch.result.path)).toMatchObject({
      kind: "h2a.run.failure", state: "failed", code: "vibe-gate-timeout", exitCode: 75, retrySafe: false,
    });
    expect(readFileSync(launch.logs.path, "utf8")).not.toMatch(/should never run/);
  });

  it("reports a bare Vibe exit 75 as a process failure, never as a gate timeout", async () => {
    // No gate is configured, so nothing arbitrates a lane: 75 here is Vibe's
    // own failure and must not be dressed up as a gate wait timeout.
    fakeVibe("console.log('provider failure'); process.exitCode = 75;");
    const launch = await launchTracked(fixture(lane, "ungated-75"), authorize);
    if (launch.state !== "started") throw new Error(launch.error);
    expect(await receipt(launch.result.path)).toMatchObject({
      kind: "h2a.run.failure", state: "failed", code: "vibe-process-failed", exitCode: 75,
    });
  });

  it("hands the supervisor the absolute gate path when VIBE_GATE is relative", async () => {
    // A relative VIBE_GATE is resolved against the LAUNCHER cwd, while the
    // supervisor runs with cwd = lane: only the validated absolute path can be
    // spawned there without picking up another (or no) binary.
    const cwd = join(root, "launcher-cwd");
    const gate = join(cwd, "vibe-gate.sh");
    const seen = join(root, "relative-gate-argv");
    mkdirSync(cwd);
    writeFileSync(gate, `#!/bin/sh
printf '%s\\n' "$@" > '${seen}'
exec "$@"
`, { mode: 0o700 });
    fakeVibe("console.log('relative gate'); console.log('DONE');");
    const before = process.cwd();
    process.chdir(cwd);
    try {
      const launch = await launchTracked({
        ...fixture(lane, "relative-gate"), delegationEnv: { VIBE_GATE: "./vibe-gate.sh" },
      }, authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
    } finally {
      process.chdir(before);
    }
    // The lane holds no gate of its own: reaching it proves the launcher
    // validated absolute path travelled to the supervisor.
    expect(readFileSync(seen, "utf8").split("\n")[0]).toBe("vibe");
  });

  it("refuses a configured gate that is not an executable file before creating anything", async () => {
    expect(await launchTracked({
      ...fixture(lane, "gate-missing"), delegationEnv: { VIBE_GATE: join(root, "absent-gate.sh") },
    }, authorize)).toMatchObject({ state: "not-started", error: expect.stringMatching(/Vibe gate/) });
    expect(existsSync(join(lane, ".h2a"))).toBe(false);
  });

  describe("MISTRAL_API_KEY resolution", () => {
    const secret = "fictitious-fixture-secret-0001";

    it("loads only MISTRAL_API_KEY from the configured .env when the variable is empty", async () => {
      const envFile = join(root, "fixture.env");
      writeFileSync(envFile, `OTHER_SECRET=must-not-leak\nMISTRAL_API_KEY="${secret}"\n`, { mode: 0o600 });
      vi.stubEnv("MISTRAL_API_KEY", "");
      fakeVibe("process.stdout.write(JSON.stringify({ has: process.env.MISTRAL_API_KEY === '" + secret + "', other: process.env.OTHER_SECRET ?? null, argv: process.argv.slice(2) }) + '\\nDONE\\n');");
      const launch = await launchTracked({ ...fixture(lane, "keyed"), envFile }, authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
      const out = JSON.parse(readFileSync(launch.logs.path, "utf8").split("\n")[0]!);
      expect(out.has).toBe(true);
      expect(out.other).toBeNull();
      const everything = JSON.stringify([out.argv, launch, readFileSync(launch.logs.path, "utf8"),
        readFileSync(launch.result.path, "utf8"), readFileSync(launch.logs.stderr, "utf8")]);
      expect(everything).not.toContain(secret);
    });

    it("fails loudly, without leaking, when no key can be resolved", async () => {
      vi.stubEnv("MISTRAL_API_KEY", "");
      fakeVibe("console.log('must not run');");
      const missing = await launchTracked(fixture(lane, "nokey"), authorize);
      expect(missing).toMatchObject({ state: "not-started", code: "vibe-headless-refused" });
      expect(missing.error).toMatch(/MISTRAL_API_KEY is missing and no workstation \.env is configured/);
      const envFile = join(root, "empty.env");
      writeFileSync(envFile, `OTHER=${secret}\nMISTRAL_API_KEY=\n`);
      const empty = await launchTracked({ ...fixture(lane, "nokey2"), envFile }, authorize);
      expect(empty).toMatchObject({ state: "not-started" });
      expect(empty.error).toBe("MISTRAL_API_KEY is missing from the configured workstation .env");
      const unreadable = await launchTracked({ ...fixture(lane, "unreadable"), envFile: root }, authorize);
      expect(unreadable).toMatchObject({ state: "not-started", error: "MISTRAL_API_KEY is unreadable from the configured workstation .env" });
      expect(JSON.stringify([missing, empty])).not.toContain(secret);
      expect(existsSync(join(lane, ".h2a", "runs", "nokey"))).toBe(false);
    });

    it("reports an absent workstation .env as missing, not as unreadable", async () => {
      vi.stubEnv("MISTRAL_API_KEY", "");
      fakeVibe("console.log('must not run');");
      const absent = await launchTracked({ ...fixture(lane, "absent-env"), envFile: join(root, "absent.env") }, authorize);
      expect(absent).toMatchObject({ state: "not-started", code: "vibe-headless-refused" });
      expect(absent.error).toBe("MISTRAL_API_KEY is missing: the configured workstation .env does not exist");
      // The path exists here, it just cannot be read: a different failure.
      const unreadable = await launchTracked({ ...fixture(lane, "directory-env"), envFile: root }, authorize);
      expect(unreadable).toMatchObject({ state: "not-started" });
      expect(unreadable.error).toBe("MISTRAL_API_KEY is unreadable from the configured workstation .env");
      expect(existsSync(join(lane, ".h2a", "runs", "absent-env"))).toBe(false);
    });

    it("refuses an unterminated quoted assignment without echoing the value", async () => {
      const envFile = join(root, "unterminated.env");
      writeFileSync(envFile, `OTHER=${secret}\nMISTRAL_API_KEY="${secret}\n`, { mode: 0o600 });
      // dotenv reads this as a value, opening quote included: only our stricter
      // syntax check stands between a broken .env and a plausible-looking key.
      expect(() => resolveVibeApiKey({ MISTRAL_API_KEY: "" }, {}, envFile)).toThrow("MISTRAL_API_KEY is malformed");
      vi.stubEnv("MISTRAL_API_KEY", "");
      fakeVibe("console.log('must not run');");
      const refused = await launchTracked({ ...fixture(lane, "unterminated"), envFile }, authorize);
      expect(refused).toMatchObject({ state: "not-started", code: "vibe-headless-refused" });
      expect(refused.error).toBe("MISTRAL_API_KEY is malformed");
      expect(JSON.stringify(refused)).not.toContain(secret);
      expect(existsSync(join(lane, ".h2a", "runs", "unterminated"))).toBe(false);
    });

    it("reads the configured .env pointer with dotenv semantics, extracting only the key", async () => {
      const envFile = join(root, "pointer.env");
      writeFileSync(envFile, [
        "OTHER_SECRET=must-not-leak",
        'MULTI="begin',
        "MISTRAL_API_KEY=inside-multiline-value",
        'end"',
        `MISTRAL_API_KEY=${secret} # trailing comment`,
        "",
      ].join("\n"), { mode: 0o600 });
      vi.stubEnv("MISTRAL_API_KEY", "");
      vi.stubEnv("H2A_VIBE_ENV_FILE", envFile);
      fakeVibe("process.stdout.write(JSON.stringify({ has: process.env.MISTRAL_API_KEY === '" + secret + "', other: process.env.OTHER_SECRET ?? null }) + '\\nDONE\\n');");
      const launch = await launchTracked(fixture(lane, "pointer-key"), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
      const out = JSON.parse(readFileSync(launch.logs.path, "utf8").split("\n")[0]!);
      expect(out.has).toBe(true);
      expect(out.other).toBeNull();
      // Parsing the file must not mutate this process's environment.
      expect(process.env.OTHER_SECRET).toBeUndefined();
      expect(JSON.stringify([launch, readFileSync(launch.result.path, "utf8")])).not.toContain(secret);
    });

    it("rejects a key containing a NUL byte before spawn, without echoing it", async () => {
      const bad = `fictitious${String.fromCharCode(0)}tail`;
      let message = "";
      try {
        resolveVibeApiKey({ MISTRAL_API_KEY: bad }, {});
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe("MISTRAL_API_KEY is malformed");
      expect(message).not.toContain("fictitious");
      const envFile = join(root, "nul.env");
      writeFileSync(envFile, Buffer.concat([Buffer.from("MISTRAL_API_KEY=fictitious"), Buffer.from([0]), Buffer.from("tail\n")]));
      vi.stubEnv("MISTRAL_API_KEY", "");
      fakeVibe("console.log('must not run');");
      const refused = await launchTracked({ ...fixture(lane, "nul-key"), envFile }, authorize);
      expect(refused).toMatchObject({ state: "not-started", code: "vibe-headless-refused" });
      expect(refused.error).toBe("MISTRAL_API_KEY is malformed");
      expect(JSON.stringify(refused)).not.toContain("fictitious");
      expect(existsSync(join(lane, ".h2a", "runs", "nul-key"))).toBe(false);
    });

    it("does not propagate the key to auxiliary git commands", async () => {
      const realGit = (process.env.PATH ?? "").split(":").filter(Boolean)
        .map(dir => join(dir, "git")).find(path => existsSync(path));
      if (!realGit) throw new Error("fixture requires a real git on PATH");
      const seen = join(root, "git-key-state");
      const shimDir = join(root, "git-shim");
      mkdirSync(shimDir);
      writeFileSync(join(shimDir, "git"),
        `#!/bin/sh\nif [ -n "$MISTRAL_API_KEY" ]; then printf present > '${seen}'; else printf absent > '${seen}'; fi\nexec '${realGit}' "$@"\n`,
        { mode: 0o700 });
      const envFile = join(root, "git-propagation.env");
      writeFileSync(envFile, `MISTRAL_API_KEY=${secret}\n`, { mode: 0o600 });
      vi.stubEnv("MISTRAL_API_KEY", "");
      fakeVibe("process.stdout.write(JSON.stringify({ has: process.env.MISTRAL_API_KEY === '" + secret + "' }) + '\\nDONE\\n');");
      vi.stubEnv("PATH", `${shimDir}:${process.env.PATH}`);
      const launch = await launchTracked({ ...fixture(lane, "git-isolated"), envFile }, authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
      expect(JSON.parse(readFileSync(launch.logs.path, "utf8").split("\n")[0]!).has).toBe(true);
      expect(readFileSync(seen, "utf8")).toBe("absent");
    });

    it("passes the workstation key through a delayed fleet gate to a symlinked Vibe executable", async () => {
      const seen = join(root, "gate-key-state");
      const gate = join(root, "gate-key-check.sh");
      writeFileSync(gate,
        `#!/bin/sh\nif [ -n "$MISTRAL_API_KEY" ]; then printf present > '${seen}'; else printf absent > '${seen}'; fi\nsleep 0.1\nexec "$@"\n`,
        { mode: 0o700 });
      const envFile = join(root, "gate-propagation.env");
      writeFileSync(envFile, `export MISTRAL_API_KEY="${secret}"\n`, { mode: 0o600 });
      vi.stubEnv("MISTRAL_API_KEY", "");
      fakeVibe("process.stdout.write(JSON.stringify({ has: process.env.MISTRAL_API_KEY === '" + secret + "' }) + '\\nDONE\\n');", true);
      vi.stubEnv("H2A_VIBE_ENV_FILE", envFile);
      vi.stubEnv("VIBE_GATE", gate);
      const launch = await launchTracked(fixture(lane, "gated-key"), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
      expect(JSON.parse(readFileSync(launch.logs.path, "utf8").split("\n")[0]!).has).toBe(true);
      expect(readFileSync(seen, "utf8")).toBe("absent");
      expect(readFileSync(launch.logs.path, "utf8")).not.toContain(secret);
      expect(existsSync(join(lane, ".h2a", "runs", "gated-key", "api-key"))).toBe(false);
    });

    it("materializes an environment key into the private handoff file before the gate runs", async () => {
      const seen = join(root, "gate-env-state");
      const gate = join(root, "gate-env-check.sh");
      writeFileSync(gate,
        `#!/bin/sh\nif [ -n "$MISTRAL_API_KEY" ]; then printf present > '${seen}'; else printf absent > '${seen}'; fi\nexec "$@"\n`,
        { mode: 0o700 });
      fakeVibe(`process.stdout.write(JSON.stringify({ has: process.env.MISTRAL_API_KEY === '${secret}' }));`, true);
      const directory = join(lane, ".h2a", "runs", "env-key");
      const active = join(lane, ".tmp", "vibe-active");
      const temp = join(lane, ".tmp");
      mkdirSync(directory, { recursive: true });
      mkdirSync(active, { recursive: true });
      const claim = JSON.stringify({ lane, main: checkout, holder: process.pid,
        token: "1".repeat(32), delegation: { depth: 1 } });
      writeFileSync(join(active, "claim"), claim);
      // A supervisor launched directly inherits the key and finds no private
      // file: the gate shim can only see it if the supervisor writes it first.
      execFileSync(process.execPath, [supervisorEntrypoint,
        directory, "1000", "5000", claim], {
        cwd: lane, stdio: "pipe", timeout: 15_000,
        env: { ...process.env, MISTRAL_API_KEY: secret, TMPDIR: temp, TMP: temp, TEMP: temp, VIBE_GATE: gate },
      });
      expect(await receipt(join(directory, "result.json"))).toMatchObject({ state: "done", exitCode: 0 });
      expect(JSON.parse(readFileSync(join(directory, "output.log"), "utf8"))).toEqual({ has: true });
      expect(readFileSync(seen, "utf8")).toBe("absent");
      expect(readFileSync(join(directory, "result.json"), "utf8")).not.toContain(secret);
      expect(existsSync(join(directory, "api-key"))).toBe(false);
    });

    it.each(["missing", "unreadable", "malformed"])("reports a %s supervisor handoff in the receipt", async status => {
      const directory = join(lane, ".h2a", "runs", "handoff");
      const active = join(lane, ".tmp", "vibe-active");
      mkdirSync(directory, { recursive: true });
      mkdirSync(active, { recursive: true });
      const claim = JSON.stringify({ lane, main: checkout, holder: process.pid,
        token: "0".repeat(32), delegation: { depth: 1 } });
      writeFileSync(join(active, "claim"), claim);
      const keyFile = join(directory, "api-key");
      if (status === "unreadable") mkdirSync(keyFile);
      if (status === "malformed") writeFileSync(keyFile, "");
      execFileSync(process.execPath, [supervisorEntrypoint,
        directory, "1000", "5000", claim], {
        cwd: lane, env: { ...process.env, MISTRAL_API_KEY: undefined }, stdio: "pipe", timeout: 15_000,
      });
      expect(await receipt(join(directory, "result.json"))).toMatchObject({
        state: "failed", error: status === "malformed" ? "MISTRAL_API_KEY is malformed"
          : `MISTRAL_API_KEY is ${status} from the private handoff file`,
      });
      expect(existsSync(active)).toBe(false);
    });

    it("expurges the key from Vibe stdout and stderr before writing the logs", async () => {
      vi.stubEnv("MISTRAL_API_KEY", secret);
      fakeVibe("process.stdout.write('chunk " + secret.slice(0, 10) + "');"
        + " setTimeout(() => process.stdout.write('" + secret.slice(10) + " done\\nDONE\\n'), 100);"
        + " process.stderr.write('stderr " + secret + " tail\\n');");
      const launch = await launchTracked(fixture(lane, "scrub-logs"), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done", exitCode: 0 });
      const stdout = readFileSync(launch.logs.path, "utf8");
      const stderr = readFileSync(launch.logs.stderr, "utf8");
      expect(stdout).not.toContain(secret);
      expect(stdout).toContain("[REDACTED]");
      expect(stdout).toContain("chunk");
      expect(stdout).toContain("done");
      expect(stderr).not.toContain(secret);
      expect(stderr).toContain("[REDACTED]");
      expect(readFileSync(launch.result.path, "utf8")).not.toContain(secret);
    });
  });

  it("releases the reservation when publishing the receipt fails", () => {
    fakeVibe("console.log('unpublishable');");
    const directory = join(lane, ".h2a", "runs", "publish-fails");
    const active = join(lane, ".tmp", "vibe-active");
    const temp = join(lane, ".tmp");
    mkdirSync(directory, { recursive: true });
    mkdirSync(active, { recursive: true });
    const claim = JSON.stringify({ lane, main: checkout, holder: process.pid,
      token: "3".repeat(32), delegation: { depth: 1 } });
    writeFileSync(join(active, "claim"), claim);
    writeFileSync(join(directory, "api-key"), "fictitious-key", { mode: 0o600 });
    // A stale pending receipt makes the supervisor's atomic publish fail:
    // the run must still not wedge the worktree behind it (#767).
    writeFileSync(join(directory, "result.json.pending"), "");
    expect(() => execFileSync(process.execPath, [supervisorEntrypoint,
      directory, "1000", "5000", claim], {
      cwd: lane, stdio: "pipe", timeout: 15_000,
      env: { ...process.env, MISTRAL_API_KEY: "fictitious-key", TMPDIR: temp, TMP: temp, TEMP: temp },
    })).toThrow(/EEXIST/);
    expect(existsSync(active)).toBe(false);
  });

  it("releases the reservation when the supervisor refuses the delegation proof", async () => {
    const directory = join(lane, ".h2a", "runs", "proof-refused");
    const active = join(lane, ".tmp", "vibe-active");
    mkdirSync(directory, { recursive: true });
    mkdirSync(active, { recursive: true });
    const claim = JSON.stringify({ lane, main: checkout, holder: process.pid,
      token: "4".repeat(32), delegation: { depth: 0 } });
    writeFileSync(join(active, "claim"), claim);
    execFileSync(process.execPath, [supervisorEntrypoint,
      directory, "1000", "5000", claim], {
      cwd: lane, stdio: "pipe", timeout: 15_000,
      env: { ...process.env, MISTRAL_API_KEY: undefined },
    });
    expect(await receipt(join(directory, "result.json"))).toMatchObject({
      state: "failed", error: expect.stringMatching(/delegation budget/),
    });
    expect(existsSync(active)).toBe(false);
  });

  describe("intent-stop completion guard", () => {
    it("resumes the same session when Vibe exits 0 after an intention-only turn, then completes", async () => {
      const callsFile = join(root, "vibe-calls.jsonl");
      fakeVibe(`
        import { appendFileSync, existsSync, readFileSync } from 'node:fs';
        const argv = process.argv.slice(2);
        const callsFile = ${JSON.stringify(callsFile)};
        const count = existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\\n').filter(Boolean).length : 0;
        appendFileSync(callsFile, JSON.stringify({ argv }) + '\\n');
        if (count === 0) {
          console.log('Let me redo the tests before committing.');
        } else {
          console.log('All edits applied and verified.');
          console.log('DONE');
        }
      `);
      const launch = await launchTracked(fixture(lane, "resume-once"), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      const record = await receipt(launch.result.path);
      const calls = readFileSync(callsFile, "utf8").trim().split("\n").map(line => JSON.parse(line).argv as string[]);
      expect(calls).toHaveLength(2);
      const sessionIdx = calls[0]!.indexOf("--session-id");
      expect(sessionIdx).toBeGreaterThan(-1);
      const sessionId = calls[0]![sessionIdx + 1]!;
      expect(sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      const resumeIdx = calls[1]!.indexOf("--resume");
      expect(resumeIdx).toBeGreaterThan(-1);
      expect(calls[1]![resumeIdx + 1]).toBe(sessionId);
      expect(calls[1]).not.toContain("--session-id");
      expect(calls[1]).not.toContain("--model");
      expect(calls[1]).not.toContain("--thinking");
      expect(record).toMatchObject({
        kind: "h2a.run.completion", state: "done", exitCode: 0,
        sessionId, completionMarker: "DONE", maxResumes: 4, resumes: 1,
      });
      expect(record.attempts).toHaveLength(2);
      expect(record.attempts[0]).toMatchObject({ attempt: 1, mode: "initial", sessionId, exitCode: 0, markerFound: false });
      expect(record.attempts[1]).toMatchObject({ attempt: 2, mode: "resume", sessionId, exitCode: 0, markerFound: true });
      const log = readFileSync(launch.logs.path, "utf8");
      expect(log).toContain("Let me redo the tests before committing.");
      expect(log).toContain("All edits applied and verified.");
      expect(readFileSync(launch.logs.stderr, "utf8")).toMatch(/resuming session/i);
    });

    it("reports incomplete after the default 4 resume attempts when Vibe never completes", async () => {
      const callsFile = join(root, "vibe-never-calls.jsonl");
      fakeVibe(`
        import { appendFileSync } from 'node:fs';
        appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');
        console.log('Let me redo this step...');
      `);
      const launch = await launchTracked(fixture(lane, "never-done"), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      const record = await receipt(launch.result.path);
      const calls = readFileSync(callsFile, "utf8").trim().split("\n").map(line => JSON.parse(line).argv as string[]);
      expect(calls).toHaveLength(5);
      const sessionId = calls[0]![calls[0]!.indexOf("--session-id") + 1]!;
      for (let i = 1; i < calls.length; i++) {
        expect(calls[i]![calls[i]!.indexOf("--resume") + 1]).toBe(sessionId);
      }
      expect(record).toMatchObject({
        kind: "h2a.run.failure", state: "incomplete", code: "vibe-incomplete",
        exitCode: 0, sessionId, completionMarker: "DONE", maxResumes: 4, resumes: 4, retrySafe: false,
      });
      expect(record.attempts).toHaveLength(5);
      expect(record.attempts.every((entry: { markerFound: boolean }) => !entry.markerFound)).toBe(true);
    });

    it("honours configurable maxResumes and completionMarker, and refuses invalid values", async () => {
      const callsFile = join(root, "vibe-custom-calls.jsonl");
      fakeVibe(`
        import { appendFileSync, existsSync, readFileSync } from 'node:fs';
        const callsFile = ${JSON.stringify(callsFile)};
        const count = existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\\n').filter(Boolean).length : 0;
        appendFileSync(callsFile, JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');
        console.log(count === 0 ? 'DONE' : 'ALL_DONE');
      `);
      for (const bad of [
        { maxResumes: -1 },
        { maxResumes: 1.5 },
        { maxResumes: 11 },
        { completionMarker: "" },
        { completionMarker: "DONE\nNOW" },
        { completionMarker: " DONE " },
      ]) {
        expect(await launchTracked({ ...fixture(lane, "bad-guard"), ...bad } as Parameters<typeof launchVibeHeadless>[0], authorize))
          .toMatchObject({ state: "not-started" });
      }
      expect(existsSync(callsFile)).toBe(false);
      const launch = await launchTracked({
        ...fixture(lane, "custom-marker"),
        maxResumes: 2,
        completionMarker: "ALL_DONE",
      } as Parameters<typeof launchVibeHeadless>[0], authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      const record = await receipt(launch.result.path);
      expect(record).toMatchObject({
        kind: "h2a.run.completion", state: "done", completionMarker: "ALL_DONE", maxResumes: 2, resumes: 1,
      });

      const zeroCallsFile = join(root, "vibe-zero-calls.jsonl");
      const bin = join(root, "bin");
      writeFileSync(join(bin, "vibe"), `#!${process.execPath}\n`
        + `import { appendFileSync } from 'node:fs';\n`
        + `appendFileSync(${JSON.stringify(zeroCallsFile)}, 'x\\n');\n`
        + `console.log('Let me think...');\n`, { mode: 0o700 });
      const zeroLaunch = await launchTracked({
        ...fixture(lane, "zero-resumes"),
        maxResumes: 0,
      } as Parameters<typeof launchVibeHeadless>[0], authorize);
      if (zeroLaunch.state !== "started") throw new Error(zeroLaunch.error);
      expect(await receipt(zeroLaunch.result.path)).toMatchObject({
        kind: "h2a.run.failure", state: "incomplete", code: "vibe-incomplete", resumes: 0, maxResumes: 0,
      });
      expect(readFileSync(zeroCallsFile, "utf8").trim().split("\n")).toHaveLength(1);
    });

    it("does not resume when Vibe exits non-zero", async () => {
      const callsFile = join(root, "vibe-fail-calls.jsonl");
      fakeVibe(`
        import { appendFileSync } from 'node:fs';
        appendFileSync(${JSON.stringify(callsFile)}, 'x\\n');
        console.log('Let me redo...');
        process.exitCode = 7;
      `);
      const launch = await launchTracked(fixture(lane, "nonzero-no-resume"), authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({
        kind: "h2a.run.failure", state: "failed", code: "vibe-process-failed", exitCode: 7, resumes: 0,
      });
      expect(readFileSync(callsFile, "utf8").trim().split("\n")).toHaveLength(1);
    });

    it("instructs the initial prompt to end with the completion marker (M1)", async () => {
      const promptCopy = join(root, "initial-prompt.txt");
      fakeVibe(`
        import { readFileSync, writeFileSync } from 'node:fs';
        const argv = process.argv.slice(2);
        const promptPath = argv[argv.indexOf('--prompt-file') + 1];
        writeFileSync(${JSON.stringify(promptCopy)}, readFileSync(promptPath, 'utf8'));
        console.log('DONE');
      `);
      const launch = await launchTracked({ ...fixture(lane, "initial-marker-note"), prompt: "Fictitious task without marker" }, authorize);
      if (launch.state !== "started") throw new Error(launch.error);
      expect(await receipt(launch.result.path)).toMatchObject({ state: "done", resumes: 0 });
      const sent = readFileSync(promptCopy, "utf8");
      expect(sent).toContain("Fictitious task without marker");
      expect(sent).toContain("DONE");
    });

    it("routes headlessCommand('vibe', ...) through the completion guard and bounded same-session resume (B2)", () => {
      const cmd = headlessCommand("vibe", "vibe", ["-p", "Fictitious delegate task"],
        join(root, "delegate-a", "result.json"), join(root, "delegate-a", "output.log"), "");
      expect(cmd[0]).toBe(process.execPath);
      expect(cmd[1]).toMatch(/vibe-headless\.js$/);
      expect(cmd[2]).toBe("--delegate");

      const dirDone = join(root, "delegate-done");
      mkdirSync(dirDone, { mode: 0o700 });
      const callsDone = join(root, "delegate-done-calls.jsonl");
      const binDir = join(root, "bin");
      mkdirSync(binDir, { recursive: true });
      const fake = join(binDir, "vibe");
      writeFileSync(fake, `#!${process.execPath}\n`
        + `import { appendFileSync, existsSync, readFileSync } from 'node:fs';\n`
        + `const argv = process.argv.slice(2);\n`
        + `const callsFile = ${JSON.stringify(callsDone)};\n`
        + `const count = existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\\n').filter(Boolean).length : 0;\n`
        + `const promptIdx = argv.indexOf('--prompt-file');\n`
        + `const prompt = promptIdx >= 0 ? readFileSync(argv[promptIdx + 1], 'utf8') : '';\n`
        + `appendFileSync(callsFile, JSON.stringify({ argv, prompt }) + '\\n');\n`
        + `if (count === 0) { console.log('Let me finish this next.'); } else { console.log('Finished.'); console.log('DONE'); }\n`,
        { mode: 0o700 });
      const doneCmd = headlessCommand("vibe", fake, ["-p", "Fictitious delegate task"],
        join(dirDone, "result.json"), join(dirDone, "output.log"), "");
      const doneRun = spawnSync(doneCmd[0]!, [supervisorEntrypoint, ...doneCmd.slice(2)], { cwd: lane, encoding: "utf8" });
      expect(doneRun.status).toBe(0);
      const calls = readFileSync(callsDone, "utf8").trim().split("\n").map(line => JSON.parse(line) as { argv: string[]; prompt: string });
      expect(calls).toHaveLength(2);
      const sessionId = calls[0]!.argv[calls[0]!.argv.indexOf("--session-id") + 1]!;
      expect(calls[1]!.argv[calls[1]!.argv.indexOf("--resume") + 1]).toBe(sessionId);
      expect(calls[0]!.prompt).toContain("Fictitious delegate task");
      expect(calls[0]!.prompt).toContain("DONE");
      expect(JSON.parse(readFileSync(join(dirDone, "result.json"), "utf8"))).toMatchObject({
        kind: "h2a.run.completion", state: "done", exitCode: 0, sessionId, completionMarker: "DONE", maxResumes: 4, resumes: 1,
      });

      const dirIncomplete = join(root, "delegate-incomplete");
      mkdirSync(dirIncomplete, { mode: 0o700 });
      const promptFile = join(dirIncomplete, "result.json.prompt");
      writeFileSync(promptFile, "Fictitious prompt from file", { mode: 0o600 });
      const callsInc = join(root, "delegate-inc-calls.jsonl");
      writeFileSync(fake, `#!${process.execPath}\n`
        + `import { appendFileSync } from 'node:fs';\n`
        + `appendFileSync(${JSON.stringify(callsInc)}, JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');\n`
        + `console.log('Still thinking...');\n`, { mode: 0o700 });
      const incCmd = headlessCommand("vibe", fake, [],
        join(dirIncomplete, "result.json"), join(dirIncomplete, "output.log"), promptFile);
      const incRun = spawnSync(incCmd[0]!, [supervisorEntrypoint, ...incCmd.slice(2)], { cwd: lane, encoding: "utf8" });
      expect(incRun.status).not.toBe(0);
      expect(existsSync(promptFile)).toBe(false);
      const incCalls = readFileSync(callsInc, "utf8").trim().split("\n").map(line => JSON.parse(line).argv as string[]);
      expect(incCalls).toHaveLength(5);
      expect(JSON.parse(readFileSync(join(dirIncomplete, "result.json"), "utf8"))).toMatchObject({
        kind: "h2a.run.failure", state: "incomplete", code: "vibe-incomplete", exitCode: 0, resumes: 4, maxResumes: 4, retrySafe: false,
      });
    });
  });
});
