import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-ignore Shared JS qualification helper; tests are outside the production build.
import { assertIsolatedEnvironment, createPrivateTestDirectory, nativeQualificationRoot } from "../../../h2a/test/helpers/native-isolation.js";
import { NativeTerminalClient } from "./client.js";
import { readProcessStartTime } from "./host.js";
import { appendHostJournal, getDroppedJournalEntriesCount, getRuntimeVersion, MAX_HOST_JOURNAL_BYTES, readHostJournal, resolveHostJournalPath } from "./journal.js";
// The writer factory is imported from dist like every spawned fixture binary
// below: vitest executes this file as TS source, and a plain node fork of a
// .ts module dies with ERR_UNKNOWN_FILE_EXTENSION. Production always forks
// the compiled module, so the dist factory is the faithful unit under test.
import { createHostJournalWriter, WRITER_SETTLE_MS } from "../../dist/native-terminal/journal.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, openSync: vi.fn(fs.openSync) };
});

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const qualRoot = nativeQualificationRoot;
const entry = join(repo, "packages/h2a-runtime/dist/native-terminal/process.js");
const journalModule = pathToFileURL(join(repo, "packages/h2a-runtime/dist/native-terminal/journal.js")).href;
const processModule = pathToFileURL(entry).href;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

function fixture(parent = qualRoot) {
  const root = createPrivateTestDirectory("j", parent);
  const env: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: join(root, "h"),
    XDG_RUNTIME_DIR: root, XDG_STATE_HOME: join(root, "s"), XDG_CONFIG_HOME: join(root, "c"),
    H2A_NATIVE_SOCKET: join(root, "nt.sock"), TMPDIR: join(root, "t"), REMOTE_CLI_CONFIG_HOME: join(root, "c"), TERM: "xterm-256color" };
  assertIsolatedEnvironment(env, qualRoot);
  for (const path of Object.values(env).filter(path => path.startsWith(root) && path !== env.H2A_NATIVE_SOCKET)) mkdirSync(path, { recursive: true, mode: 0o700 });
  const log = resolveHostJournalPath(env), socket = join(root, "nt.sock");
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  cleanups.push(async () => { rmSync(root, { recursive: true, force: true }); });
  return { root, env, log, socket };
}
async function eventually(predicate: () => boolean, detail?: () => string) {
  const end = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() >= end) {
      const extra = detail ? `: ${detail()}` : "";
      throw new Error(`expected journal/host observation did not arrive${extra}`);
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
function child(args: string[], env: Record<string, string>, ipc = false) {
  assertIsolatedEnvironment(env, qualRoot);
  const handle = spawn(process.execPath, args, { env, cwd: env.HOME,
    stdio: ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  handle.stdout.on("data", data => { stdout += data; }); handle.stderr.on("data", data => { stderr += data; });
  const closed = once(handle, ipc ? "exit" : "close");
  cleanups.push(async () => {
    if (handle.exitCode === null && handle.signalCode === null) handle.kill("SIGTERM");
    await closed;
  });
  return { process: handle, closed, output: () => ({ stdout, stderr }) };
}
function startEntry() {
  return { event: "start" as const, pid: process.pid, startTime: readProcessStartTime(process.pid)!,
    version: getRuntimeVersion(), codePath: entry, socket: "nt.sock", generation: "journal-test" };
}

describe("native host life journal", () => {
  it("should exit when parent IPC disconnected before the writer module loaded", async () => {
    const f = fixture(), preload = join(f.root, "disconnected.mjs");
    writeFileSync(preload, `import { once } from 'node:events';
      import { isMainThread, MessageChannel } from 'node:worker_threads';
      if (isMainThread && process.argv[2] === '--native-host-journal-writer') {
        const keepAlive = new MessageChannel();
        keepAlive.port1.on('message', () => {});
        const disconnected = once(process, 'disconnect');
        process.send('ready');
        await disconnected;
        await import(${JSON.stringify(journalModule)});
        keepAlive.port1.close(); keepAlive.port2.close();
      }`);
    const writer = child([fileURLToPath(journalModule), "--native-host-journal-writer", f.log],
      { ...f.env, NODE_OPTIONS: `--import=${preload}` }, true);
    expect((await once(writer.process, "message"))[0]).toBe("ready");
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 1_000);
    try {
      const exited = once(writer.process, "exit", { signal: deadline.signal });
      writer.process.disconnect();
      expect((await exited)[0]).toBe(0);
    } finally { clearTimeout(timer); }
  });
  it("should reject an aliased fixture parent before any journal fixture writes", () => {
    const lab = createPrivateTestDirectory("a");
    const outside = join(repo, "packages/h2a-runtime/src/native-terminal", "fictional-journal-parent");
    const alias = join(lab, "journal-alias");
    symlinkSync(outside, alias);
    try {
      expect(() => fixture(alias)).toThrow(/REFUSING/);
      expect(existsSync(outside), "refusal must precede the first mkdir/mkdtemp").toBe(false);
    } finally { rmSync(lab, { recursive: true, force: true }); }
  });
  it("should reject all unsafe isolation variables including symlinks", () => {
    const f = fixture();
    for (const key of ["HOME", "XDG_RUNTIME_DIR", "XDG_STATE_HOME", "XDG_CONFIG_HOME"]) {
      for (const path of ["/home/owner", "/home/owner/.local/state", "/home/owner/.config",
        "/home/owner/.cache-tmp/h2a-test", "/run/user/1000/h2a-nt"]) {
        expect(() => assertIsolatedEnvironment({ ...f.env, [key]: path }, qualRoot)).toThrow(/REFUSING/);
      }
      const link = join(f.root, key); symlinkSync("/home/owner/.local/state", link);
      expect(() => assertIsolatedEnvironment({ ...f.env, [key]: join(link, "h2a") }, qualRoot)).toThrow(/REFUSING/);
    }
  });
  it("should use XDG state or HOME fallback and report the real package version", () => {
    expect(resolveHostJournalPath({ HOME: "/lab/home", XDG_STATE_HOME: "/lab/state" })).toBe("/lab/state/h2a/native-host.log");
    expect(resolveHostJournalPath({ HOME: "/lab/home" })).toBe("/lab/home/.local/state/h2a/native-host.log");
    expect(getRuntimeVersion()).toBe(JSON.parse(readFileSync(join(repo, "packages/h2a-runtime/package.json"), "utf8")).version);
  });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) it(`should record real start, ${signal}, clean stop and exit`, async () => {
    const f = fixture(), host = child([entry, "--socket", f.socket, "--generation", "life-test"], f.env);
    await eventually(() => host.output().stdout.includes("h2a.native-terminal.ready"));
    const client = await NativeTerminalClient.connect(f.socket);
    try { expect((await client.ping()).hostPid).toBe(host.process.pid); } finally { client.close(); }
    await eventually(() => readHostJournal(f.log).some(e => e.event === "start"));
    const start = readHostJournal(f.log)[0]!;
    expect(start).toMatchObject({ event: "start", pid: host.process.pid, startTime: readProcessStartTime(host.process.pid!),
      version: getRuntimeVersion(), codePath: entry, socket: f.socket, generation: "life-test" });
    host.process.kill(signal); expect((await host.closed)[0]).toBe(0);
    await eventually(() => readHostJournal(f.log).at(-1)?.event === "exit");
    const entries = readHostJournal(f.log);
    expect(entries.map(e => e.event)).toEqual(["start", "signal", "stop", "exit"]);
    expect(entries[1]).toMatchObject({ signal }); expect(entries[2]).toMatchObject({ clean: true });
    expect(entries[3]).toMatchObject({ exitCode: 0, cause: "clean-stop" });
    for (const e of entries) expect(e).toMatchObject({ pid: host.process.pid, startTime: (start as any).startTime });
    expect(statSync(f.log).mode & 0o777).toBe(0o600);
  });
  for (const failure of ["exception", "rejection", "abort"] as const) it(`should record only observed facts for a real host ${failure}`, async () => {
    const f = fixture(), script = join(f.root, "crash.mjs"), secret = "vR9z7Q2p4L6w8N3x";
    const action = failure === "abort" ? "process.abort()" : failure === "rejection"
      ? `Promise.reject(new Error(${JSON.stringify(secret)}))` : `(() => { throw new Error(${JSON.stringify(secret)}); })()`;
    writeFileSync(script, `import {runNativeTerminalHostProcess} from ${JSON.stringify(processModule)};
      await runNativeTerminalHostProcess([process.execPath, ${JSON.stringify(entry)}, '--socket', ${JSON.stringify(f.socket)}]);
      process.on('SIGUSR1', () => { ${action}; });
      process.send('crash-handler-ready', () => process.disconnect());`);
    const host = child([script], { ...f.env, PRIVATE_VALUE: secret }, true);
    // Bound each IPC/exit wait and attach step/journal diagnostics to every
    // observation poll so a stall under full-suite trust-root load always names
    // the exact step, exit status, journal contents, and fixture output.
    const boundedStep = <T>(step: string, pending: Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(
          `real host ${failure} fixture stalled at ${step}: ${JSON.stringify(host.output())}`)), 20_000);
        pending.then(
          (value) => { clearTimeout(timer); resolve(value); },
          (error) => { clearTimeout(timer); reject(error); },
        );
      });
    expect(((await boundedStep("crash-handler-ready", once(host.process, "message"))) as unknown[])[0]).toBe("crash-handler-ready");
    await eventually(
      () => readHostJournal(f.log).some(e => e.event === "start"),
      () => `start entry for ${failure}; events=${JSON.stringify(readHostJournal(f.log).map(e => e.event))} output=${JSON.stringify(host.output())}`,
    );
    host.process.kill("SIGUSR1");
    const [code, signal] = await boundedStep("host exit", host.closed);
    if (failure !== "abort") {
      await eventually(
        () => readHostJournal(f.log).at(-1)?.event === "exit",
        () => `exit entry for ${failure} (code=${String(code)}, signal=${String(signal)}); events=${JSON.stringify(readHostJournal(f.log).map(e => e.event))} output=${JSON.stringify(host.output())}`,
      );
    }
    const events = readHostJournal(f.log);
    expect(readFileSync(f.log, "utf8")).not.toContain(secret);
    if (failure === "abort") {
      expect(signal).toBe("SIGABRT"); expect(events.map(e => e.event)).toEqual(["start"]);
      expect(events).not.toContainEqual(expect.objectContaining({ signal: "SIGKILL" }));
    } else {
      expect(code).toBe(1);
      const kind = failure === "exception" ? "uncaughtException" : "unhandledRejection";
      expect(events.map(e => e.event)).toEqual(["start", kind, "exit"]);
      expect(events[1]).toMatchObject({ error: "[REDACTED]" }); expect((events[1] as any).stack).toContain(":");
      expect(events[2]).toMatchObject({ exitCode: 1, cause: kind });
    }
    // 60 s covers the worst attributed stall (20 s per bounded step plus the
    // two 5 s `eventually` polls) so the test timeout never fires first and
    // hides which step stalled.
  }, 60_000);
  it("should drain crash and exit entries when post-mortem journal I/O exceeds HOST_JOURNAL_DRAIN_MS", async () => {
    // Regression for trust-root run 44986923500: a dying host cannot flush
    // before exit, so both the crash entry and the exit entry must drain after
    // parent IPC disconnect. Reusing the 100 ms host flush cap as the writer's
    // post-disconnect timer killed the writer mid-drain under CI contention and
    // dropped the `exit` record permanently.
    const f = fixture(), script = join(f.root, "slow-crash.mjs"), preload = join(f.root, "slow-drain.mjs");
    writeFileSync(preload, `import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { isMainThread } from 'node:worker_threads';
      if (!isMainThread) {
        let opens = 0;
        const open = fs.openSync;
        fs.openSync = (path, ...args) => {
          if (String(path) === ${JSON.stringify(`${f.log}.lock`)} && ++opens >= 2) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
          }
          return open(path, ...args);
        };
        syncBuiltinESMExports();
      }`);
    writeFileSync(script, `import {runNativeTerminalHostProcess} from ${JSON.stringify(processModule)};
      await runNativeTerminalHostProcess([process.execPath, ${JSON.stringify(entry)}, '--socket', ${JSON.stringify(f.socket)}]);
      process.on('SIGUSR1', () => { Promise.reject(new Error('slow-drain-probe')); });
      process.send('crash-handler-ready', () => process.disconnect());`);
    const host = child([script], { ...f.env, NODE_OPTIONS: `--import=${preload}` }, true);
    expect((await once(host.process, "message"))[0]).toBe("crash-handler-ready");
    await eventually(
      () => readHostJournal(f.log).some(e => e.event === "start"),
      () => `start entry for slow-drain; events=${JSON.stringify(readHostJournal(f.log).map(e => e.event))}`,
    );
    host.process.kill("SIGUSR1");
    const [code, signal] = await host.closed;
    expect(code).toBe(1);
    expect(signal).toBeNull();
    await eventually(
      () => readHostJournal(f.log).at(-1)?.event === "exit",
      () => `exit entry for slow-drain; events=${JSON.stringify(readHostJournal(f.log).map(e => e.event))}`,
    );
    const events = readHostJournal(f.log);
    expect(events.map(e => e.event)).toEqual(["start", "unhandledRejection", "exit"]);
    expect(events[2]).toMatchObject({ exitCode: 1, cause: "unhandledRejection" });
  }, 20_000);
  it("should drain the exit entry when host dies before writer ack hits EPIPE", async () => {
    // Regression: when the dying host closes its IPC socketpair end right
    // after sending `exit` and before the writer reads EOF (`disconnect`), the
    // writer's `process.send(written)` ack for `unhandledRejection` sees
    // `process.connected === true` and hits EPIPE, crashing the writer with an
    // unhandled `'error'` event before `exit` finishes draining.
    const f = fixture(), script = join(f.root, "epipe-crash.mjs"), preload = join(f.root, "epipe-fault.mjs");
    const hostExitReady = join(f.root, "host-in-exit"), releaseHost = join(f.root, "release-host");
    writeFileSync(preload, `import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { isMainThread } from 'node:worker_threads';
      if (isMainThread && process.argv[2] === '--native-host-journal-writer' && process.send) {
        const origSend = process.send.bind(process);
        const hostPid = process.ppid;
        let sends = 0;
        process.send = (...args) => {
          sends += 1;
          if (sends === 2) {
            const deadline = Date.now() + 3_000;
            while (!fs.existsSync(${JSON.stringify(hostExitReady)}) && Date.now() < deadline) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
            }
            fs.writeFileSync(${JSON.stringify(releaseHost)}, 'go');
            const hasProc = fs.existsSync('/proc');
            while (Date.now() < deadline) {
              try {
                if (hasProc) {
                  if (fs.readFileSync('/proc/' + hostPid + '/stat', 'utf8').split(') ').at(-1)?.startsWith('Z ')) break;
                } else {
                  process.kill(hostPid, 0);
                }
              } catch { break; }
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
            }
          }
          return origSend(...args);
        };
      } else if (!isMainThread) {
        let opens = 0;
        const open = fs.openSync;
        fs.openSync = (path, ...args) => {
          if (String(path) === ${JSON.stringify(`${f.log}.lock`)} && ++opens >= 3) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
          }
          return open(path, ...args);
        };
        syncBuiltinESMExports();
      }`);
    writeFileSync(script, `import fs from 'node:fs';
      import {runNativeTerminalHostProcess} from ${JSON.stringify(processModule)};
      await runNativeTerminalHostProcess([process.execPath, ${JSON.stringify(entry)}, '--socket', ${JSON.stringify(f.socket)}]);
      process.on('exit', () => {
        fs.writeFileSync(${JSON.stringify(hostExitReady)}, '1');
        const deadline = Date.now() + 3_000;
        while (!fs.existsSync(${JSON.stringify(releaseHost)}) && Date.now() < deadline) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
        }
      });
      process.on('SIGUSR1', () => { Promise.reject(new Error('epipe-ack-probe')); });
      process.send('crash-handler-ready', () => process.disconnect());`);
    const host = child([script], { ...f.env, NODE_OPTIONS: `--import=${preload}` }, true);
    expect((await once(host.process, "message"))[0]).toBe("crash-handler-ready");
    await eventually(
      () => readHostJournal(f.log).some(e => e.event === "start"),
      () => `start entry for epipe-ack; events=${JSON.stringify(readHostJournal(f.log).map(e => e.event))}`,
    );
    host.process.kill("SIGUSR1");
    const [code, signal] = await host.closed;
    expect(code).toBe(1);
    expect(signal).toBeNull();
    await eventually(
      () => readHostJournal(f.log).at(-1)?.event === "exit",
      () => `exit entry for epipe-ack; events=${JSON.stringify(readHostJournal(f.log).map(e => e.event))}`,
    );
    const events = readHostJournal(f.log);
    expect(events.map(e => e.event)).toEqual(["start", "unhandledRejection", "exit"]);
    expect(events[2]).toMatchObject({ exitCode: 1, cause: "unhandledRejection" });
  }, 20_000);
  it("should label an unobserved exit cause unknown without inventing a signal", async () => {
    const f = fixture(), script = join(f.root, "exit.mjs");
    writeFileSync(script, `import {runNativeTerminalHostProcess} from ${JSON.stringify(processModule)};
      await runNativeTerminalHostProcess([process.execPath, ${JSON.stringify(entry)}, '--socket', ${JSON.stringify(f.socket)}]);
      process.on('SIGUSR1', () => process.exit(7));
      process.send('exit-handler-ready', () => process.disconnect());`);
    const host = child([script], f.env, true);
    expect((await once(host.process, "message"))[0]).toBe("exit-handler-ready");
    await eventually(() => readHostJournal(f.log).some(e => e.event === "start"));
    const exited = once(host.process, "exit", { signal: AbortSignal.timeout(1_000) });
    host.process.kill("SIGUSR1");
    try { expect((await exited)[0]).toBe(7); }
    catch (error) {
      throw new Error(`explicit exit fixture did not exit: ${JSON.stringify(host.output())}`, { cause: error });
    }
    await eventually(() => readHostJournal(f.log).at(-1)?.event === "exit");
    expect(readHostJournal(f.log).at(-1)).toMatchObject({ event: "exit", exitCode: 7, cause: "unknown" });
    expect(readFileSync(f.log, "utf8")).not.toContain("SIGKILL");
  });
  it("should keep a real host usable when journal storage is unavailable", async () => {
    const f = fixture(), blocked = join(f.root, "blocked"); writeFileSync(blocked, "not a directory");
    const host = child([entry, "--socket", f.socket], { ...f.env, XDG_STATE_HOME: blocked });
    await eventually(() => host.output().stdout.includes("h2a.native-terminal.ready"));
    const client = await NativeTerminalClient.connect(f.socket);
    try { expect((await client.ping()).hostPid).toBe(host.process.pid); } finally { client.close(); }
    host.process.kill("SIGTERM"); expect((await host.closed)[0]).toBe(0);
  });
  it("should settle the writer so post-shutdown writes never touch storage", async () => {
    // Locks the graceful-shutdown contract: once settle() resolves, no writer
    // survives to resurrect torn-down storage (the ENOTEMPTY race of the
    // blocked-storage host above). Post-settle writes are drops, never I/O.
    const f = fixture(), dir = join(f.root, "settled"), logPath = join(dir, "native-host.log");
    const identity = { pid: process.pid, startTime: readProcessStartTime(process.pid) ?? "unknown" as const, generation: "settle-test" };
    const writer = createHostJournalWriter(logPath);
    writer.write({ ...identity, event: "start", version: getRuntimeVersion(), codePath: entry, socket: join(f.root, "nt.sock") });
    await writer.flush();
    // A cold writer (fork + module load + Worker spawn) can miss the 100 ms
    // flush deadline: poll like every sibling host test instead of asserting
    // synchronously.
    await eventually(() => existsSync(logPath));
    await writer.settle();
    rmSync(dir, { recursive: true, force: true });
    writer.write({ ...identity, event: "stop", clean: true });
    // flush() must resolve with no worker left: post-settle writes are drops.
    await writer.flush();
    // One full settle window of quiescence: a live writer flushes within its
    // HOST_JOURNAL_DRAIN_MS cycle, so nothing may resurrect the tree.
    await new Promise(resolve => setTimeout(resolve, WRITER_SETTLE_MS));
    expect(existsSync(dir)).toBe(false);
  });
  it("should bound shutdown and keep host callbacks off disk when the journal writer is blocked", async () => {
    const f = fixture(), preload = join(f.root, "block.mjs"), marker = join(f.root, "blocked.jsonl");
    writeFileSync(preload, `import fs from 'node:fs';
      import {syncBuiltinESMExports} from 'node:module';
      import {isMainThread} from 'node:worker_threads';
      const open = fs.openSync;
      fs.openSync = (path, ...args) => {
        if (String(path) === ${JSON.stringify(`${f.log}.lock`)}) {
          fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({pid:process.pid,isMainThread})+'\\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        return open(path, ...args);
      }; syncBuiltinESMExports();`);
    const host = child([entry, "--socket", f.socket], { ...f.env, NODE_OPTIONS: `--import=${preload}` });
    await eventually(() => host.output().stdout.includes("h2a.native-terminal.ready") && existsSync(marker));
    const client = await NativeTerminalClient.connect(f.socket);
    try { expect((await client.ping()).hostPid).toBe(host.process.pid); } finally { client.close(); }
    host.process.kill("SIGTERM");
    const closedInTime = await Promise.race([host.closed.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1500))]);
    if (!closedInTime) { host.process.kill("SIGKILL"); await host.closed; }
    expect(closedInTime, "a blocked journal must not retain the host after SIGTERM").toBe(true);
    const attempts = readFileSync(marker, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(attempts)
      .not.toContainEqual({ pid: host.process.pid, isMainThread: true });
    // Only PIDs emitted by this fixture's blocked writer are inspected.
    await eventually(() => attempts.every(({ pid }) => {
      try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.startsWith("Z "); }
      catch (error) { if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return true; throw error; }
    }));
  });
  it("should preserve a live writer lock while a real host serves and stops", async () => {
    const f = fixture(), lock = `${f.log}.lock`, token = `${process.pid}:holder`;
    writeFileSync(lock, token); utimesSync(lock, new Date(0), new Date(0));
    const host = child([entry, "--socket", f.socket], f.env);
    await eventually(() => host.output().stdout.includes("h2a.native-terminal.ready"));
    const client = await NativeTerminalClient.connect(f.socket);
    try { for (let i = 0; i < 3; i++) expect((await client.ping()).hostPid).toBe(host.process.pid); }
    finally { client.close(); }
    host.process.kill("SIGTERM"); expect((await host.closed)[0]).toBe(0);
    expect(readFileSync(lock, "utf8")).toBe(token); expect(existsSync(f.log)).toBe(false);
  });
  it("should record a real startup failure without calling it an uncaught exception", async () => {
    const f = fixture(), preload = join(f.root, "ready-journal.mjs");
    const hostExit = join(f.root, "host-exit");
    // Classification needs a healthy writer. A cold writer can legitimately
    // miss the host's 100 ms best-effort drain; qualify its real IPC/I/O first.
    writeFileSync(preload, `import cp from 'node:child_process';
      import { once } from 'node:events';
      import { rmSync, writeFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { isMainThread } from 'node:worker_threads';
      const file = ${JSON.stringify(fileURLToPath(journalModule))}, log = ${JSON.stringify(f.log)};
      if (isMainThread && process.argv[2] === '--native-host-journal-writer') {
        await import(${JSON.stringify(journalModule)});
        process.send?.({ fixtureReady: true });
      } else if (isMainThread && process.argv[1] === ${JSON.stringify(entry)}) {
        const fork = cp.fork, writer = fork(file, ['--native-host-journal-writer', log],
          { execArgv: process.execArgv, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        process.once('exit', () => writeFileSync(${JSON.stringify(hostExit)},
          writer.exitCode !== null || writer.signalCode !== null ? 'writer closed' : 'writer alive'));
        if ((await once(writer, 'message'))[0]?.fixtureReady !== true) throw Error('writer not ready');
        const written = once(writer, 'message');
        writer.send({ event: 'exit', pid: process.pid, startTime: '0', generation: 'fixture-warmup', exitCode: 0, cause: 'unknown' });
        if ((await written)[0] !== true) throw Error('writer unavailable');
        rmSync(log);
        cp.fork = (...args) => args[0] === file && args[1]?.[0] === '--native-host-journal-writer' && args[1]?.[1] === log
          ? writer : fork(...args);
        syncBuiltinESMExports();
      }`);
    const host = child(["--import", preload, entry, "--unknown-option"], f.env);
    expect((await host.closed)[0]).toBe(1);
    expect(readFileSync(hostExit, "utf8")).toBe("writer closed");
    const events = readHostJournal(f.log);
    expect(events.map(row => row.event)).toEqual(["startupError", "exit"]);
    expect(events[0]).toMatchObject({ error: "[REDACTED]" });
    expect(events[1]).toMatchObject({ exitCode: 1, cause: "startupError" });
  });
  it("should persist a listener failure classification and normalize an unknown kind", () => {
    const f = fixture();
    appendHostJournal({ event: "listenerFailure", pid: process.pid, generation: "stack-test",
      kind: "unknown", errno: undefined }, f.log);
    appendHostJournal({ event: "listenerFailure", pid: process.pid, generation: "stack-test",
      kind: "unusable", errno: "EADDRINUSE" }, f.log);
    appendHostJournal({ event: "listenerFailure", pid: process.pid, generation: "stack-test",
      kind: "hostile-invented-kind", errno: "EHOSTILE" } as never, f.log);
    const rows = readHostJournal(f.log);
    expect(rows.map(row => row.event)).toEqual(["listenerFailure", "listenerFailure", "listenerFailure"]);
    expect(rows[0]).toMatchObject({ kind: "unknown" });
    expect(rows[0]).not.toHaveProperty("errno");
    expect(rows[1]).toMatchObject({ kind: "unusable", errno: "EADDRINUSE" });
    expect(rows[2]).toMatchObject({ kind: "unknown", errno: "EHOSTILE" });
  });
  it("should redact arbitrary diagnostics, Basic/Bearer, cookies, tokens, keys and env through an allowlist", () => {
    const f = fixture(), secret = "qZ8r2V7w4M1n9L6x", basic = Buffer.from(`user:${secret}`).toString("base64");
    for (const error of [secret, `Authorization: Basic ${basic}`, `Authorization: Bearer ${secret}`,
      `Cookie: session=${secret}`, `Set-Cookie: session=${secret}`, `api_key=${secret}`, `token=${secret}`, `PRIVATE_VALUE=${secret}`]) {
      appendHostJournal({ event: "uncaughtException", pid: process.pid, generation: "test", error,
        stack: `${error}\n    at ${secret} (file:///private/${secret}.js:4:2)`, env: { PRIVATE_VALUE: secret },
        headers: { Authorization: error }, token: secret } as any, f.log);
    }
    const raw = readFileSync(f.log, "utf8");
    expect(raw).not.toContain(secret); expect(raw).not.toContain(basic); expect(raw).not.toContain("PRIVATE_VALUE");
    expect(readHostJournal(f.log)).toHaveLength(8);
    for (const row of readHostJournal(f.log)) {
      expect(row).toMatchObject({ error: "[REDACTED]", stack: "[REDACTED]" });
      expect(row).not.toHaveProperty("env"); expect(row).not.toHaveProperty("headers"); expect(row).not.toHaveProperty("token");
    }
  });
  for (const kind of ["traversal", "external-symlink", "directory", "internal-symlink"] as const) {
    it(`should canonicalize verified stack files and redact an existing ${kind} sentinel`, () => {
      const f = fixture(), sentinel = "pQ7r4V9n2M6x8Z5s", source = fileURLToPath(new URL("../", import.meta.url));
      expect(Object.values(process.env).some(value => value?.includes(sentinel))).toBe(false);
      const stackDir = join(source, ".stack-test");
      mkdirSync(stackDir, { recursive: true, mode: 0o700 });
      const target = join(f.root, `${sentinel}.mjs`), alias = join(stackDir, `r2-${kind}-${sentinel}.mjs`);
      writeFileSync(target, "export {};\n");
      let path: string;
      if (kind === "traversal") path = `${source}../../../${relative(repo, target)}`;
      else {
        if (kind === "directory") mkdirSync(alias, { mode: 0o700 });
        else symlinkSync(kind === "external-symlink" ? target : fileURLToPath(new URL("./journal.ts", import.meta.url)), alias);
        path = alias;
      }
      // This fixture tests canonicalization, independently of ambient CI
      // secrets (GITHUB_WORKSPACE can redact the entire checkout path).
      // The separate redaction tests keep exercising secret removal.
      const verifiedPath = fileURLToPath(new URL("./journal.ts", import.meta.url));
      const overlappingEnv = Object.entries(process.env).filter(([, value]) => value && value.length >= 4 && verifiedPath.includes(value));
      for (const [key] of overlappingEnv) delete process.env[key];
      try {
        appendHostJournal({ event: "uncaughtException", pid: process.pid, startTime: 1,
          generation: "stack-test", error: "untrusted diagnostic", stack: `Error\n    at forged (${path}:4:2)`, codePath: entry }, f.log);
        const row = readHostJournal(f.log)[0] as any;
        expect(readFileSync(f.log, "utf8")).not.toContain(sentinel);
        expect(row.stack).toBe(kind === "internal-symlink" ? `at ${verifiedPath}:4:2` : "[REDACTED]");
      } finally {
        for (const [key, value] of overlappingEnv) process.env[key] = value;
        if (kind !== "traversal") rmSync(alias, { recursive: true, force: true });
      }
    });
  }
  it("should try a live writer lock once per append, even when the lock is old", () => {
    const f = fixture(), lock = `${f.log}.lock`, token = `${process.pid}:live`;
    writeFileSync(lock, token); utimesSync(lock, new Date(0), new Date(0));
    const before = getDroppedJournalEntriesCount();
    const open = vi.mocked(openSync);
    const entry = startEntry();
    for (let i = 0; i < 5; i++) {
      open.mockClear();
      expect(appendHostJournal(entry, f.log)).toBe(false);
      expect(open.mock.calls.filter(([path]) => path === lock)).toHaveLength(1);
    }
    expect(readFileSync(lock, "utf8")).toBe(token); expect(existsSync(f.log)).toBe(false);
    expect(getDroppedJournalEntriesCount() - before).toBe(5);
    rmSync(lock); appendHostJournal(startEntry(), f.log);
    expect(readHostJournal(f.log)).toContainEqual(expect.objectContaining({ event: "dropped", count: expect.any(Number) }));
    expect(getDroppedJournalEntriesCount()).toBe(before + 5);
  });
  it("should redact non-enumerated credential variants in free text", () => {
    // rev350r2 constat 1 (ported motif): generation/socket/version/codePath go
    // through the same fail-closed patterns as the crash-log rows.
    const f = fixture(), secret = "j0Probe-S3cret-7y5w";
    expect(process.env["H2A_JOURNAL_ABSENT"]).toBeUndefined();
    const generation = [
      `--access_token ${secret}`,
      `{"Authorization":"${secret}"}`,
      `'password': '${secret}'`,
      `pwd=${secret}`,
      `password=p@ss,word${secret}`,
      `-----BEGIN PRIVATE KEY-----\n${secret}\n-----END PRIVATE KEY-----`,
    ].join(" ");
    appendHostJournal({ event: "start", pid: process.pid, startTime: 1,
      version: "0.98.6", codePath: entry, socket: "nt.sock", generation }, f.log);
    const raw = readFileSync(f.log, "utf8");
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain("BEGIN PRIVATE KEY");
    expect(readHostJournal(f.log)).toHaveLength(1);
  });
  it("should read the rotated host journal (.1) before the current one", () => {
    // rev350r2 constat 3: a crash followed by rotation + restart must stay
    // visible to `h2a logs` instead of showing only the healthy `start`.
    const f = fixture();
    const row = (generation: string) => ({ event: "start" as const, pid: process.pid, startTime: 1,
      version: "0.98.6", codePath: entry, socket: "nt.sock", generation });
    appendHostJournal(row("gen-old-crash"), f.log);
    renameSync(f.log, `${f.log}.1`);
    appendHostJournal(row("gen-new"), f.log);
    const generations = readHostJournal(f.log).map(entry => (entry as { generation?: string }).generation);
    expect(generations).toEqual(["gen-old-crash", "gen-new"]);
  });
  it("should drop on ambiguous orphan locks without a racy unlink", () => {
    const f = fixture(), lock = `${f.log}.lock`; writeFileSync(lock, "99999999:old");
    const before = getDroppedJournalEntriesCount(); appendHostJournal(startEntry(), f.log);
    expect(existsSync(f.log)).toBe(false); expect(readFileSync(lock, "utf8")).toBe("99999999:old");
    expect(getDroppedJournalEntriesCount()).toBe(before + 1);
  });
  it("should count storage failures and refuse symlink journals", () => {
    const f = fixture(), target = join(f.root, "target"); writeFileSync(target, "untouched"); symlinkSync(target, f.log);
    const before = getDroppedJournalEntriesCount(); expect(() => appendHostJournal(startEntry(), f.log)).not.toThrow();
    expect(readFileSync(target, "utf8")).toBe("untouched"); expect(getDroppedJournalEntriesCount()).toBe(before + 1);
  });
  it("should rotate at one MB under lock with private modes", () => {
    const f = fixture(); writeFileSync(f.log, "x".repeat(MAX_HOST_JOURNAL_BYTES), { mode: 0o600 }); appendHostJournal(startEntry(), f.log);
    expect(statSync(`${f.log}.1`).size).toBe(MAX_HOST_JOURNAL_BYTES);
    expect(statSync(`${f.log}.1`).mode & 0o777).toBe(0o600); expect(statSync(f.log).mode & 0o777).toBe(0o600);
    expect(readHostJournal(f.log).at(-1)).toMatchObject({ event: "start" });
  });
  it("should account for every concurrent attempt and keep rotation JSON intact", async () => {
    const f = fixture(), seed = JSON.stringify({ event: "dropped", count: 0 }) + "\n";
    writeFileSync(f.log, seed.repeat(Math.ceil(MAX_HOST_JOURNAL_BYTES / seed.length)), { mode: 0o600 });
    const workers: ReturnType<typeof child>[] = [];
    for (let worker = 0; worker < 4; worker++) {
      const script = `import {appendHostJournal,getDroppedJournalEntriesCount} from ${JSON.stringify(journalModule)};
        for(let i=0;i<20;i++)appendHostJournal({event:'start',pid:process.pid,startTime:1,version:'test',codePath:'worker',socket:'test',generation:${JSON.stringify(`w${worker}-`)}+i},${JSON.stringify(f.log)});
        console.log(JSON.stringify({dropped:getDroppedJournalEntriesCount()}));`;
      workers.push(child(["--input-type=module", "-e", script], f.env));
    }
    for (const worker of workers) expect((await worker.closed)[0]).toBe(0);
    const raw = [f.log, `${f.log}.1`].map(path => readFileSync(path, "utf8")).join("");
    const rows = raw.trim().split("\n").map(line => JSON.parse(line)), starts = rows.filter(row => row.event === "start");
    const dropped = workers.reduce((sum, worker) => sum + JSON.parse(worker.output().stdout).dropped, 0);
    expect(starts.length + dropped).toBe(80); expect(new Set(starts.map(row => row.generation)).size).toBe(starts.length);
    expect(starts.length).toBeGreaterThan(0); expect(existsSync(`${f.log}.lock`)).toBe(false);
    expect(statSync(f.log).mode & 0o777).toBe(0o600);
  });
});
