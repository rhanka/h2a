import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as lifecycle from "./agy-cage-lifecycle.js";
import { buildTransientScopeArgs } from "./lane-scope.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const base = process.env.H2A_TEST_STATE_ROOT ?? new URL("../../../tmp", import.meta.url).pathname;
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "agy-lifecycle-"));
  roots.push(root);
  const repoRoot = join(root, "repo");
  const worktree = join(repoRoot, "lane");
  const tmpBase = join(root, "private");
  const trustedRunDir = join(root, "runs");
  for (const path of [worktree, tmpBase, trustedRunDir]) mkdirSync(path, { recursive: true });
  writeFileSync(join(worktree, "sentinel"), "keep");
  const centralCgroup = "/user.slice/central.scope";
  const stops = vi.fn();
  const release = vi.fn();
  const down = vi.fn();
  const existingScopes = new Map<string, { invocationId: string; active: boolean; stuck: boolean }>();
  const deps = {
    release,
    compose: { inspect: vi.fn(), down },
    scope: {
      runSystemctl: (args: readonly string[]) => {
        const unit = args[2]!;
        const entry = existingScopes.get(unit);
        if (!entry) return { status: 1, stdout: "", stderr: "unavailable" };
        if (args[1] === "stop") {
          stops(unit);
          entry.active = false;
        }
        const state = entry.active ? "active" : "inactive";
        const stdout = `ActiveState=${state}\nInvocationID=${entry.invocationId}\nControlGroup=${cgroup(unit)}`;
        return { status: 0, stdout, stderr: "" };
      },
      readCgroupFile: (path: string) => {
        const unit = path.split("/").at(-2)!;
        const entry = existingScopes.get(unit);
        return entry?.active || entry?.stuck ? "populated 1" : "populated 0";
      },
    },
  };
  const cgroup = (unit: string) => `/user.slice/h2a-agents.slice/${unit}`;
  const prepare = (runId: string, composeProjects: string[] = [], base = tmpBase) => lifecycle.prepareAgyCageRun({
    runId, conductor: "example", lane: "lane", worktree, repoRoot, trustedRunDir, tmpBase: base,
    model: "gemini-4-hydrogen-high", briefRef: "sha256:fictional", centralCgroup, composeProjects,
  }, deps);
  function placed(run: ReturnType<typeof prepare>, stuck = false, active = true) {
    const unit = run.manifest.scopeUnit;
    const identity = { invocationId: `id-${unit}`, cgroupPath: cgroup(unit) };
    existingScopes.set(unit, { invocationId: identity.invocationId, active, stuck });
    run.recordScopeStarted(identity);
    return identity;
  }
  return { worktree, tmpBase, trustedRunDir, deps, prepare, placed, stops, release, down, existingScopes };
}

it("signal-cleanup-once", async () => {
  const f = fixture();
  const run = f.prepare("signal", ["example-db"]);
  const owned = { id: "fixture-resource", runId: "signal", scopeUnit: run.manifest.scopeUnit };
  f.deps.compose.inspect.mockReturnValue([owned]);
  expect(buildTransientScopeArgs(run.scopeSpec("bwrap", ["--", "agy"]))).toEqual([
    "--user", "--scope", "--slice=h2a-agents.slice", "--unit=h2a-example--lane-signal.scope", "--nice=19",
    "-p", "MemoryMax=8G", "-p", "CPUQuota=300%", "-p", "IOWeight=50", "--", "bwrap", "--", "agy",
  ]);
  f.placed(run);
  const target = new EventEmitter();
  const detach = run.attachSignalHandlers(target);
  target.emit("SIGTERM");
  target.emit("SIGINT");
  expect(f.stops).toHaveBeenCalledTimes(1);
  const [result, duplicate] = await Promise.all([run.finalize({ exitCode: 143 }), run.finalize({ exitCode: 0 })]);
  detach();
  expect(result).toMatchObject({ state: "cancelled", outcome: { signal: "SIGTERM", exitCode: 143 } });
  expect(duplicate).toEqual(result);
  expect(f.stops).toHaveBeenCalledTimes(1);
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(f.down.mock.calls).toEqual([["example-db", [owned]]]);
  expect(existsSync(run.manifest.tmpDir)).toBe(false);
  expect(target.listenerCount("SIGTERM")).toBe(0);

  const stuck = f.prepare("stuck");
  f.placed(stuck, true);
  expect(await stuck.finalize({ exitCode: 1 })).toMatchObject({ state: "quarantined", capacityRetained: true });
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(existsSync(stuck.manifest.tmpDir)).toBe(true);
});

