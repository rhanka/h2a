import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  buildTransientScopeArgs,
  runInTransientScope,
  type LaneScopeDeps,
  type TransientScopeSpec,
} from "./lane-scope.js";
import { buildAgyScopeSpec } from "./agy-cage-lifecycle.js";

function makeFakeChild(pid: number, exitCode = 0, delayMs = 5): ChildProcess {
  const child = new EventEmitter() as ChildProcess & { killedSignals: string[] };
  child.pid = pid;
  child.killedSignals = [];
  child.kill = ((signal?: NodeJS.Signals | number) => {
    child.killedSignals.push(String(signal ?? "SIGTERM"));
    return true;
  }) as ChildProcess["kill"];
  setTimeout(() => {
    child.emit("close", exitCode, null);
  }, delayMs);
  return child;
}

describe("AGY-CAGE-01 C5 scope construction", () => {
  it("scope-envelope-exact: constructs fixed systemd-run argv, enforces AGY envelope, supports reusable specs, and fails closed on missing isolation", async () => {
    const agySpec = buildAgyScopeSpec({
      conductor: "h-cond",
      laneName: "lane-1",
      runId: "run-01",
      command: "bwrap",
      args: ["--ro-bind", "/", "/", "--", "agy"],
      cwd: "/repo/tmp/worktrees/lane-1",
      tasksMax: 128,
    });
    expect(buildTransientScopeArgs(agySpec)).toEqual([
      "--user",
      "--scope",
      "--slice=h2a-agents.slice",
      "--unit=h2a-h-cond--lane-1-run-01.scope",
      "--nice=19",
      "-p",
      "MemoryMax=8G",
      "-p",
      "CPUQuota=300%",
      "-p",
      "IOWeight=50",
      "-p",
      "TasksMax=128",
      "--",
      "bwrap",
      "--ro-bind",
      "/",
      "/",
      "--",
      "agy",
    ]);

    // Profile-agnostic reuse (CENTRAL-BOUND-01 Q0 shape: h2a-runs.slice, MemoryHigh/MemoryMax/TasksMax, outside central cgroup)
    const runSpec: TransientScopeSpec = {
      unit: "h2a-run-r1-inc1.scope",
      slice: "h2a-runs.slice",
      properties: {
        MemoryHigh: "1536M",
        MemoryMax: "2048M",
        TasksMax: 256,
      },
      centralCgroup: "/user.slice/user-1000.slice/user@1000.service/h2a-mcp-central.scope",
      command: "node",
      args: ["worker.js"],
      cwd: "/repo",
    };

    const spawnCalls: Array<{ cmd: string; args: readonly string[]; opts: SpawnOptions }> = [];
    const scopeCgroup = "/user.slice/user-1000.slice/user@1000.service/h2a-runs.slice/h2a-run-r1-inc1.scope";
    const cgroupFiles: Record<string, string> = {
      [`/sys/fs/cgroup${scopeCgroup}/memory.high`]: String(1536 * 1024 * 1024),
      [`/sys/fs/cgroup${scopeCgroup}/memory.max`]: String(2048 * 1024 * 1024),
      [`/sys/fs/cgroup${scopeCgroup}/pids.max`]: "256",
    };
    const deps: LaneScopeDeps = {
      platform: "linux",
      spawn: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
        return makeFakeChild(4242, 0, 10);
      },
      readProcCgroup: () => `0::${scopeCgroup}\n`,
      readCgroupFile: (path) => {
        const val = cgroupFiles[path];
        if (val === undefined) throw new Error(`ENOENT: ${path}`);
        return val;
      },
      runSystemctl: () => ({ status: 0, stdout: "", stderr: "" }),
    };

    const okRes = await runInTransientScope(runSpec, deps);
    expect(okRes).toEqual({
      ok: true,
      unit: "h2a-run-r1-inc1.scope",
      slice: "h2a-runs.slice",
      cgroupPath: scopeCgroup,
      exitCode: 0,
      signal: null,
    });
    expect(spawnCalls[0]?.cmd).toBe("systemd-run");
    expect(spawnCalls[0]?.opts.shell).toBe(false);
    expect(spawnCalls[0]?.opts.cwd).toBe("/repo");

    // Fail-closed: scope placed inside central cgroup must be refused.
    const insideCentral = await runInTransientScope(runSpec, {
      ...deps,
      readProcCgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/h2a-mcp-central.scope/child\n",
    });
    expect(insideCentral).toMatchObject({ ok: false, code: "lane-isolation-unavailable" });

    // Fail-closed: unbounded cgroup read-back ("max") must be refused.
    const unbounded = await runInTransientScope(runSpec, {
      ...deps,
      readCgroupFile: (path) => (path.endsWith("/memory.max") ? "max" : cgroupFiles[path]!),
    });
    expect(unbounded).toMatchObject({ ok: false, code: "lane-isolation-unavailable" });

    // Fail-closed: non-Linux platform or missing systemd-run must be refused.
    expect(await runInTransientScope(runSpec, { ...deps, platform: "darwin" })).toMatchObject({
      ok: false,
      code: "lane-isolation-unavailable",
    });
    expect(
      await runInTransientScope(runSpec, {
        ...deps,
        spawn: () => {
          const child = new EventEmitter() as ChildProcess;
          child.kill = (() => true) as ChildProcess["kill"];
          setTimeout(() => child.emit("error", new Error("ENOENT systemd-run")), 0);
          return child;
        },
      }),
    ).toMatchObject({ ok: false, code: "lane-isolation-unavailable" });

    // Reject unlimited or malformed properties.
    expect(() =>
      buildTransientScopeArgs({ ...runSpec, properties: { MemoryMax: "infinity" } }),
    ).toThrow();
    expect(() =>
      buildTransientScopeArgs({ ...runSpec, unit: "bad unit\n.scope" }),
    ).toThrow();
  });
});
