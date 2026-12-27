/**
 * Host-selection invariants for acts on managed local sessions (Lot A,
 * folded into #199).
 *
 * The acceptance invariant: AN OPTION EXPRESSES AN INTENT FOR A NEW SESSION;
 * IT MUST NEVER WIN OVER THE RECORDED HOST OF AN EXISTING SESSION. The
 * symmetric resolver (resolveManagedHost) consults BOTH persisted kinds,
 * fails closed on dual rows and on probe failures, and probes only for
 * sessions with no registry row. `--tmux` remains a PERMANENT first-class
 * opt-in creation switch (owner-ratified): only the DEFAULT host is native.
 *
 * Every external process surface is mocked: no tmux session, native session
 * or terminal is ever created or killed by this file.
 */
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-ignore Shared test-only boundary; excluded from the production build.
import { createPrivateTestDirectory, nativeTestEnvironment, installNativeTestEnvironment } from "../../h2a/test/helpers/native-isolation.js";

const tmuxAvailable = vi.hoisted(() => vi.fn());
const startLocalSession = vi.hoisted(() => vi.fn());
const attachLocalSession = vi.hoisted(() => vi.fn());
const killLocalSession = vi.hoisted(() => vi.fn());
const listLocalSessions = vi.hoisted(() => vi.fn());
const listLocalSessionsWithDiagnostics = vi.hoisted(() => vi.fn());
const findLocalSession = vi.hoisted(() => vi.fn());
const resolveLocalSession = vi.hoisted(() => vi.fn());
const currentTmuxSessionIs = vi.hoisted(() => vi.fn());

const nativeSessionLiveness = vi.hoisted(() => vi.fn());
const nativeSessionState = vi.hoisted(() => vi.fn());
const unexpectedNativeSpawns = vi.hoisted(() => vi.fn());
const nativeHostAvailable = vi.hoisted(() => vi.fn());
const startNativeSession = vi.hoisted(() => vi.fn());
const attachNativeSession = vi.hoisted(() => vi.fn());
const killNativeSessionTree = vi.hoisted(() => vi.fn());
const listNativeSessions = vi.hoisted(() => vi.fn());
const connectNative = vi.hoisted(() => vi.fn());
const readPtyProcess = vi.hoisted(() => vi.fn());

vi.mock("./native-terminal/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./native-terminal/client.js")>()),
  NativeTerminalClient: { connect: connectNative },
}));
vi.mock("./proc-cpu.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./proc-cpu.js")>()),
  readPtyProcess,
}));
vi.mock("./interactive-display-env.js", () => ({ refreshInteractiveDisplayEnv: vi.fn() }));

vi.mock("./tmux.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tmux.js")>();
  return {
    ...actual,
    tmuxAvailable,
    startLocalSession,
    attachLocalSession,
    killLocalSession,
    listLocalSessions,
    listLocalSessionsWithDiagnostics,
    findLocalSession,
    resolveLocalSession,
    currentTmuxSessionIs,
  };
});

vi.mock("./native-host.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./native-host.js")>();
  return {
    ...actual,
    nativeSessionLiveness,
    nativeSessionState,
    nativeSessionStateAsync: async (name: string) => nativeSessionState(name),
    nativeTreeCpuMs: () => undefined,
    nativeHostAvailable,
    startNativeSession,
    attachNativeSession,
    killNativeSessionTree,
    listNativeSessions,
  };
});

// --gw on an ordinary resume must never start a real gateway: the daemon
// boundary is stubbed and its calls are counted.
const acquireLlmMeshSessionEnv = vi.hoisted(() => vi.fn());
const startGateway = vi.hoisted(() => vi.fn());
vi.mock("./gateway-host/daemon.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./gateway-host/daemon.js")>();
  return { ...actual, acquireLlmMeshSessionEnv, startGateway };
});

// R3 boundary counters (passthrough spies: behaviour is unchanged, calls are
// counted as seen by the resume command in index.ts).
const registryBoundary = vi.hoisted(() => ({
  loadRegistry: vi.fn(),
  resolveManagedHost: vi.fn(),
  enrollFromRun: vi.fn(),
  captureLaunchConfig: vi.fn(),
}));
vi.mock("./registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./registry.js")>();
  registryBoundary.loadRegistry.mockImplementation(actual.loadRegistry);
  registryBoundary.resolveManagedHost.mockImplementation(actual.resolveManagedHost);
  registryBoundary.enrollFromRun.mockImplementation(actual.enrollFromRun);
  return {
    ...actual,
    loadRegistry: registryBoundary.loadRegistry,
    resolveManagedHost: registryBoundary.resolveManagedHost,
    enrollFromRun: registryBoundary.enrollFromRun,
  };
});
vi.mock("./launch-config-capture.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./launch-config-capture.js")>();
  registryBoundary.captureLaunchConfig.mockImplementation(actual.captureLaunchConfig);
  return { ...actual, captureLaunchConfig: registryBoundary.captureLaunchConfig };
});

/** What the stubbed `tmux has-session` answers (a test turns it on). */
const tmuxProbe = vi.hoisted(() => ({ live: false }));
// registry-internal probeTmuxSession shells out to `tmux has-session`; stub
// exactly that call so the probe is DETERMINISTIC (no session) on machines
// with or without tmux, while unexpected native operations are blocked and counted.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: ((command: string, ...rest: unknown[]) => {
      if (Array.isArray(rest[0]) && rest[0].some(arg => /native-terminal\/(op|process)\.[jt]s/.test(String(arg)))) {
        unexpectedNativeSpawns(command, ...rest);
        return { status: 1, stdout: "", stderr: "unexpected native operation blocked by test", error: undefined };
      }
      return command === "tmux"
        ? { status: tmuxProbe.live ? 0 : 1, stdout: "", stderr: "", error: undefined }
        : (actual.spawnSync as (...a: unknown[]) => unknown)(
            command,
            ...rest,
          );
    }) as typeof actual.spawnSync,
  };
});

const { main, prepareNativeRestart, localResumeArgs } = await import("./index.js");
const { slugify } = await import("./tmux.js");
const { enrollFromRun, isEntryStoppedByOwner, loadRegistry, markStoppedByOwner, resolveManagedHost } = await import(
  "./registry.js"
);
// The identity contracts the code itself adjudicates an association with: the
// application-facet normalizer (native-terminal/protocol.ts), the B1 agent
// attestation, and the tri-state launch-config codec.
const { applicationForeground } = await import(
  "./native-terminal/protocol.js"
);
const { nativeAgentPresence } = await import("./native-agent-presence.js");
const { readLaunchConfig } = await import("./launch-config-capture.js");
// The D2 manual-permission suffix a PROXIED Claude launch carries (#783).
const { D2_MANUAL_ARGS } = await import("./d2-manual-permissions.js");

/** Unwrap the 3-state registry read (must be "ok" in these fixtures). */
function loadEntries(): import("./registry.js").RegistryEntry[] {
  const read = loadRegistry();
  expect(read.state).toBe("ok");
  return read.state === "ok" ? read.entries : [];
}


const CONV_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3302";
const iso = new Date().toISOString();

type Row = Record<string, unknown>;

const nativeRow = (slug: string, over: Row = {}): Row => ({
  id: slug,
  label: slug,
  tool: "claude",
  kind: "local-native",
  cwd: "/home/hostsel-test/src/proj",
  convId: CONV_ID,
  tmuxSession: `h2a-${slug}`,
  sessionClass: "human",
  source: "run",
  enrolledAt: iso,
  lastSeenAt: iso,
  ...over,
});

const tmuxRow = (slug: string, over: Row = {}): Row => ({
  id: slug,
  label: slug,
  tool: "claude",
  kind: "local-tmux",
  cwd: "/home/hostsel-test/src/proj",
  convId: CONV_ID,
  tmuxSession: `h2a-${slug}`,
  sessionClass: "human",
  source: "run",
  enrolledAt: iso,
  lastSeenAt: iso,
  ...over,
});

let scratch: string;
let restoreEnvironment: () => void;
let stderrLines: string[];
let stderrSpy: ReturnType<typeof vi.spyOn>;

function writeRegistry(rows: Row[]): void {
  const configDir = join(scratch, ".config", "sentropic", "h2a");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "registry.json"),
    JSON.stringify({ version: 1, entries: rows }, null, 2),
    "utf8",
  );
}

