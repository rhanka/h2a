import { expect, it } from "vitest";
import { checkDesktop, type NativeReply } from "./desktop-check.js";
const env = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
  XDG_RUNTIME_DIR: "/run/user/1000", H2A_SECRET_COLLECTION: "/org/freedesktop/secrets/collection/login" };
function probe(replies: NativeReply[], advances: number[] = []) {
  const calls: { file: string; args: string[]; timeoutMs: number }[] = [];
  let t = 0;
  const run = (file: string, args: readonly string[], opts: { timeoutMs: number }) => {
    calls.push({ file, args: [...args], timeoutMs: opts.timeoutMs });
    t += advances[calls.length - 1] ?? 0;
    return replies[calls.length - 1] ?? { code: 1, stdout: "", stderr: "" };
  };
  return { calls, deps: { env, run, now: () => t } };
}
const okTrue: NativeReply = { code: 0, stdout: "b true\n", stderr: "" };
it("lockedDesktopNeverPrompts", () => {
  const { calls, deps } = probe([okTrue, okTrue]);
  expect(checkDesktop(deps)).toEqual({ ok: false, exitCode: 75, code: "KEYRING_LOCKED" });
  expect(calls.map(c => [c.file, c.timeoutMs])).toEqual([["/usr/bin/busctl", 400], ["/usr/bin/busctl", 400]]);
  const joined = calls.flatMap(c => c.args).join(" ");
  expect(/Unlock|Prompt|SearchItems/.test(joined) || !joined.includes("--auto-start=no")).toBe(false);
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
  const p = probe([{ code: 1, stdout: "", stderr: "", timedOut: true }], [950]);
  expect([checkDesktop(p.deps).code, p.calls.length]).toEqual(["KEYRING_TIMEOUT", 1]);
});
it("unlockedCollectionPassesWithoutReadingSecrets", () => {
  const { calls, deps } = probe([okTrue, { code: 0, stdout: "b false\n", stderr: "" }]);
  expect(checkDesktop(deps)).toEqual({ ok: true, exitCode: 0, code: "DESKTOP_READY" });
  expect(calls.flatMap(c => c.args).join(" ")).not.toMatch(/SearchItems|OpenSession|GetSecrets|Unlock|Prompt/);
});
