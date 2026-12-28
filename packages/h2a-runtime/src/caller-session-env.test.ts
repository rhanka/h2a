/**
 * `h2a run` called from inside an agent session must not hand that session's
 * markers to the CLI it launches (owner report: the launched Claude started
 * with "Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION
 * marker", so it had no session entry and no conversation id).
 *
 * The caller environment below is fabricated: invented values, a throwaway
 * HOME under the test temp directory, a mocked native host operation. Nothing is launched.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeNativeExitTail } from "./native-terminal/exit-tail.js";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ operation: vi.fn(), close: vi.fn(), probe: vi.fn() }));
vi.mock("./native-terminal/op.js", () => ({
  runNativeTerminalOp: native.operation,
  closeAllNativeTerminalOpClients: native.close,
  probeNativeSession: native.probe,
}));
vi.mock("./proc-cpu.js", async (original) => ({ ...(await original<object>()), readWorkerPid: () => undefined }));

const {
  CALLER_SESSION_MARKER_FAMILIES,
  CALLER_SESSION_SCRUB_BY_CLI,
  CALLER_SESSION_SCRUB_PRELUDE,
  callerSessionEnvUnsetArgs,
  isCallerSessionMarker,
  scrubCallerSessionEnv,
} = await import("./caller-session-env.js");
const { HEADLESS_WRAPPER, LOCAL_WRAPPER, STRUCTURED_LOCAL_WRAPPER } = await import("./tmux.js");
const { startNativeSessionSingleShot } = await import("./native-host.js");

const LAUNCHED_CLIS = ["claude", "codex", "agy", "muse", "gemini", "vibe", "opencode"] as const;

/** Markers a Claude Code / Codex / h2a caller exports to its tools (fabricated values). */
const CALLER_MARKERS: Record<string, string> = {
  CLAUDECODE: "1",
  CLAUDE_CODE_ENTRYPOINT: "cli",
  CLAUDE_CODE_CHILD_SESSION: "1",
  CLAUDE_CODE_SESSION_ID: "0c000000-0000-4000-8000-00000000c0de",
  CLAUDE_CODE_CHILD_NOTES_DIR: "/caller/notes",
  CLAUDE_CODE_BRIDGE_SESSION_ID: "bridge-x",
  CLAUDE_CODE_SESSION_ATTENDED: "1",
  CLAUDE_CODE_SUPPRESS_SESSION_ATTRIBUTION: "1",
  CLAUDE_CODE_EXECPATH: "/caller/bin/claude",
  CLAUDE_CODE_MESSAGING_SOCKET: "/caller/msg.sock",
  CLAUDE_CODE_MESSAGING_TOKEN: "caller-token",
  CLAUDE_CODE_MESSAGING_FUTURE_FIELD: "x",
  CLAUDE_PID: "4242",
  CLAUDE_PLUGIN_ROOT: "/caller/plugin",
  CLAUDE_PLUGIN_DATA: "/caller/plugin-data",
  CODEX_THREAD_ID: "thread-x",
  CODEX_SANDBOX: "seatbelt",
  CODEX_SANDBOX_NETWORK_DISABLED: "1",
  CODEX_COMPANION_SESSION_ID: "companion-x",
  GEMINI_CLI: "1",
  AI_AGENT: "caller-agent",
  H2A_SESSION_REF: "caller-ref",
  H2A_SESSION_PROOF_PATH: "/caller/proof",
  H2A_SESSION_TOKEN: "caller-group-token",
  H2A_SESSION_CLASS: "human",
  H2A_NATIVE_TERMINAL: "1",
  H2A_NATIVE_PTY_SESSION: "h2a-caller",
  H2A_NATIVE_TARGET_SESSION: "h2a-caller",
  H2A_NATIVE_FOREGROUND_ROLE: "cli:1",
  H2A_NATIVE_EXIT_TAIL_DIR: "/caller/exit-record",
};

