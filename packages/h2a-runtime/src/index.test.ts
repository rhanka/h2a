// @ts-ignore Shared JS test isolation helper.
import { createPrivateTestDirectory, installNativeTestEnvironment, nativeTestEnvironment, setupNativeTestEnvironment } from "../../h2a/test/helpers/native-isolation.js";
setupNativeTestEnvironment(afterAll);
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const SCRATCH_ROOT = createPrivateTestDirectory("i-");
const restoreEnvironment = installNativeTestEnvironment(nativeTestEnvironment(SCRATCH_ROOT));
const REGISTRY_PATH = join(SCRATCH_ROOT, "config", "registry.json");
const LOCAL_PROJECT_DIR = join(SCRATCH_ROOT, "proj");
mkdirSync(LOCAL_PROJECT_DIR, { recursive: true });

const createRemoteSession = vi.fn();
const attach = vi.fn();
const getRemoteSession = vi.fn();
const listRemoteSessions = vi.fn();
const refreshRemoteSession = vi.fn();
const renameRemoteSession = vi.fn();
const stopRemoteSession = vi.fn();
const getDefaultRemote = vi.fn();
const setDefaultRemote = vi.fn();
const clearDefaultRemote = vi.fn();
const setToken = vi.fn();
const ensureProfileAuthFresh = vi.fn();
const collectProfileAuth = vi.fn();
const assertRequiredAuthBundle = vi.fn();
const run = vi.fn();
const createWorkspace = vi.fn();
const listWorkspaces = vi.fn();
const deleteWorkspace = vi.fn();
const readWorkspaceMarker = vi.fn();
const writeWorkspaceMarker = vi.fn();
const ensureManagedTmuxProfile = vi.hoisted(() => vi.fn());
const tmuxAvailable = vi.hoisted(() => vi.fn(() => true));
const startLocalSession = vi.hoisted(() => vi.fn());
const attachLocalSession = vi.hoisted(() => vi.fn());
const findLocalSession = vi.hoisted(() => vi.fn());
const resolveLocalSession = vi.hoisted(() => vi.fn());
const killLocalSession = vi.hoisted(() => vi.fn());
const capturePane = vi.hoisted(() => vi.fn());
const nativeSessionLiveness = vi.hoisted(() => vi.fn());
const prepareCentralMcpForLaunch = vi.hoisted(() => vi.fn());
const prepareCentralMcpForRestore = vi.hoisted(() => vi.fn());
const restoreLayout = vi.hoisted(() => vi.fn());
const restoreStation = vi.hoisted(() => vi.fn());
const setLayoutGroupOpen = vi.hoisted(() => vi.fn());
const getLayoutConfig = vi.hoisted(() =>
  vi.fn(() => ({
    maxAgeHours: 48,
    maxPerWindow: 12,
    sharedWindows: 2,
    multiSession: {},
    groups: [],
  })),
);

vi.mock("./attach.js", () => ({
  attach,
  createRemoteSession,
  getRemoteSession,
  listRemoteSessions,
  stopRemoteSession,
  refreshRemoteSession,
  renameRemoteSession,
}));

vi.mock("./auth-refresh.js", () => ({
  AuthRefreshError: class AuthRefreshError extends Error {},
  ensureProfileAuthFresh,
}));

vi.mock("./auth-bundle.js", () => ({
  AuthBundleMissingError: class AuthBundleMissingError extends Error {},
  assertRequiredAuthBundle,
  collectProfileAuth,
}));

vi.mock("./config.js", () => ({
  clearDefaultRemote,
  getDefaultRemote,
  setDefaultRemote,
  setToken,
  getTunnel: () => undefined,
  setTunnel: () => {},
  getDefaultTarget: () => "scaleway-kapsule",
  setDefaultTarget: () => {},
  getDefaultTools: () => [],
  setDefaultTools: () => {},
  getPlugins: () => [],
  setPlugins: () => {},
  getH2aConfig: () => ({
    enabled: false,
    command: "h2a mcp-serve --wake local-tmux",
  }),
  setH2aConfig: () => {},
  getLayoutConfig,
  isLayoutGroupOpen: (g?: { open?: boolean }) => g?.open !== false,
  layoutGroupKey: (g: { id?: string; title: string }) =>
    typeof g.id === "string" && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(g.id)
      ? `id:${g.id}`
      : `title:${g.title}`,
  matchLayoutGroupsByQuery: (
    groups: ReadonlyArray<{ id?: string; title: string }>,
    query: string,
  ) => {
    const byId = groups.filter((g) => g.id === query);
    if (byId.length > 0) return byId;
    const norm = (s: string) =>
      s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
    return groups.filter((g) => g.title === query || norm(g.title) === norm(query));
  },
  setLayoutGroupOpen,
  getLlmMeshRuntimeConfig: () => ({ enabled: false }),
  setLlmMeshRuntimeConfig: () => {},
  getTmuxProfileConfig: () => ({ profile: "remote" }),
  setTmuxProfileConfig: () => {},
  DEFAULT_SESSION_TARGET: "scaleway-kapsule",
  authHeaders: () => ({}),
  resolveConfigPath: () => join(SCRATCH_ROOT, "config", "remote-cli-test-config.json"),
}));

vi.mock("./central-mcp.js", () => ({
  ensureCentralMcp: vi.fn(),
  prepareCentralMcpForLaunch,
  prepareCentralMcpForRestore,
}));

vi.mock("./run.js", () => ({
  run,
}));

vi.mock("./workspace.js", () => ({
  createWorkspace,
  listWorkspaces,
  deleteWorkspace,
  readWorkspaceMarker,
  writeWorkspaceMarker,
}));

vi.mock("./workspace-sync.js", () => ({
  buildWorkspaceArchive: vi.fn(async () => Buffer.from("tgz")),
  uploadWorkspaceArchive: vi.fn(async () => {}),
}));

vi.mock("./smoke.js", () => ({
  smokeRemoteProfile: vi.fn(),
}));

const softRefreshSession = vi.fn();
vi.mock("./soft-refresh.js", () => ({
  softRefreshSession,
}));

const bridgeSession = vi.fn();
vi.mock("./h2a-bridge.js", () => ({
  bridgeSession,
  defaultLocalH2aRoot: () => join(SCRATCH_ROOT, "store"),
  instanceInboxDir: (instance: string) => instance.replace(/:/g, "__"),
}));

const ensureConnected = vi.fn();
vi.mock("./tunnel.js", () => ({
  ensureConnected,
  stopTunnel: vi.fn(),
}));

vi.mock("./tmux.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tmux.js")>();
  return {
    ...actual,
    ensureManagedTmuxProfile,
    tmuxAvailable,
    startLocalSession,
    attachLocalSession,
    findLocalSession,
    killLocalSession,
    resolveLocalSession,
    capturePane,
    // The managed-local resolution's conjunction (F2) reads the tmux
    // INVENTORY with its diagnostics; a unit test must never query the
    // real tmux server for it (a loaded fleet server answers in seconds).
    listLocalSessionsWithDiagnostics: () => ({ sessions: [], known: true }),
  };
});

vi.mock("./native-host.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./native-host.js")>()),
  nativeSessionLiveness,
}));

vi.mock("./restore.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./restore.js")>()),
  restore: restoreLayout,
  restoreStation,
}));

const stderrWrite = vi
  .spyOn(process.stderr, "write")
  .mockImplementation(() => true);

const stdoutWrite = vi
  .spyOn(process.stdout, "write")
  .mockImplementation(() => true);

// This file asserts the TMUX-host launch wiring: startLocalSession /
// attachLocalSession are its observation points. The session-host DEFAULT is
// native, so without an explicit host selection every launch driven here
// would route to the native twin and reach the REAL host op — a unit test
// must never create a terminal session. H2A_SESSION_HOST=tmux is the
// product's own fleet-wide host valve (first-class alongside --tmux), so
// pinning it exercises a real routing input, not a test-only backdoor.
// Native-side routing has its own suites (host-selection-invariants,
// native-host-reuse), which mock the native process surface.
beforeAll(() => {
  vi.stubEnv("H2A_SESSION_HOST", "tmux");
});
afterAll(() => {
  vi.unstubAllEnvs();
  restoreEnvironment();
  rmSync(SCRATCH_ROOT, { recursive: true, force: true });
});

