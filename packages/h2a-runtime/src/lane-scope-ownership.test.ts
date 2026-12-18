import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as scope from "./lane-scope.js";

const spec = {
  budget: "fixed" as const, unit: "h2a-example--lane-run.scope", slice: "h2a-agents.slice",
  properties: { MemoryMax: "8G", CPUQuota: "300%", IOWeight: 50 }, nice: 19,
  centralCgroup: "/user.slice/central.scope", command: "bwrap", args: ["--", "agy"], cwd: "/example/worktree",
};
const roots: string[] = [];
function fixture() {
  const base = process.env.H2A_TEST_STATE_ROOT ?? new URL("../../../tmp", import.meta.url).pathname;
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "scope-ownership-"));
  roots.push(root);
  const tmpBase = join(root, "private");
  mkdirSync(tmpBase);
  return { root, tmpBase };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("scope-envelope-exact", () => {
  const expected = [
    "--user", "--scope", "--slice=h2a-agents.slice", "--unit=h2a-example--lane-run.scope", "--nice=19",
    "-p", "MemoryMax=8G", "-p", "CPUQuota=300%", "-p", "IOWeight=50",
  ];
  expect(scope.buildTransientScopeArgs(spec)).toEqual([...expected, "--", "bwrap", "--", "agy"]);
  expect(scope.buildTransientScopeArgs({ ...spec, properties: { ...spec.properties, TasksMax: 128 } }))
    .toEqual([...expected.slice(0, 7), "-p", "TasksMax=128", ...expected.slice(7), "--", "bwrap", "--", "agy"]);
  expect(() => scope.buildTransientScopeArgs({ ...spec, properties: { ...spec.properties, MemoryMax: "infinity" } }))
    .toThrow();
});

it("manifest-before-spawn", async () => {
  const { root, tmpBase } = fixture();
  const manifestPath = join(root, "run.lane.json");
  const manifest = { schema: "h2a.lane-ownership.v1", scopeUnit: spec.unit, state: "starting" };
  const allocation = scope.allocateScopeRun(manifestPath, tmpBase, manifest);
  expect(statSync(allocation.tmpDir).mode & 0o777).toBe(0o700);
  const stdin = Object.assign(new EventEmitter(), { write: vi.fn() });
  const child = Object.assign(new EventEmitter(), { pid: 777, stdin }) as unknown as ChildProcess;
  const cgroupPath = "/user.slice/h2a-agents.slice/" + spec.unit;
  const beforeRelease = vi.fn(() => expect(child.stdin?.write).not.toHaveBeenCalled());
  const spawn = vi.fn(() => {
    expect(JSON.parse(readFileSync(manifestPath, "utf8"))).toEqual({ ...manifest, ...allocation });
    return child;
  });
  const readback: Record<string, string> = {
    "memory.max": "8589934592", "cpu.max": "300000 100000", "io.weight": "default 50", "cgroup.events": "populated 1",
  };
  const result = await scope.startVerifiedScope(spec, {
    spawn, beforeRelease, platform: "linux", verifyTimeoutMs: 0,
    readProcCgroup: () => "0::" + cgroupPath,
    readCgroupFile: (path) => readback[path.split("/").at(-1)!]!,
    runSystemctl: () => ({
      status: 0, stderr: "", stdout: "ActiveState=active\nInvocationID=example\nControlGroup=" + cgroupPath,
    }),
  });
  expect(result.ok).toBe(true);
  expect(beforeRelease).toHaveBeenCalledWith({ cgroupPath, invocationId: "example" });
  expect(child.stdin?.write).toHaveBeenCalledWith("GO\n");
  expect(() => scope.allocateScopeRun(manifestPath, tmpBase, manifest)).toThrow();
  expect(existsSync(allocation.tmpDir)).toBe(true);
  const other = scope.allocateScopeRun(join(root, "other.lane.json"), tmpBase, manifest);
  expect(other.tmpDir).not.toBe(allocation.tmpDir);
  const allocations = readdirSync(tmpBase).sort();
  expect(() => scope.allocateScopeRun(join(root, "missing", "failed.lane.json"), tmpBase, manifest)).toThrow();
  expect(readdirSync(tmpBase).sort()).toEqual(allocations);
});
