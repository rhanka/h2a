// @ts-ignore Shared JS test isolation helper.
import { createPrivateTestDirectory, setupNativeTestEnvironment } from "../../../h2a/test/helpers/native-isolation.js";
setupNativeTestEnvironment(afterAll);
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PtyHandle, PtySpawner } from "../pty.js";
import {
  persistNativeTerminalPgid,
  pruneNativeTerminalPgidEntry,
  readNativeTerminalPgid,
} from "../registry.js";
import {
  DSR_FALLBACK_CONTROLLER_READS,
  DSR_FROZEN_CLIENT_TIMEOUT_MS,
  groupIsOnlyZombies,
  MAX_PENDING_DSR,
  NativeTerminalHost,
  posixProcessGroupReaper,
  reconcileDeadHostOrphans,
  type NativeTerminalProcFrame,
  type NativeTerminalProcessGroupReaper,
} from "./host.js";
import type { NativeTerminalStopSignal } from "./protocol.js";
import { NATIVE_TERMINAL_RESET_MARKER } from "@sentropic/cluster-mesh/workstation/terminal";
import { HOST_FAULT_COUNTERS, hostFaultCounters } from "./fault-counters.js";
import { hostLogSinkDiagnostics } from "./crash-safe-log.js";

let scratch: string;
let registryPath: string;
// Real processes a test starts to observe real /proc states. They outlive the
// assertions, so this suite owns their cleanup even when one aborts the test.
const strayProcesses = new Set<ChildProcess>();
const strayProcessGroups = new Set<ChildProcess>();

beforeEach(() => {
  scratch = createPrivateTestDirectory("h-");
  registryPath = join(scratch, "registry.json");
});

afterEach(async () => {
  for (const child of strayProcesses) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, "exit", { signal: AbortSignal.timeout(3_000) });
    if (strayProcessGroups.has(child) && child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Not a group leader, or already gone.
      }
    }
    child.kill("SIGKILL");
    await exited;
  }
  strayProcesses.clear();
  strayProcessGroups.clear();
  rmSync(scratch, { recursive: true, force: true });
});

/** Is a C compiler available? Gates the one real multithreaded-zombie case. */
const HAS_CC =
  process.platform === "linux" &&
  spawnSync("cc", ["--version"], { stdio: "ignore" }).status === 0;

/**
 * One `/proc/<pid>/stat` line, in the REAL kernel layout the census parses:
 * field 1 pid, field 2 `comm` (parenthesized, may contain spaces), field 3
 * state, field 4 ppid, field 5 pgrp, then filler. The `comm` below deliberately
 * carries a space and a paren so a fixture exercises the same "anchor on the
 * LAST ') '" rule the real reader documents.
 */
function statLine(pid: number, state: string, pgrp: number): string {
  const filler = Array.from({ length: 30 }, () => "0").join(" ");
  return `${pid} (node (pty) host) ${state} 1 ${pgrp} ${filler}\n`;
}

/**
 * Build a `/proc`-shaped fixture tree the census can be pointed at, so the
 * multithreaded-zombie shape (`Zl`: leader task exited, another task still
 * running) is testable WITHOUT a compiler — the real-process case below is
 * gated on `cc` and skipped where there is none.
 *
 * Every process gets a `task/` directory: with no explicit `tasks`, a single
 * task whose state is the process state (an ordinary single-threaded process).
 * `self/mountinfo` is always written because the census refuses to answer at
 * all when it cannot check the proc mount for `hidepid`.
 */
function procFixture(spec: {
  hidepid?: string;
  mountinfo?: string;
  processes: ReadonlyArray<{
    pid: number;
    pgrp: number;
    state: string;
    tasks?: ReadonlyArray<{ tid: number; state: string }>;
  }>;
}): string {
  const root = mkdtempSync(join(scratch, "proc-"));
  mkdirSync(join(root, "self"), { recursive: true });
  writeFileSync(
    join(root, "self", "mountinfo"),
    spec.mountinfo ??
      `54 46 0:25 / ${root} rw,nosuid,nodev,noexec,relatime shared:12 - proc proc rw${
        spec.hidepid === undefined ? "" : `,hidepid=${spec.hidepid}`
      }\n`,
  );
  for (const entry of spec.processes) {
    const dir = join(root, String(entry.pid));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "stat"), statLine(entry.pid, entry.state, entry.pgrp));
    const tasks = entry.tasks ?? [{ tid: entry.pid, state: entry.state }];
    for (const task of tasks) {
      const taskDir = join(dir, "task", String(task.tid));
      mkdirSync(taskDir, { recursive: true });
      writeFileSync(
        join(taskDir, "stat"),
        statLine(task.tid, task.state, entry.pgrp),
      );
    }
  }
  return root;
}

/** `/proc/<pid>/stat` field 3 (state), or undefined when unreadable. */
function processState(pid: number): string | undefined {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    return raw.slice(raw.lastIndexOf(") ") + 2).split(" ")[0];
  } catch {
    return undefined;
  }
}

/** States of the /proc members of `pgid` AMONG THE PID CANDIDATES this test
 * started (round-4 confinement finding: this helper used to enumerate and
 * stat EVERY pid in /proc). The candidates are the group's own pids, tracked
 * by the caller — a member the test never learned a pid for cannot exist for
 * a group whose leader the test itself spawned. */
function processGroupStates(pgid: number, candidates: readonly number[]): string[] {
  const states: string[] = [];
  for (const pid of candidates) {
    try {
      const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
      if (Number(fields[2]) === pgid) states.push(fields[0]!);
    } catch {
      // Exited mid-scan.
    }
  }
  return states;
}

/** Direct children of a process this test started (the /proc `children` file
 * of an owned pid — no global enumeration). */
function directChildrenPids(pid: number): number[] {
  try {
    const raw = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8");
    const trimmed = raw.trim();
    return trimmed.length === 0 ? [] : trimmed.split(/\s+/).map(Number);
  } catch {
    return [];
  }
}

/**
 * A /proc-shaped view holding EXACTLY the real processes this test started
 * (round-4 confinement finding): one symlink per owned pid, plus the
 * positively-described proc mount line the census requires. The REAL reader
 * runs unchanged against this root — real stat, real thread lists, dangling
 * pins reading as ENOENT/ESRCH exactly like a mid-scan exit — so only the
 * enumeration is confined, never the evidence itself.
 */
