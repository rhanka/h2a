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
it("lockedDesktopNeverPrompts", () => {
  const { calls, deps } = probe([okTrue, okTrue]);
  expect(checkDesktop(deps)).toEqual({ ok: false, exitCode: 75, code: "KEYRING_LOCKED" });
  expect(calls.map(c => [c.file, c.timeoutMs])).toEqual([["/usr/bin/busctl", 400], ["/usr/bin/busctl", 400]]);
  expect(calls[0]?.args).toEqual([...prefix(400), "call", "org.freedesktop.DBus",
    "/org/freedesktop/DBus", "org.freedesktop.DBus", "NameHasOwner", "s", "org.freedesktop.secrets"]);
  expect(calls[1]?.args).toEqual([...prefix(400), "get-property", "org.freedesktop.secrets",
    "/org/freedesktop/secrets/collection/login", "org.freedesktop.Secret.Collection", "Locked"]);
  const joined = calls.flatMap(c => c.args).join(" ");
  expect(/Unlock|Prompt|SearchItems/.test(joined)).toBe(false);
});
it("missingServiceFailsClosed", () => {
  const { calls, deps } = probe([{ code: 0, stdout: "b false\n", stderr: "" }]);
  expect([checkDesktop(deps), calls.length]).toEqual([{ ok: false, exitCode: 75, code: "KEYRING_UNAVAILABLE" }, 1]);
});
it("malformedLockedPropertyFailsClosed", () => {
  const { deps } = probe([okTrue, { code: 0, stdout: "b maybe\n", stderr: "" }]);
  expect(checkDesktop(deps)).toEqual({ ok: false, exitCode: 78, code: "KEYRING_PROBE_INVALID" });
});
it("desktopProbeHasBoundedDeadline", () => {
  const p = probe([okTrue, { code: 0, stdout: "b false\n", stderr: "" }], [600, 400]);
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
  for (const bad of ["unix:path=/run/user/1000/bus extra", "unix:path=/run/user/1000/bus\x01"]) {
    const p = probe([okTrue, okTrue], [], { DBUS_SESSION_BUS_ADDRESS: bad });
    expect([checkDesktop(p.deps), p.calls.length]).toEqual(
      [{ ok: false, exitCode: 78, code: "KEYRING_CONFIG_INVALID" }, 0]);
  }
  const empty = probe([okTrue, { code: 0, stdout: "b false\n", stderr: "" }], [],
    { DBUS_SESSION_BUS_ADDRESS: "" });
  expect(checkDesktop(empty.deps).code).toBe("DESKTOP_READY");
});
it("defaultClockIsMonotonicNotDateNow", () => {
  let fakeNow = 0;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
  const calls: string[][] = [];
  const run = (file: string, args: readonly string[]) => {
    calls.push([file, ...args]);
    fakeNow = 5000;
    return calls.length === 1 ? okTrue : { code: 0, stdout: "b false\n", stderr: "" };
  };
  const code = checkDesktop({ env, run });
  spy.mockRestore();
  expect([code.code, calls.length]).toEqual(["DESKTOP_READY", 2]);
});
it("unlockedCollectionPassesWithoutReadingSecrets", () => {
  const { calls, deps } = probe([okTrue, { code: 0, stdout: "b false\n", stderr: "" }]);
  expect(checkDesktop(deps)).toEqual({ ok: true, exitCode: 0, code: "DESKTOP_READY" });
  expect(calls.flatMap(c => c.args).join(" ")).not.toMatch(/SearchItems|OpenSession|GetSecrets|Unlock|Prompt/);
});