/** Legitimate configuration the launched CLI keeps (fabricated values). */
const KEPT_CONFIG: Record<string, string> = {
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  HTTPS_PROXY: "http://proxy.invalid:3128",
  NO_PROXY: "localhost",
  ANTHROPIC_API_KEY: "sk-fake",
  OPENAI_API_KEY: "sk-fake-openai",
  CLAUDE_CODE_OAUTH_TOKEN: "oauth-fake",
  CLAUDE_CODE_USE_BEDROCK: "1",
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4096",
  CODEX_HOME: "/fake/codex-home",
  H2A_SESSION_HOST: "native",
  H2A_SESSION_EXPIRY_MS: "60000",
  H2A_NATIVE_SOCKET: "/fake/native.sock",
  REMOTE_JOB_ID: "job-x",
  REMOTE_DELEGATE_DEPTH: "1",
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "caller-session-env-"));
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "REMOTE_CLI_CONFIG_HOME"]) vi.stubEnv(key, root);
  vi.clearAllMocks();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("caller-session scrub list", () => {
  it("is defined explicitly for every launched CLI family", () => {
    expect(Object.keys(CALLER_SESSION_SCRUB_BY_CLI).sort()).toEqual([...LAUNCHED_CLIS].sort());
    for (const cli of LAUNCHED_CLIS) {
      expect(CALLER_SESSION_SCRUB_BY_CLI[cli]).toEqual(Object.keys(CALLER_SESSION_MARKER_FAMILIES));
    }
    expect(CALLER_SESSION_MARKER_FAMILIES["claude-code"].exact).toContain("CLAUDE_CODE_CHILD_SESSION");
    expect(CALLER_SESSION_MARKER_FAMILIES["claude-code"].prefixes).toEqual(["CLAUDE_CODE_MESSAGING_"]);
  });

  it.each(LAUNCHED_CLIS)("removes every caller marker and keeps configuration for %s", (cli) => {
    const env: Record<string, string | undefined> = {
      PATH: "/usr/bin:/bin",
      HOME: "/fake/home",
      ...KEPT_CONFIG,
      ...CALLER_MARKERS,
    };
    const removed = scrubCallerSessionEnv(env, cli);
    expect(removed.sort()).toEqual(Object.keys(CALLER_MARKERS).sort());
    expect(env).toEqual({ PATH: "/usr/bin:/bin", HOME: "/fake/home", ...KEPT_CONFIG });
  });

  it("never classifies configuration as a caller marker", () => {
    for (const name of ["PATH", "HOME", ...Object.keys(KEPT_CONFIG)]) {
      expect(isCallerSessionMarker(name, "claude")).toBe(false);
    }
  });
});

describe("CLI wrappers (real bash) drop caller markers after any login/init export", () => {
  const runWrapper = (wrapper: string, positional: string[]): Record<string, string> => {
    const r = spawnSync("/bin/bash", ["-c", wrapper, ...positional], {
      env: { PATH: "/usr/bin:/bin", HOME: root, ...KEPT_CONFIG, ...CALLER_MARKERS, H2A_SESSION_CLASS: "human" },
      encoding: "utf8",
      input: "",
    });
    const seen: Record<string, string> = {};
    for (const line of r.stdout.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0 && /^[A-Z_][A-Z0-9_]*$/.test(line.slice(0, eq))) seen[line.slice(0, eq)] = line.slice(eq + 1);
    }
    return seen;
  };

  const assertScrubbed = (seen: Record<string, string>): void => {
    for (const name of Object.keys(CALLER_MARKERS)) {
      // Launcher-stamped h2a identity is re-stamped by the launcher and kept by the wrapper.
      if (["H2A_SESSION_CLASS", "H2A_SESSION_TOKEN", "H2A_NATIVE_TERMINAL", "H2A_NATIVE_PTY_SESSION",
        "H2A_NATIVE_TARGET_SESSION", "H2A_NATIVE_FOREGROUND_ROLE"].includes(name)) continue;
      expect(seen[name], name).toBeUndefined();
    }
    for (const [name, value] of Object.entries(KEPT_CONFIG)) expect(seen[name], name).toBe(value);
    expect(seen.H2A_SESSION_CLASS).toBe("human");
  };

  it("LOCAL_WRAPPER", () => {
    assertScrubbed(runWrapper(LOCAL_WRAPPER, ["relaunch-hint", "/usr/bin/env"]));
  });

  it("STRUCTURED_LOCAL_WRAPPER", () => {
    assertScrubbed(runWrapper(STRUCTURED_LOCAL_WRAPPER, ["/usr/bin/env"]));
  });

  it("HEADLESS_WRAPPER", () => {
    const result = join(root, "result.json");
    const log = join(root, "output.log");
    spawnSync("/bin/bash", ["-c", HEADLESS_WRAPPER, result, log, "", "/usr/bin/env"], {
      env: { PATH: "/usr/bin:/bin", HOME: root, ...KEPT_CONFIG, ...CALLER_MARKERS, H2A_SESSION_CLASS: "human" },
      encoding: "utf8",
    });
    const seen: Record<string, string> = {};
    for (const line of readFileSync(log, "utf8").split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) seen[line.slice(0, eq)] = line.slice(eq + 1);
    }
    assertScrubbed(seen);
  });

  it("the prelude names the CLAUDE_CODE_MESSAGING_ family by prefix", () => {
    expect(CALLER_SESSION_SCRUB_PRELUDE).toContain("CLAUDE_CODE_MESSAGING_*)");
    expect(CALLER_SESSION_SCRUB_PRELUDE).toContain("CLAUDE_CODE_CHILD_SESSION");
    expect(CALLER_SESSION_SCRUB_PRELUDE).not.toContain("H2A_SESSION_CLASS");
  });
});

