import { expect, it, vi } from "vitest";
import { refreshInteractiveDisplayEnv } from "./interactive-display-env.js";

const localLinux = { platform: "linux", launcherEnv: {} } as const;

it("prefers the current display and keeps inherited variables missing from the manager", async () => {
  const env = { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0", XAUTHORITY: "/old/auth" };
  const run = vi.fn(async () => "DISPLAY=:2\nXAUTHORITY=$'/run/user/1000/current auth'\nPATH=/foreign");
  await refreshInteractiveDisplayEnv(env, true, { ...localLinux, run });
  expect(env).toEqual({
    DISPLAY: ":2",
    WAYLAND_DISPLAY: "wayland-0",
    XAUTHORITY: "/run/user/1000/current auth",
  });
});

it("preserves the inherited environment when the manager query fails", async () => {
  const env = { DISPLAY: ":0", PATH: "/usr/bin" };
  await refreshInteractiveDisplayEnv(env, true, {
    ...localLinux,
    run: async () => { throw new Error("user bus unavailable"); },
  });
  expect(env).toEqual({ DISPLAY: ":0", PATH: "/usr/bin" });
});

it("ignores other names and rejects literal and escaped control characters", () => {
  const env = { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" };
  refreshInteractiveDisplayEnv(env, true, {
    ...localLinux,
    run: () => " DISPLAY=:2\nDISPLAY=:2\r\nWAYLAND_DISPLAY=wayland-2\u0085\nXAUTHORITY=$'/run/auth\\n'\nXDG_RUNTIME_DIR=/run/user/1000",
  });
  expect(env).toEqual({ DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" });
});

it("leaves headless, background, SSH and non-Linux environments untouched", () => {
  const env = { DISPLAY: "localhost:10.0" };
  const run = vi.fn(() => "DISPLAY=:2");
  refreshInteractiveDisplayEnv(env, false, { ...localLinux, run });
  refreshInteractiveDisplayEnv(env, true, { ...localLinux, launcherEnv: { H2A_SESSION_CLASS: "background" }, run });
  refreshInteractiveDisplayEnv(env, true, { ...localLinux, launcherEnv: { SSH_CONNECTION: "ssh" }, run });
  refreshInteractiveDisplayEnv(env, true, { ...localLinux, platform: "darwin", run });
  expect(run).not.toHaveBeenCalled();
  expect(env).toEqual({ DISPLAY: "localhost:10.0" });
});

it("resolves again on relaunch without changing the inherited environment", async () => {
  const inherited = Object.freeze({ DISPLAY: ":0" });
  const run = vi.fn<() => Promise<string>>()
    .mockResolvedValueOnce("DISPLAY=:1\nWAYLAND_DISPLAY=wayland-1")
    .mockResolvedValueOnce("DISPLAY=:2");
  const fresh = { ...inherited };
  const resumed = { ...inherited };
  await refreshInteractiveDisplayEnv(fresh, true, { ...localLinux, run });
  await refreshInteractiveDisplayEnv(resumed, true, { ...localLinux, run });
  expect(fresh).toEqual({ DISPLAY: ":1", WAYLAND_DISPLAY: "wayland-1" });
  expect(resumed).toEqual({ DISPLAY: ":2" });
  expect(inherited).toEqual({ DISPLAY: ":0" });
  expect(run).toHaveBeenCalledTimes(2);
});
