import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  NativeTerminalControllerLease,
  NativeTerminalReplay,
  NativeTerminalSessionState,
} from "./host.js";
import {
  NativeTerminalRequestTimeoutError,
  type NativeTerminalClient,
} from "./client.js";
import {
  NATIVE_TERMINAL_INTERACTIVE_READ_TIMEOUT_MS,
} from "./protocol.js";
import { runAttach, sessionExitCrashEntry, type NativeTerminalAttachRuntime } from "./op.js";
import { readCrashLog, resolveCrashLogPath } from "../crash-log.js";
import { TerminalModeTracker } from "@sentropic/cluster-mesh/workstation/terminal";
import { NATIVE_TERMINAL_RESET_MARKER } from "@sentropic/cluster-mesh/workstation/terminal";

class FakeInput extends EventEmitter {
  readonly isTTY = false;
  readonly resume = vi.fn();
  readonly pause = vi.fn();
  readonly setRawMode = vi.fn();
}

class FakeOutput {
  readonly columns = 120;
  readonly rows = 40;
  readonly chunks: string[] = [];

  write(chunk: string): boolean {
    this.chunks.push(String(chunk));
    return true;
  }
}

type AttachClient = Pick<
  NativeTerminalClient,
  | "readOutput"
  | "state"
  | "acquireController"
  | "releaseController"
  | "write"
  | "resize"
  | "close"
>;

function running(controlled = false): NativeTerminalSessionState {
  return {
    id: "h2a-alpha",
    pid: 4242,
    status: "running",
    exit: null,
    generation: "generation-1",
    incarnation: 1,
    controllerEpoch: controlled ? 1 : 0,
    controlled,
  };
}

function exited(): NativeTerminalSessionState {
  return {
    ...running(false),
    status: "exited",
    exit: { exitCode: 0 },
  };
}

function replay(seq: number, data: string): NativeTerminalReplay {
  return {
    id: "h2a-alpha",
    earliestSeq: seq,
    latestSeq: seq,
    truncated: false,
    chunks: [{ seq, data }],
  };
}

describe("native terminal attach recovery", () => {
  let root = "";
  let previousStateHome: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "h2a-attach-recovery-"));
    previousStateHome = process.env["XDG_STATE_HOME"];
    process.env["XDG_STATE_HOME"] = join(root, "state");
  });

  afterEach(() => {
    if (previousStateHome === undefined) delete process.env["XDG_STATE_HOME"];
    else process.env["XDG_STATE_HOME"] = previousStateHome;
    rmSync(root, { recursive: true, force: true });
  });

  function attachRows() {
    return readCrashLog("attach", resolveCrashLogPath("attach", { XDG_STATE_HOME: join(root, "state") }));
  }

  it("should consume wrapper reset requests even when attached to an older verbatim host", async () => {
    const stdout = new FakeOutput();
    let now = 0;
    let seq = 0;
    const chunks = ["\x1b[?1004h", NATIVE_TERMINAL_RESET_MARKER.slice(0, 5),
      NATIVE_TERMINAL_RESET_MARKER.slice(5) + "prompt"];
    const lease = { role: "controller", id: "h2a-alpha", generation: running().generation, incarnation: running().incarnation, controllerId: "test", epoch: 1 } as const;
    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() { const data = chunks[seq++] ?? ""; return replay(seq, data); },
      async state() { return now >= 1000 ? exited() : running(); },
      async write() {}, async resize() {}, close() {},
    };
    await runAttach("h2a-alpha", {
      connect: async () => client,
      stdin: new FakeInput() as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => now,
      delay: async (ms) => { now += ms; },
      onResize() {}, offResize() {},
    });
    expect(stdout.chunks.join("")).toBe("\x1b[?1004h\x1b[?1004lprompt");
  });
  it("paces sustained output instead of spinning local read-output RPCs", async () => {
    const stdin = new FakeInput();
    const stdout = new FakeOutput();
    let now = 0;
    let reads = 0;
    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: "generation-1",
      incarnation: 1,
      controllerId: "paced-controller",
      epoch: 1,
    };
    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        reads += 1;
        return replay(reads, `chunk-${reads}`);
      },
      async state() { return now >= 1_000 ? exited() : running(true); },
      async write() {},
      async resize() {},
      close() {},
    };
    const runtime: NativeTerminalAttachRuntime = {
      connect: async () => client,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => now,
      delay: async (ms) => { now += ms; },
      onResize: () => {},
      offResize: () => {},
    };

    await expect(runAttach("h2a-alpha", runtime)).resolves.toBe(0);

    // At 100ms per non-empty replay, one second of sustained output is bounded
    // to ten read RPCs plus the periodic state check, rather than a tight spin.
    expect(reads).toBe(10);
    expect(now).toBe(1_000);
  });

  it.each([
    [
      "read timeout",
      () =>
        new NativeTerminalRequestTimeoutError(
          "read-output",
          NATIVE_TERMINAL_INTERACTIVE_READ_TIMEOUT_MS,
        ),
    ],
    ["socket close", () => new Error("terminal host connection closed")],
  ])(
    "reconnects after %s without killing the PTY or overlapping controllers",
    async (_label, failure) => {
      const stdin = new FakeInput();
      const stdout = new FakeOutput();
      let now = 0;
      let connections = 0;
      let controllers = 0;
      let maxControllers = 0;
      let rejectFirstWrite: ((error: Error) => void) | undefined;
      const reads: Array<{ connection: number; afterSeq: number; timeoutMs?: number }> = [];
      const writes: Array<{ connection: number; data: string }> = [];

      const notices: string[] = [];
      const connect = async (): Promise<AttachClient> => {
        expect(notices).toHaveLength(1);
        connections += 1;
        const connection = connections;
        let closed = false;
        let leased = false;
        let readCount = 0;
        let stateCount = 0;
        const lease: NativeTerminalControllerLease = {
          role: "controller",
          id: "h2a-alpha",
          generation: "generation-1",
          incarnation: 1,
          controllerId: `controller-${connection}`,
          epoch: connection,
        };

        return {
          async acquireController() {
            expect(controllers).toBe(0);
            leased = true;
            controllers += 1;
            maxControllers = Math.max(maxControllers, controllers);
            if (connection === 2) {
              // Keystrokes received while the new controller is being acquired
              // must be held and delivered after recovery, never dropped.
              stdin.emit("data", Buffer.from("continued-input"));
            }
            return lease;
          },
          async releaseController() {
            if (leased) {
              leased = false;
              controllers -= 1;
            }
            return { controlled: false, controllerEpoch: connection };
          },
          async readOutput(_id, afterSeq, timeoutMs) {
            readCount += 1;
            reads.push({ connection, afterSeq, timeoutMs });
            if (connection === 1 && readCount === 1) {
              queueMicrotask(() => stdin.emit("data", Buffer.from("uncertain-input")));
              return replay(1, "\x1b[?1004h\x1b[>1ufirst-output");
            }
            if (connection === 1) throw failure();
            if (readCount === 1) {
              // Settle the old socket's in-flight write only after connection 2
              // owns the controller. Its stale failure must not close the new
              // connection or replay the ambiguous chunk.
              rejectFirstWrite?.(new Error("old socket write response lost"));
              await Promise.resolve();
              return replay(2, "second-output");
            }
            return {
              id: "h2a-alpha",
              earliestSeq: 2,
              latestSeq: 2,
              truncated: false,
              chunks: [],
            };
          },
          async state() {
            stateCount += 1;
            // First state read validates the newly-connected session. The
            // periodic state read ends the deterministic scenario.
            return connection === 2 && stateCount > 1 ? exited() : running(leased);
          },
          write(_lease, data) {
            writes.push({ connection, data });
            if (connection === 1) {
              return new Promise<void>((_resolve, reject) => {
                rejectFirstWrite = reject;
              });
            }
            return Promise.resolve();
          },
          async resize() {},
          close() {
            if (closed) return;
            closed = true;
            if (leased) {
              leased = false;
              controllers -= 1;
            }
          },
        } as AttachClient;
      };

      const runtime: NativeTerminalAttachRuntime = {
        connect,
        stderr: { write: (line: string) => notices.push(line) },
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => now,
        delay: async (ms) => {
          now += ms;
        },
        onResize: () => {},
        offResize: () => {},
      };

      await expect(runAttach("h2a-alpha", runtime)).resolves.toBe(0);

      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatch(/writable.*inbox.*\/h2a receive/i);
      expect(stdout.chunks.join("")).not.toContain("/h2a receive");
      expect(writes.every(({ data }) => !data.includes("/h2a receive"))).toBe(true);
      expect(connections).toBe(2);
      expect(maxControllers).toBe(1);
      expect(controllers).toBe(0);
      expect(reads[0]).toEqual({
        connection: 1,
        afterSeq: 0,
        timeoutMs: NATIVE_TERMINAL_INTERACTIVE_READ_TIMEOUT_MS,
      });
      expect(reads.find((read) => read.connection === 2)).toMatchObject({
        afterSeq: 1,
        timeoutMs: NATIVE_TERMINAL_INTERACTIVE_READ_TIMEOUT_MS,
      });
      expect(writes).toContainEqual({ connection: 1, data: "uncertain-input" });
      expect(writes).toContainEqual({ connection: 2, data: "continued-input" });
      expect(stdout.chunks.join("")).toContain("first-output");
      expect(stdout.chunks.join("")).toContain("second-output");
      const reset = "\x1b[<1u\x1b[?1004l";
      const output = stdout.chunks.join("");
      expect(output).not.toMatch(/\[h2a\]|reconnecting|reconnected|input delivery became uncertain/i);
      expect(output).toBe(`\x1b[?1004h\x1b[>1ufirst-outputsecond-output${reset}`);
      expect(output.split(reset)).toHaveLength(2); // final exit only; no mode reset/resume on fast reconnect
      expect(output.endsWith(reset)).toBe(true);
      const terminal = new TerminalModeTracker();
      terminal.feed(output);
      expect(terminal.resetSequence()).toBe("");
      const rows = attachRows();
      expect(rows).toContainEqual(
        expect.objectContaining({
          event: "reconnect",
          sessionId: "h2a-alpha",
          durationMs: expect.any(Number),
          detail: expect.stringMatching(/\d+ms/),
        }),
      );
      expect(rows).toContainEqual(
        expect.objectContaining({
          event: "refusal",
          sessionId: "h2a-alpha",
          reason: "input-delivery-uncertain",
        }),
      );
      // At idle, the adaptive delay keeps this scenario to a handful of RPCs,
      // rather than the old read+state every 40ms (~50 RPC/s).
      expect(reads.filter((read) => read.connection === 2).length).toBeLessThan(8);
    },
  );

  it.each(["before state", "before acquire"])("discards reconnect input when the session is replaced %s", async (when) => {
    const stdin = new FakeInput();
    const original = running();
    const replacement = { ...original, incarnation: "replacement" };
    const acquire = vi.fn(async () => ({
      role: "controller" as const, id: original.id, generation: replacement.generation,
      incarnation: replacement.incarnation, controllerId: "attach", epoch: 1,
    }));
    const release = vi.fn(async () => ({ ...replacement, controlled: false, controllerEpoch: 2 }));
    const write = vi.fn(async () => {});
    const successor: AttachClient = {
      state: async () => when === "before state" ? replacement : original,
      acquireController: acquire,
      releaseController: release,
      readOutput: async () => {
        stdin.emit("data", Buffer.from([0x1c]));
        return replay(1, "");
      },
      write, resize: async () => {}, close: vi.fn(),
    };
    const connect = vi.fn()
      .mockResolvedValueOnce({
        ...successor,
        state: async () => original,
        acquireController: async () => ({ ...await acquire(), incarnation: original.incarnation }),
        readOutput: async () => { throw new Error("connection lost"); },
      })
      .mockImplementationOnce(async () => {
        acquire.mockClear();
        stdin.emit("data", Buffer.from("keys for the original session"));
        return successor;
      });
    const code = await runAttach(original.id, {
      connect, stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: new FakeOutput() as unknown as NodeJS.WriteStream,
      now: () => 0, delay: async () => {}, onResize: () => {}, offResize: () => {},
    }, { statusBar: false, rightPanel: false });
    expect(code).toBe(1);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();
    expect(acquire).toHaveBeenCalledTimes(when === "before state" ? 0 : 1);
    expect(release).toHaveBeenCalledTimes(when === "before state" ? 0 : 1);
  });

  it("keeps the socket alive and stdout clean when the host stalls 6s on state while readOutput is healthy", async () => {
    const stdin = new FakeInput();
    const stdout = new FakeOutput();
    let now = 0;
    let connections = 0;
    let closeCalls = 0;
    let readCount = 0;
    let stateCalls = 0;
    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: "generation-1",
      incarnation: 1 as unknown as string,
      controllerId: "stall-controller",
      epoch: 1,
    };

    const client: AttachClient = {
      async acquireController() {
        return lease;
      },
      async releaseController() {
        return { id: "h2a-alpha", generation: "generation-1", incarnation: 1 as unknown as string, controllerEpoch: 1 };
      },
      async readOutput() {
        readCount += 1;
        if (readCount === 1) {
          // Simulate output before the stall; advance past the 1s state poll window.
          now += 900;
          return replay(1, "\x1b[?1004hbefore-stall");
        }
        if (readCount === 2) {
          return replay(2, "-after-6s-stall");
        }
        now += 2_000;
        return {
          ...replay(2, ""),
          chunks: [],
        };
      },
      async state() {
        stateCalls += 1;
        if (stateCalls === 1) {
          return running(true);
        }
        if (stateCalls === 2) {
          // Single-threaded host stalls 6s (> 5s RPC timeout) during state probe.
          now += 6_000;
          throw new NativeTerminalRequestTimeoutError("state", 5_000);
        }
        if (stateCalls === 3) {
          return running(true);
        }
        return exited();
      },
      async write() {},
      async resize() {},
      close() {
        closeCalls += 1;
      },
    };

    const runtime: NativeTerminalAttachRuntime = {
      connect: async () => {
        connections += 1;
        return client;
      },
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => now,
      delay: async (ms) => {
        now += ms;
      },
      onResize: () => {},
      offResize: () => {},
    };

    await expect(runAttach("h2a-alpha", runtime)).resolves.toBe(0);

    expect(connections).toBe(1);
    expect(closeCalls).toBe(1); // closed only in finally on session exit
    expect(stdout.chunks.join("")).toBe("\x1b[?1004hbefore-stall-after-6s-stall\x1b[?1004l");
    expect(stdout.chunks.join("")).not.toMatch(/\[h2a\]|interrupted|reconnected/i);
    expect(attachRows().filter((row) => row.event === "reconnect")).toHaveLength(0);
  });

  it("uses state merged into readOutput and survives a 6s host stall without polling state separately", async () => {
    const stdin = new FakeInput();
    const stdout = new FakeOutput();
    let now = 0;
    let connections = 0;
    let stateCalls = 0;
    let readCount = 0;
    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: "generation-1",
      incarnation: 1 as unknown as string,
      controllerId: "merged-state-controller",
      epoch: 1,
    };

    const client: AttachClient = {
      async acquireController() {
        return lease;
      },
      async releaseController() {
        return { id: "h2a-alpha", generation: "generation-1", incarnation: "incarnation-1", controllerEpoch: 1 };
      },
      async readOutput() {
        readCount += 1;
        if (readCount === 1) {
          // Host stalls 6s (< 30s interactive read timeout) while serving readOutput.
          now += 6_000;
          return {
            ...replay(1, "\x1b[?1004hlive-across-6s-stall"),
            state: running(true),
          };
        }
        return {
          ...replay(1, ""),
          chunks: [],
          state: exited(),
        };
      },
      async state() {
        stateCalls += 1;
        if (stateCalls === 2) {
          throw new NativeTerminalRequestTimeoutError("state", 5_000);
        }
        return stateCalls >= 3 ? exited() : running(false);
      },
      async write() {},
      async resize() {},
      close() {},
    };

    const runtime: NativeTerminalAttachRuntime = {
      connect: async () => {
        connections += 1;
        return client;
      },
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => now,
      delay: async (ms) => {
        now += ms;
      },
      onResize: () => {},
      offResize: () => {},
    };

    await expect(runAttach("h2a-alpha", runtime)).resolves.toBe(0);

    expect(connections).toBe(1);
    expect(stateCalls).toBe(1); // initial connectAndAcquire only
    expect(stdout.chunks.join("")).toBe("\x1b[?1004hlive-across-6s-stall\x1b[?1004l");
  });

  it("reconnects and fails as today on a truly dead host, silently on stdout and logged in attach.log", async () => {
    const stdin = new FakeInput();
    const stdout = new FakeOutput();
    let now = 0;
    let connections = 0;
    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: "generation-1",
      incarnation: running().incarnation,
      controllerId: "dead-host-controller",
      epoch: 1,
    };

    const runtime: NativeTerminalAttachRuntime = {
      connect: async () => {
        connections += 1;
        if (connections === 2) {
          now += 150;
          throw new Error("socket not ready yet");
        }
        if (connections >= 3) {
          throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        }
        let readCount = 0;
        return {
          async acquireController() {
            return lease;
          },
          async releaseController() {
            return { id: "h2a-alpha", generation: "generation-1", incarnation: "incarnation-1", controllerEpoch: 1 };
          },
          async readOutput() {
            readCount += 1;
            if (readCount === 1) {
              return replay(1, "\x1b[?1004houtput-before-crash");
            }
            throw new Error("terminal host connection closed");
          },
          async state() {
            return running(true);
          },
          async write() {},
          async resize() {},
          close() {},
        };
      },
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => now,
      delay: async (ms) => {
        now += ms;
      },
      onResize: () => {},
      offResize: () => {},
    };

    await expect(runAttach("h2a-alpha", runtime)).resolves.toBe(1);

    expect(connections).toBe(3);
    expect(stdout.chunks.join("")).toBe("\x1b[?1004houtput-before-crash\x1b[?1004l");
    expect(stdout.chunks.join("")).not.toMatch(/\[h2a\]|interrupted|reconnected|no longer available/i);
    const rows = attachRows();
    expect(rows).toContainEqual(
      expect.objectContaining({
        event: "sessionExit",
        sessionId: "h2a-alpha",
        reason: "definitive-absence",
        durationMs: 250,
        detail: expect.stringMatching(/250ms/),
      }),
    );
  });
});

