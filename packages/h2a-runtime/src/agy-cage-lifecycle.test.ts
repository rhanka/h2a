import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGY_CAGE_OWNERSHIP_SCHEMA,
  AGY_CAGE_SLICE,
  prepareAgyCageRun,
  reconcileOrphanedRuns,
  type LifecycleDeps,
} from "./agy-cage-lifecycle.js";
import { runInTransientScope } from "./lane-scope.js";

const tempRoots: string[] = [];

function makeTempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return realpathSync(dir);
}

function makeFixtureEnv() {
  const root = makeTempRoot("agy-cage-c5-");
  const repoRoot = join(root, "repo");
  const worktree = join(repoRoot, "tmp", "worktrees", "lane-1");
  const trustedRunDir = join(root, "trusted-runs");
  const tmpBase = join(root, "cache-tmp");
  mkdirSync(worktree, { recursive: true });
  mkdirSync(trustedRunDir, { recursive: true });
  mkdirSync(tmpBase, { recursive: true });
  writeFileSync(join(worktree, "sentinel.txt"), "keep-worktree\n");
  return { root, repoRoot, worktree, trustedRunDir, tmpBase };
}

function makeRunningDeps(overrides: Partial<LifecycleDeps> = {}): LifecycleDeps {
  const scopeCg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/h2a-h-cond--lane-1-run-01.scope`;
  const cgMap: Record<string, string> = {
    [`/sys/fs/cgroup${scopeCg}/memory.max`]: String(8 * 1024 ** 3),
    [`/sys/fs/cgroup${scopeCg}/cpu.max`]: "300000 100000",
    [`/sys/fs/cgroup${scopeCg}/io.weight`]: "default 50",
    [`/sys/fs/cgroup${scopeCg}/cgroup.events`]: "populated 0\n",
  };
  return {
    platform: "linux",
    readProcCgroup: () => `0::${scopeCg}\n`,
    readCgroupFile: (p) => {
      const val = cgMap[p];
      if (val === undefined) throw new Error(`ENOENT: ${p}`);
      return val;
    },
    runSystemctl: () => ({ status: 0, stdout: "", stderr: "" }),
    runDocker: () => ({ status: 0, stdout: "", stderr: "" }),
    now: () => new Date("2026-12-15T22:00:00.000Z"),
    ...overrides,
  };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("AGY-CAGE-01 C5 lifecycle", () => {
  it("manifest-before-spawn: persists h2a.lane-ownership.v1 in trustedRunDir before spawn and uses unique run paths", async () => {
    const env = makeFixtureEnv();
    let seenManifestOnSpawn: Record<string, unknown> | undefined;

    const prepared = prepareAgyCageRun(
      {
        runId: "run-01",
        laneName: "lane-1",
        conductor: "h-cond",
        worktree: env.worktree,
        repoRoot: env.repoRoot,
        model: "gemini-4-hydrogen-high",
        briefRef: "sha256:brief-digest-01",
        trustedRunDir: env.trustedRunDir,
        tmpBase: env.tmpBase,
        command: "bwrap",
        args: ["--", "agy"],
        composeProjects: ["lane-1-db"],
      },
      makeRunningDeps(),
    );

    expect(existsSync(prepared.manifestPath)).toBe(true);
    expect(existsSync(prepared.manifest.tmpDir)).toBe(true);
    expect(prepared.manifest.tmpDir.startsWith(env.tmpBase)).toBe(true);

    const deps = makeRunningDeps({
      spawn: () => {
        seenManifestOnSpawn = JSON.parse(readFileSync(prepared.manifestPath, "utf8")) as Record<string, unknown>;
        const child = new EventEmitter() as ChildProcess;
        child.pid = 5150;
        child.kill = (() => true) as ChildProcess["kill"];
        setTimeout(() => child.emit("close", 0, null), 10);
        return child;
      },
    });
    const res = await runInTransientScope(prepared.scopeSpec, deps);
    expect(res.ok).toBe(true);
    expect(seenManifestOnSpawn).toMatchObject({
      schema: AGY_CAGE_OWNERSHIP_SCHEMA,
      runId: "run-01",
      lane: "lane-1",
      conductor: "h-cond",
      slice: AGY_CAGE_SLICE,
      scopeUnit: "h2a-h-cond--lane-1-run-01.scope",
      worktree: env.worktree,
      repoRoot: env.repoRoot,
      model: "gemini-4-hydrogen-high",
      briefRef: "sha256:brief-digest-01",
      tmpDir: prepared.manifest.tmpDir,
      composeProjects: ["lane-1-db"],
      state: "starting",
    });

    // Unique run paths: second run gets distinct manifest/log/tmpDir, and duplicate runId is refused.
    const second = prepareAgyCageRun(
      {
        runId: "run-02",
        laneName: "lane-1",
        conductor: "h-cond",
        worktree: env.worktree,
        repoRoot: env.repoRoot,
        model: "gemini-4-neon-high",
        briefRef: "sha256:brief-digest-02",
        trustedRunDir: env.trustedRunDir,
        tmpBase: env.tmpBase,
        command: "bwrap",
        args: ["--", "agy"],
      },
      makeRunningDeps(),
    );
    expect(second.manifestPath).not.toBe(prepared.manifestPath);
    expect(second.manifest.logFile).not.toBe(prepared.manifest.logFile);
    expect(second.manifest.tmpDir).not.toBe(prepared.manifest.tmpDir);
    expect(() =>
      prepareAgyCageRun(
        {
          runId: "run-01",
          laneName: "lane-1",
          conductor: "h-cond",
          worktree: env.worktree,
          repoRoot: env.repoRoot,
          model: "gemini-4-hydrogen-high",
          briefRef: "sha256:brief-digest-01",
          trustedRunDir: env.trustedRunDir,
          tmpBase: env.tmpBase,
          command: "bwrap",
          args: ["--", "agy"],
        },
        makeRunningDeps(),
      ),
    ).toThrow();

    // If persisting the manifest fails, spawn cannot proceed.
    const roDir = join(env.root, "ro-runs");
    mkdirSync(roDir, { mode: 0o500 });
    expect(() =>
      prepareAgyCageRun(
        {
          runId: "run-03",
          laneName: "lane-1",
          conductor: "h-cond",
          worktree: env.worktree,
          repoRoot: env.repoRoot,
          model: "gemini-4-hydrogen-high",
          briefRef: "sha256:brief-digest-03",
          trustedRunDir: roDir,
          tmpBase: env.tmpBase,
          command: "bwrap",
          args: ["--", "agy"],
        },
        makeRunningDeps(),
      ),
    ).toThrow();
    chmodSync(roDir, 0o700);
  });

  it("signal-cleanup-once: executes scope stop, compose teardown, tmp cleanup, and admission release once and quarantines uncertain stops", async () => {
    const env = makeFixtureEnv();
    const stopCalls: string[][] = [];
    const dockerCalls: string[][] = [];
    let releaseCalls = 0;

    const deps = makeRunningDeps({
      runSystemctl: (args) => {
        stopCalls.push([...args]);
        return { status: 0, stdout: "", stderr: "" };
      },
      runDocker: (args) => {
        dockerCalls.push([...args]);
        return { status: 0, stdout: "", stderr: "" };
      },
      onReleaseAdmission: () => {
        releaseCalls += 1;
      },
    });

    const prepared = prepareAgyCageRun(
      {
        runId: "run-sig",
        laneName: "lane-1",
        conductor: "h-cond",
        worktree: env.worktree,
        repoRoot: env.repoRoot,
        model: "gemini-4-hydrogen-high",
        briefRef: "sha256:sig",
        trustedRunDir: env.trustedRunDir,
        tmpBase: env.tmpBase,
        command: "bwrap",
        args: ["--", "agy"],
        composeProjects: ["proj-sig"],
      },
      deps,
    );

    const emitter = new EventEmitter();
    const detach = prepared.attachSignalHandlers(emitter, () => `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/h2a-h-cond--lane-1-run-01.scope`);
    emitter.emit("SIGTERM");
    emitter.emit("SIGINT");
    const [r1, r2] = await Promise.all([
      prepared.finalize({ exitCode: 1, signal: "SIGTERM" }),
      prepared.finalize({ exitCode: 0 }),
    ]);
    detach();

    expect(r1.state).toBe("cancelled");
    expect(r1.signal).toBe("SIGTERM");
    expect(r2).toEqual(r1);
    expect(stopCalls).toEqual([["--user", "stop", "h2a-h-cond--lane-1-run-sig.scope"]]);
    expect(dockerCalls).toEqual([["compose", "-p", "proj-sig", "down", "-v"]]);
    expect(releaseCalls).toBe(1);
    expect(existsSync(prepared.manifest.tmpDir)).toBe(false);

    // Uncertain stop (populated=1) must quarantine and retain capacity + tmpDir.
    let releaseQuarantined = 0;
    const qScope = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/h2a-h-cond--lane-1-run-q.scope`;
    const qPrepared = prepareAgyCageRun(
      {
        runId: "run-q",
        laneName: "lane-1",
        conductor: "h-cond",
        worktree: env.worktree,
        repoRoot: env.repoRoot,
        model: "gemini-4-neon-high",
        briefRef: "sha256:q",
        trustedRunDir: env.trustedRunDir,
        tmpBase: env.tmpBase,
        command: "bwrap",
        args: ["--", "agy"],
      },
      makeRunningDeps({
        readCgroupFile: (p) => (p === `/sys/fs/cgroup${qScope}/cgroup.events` ? "populated 1\n" : ""),
        onReleaseAdmission: () => {
          releaseQuarantined += 1;
        },
      }),
    );
    const qFinal = await qPrepared.finalize({ exitCode: 1, cgroupPath: qScope });
    expect(qFinal.state).toBe("quarantined");
    expect(qFinal.capacityRetained).toBe(true);
    expect(releaseQuarantined).toBe(0);
    expect(existsSync(qPrepared.manifest.tmpDir)).toBe(true);
  });

  it("foreign-compose-preserved: tears down only host-recorded composeProjects and ignores worktree/tmp/suffix decoys", async () => {
    const env = makeFixtureEnv();
    const dockerCalls: string[][] = [];

    const prepared = prepareAgyCageRun(
      {
        runId: "run-comp",
        laneName: "lane-1",
        conductor: "h-cond",
        worktree: env.worktree,
        repoRoot: env.repoRoot,
        model: "gemini-4-hydrogen-high",
        briefRef: "sha256:comp",
        trustedRunDir: env.trustedRunDir,
        tmpBase: env.tmpBase,
        command: "bwrap",
        args: ["--", "agy"],
        composeProjects: ["owned-proj-1"],
      },
      makeRunningDeps(),
    );

    // Agent-writable decoy files in worktree and runTmp must never grant teardown authority.
    writeFileSync(
      join(env.worktree, ".h2a-lane.json"),
      JSON.stringify({ schema: AGY_CAGE_OWNERSHIP_SCHEMA, composeProjects: ["foreign-from-wt"] }),
    );
    writeFileSync(join(env.worktree, ".h2a-compose-projects"), "foreign-from-file\nforeign-lane-1\n");
    writeFileSync(
      join(prepared.manifest.tmpDir, ".h2a-lane.json"),
      JSON.stringify({ schema: AGY_CAGE_OWNERSHIP_SCHEMA, composeProjects: ["foreign-from-tmp"] }),
    );

    await prepared.finalize({ exitCode: 0 });
    expect(dockerCalls).toEqual([]);

    const preparedWithRecorder = prepareAgyCageRun(
      {
        runId: "run-comp-2",
        laneName: "lane-1",
        conductor: "h-cond",
        worktree: env.worktree,
        repoRoot: env.repoRoot,
        model: "gemini-4-hydrogen-high",
        briefRef: "sha256:comp2",
        trustedRunDir: env.trustedRunDir,
        tmpBase: env.tmpBase,
        command: "bwrap",
        args: ["--", "agy"],
        composeProjects: ["owned-proj-1"],
      },
      makeRunningDeps({
        runDocker: (args) => {
          dockerCalls.push([...args]);
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
    );

    writeFileSync(
      join(preparedWithRecorder.manifest.tmpDir, ".h2a-lane.json"),
      JSON.stringify({ schema: AGY_CAGE_OWNERSHIP_SCHEMA, composeProjects: ["foreign-from-tmp"] }),
    );

    await preparedWithRecorder.finalize({ exitCode: 0 });
    expect(dockerCalls).toEqual([["compose", "-p", "owned-proj-1", "down", "-v"]]);
  });

  it("worktree-never-deleted: deletes only private runTmp, preserves worktree across all outcomes, and refuses unsafe tmpBase", async () => {
    const env = makeFixtureEnv();

    for (const [idx, outcome] of [
      { exitCode: 0 },
      { exitCode: 1, error: "boom" },
      { exitCode: 1, signal: "SIGINT" as const },
    ].entries()) {
      const prepared = prepareAgyCageRun(
        {
          runId: `run-wt-${idx}`,
          laneName: "lane-1",
          conductor: "h-cond",
          worktree: env.worktree,
          repoRoot: env.repoRoot,
          model: "gemini-4-hydrogen-high",
          briefRef: `sha256:wt-${idx}`,
          trustedRunDir: env.trustedRunDir,
          tmpBase: env.tmpBase,
          command: "bwrap",
          args: ["--", "agy"],
        },
        makeRunningDeps(),
      );
      writeFileSync(join(prepared.manifest.tmpDir, "scratch.txt"), "ephemeral");
      await prepared.finalize(outcome);
      expect(existsSync(prepared.manifest.tmpDir)).toBe(false);
      expect(existsSync(env.worktree)).toBe(true);
      expect(readFileSync(join(env.worktree, "sentinel.txt"), "utf8")).toBe("keep-worktree\n");
    }

    const logContent = readFileSync(join(env.trustedRunDir, "worktrees-recorded.log"), "utf8");
    expect(logContent).toContain(`${env.worktree}\tdone`);
    expect(logContent).toContain(`${env.worktree}\tfailed`);
    expect(logContent).toContain(`${env.worktree}\tcancelled`);

    // Refuse unsafe tmpBase overlapping worktree, repoRoot, or host /tmp.
    for (const badTmp of [env.worktree, env.repoRoot, "/tmp", "/var/tmp"]) {
      expect(() =>
        prepareAgyCageRun(
          {
            runId: "run-bad-tmp",
            laneName: "lane-1",
            conductor: "h-cond",
            worktree: env.worktree,
            repoRoot: env.repoRoot,
            model: "gemini-4-hydrogen-high",
            briefRef: "sha256:bad",
            trustedRunDir: env.trustedRunDir,
            tmpBase: badTmp,
            command: "bwrap",
            args: ["--", "agy"],
          },
          makeRunningDeps(),
        ),
      ).toThrow();
    }
  });

  it("orphan-recovery: reconciles interrupted runs in trustedRunDir, preserves worktrees/foreign compose, and quarantines unverified stops", async () => {
    const env = makeFixtureEnv();
    const deadTmp = mkdtempSync(join(env.tmpBase, "run-dead-"));
    const activeTmp = mkdtempSync(join(env.tmpBase, "run-active-"));
    const stuckTmp = mkdtempSync(join(env.tmpBase, "run-stuck-"));
    const deadUnit = "h2a-h-cond--lane-1-run-dead.scope";
    const activeUnit = "h2a-h-cond--lane-1-run-active.scope";
    const stuckUnit = "h2a-h-cond--lane-1-run-stuck.scope";

    const seedManifest = (runId: string, scopeUnit: string, tmpDir: string, extra: Record<string, unknown> = {}) => {
      writeFileSync(
        join(env.trustedRunDir, `${runId}.lane.json`),
        JSON.stringify({
          schema: AGY_CAGE_OWNERSHIP_SCHEMA,
          runId,
          lane: "lane-1",
          conductor: "h-cond",
          slice: AGY_CAGE_SLICE,
          scopeUnit,
          worktree: env.worktree,
          repoRoot: env.repoRoot,
          model: "gemini-4-hydrogen-high",
          briefRef: `sha256:${runId}`,
          tmpDir,
          logFile: join(env.trustedRunDir, `${runId}.log`),
          doneFile: join(env.trustedRunDir, `${runId}.done`),
          reportFile: join(env.trustedRunDir, `${runId}-last.md`),
          composeProjects: extra.composeProjects ?? [],
          startedAt: "2026-12-15T21:00:00.000Z",
          startedEpoch: 1797368400,
          state: "starting",
          ...extra,
        }),
      );
    };

    seedManifest("run-dead", deadUnit, deadTmp, { composeProjects: ["orphan-owned"] });
    seedManifest("run-active", activeUnit, activeTmp, { composeProjects: ["active-owned"] });
    seedManifest("run-stuck", stuckUnit, stuckTmp, { composeProjects: ["stuck-owned"] });
    seedManifest("run-done", "h2a-h-cond--lane-1-run-done.scope", join(env.tmpBase, "gone"), {
      composeProjects: ["already-done-proj"],
      state: "done",
      finalizedAt: "2026-12-15T21:30:00.000Z",
    });

    // Worktree decoy must never be reconciled or trusted.
    writeFileSync(
      join(env.worktree, ".h2a-lane.json"),
      JSON.stringify({ schema: AGY_CAGE_OWNERSHIP_SCHEMA, runId: "decoy", composeProjects: ["foreign-decoy"] }),
    );

    const stopCalls: string[] = [];
    const dockerProjs: string[] = [];
    const released: string[] = [];
    const stuckCg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${stuckUnit}`;
    const activeCg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${activeUnit}`;

    const results = await reconcileOrphanedRuns(
      env.trustedRunDir,
      makeRunningDeps({
        inspectScope: (unit) => {
          if (unit === activeUnit) return { active: true, cgroupPath: activeCg, populated: true };
          if (unit === stuckUnit) return { active: true, cgroupPath: stuckCg, populated: true };
          return { active: false, populated: false };
        },
        runSystemctl: (args) => {
          if (args[0] === "--user" && args[1] === "stop" && args[2]) stopCalls.push(args[2]);
          return { status: 0, stdout: "", stderr: "" };
        },
        readCgroupFile: (p) => {
          if (p === `/sys/fs/cgroup${stuckCg}/cgroup.events`) return "populated 1\n";
          return "populated 0\n";
        },
        runDocker: (args) => {
          if (args[0] === "compose" && args[1] === "-p" && args[2]) dockerProjs.push(args[2]);
          return { status: 0, stdout: "", stderr: "" };
        },
        onReleaseAdmission: (m) => {
          released.push(m.runId);
        },
      }),
    );

    expect(results.map((r) => [r.runId, r.state, r.recovered])).toEqual([
      ["run-active", "interrupted", true],
      ["run-dead", "interrupted", true],
      ["run-stuck", "quarantined", true],
    ]);
    expect(stopCalls.sort()).toEqual([activeUnit, stuckUnit].sort());
    expect(dockerProjs.sort()).toEqual(["active-owned", "orphan-owned"].sort());
    expect(released.sort()).toEqual(["run-active", "run-dead"].sort());
    expect(existsSync(deadTmp)).toBe(false);
    expect(existsSync(activeTmp)).toBe(false);
    expect(existsSync(stuckTmp)).toBe(true);
    expect(existsSync(env.worktree)).toBe(true);
    expect(readFileSync(join(env.worktree, "sentinel.txt"), "utf8")).toBe("keep-worktree\n");
  });
});
