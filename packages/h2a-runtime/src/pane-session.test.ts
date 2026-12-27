import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildAgentLaunchArgs } from "./agent-launch-args.js";
import type { ProcProcessInfo } from "./native-terminal/active-writers.js";
import { localResumeArgs, resolveStopTargetMetadata } from "./index.js";
import {
  convIdFromStorePath,
  extractCliResumeId,
  isToolProcessArgv,
  refreshPaneConvId,
  refreshPendingMuseConvIds,
  resolvePaneConvId,
  sessionStoreRoots,
} from "./pane-session.js";
import { enroll, loadRegistry, type RegistryEntry } from "./registry.js";

const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const U3 = "33333333-3333-4333-8333-333333333333";

function proc(pid: number, ppid: number, argv: string[], startTimeTicks = 100): ProcProcessInfo {
  return { pid, ppid, state: "S", startTimeTicks, argv };
}

function storePathFor(tool: "codex" | "muse" | "agy" | "vibe", home: string, id: string): string {
  switch (tool) {
    case "codex":
      return join(home, ".codex", "sessions", "2026", "12", "21", `rollout-2026-12-21T16-00-00-${id}.jsonl`);
    case "muse":
      return join(home, ".local", "share", "muse", "sessions", "2026", "12", "21", id, "session.jsonl");
    case "agy":
      return join(home, ".gemini", "antigravity-cli", "conversations", `${id}.db`);
    case "vibe":
      return join(home, ".vibe", "logs", "session", "active", `${id}.lock`);
  }
}