describe("session exit crash records (revcrashlog constat 2)", () => {
  let root = "";
  let previousStateHome: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "h2a-sessionexit-"));
    previousStateHome = process.env["XDG_STATE_HOME"];
    process.env["XDG_STATE_HOME"] = join(root, "state");
  });

  afterEach(() => {
    if (previousStateHome === undefined) delete process.env["XDG_STATE_HOME"];
    else process.env["XDG_STATE_HOME"] = previousStateHome;
    rmSync(root, { recursive: true, force: true });
  });

  function attachRows() {
    return readCrashLog("attach", resolveCrashLogPath("attach", { XDG_STATE_HOME: join(root, "state") }));
  }

  it("maps a natural exit to its real code with no signal", () => {
    const entry = sessionExitCrashEntry(
      { exit: { exitCode: 3 }, stopSignal: null },
      { sessionId: "h2a-x" },
    );
    expect(entry).toMatchObject({ event: "sessionExit", sessionId: "h2a-x", exitCode: 3 });
    expect("signal" in entry).toBe(false);
  });

  it("maps a killed session to its code and its stop signal", () => {
    const entry = sessionExitCrashEntry(
      { exit: { exitCode: 137, signal: 9 }, stopSignal: "SIGKILL" },
      { sessionId: "h2a-x" },
    );
    expect(entry).toMatchObject({ event: "sessionExit", exitCode: 137, signal: "SIGKILL" });
  });

  it("omits the code (never invents 0) when a stopped session reports none", () => {
    const entry = sessionExitCrashEntry(
      { exit: null, stopSignal: "SIGTERM" },
      { sessionId: "h2a-x" },
    );
    expect(entry).toMatchObject({ event: "sessionExit", signal: "SIGTERM" });
    expect("exitCode" in entry).toBe(false);
  });

  it("names a numeric pty signal on a natural signal exit", () => {
    const entry = sessionExitCrashEntry(
      { exit: { exitCode: 0, signal: 15 }, stopSignal: null },
      { sessionId: "h2a-x" },
    );
    expect(entry).toMatchObject({ event: "sessionExit", exitCode: 0, signal: "SIGTERM" });
  });

  it("logs an already-exited session with its real code and signal", async () => {
    const stopped = {
      ...running(false),
      status: "exited",
      stopSignal: "SIGKILL",
      exit: { exitCode: 137, signal: 9 },
    } as NativeTerminalSessionState;
    const client = {
      async state() { return stopped; },
      async acquireController() { throw new Error("must not acquire an exited session"); },
      async releaseController() {},
      async readOutput() { throw new Error("must not read an exited session"); },
      async write() {}, async resize() {}, close() {},
    };
    const code = await runAttach("h2a-alpha", {
      connect: async () => client as never,
      stdin: new FakeInput() as unknown as NodeJS.ReadStream,
      stdout: new FakeOutput() as unknown as NodeJS.WriteStream,
      now: () => 0,
      delay: async () => {},
      onResize: () => {},
      offResize: () => {},
    });
    expect(code).toBe(137);
    const rows = attachRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: "sessionExit", sessionId: "h2a-alpha", exitCode: 137, signal: "SIGKILL" });
  });

  it("logs a definitive absence with no invented exit code", async () => {
    const { NativeTerminalRemoteError } = await import("./protocol.js");
    const missing = new NativeTerminalRemoteError({ code: "operation-failed", message: "unknown terminal session h2a-gone" });
    const client = {
      async state(): Promise<NativeTerminalSessionState> { throw missing; },
      async acquireController() { throw missing; },
      async releaseController() {},
      async readOutput(): Promise<never> { throw missing; },
      async write() {}, async resize() {}, close() {},
    };
    const stdout = new FakeOutput();
    const code = await runAttach("h2a-gone", {
      connect: async () => client as never,
      stdin: new FakeInput() as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => 0,
      delay: async () => {},
      onResize: () => {},
      offResize: () => {},
    });
    expect(code).toBe(1);
    const rows = attachRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: "sessionExit", sessionId: "h2a-gone", reason: "definitive-absence" });
    expect("exitCode" in rows[0]!).toBe(false);
  });
});

