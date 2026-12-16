import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildTransientScopeArgs,
  inspectTransientScope,
  runInTransientScope,
  stopTransientScope,
  type LaneScopeDeps,
  type TransientScopeSpec,
} from "./lane-scope.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SCRATCH = join(process.env.H2A_TEST_STATE_ROOT?.trim() || join(REPO_ROOT, ".tmp"), "lane-scope-test");
const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  mkdirSync(SCRATCH, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(SCRATCH, prefix)));
  tempRoots.push(dir);
  return dir;
}

function makeFakeChild(pid: number, exitCode = 0, delayMs = 5): ChildProcess & { written: string[] } {
  const child = new EventEmitter() as ChildProcess & { pid?: number; killedSignals: string[]; written: string[] };
  child.pid = pid;
  child.killedSignals = [];
  child.written = [];
  const stdin = new PassThrough();
  stdin.on("data", (chunk) => child.written.push(chunk.toString("utf8")));
  child.stdin = stdin;
  child.kill = ((signal?: NodeJS.Signals | number) => {
    child.killedSignals.push(String(signal ?? "SIGTERM"));
    return true;
  }) as ChildProcess["kill"];
  if (delayMs >= 0) {
    setTimeout(() => child.emit("close", exitCode, null), delayMs);
  }
  return child;
}

