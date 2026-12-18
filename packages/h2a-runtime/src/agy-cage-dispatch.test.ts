import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGY_CAGE_BACKEND } from "./agy-cage-policy.js";

const fake = vi.hoisted(() => ({
  hostCommand: vi.fn(),
  central: vi.fn(),
  sidecar: vi.fn(),
  pid: vi.fn(),
  stop: vi.fn(),
  complete: vi.fn(),
  operatorFile: { kind: "missing", detail: "policy file is missing" } as
    | { kind: "file"; text: string }
    | { kind: "missing"; detail: string }
    | { kind: "untrusted"; rule: 1 | 2 | 3 | 4 | 5; detail: string },
}));

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: (path: Parameters<typeof fs.readFileSync>[0], ...args: unknown[]) =>
      path === 0 ? "build witness" : (fs.readFileSync as (...a: unknown[]) => unknown)(path, ...args),
  };
});
vi.mock("./central-mcp.js", () => ({ prepareCentralMcpForLaunch: fake.central }));
vi.mock("./onboarding-core.js", async (original) => ({
  ...(await original<object>()),
  inspectAgyAgentsSliceSync: () => ({ ok: true }),
  withAgyStartQueueSync: (start: () => { result: unknown }) => start().result,
}));
vi.mock("./cli-upgrade-policy-file.js", async (original) => ({
  ...(await original<object>()),
  readProtectedOperatorFile: () => fake.operatorFile,
}));
vi.mock("./launch-guard.js", () => ({ startLaunchGuard: () => ({ stop: fake.stop, complete: fake.complete }) }));
vi.mock("./registry.js", async (original) => ({ ...(await original<object>()), enrollFromRun: vi.fn() }));
vi.mock("./tmux.js", async (original) => {
  const actual = await original<typeof import("./tmux.js")>();
  return {
    ...actual,
    tmuxAvailable: () => true,
    existingLocalSessionSlugs: () => [],
    ensureManagedTmuxProfile: () => {},
    startH2aWindowVerified: fake.sidecar,
    localSessionPanePid: () => process.pid,
    localSessionPresent: () => true,
    paneWorkerPid: () => undefined,
    killLocalSession: fake.stop,
    ownedTmuxSessionsLeftToStop: <T,>(sessions: ReadonlyArray<T>) => [...sessions],
  };
});
vi.mock("./native-host.js", async (original) => {
  const actual = await original<typeof import("./native-host.js")>();
  return {
    ...actual,
    nativeHostAvailable: () => ({ ok: true }),
    preflightNativeLaunch: () => {},
    nativeSessionState: () => ({ state: "absent" }),
    nativeSessionStateAsync: async () => ({ state: "absent" }),
    nativeSessionPid: () => process.pid,
    nativeWorkerPid: () => undefined,
    startNativeH2aSidecar: fake.sidecar,
    killNativeSessionTree: fake.stop,
  };
});
vi.mock("node:child_process", async (original) => ({
  ...(await original<object>()),
  spawnSync: fake.hostCommand,
}));

const { main } = await import("./index.js");
const { STRUCTURED_LOCAL_WRAPPER } = await import("./tmux.js");

let dir: string;
let ws: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;
let platformSpy: ReturnType<typeof vi.spyOn> | undefined;
let capturedArgv: string[] = [];

beforeEach(() => {
  const base = process.env.H2A_TEST_STATE_ROOT ?? new URL("../../../tmp", import.meta.url).pathname;
  mkdirSync(base, { recursive: true });
  dir = realpathSync(mkdtempSync(join(base, "agy-c6-dispatch-")));
  ws = join(dir, "workspace");
  mkdirSync(ws, { recursive: true, mode: 0o755 });
  for (const key of ["HOME", "XDG_RUNTIME_DIR", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "REMOTE_CLI_CONFIG_HOME", "H2A_ROOT"]) {
    vi.stubEnv(key, dir);
  }
  mkdirSync(join(dir, ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, ".gemini", "antigravity-cli", "settings.json"),
    JSON.stringify({ trustedWorkspaces: [realpathSync(ws)] }),
    { mode: 0o600 },
  );
  fake.operatorFile = { kind: "missing", detail: "policy file is missing" };
  capturedArgv = [];
  fake.hostCommand.mockReset().mockImplementation((command: string, argv: string[]) => {
    if (command === "tmux" && argv[0] === "new-session") {
      capturedArgv = [...argv];
      return { status: 0, stdout: "%1\n", stderr: "" };
    }
    if (command === "tmux") return { status: 0, stdout: "", stderr: "" };
    if (argv[1] === "create") {
      capturedArgv = [...argv];
      return {
        status: 0,
        stdout: JSON.stringify({
          pid: process.pid,
          generation: "fixture",
          incarnation: "fixture",
          socketPath: join(dir, "fixture.sock"),
        }),
        stderr: "",
      };
    }
    return {
      status: 0,
      stdout: JSON.stringify({
        verdict: "dead",
        admitted: true,
        launchFence: true,
        hostPid: process.pid,
        generation: "fixture",
        socketPath: join(dir, "fixture.sock"),
      }),
      stderr: "",
    };
  });
  fake.central.mockReset();
  fake.sidecar.mockReset();
  fake.stop.mockReset().mockReturnValue(true);
  fake.complete.mockReset();
  stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  process.exitCode = 0;
});