beforeEach(() => {
  unexpectedNativeSpawns.mockClear();
  tmuxProbe.live = false;
  scratch = createPrivateTestDirectory("hos-");
  restoreEnvironment = installNativeTestEnvironment(nativeTestEnvironment(scratch, { REMOTE_CLI_CONFIG_HOME: scratch }));
  process.exitCode = undefined;

  tmuxAvailable.mockReset().mockReturnValue(true);
  startLocalSession
    .mockReset()
    .mockImplementation((_p: string, _c: string, _cwd: string, _a: string[], slug: string) => ({
      name: `h2a-${slug}`,
      slug,
      agentPane: "%0",
    }));
  attachLocalSession.mockReset().mockReturnValue(0);
  killLocalSession.mockReset().mockReturnValue(true);
  listLocalSessions.mockReset().mockReturnValue([]);
  listLocalSessionsWithDiagnostics
    .mockReset()
    .mockReturnValue({ sessions: [], known: true });
  findLocalSession.mockReset().mockReturnValue(undefined);
  resolveLocalSession.mockReset().mockReturnValue({ kind: "missing" });
  currentTmuxSessionIs.mockReset().mockReturnValue(false);

  acquireLlmMeshSessionEnv.mockReset().mockResolvedValue({
    ANTHROPIC_BASE_URL: "http://localhost:3002",
    ANTHROPIC_AUTH_TOKEN: "gw-test",
  });
  startGateway.mockReset().mockRejectedValue(new Error("test: no real gateway"));
  nativeSessionLiveness.mockReset().mockReturnValue(false);
  nativeSessionState.mockReset().mockImplementation(() => {
    try {
      const live = nativeSessionLiveness();
      if (live === "unknown") return { state: "unknown", reason: "test: unprovable native host" };
      return live ? { state: "found", session: { status: "running" } } : { state: "absent" };
    } catch (error) {
      return { state: "unknown", reason: String(error) };
    }
  });
  nativeHostAvailable.mockReset().mockReturnValue({ ok: true });
  startNativeSession
    .mockReset()
    .mockImplementation((_p: string, _c: string, _cwd: string, _a: string[], label: string) => ({
      name: `h2a-${label}`,
      slug: label,
      pid: 4242,
    }));
  attachNativeSession.mockReset().mockReturnValue(0);
  killNativeSessionTree.mockReset().mockReturnValue(true);
  listNativeSessions.mockReset().mockReturnValue([]);

  stderrLines = [];
  stderrSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation(((chunk: unknown) => {
      stderrLines.push(String(chunk));
      return true;
    }) as never);
});

afterEach(() => {
  stderrSpy.mockRestore();
  restoreEnvironment();
  process.exitCode = undefined;
  rmSync(scratch, { recursive: true, force: true });
  expect(unexpectedNativeSpawns).not.toHaveBeenCalled();
});

describe("named Claude fork relaunch (#852)", () => {
  const name = "fork-fixture";
  const newId = "7c06292a-618e-4a40-861c-723ccf130b32";
  const argv = ["--resume", CONV_ID, "--fork-session", "--remote-control", name];
  const agent = {
    status: "running", pid: 70, generation: "gen", incarnation: "inc",
    applicationFacet: "cli", applicationIncarnation: "agent",
    foregroundProcessGroup: 71, foregroundRevision: 1, socketPath: "/fake/native.sock",
  };

  function fakePane(screen: string, status = "idle", output = `Session ID: ${newId}`) {
    writeRegistry([nativeRow(name, { cwd: scratch })]);
    const config = join(scratch, "claude");
    vi.stubEnv("CLAUDE_CONFIG_DIR", config);
    mkdirSync(join(config, "sessions"), { recursive: true });
    writeFileSync(join(config, "sessions", "71.json"), JSON.stringify({ sessionId: CONV_ID, status }));
    nativeSessionState.mockReturnValue({ state: "found", session: agent });
    let exited = false;
    readPtyProcess.mockReset().mockImplementation(() => exited ? undefined : { birth: "10", state: "S" });
    const client = {
      ping: vi.fn().mockResolvedValue({ shellGuardedRespawn: true, claudeGuardedExit: true }),
      state: vi.fn(async () => exited
        ? { ...agent, applicationFacet: "shell", foregroundRevision: 2 }
        : agent),
      snapshot: vi.fn(async () => {
        const normal = screen.split("\n");
        const y = normal.findLastIndex((line) => line.startsWith("❯"));
        return { state: agent, frame: { normal, cursor: { x: normal[y]?.length ?? 0, y } } };
      }),
      acquireController: vi.fn().mockResolvedValue({}),
      write: vi.fn(),
      submitClaudeExit: vi.fn(async (_lease, _expected) => { exited = true; }),
      respawnIfIncarnation: vi.fn().mockResolvedValue(agent),
      readOutput: vi.fn().mockResolvedValue({ ...agent, chunks: [{ data: output }] }),
      close: vi.fn(),
    };
    connectNative.mockReset().mockResolvedValue(client);
    return client;
  }

  afterEach(() => vi.unstubAllEnvs());

  it("builds the exact named Claude fork argv", () => {
    expect(localResumeArgs("claude", CONV_ID, { forkSession: true, remoteControlName: name })).toEqual(argv);
  });

  it("refuses to fork without an explicit h2a name", () => {
    expect(() => localResumeArgs("claude", CONV_ID, { forkSession: true })).toThrow(/name/i);
  });

  it("maps explicit --last to each non-Claude CLI's most-recent form", () => {
    expect(localResumeArgs("muse", undefined, { last: true })).toEqual(["resume", "--last"]);
    expect(localResumeArgs("agy", undefined, { last: true })).toEqual(["--continue"]);
    expect(localResumeArgs("vibe", undefined, { last: true })).toEqual(["-c"]);
    expect(localResumeArgs("agy", CONV_ID, {})).toEqual(["--resume", CONV_ID]);
    expect(localResumeArgs("mistral-vibe", CONV_ID, {})).toEqual(["--resume", CONV_ID]);
    expect(localResumeArgs("antigravity", CONV_ID, {})).toEqual(["--resume", CONV_ID]);
  });

  it("refuses a bare muse/agy/vibe resume without an id or --last", () => {
    for (const profile of ["muse", "muse-code", "agy", "antigravity", "vibe", "mistral-vibe"]) {
      expect(() => localResumeArgs(profile, undefined, {})).toThrow(/conversation id/);
    }
  });

  it("refuses an unnamed registry row before connecting to the pane", async () => {
    connectNative.mockClear();
    writeRegistry([nativeRow(name, { label: undefined })]);
    expect(await main(["node", "h2a", "relaunch", name, "--apply", "--fork-session"])).toBe(1);
    expect(stderrLines.join("")).toMatch(/requires an h2a session name/);
    expect(connectNative).not.toHaveBeenCalled();
  });

  it.each([
    ["❯ ", "working"],
    ["❯ \nesc to interrupt", "idle"],
    ["❯ unsent draft", "idle"],
    ["❯ \n❯ unsent draft", "idle"],
    ["❯ \n❯ /exit\n❯ unsent draft", "idle"],
  ])("refuses a busy or occupied pane (%s, %s)", async (screen, status) => {
    const client = fakePane(screen, status);
    expect(await main(["node", "h2a", "relaunch", name, "--apply", "--fork-session"])).toBe(1);
    expect(stderrLines.join("")).toMatch(/idle/i);
    expect(client.acquireController).not.toHaveBeenCalled();
    expect(client.submitClaudeExit).not.toHaveBeenCalled();
    expect(client.write).not.toHaveBeenCalled();
    expect(client.respawnIfIncarnation).not.toHaveBeenCalled();
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(killLocalSession).not.toHaveBeenCalled();
    expect(startLocalSession).not.toHaveBeenCalled();
  });

  it("leaves the pane untouched when the host cannot guarantee Claude idleness", async () => {
    const client = fakePane("❯ ");
    client.ping.mockResolvedValue({ shellGuardedRespawn: true, claudeGuardedExit: false });

    expect(await main(["node", "h2a", "relaunch", name, "--apply", "--fork-session"])).toBe(1);
    expect(stderrLines.join("")).toMatch(/guarantee Claude idleness/i);
    expect(client.acquireController).not.toHaveBeenCalled();
    expect(client.submitClaudeExit).not.toHaveBeenCalled();
    expect(client.write).not.toHaveBeenCalled();
    expect(client.respawnIfIncarnation).not.toHaveBeenCalled();
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(killLocalSession).not.toHaveBeenCalled();
  });

  it("refuses to submit when Claude becomes busy after the final client snapshot", async () => {
    const client = fakePane("❯ ");
    const metadata = join(scratch, "claude", "sessions", "71.json");
    client.submitClaudeExit.mockImplementationOnce(async () => {
      writeFileSync(metadata, JSON.stringify({ sessionId: CONV_ID, status: "working" }));
      throw new Error("Claude is no longer idle");
    });

    expect(await main(["node", "h2a", "relaunch", name, "--apply", "--fork-session"])).toBe(1);
    expect(stderrLines.join("")).toMatch(/no longer idle/);
    expect(client.submitClaudeExit).toHaveBeenCalledExactlyOnceWith({}, {
      generation: "gen", incarnation: "inc", pid: 71, birth: "10", sessionId: CONV_ID, foregroundRevision: 1,
    });
    expect(client.write).not.toHaveBeenCalled();
    expect(client.respawnIfIncarnation).not.toHaveBeenCalled();
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(killLocalSession).not.toHaveBeenCalled();
    expect(startNativeSession).not.toHaveBeenCalled();
    expect(startLocalSession).not.toHaveBeenCalled();
  });

  it.each([newId, "unknown"])("relaunches in the native pane and reports %s", async (reportedId) => {
    const client = fakePane("❯ ", "idle", reportedId === "unknown" ? "Claude is ready" : `Session ID: ${newId}`);
    expect(await main(["node", "h2a", "relaunch", name, "--apply", "--fork-session"])).toBe(0);
    expect(client.write).not.toHaveBeenCalled();
    expect(client.submitClaudeExit).toHaveBeenCalledOnce();
    expect(client.submitClaudeExit.mock.invocationCallOrder[0]).toBeLessThan(client.respawnIfIncarnation.mock.invocationCallOrder[0]!);
    expect(client.respawnIfIncarnation).toHaveBeenCalledWith(expect.objectContaining({
      id: `h2a-${name}`, command: "/bin/bash", generation: "gen", incarnation: "inc", shellRevision: 2, cwd: scratch,
    }));
    expect(client.respawnIfIncarnation.mock.calls[0]?.[0].args.slice(-6)).toEqual(["claude", ...argv]);
    expect(startLocalSession).not.toHaveBeenCalled();
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(stderrLines.join("")).toContain(`old=${CONV_ID} new=${reportedId}`);
  });
});

