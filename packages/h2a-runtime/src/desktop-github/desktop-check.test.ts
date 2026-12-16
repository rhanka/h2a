import { expect, it, vi } from "vitest";
import { checkDesktop, type NativeReply } from "./desktop-check.js";
const env = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
  XDG_RUNTIME_DIR: "/run/user/1000", H2A_SECRET_COLLECTION: "/org/freedesktop/secrets/collection/login" };
function probe(replies: NativeReply[], advances: number[] = [],
  overrides: Record<string, string | undefined> = {}) {
  const calls: { file: string; args: string[]; timeoutMs: number }[] = [];
  let t = 0;
  const run = (file: string, args: readonly string[], opts: { timeoutMs: number }) => {
    calls.push({ file, args: [...args], timeoutMs: opts.timeoutMs });
    t += advances[calls.length - 1] ?? 0;
    return replies[calls.length - 1] ?? { code: 1, stdout: "", stderr: "" };
  };
  return { calls, deps: { env: { ...env, ...overrides }, run, now: () => t } };
}
const prefix = (ms: number) => ["--user", "--no-pager", "--no-legend", "--auto-start=no",
  "--allow-interactive-authorization=no", `--timeout=${ms}ms`];
const okTrue: NativeReply = { code: 0, stdout: "b true\n", stderr: "" };
const okTrueV: NativeReply = { code: 0, stdout: "v b true\n", stderr: "" };
const okFalseV: NativeReply = { code: 0, stdout: "v b false\n", stderr: "" };
it("lockedDesktopNeverPrompts", () => {
  const { calls, deps } = probe([okTrue, okTrueV]);
  expect(checkDesktop(deps)).toEqual({ ok: false, exitCode: 75, code: "KEYRING_LOCKED" });
  expect(calls.map(c => [c.file, c.timeoutMs])).toEqual([["/usr/bin/busctl", 400], ["/usr/bin/busctl", 400]]);
  expect(calls[0]?.args).toEqual([...prefix(400), "call", "org.freedesktop.DBus",
    "/org/freedesktop/DBus", "org.freedesktop.DBus", "NameHasOwner", "s", "org.freedesktop.secrets"]);
  expect(calls[1]?.args).toEqual([...prefix(400), "call", "org.freedesktop.secrets",
    "/org/freedesktop/secrets/collection/login", "org.freedesktop.DBus.Properties", "Get", "ss",
    "org.freedesktop.Secret.Collection", "Locked"]);
  const joined = calls.flatMap(c => c.args).join(" ");
  expect(/Unlock|Prompt|SearchItems/.test(joined)).toBe(false);
});
it("missingServiceFailsClosed", () => {
  const { calls, deps } = probe([{ code: 0, stdout: "b false\n", stderr: "" }]);
  expect([checkDesktop(deps), calls.length]).toEqual([{ ok: false, exitCode: 75, code: "KEYRING_UNAVAILABLE" }, 1]);
});
it("malformedLockedPropertyFailsClosed", () => {
  const { deps } = probe([okTrue, { code: 0, stdout: "v b maybe\n", stderr: "" }]);
  expect(checkDesktop(deps)).toEqual({ ok: false, exitCode: 78, code: "KEYRING_PROBE_INVALID" });
});
it("desktopProbeHasBoundedDeadline", () => {
  const p = probe([okTrue, okFalseV], [600, 400]);
  expect(checkDesktop(p.deps).code).toBe("KEYRING_TIMEOUT");
  expect(p.calls.map(c => c.timeoutMs)).toEqual([400, 300]);
  expect(p.calls[1]?.args.slice(0, 6)).toEqual(prefix(300));
});
it("nativeCallTimeoutIsDeadlineNotOverflow", () => {
  const p = probe([{ code: 1, stdout: "", stderr: "", timedOut: true }]);
  expect([checkDesktop(p.deps), p.calls.length]).toEqual(
    [{ ok: false, exitCode: 75, code: "KEYRING_TIMEOUT" }, 1]);
});
it("nativeOutputOverflowIsProbeInvalidNotTimeout", () => {
  const p = probe([{ code: 1, stdout: "", stderr: "", timedOut: true, tooLarge: true }], [950]);
  expect(checkDesktop(p.deps)).toEqual({ ok: false, exitCode: 78, code: "KEYRING_PROBE_INVALID" });
});
it("invalidBusAddressFailsClosedWithZeroNativeCalls", () => {
  const bads = ["unix:path=/run/user/1000/bus extra", "unix:path=/run/user/1000/bus\x01",
    "tcp:host=127.0.0.1,port=1234", "unix:path=/run/user/1000/bus;tcp:host=127.0.0.1,port=1234",
    "unix:path=relative/bus", "unix:path=/run/user/1000/bus,path=/run/user/1000/bus",
    "unix:path=/run/user/1000/bus,foo=bar", "unix:guid=0123456789abcdef0123456789abcdef",
    "unix:path=", "unix:path=/run/user/1000/bus,abstract=/tmp/x", "unix:path=/run/user/1000/bus,guid=short",
    "unix:path=/bus%ZZ", "unix:path=/bus%2", "unix:path=/bus@1", "unix:path=/bus%00x", "unix:abstract=/bus%ZZ"];
  for (const bad of bads) {
    const p = probe([okTrue, okTrueV], [], { DBUS_SESSION_BUS_ADDRESS: bad });
    expect([checkDesktop(p.deps), p.calls.length]).toEqual(
      [{ ok: false, exitCode: 78, code: "KEYRING_CONFIG_INVALID" }, 0]);
  }
  const empty = probe([okTrue, okFalseV], [], { DBUS_SESSION_BUS_ADDRESS: "" });
  expect(checkDesktop(empty.deps).code).toBe("DESKTOP_READY");
  const goods = ["unix:path=/run/user/1000/bus,guid=0123456789abcdef0123456789abcdef",
    "unix:abstract=/tmp/dbus-abc,guid=0123456789ABCDEF0123456789abcdef",
    "unix:path=/run/user/1000/bus%201", "unix:path=%2Frun/user/1000/bus"];
  for (const good of goods) {
    const p = probe([okTrue, okFalseV], [], { DBUS_SESSION_BUS_ADDRESS: good });
    expect([checkDesktop(p.deps).code, p.calls.length]).toEqual(["DESKTOP_READY", 2]);
  }
});
it("crossFormatRepliesFailClosed", () => {
  const first = probe([{ code: 0, stdout: "v b true\n", stderr: "" }]);
  expect([checkDesktop(first.deps), first.calls.length]).toEqual(
    [{ ok: false, exitCode: 78, code: "KEYRING_PROBE_INVALID" }, 1]);
  const second = probe([okTrue, { code: 0, stdout: "b false\n", stderr: "" }]);
  expect(checkDesktop(second.deps).code).toBe("KEYRING_PROBE_INVALID");
});
it("serviceDisappearanceBetweenCallsFailsClosed", () => {
  const p = probe([okTrue, { code: 1, stdout: "", stderr: "" }]);
  expect([checkDesktop(p.deps), p.calls.length]).toEqual(
    [{ ok: false, exitCode: 75, code: "KEYRING_UNAVAILABLE" }, 2]);
});
it("defaultClockIsMonotonicNotDateNow", () => {
  let fakeNow = 0;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
  const calls: string[][] = [];
  const run = (file: string, args: readonly string[]) => {
    calls.push([file, ...args]);
    fakeNow = 5000;
    return calls.length === 1 ? okTrue : okFalseV;
  };
  const code = checkDesktop({ env, run });
  spy.mockRestore();
  expect([code.code, calls.length]).toEqual(["DESKTOP_READY", 2]);
});
it("unlockedCollectionPassesWithoutReadingSecrets", () => {
  const { calls, deps } = probe([okTrue, okFalseV]);
  expect(checkDesktop(deps)).toEqual({ ok: true, exitCode: 0, code: "DESKTOP_READY" });
  expect(calls.flatMap(c => c.args).join(" ")).not.toMatch(/SearchItems|OpenSession|GetSecrets|Unlock|Prompt/);
});
it("fractionalDeadlineFloorsAndRejectsSubMillisecondBudget", () => {
  const p = probe([okTrue, okFalseV], [600.5, 0]);
  expect([checkDesktop(p.deps).code, p.calls.map(c => c.timeoutMs)]).toEqual(["DESKTOP_READY", [400, 299]]);
  expect(p.calls[1]?.args.slice(0, 6)).toEqual(prefix(299));
  const sub = probe([okTrue, okFalseV], [899.5, 0]);
  expect([checkDesktop(sub.deps), sub.calls.length]).toEqual([{ ok: false, exitCode: 75, code: "KEYRING_TIMEOUT" }, 1]);
});
it("defaultRunMapsNativeOverflowErrorsToProbeInvalid", () => {
  for (const code of ["ENOBUFS", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"]) {
    const err = Object.assign(new Error(), { code });
    const res = { status: null, signal: "SIGKILL", stdout: "é".repeat(3000), stderr: "", error: err };
    const spawn = vi.fn(() => res) as never;
    const out = checkDesktop({ env, spawn, now: () => 0 });
    expect([out, spawn.mock.calls.length]).toEqual([{ ok: false, exitCode: 78, code: "KEYRING_PROBE_INVALID" }, 1]);
  }
});
