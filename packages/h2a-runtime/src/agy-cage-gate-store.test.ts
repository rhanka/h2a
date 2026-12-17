import { constants } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { admitAgyCageRun, createAgyCageGateStore, releaseAgyCageRun } from "./agy-cage-gate.js";

const io = vi.hoisted(() => ({
  mkdirSync: vi.fn(), readdirSync: vi.fn(), readFileSync: vi.fn(), writeFileSync: vi.fn(),
  linkSync: vi.fn(), unlinkSync: vi.fn(), openSync: vi.fn(), fstatSync: vi.fn(), closeSync: vi.fn(),
}));
const host = vi.hoisted(() => ({ resolveFlockTool: vi.fn(), spawnSync: vi.fn() }));
vi.mock("node:fs", async original => ({ ...await original<object>(), ...io }));
vi.mock("node:child_process", () => ({ spawnSync: host.spawnSync }));
vi.mock("./onboarding-core.js", () => ({ resolveFlockTool: host.resolveFlockTool }));

const files = new Map<string, string>();
const queue = "/gate/queue/", quota = "/gate/quota-block";
const entry = { id: "older", pid: 2323, lane: "test", queuedAtMs: 1 };
const unavailable = { ok: false, code: "agy-gate-unavailable" };
function fail(code: string): never { throw Object.assign(new Error(code), { code }); }
function fixture() {
  return {
    store: createAgyCageGateStore("/gate"), now: () => 1_000_000, ownerPid: 4242,
    waitMs: 0, isAlive: vi.fn(() => true), sleep: vi.fn(async () => fail("unexpected wait")),
  };
}

beforeEach(() => {
  files.clear();
  vi.resetAllMocks();
  host.resolveFlockTool.mockReturnValue("/bin/flock");
  host.spawnSync.mockReturnValue({ status: 0, signal: null });
  io.openSync.mockReturnValue(42);
  io.fstatSync.mockReturnValue({ isFile: () => true, uid: process.getuid?.(), mode: 0o600 });
  io.readdirSync.mockImplementation((dir: string) =>
    [...files.keys()].filter(path => path.startsWith(dir + "/")).map(path => path.slice(dir.length + 1)));
  io.readFileSync.mockImplementation((path: string) => files.get(path) ?? fail("ENOENT"));
  io.writeFileSync.mockImplementation((path: string, data: string, opts) => {
    if (files.has(path) && opts.flag === "wx") fail("EEXIST");
    files.set(path, data);
  });
  io.linkSync.mockImplementation((from: string, to: string) => {
    if (files.has(to)) fail("EEXIST");
    files.set(to, files.get(from) ?? fail("ENOENT"));
  });
  io.unlinkSync.mockImplementation((path: string) => files.delete(path) || fail("ENOENT"));
});

