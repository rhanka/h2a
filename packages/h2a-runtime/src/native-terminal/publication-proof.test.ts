// @ts-ignore Tests do not ship in the runtime.
import { createPrivateTestDirectory, setupNativeTestEnvironment, spawnIsolatedNative as spawn, spawnSyncIsolatedNative as spawnSync } from "../../../h2a/test/helpers/native-isolation.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, Socket } from "node:net";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import * as registry from "../registry.js";
import { readProcessFrame } from "../proc-identity.js";
import { NativeTerminalHost, defaultOwnerHostProbe, readProcessStartTime, posixProcessGroupReaper } from "./host.js";
import { NativeTerminalClient } from "./client.js";
import { proveNativeTerminalEndpointAbsent, startNativeTerminalHostServer, withNativeTerminalStartupLock } from "./server.js";

vi.mock("node:net", async original => {
  const net = await original<typeof import("node:net")>();
  return { ...net, createConnection: vi.fn(net.createConnection) };
});
vi.mock("../registry.js", async original => {
  const r = await original<typeof import("../registry.js")>();
  return { ...r, loadRegistry: vi.fn(r.loadRegistry), listNativeTerminalPgidEntries: vi.fn(r.listNativeTerminalPgidEntries) };
});
vi.mock("./host.js", async original => {
  const host = await original<typeof import("./host.js")>();
  return { ...host, defaultOwnerHostProbe: vi.fn(host.defaultOwnerHostProbe), readProcessStartTime: vi.fn(host.readProcessStartTime) };
});
setupNativeTestEnvironment(afterAll);
const current = { machineId: "a".repeat(32), bootId: "11111111-1111-4111-8111-111111111111", pidNamespace: "4026531836" };
const stale = { ...current, bootId: "00000000-0000-4000-8000-000000000000" };
const cleanup: Array<() => Promise<unknown>> = [];
beforeEach(async () => {
  vi.mocked(createConnection).mockReset().mockImplementation((await vi.importActual<typeof import("node:net")>("node:net")).createConnection);
  vi.mocked(registry.loadRegistry).mockReturnValue({ state: "ok", entries: [], unreadable: [] });
  vi.mocked(registry.listNativeTerminalPgidEntries).mockReturnValue({ known: true, entries: [] });
});
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); vi.restoreAllMocks(); vi.clearAllMocks(); });
async function endpoint() {
  const dir = createPrivateTestDirectory("b");
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "h");
}
function rows(path: string, frame = stale) {
  vi.mocked(registry.loadRegistry).mockReturnValue({ state: "ok", unreadable: [], entries: [{
    id: "native-terminal-pty:proof", kind: "local", tool: "codex", cwd: "", source: "scan",
    enrolledAt: "2026-01-01T00:00:00Z", lastSeenAt: "2026-01-01T00:00:00Z", pgid: 424242,
    ownerHostPid: 424242, ownerHostStartTime: 1, ownerHostSocketPath: path,
    pgidBootId: frame.bootId, pgidMachineId: frame.machineId, pgidPidNamespace: frame.pidNamespace,
  }] });
}
async function boundSocket(path: string, abandon = false) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const { Pipe, constants } = process.binding('pipe_wrap');
    const handle = new Pipe(constants.SERVER);
    const result = handle.bind(${JSON.stringify(path)});
    if (result !== 0) throw new Error('bind=' + result);
    console.log('bound'); process.stdin.resume();
  `], { stdio: ["pipe", "pipe", "pipe"] });
  const exited = once(child, "exit");
  cleanup.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; } });
  await Promise.race([once(child.stdout!, "data"), exited.then(() => { throw new Error("bound fixture exited"); })]);
  await chmod(path, 0o600);
  if (abandon) { child.kill("SIGKILL"); await exited; }
  return child;
}
function sidecar(path: string, frame = current, machine = true) {
  const info = statSync(path);
  writeFileSync(`${path}.owner`, JSON.stringify({ dev: info.dev, ino: info.ino, pid: 424242, startTime: 1,
    bootId: frame.bootId, pidNamespace: frame.pidNamespace, ...(machine ? { machineId: frame.machineId } : {}) }), { mode: 0o600 });
}
function host(path: string) {
  return new NativeTerminalHost({ generation: "proof", replayBytesPerSession: 1024, registryPath: join(dirname(path), "registry.json"), spawner: () => { throw Error("unexpected spawn"); } });
}
async function start(path: string, frame: any, ownerProbe = vi.fn(() => "dead" as const)) {
  const server = await startNativeTerminalHostServer({ socketPath: path, host: host(path), readFrame: frame, ownerProbe });
  cleanup.push(() => server.close());
  return server;
}
function absent(path: string, frame: any = () => current, probe = vi.fn(() => "dead" as const)) {
  return proveNativeTerminalEndpointAbsent(path, { code: "ECONNREFUSED" }, frame, probe);
}
function lockAddress(path: string) {
  const secret = readFileSync(join(dirname(path), ".h2a-native-terminal.lock-id"), "utf8").trim();
  return "\0h2a-terminal-lock-" + createHash("sha256").update(`${process.getuid!()}:${path}:${secret}`).digest("hex");
}
function assertLocked(path: string) {
  const probe = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import {createServer} from 'node:net'; const s=createServer();
    s.once('error', e=>{process.exitCode=e.code==='EADDRINUSE'?0:2;});
    s.listen(${JSON.stringify(lockAddress(path))}, ()=>{s.close();process.exitCode=1;});
  `], { encoding: "utf8", timeout: 1_000 });
  expect(probe.status, probe.stderr).toBe(0);
}