it("foreign-compose-preserved", async () => {
  const f = fixture();
  const run = f.prepare("compose", ["foreign", "owned"]);
  f.placed(run);
  writeFileSync(join(f.worktree, ".h2a-lane.json"), JSON.stringify({ composeProjects: ["decoy"] }));
  writeFileSync(join(run.manifest.tmpDir, ".h2a-lane.json"), JSON.stringify({ composeProjects: ["scratch-decoy"] }));
  const owned = { id: "fixture-1", runId: "compose", scopeUnit: run.manifest.scopeUnit };
  const foreign = { ...owned, id: "fixture-2", runId: "somebody-else" };
  f.deps.compose.inspect.mockImplementation((project) => project === "owned" ? [owned] : [owned, foreign]);
  expect(await run.finalize({ exitCode: 0 })).toMatchObject({ state: "cleanup-pending", capacityRetained: true });
  expect(f.down.mock.calls).toEqual([["owned", [owned]]]);
  expect(f.deps.compose.inspect.mock.calls).toEqual([["foreign"], ["owned"]]);
  expect(f.release).not.toHaveBeenCalled();
});

it("worktree-never-deleted", async () => {
  const f = fixture();
  const cases = [
    [{ exitCode: 0 }, "done"], [{ exitCode: 1, error: "fixture failure" }, "failed"],
    [{ exitCode: null, signal: "SIGINT" as const }, "cancelled"], [{ launchFailed: true }, "failed"],
  ] as const;
  for (const [index, [outcome, state]] of cases.entries()) {
    const run = f.prepare(`worktree-${index}`);
    f.placed(run);
    expect(await run.finalize(outcome)).toMatchObject({ state, worktree: f.worktree });
    expect(existsSync(run.manifest.tmpDir)).toBe(false);
    expect(readFileSync(join(f.worktree, "sentinel"), "utf8")).toBe("keep");
  }
  expect(() => f.prepare("invalid", [], f.worktree)).toThrow();
  const unstarted = f.prepare("unstarted");
  expect(await unstarted.finalize({ launchFailed: true }, "not-started")).toMatchObject({ state: "failed" });
  expect(existsSync(unstarted.manifest.tmpDir)).toBe(false);
  const replaced = f.prepare("replacement");
  f.placed(replaced);
  renameSync(replaced.manifest.tmpDir, replaced.manifest.tmpDir + "-old");
  mkdirSync(replaced.manifest.tmpDir);
  expect(await replaced.finalize({ exitCode: 0 })).toMatchObject({ state: "cleanup-pending" });
  expect(existsSync(replaced.manifest.tmpDir)).toBe(true);
});

it("orphan-recovery", async () => {
  const f = fixture();
  const active = f.prepare("active");
  const dead = f.prepare("dead");
  const missing = f.prepare("missing");
  const replacement = f.prepare("replacement");
  f.placed(active);
  f.placed(dead, false, false);
  f.placed(replacement);
  f.existingScopes.get(replacement.manifest.scopeUnit)!.invocationId = "different-incarnation";
  writeFileSync(join(f.trustedRunDir, "corrupt.lane.json"), "{");
  const recovered = await lifecycle.reconcileOrphanedRuns(f.trustedRunDir, f.tmpBase, f.deps);
  expect(recovered.map(({ runId, state }) => [runId, state])).toEqual([
    ["active", "interrupted"], ["dead", "interrupted"], ["missing", "quarantined"], ["replacement", "quarantined"],
  ]);
  expect(f.stops.mock.calls).toEqual([[active.manifest.scopeUnit], [dead.manifest.scopeUnit]]);
  expect(f.release).toHaveBeenCalledTimes(2);
  expect(existsSync(active.manifest.tmpDir)).toBe(false);
  expect(existsSync(dead.manifest.tmpDir)).toBe(false);
  expect(existsSync(missing.manifest.tmpDir)).toBe(true);
  expect(existsSync(replacement.manifest.tmpDir)).toBe(true);
  await lifecycle.reconcileOrphanedRuns(f.trustedRunDir, f.tmpBase, f.deps);
  expect(f.release).toHaveBeenCalledTimes(2);
});