describe("C3 production gate store with injected filesystem and process fixtures", () => {
  it("uses the qualified fallback on inherited fd 3 and releases a recycled fd only once per lease", async () => {
    const deps = fixture();
    const first = await admitAgyCageRun(deps);
    expect(first.ok).toBe(true);
    expect(host.resolveFlockTool).toHaveBeenCalledWith();
    expect(io.openSync).toHaveBeenCalledWith("/gate/slot-1.lock", constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    expect(host.spawnSync).toHaveBeenCalledWith("/bin/flock", ["--exclusive", "--nonblock", "3"],
      { stdio: ["ignore", "ignore", "ignore", 42], env: {} });
    expect(files.size).toBe(0);
    expect(io.closeSync).not.toHaveBeenCalled();
    if (first.ok) releaseAgyCageRun(deps, first.lease);
    const second = await admitAgyCageRun(deps);
    if (first.ok) releaseAgyCageRun(deps, first.lease);
    expect(io.closeSync).toHaveBeenCalledTimes(1);
    if (second.ok) releaseAgyCageRun(deps, second.lease);
    expect(io.closeSync).toHaveBeenCalledTimes(2);
  });

  it("fails closed when no flock candidate qualifies", async () => {
    host.resolveFlockTool.mockImplementation(() => fail("unqualified"));
    expect(await admitAgyCageRun(fixture())).toMatchObject(unavailable);
    expect(host.spawnSync).not.toHaveBeenCalled();
    expect(files.size).toBe(0);
  });

  it.each([{ uid: -1 }, { mode: 0o666 }, { isFile: () => false }])("rejects unsafe lock metadata %o", async override => {
    io.fstatSync.mockReturnValue({ isFile: () => true, uid: process.getuid?.(), mode: 0o600, ...override });
    expect(await admitAgyCageRun(fixture())).toMatchObject(unavailable);
    expect(host.spawnSync).not.toHaveBeenCalled();
    expect(io.closeSync).toHaveBeenCalledWith(42);
  });

  it.each([
    { error: new Error("ENOENT"), status: null, signal: null },
    { status: 70, signal: null }, { status: null, signal: "SIGTERM" }, { status: null, signal: null },
  ])("closes the fd and refuses immediately on a failed probe %o", async probe => {
    host.spawnSync.mockReturnValue(probe);
    const deps = fixture();
    const result = await admitAgyCageRun(deps);
    expect(io.closeSync).toHaveBeenCalledExactlyOnceWith(42);
    expect(result).toMatchObject(unavailable);
    expect(deps.sleep).not.toHaveBeenCalled();
    expect(files.size).toBe(0);
  });

  it("counts only status 1 as contention and cleans up on timeout", async () => {
    host.spawnSync.mockReturnValue({ status: 1, signal: null });
    expect(await admitAgyCageRun(fixture())).toMatchObject({ ok: false, code: "agy-gate-wait-timeout" });
    expect(io.closeSync).toHaveBeenCalledTimes(6);
    expect(files.size).toBe(0);
  });

  it("reads the quota file, refuses active blocks and permits expired ones", async () => {
    files.set(quota, "2000 fleet limit");
    expect(await admitAgyCageRun(fixture())).toMatchObject({
      ok: false, code: "agy-gate-quota-blocked", reason: expect.stringContaining("fleet limit"),
    });
    expect(io.writeFileSync).not.toHaveBeenCalled();
    files.set(quota, "1000 expired");
    expect(await admitAgyCageRun(fixture())).toMatchObject({ ok: true });
  });

  it.each(["garbage", "9000000000000", "", "-1"])("refuses invalid quota epoch %j", async raw => {
    files.set(quota, raw);
    expect(await admitAgyCageRun(fixture())).toMatchObject(unavailable);
    expect(io.openSync).not.toHaveBeenCalled();
  });

  it.each(["quota", "directory", "entry"])("propagates %s I/O errors as refusals", async source => {
    if (source === "directory") io.readdirSync.mockImplementation(() => fail("EIO"));
    else if (source === "quota") io.readFileSync.mockImplementation(() => fail("EACCES"));
    else io.readFileSync.mockImplementation((path: string) => fail(path === quota ? "ENOENT" : "EIO"));
    expect(await admitAgyCageRun(fixture())).toMatchObject(unavailable);
    expect(io.openSync).not.toHaveBeenCalled();
    expect(files.size).toBe(0);
  });

  it("publishes only complete JSON and preserves another waiter's entry on collision", async () => {
    const { store } = fixture();
    store.putReservation(entry);
    expect(io.writeFileSync.mock.calls[0]?.[0]).not.toMatch(/\.json$/);
    expect([...files.keys()]).toEqual([queue + "older.json"]);
    expect(store.listReservations()).toEqual([entry]);
    expect(() => store.putReservation({ ...entry, pid: 2345 })).toThrow("EEXIST");
    expect(store.listReservations()).toEqual([entry]);
    expect(files.size).toBe(1);
  });

  it("never unlinks an existing reservation when enqueue fails", async () => {
    const deps = fixture();
    vi.spyOn(deps.store, "putReservation").mockImplementation(() => fail("EEXIST"));
    expect(await admitAgyCageRun(deps)).toMatchObject(unavailable);
    expect(io.unlinkSync).not.toHaveBeenCalled();
  });

  it("releases an acquired slot if queue cleanup fails", async () => {
    const deps = fixture();
    vi.spyOn(deps.store, "dropReservation").mockImplementation(() => fail("EIO"));
    expect(await admitAgyCageRun(deps)).toMatchObject(unavailable);
    expect(io.closeSync).toHaveBeenCalledExactlyOnceWith(42);
  });

  it.each([0, -1, 2.5, 2147483648, "NaN", null])("does not probe an invalid pid %j or wait behind it", async pid => {
    files.set(queue + "older.json", JSON.stringify({ ...entry, pid }));
    const deps = fixture();
    expect(await admitAgyCageRun(deps)).toMatchObject(unavailable);
    expect(deps.isAlive).not.toHaveBeenCalled();
    expect(io.openSync).not.toHaveBeenCalled();
  });

  it.each(["{", JSON.stringify({ ...entry, id: "../foreign" }), JSON.stringify({ ...entry, queuedAtMs: null })])(
    "refuses corrupt queue data %s without deleting the foreign entry", async raw => {
      files.set(queue + "older.json", raw);
      expect(await admitAgyCageRun(fixture())).toMatchObject(unavailable);
      expect(files.get(queue + "older.json")).toBe(raw);
    });
});