function ownedProcView(pids: readonly number[]): string {
  const root = mkdtempSync(join(scratch, "owned-proc-"));
  mkdirSync(join(root, "self"), { recursive: true });
  writeFileSync(
    join(root, "self", "mountinfo"),
    `54 46 0:25 / ${root} rw,nosuid,nodev,noexec,relatime shared:12 - proc proc rw\n`,
  );
  for (const pid of pids) {
    try {
      symlinkSync(`/proc/${pid}`, join(root, String(pid)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  return root;
}

async function eventuallyTrue(read: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (read()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition did not become true within 2s");
}

async function eventuallyNumber(read: () => number): Promise<number> {
  let last = Number.NaN;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    last = read();
    if (Number.isSafeInteger(last) && last > 0) return last;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no usable number was produced within 2s (last: ${last})`);
}

/**
 * A fake group reaper: NEVER sends real signals at StubPty's fabricated
 * pids/pgids (which are not real OS process groups). `killGroup` marks the
 * pgid dead immediately, matching how a real group-SIGKILL behaves once the
 * OS actually reaps it — fast and deterministic for a unit test.
 */
function fakeReaper(): {
  reaper: NativeTerminalProcessGroupReaper;
  killGroup: ReturnType<typeof vi.fn<(pgid: number, signal: NativeTerminalStopSignal) => void>>;
  alive: Set<number>;
} {
  const alive = new Set<number>();
  const killGroup = vi.fn((pgid: number, _signal: NativeTerminalStopSignal) => {
    alive.delete(pgid);
  });
  return {
    reaper: {
      killGroup,
      isGroupAlive: (pgid: number) => alive.has(pgid),
      describeGroup: () => "fake-reaper: no real /proc backing",
    },
    killGroup,
    alive,
  };
}

/**
 * A fake group-leader-start-time reader: NEVER touches real /proc for
 * StubPty's fabricated pgids. Returns `defaultValue` for any pid that hasn't
 * been explicitly overridden via `values`, so `host.create()` (which reads
 * this at spawn time, before the test can learn the fabricated pgid) gets a
 * deterministic baseline for free; the test then mutates `values` for that
 * pgid to simulate the CURRENT read differing (recycled) or failing
 * (leader-absent) at kill-time.
 */
function fakeLeaderStartTimeReader(defaultValue: number): {
  read: (pid: number) => number | undefined;
  values: Map<number, number | undefined>;
} {
  const values = new Map<number, number | undefined>();
  return {
    read: (pid) => (values.has(pid) ? values.get(pid) : defaultValue),
    values,
  };
}

/**
 * A fake group-member-token probe: NEVER touches real /proc for StubPty's
 * fabricated pgids. `carriedTokens` maps a pgid to the ONE token some
 * (unspecified) surviving member of that group currently carries — a test
 * sets it to the SAME value it persisted to simulate a real member found
 * carrying it, a DIFFERENT value (or leaves it unset) to simulate none
 * doing so.
 */
function fakeGroupMemberTokenProbe(): {
  find: (pgid: number, expectedToken: string) => boolean;
  carriedTokens: Map<number, string>;
} {
  const carriedTokens = new Map<number, string>();
  return {
    find: (pgid, expectedToken) => carriedTokens.get(pgid) === expectedToken,
    carriedTokens,
  };
}

class StubPty implements PtyHandle {
  static #nextPid = 41000;
  readonly pid = StubPty.#nextPid++;
  readonly pgid = this.pid;
  readonly cols = 80;
  readonly rows = 24;
  readonly #dataHandlers = new Set<(chunk: string) => void>();
  readonly #exitHandlers = new Set<
    (event: { exitCode: number; signal?: number }) => void
  >();
  readonly write = vi.fn();
  readonly resize = vi.fn();
  readonly kill = vi.fn();

  onData(handler: (chunk: string) => void): { dispose(): void } {
    this.#dataHandlers.add(handler);
    return { dispose: () => this.#dataHandlers.delete(handler) };
  }

  onExit(
    handler: (event: { exitCode: number; signal?: number }) => void,
  ): { dispose(): void } {
    this.#exitHandlers.add(handler);
    return { dispose: () => this.#exitHandlers.delete(handler) };
  }

  emitData(chunk: string): void {
    for (const handler of this.#dataHandlers) handler(chunk);
  }

  emitExit(event: { exitCode: number; signal?: number }): void {
    for (const handler of this.#exitHandlers) handler(event);
  }
}

function stubSpawner(): {
  spawner: PtySpawner;
  ptys: Map<string, StubPty>;
} {
  const ptys = new Map<string, StubPty>();
  return {
    ptys,
    spawner: (options) => {
      const pty = new StubPty();
      ptys.set(options.command, pty);
      return pty;
    },
  };
}

function createSession(host: NativeTerminalHost, id: string): void {
  host.create({
    id,
    command: id,
    args: [],
    cwd: `/workspace/${id}`,
    env: {},
    cols: 80,
    rows: 24,
  });
}

describe("NativeTerminalHost writeIfSeq", () => {
  function session() {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "guarded-write", spawner, registryPath, replayBytesPerSession: 1024,
      reaper: { killGroup: vi.fn(), isGroupAlive: () => false, describeGroup: () => "" },
    });
    const id = "guarded-write";
    createSession(host, id);
    return { host, id, pty: ptys.get(id)! };
  }

  it("writes exact input once and records human activity when the sequence matches", () => {
    const { host, id, pty } = session();
    const lease = host.acquireController(id, "human", "human", { passive: true });
    const { latestSeq } = host.readOutput(id, 0);
    const data = "\x1b[Bé\r";
    expect(host.state(id).lastHumanActivityAt).toBeNull();
    expect(host.writeIfSeq(lease, latestSeq, data)).toBe("written");
    expect(pty.write.mock.calls).toEqual([[data]]);
    expect(host.state(id).lastHumanActivityAt).toEqual(expect.any(Number));
  });

  it("refuses input without recording human activity when output follows the read", () => {
    const { host, id, pty } = session();
    const lease = host.acquireController(id, "human", "human", { passive: true });
    const { latestSeq } = host.readOutput(id, 0);
    pty.emitData("permission card");
    expect(host.writeIfSeq(lease, latestSeq, "\r")).toBe("stale-screen");
    expect(pty.write).not.toHaveBeenCalled();
    expect(host.state(id).lastHumanActivityAt).toBeNull();
  });

  it("orders writes and output in the same tick, while ordinary write still forwards input", () => {
    const { host, id, pty } = session();
    const lease = host.acquireController(id, "automation", "automation");
    pty.emitData("menu");
    const { latestSeq } = host.readOutput(id, 0);
    expect(host.writeIfSeq(lease, latestSeq, "first")).toBe("written");
    expect(pty.write.mock.calls).toEqual([["first"]]);
    pty.emitData("new screen");
    expect(host.writeIfSeq(lease, latestSeq, "second")).toBe("stale-screen");
    host.write(lease, "ordinary\r");
    expect(pty.write.mock.calls).toEqual([["first"], ["ordinary\r"]]);
    expect(host.state(id).lastHumanActivityAt).toBeNull();
  });

  it.each(["replaced", "released", "incarnation", "generation", "controller", "stopping", "exited"])(
    "refuses a stale lease before checking the screen (%s)", (reason) => {
      const { host, id, pty } = session();
      let lease = host.acquireController(id, "first", "human");
      switch (reason) {
        case "replaced": host.acquireController(id, "second", "human", { takeover: true }); break;
        case "released": host.releaseController(lease); break;
        case "incarnation": lease = { ...lease, incarnation: "other" }; break;
        case "generation": lease = { ...lease, generation: "other" }; break;
        case "controller": lease = { ...lease, controllerId: "other" }; break;
        case "stopping": host.stop(lease); break;
        case "exited": pty.emitExit({ exitCode: 0 }); break;
      }
      expect(host.writeIfSeq(lease, 1, "\r")).toBe("stale-epoch");
      expect(pty.write).not.toHaveBeenCalled();
    },
  );

  it("refuses input while a soft respawn is in progress", async () => {
    const { host, id, pty } = session();
    const lease = host.acquireController(id, "human", "human", { passive: true });
    const { generation, incarnation, latestSeq } = host.state(id);
    const respawn = host.respawnIfIncarnation({
      id, generation, incarnation, command: id, cwd: "/workspace", args: [], env: {},
    });
    try {
      expect(pty.kill).toHaveBeenCalledWith("SIGTERM");
      expect(host.writeIfSeq(lease, latestSeq, "\r")).toBe("stale-screen");
      expect(pty.write).not.toHaveBeenCalled();
      expect(host.state(id).lastHumanActivityAt).toBeNull();
    } finally {
      pty.emitExit({ exitCode: 0 });
      await respawn;
    }
  });

  it("leaves pending DSR and a split CPR intact for ordinary write", () => {
    vi.useFakeTimers();
    try {
      const { host, id, pty } = session();
      const lease = host.acquireController(id, "tty", "human", { terminalResponder: true });
      pty.emitData("\x1b[4;2H\x1b[6n\x1b[9;15H\x1b[6n");
      host.write(lease, "\x1b[4;");
      expect(pty.write.mock.calls).toEqual([["\x1b[4;"]]);
      pty.write.mockClear();
      const { latestSeq, lastHumanActivityAt } = host.state(id);
      vi.setSystemTime(Date.now() + 1);
      expect(host.writeIfSeq(lease, latestSeq, "2R\x1b[9;15Rordinary")).toBe("stale-screen");
      expect(pty.write).not.toHaveBeenCalled();
      expect(host.state(id).lastHumanActivityAt).toBe(lastHumanActivityAt);
      host.write(lease, "2R");
      vi.advanceTimersByTime(DSR_FROZEN_CLIENT_TIMEOUT_MS);
      host.write(lease, "\x1b[9;15Rordinary");
      expect(pty.write.mock.calls).toEqual([["2R"], ["\x1b[1;1R"], ["ordinary"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([[0, ""], [-1, "x"], [0.5, "x"], [NaN, "x"], [2 ** 53, "x"]])(
    "rejects invalid sequence %s or empty input %j", (seq, data) => {
      const { host, id, pty } = session();
      const lease = host.acquireController(id, "automation", "automation");
      expect(() => host.writeIfSeq(lease, seq, data)).toThrow(RangeError);
      expect(pty.write).not.toHaveBeenCalled();
    },
  );
});

describe("NativeTerminalHost", () => {
  it("refuses guarded shell respawn while an agent owns the foreground", async () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "guarded-shell", spawner, registryPath, replayBytesPerSession: 1024,
      readLeaderStartTime: () => 1,
      readApplicationForeground: () => ({
        foregroundProcessGroup: 81_001,
        application: { pid: 81_002, birth: "2", state: "S", processGroup: 81_001 },
      }),
    });
    try {
      createSession(host, "guarded-shell");
      const state = host.state("guarded-shell");
      const kill = vi.spyOn(ptys.get("guarded-shell")!, "kill");
      expect(state.applicationFacet).toBe("cli");
      await expect(host.respawnIfIncarnation({
        id: state.id, generation: state.generation, incarnation: state.incarnation,
        shellRevision: state.foregroundRevision!, command: "replacement", cwd: "/workspace", args: [], env: {},
      })).rejects.toThrow(/foreground changed/);
      expect(kill).not.toHaveBeenCalled();
      expect(ptys.has("replacement")).toBe(false);
    } finally {
      host.stopAll();
    }
  });

  it("invalidates the foreground revision on a fragmented reset without inferring a shell", () => {
    const { spawner, ptys } = stubSpawner();
    const registryPath = join(createPrivateTestDirectory("facet-reset"), "registry.json");
    const readApplicationForeground = vi.fn(() => ({
      foregroundProcessGroup: 81_001,
      application: { pid: 81_002, birth: "2", state: "S", processGroup: 81_001 },
    }));
    const host = new NativeTerminalHost({
      generation: "facet-reset",
      spawner,
      registryPath,
      replayBytesPerSession: 1024,
      readLeaderStartTime: () => 1,
      readApplicationForeground,
    });
    const changed = vi.fn();
    const unsubscribe = host.onApplicationForegroundChange(changed);
    try {
      createSession(host, "fixture-reset");
      const first = host.state("fixture-reset");
      const pty = ptys.get("fixture-reset")!;
      pty.emitData(NATIVE_TERMINAL_RESET_MARKER.slice(0, 7));
      expect(changed).toHaveBeenCalledTimes(1);
      pty.emitData(NATIVE_TERMINAL_RESET_MARKER.slice(7));
      expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({
        applicationFacet: "unknown",
        foregroundRevision: first.foregroundRevision! + 1,
      }));
      expect(host.state("fixture-reset")).toMatchObject({
        applicationFacet: "cli",
        applicationIncarnation: first.applicationIncarnation,
        foregroundRevision: first.foregroundRevision! + 2,
      });
    } finally {
      unsubscribe();
      host.stopAll();
    }
  });
  it("should use reserved launch ownership and reject a different host before spawning", () => {
    const { spawner } = stubSpawner();
    const spawn = vi.fn(spawner);
    const host = new NativeTerminalHost({ generation: "g", replayBytesPerSession: 1024, registryPath, spawner: spawn });
    const options = { id: "reserved", command: "reserved", args: [], cwd: "/workspace", env: {}, cols: 80, rows: 24,
      launchFence: { generation: "other", incarnation: "12345678-1234-1234-1234-123456789abc" } };
    expect(() => host.create(options)).toThrow("invalid native launch fence");
    expect(spawn).not.toHaveBeenCalled();
    const state = host.create({ ...options, launchFence: { ...options.launchFence, generation: "g" } });
    expect(state.incarnation).toBe(options.launchFence.incarnation);
    expect(state.generation).toBe("g");
  });
  it("should keep output and exit lifecycle independent across sessions", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-generation-1",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });

    createSession(host, "alpha");
    createSession(host, "beta");
    ptys.get("alpha")!.emitData("alpha-output");
    ptys.get("beta")!.emitData("beta-output");
    ptys.get("alpha")!.emitExit({ exitCode: 7, signal: 15 });
    ptys.get("alpha")!.emitData("ignored-after-exit");
    ptys.get("alpha")!.emitExit({ exitCode: 0 });
    ptys.get("beta")!.emitData("-still-running");

    expect(host.readOutput("alpha", 0)).toEqual({
      generation: "host-generation-1",
      incarnation: expect.any(String),
      chunks: [{ seq: 1, data: "alpha-output" }],
      gap: null,
      latestSeq: 1,
    });
    expect(host.readOutput("beta", 0)).toEqual({
      generation: "host-generation-1",
      incarnation: expect.any(String),
      chunks: [
        { seq: 1, data: "beta-output" },
        { seq: 2, data: "-still-running" },
      ],
      gap: null,
      latestSeq: 2,
    });
    expect(host.list()).toEqual([
      {
        id: "alpha",
        generation: "host-generation-1",
        incarnation: expect.any(String),
        pid: expect.any(Number),
        cols: 80,
        rows: 24,
        lastLocalSize: null,
        status: "exited",
        latestSeq: 1,
        writeIfSeq: 1,
        exit: { exitCode: 7, signal: 15 },
        stopSignal: null,
        processGroupEmpty: true,
        controlled: false,
        holderKind: "none",
        controller: null,
        controllerEpoch: 0,
        lastHumanActivityAt: null,
        startedAt: expect.any(Number),
        applicationFacet: "unknown",
        applicationIncarnation: null,
        foregroundProcessGroup: null,
        foregroundRevision: 1,
      },
      {
        id: "beta",
        generation: "host-generation-1",
        incarnation: expect.any(String),
        pid: expect.any(Number),
        cols: 80,
        rows: 24,
        lastLocalSize: null,
        status: "running",
        latestSeq: 2,
        writeIfSeq: 1,
        exit: null,
        stopSignal: null,
        controlled: false,
        holderKind: "none",
        controller: null,
        controllerEpoch: 0,
        lastHumanActivityAt: null,
        startedAt: expect.any(Number),
        applicationFacet: "unknown",
        applicationIncarnation: null,
        foregroundProcessGroup: null,
        foregroundRevision: 0,
      },
    ]);
  });

  it("LH-04 publishes initial PTY dimensions, null lastLocalSize and none holderKind across create, state and list", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-generation-lh04-create",
      replayBytesPerSession: 64,
      spawner,
      registryPath,
    });

    const created = host.create({
      id: "sized",
      command: "sized",
      args: [],
      cwd: "/workspace/sized",
      env: {},
      cols: 101,
      rows: 37,
    });
    ptys.get("sized")!.emitData("hello-sized");

    expect(created).toMatchObject({
      id: "sized",
      cols: 101,
      rows: 37,
      lastLocalSize: null,
      controlled: false,
      holderKind: "none",
      controller: null,
    });
    expect(host.state("sized")).toMatchObject({
      id: "sized",
      cols: 101,
      rows: 37,
      lastLocalSize: null,
      controlled: false,
      holderKind: "none",
      controller: null,
    });
    expect(host.list()).toEqual([
      expect.objectContaining({
        id: "sized",
        cols: 101,
        rows: 37,
        lastLocalSize: null,
        controlled: false,
        holderKind: "none",
        controller: null,
      }),
    ]);
    expect(host.readOutput("sized", 0)).toEqual({
      generation: "host-generation-lh04-create",
      incarnation: created.incarnation,
      chunks: [{ seq: 1, data: "hello-sized" }],
      gap: null,
      latestSeq: 1,
    });
  });

  it("should answer DSR cursor queries with a cursor-position report", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-generation-dsr",
      replayBytesPerSession: 4096,
      spawner,
      registryPath,
    });

    createSession(host, "tui");
    const pty = ptys.get("tui")!;
    pty.emitData("banner\x1b[6n");
    expect(pty.write).toHaveBeenCalledTimes(1);
    expect(pty.write).toHaveBeenLastCalledWith("\x1b[1;1R");

    // A query split across chunks is still answered exactly once.
    pty.emitData("pre\x1b[");
    expect(pty.write).toHaveBeenCalledTimes(1);
    pty.emitData("6npost");
    expect(pty.write).toHaveBeenCalledTimes(2);

    // Ordinary output (incl. a lone ESC) triggers no answer.
    pty.emitData("plain\x1b[row");
    expect(pty.write).toHaveBeenCalledTimes(2);

    // No answer after exit.
    pty.emitExit({ exitCode: 0 });
    pty.emitData("\x1b[6n");
    expect(pty.write).toHaveBeenCalledTimes(2);
  });

  it("should contain a faulty pty data callback without losing the host or other sessions", () => {
    const before = hostFaultCounters();
    const { spawner, ptys } = stubSpawner();
    const lines: string[] = [];
    const host = new NativeTerminalHost({
      generation: "host-generation-guard",
      replayBytesPerSession: 4096,
      spawner,
      registryPath,
      log: (line) => lines.push(line),
    });

    createSession(host, "hostile-data");
    createSession(host, "healthy-data");
    // A data chunk whose mere length read throws runs on the host's shared
    // event loop: without a guard this is an uncaughtException, the exact
    // class of failure that crash-looped the night of 2026-10-10/11.
    const hostile = { get length() { throw new Error("hostile data chunk"); } } as unknown as string;
    expect(() => ptys.get("hostile-data")!.emitData(hostile)).not.toThrow();
    // The faulty session's subscription is disposed: later chunks are not
    // delivered to the faulty callback at all.
    expect(() => ptys.get("hostile-data")!.emitData("later-chunk")).not.toThrow();
    expect(ptys.get("hostile-data")!.write).not.toHaveBeenCalled();
    expect(lines.some((line) => line.includes("contained a faulty pty data callback")
      && line.includes("hostile-data"))).toBe(true);
    // The guard owns its DISTINCT named counter; no other site moved.
    expect(hostFaultCounters()[HOST_FAULT_COUNTERS.ptyDataCallbackContained]).toBe((before[HOST_FAULT_COUNTERS.ptyDataCallbackContained] ?? 0) + 1);
    expect(hostLogSinkDiagnostics().faultCounters.h2a_host_pty_callback_failures).toBe((before[HOST_FAULT_COUNTERS.hostPtyCallbackFailures] ?? 0) + 1);

    // The host and the OTHER session keep serving output.
    ptys.get("healthy-data")!.emitData("healthy-output");
    expect(host.readOutput("healthy-data", 0).chunks).toEqual([{ seq: 1, data: "healthy-output" }]);
  });

  it("should settle a session from a faulty pty exit callback and keep the host alive", () => {
    const before = hostFaultCounters();
    const { spawner, ptys } = stubSpawner();
    const lines: string[] = [];
    const host = new NativeTerminalHost({
      generation: "host-generation-guard",
      replayBytesPerSession: 4096,
      spawner,
      registryPath,
      log: (line) => lines.push(line),
    });

    createSession(host, "hostile-exit");
    // An exit event whose signal field throws runs synchronously on the
    // host's shared event loop; the guard must finalize the record from the
    // readable fields instead of letting the throw escape.
    const hostileEvent = {
      exitCode: 3,
      get signal() { throw new Error("hostile exit signal"); },
    } as { exitCode: number; signal?: number };
    expect(() => ptys.get("hostile-exit")!.emitExit(hostileEvent)).not.toThrow();
    const state = host.state("hostile-exit");
    expect(state.status).toBe("exited");
    expect(state.exit).toEqual({ exitCode: 3 });
    expect(lines.some((line) => line.includes("contained a faulty pty exit callback")
      && line.includes("hostile-exit"))).toBe(true);
    // The guard owns its DISTINCT named counter.
    expect(hostFaultCounters()[HOST_FAULT_COUNTERS.ptyExitCallbackContained]).toBe((before[HOST_FAULT_COUNTERS.ptyExitCallbackContained] ?? 0) + 1);
    expect(hostLogSinkDiagnostics().faultCounters.h2a_host_pty_callback_failures).toBe((before[HOST_FAULT_COUNTERS.hostPtyCallbackFailures] ?? 0) + 1);

    // The host still serves other sessions.
    createSession(host, "healthy-exit");
    ptys.get("healthy-exit")!.emitExit({ exitCode: 0 });
    expect(host.state("healthy-exit").status).toBe("exited");
  });

  it("should settle an unreadable pty exit code as minus one and keep the host alive", () => {
    const { spawner, ptys } = stubSpawner();
    const before = hostFaultCounters();
    const host = new NativeTerminalHost({ generation: "unreadable-exit", replayBytesPerSession: 4096,
      spawner, registryPath });
    createSession(host, "unreadable");
    const event = { get exitCode() { throw new Error("unreadable exit code"); } };
    expect(() => ptys.get("unreadable")!.emitExit(event)).not.toThrow();
    expect(host.state("unreadable").exit).toEqual({ exitCode: -1 });
    expect(hostLogSinkDiagnostics().faultCounters.h2a_host_pty_callback_failures).toBe((before[HOST_FAULT_COUNTERS.hostPtyCallbackFailures] ?? 0) + 1);
    createSession(host, "still-serving");
    ptys.get("still-serving")!.emitData("alive");
    expect(host.readOutput("still-serving", 0).chunks[0]?.data).toBe("alive");
  });

  it("should expose the named pty write-break counter and keep serving after a DSR write throws", () => {
    const { spawner, ptys } = stubSpawner();
    const before = hostFaultCounters();
    const host = new NativeTerminalHost({ generation: "write-break", replayBytesPerSession: 4096,
      spawner, registryPath });
    createSession(host, "broken-write");
    createSession(host, "healthy-write");
    const pty = ptys.get("broken-write")!;
    pty.write.mockImplementation(() => { throw new Error("EPIPE"); });
    expect(() => pty.emitData("\x1b[6n\x1b[6n")).not.toThrow();
    expect(pty.write).toHaveBeenCalledTimes(1);
    expect(hostLogSinkDiagnostics().faultCounters.h2a_host_pty_write_breaks).toBe((before[HOST_FAULT_COUNTERS.hostPtyWriteBreaks] ?? 0) + 1);
    ptys.get("healthy-write")!.emitData("still-alive");
    expect(host.readOutput("healthy-write", 0).chunks[0]?.data).toBe("still-alive");
  });

  it("should keep a durable row when its data callback throws while the group is alive", async () => {
    const { spawner, ptys } = stubSpawner();
    const { reaper, alive, killGroup } = fakeReaper();
    const host = new NativeTerminalHost({ generation: "durable-callback", replayBytesPerSession: 4096,
      spawner, registryPath, reaper, readLeaderStartTime: () => 1000 });
    createSession(host, "durable");
    const pty = ptys.get("durable")!;
    alive.add(pty.pgid);
    const before = hostFaultCounters();
    const hostile = { get length() { throw new Error("bad data"); } } as unknown as string;
    expect(() => pty.emitData(hostile)).not.toThrow();
    expect(hostLogSinkDiagnostics().faultCounters.h2a_host_pty_callback_failures).toBe((before[HOST_FAULT_COUNTERS.hostPtyCallbackFailures] ?? 0) + 1);
    expect(readNativeTerminalPgid("durable", registryPath)).toMatchObject({ status: "resolved", pgid: pty.pgid });
    vi.useFakeTimers();
    try {
      pty.emitExit({ exitCode: 0 });
      await vi.runOnlyPendingTimersAsync();
      expect(readNativeTerminalPgid("durable", registryPath).status).toBe("resolved");
      // Only a later positive group-empty proof permits removing this row.
      alive.delete(pty.pgid);
      // The reconcile path owns the compare-and-delete after a positive reap.
      const summary = await reconcileDeadHostOrphans({ registryPath, ownerProbe: () => "dead",
        reap: (id, pgid, signal, expected) => host.reapOrphan(id, signal, pgid, expected), log: vi.fn() });
      expect(summary.outcomes).toContainEqual(expect.objectContaining({ sessionId: "durable", status: "reaped" }));
      expect(readNativeTerminalPgid("durable", registryPath).status).toBe("unresolved");
      expect(killGroup).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("should let the controller escalate one stopping session without affecting another", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-generation-2",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });

    createSession(host, "alpha");
    createSession(host, "beta");
    const lease = host.acquireController("alpha", "stopper");

    expect(host.stop(lease, "SIGTERM")).toMatchObject({
      id: "alpha",
      status: "stopping",
      stopSignal: "SIGTERM",
    });
    expect(host.stop(lease, "SIGKILL")).toMatchObject({
      id: "alpha",
      status: "stopping",
      stopSignal: "SIGKILL",
    });
    expect(ptys.get("alpha")!.kill).toHaveBeenCalledTimes(2);
    expect(ptys.get("alpha")!.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
    expect(ptys.get("alpha")!.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
    expect(ptys.get("beta")!.kill).not.toHaveBeenCalled();

    ptys.get("alpha")!.emitExit({ exitCode: 0 });
    ptys.get("beta")!.emitData("alive");

    expect(host.state("alpha")).toMatchObject({
      status: "exited",
      exit: { exitCode: 0 },
    });
    expect(host.state("beta")).toMatchObject({
      status: "running",
      latestSeq: 1,
    });
  });

  it("should force-stop every non-exited session during bounded host shutdown", async () => {
    const { spawner, ptys } = stubSpawner();
    const { reaper, killGroup, alive } = fakeReaper();
    const host = new NativeTerminalHost({
      generation: "host-generation-force",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
    });
    createSession(host, "alpha");
    createSession(host, "beta");
    alive.add(ptys.get("alpha")!.pgid);
    alive.add(ptys.get("beta")!.pgid);

    const lease = host.acquireController("alpha", "stopper");
    host.stop(lease, "SIGTERM");
    // forceStopAll is the FORCE path: it emits the group SIGKILL itself, from
    // the parent, via the injected reaper — it must NOT go through the pty's
    // own kill() (that would depend on the victim's own trap handler, the
    // bug this fix removes).
    expect(await host.forceStopAll("SIGKILL")).toEqual([
      expect.objectContaining({ id: "alpha", status: "stopping", stopSignal: "SIGKILL" }),
      expect.objectContaining({ id: "beta", status: "stopping", stopSignal: "SIGKILL" }),
    ]);
    // The single-session stop() above still used the pty's own kill() (SIGTERM) —
    // that graceful path is unchanged. forceStopAll must not have called it again.
    expect(ptys.get("alpha")!.kill).toHaveBeenCalledOnce();
    expect(ptys.get("alpha")!.kill).toHaveBeenCalledWith("SIGTERM");
    expect(ptys.get("beta")!.kill).not.toHaveBeenCalled();
    // Instead, forceStopAll must have emitted a PARENT-side group kill for
    // both sessions' pgids, and waited for the reaper to confirm death.
    expect(killGroup).toHaveBeenCalledWith(ptys.get("alpha")!.pgid, "SIGKILL");
    expect(killGroup).toHaveBeenCalledWith(ptys.get("beta")!.pgid, "SIGKILL");
    expect(alive.size).toBe(0);
  });

  it("DURABLE_ROW_IS_PRUNED_WHEN_A_SESSIONS_PTY_EXITS_AND_ITS_GROUP_IS_CONFIRMED_EMPTY", async () => {
    // A durable row exists to make a session reapable AFTER its host died. A
    // row whose group the OS already reports empty makes no session reapable:
    // it is a stale record, and every one of them is re-examined at the next
    // host death, against whatever holds that pgid NUMBER by then. Prune it at
    // the moment it becomes stale instead of accumulating one row per session
    // a long-lived host ever created.
    const { spawner, ptys } = stubSpawner();
    const { reaper, alive } = fakeReaper();
    const host = new NativeTerminalHost({
      generation: "host-generation-prune-on-exit",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
    });
    createSession(host, "alpha");
    createSession(host, "beta");
    const alphaPgid = ptys.get("alpha")!.pgid;
    alive.add(ptys.get("beta")!.pgid); // beta's group stays alive
    expect(readNativeTerminalPgid("alpha", registryPath)).toMatchObject({
      status: "resolved",
      pgid: alphaPgid,
    });

    ptys.get("alpha")!.emitExit({ exitCode: 0 });
    ptys.get("beta")!.emitExit({ exitCode: 0 });
    // The prune runs OFF node-pty's synchronous callback, on a timer (see
    // `#schedulePruneOfExitedSession`), so wait for the observable effect rather
    // than for a fixed delay.
    await eventuallyTrue(
      () => readNativeTerminalPgid("alpha", registryPath).status === "unresolved",
    );

    expect(readNativeTerminalPgid("alpha", registryPath)).toEqual({
      status: "unresolved",
      reason: expect.stringMatching(/no pgid recorded/i),
    });
    // beta's leader exited but its GROUP is still alive — the ordinary orphan
    // (a shell that exits leaving a backgrounded descendant). Its durable row
    // is the only way a later pass can reap that group: it must survive.
    expect(readNativeTerminalPgid("beta", registryPath)).toMatchObject({
      status: "resolved",
      pgid: ptys.get("beta")!.pgid,
    });
  });

  it("PTY_EXIT_PRUNE_NEVER_DELETES_A_ROW_REWRITTEN_UNDER_ITS_OWN_GROUP_CHECK", async () => {
    // The pgid comparison is not enough on its own if it is made OUTSIDE the
    // registry lock: the row can be rewritten between the read that matched and
    // the delete. The reaper's own liveness probe sits in that window, which is
    // what makes the race deterministic here. The delete must re-verify the
    // stored row under the lock and refuse to delete a row it no longer owns.
    const { spawner, ptys } = stubSpawner();
    const alive = new Set<number>();
    const logs: string[] = [];
    let livenessProbes = 0;
    const reaper: NativeTerminalProcessGroupReaper = {
      killGroup: vi.fn(),
      isGroupAlive: (pgid) => {
        livenessProbes += 1;
        // A LIVE host recreates session "alpha" under the same id, right after
        // this session's row was read and before its row would be deleted.
        persistNativeTerminalPgid("alpha", 32_999, registryPath, {
          pid: process.pid,
          startTime: 4_242,
          socketPath: "/sockets/live.sock",
        });
        return alive.has(pgid);
      },
      describeGroup: () => "fake-reaper: no real /proc backing",
    };
    const host = new NativeTerminalHost({
      generation: "host-generation-prune-toctou",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: (line) => logs.push(line),
    });
    createSession(host, "alpha");

    ptys.get("alpha")!.emitExit({ exitCode: 0 });
    // The prune runs on a timer; its liveness probe is the signal that it ran.
    await eventuallyTrue(() => livenessProbes > 0);

    expect(readNativeTerminalPgid("alpha", registryPath)).toMatchObject({
      status: "resolved",
      pgid: 32_999,
    });
  });

  it("PTY_EXIT_NEVER_WAITS_FOR_THE_REGISTRY_LOCK_ON_NODE_PTYS_SYNCHRONOUS_CALLBACK", async () => {
    // `onExit` is node-pty's own synchronous callback, on this host's event loop
    // — the loop that serves every other session's I/O. The registry lock is a
    // bounded BUSY-WAIT (LOCK_MAX_WAIT_MS = 4 s, file-lock.ts), so taking it
    // inline makes a contended store freeze the whole host for seconds, for what
    // is only row hygiene. The prune must therefore never wait for the lock on
    // this path; it is retried off the callback instead.
    const { spawner, ptys } = stubSpawner();
    const { reaper } = fakeReaper(); // nothing marked alive: every group is empty
    const logs: string[] = [];
    const host = new NativeTerminalHost({
      generation: "host-generation-prune-no-lock-wait",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: (line) => logs.push(line),
    });
    createSession(host, "alpha");
    // Another process holds the registry lock, freshly (so the staleness break
    // at 10 s cannot rescue the spin).
    const lockPath = `${registryPath}.lock`;
    writeFileSync(lockPath, "", { flag: "wx" });

    const before = Date.now();
    ptys.get("alpha")!.emitExit({ exitCode: 0 });
    const elapsedInsideCallback = Date.now() - before;

    // 4 s of spin would be the failure; anything under a second proves the
    // callback did not wait for the lock at all.
    expect(elapsedInsideCallback).toBeLessThan(1_000);
    // The row is still there: nothing could be written while the lock is held.
    expect(readNativeTerminalPgid("alpha", registryPath)).toMatchObject({
      status: "resolved",
    });

    // The prune is retried off the callback, and — the lock never being released
    // here — eventually GIVES UP rather than block or spin. The row it leaves
    // behind is stale hygiene that any later pass re-derives from the group
    // itself, which is the deliberate trade.
    await eventuallyTrue(() => logs.some((line) => /giving up/i.test(line)));
    expect(readNativeTerminalPgid("alpha", registryPath)).toMatchObject({
      status: "resolved",
    });
    rmSync(lockPath, { force: true });
  });

  it("DURABLE_ROWS_ARE_PRUNED_FOR_EVERY_SESSION_FORCESTOPALL_PROVED_DEAD", async () => {
    // The graceful host-shutdown path ends in forceStopAll, which PROVES each
    // group empty before returning. A row kept past that proof is stale by
    // construction, so the host that proved it prunes it.
    const { spawner, ptys } = stubSpawner();
    const { reaper, alive } = fakeReaper();
    const host = new NativeTerminalHost({
      generation: "host-generation-prune-on-force-stop",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
    });
    createSession(host, "alpha");
    createSession(host, "beta");
    alive.add(ptys.get("alpha")!.pgid);
    alive.add(ptys.get("beta")!.pgid);

    await host.forceStopAll("SIGKILL");

    for (const id of ["alpha", "beta"]) {
      expect(readNativeTerminalPgid(id, registryPath)).toEqual({
        status: "unresolved",
        reason: expect.stringMatching(/no pgid recorded/i),
      });
    }
  });

  it("should WAIT for the reaper to confirm death, not resolve on the strength of merely emitting the signal (INV-1)", async () => {
    const { spawner, ptys } = stubSpawner();
    const alive = new Set<number>();
    // A reaper whose killGroup() emits the signal now but whose isGroupAlive()
    // only flips false a bit LATER (as a real OS group-kill does: the signal
    // is asynchronous, death is not instantaneous). If forceStopAll resolved
    // right after emitting the signal (INV-1 violated), this test would
    // observe BOTH a near-zero elapsed time AND the pgid still marked alive
    // at the moment forceStopAll resolves.
    const killGroup = vi.fn((pgid: number) => {
      setTimeout(() => alive.delete(pgid), 30);
    });
    const reaper: NativeTerminalProcessGroupReaper = {
      killGroup,
      isGroupAlive: (pgid) => alive.has(pgid),
      describeGroup: () => "fake-reaper: no real /proc backing",
    };
    const host = new NativeTerminalHost({
      generation: "host-generation-prove-death",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      forceKillPollIntervalMs: 5,
    });
    createSession(host, "alpha");
    alive.add(ptys.get("alpha")!.pgid);

    const before = Date.now();
    await host.forceStopAll("SIGKILL");
    const elapsedMs = Date.now() - before;

    expect(elapsedMs).toBeGreaterThanOrEqual(25);
    expect(alive.has(ptys.get("alpha")!.pgid)).toBe(false);
  });

  it("GROUP_LIVENESS_PROBE_TREATS_UNPROVABLE_AS_ALIVE_NEVER_DEAD", async () => {
    // WIRING guard (host-level): forceStopAll must not claim success when
    // the reaper's isGroupAlive() can never confirm the group dead — the
    // boolean-signal shape of "unprovable" that a conservative non-ESRCH
    // handler (e.g. EPERM) reports upstream. This test injects a fake
    // reaper and therefore does NOT exercise posixProcessGroupReaper's own
    // EPERM handling — see POSIX_GROUP_LIVENESS_PROBE_TREATS_EPERM_AS_ALIVE_NEVER_DEAD
    // below for the test that calls the real implementation directly. This
    // one proves the HOST's aggregation/timeout path treats "never reports
    // dead" as a failure, never a clean success — the ORIGINAL bug this fix
    // closes (an unprovable-but-alive group declared dead).
    const { spawner, ptys } = stubSpawner();
    const warnings: string[] = [];
    const killGroup = vi.fn();
    const reaper: NativeTerminalProcessGroupReaper = {
      killGroup,
      // Never resolves to dead, no matter how long we poll.
      isGroupAlive: () => true,
      describeGroup: () => "fake-reaper: group never confirmed dead",
    };
    const host = new NativeTerminalHost({
      generation: "host-generation-unprovable-wiring",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: (line) => warnings.push(line),
      forceKillTimeoutMs: 30,
      forceKillPollIntervalMs: 5,
    });
    createSession(host, "alpha");

    let caught: unknown;
    try {
      await host.forceStopAll("SIGKILL");
    } catch (error) {
      caught = error;
    }

    // Assert on the RESULT, not just the log: a clean "reaped" success here
    // would recreate the original bug.
    expect(caught).toBeInstanceOf(AggregateError);
    const aggregate = caught as AggregateError;
    expect(aggregate.errors).toHaveLength(1);
    expect(String(aggregate.errors[0])).toMatch(/did not confirm dead/i);
    expect(killGroup).toHaveBeenCalledWith(ptys.get("alpha")!.pgid, "SIGKILL");
    expect(warnings.some((line) => /STILL ALIVE/.test(line))).toBe(true);
    expect(
      warnings.some((line) => /confirmed pgid=.*reaped/i.test(line)),
    ).toBe(false);
  });

  it("POSIX_GROUP_LIVENESS_PROBE_TREATS_EPERM_AS_ALIVE_NEVER_DEAD", () => {
    // Exercise the real reaper's non-ESRCH branch without discovering or
    // probing a process outside this test. EPERM must never prove death.
    const pgid = 51000;
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("permission denied"), { code: "EPERM" });
    });
    try {
      expect(posixProcessGroupReaper.isGroupAlive(pgid)).toBe(true);
      expect(kill).toHaveBeenCalledExactlyOnceWith(-pgid, 0);
    } finally {
      kill.mockRestore();
    }
  });

  it("should refuse to reap and warn loudly when a session's pgid cannot be resolved from the registry, killing nothing", async () => {
    const { spawner } = stubSpawner();
    const { reaper, killGroup } = fakeReaper();
    const warnings: string[] = [];
    const host = new NativeTerminalHost({
      generation: "host-generation-orphan-refuse",
      replayBytesPerSession: 32,
      spawner,
      // A registry path with NOTHING recorded for this session id — a fresh
      // host that never saw this session AND finds no durable pgid for it.
      registryPath,
      reaper,
      log: (line) => warnings.push(line),
    });
    // Make the registry file exist and be VALID first (via an unrelated
    // session), so this test proves the "registry readable, no pgid for THIS
    // session" branch specifically — not the "file absent" branch, which
    // loadRegistryWithDiagnostics also reports as known:false and is covered
    // by the next test.
    createSession(host, "unrelated-session");

    const outcome = await host.reapOrphan("never-created-session");

    expect(outcome).toEqual({
      sessionId: "never-created-session",
      status: "refused",
      reason: expect.stringMatching(/no pgid recorded/i),
    });
    // Never guess a pgid: killing the wrong process group is irreversible.
    expect(killGroup).not.toHaveBeenCalled();
    // But never silently refuse either: a silent return here recreates the
    // invisible-orphan bug. The refusal must be LOUD.
    expect(warnings.some((line) =>
      /REFUSING/.test(line) &&
      /pgid could not be resolved/i.test(line) &&
      /PROCESSES MAY HAVE SURVIVED/i.test(line)
    )).toBe(true);

    // Cross-check against the registry reader directly: this really is the
    // "registry readable, but no pgid on record" branch, not a fluke.
    const lookup = readNativeTerminalPgid("never-created-session", registryPath);
    expect(lookup).toEqual({
      status: "unresolved",
      reason: expect.stringMatching(/no pgid recorded/i),
    });
  });

  it("should refuse to reap and warn loudly when the registry itself is unreadable (corrupt), killing nothing", async () => {
    const { spawner } = stubSpawner();
    const { reaper, killGroup } = fakeReaper();
    const warnings: string[] = [];
    // Deliberately corrupt: valid JSON but no `entries` array. This must
    // resolve as UNREADABLE (known:false), never as "known: zero entries" —
    // silently treating a corrupt file as "nothing recorded" would refuse to
    // reap without ever saying WHY, recreating the invisible-orphan bug.
    const corruptRegistryPath = join(scratch, "corrupt-registry.json");
    writeFileSync(corruptRegistryPath, JSON.stringify({ version: 1 }), "utf8");
    const host = new NativeTerminalHost({
      generation: "host-generation-orphan-unreadable",
      replayBytesPerSession: 32,
      spawner,
      registryPath: corruptRegistryPath,
      reaper,
      log: (line) => warnings.push(line),
    });

    const outcome = await host.reapOrphan("some-session");

    expect(outcome).toEqual({
      sessionId: "some-session",
      status: "refused",
      reason: expect.stringMatching(/registry unreadable/i),
    });
    expect(killGroup).not.toHaveBeenCalled();
    expect(warnings.some((line) =>
      /REFUSING/.test(line) && /PROCESSES MAY HAVE SURVIVED/i.test(line)
    )).toBe(true);
  });

  it("should refuse orphan reaping when process groups are unsupported", async () => {
    const { spawner, ptys } = stubSpawner();
    const { reaper, killGroup, alive } = fakeReaper();
    const warnings: string[] = [];
    const host = new NativeTerminalHost({
      generation: "host-generation-unsupported-process-groups",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: (line) => warnings.push(line),
      readLeaderStartTime: () => 1000,
    });
    createSession(host, "alpha");
    const pgid = ptys.get("alpha")!.pgid;
    alive.add(pgid);

    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    if (platform === undefined) throw new Error("expected process.platform descriptor");
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      const outcome = await host.reapOrphan("alpha");

      expect(outcome).toEqual({
        sessionId: "alpha",
        status: "refused",
        reason: expect.stringMatching(/unsupported-process-groups/i),
        cause: "unsupported-process-groups",
      });
      expect(killGroup).not.toHaveBeenCalled();
      expect(warnings.some((line) =>
        /REFUSING/.test(line) &&
        /not supported/.test(line) &&
        /PROCESSES MAY HAVE SURVIVED/.test(line) &&
        line.includes("cause=unsupported-process-groups")
      )).toBe(true);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("PGID_GUARD_PROCEEDS_WITH_THE_KILL_WHEN_THE_GROUP_LEADER_IDENTITY_MATCHES", async () => {
    // INV-4 positive path: the persisted leader-start-time anchor and the
    // re-read at kill-time agree — the group is provably the one this row
    // was written for — so the guard must NOT block a legitimate reap.
    const { spawner, ptys } = stubSpawner();
    const { reaper, killGroup, alive } = fakeReaper();
    const { read } = fakeLeaderStartTimeReader(1000);
    const host = new NativeTerminalHost({
      generation: "host-generation-pgid-match",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      readLeaderStartTime: read,
    });
    createSession(host, "alpha");
    const pgid = ptys.get("alpha")!.pgid;
    alive.add(pgid);

    const outcome = await host.reapOrphan("alpha");

    expect(outcome).toEqual({
      sessionId: "alpha",
      status: "reaped",
      pgid,
      elapsedMs: expect.any(Number),
      verified: true,
    });
    expect(killGroup).toHaveBeenCalledWith(pgid, "SIGKILL");
    expect(host.pgidGuardCounters).toEqual({
      recycled: 0,
      staleBoot: 0,
      foreignFrame: 0,
      membershipUnprovable: 0,
      unverifiedLegacy: 0,
      tokenVerified: 0,
      zombieGroup: 0,
      groupDrained: 0,
    });
  });

  it("PGID_GUARD_REFUSES_A_KILL_WHEN_THE_GROUP_LEADER_WAS_RECYCLED", async () => {
    // recycled: a persisted leader-start-time baseline exists, but the
    // CURRENT read at kill-time differs — the OS reused this pgid for an
    // unrelated (still alive) process since the row was written. Must
    // REFUSE, with the "recycled" cause counted and logged DISTINCTLY from
    // "leader-absent" (arch condition 1: never collapse the two).
    const { spawner, ptys } = stubSpawner();
    const { reaper, killGroup, alive } = fakeReaper();
    const { read, values } = fakeLeaderStartTimeReader(1000);
    const warnings: string[] = [];
    const host = new NativeTerminalHost({
      generation: "host-generation-pgid-recycled",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: (line) => warnings.push(line),
      readLeaderStartTime: read,
    });
    createSession(host, "alpha"); // persists pgidLeaderStartTime=1000 (the default)
    const pgid = ptys.get("alpha")!.pgid;
    alive.add(pgid); // an unrelated group now occupies pgid — very much alive
    values.set(pgid, 2000); // ...but its leader start-time does not match

    const outcome = await host.reapOrphan("alpha");

    expect(outcome).toEqual({
      sessionId: "alpha",
      status: "refused",
      reason: expect.stringMatching(/recycled/i),
      cause: "recycled",
    });
    // The wiring counter-mutant: if the guard CALL were ever removed from
    // reapOrphan/#killGroupAndConfirmDead, this line is what would flip —
    // killGroup would fire despite the proven mismatch. Verified by hand:
    // temporarily deleting the `#verifyGroupLeaderIdentity` call in
    // #killGroupAndConfirmDead reddens this assertion; restoring it passes
    // again (see pgid-BUILD-REPORT.md for the demonstration transcript).
    expect(killGroup).not.toHaveBeenCalled();
    expect(host.pgidGuardCounters).toEqual({
      recycled: 1,
      staleBoot: 0,
      foreignFrame: 0,
      membershipUnprovable: 0,
      unverifiedLegacy: 0,
      tokenVerified: 0,
      zombieGroup: 0,
      groupDrained: 0,
    });
    expect(warnings.some((line) =>
      /REFUSING/.test(line) &&
      /RECYCLED/i.test(line) &&
      line.includes("cause=recycled") &&
      line.includes("sessionId=alpha") &&
      line.includes(`pgid=${pgid}`)
    )).toBe(true);
  });

  it("PGID_GUARD_PROCEEDS_VIA_A_SURVIVING_MEMBERS_SESSION_TOKEN_WHEN_THE_LEADER_IS_ABSENT", async () => {
    // token-verified: the leader is gone (unreadable — the ORDINARY orphan
    // this whole mechanism exists for: a shell that exits normally leaving
    // a backgrounded descendant), so there is no start-time left to compare
    // at all. A surviving GROUP MEMBER still carries the persisted session
    // token in its own environment — POSITIVE, independent proof of
    // membership — so the guard must PROCEED, not refuse.
    const { spawner, ptys } = stubSpawner();
    const { reaper, killGroup, alive } = fakeReaper();
    const { find, carriedTokens } = fakeGroupMemberTokenProbe();
    const warnings: string[] = [];
    const host = new NativeTerminalHost({
      generation: "host-generation-pgid-token-verified",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: (line) => warnings.push(line),
      readLeaderStartTime: () => undefined, // leader always absent
      findGroupMemberToken: find,
    });
    createSession(host, "alpha"); // persists a random pgidGroupToken
    const pgid = ptys.get("alpha")!.pgid;
    alive.add(pgid);

    const lookup = readNativeTerminalPgid("alpha", registryPath);
    if (lookup.status !== "resolved" || lookup.groupToken === undefined) {
      throw new Error("expected a resolved lookup with a persisted groupToken");
    }
    // Simulate a surviving descendant whose /proc/<pid>/environ still
    // carries the SAME token create() injected at spawn.
    carriedTokens.set(pgid, lookup.groupToken);

    const outcome = await host.reapOrphan("alpha");

    expect(outcome).toEqual({
      sessionId: "alpha",
      status: "reaped",
      pgid,
      elapsedMs: expect.any(Number),
      verified: true,
    });
    expect(killGroup).toHaveBeenCalledWith(pgid, "SIGKILL");
    expect(host.pgidGuardCounters).toEqual({
      recycled: 0,
      staleBoot: 0,
      foreignFrame: 0,
      membershipUnprovable: 0,
      unverifiedLegacy: 0,
      tokenVerified: 1,
      zombieGroup: 0,
      groupDrained: 0,
    });
    expect(warnings.some((line) =>
      /PROCEEDING/.test(line) &&
      /surviving GROUP MEMBER/i.test(line) &&
      line.includes("cause=token-verified") &&
      line.includes("sessionId=alpha") &&
      line.includes(`pgid=${pgid}`)
    )).toBe(true);
  });

  /** Mutate one durable native-terminal row in place (a legacy/foreign row). */
  function patchDurableRow(
    sessionId: string,
    patch: (row: Record<string, unknown>) => void,
  ): void {
    const store = JSON.parse(readFileSync(registryPath, "utf8")) as {
      entries: Array<Record<string, unknown>>;
    };
    const row = store.entries.find(
      (entry) => entry.id === `native-terminal-pty:${sessionId}`,
    );
    if (row === undefined) throw new Error(`no durable row for ${sessionId}`);
    patch(row);
    writeFileSync(registryPath, JSON.stringify(store, null, 2), "utf8");
  }

  it("PGID_GUARD_REFUSES_INSTEAD_OF_PROVING_RECYCLED_WHEN_THE_ROW_IS_FROM_ANOTHER_PID_NAMESPACE", async () => {
    // "This pgid is now held by a live leader of a DIFFERENT start-time, so the
    // original group is gone" is a kernel argument about ONE pid namespace and
    // ONE boot: a pid is resolved in the reader's pid namespace, and
    // `/proc/<pid>/stat`'s start-time is ticks since the reader's boot. A row
    // written on the other side of a namespace boundary (a container sharing the
    // config home) or before a reboot says nothing about the pid this reader
    // sees under the same number. Granting `recycled` there PRUNES the row and
    // releases the socket on a proof that does not hold; and a coincidental
    // start-time MATCH would authorize a group SIGKILL at an unrelated group.
    // Both must fail closed instead — under `foreign-frame`, not
    // `membership-unprovable`: a local inspection of that pgid describes this
    // reader's process space, not the one that wrote the row.
    const { spawner, ptys } = stubSpawner();
    const { reaper, killGroup, alive } = fakeReaper();
    const { read, values } = fakeLeaderStartTimeReader(1000);
    const warnings: string[] = [];
    const host = new NativeTerminalHost({
      generation: "host-generation-pgid-foreign-namespace",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: (line) => warnings.push(line),
      readLeaderStartTime: read,
    });
    createSession(host, "alpha");
    const pgid = ptys.get("alpha")!.pgid;
    // The row was written in a DIFFERENT pid namespace than this reader's.
    patchDurableRow("alpha", (row) => {
      row.pgidPidNamespace = "4026599999";
    });
    alive.add(pgid);
    values.set(pgid, 2000); // a live leader whose start-time differs

    const outcome = await host.reapOrphan("alpha");

    expect(outcome).toEqual({
      sessionId: "alpha",
      status: "refused",
      reason: expect.stringMatching(/foreign-frame/i),
      cause: "foreign-frame",
    });
    expect(killGroup).not.toHaveBeenCalled();
    expect(host.pgidGuardCounters).toEqual({
      recycled: 0,
      staleBoot: 0,
      foreignFrame: 1,
      membershipUnprovable: 0,
      unverifiedLegacy: 0,
      tokenVerified: 0,
      zombieGroup: 0,
      groupDrained: 0,
    });
    expect(
      warnings.some(
        (line) =>
          /REFUSING/.test(line) &&
          /pid namespace|boot/i.test(line) &&
          line.includes("cause=foreign-frame") &&
          line.includes("sessionId=alpha"),
      ),
    ).toBe(true);
  });

  it("PGID_GUARD_GRANTS_NO_RECYCLED_PROOF_TO_A_ROW_WITH_NO_NAMESPACE_ANCHOR", async () => {
    // A row written before this anchor existed cannot be pinned to a namespace
    // or a boot at all, so the `recycled` PROOF is not available for it: the
    // refusal stays, but as the blocking `membership-unprovable` — the behaviour
    // that predates the `recycled` outcome — instead of pruning the row.
    const { spawner, ptys } = stubSpawner();
    const { reaper, killGroup, alive } = fakeReaper();
    const { read, values } = fakeLeaderStartTimeReader(1000);
    const warnings: string[] = [];
    const host = new NativeTerminalHost({
      generation: "host-generation-pgid-legacy-anchor",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: (line) => warnings.push(line),
      readLeaderStartTime: read,
    });
    createSession(host, "alpha");
    const pgid = ptys.get("alpha")!.pgid;
    patchDurableRow("alpha", (row) => {
      delete row.pgidPidNamespace;
      delete row.pgidBootId;
    });
    alive.add(pgid);
    values.set(pgid, 2000);

    const outcome = await host.reapOrphan("alpha");

    expect(outcome).toMatchObject({
      sessionId: "alpha",
      status: "refused",
      cause: "membership-unprovable",
    });
    expect(killGroup).not.toHaveBeenCalled();
    expect(host.pgidGuardCounters.recycled).toBe(0);
    expect(host.pgidGuardCounters.membershipUnprovable).toBe(1);
    // The row is kept: nothing proved this group gone.
    expect(readNativeTerminalPgid("alpha", registryPath)).toMatchObject({
      status: "resolved",
      pgid,
    });
  });

  it("PGID_GUARD_REFUSES_A_KILL_WHEN_THE_LEADER_IS_ABSENT_AND_NO_MEMBER_CARRIES_THE_TOKEN", async () => {
    // membership-unprovable: the leader is gone AND no surviving member
    // carries the persisted session token — possibly our own already-dead
    // orphan, possibly not; either way there is no POSITIVE proof by any
    // means, so REFUSE (conservative refuse-and-leak), counted and logged
    // under a cause DISTINCT from "recycled" (arch condition 1: never
    // collapse "positively someone else's" with "cannot prove it is ours").
    const { spawner, ptys } = stubSpawner();
    const { reaper, killGroup, alive } = fakeReaper();
    const { find } = fakeGroupMemberTokenProbe(); // empty map: nobody ever carries a matching token
    const warnings: string[] = [];
    const host = new NativeTerminalHost({
      generation: "host-generation-pgid-membership-unprovable",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: (line) => warnings.push(line),
      readLeaderStartTime: () => undefined, // leader always absent
      findGroupMemberToken: find,
      // The group has at least one LIVE member, so the zombie re-check below
      // the token scan cannot rescue it: the refusal must stand.
      groupIsOnlyZombies: () => false,
    });
    createSession(host, "alpha"); // persists a groupToken, but nothing will ever carry it
    const pgid = ptys.get("alpha")!.pgid;
    alive.add(pgid); // something still reports alive under this pgid...

    const outcome = await host.reapOrphan("alpha");

    expect(outcome).toEqual({
      sessionId: "alpha",
      status: "refused",
      reason: expect.stringMatching(/membership-unprovable/i),
      cause: "membership-unprovable",
    });
    // The wiring counter-mutant for the NEW token path: if the token
    // consultation were ever removed from #verifyGroupLeaderIdentity's
    // leader-absent branch (e.g. forced to a no-op), this is the assertion
    // that would flip — killGroup would fire despite no positive proof.
    // Verified by hand: forcing `this.#findGroupMemberToken` to a no-op
    // that always returns true reddens the OTHER new test above instead
    // (PROCEEDS_VIA_A_SURVIVING_MEMBERS_SESSION_TOKEN would then wrongly
    // pass for the wrong reason); forcing it to always return false reddens
    // THIS one's sibling by turning a real proceed into a refusal — see
    // pgid-BUILD-REPORT.md for the demonstration transcript.
    expect(killGroup).not.toHaveBeenCalled();
    expect(host.pgidGuardCounters).toEqual({
      recycled: 0,
      staleBoot: 0,
      foreignFrame: 0,
      membershipUnprovable: 1,
      unverifiedLegacy: 0,
      tokenVerified: 0,
      zombieGroup: 0,
      groupDrained: 0,
    });
    expect(warnings.some((line) =>
      /REFUSING/.test(line) &&
      /no surviving member carries the persisted session token/i.test(line) &&
      line.includes("cause=membership-unprovable") &&
      line.includes("sessionId=alpha") &&
      line.includes(`pgid=${pgid}`)
    )).toBe(true);
  });

  it("PGID_GUARD_TREATS_A_GROUP_REDUCED_TO_ZOMBIES_AS_DEAD_INSTEAD_OF_UNPROVABLE", async () => {
    // The race the leader-absent refusal cannot tell apart on its own: a host
    // is SIGKILLed, its PTY guardian's parent-death trap broadcasts to the
    // group, the LEADER is already reaped, and the remaining members are
    // ZOMBIES. kill(-pgid, 0) still succeeds (a zombie is still attached to
    // its pgid), the leader is unreadable, and a zombie's environ is empty, so
    // no member can carry the session token. That refusal is
    // `membership-unprovable`, which now blocks the socket — for a group in
    // which nothing can execute any terminal work ever again.
    //
    // Re-check the group before refusing: a group reduced to zombies is DEAD
    // for containment. No signal is emitted (kill(-pgid) would only wait for
    // some other parent to reap them) and the row is confirmed reaped.
    const { spawner, ptys } = stubSpawner();
    const { reaper, killGroup, alive } = fakeReaper();
    const { find } = fakeGroupMemberTokenProbe(); // nobody carries the token
    const warnings: string[] = [];
    const host = new NativeTerminalHost({
      generation: "host-generation-pgid-zombie-group",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: (line) => warnings.push(line),
      readLeaderStartTime: () => undefined, // leader already reaped
      findGroupMemberToken: find,
      groupIsOnlyZombies: (pgid) => pgid === ptys.get("alpha")?.pgid,
    });
    createSession(host, "alpha");
    const pgid = ptys.get("alpha")!.pgid;
    alive.add(pgid); // the OS still reports the group alive: zombies are members

    const outcome = await host.reapOrphan("alpha");

    expect(outcome).toEqual({
      sessionId: "alpha",
      status: "reaped",
      pgid,
      elapsedMs: expect.any(Number),
    });
    expect(killGroup).not.toHaveBeenCalled();
    expect(host.pgidGuardCounters).toEqual({
      recycled: 0,
      staleBoot: 0,
      foreignFrame: 0,
      membershipUnprovable: 0,
      unverifiedLegacy: 0,
      tokenVerified: 0,
      zombieGroup: 1,
      groupDrained: 0,
    });
    expect(warnings.some((line) =>
      /zombie/i.test(line) &&
      line.includes("cause=zombie-group") &&
      line.includes("sessionId=alpha") &&
      line.includes(`pgid=${pgid}`)
    )).toBe(true);
  });

  it("PGID_GUARD_CONFIRMS_A_GROUP_THAT_DRAINED_DURING_THE_IDENTITY_CHECKS", async () => {
    // The liveness probe that admits a group to the identity checks runs ONCE,
    // before them. The checks that follow (frame, leader start-time, token
    // scan, two full /proc censuses) take real time, and a group whose last
    // zombies are collected meanwhile is EMPTY by the time they answer: the
    // census reports "not proven all-zombie" (its first scan is already empty,
    // or its two scans disagree), and the refusal below blocks a socket over a
    // group the OS would now answer ESRCH for.
    //
    // Re-probe the group before refusing. ESRCH is the same positive
    // proof-of-death the short-circuit above the guard and the confirmation
    // poll already rely on, so this cannot manufacture a death verdict: a live
    // group — leaderless or `Zl` — still answers ALIVE and is still refused.
    const { spawner, ptys } = stubSpawner();
    const { reaper, killGroup, alive } = fakeReaper();
    const { find } = fakeGroupMemberTokenProbe(); // nobody carries the token
    const warnings: string[] = [];
    const host = new NativeTerminalHost({
      generation: "host-generation-pgid-drained",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: (line) => warnings.push(line),
      readLeaderStartTime: () => undefined, // leader already reaped
      findGroupMemberToken: find,
      // The census is exactly where the drain lands: the parent collects the
      // last zombies while it scans, so it answers `false` AND the group is
      // gone by the time it returns.
      groupIsOnlyZombies: (pgid) => {
        alive.delete(pgid);
        return false;
      },
    });
    createSession(host, "alpha");
    const pgid = ptys.get("alpha")!.pgid;
    alive.add(pgid); // alive when the reap starts: the checks are entered

    const outcome = await host.reapOrphan("alpha");

    expect(outcome).toEqual({
      sessionId: "alpha",
      status: "reaped",
      pgid,
      elapsedMs: expect.any(Number),
    });
    expect(killGroup).not.toHaveBeenCalled();
    expect(host.pgidGuardCounters).toMatchObject({
      membershipUnprovable: 0,
      zombieGroup: 0,
      groupDrained: 1,
    });
    expect(warnings.some((line) =>
      /NOT signalling/i.test(line) &&
      line.includes("cause=group-drained") &&
      line.includes("sessionId=alpha") &&
      line.includes(`pgid=${pgid}`)
    )).toBe(true);
  });

  it("PGID_GUARD_STILL_REFUSES_A_GROUP_THAT_IS_STILL_ALIVE_AFTER_THE_IDENTITY_CHECKS", async () => {
    // The counter-mutant of the case above: the re-probe must be a PROOF, not
    // a way out. A group that is still there when the checks end is still
    // unidentifiable, and still blocks.
    const { spawner, ptys } = stubSpawner();
    const { reaper, killGroup, alive } = fakeReaper();
    const { find } = fakeGroupMemberTokenProbe();
    const host = new NativeTerminalHost({
      generation: "host-generation-pgid-still-alive",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: () => {},
      readLeaderStartTime: () => undefined,
      findGroupMemberToken: find,
      groupIsOnlyZombies: () => false, // a LIVE leaderless group: nothing drained
    });
    createSession(host, "alpha");
    const pgid = ptys.get("alpha")!.pgid;
    alive.add(pgid);

    expect(await host.reapOrphan("alpha")).toMatchObject({
      status: "refused",
      cause: "membership-unprovable",
    });
    expect(killGroup).not.toHaveBeenCalled();
    expect(host.pgidGuardCounters).toMatchObject({
      membershipUnprovable: 1,
      groupDrained: 0,
    });
  });

  it.skipIf(process.platform !== "linux")(
    "PGID_GUARD_PROVES_THE_GROUP_GONE_WHEN_THE_ROW_WAS_WRITTEN_BEFORE_THIS_BOOT",
    async () => {
      // A `pgidBootId` that differs from this reader's is POSITIVE proof that
      // every process the row describes has ended: a reboot ends every process
      // of the previous boot. It is therefore the strongest form of the
      // `recycled` proof, not an absence of one — and treating it as
      // `membership-unprovable` blocks the socket until an UNRELATED live
      // process that merely inherited the pgid NUMBER happens to exit.
      //
      // The proof is admissible only in the reader's own pid namespace: a pid
      // number means nothing across namespaces, so an unknown or different
      // namespace still proves nothing (see the case above this one).
      const { spawner, ptys } = stubSpawner();
      const { reaper, killGroup, alive } = fakeReaper();
      const { read, values } = fakeLeaderStartTimeReader(1000);
      const warnings: string[] = [];
      const host = new NativeTerminalHost({
        generation: "host-generation-pgid-stale-boot",
        replayBytesPerSession: 32,
        spawner,
        registryPath,
        reaper,
        log: (line) => warnings.push(line),
        readLeaderStartTime: read,
      });
      createSession(host, "alpha");
      const pgid = ptys.get("alpha")!.pgid;
      // The row keeps THIS reader's pid namespace AND machine id, and takes a
      // foreign boot id: a previous boot of this very machine.
      patchDurableRow("alpha", (row) => {
        expect(row.pgidPidNamespace).toBeTypeOf("string");
        expect(row.pgidBootId).toBeTypeOf("string");
        expect(row.pgidMachineId).toBeTypeOf("string");
        row.pgidBootId = "00000000-0000-4000-8000-000000000000";
      });
      // The pgid NUMBER is held by a live, unrelated group leader now.
      alive.add(pgid);
      values.set(pgid, 2000);

      const outcome = await host.reapOrphan("alpha");

      expect(outcome).toEqual({
        sessionId: "alpha",
        status: "refused",
        reason: expect.stringMatching(/stale-boot/i),
        cause: "stale-boot",
      });
      // The live group that now holds this number is NEVER signalled.
      expect(killGroup).not.toHaveBeenCalled();
      expect(host.pgidGuardCounters).toMatchObject({
        staleBoot: 1,
        foreignFrame: 0,
        membershipUnprovable: 0,
        recycled: 0,
      });
      expect(warnings.some((line) =>
        /NOT signalling/i.test(line) &&
        line.includes("cause=stale-boot") &&
        line.includes("sessionId=alpha") &&
        line.includes(`pgid=${pgid}`)
      )).toBe(true);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "PGID_GUARD_GRANTS_NO_STALE_BOOT_PROOF_ACROSS_A_PID_NAMESPACE",
    async () => {
      // Same foreign boot id, but the row also comes from another pid
      // namespace: the pid the row names is not the pid this reader resolves
      // under that number, so nothing about it can be proven either way. The
      // blocking refusal stands.
      const { spawner, ptys } = stubSpawner();
      const { reaper, killGroup, alive } = fakeReaper();
      const { read, values } = fakeLeaderStartTimeReader(1000);
      const host = new NativeTerminalHost({
        generation: "host-generation-pgid-stale-boot-foreign-ns",
        replayBytesPerSession: 32,
        spawner,
        registryPath,
        reaper,
        log: () => {},
        readLeaderStartTime: read,
      });
      createSession(host, "alpha");
      const pgid = ptys.get("alpha")!.pgid;
      patchDurableRow("alpha", (row) => {
        row.pgidPidNamespace = "4026599999";
        row.pgidBootId = "00000000-0000-4000-8000-000000000000";
      });
      alive.add(pgid);
      values.set(pgid, 2000);

      expect(await host.reapOrphan("alpha")).toMatchObject({
        status: "refused",
        cause: "foreign-frame",
      });
      expect(killGroup).not.toHaveBeenCalled();
      expect(host.pgidGuardCounters).toMatchObject({
        staleBoot: 0,
        foreignFrame: 1,
        membershipUnprovable: 0,
      });
    },
  );

  /**
   * A host whose leader start-time reader sees a LIVE, UNRELATED leader at the
   * row's pgid (a different start-time), for the frame cases below: every one
   * of them must refuse without signalling, and only the frame decides how.
   */
  function hostOverAnUnrelatedLiveLeader(
    generation: string,
    readFrame?: () => NativeTerminalProcFrame,
  ): {
    host: NativeTerminalHost;
    pgid: number;
    killGroup: ReturnType<typeof fakeReaper>["killGroup"];
    isGroupAlive: ReturnType<typeof vi.fn>;
    warnings: string[];
  } {
    const { spawner, ptys } = stubSpawner();
    const { reaper, killGroup, alive } = fakeReaper();
    const isGroupAlive = vi.fn(reaper.isGroupAlive);
    reaper.isGroupAlive = isGroupAlive;
    const { read, values } = fakeLeaderStartTimeReader(1000);
    const warnings: string[] = [];
    const host = new NativeTerminalHost({
      generation,
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: (line) => warnings.push(line),
      readLeaderStartTime: read,
      ...(readFrame !== undefined ? { readFrame } : {}),
    });
    createSession(host, "alpha");
    const pgid = ptys.get("alpha")!.pgid;
    alive.add(pgid);
    values.set(pgid, 2000);
    return { host, pgid, killGroup, isGroupAlive, warnings };
  }

  /** The frame the writer recorded on the "alpha" row. */
  function recordedFrame(): { pidNamespace: string; bootId: string; machineId: string } {
    const lookup = readNativeTerminalPgid("alpha", registryPath);
    if (
      lookup.status !== "resolved" ||
      lookup.pidNamespace === undefined ||
      lookup.bootId === undefined ||
      lookup.machineId === undefined
    ) {
      throw new Error(`the writer recorded no complete frame: ${JSON.stringify(lookup)}`);
    }
    return {
      pidNamespace: lookup.pidNamespace,
      bootId: lookup.bootId,
      machineId: lookup.machineId,
    };
  }

  const FOREIGN_BOOT_ID = "00000000-0000-4000-8000-000000000000";
  const FOREIGN_MACHINE_ID = "0123456789abcdef0123456789abcdef";

  it.skipIf(process.platform !== "linux")(
    "PGID_GUARD_GRANTS_NO_STALE_BOOT_PROOF_TO_A_ROW_WRITTEN_BY_ANOTHER_MACHINE",
    async () => {
      // A registry shared by two machines (a networked `$HOME`): machine A's
      // row carries the init pid namespace inode — identical on EVERY kernel —
      // and A's boot id, which differs from this reader's. Without the machine
      // id that is byte-for-byte what a previous boot of THIS machine looks
      // like, and treating it as proof prunes the only durable record of a
      // group that may be alive on A right now. Nothing here can decide it:
      // refuse, blocking, and signal nothing.
      //
      // The REAL reader frame is used: only the row is foreign.
      const { host, pgid, killGroup, isGroupAlive, warnings } =
        hostOverAnUnrelatedLiveLeader("host-generation-pgid-other-machine");
      patchDurableRow("alpha", (row) => {
        expect(row.pgidPidNamespace).toBeTypeOf("string");
        row.pgidBootId = FOREIGN_BOOT_ID;
        row.pgidMachineId = FOREIGN_MACHINE_ID;
      });

      expect(await host.reapOrphan("alpha")).toEqual({
        sessionId: "alpha",
        status: "refused",
        reason: expect.stringMatching(/foreign-frame/i),
        cause: "foreign-frame",
      });
      expect(killGroup).not.toHaveBeenCalled();
      expect(isGroupAlive).not.toHaveBeenCalled();
      expect(host.pgidGuardCounters).toMatchObject({
        staleBoot: 0,
        foreignFrame: 1,
        recycled: 0,
      });
      expect(warnings.some((line) =>
        /ANOTHER machine/.test(line) &&
        line.includes("cause=foreign-frame") &&
        line.includes(`pgid=${pgid}`)
      )).toBe(true);
      // The row is kept for whoever can decide it.
      expect(readNativeTerminalPgid("alpha", registryPath)).toMatchObject({
        status: "resolved",
        pgid,
      });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "PGID_GUARD_GRANTS_NO_STALE_BOOT_PROOF_WHEN_EITHER_SIDE_HAS_NO_MACHINE_ID",
    async () => {
      // "Same machine" must be KNOWN on both sides: a row written before the
      // machine id was recorded (or where it was unreadable), and a reader
      // that cannot read its own, are both no statement at all.
      const rowWithout = hostOverAnUnrelatedLiveLeader("host-generation-pgid-row-no-machine");
      patchDurableRow("alpha", (row) => {
        row.pgidBootId = FOREIGN_BOOT_ID;
        delete row.pgidMachineId;
      });
      expect(await rowWithout.host.reapOrphan("alpha")).toMatchObject({
        status: "refused",
        cause: "foreign-frame",
      });
      expect(rowWithout.killGroup).not.toHaveBeenCalled();
      expect(rowWithout.host.pgidGuardCounters).toMatchObject({
        staleBoot: 0,
        foreignFrame: 1,
      });
      expect(rowWithout.warnings.some((line) =>
        /not known on both sides/.test(line) && line.includes("cause=foreign-frame")
      )).toBe(true);

      let frame: ReturnType<typeof recordedFrame> | undefined;
      const readerWithout = hostOverAnUnrelatedLiveLeader(
        "host-generation-pgid-reader-no-machine",
        () => ({ pidNamespace: frame!.pidNamespace, bootId: "reader-boot" }),
      );
      frame = recordedFrame();
      expect(await readerWithout.host.reapOrphan("alpha")).toMatchObject({
        status: "refused",
        cause: "foreign-frame",
      });
      expect(readerWithout.killGroup).not.toHaveBeenCalled();
      expect(readerWithout.host.pgidGuardCounters).toMatchObject({
        staleBoot: 0,
        foreignFrame: 1,
      });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "PGID_GUARD_GRANTS_NO_STALE_BOOT_PROOF_WITHOUT_A_KNOWN_BOOT_ID_ON_BOTH_SIDES",
    async () => {
      // The boot half of the same rule: a different boot is a proof only when
      // BOTH boot ids are known. Same namespace, same machine.
      //
      // The READER cannot read its boot id.
      let frame: ReturnType<typeof recordedFrame> | undefined;
      const readerWithout = hostOverAnUnrelatedLiveLeader(
        "host-generation-pgid-reader-no-boot",
        () => ({ pidNamespace: frame!.pidNamespace, machineId: frame!.machineId }),
      );
      frame = recordedFrame();
      expect(await readerWithout.host.reapOrphan("alpha")).toMatchObject({
        status: "refused",
        cause: "foreign-frame",
      });
      expect(readerWithout.killGroup).not.toHaveBeenCalled();
      expect(readerWithout.host.pgidGuardCounters).toMatchObject({
        staleBoot: 0,
        foreignFrame: 1,
      });

      // The ROW records no boot id (the reader's frame is the real one).
      const rowWithout = hostOverAnUnrelatedLiveLeader("host-generation-pgid-row-no-boot");
      patchDurableRow("alpha", (row) => {
        expect(row.pgidMachineId).toBeTypeOf("string");
        delete row.pgidBootId;
      });
      expect(await rowWithout.host.reapOrphan("alpha")).toMatchObject({
        status: "refused",
        cause: "foreign-frame",
      });
      expect(rowWithout.killGroup).not.toHaveBeenCalled();
      expect(rowWithout.host.pgidGuardCounters).toMatchObject({
        staleBoot: 0,
        foreignFrame: 1,
      });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "PGID_GUARD_IGNORES_THE_MACHINE_ID_WITHIN_ONE_BOOT",
    async () => {
      // The machine id gates ONLY the boot proof. Within one boot id the kernel
      // is the same, so the pids are comparable whatever machine id either side
      // reads: a start-time mismatch there is still the `recycled` proof.
      let frame: ReturnType<typeof recordedFrame> | undefined;
      const { host, killGroup } = hostOverAnUnrelatedLiveLeader(
        "host-generation-pgid-same-boot",
        () => ({ pidNamespace: frame!.pidNamespace, bootId: frame!.bootId }),
      );
      frame = recordedFrame();
      expect(await host.reapOrphan("alpha")).toMatchObject({
        status: "refused",
        cause: "recycled",
      });
      expect(killGroup).not.toHaveBeenCalled();
      expect(host.pgidGuardCounters).toMatchObject({
        recycled: 1,
        foreignFrame: 0,
      });
    },
  );

  it("REAP_REFUSES_WHEN_THE_RE_READ_ROW_CARRIES_A_DIFFERENT_GROUP_TOKEN", async () => {
    // The immutable snapshot a reconcile pass acts on is (pgid, groupToken),
    // and every prune compares BOTH. The kill side compared the pgid number
    // alone: a session id recreated within one pass whose new PTY leader is
    // handed back the same, just-freed pid number re-reads as "same pgid" and
    // the LIVE group is killed. The token is a per-session UUID, so comparing
    // it closes that window.
    const { spawner, ptys } = stubSpawner();
    const { reaper, killGroup, alive } = fakeReaper();
    const warnings: string[] = [];
    const host = new NativeTerminalHost({
      generation: "host-generation-pgid-token-mismatch",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: (line) => warnings.push(line),
      readLeaderStartTime: () => 1000,
    });
    createSession(host, "alpha");
    const pgid = ptys.get("alpha")!.pgid;
    alive.add(pgid);

    const outcome = await host.reapOrphan("alpha", "SIGKILL", pgid, {
      groupToken: "the-token-the-caller-snapshotted",
    });

    expect(outcome).toEqual({
      sessionId: "alpha",
      status: "refused",
      reason: expect.stringMatching(/group token/i),
      cause: "pgid-mismatch",
    });
    expect(killGroup).not.toHaveBeenCalled();
    // The matching token still reaps: the check is the token and nothing else.
    const token = (
      readNativeTerminalPgid("alpha", registryPath) as { groupToken?: string }
    ).groupToken;
    expect(token).toBeTypeOf("string");
    expect(
      await host.reapOrphan("alpha", "SIGKILL", pgid, { groupToken: token }),
    ).toMatchObject({ status: "reaped" });
    expect(killGroup).toHaveBeenCalledWith(pgid, "SIGKILL");
  });

  it("REAL_PROC_ZOMBIE_CENSUS_ANSWERS_ONLY_FROM_POSITIVE_EVIDENCE", async () => {
    // The unit test above injects the census, so it is blind to a regression
    // inside the real /proc reader. This one drives the REAL exported helper
    // against REAL zombies, in both directions.
    //
    // A group whose ONLY member is a zombie: a Node parent spawns a detached
    // (setsid, so pgid == its own pid) child that exits at once, then blocks in
    // a busy loop — so it can never process SIGCHLD and the child stays a
    // zombie for the whole window.
    const zombieOnly = spawn(process.execPath, [
      "-e",
      "const c=require('child_process').spawn('/bin/true',[],{detached:true,stdio:'ignore'});" +
        "process.stdout.write(String(c.pid)+'\\n');" +
        "const end=Date.now()+8000;while(Date.now()<end){}",
    ], { stdio: ["ignore", "pipe", "ignore"] });
    strayProcesses.add(zombieOnly);
    // A group with a zombie AND a live member: the leader execs into a long
    // sleep (so it never reaps) after backgrounding a short-lived child.
    const mixed = spawn("/bin/sh", ["-c", "sleep 0.05 & exec sleep 30"], {
      detached: true,
      stdio: "ignore",
    });
    strayProcesses.add(mixed);
    strayProcessGroups.add(mixed);
    try {
      let zombieOnlyOut = "";
      zombieOnly.stdout!.setEncoding("utf8");
      zombieOnly.stdout!.on("data", (chunk: string) => {
        zombieOnlyOut += chunk;
      });
      const zombiePgid = await eventuallyNumber(() => Number(zombieOnlyOut.trim()));
      const mixedPgid = mixed.pid!;
      await eventuallyTrue(() => processState(zombiePgid) === "Z");
      await eventuallyTrue(() =>
        processGroupStates(mixedPgid, [mixedPgid, ...directChildrenPids(mixedPgid)])
          .some((state) => state === "Z"));

      // Both groups are reported ALIVE by the standard probe — that is what
      // makes a zombie-only group block containment in the first place.
      expect(posixProcessGroupReaper.isGroupAlive(zombiePgid)).toBe(true);
      expect(posixProcessGroupReaper.isGroupAlive(mixedPgid)).toBe(true);

      // Round-4 confinement finding: the census used to enumerate the GLOBAL
      // /proc. It now runs — unchanged, against REAL zombies — over a view
      // holding exactly the processes this test started.
      const view = ownedProcView([
        process.pid,
        zombieOnly.pid!,
        zombiePgid,
        mixedPgid,
        ...directChildrenPids(mixedPgid),
      ]);
      expect(groupIsOnlyZombies(zombiePgid, view)).toBe(true);
      // A single live member is enough to keep failing closed, even next to a
      // real zombie.
      expect(groupIsOnlyZombies(mixedPgid, view)).toBe(false);
      // No positive evidence at all (nothing in that group): never "dead".
      expect(groupIsOnlyZombies(0x7fffffff, view)).toBe(false);
      expect(groupIsOnlyZombies(process.pid, view)).toBe(false);
    } finally {
      zombieOnly.kill("SIGKILL");
      try {
        process.kill(-mixed.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });

  it("ZOMBIE_CENSUS_REFUSES_A_PROCESS_WHOSE_LEADER_THREAD_EXITED_WHILE_ANOTHER_THREAD_RUNS", () => {
    // `/proc/<tgid>/stat` reports the state of the thread-group LEADER task, not
    // of the process. A process whose main thread called pthread_exit() while a
    // worker thread keeps running is a DELAYED zombie: the leader task reads `Z`
    // (`ps` shows `Zl <defunct>`), yet the process executes code and can fork.
    // Answering "the group is only zombies" there prunes the durable row of a
    // LIVE tree and unblocks the socket — the invisible orphan this mechanism
    // exists to prevent. Only a process whose EVERY task is `Z` is dead.
    const root = procFixture({
      processes: [
        {
          pid: 4_101,
          pgrp: 4_100,
          state: "Z", // the leader task exited...
          tasks: [
            { tid: 4_101, state: "Z" },
            { tid: 4_102, state: "S" }, // ...but this thread is still running
          ],
        },
      ],
    });

    expect(groupIsOnlyZombies(4_100, root)).toBe(false);
  });

  it("ZOMBIE_CENSUS_STILL_CLASSIFIES_A_GROUP_WHOSE_EVERY_TASK_IS_A_ZOMBIE_AS_DEAD", () => {
    // The other direction of the same rule, so the per-task check cannot be
    // "fixed" by refusing everything: a group whose members are zombies down to
    // the last task is still DEAD for containment (the round-3 benefit).
    const root = procFixture({
      processes: [
        { pid: 4_201, pgrp: 4_200, state: "Z", tasks: [{ tid: 4_201, state: "Z" }] },
        {
          pid: 4_202,
          pgrp: 4_200,
          state: "Z",
          tasks: [
            { tid: 4_202, state: "Z" },
            { tid: 4_203, state: "Z" },
          ],
        },
        { pid: 4_299, pgrp: 9_999, state: "S" }, // another group: irrelevant
      ],
    });

    expect(groupIsOnlyZombies(4_200, root)).toBe(true);
  });

  it("ZOMBIE_CENSUS_IS_UNKNOWN_WHENEVER_THE_SCAN_ITSELF_COULD_NOT_ANSWER", () => {
    // Three ways the census cannot see the whole group. Each must yield "not
    // proven dead", never a manufactured death verdict:
    //
    //  1. a member's `stat` is unreadable for a reason OTHER than "it exited"
    //     (EACCES — e.g. a member owned by another uid under `hidepid=1`);
    //  2. the proc mount hides other processes (`hidepid=2`,
    //     `ProtectProc=invisible`), where a live member is not even listed;
    //  3. the two consecutive censuses disagree — a member forked a child that
    //     the first readdir had not listed yet.
    const unreadable = procFixture({
      processes: [
        { pid: 4_301, pgrp: 4_300, state: "Z", tasks: [{ tid: 4_301, state: "Z" }] },
        { pid: 4_302, pgrp: 4_300, state: "S" },
      ],
    });
    chmodSync(join(unreadable, "4302", "stat"), 0o000);
    // Running as root would read it anyway: then this leg proves nothing and is
    // skipped rather than asserted wrongly.
    if (process.getuid?.() !== 0) {
      expect(groupIsOnlyZombies(4_300, unreadable)).toBe(false);
    }

    const hidden = procFixture({
      hidepid: "2",
      processes: [
        { pid: 4_401, pgrp: 4_400, state: "Z", tasks: [{ tid: 4_401, state: "Z" }] },
      ],
    });
    expect(groupIsOnlyZombies(4_400, hidden)).toBe(false);
    // ... and the same tree without the mount option is still classified dead,
    // so the check above is the hidepid option and nothing else.
    const visible = procFixture({
      processes: [
        { pid: 4_401, pgrp: 4_400, state: "Z", tasks: [{ tid: 4_401, state: "Z" }] },
      ],
    });
    expect(groupIsOnlyZombies(4_400, visible)).toBe(true);

    // A group that reads all-zombie on the first census and shows a live member
    // on the second: the census is not atomic, so agreement is required.
    const before = procFixture({
      processes: [
        { pid: 4_501, pgrp: 4_500, state: "Z", tasks: [{ tid: 4_501, state: "Z" }] },
      ],
    });
    const after = procFixture({
      processes: [
        { pid: 4_501, pgrp: 4_500, state: "Z", tasks: [{ tid: 4_501, state: "Z" }] },
        { pid: 4_502, pgrp: 4_500, state: "R" }, // the child the first scan missed
      ],
    });
    const roots = [before, after];
    let call = 0;
    expect(groupIsOnlyZombies(4_500, () => roots[call++] ?? after)).toBe(false);
    expect(call).toBe(2);
  });

  it("ZOMBIE_CENSUS_IS_UNKNOWN_WHEN_NO_MOUNT_LINE_DESCRIBES_THE_TREE_IT_READS", () => {
    // The census answers only when the mount table POSITIVELY shows the proc
    // mount it is about to read WITHOUT `hidepid`. A mount table that names no
    // such mount at all is not that evidence — it is an unreadable frame, the
    // same epistemic state as a mount table that could not be read — yet it
    // used to fall through to "not hidden", i.e. "complete view".
    const noProcLine = procFixture({
      mountinfo: "26 1 0:5 / /sys rw,nosuid,nodev,noexec,relatime - sysfs sysfs rw\n",
      processes: [
        { pid: 4_601, pgrp: 4_600, state: "Z", tasks: [{ tid: 4_601, state: "Z" }] },
      ],
    });
    expect(groupIsOnlyZombies(4_600, noProcLine)).toBe(false);

    // A mount line for a DIFFERENT tree is no evidence about this one either.
    const otherTree = procFixture({
      mountinfo: "54 46 0:25 / /proc rw,relatime shared:12 - proc proc rw\n",
      processes: [
        { pid: 4_701, pgrp: 4_700, state: "Z", tasks: [{ tid: 4_701, state: "Z" }] },
      ],
    });
    expect(groupIsOnlyZombies(4_700, otherTree)).toBe(false);
  });

  it.skipIf(!HAS_CC)(
    "REAL_PROC_CENSUS_REFUSES_A_REAL_MULTITHREADED_PROCESS_WHOSE_LEADER_THREAD_EXITED",
    async () => {
      // The fixture above pins the parsing rule; this one pins it against a REAL
      // `Zl` process, built here because no such binary exists in the tree.
      // Skipped where no C compiler is available (CI images without one) — the
      // fixture cases keep the rule covered there.
      const source = join(scratch, "zl.c");
      const binary = join(scratch, "zl");
      writeFileSync(
        source,
        [
          "#include <pthread.h>",
          "#include <unistd.h>",
          "static void *worker(void *arg) { (void)arg; for (;;) sleep(1); return 0; }",
          "int main(void) {",
          "  pthread_t t;",
          "  pthread_create(&t, 0, worker, 0);",
          "  pthread_exit(0); /* the leader task exits; the process lives on */",
          "}",
          "",
        ].join("\n"),
      );
      const compiled = spawnSync("cc", ["-pthread", "-o", binary, source], {
        stdio: "ignore",
      });
      expect(compiled.status).toBe(0);
      // `detached` puts it in its own session, so pgid == pid == tgid.
      const zl = spawn(binary, [], { detached: true, stdio: "ignore" });
      strayProcesses.add(zl);
      strayProcessGroups.add(zl);
      try {
        const pgid = zl.pid!;
        // The leader task now reads `Z` while the worker thread keeps running.
        await eventuallyTrue(() => processState(pgid) === "Z");
        await eventuallyTrue(
          () => readdirSync(`/proc/${pgid}/task`).some((tid) => {
            const state = processState(Number(tid));
            return state !== undefined && state !== "Z";
          }),
        );
        // The standard probe reports the group alive — correctly, it IS alive.
        expect(posixProcessGroupReaper.isGroupAlive(pgid)).toBe(true);
        // Round-4 confinement finding: the census runs unchanged against the
        // REAL `Zl` process, over a view holding only processes this test
        // started — never a global /proc enumeration.
        expect(groupIsOnlyZombies(pgid, ownedProcView([process.pid, pgid]))).toBe(false);
      } finally {
        try {
          process.kill(-zl.pid!, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    },
  );

  it("PGID_GUARD_PROCEEDS_BUT_FLAGS_UNVERIFIED_WHEN_A_LEGACY_ROW_HAS_NO_PERSISTED_LEADER_STARTTIME", async () => {
    // unverified-legacy: a row written with NO leader-start-time baseline at
    // all (the shape a pre-fix row would have) cannot be checked for
    // recycling — refusing it would leak every pre-existing session, so the
    // guard fails OPEN here (mirrors defaultOwnerHostProbe's identical
    // treatment of a missing ownerHostStartTime) and PROCEEDS. But a
    // proceed taken without proof must never look identical to a PROVEN
    // match: it gets its own counter, its own distinct log, and its own
    // `verified: false` on the returned outcome.
    const { spawner, ptys } = stubSpawner();
    const { reaper, killGroup, alive } = fakeReaper();
    const values = new Map<number, number | undefined>();
    // While true, the injected reader returns undefined for ANY pid — this
    // simulates create()'s spawn-time capture failing to record a baseline
    // (or predating this fix entirely), so persistNativeTerminalPgid omits
    // pgidLeaderStartTime, exactly like a real legacy row.
    let capturingBaseline = true;
    const read = (pid: number): number | undefined => {
      if (capturingBaseline) return undefined;
      return values.has(pid) ? values.get(pid) : 1000;
    };
    const warnings: string[] = [];
    const host = new NativeTerminalHost({
      generation: "host-generation-pgid-unverified-legacy",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
      reaper,
      log: (line) => warnings.push(line),
      readLeaderStartTime: read,
    });
    createSession(host, "alpha"); // no baseline persisted (capturingBaseline=true)
    capturingBaseline = false; // kill-time reads succeed normally from here on
    const pgid = ptys.get("alpha")!.pgid;
    alive.add(pgid);
    values.set(pgid, 1000); // the leader IS readable now — just nothing to compare it to

    const outcome = await host.reapOrphan("alpha");

    expect(outcome).toEqual({
      sessionId: "alpha",
      status: "reaped",
      pgid,
      elapsedMs: expect.any(Number),
      verified: false,
    });
    // Legacy rows must NOT leak: the kill DOES proceed (unlike recycled/leader-absent).
    expect(killGroup).toHaveBeenCalledWith(pgid, "SIGKILL");
    expect(host.pgidGuardCounters).toEqual({
      recycled: 0,
      staleBoot: 0,
      foreignFrame: 0,
      membershipUnprovable: 0,
      unverifiedLegacy: 1,
      tokenVerified: 0,
      zombieGroup: 0,
      groupDrained: 0,
    });
    expect(warnings.some((line) =>
      /PROCEEDING/.test(line) &&
      /WITHOUT identity proof/i.test(line) &&
      line.includes("cause=unverified-legacy") &&
      line.includes("sessionId=alpha") &&
      line.includes(`pgid=${pgid}`)
    )).toBe(true);
  });

  it("should reject duplicate and unknown session identifiers", () => {
    const { spawner } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-generation-3",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });

    createSession(host, "alpha");

    expect(() => createSession(host, "alpha")).toThrow(/already exists/i);
    expect(() => host.state("missing")).toThrow(/unknown terminal session/i);
    expect(() => host.readOutput("missing", 0)).toThrow(
      /unknown terminal session/i,
    );
  });

  it("should bound retained sessions and recycle exited identifiers", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-generation-bounded",
      replayBytesPerSession: 32,
      maxSessions: 2,
      spawner,
      registryPath,
    });

    createSession(host, "alpha");
    createSession(host, "beta");
    expect(() => createSession(host, "gamma")).toThrow(/session limit/i);

    ptys.get("alpha")!.emitExit({ exitCode: 0 });
    createSession(host, "gamma");
    expect(host.list().map((session) => session.id)).toEqual(["beta", "gamma"]);

    ptys.get("gamma")!.emitExit({ exitCode: 0 });
    createSession(host, "gamma");
    expect(host.state("gamma")).toMatchObject({
      status: "running",
      latestSeq: 0,
      exit: null,
    });
  });

  it("should allow one controller while observers remain read-only", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-generation-4",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });
    createSession(host, "alpha");

    expect(host.attachObserver("alpha")).toEqual({
      role: "observer",
      id: "alpha",
      generation: "host-generation-4",
      incarnation: expect.any(String),
      controllerEpoch: 0,
    });
    const controller = host.acquireController("alpha", "focus-client");
    expect(controller).toEqual({
      role: "controller",
      id: "alpha",
      generation: "host-generation-4",
      incarnation: expect.any(String),
      controllerId: "focus-client",
      epoch: 1,
    });
    expect(host.attachObserver("alpha")).toMatchObject({
      role: "observer",
      controllerEpoch: 1,
    });
    expect(() => host.acquireController("alpha", "cli-client")).toThrow(
      /already has a controller/i,
    );

    host.write(controller, "pwd\r");
    host.resize(controller, 120, 40);

    expect(ptys.get("alpha")!.write).toHaveBeenCalledWith("pwd\r");
    expect(ptys.get("alpha")!.resize).toHaveBeenCalledWith(120, 40);
  });

  it("should expose controller PRESENCE as a boolean without ever exposing the controller id", () => {
    const { spawner } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-generation-4b",
      replayBytesPerSession: 32,
      spawner,
    });
    createSession(host, "alpha");

    expect(host.state("alpha").controlled).toBe(false);
    const lease = host.acquireController("alpha", "focus-client");
    const controlledState = host.state("alpha");
    expect(controlledState.controlled).toBe(true);
    // The visibility bit must never leak the controller's identity.
    expect(JSON.stringify(controlledState)).not.toContain("focus-client");
    host.releaseController(lease);
    expect(host.state("alpha").controlled).toBe(false);
  });

  it("LH-04 tracks human vs automation resizes, lastLocalSize, holderKind and public controller UUID without leaking private lease id", () => {
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const { spawner } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-generation-lh04-holder",
      replayBytesPerSession: 64,
      spawner,
      registryPath,
    });
    createSession(host, "alpha");

    const humanSecret = "private-human-lease-id-secret";
    const humanLease = host.acquireController("alpha", humanSecret, "human", {
      pid: 4321,
      tty: "/dev/pts/4",
    });
    const afterAcquire = host.state("alpha");
    expect(afterAcquire.controlled).toBe(true);
    expect(afterAcquire.holderKind).toBe("human");
    expect(afterAcquire.lastLocalSize).toBeNull();
    expect(afterAcquire.controller).not.toBeNull();
    expect(afterAcquire.controller?.controllerId).toMatch(uuidPattern);
    expect(afterAcquire.controller?.controllerId).not.toBe(humanSecret);
    expect(typeof afterAcquire.controller?.since).toBe("string");
    expect(JSON.stringify(afterAcquire)).not.toContain(humanSecret);

    const activityAfterAcquire = afterAcquire.lastHumanActivityAt;
    host.resize(humanLease, 120, 41);
    const humanSnapshot = host.state("alpha");
    expect(humanSnapshot.cols).toBe(120);
    expect(humanSnapshot.rows).toBe(41);
    expect(humanSnapshot.lastLocalSize).toEqual({ cols: 120, rows: 41 });
    expect(Object.isFrozen(humanSnapshot.lastLocalSize)).toBe(true);
    expect(humanSnapshot.holderKind).toBe("human");
    expect(humanSnapshot.controller?.controllerId).toBe(afterAcquire.controller?.controllerId);
    expect(humanSnapshot.controller?.since).toBe(afterAcquire.controller?.since);
    expect(humanSnapshot.lastHumanActivityAt).toBe(activityAfterAcquire);
    expect(JSON.stringify(humanSnapshot)).not.toContain(humanSecret);

    host.releaseController(humanLease);
    const afterHumanRelease = host.state("alpha");
    expect(afterHumanRelease.controlled).toBe(false);
    expect(afterHumanRelease.holderKind).toBe("none");
    expect(afterHumanRelease.controller).toBeNull();
    expect(afterHumanRelease.cols).toBe(120);
    expect(afterHumanRelease.rows).toBe(41);
    expect(afterHumanRelease.lastLocalSize).toEqual({ cols: 120, rows: 41 });

    const autoSecret = "private-automation-lease-id-secret";
    const autoLease = host.acquireController("alpha", autoSecret, "automation");
    const afterAutoAcquire = host.state("alpha");
    expect(afterAutoAcquire.holderKind).toBe("automation");
    expect(afterAutoAcquire.controller?.controllerId).toMatch(uuidPattern);
    expect(afterAutoAcquire.controller?.controllerId).not.toBe(autoSecret);
    expect(afterAutoAcquire.controller?.controllerId).not.toBe(humanSnapshot.controller?.controllerId);
    expect(JSON.stringify(afterAutoAcquire)).not.toContain(autoSecret);

    host.resize(autoLease, 144, 50);
    const afterAutoResize = host.state("alpha");
    expect(afterAutoResize.cols).toBe(144);
    expect(afterAutoResize.rows).toBe(50);
    expect(afterAutoResize.lastLocalSize).toEqual({ cols: 120, rows: 41 });
    expect(afterAutoResize.holderKind).toBe("automation");
    expect(afterAutoResize.controller?.controllerId).toBe(afterAutoAcquire.controller?.controllerId);
    expect(afterAutoResize.controller?.since).toBe(afterAutoAcquire.controller?.since);
    expect(JSON.stringify(afterAutoResize)).not.toContain(autoSecret);

    // Earlier human snapshot remains immutable after subsequent mutations.
    expect(humanSnapshot.cols).toBe(120);
    expect(humanSnapshot.rows).toBe(41);
    expect(humanSnapshot.lastLocalSize).toEqual({ cols: 120, rows: 41 });
    expect(humanSnapshot.holderKind).toBe("human");

    host.readOutput("alpha", 0);
    host.attachObserver("alpha");
    host.releaseController(autoLease);
    const finalState = host.state("alpha");
    expect(finalState.cols).toBe(144);
    expect(finalState.rows).toBe(50);
    expect(finalState.lastLocalSize).toEqual({ cols: 120, rows: 41 });
    expect(finalState.controller).toBeNull();
    expect(finalState.holderKind).toBe("none");

    // stop(lease) preserves the active holder projection while stopping until invalidation.
    const stoppingLease = host.acquireController("alpha", "stop-holder-secret", "human");
    const beforeStop = host.state("alpha");
    const stoppingState = host.stop(stoppingLease, "SIGTERM");
    expect(stoppingState.status).toBe("stopping");
    expect(stoppingState.holderKind).toBe("human");
    expect(stoppingState.controller?.controllerId).toBe(beforeStop.controller?.controllerId);
  });

  it("atomically refuses automation when human activity appears after an idle snapshot", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-generation-drive-safety",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });
    createSession(host, "alpha");

    // This is the stale observation the former check-then-act drive path
    // could make before a human starts using the terminal.
    expect(host.state("alpha").lastHumanActivityAt).toBeNull();
    const human = host.acquireController("alpha", "keyboard", "human");
    host.write(human, "human-input\r");
    host.releaseController(human);

    // The new atomic host operation observes that intervening activity while
    // granting the lease, so no automation lease (and therefore no write) is
    // possible from the stale idle snapshot.
    expect(() =>
      host.acquireAutomationControllerIfNoRecentHuman("alpha", "drive", 4_000),
    ).toThrow(/recent human activity/i);
    expect(ptys.get("alpha")!.write).toHaveBeenCalledTimes(1);
    expect(ptys.get("alpha")!.write).toHaveBeenLastCalledWith("human-input\r");
  });

  it("LH-05 grants remote controller when unheld and no human activity", () => {
    const { spawner } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "lh05-inc1-unheld",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });
    createSession(host, "alpha");
    const before = host.state("alpha");
    const res = host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:secret-1", 30_000);
    expect(res.granted).toBe(true);
    if (!res.granted) throw new Error("expected grant");
    expect(res.lease.role).toBe("controller");
    expect(res.lease.epoch).toBe((before.controllerEpoch ?? 0) + 1);
    const after = host.state("alpha");
    expect(after.controlled).toBe(true);
    expect(after.holderKind).toBe("remote");
    expect(after.controller?.pid).toBeNull();
    expect(after.controller?.tty).toBe("remote");
    expect(after.controller?.controllerId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(after.lastHumanActivityAt).toBeNull();
    expect(JSON.stringify(after)).not.toContain("h2a-remote:secret-1");
  });

  it("LH-05 enforces 30s boundary after human release and rejects unexploitable clock", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const { spawner } = stubSpawner();
      const host = new NativeTerminalHost({
        generation: "lh05-inc1-past",
        replayBytesPerSession: 32,
        spawner,
        registryPath,
      });
      createSession(host, "alpha");
      const h = host.acquireController("alpha", "human-1", "human");
      host.write(h, "hi");
      host.releaseController(h);
      const epochAfterRelease = host.state("alpha").controllerEpoch!;

      vi.setSystemTime(129_999);
      expect(host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 30_000)).toEqual({
        granted: false,
        reason: "recent-human",
        controllerEpoch: epochAfterRelease,
      });

      // Unexploitable clock: system time before lastHumanActivityAt
      vi.setSystemTime(99_000);
      expect(host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 30_000)).toEqual({
        granted: false,
        reason: "recent-human",
        controllerEpoch: epochAfterRelease,
      });

      vi.setSystemTime(130_000);
      const granted = host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 30_000);
      expect(granted.granted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("LH-05 refuses remote while human active (acquire alone and write push window)", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const { spawner, ptys } = stubSpawner();
      const host = new NativeTerminalHost({
        generation: "lh05-inc1-active-human",
        replayBytesPerSession: 32,
        spawner,
        registryPath,
      });
      createSession(host, "alpha");
      const h = host.acquireController("alpha", "human-1", "human");
      const epoch1 = host.state("alpha").controllerEpoch!;

      vi.setSystemTime(129_999);
      expect(host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 30_000)).toEqual({
        granted: false,
        reason: "recent-human",
        controllerEpoch: epoch1,
      });
      expect(host.state("alpha").holderKind).toBe("human");
      expect(host.state("alpha").lastHumanActivityAt).toBe(100_000);

      vi.setSystemTime(120_000);
      host.write(h, "k");
      vi.setSystemTime(149_999);
      expect(host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 30_000)).toEqual({
        granted: false,
        reason: "recent-human",
        controllerEpoch: epoch1,
      });
      expect(host.state("alpha").holderKind).toBe("human");
      expect(host.state("alpha").lastHumanActivityAt).toBe(120_000);
      host.write(h, "still-works");
      expect(ptys.get("alpha")!.write).toHaveBeenLastCalledWith("still-works");
    } finally {
      vi.useRealTimers();
    }
  });

  it("LH-05 displaces idle human at 30000ms and fences stale human lease", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const { spawner, ptys } = stubSpawner();
      const host = new NativeTerminalHost({
        generation: "lh05-inc1-idle-human",
        replayBytesPerSession: 32,
        spawner,
        registryPath,
      });
      createSession(host, "alpha");
      const h = host.acquireController("alpha", "human-1", "human");
      host.resize(h, 110, 35);
      const epoch1 = host.state("alpha").controllerEpoch!;

      vi.setSystemTime(130_000);
      const res = host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 30_000);
      expect(res.granted).toBe(true);
      if (!res.granted) throw new Error("expected grant");
      expect(res.lease.epoch).toBe(epoch1 + 1);
      expect(() => host.write(h, "x")).toThrow(/stale terminal controller lease/);
      expect(() => host.resize(h, 90, 20)).toThrow(/stale terminal controller lease/);
      expect(() => host.releaseController(h)).toThrow(/stale terminal controller lease/);
      expect(ptys.get("alpha")!.write).not.toHaveBeenCalled();
      expect(ptys.get("alpha")!.resize).toHaveBeenCalledTimes(1);
      expect(host.state("alpha").lastHumanActivityAt).toBe(100_000);
      expect(host.state("alpha").lastLocalSize).toEqual({ cols: 110, rows: 35 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("LH-05 refuses held-by-automation regardless of elapsed time", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const { spawner, ptys } = stubSpawner();
      const host = new NativeTerminalHost({
        generation: "lh05-inc1-auto",
        replayBytesPerSession: 32,
        spawner,
        registryPath,
      });
      createSession(host, "alpha");
      const auto = host.acquireController("alpha", "drive-1", "automation");
      const ep = host.state("alpha").controllerEpoch!;

      vi.setSystemTime(100_000 + 3_600_000);
      expect(host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 30_000)).toEqual({
        granted: false,
        reason: "held-by-automation",
        controllerEpoch: ep,
      });
      expect(host.state("alpha").controllerEpoch).toBe(ep);
      host.write(auto, "ok");
      expect(ptys.get("alpha")!.write).toHaveBeenCalledWith("ok");
    } finally {
      vi.useRealTimers();
    }
  });

  it("LH-05 returns already-held for same remote identity and held-by-remote for different identity", () => {
    const { spawner } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "lh05-inc1-remote",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });
    createSession(host, "alpha");
    const g = host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:one", 30_000);
    expect(g.granted).toBe(true);
    if (!g.granted) throw new Error("expected grant");

    expect(host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:one", 30_000)).toEqual({
      granted: false,
      reason: "already-held",
      controllerEpoch: g.lease.epoch,
    });
    expect(host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:two", 30_000)).toEqual({
      granted: false,
      reason: "held-by-remote",
      controllerEpoch: g.lease.epoch,
    });
    expect(host.state("alpha").controllerEpoch).toBe(g.lease.epoch);
  });

  it("LH-05 throws on unknown, exited, and stopping sessions", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "lh05-inc1-status",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });
    expect(() => host.acquireRemoteControllerIfNoRecentHuman("missing", "h2a-remote:1", 30_000))
      .toThrow(/unknown terminal session/);

    createSession(host, "alpha");
    const h = host.acquireController("alpha", "human-1", "human");
    host.stop(h, "SIGTERM");
    expect(() => host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 30_000))
      .toThrow(/not running/);

    ptys.get("alpha")!.emitExit({ exitCode: 0 });
    expect(() => host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 30_000))
      .toThrow(/already exited/);
  });

  it("LH-05 validates window and controllerId parameters and supports zero window", () => {
    const { spawner } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "lh05-inc1-params",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });
    createSession(host, "alpha");
    expect(() => host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", -1)).toThrow(RangeError);
    expect(() => host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 1.5)).toThrow(RangeError);
    expect(() => host.acquireRemoteControllerIfNoRecentHuman("alpha", "", 30_000)).toThrow(RangeError);
    expect(() => host.acquireRemoteControllerIfNoRecentHuman("alpha", "   ", 30_000)).toThrow(RangeError);
    expect(() => host.acquireRemoteControllerIfNoRecentHuman("alpha", "a".repeat(129), 30_000)).toThrow(RangeError);

    const h = host.acquireController("alpha", "human-1", "human");
    host.write(h, "just-typed");
    const zero = host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 0);
    expect(zero.granted).toBe(true);
  });

  it("LH-05 keeps lastHumanActivityAt and lastLocalSize untouched by remote write and resize", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "lh05-inc1-acts",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });
    createSession(host, "alpha");
    const g = host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 30_000);
    if (!g.granted) throw new Error("expected grant");
    host.write(g.lease, "remote-data");
    expect(ptys.get("alpha")!.write).toHaveBeenCalledWith("remote-data");
    host.resize(g.lease, 132, 45);
    const st = host.state("alpha");
    expect(st.cols).toBe(132);
    expect(st.rows).toBe(45);
    expect(st.lastLocalSize).toBeNull();
    expect(st.lastHumanActivityAt).toBeNull();
  });

  it("LH-05 preserves generic human and automation refusal rules under remote holder", () => {
    const { spawner } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "lh05-inc1-witnesses",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });
    createSession(host, "alpha");
    const g = host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 30_000);
    expect(g.granted).toBe(true);
    expect(() => host.acquireController("alpha", "h2", "human")).toThrow(/already has a controller/);
    expect(() => host.acquireAutomationControllerIfNoRecentHuman("alpha", "d", 4_000))
      .toThrow(/already has a controller/);
    expect(() => host.acquireController("alpha", "bad", "remote" as NativeTerminalControllerActivity))
      .toThrow(TypeError);
  });

  it("LH-05 restores lastLocalSize on remote release and human takeover, handles null/equal/error and no-restore exits", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "lh05-inc2-restore",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });
    createSession(host, "alpha");
    const pty = ptys.get("alpha")!;
    const h = host.acquireController("alpha", "human-1", "human");
    host.resize(h, 120, 41);
    host.releaseController(h);
    pty.resize.mockClear();

    // Release restores 120x41
    const r1 = host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 0);
    if (!r1.granted) throw new Error("expected grant");
    host.resize(r1.lease, 132, 45);
    pty.resize.mockClear();
    host.releaseController(r1.lease);
    expect(pty.resize).toHaveBeenCalledTimes(1);
    expect(pty.resize).toHaveBeenCalledWith(120, 41);
    expect(host.state("alpha")).toMatchObject({ cols: 120, rows: 41, holderKind: "none", lastLocalSize: { cols: 120, rows: 41 } });

    // Takeover restores 120x41 and advances epoch
    const r2 = host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:2", 0);
    if (!r2.granted) throw new Error("expected grant");
    host.resize(r2.lease, 132, 45);
    pty.resize.mockClear();
    const h2 = host.acquireController("alpha", "human-2", "human", { takeover: true });
    expect(h2.epoch).toBe(r2.lease.epoch + 1);
    expect(pty.resize).toHaveBeenCalledTimes(1);
    expect(pty.resize).toHaveBeenCalledWith(120, 41);
    expect(() => host.write(r2.lease, "x")).toThrow(/stale/);
    expect(() => host.resize(r2.lease, 80, 24)).toThrow(/stale/);
    expect(() => host.releaseController(r2.lease)).toThrow(/stale/);

    // Equal size -> 0 resize
    const r3 = host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:3", 0);
    if (!r3.granted) throw new Error("expected grant");
    pty.resize.mockClear();
    host.releaseController(r3.lease);
    expect(pty.resize).not.toHaveBeenCalled();

    // Resize failure during restore counts fault and completes release
    const r4 = host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:4", 0);
    if (!r4.granted) throw new Error("expected grant");
    host.resize(r4.lease, 132, 45);
    const beforeFault = hostFaultCounters()[HOST_FAULT_COUNTERS.remoteSizeRestoreFailed] ?? 0;
    pty.resize.mockImplementationOnce(() => { throw new Error("EIO"); });
    host.releaseController(r4.lease);
    expect(host.state("alpha")).toMatchObject({ cols: 132, rows: 45, holderKind: "none" });
    expect(hostFaultCounters()[HOST_FAULT_COUNTERS.remoteSizeRestoreFailed]).toBe(beforeFault + 1);

    // Null lastLocalSize -> 0 resize
    createSession(host, "beta");
    const rb = host.acquireRemoteControllerIfNoRecentHuman("beta", "h2a-remote:b", 0);
    if (!rb.granted) throw new Error("expected grant");
    host.resize(rb.lease, 140, 48);
    ptys.get("beta")!.resize.mockClear();
    host.releaseController(rb.lease);
    expect(ptys.get("beta")!.resize).not.toHaveBeenCalled();
    expect(host.state("beta")).toMatchObject({ cols: 140, rows: 48 });

    // No restore on stopIfIncarnation / exit / stopAll
    const rStop = host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:s", 0);
    if (!rStop.granted) throw new Error("expected grant");
    host.resize(rStop.lease, 132, 45);
    pty.resize.mockClear();
    const st = host.state("alpha");
    host.stopIfIncarnation("alpha", st.generation, st.incarnation, "SIGTERM");
    pty.emitExit({ exitCode: 0 });
    expect(pty.resize).not.toHaveBeenCalled();
  });

  it("LH-05 supports passive human acquire without updating lastHumanActivityAt and enforces guards", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const { spawner } = stubSpawner();
      const host = new NativeTerminalHost({
        generation: "lh05-inc2-passive",
        replayBytesPerSession: 32,
        spawner,
        registryPath,
      });
      createSession(host, "alpha");
      // Fresh session: lastHumanActivityAt stays null
      const p0 = host.acquireController("alpha", "attach-0", "human", { passive: true });
      expect(host.state("alpha").lastHumanActivityAt).toBeNull();
      expect(host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:1", 30_000).granted).toBe(true);

      // Aged activity: passive acquire leaves lastHumanActivityAt unchanged
      vi.setSystemTime(200_000);
      const h = host.acquireController("alpha", "attach-h", "human", { takeover: true });
      host.releaseController(h);
      vi.setSystemTime(260_000);
      const p1 = host.acquireController("alpha", "attach-p", "human", { passive: true });
      expect(host.state("alpha").lastHumanActivityAt).toBe(200_000);
      expect(host.acquireRemoteControllerIfNoRecentHuman("alpha", "h2a-remote:2", 30_000).granted).toBe(true);
      expect(p0.epoch).toBeLessThan(p1.epoch);

      // Guards
      expect(() => host.acquireController("alpha", "x", "human", { passive: true, takeover: true })).toThrow(TypeError);
      expect(() => host.acquireController("alpha", "x", "automation", { passive: true })).toThrow(TypeError);
      expect(() => host.acquireController("alpha", "x", "human", { passive: true })).toThrow(/already has a controller/);

      const st = host.state("alpha");
      host.stopIfIncarnation("alpha", st.generation, st.incarnation, "SIGTERM");
      expect(() => host.acquireController("alpha", "x", "human", { passive: true })).toThrow(/not running/);
      // Non-passive generic acquire still allowed on stopping
      expect(() => host.acquireController("alpha", "x", "human")).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it("should reject stale controller epochs after ownership changes", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-generation-5",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });
    createSession(host, "alpha");

    const first = host.acquireController("alpha", "first-client");
    expect(host.releaseController(first)).toEqual({
      id: "alpha",
      generation: "host-generation-5",
      incarnation: first.incarnation,
      controllerEpoch: 2,
    });
    const second = host.acquireController("alpha", "second-client");

    expect(second.epoch).toBe(3);
    expect(() => host.write(first, "stale")).toThrow(
      /stale terminal controller lease/i,
    );
    expect(() => host.resize(first, 100, 30)).toThrow(
      /stale terminal controller lease/i,
    );
    expect(ptys.get("alpha")!.write).not.toHaveBeenCalled();
    expect(ptys.get("alpha")!.resize).not.toHaveBeenCalled();

    host.write(second, "current");
    expect(ptys.get("alpha")!.write).toHaveBeenCalledWith("current");
  });

  it("should fence the active controller when its session becomes terminal", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-generation-6",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });
    createSession(host, "alpha");
    createSession(host, "beta");
    const stopped = host.acquireController("alpha", "alpha-client");
    const exited = host.acquireController("beta", "beta-client");

    host.stop(stopped);
    ptys.get("beta")!.emitExit({ exitCode: 0 });

    expect(() => host.write(stopped, "after-stop")).toThrow(
      /stale terminal controller lease/i,
    );
    expect(() => host.resize(exited, 90, 30)).toThrow(
      /stale terminal controller lease/i,
    );
  });

  /**
   * Make EVERY registry WRITE fail, immediately and without touching the read
   * path: a DIRECTORY squats the atomic write's temp name
   * (`<registry>.tmp.<pid>`, see `saveRegistry`), so `writeFileSync` raises
   * EISDIR. A stand-in for the EACCES/EROFS/ENOSPC a real store hits, without
   * a read-only directory (which would also make the lockfile unobtainable and
   * cost the lock's whole 4 s best-effort wait per attempt).
   */
  function breakEveryRegistryWrite(): void {
    mkdirSync(`${registryPath}.tmp.${process.pid}`, { recursive: true });
  }

  it("RECONCILE_KEEPS_EVERY_ENTRYS_VERDICT_WHEN_ONE_ENTRYS_PRUNE_CANNOT_BE_WRITTEN", async () => {
    // A pass walks EVERY durable row, and the socket-scoped containment rule is
    // derived from the outcomes it reports. A write failure while pruning an
    // UNRELATED row (another socket's, already confirmed reaped) must therefore
    // not abort the pass: the row that would have contained THIS socket would
    // never be evaluated, the caller would read the failure as a cleanup
    // hiccup, and a host would be spawned over a surviving PTY group.
    persistNativeTerminalPgid("other-socket-row", 30_001, registryPath, {
      pid: 4_242_401,
      startTime: 11,
      socketPath: "/sockets/other.sock",
    });
    persistNativeTerminalPgid("contained-row", 30_002, registryPath, {
      pid: 4_242_402,
      startTime: 12,
      socketPath: "/sockets/mine.sock",
    });
    breakEveryRegistryWrite();
    const logs: string[] = [];

    const summary = await reconcileDeadHostOrphans({
      registryPath,
      ownerProbe: () => "dead",
      reap: async (sessionId, pgid) =>
        sessionId === "other-socket-row"
          ? { sessionId, status: "reaped", pgid, elapsedMs: 0 }
          : {
              sessionId,
              status: "refused",
              reason: "no surviving member carries the persisted session token",
              cause: "membership-unprovable",
            },
      log: (line) => logs.push(line),
    });

    // The confirmed reap still reports `reaped`: the group is PROVEN gone, and
    // a row that could not be deleted is stale hygiene, not a survivor.
    expect(summary).toEqual({
      status: "completed",
      outcomes: [
        {
          sessionId: "other-socket-row",
          status: "reaped",
          ownerPid: 4_242_401,
          ownerSocketPath: "/sockets/other.sock",
          pgid: 30_001,
        },
        {
          sessionId: "contained-row",
          status: "reap-refused",
          ownerPid: 4_242_402,
          ownerSocketPath: "/sockets/mine.sock",
          pgid: 30_002,
          reason: expect.stringMatching(/session token/i),
          cause: "membership-unprovable",
        },
      ],
    });
    expect(
      logs.some(
        (line) => /could not prune/i.test(line) && line.includes("other-socket-row"),
      ),
    ).toBe(true);
  });

  it("RECONCILE_NEVER_PRUNES_A_ROW_REWRITTEN_FOR_THE_SAME_SESSION_ID_BY_ANOTHER_HOST", async () => {
    // Rows are keyed by session id ALONE, and session ids are caller-chosen
    // (`op.ts --id`), so the same id is legitimately reincarnated by a LIVE host
    // — an explicitly supported workflow. A prune that deletes "the row for this
    // id" therefore deletes whatever row holds that key AT PRUNE TIME, which
    // after a same-id rewrite is a live tree's only durable record: exactly the
    // invisible orphan this branch exists to close. The prune must delete only a
    // row that still matches what was proven gone.
    persistNativeTerminalPgid("reincarnated", 31_001, registryPath, {
      pid: 4_242_601,
      startTime: 31,
      socketPath: "/sockets/dead.sock",
    });
    const logs: string[] = [];

    const summary = await reconcileDeadHostOrphans({
      registryPath,
      ownerProbe: () => "dead",
      reap: async (sessionId, pgid) => {
        // Between this pass's snapshot and its prune, a LIVE host recreates a
        // session under the same id and persists its own group.
        persistNativeTerminalPgid(sessionId, 31_999, registryPath, {
          pid: process.pid,
          startTime: 4_242,
          socketPath: "/sockets/live.sock",
        });
        return { sessionId, status: "reaped", pgid, elapsedMs: 0 };
      },
      log: (line) => logs.push(line),
    });

    // The snapshot's group WAS confirmed dead, so the outcome stands...
    expect(summary).toEqual({
      status: "completed",
      outcomes: [
        {
          sessionId: "reincarnated",
          status: "reaped",
          ownerPid: 4_242_601,
          ownerSocketPath: "/sockets/dead.sock",
          pgid: 31_001,
        },
      ],
    });
    // ... but the LIVE host's row, written under the same id, survives.
    expect(readNativeTerminalPgid("reincarnated", registryPath)).toMatchObject({
      status: "resolved",
      pgid: 31_999,
    });
  });

  it("RECONCILE_REPORTS_A_THROWING_REAP_AS_REAP_FAILED_WITH_ITS_ATTRIBUTION", async () => {
    // A reap that THROWS proves nothing about the group: nothing was confirmed
    // dead, and the row keeps its socket attribution. It must be reported as a
    // per-entry failure that a caller can fail closed on — not swallowed, and
    // not allowed to abort the rest of the pass either.
    persistNativeTerminalPgid("throwing-row", 30_101, registryPath, {
      pid: 4_242_501,
      startTime: 21,
      socketPath: "/sockets/mine.sock",
    });
    persistNativeTerminalPgid("healthy-row", 30_102, registryPath, {
      pid: 4_242_502,
      startTime: 22,
      socketPath: "/sockets/other.sock",
    });
    const logs: string[] = [];

    const summary = await reconcileDeadHostOrphans({
      registryPath,
      ownerProbe: () => "dead",
      reap: async (sessionId, pgid) => {
        if (sessionId === "throwing-row") {
          throw new Error("registry became unreadable mid-reap");
        }
        return { sessionId, status: "reaped", pgid, elapsedMs: 0 };
      },
      log: (line) => logs.push(line),
    });

    expect(summary).toEqual({
      status: "completed",
      outcomes: [
        {
          sessionId: "throwing-row",
          status: "reap-failed",
          ownerPid: 4_242_501,
          ownerSocketPath: "/sockets/mine.sock",
          pgid: 30_101,
          reason: expect.stringMatching(/unreadable mid-reap/),
        },
        {
          sessionId: "healthy-row",
          status: "reaped",
          ownerPid: 4_242_502,
          ownerSocketPath: "/sockets/other.sock",
          pgid: 30_102,
        },
      ],
    });
    // Nothing was proven about the failed row's group, so its record survives.
    expect(readNativeTerminalPgid("throwing-row", registryPath)).toMatchObject({
      status: "resolved",
      pgid: 30_101,
    });
    expect(readNativeTerminalPgid("healthy-row", registryPath)).toEqual({
      status: "unresolved",
      reason: expect.stringMatching(/no pgid recorded/i),
    });
    expect(
      logs.some(
        (line) => /reap FAILED/i.test(line) && line.includes("throwing-row"),
      ),
    ).toBe(true);
  });

  it("RECONCILE_BLOCKS_WHEN_THE_STORE_IS_UNREADABLE_AFTER_A_PGID_MISMATCH", async () => {
    // The `pgid-mismatch` re-read exists to tell "the row this pass owed a
    // verdict for is gone" from "it is still owed". An UNREADABLE store answers
    // neither: it is an absence of information about a row whose owner is
    // proven dead and whose group was never probed. Reporting it as the
    // non-blocking `skipped-row-changed` lets a supervisor whose socket owns
    // that row start a host over a group whose fate was never decided.
    persistNativeTerminalPgid("mismatch-row", 30_401, registryPath, {
      pid: 4_242_801,
      startTime: 41,
      socketPath: "/sockets/mine.sock",
    });
    const logs: string[] = [];

    const summary = await reconcileDeadHostOrphans({
      registryPath,
      ownerProbe: () => "dead",
      reap: async (sessionId) => {
        // The store turns unreadable strictly BETWEEN the reap and the re-read
        // (EACCES, ENOSPC, a partial write by a concurrent rebuild).
        writeFileSync(registryPath, "{ this is not a registry", "utf8");
        return {
          sessionId,
          status: "refused",
          reason: "immutable snapshot pgid=30401 differs from re-resolved pgid=30999",
          cause: "pgid-mismatch",
        };
      },
      log: (line) => logs.push(line),
    });

    expect(summary).toEqual({
      status: "completed",
      outcomes: [
        {
          sessionId: "mismatch-row",
          status: "reap-failed",
          ownerPid: 4_242_801,
          ownerSocketPath: "/sockets/mine.sock",
          pgid: 30_401,
          reason: expect.stringMatching(/unreadable|malformed/i),
        },
      ],
    });
    expect(
      logs.some(
        (line) => /reap FAILED/i.test(line) && line.includes("mismatch-row"),
      ),
    ).toBe(true);
  });

  it("RECONCILE_STILL_SKIPS_A_PGID_MISMATCH_WHOSE_ROW_IS_READABLY_GONE", async () => {
    // The counter-mutant: a store that reads fine and no longer holds the row
    // is a POSITIVE answer — nothing is owed — and must stay non-blocking.
    persistNativeTerminalPgid("vanished-row", 30_402, registryPath, {
      pid: 4_242_802,
      startTime: 42,
      socketPath: "/sockets/mine.sock",
    });

    const summary = await reconcileDeadHostOrphans({
      registryPath,
      ownerProbe: () => "dead",
      reap: async (sessionId) => {
        pruneNativeTerminalPgidEntry(sessionId, registryPath);
        return {
          sessionId,
          status: "refused",
          reason: "immutable snapshot pgid=30402 differs from re-resolved pgid=30999",
          cause: "pgid-mismatch",
        };
      },
      log: () => {},
    });

    expect(summary).toEqual({
      status: "completed",
      outcomes: [
        {
          sessionId: "vanished-row",
          status: "skipped-row-changed",
          reason: expect.stringMatching(/gone/i),
        },
      ],
    });
  });

  it("RECONCILE_PRUNES_A_ROW_FROM_A_PREVIOUS_BOOT_AS_PROOF_ITS_GROUP_IS_GONE", async () => {
    // `stale-boot` is a PROOF that the original group ended, like `recycled`:
    // prune the row, report it as its own outcome, and never point anyone at
    // the pgid number — a live unrelated group may hold it now.
    persistNativeTerminalPgid("stale-boot-row", 30_301, registryPath, {
      pid: 4_242_701,
      startTime: 31,
      socketPath: "/sockets/mine.sock",
    });
    const logs: string[] = [];

    const summary = await reconcileDeadHostOrphans({
      registryPath,
      ownerProbe: () => "dead",
      reap: async (sessionId) => ({
        sessionId,
        status: "refused",
        reason: "this row was written before the current boot (stale-boot)",
        cause: "stale-boot",
      }),
      log: (line) => logs.push(line),
    });

    expect(summary).toEqual({
      status: "completed",
      outcomes: [
        {
          sessionId: "stale-boot-row",
          status: "pruned-stale-boot-row",
          ownerPid: 4_242_701,
          ownerSocketPath: "/sockets/mine.sock",
          pgid: 30_301,
          reason: expect.stringMatching(/stale-boot/i),
        },
      ],
    });
    expect(readNativeTerminalPgid("stale-boot-row", registryPath)).toEqual({
      status: "unresolved",
      reason: expect.stringMatching(/no pgid recorded/i),
    });
    expect(
      logs.some(
        (line) =>
          line.includes("stale-boot-row") &&
          /previous boot/i.test(line) &&
          /must NOT be killed/i.test(line),
      ),
    ).toBe(true);
  });

  it("RECONCILE_FORWARDS_EACH_ROWS_SNAPSHOT_TOKEN_TO_THE_REAP", async () => {
    // The kill side compares pgid AND group token against the immutable
    // snapshot (see REAP_REFUSES_WHEN_THE_RE_READ_ROW_CARRIES_A_DIFFERENT_GROUP_TOKEN),
    // but only if reconcile hands it the token it snapshotted. A pass that
    // dropped it would reach the reap with the pgid alone, reopening the
    // same-number successor kill. A legacy row carries no token and keeps its
    // exact pre-token call shape.
    persistNativeTerminalPgid(
      "tokened-row",
      30_501,
      registryPath,
      { pid: 4_242_901, startTime: 51, socketPath: "/sockets/mine.sock" },
      77,
      "tok-X",
    );
    persistNativeTerminalPgid("legacy-row", 30_502, registryPath, {
      pid: 4_242_902,
      startTime: 52,
      socketPath: "/sockets/mine.sock",
    });
    const reap = vi.fn(async (sessionId: string, pgid: number) => ({
      sessionId,
      status: "reaped" as const,
      pgid,
      elapsedMs: 0,
    }));

    await reconcileDeadHostOrphans({
      registryPath,
      ownerProbe: () => "dead",
      reap,
      log: () => {},
    });

    expect(reap.mock.calls).toStrictEqual([
      ["tokened-row", 30_501, "SIGKILL", { groupToken: "tok-X" }],
      ["legacy-row", 30_502, "SIGKILL"],
    ]);
  });

  it("RECONCILE_DOES_NOT_CLAIM_A_PROVEN_DEAD_OWNER_WHEN_THE_OWNER_PROBE_FAILED", async () => {
    // `reap-failed` covers every per-entry failure, including one taken BEFORE
    // the owner's death was established. The row must still block its socket —
    // nothing was proven about its group either — but the verdict must not
    // assert a death nobody proved.
    persistNativeTerminalPgid("probe-throws-row", 30_501, registryPath, {
      pid: 4_242_901,
      startTime: 51,
      socketPath: "/sockets/mine.sock",
    });
    const reap = vi.fn();

    const summary = await reconcileDeadHostOrphans({
      registryPath,
      ownerProbe: () => {
        throw new Error("owner probe failed: EIO");
      },
      reap: reap as never,
      log: () => {},
    });

    expect(summary).toEqual({
      status: "completed",
      outcomes: [
        {
          sessionId: "probe-throws-row",
          status: "reap-failed",
          ownerPid: 4_242_901,
          ownerSocketPath: "/sockets/mine.sock",
          pgid: 30_501,
          ownerDeathUnproven: true,
          reason: expect.stringMatching(/EIO/),
        },
      ],
    });
    expect(reap).not.toHaveBeenCalled();
    // A failure AFTER the owner was proven dead keeps the plain shape.
    expect(
      (
        await reconcileDeadHostOrphans({
          registryPath,
          ownerProbe: () => "dead",
          reap: async () => {
            throw new Error("reap failed after the owner was proven dead");
          },
          log: () => {},
        })
      ),
    ).toEqual({
      status: "completed",
      outcomes: [
        {
          sessionId: "probe-throws-row",
          status: "reap-failed",
          ownerPid: 4_242_901,
          ownerSocketPath: "/sockets/mine.sock",
          pgid: 30_501,
          reason: expect.stringMatching(/after the owner was proven dead/),
        },
      ],
    });
  });

  it("should never resurrect a lease when an exited session id is reused", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-generation-reincarnation",
      replayBytesPerSession: 32,
      spawner,
      registryPath,
    });
    createSession(host, "alpha");
    const stale = host.acquireController("alpha", "same-controller");
    ptys.get("alpha")!.emitExit({ exitCode: 0 });

    createSession(host, "alpha");
    const current = host.acquireController("alpha", "same-controller");
    expect(current).toMatchObject({
      id: stale.id,
      generation: stale.generation,
      controllerId: stale.controllerId,
      epoch: stale.epoch,
    });
    expect(current.incarnation).not.toBe(stale.incarnation);

    expect(() => host.write(stale, "stale")).toThrow(/stale/i);
    expect(() => host.resize(stale, 100, 30)).toThrow(/stale/i);
    expect(() => host.releaseController(stale)).toThrow(/stale/i);
    expect(() => host.stop(stale, "SIGKILL")).toThrow(/stale/i);
    expect(ptys.get("alpha")!.write).not.toHaveBeenCalled();
    expect(ptys.get("alpha")!.resize).not.toHaveBeenCalled();
    expect(ptys.get("alpha")!.kill).not.toHaveBeenCalled();

    host.write(current, "current");
    expect(ptys.get("alpha")!.write).toHaveBeenCalledWith("current");
  });

  it("LH-04 preserves dimensions and holder on rejected resizes, clears holder on exit and resets lastLocalSize on recreation", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-generation-lh04-errors",
      replayBytesPerSession: 64,
      spawner,
      registryPath,
    });
    const first = host.create({
      id: "alpha",
      command: "alpha",
      args: [],
      cwd: "/workspace/alpha",
      env: {},
      cols: 90,
      rows: 30,
    });
    const lease = host.acquireController("alpha", "human-owner", "human");
    host.resize(lease, 110, 36);
    const established = host.state("alpha");
    expect(established.cols).toBe(110);
    expect(established.rows).toBe(36);
    expect(established.lastLocalSize).toEqual({ cols: 110, rows: 36 });
    expect(established.holderKind).toBe("human");

    // 1. Invalid dimensions keep both pairs, provenance and epoch unchanged.
    for (const [cols, rows] of [[0, 36], [110, -1], [110.5, 36]] as const) {
      expect(() => host.resize(lease, cols, rows)).toThrow(/positive safe integers/i);
      const afterInvalid = host.state("alpha");
      expect(afterInvalid.cols).toBe(110);
      expect(afterInvalid.rows).toBe(36);
      expect(afterInvalid.lastLocalSize).toEqual({ cols: 110, rows: 36 });
      expect(afterInvalid.holderKind).toBe("human");
      expect(afterInvalid.controllerEpoch).toBe(established.controllerEpoch);
      expect(afterInvalid.controller?.controllerId).toBe(established.controller?.controllerId);
    }

    // 2. Stale lease keeps both pairs, provenance and epoch unchanged.
    const staleLease = { ...lease, epoch: lease.epoch - 1 };
    expect(() => host.resize(staleLease, 130, 44)).toThrow(/stale terminal controller lease/i);
    const afterStale = host.state("alpha");
    expect(afterStale.cols).toBe(110);
    expect(afterStale.rows).toBe(36);
    expect(afterStale.lastLocalSize).toEqual({ cols: 110, rows: 36 });
    expect(afterStale.holderKind).toBe("human");
    expect(afterStale.controllerEpoch).toBe(established.controllerEpoch);
    expect(afterStale.controller?.controllerId).toBe(established.controller?.controllerId);

    // 3. Throwing StubPty.resize keeps confirmed sizes, provenance and epoch unchanged.
    ptys.get("alpha")!.resize.mockImplementationOnce(() => {
      throw new Error("ioctl TIOCSWINSZ failed");
    });
    expect(() => host.resize(lease, 140, 48)).toThrow(/ioctl TIOCSWINSZ failed/);
    const afterThrow = host.state("alpha");
    expect(afterThrow.cols).toBe(110);
    expect(afterThrow.rows).toBe(36);
    expect(afterThrow.lastLocalSize).toEqual({ cols: 110, rows: 36 });
    expect(afterThrow.holderKind).toBe("human");
    expect(afterThrow.controllerEpoch).toBe(established.controllerEpoch);
    expect(afterThrow.controller?.controllerId).toBe(established.controller?.controllerId);

    // 4. PTY exit clears the holder while keeping confirmed sizes.
    ptys.get("alpha")!.emitExit({ exitCode: 0 });
    const afterExit = host.state("alpha");
    expect(afterExit.status).toBe("exited");
    expect(afterExit.controlled).toBe(false);
    expect(afterExit.holderKind).toBe("none");
    expect(afterExit.controller).toBeNull();
    expect(afterExit.cols).toBe(110);
    expect(afterExit.rows).toBe(36);
    expect(afterExit.lastLocalSize).toEqual({ cols: 110, rows: 36 });

    // 5. Recreating the same name with another size creates a new incarnation and resets lastLocalSize to null.
    const recreated = host.create({
      id: "alpha",
      command: "alpha",
      args: [],
      cwd: "/workspace/alpha",
      env: {},
      cols: 100,
      rows: 28,
    });
    expect(recreated.incarnation).not.toBe(first.incarnation);
    expect(recreated.cols).toBe(100);
    expect(recreated.rows).toBe(28);
    expect(recreated.lastLocalSize).toBeNull();
    expect(recreated.holderKind).toBe("none");
    expect(recreated.controller).toBeNull();
  });

  it("answers ESC[6n immediately with synthetic 1;1R unless controller has terminalResponder: true", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-dsr-default-false",
      replayBytesPerSession: 4096,
      spawner,
      registryPath,
    });
    createSession(host, "dsr-default");
    const pty = ptys.get("dsr-default")!;

    // No controller -> immediate synthetic reply
    pty.emitData("\x1b[6n");
    expect(pty.write).toHaveBeenCalledTimes(1);
    expect(pty.write).toHaveBeenLastCalledWith("\x1b[1;1R");

    // Controller without terminalResponder -> still immediate synthetic reply
    const lease = host.acquireController("dsr-default", "c-default", "human");
    expect(lease.responderFromSeq).toBeUndefined();
    pty.emitData("\x1b[6n");
    expect(pty.write).toHaveBeenCalledTimes(2);
    expect(pty.write).toHaveBeenLastCalledWith("\x1b[1;1R");
  });

  it("queues FIFO ESC[6n when terminalResponder is true and pops 1-to-1 on split real CPR replies", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-dsr-live-cpr",
      replayBytesPerSession: 4096,
      spawner,
      registryPath,
    });
    createSession(host, "dsr-live");
    const pty = ptys.get("dsr-live")!;
    pty.emitData("pre-attach-banner");
    const preSeq = host.state("dsr-live").latestSeq;

    const lease = host.acquireController("dsr-live", "c-tty", "human", {
      terminalResponder: true,
    });
    expect(lease.responderFromSeq).toBe(preSeq);

    // Two DSR queries emitted while live responder owns session -> NO synthetic 1;1R
    pty.emitData("\x1b[4;2H\x1b[6n");
    pty.emitData("\x1b[9;15H\x1b[6n");
    expect(pty.write).not.toHaveBeenCalled();

    // First CPR split across two write() chunks
    host.write(lease, "\x1b[4;");
    host.write(lease, "2R");
    // Second CPR whole
    host.write(lease, "\x1b[9;15R");
    expect(pty.write.mock.calls.map((c) => c[0]).join("")).toBe("\x1b[4;2R\x1b[9;15R");
    expect(pty.write).not.toHaveBeenCalledWith("\x1b[1;1R");
  });

  it("resolves pending DSR after DSR_FALLBACK_CONTROLLER_READS controller reads and adaptive-mutes silent clients", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-dsr-poll-mute",
      replayBytesPerSession: 4096,
      spawner,
      registryPath,
    });
    createSession(host, "dsr-mute");
    const pty = ptys.get("dsr-mute")!;
    const lease = host.acquireController("dsr-mute", "c-mute", "human", {
      terminalResponder: true,
    });

    pty.emitData("\x1b[6n");
    expect(pty.write).not.toHaveBeenCalled();

    // Deliver chunk 1 to controller (seq = 1). Observer reads must not advance poll counter.
    const r1 = host.readOutput("dsr-mute", 0, lease);
    expect(r1.latestSeq).toBe(1);
    expect(pty.write).not.toHaveBeenCalled();

    // Unowned / observer reads do NOT advance controller fallback counter
    for (let i = 0; i < 5; i++) {
      host.readOutput("dsr-mute", 1);
    }
    expect(pty.write).not.toHaveBeenCalled();

    // Post-delivery controller reads 1..(DSR_FALLBACK_CONTROLLER_READS - 1) do not yet trigger fallback
    for (let i = 1; i < DSR_FALLBACK_CONTROLLER_READS; i++) {
      host.readOutput("dsr-mute", 1, lease);
      expect(pty.write).not.toHaveBeenCalled();
    }
    // Read #DSR_FALLBACK_CONTROLLER_READS after delivery triggers fallback
    host.readOutput("dsr-mute", 1, lease);
    expect(pty.write).toHaveBeenCalledTimes(1);
    expect(pty.write).toHaveBeenCalledWith("\x1b[1;1R");

    // Adaptive mute: controller never replied with real CPR (controllerCprRepliesSeen === 0),
    // so subsequent ESC[6n resolves immediately without waiting 3 reads or timeout.
    pty.emitData("\x1b[6n");
    expect(pty.write).toHaveBeenCalledTimes(2);
    expect(pty.write).toHaveBeenLastCalledWith("\x1b[1;1R");

    // Bounded late CPR swallow: both fallback (1) and muted (1) queries add to swallow count;
    // the first late CPR is absorbed (count -> 1), then normal input clears swallow count.
    host.write(lease, "\x1b[1;2R");
    expect(pty.write).toHaveBeenCalledTimes(2);
    host.write(lease, "a\x1b[3;4R");
    expect(pty.write).toHaveBeenCalledTimes(3);
    expect(pty.write).toHaveBeenLastCalledWith("a\x1b[3;4R");
  });

  it("B-2: lifts controllerResponderMuted on late absorbed CPR, counts muted synthetic CPRs up to 64, and unmutes on redundant setControllerTerminalResponder(true)", () => {
    const { spawner, ptys } = stubSpawner();
    const host = new NativeTerminalHost({
      generation: "host-dsr-b2",
      replayBytesPerSession: 4096,
      spawner,
      registryPath,
    });
    createSession(host, "dsr-b2");
    const pty = ptys.get("dsr-b2")!;
    const lease = host.acquireController("dsr-b2", "c-b2", "human", {
      terminalResponder: true,
    });

    // 1. Trigger read-count fallback -> host writes synthetic 1;1R and mutes responder
    pty.emitData("\x1b[6n");
    const delivered = host.readOutput("dsr-b2", 0, lease);
    for (let i = 0; i < DSR_FALLBACK_CONTROLLER_READS; i++) {
      host.readOutput("dsr-b2", delivered.latestSeq, lease);
    }
    expect(pty.write).toHaveBeenCalledTimes(1);
    expect(pty.write).toHaveBeenLastCalledWith("\x1b[1;1R");

    // 2. While muted, additional ESC[6n] resolves synthetically AND increments lateCprSwallowCount
    pty.emitData("\x1b[6n");
    expect(pty.write).toHaveBeenCalledTimes(2);
    expect(pty.write).toHaveBeenLastCalledWith("\x1b[1;1R");

    // Both late real CPRs are absorbed without forwarding to child, and lift controllerResponderMuted
    host.write(lease, "\x1b[4;2R");
    host.write(lease, "\x1b[4;3R");
    expect(pty.write).toHaveBeenCalledTimes(2);

    // 3. New ESC[6n] must now wait for the client (NOT emit synthetic 1;1R), so child gets exactly 1 CPR
    pty.emitData("\x1b[6n");
    expect(pty.write).toHaveBeenCalledTimes(2);
    host.write(lease, "\x1b[7;3R");
    expect(pty.write).toHaveBeenCalledTimes(3);
    expect(pty.write).toHaveBeenLastCalledWith("\x1b[7;3R");

    // 4. Separate session: muted synthetic count is bounded at 64 (MAX_PENDING_DSR)
    createSession(host, "dsr-b2-cap");
    const capPty = ptys.get("dsr-b2-cap")!;
    const capLease = host.acquireController("dsr-b2-cap", "c-b2-cap", "human", {
      terminalResponder: true,
    });
    capPty.emitData("\x1b[6n");
    const capDel = host.readOutput("dsr-b2-cap", 0, capLease);
    for (let i = 0; i < DSR_FALLBACK_CONTROLLER_READS; i++) {
      host.readOutput("dsr-b2-cap", capDel.latestSeq, capLease);
    }
    for (let i = 0; i < MAX_PENDING_DSR + 10; i++) {
      capPty.emitData("\x1b[6n");
    }
    const writesBeforeLate = capPty.write.mock.calls.length;
    for (let i = 0; i < MAX_PENDING_DSR; i++) {
      host.write(capLease, `\x1b[1;${i + 2}R`);
    }
    expect(capPty.write).toHaveBeenCalledTimes(writesBeforeLate);
    // The 65th unrequested CPR passes through because lateCprSwallowCount was capped at 64
    host.write(capLease, "\x1b[1;99R");
    expect(capPty.write).toHaveBeenCalledTimes(writesBeforeLate + 1);
    expect(capPty.write).toHaveBeenLastCalledWith("\x1b[1;99R");

    // 5. setControllerTerminalResponder(lease, true) lifts mute lock even if flag stayed true
    createSession(host, "dsr-b2-re");
    const rePty = ptys.get("dsr-b2-re")!;
    const reLease = host.acquireController("dsr-b2-re", "c-b2-re", "human", {
      terminalResponder: true,
    });
    rePty.emitData("\x1b[6n");
    const reDel = host.readOutput("dsr-b2-re", 0, reLease);
    for (let i = 0; i < DSR_FALLBACK_CONTROLLER_READS; i++) {
      host.readOutput("dsr-b2-re", reDel.latestSeq, reLease);
    }
    expect(rePty.write).toHaveBeenCalledTimes(1);
    host.setControllerTerminalResponder(reLease, true);
    rePty.emitData("\x1b[6n");
    expect(rePty.write).toHaveBeenCalledTimes(1);
    host.write(reLease, "\x1b[8;4R");
    expect(rePty.write).toHaveBeenCalledTimes(2);
    expect(rePty.write).toHaveBeenLastCalledWith("\x1b[8;4R");
  });

  it("falls back via secondary DSR_FROZEN_CLIENT_TIMEOUT_MS timer with fake timers and clears on exit/stop/respawn", async () => {
    vi.useFakeTimers();
    try {
      const { spawner, ptys } = stubSpawner();
      const host = new NativeTerminalHost({
        generation: "host-dsr-timer",
        replayBytesPerSession: 4096,
        spawner,
        registryPath,
      });
      createSession(host, "dsr-timer");
      const pty = ptys.get("dsr-timer")!;
      const lease = host.acquireController("dsr-timer", "c-frozen", "human", {
        terminalResponder: true,
      });

      // Establish healthy CPR first so timeout won't permanently mute later valid queries
      pty.emitData("\x1b[6n");
      host.write(lease, "\x1b[2;3R");

      // Next query freezes without polling or replying
      pty.emitData("\x1b[6n");
      vi.advanceTimersByTime(DSR_FROZEN_CLIENT_TIMEOUT_MS - 1);
      expect(pty.write).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      expect(pty.write).toHaveBeenCalledTimes(2);
      expect(pty.write).toHaveBeenLastCalledWith("\x1b[1;1R");

      // Non-CPR byte resets lateCprSwallowCount (NB-4), and session remained unmuted
      host.write(lease, "k");
      pty.emitData("\x1b[6n");
      expect(pty.write).toHaveBeenCalledTimes(3); // just "k", still waiting for live CPR

      // Release controller immediately flushes queued DSR
      host.releaseController(lease);
      expect(pty.write).toHaveBeenCalledTimes(4);
      expect(pty.write).toHaveBeenLastCalledWith("\x1b[1;1R");

      // Promote -> queue -> demote flushes; queue -> stop/exit/respawn clears without writing
      const lease2 = host.acquireController("dsr-timer", "c-demote", "human");
      const promo = host.setControllerTerminalResponder(lease2, true);
      expect(promo?.responderFromSeq).toBe(host.state("dsr-timer").latestSeq);
      pty.emitData("\x1b[6n");
      expect(pty.write).toHaveBeenCalledTimes(4);
      host.setControllerTerminalResponder(lease2, false);
      expect(pty.write).toHaveBeenCalledTimes(5);
      expect(pty.write).toHaveBeenLastCalledWith("\x1b[1;1R");

      // Exit clears pending DSR without writing
      host.setControllerTerminalResponder(lease2, true);
      pty.emitData("\x1b[6n");
      pty.emitExit({ exitCode: 0 });
      vi.advanceTimersByTime(DSR_FROZEN_CLIENT_TIMEOUT_MS + 100);
      expect(pty.write).toHaveBeenCalledTimes(5);

      // Enforcing MAX_PENDING_DSR cap flushes oldest FIFO
      createSession(host, "dsr-cap");
      const capPty = ptys.get("dsr-cap")!;
      const capLease = host.acquireController("dsr-cap", "c-cap", "human", {
        terminalResponder: true,
      });
      capPty.emitData("\x1b[6n");
      host.write(capLease, "\x1b[1;1R");
      for (let i = 0; i < MAX_PENDING_DSR + 2; i++) {
        capPty.emitData("\x1b[6n");
      }
      expect(capPty.write).toHaveBeenCalledTimes(3);
      host.stop(capLease, "SIGTERM");
      vi.advanceTimersByTime(DSR_FROZEN_CLIENT_TIMEOUT_MS + 100);
      expect(capPty.write).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
