import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { LaneScopeDeps } from "./lane-scope.js";
import {
  LANE_SCOPE_SLICE,
  buildLaneScopeSpec,
  laneScopePolicy,
  launchLaneInScope,
  readLaneCentralCgroup,
  resolveLaneScopeBudget,
} from "./lane-scope-adapter.js";

const CENTRAL = "/user.slice/user-1000.slice/user@1000.service/h2a-mcp-central.scope";
const SCOPE_CG = `/user.slice/user-1000.slice/user@1000.service/${LANE_SCOPE_SLICE}/h2a-run-r7-i1.scope`;
const UNIT = "h2a-run-r7-i1.scope";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

type LaneChild = ChildProcess & { killed: string[] };

function fakeChild(pid: number | undefined, delayMs = 5): LaneChild {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  child.killed = [];
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = (signal?: string) => {
    (child.killed as string[]).push(String(signal ?? "SIGTERM"));
    return true;
  };
  if (delayMs >= 0) setTimeout(() => child.emit("close", 0, null), delayMs);
  return child as unknown as LaneChild;
}

function enoentChild(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  child.kill = (() => true) as ChildProcess["kill"];
  setTimeout(() => child.emit("error", Object.assign(new Error("spawn systemd-run ENOENT"), { code: "ENOENT" })), 0);
  return child;
}

type Fixture = {
  cgroupPath: string;
  files?: Record<string, string>;
  activeState?: string;
  invocationId?: string;
  runtimeMaxUSec?: string;
  stopState?: string;
};

/** Fixture-only supervisor: no real systemd, no real D-Bus, no real cgroup. */
function deps(fixture: Fixture, overrides: Partial<LaneScopeDeps> = {}): LaneScopeDeps {
  return {
    platform: "linux",
    cgroupRoot: "/sys/fs/cgroup",
    readProcCgroup: () => `0::${fixture.cgroupPath}\n`,
    readCgroupFile: (path: string) => {
      const files = fixture.files ?? {
        "memory.high": "1610612736",
        "memory.max": "2147483648",
        "memory.swap.max": "0",
        "pids.max": "256",
        "cgroup.events": "populated 1\n",
      };
      const key = path.slice(path.lastIndexOf("/") + 1);
      const value = files[key];
      if (value === undefined) throw new Error(`ENOENT ${path}`);
      return value;
    },
    runSystemctl: (args: readonly string[]) => {
      const stop = args[1] === "stop";
      return {
        status: 0,
        stderr: "",
        stdout: [
          "LoadState=loaded",
          `ActiveState=${stop ? (fixture.stopState ?? "inactive") : (fixture.activeState ?? "active")}`,
          `ControlGroup=${fixture.cgroupPath}`,
          `InvocationID=${fixture.invocationId ?? "inv-r7"}`,
          `RuntimeMaxUSec=${fixture.runtimeMaxUSec ?? "10800000000"}`,
        ].join("\n"),
      };
    },
    verifyTimeoutMs: 250,
    pollIntervalMs: 5,
    ...overrides,
  };
}

const lane = {
  runId: "r7",
  incarnation: "i1",
  command: "/usr/bin/node",
  args: ["/opt/h2a/bin.js", "run", "codex", "/work", "--background"],
  cwd: "/work",
  env: { PATH: "/usr/bin" },
  centralCgroup: CENTRAL,
};

