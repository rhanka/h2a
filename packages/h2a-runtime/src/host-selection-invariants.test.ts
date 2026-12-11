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
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-ignore Shared test-only boundary; excluded from the production build.
import { createPrivateTestDirectory, nativeTestEnvironment, installNativeTestEnvironment } from "../../h2a/test/helpers/native-isolation.js";

import { NATIVE_TERMINAL_PROTOCOL_VERSION } from "./native-terminal/protocol.js";

const admissionInventory = vi.hoisted(() => vi.fn());
vi.mock("./native-terminal/client.js", async (original) => ({
  ...await original<object>(),
  NativeTerminalClient: { connect: async () => ({
    ping: async () => ({ protocolVersion: NATIVE_TERMINAL_PROTOCOL_VERSION, generation: "gen-1", hostPid: 4444, launchFence: true }),
    list: admissionInventory,
    close: () => {},
  }) },
}));
vi.mock("./native-terminal/socket-path.js", async (original) => ({
  ...await original<object>(),
  knownNativeTerminalSocketPaths: () => [process.env.H2A_NATIVE_SOCKET!],
  inspectPrivateNativeTerminalSocket: async () => ({ dev: 1, ino: 1 }),
  sameNativeTerminalSocket: () => true,
}));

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
const killNativeSessionIfIncarnation = vi.hoisted(() => vi.fn());
const listNativeSessions = vi.hoisted(() => vi.fn());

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
    nativeHostAvailable,
    startNativeSession,
    attachNativeSession,
    killNativeSessionTree,
    killNativeSessionIfIncarnation,
    listNativeSessions,
  };
});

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
        ? { status: 1, stdout: "", stderr: "", error: undefined }
        : (actual.spawnSync as (...a: unknown[]) => unknown)(
            command,
            ...rest,
          );
    }) as typeof actual.spawnSync,
  };
});

const { main, prepareNativeRestart } = await import("./index.js");
const { handleClaudeHook } = await import("./enroll.js");
const { enrollFromRun, loadRegistry, resolveManagedHost, persistNativeTerminalPgid } = await import(
  "./registry.js"
);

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
  admissionInventory.mockReset().mockResolvedValue([]);
  unexpectedNativeSpawns.mockClear();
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
  killNativeSessionIfIncarnation.mockReset().mockReturnValue(true);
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
    expect(startNativeSession).toHaveBeenCalledTimes(1);
    expect(startLocalSession).not.toHaveBeenCalled();
    expect(killLocalSession).not.toHaveBeenCalled();
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(stderrLines.join("")).toContain(`--tmux ignored for ${slug}`);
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
    socketPath: process.env.H2A_NATIVE_SOCKET!,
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

function nativeIdentity(slug: string) {
  const { id, generation, incarnation } = shellOnly(slug).session;
  return { id, generation, incarnation };
}

function recordClaudeStart(slug: string, token = "launch-token", hookToken = token, hookOwner = process.ppid): void {
  const running = shellOnly(slug, { applicationFacet: "cli", applicationIncarnation: "app-1" });
  persistNativeTerminalPgid(running.session.id, running.session.pid, undefined,
    { pid: 4444, socketPath: running.session.socketPath }, 123, token);
  hostWith(running);
  expect(handleClaudeHook("claude-start", JSON.stringify({
    session_id: CONV_ID, cwd: nativeRow(slug).cwd, hook_event_name: "SessionStart",
  }), undefined, { env: {
    H2A_SESSION_CLASS: "human",
    H2A_NATIVE_PTY_SESSION: running.session.id,
    H2A_SESSION_TOKEN: hookToken,
    H2A_NATIVE_FOREGROUND_ROLE: `cli:${hookOwner}`,
  } }).ok).toBe(true);
}