describe("native attach status bar (cran 2)", () => {
  let root = "";
  let previousStateHome: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "h2a-statusbar-"));
    previousStateHome = process.env["XDG_STATE_HOME"];
    process.env["XDG_STATE_HOME"] = join(root, "state");
  });

  afterEach(() => {
    if (previousStateHome === undefined) delete process.env["XDG_STATE_HOME"];
    else process.env["XDG_STATE_HOME"] = previousStateHome;
    rmSync(root, { recursive: true, force: true });
  });

  class FakeTtyOutput extends FakeOutput {
    isTTY = true;
  }

  async function inspectScreen(raw: string, cols: number, rows: number) {
    const { default: xterm } = await import("@xterm/headless");
    const terminal = new xterm.Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
    try {
      await new Promise<void>((resolve) => terminal.write(raw, resolve));
      const buffer = terminal.buffer.active;
      const lines: string[] = [];
      for (let r = 0; r < rows; r++) {
        lines.push(buffer.getLine(buffer.viewportY + r)?.translateToString(false) ?? "");
      }
      const lastLine = buffer.getLine(buffer.viewportY + rows - 1);
      const cell0 = lastLine?.getCell(0);
      const bgRgb = cell0?.isBgRGB() ? cell0.getBgColor() : undefined;
      const bgPalette = cell0?.isBgPalette() ? cell0.getBgColor() : undefined;
      return {
        lines,
        cursorRow: buffer.cursorY + 1,
        cursorCol: buffer.cursorX + 1,
        bgRgb,
        bgPalette,
      };
    } finally {
      terminal.dispose();
    }
  }

  it("sets DECSTBM 1..N-1, resizes child PTY to N-1 rows, draws amber bar on row N, and restores full screen on exit", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const stdin = new FakeInput();
    const stdout = new FakeTtyOutput();
    stdout.columns = 120;
    stdout.rows = 40;
    let now = 0;
    let readCount = 0;
    const resizes: Array<{ cols: number; rows: number }> = [];
    const childWrites: string[] = [];
    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: running().generation,
      incarnation: running().incarnation,
      controllerId: "ctrl-1",
      epoch: 1,
    };

    const registryPath = join(root, "registry.json");
    writeFileSync(
      registryPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: "alpha",
            label: "alpha",
            tmuxSession: "h2a-alpha",
            tool: "claude",
            kind: "local-native",
            cwd: root,
            source: "run",
            sessionClass: "human",
            gatewayMode: "direct",
            gatewayProvenance: "explicit",
            enrolledAt: "2026-11-11T10:00:00.000Z",
            lastSeenAt: "2026-11-11T10:00:00.000Z",
          },
        ],
      }),
    );
    const h2aRoot = join(root, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });

    let streamBeforeExit = "";
    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        readCount += 1;
        if (readCount === 1) return replay(1, "hello from child\r\n");
        if (readCount === 2) {
          streamBeforeExit = stdout.chunks.join("");
          stdin.emit("data", Buffer.from([0x1c])); // detach
        }
        return replay(1, "");
      },
      async state() { return running(true); },
      async write(_l, data) { childWrites.push(data); },
      async resize(_l, cols, rows) { resizes.push({ cols, rows }); },
      close() {},
    };

    const code = await runAttach(
      "h2a-alpha",
      {
        connect: async () => client,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => now,
        delay: async (ms) => { now += ms; },
        onResize: () => {},
        offResize: () => {},
      },
      {
        statusBar: {
          registryPath,
          h2aRoot,
        },
      },
    );

    expect(code).toBe(0);
    expect(resizes[0]).toEqual({ cols: 120, rows: 39 });
    expect(childWrites).toEqual([]);
    expect(streamBeforeExit).toContain("\x1b[1;39r");
    expect(streamBeforeExit).toContain("\x1b[40;1H");

    const activeScreen = await inspectScreen(streamBeforeExit, 120, 40);
    expect(activeScreen.lines[0]?.trimEnd()).toBe("hello from child");
    expect(activeScreen.lines[39]).toContain("claude · h2a-alpha · attached");
    expect(activeScreen.lines[39]).toContain("gw off");
    expect(activeScreen.bgRgb).toBe(0x7c2d12);

    const fullOutput = stdout.chunks.join("");
    // On detach/exit, scroll region is reset (\x1b[r) and row 40 is cleared (\x1b[40;1H\x1b[2K).
    expect(fullOutput).toContain("\x1b[r\x1b[40;1H\x1b[2K");
  });

  it("handles SIGWINCH resize (recomputes DECSTBM, resizes child PTY to N-1, auto-offs under 10 rows)", async () => {
    const stdin = new FakeInput();
    const stdout = new FakeTtyOutput();
    stdout.columns = 100;
    stdout.rows = 30;
    let now = 0;
    let readCount = 0;
    let resizeHandler: (() => void) | undefined;
    const resizes: Array<{ cols: number; rows: number }> = [];
    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: running().generation,
      incarnation: running().incarnation,
      controllerId: "ctrl-1",
      epoch: 1,
    };

    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        readCount += 1;
        if (readCount === 1) {
          stdout.columns = 90;
          stdout.rows = 20;
          resizeHandler?.();
          return replay(1, "step-1\r\n");
        }
        if (readCount === 2) {
          // Shrink below 10 rows -> status bar auto-offs and gives all 8 rows to child PTY
          stdout.columns = 90;
          stdout.rows = 8;
          resizeHandler?.();
          return replay(2, "step-2\r\n");
        }
        if (readCount === 3) {
          // Grow back to 15 rows -> status bar re-activates and gives 14 rows to child PTY
          stdout.columns = 90;
          stdout.rows = 15;
          resizeHandler?.();
          stdin.emit("data", Buffer.from([0x1c]));
        }
        return replay(2, "");
      },
      async state() { return running(true); },
      async write() {},
      async resize(_l, cols, rows) { resizes.push({ cols, rows }); },
      close() {},
    };

    await runAttach("h2a-alpha", {
      connect: async () => client,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => now,
      delay: async (ms) => { now += ms; },
      onResize: (fn) => { resizeHandler = fn; },
      offResize: () => { resizeHandler = undefined; },
    });

    expect(resizes).toEqual([
      { cols: 100, rows: 29 },
      { cols: 90, rows: 19 },
      { cols: 90, rows: 8 },
      { cols: 90, rows: 14 },
    ]);
    const out = stdout.chunks.join("");
    expect(out).toContain("\x1b[1;29r");
    expect(out).toContain("\x1b[1;19r");
    expect(out).toContain("\x1b[1;14r");
  });

  it("respects disable flags (env, config, <10 rows, and non-TTY)", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: running().generation,
      incarnation: running().incarnation,
      controllerId: "ctrl-1",
      epoch: 1,
    };

    const runScenario = async (opts: {
      env?: Record<string, string>;
      configDisabled?: boolean;
      rows?: number;
      tty?: boolean;
    }) => {
      const stdin = new FakeInput();
      const stdout = opts.tty === false ? new FakeOutput() : new FakeTtyOutput();
      stdout.columns = 100;
      stdout.rows = opts.rows ?? 30;
      const resizes: Array<{ cols: number; rows: number }> = [];
      let reads = 0;
      const configHome = join(root, `cfg-${Math.random().toString(36).slice(2)}`);
      if (opts.configDisabled) {
        mkdirSync(join(configHome, ".config", "sentropic", "h2a"), { recursive: true });
        writeFileSync(
          join(configHome, ".config", "sentropic", "h2a", "config.json"),
          JSON.stringify({ statusBar: { enabled: false } }),
        );
      }
      const prevConfigHome = process.env["REMOTE_CLI_CONFIG_HOME"];
      process.env["REMOTE_CLI_CONFIG_HOME"] = configHome;
      try {
        const client: AttachClient = {
          async acquireController() { return lease; },
          async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
          async readOutput() {
            reads += 1;
            if (reads === 1) stdin.emit("data", Buffer.from([0x1c]));
            return replay(1, "plain-output");
          },
          async state() { return running(true); },
          async write() {},
          async resize(_l, cols, rows) { resizes.push({ cols, rows }); },
          close() {},
        };
        await runAttach(
          "h2a-alpha",
          {
            connect: async () => client,
            stdin: stdin as unknown as NodeJS.ReadStream,
            stdout: stdout as unknown as NodeJS.WriteStream,
            now: () => 0,
            delay: async () => {},
            onResize: () => {},
            offResize: () => {},
          },
          {
            statusBar: {
              ...(opts.env ? { env: opts.env } : {}),
            },
          },
        );
        return { resizes, output: stdout.chunks.join("") };
      } finally {
        if (prevConfigHome === undefined) delete process.env["REMOTE_CLI_CONFIG_HOME"];
        else process.env["REMOTE_CLI_CONFIG_HOME"] = prevConfigHome;
      }
    };

    const enabledDefault = await runScenario({});
    expect(enabledDefault.resizes[0]).toEqual({ cols: 100, rows: 29 });
    expect(enabledDefault.output).toContain("\x1b[1;29r");

    const byEnv = await runScenario({ env: { H2A_STATUS_BAR: "0" } });
    expect(byEnv.resizes[0]).toEqual({ cols: 100, rows: 30 });
    expect(byEnv.output).not.toContain("\x1b[1;29r");

    const byConfig = await runScenario({ configDisabled: true });
    expect(byConfig.resizes[0]).toEqual({ cols: 100, rows: 30 });
    expect(byConfig.output).not.toContain("\x1b[1;29r");

    const byShortRows = await runScenario({ rows: 9 });
    expect(byShortRows.resizes[0]).toEqual({ cols: 100, rows: 9 });
    expect(byShortRows.output).not.toContain("\x1b[1;8r");

    const byNonTty = await runScenario({ tty: false });
    expect(byNonTty.resizes[0]).toEqual({ cols: 100, rows: 30 });
    expect(byNonTty.output).not.toContain("\x1b[1;29r");
  });

  it("populates fields from real fixtures (registry, presence/inbox/loops, gateway receipt) and shows link state on reconnect without inventing missing values", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const stdin = new FakeInput();
    const stdout = new FakeTtyOutput();
    stdout.columns = 120;
    stdout.rows = 24;
    let now = 1_760_000_000_000;

    // 1) First check that with no fixtures, no field is invented (all unknown -> '?')
    const emptyRegistryPath = join(root, "missing-registry.json");
    const emptyH2aRoot = join(root, "missing-h2a");
    let unknownScreenLine = "";
    {
      let reads = 0;
      const lease: NativeTerminalControllerLease = {
        role: "controller", id: "h2a-bare", generation: running().generation, incarnation: running().incarnation, controllerId: "c", epoch: 1,
      };
      const client: AttachClient = {
        async acquireController() { return lease; },
        async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
        async readOutput() {
          reads += 1;
          if (reads === 1) {
            const screen = await inspectScreen(stdout.chunks.join(""), 120, 24);
            unknownScreenLine = screen.lines[23] ?? "";
            stdin.emit("data", Buffer.from([0x1c]));
          }
          return replay(1, "");
        },
        async state() { return running(true); },
        async write() {}, async resize() {}, close() {},
      };
      await runAttach(
        "h2a-bare",
        {
          connect: async () => client,
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
          now: () => now,
          delay: async (ms) => { now += ms; },
          onResize: () => {},
          offResize: () => {},
        },
        {
          statusBar: {
            registryPath: emptyRegistryPath,
            h2aRoot: emptyH2aRoot,
          },
        },
      );
    }
    expect(unknownScreenLine).toContain("? · h2a-bare · attached");
    expect(unknownScreenLine).toContain("J? I? L?");
    expect(unknownScreenLine).toContain("role ?");
    expect(unknownScreenLine).toContain("gw ?");
    expect(unknownScreenLine).toContain("deleg ?");

    // 2) Now populate real fixtures: registry + .h2a (presence, instances, subagents, inbox, loops) + gateway receipt
    const registryPath = join(root, "registry.json");
    const h2aRoot = join(root, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    mkdirSync(join(h2aRoot, "registry"), { recursive: true });
    mkdirSync(join(h2aRoot, "inbox", "claude__conductor__01"), { recursive: true });
    mkdirSync(join(h2aRoot, "loops", "loop-alpha"), { recursive: true });

    writeFileSync(
      registryPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: "alpha",
            label: "alpha",
            tmuxSession: "h2a-alpha",
            tool: "claude",
            kind: "local-native",
            cwd: root,
            source: "run",
            sessionClass: "human",
            gatewayMode: "gateway",
            gatewayProvenance: "explicit",
            enrolledAt: new Date(now - 60_000).toISOString(),
            lastSeenAt: new Date(now).toISOString(),
          },
          {
            id: "worker-1",
            label: "worker-1",
            tmuxSession: "h2a-worker-1",
            tool: "codex",
            kind: "local-native",
            cwd: root,
            source: "run",
            role: "job",
            jobState: "throttled",
            sessionClass: "background",
            pid: process.pid,
            delegationOrigin: "cli:h2a-delegate",
            delegatorInstance: "claude:conductor:01",
            delegatorTmuxSession: "h2a-alpha",
            enrolledAt: new Date(now - 30_000).toISOString(),
            lastSeenAt: new Date(now).toISOString(),
          },
        ],
      }),
    );

    writeFileSync(
      join(h2aRoot, "presence", "sess-alpha.json"),
      JSON.stringify({
        sessionId: "sess-alpha",
        instance: "claude:conductor:01",
        host: "claude",
        pid: process.pid,
        name: "alpha",
        startedAt: new Date(now - 60_000).toISOString(),
        heartbeatAt: new Date(now).toISOString(),
        state: "live",
        interests: { scopes: [], negotiations: [] },
        subscribedTopics: [],
        launchContext: {
          cwd: root,
          command: "h2a mcp-serve",
          nativePty: { session: "h2a-alpha" },
        },
      }),
    );
    writeFileSync(
      join(h2aRoot, "registry", "instances.jsonl"),
      `${JSON.stringify({ instance: "claude:conductor:01", roles: ["CONDUCTOR"], registeredAt: new Date(now - 60_000).toISOString() })}\n`,
    );
    writeFileSync(
      join(h2aRoot, "registry", "subagents.jsonl"),
      `${JSON.stringify({ id: "claude:conductor:01~Researcher", parentInstance: "claude:conductor:01", name: "Researcher", createdAt: new Date(now - 30_000).toISOString() })}\n`,
    );
    writeFileSync(join(h2aRoot, "registry", "subagent-audit.jsonl"), "");
    mkdirSync(join(h2aRoot, "inbox", "claude__conductor__01~Researcher"), { recursive: true });
    for (const id of ["env:1"]) {
      writeFileSync(
        join(h2aRoot, "inbox", "claude__conductor__01", `${id.replace(":", "-")}.json`),
        JSON.stringify({
          protocol: "sentropic.h2a",
          version: "0.1",
          id,
          type: "event",
          actor: { instance: "codex:worker:01", role: "AGENTS", scope: "scope:default" },
          body: { topic: "task.done" },
          createdAt: new Date(now - 5_000).toISOString(),
        }),
      );
    }
    writeFileSync(
      join(h2aRoot, "inbox", "claude__conductor__01~Researcher", "env-2.json"),
      JSON.stringify({
        protocol: "sentropic.h2a",
        version: "0.1",
        id: "env:2",
        type: "event",
        actor: { instance: "codex:worker:01", role: "AGENTS", scope: "scope:default" },
        body: { topic: "subagent.done" },
        createdAt: new Date(now - 4_000).toISOString(),
      }),
    );
    writeFileSync(
      join(h2aRoot, "loops", "loop-alpha", "state.json"),
      JSON.stringify({
        id: "loop-alpha",
        ownerSystem: "h2a",
        name: "Cran 2 status bar",
        goal: "ship status bar",
        status: "waiting-human",
        repos: [],
        refs: [],
        agents: [
          {
            role: "conductor",
            tool: "claude",
            placement: "local",
            status: "running",
            h2aInstance: "claude:conductor:01",
          },
        ],
        policy: {},
        createdAt: new Date(now - 60_000).toISOString(),
        updatedAt: new Date(now - 1_000).toISOString(),
      }),
    );
    mkdirSync(join(h2aRoot, "loops", "loop-stopped"), { recursive: true });
    writeFileSync(
      join(h2aRoot, "loops", "loop-stopped", "state.json"),
      JSON.stringify({
        id: "loop-stopped",
        ownerSystem: "h2a",
        name: "Stopped loop",
        goal: "already stopped",
        status: "stopped",
        repos: [],
        refs: [],
        agents: [],
        policy: {},
        createdAt: new Date(now - 60_000).toISOString(),
        updatedAt: new Date(now - 1_000).toISOString(),
      }),
    );

    const fetchLedger: typeof fetch = async (input) => {
      const url = String(input);
      expect(url).toContain("/v1/status/client/h2a-alpha");
      return new Response(
        JSON.stringify({
          gatewaySessionId: "gw-sess-1",
          clientSessionId: "h2a-alpha",
          state: "active",
          requestedModel: "claude-opus-4-6",
          upstreamModel: "claude-sonnet-4-6",
          transport: "messages",
          account: { id: "seat-1", provider: "anthropic", label: "work-seat" },
          updatedAt: new Date(now).toISOString(),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const stdout2 = new FakeTtyOutput();
    stdout2.columns = 120;
    stdout2.rows = 24;
    const stdin2 = new FakeInput();
    let connections = 0;
    let reconnectingBarLine = "";
    let recoveredBarLine = "";

    const connect = async (): Promise<AttachClient> => {
      connections += 1;
      const conn = connections;
      if (conn === 2) {
        // While reconnecting, inspect the bar on row 24 before connection 2 succeeds
        const screen = await inspectScreen(stdout2.chunks.join(""), 120, 24);
        reconnectingBarLine = screen.lines[23] ?? "";
      }
      let reads = 0;
      const lease: NativeTerminalControllerLease = {
        role: "controller",
        id: "h2a-alpha",
        generation: running().generation,
        incarnation: running().incarnation,
        controllerId: `ctrl-${conn}`,
        epoch: conn,
      };
      return {
        async acquireController() { return lease; },
        async releaseController() { return { controlled: false, controllerEpoch: conn }; },
        async readOutput() {
          reads += 1;
          if (conn === 1 && reads === 1) return replay(1, "agent output\r\n");
          if (conn === 1 && reads === 2) throw new Error("socket closed");
          if (conn === 2 && reads === 1) {
            const screen = await inspectScreen(stdout2.chunks.join(""), 120, 24);
            recoveredBarLine = screen.lines[23] ?? "";
            stdin2.emit("data", Buffer.from([0x1c]));
          }
          return replay(1, "");
        },
        async state() { return running(true); },
        async write() {},
        async resize() {},
        close() {},
      };
    };

    await runAttach(
      "h2a-alpha",
      {
        connect,
        stdin: stdin2 as unknown as NodeJS.ReadStream,
        stdout: stdout2 as unknown as NodeJS.WriteStream,
        now: () => now,
        delay: async (ms) => { now += ms; },
        onResize: () => {},
        offResize: () => {},
      },
      {
        statusBar: {
          registryPath,
          h2aRoot,
          gatewayBaseUrl: "http://127.0.0.1:43199",
          fetchImpl: fetchLedger,
          nativeWorkerPidForSession: (s) => (s === "h2a-worker-1" ? process.pid : undefined),
        },
      },
    );

    expect(reconnectingBarLine).toContain("claude · h2a-alpha · reconnecting");
    expect(recoveredBarLine).toContain("claude · h2a-alpha · attached");
    expect(recoveredBarLine).toContain("J1!1 I2 L1!1");
    expect(recoveredBarLine).toContain("role conductor");
    expect(recoveredBarLine).toContain("gw active · claude-opus-4-6→claude-sonnet-4-6");
    expect(recoveredBarLine).toContain("deleg 1");
  });

  it("rate-limits status refreshes to at most 1 update/s and never corrupts a relative-redraw or alternate-screen child TUI", async () => {
    const { writeFileSync } = await import("node:fs");
    const stdin = new FakeInput();
    const stdout = new FakeTtyOutput();
    stdout.columns = 100;
    stdout.rows = 20;
    let now = 1_760_000_000_000;
    let fetchCalls = 0;

    const registryPath = join(root, "registry.json");
    writeFileSync(
      registryPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: "alpha",
            label: "alpha",
            tmuxSession: "h2a-alpha",
            tool: "claude",
            kind: "local-native",
            cwd: root,
            source: "run",
            sessionClass: "human",
            gatewayMode: "gateway",
            gatewayProvenance: "explicit",
            enrolledAt: new Date(now - 60_000).toISOString(),
            lastSeenAt: new Date(now).toISOString(),
          },
        ],
      }),
    );

    const fetchLedger: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          gatewaySessionId: "gw-1",
          clientSessionId: "h2a-alpha",
          state: "active",
          requestedModel: "claude-opus-4-6",
          upstreamModel: `claude-opus-4-6-v${fetchCalls}`,
          transport: "messages",
          account: { id: "seat-1", provider: "anthropic", label: "seat-1" },
          updatedAt: new Date(now).toISOString(),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const chunks = [
      // Relative redraw child (like Claude Code / Ink):
      "Header line\r\nThinking...\r\nPrompt > ",
      "\r\x1b[1A\x1b[2KStep 1 complete\r\nPrompt > ",
      "\r\x1b[1A\x1b[2KStep 2 complete\r\nPrompt > ",
      // Alternate screen child (like vim / htop) that emits CSI r, CSI 2J, and 999;1H:
      "\x1b[?1049h\x1b[r\x1b[2J\x1b[1;1HALT-TOP\x1b[999;1HALT-BOTTOM",
      // Exit alternate screen and do one more relative redraw on normal screen:
      "\x1b[?1049l\r\x1b[1A\x1b[2KFinal normal line\r\nPrompt > ",
    ];

    let seq = 0;
    let altScreenSnapshot: { lines: string[] } | undefined;
    let finalNormalSnapshot: { lines: string[]; cursorRow: number; cursorCol: number } | undefined;
    const lease: NativeTerminalControllerLease = {
      role: "controller", id: "h2a-alpha", generation: "generation-1", incarnation: 1, controllerId: "c-1", epoch: 1,
    };

    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        seq += 1;
        if (seq === 5) {
          // Capture alt-screen state right after chunk 4 was written
          altScreenSnapshot = await inspectScreen(stdout.chunks.join(""), 100, 20);
        }
        if (seq === 6) {
          // Advance clock by 1000ms so exactly one more status refresh is permitted
          now += 1_000;
          return replay(seq, "done");
        }
        if (seq === 7) {
          finalNormalSnapshot = await inspectScreen(stdout.chunks.join(""), 100, 20);
          stdin.emit("data", Buffer.from([0x1c]));
          return replay(seq, "");
        }
        const data = chunks[seq - 1] ?? "";
        return replay(seq, data);
      },
      async state() { return running(true); },
      async write() {},
      async resize() {},
      close() {},
    };

    await runAttach(
      "h2a-alpha",
      {
        connect: async () => client,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => now,
        delay: async (ms) => { now += ms; },
        onResize: () => {},
        offResize: () => {},
      },
      {
        statusBar: {
          registryPath,
          h2aRoot: join(root, "missing-h2a"),
          gatewayBaseUrl: "http://127.0.0.1:43199",
          fetchImpl: fetchLedger,
        },
      },
    );

    // 5 chunks arrived within <500ms, then 1 chunk after +1000ms -> at most 2 status fetches total!
    expect(fetchCalls).toBeLessThanOrEqual(2);
    expect(fetchCalls).toBeGreaterThanOrEqual(1);

    // In alternate screen: ALT-TOP is on row 1, ALT-BOTTOM is clamped to row 19 (N-1), row 20 (N) is status bar!
    expect(altScreenSnapshot?.lines[0]?.trimEnd()).toBe("ALT-TOP");
    expect(altScreenSnapshot?.lines[18]?.trimEnd()).toBe("ALT-BOTTOM");
    expect(altScreenSnapshot?.lines[19]).toContain("claude · h2a-alpha · attached");

    // Back on normal screen: relative redraws succeeded cleanly on rows 1..3 and row 20 holds the status bar!
    expect(finalNormalSnapshot?.lines[0]?.trimEnd()).toBe("Header line");
    expect(finalNormalSnapshot?.lines[1]?.trimEnd()).toBe("Final normal line");
    expect(finalNormalSnapshot?.lines[2]?.trimEnd()).toBe("Prompt > done");
    expect(finalNormalSnapshot?.lines[19]).toContain("claude · h2a-alpha · attached");
  });

  it("B1: parses escape sequences split byte-by-byte across chunks and defers mid-sequence status repaints", async () => {
    const stdin = new FakeInput();
    const stdout = new FakeTtyOutput();
    stdout.columns = 80;
    stdout.rows = 20;
    let now = 1_760_000_000_000;

    // Split CSI r, CSI 2J, CSI 20;1H, OSC 0;title BEL, OSC 0;title ST, DCS ST across single-byte chunks
    const rawStream =
      "\x1b[r\x1b[2J\x1b]0;my-title\x07\x1b]0;st-title\x1b\\\x1bP1$r0m\x1b\\\x1b[1;1HTOP-LINE\x1b[20;1HCLAMPED-BOTTOM";
    const byteChunks = Array.from(rawStream);

    let idx = 0;
    let rawBeforeDetach = "";
    let midSnap: { lines: string[]; cursorRow: number; cursorCol: number } | undefined;
    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: "generation-1",
      incarnation: 1,
      controllerId: "c-1",
      epoch: 1,
    };

    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        if (idx < byteChunks.length) {
          const ch = byteChunks[idx++]!;
          // Advance clock by 1000ms right in the middle of an escape sequence to trigger a status refresh
          if (idx === 10 || idx === 30) {
            now += 1_000;
          }
          return replay(idx, ch);
        }
        if (idx === byteChunks.length) {
          idx += 1;
          now += 1_000;
          rawBeforeDetach = stdout.chunks.join("");
          midSnap = await inspectScreen(rawBeforeDetach, 80, 20);
          stdin.emit("data", Buffer.from([0x1c]));
        }
        return replay(idx, "");
      },
      async state() { return running(true); },
      async write() {},
      async resize() {},
      close() {},
    };

    await runAttach("h2a-alpha", {
      connect: async () => client,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => now,
      delay: async (ms) => { now += ms; },
      onResize: () => {},
      offResize: () => {},
    });

    expect(midSnap?.lines[0]?.trimEnd()).toBe("TOP-LINE");
    expect(midSnap?.lines[18]?.trimEnd()).toBe("CLAMPED-BOTTOM");
    expect(midSnap?.lines[19]).toContain("h2a-alpha · attached");
    await assertHostMatchesChildReference(
      rawBeforeDetach,
      rawStream,
      80,
      20,
    );
  });

  it("B2: detaching or exiting from alternate screen cleans both buffers, exits alt screen, and keeps detach notice visible", async () => {
    const stdin = new FakeInput();
    const stdout = new FakeTtyOutput();
    stdout.columns = 80;
    stdout.rows = 20;
    let now = 1_760_000_000_000;
    let reads = 0;
    let receiptDuringAlt = "";

    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: "generation-1",
      incarnation: 1,
      controllerId: "c-1",
      epoch: 1,
    };

    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        reads += 1;
        if (reads === 1) {
          return replay(1, "Normal line 1\r\nNormal line 2\x1b[?1049h\x1b[1;1HAlt screen content");
        }
        if (reads === 2) {
          stdin.emit("data", Buffer.from([0x1c]));
        }
        return replay(2, "");
      },
      async state() { return running(true); },
      async write() {},
      async resize() {},
      close() {},
    };

    await runAttach("h2a-alpha", {
      connect: async () => client,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => now,
      delay: async (ms) => { now += ms; },
      onResize: () => {},
      offResize: () => {},
      saveTerminalReset: (seq) => {
        if (seq) receiptDuringAlt = seq;
      },
    });

    // Crash recovery receipt while attached must include the status-bar restore sequence (\x1b[r and row 20 clear)
    expect(receiptDuringAlt).toContain("\x1b[r\x1b[20;1H\x1b[2K");

    const afterDetach = await inspectScreen(stdout.chunks.join(""), 80, 20);
    // Normal screen is active again, Normal line 1 is intact, detach notice is visible, and row 20 is NOT the amber status bar
    expect(afterDetach.lines[0]?.trimEnd()).toBe("Normal line 1");
    expect(afterDetach.lines.some((line) => line.includes("[h2a] detached from native session"))).toBe(true);
    expect(afterDetach.lines[19]).not.toContain("h2a-alpha · attached");
  });

  it("B3: preserves 256-color and 24-bit RGB SGR with zero channels across status bar repaints", async () => {
    const { default: xterm } = await import("@xterm/headless");
    const stdin = new FakeInput();
    const stdout = new FakeTtyOutput();
    stdout.columns = 80;
    stdout.rows = 20;
    let now = 1_760_000_000_000;
    let reads = 0;
    let rawBeforeDetach = "";

    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: "generation-1",
      incarnation: 1,
      controllerId: "c-1",
      epoch: 1,
    };

    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        reads += 1;
        if (reads === 1) {
          // Set 256-color fg 0 (palette 0) and RGB bg (0, 128, 0) — both contain '0' sub-operands!
          return replay(1, "\x1b[1;1H\x1b[38;5;0;48;2;0;128;0mA");
        }
        if (reads === 2) {
          // Trigger a status bar repaint by advancing clock >= 1000ms, then write 'B' relying on preserved SGR
          now += 1_000;
          return replay(2, "B");
        }
        if (reads === 3) {
          rawBeforeDetach = stdout.chunks.join("");
          stdin.emit("data", Buffer.from([0x1c]));
        }
        return replay(3, "");
      },
      async state() { return running(true); },
      async write() {},
      async resize() {},
      close() {},
    };

    await runAttach("h2a-alpha", {
      connect: async () => client,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => now,
      delay: async (ms) => { now += ms; },
      onResize: () => {},
      offResize: () => {},
    });

    const terminal = new xterm.Terminal({ cols: 80, rows: 20, scrollback: 0, allowProposedApi: true });
    try {
      await new Promise<void>((resolve) => terminal.write(rawBeforeDetach, resolve));
      const row0 = terminal.buffer.active.getLine(0);
      const cellB = row0?.getCell(1);
      expect(row0?.translateToString(true).slice(0, 2)).toBe("AB");
      expect(cellB?.isFgPalette()).toBe(true);
      expect(cellB?.getFgColor()).toBe(0);
      expect(cellB?.isBgRGB()).toBe(true);
      expect(cellB?.getBgColor()).toBe(0x008000);
    } finally {
      terminal.dispose();
    }
  });

  it("B4 & B5: handles DECOM (?6h), DECSTR (!p), RIS (ESC c), DECSED (?2J), pendingWrap at right margin, CHT/CBT/REP, and DECSC/DECRC", async () => {
    const stdin = new FakeInput();
    const stdout = new FakeTtyOutput();
    stdout.columns = 20;
    stdout.rows = 12;
    let now = 1_760_000_000_000;
    let reads = 0;
    let rawBeforeDetach = "";
    let snap: { lines: string[]; cursorRow: number; cursorCol: number } | undefined;

    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: "generation-1",
      incarnation: 1,
      controllerId: "c-1",
      epoch: 1,
    };

    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        reads += 1;
        if (reads === 1) {
          // 1) RIS (\x1bc), then DECSTR (\x1b[!p), then DECSED (\x1b[?2J)
          // 2) Set scroll region 3..10, enable DECOM (\x1b[?6h), CUP 1;1 (which means row 3 col 1!) and write "DECOM-ROW3"
          return replay(1, "\x1bc\x1b[!p\x1b[?2J\x1b[3;10r\x1b[?6h\x1b[1;1HDECOM-ROW3");
        }
        if (reads === 2) {
          now += 1_000;
          // Disable DECOM, reset scroll region, save cursor at row 5 col 2, move elsewhere, restore cursor and write "SAVED"
          return replay(2, "\x1b[?6l\x1b[r\x1b[5;2H\x1b7\x1b[1;1HIGNORE\x1b8SAVED");
        }
        if (reads === 3) {
          now += 1_000;
          // Fill row 7 right up to column 20 (triggers pendingWrap at col 20)
          return replay(3, "\x1b[7;1H12345678901234567890");
        }
        if (reads === 4) {
          // Trigger repaint while pendingWrap is true on row 7 col 20, then emit "WRAP" -> must wrap to row 8 col 1!
          now += 1_000;
          return replay(4, "WRAP");
        }
        if (reads === 5) {
          now += 1_000;
          // Use REP (\x1b[3b) and CHT (\x1b[1I) on row 9
          return replay(5, "\x1b[9;1HX\x1b[3b\x1b[1IY");
        }
        if (reads === 6) {
          rawBeforeDetach = stdout.chunks.join("");
          snap = await inspectScreen(rawBeforeDetach, 20, 12);
          stdin.emit("data", Buffer.from([0x1c]));
        }
        return replay(6, "");
      },
      async state() { return running(true); },
      async write() {},
      async resize() {},
      close() {},
    };

    await runAttach("h2a-alpha", {
      connect: async () => client,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => now,
      delay: async (ms) => { now += ms; },
      onResize: () => {},
      offResize: () => {},
    });

    expect(snap?.lines[2]?.trimEnd()).toBe("DECOM-ROW3");
    expect(snap?.lines[4]?.trimEnd()).toBe(" SAVED");
    expect(snap?.lines[6]?.trimEnd()).toBe("12345678901234567890");
    expect(snap?.lines[7]?.trimEnd()).toBe("WRAP");
    expect(snap?.lines[8]?.trimEnd()).toBe("XXXX    Y");
    // Row 12 (index 11) still has the status bar after RIS, DECSTR, DECSED, DECOM, and pendingWrap!
    expect(snap?.lines[11]).toContain("h2a-alpha");
    await assertHostMatchesChildReference(
      rawBeforeDetach,
      [
        "\x1bc\x1b[!p\x1b[?2J\x1b[3;10r\x1b[?6h\x1b[1;1HDECOM-ROW3",
        "\x1b[?6l\x1b[r\x1b[5;2H\x1b7\x1b[1;1HIGNORE\x1b8SAVED",
        "\x1b[7;1H12345678901234567890",
        "WRAP",
        "\x1b[9;1HX\x1b[3b\x1b[1IY",
      ].join(""),
      20,
      12,
    );
  });

  it("B6: resizing from 20 rows down to 8 rows disables the status bar without erasing line 8 of the child TUI", async () => {
    const { default: xterm } = await import("@xterm/headless");
    const stdin = new FakeInput();
    const stdout = new FakeTtyOutput();
    stdout.columns = 60;
    stdout.rows = 20;
    let now = 1_760_000_000_000;
    let reads = 0;
    let resizeHandler: (() => void) | undefined;
    let shrunkOutput = "";
    const hostTerm = new xterm.Terminal({ cols: 60, rows: 20, scrollback: 0, allowProposedApi: true });
    let flushedIdx = 0;
    const syncHostWrites = async () => {
      while (flushedIdx < stdout.chunks.length) {
        await new Promise<void>((r) => hostTerm.write(stdout.chunks[flushedIdx++]!, r));
      }
    };

    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: "generation-1",
      incarnation: 1,
      controllerId: "c-1",
      epoch: 1,
    };

    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        reads += 1;
        if (reads === 1) {
          return replay(
            1,
            "\x1b[1;1HL1\r\nL2\r\nL3\r\nL4\r\nL5\r\nL6\r\nL7\r\nLINE-8-KEEP",
          );
        }
        if (reads === 2) {
          await syncHostWrites();
          stdout.rows = 8;
          hostTerm.resize(60, 8);
          resizeHandler?.();
          await syncHostWrites();
          return replay(2, "");
        }
        if (reads === 3) {
          shrunkOutput = stdout.chunks.join("");
          stdin.emit("data", Buffer.from([0x1c]));
        }
        return replay(3, "");
      },
      async state() { return running(true); },
      async write() {},
      async resize() {},
      close() {},
    };

    try {
      await runAttach("h2a-alpha", {
        connect: async () => client,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => now,
        delay: async (ms) => { now += ms; },
        onResize: (fn) => { resizeHandler = fn; },
        offResize: () => { resizeHandler = undefined; },
      });

      // When shrinking from 20 rows to 8 rows, the status bar must NOT emit \x1b[20;1H\x1b[2K (which xterm clamps to row 8 and erases LINE-8-KEEP)
      const afterResizeSlice = shrunkOutput.slice(shrunkOutput.indexOf("LINE-8-KEEP") + "LINE-8-KEEP".length);
      expect(afterResizeSlice).not.toContain("\x1b[20;1H\x1b[2K");
      expect(afterResizeSlice).not.toContain("\x1b[8;1H\x1b[2K");
      expect(hostTerm.buffer.active.getLine(7)?.translateToString(true)).toBe("LINE-8-KEEP");
    } finally {
      hostTerm.dispose();
    }
  });

  async function assertHostMatchesChildReference(
    hostRaw: string,
    childRaw: string,
    cols: number,
    rows: number,
    expectedBarText = "h2a-alpha",
  ) {
    const childRows = rows - 1;
    const hostScreen = await inspectScreen(hostRaw, cols, rows);
    const refScreen = await inspectScreen(childRaw, cols, childRows);
    expect(hostScreen.lines.slice(0, childRows)).toEqual(refScreen.lines);
    expect(hostScreen.cursorRow).toBe(refScreen.cursorRow);
    expect(hostScreen.cursorCol).toBe(refScreen.cursorCol);
    expect(hostScreen.lines[childRows]).toContain(expectedBarText);
    expect(hostScreen.bgRgb).toBe(0x7c2d12);
  }

  it("r2-B1: re-applies DECSTBM immediately after alt-screen exit (?1049l/?1047l/?47l) and after replay.gap before subsequent output", async () => {
    const stdin = new FakeInput();
    const stdout = new FakeTtyOutput();
    stdout.columns = 40;
    stdout.rows = 12;
    let now = 1_760_000_000_000;
    let reads = 0;
    let gapStartIdx = 0;
    let afterAltExitRaw = "";
    let afterGapRaw = "";

    const initialLines = Array.from({ length: 11 }, (_, i) => `Line-${i + 1}`).join("\r\n");
    const altExitChunk = "\x1b[?1049h\x1b[1;1HALT-VIEW\x1b[?1049l\r\nPrompt > ";
    const postGapChunk = `${initialLines}\r\nAfterGap > `;

    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: "generation-1",
      incarnation: 1,
      controllerId: "c-1",
      epoch: 1,
    };

    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        reads += 1;
        if (reads === 1) {
          return replay(1, initialLines);
        }
        if (reads === 2) {
          return replay(2, altExitChunk);
        }
        if (reads === 3) {
          afterAltExitRaw = stdout.chunks.join("");
          gapStartIdx = stdout.chunks.length;
          return {
            chunks: [{ seq: 10, timestamp: "2026-04-12T00:00:00.000Z", data: postGapChunk }],
            earliestSeq: 10,
            latestSeq: 10,
            gap: true,
          };
        }
        if (reads === 4) {
          afterGapRaw = stdout.chunks.slice(gapStartIdx).join("");
          stdin.emit("data", Buffer.from([0x1c]));
        }
        return replay(10, "");
      },
      async state() { return running(true); },
      async write() {},
      async resize() {},
      close() {},
    };

    await runAttach("h2a-alpha", {
      connect: async () => client,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => now,
      delay: async (ms) => { now += ms; },
      onResize: () => {},
      offResize: () => {},
    });

    await assertHostMatchesChildReference(
      afterAltExitRaw,
      `${initialLines}${altExitChunk}`,
      40,
      12,
    );

    const gapScreen = await inspectScreen(afterGapRaw, 40, 12);
    const gapRef = await inspectScreen(postGapChunk, 40, 11);
    expect(gapScreen.lines.slice(0, 11)).toEqual(gapRef.lines);
    expect(gapScreen.cursorRow).toBe(gapRef.cursorRow);
    expect(gapScreen.cursorCol).toBe(gapRef.cursorCol);
    expect(gapScreen.lines[11]).toContain("h2a-alpha");
    expect(gapScreen.bgRgb).toBe(0x7c2d12);
  });

  it("r2-B2: clamps CUD/VPR/CNL/LF/IND/NEL and auto-wrap at childRows when cursor is below a sub-region DECSTBM", async () => {
    const stdin = new FakeInput();
    const stdout = new FakeTtyOutput();
    stdout.columns = 20;
    stdout.rows = 12;
    let now = 1_760_000_000_000;
    let reads = 0;
    let hostRaw = "";

    // Sub-region 1..8 on 11 child rows (bar on row 12). Move to row 9 (below scrollBottom=8)
    // and test CUD (\x1b[10B), CNL (\x1b[10E), VPR (\x1b[10e), LF (\n), IND (\x1bD), NEL (\x1bE), and auto-wrap on row 11.
    const childStream = [
      "\x1b[1;8r\x1b[9;1HROW9",
      "\x1b[10B\rCUD-CLAMP",
      "\x1b[10;5H\x1b[10ECNL-CLAMP",
      "\x1b[10;1H\x1b[10e\rVPR-CLAMP",
      "\x1b[11;1H\n\x1bD\x1bELF-IND-NEL",
      "\x1b[11;1H12345678901234567890WRAP-STAY",
    ].join("");

    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: "generation-1",
      incarnation: 1,
      controllerId: "c-1",
      epoch: 1,
    };

    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        reads += 1;
        if (reads === 1) return replay(1, childStream);
        if (reads === 2) {
          hostRaw = stdout.chunks.join("");
          stdin.emit("data", Buffer.from([0x1c]));
        }
        return replay(1, "");
      },
      async state() { return running(true); },
      async write() {},
      async resize() {},
      close() {},
    };

    await runAttach("h2a-alpha", {
      connect: async () => client,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => now,
      delay: async (ms) => { now += ms; },
      onResize: () => {},
      offResize: () => {},
    });

    await assertHostMatchesChildReference(hostRaw, childStream, 20, 12);
  });

  it("r2-B3: clamps DECRC (ESC 8), SCORC (CSI u) and ?1048l to childRows after terminal height reduction", async () => {
    const { default: xterm } = await import("@xterm/headless");
    const stdin = new FakeInput();
    const stdout = new FakeTtyOutput();
    stdout.columns = 30;
    stdout.rows = 16;
    let now = 1_760_000_000_000;
    let reads = 0;
    let resizeHandler: (() => void) | undefined;

    const hostTerm = new xterm.Terminal({ cols: 30, rows: 16, scrollback: 0, allowProposedApi: true });
    const refTerm = new xterm.Terminal({ cols: 30, rows: 15, scrollback: 0, allowProposedApi: true });

    const chunk1 = "\x1b[14;4H\x1b7\x1b[s\x1b[?1048h\x1b[1;1HTOP";
    const chunk2 = "\x1b8DECRC-\x1b[uSCORC-\x1b[?1048l1048L";

    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: "generation-1",
      incarnation: 1,
      controllerId: "c-1",
      epoch: 1,
    };

    let flushedIdx = 0;
    const syncHostWrites = async () => {
      while (flushedIdx < stdout.chunks.length) {
        const c = stdout.chunks[flushedIdx++]!;
        await new Promise<void>((r) => hostTerm.write(c, r));
      }
    };

    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        reads += 1;
        if (reads === 1) {
          await new Promise<void>((r) => refTerm.write(chunk1, r));
          return replay(1, chunk1);
        }
        if (reads === 2) {
          await syncHostWrites();
          stdout.rows = 12;
          hostTerm.resize(30, 12);
          refTerm.resize(30, 11);
          resizeHandler?.();
          await syncHostWrites();
          await new Promise<void>((r) => refTerm.write(chunk2, r));
          return replay(2, chunk2);
        }
        if (reads === 3) {
          await syncHostWrites();
          stdin.emit("data", Buffer.from([0x1c]));
        }
        return replay(2, "");
      },
      async state() { return running(true); },
      async write() {},
      async resize() {},
      close() {},
    };

    try {
      await runAttach("h2a-alpha", {
        connect: async () => client,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => now,
        delay: async (ms) => { now += ms; },
        onResize: (fn) => { resizeHandler = fn; },
        offResize: () => { resizeHandler = undefined; },
      });

      const hostLines: string[] = [];
      for (let r = 0; r < 11; r++) {
        hostLines.push(hostTerm.buffer.active.getLine(r)?.translateToString(false) ?? "");
      }
      const refLines: string[] = [];
      for (let r = 0; r < 11; r++) {
        refLines.push(refTerm.buffer.active.getLine(r)?.translateToString(false) ?? "");
      }
      expect(hostLines).toEqual(refLines);
      expect(hostTerm.buffer.active.cursorY).toBe(refTerm.buffer.active.cursorY);
      expect(hostTerm.buffer.active.cursorX).toBe(refTerm.buffer.active.cursorX);
      const barLine = hostTerm.buffer.active.getLine(11)?.translateToString(false) ?? "";
      expect(barLine).toContain("h2a-alpha");
    } finally {
      hostTerm.dispose();
      refTerm.dispose();
    }
  });

  it("r2-B4: tracks IL (CSI L) / DL (CSI M) column reset and never rewrites a ghost lastColChar after ED/SU/SD", async () => {
    const stdin = new FakeInput();
    const stdout = new FakeTtyOutput();
    stdout.columns = 20;
    stdout.rows = 12;
    let now = 1_760_000_000_000;
    let reads = 0;
    let afterEdRaw = "";
    let finalRaw = "";

    const chunk1 = "\x1b[1;1H1234567890123456789X\x1b[2J";
    const chunk2 = "\x1b[3;8HMID\x1b[L";
    const chunk3 = "AFTER-IL\x1b[4;9HEND\x1b[M";
    const chunk4 = "AFTER-DL";

    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: "generation-1",
      incarnation: 1,
      controllerId: "c-1",
      epoch: 1,
    };

    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        reads += 1;
        if (reads === 1) return replay(1, chunk1);
        if (reads === 2) {
          afterEdRaw = stdout.chunks.join("");
          now += 1_000;
          return replay(2, chunk2);
        }
        if (reads === 3) {
          now += 1_000;
          return replay(3, chunk3);
        }
        if (reads === 4) {
          now += 1_000;
          return replay(4, chunk4);
        }
        if (reads === 5) {
          finalRaw = stdout.chunks.join("");
          stdin.emit("data", Buffer.from([0x1c]));
        }
        return replay(4, "");
      },
      async state() { return running(true); },
      async write() {},
      async resize() {},
      close() {},
    };

    await runAttach("h2a-alpha", {
      connect: async () => client,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => now,
      delay: async (ms) => { now += ms; },
      onResize: () => {},
      offResize: () => {},
    });

    await assertHostMatchesChildReference(afterEdRaw, chunk1, 20, 12);
    await assertHostMatchesChildReference(
      finalRaw,
      `${chunk1}${chunk2}${chunk3}${chunk4}`,
      20,
      12,
    );
  });
});

