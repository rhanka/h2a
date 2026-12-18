import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGY_CAGE_BACKEND } from "./agy-cage-policy.js";
import type { AgyCageGateReservation, AgyCageGateSlot, AgyCageGateStore } from "./agy-cage-gate.js";
import { runAgyHeadless } from "./agy-headless.js";
import { HEADLESS_WRAPPER, headlessCommand } from "./tmux.js";
import {
  createAgyCageComposeOps,
  launchAgyCage,
  type AgyCageExecutionRequest,
  type AgyCageLaunchDeps,
} from "./agy-cage-launch.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createMemoryGateStore() {
  const slots = new Map<number, AgyCageGateSlot>();
  const reservations = new Map<string, AgyCageGateReservation>();
  let droppedSlots = 0;
  const store: AgyCageGateStore = {
    takeSlot(index) {
      if (slots.has(index)) return undefined;
      const slot = { index, fd: 100 + index };
      slots.set(index, slot);
      return slot;
    },
    dropSlot(slot) {
      if (slots.delete(slot.index)) droppedSlots++;
    },
    listReservations: () => [...reservations.values()],
    putReservation(row) { reservations.set(row.id, row); },
    dropReservation(id) { reservations.delete(id); },
    readControl: () => undefined,
  };
  return { store, activeSlots: () => slots.size, droppedSlots: () => droppedSlots };
}

