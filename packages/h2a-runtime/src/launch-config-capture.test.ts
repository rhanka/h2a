import { describe, expect, it } from "vitest";

import {
  isRemoteControlName,
  MEMORY_MAX_ENV,
  readLaunchConfig,
  replayLaunchConfig,
} from "./launch-config-capture.js";

describe("AUTO6a — the launch-config tri-state codec and the name validator", () => {
  it("reads a captured row that carried both as verified-present", () => {
    expect(
      readLaunchConfig({
        launchConfigCapturedAt: "2026-01-01T00:00:00.000Z",
        remoteControlName: "bridge-a",
        memoryMaxBytes: 4294967296,
      }),
    ).toEqual({
      state: "verified-present",
      remoteControlName: "bridge-a",
      memoryMaxBytes: 4294967296,
    });
  });

  it("reads a captured row that carried neither as verified-absent", () => {
    expect(
      readLaunchConfig({
        launchConfigCapturedAt: "2026-01-01T00:00:00.000Z",
        remoteControlName: null,
        memoryMaxBytes: null,
      }),
    ).toEqual({
      state: "verified-absent",
      remoteControlName: null,
      memoryMaxBytes: null,
    });
  });

  it("keeps an uncaptured row unknown-legacy: an absent field is never read as verified absence", () => {
    expect(readLaunchConfig({})).toEqual({
      state: "unknown-legacy",
      remoteControlName: undefined,
      memoryMaxBytes: undefined,
    });
  });

  it("replays a verified-present name and cap in the rebuilt env", () => {
    expect(
      replayLaunchConfig({
        state: "verified-present",
        remoteControlName: "bridge-a",
        memoryMaxBytes: 4294967296,
      }),
    ).toEqual({
      state: "verified-present",
      remoteControlName: "bridge-a",
      env: { [MEMORY_MAX_ENV]: "4294967296" },
    });
  });

  it("emits neither the flag nor the override for verified-absent", () => {
    expect(
      replayLaunchConfig({
        state: "verified-absent",
        remoteControlName: null,
        memoryMaxBytes: null,
      }),
    ).toEqual({ state: "verified-absent", remoteControlName: null, env: {} });
  });

  it("refuses an automatic replay as config-unknown while the configuration is unrecorded", () => {
    expect(
      replayLaunchConfig({
        state: "unknown-legacy",
        remoteControlName: undefined,
        memoryMaxBytes: undefined,
      }),
    ).toEqual({ state: "config-unknown", reason: "unknown-legacy" });
  });

  it("validates a remote-control name before it can ever reach argv", () => {
    expect(isRemoteControlName("bridge-a")).toBe(true);
    expect(isRemoteControlName("team/name:1")).toBe(true);
    expect(isRemoteControlName("")).toBe(false);
    expect(isRemoteControlName("-leading-dash")).toBe(false);
    expect(isRemoteControlName("with space")).toBe(false);
    expect(isRemoteControlName("control\u0007char")).toBe(false);
    expect(isRemoteControlName("x".repeat(129))).toBe(false);
    expect(isRemoteControlName(undefined)).toBe(false);
  });
});