describe("F1 — resume host precedence", () => {
  it("RECORDED_NATIVE_LIVE_RESUME_CANNOT_BE_OVERRIDDEN_BY_TMUX_FLAG", async () => {
    const slug = `f1-native-${process.pid}`;
    writeRegistry([nativeRow(slug)]);
    // The homonymous native process is LIVE and an AGENT owns its foreground
    // (B1: a bare shell is not a running session); the option must lose to
    // the recorded host — resume serves the native session, never a tmux twin.
    nativeSessionLiveness.mockReturnValue(true);
    nativeSessionState.mockReturnValue({
      state: "found",
      session: { status: "running", applicationFacet: "cli", applicationIncarnation: "app-1" },
    });

    const code = await main(["node", "h2a", "resume", slug, "--tmux"]);

    expect(code).toBe(0);
    expect(startNativeSession).not.toHaveBeenCalled();
    expect(attachNativeSession).not.toHaveBeenCalled();
    expect(startLocalSession).not.toHaveBeenCalled();
    expect(killLocalSession).not.toHaveBeenCalled();
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(stderrLines.join("")).toContain(`--tmux ignored for ${slug}`);
    expect(stderrLines.join("")).toContain(`attach: h2a attach ${slug}`);
    // The registry row keeps its recorded host after the act.
    const row = loadEntries().find((e) => e.id === slug);
    expect(row?.kind).toBe("local-native");
  });

  it.each([false, true])("RECORDED_NATIVE_ATTACH_DISPATCHES_TO_THE_NATIVE_BRIDGE (takeover=%s)", async (takeover) => {
    const slug = `f1-native-attach-${process.pid}`;
    writeRegistry([nativeRow(slug)]);
    nativeSessionLiveness.mockReturnValue(true);

    const code = await main(["node", "h2a", "attach", slug, ...(takeover ? ["--takeover"] : [])]);

    expect(code).toBe(0);
    expect(attachNativeSession).toHaveBeenCalledExactlyOnceWith(`h2a-${slug}`, undefined, { takeover });
    expect(attachLocalSession).not.toHaveBeenCalled();
  });
});