const {
  H2A_RUNTIME_CLI_API_VERSION,
  conductLoop,
  dispatchH2a,
  main,
  packageName,
  parseWatchMinutes,
  softRefreshAllSessions,
  watchRefreshLoop,
} = await import("./index.js");

describe("main", () => {
  it("exports the canonical versioned h2a runtime capability", () => {
    expect(packageName).toBe("@sentropic/h2a-runtime");
    expect(H2A_RUNTIME_CLI_API_VERSION).toBe(1);
    expect(dispatchH2a).toBe(main);
  });

  beforeEach(() => {
    createRemoteSession.mockReset();
    attach.mockReset();
    getRemoteSession.mockReset();
    listRemoteSessions.mockReset();
    refreshRemoteSession.mockReset();
    renameRemoteSession.mockReset();
    stopRemoteSession.mockReset();
    ensureProfileAuthFresh.mockReset();
    collectProfileAuth.mockReset();
    assertRequiredAuthBundle.mockReset();
    getDefaultRemote.mockReset();
    setDefaultRemote.mockReset();
    clearDefaultRemote.mockReset();
    setToken.mockReset();
    run.mockReset();
    createWorkspace.mockReset();
    listWorkspaces.mockReset();
    deleteWorkspace.mockReset();
    readWorkspaceMarker.mockReset();
    writeWorkspaceMarker.mockReset();
    ensureManagedTmuxProfile.mockReset();
    tmuxAvailable.mockReset();
    tmuxAvailable.mockReturnValue(true);
    startLocalSession.mockReset();
    startLocalSession.mockReturnValue({ name: "h2a-proj", slug: "proj" });
    attachLocalSession.mockReset();
    attachLocalSession.mockReturnValue(0);
    killLocalSession.mockReset();
    killLocalSession.mockReturnValue(true);
    findLocalSession.mockReset();
    findLocalSession.mockReturnValue(undefined);
    resolveLocalSession.mockReset();
    resolveLocalSession.mockImplementation((target: string) => {
      const session = findLocalSession(target);
      return session ? { kind: "found", session } : { kind: "missing" };
    });
    capturePane.mockReset();
    capturePane.mockReturnValue("");
    nativeSessionLiveness.mockReset();
    nativeSessionLiveness.mockReturnValue(false);
    readWorkspaceMarker.mockReturnValue(undefined);
    createWorkspace.mockResolvedValue({ id: "ws-new", createdAt: "now" });
    listWorkspaces.mockResolvedValue([]);
    deleteWorkspace.mockResolvedValue(true);
    softRefreshSession.mockReset();
    softRefreshSession.mockResolvedValue({
      changed: true,
      hash: "hash-default",
      filesPushed: [".codex/auth.json"],
      secretKeysPatched: ["codex_auth.json"],
      convId: "conv-1",
      respawned: true,
    });
    ensureConnected.mockReset();
    ensureConnected.mockResolvedValue(undefined);
    prepareCentralMcpForLaunch.mockReset();
    prepareCentralMcpForLaunch.mockResolvedValue(undefined);
    prepareCentralMcpForRestore.mockReset();
    prepareCentralMcpForRestore.mockResolvedValue(undefined);
    restoreLayout.mockReset();
    restoreLayout.mockReturnValue({ total: 0 });
    restoreStation.mockReset();
    restoreStation.mockReturnValue(0);
    process.exitCode = undefined;
    stderrWrite.mockClear();
    stdoutWrite.mockClear();

    createRemoteSession.mockResolvedValue({ id: "sess-target" });
    attach.mockResolvedValue({
      close: async () => {},
      finished: Promise.resolve(),
    });
    refreshRemoteSession.mockResolvedValue({
      accepted: true,
      sessionId: "sess-refresh",
    });
    getRemoteSession.mockResolvedValue({
      session: { profile: "codex" },
    });
    stopRemoteSession.mockResolvedValue({
      accepted: true,
      sessionId: "sess-stop",
    });
    renameRemoteSession.mockResolvedValue({
      sessionId: "sess-rename",
      displayName: "mynewname",
      accepted: true,
    });
    ensureProfileAuthFresh.mockResolvedValue({
      checked: true,
      command: "codex login status",
    });
    collectProfileAuth.mockResolvedValue({
      ".codex/auth.json": "BASE64",
    });
    setDefaultRemote.mockImplementation((url: string) => url);
  });

  it("is remote-first: bare profile command uses the configured default remote", async () => {
    getDefaultRemote.mockReturnValue("http://localhost:8080");
    const exitCode = await main(["node", "remote", "codex"]);

    expect(exitCode).toBe(0);
    expect(createRemoteSession).toHaveBeenCalledWith(
      "http://localhost:8080",
      expect.objectContaining({ profile: "codex" }),
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("--remote <url> overrides the configured default", async () => {
    getDefaultRemote.mockReturnValue("http://localhost:8080");
    const exitCode = await main([
      "node",
      "remote",
      "codex",
      "--remote",
      "http://other:9090",
    ]);

    expect(exitCode).toBe(0);
    expect(createRemoteSession).toHaveBeenCalledWith(
      "http://other:9090",
      expect.objectContaining({ profile: "codex" }),
    );
  });

  it("--local runs the in-process PTY instead of a remote session", async () => {
    getDefaultRemote.mockReturnValue("http://localhost:8080");
    run.mockResolvedValue({
      sessionId: "sess-local",
      port: 12345,
      exit: Promise.resolve({ exitCode: 0 }),
    });
    const exitCode = await main(["node", "remote", "codex", "--local"]);

    expect(exitCode).toBe(0);
    expect(createRemoteSession).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ profile: "codex" }),
    );
  });

  it("errors with guidance when no remote is configured and not --local", async () => {
    getDefaultRemote.mockReturnValue(undefined);
    await expect(main(["node", "remote", "codex"])).rejects.toThrow(
      /No remote URL configured/,
    );
  });

  it("local `h2a run <profile>` attaches immediately by default", async () => {
    const exitCode = await main([
      "node",
      "remote",
      "run",
      "claude",
      LOCAL_PROJECT_DIR,
    ]);

    expect(exitCode, stderrWrite.mock.calls.map((call) => String(call[0])).join("")).toBe(0);
    expect(startLocalSession).toHaveBeenCalledWith(
      "claude",
      expect.any(String),
      LOCAL_PROJECT_DIR,
      expect.any(Array),
      undefined,
      "remote",
      expect.objectContaining({ attachedTerminal: true, sessionClass: "human" }),
    );
    expect(attachLocalSession).toHaveBeenCalledWith("h2a-proj");
    expect(stderrWrite.mock.calls.map((c) => String(c[0])).join("")).not.toContain(
      "attach with: h2a attach proj",
    );
  });

  it("local `h2a run --no-attach` keeps the old detached scripting mode", async () => {
    const exitCode = await main([
      "node",
      "remote",
      "run",
      "claude",
      LOCAL_PROJECT_DIR,
      "--no-attach",
    ]);

    expect(exitCode, stderrWrite.mock.calls.map((call) => String(call[0])).join("")).toBe(0);
    expect(startLocalSession).toHaveBeenCalledTimes(1);
    expect(attachLocalSession).not.toHaveBeenCalled();
    expect(stderrWrite.mock.calls.map((c) => String(c[0])).join("")).toContain(
      "attach with: h2a attach proj",
    );
  });

  it("continues the normal run launch when central MCP degrades", async () => {
    prepareCentralMcpForLaunch.mockResolvedValue({
      status: "degraded",
      reason: "central liveness is ambiguous",
    });

    const exitCode = await main([
      "node",
      "remote",
      "run",
      "claude",
      LOCAL_PROJECT_DIR,
    ]);

    expect(exitCode, stderrWrite.mock.calls.map((call) => String(call[0])).join("")).toBe(0);
    expect(process.exitCode).not.toBe(1);
    expect(startLocalSession).toHaveBeenCalledTimes(1);
    expect(stderrWrite.mock.calls.map((c) => String(c[0])).join("")).toContain(
      "central MCP unavailable, falling back to per-session sidecar: central liveness is ambiguous",
    );
  });

  it("continues restore when central MCP degrades", async () => {
    prepareCentralMcpForRestore.mockResolvedValue({
      status: "degraded",
      reason: "central liveness is ambiguous",
    });

    const exitCode = await main(["node", "remote", "restore", "--dry-run"]);

    expect(exitCode).toBe(0);
    expect(process.exitCode).not.toBe(1);
    expect(prepareCentralMcpForRestore).toHaveBeenCalledWith({ root: process.cwd() });
    expect(restoreLayout).toHaveBeenCalledWith({ dryRun: true });
    expect(stderrWrite.mock.calls.map((c) => String(c[0])).join("")).toContain(
      "central MCP unavailable, falling back to per-session sidecar: central liveness is ambiguous",
    );
  });

  it("propagates non-zero restore exitCode and prints localized ledger totals when present", async () => {
    const prevLang = process.env.H2A_LANG;
    process.env.H2A_LANG = "en";
    try {
      restoreLayout.mockReturnValue({
        windows: [],
        total: 1,
        dropped: 0,
        ledger: [
          { key: "registry:shell-1", label: "shell-1", managedName: "h2a-shell-1", outcome: "deferred:needs-inject" },
        ],
        observedTotals: {
          total: 1,
          alreadyActive: 0,
          attached: 0,
          resumedInPlace: 0,
          recreated: 0,
          resumed: 0,
          excluded: 0,
          deferred: 1,
          failed: 0,
        },
        exitCode: 1,
        registryConflicts: [],
      });

      const exitCode = await main(["node", "remote", "restore", "--windows"]);

      expect(exitCode).toBe(1);
      const out = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
      expect(out).toContain("shell-1");
      expect(out).toContain("deferred:needs-inject");
      expect(out).toContain("1 deferred");
    } finally {
      if (prevLang === undefined) delete process.env.H2A_LANG;
      else process.env.H2A_LANG = prevLang;
    }
  });

  it("should refuse --lazy under --windows and launch nothing (S6, plan 13-S6)", async () => {
    const prevLang = process.env.H2A_LANG;
    process.env.H2A_LANG = "en";
    try {
      const exitCode = await main(["node", "h2a", "restore", "--windows", "--lazy"]);

      expect(exitCode).toBe(1);
      expect(process.exitCode).toBe(1);
      expect(restoreLayout).not.toHaveBeenCalled();
      expect(restoreStation).not.toHaveBeenCalled();
      expect(prepareCentralMcpForRestore).not.toHaveBeenCalled();
      const out = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
      expect(out).toContain("--lazy does not apply to --windows");
      expect(out).toContain("nothing was launched");
    } finally {
      if (prevLang === undefined) delete process.env.H2A_LANG;
      else process.env.H2A_LANG = prevLang;
    }
  });

  describe("S6 — restore default is the station (plan 13-S6, step 1; L5 normal by default, --lazy stays consultation)", () => {
    it("should open the station in L5 normal mode (ordered pin queue after first paint) when restore runs without a flag on a TTY", async () => {
      const exitCode = await main(["node", "h2a", "restore"]);

      expect(exitCode).toBe(0);
      expect(restoreStation).toHaveBeenCalledTimes(1);
      expect(restoreStation).toHaveBeenCalledWith({});
      expect(restoreLayout).not.toHaveBeenCalled();
    });

    it("should keep safe consultation mode (lazy: true) for restore --lazy", async () => {
      const exitCode = await main(["node", "h2a", "restore", "--lazy"]);

      expect(exitCode).toBe(0);
      expect(restoreStation).toHaveBeenCalledTimes(1);
      expect(restoreStation).toHaveBeenCalledWith({ lazy: true });
      expect(restoreLayout).not.toHaveBeenCalled();
    });

    it("should keep the historical restore under --windows, ledger and exit code included", async () => {
      restoreLayout.mockReturnValue({
        windows: [],
        total: 0,
        dropped: 0,
        ledger: [],
        exitCode: 3,
        registryConflicts: [],
      });

      const exitCode = await main(["node", "h2a", "restore", "--windows"]);

      expect(restoreLayout).toHaveBeenCalledTimes(1);
      expect(restoreStation).not.toHaveBeenCalled();
      expect(exitCode).toBe(3);
      expect(process.exitCode).toBe(3);
    });

    it("should accept --station as an alias opening L5 normal mode (lazy only with --lazy)", async () => {
      const exitCode = await main(["node", "h2a", "restore", "--station"]);

      expect(exitCode).toBe(0);
      expect(restoreStation).toHaveBeenCalledTimes(1);
      expect(restoreStation).toHaveBeenCalledWith({});
      expect(restoreLayout).not.toHaveBeenCalled();
    });

    it("should accept --station next to --windows without effect", async () => {
      const exitCode = await main(["node", "h2a", "restore", "--windows", "--station"]);

      expect(exitCode).toBe(0);
      expect(restoreLayout).toHaveBeenCalledTimes(1);
      expect(restoreStation).not.toHaveBeenCalled();
    });

    it("should print the plan preview and open neither a station nor a window with --dry-run", async () => {
      const exitCode = await main(["node", "h2a", "restore", "--dry-run"]);

      expect(exitCode).toBe(0);
      expect(restoreLayout).toHaveBeenCalledTimes(1);
      expect(restoreLayout).toHaveBeenCalledWith({ dryRun: true });
      expect(restoreStation).not.toHaveBeenCalled();
    });

    it("should reach the station in L5 normal mode without central MCP preparation when stdin is not a TTY (S6 B-1)", async () => {
      const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
      Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: false });
      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
      try {
        const exitCode = await main(["node", "h2a", "restore"]);

        expect(exitCode).toBe(0);
        expect(restoreStation).toHaveBeenCalledTimes(1);
        expect(restoreStation).toHaveBeenCalledWith({});
        expect(prepareCentralMcpForRestore).not.toHaveBeenCalled();
      } finally {
        if (stdinTty) Object.defineProperty(process.stdin, "isTTY", stdinTty);
        else Reflect.deleteProperty(process.stdin, "isTTY");
        if (stdoutTty) Object.defineProperty(process.stdout, "isTTY", stdoutTty);
        else Reflect.deleteProperty(process.stdout, "isTTY");
      }
    });

  });

  describe("WP6 — remote fan-out (--count N)", () => {
    it("--count N creates N sessions, each on its OWN workspace (distinct subPath), and never auto-attaches", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      let wsN = 0;
      createWorkspace.mockImplementation(async () => ({
        id: `ws-${++wsN}`,
        createdAt: "now",
      }));
      let sessN = 0;
      createRemoteSession.mockImplementation(async () => ({
        id: `sess-${++sessN}`,
      }));

      const exitCode = await main([
        "node",
        "remote",
        "codex",
        "--remote",
        "http://localhost:8080",
        "--count",
        "3",
        "--name",
        "fleet",
      ]);

      expect(exitCode).toBe(0);
      // One workspace per member → N distinct subPaths on the shared RWX volume.
      expect(createWorkspace).toHaveBeenCalledTimes(3);
      expect(createWorkspace.mock.calls.map((c) => c[1].displayName)).toEqual([
        "fleet-1",
        "fleet-2",
        "fleet-3",
      ]);
      expect(createRemoteSession).toHaveBeenCalledTimes(3);
      // Each session is bound to its own server-assigned workspaceId.
      const wsIds = createRemoteSession.mock.calls.map((c) => c[1].workspaceId);
      expect(new Set(wsIds).size).toBe(3);
      expect(
        createRemoteSession.mock.calls.map((c) => c[1].displayName),
      ).toEqual(["fleet-1", "fleet-2", "fleet-3"]);
      // A fleet is never auto-attached (no single terminal to take over).
      expect(attach).not.toHaveBeenCalled();
    });

    it("--count 1 is the unchanged single-session path (no workspace fan-out, attaches)", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      const exitCode = await main([
        "node",
        "remote",
        "codex",
        "--remote",
        "http://localhost:8080",
        "--count",
        "1",
      ]);

      expect(exitCode).toBe(0);
      expect(createWorkspace).not.toHaveBeenCalled();
      expect(createRemoteSession).toHaveBeenCalledTimes(1);
      expect(attach).toHaveBeenCalledTimes(1);
    });

    it("--count > 1 is rejected without a remote (it is a REMOTE fan-out)", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      run.mockResolvedValue({
        sessionId: "sess-local",
        port: 1,
        exit: Promise.resolve({ exitCode: 0 }),
      });
      const exitCode = await main([
        "node",
        "remote",
        "codex",
        "--local",
        "--count",
        "2",
      ]);

      expect(exitCode).toBe(1);
      expect(run).not.toHaveBeenCalled();
      const err = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
      expect(err).toContain("REMOTE fan-out");
    });

    it("--count > 1 cannot combine with --resume (fresh convs on distinct workspaces)", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      const exitCode = await main([
        "node",
        "remote",
        "codex",
        "--remote",
        "http://localhost:8080",
        "--count",
        "2",
        "--resume",
        "conv-x",
      ]);

      expect(exitCode).toBe(1);
      expect(createRemoteSession).not.toHaveBeenCalled();
      const err = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
      expect(err).toContain("--count > 1 cannot combine with -r/--resume");
    });

    it("--count > 1 cannot combine with --sync", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      const exitCode = await main([
        "node",
        "remote",
        "codex",
        "--remote",
        "http://localhost:8080",
        "--count",
        "2",
        "--sync",
      ]);

      expect(exitCode).toBe(1);
      expect(createRemoteSession).not.toHaveBeenCalled();
      const err = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
      expect(err).toContain("--count > 1 cannot combine with --sync");
    });

    it("a single failed member sets exit 1 but still creates the rest", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      let wsN = 0;
      createWorkspace.mockImplementation(async () => ({
        id: `ws-${++wsN}`,
        createdAt: "now",
      }));
      let sessN = 0;
      createRemoteSession.mockImplementation(async () => {
        sessN += 1;
        if (sessN === 2) throw new Error("control-plane 503");
        return { id: `sess-${sessN}` };
      });

      const exitCode = await main([
        "node",
        "remote",
        "codex",
        "--remote",
        "http://localhost:8080",
        "--count",
        "3",
        "--name",
        "fleet",
      ]);

      expect(exitCode).toBe(1);
      expect(createRemoteSession).toHaveBeenCalledTimes(3);
      const out = stdoutWrite.mock.calls.map((c) => String(c[0])).join("");
      expect(out).toContain("FAILED");
    });
  });

  it("accepts --target on remote profile commands and forwards it to session creation", async () => {
    const exitCode = await main([
      "node",
      "remote",
      "codex",
      "--remote",
      "http://localhost:8080",
      "--target",
      "scaleway-kapsule",
    ]);

    expect(exitCode).toBe(0);
    expect(createRemoteSession).toHaveBeenCalledWith(
      "http://localhost:8080",
      expect.objectContaining({
        profile: "codex",
        target: "scaleway-kapsule",
      }),
    );
  });

  it("forwards wrapped profile args when running remote", async () => {
    const exitCode = await main([
      "node",
      "remote",
      "codex",
      "--remote",
      "http://localhost:8080",
      "config",
      "install",
    ]);

    expect(exitCode).toBe(0);
    expect(createRemoteSession).toHaveBeenCalledWith(
      "http://localhost:8080",
      expect.objectContaining({
        profile: "codex",
        startupArgs: ["config", "install"],
      }),
    );
  });

  it("refreshes remote credentials for an explicit profile", async () => {
    const exitCode = await main([
      "node",
      "remote",
      "refresh",
      "http://localhost:8080",
      "sess-refresh",
      "--profile",
      "codex",
    ]);

    expect(exitCode).toBe(0);
    expect(ensureProfileAuthFresh).toHaveBeenCalledWith("codex");
    expect(collectProfileAuth).toHaveBeenCalledWith("codex");
    expect(refreshRemoteSession).toHaveBeenCalledWith(
      "http://localhost:8080",
      "sess-refresh",
      { ".codex/auth.json": "BASE64" },
      expect.any(Function),
      undefined,
    );
  });

  it("derives profile from remote session when --profile is omitted", async () => {
    getRemoteSession.mockResolvedValue({
      session: { profile: "claude" },
    });
    const exitCode = await main([
      "node",
      "remote",
      "refresh",
      "http://localhost:8080",
      "sess-refresh",
    ]);

    expect(exitCode).toBe(0);
    expect(getRemoteSession).toHaveBeenCalledWith(
      "http://localhost:8080",
      "sess-refresh",
    );
    expect(refreshRemoteSession).toHaveBeenCalledWith(
      "http://localhost:8080",
      "sess-refresh",
      { ".codex/auth.json": "BASE64" },
      expect.any(Function),
      undefined,
    );
  });

  it("stores default remote from config set", async () => {
    setDefaultRemote.mockReturnValue("http://localhost:8080");
    const exitCode = await main([
      "node",
      "remote",
      "config",
      "set",
      "http://localhost:8080",
    ]);

    expect(exitCode).toBe(0);
    expect(setDefaultRemote).toHaveBeenCalledWith("http://localhost:8080");
    expect(ensureManagedTmuxProfile).toHaveBeenCalledWith("remote");
  });

  it("stores a bearer token from config token", async () => {
    const exitCode = await main([
      "node",
      "remote",
      "config",
      "token",
      "tok-123",
    ]);

    expect(exitCode).toBe(0);
    expect(setToken).toHaveBeenCalledWith("tok-123");
  });

  it("aliases h2a install to set default remote", async () => {
    setDefaultRemote.mockReturnValue("http://localhost:8080");
    const exitCode = await main([
      "node",
      "remote",
      "install",
      "http://localhost:8080",
    ]);

    expect(exitCode).toBe(0);
    expect(setDefaultRemote).toHaveBeenCalledWith("http://localhost:8080");
    expect(ensureManagedTmuxProfile).toHaveBeenCalledWith("remote");
  });

  it("shows default remote when configured", async () => {
    getDefaultRemote.mockReturnValue("http://localhost:8080");
    const exitCode = await main(["node", "remote", "config", "show"]);

    expect(exitCode).toBe(0);
    expect(stdoutWrite).toHaveBeenCalledWith("http://localhost:8080\n");
  });

  it("clears default remote", async () => {
    const exitCode = await main(["node", "remote", "config", "clear"]);

    expect(exitCode).toBe(0);
    expect(clearDefaultRemote).toHaveBeenCalled();
    expect(stderrWrite).toHaveBeenCalledWith(
      "[h2a] cleared default remote\n",
    );
  });

  it("uses configured default remote for refresh when URL is omitted", async () => {
    getDefaultRemote.mockReturnValue("http://localhost:8080");
    const exitCode = await main(["node", "remote", "refresh", "sess-refresh"]);

    expect(exitCode).toBe(0);
    expect(refreshRemoteSession).toHaveBeenCalledWith(
      "http://localhost:8080",
      "sess-refresh",
      { ".codex/auth.json": "BASE64" },
      expect.any(Function),
      undefined,
    );
  });

  it("R3: hard refresh calls ensureConnected before refreshing", async () => {
    // Regression guard: after a control-plane rollout or laptop sleep the tunnel
    // is stale; ensureConnected must be called on the hard path too (not just
    // --soft / --all / --watch).
    const callOrder: string[] = [];
    ensureConnected.mockImplementation(async () => {
      callOrder.push("ensureConnected");
    });
    refreshRemoteSession.mockImplementation(async () => {
      callOrder.push("refreshRemoteSession");
      return { accepted: true, sessionId: "sess-refresh" };
    });

    const exitCode = await main([
      "node",
      "remote",
      "refresh",
      "http://localhost:8080",
      "sess-refresh",
    ]);

    expect(exitCode).toBe(0);
    expect(ensureConnected).toHaveBeenCalledWith("http://localhost:8080");
    expect(callOrder).toEqual(["ensureConnected", "refreshRemoteSession"]);
  });

  it("uses configured default remote for attach when URL is omitted", async () => {
    getDefaultRemote.mockReturnValue("http://localhost:8080");
    const exitCode = await main(["node", "remote", "attach", "sess-attach"]);

    expect(exitCode).toBe(0);
    expect(attach).toHaveBeenCalledWith({
      baseUrl: "http://localhost:8080",
      sessionId: "sess-attach",
    });
  });

  it("attach routes a `h2a run` session to LOCAL via the registry when a live tmux miss would otherwise hit a Pod", async () => {
    // Repro of the reported bug: `run --name h2a` enrolls a kind:"local-tmux"
    // registry record, but a transient `tmux list-sessions` miss (findLocalSession
    // → undefined) made attach fall through to the remote/Pod branch → kubectl exec
    // session-h2a (NotFound). The registry record must keep attach LOCAL.
    getDefaultRemote.mockReturnValue("http://localhost:8080");
    findLocalSession.mockReturnValue(undefined); // tmux transiently doesn't list it
    const regPath = REGISTRY_PATH; // dirname(resolveConfigPath()) + registry.json
    writeFileSync(
      regPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: "h2a",
            tool: "claude",
            kind: "local-tmux",
            cwd: "/home/u/src/a2a-cli",
            label: "h2a",
            tmuxSession: "remote-h2a",
            enrolledAt: new Date().toISOString(),
            lastSeenAt: new Date().toISOString(),
            source: "run",
          },
        ],
      }),
      "utf8",
    );
    try {
      const exitCode = await main(["node", "remote", "attach", "h2a"]);
      expect(exitCode).toBe(0);
      expect(attachLocalSession).toHaveBeenCalledWith("remote-h2a");
      expect(attach).not.toHaveBeenCalled();
    } finally {
      rmSync(regPath, { force: true });
    }
  });

  it("refuses a bare slug shared by canonical and legacy tmux sessions", async () => {
    resolveLocalSession.mockReturnValue({
      kind: "ambiguous",
      sessions: [
        { name: "h2a-proj", slug: "proj" },
        { name: "remote-proj", slug: "proj" },
      ],
    });

    const exitCode = await main(["node", "remote", "attach", "proj"]);

    expect(exitCode).toBe(1);
    expect(attachLocalSession).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
    const err = stderrWrite.mock.calls.map((call) => String(call[0])).join("");
    expect(err).toContain("h2a attach h2a-proj");
    expect(err).toContain("h2a attach remote-proj");
  });

  it("classifies a detached resume as background", async () => {
    const exitCode = await main([
      "node",
      "remote",
      "resume",
      "h2a-proj",
      "--claude",
      "conv-1",
    ]);

    expect(exitCode).toBe(0);
    expect(startLocalSession).toHaveBeenCalledWith(
      "claude",
      expect.any(String),
      process.cwd(),
      expect.any(Array),
      "proj",
      undefined,
      { attachedTerminal: true, sessionClass: "background", refuseExisting: true },
    );
  });

  it("classifies a resume with no human terminal evidence as background", async () => {
    const exitCode = await main([
      "node",
      "remote",
      "resume",
      "proj",
      "--claude",
      "conv-1",
      "--attach",
    ]);

    expect(exitCode).toBe(0);
    expect(startLocalSession).toHaveBeenCalledWith(
      "claude",
      expect.any(String),
      process.cwd(),
      expect.any(Array),
      "proj",
      undefined,
      { attachedTerminal: true, sessionClass: "background", refuseExisting: true },
    );
  });

  it("classifies a resume to a real human tty as human", async () => {
    const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    try {
      const exitCode = await main([
        "node",
        "remote",
        "resume",
        "proj",
        "--claude",
        "conv-1",
        "--attach",
      ]);

      expect(exitCode).toBe(0);
      expect(startLocalSession).toHaveBeenCalledWith(
        "claude",
        expect.any(String),
        process.cwd(),
        expect.any(Array),
        "proj",
        undefined,
        { attachedTerminal: true, sessionClass: "human", refuseExisting: true },
      );
    } finally {
      if (stdinTty) Object.defineProperty(process.stdin, "isTTY", stdinTty);
      else Reflect.deleteProperty(process.stdin, "isTTY");
      if (stdoutTty) Object.defineProperty(process.stdout, "isTTY", stdoutTty);
      else Reflect.deleteProperty(process.stdout, "isTTY");
    }
  });

  it("classifies a tty resume without --attach as background (D2: a tty is not human intent)", async () => {
    const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const inherited = process.env.H2A_SESSION_CLASS;
    delete process.env.H2A_SESSION_CLASS;
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    try {
      const exitCode = await main([
        "node",
        "remote",
        "resume",
        "proj",
        "--claude",
        "conv-1",
      ]);
      expect(exitCode).toBe(0);
      expect(startLocalSession).toHaveBeenCalledWith(
        "claude",
        expect.any(String),
        process.cwd(),
        expect.any(Array),
        "proj",
        undefined,
        { attachedTerminal: true, sessionClass: "background", refuseExisting: true, refreshDisplayEnv: true },
      );
      const err = stderrWrite.mock.calls.map((call) => String(call[0])).join("");
      expect(err).toContain("h2a resume proj --attach");
      expect(err).toContain("cannot approve trust");
    } finally {
      if (stdinTty) Object.defineProperty(process.stdin, "isTTY", stdinTty);
      else Reflect.deleteProperty(process.stdin, "isTTY");
      if (stdoutTty) Object.defineProperty(process.stdout, "isTTY", stdoutTty);
      else Reflect.deleteProperty(process.stdout, "isTTY");
      if (inherited === undefined) delete process.env.H2A_SESSION_CLASS;
      else process.env.H2A_SESSION_CLASS = inherited;
    }
  });

  it("keeps a tty resume background when the caller session is background", async () => {
    const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const inherited = process.env.H2A_SESSION_CLASS;
    process.env.H2A_SESSION_CLASS = "background";
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    try {
      const exitCode = await main([
        "node",
        "remote",
        "resume",
        "proj",
        "--claude",
        "conv-1",
        "--attach",
      ]);
      expect(exitCode).toBe(0);
      expect(startLocalSession).toHaveBeenCalledWith(
        "claude",
        expect.any(String),
        process.cwd(),
        expect.any(Array),
        "proj",
        undefined,
        { attachedTerminal: true, sessionClass: "background", refuseExisting: true },
      );
    } finally {
      if (stdinTty) Object.defineProperty(process.stdin, "isTTY", stdinTty);
      else Reflect.deleteProperty(process.stdin, "isTTY");
      if (stdoutTty) Object.defineProperty(process.stdout, "isTTY", stdoutTty);
      else Reflect.deleteProperty(process.stdout, "isTTY");
      if (inherited === undefined) delete process.env.H2A_SESSION_CLASS;
      else process.env.H2A_SESSION_CLASS = inherited;
    }
  });

  it.each([
    { profile: "claude", flag: "--claude", attachFlag: false },
    { profile: "claude", flag: "--claude", attachFlag: true },
    { profile: "codex", flag: "--codex", attachFlag: false },
    { profile: "codex", flag: "--codex", attachFlag: true },
  ])(
    "keeps a $profile tty resume background when the caller is background (attach=$attachFlag)",
    async ({ profile, flag, attachFlag }) => {
      const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
      const inherited = process.env.H2A_SESSION_CLASS;
      process.env.H2A_SESSION_CLASS = "background";
      Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
      try {
        const argv = ["node", "remote", "resume", "proj", flag, "conv-1"];
        if (attachFlag) argv.push("--attach");
        const exitCode = await main(argv);
        expect(exitCode).toBe(0);
        expect(startLocalSession).toHaveBeenCalledWith(
          profile,
          expect.any(String),
          process.cwd(),
          expect.any(Array),
          "proj",
          undefined,
          { attachedTerminal: true, sessionClass: "background", refuseExisting: true },
        );
      } finally {
        if (stdinTty) Object.defineProperty(process.stdin, "isTTY", stdinTty);
        else Reflect.deleteProperty(process.stdin, "isTTY");
        if (stdoutTty) Object.defineProperty(process.stdout, "isTTY", stdoutTty);
        else Reflect.deleteProperty(process.stdout, "isTTY");
        if (inherited === undefined) delete process.env.H2A_SESSION_CLASS;
        else process.env.H2A_SESSION_CLASS = inherited;
      }
    },
  );

  it("stops a registry-only local tmux session without falling through remotely", async () => {
    getDefaultRemote.mockReturnValue("http://localhost:8080");
    const regPath = REGISTRY_PATH;
    writeFileSync(
      regPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: "registry-only",
            tool: "claude",
            kind: "local-tmux",
            cwd: "/repo",
            tmuxSession: "h2a-registry-only",
            enrolledAt: new Date().toISOString(),
            lastSeenAt: new Date().toISOString(),
            source: "run",
          },
        ],
      }),
      "utf8",
    );
    try {
      const exitCode = await main(["node", "remote", "stop", "registry-only"]);

      expect(exitCode).toBe(0);
      expect(killLocalSession).toHaveBeenCalledWith("h2a-registry-only");
      expect(stopRemoteSession).not.toHaveBeenCalled();
      const updated = JSON.parse(readFileSync(regPath, "utf8")) as {
        entries: Array<{ id: string; restorePolicy?: string; restorePolicyUpdatedAt?: string }>;
      };
      expect(updated.entries[0]?.restorePolicy).toBe("manual");
      expect(typeof updated.entries[0]?.restorePolicyUpdatedAt).toBe("string");
    } finally {
      rmSync(regPath, { force: true });
    }
  });

  it("refuses an ambiguous local stop instead of stopping a remote session", async () => {
    resolveLocalSession.mockReturnValue({
      kind: "ambiguous",
      sessions: [
        { name: "h2a-proj", slug: "proj" },
        { name: "remote-proj", slug: "proj" },
      ],
    });

    const exitCode = await main(["node", "remote", "stop", "proj"]);

    expect(exitCode).toBe(1);
    expect(stopRemoteSession).not.toHaveBeenCalled();
    const err = stderrWrite.mock.calls.map((call) => String(call[0])).join("");
    expect(err).toContain("h2a stop h2a-proj");
    expect(err).toContain("h2a stop remote-proj");
  });

  it("jobs attach honors the registry's exact legacy tmux session name", async () => {
    const regPath = REGISTRY_PATH;
    writeFileSync(
      regPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: "job-1",
            tool: "claude",
            kind: "local-tmux",
            cwd: "/repo",
            tmuxSession: "remote-job-1",
            enrolledAt: new Date().toISOString(),
            lastSeenAt: new Date().toISOString(),
            source: "run",
            role: "job",
            jobState: "running",
          },
        ],
      }),
      "utf8",
    );
    resolveLocalSession.mockReturnValue({
      kind: "found",
      session: { name: "remote-job-1", slug: "job-1" },
    });
    try {
      const exitCode = await main(["node", "remote", "jobs", "attach", "job-1"]);

      expect(exitCode).toBe(0);
      expect(resolveLocalSession).toHaveBeenCalledWith("remote-job-1");
      expect(attachLocalSession).toHaveBeenCalledWith("remote-job-1");
    } finally {
      rmSync(regPath, { force: true });
    }
  });

  it("jobs logs accepts an exact managed tmux name without a job registry row", async () => {
    resolveLocalSession.mockReturnValue({
      kind: "found",
      session: { name: "h2a-proj", slug: "proj" },
    });
    capturePane.mockReturnValue("pane output\n");

    const exitCode = await main(["node", "remote", "jobs", "logs", "h2a-proj"]);

    expect(exitCode).toBe(0);
    expect(capturePane).toHaveBeenCalledWith("h2a-proj");
    expect(stdoutWrite).toHaveBeenCalledWith("pane output\n");
  });

  it("jobs logs refuses a dual-prefix bare slug with exact retry choices", async () => {
    resolveLocalSession.mockReturnValue({
      kind: "ambiguous",
      sessions: [
        { name: "h2a-proj", slug: "proj" },
        { name: "remote-proj", slug: "proj" },
      ],
    });

    const exitCode = await main(["node", "remote", "jobs", "logs", "proj"]);

    expect(exitCode).toBe(1);
    const err = stderrWrite.mock.calls.map((call) => String(call[0])).join("");
    expect(err).toContain("h2a jobs logs h2a-proj");
    expect(err).toContain("h2a jobs logs remote-proj");
  });

  it("auth status --all reports every profile", async () => {
    const exitCode = await main(["node", "remote", "auth", "status", "--all"]);

    expect(exitCode).toBe(0);
    const out = stdoutWrite.mock.calls.map((c) => String(c[0])).join("");
    expect(out).toContain("profile: codex");
    expect(out).toContain("profile: claude");
    expect(out).toContain("profile: agy");
  });

  it("auth login on a profile without a scripted login prints guidance", async () => {
    const exitCode = await main(["node", "remote", "auth", "login", "agy"]);

    expect(exitCode).toBe(0);
    const err = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
    expect(err).toContain("no scripted login");
  });

  it("auth push --all merges every local profile's creds into one refresh", async () => {
    getDefaultRemote.mockReturnValue("http://localhost:8080");
    const exitCode = await main([
      "node",
      "remote",
      "auth",
      "push",
      "sess-push",
      "--all",
    ]);

    expect(exitCode).toBe(0);
    expect(refreshRemoteSession).toHaveBeenCalledWith(
      "http://localhost:8080",
      "sess-push",
      { ".codex/auth.json": "BASE64" },
    );
  });

  it("workspace link creates a workspace and writes the marker", async () => {
    getDefaultRemote.mockReturnValue("http://localhost:8080");
    const exitCode = await main(["node", "remote", "workspace", "link"]);

    expect(exitCode).toBe(0);
    expect(createWorkspace).toHaveBeenCalledWith("http://localhost:8080", {});
    expect(writeWorkspaceMarker).toHaveBeenCalledWith(expect.any(String), {
      remote: "http://localhost:8080",
      workspaceId: "ws-new",
    });
  });

  it("workspace link is idempotent when already mapped", async () => {
    getDefaultRemote.mockReturnValue("http://localhost:8080");
    readWorkspaceMarker.mockReturnValue({
      remote: "http://localhost:8080",
      workspaceId: "ws-existing",
    });
    const exitCode = await main(["node", "remote", "workspace", "link"]);

    expect(exitCode).toBe(0);
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it("workspace list calls the API and prints rows", async () => {
    getDefaultRemote.mockReturnValue("http://localhost:8080");
    listWorkspaces.mockResolvedValue([
      { id: "ws-1", createdAt: "t1", displayName: "proj" },
    ]);
    const exitCode = await main(["node", "remote", "workspace", "list"]);

    expect(exitCode).toBe(0);
    expect(listWorkspaces).toHaveBeenCalledWith("http://localhost:8080");
    const out = stdoutWrite.mock.calls.map((c) => String(c[0])).join("");
    expect(out).toContain("ws-1");
  });

  it("auto-binds a profile session to the mapped workspace", async () => {
    getDefaultRemote.mockReturnValue("http://localhost:8080");
    readWorkspaceMarker.mockReturnValue({
      remote: "http://localhost:8080",
      workspaceId: "ws-mapped",
    });
    const exitCode = await main(["node", "remote", "codex"]);

    expect(exitCode).toBe(0);
    expect(createRemoteSession).toHaveBeenCalledWith(
      "http://localhost:8080",
      expect.objectContaining({ profile: "codex", workspaceId: "ws-mapped" }),
    );
  });

  it("--no-workspace ignores the mapping", async () => {
    getDefaultRemote.mockReturnValue("http://localhost:8080");
    readWorkspaceMarker.mockReturnValue({
      remote: "http://localhost:8080",
      workspaceId: "ws-mapped",
    });
    const exitCode = await main(["node", "remote", "codex", "--no-workspace"]);

    expect(exitCode).toBe(0);
    expect(createRemoteSession).toHaveBeenCalledWith(
      "http://localhost:8080",
      expect.not.objectContaining({ workspaceId: expect.anything() }),
    );
  });

  describe("refresh --soft --all", () => {
    const sessions = [
      { id: "s1", profile: "codex", target: "k3s", createdAt: "now" },
      { id: "s2", profile: "claude", target: "k3s", createdAt: "now" },
      { id: "s3", profile: "codex", target: "k3s", createdAt: "now" },
    ];

    it("soft-refreshes every live session (gated) and recaps ok/unchanged", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      listRemoteSessions.mockResolvedValue(sessions.slice(0, 2));
      softRefreshSession
        .mockResolvedValueOnce({
          changed: true,
          hash: "h1",
          filesPushed: [],
          secretKeysPatched: [],
          convId: "c1",
          respawned: true,
        })
        .mockResolvedValueOnce({
          changed: false,
          hash: "h2",
          filesPushed: [],
          secretKeysPatched: [],
          convId: undefined,
          respawned: false,
        });

      const exitCode = await main([
        "node",
        "remote",
        "refresh",
        "--soft",
        "--all",
      ]);

      expect(exitCode).toBe(0);
      expect(listRemoteSessions).toHaveBeenCalledWith("http://localhost:8080");
      expect(softRefreshSession).toHaveBeenCalledTimes(2);
      expect(softRefreshSession).toHaveBeenNthCalledWith(1, "s1", "codex", {
        skipIfUnchanged: true,
      });
      expect(softRefreshSession).toHaveBeenNthCalledWith(2, "s2", "claude", {
        skipIfUnchanged: true,
      });
      const out = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
      expect(out).toContain("s1 (codex) ok");
      expect(out).toContain("s2 (claude) unchanged");
    });

    it("continues past per-session failures and exits 1 when any failed", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      listRemoteSessions.mockResolvedValue(sessions);
      softRefreshSession.mockImplementation(async (sessionId: string) => {
        if (sessionId === "s2") throw new Error("pod gone");
        return {
          changed: true,
          hash: `h-${sessionId}`,
          filesPushed: [],
          secretKeysPatched: [],
          convId: undefined,
          respawned: true,
        };
      });

      const exitCode = await main([
        "node",
        "remote",
        "refresh",
        "--soft",
        "--all",
      ]);

      expect(exitCode).toBe(1);
      expect(softRefreshSession).toHaveBeenCalledTimes(3); // s2 failure didn't stop s3
      const out = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
      expect(out).toContain("s2 (claude) failed — pod gone");
      expect(out).toContain("s3 (codex) ok");
      expect(out).toContain("1 failed");
    });

    it("degrades a failing auth preflight to a warning and still pushes", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      listRemoteSessions.mockResolvedValue(sessions.slice(0, 2));
      ensureProfileAuthFresh.mockRejectedValue(
        new Error("status check timed out"),
      );
      softRefreshSession.mockResolvedValue({
        changed: true,
        hash: "h",
        filesPushed: [],
        secretKeysPatched: [],
        convId: undefined,
        respawned: true,
      });

      const exitCode = await main([
        "node",
        "remote",
        "refresh",
        "--soft",
        "--all",
      ]);

      expect(exitCode).toBe(0);
      expect(softRefreshSession).toHaveBeenCalledTimes(2);
      const out = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
      expect(out).toContain("auth preflight failed");
      expect(out).toContain("pushing current creds anyway");
      expect(out).toContain("0 failed");
    });

    it("--all rejects an explicit session id", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      await expect(
        main(["node", "remote", "refresh", "sess-1", "--all"]),
      ).rejects.toThrow(/--all refreshes every live session/);
      expect(softRefreshSession).not.toHaveBeenCalled();
    });

    it("feeds the previous pass hash back into the next pass (watch state)", async () => {
      listRemoteSessions.mockResolvedValue(sessions.slice(0, 1));
      softRefreshSession.mockResolvedValue({
        changed: true,
        hash: "h1",
        filesPushed: [],
        secretKeysPatched: [],
        convId: undefined,
        respawned: true,
      });
      const hashes = new Map<string, string>();

      await softRefreshAllSessions("http://localhost:8080", {}, hashes);
      expect(softRefreshSession).toHaveBeenLastCalledWith("s1", "codex", {
        skipIfUnchanged: true,
      });

      await softRefreshAllSessions("http://localhost:8080", {}, hashes);
      expect(softRefreshSession).toHaveBeenLastCalledWith("s1", "codex", {
        skipIfUnchanged: true,
        previousHash: "h1",
      });
    });
  });

  describe("refresh --watch", () => {
    it("parseWatchMinutes accepts whole minutes >= 1 and rejects the rest", () => {
      expect(parseWatchMinutes("1")).toBe(1);
      expect(parseWatchMinutes("30")).toBe(30);
      for (const bad of ["0", "-5", "1.5", "abc", ""]) {
        expect(() => parseWatchMinutes(bad)).toThrow(/whole number of minutes/);
      }
    });

    it("rejects an invalid --watch value before touching the control-plane", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      await expect(
        main(["node", "remote", "refresh", "--all", "--watch", "0"]),
      ).rejects.toThrow(/--watch needs a whole number of minutes >= 1/);
      expect(listRemoteSessions).not.toHaveBeenCalled();
      expect(softRefreshSession).not.toHaveBeenCalled();
    });

    it("watchRefreshLoop runs passes on the interval and stops cleanly on SIGINT (exit 0)", async () => {
      vi.useFakeTimers();
      try {
        const { EventEmitter } = await import("node:events");
        const signals = new EventEmitter();
        const pass = vi
          .fn<() => Promise<{ failed: number }>>()
          .mockImplementationOnce(async () => ({ failed: 0 }))
          .mockImplementationOnce(async () => {
            signals.emit("SIGINT"); // Ctrl-C during the second pass
            return { failed: 1 }; // pass failures never kill the loop
          });

        const loop = watchRefreshLoop(5, pass, signals);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        const code = await loop;

        expect(code).toBe(0);
        expect(pass).toHaveBeenCalledTimes(2);
        expect(signals.listenerCount("SIGINT")).toBe(0); // handler removed
        const out = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
        expect(out).toMatch(/refresh pass — \d{4}-\d{2}-\d{2}T/); // timestamped
        expect(out).toContain("watch stopped (SIGINT)");
      } finally {
        vi.useRealTimers();
      }
    });

    it("conductLoop runs conductor passes on the interval and stops cleanly on SIGINT (exit 0)", async () => {
      vi.useFakeTimers();
      try {
        const { EventEmitter } = await import("node:events");
        const signals = new EventEmitter();
        const pass = vi
          .fn<() => Promise<{ started: number; finished: number }>>()
          .mockImplementationOnce(async () => ({ started: 2, finished: 0 }))
          .mockImplementationOnce(async () => {
            signals.emit("SIGINT"); // Ctrl-C during the second pass
            return { started: 1, finished: 1 };
          });

        const loop = conductLoop(5, pass, signals);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        const code = await loop;

        expect(code).toBe(0);
        expect(pass).toHaveBeenCalledTimes(2);
        expect(signals.listenerCount("SIGINT")).toBe(0); // handler removed
        const out = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
        expect(out).toMatch(/conduct pass — \d{4}-\d{2}-\d{2}T/); // timestamped
        expect(out).toContain("2 started, 0 finished"); // pass recap
        expect(out).toContain("conduct stopped (SIGINT)");
      } finally {
        vi.useRealTimers();
      }
    });

    it("conductLoop keeps going when a pass throws (logs, no crash)", async () => {
      vi.useFakeTimers();
      try {
        const { EventEmitter } = await import("node:events");
        const signals = new EventEmitter();
        const pass = vi
          .fn<() => Promise<{ started: number; finished: number }>>()
          .mockImplementationOnce(async () => {
            throw new Error("cluster unreachable");
          })
          .mockImplementationOnce(async () => {
            signals.emit("SIGINT");
            return { started: 0, finished: 0 };
          });

        const loop = conductLoop(2, pass, signals);
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        const code = await loop;

        expect(code).toBe(0);
        expect(pass).toHaveBeenCalledTimes(2);
        const out = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
        expect(out).toContain("conduct pass failed: cluster unreachable");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("relay bridge", () => {
    const bridged = (over: Partial<Record<string, unknown>> = {}) => ({
      sessionId: "sess-1",
      pulled: 0,
      pushed: 0,
      skipped: 0,
      failed: 0,
      scaffolded: false,
      podInstanceDirs: ["claude__remote__sess-1"],
      ...over,
    });

    beforeEach(() => {
      bridgeSession.mockReset();
      bridgeSession.mockResolvedValue(bridged());
    });

    it("relay ping queues an h2a.ping envelope in the requested local root", async () => {
      const root = mkdtempSync(join(SCRATCH_ROOT, "h2a-ping-"));
      try {
        const exitCode = await main([
          "node",
          "h2a",
          "relay",
          "ping",
          "codex:remote:sess-1",
          "--root",
          root,
        ]);

        expect(exitCode).toBe(0);
        const out = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
        expect(out).toContain("relay ping queued for codex:remote:sess-1");
        expect(out).toContain(root);
        const path = out.match(/: (.*env__.*h2a_ping\.json)/)?.[1];
        expect(path).toBeDefined();
        expect(JSON.parse(readFileSync(path!, "utf8")).type).toBe("h2a.ping");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("keeps the legacy nested h2a namespace as an argv alias", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      getRemoteSession.mockResolvedValue({ session: { profile: "claude" } });
      bridgeSession.mockResolvedValue(
        bridged({ pulled: 2, pushed: 1, skipped: 3 }),
      );

      const exitCode = await main([
        "node",
        "h2a",
        "h2a",
        "bridge",
        "sess-1",
      ]);

      expect(exitCode).toBe(0);
      expect(bridgeSession).toHaveBeenCalledTimes(1);
      expect(bridgeSession).toHaveBeenCalledWith("sess-1", {
        profile: "claude",
      });
      expect(listRemoteSessions).not.toHaveBeenCalled();
      const out = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
      expect(out).toContain("pulled=2 pushed=1 skipped=3");
    });

    it("without a sessionId bridges EVERY live session; one failure = exit 1 but the pass continues", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      listRemoteSessions.mockResolvedValue([
        { id: "sess-a", profile: "claude" },
        { id: "sess-b", profile: "codex" },
      ]);
      bridgeSession
        .mockRejectedValueOnce(new Error("pod gone"))
        .mockResolvedValueOnce(bridged({ sessionId: "sess-b", pushed: 1 }));

      const exitCode = await main(["node", "h2a", "relay", "bridge"]);

      expect(exitCode).toBe(1);
      expect(bridgeSession).toHaveBeenCalledTimes(2);
      expect(bridgeSession).toHaveBeenNthCalledWith(1, "sess-a", {
        profile: "claude",
      });
      expect(bridgeSession).toHaveBeenNthCalledWith(2, "sess-b", {
        profile: "codex",
      });
      const out = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
      expect(out).toContain("relay bridge sess-a failed: pod gone");
      expect(out).toContain("relay bridge sess-b (codex) pulled=0 pushed=1");
    });

    it("no live sessions = clean no-op (exit 0)", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      listRemoteSessions.mockResolvedValue([]);

      const exitCode = await main(["node", "h2a", "relay", "bridge"]);

      expect(exitCode).toBe(0);
      expect(bridgeSession).not.toHaveBeenCalled();
      const out = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
      expect(out).toContain("no live remote sessions to bridge");
    });

    it("rejects an invalid --watch value before touching anything", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      await expect(
        main(["node", "h2a", "relay", "bridge", "--watch", "0.5"]),
      ).rejects.toThrow(/--watch needs a whole number of minutes >= 1/);
      expect(listRemoteSessions).not.toHaveBeenCalled();
      expect(bridgeSession).not.toHaveBeenCalled();
    });

    it("per-file failures inside an otherwise-ok bridge set exit 1", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      getRemoteSession.mockResolvedValue({ session: { profile: "codex" } });
      bridgeSession.mockResolvedValue(bridged({ pulled: 1, failed: 2 }));

      const exitCode = await main([
        "node",
        "h2a",
        "relay",
        "bridge",
        "sess-1",
      ]);

      expect(exitCode).toBe(1);
      const out = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
      expect(out).toContain("failed=2");
    });
  });

  describe("remote rename", () => {
    it("calls renameRemoteSession with the resolved url and new name", async () => {
      getDefaultRemote.mockReturnValue("http://localhost:8080");
      const exitCode = await main([
        "node",
        "remote",
        "rename",
        "sess-abc",
        "mynewname",
      ]);
      expect(exitCode).toBe(0);
      expect(renameRemoteSession).toHaveBeenCalledWith(
        "http://localhost:8080",
        "sess-abc",
        "mynewname",
      );
    });
  });

  describe("L1 — h2a layout open / close / ls", () => {
    it("ls --json keeps the shape cluster-mesh reads to import portfolios", async () => {
      const id = "01JZZZZZZZZZZZZZZZZZZZZZZZ";
      getLayoutConfig.mockReturnValue({
        ...getLayoutConfig(),
        groups: [
          { id, title: "P1 · Tools", projects: ["h2a", "track"], permanent: true },
          { title: "Closed", open: false },
        ],
      } as never);
      let out = "";
      const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        out += String(chunk);
        return true;
      });
      try {
        expect(await main(["node", "h2a", "layout", "ls", "--json"])).toBe(0);
      } finally {
        write.mockRestore();
      }
      expect(JSON.parse(out)).toEqual({
        kind: "h2a.layout.portfolios",
        groups: [
          { key: expect.any(String), id, title: "P1 · Tools", open: true, permanent: true, remote: false, projects: ["h2a", "track"] },
          { key: expect.any(String), title: "Closed", open: false, permanent: false, remote: false, projects: [] },
        ],
      });
    });

    it("opens and closes a portfolio via CLI and persists via setLayoutGroupOpen", async () => {
      setLayoutGroupOpen.mockReturnValue({
        found: true,
        changed: true,
        group: { title: "portfolio 4", open: false },
      });
      const closeCode = await main(["node", "h2a", "layout", "close", "portfolio 4"]);
      expect(closeCode).toBe(0);
      expect(setLayoutGroupOpen).toHaveBeenCalledWith("portfolio 4", false);

      setLayoutGroupOpen.mockReturnValue({
        found: true,
        changed: true,
        group: { title: "portfolio 4", open: true },
      });
      const openCode = await main(["node", "h2a", "layout", "open", "portfolio 4"]);
      expect(openCode).toBe(0);
      expect(setLayoutGroupOpen).toHaveBeenCalledWith("portfolio 4", true);

      setLayoutGroupOpen.mockReturnValue({ found: false, changed: false });
      const missingCode = await main(["node", "h2a", "layout", "open", "nope"]);
      expect(missingCode).toBe(1);
      process.exitCode = undefined;
    });
  });
});
