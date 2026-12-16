import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGY_CAGE_OWNERSHIP_SCHEMA,
  AGY_CAGE_SLICE,
  buildAgyScopeSpec,
  prepareAgyCageRun,
  reconcileOrphanedRuns,
  type LifecycleDeps,
} from "./agy-cage-lifecycle.js";
import { buildTransientScopeArgs, runInTransientScope } from "./lane-scope.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SCRATCH = join(process.env.H2A_TEST_STATE_ROOT?.trim() || join(REPO_ROOT, ".tmp"), "agy-cage-c5");
const CENTRAL_CG = "/user.slice/user-1000.slice/user@1000.service/h2a-mcp-central.scope";
const tempRoots: string[] = [];

function makeTempRoot(prefix: string): string {
  mkdirSync(SCRATCH, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(SCRATCH, prefix)));
  tempRoots.push(dir);
  return dir;
}

function makeFixtureEnv() {
  const root = makeTempRoot("fx-");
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

function makeScopeDeps(unit: string, invocationId: string, overrides: Partial<LifecycleDeps> = {}): LifecycleDeps {
  const scopeCg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${unit}`;
  const cgMap: Record<string, string> = {
    [`/sys/fs/cgroup${scopeCg}/memory.high`]: String(6 * 1024 ** 3),
    [`/sys/fs/cgroup${scopeCg}/memory.max`]: String(8 * 1024 ** 3),
    [`/sys/fs/cgroup${scopeCg}/pids.max`]: "256",
    [`/sys/fs/cgroup${scopeCg}/cpu.max`]: "300000 100000",
    [`/sys/fs/cgroup${scopeCg}/io.weight`]: "default 50",
    [`/sys/fs/cgroup${scopeCg}/cgroup.events`]: "populated 0\n",
  };
  return {
    platform: "linux",
    readProcCgroup: (pid) => (pid === "self" ? `0::${CENTRAL_CG}\n` : `0::${scopeCg}\n`),
    readCgroupFile: (p) => {
      const val = cgMap[p];
      if (val === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      return val;
    },
    runSystemctl: (args) => {
      if (args[1] === "stop") return { status: 0, stdout: "", stderr: "" };
      return {
        status: 0,
        stdout:
          `LoadState=loaded\nActiveState=inactive\nControlGroup=${scopeCg}\n` +
          `InvocationID=${invocationId}\nRuntimeMaxUSec=14400s\n`,
        stderr: "",
      };
    },
    runDocker: () => ({ status: 0, stdout: "", stderr: "" }),
    onReleaseAdmission: () => {},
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
  it("manifest-before-spawn: constructs AGY envelope, persists h2a.lane-ownership.v1 + independent alloc before spawn, and uses unique run paths", async () => {
    const agySpec = buildAgyScopeSpec({
      conductor: "h-cond",
      laneName: "lane-1",
      runId: "run-01",
      command: "bwrap",
      args: ["--ro-bind", "/", "/", "--", "agy"],
      cwd: "/repo/tmp/worktrees/lane-1",
      tasksMax: 128,
      centralCgroup: CENTRAL_CG,
    });
    expect(buildTransientScopeArgs(agySpec)).toEqual([
      "--user",
      "--scope",
      "--slice=h2a-agents.slice",
      "--unit=h2a-h-cond--lane-1-run-01.scope",
      "--nice=19",
      "-p",
      "MemoryHigh=6G",
      "-p",
      "MemoryMax=8G",
      "-p",
      "TasksMax=128",
      "-p",
      "CPUQuota=300%",
      "-p",
      "IOWeight=50",
      "-p",
      "RuntimeMaxSec=14400s",
      "--",
      "bwrap",
      "--ro-bind",
      "/",
      "/",
      "--",
      "agy",
    ]);

    const env = makeFixtureEnv();
    expect(env.root.startsWith("/tmp")).toBe(false);
    expect(env.root.startsWith("/var/tmp")).toBe(false);
    let seenManifestOnSpawn: Record<string, unknown> | undefined;
    let seenAllocOnSpawn: Record<string, unknown> | undefined;

    const unit = "h2a-h-cond--lane-1-run-01.scope";
    const scopeCg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${unit}`;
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
        centralCgroup: CENTRAL_CG,
        command: "bwrap",
        args: ["--", "agy"],
        composeProjects: ["lane-1-db"],
      },
      makeScopeDeps(unit, "inv-01"),
    );

    expect(existsSync(prepared.manifestPath)).toBe(true);
    expect(existsSync(join(env.trustedRunDir, "run-01.alloc.json"))).toBe(true);
    expect(existsSync(prepared.manifest.tmpDir)).toBe(true);
    expect(prepared.manifest.tmpDir.startsWith(env.tmpBase)).toBe(true);

    let stopped = false;
    const res = await runInTransientScope(
      prepared.scopeSpec,
      makeScopeDeps(unit, "inv-01", {
        spawn: () => {
          seenManifestOnSpawn = JSON.parse(readFileSync(prepared.manifestPath, "utf8")) as Record<string, unknown>;
          seenAllocOnSpawn = JSON.parse(
            readFileSync(join(env.trustedRunDir, "run-01.alloc.json"), "utf8"),
          ) as Record<string, unknown>;
          const child = new EventEmitter() as ChildProcess & { pid?: number };
          child.pid = 5150;
          child.kill = (() => true) as ChildProcess["kill"];
          setTimeout(() => child.emit("close", 0, null), 10);
          return child;
        },
        runSystemctl: (args) => {
          if (args[1] === "stop") {
            stopped = true;
            return { status: 0, stdout: "", stderr: "" };
          }
          return {
            status: 0,
            stdout:
              `LoadState=loaded\nActiveState=${stopped ? "inactive" : "active"}\nControlGroup=${scopeCg}\n` +
              `InvocationID=inv-01\nRuntimeMaxUSec=14400s\n`,
            stderr: "",
          };
        },
      }),
    );
    expect(res.ok).toBe(true);
    expect(seenManifestOnSpawn).toMatchObject({
      schema: AGY_CAGE_OWNERSHIP_SCHEMA,
      runId: "run-01",
      lane: "lane-1",
      conductor: "h-cond",
      slice: AGY_CAGE_SLICE,
      scopeUnit: unit,
      worktree: env.worktree,
      repoRoot: env.repoRoot,
      model: "gemini-4-hydrogen-high",
      briefRef: "sha256:brief-digest-01",
      tmpDir: prepared.manifest.tmpDir,
      composeProjects: ["lane-1-db"],
      state: "starting",
    });
    expect(seenAllocOnSpawn).toMatchObject({
      runId: "run-01",
      scopeUnit: unit,
      tmpDir: prepared.manifest.tmpDir,
      composeProjects: ["lane-1-db"],
    });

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
        centralCgroup: CENTRAL_CG,
        command: "bwrap",
        args: ["--", "agy"],
      },
      makeScopeDeps("h2a-h-cond--lane-1-run-02.scope", "inv-02"),
    );
    expect(second.manifestPath).not.toBe(prepared.manifestPath);
    expect(second.manifest.logFile).not.toBe(prepared.manifest.logFile);
    expect(second.manifest.tmpDir).not.toBe(prepared.manifest.tmpDir);

    // Deterministic injected write failure: if persisting manifest fails, spawn cannot proceed and tmpDir is cleaned.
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
          trustedRunDir: env.trustedRunDir,
          tmpBase: env.tmpBase,
          centralCgroup: CENTRAL_CG,
          command: "bwrap",
          args: ["--", "agy"],
        },
        makeScopeDeps("h2a-h-cond--lane-1-run-03.scope", "inv-03", {
          writeFile: () => {
            throw Object.assign(new Error("EIO: injected manifest write failure"), { code: "EIO" });
          },
        }),
      ),
    ).toThrow("EIO: injected manifest write failure");
  });

  it("signal-cleanup-once: executes scope stop, compose teardown, tmp cleanup, and release once, keeps pending state until authoritative child completion, persists full late result, refuses null exit as done, and quarantines unverified stops", async () => {
    const env = makeFixtureEnv();
    const stopCalls: string[][] = [];
    const dockerCalls: string[][] = [];
    let releaseCalls = 0;

    const sigUnit = "h2a-h-cond--lane-1-run-sig.scope";
    const sigCg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${sigUnit}`;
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
        centralCgroup: CENTRAL_CG,
        command: "bwrap",
        args: ["--", "agy"],
        composeProjects: ["proj-sig"],
      },
      makeScopeDeps(sigUnit, "inv-sig", {
        tmpBase: env.tmpBase,
        runSystemctl: (args) => {
          if (args[1] === "stop") {
            stopCalls.push([...args]);
            return { status: 0, stdout: "", stderr: "" };
          }
          return {
            status: 0,
            stdout:
              `LoadState=loaded\nActiveState=inactive\nControlGroup=${sigCg}\n` +
              `InvocationID=inv-sig\nRuntimeMaxUSec=14400s\n`,
            stderr: "",
          };
        },
        runDocker: (args) => {
          dockerCalls.push([...args]);
          if (args[0] === "ps") return { status: 0, stdout: "run-sig\t" + sigUnit + "\n", stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        },
        onReleaseAdmission: () => {
          releaseCalls += 1;
        },
      }),
    );
    prepared.recordScopeStarted({ cgroupPath: sigCg, invocationId: "inv-sig" });

    const emitter = new EventEmitter();
    const detach = prepared.attachSignalHandlers(emitter, () => ({ cgroupPath: sigCg, invocationId: "inv-sig" }));
    emitter.emit("SIGTERM");
    emitter.emit("SIGINT");
    const [r1, r2] = await Promise.all([
      prepared.finalize({ exitCode: 1, signal: "SIGTERM", cgroupPath: sigCg, invocationId: "inv-sig" }),
      prepared.finalize({ exitCode: 0, cgroupPath: sigCg, invocationId: "inv-sig" }),
    ]);
    detach();

    expect(r1.state).toBe("cancelled");
    expect(r1.signal).toBe("SIGTERM");
    expect(r1.exitCode).toBe(1);
    expect(r1.finalizedAt).toBeDefined();
    expect(r2).toEqual(r1);
    expect(stopCalls).toEqual([["--user", "stop", sigUnit]]);
    expect(dockerCalls.some((a) => a[0] === "compose" && a[2] === "proj-sig" && a[3] === "down")).toBe(true);
    expect(releaseCalls).toBe(1);
    expect(existsSync(prepared.manifest.tmpDir)).toBe(false);

    // Exercise the REAL asynchronous signal waiter (>500ms delay): must stay in pending state until child completes!
    let mergeStops = 0;
    let mergeReleases = 0;
    let waiterEntered = false;
    let releaseChild!: () => void;
    const childGate = new Promise<void>((r) => {
      releaseChild = r;
    });
    const mergeUnit = "h2a-h-cond--lane-1-run-merge.scope";
    const mergeCg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${mergeUnit}`;
    const mergePrepared = prepareAgyCageRun(
      {
        runId: "run-merge",
        laneName: "lane-1",
        conductor: "h-cond",
        worktree: env.worktree,
        repoRoot: env.repoRoot,
        model: "gemini-4-hydrogen-high",
        briefRef: "sha256:merge",
        trustedRunDir: env.trustedRunDir,
        tmpBase: env.tmpBase,
        centralCgroup: CENTRAL_CG,
        command: "bwrap",
        args: ["--", "agy"],
      },
      makeScopeDeps(mergeUnit, "inv-merge", {
        tmpBase: env.tmpBase,
        runSystemctl: (args) => {
          if (args[1] === "stop") {
            mergeStops += 1;
            return { status: 0, stdout: "", stderr: "" };
          }
          return {
            status: 0,
            stdout:
              `LoadState=loaded\nActiveState=inactive\nControlGroup=${mergeCg}\n` +
              `InvocationID=inv-merge\nRuntimeMaxUSec=14400s\n`,
            stderr: "",
          };
        },
        onReleaseAdmission: () => {
          mergeReleases += 1;
        },
      }),
    );
    mergePrepared.recordScopeStarted({ cgroupPath: mergeCg, invocationId: "inv-merge" });
    const mergeEmitter = new EventEmitter();
    const detachMerge = mergePrepared.attachSignalHandlers(
      mergeEmitter,
      () => ({ cgroupPath: mergeCg, invocationId: "inv-merge" }),
      async () => {
        waiterEntered = true;
        await childGate;
        return {
          exitCode: 143,
          signal: "SIGTERM",
          error: "child-exited-late",
          cgroupPath: mergeCg,
          invocationId: "inv-merge",
        };
      },
    );
    mergeEmitter.emit("SIGTERM");
    // Yield so microtask runs and enters the real async child waiter, well past 500ms without finalizing prematurely.
    await new Promise((r) => setTimeout(r, 550));
    expect(waiterEntered).toBe(true);
    expect(mergeStops).toBe(1);
    expect(mergeReleases).toBe(0);
    expect(existsSync(mergePrepared.manifest.tmpDir)).toBe(true);
    const pendingDisk = JSON.parse(readFileSync(mergePrepared.manifestPath, "utf8")) as Record<string, unknown>;
    expect(pendingDisk.state).toBe("stopping");
    expect(pendingDisk.finalizedAt).toBeUndefined();
    expect(pendingDisk.capacityRetained).toBe(true);

    releaseChild();
    const mergedRes = await mergePrepared.finalize({ cgroupPath: mergeCg, invocationId: "inv-merge" });
    detachMerge();
    expect(mergedRes.state).toBe("cancelled");
    expect(mergedRes.exitCode).toBe(143);
    expect(mergedRes.error).toBe("child-exited-late");
    expect(mergedRes.finalizedAt).toBeDefined();
    expect(mergeStops).toBe(1);
    expect(mergeReleases).toBe(1);

    // Signal without childWaiter keeps pending state until late finalize(), persists full late result, and updates cache.
    let lateStops = 0;
    let lateReleases = 0;
    const lateUnit = "h2a-h-cond--lane-1-run-late.scope";
    const lateCg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${lateUnit}`;
    const latePrepared = prepareAgyCageRun(
      {
        runId: "run-late",
        laneName: "lane-1",
        conductor: "h-cond",
        worktree: env.worktree,
        repoRoot: env.repoRoot,
        model: "gemini-4-hydrogen-high",
        briefRef: "sha256:late",
        trustedRunDir: env.trustedRunDir,
        tmpBase: env.tmpBase,
        centralCgroup: CENTRAL_CG,
        command: "bwrap",
        args: ["--", "agy"],
      },
      makeScopeDeps(lateUnit, "inv-late", {
        tmpBase: env.tmpBase,
        runSystemctl: (args) => {
          if (args[1] === "stop") {
            lateStops += 1;
            return { status: 0, stdout: "", stderr: "" };
          }
          return {
            status: 0,
            stdout:
              `LoadState=loaded\nActiveState=inactive\nControlGroup=${lateCg}\n` +
              `InvocationID=inv-late\nRuntimeMaxUSec=14400s\n`,
            stderr: "",
          };
        },
        onReleaseAdmission: () => {
          lateReleases += 1;
        },
      }),
    );
    latePrepared.recordScopeStarted({ cgroupPath: lateCg, invocationId: "inv-late" });
    const lateEmitter = new EventEmitter();
    const detachLate = latePrepared.attachSignalHandlers(lateEmitter, () => ({
      cgroupPath: lateCg,
      invocationId: "inv-late",
    }));
    lateEmitter.emit("SIGINT");
    await new Promise((r) => setTimeout(r, 20));
    expect(lateStops).toBe(1);
    expect(lateReleases).toBe(0);
    expect(existsSync(latePrepared.manifest.tmpDir)).toBe(true);
    const latePending = JSON.parse(readFileSync(latePrepared.manifestPath, "utf8")) as Record<string, unknown>;
    expect(latePending.state).toBe("stopping");
    expect(latePending.finalizedAt).toBeUndefined();

    const lateFinal = await latePrepared.finalize({
      exitCode: 130,
      signal: "SIGINT",
      error: "full-late-error",
      cgroupPath: lateCg,
      invocationId: "inv-late",
    });
    const lateCached = await latePrepared.finalize({});
    detachLate();
    expect(lateFinal).toMatchObject({
      state: "cancelled",
      exitCode: 130,
      signal: "SIGINT",
      error: "full-late-error",
      capacityRetained: false,
    });
    expect(lateFinal.finalizedAt).toBeDefined();
    expect(lateCached).toEqual(lateFinal);
    expect(lateStops).toBe(1);
    expect(lateReleases).toBe(1);

    // Missing or null exitCode is NEVER "done".
    const nullUnit = "h2a-h-cond--lane-1-run-null.scope";
    const nullPrepared = prepareAgyCageRun(
      {
        runId: "run-null",
        laneName: "lane-1",
        conductor: "h-cond",
        worktree: env.worktree,
        repoRoot: env.repoRoot,
        model: "gemini-4-hydrogen-high",
        briefRef: "sha256:null",
        trustedRunDir: env.trustedRunDir,
        tmpBase: env.tmpBase,
        centralCgroup: CENTRAL_CG,
        command: "bwrap",
        args: ["--", "agy"],
      },
      makeScopeDeps(nullUnit, "inv-null", { tmpBase: env.tmpBase }),
    );
    const nullRes = await nullPrepared.finalize({
      exitCode: null,
      cgroupPath: `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${nullUnit}`,
      invocationId: "inv-null",
    });
    expect(nullRes.state).toBe("failed");

    // Uncertain stop (populated=1) must quarantine, retain capacity + tmpDir, and NEVER set finalizedAt.
    let releaseQuarantined = 0;
    const qUnit = "h2a-h-cond--lane-1-run-q.scope";
    const qScope = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${qUnit}`;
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
        centralCgroup: CENTRAL_CG,
        command: "bwrap",
        args: ["--", "agy"],
      },
      makeScopeDeps(qUnit, "inv-q", {
        tmpBase: env.tmpBase,
        readCgroupFile: (p) => (p === `/sys/fs/cgroup${qScope}/cgroup.events` ? "populated 1\n" : ""),
        onReleaseAdmission: () => {
          releaseQuarantined += 1;
        },
      }),
    );
    const qFinal = await qPrepared.finalize({ exitCode: 1, cgroupPath: qScope, invocationId: "inv-q" });
    expect(qFinal.state).toBe("quarantined");
    expect(qFinal.capacityRetained).toBe(true);
    expect(qFinal.finalizedAt).toBeUndefined();
    expect(releaseQuarantined).toBe(0);
    expect(existsSync(qPrepared.manifest.tmpDir)).toBe(true);
  });

  it("foreign-compose-preserved: tears down only host-recorded lane-owned composeProjects with positive ownership, rejects empty Docker listings, and ignores decoys", async () => {
    const env = makeFixtureEnv();
    const dockerCalls: string[][] = [];
    const compUnit = "h2a-h-cond--lane-1-run-comp.scope";
    const compCg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${compUnit}`;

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
        centralCgroup: CENTRAL_CG,
        command: "bwrap",
        args: ["--", "agy"],
        composeProjects: ["owned-proj-1"],
      },
      makeScopeDeps(compUnit, "inv-comp", {
        tmpBase: env.tmpBase,
        runDocker: (args) => {
          dockerCalls.push([...args]);
          if (args[0] === "ps") return { status: 0, stdout: `run-comp\t${compUnit}\n`, stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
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

    const compDone = await prepared.finalize({ exitCode: 0, cgroupPath: compCg, invocationId: "inv-comp" });
    expect(compDone.state).toBe("done");
    expect(dockerCalls.filter((a) => a[0] === "compose")).toEqual([["compose", "-p", "owned-proj-1", "down", "-v"]]);

    // Positive Compose ownership check: if live container labels belong to a foreign run, refuse down -v!
    const foreignCalls: string[][] = [];
    const fUnit = "h2a-h-cond--lane-1-run-comp-f.scope";
    const fCg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${fUnit}`;
    const foreignLabelRun = prepareAgyCageRun(
      {
        runId: "run-comp-f",
        laneName: "lane-1",
        conductor: "h-cond",
        worktree: env.worktree,
        repoRoot: env.repoRoot,
        model: "gemini-4-hydrogen-high",
        briefRef: "sha256:compf",
        trustedRunDir: env.trustedRunDir,
        tmpBase: env.tmpBase,
        centralCgroup: CENTRAL_CG,
        command: "bwrap",
        args: ["--", "agy"],
        composeProjects: ["colliding-proj"],
      },
      makeScopeDeps(fUnit, "inv-compf", {
        tmpBase: env.tmpBase,
        runDocker: (args) => {
          foreignCalls.push([...args]);
          if (args[0] === "ps") return { status: 0, stdout: "foreign-run\th2a-other.scope\n", stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
    );
    const fRes = await foreignLabelRun.finalize({ exitCode: 0, cgroupPath: fCg, invocationId: "inv-compf" });
    expect(foreignCalls.some((a) => a[0] === "compose" && a[3] === "down")).toBe(false);
    expect(fRes.state).toBe("cleanup-pending");
    expect(fRes.finalizedAt).toBeUndefined();
    expect(fRes.capacityRetained).toBe(true);

    // Empty Docker listing NEVER authorizes down -v!
    const emptyCalls: string[][] = [];
    const eUnit = "h2a-h-cond--lane-1-run-comp-empty.scope";
    const eCg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${eUnit}`;
    const emptyPsRun = prepareAgyCageRun(
      {
        runId: "run-comp-empty",
        laneName: "lane-1",
        conductor: "h-cond",
        worktree: env.worktree,
        repoRoot: env.repoRoot,
        model: "gemini-4-hydrogen-high",
        briefRef: "sha256:comp-empty",
        trustedRunDir: env.trustedRunDir,
        tmpBase: env.tmpBase,
        centralCgroup: CENTRAL_CG,
        command: "bwrap",
        args: ["--", "agy"],
        composeProjects: ["empty-ps-proj"],
      },
      makeScopeDeps(eUnit, "inv-empty", {
        tmpBase: env.tmpBase,
        runDocker: (args) => {
          emptyCalls.push([...args]);
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
    );
    const emptyRes = await emptyPsRun.finalize({ exitCode: 0, cgroupPath: eCg, invocationId: "inv-empty" });
    expect(emptyCalls.some((a) => a[0] === "compose" && a[3] === "down")).toBe(false);
    expect(emptyRes.state).toBe("cleanup-pending");
    expect(emptyRes.finalizedAt).toBeUndefined();
    expect(emptyRes.capacityRetained).toBe(true);
  });

  it("worktree-never-deleted: deletes only private runTmp, preserves worktree across all outcomes, persists retryable docker/missing-release failures, and refuses unsafe tmpBase", async () => {
    const env = makeFixtureEnv();

    for (const [idx, outcome] of [
      { exitCode: 0 },
      { exitCode: 1, error: "boom" },
      { exitCode: 1, signal: "SIGINT" as const },
    ].entries()) {
      const unit = `h2a-h-cond--lane-1-run-wt-${idx}.scope`;
      const cg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${unit}`;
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
          centralCgroup: CENTRAL_CG,
          command: "bwrap",
          args: ["--", "agy"],
        },
        makeScopeDeps(unit, `inv-wt-${idx}`, { tmpBase: env.tmpBase }),
      );
      writeFileSync(join(prepared.manifest.tmpDir, "scratch.txt"), "ephemeral");
      await prepared.finalize({ ...outcome, cgroupPath: cg, invocationId: `inv-wt-${idx}` });
      expect(existsSync(prepared.manifest.tmpDir)).toBe(false);
      expect(existsSync(env.worktree)).toBe(true);
      expect(readFileSync(join(env.worktree, "sentinel.txt"), "utf8")).toBe("keep-worktree\n");
    }

    const logContent = readFileSync(join(env.trustedRunDir, "worktrees-recorded.log"), "utf8");
    expect(logContent).toContain(`${env.worktree}\tdone`);
    expect(logContent).toContain(`${env.worktree}\tfailed`);
    expect(logContent).toContain(`${env.worktree}\tcancelled`);

    // Docker failure persists retryable cleanup-pending, retains capacity, and omits finalizedAt.
    let dockerFailReleases = 0;
    const dfUnit = "h2a-h-cond--lane-1-run-dfail.scope";
    const dfCg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${dfUnit}`;
    const dfPrepared = prepareAgyCageRun(
      {
        runId: "run-dfail",
        laneName: "lane-1",
        conductor: "h-cond",
        worktree: env.worktree,
        repoRoot: env.repoRoot,
        model: "gemini-4-hydrogen-high",
        briefRef: "sha256:dfail",
        trustedRunDir: env.trustedRunDir,
        tmpBase: env.tmpBase,
        centralCgroup: CENTRAL_CG,
        command: "bwrap",
        args: ["--", "agy"],
        composeProjects: ["retry-proj"],
      },
      makeScopeDeps(dfUnit, "inv-df", {
        tmpBase: env.tmpBase,
        runDocker: (args) =>
          args[0] === "compose"
            ? { status: 1, stdout: "", stderr: "docker daemon error" }
            : { status: 0, stdout: `run-dfail\t${dfUnit}\n`, stderr: "" },
        onReleaseAdmission: () => {
          dockerFailReleases += 1;
        },
      }),
    );
    const dfRes = await dfPrepared.finalize({ exitCode: 0, cgroupPath: dfCg, invocationId: "inv-df" });
    expect(dfRes.state).toBe("cleanup-pending");
    expect(dfRes.capacityRetained).toBe(true);
    expect(dfRes.finalizedAt).toBeUndefined();
    expect(dockerFailReleases).toBe(0);

    // Admission release failure OR missing onReleaseAdmission callback persists release-pending, NEVER succeeds!
    const rfUnit = "h2a-h-cond--lane-1-run-rfail.scope";
    const rfCg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${rfUnit}`;
    const rfPrepared = prepareAgyCageRun(
      {
        runId: "run-rfail",
        laneName: "lane-1",
        conductor: "h-cond",
        worktree: env.worktree,
        repoRoot: env.repoRoot,
        model: "gemini-4-hydrogen-high",
        briefRef: "sha256:rfail",
        trustedRunDir: env.trustedRunDir,
        tmpBase: env.tmpBase,
        centralCgroup: CENTRAL_CG,
        command: "bwrap",
        args: ["--", "agy"],
      },
      makeScopeDeps(rfUnit, "inv-rf", {
        tmpBase: env.tmpBase,
        onReleaseAdmission: () => {
          throw new Error("admission lock timeout");
        },
      }),
    );
    const rfRes = await rfPrepared.finalize({ exitCode: 0, cgroupPath: rfCg, invocationId: "inv-rf" });
    expect(rfRes.state).toBe("release-pending");
    expect(rfRes.capacityRetained).toBe(true);
    expect(rfRes.finalizedAt).toBeUndefined();

    const missingCbUnit = "h2a-h-cond--lane-1-run-nocb.scope";
    const missingCbCg = `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${missingCbUnit}`;
    const noCbDeps = makeScopeDeps(missingCbUnit, "inv-nocb", { tmpBase: env.tmpBase });
    delete noCbDeps.onReleaseAdmission;
    const noCbPrepared = prepareAgyCageRun(
      {
        runId: "run-nocb",
        laneName: "lane-1",
        conductor: "h-cond",
        worktree: env.worktree,
        repoRoot: env.repoRoot,
        model: "gemini-4-hydrogen-high",
        briefRef: "sha256:nocb",
        trustedRunDir: env.trustedRunDir,
        tmpBase: env.tmpBase,
        centralCgroup: CENTRAL_CG,
        command: "bwrap",
        args: ["--", "agy"],
      },
      noCbDeps,
    );
    const noCbRes = await noCbPrepared.finalize({ exitCode: 0, cgroupPath: missingCbCg, invocationId: "inv-nocb" });
    expect(noCbRes.state).toBe("release-pending");
    expect(noCbRes.capacityRetained).toBe(true);
    expect(noCbRes.finalizedAt).toBeUndefined();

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
            centralCgroup: CENTRAL_CG,
            command: "bwrap",
            args: ["--", "agy"],
          },
          makeScopeDeps("h2a-h-cond--lane-1-run-bad-tmp.scope", "inv-bad"),
        ),
      ).toThrow();
    }
  });

  it("orphan-recovery: enforces independent allocation + termination identity before stop, refuses pending bypass, persists/isolates invalid/malformed manifests, and parses compose labels", async () => {
    const env = makeFixtureEnv();
    const deadTmp = mkdtempSync(join(env.tmpBase, "run-dead-"));
    const activeTmp = mkdtempSync(join(env.tmpBase, "run-active-"));
    const stuckTmp = mkdtempSync(join(env.tmpBase, "run-stuck-"));
    const enoentTmp = mkdtempSync(join(env.tmpBase, "run-enoent-"));
    const cleanTmp = mkdtempSync(join(env.tmpBase, "run-cleanp-"));
    const prefixVictimTmp = mkdtempSync(join(env.tmpBase, "run-prefix-forged-victim-"));
    writeFileSync(join(prefixVictimTmp, "keep.txt"), "prefix-victim\n");
    const victimDir = join(env.root, "unrelated-victim");
    mkdirSync(victimDir, { recursive: true });
    writeFileSync(join(victimDir, "keep.txt"), "do-not-delete\n");

    const unitOf = (id: string) => `h2a-h-cond--lane-1-${id}.scope`;
    const cgOf = (id: string) => `/user.slice/user-1000.slice/user@1000.service/${AGY_CAGE_SLICE}/${unitOf(id)}`;

    const seedManifest = (
      runId: string,
      tmpDir: string,
      extra: Record<string, unknown> = {},
      seedAlloc = true,
    ) => {
      const scopeUnit = (extra.scopeUnit as string | undefined) ?? unitOf(runId);
      const composeProjects = (extra.composeProjects as string[] | undefined) ?? [];
      writeFileSync(
        join(env.trustedRunDir, `${runId}.lane.json`),
        JSON.stringify({
          schema: AGY_CAGE_OWNERSHIP_SCHEMA,
          runId,
          lane: "lane-1",
          conductor: "h-cond",
          slice: AGY_CAGE_SLICE,
          scopeUnit,
          invocationId: `inv-${runId}`,
          cgroupPath: cgOf(runId),
          worktree: env.worktree,
          repoRoot: env.repoRoot,
          model: "gemini-4-hydrogen-high",
          briefRef: `sha256:${runId}`,
          tmpDir,
          logFile: join(env.trustedRunDir, `${runId}.log`),
          doneFile: join(env.trustedRunDir, `${runId}.done`),
          reportFile: join(env.trustedRunDir, `${runId}-last.md`),
          composeProjects,
          composeOwnership: composeProjects.map((project) => ({
            project,
            runId,
            lane: "lane-1",
            conductor: "h-cond",
            scopeUnit,
          })),
          startedAt: "2026-12-15T21:00:00.000Z",
          startedEpoch: 1797368400,
          state: "starting",
          ...extra,
        }),
      );
      if (seedAlloc) {
        const st = lstatSync(tmpDir, { throwIfNoEntry: false });
        writeFileSync(
          join(env.trustedRunDir, `${runId}.alloc.json`),
          JSON.stringify({
            schema: AGY_CAGE_OWNERSHIP_SCHEMA,
            runId,
            lane: "lane-1",
            conductor: "h-cond",
            slice: AGY_CAGE_SLICE,
            scopeUnit,
            tmpBase: env.tmpBase,
            tmpDir,
            ...(st ? { tmpDev: st.dev, tmpIno: st.ino } : {}),
            composeProjects,
          }),
        );
      }
    };

    seedManifest("run-dead", deadTmp, { composeProjects: ["orphan-owned"] });
    seedManifest("run-active", activeTmp, { composeProjects: ["active-owned"] });
    seedManifest("run-stuck", stuckTmp, { composeProjects: ["stuck-owned"] });
    seedManifest("run-enoent", enoentTmp, { composeProjects: ["enoent-owned"] });
    seedManifest("run-cleanp", cleanTmp, {
      composeProjects: ["cleanp-owned"],
      state: "cleanup-pending",
      outcomeState: "done",
      capacityRetained: true,
    });
    seedManifest("run-relp", join(env.tmpBase, "run-relp-gone"), {
      composeProjects: [],
      state: "release-pending",
      outcomeState: "failed",
      capacityRetained: true,
      cleanupVerified: true,
    });
    // Pending states whose scope is STILL active/populated must NOT bypass termination verification!
    seedManifest("run-cleanp-active", join(env.tmpBase, "run-cleanp-active-gone"), {
      composeProjects: ["cleanp-active-owned"],
      state: "cleanup-pending",
      outcomeState: "done",
      capacityRetained: true,
    });
    seedManifest("run-relp-active", join(env.tmpBase, "run-relp-active-gone"), {
      composeProjects: [],
      state: "release-pending",
      outcomeState: "done",
      capacityRetained: true,
      cleanupVerified: true,
    });
    // Missing recorded invocationId & mismatched cgroupPath must quarantine WITHOUT calling stop!
    seedManifest("run-no-inv", join(env.tmpBase, "run-no-inv-gone"), { invocationId: undefined });
    seedManifest("run-bad-cg", join(env.tmpBase, "run-bad-cg-gone"), {
      cgroupPath: "/user.slice/user-1000.slice/user@1000.service/h2a-agents.slice/h2a-other.scope",
    });
    // Prefix-matching tmpDir without matching independent .alloc.json must NEVER delete prefixVictimTmp!
    seedManifest("run-prefix-forged", prefixVictimTmp, { composeProjects: ["forged-proj"], composeOwnership: [] }, false);
    seedManifest("run-forged", victimDir, { composeProjects: ["forged-proj"], composeOwnership: [] }, false);
    seedManifest("run-done", join(env.tmpBase, "gone"), {
      composeProjects: ["already-done-proj"],
      state: "done",
      finalizedAt: "2026-12-15T21:30:00.000Z",
    });
    // Invalid manifest schema + malformed JSON must persist quarantine / isolate without aborting!
    seedManifest("run-invalid-schema", join(env.tmpBase, "run-inv-schema"), { scopeUnit: "tampered.scope" }, false);
    writeFileSync(join(env.trustedRunDir, "run-malformed.lane.json"), "{not-valid-json");

    // Worktree decoy must never be reconciled or trusted.
    writeFileSync(
      join(env.worktree, ".h2a-lane.json"),
      JSON.stringify({ schema: AGY_CAGE_OWNERSHIP_SCHEMA, runId: "decoy", composeProjects: ["foreign-decoy"] }),
    );

    const stopCalls: string[] = [];
    const dockerProjs: string[] = [];
    const released: string[] = [];
    let stuckResolved = false;

    const makeRecoveryDeps = (overrides: Partial<LifecycleDeps> = {}): LifecycleDeps => ({
      platform: "linux",
      tmpBase: env.tmpBase,
      now: () => new Date("2026-12-15T22:00:00.000Z"),
      runSystemctl: (args) => {
        if (args[1] === "stop" && args[2]) {
          stopCalls.push(args[2]);
          return { status: 0, stdout: "", stderr: "" };
        }
        const unit = args[2] ?? "";
        const id = unit.replace("h2a-h-cond--lane-1-", "").replace(".scope", "");
        const stillActive =
          (id === "run-stuck" && !stuckResolved) || id === "run-cleanp-active" || id === "run-relp-active";
        return {
          status: 0,
          stdout: [
            "LoadState=loaded",
            `ActiveState=${stillActive ? "active" : "inactive"}`,
            `ControlGroup=${cgOf(id)}`,
            `InvocationID=inv-${id}`,
            "RuntimeMaxUSec=14400s",
          ].join("\n"),
          stderr: "",
        };
      },
      readCgroupFile: (p) => {
        if (
          (p === `/sys/fs/cgroup${cgOf("run-stuck")}/cgroup.events` && !stuckResolved) ||
          p === `/sys/fs/cgroup${cgOf("run-cleanp-active")}/cgroup.events` ||
          p === `/sys/fs/cgroup${cgOf("run-relp-active")}/cgroup.events`
        ) {
          return "populated 1\n";
        }
        if (p === `/sys/fs/cgroup${cgOf("run-enoent")}/cgroup.events`) {
          throw Object.assign(new Error("ENOENT: missing"), { code: "ENOENT" });
        }
        return "populated 0\n";
      },
      runDocker: (args) => {
        if (args[0] === "ps") {
          const prefix = "label=com.docker.compose.project=";
          const proj = args[3]?.startsWith(prefix) ? args[3].slice(prefix.length) : "";
          const map: Record<string, string> = {
            "orphan-owned": "run-dead",
            "active-owned": "run-active",
            "stuck-owned": "run-stuck",
            "cleanp-owned": "run-cleanp",
            "cleanp-active-owned": "run-cleanp-active",
          };
          const id = map[proj] ?? proj;
          return { status: 0, stdout: `${id}\t${unitOf(id)}\n`, stderr: "" };
        }
        if (args[0] === "compose" && args[1] === "-p" && args[2]) dockerProjs.push(args[2]);
        return { status: 0, stdout: "", stderr: "" };
      },
      onReleaseAdmission: (m) => {
        released.push(m.runId);
      },
      ...overrides,
    });

    const results = await reconcileOrphanedRuns(env.trustedRunDir, makeRecoveryDeps());
    const byId = new Map(results.map((r) => [r.runId, r]));

    expect(byId.get("run-dead")?.state).toBe("interrupted");
    expect(byId.get("run-dead")?.finalizedAt).toBeDefined();
    expect(byId.get("run-active")?.state).toBe("interrupted");
    expect(byId.get("run-cleanp")?.state).toBe("interrupted");
    expect(byId.get("run-cleanp")?.finalizedAt).toBeDefined();
    expect(byId.get("run-relp")?.state).toBe("interrupted");
    expect(byId.get("run-relp")?.finalizedAt).toBeDefined();
    expect(byId.get("run-cleanp-active")?.state).toBe("quarantined");
    expect(byId.get("run-cleanp-active")?.capacityRetained).toBe(true);
    expect(byId.get("run-relp-active")?.state).toBe("quarantined");
    expect(byId.get("run-relp-active")?.capacityRetained).toBe(true);
    expect(byId.get("run-no-inv")?.state).toBe("quarantined");
    expect(byId.get("run-bad-cg")?.state).toBe("quarantined");
    expect(stopCalls).not.toContain(unitOf("run-no-inv"));
    expect(stopCalls).not.toContain(unitOf("run-bad-cg"));
    expect(byId.get("run-stuck")?.state).toBe("quarantined");
    expect(byId.get("run-stuck")?.finalizedAt).toBeUndefined();
    expect(byId.get("run-stuck")?.capacityRetained).toBe(true);
    expect(byId.get("run-enoent")?.state).toBe("quarantined");
    expect(byId.get("run-enoent")?.finalizedAt).toBeUndefined();
    expect(byId.get("run-prefix-forged")?.capacityRetained).toBe(true);
    expect(byId.get("run-prefix-forged")?.finalizedAt).toBeUndefined();
    expect(byId.get("run-forged")?.capacityRetained).toBe(true);
    expect(byId.get("run-forged")?.finalizedAt).toBeUndefined();
    expect(byId.get("run-invalid-schema")?.state).toBe("quarantined");
    expect(byId.get("run-malformed")?.state).toBe("quarantined");
    expect(byId.has("run-done")).toBe(false);

    // Invalid-manifest quarantine must be persisted on disk, and malformed JSON must be isolated on disk.
    const persistedInvalid = JSON.parse(
      readFileSync(join(env.trustedRunDir, "run-invalid-schema.lane.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(persistedInvalid.state).toBe("quarantined");
    expect(persistedInvalid.capacityRetained).toBe(true);
    expect(persistedInvalid.finalizedAt).toBeUndefined();
    expect(existsSync(join(env.trustedRunDir, "run-malformed.lane.json"))).toBe(false);
    expect(existsSync(join(env.trustedRunDir, "run-malformed.lane.json.corrupt"))).toBe(true);
    expect(existsSync(join(env.trustedRunDir, "run-malformed.quarantined.json"))).toBe(true);

    expect(dockerProjs.sort()).toEqual(["active-owned", "cleanp-owned", "orphan-owned"].sort());
    expect(released.sort()).toEqual(["run-active", "run-cleanp", "run-dead", "run-relp"].sort());
    expect(existsSync(deadTmp)).toBe(false);
    expect(existsSync(activeTmp)).toBe(false);
    expect(existsSync(cleanTmp)).toBe(false);
    expect(existsSync(stuckTmp)).toBe(true);
    expect(existsSync(enoentTmp)).toBe(true);
    expect(existsSync(join(prefixVictimTmp, "keep.txt"))).toBe(true);
    expect(existsSync(join(victimDir, "keep.txt"))).toBe(true);
    expect(existsSync(env.worktree)).toBe(true);

    // Second recovery pass: once run-stuck terminates affirmatively, quarantined record reconciles (never "done"!).
    stuckResolved = true;
    const pass2 = await reconcileOrphanedRuns(env.trustedRunDir, makeRecoveryDeps());
    const stuckPass2 = pass2.find((r) => r.runId === "run-stuck");
    expect(stuckPass2?.state).toBe("interrupted");
    expect(stuckPass2?.state).not.toBe("done");
    expect(stuckPass2?.finalizedAt).toBeDefined();
    expect(stuckPass2?.capacityRetained).toBe(false);
    expect(dockerProjs).toContain("stuck-owned");
    expect(released).toContain("run-stuck");
    expect(existsSync(stuckTmp)).toBe(false);
  });
});