describe("native attach right panel (L0)", () => {
  it("F12 reserves panel columns, is never forwarded, and panel keys stay local", async () => {
    const { buildRightPanelSnapshot } = await import("./right-panel.js");
    const stdin = new EventEmitter() as EventEmitter & {
      isTTY: boolean;
      resume: () => void;
      pause: () => void;
      setRawMode: () => void;
    };
    stdin.isTTY = false;
    stdin.resume = () => {};
    stdin.pause = () => {};
    stdin.setRawMode = () => {};
    const stdout = new FakeOutput();
    (stdout as { columns: number }).columns = 120;
    (stdout as { rows: number }).rows = 40;
    let now = 0;
    let readCount = 0;
    const resizes: Array<{ cols: number; rows: number }> = [];
    const childWrites: string[] = [];
    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: running().generation,
      incarnation: running().incarnation,
      controllerId: "ctrl-1",
      epoch: 1,
    };
    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        readCount += 1;
        if (readCount === 1) {
          stdin.emit("data", Buffer.from("\x1b[24~")); // F12 opens the panel
          return replay(1, "child\n");
        }
        if (readCount === 2) {
          stdin.emit("data", Buffer.from("x")); // panel focus: consumed
          return replay(2, "");
        }
        stdin.emit("data", Buffer.from([0x1c])); // detach
        return replay(3, "");
      },
      async state() { return running(true); },
      async write(_l, data) { childWrites.push(data); },
      async resize(_l, cols, rows) { resizes.push({ cols, rows }); },
      close() {},
    };
    const code = await runAttach(
      "h2a-alpha",
      {
        connect: async () => client,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => now,
        delay: async (ms) => { now += ms; },
        onResize: () => {},
        offResize: () => {},
      },
      {
        statusBar: false,
        rightPanel: {
          enabled: true,
          snapshot: buildRightPanelSnapshot({
            currentSessionId: "h2a-alpha",
            groups: [
              {
                title: "core",
                sessions: [{ id: "s2", label: "beta", status: "blocked" }],
              },
            ],
            decisions: [],
          }),
        },
      },
    );
    expect(code).toBe(0);
    // Collapsed strip reserves 1 column; the open panel reserves 32.
    expect(resizes[0]).toEqual({ cols: 119, rows: 40 });
    expect(resizes.some((r) => r.cols === 88)).toBe(true);
    expect(childWrites.join("")).not.toContain("\x1b[24~");
    expect(childWrites).toEqual([]);
    expect(stdout.chunks.join("")).toContain("beta");
  });

  it("flag off: F12 reaches the child unmodified and no column is reserved", async () => {
    const stdin = new EventEmitter() as EventEmitter & {
      isTTY: boolean;
      resume: () => void;
      pause: () => void;
      setRawMode: () => void;
    };
    stdin.isTTY = false;
    stdin.resume = () => {};
    stdin.pause = () => {};
    stdin.setRawMode = () => {};
    const stdout = new FakeOutput();
    (stdout as { columns: number }).columns = 120;
    (stdout as { rows: number }).rows = 40;
    let now = 0;
    let readCount = 0;
    const resizes: Array<{ cols: number; rows: number }> = [];
    const childWrites: string[] = [];
    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: running().generation,
      incarnation: running().incarnation,
      controllerId: "ctrl-1",
      epoch: 1,
    };
    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        readCount += 1;
        if (readCount === 1) {
          stdin.emit("data", Buffer.from("\x1b[24~"));
          return replay(1, "child\n");
        }
        stdin.emit("data", Buffer.from([0x1c]));
        return replay(2, "");
      },
      async state() { return running(true); },
      async write(_l, data) { childWrites.push(data); },
      async resize(_l, cols, rows) { resizes.push({ cols, rows }); },
      close() {},
    };
    const code = await runAttach(
      "h2a-alpha",
      {
        connect: async () => client,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => now,
        delay: async (ms) => { now += ms; },
        onResize: () => {},
        offResize: () => {},
      },
      { statusBar: false },
    );
    expect(code).toBe(0);
    expect(resizes[0]).toEqual({ cols: 120, rows: 40 });
    expect(childWrites).toEqual(["\x1b[24~"]);
  });

  it("production default (no injected snapshot) loads live 15-session group + 3 ungrouped projects and updates marker <= 2s with no child output (L0.5a Étape 1)", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h2a-op-l05a-"));
    try {
      const registryPath = path.join(dir, "registry.json");
      const h2aRoot = path.join(dir, ".h2a");
      fs.mkdirSync(path.join(h2aRoot, "presence"), { recursive: true });
      const entries: Array<Record<string, unknown>> = [];
      const nativeSessions: Array<NativeTerminalSessionState & { socketPath: string }> = [];
      for (let i = 1; i <= 15; i += 1) {
        const id = `h2a-g-${String(i).padStart(2, "0")}`;
        const cwd = path.join(dir, "src", "core");
        fs.mkdirSync(cwd, { recursive: true });
        entries.push({
          id,
          tool: "claude",
          kind: "local-native",
          cwd,
          label: `core-${String(i).padStart(2, "0")}`,
          tmuxSession: id,
          source: "run",
          sessionClass: "human",
          enrolledAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
          lastSeenAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        });
        nativeSessions.push({
          id,
          generation: "g-1",
          incarnation: "inc-1",
          pid: process.pid,
          status: "running",
          latestSeq: 1,
          exit: null,
          stopSignal: null,
          controlled: false,
          socketPath: "/fake/h.sock",
        });
      }
      entries.push({
        id: "h2a-g-deleg",
        tool: "claude",
        kind: "local-native",
        cwd: path.join(dir, "src", "core"),
        label: "delegated-hidden",
        tmuxSession: "h2a-g-deleg",
        source: "run",
        role: "job",
        delegationOrigin: "mcp:h2a_run",
        enrolledAt: new Date(1_700_000_099_000).toISOString(),
        lastSeenAt: new Date(1_700_000_099_000).toISOString(),
      });
      for (const proj of ["zeta", "alpha", "mid"]) {
        const id = `h2a-${proj}`;
        const cwd = path.join(dir, "src", proj);
        fs.mkdirSync(cwd, { recursive: true });
        entries.push({
          id,
          tool: "codex",
          kind: "local-native",
          cwd,
          label: proj,
          tmuxSession: id,
          source: "run",
          sessionClass: "human",
          enrolledAt: new Date(1_700_000_200_000).toISOString(),
          lastSeenAt: new Date(1_700_000_200_000).toISOString(),
        });
        nativeSessions.push({
          id,
          generation: "g-1",
          incarnation: "inc-1",
          pid: process.pid,
          status: "running",
          latestSeq: 1,
          exit: null,
          stopSignal: null,
          controlled: false,
          socketPath: "/fake/h.sock",
        });
      }
      fs.writeFileSync(registryPath, JSON.stringify({ version: 1, entries }), "utf8");

      const stdin = new EventEmitter() as EventEmitter & {
        isTTY: boolean;
        resume: () => void;
        pause: () => void;
        setRawMode: () => void;
      };
      stdin.isTTY = false;
      stdin.resume = () => {};
      stdin.pause = () => {};
      stdin.setRawMode = () => {};
      const stdout = new FakeOutput();
      (stdout as { columns: number }).columns = 120;
      (stdout as { rows: number }).rows = 40;
      let now = 10_000;
      let readCount = 0;
      const baseState = running(true);
      const lease: NativeTerminalControllerLease = {
        role: "controller",
        id: "h2a-g-01",
        generation: baseState.generation,
        incarnation: baseState.incarnation,
        controllerId: "ctrl-1",
        epoch: baseState.controllerEpoch ?? 1,
      };
      let sawLitWhileCollapsed = false;
      const client: AttachClient = {
        async acquireController() { return lease; },
        async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
        async readOutput() {
          readCount += 1;
          if (readCount === 2) {
            // Source changes with ZERO child output
            fs.writeFileSync(
              path.join(h2aRoot, "presence", "g-02.json"),
              JSON.stringify({
                sessionId: "p2",
                instance: "inst-g-02",
                startedAt: new Date(now - 2_000).toISOString(),
                heartbeatAt: new Date(now + 1_000).toISOString(),
                state: "live",
                workStatus: "blocked",
                launchContext: { nativePty: { session: "h2a-g-02" } },
              }),
              "utf8",
            );
          }
          if (readCount === 6) {
            // <= 2 s after source change at readCount=2 with ZERO child output
            sawLitWhileCollapsed = stdout.chunks.join("").includes("\x1b[41m*\x1b[0m");
            // Open panel with F12 fragmented 1 byte at a time
            for (const b of Buffer.from("\x1b[24~")) {
              stdin.emit("data", Buffer.from([b]));
            }
          }
          if (readCount === 8) {
            stdin.emit("data", Buffer.from([0x1c]));
          }
          return {
            generation: baseState.generation,
            incarnation: baseState.incarnation,
            chunks: [],
            gap: null,
            latestSeq: 1,
          };
        },
        async state() { return baseState; },
        async write() {},
        async resize() {},
        close() {},
      };
      const code = await runAttach(
        "h2a-g-01",
        {
          connect: async () => client,
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
          now: () => now,
          delay: async (ms) => {
            now += ms;
            // The live snapshot is built asynchronously (non-blocking presence
            // and discovery reads, ARCH.md §1 L3.2-L3.3): like a real delay,
            // let real I/O progress while the attach loop waits (bounded).
            await new Promise<void>((r) => setTimeout(r, Math.min(ms, 50)));
          },
          onResize: () => {},
          offResize: () => {},
        },
        {
          statusBar: false,
          rightPanel: {
            enabled: true,
            snapshotOptions: {
              home: dir,
              registryPath,
              h2aRoot,
              config: {
                layout: {
                  maxPerWindow: 12,
                  groups: [{ title: "Core", projects: ["core"] }],
                },
              },
              collectNative: async () => ({
                complete: true,
                sessions: nativeSessions,
                hosts: [{ socketPath: "/fake/h.sock", client: { close() {} } as never }],
              }),
              trackSources: [],
            },
          },
        },
      );
      expect(code).toBe(0);
      expect(sawLitWhileCollapsed).toBe(true);
      const rendered = stdout.chunks.join("");
      expect(rendered).toContain("core-15");
      expect(rendered).not.toContain("delegated-hidden");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves fragmented UTF-8 in CLI focus and ignores F12 inside bracketed paste (L0.5a Étape 2)", async () => {
    const { buildRightPanelSnapshot } = await import("./right-panel.js");
    const stdin = new EventEmitter() as EventEmitter & {
      isTTY: boolean;
      resume: () => void;
      pause: () => void;
      setRawMode: () => void;
    };
    stdin.isTTY = false;
    stdin.resume = () => {};
    stdin.pause = () => {};
    stdin.setRawMode = () => {};
    const stdout = new FakeOutput();
    (stdout as { columns: number }).columns = 120;
    (stdout as { rows: number }).rows = 40;
    let now = 0;
    let readCount = 0;
    const childWrites: string[] = [];
    const resizes: Array<{ cols: number; rows: number }> = [];
    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: running().generation,
      incarnation: running().incarnation,
      controllerId: "ctrl-1",
      epoch: 1,
    };
    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        readCount += 1;
        if (readCount === 1) {
          // Child enables bracketed paste mode 2004
          return replay(1, "\x1b[?2004h");
        }
        if (readCount === 2) {
          // Fragmented 3-byte UTF-8 "€" (e2 82 ac) across 3 chunks
          const euro = Buffer.from("€", "utf8");
          stdin.emit("data", euro.subarray(0, 1));
          stdin.emit("data", euro.subarray(1, 2));
          stdin.emit("data", euro.subarray(2, 3));
          // Bracketed paste containing F12 must NOT open the panel
          const pasted = Buffer.from("\x1b[200~note \x1b[24~ end\x1b[201~", "utf8");
          for (let i = 0; i < pasted.length; i += 1) {
            stdin.emit("data", pasted.subarray(i, i + 1));
          }
          return replay(2, "");
        }
        if (readCount >= 3 && readCount < 35) {
          return replay(2, "");
        }
        stdin.emit("data", Buffer.from([0x1c]));
        return replay(3, "");
      },
      async state() { return running(true); },
      async write(_l, data) { childWrites.push(data); },
      async resize(_l, cols, rows) { resizes.push({ cols, rows }); },
      close() {},
    };
    const code = await runAttach(
      "h2a-alpha",
      {
        connect: async () => client,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => now,
        delay: async (ms) => { now += ms; },
        onResize: () => {},
        offResize: () => {},
      },
      {
        statusBar: false,
        rightPanel: {
          enabled: true,
          snapshot: buildRightPanelSnapshot({
            currentSessionId: "h2a-alpha",
            groups: [{ title: "core", sessions: [{ id: "h2a-alpha", label: "alpha", status: "running" }] }],
            decisions: [],
          }),
        },
      },
    );
    expect(code).toBe(0);
    // Panel never opened (no cols=88 resize)
    expect(resizes.some((r) => r.cols === 88)).toBe(false);
    const allWritten = childWrites.join("");
    expect(allWritten).toContain("€");
    expect(allWritten).not.toContain("\uFFFD");
    expect(allWritten).toContain("\x1b[200~note \x1b[24~ end\x1b[201~");
  });

  it("L0.5b: pre-publishes reset receipt BEFORE every h2a and child mode activation and owns outer mouse across child toggles", async () => {
    const { buildRightPanelSnapshot } = await import("./right-panel.js");
    const stdin = new EventEmitter() as EventEmitter & {
      isTTY: boolean;
      resume: () => void;
      pause: () => void;
      setRawMode: () => void;
    };
    stdin.isTTY = false;
    stdin.resume = () => {};
    stdin.pause = () => {};
    stdin.setRawMode = () => {};

    const timeline: Array<{ kind: "receipt" | "stdout"; data: string }> = [];
    const stdout = {
      isTTY: true,
      columns: 120,
      rows: 24,
      chunks: [] as string[],
      write(chunk: string): boolean {
        const s = String(chunk);
        this.chunks.push(s);
        timeline.push({ kind: "stdout", data: s });
        return true;
      },
    };
    let now = 1_760_000_000_000;
    let readCount = 0;
    const childWrites: string[] = [];
    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: running().generation,
      incarnation: running().incarnation,
      controllerId: "ctrl-1",
      epoch: 1,
    };
    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        readCount += 1;
        if (readCount === 1) {
          // Child enables alt screen, focus, mouse 1000+1015, then disables 1000+1006 mid-attach
          return replay(1, "\x1b[?1049h\x1b[?1004h\x1b[?1000;1015hREADY");
        }
        if (readCount === 2) {
          // Click in CLI zone while child subscribed to 1000+1015 => transcoded to urxvt!
          // Left panel (ARCH.md §3 L4), collapsed to its 1-col strip: outer
          // column 11 is child column 10 (childX = outerX - R).
          stdin.emit("data", Buffer.from("\x1b[<0;11;5M"));
          return replay(2, "\x1b[?1000l\x1b[?1006l");
        }
        if (readCount === 3) {
          // Even after child disabled 1000/1006, clicking collapsed marker opens panel!
          // The left strip is column 1.
          stdin.emit("data", Buffer.from("\x1b[<0;1;10M"));
          return replay(3, "");
        }
        stdin.emit("data", Buffer.from([0x1c]));
        return replay(4, "");
      },
      async state() { return running(true); },
      async write(_l, data) { childWrites.push(data); },
      async resize() {},
      close() {},
    };

    const code = await runAttach(
      "h2a-alpha",
      {
        connect: async () => client,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => now,
        delay: async (ms) => { now += ms; },
        onResize: () => {},
        offResize: () => {},
        saveTerminalReset: (seq) => {
          timeline.push({ kind: "receipt", data: seq });
        },
      },
      {
        statusBar: { enabled: true, env: {} },
        rightPanel: {
          enabled: true,
          side: "left",
          snapshot: buildRightPanelSnapshot({
            currentSessionId: "h2a-alpha",
            groups: [{ title: "core", sessions: [{ id: "s2", label: "beta", status: "blocked" }] }],
            decisions: [],
          }),
        },
      },
    );
    expect(code).toBe(0);

    // 1) Pre-publication invariant: every activation must be preceded by a receipt containing its undo.
    let latestReceipt = "";
    let sawH2aMouseEnable = false;
    let sawBarRegion = false;
    let sawChildAltScreen = false;
    for (const ev of timeline) {
      if (ev.kind === "receipt") {
        latestReceipt = ev.data;
        continue;
      }
      if (ev.data.includes("\x1b[?1000h\x1b[?1006h")) {
        sawH2aMouseEnable = true;
        expect(latestReceipt).toContain("\x1b[?1006l");
        expect(latestReceipt).toContain("\x1b[?1000l");
      }
      if (/\x1b\[\d+;\d+r/.test(ev.data)) {
        sawBarRegion = true;
        expect(latestReceipt).toContain("\x1b[r");
      }
      if (ev.data.includes("\x1b[?1049h")) {
        sawChildAltScreen = true;
        expect(latestReceipt).toContain("\x1b[?1049l");
      }
      if (ev.data.includes("\x1b[?1004h")) {
        expect(latestReceipt).toContain("\x1b[?1004l");
      }
    }
    expect(sawH2aMouseEnable).toBe(true);
    expect(sawBarRegion).toBe(true);
    expect(sawChildAltScreen).toBe(true);

    // 2) Child received transcoded urxvt click (never raw SGR) and outer stdout never had child's ?1000l before detach.
    expect(childWrites).toEqual(["\x1b[32;10;5M"]);
    const allOut = stdout.chunks.join("");
    const detachIdx = allOut.indexOf("[h2a] detached");
    expect(detachIdx).toBeGreaterThan(0);
    const beforeDetach = allOut.slice(0, detachIdx);
    expect(beforeDetach).not.toContain("\x1b[?1000l");
    expect(beforeDetach).not.toContain("\x1b[?1006l");
    // 3) Collapsed marker click opened the panel and painted "beta".
    expect(beforeDetach).toContain("beta");
    // 4) Detach reset disabled outer mouse cleanly.
    const afterDetach = allOut.slice(detachIdx);
    expect(afterDetach).toContain("\x1b[?1006l");
    expect(afterDetach).toContain("\x1b[?1000l");
  });

  it("L1: renders selected session delegated names in bottom bar and restores byte-identical count form on CLI-zone click and panel close", async () => {
    const { buildRightPanelSnapshot } = await import("./right-panel.js");
    const stdin = new EventEmitter() as EventEmitter & {
      isTTY: boolean;
      resume: () => void;
      pause: () => void;
      setRawMode: () => void;
    };
    stdin.isTTY = false;
    stdin.resume = () => {};
    stdin.pause = () => {};
    stdin.setRawMode = () => {};
    const stdout = {
      isTTY: true,
      columns: 120,
      rows: 24,
      chunks: [] as string[],
      write(chunk: string): boolean {
        this.chunks.push(String(chunk));
        return true;
      },
    };
    let now = 1_760_000_000_000;
    let readCount = 0;
    const lease: NativeTerminalControllerLease = {
      role: "controller",
      id: "h2a-alpha",
      generation: running().generation,
      incarnation: running().incarnation,
      controllerId: "ctrl-1",
      epoch: 1,
    };
    const capturedRows: string[] = [];
    const readBarRow = async () => {
      const { default: xterm } = await import("@xterm/headless");
      const t = new xterm.Terminal({ cols: 120, rows: 24, scrollback: 0, allowProposedApi: true });
      try {
        await new Promise<void>((r) => t.write(stdout.chunks.join(""), r));
        return t.buffer.active.getLine(23)?.translateToString(false) ?? "";
      } finally {
        t.dispose();
      }
    };
    const client: AttachClient = {
      async acquireController() { return lease; },
      async releaseController() { return { controlled: false, controllerEpoch: 1 }; },
      async readOutput() {
        readCount += 1;
        if (readCount === 1) return replay(1, "boot\r\n");
        if (readCount === 2) {
          capturedRows.push(await readBarRow()); // collapsed
          stdin.emit("data", Buffer.from("\x1b[24~")); // open -> alpha selected
          return replay(1, "");
        }
        if (readCount === 3) {
          capturedRows.push(await readBarRow()); // alpha selected -> deleg w-a,w-b
          // Left panel open (ARCH.md §3 L4): the CLI zone is to the right of it.
          stdin.emit("data", Buffer.from("\x1b[<0;110;5M")); // click CLI zone -> deselect
          return replay(1, "");
        }
        if (readCount === 4) {
          capturedRows.push(await readBarRow()); // deselected -> byte-identical to collapsed
          stdin.emit("data", Buffer.from("\x1b[24~")); // close
          return replay(1, "");
        }
        if (readCount === 5) {
          capturedRows.push(await readBarRow()); // closed -> byte-identical to collapsed
          stdin.emit("data", Buffer.from([0x1c]));
        }
        return replay(1, "");
      },
      async state() { return running(true); },
      async write() {},
      async resize() {},
      close() {},
    };
    const code = await runAttach(
      "h2a-alpha",
      {
        connect: async () => client,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => now,
        delay: async (ms) => { now += ms; },
        onResize: () => {},
        offResize: () => {},
      },
      {
        statusBar: { enabled: true, env: {} },
        rightPanel: {
          enabled: true,
          side: "left",
          snapshot: buildRightPanelSnapshot({
            currentSessionId: "h2a-alpha",
            groups: [
              {
                title: "core",
                sessions: [
                  {
                    id: "h2a-alpha",
                    label: "alpha",
                    status: "running",
                    delegatedNames: ["w-a", "w-b"],
                    delegatedChildren: [
                      { id: "j1", label: "w-a", tool: "claude", state: "running", origin: "cli:h2a-delegate" },
                      { id: "j2", label: "w-b", tool: "codex", state: "running", origin: "cli:h2a-delegate" },
                    ],
                  },
                ],
              },
            ],
            decisions: [],
          }),
        },
      },
    );
    expect(code).toBe(0);
    expect(capturedRows[1]).toContain("deleg w-a,w-b");
    expect(capturedRows[2]).toBe(capturedRows[0]);
    expect(capturedRows[3]).toBe(capturedRows[0]);
  });

  it("LH-05 renders full-width observer banner on TTY bar, repaints after ESC # 8, filters switch batch, and handles takeback and stop", async () => {
    const stdin = new FakeInput();
    const stdout = new FakeOutput() as FakeOutput & { isTTY?: boolean };
    stdout.isTTY = true;
    let now = 0;
    let reads = 0;
    let holderKind: "human" | "remote" = "human";
    let status: "running" | "stopping" | "exited" = "running";
    let stopSignal: string | null = null;
    let epoch = 1;
    const writes: string[] = [];
    const acquireCalls: Array<Record<string, unknown>> = [];

    const client: AttachClient = {
      async acquireController(_id, _cid, _act, opts) {
        acquireCalls.push(opts as Record<string, unknown>);
        if ((opts as { takeover?: boolean }).takeover) {
          holderKind = "human";
          epoch += 1;
        }
        return {
          role: "controller",
          id: "h2a-alpha",
          generation: "generation-1",
          incarnation: "1",
          controllerId: "ctrl-1",
          epoch,
        };
      },
      async releaseController() {
        return { id: "h2a-alpha", generation: "generation-1", incarnation: "1", controllerEpoch: epoch };
      },
      async readOutput() {
        reads += 1;
        if (reads === 1) {
          holderKind = "remote";
          epoch = 2;
          return {
            generation: "generation-1",
            incarnation: "1",
            chunks: [{ seq: 1, data: "hello\x1b[cworld" }],
            gap: null,
            latestSeq: 1,
            state: {
              ...running(true),
              incarnation: "1",
              holderKind,
              controllerEpoch: epoch,
              status,
              stopSignal,
            },
          };
        }
        if (reads === 2) {
          return {
            generation: "generation-1",
            incarnation: "1",
            chunks: [{ seq: 2, data: "\x1b#8\x1b[45;1HLINE45" }],
            gap: null,
            latestSeq: 2,
            state: {
              ...running(true),
              incarnation: "1",
              holderKind,
              controllerEpoch: epoch,
              status,
              stopSignal,
            },
          };
        }
        if (reads === 3) {
          // Reports ignored; keystroke takes back
          stdin.emit("data", Buffer.from("\x1b[I"));
          stdin.emit("data", Buffer.from("x"));
          return {
            generation: "generation-1",
            incarnation: "1",
            chunks: [],
            gap: null,
            latestSeq: 2,
            state: {
              ...running(true),
              incarnation: "1",
              holderKind,
              controllerEpoch: epoch,
              status,
              stopSignal,
            },
          };
        }
        if (reads === 4) {
          stdin.emit("data", Buffer.from("y"));
          holderKind = "remote";
          epoch += 1;
          return {
            generation: "generation-1",
            incarnation: "1",
            chunks: [{ seq: 3, data: "again" }],
            gap: null,
            latestSeq: 3,
            state: {
              ...running(true),
              incarnation: "1",
              holderKind,
              controllerEpoch: epoch,
              status,
              stopSignal,
            },
          };
        }
        status = "stopping";
        stopSignal = "SIGTERM";
        return {
          generation: "generation-1",
          incarnation: "1",
          chunks: [],
          gap: null,
          latestSeq: 3,
          state: {
            ...running(false),
            incarnation: "1",
            holderKind: "none",
            controllerEpoch: epoch,
            status,
            stopSignal,
          },
        };
      },
      async state() {
        return {
          ...running(holderKind !== "none"),
          incarnation: "1",
          holderKind,
          controllerEpoch: epoch,
          status,
          stopSignal,
        };
      },
      async write(_l, data) {
        writes.push(data);
      },
      async resize() {},
      close() {},
    };

    const code = await runAttach(
      "h2a-alpha",
      {
        connect: async () => client,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => now,
        delay: async (ms) => { now += ms; },
        onResize: () => {},
        offResize: () => {},
      },
      { statusBar: { enabled: true, env: {} }, rightPanel: false },
    );

    expect(code).toBe(0);
    const out = stdout.chunks.join("");
    expect(out).toContain("remote control active — remote.sent-tech.ca — type to take back" + " ".repeat(57));
    expect(out).not.toContain("\x1b[c");
    expect(out).toContain("session stopped (SIGTERM)");
    expect(out).not.toContain("controller revoked");
    expect(writes).toEqual(["y"]);
    expect(acquireCalls.some((c) => c.passive === true)).toBe(false);
  });

  it("LH-05 launches under remote control on TTY, clamps output, handles empty replay, passive return, disputed return, 40-col truncation, and 0x1c detach", async () => {
    // Part A: launch under remote, empty replay, passive return, disputed return, then detach 0x1c
    const stdinA = new FakeInput();
    const stdoutA = new FakeOutput() as FakeOutput & { isTTY?: boolean };
    stdoutA.isTTY = true;
    let nowA = 0;
    let readsA = 0;
    let holderKindA: "human" | "automation" | "remote" | "none" = "remote";
    let holderIdA = "remote-uuid";
    let epochA = 2;
    const acquireCallsA: Array<Record<string, unknown>> = [];
    const releaseCallsA: number[] = [];
    const resizesA: Array<{ cols: number; rows: number }> = [];

    const clientA: AttachClient = {
      async acquireController(_id, _cid, _act, opts) {
        acquireCallsA.push(opts as Record<string, unknown>);
        if ((opts as { passive?: boolean }).passive && holderKindA !== "none") {
          const { NativeTerminalRemoteError } = await import("./protocol.js");
          throw new NativeTerminalRemoteError({
            code: "operation-failed",
            message: "terminal session already has a controller",
          });
        }
        holderKindA = "human";
        epochA += 1;
        return {
          role: "controller",
          id: "h2a-alpha",
          generation: "generation-1",
          incarnation: "1",
          controllerId: "ctrl-a",
          epoch: epochA,
        };
      },
      async releaseController(l) {
        releaseCallsA.push(l.epoch);
        return { id: "h2a-alpha", generation: "generation-1", incarnation: "1", controllerEpoch: epochA };
      },
      async readOutput() {
        readsA += 1;
        if (readsA === 1) {
          // Empty replay: must not write banner again or anything spurious
          return {
            generation: "generation-1",
            incarnation: "1",
            chunks: [],
            gap: null,
            latestSeq: 0,
            state: {
              ...running(true),
              incarnation: "1",
              holderKind: holderKindA,
              controllerEpoch: epochA,
              status: "running",
              stopSignal: null,
            },
          };
        }
        if (readsA === 2) {
          return {
            generation: "generation-1",
            incarnation: "1",
            chunks: [{ seq: 1, data: "\x1b[45;1HROW45" }],
            gap: null,
            latestSeq: 1,
            state: {
              ...running(true),
              incarnation: "1",
              holderKind: holderKindA,
              controllerEpoch: epochA,
              status: "running",
              stopSignal: null,
            },
          };
        }
        if (readsA === 3) {
          // Remote releases -> passive return -> acquireController({ passive: true })
          holderKindA = "none";
          return {
            generation: "generation-1",
            incarnation: "1",
            chunks: [],
            gap: null,
            latestSeq: 1,
            state: {
              ...running(false),
              incarnation: "1",
              holderKind: "none",
              controllerEpoch: epochA,
              status: "running",
              stopSignal: null,
            },
          };
        }
        if (readsA === 4) {
          // Switch back to remote, then transient automation -> none
          holderKindA = "remote";
          epochA += 1;
          return {
            generation: "generation-1",
            incarnation: "1",
            chunks: [],
            gap: null,
            latestSeq: 1,
            state: {
              ...running(true),
              incarnation: "1",
              holderKind: "remote",
              controllerEpoch: epochA,
              status: "running",
              stopSignal: null,
            },
          };
        }
        if (readsA === 5) {
          holderKindA = "automation";
          holderIdA = "auto-1";
          return {
            generation: "generation-1",
            incarnation: "1",
            chunks: [],
            gap: null,
            latestSeq: 1,
            state: {
              ...running(true),
              incarnation: "1",
              holderKind: "automation",
              controllerEpoch: epochA,
              controller: { controllerId: holderIdA, pid: null, tty: "auto", since: "2026-11-22T00:00:00.000Z" },
              status: "running",
              stopSignal: null,
            },
          };
        }
        if (readsA === 6) {
          // Switch back to remote then detach via 0x1c
          holderKindA = "remote";
          epochA += 1;
          return {
            generation: "generation-1",
            incarnation: "1",
            chunks: [],
            gap: null,
            latestSeq: 1,
            state: {
              ...running(true),
              incarnation: "1",
              holderKind: "remote",
              controllerEpoch: epochA,
              status: "running",
              stopSignal: null,
            },
          };
        }
        stdinA.emit("data", Buffer.from([0x1c]));
        return {
          generation: "generation-1",
          incarnation: "1",
          chunks: [],
          gap: null,
          latestSeq: 1,
        };
      },
      async state() {
        return {
          ...running(holderKindA !== "none"),
          incarnation: "1",
          holderKind: holderKindA,
          controllerEpoch: epochA,
          ...(holderKindA !== "none" ? { controller: { controllerId: holderIdA, pid: null, tty: "other", since: "2026-11-22T00:00:00.000Z" } } : {}),
          status: "running",
          stopSignal: null,
        };
      },
      async write() {},
      async resize(_l, cols, rows) {
        resizesA.push({ cols, rows });
      },
      close() {},
    };

    const codeA = await runAttach(
      "h2a-alpha",
      {
        connect: async () => clientA,
        stdin: stdinA as unknown as NodeJS.ReadStream,
        stdout: stdoutA as unknown as NodeJS.WriteStream,
        now: () => nowA,
        delay: async (ms) => { nowA += ms; },
        onResize: () => {},
        offResize: () => {},
      },
      { statusBar: { enabled: true, env: {} }, rightPanel: false },
    );
    expect(codeA).toBe(0);
    const outA = stdoutA.chunks.join("");
    expect(outA).toContain("remote control active — remote.sent-tech.ca — type to take back" + " ".repeat(57));
    expect(outA).not.toContain("[h2a] remote control active");
    expect(outA).toContain("\x1b[39;1HROW45");
    expect(acquireCallsA.some((c) => c.passive === true)).toBe(true);
    expect(resizesA).toEqual([{ cols: 120, rows: 39 }]);
    expect(releaseCallsA).toEqual([]);

    // Part B: 40-col truncation and replaced incarnation notice
    const stdinB = new FakeInput();
    const stdoutB = { columns: 40, rows: 20, isTTY: true, chunks: [] as string[], write(c: string) { this.chunks.push(String(c)); return true; } };
    let readsB = 0;
    let nowB = 0;
    const clientB: AttachClient = {
      async acquireController() {
        throw new Error("must not acquire when launched under remote");
      },
      async releaseController() {
        return { id: "h2a-alpha", generation: "generation-1", incarnation: "1", controllerEpoch: 2 };
      },
      async readOutput() {
        readsB += 1;
        return {
          generation: "generation-1",
          incarnation: readsB === 1 ? "1" : "2",
          chunks: [],
          gap: null,
          latestSeq: 0,
          state: {
            ...running(true),
            incarnation: readsB === 1 ? "1" : "2",
            holderKind: "remote",
            controllerEpoch: 2,
            status: "running",
            stopSignal: null,
          },
        };
      },
      async state() {
        return {
          ...running(true),
          incarnation: "1",
          holderKind: "remote",
          controllerEpoch: 2,
          status: "running",
          stopSignal: null,
        };
      },
      async write() {},
      async resize() {},
      close() {},
    };
    const codeB = await runAttach(
      "h2a-alpha",
      {
        connect: async () => clientB,
        stdin: stdinB as unknown as NodeJS.ReadStream,
        stdout: stdoutB as unknown as NodeJS.WriteStream,
        now: () => nowB,
        delay: async (ms) => { nowB += ms; },
        onResize: () => {},
        offResize: () => {},
      },
      { statusBar: { enabled: true, env: {} }, rightPanel: false },
    );
    expect(codeB).toBe(0);
    const outB = stdoutB.chunks.join("");
    expect(outB).toContain("remote control active — remote.sent-tech");
    expect(outB).not.toContain("type to take back");
    expect(outB).toContain("controller released or session replaced");
  });

  it("forwards terminalResponder: true only for interactive non-dumb TTYs and filters catch-up <= responderFromSeq", async () => {
    const stdin = new FakeInput();
    Object.defineProperty(stdin, "isTTY", { value: true });
    const stdout = new FakeOutput();
    Object.defineProperty(stdout, "isTTY", { value: true });
    let now = 1_760_000_000_000;
    let reads = 0;
    const acquireCalls: unknown[] = [];
    const lease = {
      role: "controller" as const,
      id: "h2a-resp",
      generation: "g-1",
      incarnation: "1",
      controllerId: "c-resp",
      epoch: 1,
      responderFromSeq: 1,
    };

    const client = {
      async state() {
        return {
          id: "h2a-resp",
          generation: "g-1",
          incarnation: "1",
          pid: 4242,
          status: reads > 1 ? ("exited" as const) : ("running" as const),
          latestSeq: 1,
          exit: reads > 1 ? { exitCode: 0 } : null,
          stopSignal: null,
          controlled: reads <= 1,
        };
      },
      async acquireController(_id: string, _cid: string, _act: string, opts: unknown) {
        acquireCalls.push(opts);
        return lease;
      },
      async releaseController() {
        return { id: "h2a-resp", generation: "g-1", incarnation: "1", controllerEpoch: 1 };
      },
      async readOutput() {
        reads += 1;
        if (reads === 1) {
          return {
            generation: "g-1",
            incarnation: "1",
            gap: null,
            latestSeq: 2,
            chunks: [
              { seq: 1, data: "CATCH\x1b[c\x1b[>4;?m\x1b[6n" },
              { seq: 2, data: "LIVE\x1b[6n" },
            ],
          };
        }
        return { generation: "g-1", incarnation: "1", gap: null, latestSeq: 2, chunks: [] };
      },
      async write() {},
      async resize() {},
      close() {},
    } as unknown as AttachClient;

    const prevTerm = process.env["TERM"];
    process.env["TERM"] = "xterm-256color";
    try {
      const code = await runAttach(
        "h2a-resp",
        {
          connect: async () => client,
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
          now: () => now,
          delay: async (ms) => { now += ms; },
          onResize: () => {},
          offResize: () => {},
        },
        { statusBar: false, rightPanel: false },
      );
      expect(code).toBe(0);
      expect(acquireCalls[0]).toMatchObject({ terminalResponder: true });
      const out = stdout.chunks.join("");
      expect(out).toContain("CATCHLIVE\x1b[6n");
      expect(out).not.toContain("\x1b[c");
      expect(out).not.toContain("\x1b[>4;?m");
    } finally {
      if (prevTerm === undefined) delete process.env["TERM"];
      else process.env["TERM"] = prevTerm;
    }
  });
});