describe("pane-session: pane-bound non-Claude conversation capture", () => {
  let root: string;
  let home: string;
  let cwd: string;
  let regPath: string;

  beforeEach(() => {
    const base = resolve(process.cwd(), "tmp", "test-pane-session");
    mkdirSync(base, { recursive: true });
    root = mkdtempSync(join(base, "run-"));
    home = join(root, "home");
    cwd = join(root, "repo");
    regPath = join(root, "registry.json");
    mkdirSync(cwd, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.each(["codex", "muse", "agy", "vibe"] as const)(
    "binds two %s panes in the same cwd to their own distinct session ids",
    (tool) => {
      const procs = [
        proc(100, 1, ["/bin/bash"]),
        proc(101, 100, tool === "muse" ? ["muse", "exec", "--json"] : [tool]),
        proc(200, 1, ["/bin/bash"]),
        proc(201, 200, tool === "muse" ? ["muse", "exec", "--json"] : [tool]),
      ];
      const fds = new Map<number, string[]>([
        [101, [storePathFor(tool, home, U1)]],
        [201, [storePathFor(tool, home, U2)]],
      ]);
      const opts = {
        tool,
        cwd,
        home,
        env: {},
        procs,
        readFdLinks: (pid: number) => fds.get(pid) ?? [],
        readCwd: () => cwd,
        readStartTime: () => 100,
        bootTimeMs: 1_000_000,
        readBirthTime: () => 1_010_000,
      };
      const paneA = resolvePaneConvId({ ...opts, rootPids: [100] });
      const paneB = resolvePaneConvId({ ...opts, rootPids: [200] });
      expect(paneA).toEqual({ state: "found", convId: U1, source: "fd", pid: 101 });
      expect(paneB).toEqual({ state: "found", convId: U2, source: "fd", pid: 201 });
      // Each pane resumes its OWN exact id, never --last or -c.
      const argsA = localResumeArgs(tool, paneA.state === "found" ? paneA.convId : undefined);
      const argsB = localResumeArgs(tool, paneB.state === "found" ? paneB.convId : undefined);
      expect(argsA).toContain(U1);
      expect(argsB).toContain(U2);
      expect(argsA).not.toContain("--last");
      expect(argsA).not.toContain("-c");
      expect(argsB).not.toContain("--last");
      expect(argsB).not.toContain("-c");
    },
  );

  it("extracts vibe unified and agy presence paths without reading file contents", () => {
    const vibeRoots = sessionStoreRoots("vibe", home, {});
    expect(
      convIdFromStorePath("vibe", join(home, ".vibe", "logs", "session", "unified", U2, "journal", "0000000000000001.jsonl"), vibeRoots),
    ).toBe(U2);
    expect(
      convIdFromStorePath("vibe", join(home, ".vibe", "logs", "session", "active", `${U1}.lock.json`), vibeRoots),
    ).toBe(U1);
    const agyRoots = sessionStoreRoots("agy", home, {});
    expect(convIdFromStorePath("agy", join(home, ".gemini", "antigravity-cli", "presence", `${U3}.lock`), agyRoots)).toBe(U3);
    expect(convIdFromStorePath("agy", `${join(home, ".gemini", "antigravity-cli", "conversations", `${U3}.db`)} (deleted)`, agyRoots)).toBeUndefined();
  });

  function musePane(shellPid = 100, args = ["--model", "fixture"]) {
    const data = join(home, ".local", "share", "muse");
    const bin = "muse-bin-1.5.5-R11585.1";
    const cli = proc(shellPid + 1, shellPid, [bin, ...args]);
    const serve = proc(shellPid + 2, cli.pid, [
      bin, "serve", "--per-run-startup-input",
      join(data, "runtime", "muse", "attach", "run-1234", "startup-5678.input"),
    ], 110);
    const procs = [proc(shellPid, 1, ["/bin/bash"]), cli, serve];
    const sessionLog = (id: string) => storePathFor("muse", home, id);
    const sessionFds = (id: string) => [
      sessionLog(id),
      join(dirname(sessionLog(id)), ".session.lock"),
      join(data, "runtime", "muse", "sessions", `${id}.json`),
    ];
    const fds = new Map<number, string[]>([
      [cli.pid, [join(data, "local-tracing", "bootstrap", `cli-${U3}.log`)]],
      [serve.pid, sessionFds(U1)],
    ]);
    const opts = {
      tool: "muse", rootPids: [shellPid], cwd, home, env: {}, procs,
      readFdLinks: (pid: number) => fds.get(pid) ?? [],
      readCwd: () => cwd,
      readStartTime: (pid: number) => procs.find((p) => p.pid === pid)?.startTimeTicks,
      bootTimeMs: 1_000_000,
      readBirthTime: () => 1_010_000,
    };
    return { opts, cli, serve, fds, sessionLog, sessionFds };
  }

  it("picks up an id switch (/new) inside a pane and refreshes the registry row", () => {
    enroll(
      { id: "pane-a", tool: "muse", kind: "local-native", cwd, source: "run", sessionClass: "human", convId: U1, pid: 101 },
      regPath,
    );
    const { opts, serve, fds, sessionFds } = musePane(100, ["resume", U1]);
    const entry = (loadRegistry(regPath) as { state: "ok"; entries: RegistryEntry[] }).entries[0]!;
    const refresh = { ...opts, registryPath: regPath, readBirthTime: () => 999_000 };

    expect(refreshPaneConvId(entry, [100], refresh)).toEqual({ state: "found", convId: U1, source: "fd", pid: 101 });

    fds.set(serve.pid, sessionFds(U2));
    expect(refreshPaneConvId(entry, [100], refresh)).toEqual({ state: "found", convId: U2, source: "fd", pid: 101 });
    const after = (loadRegistry(regPath) as { state: "ok"; entries: RegistryEntry[] }).entries[0]!;
    expect(after.convId).toBe(U2);
  });

  it("resolveStopTargetMetadata overrides a stale non-Claude convId with the live pane fd id", async () => {
    const row: RegistryEntry = {
      id: "vibe-pane",
      tool: "vibe",
      kind: "local-native",
      tmuxSession: "h2a-vibe-pane",
      cwd,
      source: "run",
      sessionClass: "human",
      convId: U1,
      pid: 301,
      enrolledAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    };
    const meta = await resolveStopTargetMetadata({
      resolution: { state: "recorded", kind: "local-native", name: "h2a-vibe-pane" },
      first: "vibe-pane",
      targetSlug: "vibe-pane",
      entries: [row],
      home,
      env: {},
      probes: {
        nativeSessionPid: async () => 300,
        listProcProcesses: () => [proc(300, 1, ["/bin/bash"]), proc(301, 300, ["vibe"])],
        readProcCwd: () => cwd,
        readFdLinks: (pid) => (pid === 301 ? [storePathFor("vibe", home, U2)] : []),
      },
    });
    expect(meta.convId).toBe(U2);
  });

  it.each(["interactive", "headless"])("stop replaces a stale %s Muse id with the live log id", async (mode) => {
    const { opts, cli, serve, fds, sessionLog, sessionFds } = musePane(
      100, mode === "headless" ? ["exec", "--json"] : ["--model", "fixture", "resume", U1],
    );
    const writer = mode === "headless" ? cli : serve;
    const procs = mode === "headless" ? opts.procs.filter((p) => p !== serve) : opts.procs;
    fds.set(writer.pid, sessionFds(U2));
    mkdirSync(dirname(sessionLog(U2)), { recursive: true });
    const row: RegistryEntry = {
      id: "muse-stop", tool: "muse", kind: "local-native", tmuxSession: "h2a-muse-stop", cwd,
      source: "run", sessionClass: "background", pid: 100, convId: U1,
      enrolledAt: "2026-12-21T00:00:00Z", lastSeenAt: "2026-12-21T00:00:00Z",
    };
    const meta = await resolveStopTargetMetadata({
      resolution: { state: "recorded", kind: "local-native", name: "h2a-muse-stop" },
      first: row.id, targetSlug: row.id, entries: [row], home, env: {},
      probes: {
        nativeSessionPid: async () => 100,
        listClaudeSessions: () => [],
        listProcProcesses: () => procs,
        readProcCwd: opts.readCwd,
        readFdLinks: opts.readFdLinks,
        readStartTime: opts.readStartTime,
        bootTimeMs: mode === "headless" ? 0 : Number.MAX_SAFE_INTEGER,
      },
    });
    expect(meta).toMatchObject({ matchedRow: row, convId: U2 });
  });

  it("refuses unknown or ambiguous ids instead of falling back to --last or -c", () => {
    // Merged #1244 table (@ea0470950): explicit id, or explicit --last mapped
    // per CLI, otherwise refuse. Codex alone keeps its user-picked selector.
    expect(localResumeArgs("codex", undefined)).toEqual(["resume"]);
    for (const tool of ["muse", "agy", "vibe"] as const) {
      expect(() => localResumeArgs(tool, undefined)).toThrow(/conversation id/);
      expect(() => localResumeArgs(tool, "")).toThrow(/conversation id/);
    }
    expect(localResumeArgs("codex", U1, { last: true })).toEqual(["resume", U1]);
    expect(localResumeArgs("codex", undefined, { last: true })).toEqual(["resume", "--last"]);
    expect(localResumeArgs("muse", U1, { last: true })).toEqual(["resume", U1]);
    expect(localResumeArgs("muse", undefined, { last: true })).toEqual(["resume", "--last"]);
    expect(localResumeArgs("vibe", U1, { last: true })).toEqual(["--resume", U1]);
    expect(localResumeArgs("vibe", undefined, { last: true })).toEqual(["-c"]);
    expect(localResumeArgs("agy", U1)).toEqual(["--resume", U1]);
    expect(localResumeArgs("agy", undefined, { last: true })).toEqual(["--continue"]);

    const procs = [proc(100, 1, ["/bin/bash"]), proc(101, 100, ["codex"])];
    expect(
      resolvePaneConvId({ tool: "codex", rootPids: [100], cwd, home, env: {}, procs, readFdLinks: () => [], readCwd: () => cwd }),
    ).toMatchObject({ state: "unknown" });
    expect(
      resolvePaneConvId({
        tool: "codex",
        rootPids: [100],
        cwd,
        home,
        env: {},
        procs,
        readFdLinks: () => [storePathFor("codex", home, U1), storePathFor("codex", home, U2)],
        readCwd: () => cwd,
      }),
    ).toEqual({ state: "ambiguous", candidates: [U1, U2] });
    // PID reuse / boot mismatch returns unknown.
    expect(
      resolvePaneConvId({
        tool: "codex",
        rootPids: [100],
        cwd,
        home,
        env: {},
        procs,
        expectedPid: 101,
        expectedStartTime: 999,
        readStartTime: () => 100,
        readFdLinks: () => [storePathFor("codex", home, U1)],
        readCwd: () => cwd,
      }),
    ).toMatchObject({ state: "unknown" });
    expect(
      resolvePaneConvId({
        tool: "codex",
        rootPids: [100],
        cwd,
        home,
        env: {},
        procs,
        expectedBootId: "boot-old",
        currentBootId: "boot-new",
        readFdLinks: () => [storePathFor("codex", home, U1)],
        readCwd: () => cwd,
      }),
    ).toMatchObject({ state: "unknown" });
  });

  it("extracts explicit resume ids from argv and ignores --last/latest", () => {
    expect(extractCliResumeId("codex", ["codex", "resume", U1])).toBe(U1);
    expect(extractCliResumeId("codex", ["codex", "resume", "--last"])).toBeUndefined();
    expect(extractCliResumeId("muse", ["muse", "resume", U2])).toBe(U2);
    expect(extractCliResumeId("muse", ["muse", "resume", "latest"])).toBeUndefined();
    expect(extractCliResumeId("muse", ["muse", "--model=fixture", "resume", U2])).toBe(U2);
    expect(extractCliResumeId("muse", ["muse", "--model", "resume", U2])).toBeUndefined();
    expect(extractCliResumeId("muse", ["muse", "exec", "resume", U2])).toBeUndefined();
    expect(extractCliResumeId("agy", ["agy", "--conversation", U3])).toBe(U3);
    expect(extractCliResumeId("vibe", ["vibe", "--resume", U1])).toBe(U1);
    expect(extractCliResumeId("vibe", ["vibe", "-c"])).toBeUndefined();
    // B1: only that tool's own binary argv binds; generic tokens are gone.
    expect(isToolProcessArgv("codex", ["/usr/bin/codex", "resume", U1])).toBe(true);
    expect(isToolProcessArgv("muse", ["/home/x/.local/bin/muse-bin-9.9", "resume", U1])).toBe(true);
    expect(isToolProcessArgv("codex", ["node", "srv.mjs", "--resume", U1])).toBe(false);
    expect(extractCliResumeId("codex", ["node", "srv.mjs", "--session", "h2a-nota-conv"])).toBeUndefined();
    expect(extractCliResumeId("codex", ["node", "srv.mjs", "--resume", U1])).toBeUndefined();
    expect(extractCliResumeId("codex", ["node", "/x/h2a", "resume", U1])).toBeUndefined();
    expect(extractCliResumeId("codex", ["codex", "exec", "resume", U1])).toBeUndefined();
    expect(extractCliResumeId("codex", ["codex", "--session", U1])).toBeUndefined();
    expect(extractCliResumeId("agy", ["agy", "-r", U1])).toBeUndefined();
    expect(extractCliResumeId("vibe", ["codex", "resume", U1])).toBeUndefined();
  });

  it("pins the explicit codex selector flow (no id opens the selector, never a silent latest)", () => {
    // `h2a resume --codex` with an explicit profile and no convId reaches
    // localResumeArgs with no id: codex must open its OWN selector.
    expect(localResumeArgs("codex", undefined)).toEqual(["resume"]);
    expect(localResumeArgs("codex", "")).toEqual(["resume"]);
    expect(localResumeArgs("codex", undefined, { last: true })).toEqual(["resume", "--last"]);
    expect(localResumeArgs("codex", U1)).toEqual(["resume", U1]);
  });

  it("argv pollution: another process in the pane tree cannot bind its token (B1)", () => {
    const procs = [
      proc(100, 1, ["/bin/bash"]),
      proc(101, 100, ["codex"]),
      proc(102, 100, ["node", "srv.mjs", "--session", "h2a-nota-conv"]),
      proc(103, 100, ["node", "srv.mjs", "--resume", U2]),
      proc(104, 100, ["codex", "exec", "resume", U3]),
    ];
    const base = {
      tool: "codex", rootPids: [100], cwd, home, env: {}, procs,
      readFdLinks: () => [], readCwd: () => cwd,
      readStartTime: () => 100, listStoreFiles: () => [], bootTimeMs: 1_000_000,
    };
    expect(resolvePaneConvId(base)).toMatchObject({ state: "unknown" });
    // Positive control: the CLI's OWN identity-verified argv does bind ...
    const own = [proc(100, 1, ["/bin/bash"]), proc(101, 100, ["codex", "resume", U1])];
    expect(resolvePaneConvId({ ...base, procs: own })).toEqual({ state: "found", convId: U1, source: "argv", pid: 101 });
    // ... but not when its live start time contradicts the snapshot (pid reuse).
    expect(resolvePaneConvId({ ...base, procs: own, readStartTime: () => 999 })).toMatchObject({ state: "unknown" });
  });

  it("fd wins over a conflicting stale argv id after /new (fd-vs-argv pinned)", () => {
    const procs = [proc(100, 1, ["/bin/bash"]), proc(101, 100, ["codex", "resume", U1])];
    expect(resolvePaneConvId({
      tool: "codex", rootPids: [100], cwd, home, env: {}, procs,
      readFdLinks: (pid) => (pid === 101 ? [storePathFor("codex", home, U2)] : []),
      readCwd: () => cwd, readStartTime: () => 100, listStoreFiles: () => [],
    })).toEqual({ state: "found", convId: U2, source: "fd", pid: 101 });
  });

  it("store fallback (no held fd): single post-start file by cwd+pid, else unknown (B3)", () => {
    const procs = [proc(300, 1, ["/bin/bash"]), proc(301, 300, ["vibe"], 1000)];
    const base = {
      tool: "vibe", rootPids: [300], cwd, home, env: {}, procs,
      readFdLinks: () => [], readCwd: () => cwd,
      readStartTime: () => 1000, bootTimeMs: 1_000_000, // CLI start = 1_010_000 ms
    };
    expect(resolvePaneConvId({ ...base, listStoreFiles: () => [
      { path: storePathFor("vibe", home, U1), mtimeMs: 999_000 },
      { path: storePathFor("vibe", home, U2), mtimeMs: 1_020_000 },
    ] })).toEqual({ state: "found", convId: U2, source: "store", pid: 301 });
    // Two post-start ids: ambiguous content must never bind the newest one.
    expect(resolvePaneConvId({ ...base, listStoreFiles: () => [
      { path: storePathFor("vibe", home, U1), mtimeMs: 1_020_000 },
      { path: storePathFor("vibe", home, U2), mtimeMs: 1_030_000 },
    ] })).toMatchObject({ state: "unknown" });
    // Only pre-start files, wrong cwd, or two CLI pids in the tree: unknown.
    expect(resolvePaneConvId({ ...base, listStoreFiles: () => [{ path: storePathFor("vibe", home, U1), mtimeMs: 999_000 }] })).toMatchObject({ state: "unknown" });
    expect(resolvePaneConvId({ ...base, readCwd: () => join(root, "elsewhere"), listStoreFiles: () => [{ path: storePathFor("vibe", home, U2), mtimeMs: 1_020_000 }] })).toMatchObject({ state: "unknown" });
    expect(resolvePaneConvId({ ...base, procs: [...procs, proc(302, 300, ["vibe"], 1000)], listStoreFiles: () => [{ path: storePathFor("vibe", home, U2), mtimeMs: 1_020_000 }] })).toMatchObject({ state: "unknown" });
  });

  it("binds a fresh Muse launch to the writable session log of its serve child", () => {
    const { opts } = musePane();
    expect(resolvePaneConvId(opts)).toEqual({ state: "found", convId: U1, source: "fd", pid: 101 });
    expect(resolvePaneConvId({ ...opts, readBirthTime: () => 999_000 })).toEqual({
      state: "found", convId: U1, source: "fd", pid: 101,
    });
  });

  it.each([
    ["resume", U1],
    buildAgentLaunchArgs({ profile: "muse", prompt: "fixture", model: "fixture", effort: "high", resumeId: U1 }),
    ["--model", "fixture", "resume", "--last"],
  ].map((args) => ({ args })))("binds the serve child's log for Muse argv $args", ({ args }) => {
    const { opts, fds, cli, serve, sessionLog, sessionFds } = musePane(100, args);
    expect(extractCliResumeId("muse", cli.argv)).toBe(args.includes("--last") ? undefined : U1);
    fds.set(cli.pid, [join(dirname(sessionLog(U1)), `cli-${U3}.log`)]);
    const resume = { ...opts, readBirthTime: () => 999_000 };
    expect(resolvePaneConvId(resume)).toEqual({ state: "found", convId: U1, source: "fd", pid: 101 });
    fds.set(serve.pid, sessionFds(U2));
    expect(resolvePaneConvId(resume)).toEqual({ state: "found", convId: U2, source: "fd", pid: 101 });
    expect(resolvePaneConvId({
      ...resume, procs: [...opts.procs, proc(201, 200, ["muse", "--model", "fixture", "resume", U2])],
    })).toMatchObject({ state: "unknown" });
    fds.delete(serve.pid);
    expect(resolvePaneConvId(resume)).toMatchObject({ state: "unknown" });
  });

  it("keeps launch and resume checks for a lone Muse process", () => {
    const { opts, cli, sessionLog } = musePane(100, ["exec", "--json"]);
    const single = {
      ...opts,
      procs: opts.procs.slice(0, 2),
      readFdLinks: (pid: number) => pid === cli.pid ? [sessionLog(U1)] : [],
    };
    const older = { ...single, readBirthTime: () => 999_000 };
    expect(resolvePaneConvId(older)).toMatchObject({ state: "unknown" });
    const resume = (id: string) => ({
      ...older, procs: [opts.procs[0]!, { ...cli, argv: ["muse", "--model", "fixture", "resume", id] }],
    });
    expect(resolvePaneConvId(resume(U1))).toEqual({ state: "found", convId: U1, source: "fd", pid: 101 });
    expect(resolvePaneConvId(resume(U2))).toMatchObject({ state: "unknown" });
    expect(resolvePaneConvId({
      ...single, procs: [opts.procs[0]!, { ...cli, argv: ["muse", "--model", "fixture", "serve"] }],
    })).toMatchObject({ state: "unknown" });
  });

  it.each([["muse-headless.js"], ["muse-headless.js", "muse-outer.js"]])("ignores the h2a supervisors above muse exec (%s, %s)", (...scripts) => {
    const { opts, cli, sessionLog } = musePane(100, ["exec", "--json"]);
    const above = scripts.map((script, i) =>
      proc(300 + i, i === 0 ? 100 : 299 + i, ["/usr/bin/node", `/opt/h2a-runtime/dist/${script}`, cwd]));
    const procs = [opts.procs[0]!, ...above, { ...cli, ppid: 299 + scripts.length }];
    expect(resolvePaneConvId({
      ...opts, procs,
      readStartTime: (pid: number) => procs.find((p) => p.pid === pid)?.startTimeTicks,
      readFdLinks: (pid: number) => pid === cli.pid ? [sessionLog(U1)] : [],
    })).toEqual({ state: "found", convId: U1, source: "fd", pid: 101 });
  });

  it("distinguishes two Muse panes in the same cwd and rejects extra Muse processes in the pane", () => {
    const first = musePane(100);
    const second = musePane(200);
    second.fds.set(second.serve.pid, second.sessionFds(U2));
    const opts = {
      ...first.opts,
      procs: [...first.opts.procs, ...second.opts.procs],
      readStartTime: (pid: number) => first.opts.readStartTime(pid) ?? second.opts.readStartTime(pid),
      readFdLinks: (pid: number) => first.fds.get(pid) ?? second.fds.get(pid) ?? [],
    };
    expect(resolvePaneConvId(opts)).toEqual({ state: "found", convId: U1, source: "fd", pid: 101 });
    expect(resolvePaneConvId({ ...opts, rootPids: [200] })).toEqual({ state: "found", convId: U2, source: "fd", pid: 201 });

    expect(resolvePaneConvId({
      ...opts, procs: [...first.opts.procs, { ...second.cli, ppid: 100 }, second.serve],
    })).toMatchObject({ state: "unknown" });

    second.fds.set(second.serve.pid, second.sessionFds(U1));
    expect(resolvePaneConvId(opts)).toMatchObject({ state: "unknown" });
  });

  it("leaves two Muse conversations unresolved even if only one was created after launch", () => {
    const { opts, fds, serve, sessionLog } = musePane();
    fds.set(serve.pid, [sessionLog(U1), sessionLog(U2)]);
    expect(resolvePaneConvId({
      ...opts, readBirthTime: (path) => path === dirname(sessionLog(U1)) ? 999_000 : 1_010_000,
    })).toEqual({ state: "ambiguous", candidates: [U1, U2] });
  });

  it("requires a direct serve child in the same cwd", () => {
    const { opts, cli, serve } = musePane(100, ["resume", U1]);
    expect(resolvePaneConvId({ ...opts, procs: opts.procs.filter((p) => p.pid !== serve.pid) }))
      .toMatchObject({ state: "unknown" });
    expect(resolvePaneConvId({ ...opts, procs: [...opts.procs.slice(0, 2), { ...serve, ppid: cli.ppid }] }))
      .toMatchObject({ state: "unknown" });
    expect(resolvePaneConvId({ ...opts, readCwd: (pid) => pid === serve.pid ? home : cwd }))
      .toMatchObject({ state: "unknown" });
    expect(resolvePaneConvId({ ...opts, readCwd: () => `${cwd} (deleted)` }))
      .toMatchObject({ state: "unknown" });
  });

  it.each([101, 102])("rechecks Muse PID %i after reading the serve child's descriptors", (pid) => {
    const { opts } = musePane();
    let readDescriptors = false;
    expect(resolvePaneConvId({
      ...opts,
      readFdLinks: (owner) => {
        readDescriptors = true;
        return opts.readFdLinks(owner);
      },
      readStartTime: (owner) => owner === pid && readDescriptors ? 200 : opts.readStartTime(owner),
    })).toMatchObject({ state: "unknown" });
  });

  function pendingMuseFixture(pid: number, sessionClass: "human" | "background") {
    const pane = musePane(pid);
    const bootId = U3;
    const entry: RegistryEntry = {
      id: "muse-pane", tool: "muse", kind: "local-native", cwd, source: "run", sessionClass,
      enrolledAt: "2026-12-21T00:00:00Z", lastSeenAt: "2026-12-21T00:00:00Z",
      pid, pidStartTime: 100, pidBootId: bootId,
    };
    writeFileSync(regPath, JSON.stringify({ version: 1, entries: [entry] }));
    const refresh = { ...pane.opts, registryPath: regPath, currentBootId: bootId };
    return { ...pane, entry, refresh };
  }

  it("persists a Muse conversation created late on the first panel refresh after the cooldown", () => {
    const { entry, refresh, serve, fds, sessionFds } = pendingMuseFixture(100, "human");
    fds.delete(serve.pid);
    refreshPendingMuseConvIds({ ...refresh, nowMs: 0 });
    expect(loadRegistry(regPath)).toEqual({ state: "ok", entries: [entry], unreadable: [] });

    fds.set(serve.pid, sessionFds(U1));
    refreshPendingMuseConvIds({
      ...refresh, nowMs: 4_999,
      get procs(): readonly ProcProcessInfo[] { throw new Error("unexpected process scan during cooldown"); },
    });
    expect(loadRegistry(regPath)).toEqual({ state: "ok", entries: [entry], unreadable: [] });

    refreshPendingMuseConvIds({ ...refresh, nowMs: 5_000 });
    expect(loadRegistry(regPath)).toMatchObject({ state: "ok", entries: [{ ...entry, convId: U1 }] });
  });

  it("retries a background Muse binding after the registry lock is released", () => {
    const { entry, refresh } = pendingMuseFixture(200, "background");
    const lockPath = `${regPath}.lock`;
    writeFileSync(lockPath, "", { flag: "wx" });
    refreshPendingMuseConvIds({ ...refresh, nowMs: 0 });
    expect(loadRegistry(regPath)).toEqual({ state: "ok", entries: [entry], unreadable: [] });
    expect(existsSync(lockPath)).toBe(true);

    rmSync(lockPath);
    refreshPendingMuseConvIds({ ...refresh, nowMs: 5_000 });
    expect(loadRegistry(regPath)).toMatchObject({ state: "ok", entries: [{ ...entry, convId: U1 }] });
  });

  it.each([
    { change: "CLI start time", pid: 300, offset: 1 },
    { change: "serve start time", pid: 400, offset: 2 },
    { change: "held log path", pid: 500, offset: 0 },
  ])("rejects a changed $change during the locked Muse recheck", ({ pid, offset }) => {
    const { entry, refresh, serve, sessionLog } = pendingMuseFixture(pid, "background");
    const lockPath = `${regPath}.lock`;
    const locked = () => existsSync(lockPath);
    refreshPendingMuseConvIds({
      ...refresh, nowMs: 0,
      readStartTime: (owner) => offset !== 0 && owner === pid + offset && locked() ? 999 : refresh.readStartTime(owner),
      readFdLinks: (owner) => offset === 0 && owner === serve.pid && locked()
        ? [resolve(sessionLog(U1), "../../..", "20", U1, "session.jsonl")]
        : refresh.readFdLinks(owner),
    });
    expect(loadRegistry(regPath)).toEqual({ state: "ok", entries: [entry], unreadable: [] });

    refreshPendingMuseConvIds({ ...refresh, nowMs: 5_000 });
    expect(loadRegistry(regPath)).toMatchObject({ state: "ok", entries: [{ ...entry, convId: U1 }] });
  });

  it.each([
    { startTime: undefined, pid: 600 },
    { startTime: 999, pid: 700 },
  ])("skips the process scan for an absent or reused Muse root ($startTime)", ({ startTime, pid }) => {
    const { entry, refresh } = pendingMuseFixture(pid, "human");
    refreshPendingMuseConvIds({
      ...refresh, nowMs: 0,
      readStartTime: () => startTime,
      get procs(): readonly ProcProcessInfo[] { throw new Error("unexpected process scan for stale root"); },
    });
    expect(loadRegistry(regPath)).toEqual({ state: "ok", entries: [entry], unreadable: [] });
  });

  it.skipIf(process.platform !== "linux")("real fd probe: resolves a fixture session file held open by a live child", async () => {
    const fixture = storePathFor("codex", home, U3);
    mkdirSync(dirname(fixture), { recursive: true });
    writeFileSync(fixture, "");
    const child = spawn(process.execPath, ["-e", "const fs=require('fs');fs.openSync(process.argv[1],'a');process.stdout.write('ready');setTimeout(()=>{},30000)", fixture], { cwd, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        child.stdout.once("data", () => resolveReady());
        child.once("error", rejectReady);
        child.once("exit", () => rejectReady(new Error("fixture child exited early")));
      });
      expect(child.pid).toBeDefined();
      // Real defaultListProcProcesses + real /proc/<pid>/fd readlinks + cwd.
      expect(resolvePaneConvId({ tool: "codex", rootPids: [child.pid!], cwd, home, env: {} }))
        .toEqual({ state: "found", convId: U3, source: "fd", pid: child.pid });
    } finally {
      child.kill("SIGKILL");
      if (child.exitCode === null) await Promise.race([
        new Promise<void>((r) => child.once("exit", () => r())),
        new Promise<void>((r) => setTimeout(r, 2000)),
      ]);
    }
  });
});