describe("resume replacement identity #786", () => {
  it.each(["heuristic only", "hook from previous PTY", "hook outside the launch process"])("refuses replacement with %s", async (source) => {
    const slug = "unattested-786";
    // This is the durable shape after restore matched the title and directory.
    writeRegistry([nativeRow(slug, { nativeIdentity: nativeIdentity(slug) })]);
    if (source === "hook from previous PTY") recordClaudeStart(slug, "launch-token", "previous-token");
    if (source === "hook outside the launch process") recordClaudeStart(slug, undefined, undefined, 2_000_000_000);
    hostWith(shellOnly(slug));

    expect(await main(["node", "h2a", "resume", slug, "--replace"])).toBe(1);
    expect(killNativeSessionIfIncarnation).not.toHaveBeenCalled();
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(startNativeSession).not.toHaveBeenCalled();
  });

  it("refuses before signalling either session when real admission sees a live sidecar", async () => {
    const slug = "live-sidecar-786";
    writeRegistry([nativeRow(slug, { nativeIdentity: nativeIdentity(slug) })]);
    recordClaudeStart(slug);
    hostWith(shellOnly(slug));
    admissionInventory.mockResolvedValue([shellOnly(slug).session, shellOnly(slug + ".h2a").session]);

    expect(await main(["node", "h2a", "resume", slug, "--replace"])).toBe(1);
    expect(admissionInventory).toHaveBeenCalled();
    expect(stderrLines.join("")).toContain("native-name-collision");
    expect(killNativeSessionIfIncarnation).not.toHaveBeenCalled();
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(startNativeSession).not.toHaveBeenCalled();
  });
  it.each(["legacy", "stale incarnation", "stale generation"] as const)(
    "refuses a %s registry row for a same-name live session",
    async (variant) => {
      const slug = "stale-registry-786";
      const recorded = nativeIdentity(slug);
      writeRegistry([nativeRow(slug, variant === "legacy" ? {} : { nativeIdentity: recorded })]);
      const recreated = variant === "stale incarnation" ? { incarnation: "recreated" }
        : variant === "stale generation" ? { generation: "restarted-host" }
        : {};
      hostWith(shellOnly(slug, recreated));

      expect(await main(["node", "h2a", "resume", slug, "--replace"])).toBe(1);
      expect(killNativeSessionIfIncarnation).not.toHaveBeenCalled();
      expect(killNativeSessionTree).not.toHaveBeenCalled();
      expect(startNativeSession).not.toHaveBeenCalled();
      expect(stderrLines.join("")).toContain("no registry row proves");
    },
  );

  it("refuses when two registry rows claim the same native incarnation", async () => {
    const slug = "ambiguous-owner-786";
    const identity = nativeIdentity(slug);
    writeRegistry([
      nativeRow(slug, { nativeIdentity: identity }),
      nativeRow("alias-786", { nativeIdentity: identity }),
    ]);
    hostWith(shellOnly(slug));

    expect(await main(["node", "h2a", "resume", slug, "--replace"])).toBe(1);
    expect(killNativeSessionIfIncarnation).not.toHaveBeenCalled();
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(startNativeSession).not.toHaveBeenCalled();
    expect(stderrLines.join("")).toContain("distinct registry session identities");
  });

  it("refuses a proven native incarnation belonging to another conversation", async () => {
    const slug = "other-conversation-786";
    writeRegistry([nativeRow(slug, { nativeIdentity: nativeIdentity(slug) })]);
    hostWith(shellOnly(slug));

    const requested = "d2473d31-64db-4eb5-87bb-eacf96db7866";
    const code = await main(["node", "h2a", "resume", slug, "--claude", requested, "--replace"]);
    expect(code).toBe(1);
    expect(killNativeSessionIfIncarnation).not.toHaveBeenCalled();
    expect(startNativeSession).not.toHaveBeenCalled();
    expect(stderrLines.join("")).toContain("different conversation");
  });

  it("leaves a same-name instance recreated at the stop boundary untouched", async () => {
    const slug = "stop-race-786";
    const original = shellOnly(slug);
    writeRegistry([nativeRow(slug, { nativeIdentity: nativeIdentity(slug) })]);
    recordClaudeStart(slug);
    hostWith(original);
    const signal = vi.fn();
    killNativeSessionIfIncarnation.mockImplementation((id, generation, incarnation) => {
      // The host now owns a new incarnation under the same id.
      const current = shellOnly(slug, { incarnation: "recreated" }).session;
      if (id !== current.id || generation !== current.generation ||
          incarnation !== current.incarnation) return false;
      signal();
      return true;
    });

    expect(await main(["node", "h2a", "resume", slug, "--replace"])).toBe(1);
    expect(killNativeSessionIfIncarnation).toHaveBeenCalledExactlyOnceWith(
      original.session.id, original.session.generation, original.session.incarnation,
      original.session.socketPath,
    );
    expect(signal).not.toHaveBeenCalled();
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(startNativeSession).not.toHaveBeenCalled();
  });
});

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

  it("B1_REPLACE_RELAUNCHES_THE_AGENT_IN_A_SHELL_ONLY_SESSION", async () => {
    const slug = `b1-replace-${process.pid}`;
    const original = shellOnly(slug);
    const replacement = { ...nativeIdentity(slug), incarnation: "inc-2" };
    writeRegistry([nativeRow(slug, { nativeIdentity: nativeIdentity(slug) })]);
    recordClaudeStart(slug);
    hostWith(original);
    startNativeSession.mockImplementationOnce((_profile, _command, _cwd, _args, _slug, options) => {
      options.beforeCreate({ ...replacement, name: replacement.id, socketPath: original.session.socketPath });
      return { name: replacement.id, slug, pid: 4343 };
    });

    const code = await main(["node", "h2a", "resume", slug, "--replace"]);

    expect(code).toBe(0);
    expect(killNativeSessionIfIncarnation).toHaveBeenCalledExactlyOnceWith(
      original.session.id, original.session.generation, original.session.incarnation,
      original.session.socketPath,
    );
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(startNativeSession).toHaveBeenCalledTimes(1);
    expect(loadEntries().find((row) => row.id === slug)?.nativeIdentity).toEqual(replacement);
    expect(stderrLines.join("")).toContain(`[h2a] resumed local session ${slug}`);
  });

  it("B1_RESUME_ADOPTS_A_NATIVE_SESSION_WHOSE_AGENT_IS_RUNNING", async () => {
    const slug = `b1-live-${process.pid}`;
    const identity = nativeIdentity(slug);
    writeRegistry([nativeRow(slug, { nativeIdentity: identity })]);
    hostWith(
      shellOnly(slug, { applicationFacet: "cli", applicationIncarnation: "app-1" }),
    );

    const code = await main(["node", "h2a", "resume", slug]);

    expect(code).toBe(0);
    expect(stderrLines.join("")).toContain(`[h2a] attach: h2a attach ${slug}`);
    expect(killNativeSessionTree).not.toHaveBeenCalled();
    expect(loadEntries().find((row) => row.id === slug)?.nativeIdentity).toEqual(identity);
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
  const withShellHost = (slug: string, over: Row = {}): void => {
    writeRegistry([nativeRow(slug, { nativeIdentity: nativeIdentity(slug), ...over })]);
    if (over.tool !== "codex") recordClaudeStart(slug);
    hostWith(shellOnly(slug));
  };
  const spawnedArgs = (): readonly string[] =>
    startNativeSession.mock.calls[0]?.[3] ?? [];

  it("RC1_RESUME_REPLACE_EMITS_REMOTE_CONTROL_WITH_THE_SESSION_NAME_BY_DEFAULT", async () => {
    const slug = `rc1-default-${process.pid}`;
    withShellHost(slug);

    const code = await main(["node", "h2a", "resume", slug, "--replace"]);

    expect(code).toBe(0);
    expect(spawnedArgs()).toEqual(["--resume", CONV_ID, "--remote-control", slug]);
  });

  it("RC1_EXPLICIT_REMOTE_CONTROL_NAME_WINS_OVER_THE_SESSION_NAME", async () => {
    const slug = `rc1-ops-${process.pid}`;
    withShellHost(slug);

    const code = await main(["node", "h2a", "resume", slug, "--replace", "--remote-control", "ops"]);

    expect(code).toBe(0);
    expect(spawnedArgs()).toEqual(["--resume", CONV_ID, "--remote-control", "ops"]);
  });

  it("RC1_NO_REMOTE_CONTROL_OMITS_THE_FLAG", async () => {
    const slug = `rc1-off-${process.pid}`;
    withShellHost(slug);

    const code = await main(["node", "h2a", "resume", slug, "--replace", "--no-remote-control"]);

    expect(code).toBe(0);
    expect(spawnedArgs()).toEqual(["--resume", CONV_ID]);
  });

  it.each(["-x", "ops space"])(
    "RC1_UNUSABLE_REMOTE_CONTROL_NAME (%s) REFUSES, ZERO SPAWN",
    async (name) => {
      const slug = `rc1-bad-${process.pid}`;
      withShellHost(slug);

      const code = await main(["node", "h2a", "resume", slug, "--replace", `--remote-control=${name}`]);

      expect(code).toBe(1);
      expect(startNativeSession).not.toHaveBeenCalled();
      expect(killNativeSessionTree).not.toHaveBeenCalled();
      expect(stderrLines.join("")).toContain("unusable --remote-control name");
    },
  );

  it("RC1_EXPLICIT_REMOTE_CONTROL_ON_A_NON_CLAUDE_PROFILE_ERRORS, ZERO SPAWN", async () => {
    const slug = `rc1-codex-${process.pid}`;
    withShellHost(slug, { tool: "codex" });

    const code = await main(["node", "h2a", "resume", slug, "--replace", "--remote-control", "ops"]);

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