describe("publication proof v5", () => {
  it("should avoid a handshake storm while waiting for one startup publisher", async () => {
    const path = await endpoint();
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const holder = withNativeTerminalStartupLock(path, () => new Promise<void>(resolve => { release = resolve; entered(); }));
    await ready;
    const publishedAt = Date.now() + 500;
    const health = vi.fn(async () => {
      if (Date.now() < publishedAt) throw new Error("publisher not ready");
      return 42;
    });
    try {
      const launch = vi.fn(async () => 0);
      expect(await Promise.all(Array.from({ length: 8 }, () => withNativeTerminalStartupLock(path, launch, health))))
        .toEqual(Array(8).fill(42));
      expect(launch).not.toHaveBeenCalled();
      expect(health.mock.calls.length).toBeLessThanOrEqual(80);
    } finally { release(); await holder; }
  });
  it("should let waiting launchers adopt a healthy publisher through an alternate socket spelling", async () => {
    const path = await endpoint();
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const holder = withNativeTerminalStartupLock(path, () => new Promise<void>(resolve => { release = resolve; entered(); }));
    await ready;
    const launch = vi.fn(async () => 0);
    try {
      expect(await withNativeTerminalStartupLock(`${dirname(path)}/./h`, launch, async () => 42)).toBe(42);
      expect(launch).not.toHaveBeenCalled();
    } finally { release(); await holder; }
  }, 8000);
  it("should serialize launchers through publication and release the election on failure", async () => {
    const path = await endpoint();
    let active = 0;
    const failure = new Error("launcher failed");
    const attempts = Array.from({ length: 5 }, (_, i) => withNativeTerminalStartupLock(path, async () => {
      expect(active++).toBe(0);
      try {
        // The child publisher uses a distinct lock and still does its proof.
        expect(await absent(path)).toBe(true);
        if (i === 0) throw failure;
        return i;
      } finally { active--; }
    }));
    const results = await Promise.allSettled(attempts);
    expect(results[0]).toEqual({ status: "rejected", reason: failure });
    expect(results.slice(1)).toEqual([1, 2, 3, 4].map(value => ({ status: "fulfilled", value })));
    await withNativeTerminalStartupLock(path, () => start(path, () => current));
  });
  it.each(["dead", "alive", "unresolvable"] as const)("should reclaim a launch endpoint only with a dead owner, observed %s", async verdict => {
    const path = await endpoint();
    await boundSocket(path, true); sidecar(path);
    expect(await proveNativeTerminalEndpointAbsent(path, { code: "ECONNREFUSED" }, () => current, () => verdict, true))
      .toBe(verdict === "dead");
    expect(existsSync(path)).toBe(verdict !== "dead");
  });
  it("should prove a missing pathname with one refusal under the publication lock", async () => {
    const path = await endpoint();
    expect(await absent(path, () => current)).toBe(true);
    expect(vi.mocked(createConnection)).toHaveBeenCalledTimes(1);
  });
  it("should refuse coded when machine-id is unreadable", async () => {
    const path = await endpoint(); const probe = vi.fn(() => "dead" as const);
    const read = vi.fn(() => ({ ...current, machineId: undefined }));
    await expect(start(path, read, probe)).rejects.toMatchObject({ code: "H2A_MACHINE_ID_UNREADABLE", exitCode: 3,
      message: "native host machine-id is unreadable or invalid; recovery remains blocked until a valid machine identity is restored; see docs/runbooks/2026-10-11-recuperation-parc-0.98.2-0.98.4.md, Phase 0 (machine-id durablement illisible)" });
    await expect(start(path, read, probe)).rejects.toMatchObject({ code: "H2A_MACHINE_ID_UNREADABLE", exitCode: 3 });
    expect(probe).not.toHaveBeenCalled();
    read.mockReturnValue(current);
    await start(path, read, probe);
    expect(read).toHaveBeenCalledTimes(3);
  });
  it("should read the current frame once under the lock through sidecar publication", async () => {
    const path = await endpoint();
    const read = vi.fn(() => { assertLocked(path); return current; });
    await start(path, read);
    expect(read).toHaveBeenCalledTimes(1);
    const owner = JSON.parse(readFileSync(`${path}.owner`, "utf8"));
    expect(owner.machineId).toBe(current.machineId);
    expect(statSync(`${path}.owner`).uid).toBe(process.getuid!());
    expect(statSync(`${path}.owner`).mode & 0o777).toBe(0o600);
  });
  it("should read all three sources after locking and before probing a current sidecar", async () => {
    const path = await endpoint(); await boundSocket(path); sidecar(path); rows(path);
    const seen: string[] = [];
    vi.mocked(registry.listNativeTerminalPgidEntries).mockImplementation(() => { assertLocked(path); seen.push("pgid"); return { known: true, entries: [] }; });
    vi.mocked(registry.loadRegistry).mockImplementation(() => { assertLocked(path); seen.push("registry"); return { state: "ok", entries: [], unreadable: [] }; });
    const ownerProbe = vi.fn(() => { assertLocked(path); expect(seen).toEqual(["pgid", "registry"]); return "alive" as const; });
    expect(await absent(path, () => current, ownerProbe)).toBe(false);
    expect(ownerProbe).toHaveBeenCalledTimes(1);
  });
  it.each(["current", "foreign", "stale"])("should classify a %s snapshot entry independently of registry rows", async kind => {
    const path = await endpoint(); rows(path);
    const frame = kind === "current" ? current : kind === "foreign" ? { ...current, pidNamespace: "999" } : stale;
    vi.mocked(registry.listNativeTerminalPgidEntries).mockReturnValue({ known: true, entries: [{ sessionId: "snapshot", pgid: 424242,
      frame, owner: { pid: 424242, startTime: 1, socketPath: path } }] } as any);
    const probe = vi.fn(() => "unresolvable" as const);
    expect(await absent(path, () => current, probe)).toBe(kind === "stale");
    expect(probe).toHaveBeenCalledTimes(kind === "current" ? 1 : 0);
  });
  it("should refuse publication when a live current-boot sidecar coexists with stale-boot rows", async () => {
    const path = await endpoint(); await boundSocket(path); sidecar(path); rows(path);
    const probe = vi.fn(() => "alive" as const);
    expect(await absent(path, () => current, probe)).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
  });
  it.each(["alive", "unresolvable"])("should never unlink a bound-but-not-listening socket attributed to a current-boot owner: %s", async verdict => {
    const path = await endpoint(); const child = await boundSocket(path); sidecar(path); rows(path);
    const original = statSync(path); const probe = vi.fn(() => verdict as any);
    await expect(start(path, () => ({ ...current, bootTimeMs: Date.now() - 60_000 }), probe)).rejects.toThrow();
    expect(statSync(path).ino).toBe(original.ino);
    expect(child.exitCode).toBeNull();
    expect(vi.mocked(createConnection)).toHaveBeenCalledTimes(5);
  });
  it("should never unlink an unattributed bound socket created during the current boot", async () => {
    const path = await endpoint(); const child = await boundSocket(path);
    const original = statSync(path);
    await expect(start(path, () => ({ ...current, bootTimeMs: Date.now() - 60_000 }))).rejects.toThrow();
    expect(statSync(path).ino).toBe(original.ino); expect(child.exitCode).toBeNull();
    expect(vi.mocked(createConnection)).toHaveBeenCalledTimes(5);
  });
  it("should unlink a pre-boot stale socket after repeated probes and dev/ino recheck", async () => {
    const path = await endpoint(); await boundSocket(path, true); rows(path); sidecar(path, stale, false);
    const original = statSync(path);
    await start(path, () => ({ ...current, bootTimeMs: Date.now() + 60_000 }));
    expect(vi.mocked(createConnection)).toHaveBeenCalledTimes(5);
    expect(statSync(path).ino).not.toBe(original.ino);
    const client = await NativeTerminalClient.connect(path); cleanup.push(async () => client.close());
    expect((await client.ping()).generation).toBe("proof");
  });
  it("should refuse a listener appearing during the probe window", async () => {
    const path = await endpoint(); await boundSocket(path, true); rows(path);
    vi.mocked(createConnection).mockImplementationOnce(() => { const socket = new Socket(); queueMicrotask(() => socket.emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))); return socket; });
    vi.mocked(createConnection).mockImplementationOnce(() => { const socket = new Socket(); queueMicrotask(() => socket.emit("connect")); return socket; });
    expect(await absent(path, () => ({ ...current, bootTimeMs: Date.now() + 60_000 }))).toBe(false);
    expect(vi.mocked(createConnection)).toHaveBeenCalledTimes(2);
  });
  it("should recheck dev/ino after the last probe before unlink", async () => {
    const path = await endpoint(); const replacement = join(dirname(path), "other.sock");
    await boundSocket(path, true); await boundSocket(replacement, true); rows(path);
    const saved = statSync(replacement);
    for (let i = 0; i < 5; i++) vi.mocked(createConnection).mockImplementationOnce(() => {
      const socket = new Socket(); queueMicrotask(() => { if (i === 4) renameSync(replacement, path); socket.emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" })); }); return socket;
    });
    expect(await absent(path, () => ({ ...current, bootTimeMs: Date.now() + 60_000 }))).toBe(false);
    expect(statSync(path).ino).toBe(saved.ino);
  });
  it("should time out each connect attempt at 500 ms", async () => {
    const path = await endpoint(); await boundSocket(path, true); rows(path);
    vi.mocked(createConnection).mockImplementation(() => new Socket());
    const begun = Date.now();
    await expect(absent(path, () => ({ ...current, bootTimeMs: Date.now() + 60_000 }))).rejects.toMatchObject({ code: "H2A_ENDPOINT_PROBE_TIMEOUT", exitCode: 3 });
    expect(Date.now() - begun).toBeGreaterThanOrEqual(490);
    expect(Date.now() - begun).toBeLessThan(850);
  });
  it("should abort the complete probe window at 2 seconds even with unfinished attempts", async () => {
    const path = await endpoint(); await boundSocket(path, true); rows(path);
    const pending: NodeJS.Timeout[] = [];
    vi.mocked(createConnection).mockImplementation(() => { const socket = new Socket(); const timer = setTimeout(() => socket.emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" })), 400); pending.push(timer); socket.once("close", () => clearTimeout(timer)); return socket; });
    const begun = Date.now();
    await expect(absent(path, () => ({ ...current, bootTimeMs: Date.now() + 60_000 }))).rejects.toMatchObject({ code: "H2A_ENDPOINT_PROBE_TIMEOUT", exitCode: 3 });
    expect(Date.now() - begun).toBeGreaterThanOrEqual(1_990);
    expect(Date.now() - begun).toBeLessThan(2_350);
    expect(vi.mocked(createConnection).mock.calls.length).toBeLessThan(5);
    pending.forEach(clearTimeout);
  });
  it("should observe zero PID, group and signal probes for stale-boot sources", async () => {
    const path = await endpoint(); rows(path);
    vi.mocked(registry.listNativeTerminalPgidEntries).mockReturnValue({ known: true, entries: [{ sessionId: "snapshot", pgid: process.pid,
      frame: stale, owner: { pid: process.pid, startTime: 1, socketPath: path } }] });
    const group = vi.spyOn(posixProcessGroupReaper, "isGroupAlive");
    const kill = vi.spyOn(process, "kill");
    expect(await proveNativeTerminalEndpointAbsent(path, { code: "ENOENT" }, () => current)).toBe(true);
    expect(defaultOwnerHostProbe).not.toHaveBeenCalled();
    expect(readProcessStartTime).not.toHaveBeenCalled();
    expect(group).not.toHaveBeenCalled(); expect(kill).not.toHaveBeenCalled();
  });
  it("should keep an unattributed current-boot socket unknown when uptime is unavailable", async () => {
    const path = await endpoint(); await boundSocket(path);
    expect(await absent(path, () => current)).toBe(false);
  });
  it("should recover a pre-boot unattributed socket with no registry attribution", async () => {
    const path = await endpoint(); await boundSocket(path, true); sidecar(path, stale, false);
    await start(path, () => ({ ...current, bootTimeMs: Date.now() + 60_000 }));
    expect(vi.mocked(createConnection)).toHaveBeenCalledTimes(5);
  });
  it("should preserve the frame anchors in the real pgid snapshot decoder", async () => {
    const path = await endpoint(); rows(path);
    const file = join(dirname(path), "registry.json");
    writeFileSync(file, JSON.stringify({ version: 1, entries: registry.loadRegistry().entries }));
    const actual = await vi.importActual<typeof import("../registry.js")>("../registry.js");
    expect(actual.listNativeTerminalPgidEntries(file)).toMatchObject({ known: true, entries: [{ frame: stale }] });
  });
  // T4 (spec §5, owner: upgrade branch): a malformed sidecar, lock identity or
  // registry is a CODED refusal (startupError, exit 3, literal frozen by T8) —
  // never an undifferentiated startup crash (exit 1).
  it("should refuse coded when the endpoint sidecar is malformed (T4)", async () => {
    const path = await endpoint();
    for (const owner of [
      { dev: 1, ino: 1, pid: 424242, startTime: 1, bootId: "garbage", pidNamespace: current.pidNamespace, machineId: current.machineId },
      { dev: 1, ino: 1, pid: 0, startTime: 1, bootId: current.bootId, pidNamespace: current.pidNamespace, machineId: current.machineId },
    ]) {
      writeFileSync(`${path}.owner`, JSON.stringify(owner), { mode: 0o600 });
      await expect(start(path, () => current)).rejects.toMatchObject({
        code: "H2A_ENDPOINT_OWNER_MALFORMED", exitCode: 3,
        message: "native endpoint owner identity is malformed or not a private owned file; refusing socket publication",
      });
      await rm(`${path}.owner`, { force: true });
    }
    writeFileSync(`${path}.owner`, "{not json", { mode: 0o600 });
    await expect(start(path, () => current)).rejects.toMatchObject({ code: "H2A_ENDPOINT_OWNER_MALFORMED", exitCode: 3 });
    await rm(`${path}.owner`, { force: true });
    // Valid JSON that is not an object (null, a bare string, a number, an
    // array) is the same coded refusal: the shape is validated BEFORE any
    // property access — never an undifferentiated TypeError (exit 1).
    for (const payload of ["null", "\"owner\"", "42", "[]"]) {
      writeFileSync(`${path}.owner`, payload, { mode: 0o600 });
      await expect(start(path, () => current)).rejects.toMatchObject({
        code: "H2A_ENDPOINT_OWNER_MALFORMED", exitCode: 3,
        message: "native endpoint owner identity is malformed or not a private owned file; refusing socket publication",
      });
      await rm(`${path}.owner`, { force: true });
    }
    // A sidecar that is not a private owned file is the same coded refusal.
    writeFileSync(`${path}.owner`, JSON.stringify({ dev: 1, ino: 1, pid: 424242, startTime: 1,
      bootId: current.bootId, pidNamespace: current.pidNamespace, machineId: current.machineId }), { mode: 0o644 });
    await expect(absent(path, () => current)).rejects.toMatchObject({ code: "H2A_ENDPOINT_OWNER_MALFORMED", exitCode: 3 });
    await rm(`${path}.owner`, { force: true });
    await start(path, () => current);
  });
  it("should refuse coded when the publication lock identity is malformed (T4)", async () => {
    const path = await endpoint();
    const identity = join(dirname(path), ".h2a-native-terminal.lock-id");
    writeFileSync(identity, "not-a-uuid\n", { mode: 0o600 });
    await expect(start(path, () => current)).rejects.toMatchObject({
      code: "H2A_PUBLICATION_LOCK_ID_MALFORMED", exitCode: 3,
      message: "terminal socket publication lock identity is malformed or not a private owned file; refusing socket publication",
    });
    await rm(identity, { force: true });
    writeFileSync(identity, `${randomUUID()}\n`, { mode: 0o644 });
    await expect(start(path, () => current)).rejects.toMatchObject({ code: "H2A_PUBLICATION_LOCK_ID_MALFORMED", exitCode: 3 });
    await rm(identity, { force: true });
    await start(path, () => current);
  });
  it("should refuse coded when the endpoint registry is corrupted (T4)", async () => {
    const path = await endpoint(); await boundSocket(path); sidecar(path);
    vi.mocked(registry.loadRegistry).mockReturnValue({ state: "unknown", entries: [], unreadable: [] });
    await expect(start(path, () => current)).rejects.toMatchObject({
      code: "H2A_ENDPOINT_REGISTRY_UNKNOWN", exitCode: 3,
      message: "native endpoint owner registry is unreadable or corrupted; refusing socket publication",
    });
    vi.mocked(registry.loadRegistry).mockReturnValue({ state: "ok", entries: [], unreadable: ["native-terminal-pty:corrupt"] });
    await expect(start(path, () => current)).rejects.toMatchObject({ code: "H2A_ENDPOINT_REGISTRY_UNKNOWN", exitCode: 3 });
    vi.mocked(registry.loadRegistry).mockReturnValue({ state: "ok", entries: [], unreadable: [] });
    vi.mocked(registry.listNativeTerminalPgidEntries).mockReturnValue({ known: false, reason: "registry is unreadable" });
    await expect(start(path, () => current)).rejects.toMatchObject({ code: "H2A_ENDPOINT_REGISTRY_UNKNOWN", exitCode: 3 });
  });
  it("should refuse coded when the active host scan is unknown (T4)", async () => {
    const path = await endpoint();
    process.env.H2A_TEST_PROC_UNAVAILABLE = "1";
    try {
      await expect(start(path, () => current)).rejects.toMatchObject({
        code: "H2A_ENDPOINT_SCAN_UNKNOWN", exitCode: 3,
        message: "native host active scan is unknown; refusing socket publication",
      });
    } finally {
      delete process.env.H2A_TEST_PROC_UNAVAILABLE;
    }
    await start(path, () => current);
  });
  // R4-probe (review D, P1): stale rows prove the death of their AUTHORS,
  // never the absence of a NEW holder of the pathname. A bound-but-not-
  // listening socket created during the current boot — even with an
  // unattributed pre-0.98.5 sidecar and previous-boot rows of this machine —
  // must NOT authorize an unlink: stale evidence never bypasses the R4
  // age/liveness proof.
  it("should never unlink a current-boot bound socket over stale rows and an unattributed sidecar", async () => {
    const path = await endpoint();
    const child = await boundSocket(path);
    rows(path);
    sidecar(path, stale, false);
    const original = statSync(path);
    await expect(start(path, () => ({ ...current, bootTimeMs: Date.now() - 60_000 })))
      .rejects.toMatchObject({ code: "H2A_STALE_SOCKET_UNPROVEN", exitCode: 3 });
    expect(statSync(path).ino).toBe(original.ino);
    expect(child.exitCode).toBeNull();
    expect(vi.mocked(createConnection)).toHaveBeenCalledTimes(5);
  });
  // T4 (review D, P2): a sidecar that is valid JSON but not an object is a
  // CODED refusal at the process level too — exit 3 with the frozen literal,
  // never an undifferentiated TypeError crash (exit 1).
  it("should exit 3 on a null sidecar instead of crashing with a TypeError", async () => {
    const path = await endpoint();
    writeFileSync(`${path}.owner`, "null", { mode: 0o600 });
    const entry = fileURLToPath(new URL("./process.ts", import.meta.url));
    const child = spawn(process.execPath, [
      "--import", "tsx", entry,
      "--socket", path,
      "--registry-path", join(dirname(path), "registry.json"),
    ], { cwd: dirname(entry), env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    const exited = once(child, "exit");
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
    const [code, signal] = await exited;
    expect({ code, signal }).toEqual({ code: 3, signal: null });
    expect(stderr).toContain("H2A_ENDPOINT_OWNER_MALFORMED");
    expect(stderr).toContain("native endpoint owner identity is malformed or not a private owned file; refusing socket publication");
  }, 30_000);

});


describe("read-only endpoint observation", () => {
  beforeEach(async () => {
    vi.stubEnv("H2A_TEST_PROC_ROOT", dirname(await endpoint()));
    cleanup.push(async () => vi.unstubAllEnvs());
  });
  const missing = { code: "ENOENT" };
  const observe = async (path: string, signal?: AbortSignal, ownerProbe: Parameters<typeof proveNativeTerminalEndpointAbsent>[3] = vi.fn(() => "dead" as const)) =>
    (await import("./server.js")).observeNativeTerminalEndpoint(path, signal, () => current, ownerProbe);

  it("proves a fresh missing directory absent without creating state", async () => {
    const parent = dirname(await endpoint());
    const path = join(parent, "new", "nested", "h");
    const before = statSync(parent);
    expect(await observe(path)).toMatchObject({ state: "absent" });
    expect(readdirSync(parent)).toEqual([]);
    expect(statSync(parent).mtimeMs).toBe(before.mtimeMs);
  });

  it("preserves a missing directory with a live durable owner", async () => {
    const path = join(dirname(await endpoint()), "deleted", "h");
    rows(path, current);
    const probe = vi.fn(() => "alive" as const);
    expect(await observe(path, undefined, probe)).not.toMatchObject({ state: "absent" });
    expect(probe).toHaveBeenCalledWith({ pid: 424242, startTime: 1 });
  });

  it.each(["owner", "socket and owner", "directory"])(
    "does not report absence after losing the %s of a live listener",
    async lost => {
      const parent = dirname(await endpoint());
      const dir = join(parent, "host");
      mkdirSync(dir, { mode: 0o700 });
      const path = join(dir, "h");
      const listener = createServer();
      listener.listen(path);
      await once(listener, "listening");
      cleanup.push(async () => { listener.close(); await once(listener, "close"); });
      await chmod(path, 0o600);
      sidecar(path);
      // A synthetic proc entry attributes the private listener without inspecting real hosts.
      const proc = join(parent, "proc");
      const pid = join(proc, "424242");
      mkdirSync(join(pid, "fd"), { recursive: true });
      mkdirSync(join(pid, "net"));
      writeFileSync(join(pid, "cmdline"), ["node", "process.js", "--socket", path].join("\0"));
      writeFileSync(join(pid, "net", "unix"), `0: 0 0 0 1 01 42 ${path}\n`);
      symlinkSync("socket:[42]", join(pid, "fd", "1"));
      vi.stubEnv("H2A_TEST_PROC_ROOT", proc);
      vi.mocked(readProcessStartTime).mockReturnValueOnce(1);
      if (lost !== "directory") await rm(path + ".owner");
      if (lost === "directory") await rm(dir, { recursive: true });
      if (lost === "socket and owner") await rm(path);
      expect(await observe(path, undefined, vi.fn(() => "alive" as const))).not.toMatchObject({ state: "absent" });
      expect(createConnection).not.toHaveBeenCalled();
    },
  );

  it("does not dial an unowned endpoint", async () => {
    const path = await endpoint();
    await boundSocket(path);
    expect(await observe(path)).toMatchObject({ state: "unknown" });
    expect(createConnection).not.toHaveBeenCalled();
  });

  it("observes all five refusals for a stale-boot sidecar without changing files", async () => {
    const path = await endpoint();
    await boundSocket(path, true);
    sidecar(path, stale);
    const dir = dirname(path);
    const before = readdirSync(dir);
    const mtimes = [dir, path, path + ".owner"].map(file => statSync(file).mtimeMs);
    expect(await observe(path)).toMatchObject({ state: "absent" });
    expect(createConnection).toHaveBeenCalledTimes(5);
    expect(readdirSync(dir)).toEqual(before);
    expect([dir, path, path + ".owner"].map(file => statSync(file).mtimeMs)).toEqual(mtimes);
  });

  it("stops the repeated refusal sequence when the remote proof budget expires", async () => {
    const path = await endpoint();
    await boundSocket(path, true);
    sidecar(path, stale);
    const started = performance.now();
    expect(await observe(path, AbortSignal.timeout(250))).toMatchObject({ state: "unknown" });
    expect(performance.now() - started).toBeLessThan(500);
    expect(createConnection).toHaveBeenCalledTimes(1);
  });

  it("only attempts absence proof for an absent or refused connection", async () => {
    const path = await endpoint();
    const { proveNativeTerminalEndpointAbsentReadOnly } = await import("./server.js");
    expect(await proveNativeTerminalEndpointAbsentReadOnly(path, { code: "EACCES" })).toBe(false);
    expect(await proveNativeTerminalEndpointAbsentReadOnly(path, missing, AbortSignal.abort())).toBe(false);
    expect(createConnection).not.toHaveBeenCalled();
  });
});
