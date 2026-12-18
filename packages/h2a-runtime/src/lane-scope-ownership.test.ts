import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as scope from "./lane-scope.js";

const spec = {
  budget: "fixed" as const, unit: "h2a-example--lane-run.scope", slice: "h2a-agents.slice",
  properties: { MemoryMax: "8G", CPUQuota: "300%", IOWeight: 50 }, nice: 19,
  centralCgroup: "/user.slice/central.scope", command: "bwrap", args: ["--", "agy"], cwd: "/example/worktree",
};
const cgroupPath = "/user.slice/h2a-agents.slice/" + spec.unit;
const invocationId = "example";
const osTemporaryBases = ["/tmp", "/var/tmp", "/private/tmp"];
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    realpathSync: (path: string) => osTemporaryBases.includes(path) ? path : fs.realpathSync(path),
    lstatSync: (path: string, options?: { throwIfNoEntry?: boolean }) => osTemporaryBases.includes(path)
      ? { isDirectory: () => true } : fs.lstatSync(path, options),
    mkdtempSync: (prefix: string) => {
      if (osTemporaryBases.some((base) => prefix.startsWith(base + "/"))) {
        throw new Error("unexpected OS temporary allocation");
      }
      return fs.mkdtempSync(prefix);
    },
  };
});

function gateFixture(path = cgroupPath, limits: Record<string, string> = {}, stopEmptiesScope = true) {
  const child = new EventEmitter();
  const write = vi.fn();
  const kill = vi.fn((signal: NodeJS.Signals) => child.emit("close", null, signal));
  Object.assign(child, { pid: 777, stdin: Object.assign(new EventEmitter(), { write }), kill });
  let stopped = false;
  const readback: Record<string, string> = {
    "memory.max": "8589934592", "cpu.max": "300000 100000", "io.weight": "default 50", ...limits,
  };
  const runSystemctl = vi.fn((args: readonly string[]) => {
    if (args[1] === "stop") {
      stopped = true;
      return { status: 0, stderr: "", stdout: "" };
    }
    return {
      status: 0, stderr: "",
      stdout: `ActiveState=${stopped ? "inactive" : "active"}\nInvocationID=${invocationId}\nControlGroup=${path}`,
    };
  });
  const spawn = vi.fn(() => child as unknown as ChildProcess);
  const deps = {
    platform: "linux", verifyTimeoutMs: 0, spawn, runSystemctl,
    readProcCgroup: () => "0::" + path,
    readCgroupFile: (file: string) => file.endsWith("/cgroup.events")
      ? `populated ${stopped && stopEmptiesScope ? 0 : 1}` : readback[file.split("/").at(-1)!]!,
  } satisfies scope.LaneScopeDeps;
  return { deps, write, kill };
}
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

it("should reject a runtime limit with a fixed budget", () => {
  const invalid = { ...spec, runtimeLimitMs: 1000 };
  expect(() => scope.buildTransientScopeArgs(invalid as unknown as scope.FixedScopeSpec))
    .toThrow("unexpected runtimeLimitMs");
});

it("manifest-before-spawn", async () => {
  const { root, tmpBase } = fixture();
  const manifestPath = join(root, "run.lane.json");
  const manifest = { schema: "h2a.lane-ownership.v1", scopeUnit: spec.unit, state: "starting" };
  const allocation = scope.allocateScopeRun(manifestPath, tmpBase, manifest);
  expect(statSync(allocation.tmpDir).mode & 0o777).toBe(0o700);
  expect(statSync(manifestPath).mode & 0o777).toBe(0o600);
  const { deps, write } = gateFixture();
  const beforeRelease = vi.fn(() => expect(write).not.toHaveBeenCalled());
  const spawn = () => {
    expect(JSON.parse(readFileSync(manifestPath, "utf8"))).toEqual({ ...manifest, ...allocation });
    return deps.spawn();
  };
  const result = await scope.startVerifiedScope(spec, { ...deps, spawn, beforeRelease });
  expect(result.ok).toBe(true);
  expect(beforeRelease).toHaveBeenCalledWith({ cgroupPath, invocationId: "example" });
  expect(write).toHaveBeenCalledWith("GO\n");
  const updated = { ...manifest, ...allocation, state: "running" };
  scope.persistScopeOwnership(manifestPath, updated, false);
  expect(JSON.parse(readFileSync(manifestPath, "utf8"))).toEqual(updated);
  expect(statSync(manifestPath).mode & 0o777).toBe(0o600);
  expect(() => scope.allocateScopeRun(manifestPath, tmpBase, manifest)).toThrow();
  expect(existsSync(allocation.tmpDir)).toBe(true);
  const other = scope.allocateScopeRun(join(root, "other.lane.json"), tmpBase, manifest);
  expect(other.tmpDir).not.toBe(allocation.tmpDir);
  const allocations = readdirSync(tmpBase).sort();
  expect(() => scope.allocateScopeRun(join(root, "missing", "failed.lane.json"), tmpBase, manifest)).toThrow();
  expect(readdirSync(tmpBase).sort()).toEqual(allocations);
});

