import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  captureLaunchConfig,
  isRemoteControlName,
  MEMORY_MAX_ENV,
  readLaunchConfig,
  replayLaunchConfig,
} from "./launch-config-capture.js";
import { prepareNativeRestart } from "./index.js";
import { enroll, loadRegistry, type RegistryEntry } from "./registry.js";

// Scratch dir inside the package (never /tmp), like the other test suites.
const SCRATCH_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".test-scratch",
  "launch-config-capture",
);

const CONV_ID = "3f2a3c9e-0000-4000-8000-000000000001";

let scratch: string;
let regPath: string;

beforeEach(() => {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  scratch = mkdtempSync(join(SCRATCH_ROOT, "c-"));
  regPath = join(scratch, "registry.json");
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function enrollSession(): void {
  enroll(
    {
      id: "session-a",
      tool: "claude",
      kind: "local-native",
      cwd: scratch,
      source: "run",
      sessionClass: "human",
      label: "session-a",
      convId: CONV_ID,
    },
    regPath,
  );
}

function entryAt(id = "session-a"): RegistryEntry {
  const read = loadRegistry(regPath);
  if (read.state !== "ok") throw new Error(`registry ${read.state}`);
  const found = read.entries.find((e) => e.id === id);
  if (!found) throw new Error(`no entry ${id}`);
  return found;
}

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

describe("AUTO6b — capture onto the row, replay into the rebuilt launch", () => {
  it("records verified-present for a managed launch that carried both", () => {
    enrollSession();
    captureLaunchConfig({
      id: "session-a",
      remoteControlName: "bridge-a",
      env: { [MEMORY_MAX_ENV]: "4294967296" },
      path: regPath,
    });
    const entry = entryAt();
    expect(entry.remoteControlName).toBe("bridge-a");
    expect(entry.memoryMaxBytes).toBe(4294967296);
    expect(entry.launchConfigCapturedAt).toEqual(expect.any(String));
    expect(readLaunchConfig(entry)).toEqual({
      state: "verified-present",
      remoteControlName: "bridge-a",
      memoryMaxBytes: 4294967296,
    });
  });

  it("records verified-absent when a managed launch carried neither the flag nor the override", () => {
    enrollSession();
    captureLaunchConfig({ id: "session-a", env: {}, path: regPath });
    const entry = entryAt();
    expect(entry.remoteControlName).toBeNull();
    expect(entry.memoryMaxBytes).toBeNull();
    expect(readLaunchConfig(entry)).toEqual({
      state: "verified-absent",
      remoteControlName: null,
      memoryMaxBytes: null,
    });
  });

  it("keeps a legacy row unknown-legacy on disk until something captures it", () => {
    enrollSession();
    const entry = entryAt();
    expect(entry.remoteControlName).toBeUndefined();
    expect(entry.memoryMaxBytes).toBeUndefined();
    expect(entry.launchConfigCapturedAt).toBeUndefined();
  });

  it("upgrades unknown-legacy to verified-present from a captured launch after a manual relaunch", () => {
    enrollSession();
    expect(readLaunchConfig(entryAt()).state).toBe("unknown-legacy");
    captureLaunchConfig({
      id: "session-a",
      remoteControlName: "bridge-b",
      env: { [MEMORY_MAX_ENV]: "2048" },
      path: regPath,
    });
    expect(readLaunchConfig(entryAt())).toEqual({
      state: "verified-present",
      remoteControlName: "bridge-b",
      memoryMaxBytes: 2048,
    });
  });

  it("records an explicit --no-remote-control opt-out as verified-absent, not as a legacy gap", () => {
    enrollSession();
    captureLaunchConfig({
      id: "session-a",
      remoteControlName: "bridge-a",
      env: {},
      optedOut: true,
      path: regPath,
    });
    const entry = entryAt();
    expect(entry.remoteControlName).toBeNull();
    expect(readLaunchConfig(entry).state).toBe("verified-absent");
  });

  it("refuses a corrupt registry row rather than rewriting the fields it cannot read", () => {
    writeFileSync(
      regPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: "session-a",
            tool: "claude",
            kind: "local-native",
            cwd: scratch,
            source: "run",
            sessionClass: "human",
            enrolledAt: new Date().toISOString(),
            lastSeenAt: new Date().toISOString(),
            remoteControlName: 42,
          },
        ],
      }),
      "utf8",
    );
    expect(() =>
      captureLaunchConfig({ id: "session-a", env: {}, path: regPath }),
    ).toThrow(/remoteControlName/);
  });

  it("records no name for a launch whose name could never be replayed", () => {
    // The capture is the gate: a name that cannot reach argv must not be stored
    // as a verified pin, or every later restart and restore would replay it.
    enrollSession();
    captureLaunchConfig({
      id: "session-a",
      remoteControlName: "-leading-dash",
      env: {},
      path: regPath,
    });
    expect(entryAt().remoteControlName).toBeNull();
  });

  it("records no name for a stored row whose name could never be replayed", () => {
    // A row written by hand (or by an older version) carries the name verbatim;
    // the capture is where that unusable value becomes a recorded absence.
    enrollSession();
    const raw = JSON.parse(readFileSync(regPath, "utf8"));
    raw.entries[0].remoteControlName = "-leading-dash";
    writeFileSync(regPath, JSON.stringify(raw), "utf8");
    captureLaunchConfig({ id: "session-a", env: {}, path: regPath });
    expect(entryAt().remoteControlName).toBeNull();
  });

  it("replays the captured name into the rebuilt restart argv", async () => {
    enrollSession();
    captureLaunchConfig({
      id: "session-a",
      remoteControlName: "bridge-a",
      env: { [MEMORY_MAX_ENV]: "4294967296" },
      path: regPath,
    });
    const entry = entryAt();
    const saved = process.env[MEMORY_MAX_ENV];
    try {
      delete process.env[MEMORY_MAX_ENV];
      const prepared = await prepareNativeRestart(
        {
          id: entry.id,
          name: "session-a",
          profile: "claude",
          cwd: entry.cwd,
          convId: CONV_ID,
          remoteControlName: entry.remoteControlName,
          memoryMaxBytes: entry.memoryMaxBytes,
          launchConfigCapturedAt: entry.launchConfigCapturedAt,
        },
        "off",
      );
      expect(prepared.args[prepared.args.indexOf("--remote-control") + 1]).toBe(
        "bridge-a",
      );
    } finally {
      if (saved === undefined) delete process.env[MEMORY_MAX_ENV];
      else process.env[MEMORY_MAX_ENV] = saved;
    }
  });

  it("does not leak a captured cap into the next prepare of the same invocation", async () => {
    enrollSession();
    captureLaunchConfig({
      id: "session-a",
      remoteControlName: "bridge-a",
      env: { [MEMORY_MAX_ENV]: "4294967296" },
      path: regPath,
    });
    const entry = entryAt();
    const saved = process.env[MEMORY_MAX_ENV];
    try {
      delete process.env[MEMORY_MAX_ENV];
      await prepareNativeRestart(
        {
          id: entry.id,
          name: "session-a",
          profile: "claude",
          cwd: entry.cwd,
          convId: CONV_ID,
          remoteControlName: entry.remoteControlName,
          memoryMaxBytes: entry.memoryMaxBytes,
          launchConfigCapturedAt: entry.launchConfigCapturedAt,
        },
        "off",
      );
      // A second session of the same invocation carries no cap of its own:
      // replaying it must leave the process-wide cap exactly as it found it.
      await prepareNativeRestart(
        {
          id: "session-b",
          name: "session-b",
          profile: "claude",
          cwd: scratch,
          convId: CONV_ID,
          remoteControlName: null,
          memoryMaxBytes: null,
          launchConfigCapturedAt: "2026-01-01T00:00:00.000Z",
        },
        "off",
      );
      expect(process.env[MEMORY_MAX_ENV]).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env[MEMORY_MAX_ENV];
      else process.env[MEMORY_MAX_ENV] = saved;
    }
  });

  it("emits no --remote-control for a verified opt-out, where the default would have re-enabled it", async () => {
    const prepared = await prepareNativeRestart(
      {
        id: "session-a",
        name: "session-a",
        profile: "claude",
        cwd: scratch,
        convId: CONV_ID,
        remoteControlName: null,
        launchConfigCapturedAt: "2026-01-01T00:00:00.000Z",
      },
      "off",
    );
    expect(prepared.args).not.toContain("--remote-control");
    expect(prepared.args).toContain("--resume");
  });

  it("keeps the label ?? id default when the row records no name", async () => {
    const prepared = await prepareNativeRestart(
      {
        id: "session-a",
        label: "session-a",
        name: "session-a",
        profile: "claude",
        cwd: scratch,
        convId: CONV_ID,
      },
      "off",
    );
    expect(prepared.args[prepared.args.indexOf("--remote-control") + 1]).toBe(
      "session-a",
    );
  });
});