describe("D2 — resume session class (attach + tty are both required)", () => {
  async function withResumeEnv(
    inherited: string | undefined,
    run: () => Promise<number>,
  ): Promise<number> {
    const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const prior = process.env.H2A_SESSION_CLASS;
    if (inherited === undefined) delete process.env.H2A_SESSION_CLASS;
    else process.env.H2A_SESSION_CLASS = inherited;
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    try {
      return await run();
    } finally {
      if (stdinTty) Object.defineProperty(process.stdin, "isTTY", stdinTty);
      else Reflect.deleteProperty(process.stdin, "isTTY");
      if (stdoutTty) Object.defineProperty(process.stdout, "isTTY", stdoutTty);
      else Reflect.deleteProperty(process.stdout, "isTTY");
      if (prior === undefined) delete process.env.H2A_SESSION_CLASS;
      else process.env.H2A_SESSION_CLASS = prior;
    }
  }

  it("RECOVERY_ATTACH_TO_LIVE_NATIVE_BACKGROUND_NEVER_PROMOTES_OR_REARMS", async () => {
    const slug = "recovery-native";
    writeRegistry([nativeRow(slug, { cwd: scratch, restorePolicy: "manual" })]);
    const resume = ["node", "h2a", "resume", slug];

    expect(await main(resume)).toBe(0);
    expect(startNativeSession.mock.calls[0]?.[5]).toMatchObject({ sessionClass: "background" });
    const recovered = loadEntries().find((e) => e.id === slug);
    expect(recovered).toMatchObject({ sessionClass: "background", restorePolicy: "manual" });

    hostWith(shellOnly(slug, { applicationFacet: "cli", applicationIncarnation: "app-1" }));
    registryBoundary.enrollFromRun.mockClear();
    registryBoundary.captureLaunchConfig.mockClear();
    const code = await withResumeEnv(undefined, () => main([...resume, "--claude", CONV_ID, "--attach"]));
    expect(code, stderrLines.join("")).toBe(0);

    expect(attachNativeSession).toHaveBeenCalledExactlyOnceWith(`h2a-${slug}`);
    expect(loadEntries().find((e) => e.id === slug)).toEqual(recovered);
    expect(startNativeSession).toHaveBeenCalledTimes(1);
    expect(startLocalSession).not.toHaveBeenCalled();
    expect(registryBoundary.enrollFromRun).not.toHaveBeenCalled();
    expect(registryBoundary.captureLaunchConfig).not.toHaveBeenCalled();
  });

  it("reconnects by slug to the exact live background host and returns its exit code", async () => {
    const slug = "recovery-alias";
    const name = `remote-${slug}`;
    writeRegistry([nativeRow(slug, { sessionClass: "background", tmuxSession: name })]);
    hostWith(shellOnly(slug, { id: name, applicationFacet: "cli", applicationIncarnation: "app-1" }));
    attachNativeSession.mockReturnValue(7);

    expect(await withResumeEnv(undefined, () => main(["node", "h2a", "resume", slug, "--attach"]))).toBe(7);
    expect(attachNativeSession).toHaveBeenCalledExactlyOnceWith(name);
    expect(startNativeSession).not.toHaveBeenCalled();
  });

  describe("owner stop of a live session", () => {
    const OTHER_CONV = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";
    const slug = "stopped-live";
    const byId = (id: string) => loadEntries().find((e) => e.id === id)!;
    /** The owner stopped the conversation, then a background resume brought it back. */
    const stoppedThenLive = (host: "native" | "tmux" = "native"): void => {
      const row = host === "native" ? nativeRow : tmuxRow;
      writeRegistry([
        row(slug, { sessionClass: "background" }),
        // The same conversation, as its hook recorded it.
        nativeRow(CONV_ID, { kind: "local", source: "hook", label: "proj" }),
        // An ended conversation that used the same terminal name.
        nativeRow(OTHER_CONV, {
          kind: "local", source: "hook", label: "proj", convId: OTHER_CONV, tmuxSession: `h2a-${slug}`,
        }),
      ]);
      markStoppedByOwner({ convId: CONV_ID });
      markStoppedByOwner({ convId: OTHER_CONV });
      expect(loadEntries().every((e) => isEntryStoppedByOwner(e))).toBe(true);
      if (host === "native") {
        hostWith(shellOnly(slug, { applicationFacet: "cli", applicationIncarnation: "app-1" }));
      } else {
        const session = { name: `h2a-${slug}`, slug };
        tmuxProbe.live = true;
        listLocalSessions.mockReturnValue([session]);
        resolveLocalSession.mockReturnValue({ kind: "found", session });
      }
    };
    const setTty = (stream: NodeJS.ReadStream | NodeJS.WriteStream, value: boolean): void => {
      Object.defineProperty(stream, "isTTY", { configurable: true, value });
    };

    it("is released by a human resume --attach, for that conversation only, before the attach", async () => {
      stoppedThenLive();
      attachNativeSession.mockImplementation(() => {
        expect(isEntryStoppedByOwner(byId(slug))).toBe(false);
        return 0;
      });
      expect(await withResumeEnv(undefined, () => main(["node", "h2a", "resume", slug, "--attach"]))).toBe(0);
      expect(attachNativeSession).toHaveBeenCalledOnce();
      for (const id of [slug, CONV_ID]) {
        expect(byId(id)).toMatchObject({ restorePolicy: "auto", stopIntent: { state: "effect.reconciled" } });
      }
      expect(byId(slug).sessionClass).toBe("background");
      expect(isEntryStoppedByOwner(byId(OTHER_CONV))).toBe(true);
      expect(stderrLines.join("")).toContain(`owner stop of ${slug} released`);
    });

    it("follows the same rule on a live tmux session", async () => {
      stoppedThenLive("tmux");
      const resume = (inherited?: string) => withResumeEnv(inherited, () => main(["node", "h2a", "resume", slug, "--attach"]));
      await resume("background");
      expect(attachLocalSession).toHaveBeenCalledOnce();
      expect(isEntryStoppedByOwner(byId(slug))).toBe(true);
      expect(stderrLines.join("")).toContain(`${slug} is still stopped-by-owner`);
      await resume();
      expect(attachLocalSession).toHaveBeenCalledTimes(2);
      expect(isEntryStoppedByOwner(byId(slug))).toBe(false);
      expect(isEntryStoppedByOwner(byId(OTHER_CONV))).toBe(true);
    });

    it.each([
      ["without --attach", undefined, true, true, []],
      ["with --attach inside a background session", "background", true, true, ["--attach"]],
      ["with --attach and no terminal on stdin", undefined, false, true, ["--attach"]],
      ["with --attach and no terminal on stdout", undefined, true, false, ["--attach"]],
    ])("is never released by a resume %s, which says so", async (_name, inherited, stdin, stdout, flags) => {
      stoppedThenLive();
      const before = loadEntries();
      const code = await withResumeEnv(inherited, () => {
        setTty(process.stdin, stdin);
        setTty(process.stdout, stdout);
        return main(["node", "h2a", "resume", slug, ...flags]);
      });
      expect(code).toBe(0);
      expect(loadEntries()).toEqual(before);
      const said = stderrLines.join("");
      expect(said).toContain(`${slug} is still stopped-by-owner`);
      expect(said).toContain(`h2a resume ${slug} --attach`);
      expect(said).not.toContain("released");
    });

    it("stays active, and is said to, when a background resume relaunches the session", async () => {
      writeRegistry([nativeRow(slug, { cwd: scratch })]);
      markStoppedByOwner({ convId: CONV_ID });
      nativeSessionLiveness.mockReturnValue(false);
      expect(await withResumeEnv(undefined, () => main(["node", "h2a", "resume", slug]))).toBe(0);
      expect(startNativeSession).toHaveBeenCalledOnce();
      expect(isEntryStoppedByOwner(byId(slug))).toBe(true);
      expect(stderrLines.join("")).toContain(`${slug} is still stopped-by-owner`);
    });

    it("says nothing about a stop when there is none", async () => {
      writeRegistry([nativeRow(slug)]);
      hostWith(shellOnly(slug, { applicationFacet: "cli", applicationIncarnation: "app-1" }));
      const before = loadEntries();
      expect(await withResumeEnv(undefined, () => main(["node", "h2a", "resume", slug, "--attach"]))).toBe(0);
      expect(loadEntries()).toEqual(before);
      expect(stderrLines.join("")).not.toMatch(/stopped-by-owner|owner stop/);
    });
  });

  it.each(["native", "tmux"])("refuses a late %s collision before enrollment or capture", async (host) => {
    const slug = "recovery-collision";
    const native = host === "native";
    writeRegistry([(native ? nativeRow : tmuxRow)(slug, { cwd: scratch, restorePolicy: "manual" })]);
    const before = loadEntries();
    const start = native ? startNativeSession : startLocalSession;
    start.mockImplementationOnce((...args) => {
      if (args.at(-1).refuseExisting) throw new Error("session already exists");
      return { name: `h2a-${slug}`, slug };
    });
    registryBoundary.enrollFromRun.mockClear();
    registryBoundary.captureLaunchConfig.mockClear();

    await expect(withResumeEnv(undefined, () =>
      main(["node", "h2a", "resume", slug, "--attach"]))).rejects.toThrow("session already exists");
    expect(loadEntries()).toEqual(before);
    expect(registryBoundary.enrollFromRun).not.toHaveBeenCalled();
    expect(registryBoundary.captureLaunchConfig).not.toHaveBeenCalled();
    expect(attachNativeSession).not.toHaveBeenCalled();
    expect(attachLocalSession).not.toHaveBeenCalled();
  });

  it("D2_NATIVE_TTY_ATTACH_NO_INHERITED_IS_HUMAN_AND_ENROLLS_HUMAN", async () => {
    const slug = `d2-native-human-${process.pid}`;
    writeRegistry([nativeRow(slug, { cwd: scratch })]);
    nativeSessionLiveness.mockReturnValue(false);
    const code = await withResumeEnv(undefined, () =>
      main(["node", "h2a", "resume", slug, "--attach"]));
    expect(code).toBe(0);
    expect(startNativeSession.mock.calls[0]?.[5]).toMatchObject({ sessionClass: "human" });
    expect(loadEntries().find((e) => e.id === slug)?.sessionClass).toBe("human");
  });

  it("rearms automatic restore on a fresh attached launch after the background agent exits", async () => {
    const slug = "recovery-fresh";
    writeRegistry([nativeRow(slug, { cwd: process.cwd(), sessionClass: "background", restorePolicy: "manual" })]);
    nativeSessionLiveness.mockReturnValue(false);
    const code = await withResumeEnv(undefined, () =>
      main(["node", "h2a", "resume", slug, "--claude", CONV_ID, "--attach"]));
    expect(code).toBe(0);
    expect(startNativeSession).toHaveBeenCalledOnce();
    expect(startNativeSession.mock.calls[0]?.[5]).toMatchObject({ sessionClass: "human", refuseExisting: true });
    expect(attachNativeSession).toHaveBeenCalledExactlyOnceWith(`h2a-${slug}`);
    expect(loadEntries().find((e) => e.id === slug)).toMatchObject({ sessionClass: "human", restorePolicy: "auto" });
  });

  it("D2_NATIVE_TTY_WITHOUT_ATTACH_IS_BACKGROUND_AND_ENROLLS_BACKGROUND", async () => {
    const slug = `d2-native-noattach-${process.pid}`;
    writeRegistry([nativeRow(slug, { cwd: scratch })]);
    nativeSessionLiveness.mockReturnValue(false);
    const code = await withResumeEnv(undefined, () =>
      main(["node", "h2a", "resume", slug]));
    expect(code).toBe(0);
    expect(startNativeSession.mock.calls[0]?.[5]).toMatchObject({ sessionClass: "background" });
    expect(loadEntries().find((e) => e.id === slug)?.sessionClass).toBe("background");
    expect(stderrLines.join("")).toContain(`h2a resume ${slug} --attach`);
    expect(stderrLines.join("")).toContain("cannot approve trust");
    expect(stderrLines.join("")).toContain("safely stop this session, verify its writer has exited");
  });

  const DOWNGRADE_WARNING = "will have no claimable conductor";

  it.each(["native", "tmux"])("refreshes the display and warns on detached resume of a human %s row (#1135)", async (host) => {
    const slug = `w-human-detached-${process.pid}`;
    const native = host === "native";
    writeRegistry([(native ? nativeRow : tmuxRow)(slug, { cwd: scratch })]);
    nativeSessionLiveness.mockReturnValue(false);
    const code = await withResumeEnv(undefined, () => main(["node", "h2a", "resume", slug]));
    expect(code).toBe(0);
    const metadata = native ? startNativeSession.mock.calls[0]?.[5] : startLocalSession.mock.calls[0]?.[6];
    expect(metadata).toMatchObject({ sessionClass: "background", refreshDisplayEnv: true });
    expect(loadEntries().find((e) => e.id === slug)).toMatchObject({ sessionClass: "background" });
    const err = stderrLines.join("");
    expect(err).toContain(DOWNGRADE_WARNING);
    expect(err).toContain(`recorded as a human session`);
    expect(err).toContain(`h2a resume ${slug} --attach`);
  });

  it("attached_resume_of_human_row_no_warning (#1135)", async () => {
    const slug = `w-human-attached-${process.pid}`;
    writeRegistry([nativeRow(slug, { cwd: scratch })]);
    nativeSessionLiveness.mockReturnValue(false);
    const code = await withResumeEnv(undefined, () => main(["node", "h2a", "resume", slug, "--attach"]));
    expect(code).toBe(0);
    expect(startNativeSession.mock.calls[0]?.[5]).toMatchObject({ sessionClass: "human" });
    expect(stderrLines.join("")).not.toContain(DOWNGRADE_WARNING);
  });

  it("resume_of_background_row_no_warning (#1135)", async () => {
    const slug = `w-background-${process.pid}`;
    writeRegistry([nativeRow(slug, { cwd: scratch, sessionClass: "background" })]);
    nativeSessionLiveness.mockReturnValue(false);
    const code = await withResumeEnv(undefined, () => main(["node", "h2a", "resume", slug, "--claude", CONV_ID]));
    expect(code).toBe(0);
    expect(startNativeSession.mock.calls[0]?.[5]).toMatchObject({ sessionClass: "background" });
    expect(stderrLines.join("")).not.toContain(DOWNGRADE_WARNING);
  });

  it.each([
    ["claude", {}],
    ["agy", { tool: "agy" }],
  ])("D2_NATIVE_INHERITED_BACKGROUND_VETOES_TTY_ATTACH (%s)", async (profile, over) => {
    const slug = `d2-native-veto-${profile}-${process.pid}`;
    // A background agy launch runs the native trust precheck: `scratch` is an
    // ancestor of the test HOME (an unsupported trust root) and is not in agy
    // settings, so the agy row resumes from a seeded trusted project dir
    // instead (same settings fixture as agy-launch.test.ts). The veto
    // assertions below are unchanged.
    const cwd = profile === "agy" ? join(scratch, "proj") : scratch;
    if (profile === "agy") {
      mkdirSync(cwd, { recursive: true });
      const settingsDir = join(process.env.HOME!, ".gemini", "antigravity-cli");
      mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(settingsDir, "settings.json"),
        JSON.stringify({ trustedWorkspaces: [realpathSync(cwd)] }),
        { mode: 0o600 },
      );
    }
    writeRegistry([nativeRow(slug, { cwd, ...over })]);
    nativeSessionLiveness.mockReturnValue(false);
    const code = await withResumeEnv("background", () =>
      main(["node", "h2a", "resume", slug, "--attach"]));
    expect(code).toBe(0);
    expect(startNativeSession.mock.calls[0]?.[0]).toBe(profile);
    expect(startNativeSession.mock.calls[0]?.[5]).toMatchObject({ sessionClass: "background" });
    expect(loadEntries().find((e) => e.id === slug)?.sessionClass).toBe("background");
  });

  it("D2_TMUX_INHERITED_BACKGROUND_VETOES_TTY_ATTACH_AND_ENROLLS_BACKGROUND", async () => {
    const slug = `d2-tmux-veto-${process.pid}`;
    writeRegistry([tmuxRow(slug, { cwd: scratch })]);
    nativeSessionLiveness.mockReturnValue(false);
    const code = await withResumeEnv("background", () =>
      main(["node", "h2a", "resume", slug, "--attach"]));
    expect(code).toBe(0);
    expect(startLocalSession).toHaveBeenCalledTimes(1);
    expect(startLocalSession.mock.calls[0]?.[6]).toMatchObject({ sessionClass: "background" });
    expect(startNativeSession).not.toHaveBeenCalled();
    expect(loadEntries().find((e) => e.id === slug)?.sessionClass).toBe("background");
  });
});