function createFixture(opts: {
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | null;
  scopeStuck?: boolean;
  scopeFailStart?: boolean;
  childStdout?: string;
  childStderr?: string;
} = {}) {
  const base = process.env.H2A_TEST_STATE_ROOT ?? new URL("../../../tmp", import.meta.url).pathname;
  mkdirSync(base, { recursive: true });
  const root = realpathSync(mkdtempSync(join(base, "agy-c6-")));
  roots.push(root);

  const home = join(root, "home");
  const repoRoot = join(root, "repo");
  const worktree = join(repoRoot, "wt-lane1");
  const trustedRunDir = join(root, "trusted-runs");
  const tmpBase = join(root, "private-tmp");
  const hooksDir = join(root, "trusted-hooks");
  const binDir = join(root, "bin");
  const agyBin = join(binDir, "agy");
  const bwrapBin = join(binDir, "bwrap");
  const hooksPath = join(hooksDir, "hooks.json");
  const runOutputDir = join(worktree, ".h2a", "runs", "lane1");

  for (const dir of [
    home,
    join(home, ".ssh"),
    join(home, ".gemini", "antigravity-cli"),
    join(home, ".config", "antigravity"),
    join(home, ".npm"),
    repoRoot,
    worktree,
    trustedRunDir,
    tmpBase,
    hooksDir,
    binDir,
    runOutputDir,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  writeFileSync(join(worktree, "sentinel.txt"), "keep-me", "utf8");
  writeFileSync(join(home, ".env"), "SECRET=1\n", { mode: 0o600 });
  writeFileSync(agyBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(bwrapBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const hooksContent = '{"hooks":[]}\n';
  writeFileSync(hooksPath, hooksContent, { mode: 0o644 });
  const hooksSha256 = createHash("sha256").update(hooksContent).digest("hex");

  const gate = createMemoryGateStore();
  const centralCgroup = "/user.slice/central.scope";
  const spawned: Array<{ command: string; args: readonly string[]; options: SpawnOptions; stdinData: string }> = [];
  const activeScopes = new Map<string, { invocationId: string; active: boolean; stuck: boolean }>();
  const stops: string[] = [];
  let manifestExistedBeforeSpawn = false;

  const cgroupFor = (unit: string) => `/user.slice/h2a-agents.slice/${unit}`;

  const operatorConfig = {
    agyBuildBackend: AGY_CAGE_BACKEND,
    conductorRoots: { "example-cond": repoRoot },
    registeredWorktrees: [worktree],
    agyCage: {
      conductor: "example-cond",
      hooks: { path: hooksPath, sha256: hooksSha256 },
      trustedRunDir,
      tmpBase,
      agyBinary: agyBin,
      bwrapBinary: bwrapBin,
    },
  };

  const baseEnv: Record<string, string> = {
    HOME: home,
    USER: "example",
    LANG: "C.UTF-8",
    PATH: `${binDir}:/usr/bin:/bin`,
    XDG_RUNTIME_DIR: join(root, "xdg-runtime"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
  };

  const deps: AgyCageLaunchDeps = {
    platform: "linux",
    env: baseEnv,
    uid: 1000,
    operatorConfig,
    policy: {
      inspectWorktree: (wt, repo) => ({
        worktree: wt,
        repoRoot: repo,
        gitCommonDir: join(repo, ".git"),
        conductorCommonDir: join(repo, ".git"),
        isMainCheckout: false,
        isLinkedWorktree: true,
      }),
    },
    admission: {
      diskFreeBytes: () => 80 * 1024 ** 3,
      memAvailableKiB: () => 16_000_000,
      scopeUnits: () => [],
      composeProjects: () => [],
    },
    gate: { store: gate.store, pollMs: 1, waitMs: 500 },
    probeBwrap: () => ({ ok: true, path: bwrapBin }),
    probeSystemd: () => ({ ok: true, centralCgroup }),
    probeAuthState: () => ({ ok: true }),
    resolveAgyBinary: () => agyBin,
    signalTarget: new EventEmitter(),
    scope: {
      platform: "linux",
      pollIntervalMs: 1,
      verifyTimeoutMs: 500,
      spawn: (command, args, options) => {
        const unitArg = args.find((a) => a.startsWith("--unit="))?.slice("--unit=".length) ?? "";
        const runId = unitArg.replace(/^h2a-example-cond--lane1-/, "").replace(/\.scope$/, "");
        manifestExistedBeforeSpawn = existsSync(join(trustedRunDir, "example-cond--lane1", `${runId}.lane.json`));

        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const record = { command, args, options, stdinData: "" };
        spawned.push(record);

        const child = Object.assign(new EventEmitter(), {
          pid: 42424,
          stdin,
          stdout,
          stderr,
          kill: vi.fn((sig?: NodeJS.Signals) => {
            queueMicrotask(() => child.emit("close", null, sig ?? "SIGTERM"));
            return true;
          }),
        }) as unknown as ChildProcess;

        if (opts.scopeFailStart) {
          queueMicrotask(() => child.emit("close", 1, null));
          return child;
        }

        activeScopes.set(unitArg, {
          invocationId: `inv-${runId}`,
          active: true,
          stuck: opts.scopeStuck === true,
        });

        stdin.on("data", (chunk: Buffer) => {
          record.stdinData += chunk.toString("utf8");
        });
        stdin.on("end", () => {
          queueMicrotask(() => {
            if (opts.childStdout) stdout.emit("data", Buffer.from(opts.childStdout));
            if (opts.childStderr) stderr.emit("data", Buffer.from(opts.childStderr));
            const code = opts.exitCode === undefined ? 0 : opts.exitCode;
            const sig = opts.exitSignal ?? null;
            child.emit("close", code, sig);
          });
        });

        return child;
      },
      readProcCgroup: () => {
        const latest = [...activeScopes.keys()].at(-1);
        return latest ? `0::${cgroupFor(latest)}\n` : "0::/user.slice/other.scope\n";
      },
      readCgroupFile: (path) => {
        const file = path.split("/").at(-1);
        const unit = path.split("/").at(-2)!;
        const entry = activeScopes.get(unit);
        if (file === "memory.max") return String(8 * 1024 ** 3);
        if (file === "cpu.max") return "300000 100000";
        if (file === "io.weight") return "default 50";
        if (file === "cgroup.events") return entry?.active || entry?.stuck ? "populated 1\n" : "populated 0\n";
        throw new Error(`unexpected cgroup file ${path}`);
      },
      runSystemctl: (args) => {
        const unit = args[2]!;
        const entry = activeScopes.get(unit);
        if (!entry) return { status: 1, stdout: "", stderr: "not found" };
        if (args[1] === "stop") {
          stops.push(unit);
          entry.active = false;
        }
        const state = entry.active ? "active" : "inactive";
        return {
          status: 0,
          stdout: `ActiveState=${state}\nInvocationID=${entry.invocationId}\nControlGroup=${cgroupFor(unit)}\n`,
          stderr: "",
        };
      },
    },
  };

  const request = (model = "gemini-4-hydrogen-high", runId = "run001"): AgyCageExecutionRequest => ({
    profile: "agy",
    activity: "BUILD",
    headless: true,
    model,
    laneName: "lane1",
    brief: "implement lot C6 cleanly",
    worktree,
    conductor: "example-cond",
    runId,
  });

  return {
    root, home, repoRoot, worktree, trustedRunDir, tmpBase, agyBin, bwrapBin, hooksPath,
    resultPath: join(runOutputDir, "result.json"),
    logPath: join(runOutputDir, "output.log"),
    operatorConfig, baseEnv, deps, gate, spawned, stops, activeScopes, request,
    manifestExistedBeforeSpawn: () => manifestExistedBeforeSpawn,
  };
}

describe("AGY-CAGE-01 C6 integration", () => {
  it.each(["gemini-4-hydrogen-high", "gemini-4-neon-high"] as const)(
    "agy-build-enters-cage (%s): runs inside verified systemd scope and bwrap cage",
    async (model) => {
      const f = createFixture({ childStdout: "cage build output\n" });
      const result = await runAgyHeadless({
        command: "/caller/should-be-ignored",
        args: ["--model", model],
        model,
        resultPath: f.resultPath,
        logPath: f.logPath,
        cage: f.request(model, "runok1"),
        cageDeps: f.deps,
      });

      expect(result).toMatchObject({
        kind: "h2a.run.completion",
        version: 1,
        state: "done",
        exitCode: 0,
        model,
        modelSource: "launch-argument",
        backend: AGY_CAGE_BACKEND,
      });
      expect(JSON.parse(readFileSync(f.resultPath, "utf8"))).toEqual(result);
      expect(readFileSync(f.logPath, "utf8")).toContain("cage build output");

      expect(f.manifestExistedBeforeSpawn()).toBe(true);
      expect(f.spawned).toHaveLength(1);
      const call = f.spawned[0]!;
      expect(call.command).toBe("systemd-run");
      expect(call.args).toContain("--slice=h2a-agents.slice");
      expect(call.args).toContain("--unit=h2a-example-cond--lane1-runok1.scope");
      expect(call.args).toContain("MemoryMax=8G");
      expect(call.args).toContain("CPUQuota=300%");
      expect(call.args).toContain("IOWeight=50");
      expect(call.args).toContain(f.bwrapBin);
      expect(call.args).toContain("--ro-bind");
      expect(call.args).toContain("--unshare-pid");
      expect(call.args).toContain(f.agyBin);
      expect(call.args).toContain("--dangerously-skip-permissions");
      expect(call.args).toContain("--print-timeout");
      expect(call.args).toContain("0");
      expect(call.args).not.toContain("/caller/should-be-ignored");
      expect(call.args.join(" ")).not.toContain("implement lot C6 cleanly");
      expect(call.stdinData).toContain("GO\n");
      expect(call.stdinData).toContain("implement lot C6 cleanly");

      const manifest = JSON.parse(readFileSync(join(f.trustedRunDir, "example-cond--lane1", "runok1.lane.json"), "utf8"));
      expect(manifest).toMatchObject({
        schema: "h2a.lane-ownership.v1",
        state: "done",
        capacityRetained: false,
        model,
        worktree: f.worktree,
      });
      expect(JSON.stringify(manifest)).not.toContain("implement lot C6 cleanly");
      expect(existsSync(manifest.tmpDir)).toBe(false);
      expect(readFileSync(join(f.worktree, "sentinel.txt"), "utf8")).toBe("keep-me");
      expect(f.stops).toEqual(["h2a-example-cond--lane1-runok1.scope"]);
      expect(f.gate.activeSlots()).toBe(0);
      expect(f.gate.droppedSlots()).toBe(1);
    },
  );

  it("no-direct-spawn: refuses without ever spawning bare agy when disabled, invalid, or launch fails", async () => {
    const disabled = createFixture();
    const resDisabled = await runAgyHeadless({
      command: disabled.agyBin,
      args: ["--model", "gemini-4-hydrogen-high"],
      model: "gemini-4-hydrogen-high",
      resultPath: disabled.resultPath,
      logPath: disabled.logPath,
      cage: disabled.request(),
      cageDeps: { ...disabled.deps, operatorConfig: {} },
    });
    expect(resDisabled).toMatchObject({ kind: "h2a.run.failure", state: "not-started", code: "agy-cage-disabled" });
    expect(disabled.spawned).toHaveLength(0);

    const badModel = createFixture();
    const resBadModel = await runAgyHeadless({
      command: badModel.agyBin,
      args: ["--model", "gemini-4-argon-high"],
      model: "gemini-4-argon-high",
      resultPath: badModel.resultPath,
      logPath: badModel.logPath,
      cage: badModel.request("gemini-4-argon-high", "runbad1"),
      cageDeps: badModel.deps,
    });
    expect(resBadModel).toMatchObject({ kind: "h2a.run.failure", state: "not-started", code: "agy-cage-unsupported-model" });
    expect(badModel.spawned).toHaveLength(0);

    const diskFull = createFixture();
    const resDisk = await runAgyHeadless({
      command: diskFull.agyBin,
      args: ["--model", "gemini-4-hydrogen-high"],
      model: "gemini-4-hydrogen-high",
      resultPath: diskFull.resultPath,
      logPath: diskFull.logPath,
      cage: diskFull.request("gemini-4-hydrogen-high", "rundisk1"),
      cageDeps: {
        ...diskFull.deps,
        admission: { ...diskFull.deps.admission, diskFreeBytes: () => 40 * 1024 ** 3 },
      },
    });
    expect(resDisk).toMatchObject({ kind: "h2a.run.failure", state: "not-started", exitCode: 75 });
    expect(diskFull.spawned).toHaveLength(0);
    expect(diskFull.gate.activeSlots()).toBe(0);

    const launchFail = createFixture({ scopeFailStart: true });
    const resFail = await runAgyHeadless({
      command: launchFail.agyBin,
      args: ["--model", "gemini-4-hydrogen-high"],
      model: "gemini-4-hydrogen-high",
      resultPath: launchFail.resultPath,
      logPath: launchFail.logPath,
      cage: launchFail.request("gemini-4-hydrogen-high", "runfail1"),
      cageDeps: launchFail.deps,
    });
    expect(resFail).toMatchObject({ kind: "h2a.run.failure", state: "failed", code: "agy-cage-launch-failed" });
    expect(launchFail.spawned.every((s) => s.command === "systemd-run")).toBe(true);
    expect(launchFail.gate.activeSlots()).toBe(0);
  });

  it("missing-bwrap-refused: refuses fail-closed when bubblewrap is absent or unusable", async () => {
    const f = createFixture();
    const res = await runAgyHeadless({
      command: f.agyBin,
      args: ["--model", "gemini-4-hydrogen-high"],
      model: "gemini-4-hydrogen-high",
      resultPath: f.resultPath,
      logPath: f.logPath,
      cage: f.request(),
      cageDeps: {
        ...f.deps,
        probeBwrap: () => ({ ok: false, reason: "bwrap binary not found" }),
      },
    });
    expect(res).toMatchObject({
      kind: "h2a.run.failure",
      state: "not-started",
      code: "agy-cage-bwrap-unavailable",
      retrySafe: false,
    });
    expect(f.spawned).toHaveLength(0);
    expect(f.gate.activeSlots()).toBe(0);
  });

  it("missing-systemd-refused: refuses fail-closed when systemd user manager is absent or unusable", async () => {
    const f = createFixture();
    const res = await runAgyHeadless({
      command: f.agyBin,
      args: ["--model", "gemini-4-neon-high"],
      model: "gemini-4-neon-high",
      resultPath: f.resultPath,
      logPath: f.logPath,
      cage: f.request("gemini-4-neon-high"),
      cageDeps: {
        ...f.deps,
        probeSystemd: () => ({ ok: false, reason: "systemd user bus unreachable" }),
      },
    });
    expect(res).toMatchObject({
      kind: "h2a.run.failure",
      state: "not-started",
      code: "agy-cage-systemd-unavailable",
      retrySafe: false,
    });
    expect(f.spawned).toHaveLength(0);
    expect(f.gate.activeSlots()).toBe(0);
  });

  it("no-secret-env: strips inherited tokens, keys, sockets, and routing vars before scope spawn", async () => {
    const f = createFixture();
    const pollutedEnv = {
      ...f.baseEnv,
      ANTHROPIC_API_KEY: "sk-ant-fixture",
      OPENAI_API_KEY: "sk-openai-fixture",
      GITHUB_TOKEN: "ghp_fixture",
      GH_TOKEN: "gho_fixture",
      NPM_TOKEN: "npm_fixture",
      AWS_SECRET_ACCESS_KEY: "aws-fixture",
      SSH_AUTH_SOCK: "/run/user/1000/ssh.sock",
      DOCKER_HOST: "unix:///var/run/docker.sock",
      H2A_SESSION_TOKEN: "session-fixture",
      LLM_MESH_API_KEY: "mesh-fixture",
      DB_PASSWORD: "password-fixture",
    };
    const res = await runAgyHeadless({
      command: f.agyBin,
      args: ["--model", "gemini-4-hydrogen-high"],
      model: "gemini-4-hydrogen-high",
      resultPath: f.resultPath,
      logPath: f.logPath,
      cage: f.request("gemini-4-hydrogen-high", "runenv1"),
      cageDeps: { ...f.deps, env: pollutedEnv },
    });
    expect(res.state).toBe("done");
    expect(f.spawned).toHaveLength(1);
    const childEnv = f.spawned[0]!.options.env ?? {};
    for (const secretKey of [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "NPM_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "SSH_AUTH_SOCK",
      "DOCKER_HOST",
      "H2A_SESSION_TOKEN",
      "LLM_MESH_API_KEY",
      "DB_PASSWORD",
    ]) {
      expect(childEnv).not.toHaveProperty(secretKey);
    }
    expect(childEnv.HOME).toBe(f.home);
    expect(childEnv.TMPDIR).toBe("/tmp");
    expect(childEnv.TMP).toBe("/tmp");
    expect(childEnv.TEMP).toBe("/tmp");
  });

  it("failure-not-done: non-zero exit, signal, quarantined teardown, and bad hooks never report done", async () => {
    const nonZero = createFixture({ exitCode: 7 });
    const resNonZero = await runAgyHeadless({
      command: nonZero.agyBin,
      args: ["--model", "gemini-4-hydrogen-high"],
      model: "gemini-4-hydrogen-high",
      resultPath: nonZero.resultPath,
      logPath: nonZero.logPath,
      cage: nonZero.request("gemini-4-hydrogen-high", "runnz1"),
      cageDeps: nonZero.deps,
    });
    expect(resNonZero).toMatchObject({ kind: "h2a.run.failure", state: "failed", exitCode: 7 });
    expect(JSON.parse(readFileSync(join(nonZero.trustedRunDir, "example-cond--lane1", "runnz1.lane.json"), "utf8")).state).toBe("failed");
    expect(nonZero.gate.activeSlots()).toBe(0);

    const signalled = createFixture({ exitCode: null, exitSignal: "SIGTERM" });
    const resSig = await runAgyHeadless({
      command: signalled.agyBin,
      args: ["--model", "gemini-4-hydrogen-high"],
      model: "gemini-4-hydrogen-high",
      resultPath: signalled.resultPath,
      logPath: signalled.logPath,
      cage: signalled.request("gemini-4-hydrogen-high", "runsig1"),
      cageDeps: signalled.deps,
    });
    expect(resSig).toMatchObject({ kind: "h2a.run.failure", state: "failed" });
    expect(JSON.parse(readFileSync(join(signalled.trustedRunDir, "example-cond--lane1", "runsig1.lane.json"), "utf8")).state).toBe("cancelled");
    expect(signalled.gate.activeSlots()).toBe(0);

    const stuck = createFixture({ exitCode: 0, scopeStuck: true });
    const resStuck = await runAgyHeadless({
      command: stuck.agyBin,
      args: ["--model", "gemini-4-hydrogen-high"],
      model: "gemini-4-hydrogen-high",
      resultPath: stuck.resultPath,
      logPath: stuck.logPath,
      cage: stuck.request("gemini-4-hydrogen-high", "runstuck1"),
      cageDeps: stuck.deps,
    });
    expect(resStuck).toMatchObject({
      kind: "h2a.run.failure",
      state: "failed",
      code: "agy-cage-teardown-incomplete",
    });
    const stuckManifest = JSON.parse(readFileSync(join(stuck.trustedRunDir, "example-cond--lane1", "runstuck1.lane.json"), "utf8"));
    expect(stuckManifest).toMatchObject({ state: "quarantined", capacityRetained: true });
    expect(stuck.gate.activeSlots()).toBe(1);

    const badHooks = createFixture();
    const badCfg = {
      ...badHooks.operatorConfig,
      agyCage: {
        ...badHooks.operatorConfig.agyCage,
        hooks: { path: badHooks.hooksPath, sha256: "0".repeat(64) },
      },
    };
    const resHooks = await launchAgyCage(badHooks.request("gemini-4-hydrogen-high", "runhooks1"), {
      ...badHooks.deps,
      operatorConfig: badCfg,
    });
    expect(resHooks).toMatchObject({ ok: false, code: "agy-cage-hooks-unqualified", exitCode: 97 });
    expect(badHooks.gate.activeSlots()).toBe(0);

    // Host compose ops inspect exact resource identities and tear down only those IDs.
    const dockerCalls: string[][] = [];
    const compose = createAgyCageComposeOps((args) => {
      dockerCalls.push([...args]);
      if (args[0] === "ps") return { status: 0, stdout: "c1\trun-a\th2a-c--l-run-a.scope\n" };
      if (args[0] === "network" && args[1] === "ls") return { status: 0, stdout: "n1\trun-a\th2a-c--l-run-a.scope\n" };
      if (args[0] === "volume" && args[1] === "ls") return { status: 0, stdout: "" };
      return { status: 0, stdout: "" };
    });
    const inspected = compose.inspect("proj-test");
    expect(inspected).toEqual([
      { id: "container:c1", runId: "run-a", scopeUnit: "h2a-c--l-run-a.scope" },
      { id: "network:n1", runId: "run-a", scopeUnit: "h2a-c--l-run-a.scope" },
    ]);
    compose.down("proj-test", inspected);
    expect(dockerCalls.slice(-2)).toEqual([
      ["rm", "-f", "--", "c1"],
      ["network", "rm", "--", "n1"],
    ]);
  });

  it("other-profiles-unchanged: keeps claude, codex, muse, and non-build agy dispatch unchanged", () => {
    expect(headlessCommand("claude", "claude", ["-p"], "/r/result.json", "/r/out.log", "/r/p")).toEqual([
      "/bin/bash", "-lc", HEADLESS_WRAPPER, "/r/result.json", "/r/out.log", "/r/p", "claude", "-p",
    ]);
    expect(headlessCommand("codex", "codex", ["exec", "-"], "/r/result.json", "/r/out.log", "/r/p")).toEqual([
      "/bin/bash", "-lc", HEADLESS_WRAPPER, "/r/result.json", "/r/out.log", "/r/p", "codex", "exec", "-",
    ]);
    const museCmd = headlessCommand("muse", "muse", ["exec", "--json"], "/w/.h2a/runs/m/result.json", "/w/.h2a/runs/m/out.log", "/w/.h2a/runs/m/p");
    expect(museCmd[0]).toBe(process.execPath);
    expect(museCmd[1]).toMatch(/muse-headless\.js$/);

    const agyReviewCmd = headlessCommand("agy", "agy", ["--model", "claude-opus-5-5-high"], "/r/result.json", "/r/out.log", "", undefined, true);
    expect(agyReviewCmd[0]).toBe(process.execPath);
    expect(agyReviewCmd[2]).toBe("--review");
    expect(agyReviewCmd).not.toContain("--cage");

    const agyArgonCmd = headlessCommand("agy", "agy", ["--model", "gemini-4-argon-high"], "/r/result.json", "/r/out.log", "");
    expect(agyArgonCmd[0]).toBe("/bin/bash");
    expect(agyArgonCmd).not.toContain("--cage");

    const agyCageCmd = headlessCommand("agy", "agy", ["--model", "gemini-4-hydrogen-high"], "/w/.h2a/runs/lane1/result.json", "/w/.h2a/runs/lane1/out.log", "/w/.h2a/runs/lane1/p", undefined, false, true);
    expect(agyCageCmd[0]).toBe(process.execPath);
    expect(agyCageCmd[1]).toMatch(/agy-headless\.js$/);
    expect(agyCageCmd[2]).toBe("--cage");
  });

  it("compiled --cage supervisor CLI refuses fail-closed when disabled without spawning provider", () => {
    const f = createFixture();
    const promptPath = join(f.worktree, ".h2a", "runs", "lane1", "result.json.prompt");
    const canary = join(f.root, "must-not-spawn.txt");
    const fakeProvider = join(f.root, "fake-provider.mjs");
    writeFileSync(promptPath, JSON.stringify({ event: "user", message: { content: "build something" } }) + "\n", { mode: 0o600 });
    writeFileSync(fakeProvider, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(canary)}, "escaped");\n`, { mode: 0o755 });
    const supervisor = fileURLToPath(new URL("../dist/agy-headless.js", import.meta.url));
    const child = spawnSync(process.execPath, [
      supervisor, "--cage", f.resultPath, f.logPath, promptPath, "gemini-4-hydrogen-high", "", process.execPath, fakeProvider,
    ], {
      cwd: f.worktree,
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, HOME: f.home, XDG_CONFIG_HOME: join(f.root, "empty-xdg"), XDG_STATE_HOME: join(f.root, "state"), XDG_RUNTIME_DIR: join(f.root, "runtime") },
    });
    expect(child.status, child.stderr).toBe(1);
    expect(existsSync(canary)).toBe(false);
    const receipt = JSON.parse(readFileSync(f.resultPath, "utf8"));
    expect(receipt).toMatchObject({
      kind: "h2a.run.failure",
      state: "not-started",
      code: "agy-cage-disabled",
      backend: AGY_CAGE_BACKEND,
      retrySafe: false,
    });
  });

  it("reconciles orphaned runs on the production supervisor path without a hand-injected flag and isolates sibling lanes", async () => {
    const f = createFixture();
    const laneRunDir = join(f.trustedRunDir, "example-cond--lane1");
    const siblingRunDir = join(f.trustedRunDir, "example-cond--lane2");
    mkdirSync(laneRunDir, { recursive: true, mode: 0o700 });
    mkdirSync(siblingRunDir, { recursive: true, mode: 0o700 });

    const orphanUnit = "h2a-example-cond--lane1-orphan1.scope";
    const orphanTmp = join(f.tmpBase, "orphan1-abc");
    mkdirSync(orphanTmp, { mode: 0o700 });
    const st = await import("node:fs").then((fs) => fs.lstatSync(orphanTmp));
    f.activeScopes.set(orphanUnit, { invocationId: "inv-orphan1", active: true, stuck: false });
    writeFileSync(join(laneRunDir, "orphan1.lane.json"), JSON.stringify({
      schema: "h2a.lane-ownership.v1",
      slice: "h2a-agents.slice",
      runId: "orphan1",
      conductor: "example-cond",
      lane: "lane1",
      worktree: f.worktree,
      repoRoot: f.repoRoot,
      centralCgroup: "/user.slice/central.scope",
      scopeUnit: orphanUnit,
      model: "gemini-4-hydrogen-high",
      briefRef: "sha256:fictional",
      startedAt: "2026-01-01T00:00:00.000Z",
      logFile: join(laneRunDir, "orphan1.log"),
      doneFile: join(laneRunDir, "orphan1.done"),
      reportFile: join(laneRunDir, "orphan1-last.md"),
      composeProjects: [],
      tmpDir: orphanTmp,
      tmpDev: st.dev,
      tmpIno: st.ino,
      state: "running",
      identity: { invocationId: "inv-orphan1", cgroupPath: `/user.slice/h2a-agents.slice/${orphanUnit}` },
    }));

    // Live sibling lane in the same trustedRunDir must remain untouched.
    const siblingUnit = "h2a-example-cond--lane2-live2.scope";
    const siblingTmp = join(f.tmpBase, "live2-abc");
    mkdirSync(siblingTmp, { mode: 0o700 });
    const sst = await import("node:fs").then((fs) => fs.lstatSync(siblingTmp));
    f.activeScopes.set(siblingUnit, { invocationId: "inv-live2", active: true, stuck: false });
    writeFileSync(join(siblingRunDir, "live2.lane.json"), JSON.stringify({
      schema: "h2a.lane-ownership.v1",
      slice: "h2a-agents.slice",
      runId: "live2",
      conductor: "example-cond",
      lane: "lane2",
      worktree: f.worktree,
      repoRoot: f.repoRoot,
      centralCgroup: "/user.slice/central.scope",
      scopeUnit: siblingUnit,
      model: "gemini-4-hydrogen-high",
      briefRef: "sha256:fictional",
      startedAt: "2026-01-01T00:00:00.000Z",
      logFile: join(siblingRunDir, "live2.log"),
      doneFile: join(siblingRunDir, "live2.done"),
      reportFile: join(siblingRunDir, "live2-last.md"),
      composeProjects: [],
      tmpDir: siblingTmp,
      tmpDev: sst.dev,
      tmpIno: sst.ino,
      state: "running",
      identity: { invocationId: "inv-live2", cgroupPath: `/user.slice/h2a-agents.slice/${siblingUnit}` },
    }));

    // No exclusiveRunDir flag: production supervisor entry reconciles lane1's orphan automatically.
    const res = await runAgyHeadless({
      command: f.agyBin,
      args: ["--model", "gemini-4-hydrogen-high"],
      model: "gemini-4-hydrogen-high",
      resultPath: f.resultPath,
      logPath: f.logPath,
      cage: f.request("gemini-4-hydrogen-high", "runafterorphan"),
      cageDeps: f.deps,
    });
    expect(res.state).toBe("done");
    const orphanManifest = JSON.parse(readFileSync(join(laneRunDir, "orphan1.lane.json"), "utf8"));
    expect(orphanManifest).toMatchObject({ state: "interrupted", capacityRetained: false });
    expect(existsSync(orphanTmp)).toBe(false);
    expect(f.stops).toEqual([orphanUnit, "h2a-example-cond--lane1-runafterorphan.scope"]);
    // Reconciling the orphan must not prematurely drop the new run's gate lease.
    expect(f.gate.droppedSlots()).toBe(1);
    expect(f.gate.activeSlots()).toBe(0);
    // Sibling lane must remain untouched.
    expect(JSON.parse(readFileSync(join(siblingRunDir, "live2.lane.json"), "utf8")).state).toBe("running");
    expect(existsSync(siblingTmp)).toBe(true);
    expect(f.activeScopes.get(siblingUnit)?.active).toBe(true);
  });

  it("refuses a concurrent duplicate launch on the same lane while the first supervisor holds the lane lock", async () => {
    const f = createFixture();
    const first = await launchAgyCage(f.request("gemini-4-hydrogen-high", "runlive1"), f.deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    try {
      const second = await launchAgyCage(f.request("gemini-4-hydrogen-high", "runlive2"), f.deps);
      expect(second).toMatchObject({ ok: false, code: "agy-cage-lane-busy" });
      expect(f.gate.activeSlots()).toBe(1);
    } finally {
      await first.finalize({ exitCode: 0 });
    }
    expect(f.gate.activeSlots()).toBe(0);
  });

  it("writes a terminal failure result.json even when finalize throws", async () => {
    const f = createFixture();
    const res = await runAgyHeadless({
      command: f.agyBin,
      args: ["--model", "gemini-4-hydrogen-high"],
      model: "gemini-4-hydrogen-high",
      resultPath: f.resultPath,
      logPath: f.logPath,
      cage: f.request("gemini-4-hydrogen-high", "runfinerr1"),
      cageDeps: {
        ...f.deps,
        scope: {
          ...f.deps.scope,
          runSystemctl: (args) => {
            if (args[1] === "stop") throw new Error("systemctl stop exploded");
            return f.deps.scope!.runSystemctl!(args);
          },
        },
      },
    });
    expect(res).toMatchObject({
      kind: "h2a.run.failure",
      state: "failed",
      code: "agy-cage-teardown-incomplete",
    });
    expect(JSON.parse(readFileSync(f.resultPath, "utf8"))).toEqual(res);
  });
});
