import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { enroll, loadRegistry, type RegistryEntry } from "./registry.js";

// Scratch dir inside the package (never /tmp), like the other test suites.
const SCRATCH_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".test-scratch",
  "launch-config-capture",
);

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

function enrollManaged(extra: Partial<Parameters<typeof captureLaunchConfig>[0]> = {}) {
  enroll(
    {
      id: "session-a",
      tool: "claude",
      kind: "local-native",
      cwd: scratch,
      source: "run",
      sessionClass: "human",
      convId: "3f2a3c9e-0000-4000-8000-000000000001",
    },
    regPath,
  );
  captureLaunchConfig(
    {
      id: "session-a",
      argv: ["--resume", "3f2a3c9e-0000-4000-8000-000000000001", "--remote-control", "bridge-a"],
      env: { [MEMORY_MAX_ENV]: "4294967296" },
      path: regPath,
      ...extra,
    },
  );
}

function entryAt(id = "session-a"): RegistryEntry {
  const read = loadRegistry(regPath);
  if (read.state !== "known") throw new Error(`registry ${read.state}`);
  const found = read.entries.find((e) => e.id === id);
  if (!found) throw new Error(`no entry ${id}`);
  return found;
}

describe("AUTO6 — capture and replay of the remote-control name and the explicit cap", () => {
  it("records verified-present for a managed launch that carried both", () => {
    enrollManaged();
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
    enroll(
      {
        id: "session-a",
        tool: "claude",
        kind: "local-native",
        cwd: scratch,
        source: "run",
        sessionClass: "human",
      },
      regPath,
    );
    captureLaunchConfig({ id: "session-a", argv: [], env: {}, path: regPath });
    const entry = entryAt();
    expect(entry.remoteControlName).toBeNull();
    expect(entry.memoryMaxBytes).toBeNull();
    expect(readLaunchConfig(entry)).toEqual({
      state: "verified-absent",
      remoteControlName: null,
      memoryMaxBytes: null,
    });
  });

  it("keeps a legacy row unknown-legacy: an absent field is never read as verified absence", () => {
    enroll(
      {
        id: "session-a",
        tool: "claude",
        kind: "local-native",
        cwd: scratch,
        source: "run",
        sessionClass: "human",
      },
      regPath,
    );
    const entry = entryAt();
    expect(entry.remoteControlName).toBeUndefined();
    expect(entry.memoryMaxBytes).toBeUndefined();
    expect(entry.launchConfigCapturedAt).toBeUndefined();
    expect(readLaunchConfig(entry)).toEqual({
      state: "unknown-legacy",
      remoteControlName: undefined,
      memoryMaxBytes: undefined,
    });
  });

  it("replays a verified-present name and cap byte-for-byte in the rebuilt argv and env", () => {
    enrollManaged();
    const replayed = replayLaunchConfig(readLaunchConfig(entryAt()));
    expect(replayed).toEqual({
      state: "verified-present",
      remoteControlName: "bridge-a",
      env: { [MEMORY_MAX_ENV]: "4294967296" },
    });
  });

  it("emits neither the flag nor the override for verified-absent", () => {
    enroll(
      {
        id: "session-a",
        tool: "claude",
        kind: "local-native",
        cwd: scratch,
        source: "run",
        sessionClass: "human",
      },
      regPath,
    );
    captureLaunchConfig({ id: "session-a", argv: [], env: {}, path: regPath });
    expect(replayLaunchConfig(readLaunchConfig(entryAt()))).toEqual({
      state: "verified-absent",
      remoteControlName: null,
      env: {},
    });
  });

  it("refuses an automatic replay as config-unknown while anything is unrecorded", () => {
    enroll(
      {
        id: "session-a",
        tool: "claude",
        kind: "local-native",
        cwd: scratch,
        source: "run",
        sessionClass: "human",
      },
      regPath,
    );
    // An unrecorded explicit override alone keeps the automatic act refused.
    expect(replayLaunchConfig(readLaunchConfig(entryAt()))).toEqual({
      state: "config-unknown",
      reason: "unknown-legacy",
    });
  });

  it("upgrades unknown-legacy to verified-present from a captured cmdline after a manual relaunch", () => {
    enroll(
      {
        id: "session-a",
        tool: "claude",
        kind: "local-native",
        cwd: scratch,
        source: "run",
        sessionClass: "human",
      },
      regPath,
    );
    expect(readLaunchConfig(entryAt()).state).toBe("unknown-legacy");
    captureLaunchConfig({
      id: "session-a",
      argv: ["--remote-control", "bridge-b"],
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
    enroll(
      {
        id: "session-a",
        tool: "claude",
        kind: "local-native",
        cwd: scratch,
        source: "run",
        sessionClass: "human",
      },
      regPath,
    );
    captureLaunchConfig({
      id: "session-a",
      argv: ["--resume", "3f2a3c9e-0000-4000-8000-000000000001"],
      env: {},
      optedOut: true,
      path: regPath,
    });
    const entry = entryAt();
    expect(entry.remoteControlName).toBeNull();
    expect(readLaunchConfig(entry).state).toBe("verified-absent");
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
      captureLaunchConfig({ id: "session-a", argv: [], env: {}, path: regPath }),
    ).toThrow(/remoteControlName/);
  });
});