it("should withhold GO, kill the gate and stop the scope when ownership update fails", async () => {
  const { deps, write, kill } = gateFixture();
  const beforeRelease = vi.fn(() => { throw new Error("fixture ownership write failed"); });
  const result = await scope.startVerifiedScope(spec, { ...deps, beforeRelease });

  expect(beforeRelease).toHaveBeenCalledWith({ cgroupPath, invocationId });
  expect(write).not.toHaveBeenCalled();
  expect(kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  expect(deps.runSystemctl).toHaveBeenCalledWith(["--user", "stop", spec.unit]);
  expect(result).toMatchObject({
    ok: false, code: "lane-isolation-unavailable", reason: expect.stringContaining("fixture ownership write failed"),
    stopResult: { stopped: true, populatedZero: true, cgroupPath, invocationId },
  });
});

it("should report the fixed scope identity when cleanup leaves it populated", async () => {
  const { deps } = gateFixture(cgroupPath, {}, false);
  const result = await scope.startVerifiedScope(spec, {
    ...deps, beforeRelease: () => { throw new Error("fixture ownership write failed"); },
  });
  expect(result).toMatchObject({
    ok: false, code: "lane-termination-uncertain", cgroupPath, invocationId,
    stopResult: { stopped: true, populatedZero: false },
  });
});

it("should fail closed without D-Bus when systemd-run is missing for a fixed budget", async () => {
  const { deps, write } = gateFixture();
  const missing = new EventEmitter() as ChildProcess;
  const spawn = vi.fn((command: string) => {
    if (command !== "systemd-run") return deps.spawn();
    queueMicrotask(() => missing.emit("error", Object.assign(new Error("fixture launcher missing"), { code: "ENOENT" })));
    return missing;
  });
  const startTransientUnit = vi.fn(() => ({ status: 0, stderr: "", stdout: "" }));
  const result = await scope.startVerifiedScope(spec, { ...deps, spawn, startTransientUnit });

  expect(startTransientUnit).not.toHaveBeenCalled();
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();
  expect(result).toMatchObject({ ok: false, code: "lane-isolation-unavailable", reason: "fixture launcher missing" });
});

it.each([
  ["placement inside central", spec.centralCgroup + cgroupPath, {}, "inside central"],
  ["mismatched memory limit", cgroupPath, { "memory.max": "max" }, "memory.max invalid"],
] as const)("should withhold GO for %s", async (_label, path, limits, reason) => {
  const { deps, write, kill } = gateFixture(path, limits);
  const beforeRelease = vi.fn();
  expect(await scope.startVerifiedScope(spec, { ...deps, beforeRelease })).toMatchObject({
    ok: false, code: "lane-isolation-unavailable", reason: expect.stringContaining(reason),
  });
  expect(beforeRelease).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
});

it.each(osTemporaryBases)("should reject the OS temporary base %s", (base) => {
  expect(() => scope.validateScopeTmpBase(base, [])).toThrow("overlaps a protected path");
});

it("should reject a symlink as the temporary base", () => {
  const { root, tmpBase } = fixture();
  const alias = join(root, "alias");
  symlinkSync(tmpBase, alias);
  expect(() => scope.validateScopeTmpBase(alias, [])).toThrow("expected a canonical scope directory");
});

it("should reject protections overlapping in either direction, including aliases", () => {
  const { root, tmpBase } = fixture();
  const child = join(tmpBase, "protected");
  const sibling = join(root, "private-other");
  const alias = join(root, "alias");
  mkdirSync(child);
  mkdirSync(sibling);
  symlinkSync(child, alias);
  expect(scope.validateScopeTmpBase(tmpBase, [sibling])).toBe(tmpBase);
  for (const excluded of [root, tmpBase, child, alias]) {
    expect(() => scope.validateScopeTmpBase(tmpBase, [excluded])).toThrow("overlaps a protected path");
  }
});

it("should reject the root base and non-absolute protections", () => {
  const { tmpBase } = fixture();
  expect(() => scope.validateScopeTmpBase("/", [])).toThrow("overlaps a protected path");
  expect(() => scope.validateScopeTmpBase(tmpBase, [""])).toThrow("protected path must be absolute");
});

it("should remove only the original allocation and allow repeated removal", () => {
  const { root, tmpBase } = fixture();
  const manifest = join(root, "run.lane.json");
  const allocation = scope.allocateScopeRun(manifest, tmpBase, {});
  mkdirSync(join(allocation.tmpDir, "child"));
  scope.removeScopeRunTmp(tmpBase, allocation);
  expect(existsSync(allocation.tmpDir)).toBe(false);
  expect(existsSync(manifest)).toBe(true);
  scope.removeScopeRunTmp(tmpBase, allocation);
});

it.each(["symlink", "directory"] as const)("should preserve an allocation replaced by a %s", (replacement) => {
  const { root, tmpBase } = fixture();
  const allocation = scope.allocateScopeRun(join(root, "run.lane.json"), tmpBase, {});
  const original = join(root, "original");
  renameSync(allocation.tmpDir, original);
  if (replacement === "symlink") symlinkSync(original, allocation.tmpDir);
  else mkdirSync(allocation.tmpDir);
  expect(() => scope.removeScopeRunTmp(tmpBase, allocation)).toThrow("scope temporary directory changed");
  expect(existsSync(allocation.tmpDir)).toBe(true);
  expect(existsSync(original)).toBe(true);
});

it("should preserve an allocation outside the supplied base", () => {
  const { root, tmpBase } = fixture();
  const allocation = scope.allocateScopeRun(join(root, "run.lane.json"), tmpBase, {});
  expect(() => scope.removeScopeRunTmp(root, allocation)).toThrow("outside its allocation base");
  expect(existsSync(allocation.tmpDir)).toBe(true);
});

it("should preserve an allocation when the recorded device does not match", () => {
  const { root, tmpBase } = fixture();
  const allocation = scope.allocateScopeRun(join(root, "run.lane.json"), tmpBase, {});
  expect(() => scope.removeScopeRunTmp(tmpBase, { ...allocation, tmpDev: allocation.tmpDev + 1 }))
    .toThrow("scope temporary directory changed");
  expect(existsSync(allocation.tmpDir)).toBe(true);
});

it("should reject noncanonical and OS temporary bases before allocating", () => {
  const { root, tmpBase } = fixture();
  const alias = join(root, "alias");
  symlinkSync(tmpBase, alias);
  const manifest = join(root, "run.lane.json");
  for (const base of [tmpBase + "/", alias]) {
    expect(() => scope.allocateScopeRun(manifest, base, {})).toThrow("expected a canonical scope directory");
  }
  expect(() => scope.allocateScopeRun(manifest, "/private/tmp", {})).toThrow("overlaps a protected path");
  expect(existsSync(manifest)).toBe(false);
  expect(readdirSync(tmpBase)).toEqual([]);
});

it("should refuse to remove through a symlinked base even with matching device and inode", () => {
  const { root, tmpBase } = fixture();
  const allocation = scope.allocateScopeRun(join(root, "run.lane.json"), tmpBase, {});
  const movedBase = join(root, "moved");
  renameSync(tmpBase, movedBase);
  symlinkSync(movedBase, tmpBase);
  expect(() => scope.removeScopeRunTmp(tmpBase, allocation)).toThrow("expected a canonical scope directory");
  expect(existsSync(allocation.tmpDir)).toBe(true);
});