describe("tmux pane command unsets caller markers present in the caller env", () => {
  it("lists exact markers and the prefixed ones found in the caller env", () => {
    const args = callerSessionEnvUnsetArgs({ ...CALLER_MARKERS, ...KEPT_CONFIG });
    const unset = new Set(args.filter((_, i) => i % 2 === 1));
    expect(args.filter((_, i) => i % 2 === 0).every((flag) => flag === "-u")).toBe(true);
    for (const name of ["CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET",
      "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_MESSAGING_FUTURE_FIELD", "CODEX_THREAD_ID", "H2A_SESSION_REF",
      "H2A_NATIVE_PTY_SESSION", "H2A_SESSION_TOKEN"]) {
      expect(unset.has(name), name).toBe(true);
    }
    // tmux stamps the new session class with -e: never unset in the pane command.
    expect(unset.has("H2A_SESSION_CLASS")).toBe(false);
    for (const name of Object.keys(KEPT_CONFIG)) expect(unset.has(name), name).toBe(false);
  });
});

describe("native h2a run launch from a fake caller environment", () => {
  it("replaces a stale tail when a same-name launch uses an older host", async () => {
    const dir = join(root, ".h2a", "runs", "reused");
    const exitTailPath = join(dir, "exit.tail");
    const exitRecordPath = join(dir, "exit.json");
    mkdirSync(dir, { recursive: true });
    writeFileSync(exitTailPath, "previous failure\n", { mode: 0o600 });
    writeFileSync(exitRecordPath, '{"exitCode":1}\n');
    vi.stubEnv("H2A_NATIVE_EXIT_TAIL_DIR", CALLER_MARKERS.H2A_NATIVE_EXIT_TAIL_DIR!);
    native.operation.mockImplementation(async (argv: string[], emit: (v: unknown) => void) => {
      const env = JSON.parse(readFileSync(argv[argv.indexOf("--env-file") + 1]!, "utf8"));
      expect(env.H2A_NATIVE_EXIT_TAIL_DIR).toBe(dir);
      emit({ pid: 321, generation: "g", socketPath: join(root, "h") });
      return 0;
    });

    await startNativeSessionSingleShot("muse", "muse", root, [], "reused", { terminateOnAgentExit: true });
    expect(writeNativeExitTail(exitTailPath, "latest failure", true)).toBe(true);
    expect(readFileSync(exitTailPath, "utf8")).toBe("latest failure\n");
    expect(readFileSync(exitRecordPath, "utf8")).toBe('{"exitCode":1}\n');
  });

  it.each(["claude", "codex", "opencode", "gemini", "vibe"] as const)(
    "writes no caller marker into the %s child env file, and stamps the new session identity",
    async (cli) => {
      for (const [k, v] of Object.entries({ ...CALLER_MARKERS, ...KEPT_CONFIG })) vi.stubEnv(k, v);
      let capturedEnv: Record<string, string> = {};
      native.operation.mockImplementation(async (argv: string[], emit: (v: unknown) => void) => {
        const envIdx = argv.indexOf("--env-file");
        if (envIdx >= 0 && argv[envIdx + 1]) {
          capturedEnv = JSON.parse(readFileSync(argv[envIdx + 1]!, "utf8")) as Record<string, string>;
        }
        emit({ pid: 321, generation: "g", socketPath: join(root, "h") });
        return 0;
      });
      await startNativeSessionSingleShot(cli, cli, root, [], `fresh-${cli}`, { sessionClass: "human" });
      for (const name of Object.keys(CALLER_MARKERS)) {
        if (["H2A_SESSION_CLASS", "H2A_NATIVE_TERMINAL", "H2A_NATIVE_PTY_SESSION"].includes(name)) continue;
        expect(capturedEnv[name], name).toBeUndefined();
      }
      // The launcher re-stamps the NEW session's own identity, never the caller's.
      expect(capturedEnv.H2A_SESSION_CLASS).toBe("human");
      expect(capturedEnv.H2A_NATIVE_TERMINAL).toBe("1");
      expect(capturedEnv.H2A_NATIVE_PTY_SESSION).toBe(`h2a-fresh-${cli}`);
      for (const [name, value] of Object.entries(KEPT_CONFIG)) expect(capturedEnv[name], name).toBe(value);
      expect(capturedEnv.HOME).toBe(root);
    },
  );
});
