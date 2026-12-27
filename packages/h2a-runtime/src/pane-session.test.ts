import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
        proc(101, 100, [tool]),
        proc(200, 1, ["/bin/bash"]),
        proc(201, 200, [tool]),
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

  it("picks up an id switch (/new) inside a pane and refreshes the registry row", () => {
    enroll(
      { id: "pane-a", tool: "muse", kind: "local-native", cwd, source: "run", sessionClass: "human", convId: U1, pid: 101 },
      regPath,
    );
    const procs = [proc(100, 1, ["/bin/bash"]), proc(101, 100, ["muse"])];
    let activeId = U1;
    const entry = (loadRegistry(regPath) as { state: "ok"; entries: RegistryEntry[] }).entries[0]!;

    const first = refreshPaneConvId(entry, [100], {
      home,
      env: {},
      procs,
      readFdLinks: (pid) => (pid === 101 ? [storePathFor("muse", home, activeId)] : []),
      readCwd: () => cwd,
      readStartTime: () => 100,
      bootTimeMs: 1_000_000,
      readBirthTime: () => 1_010_000,
      registryPath: regPath,
    });
    expect(first).toEqual({ state: "found", convId: U1, source: "fd", pid: 101 });

    // Simulate /new inside the same pane: fd switches from U1 to U2.
    activeId = U2;
    const switched = refreshPaneConvId(entry, [100], {
      home,
      env: {},
      procs,
      readFdLinks: (pid) => (pid === 101 ? [storePathFor("muse", home, activeId)] : []),
      readCwd: () => cwd,
      readStartTime: () => 100,
      bootTimeMs: 1_000_000,
      readBirthTime: () => 1_010_000,
      registryPath: regPath,
    });
    expect(switched).toEqual({ state: "found", convId: U2, source: "fd", pid: 101 });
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

  function museIndexFixture() {
    const store = dirname(sessionStoreRoots("muse", home, {})[0]!);
    const indexPath = join(store, "session-index.db");
    const log = (id: string) => join(store, "sessions", id, "events.jsonl");
    const cli = proc(101, 100, ["muse"]);
    const fds: string[] = [];
    const procs = [proc(100, 1, ["bash"]), cli, proc(201, 1, ["muse"])];
    const opts = {
      tool: "muse", rootPids: [100], cwd, home, env: {}, procs,
      readFdLinks: (pid: number) => pid === cli.pid ? fds : [],
      readCwd: () => cwd, readStartTime: () => 100, bootTimeMs: 1_000_000,
    };
    const openIndex = () => {
      mkdirSync(store, { recursive: true });
      const db = new DatabaseSync(indexPath);
      db.exec(`CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY, session_log_path TEXT UNIQUE,
        workspace_root TEXT, created_at_us INTEGER
      )`);
      return db;
    };
    return { opts, indexPath, fds, openIndex, log };
  }

  it("binds a unique indexed session only with ownership, exact cwd, and post-launch creation", () => {
    const { opts, fds, openIndex, log } = museIndexFixture();
    const db = openIndex();
    try {
      const insert = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)");
      insert.run(U1, log(U1), cwd, 1_002_000_000);
      insert.run(U2, log(U2), join(cwd, "other"), 1_002_000_000);
      insert.run(U3, log(U3), cwd, 999_000_000);
      fds.push(log(U2), log(U3));
      expect(resolvePaneConvId(opts)).toMatchObject({ state: "unknown" });
      fds.push(log(U1));
      expect(resolvePaneConvId(opts)).toEqual({ state: "found", convId: U1, source: "store", pid: 101 });
      expect(resolvePaneConvId({ ...opts, readFdLinks: () => [log(U1)] })).toMatchObject({ state: "unknown" });
      expect(resolvePaneConvId({ ...opts, readStartTime: () => 200 })).toMatchObject({ state: "unknown" });
    } finally {
      db.close();
    }
  });

  it("leaves two process-owned post-launch index candidates unresolved", () => {
    const { opts, fds, openIndex, log } = museIndexFixture();
    const db = openIndex();
    try {
      const insert = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)");
      insert.run(U1, log(U1), cwd, 1_002_000_000);
      insert.run(U2, log(U2), cwd, 1_003_000_000);
      fds.push(log(U1), log(U2));
      expect(resolvePaneConvId(opts)).toEqual({ state: "ambiguous", candidates: [U1, U2] });
    } finally {
      db.close();
    }
  });

  it("persists the conversation created after launch on a later panel refresh", () => {
    const { opts, fds, openIndex, log } = museIndexFixture();
    const bootId = U3;
    const entry: RegistryEntry = {
      id: "muse-pane", tool: "muse", kind: "local-native", cwd, source: "run", sessionClass: "human",
      enrolledAt: "2026-12-21T00:00:00Z", lastSeenAt: "2026-12-21T00:00:00Z",
      pid: 100, pidStartTime: 100, pidBootId: bootId,
    };
    writeFileSync(regPath, JSON.stringify({ version: 1, entries: [entry] }));
    const refresh = { ...opts, registryPath: regPath, currentBootId: bootId };
    refreshPendingMuseConvIds(refresh);
    expect(loadRegistry(regPath)).toEqual({ state: "ok", entries: [entry], unreadable: [] });
    const db = openIndex();
    try {
      db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)").run(U1, log(U1), cwd, 1_200_000_000);
      fds.push(log(U1));
      refreshPendingMuseConvIds(refresh);
      expect(loadRegistry(regPath)).toMatchObject({ state: "ok", entries: [{ ...entry, convId: U1 }] });
    } finally {
      db.close();
    }
  });

  it("leaves an unverified conversation empty when the index is missing or locked", () => {
    const { opts, indexPath, fds, openIndex, log } = museIndexFixture();
    fds.push(log(U1));
    expect(resolvePaneConvId(opts)).toMatchObject({ state: "unknown" });
    expect(existsSync(indexPath)).toBe(false);
    const db = openIndex();
    try {
      db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)").run(U1, log(U1), cwd, 1_002_000_000);
      db.exec("BEGIN EXCLUSIVE");
      expect(resolvePaneConvId(opts)).toMatchObject({ state: "unknown" });
      db.exec("ROLLBACK");
      expect(resolvePaneConvId(opts)).toMatchObject({ state: "found", convId: U1 });
    } finally {
      db.close();
    }
  });

  it("recognizes an explicit Muse resume UUID without requiring a new index row", () => {
    const { opts } = museIndexFixture();
    const resume = (ref: string) => ({
      ...opts, procs: [proc(100, 1, ["bash"]), proc(101, 100, ["muse", "resume", ref])],
    });
    expect(resolvePaneConvId(resume(U1))).toEqual({ state: "found", convId: U1, source: "argv", pid: 101 });
    expect(resolvePaneConvId(resume("a-session-name"))).toMatchObject({ state: "unknown" });
    expect(resolvePaneConvId(resume("--last"))).toMatchObject({ state: "unknown" });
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