describe("lane-scope-placement.red", () => {
  it("sibling placement: the h2a_run lane lands in its own h2a-runs.slice scope, never inside the central cgroup", async () => {
    const spawned: Array<{ command: string; args: readonly string[] }> = [];
    const child = fakeChild(4242);
    const result = await launchLaneInScope(lane, {
      ...deps({ cgroupPath: SCOPE_CG }),
      spawn: (command, args) => {
        spawned.push({ command, args });
        return child;
      },
      readProcCgroup: (pid) => {
        expect(pid).toBe(4242);
        return `0::${SCOPE_CG}\n`;
      },
    });

    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.command).toBe("systemd-run");
    const argv = spawned[0]!.args;
    expect(argv.slice(0, 4)).toEqual(["--user", "--scope", `--slice=${LANE_SCOPE_SLICE}`, `--unit=${UNIT}`]);
    expect(argv).toContain("MemoryHigh=1536M");
    expect(argv).toContain("MemoryMax=2048M");
    expect(argv).toContain("TasksMax=256");
    expect(argv).toContain("MemorySwapMax=0");
    expect(argv).toContain("RuntimeMaxSec=10800s");
    expect(argv.slice(argv.indexOf("--") + 1)).toEqual([lane.command, ...lane.args]);

    expect(result).toMatchObject({ ok: true, unit: UNIT, slice: LANE_SCOPE_SLICE, cgroupPath: SCOPE_CG });
    if (result.ok) {
      expect(result.cgroupPath.startsWith(CENTRAL)).toBe(false);
      expect(result.child).toBe(child);
    }
  });

  it("nested placement: a cgroup that resolves inside the central scope is refused and torn down", async () => {
    const child = fakeChild(4243);
    const result = await launchLaneInScope(lane, {
      ...deps({ cgroupPath: `${CENTRAL}/h2a-run-r7-i1.scope` }),
      spawn: () => child,
      readProcCgroup: () => `0::${CENTRAL}/h2a-run-r7-i1.scope\n`,
    });
    expect(result).toMatchObject({ ok: false, code: "lane-isolation-unavailable" });
    expect(child.killed).toContain("SIGKILL");
  });

  it("effective limits: inflated or missing readback fails closed before the lane is admitted", async () => {
    const inflated = await launchLaneInScope(lane, {
      ...deps({ cgroupPath: SCOPE_CG, files: { "memory.high": "1610612736", "memory.max": "4294967296", "pids.max": "256", "cgroup.events": "populated 1\n" } }),
      spawn: () => fakeChild(4244),
    });
    expect(inflated).toMatchObject({ ok: false, code: "lane-isolation-unavailable" });

    const idle = await launchLaneInScope(lane, {
      ...deps({ cgroupPath: SCOPE_CG, activeState: "inactive" }),
      spawn: () => fakeChild(4245),
    });
    expect(idle).toMatchObject({ ok: false, code: "lane-isolation-unavailable" });
  });

  it("D-Bus fallback: without systemd-run the lane is moved through StartTransientUnit and verified before admission", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const result = await launchLaneInScope(lane, {
      ...deps({ cgroupPath: SCOPE_CG }),
      spawn: (command) => (command === "systemd-run" ? enoentChild() : fakeChild(5150)),
      readProcCgroup: (pid) => {
        expect(pid).toBe(5150);
        return `0::${SCOPE_CG}\n`;
      },
      startTransientUnit: (request) => {
        requests.push(request as unknown as Record<string, unknown>);
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ unit: UNIT, slice: LANE_SCOPE_SLICE, pid: 5150, runtimeLimitMs: 10_800_000 });
    expect(result).toMatchObject({ ok: true, unit: UNIT, cgroupPath: SCOPE_CG });
  });

  it("fail-closed: no scope backend, no verifiable placement, or a non-Linux host refuses the launch", async () => {
    const noBackend = await launchLaneInScope(lane, {
      ...deps({ cgroupPath: SCOPE_CG }),
      spawn: (command) => (command === "systemd-run" ? enoentChild() : fakeChild(5151)),
      startTransientUnit: () => ({ status: 1, stdout: "", stderr: "dbus unavailable" }),
    });
    expect(noBackend).toMatchObject({ ok: false, code: "lane-isolation-unavailable" });

    const unverifiable = await launchLaneInScope(lane, {
      ...deps({ cgroupPath: SCOPE_CG }),
      readProcCgroup: () => {
        throw new Error("cannot read cgroup");
      },
      spawn: () => fakeChild(5152),
    });
    expect(unverifiable).toMatchObject({ ok: false, code: "lane-isolation-unavailable" });

    // A central in the root cgroup has no bounded scope to escape and no user manager to place into:
    // placement is declined (the caller spawns directly), never silently attempted and failed.
    const unbounded = await launchLaneInScope({ ...lane, centralCgroup: undefined }, {
      ...deps({ cgroupPath: SCOPE_CG }),
      readProcCgroup: () => "0::/\n",
      spawn: () => {
        throw new Error("must never spawn when the central cgroup is unbounded");
      },
    });
    expect(unbounded).toMatchObject({ ok: false, code: "lane-scope-unbounded" });

    const darwin = await launchLaneInScope(lane, {
      ...deps({ cgroupPath: SCOPE_CG }),
      platform: "darwin",
      spawn: () => {
        throw new Error("must never spawn without a scope backend");
      },
    });
    expect(darwin).toMatchObject({ ok: false, code: "lane-isolation-unavailable" });
  });

  it("budget: Q0 defaults, owner overrides, and a central cgroup read from the caller's own cgroup", () => {
    expect(resolveLaneScopeBudget({})).toEqual({
      properties: { MemoryHigh: "1536M", MemoryMax: "2048M", TasksMax: 256, MemorySwapMax: "0" },
      runtimeLimitMs: 10_800_000,
    });
    expect(
      resolveLaneScopeBudget({ H2A_RUN_SCOPE_MEMORY_HIGH: "1G", H2A_RUN_SCOPE_MEMORY_MAX: "2G", H2A_RUN_SCOPE_TASKS_MAX: "64", H2A_RUN_SCOPE_RUNTIME_MAX_MS: "600000" }),
    ).toEqual({
      properties: { MemoryHigh: "1G", MemoryMax: "2G", TasksMax: 64, MemorySwapMax: "0" },
      runtimeLimitMs: 600_000,
    });

    const spec = buildLaneScopeSpec(lane, {
      readProcCgroup: () => `0::${CENTRAL}\n`,
    });
    expect(spec).toMatchObject({ unit: UNIT, slice: LANE_SCOPE_SLICE, centralCgroup: CENTRAL, command: lane.command, cwd: "/work" });
    expect(readLaneCentralCgroup({ readProcCgroup: () => `0::${CENTRAL}\n` })).toBe(CENTRAL);
    // The root cgroup is the one readable answer that says "no bounded central scope"; anything
    // unreadable or non-unified stays a refusal rather than a silent unscoped launch.
    expect(readLaneCentralCgroup({ readProcCgroup: () => "0::/\n" })).toBe("/");
    expect(() => readLaneCentralCgroup({ readProcCgroup: () => "1:name=systemd:/user.slice\n" })).toThrow();
    expect(laneScopePolicy({})).toBe("required");
    expect(laneScopePolicy({ H2A_RUN_LANE_SCOPE: "off" })).toBe("off");
    expect(laneScopePolicy({ H2A_RUN_LANE_SCOPE: "nonsense" })).toBe("required");
  });
});
