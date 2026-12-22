/**
 * B1 + B2: every managed non-Claude launch path (interactive native, tmux,
 * structured/unstructured wrappers) exports the native presence binding args/env,
 * and the companion `H2A_MCP_CENTRAL=0 h2a mcp-serve` skips cleanly when a
 * central marker is present (or exits quietly if absent/failing).
 * No /tmp, no Python, fictitious data only.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnSyncMock = vi.hoisted(() => vi.fn());
const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: spawnSyncMock,
    spawn: spawnMock,
  };
});

const tmux = await import("./tmux.js");
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REPO_TMP = resolve(dirname(fileURLToPath(import.meta.url)), "../../../tmp");

describe("B1: buildLocalWrapperCommand exports native launch bindings for non-Claude hosts", () => {
  it.each(["codex", "muse", "agy", "vibe"])("attaches presence wrapper and args for %s (fresh & resume, interactive & structured)", (profile) => {
    const build = (tmux as Record<string, unknown>)["buildLocalWrapperCommand"] as ((opts: Record<string, unknown>) => string[]) | undefined;
    expect(typeof build, "buildLocalWrapperCommand helper must be exported from tmux.ts").toBe("function");

    const interactive = build!({ profile, command: profile, args: ["--flag"], name: "lane-x", relaunch: "h2a run" });
    expect(interactive[2]).toBe(tmux.NATIVE_LOCAL_WRAPPER);
    expect(interactive[3]).toBe("h2a run");
    expect(interactive[4]).toBe(profile);
    expect(interactive[5]).toBe("lane-x");
    expect(interactive[6]).toMatch(new RegExp(`^${profile}:${UUID_V4.source.slice(1, -1)}$`));
    expect(interactive.slice(7)).toEqual([profile, "--flag"]);

    const structured = build!({
      profile,
      command: profile,
      args: ["--flag"],
      name: "lane-x",
      resumeId: "conv-123",
      terminateOnAgentExit: true,
    });
    expect(structured[2]).toBe(tmux.NATIVE_STRUCTURED_LOCAL_WRAPPER);
    // Helper order (buildLocalWrapperCommand): command lands in $0, then the
    // presence triple (profile, name, binding) in $1..$3 — exactly what
    // NATIVE_PRESENCE_PRELUDE reads before `cli="$0"`, as the B2 tests below
    // prove by executing the wrapper with this argv shape.
    expect(structured[3]).toBe(profile);
    expect(structured[4]).toBe(profile);
    expect(structured[5]).toBe("lane-x");
    expect(structured[6]).toBe(`${profile}:resume:conv-123`);
    expect(structured.slice(7)).toEqual(["--flag"]);
  });

  it("leaves claude on plain wrappers without presence args", () => {
    const build = (tmux as Record<string, unknown>)["buildLocalWrapperCommand"] as ((opts: Record<string, unknown>) => string[]) | undefined;
    expect(typeof build).toBe("function");
    const interactive = build!({ profile: "claude", command: "claude", args: ["--model", "opus"], name: "c1", relaunch: "h2a run" });
    expect(interactive).toEqual(["/bin/bash", "-lc", tmux.LOCAL_WRAPPER, "h2a run", "claude", "--model", "opus"]);
    const structured = build!({ profile: "claude", command: "claude", args: ["--model", "opus"], name: "c1", terminateOnAgentExit: true });
    expect(structured).toEqual(["/bin/bash", "-lc", tmux.STRUCTURED_LOCAL_WRAPPER, "claude", "--model", "opus"]);
  });
});

describe("B1: startLocalSession (tmux) exports presence wrapper and H2A_NATIVE_PTY_SESSION", () => {
  let base: string;
  beforeEach(() => {
    spawnSyncMock.mockReset();
    spawnMock.mockReset();
    mkdirSync(REPO_TMP, { recursive: true });
    base = mkdtempSync(join(REPO_TMP, "b1-tmux-"));
    spawnSyncMock.mockImplementation((cmd: string, argv: string[]) => {
      if (cmd === "tmux" && argv[0] === "-V") return { status: 0 };
      if (cmd === "tmux" && argv[0] === "list-sessions") return { status: 1, stdout: "" };
      if (cmd === "tmux" && argv[0] === "new-session") return { status: 0, stdout: "%9\n" };
      if (cmd === "tmux" && argv[0] === "display") return { status: 0, stdout: "1\n" };
      return { status: 0, stdout: "" };
    });
    spawnMock.mockReturnValue({ on: vi.fn(), unref: vi.fn() });
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it.each(["codex", "muse", "vibe"])("passes NATIVE_LOCAL_WRAPPER and H2A_NATIVE_PTY_SESSION=h2a-* for %s", (profile) => {
    tmux.startLocalSession(profile, profile, base, ["--arg"], "my-lane", "default", { sessionClass: "human" });
    const newSession = spawnSyncMock.mock.calls.find(c => c[0] === "tmux" && c[1][0] === "new-session")?.[1] as string[];
    expect(newSession).toBeDefined();
    expect(newSession).toContain(tmux.NATIVE_LOCAL_WRAPPER);
    expect(newSession.some(a => a.startsWith("H2A_NATIVE_PTY_SESSION=h2a-"))).toBe(true);
    // N2: the stamp must ride AFTER the pane command's `env -u` prefix
    // (which drops the caller's own H2A_NATIVE_PTY_SESSION, and used to
    // nullify the tmux `-e` stamp), as an `env` assignment.
    const stampIdx = newSession.findIndex(a => a.startsWith("H2A_NATIVE_PTY_SESSION="));
    const lastUnsetIdx = newSession.lastIndexOf("-u");
    expect(stampIdx).toBeGreaterThan(lastUnsetIdx);
    expect(newSession[stampIdx - 1]).not.toBe("-e");
    const wrapIdx = newSession.indexOf(tmux.NATIVE_LOCAL_WRAPPER);
    expect(newSession[wrapIdx + 2]).toBe(profile);
    expect(newSession[wrapIdx + 3]).toBe("my-lane");
    expect(newSession[wrapIdx + 4]).toMatch(new RegExp(`^${profile}:${UUID_V4.source.slice(1, -1)}$`));
  });

  it("delivers the pane's own H2A_NATIVE_PTY_SESSION to the CLI despite a foreign caller value (N2)", async () => {
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const bin = join(base, "bin");
    const rt = join(base, "runtime");
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(rt, "h2a-mcp-central"), { recursive: true, mode: 0o700 });
    const fakeCli = join(bin, "fake-cli");
    writeFileSync(fakeCli, '#!/bin/bash\nprintf "%s" "$H2A_NATIVE_PTY_SESSION" > "$OUT"\nexit 7\n');
    chmodSync(fakeCli, 0o755);
    // Central marker present: the companion mcp-serve stays out of the way.
    writeFileSync(join(rt, "h2a-mcp-central", "marker.json"), JSON.stringify({ protocol: 2 }), { mode: 0o600 });

    tmux.startLocalSession("codex", fakeCli, base, [], "my-lane", "default", { sessionClass: "human" });
    const newSession = spawnSyncMock.mock.calls.find(c => c[0] === "tmux" && c[1][0] === "new-session")?.[1] as string[];
    expect(newSession).toBeDefined();
    const paneArgv = newSession.slice(newSession.indexOf("env"));
    expect(paneArgv[0]).toBe("env");

    const out = join(base, "cli-out");
    const r = actual.spawnSync(paneArgv[0]!, paneArgv.slice(1), {
      encoding: "utf8",
      cwd: base,
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: base,
        XDG_RUNTIME_DIR: rt,
        OUT: out,
        // The caller's own PTY identity: the `env -u` prefix must drop it
        // and the pane assignment must replace it, never inherit it.
        H2A_NATIVE_PTY_SESSION: "h2a-foreign-caller",
      },
    });
    expect(r.status).toBe(7);
    expect(readFileSync(out, "utf8")).toBe("h2a-my-lane");
  });
});

describe("B2: NATIVE_PRESENCE_PRELUDE companion mcp-serve skips on central marker and fails quietly", () => {
  let base: string;
  let bin: string;
  let rt: string;
  let realSpawnSync: typeof spawnSync;

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    realSpawnSync = actual.spawnSync;
    mkdirSync(REPO_TMP, { recursive: true });
    base = mkdtempSync(join(REPO_TMP, "b2-companion-"));
    bin = join(base, "bin");
    rt = join(base, "runtime");
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(rt, "h2a-mcp-central"), { recursive: true, mode: 0o700 });
    writeFileSync(join(bin, "fake-cli"), '#!/bin/bash\nprintf "%s|%s|%s|%s" "$H2A_NATIVE_PRESENCE_NAME" "$H2A_NATIVE_PRESENCE_BINDING" "$H2A_NATIVE_PTY_SESSION" "$H2A_NATIVE_PRESENCE_PID" > "$OUT"\nexit 5\n');
    chmodSync(join(bin, "fake-cli"), 0o755);
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it("skips companion mcp-serve when central marker is present while foreground CLI keeps binding env", () => {
    const markerLog = join(base, "companion-ran");
    writeFileSync(join(bin, "h2a"), `#!/bin/bash\necho ran > "${markerLog}"\nexit 1\n`);
    chmodSync(join(bin, "h2a"), 0o755);
    writeFileSync(join(rt, "h2a-mcp-central", "marker.json"), JSON.stringify({ protocol: 2 }), { mode: 0o600 });

    const out = join(base, "cli-out");
    const binding = "vibe:44444444-4444-4444-8444-444444444444";
    const r = realSpawnSync("/bin/bash", ["-lc", tmux.NATIVE_STRUCTURED_LOCAL_WRAPPER, join(bin, "fake-cli"), "vibe", "lane-v", binding], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: base,
        XDG_RUNTIME_DIR: rt,
        H2A_NATIVE_PTY_SESSION: "h2a-lane-v",
        OUT: out,
      },
    });
    expect(r.status).toBe(5);
    expect(r.stderr).toBe("");
    expect(existsSync(markerLog), "companion h2a mcp-serve must be skipped when marker.json is present").toBe(false);
    const seen = readFileSync(out, "utf8");
    expect(seen).toMatch(new RegExp(`^lane-v\\|${binding}\\|h2a-lane-v\\|[0-9]+$`));
  });

  it("keeps companion failure non-fatal and quiet when marker is absent", () => {
    writeFileSync(join(bin, "h2a"), '#!/bin/bash\necho "EROFS: read-only file system" >&2\nexit 1\n');
    chmodSync(join(bin, "h2a"), 0o755);

    const out = join(base, "cli-out");
    const binding = "muse:33333333-3333-4333-8333-333333333333";
    const r = realSpawnSync("/bin/bash", ["-lc", tmux.NATIVE_STRUCTURED_LOCAL_WRAPPER, join(bin, "fake-cli"), "muse", "lane-m", binding], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: base,
        XDG_RUNTIME_DIR: rt,
        H2A_NATIVE_PTY_SESSION: "h2a-lane-m",
        OUT: out,
      },
    });
    expect(r.status).toBe(5);
    expect(r.stderr).toBe("");
    expect(readFileSync(out, "utf8")).toMatch(new RegExp(`^lane-m\\|${binding}\\|h2a-lane-m\\|[0-9]+$`));
  });
});