describe("F2 — stop host attribution", () => {
  it("RECORDED_TMUX_STOP_CANNOT_KILL_HOMONYMOUS_NATIVE_PROCESS", async () => {
    const slug = `f2-lane-${process.pid}`;
    writeRegistry([tmuxRow(slug)]);
    // A LIVE homonymous native process exists; the persisted tmux row must
    // still win — the kill is dispatched to tmux, never to the native tree.
    nativeSessionLiveness.mockReturnValue(true);

    await main(["node", "h2a", "stop", slug]);

    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(killLocalSession).toHaveBeenCalledWith(`h2a-${slug}`);
    expect(stderrLines.join("")).toContain(`local session ${slug}`);
  });
});

describe("dual-host identity fails closed", () => {
  const bothRows = (slug: string): Row[] => [
    tmuxRow(slug),
    nativeRow(`${slug}-n`, {
      label: slug,
      tmuxSession: `h2a-${slug}`,
    }),
  ];

  it("BOTH_HOSTS_LIVE_WITH_ONE_MANAGED_NAME_IS_AMBIGUOUS_FOR_ATTACH_STOP_RESUME_RESTORE", async () => {
    const slug = `dual-${process.pid}`;
    const exact = `h2a-${slug}`;
    writeRegistry(bothRows(slug));
    nativeSessionLiveness.mockReturnValue(true);

    // Resolver level: persisted rows of BOTH kinds for one exact identity
    // are ambiguous, regardless of any probe result; and with NO persisted
    // row, two positive probes are equally ambiguous — probe ORDER can never
    // pick a host.
    const registry = loadEntries();
    expect(resolveManagedHost(exact, registry)).toEqual({
      state: "ambiguous",
      candidates: ["local-native", "local-tmux"],
    });
    expect(
      resolveManagedHost("h2a-unrecorded", [], {
        native: () => "live",
        tmux: () => "live",
      }),
    ).toEqual({
      state: "ambiguous",
      candidates: ["local-native", "local-tmux"],
    });

    // CLI level: every act on the dual identity fails closed — exit 1, no
    // attach, no kill, no launch — whether addressed by exact name or slug
    // (the target-resolution layer reports the dual rows before any act).
    await main(["node", "h2a", "attach", exact]);
    expect(process.exitCode).toBe(1);
    expect(attachNativeSession).not.toHaveBeenCalled();
    expect(attachLocalSession).not.toHaveBeenCalled();
    process.exitCode = undefined;
    stderrLines.length = 0;

    await main(["node", "h2a", "stop", exact]);
    expect(process.exitCode).toBe(1);
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(killLocalSession).not.toHaveBeenCalled();
    process.exitCode = undefined;
    stderrLines.length = 0;

    await main(["node", "h2a", "resume", exact]);
    expect(process.exitCode).toBe(1);
    expect(startNativeSession).not.toHaveBeenCalled();
    expect(startLocalSession).not.toHaveBeenCalled();
    expect(killLocalSession).not.toHaveBeenCalled();
    process.exitCode = undefined;
    stderrLines.length = 0;

    await main(["node", "h2a", "attach", slug]);
    expect(process.exitCode).toBe(1);
    expect(attachNativeSession).not.toHaveBeenCalled();
    expect(attachLocalSession).not.toHaveBeenCalled();
    // The restore leg of this invariant is covered in
    // restore-live-recovery.test.ts (dropDualHostIdentities).
  });
});

describe("--tmux stays a permanent first-class creation switch", () => {
  it("EXPLICIT_TMUX_FLAG_STILL_CREATES_TMUX_SESSION_AFTER_DRAIN", async () => {
    // Zero live tmux sessions, zero registry rows: the drain has completed.
    // An explicit --tmux on a BRAND-NEW session still creates on tmux — the
    // switch survives the drain; only the DEFAULT host is native.
    writeRegistry([]);
    const slug = `fresh-tmux-${process.pid}`;

    const code = await main([
      "node",
      "h2a",
      "resume",
      slug,
      "--claude",
      CONV_ID,
      "--tmux",
    ]);

    expect(code).toBe(0);
    expect(startLocalSession).toHaveBeenCalledTimes(1);
    expect(startNativeSession).not.toHaveBeenCalled();
    // The row records the ACTUAL creation host.
    const row = loadEntries().find((e) => e.id === slug);
    expect(row?.kind).toBe("local-tmux");
  });
});

it("refreshes the display when relaunching a legacy native row enrolled as human", async () => {
  const slug = "legacy-native-relaunch";
  writeRegistry([nativeRow(slug, { cwd: scratch, sessionClass: undefined })]);
  nativeSessionLiveness.mockReturnValue(true);

  expect(await main(["node", "h2a", "relaunch", slug, "--apply"])).toBe(0);

  expect(killNativeSessionTree).toHaveBeenCalledExactlyOnceWith(`h2a-${slug}`);
  const metadata = startNativeSession.mock.calls[0]?.[5];
  expect(metadata).toMatchObject({ refreshDisplayEnv: true });
  expect(metadata).not.toHaveProperty("sessionClass");
  expect(loadEntries().find((e) => e.id === slug)).toMatchObject({ sessionClass: "human" });
});

describe("dead legacy tmux row relaunch policy — NAMED DEBT, not covered", () => {
  // This invariant was DROPPED from Lot A, not proven and not disproven: its
  // premise (a registry row recorded `local-tmux` whose tmux session is DEAD
  // relaunches on the NATIVE host, migrating the row) is exactly the
  // dead-tmux-relaunch host policy the owner's tmux-permanent ratification
  // reopened. Skipping it WITH ITS NAME leaves an address for the debt; a
  // silent deletion would not. When the policy lands, replace this TODO with
  // the ratified behavior (native migration, tmux resurrection, or fail
  // closed) and assert the registry row's post-relaunch `kind` explicitly.
  it.todo("DEAD_LEGACY_TMUX_ROW_RELAUNCHES_NATIVE_NOT_TMUX — pending dead-tmux-relaunch host policy decision (reopened by owner tmux-permanent ratification 2026-08-08)");
});