describe("RUN-SCOPE-01 base scope construction", () => {
  it("scope-envelope-exact: constructs fixed systemd-run argv with RuntimeMaxSec, gates on active+cgroup+runtimeMax, supports D-Bus fallback, and verifies identity before stop", async () => {
    const centralCg = "/user.slice/user-1000.slice/user@1000.service/h2a-mcp-central.scope";
    const runSpec: TransientScopeSpec = {
      unit: "h2a-run-r1-inc1.scope",
      slice: "h2a-runs.slice",
      properties: { MemoryHigh: "1536M", MemoryMax: "2048M", TasksMax: 256, CPUQuota: "200%", IOWeight: 50 },
      runtimeLimitMs: 5_000,
      centralCgroup: centralCg,
      nice: 19,
      command: "node",
      args: ["worker.js"],
      cwd: "/repo",
    };

    expect(buildTransientScopeArgs(runSpec)).toEqual([
      "--user",
      "--scope",
      "--slice=h2a-runs.slice",
      "--unit=h2a-run-r1-inc1.scope",
      "--nice=19",
      "-p",
      "MemoryHigh=1536M",
      "-p",
      "MemoryMax=2048M",
      "-p",
      "TasksMax=256",
      "-p",
      "CPUQuota=200%",
      "-p",
      "IOWeight=50",
      "-p",
      "RuntimeMaxSec=5s",
      "--",
      "node",
      "worker.js",
    ]);

    const scopeCgroup = "/user.slice/user-1000.slice/user@1000.service/h2a-runs.slice/h2a-run-r1-inc1.scope";
    const cgroupFiles: Record<string, string> = {
      [`/sys/fs/cgroup${scopeCgroup}/memory.high`]: String(1536 * 1024 * 1024),
      [`/sys/fs/cgroup${scopeCgroup}/memory.max`]: String(2048 * 1024 * 1024),
      [`/sys/fs/cgroup${scopeCgroup}/pids.max`]: "256",
      [`/sys/fs/cgroup${scopeCgroup}/cpu.max`]: "200000 100000",
      [`/sys/fs/cgroup${scopeCgroup}/io.weight`]: "default 50",
      [`/sys/fs/cgroup${scopeCgroup}/cgroup.events`]: "populated 1\n",
    };
    const spawnCalls: Array<{ cmd: string; args: readonly string[]; opts: SpawnOptions }> = [];
    const timeline: string[] = [];
    let stopped = false;

    const deps: LaneScopeDeps = {
      platform: "linux",
      spawn: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
        const child = makeFakeChild(4242, 0, 15);
        child.stdin?.on("data", (d) => timeline.push(`stdin:${d.toString("utf8").trim()}`));
        return child;
      },
      readProcCgroup: () => `0::${scopeCgroup}\n`,
      readCgroupFile: (path) => {
        if (path.endsWith("/memory.max")) timeline.push("verify:memory.max");
        const val = cgroupFiles[path];
        if (val === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return val;
      },
      runSystemctl: (args) => {
        if (args[1] === "stop") {
          stopped = true;
          cgroupFiles[`/sys/fs/cgroup${scopeCgroup}/cgroup.events`] = "populated 0\n";
          return { status: 0, stdout: "", stderr: "" };
        }
        return {
          status: 0,
          stdout: [
            "LoadState=loaded",
            `ActiveState=${stopped ? "inactive" : "active"}`,
            `ControlGroup=${scopeCgroup}`,
            "InvocationID=inv-r1-inc1",
            "RuntimeMaxUSec=5s",
          ].join("\n"),
          stderr: "",
        };
      },
    };

    const okRes = await runInTransientScope(runSpec, deps);
    expect(okRes).toMatchObject({
      ok: true,
      unit: "h2a-run-r1-inc1.scope",
      slice: "h2a-runs.slice",
      cgroupPath: scopeCgroup,
      invocationId: "inv-r1-inc1",
      exitCode: 0,
      signal: null,
      stopResult: { stopped: true, populatedZero: true },
    });
    expect(spawnCalls[0]?.cmd).toBe("systemd-run");
    expect(spawnCalls[0]?.opts.shell).toBe(false);
    expect(timeline.indexOf("verify:memory.max")).toBeGreaterThanOrEqual(0);
    expect(timeline.indexOf("stdin:GO")).toBeGreaterThan(timeline.indexOf("verify:memory.max"));

    // Execution gating must refuse GO when scope is inactive, ControlGroup disagrees with /proc/<pid>/cgroup, or RuntimeMaxUSec is unbounded/missing.
    for (const badShow of [
      `LoadState=loaded\nActiveState=inactive\nControlGroup=${scopeCgroup}\nInvocationID=inv-bad\nRuntimeMaxUSec=5s\n`,
      `LoadState=loaded\nActiveState=active\nControlGroup=/user.slice/other.slice/h2a-run-r1-inc1.scope\nInvocationID=inv-bad\nRuntimeMaxUSec=5s\n`,
      `LoadState=loaded\nActiveState=active\nControlGroup=${scopeCgroup}\nInvocationID=inv-bad\nRuntimeMaxUSec=infinity\n`,
      `LoadState=loaded\nActiveState=active\nControlGroup=${scopeCgroup}\nInvocationID=inv-bad\nRuntimeMaxUSec=60s\n`,
    ]) {
      const gateChild = makeFakeChild(4243, 0, -1);
      const badGate = await runInTransientScope(
        runSpec,
        {
          ...deps,
          verifyTimeoutMs: 40,
          pollIntervalMs: 5,
          spawn: () => gateChild,
          runSystemctl: (args) =>
            args[1] === "stop"
              ? { status: 0, stdout: "", stderr: "" }
              : { status: 0, stdout: badShow, stderr: "" },
        },
      );
      expect(badGate).toMatchObject({ ok: false, code: "lane-isolation-unavailable" });
      expect(gateChild.written.join("")).not.toContain("GO");
    }

    // Pre-verification gate: real Node gate must NOT execute workload if verification fails,
    // and must return BOTH verification failure and stopResult.
    const gateDir = makeTempDir("gate-");
    const marker = join(gateDir, "started.txt");
    let stopOnFailedVerify = false;
    let gateStopped = false;
    const gatedSpec: TransientScopeSpec = {
      ...runSpec,
      unit: "h2a-run-gate-fail.scope",
      command: process.execPath,
      args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
      cwd: gateDir,
    };
    const gateFailCg = "/user.slice/user-1000.slice/user@1000.service/h2a-runs.slice/h2a-run-gate-fail.scope";
    const failGate = await runInTransientScope(gatedSpec, {
      platform: "linux",
      verifyTimeoutMs: 50,
      pollIntervalMs: 5,
      spawn: (_cmd, args, opts) => {
        const sep = args.indexOf("--");
        const inner = args.slice(sep + 1);
        return spawn(inner[0]!, inner.slice(1), opts);
      },
      readProcCgroup: () => `0::${gateFailCg}\n`,
      readCgroupFile: (path) => {
        if (path.endsWith("/memory.max")) return "max";
        if (path.endsWith("/memory.high")) return String(1536 * 1024 * 1024);
        if (path.endsWith("/pids.max")) return "256";
        if (path.endsWith("/cpu.max")) return "200000 100000";
        if (path.endsWith("/io.weight")) return "default 50";
        if (path.endsWith("/cgroup.events")) return "populated 0\n";
        throw new Error(`ENOENT: ${path}`);
      },
      runSystemctl: (args) => {
        if (args[1] === "stop") {
          stopOnFailedVerify = true;
          gateStopped = true;
          return { status: 0, stdout: "", stderr: "" };
        }
        return {
          status: 0,
          stdout: `LoadState=loaded\nActiveState=${gateStopped ? "inactive" : "active"}\nControlGroup=${gateFailCg}\nInvocationID=inv-gf\nRuntimeMaxUSec=5s\n`,
          stderr: "",
        };
      },
    });
    expect(failGate).toMatchObject({
      ok: false,
      code: "lane-isolation-unavailable",
      stopResult: { stopped: true, populatedZero: true },
    });
    expect(stopOnFailedVerify).toBe(true);
    expect(existsSync(marker)).toBe(false);

    // Bounded wait & uncertain termination propagation: exceeding runtimeLimitMs stops the scope;
    // if populated=1 remains, uncertain termination is propagated (never ok: true).
    const timeoutRes = await runInTransientScope(
      { ...runSpec, unit: "h2a-run-timeout.scope", runtimeLimitMs: 30 },
      {
        ...deps,
        spawn: () => makeFakeChild(4343, 0, -1),
        readProcCgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/h2a-runs.slice/h2a-run-timeout.scope\n",
        readCgroupFile: (path) => {
          if (path.endsWith("/memory.high")) return String(1536 * 1024 * 1024);
          if (path.endsWith("/memory.max")) return String(2048 * 1024 * 1024);
          if (path.endsWith("/pids.max")) return "256";
          if (path.endsWith("/cpu.max")) return "200000 100000";
          if (path.endsWith("/io.weight")) return "default 50";
          if (path.endsWith("/cgroup.events")) return "populated 1\n";
          throw new Error(`ENOENT: ${path}`);
        },
        runSystemctl: (args) => {
          if (args[1] === "stop") return { status: 0, stdout: "", stderr: "" };
          return {
            status: 0,
            stdout:
              "LoadState=loaded\nActiveState=active\n" +
              "ControlGroup=/user.slice/user-1000.slice/user@1000.service/h2a-runs.slice/h2a-run-timeout.scope\n" +
              "InvocationID=inv-to\nRuntimeMaxUSec=30ms\n",
            stderr: "",
          };
        },
      },
    );
    expect(timeoutRes).toMatchObject({
      ok: false,
      code: "lane-termination-uncertain",
      timedOut: true,
      stopResult: { populatedZero: false },
    });

    // D-Bus StartTransientUnit fallback when systemd-run is unavailable (ENOENT), propagating runtimeLimitMs.
    let dbusCalled = false;
    let dbusStopped = false;
    cgroupFiles[`/sys/fs/cgroup${scopeCgroup}/cgroup.events`] = "populated 1\n";
    const dbusRes = await runInTransientScope(runSpec, {
      ...deps,
      spawn: (cmd) => {
        if (cmd === "systemd-run") {
          const errChild = new EventEmitter() as ChildProcess;
          errChild.kill = (() => true) as ChildProcess["kill"];
          setTimeout(() => errChild.emit("error", Object.assign(new Error("ENOENT systemd-run"), { code: "ENOENT" })), 0);
          return errChild;
        }
        return makeFakeChild(5252, 0, 15);
      },
      startTransientUnit: (req) => {
        dbusCalled =
          req.unit === runSpec.unit &&
          req.slice === runSpec.slice &&
          req.pid === 5252 &&
          req.runtimeLimitMs === runSpec.runtimeLimitMs;
        return { status: 0, stdout: "", stderr: "" };
      },
      runSystemctl: (args) => {
        if (args[1] === "stop") {
          dbusStopped = true;
          cgroupFiles[`/sys/fs/cgroup${scopeCgroup}/cgroup.events`] = "populated 0\n";
          return { status: 0, stdout: "", stderr: "" };
        }
        return {
          status: 0,
          stdout: [
            "LoadState=loaded",
            `ActiveState=${dbusStopped ? "inactive" : "active"}`,
            `ControlGroup=${scopeCgroup}`,
            "InvocationID=inv-dbus",
            "RuntimeMaxUSec=5000000",
          ].join("\n"),
          stderr: "",
        };
      },
    });
    expect(dbusCalled).toBe(true);
    expect(dbusRes).toMatchObject({ ok: true, cgroupPath: scopeCgroup, invocationId: "inv-dbus" });

    // Both systemd-run and D-Bus unavailable -> fail closed with lane-isolation-unavailable (no direct spawn).
    const bothUnavailable = await runInTransientScope(runSpec, {
      ...deps,
      spawn: (cmd) => {
        if (cmd === "systemd-run") {
          const errChild = new EventEmitter() as ChildProcess;
          errChild.kill = (() => true) as ChildProcess["kill"];
          setTimeout(() => errChild.emit("error", Object.assign(new Error("ENOENT systemd-run"), { code: "ENOENT" })), 0);
          return errChild;
        }
        return makeFakeChild(5253, 0, 15);
      },
      startTransientUnit: () => ({ status: 1, stdout: "", stderr: "dbus unavailable" }),
    });
    expect(bothUnavailable).toMatchObject({ ok: false, code: "lane-isolation-unavailable" });

    // Termination identity: verify identity BEFORE stop, require recorded InvocationID and matching cgroupPath.
    let stopAttemptedWithoutId = false;
    expect(
      stopTransientScope(
        runSpec.unit,
        { cgroupPath: scopeCgroup, slice: runSpec.slice },
        {
          runSystemctl: (a) => {
            if (a[1] === "stop") {
              stopAttemptedWithoutId = true;
              return { status: 0, stdout: "", stderr: "" };
            }
            return {
              status: 0,
              stdout: `LoadState=loaded\nActiveState=active\nControlGroup=${scopeCgroup}\nInvocationID=inv-other\n`,
              stderr: "",
            };
          },
          readCgroupFile: () => "populated 0\n",
        },
      ),
    ).toMatchObject({ stopped: false, populatedZero: false });
    expect(stopAttemptedWithoutId).toBe(false);

    let stopAttemptedOnReplacement = false;
    expect(
      stopTransientScope(
        runSpec.unit,
        { cgroupPath: scopeCgroup, slice: runSpec.slice, invocationId: "inv-expected" },
        {
          runSystemctl: (a) => {
            if (a[1] === "stop") {
              stopAttemptedOnReplacement = true;
              return { status: 0, stdout: "", stderr: "" };
            }
            return {
              status: 0,
              stdout: `LoadState=loaded\nActiveState=active\nControlGroup=${scopeCgroup}\nInvocationID=inv-replacement\n`,
              stderr: "",
            };
          },
          readCgroupFile: () => "populated 0\n",
        },
      ),
    ).toMatchObject({ stopped: false, populatedZero: false });
    expect(stopAttemptedOnReplacement).toBe(false);

    let stopAttemptedOnWrongCg = false;
    expect(
      stopTransientScope(
        runSpec.unit,
        { cgroupPath: scopeCgroup, slice: runSpec.slice, invocationId: "inv-expected" },
        {
          runSystemctl: (a) => {
            if (a[1] === "stop") {
              stopAttemptedOnWrongCg = true;
              return { status: 0, stdout: "", stderr: "" };
            }
            return {
              status: 0,
              stdout:
                "LoadState=loaded\nActiveState=active\n" +
                "ControlGroup=/user.slice/user-1000.slice/user@1000.service/other.slice/h2a-run-r1-inc1.scope\n" +
                "InvocationID=inv-expected\n",
              stderr: "",
            };
          },
          readCgroupFile: () => "populated 0\n",
        },
      ),
    ).toMatchObject({ stopped: false, populatedZero: false });
    expect(stopAttemptedOnWrongCg).toBe(false);

    // Affirmative termination proof: failed inspection, missing cgroup, ENOENT, and post-stop InvocationID mismatch are NEVER proof.
    expect(
      inspectTransientScope(runSpec.unit, {
        runSystemctl: () => ({ status: 1, stdout: "", stderr: "dbus error" }),
      }),
    ).toMatchObject({ ok: false, active: true });
    expect(
      stopTransientScope(
        runSpec.unit,
        { slice: runSpec.slice, invocationId: "inv-expected" },
        {
          runSystemctl: (a) =>
            a[1] === "stop"
              ? { status: 0, stdout: "", stderr: "" }
              : { status: 0, stdout: "LoadState=not-found\nActiveState=inactive\nControlGroup=\nInvocationID=\n", stderr: "" },
        },
      ),
    ).toMatchObject({ populatedZero: false });
    expect(
      stopTransientScope(
        runSpec.unit,
        { cgroupPath: scopeCgroup, slice: runSpec.slice, invocationId: "inv-expected" },
        {
          runSystemctl: (a) =>
            a[1] === "stop"
              ? { status: 0, stdout: "", stderr: "" }
              : { status: 0, stdout: `ActiveState=inactive\nControlGroup=${scopeCgroup}\nInvocationID=inv-expected\n`, stderr: "" },
          readCgroupFile: () => {
            throw Object.assign(new Error("ENOENT: missing"), { code: "ENOENT" });
          },
        },
      ),
    ).toMatchObject({ populatedZero: false });
    let postStopCalls = 0;
    expect(
      stopTransientScope(
        runSpec.unit,
        { cgroupPath: scopeCgroup, slice: runSpec.slice, invocationId: "inv-expected" },
        {
          runSystemctl: (a) => {
            if (a[1] === "stop") return { status: 0, stdout: "", stderr: "" };
            postStopCalls += 1;
            const id = postStopCalls === 1 ? "inv-expected" : "inv-other";
            return {
              status: 0,
              stdout: `ActiveState=${postStopCalls === 1 ? "active" : "inactive"}\nControlGroup=${scopeCgroup}\nInvocationID=${id}\n`,
              stderr: "",
            };
          },
          readCgroupFile: () => "populated 0\n",
        },
      ),
    ).toMatchObject({ populatedZero: false });

    // Required Q0 budget, central placement, and runtime limit validation.
    expect(() =>
      buildTransientScopeArgs({ ...runSpec, properties: {} as TransientScopeSpec["properties"] }),
    ).toThrow();
    expect(() =>
      buildTransientScopeArgs({
        ...runSpec,
        properties: { MemoryHigh: "3072M", MemoryMax: "2048M", TasksMax: 256 },
      }),
    ).toThrow();
    expect(() =>
      buildTransientScopeArgs({ ...runSpec, runtimeLimitMs: 0 }),
    ).toThrow();
    expect(() =>
      buildTransientScopeArgs({ ...runSpec, centralCgroup: "" }),
    ).toThrow();
    expect(() =>
      buildTransientScopeArgs({ ...runSpec, properties: { ...runSpec.properties, MemoryMax: "infinity" } }),
    ).toThrow();
    expect(() =>
      buildTransientScopeArgs({ ...runSpec, unit: "bad unit\n.scope" }),
    ).toThrow();
  });

  it("active-state-exact-before-go: refuses GO on activating, deactivating, reloading, maintenance, unknown, failed, and inactive ActiveState while keeping transitional states non-terminated on stop", async () => {
    const centralCg = "/user.slice/user-1000.slice/user@1000.service/h2a-mcp-central.scope";
    const scopeCgroup = "/user.slice/user-1000.slice/user@1000.service/h2a-runs.slice/h2a-run-state-gate.scope";
    const runSpec: TransientScopeSpec = {
      unit: "h2a-run-state-gate.scope",
      slice: "h2a-runs.slice",
      properties: { MemoryHigh: "1536M", MemoryMax: "2048M", TasksMax: 256, CPUQuota: "200%", IOWeight: 50 },
      runtimeLimitMs: 5_000,
      centralCgroup: centralCg,
      command: "node",
      args: ["worker.js"],
      cwd: "/repo",
    };
    const readCgroupFile = (path: string): string => {
      if (path.endsWith("/memory.high")) return String(1536 * 1024 * 1024);
      if (path.endsWith("/memory.max")) return String(2048 * 1024 * 1024);
      if (path.endsWith("/pids.max")) return "256";
      if (path.endsWith("/cpu.max")) return "200000 100000";
      if (path.endsWith("/io.weight")) return "default 50";
      if (path.endsWith("/cgroup.events")) return "populated 1\n";
      throw new Error(`ENOENT: ${path}`);
    };

    for (const nonActiveState of [
      "activating",
      "deactivating",
      "reloading",
      "maintenance",
      "unknown",
      "failed",
      "inactive",
    ]) {
      const gateChild = makeFakeChild(6100, 0, -1);
      const res = await runInTransientScope(runSpec, {
        platform: "linux",
        verifyTimeoutMs: 40,
        pollIntervalMs: 5,
        spawn: () => gateChild,
        readProcCgroup: () => `0::${scopeCgroup}\n`,
        readCgroupFile,
        runSystemctl: (args) =>
          args[1] === "stop"
            ? { status: 0, stdout: "", stderr: "" }
            : {
                status: 0,
                stdout: [
                  "LoadState=loaded",
                  `ActiveState=${nonActiveState}`,
                  `ControlGroup=${scopeCgroup}`,
                  "InvocationID=inv-trans",
                  "RuntimeMaxUSec=5s",
                ].join("\n"),
                stderr: "",
              },
      });
      expect(res, `state=${nonActiveState}`).toMatchObject({ ok: false, code: "lane-isolation-unavailable" });
      expect(gateChild.written.join(""), `state=${nonActiveState} must not send GO`).not.toContain("GO");
    }

    // Wait while activating, then release GO only after ActiveState becomes exactly active.
    let showCount = 0;
    let stopped = false;
    const timeline: string[] = [];
    const transitionRes = await runInTransientScope(runSpec, {
      platform: "linux",
      verifyTimeoutMs: 200,
      pollIntervalMs: 5,
      spawn: () => {
        const ch = makeFakeChild(6101, 0, 25);
        ch.stdin?.on("data", (d) => timeline.push(`stdin:${d.toString("utf8").trim()}`));
        return ch;
      },
      readProcCgroup: () => `0::${scopeCgroup}\n`,
      readCgroupFile: (path) =>
        path.endsWith("/cgroup.events") ? (stopped ? "populated 0\n" : "populated 1\n") : readCgroupFile(path),
      runSystemctl: (args) => {
        if (args[1] === "stop") {
          stopped = true;
          return { status: 0, stdout: "", stderr: "" };
        }
        showCount += 1;
        const state = stopped ? "inactive" : showCount < 3 ? "activating" : "active";
        timeline.push(`state:${state}`);
        return {
          status: 0,
          stdout: [
            "LoadState=loaded",
            `ActiveState=${state}`,
            `ControlGroup=${scopeCgroup}`,
            "InvocationID=inv-wait-active",
            "RuntimeMaxUSec=5s",
          ].join("\n"),
          stderr: "",
        };
      },
    });
    expect(transitionRes).toMatchObject({ ok: true, invocationId: "inv-wait-active" });
    expect(timeline.indexOf("state:active")).toBeGreaterThan(timeline.indexOf("state:activating"));
    expect(timeline.indexOf("stdin:GO")).toBeGreaterThan(timeline.indexOf("state:active"));

    // Post-stop transitional or unknown states must never satisfy termination proof.
    for (const postState of ["activating", "deactivating", "reloading", "unknown"]) {
      let calls = 0;
      const stopRes = stopTransientScope(
        runSpec.unit,
        { cgroupPath: scopeCgroup, slice: runSpec.slice, invocationId: "inv-stop" },
        {
          runSystemctl: (args) => {
            if (args[1] === "stop") return { status: 0, stdout: "", stderr: "" };
            calls += 1;
            const state = calls === 1 ? "active" : postState;
            return {
              status: 0,
              stdout: `LoadState=loaded\nActiveState=${state}\nControlGroup=${scopeCgroup}\nInvocationID=inv-stop\n`,
              stderr: "",
            };
          },
          readCgroupFile: () => "populated 0\n",
        },
      );
      expect(stopRes, `post-stop state=${postState}`).toMatchObject({ stopped: true, populatedZero: false });
    }
  });
});