afterEach(() => {
  platformSpy?.mockRestore();
  platformSpy = undefined;
  stdout.mockRestore();
  stderr.mockRestore();
  vi.unstubAllEnvs();
  process.exitCode = 0;
  rmSync(dir, { recursive: true, force: true });
});

async function dispatchAgyBuild(opts: {
  host?: "tmux" | "native";
  name?: string;
  model: string;
  platform?: NodeJS.Platform;
  config?: Record<string, unknown>;
  untrustedConfig?: boolean;
}) {
  if (opts.platform) {
    platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue(opts.platform);
  }
  if (opts.untrustedConfig) {
    fake.operatorFile = { kind: "untrusted", rule: 2, detail: "refusing a group- or other-writable policy file" };
  } else if (opts.config !== undefined) {
    fake.operatorFile = { kind: "file", text: JSON.stringify(opts.config) };
  }
  vi.stubEnv("H2A_SESSION_HOST", opts.host ?? "tmux");
  await main([
    process.execPath, "h2a", "run", "agy", ws,
    "--name", opts.name ?? "lane1",
    "--model", opts.model,
    "--role", "build",
    "--headless",
    "--prompt-stdin",
    "--background",
    "--no-attach",
    "--no-h2a",
    "--no-gw",
    "--json",
  ]);
  return capturedArgv;
}

describe("AGY-CAGE-01 C6 dispatch predicate in index.ts", () => {
  it("default disabled config keeps legacy AGY launch path unchanged (STRUCTURED_LOCAL_WRAPPER + session-scope)", async () => {
    const argv = await dispatchAgyBuild({ model: "gemini-4-hydrogen-high", platform: "linux" });
    expect(argv.some((a) => a.endsWith("/session-scope.js"))).toBe(true);
    expect(argv).toContain(STRUCTURED_LOCAL_WRAPPER);
    expect(argv).not.toContain("--cage");

    const nativeArgv = await dispatchAgyBuild({ host: "native", name: "lane1-native", model: "gemini-4-hydrogen-high", platform: "linux" });
    expect(nativeArgv).toContain(STRUCTURED_LOCAL_WRAPPER);
    expect(nativeArgv).not.toContain("--cage");
  });

  it("Argon keeps legacy AGY launch path even when agyBuildBackend is enabled on Linux", async () => {
    const argv = await dispatchAgyBuild({
      model: "gemini-4-argon-high",
      platform: "linux",
      config: { agyBuildBackend: AGY_CAGE_BACKEND },
    });
    expect(argv.some((a) => a.endsWith("/session-scope.js"))).toBe(true);
    expect(argv).toContain(STRUCTURED_LOCAL_WRAPPER);
    expect(argv).not.toContain("--cage");
  });

  it("macOS keeps legacy AGY launch path even when agyBuildBackend is enabled for Hydrogen", async () => {
    const argv = await dispatchAgyBuild({
      model: "gemini-4-hydrogen-high",
      platform: "darwin",
      config: { agyBuildBackend: AGY_CAGE_BACKEND },
    });
    expect(argv.some((a) => a.endsWith("/session-scope.js"))).toBe(true);
    expect(argv).toContain(STRUCTURED_LOCAL_WRAPPER);
    expect(argv).not.toContain("--cage");
  });

  it("untrusted host config keeps legacy AGY launch path (cannot opt in)", async () => {
    const argv = await dispatchAgyBuild({
      model: "gemini-4-hydrogen-high",
      platform: "linux",
      untrustedConfig: true,
    });
    expect(argv.some((a) => a.endsWith("/session-scope.js"))).toBe(true);
    expect(argv).toContain(STRUCTURED_LOCAL_WRAPPER);
    expect(argv).not.toContain("--cage");
  });

  it.each([
    ["tmux", "gemini-4-hydrogen-high"],
    ["native", "gemini-4-hydrogen-high"],
    ["tmux", "gemini-4-neon-high"],
  ] as const)("enabled + Linux + %s (%s) routes to --cage without legacy wrapper", async (host, model) => {
    const argv = await dispatchAgyBuild({
      host,
      model,
      platform: "linux",
      config: { agyBuildBackend: AGY_CAGE_BACKEND },
    });
    const supIdx = argv.findIndex((a) => a.endsWith("/agy-headless.js"));
    expect(supIdx).toBeGreaterThan(-1);
    expect(argv[supIdx + 1]).toBe("--cage");
    expect(argv.some((a) => a.endsWith("/session-scope.js"))).toBe(false);
    expect(argv).not.toContain(STRUCTURED_LOCAL_WRAPPER);
  });
});