// A native host session that outlived its agent reports `running`: the pty
// is a bare login shell (`h2a resume` used to adopt it and print
// "attach: h2a attach <slug>" without ever starting an agent). Shared by
// the B1 and RC1 harnesses below.
const shellOnly = (slug: string, foreground: Record<string, unknown> = {}) => ({
  state: "found",
  session: {
    id: `h2a-${slug}`,
    generation: "gen-1",
    incarnation: "inc-1",
    pid: 4242,
    status: "running",
    exit: null,
    socketPath: "/run/user/1000/h2a-native/host.sock",
    applicationFacet: "shell",
    ...foreground,
  },
});
// The HOST is alive in every fixture (it owns a running pty); only the
// owner of its foreground differs. Liveness must therefore say "live", or
// the resume would never reach the adoption-or-refuse decision at all.
const hostWith = (detail: ReturnType<typeof shellOnly>): void => {
  nativeSessionState.mockImplementation(() => detail);
  nativeSessionLiveness.mockReturnValue(true);
};

describe("B1 — resume never leaves an empty pty", () => {
  it("B1_RESUME_REFUSES_A_SHELL_ONLY_NATIVE_SESSION_WITH_A_TYPED_ERROR", async () => {
    const slug = `b1-shell-${process.pid}`;
    writeRegistry([nativeRow(slug)]);
    hostWith(shellOnly(slug));

    const code = await main(["node", "h2a", "resume", slug]);

    expect(code).toBe(1);
    // The bug: adoption printed the attach hint and returned 0.
    const said = stderrLines.join("");
    expect(said).not.toContain(`[h2a] resumed local session ${slug}`);
    expect(said).toContain("CE_SESSION_EMPTY_PTY");
    expect(said).toContain("--replace");
    // Nothing was adopted, nothing was killed behind the operator's back.
    expect(startNativeSession).not.toHaveBeenCalled();
    expect(killNativeSessionTree).not.toHaveBeenCalled();
  });

  it("B1_REPLACE_IS_DISABLED_AND_LEAVES_THE_SHELL_ONLY_SESSION_UNTOUCHED", async () => {
    const slug = `b1-replace-${process.pid}`;
    writeRegistry([nativeRow(slug)]);
    hostWith(shellOnly(slug));

    const code = await main(["node", "h2a", "resume", slug, "--replace"]);

    expect(code).toBe(1);
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(startNativeSession).not.toHaveBeenCalled();
    expect(stderrLines.join("")).toContain("Resume replacement is disabled for safety.");
  });

  it("B1_RESUME_ADOPTS_A_NATIVE_SESSION_WHOSE_AGENT_IS_RUNNING", async () => {
    const slug = `b1-live-${process.pid}`;
    writeRegistry([nativeRow(slug)]);
    hostWith(
      shellOnly(slug, { applicationFacet: "cli", applicationIncarnation: "app-1" }),
    );

    const code = await main(["node", "h2a", "resume", slug]);

    expect(code).toBe(0);
    expect(stderrLines.join("")).toContain(`[h2a] attach: h2a attach ${slug}`);
    expect(killNativeSessionTree).not.toHaveBeenCalled();
  });

  it("B1_RESUME_REFUSES_WHEN_THE_RUNNING_AGENT_CANNOT_BE_PROVEN", async () => {
    // An older host reports no facet: adoption is not proven, so refuse.
    const slug = `b1-unproven-${process.pid}`;
    writeRegistry([nativeRow(slug)]);
    hostWith(shellOnly(slug, { applicationFacet: undefined }));

    const code = await main(["node", "h2a", "resume", slug]);

    expect(code).toBe(1);
    expect(stderrLines.join("")).toContain("CE_SESSION_EMPTY_PTY");
  });
});

describe("RC1 — remote-control argv on resume", () => {
  // Owner gap (rc.19): `h2a resume` relaunched claude WITHOUT its
  // remote-control bridge (null bridge). Resume now restores the bridge
  // by default, carrying the flag into the argv exactly as the original
  // launch did; the name defaults to the session name.
  // #784: replacement is disabled, so the argv is exercised on a DEAD
  // recorded host (ordinary resume), never through --replace.
  const withShellHost = (slug: string, over: Row = {}): void => {
    writeRegistry([nativeRow(slug, over)]);
    nativeSessionLiveness.mockReturnValue(false);
  };
  const spawnedArgs = (): readonly string[] =>
    startNativeSession.mock.calls[0]?.[3] ?? [];

  it("RC1_ORDINARY_RESUME_EMITS_REMOTE_CONTROL_WITH_THE_SESSION_NAME_BY_DEFAULT", async () => {
    const slug = `rc1-default-${process.pid}`;
    withShellHost(slug);

    const code = await main(["node", "h2a", "resume", slug]);

    expect(code).toBe(0);
    expect(spawnedArgs()).toEqual(["--resume", CONV_ID, "--remote-control", slug]);
  });

  it("RC1_RESUME_REPLACE_IS_REFUSED_BEFORE_ANYTHING_ZERO_DESTRUCTIVE_CALL", async () => {
    const slug = `rc1-replace-${process.pid}`;
    withShellHost(slug);

    const code = await main(["node", "h2a", "resume", slug, "--replace"]);

    expect(code).toBe(1);
    expect(startNativeSession).not.toHaveBeenCalled();
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(stderrLines.join("")).toContain("Resume replacement is disabled for safety.");
  });

  it("RC1_EXPLICIT_REMOTE_CONTROL_NAME_WINS_OVER_THE_SESSION_NAME", async () => {
    const slug = `rc1-ops-${process.pid}`;
    withShellHost(slug);

    const code = await main(["node", "h2a", "resume", slug, "--remote-control", "ops"]);

    expect(code).toBe(0);
    expect(spawnedArgs()).toEqual(["--resume", CONV_ID, "--remote-control", "ops"]);
  });

  it("RC1_NO_REMOTE_CONTROL_OMITS_THE_FLAG", async () => {
    const slug = `rc1-off-${process.pid}`;
    withShellHost(slug);

    const code = await main(["node", "h2a", "resume", slug, "--no-remote-control"]);

    expect(code).toBe(0);
    expect(spawnedArgs()).toEqual(["--resume", CONV_ID]);
  });

  it.each(["-x", "ops space"])(
    "RC1_UNUSABLE_REMOTE_CONTROL_NAME (%s) REFUSES, ZERO SPAWN",
    async (name) => {
      const slug = `rc1-bad-${process.pid}`;
      withShellHost(slug);

      const code = await main(["node", "h2a", "resume", slug, `--remote-control=${name}`]);

      expect(code).toBe(1);
      expect(startNativeSession).not.toHaveBeenCalled();
      expect(killNativeSessionTree).not.toHaveBeenCalled();
      expect(stderrLines.join("")).toContain("unusable --remote-control name");
    },
  );

  it("RC1_EXPLICIT_REMOTE_CONTROL_ON_A_NON_CLAUDE_PROFILE_ERRORS, ZERO SPAWN", async () => {
    const slug = `rc1-codex-${process.pid}`;
    withShellHost(slug, { tool: "codex" });

    const code = await main(["node", "h2a", "resume", slug, "--remote-control", "ops"]);

    expect(code).toBe(2);
    expect(startNativeSession).not.toHaveBeenCalled();
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(stderrLines.join("")).toContain("--remote-control is unsupported for codex");
  });

  it("RC1_NATIVE_RESTART_NAME_COMES_FROM_LABEL_THEN_ID_NEVER_THE_HOST_NAME", async () => {
    const base = {
      kind: "local-native",
      cwd: "/home/hostsel-test/src/proj",
      convId: CONV_ID,
      name: "h2a-host-session-name",
    } as const;
    const labelled = await prepareNativeRestart({ ...base, id: "cand", profile: "claude", label: "ops-name" }, "auto");
    expect(labelled.args).toEqual(["--resume", CONV_ID, "--remote-control", "ops-name"]);
    const unlabelled = await prepareNativeRestart({ ...base, id: "cand", profile: "claude" }, "auto");
    expect(unlabelled.args).toEqual(["--resume", CONV_ID, "--remote-control", "cand"]);
    expect(JSON.stringify(unlabelled.args)).not.toContain("h2a-host-session-name");
    const codex = await prepareNativeRestart({ ...base, id: "cand", profile: "codex" }, "auto");
    expect(codex.args).toEqual(["resume", CONV_ID]);
  });
});

describe("registry write boundary", () => {
  it("WRITE_BOUNDARY_WITHOUT_HOST_YIELDS_UNKNOWN_NOT_TMUX", () => {
    const slug = `boundary-${process.pid}`;
    // A caller that omits the host (the pre-fix untyped shape) gets NO row —
    // never a row silently labeled "local-tmux". A missing row is
    // recoverable by discovery; a wrongly-hosted row re-routes destructive
    // acts (F2 family).
    (enrollFromRun as (args: Record<string, unknown>) => void)({
      profile: "claude",
      slug,
      tmuxSession: `h2a-${slug}`,
      cwd: "/home/hostsel-test/src/proj",
      sessionClass: "human",
    });
    const rows = loadEntries().filter((e) => e.id === slug);
    expect(rows).toEqual([]);
    expect(stderrLines.join("")).toContain("registry enrolment refused");
  });
});

describe("#784 — resume --replace is disabled (fail-closed)", () => {
  const noAct = (): void => {
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(killLocalSession).not.toHaveBeenCalled();
    expect(startNativeSession).not.toHaveBeenCalled();
    expect(startLocalSession).not.toHaveBeenCalled();
    expect(attachNativeSession).not.toHaveBeenCalled();
    expect(attachLocalSession).not.toHaveBeenCalled();
    expect(nativeSessionState).not.toHaveBeenCalled();
    expect(nativeSessionLiveness).not.toHaveBeenCalled();
    expect(listNativeSessions).not.toHaveBeenCalled();
  };

  it("REPRO_784_REQUESTED_NAME_DIFFERS_FROM_WORKSPACE_NAME_UNRELATED_LIVE_SESSION_SURVIVES", async () => {
    const victim = `victim-${process.pid}`;
    writeRegistry([nativeRow(victim)]);
    hostWith(shellOnly(victim, { applicationFacet: "cli", applicationIncarnation: "app-1" }));
    nativeSessionState.mockClear();
    nativeSessionLiveness.mockClear();

    const code = await main([
      "node", "h2a", "resume", `wanted-${process.pid}`, "--claude", CONV_ID, "--replace", "--remote-control", "wanted-name",
    ]);

    expect(code).toBe(1);
    noAct();
    expect(stderrLines.join("")).toContain("Resume replacement is disabled for safety. Stop the intended session explicitly, then resume.");
  });

  it("REPRO_784_EXACT_COMMAND_VICTIM_HOLDS_THE_WORKSPACE_DERIVED_NAME_SURVIVES", async () => {
    // Exact #784 shape: resume --claude <conv> --gw --replace --remote-control <name>,
    // run from a workspace whose derived session name is held by a live,
    // attested session that is NOT the requested remote-control name.
    const workspaceName = slugify(process.cwd());
    const requestedName = "wanted-name";
    expect(requestedName).not.toBe(workspaceName);
    writeRegistry([
      nativeRow(workspaceName, {
        cwd: process.cwd(),
        launchConfigCapturedAt: iso,
        remoteControlName: workspaceName,
      }),
    ]);
    nativeSessionLiveness.mockReturnValue(true);
    hostWith(shellOnly(workspaceName, { applicationFacet: "cli", applicationIncarnation: "app-1" }));
    nativeSessionState.mockClear();
    nativeSessionLiveness.mockClear();
    // Identity correspondences: the victim IS the workspace-derived name and
    // matches the command's conversation and cwd.
    const before = loadEntries().find((e) => e.id === workspaceName);
    expect(before?.id).toBe(workspaceName);
    expect(before?.tmuxSession).toBe(`h2a-${workspaceName}`);
    expect(before?.convId).toBe(CONV_ID);
    expect(before?.cwd).toBe(process.cwd());
    expect(before?.remoteControlName).toBe(workspaceName);

    const code = await main([
      "node", "h2a", "resume", "--claude", CONV_ID, "--gw", "--replace", "--remote-control", requestedName,
    ]);

    expect(code).toBe(1);
    noAct();
    expect(stderrLines.join("")).toContain("Resume replacement is disabled for safety.");
    expect(loadEntries().find((e) => e.id === workspaceName)).toEqual(before);
    expect(loadEntries().filter((e) => e.id === requestedName)).toEqual([]);
  });

  it("EXPLICIT_NAME_HONOURED_ON_THE_SAME_COMMAND_WITHOUT_REPLACE", async () => {
    // The exact #784 command minus --replace: same --claude conv, same --gw,
    // same --remote-control, same attested workspace-derived row (dead host).
    // D2 reads checkout-local permission settings, so use a private workspace.
    const workspace = join(scratch, "explicit-name-workspace");
    mkdirSync(workspace);
    const workspaceName = slugify(workspace);
    const requestedName = "wanted-name";
    writeRegistry([
      nativeRow(workspaceName, {
        cwd: workspace,
        launchConfigCapturedAt: iso,
        remoteControlName: workspaceName,
      }),
    ]);
    const before = loadEntries().find((e) => e.id === workspaceName);
    // Full identity correspondence registry <-> command: incarnation (row id /
    // host name), conversation, name, workspace.
    expect(before?.id).toBe(workspaceName);
    expect(before?.tmuxSession).toBe(`h2a-${workspaceName}`);
    expect(before?.kind).toBe("local-native");
    expect(before?.tool).toBe("claude");
    expect(before?.convId).toBe(CONV_ID);
    expect(before?.cwd).toBe(workspace);
    expect(before?.remoteControlName).toBe(workspaceName);
    expect(requestedName).not.toBe(workspaceName);

    const cwd = vi.spyOn(process, "cwd").mockReturnValue(workspace);
    try {
      const code = await main(["node", "h2a", "resume", "--claude", CONV_ID, "--gw", "--remote-control", requestedName]);

      expect(code, stderrLines.join("")).toBe(0);
    } finally {
      cwd.mockRestore();
    }
    expect(startNativeSession).toHaveBeenCalledTimes(1);
    const argv = startNativeSession.mock.calls[0]?.[3] as string[];
    // This resume is PROXIED (`--gw`), so the argv carries #783's D2 manual
    // permission suffix exactly as every other proxied Claude launch does; the
    // gateway's classifier guard refuses auto-mode requests (#787), so a
    // proxied session without it cannot run. What this test pins is unchanged:
    // the explicit name is honoured VERBATIM (never the workspace-derived one).
    expect(argv).toEqual(["--resume", CONV_ID, "--remote-control", requestedName, ...D2_MANUAL_ARGS]);
    expect(argv).not.toContain(workspaceName);
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(killLocalSession).not.toHaveBeenCalled();
    expect(acquireLlmMeshSessionEnv).toHaveBeenCalledTimes(1);
    expect(startGateway).not.toHaveBeenCalled();
  });

  it("REPLACE_REFUSES_EVEN_WITH_AN_APPARENTLY_VALID_ATTESTED_ASSOCIATION", async () => {
    const slug = `attested-${process.pid}`;
    const workspace = process.cwd();
    // Fictitious identity values: the pty host's generation + incarnation and
    // the application's own incarnation — the three fields the host publishes
    // as a session's identity, plus the foreground tuple that makes them a
    // protocol-v1 identity at all.
    const generation = "gen-attested-fictitious";
    const incarnation = "inc-attested-fictitious";
    const applicationIncarnation = "app-attested-fictitious";
    const foregroundProcessGroup = 4242;
    const foregroundRevision = 7;
    writeRegistry([
      nativeRow(slug, { cwd: workspace, launchConfigCapturedAt: iso, remoteControlName: slug }),
    ]);
    const runtime = shellOnly(slug, {
      generation,
      incarnation,
      applicationFacet: "cli",
      applicationIncarnation,
      foregroundProcessGroup,
      foregroundRevision,
    });
    hostWith(runtime);
    nativeSessionState.mockClear();
    nativeSessionLiveness.mockClear();

    // The association is BUILT AND ATTESTED through the contracts the code
    // itself uses, BEFORE `main` is called — not by comparing two hand-built
    // fixtures to each other:
    //   1. the registry read the resume performs;
    //   2. `resolveManagedHost`, the code's own resolver: it adjudicates the
    //      persisted managed host of this row and its EXACT name (it returns
    //      "missing"/"ambiguous"/"unknown" instead when the association does
    //      not hold);
    //   3. the runtime read the code performs, taken on THAT attested name;
    //   4. `applicationForeground`, the APPLICATION FACET CONTRACT: it returns
    //      the tuple only for a valid protocol-v1 identity and degrades any
    //      inconsistent one (unknown facet, missing revision, a facet that
    //      cannot own an incarnation) to UNKNOWN_APPLICATION_FOREGROUND;
    //   5. `nativeAgentPresence`, the B1 attestation that an AGENT — never a
    //      bare shell — owns that identity;
    //   6. `readLaunchConfig`, the tri-state launch-config codec: the captured
    //      remote-control name is "verified-present", not an absent field
    //      mistaken for a decision;
    //   7. `prepareNativeRestart`, the very helper `h2a restart` calls, which
    //      proves the recorded conversation and name are the ones a relaunch
    //      of this candidate would carry.
    // The fence tuple (`name`, `generation`, `incarnation`) is what the
    // destructive native path would have to match (`killNativeSessionIfIncarnation`);
    // it is read here, and `--replace` below is refused BEFORE it is consulted.
    const registryRead = loadRegistry();
    const row = registryRead.state === "ok"
      ? registryRead.entries.find((e) => e.id === slug)
      : undefined;
    if (row === undefined) throw new Error("fixture: the recorded row did not survive the registry read");
    const host = resolveManagedHost(row.tmuxSession ?? row.id, registryRead);
    const name = host.state === "recorded" ? host.name : "<unresolved>";
    const live = nativeSessionState(name);
    const identity = live.state === "found"
      ? applicationForeground(live.session)
      : undefined;
    // The relaunch candidate is built FROM the recorded row, so the argv below
    // is evidence that the row's own conversation, name and captured config
    // reach a relaunch — not a restatement of the fixture.
    const relaunch = await prepareNativeRestart(
      {
        id: row.id,
        name: row.tmuxSession ?? row.id,
        kind: row.kind,
        profile: row.tool,
        cwd: row.cwd,
        ...(row.label !== undefined ? { label: row.label } : {}),
        ...(row.convId !== undefined ? { convId: row.convId } : {}),
        ...(row.remoteControlName !== undefined
          ? { remoteControlName: row.remoteControlName }
          : {}),
        ...(row.launchConfigCapturedAt !== undefined
          ? { launchConfigCapturedAt: row.launchConfigCapturedAt }
          : {}),
      },
      "auto",
    );
    const attested = {
      host,
      fence: {
        name,
        generation: live.state === "found" ? live.session.generation : undefined,
        incarnation: live.state === "found" ? live.session.incarnation : undefined,
      },
      runtimeId: live.state === "found" ? live.session.id : undefined,
      identity,
      presence: nativeAgentPresence(identity),
      recorded: { convId: row.convId, cwd: row.cwd },
      launch: readLaunchConfig(row),
      argv: relaunch.args,
    };
    expect(attested).toEqual({
      host: { state: "recorded", kind: "local-native", name: `h2a-${slug}` },
      fence: { name: `h2a-${slug}`, generation, incarnation },
      runtimeId: `h2a-${slug}`,
      identity: {
        applicationFacet: "cli",
        applicationIncarnation,
        foregroundProcessGroup,
        foregroundRevision,
      },
      presence: { state: "agent" },
      recorded: { convId: CONV_ID, cwd: workspace },
      launch: { state: "verified-present", remoteControlName: slug, memoryMaxBytes: null },
      argv: ["--resume", CONV_ID, "--remote-control", slug],
    });
    nativeSessionState.mockClear();
    nativeSessionLiveness.mockClear();

    const code = await main(["node", "h2a", "resume", slug, "--claude", CONV_ID, "--replace"]);

    expect(code).toBe(1);
    noAct();
    expect(stderrLines.join("")).toContain("Resume replacement is disabled for safety.");
    expect(loadEntries().find((e) => e.id === slug)).toEqual(row);
  });

  it.each(["native", "tmux", "sidecar"] as const)(
    "REPLACE_REFUSES_ON_A_%s_COLLISION_ZERO_DESTRUCTIVE_CALL_ZERO_CREATION",
    async (collision) => {
      const slug = `coll-${collision}-${process.pid}`;
      writeRegistry([collision === "tmux" ? tmuxRow(slug) : nativeRow(slug)]);
      if (collision === "native") nativeSessionLiveness.mockReturnValue(true);
      if (collision === "tmux") {
        const live = { name: `h2a-${slug}`, slug, profile: "claude", path: "/home/hostsel-test/src/proj", attached: false };
        findLocalSession.mockReturnValue(live);
        resolveLocalSession.mockReturnValue({ kind: "found", session: live });
      }
      if (collision === "sidecar") listNativeSessions.mockReturnValue([{ id: `h2a-${slug}-sidecar` }]);
      nativeSessionState.mockClear();
      nativeSessionLiveness.mockClear();
      listNativeSessions.mockClear();

      const code = await main(["node", "h2a", "resume", slug, "--replace"]);

      expect(code).toBe(1);
      noAct();
      expect(unexpectedNativeSpawns).not.toHaveBeenCalled();
    },
  );

  it("EXPLICIT_REMOTE_CONTROL_NAME_IS_HONOURED_NEVER_THE_WORKSPACE_DERIVED_NAME", async () => {
    const slug = `honour-${process.pid}`;
    writeRegistry([nativeRow(slug)]);

    const code = await main(["node", "h2a", "resume", slug, "--remote-control", "chosen.name:1"]);

    expect(code).toBe(0);
    expect(startNativeSession.mock.calls[0]?.[3]).toEqual(["--resume", CONV_ID, "--remote-control", "chosen.name:1"]);
    expect(killNativeSessionTree).not.toHaveBeenCalled();
  });

  it.each(["", " ops ", "-x", "ops space", "x".repeat(129)])(
    "INVALID_OR_AMBIGUOUS_REMOTE_CONTROL_NAME (%j) IS_REJECTED_BEFORE_ANY_ACT",
    async (name) => {
      const slug = `badname-${process.pid}`;
      writeRegistry([nativeRow(slug)]);

      const code = await main(["node", "h2a", "resume", slug, `--remote-control=${name}`]);

      expect(code).toBe(1);
      noAct();
      expect(stderrLines.join("")).toContain("unusable --remote-control name");
    },
  );

  it("ORDINARY_RESUME_KEEPS_ITS_LAUNCH_PATH_AND_DEFAULT_NAME", async () => {
    const slug = `ordinary-${process.pid}`;
    writeRegistry([nativeRow(slug)]);
    for (const spy of Object.values(registryBoundary)) spy.mockClear();

    const code = await main(["node", "h2a", "resume", slug]);

    // Counters are read BEFORE any assertion helper touches the registry.
    const boundary = {
      registryRead: registryBoundary.loadRegistry.mock.calls.length,
      hostResolution: registryBoundary.resolveManagedHost.mock.calls.length,
      registryEnrol: registryBoundary.enrollFromRun.mock.calls.length,
      admission: startNativeSession.mock.calls.length,
      attestation: registryBoundary.captureLaunchConfig.mock.calls.length,
    };
    // R3 boundary counts of the ordinary resume, MEASURED — never derived.
    // The invariant R3 asserts is RELATIVE, not absolute: an ordinary resume
    // must make ZERO EXTRA calls compared with main. The ordinary path here is
    // byte-identical to main's (this PR only adds guards BEFORE it, both
    // unreachable for `resume <slug>`), so these ARE main's counts, measured on
    // that path by CI (build-and-test, run 48793976969): TWO registry reads —
    // the resume's own snapshot plus the single-writer conversation guard's
    // read (guardConvWriters -> convOwners) — one resolution, one enrol, one
    // admission (the creation), one launch-config attestation. An earlier
    // version guessed ONE read by tracing the resume command alone and went
    // red: a guessed number is not a baseline. If a change adds or removes a
    // boundary call, re-measure main and compare this resume against it; do
    // not re-derive the number from the source.
    expect(boundary).toEqual({
      registryRead: 2,
      hostResolution: 1,
      registryEnrol: 1,
      admission: 1,
      attestation: 1,
    });
    expect(code).toBe(0);
    expect(startNativeSession).toHaveBeenCalledTimes(1);
    expect(startNativeSession.mock.calls[0]?.[3]).toEqual(["--resume", CONV_ID, "--remote-control", slug]);
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(killLocalSession).not.toHaveBeenCalled();
    // R3: the ordinary path pays for nothing extra: no state detail, no
    // sidecar listing, no tmux creation, no attach, no unexpected native spawn.
    expect(nativeSessionState).toHaveBeenCalledTimes(0);
    expect(listNativeSessions).toHaveBeenCalledTimes(0);
    expect(startLocalSession).toHaveBeenCalledTimes(0);
    expect(attachNativeSession).toHaveBeenCalledTimes(0);
    expect(attachLocalSession).toHaveBeenCalledTimes(0);
    // Exact counters, derived from the single ordinary path: ONE registry-
    // resolved host (recorded row => no discovery probe), ONE liveness probe
    // (resolved host, dead => start), no recheck (nothing live to act on),
    // no admission/attestation read of live state.
    expect(nativeSessionLiveness).toHaveBeenCalledTimes(1);
    expect(nativeSessionLiveness).toHaveBeenCalledWith(`h2a-${slug}`);
    expect(acquireLlmMeshSessionEnv).toHaveBeenCalledTimes(0);
    expect(startGateway).toHaveBeenCalledTimes(0);
    expect(loadEntries().filter((e) => e.id === slug)).toHaveLength(1);
    expect(unexpectedNativeSpawns).toHaveBeenCalledTimes(0);
  });
});
