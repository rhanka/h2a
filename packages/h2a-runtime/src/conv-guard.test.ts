import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { convOwners, formatConvConflict, guardConvWriters } from "./conv-guard.js";
import type { RegistryEntry } from "./registry.js";

// Scratch dir inside the package (never /tmp), like the other test suites.
const SCRATCH_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".test-scratch",
  "conv-guard",
);

let scratch: string;
let regPath: string;

const stderr = vi
  .spyOn(process.stderr, "write")
  .mockImplementation(() => true);

beforeEach(() => {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  scratch = mkdtempSync(join(SCRATCH_ROOT, "g-"));
  regPath = join(scratch, "registry.json");
  stderr.mockClear();
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function writeRegistry(entries: RegistryEntry[]): void {
  writeFileSync(regPath, JSON.stringify({ version: 1, entries }), "utf8");
}

it.each([false, true, "unknown"] as const)("should preserve a supplied native liveness verdict of %s in the run guard", async verdict => {
  // Legacy row: a pid with no start-time anchor cannot be PROVEN either way, so
  // the injected HOST probe still decides whether the row survives at all — but
  // only a positive verdict about the AGENT pid may refuse a relaunch. A host
  // that is alive (or unprovable) with no agent proof is a warning: refusing on
  // it is the empty-pty false positive this guard exists to avoid.
  writeRegistry([entry({ kind: "local-native", convId: "native-conversation", tmuxSession: "h2a-native", pid: 424242 })]);
  const nativeSessionLiveness = vi.fn(() => verdict);
  expect(await guardConvWriters({ convId: "native-conversation", cwd: "/project", registryPath: regPath,
    pidAlive: () => true, nativeSessionLiveness })).toBe(true);
  expect(nativeSessionLiveness).toHaveBeenCalledExactlyOnceWith("h2a-native");
  // A PROVEN DEATH leaves nothing to warn about; the other two warn and proceed.
  if (verdict !== false) expect(stderr.mock.calls.flat().join("")).toContain("h2a-native");
});

const NOW = "2026-06-07T10:00:00.000Z";

it("should only WARN on a live native host whose row records no agent pid (B3)", async () => {
  // A native row with no agent pid cannot prove a writer: the pty host may be
  // an empty shell, and refusing on it is exactly the B3 refusal.
  writeRegistry([entry({
    kind: "local-native",
    convId: "native-conversation",
    tmuxSession: "h2a-native",
  })]);
  const nativeSessionLiveness = vi.fn(() => true as const);
  expect(await guardConvWriters({
    convId: "native-conversation",
    cwd: "/project",
    registryPath: regPath,
    pidAlive: () => true,
    nativeSessionLiveness,
  })).toBe(true);
  expect(nativeSessionLiveness).toHaveBeenCalledExactlyOnceWith("h2a-native");
});

describe("convOwners — a native row is its AGENT pid, not its pty host", () => {
  const agentStart = 4242;
  const row = (over: Partial<RegistryEntry> = {}) =>
    writeRegistry([
      entry({
        id: "agent-a",
        label: "agent-a",
        kind: "local-native",
        convId: "conv-1",
        tmuxSession: "h2a-agent-a",
        pid: 424242,
        pidStartTime: agentStart,
        pidBootId: "boot-a",
        ...over,
      }),
    ]);
  const probes = (over: {
    pidAlive?: (pid: number) => boolean;
    processStartTime?: (pid: number) => number | undefined;
    bootId?: string;
  } = {}) => ({
    registryPath: regPath,
    // The pty host is alive: it hosts an EMPTY shell after the agent died.
    nativeSessionLiveness: () => true as const,
    pidAlive: (pid: number) => pid === 424242,
    processStartTime: (pid: number) => (pid === 424242 ? agentStart : undefined),
    bootId: "boot-a",
    ...over,
  });

  it("should NOT flag a native row whose pty host is alive but whose agent pid is dead", () => {
    row();
    const owners = convOwners("conv-1", probes({ pidAlive: () => false }));
    expect(owners).toEqual([]);
  });

  it("should NOT flag a native row whose agent pid was recycled by another process", () => {
    row();
    const owners = convOwners("conv-1", probes({ processStartTime: () => agentStart + 99 }));
    expect(owners).toEqual([]);
  });

  it("should NOT flag a native row recorded before the current boot", () => {
    row();
    const owners = convOwners("conv-1", probes({ bootId: "boot-b" }));
    expect(owners).toEqual([]);
  });

  it("should flag a native row whose agent pid is alive and identical", () => {
    row();
    const owners = convOwners("conv-1", probes());
    expect(owners).toHaveLength(1);
    expect(owners[0]).toMatchObject({ where: "local", label: "agent-a" });
    expect(owners[0]!.detail).toContain("pid 424242");
    expect(owners[0]!.suspect).toBeUndefined();
  });

  it("should treat a native row with no recorded agent pid as a SUSPECT, not a hard writer", () => {
    row({ pid: undefined, pidStartTime: undefined, pidBootId: undefined });
    const owners = convOwners("conv-1", probes());
    expect(owners).toHaveLength(1);
    expect(owners[0]!.suspect).toBe(true);
  });

  it("should keep the host probe for a legacy pid with no start-time anchor, as a SUSPECT", () => {
    // A pid without its start-time cannot be told apart from a recycled one, so
    // the host probe decides — and a host probe can only ever reach "the pty is
    // alive", which is exactly the empty shell that outlived its agent. Carrying
    // `e.pid` must not upgrade that into a proven writer.
    row({ pidStartTime: undefined, pidBootId: undefined });
    const owners = convOwners("conv-1", probes());
    expect(owners).toHaveLength(1);
    expect(owners[0]!.detail).toContain("pid 424242");
    expect(owners[0]!.suspect).toBe(true);
  });

  it("should treat an unreadable start-time as a SUSPECT, never a hard writer", () => {
    // `unknown` means "cannot prove": the host is alive, but nothing proves the
    // AGENT behind the recorded pid is. A hard refusal here demands --force for
    // a session that may be perfectly free.
    row();
    const owners = convOwners("conv-1", probes({ processStartTime: () => undefined }));
    expect(owners).toHaveLength(1);
    expect(owners[0]!.suspect).toBe(true);
  });

  it("should treat a row from another boot as dead, never a writer", () => {
    // Nothing survives a reboot: a row recorded under another boot names a pid
    // the boot ended, so the pid is never trusted (and the host it named is gone
    // with it).
    row();
    const owners = convOwners("conv-1", probes({ bootId: "previous-boot" }));
    expect(owners).toEqual([]);
  });

  it("should only PROVE a writer on a positive agent-pid verdict, not on the host fallback", () => {
    // proven == the guard refuses. A dead agent behind a live pty host (an
    // empty shell, the B3 false positive) must warn, never refuse.
    row({ pidAlive: undefined } as Partial<RegistryEntry>);
    const deadAgent = convOwners("conv-1", probes({ pidAlive: () => false }));
    expect(deadAgent).toEqual([]);
    const recycled = convOwners("conv-1", probes({ processStartTime: () => agentStart + 99 }));
    expect(recycled).toEqual([]);
    expect(convOwners("conv-1", probes())![0]!.suspect).toBeUndefined();
  });
});

function entry(over: Partial<RegistryEntry>): RegistryEntry {
  return {
    id: "e-1",
    tool: "claude",
    kind: "local-tmux",
    cwd: "/home/u/src/projA",
    enrolledAt: NOW,
    lastSeenAt: NOW,
    source: "run",
    ...over,
  };
}

describe("convOwners", () => {
  it("flags a live local tmux session holding the same convId", () => {
    writeRegistry([
      entry({
        id: "projA",
        label: "projA",
        tmuxSession: "remote-projA",
        convId: "conv-1",
      }),
    ]);
    const owners = convOwners("conv-1", {
      registryPath: regPath,
      tmuxHasSession: () => true,
    });
    expect(owners).toHaveLength(1);
    expect(owners[0]).toMatchObject({ where: "local-tmux", label: "projA" });
    expect(owners[0]!.detail).toContain("h2a stop remote-projA");
    expect(owners[0]!.suspect).toBeUndefined();
  });

  it("shows both exact prefix candidates for a historical tmux entry", () => {
    writeRegistry([
      entry({
        id: "projA",
        label: "projA",
        convId: "conv-1",
      }),
    ]);

    const owners = convOwners("conv-1", {
      registryPath: regPath,
      tmuxHasSession: (name) => name === "h2a-projA",
    });

    expect(owners[0]!.detail).toContain("h2a-projA");
    expect(owners[0]!.detail).toContain("remote-projA");
    expect(owners[0]!.detail).toContain("h2a stop h2a-projA");
    expect(owners[0]!.detail).toContain("h2a stop remote-projA");
  });

  it("flags a live plain-terminal (hook-enrolled) local session by pid", () => {
    writeRegistry([
      entry({
        id: "uuid-claude-1",
        kind: "local",
        convId: "conv-1",
        pid: 4242,
        source: "hook",
      }),
    ]);
    const owners = convOwners("conv-1", {
      registryPath: regPath,
      pidAlive: (pid) => pid === 4242,
      bootTimeMs: 0, // fixed NOW date → treat as post-boot, isolate pid behaviour
    });
    expect(owners).toHaveLength(1);
    expect(owners[0]).toMatchObject({ where: "local" });
    expect(owners[0]!.detail).toContain("pid 4242");
    expect(owners[0]!.suspect).toBeUndefined();
  });

  it("refuses in guardConvWriters on a live plain-terminal local session with a pid", async () => {
    writeRegistry([
      entry({
        id: "uuid-claude-hard",
        kind: "local",
        convId: "conv-1",
        pid: 4242,
        source: "hook",
      }),
    ]);
    const ok = await guardConvWriters({
      convId: "conv-1",
      cwd: "/home/u/src/projA",
      registryPath: regPath,
      pidAlive: (pid) => pid === 4242,
      bootTimeMs: 0,
    });
    expect(ok).toBe(false);
  });

  it("marks a no-pid plain-terminal local session as suspect (warning-grade)", () => {
    writeRegistry([
      entry({
        id: "uuid-claude-nopid",
        kind: "local",
        convId: "conv-1",
        source: "hook",
      }),
    ]);
    const owners = convOwners("conv-1", {
      registryPath: regPath,
      bootTimeMs: 0,
    });
    expect(owners).toHaveLength(1);
    expect(owners[0]).toMatchObject({ where: "local", suspect: true });
  });

  it("treats a hook-enrolled local session as DEAD if last seen before boot (PID reuse after reboot)", () => {
    writeRegistry([
      entry({
        id: "uuid-claude-1",
        kind: "local",
        convId: "conv-1",
        pid: 4242,
        source: "hook",
      }),
    ]);
    const owners = convOwners("conv-1", {
      registryPath: regPath,
      pidAlive: () => true, // PID reused by an unrelated live process post-reboot
      bootTimeMs: Date.now() + 60_000, // entry (NOW) predates this "boot"
    });
    expect(owners).toEqual([]); // not a live writer → restore is NOT blocked
  });

  it("ignores dead entries, other convIds, the excluded id, and registry remote entries", () => {
    writeRegistry([
      // dead tmux session (probe says no)
      entry({ id: "dead", tmuxSession: "remote-dead", convId: "conv-1" }),
      // live but a DIFFERENT conversation
      entry({ id: "other", tmuxSession: "remote-other", convId: "conv-2" }),
      // live, same conv, but it's the entry the caller is creating/reviving
      entry({ id: "self", tmuxSession: "remote-self", convId: "conv-1" }),
      // registry "remote" entries are stale-prone — remoteSessions is authoritative
      entry({ id: "r-1", kind: "remote", convId: "conv-1", source: "remote" }),
    ]);
    const owners = convOwners("conv-1", {
      registryPath: regPath,
      tmuxHasSession: (name) => name !== "remote-dead",
      excludeId: "self",
    });
    expect(owners).toEqual([]);
  });

  it("flags a live remote session whose cliSessionId matches", () => {
    writeRegistry([]);
    const owners = convOwners("conv-1", {
      registryPath: regPath,
      remoteSessions: [
        { id: "sess-a", cliSessionId: "conv-other" },
        {
          id: "sess-b",
          displayName: "projA",
          cliSessionId: "conv-1",
          workspacePath: "/home/u/src/projA",
        },
      ],
    });
    expect(owners).toHaveLength(1);
    expect(owners[0]).toMatchObject({ where: "remote", label: "projA" });
    expect(owners[0]!.detail).toContain("h2a stop sess-b");
    expect(owners[0]!.suspect).toBeUndefined();
  });

  it("marks a same-path remote session WITHOUT cliSessionId as suspect (warning-grade)", () => {
    writeRegistry([]);
    const owners = convOwners("conv-1", {
      registryPath: regPath,
      cwd: "/home/u/src/projA",
      remoteSessions: [
        { id: "sess-b", workspacePath: "/home/u/src/projA" },
        { id: "sess-c", workspacePath: "/home/u/src/other" },
      ],
    });
    expect(owners).toHaveLength(1);
    expect(owners[0]).toMatchObject({ where: "remote", suspect: true });
    expect(owners[0]!.detail).toContain("sess-b");
  });

  it("B1: an unreadable row bearing the SAME convId poisons ONLY that convId, never a global unknown", () => {
    // The row has convId "conv-1" but an invalid `kind`, so it fails
    // `isRegistryEntry` and lands in `read.unreadable`, not `entries`.
    writeFileSync(
      regPath,
      JSON.stringify({
        version: 1,
        entries: [
          { id: "poisoned", tool: "claude", kind: "bogus", cwd: "/x", convId: "conv-1", enrolledAt: NOW, lastSeenAt: NOW, source: "hook" },
          entry({ id: "clean", tmuxSession: "remote-clean", convId: "conv-2" }),
        ],
      }),
      "utf8",
    );
    expect(convOwners("conv-1", { registryPath: regPath })).toBe("unknown");
    // A DIFFERENT conversation in the SAME registry stays fully resolvable.
    expect(
      convOwners("conv-2", { registryPath: regPath, tmuxHasSession: () => true }),
    ).toHaveLength(1);
  });

  it("returns empty when nothing holds the conversation", () => {
    writeRegistry([
      entry({ id: "other", tmuxSession: "remote-other", convId: "conv-2" }),
    ]);
    const owners = convOwners("conv-1", {
      registryPath: regPath,
      tmuxHasSession: () => true,
      cwd: "/home/u/src/projA",
      remoteSessions: [{ id: "sess-a", cliSessionId: "conv-9" }],
    });
    expect(owners).toEqual([]);
  });
});

describe("guardConvWriters", () => {
  function stderrText(): string {
    return stderr.mock.calls.map((c) => String(c[0])).join("");
  }

  it("refuses on a hard local conflict (returns false, explains where + how)", async () => {
    writeRegistry([
      entry({
        id: "projA",
        label: "projA",
        tmuxSession: "remote-projA",
        convId: "conv-1",
      }),
    ]);
    const ok = await guardConvWriters({
      convId: "conv-1",
      cwd: "/home/u/src/projA",
      registryPath: regPath,
      tmuxHasSession: () => true,
    });
    expect(ok).toBe(false);
    expect(stderrText()).toContain("conversation conv-1 already has a live writer");
    expect(stderrText()).toContain("h2a stop remote-projA");
    expect(stderrText()).toContain("--force");
  });

  it("refuses on a hard remote conflict (cliSessionId match)", async () => {
    writeRegistry([]);
    const ok = await guardConvWriters({
      convId: "conv-1",
      cwd: "/home/u/src/projA",
      registryPath: regPath,
      fetchRemoteSessions: async () => [
        { id: "sess-b", cliSessionId: "conv-1" },
      ],
    });
    expect(ok).toBe(false);
    expect(stderrText()).toContain("[h2a] conversation conv-1");
    expect(stderrText()).toContain("sess-b");
  });

  it("--force overrides the refusal with a loud warning", async () => {
    writeRegistry([
      entry({
        id: "projA",
        tmuxSession: "remote-projA",
        convId: "conv-1",
      }),
    ]);
    const ok = await guardConvWriters({
      convId: "conv-1",
      cwd: "/home/u/src/projA",
      registryPath: regPath,
      tmuxHasSession: () => true,
      force: true,
    });
    expect(ok).toBe(true);
    expect(stderrText()).toContain("--force");
    expect(stderrText()).toContain("corrupt");
  });

  it("suspect-only remote match warns but proceeds", async () => {
    writeRegistry([]);
    const ok = await guardConvWriters({
      convId: "conv-1",
      cwd: "/home/u/src/projA",
      registryPath: regPath,
      fetchRemoteSessions: async () => [
        { id: "sess-b", workspacePath: "/home/u/src/projA" },
      ],
    });
    expect(ok).toBe(true);
    expect(stderrText()).toContain("warning");
    expect(stderrText()).toContain("sess-b");
  });

  it("degrades to local-only when the remote fetch throws", async () => {
    writeRegistry([]);
    const ok = await guardConvWriters({
      convId: "conv-1",
      cwd: "/home/u/src/projA",
      registryPath: regPath,
      fetchRemoteSessions: async () => {
        throw new Error("tunnel down");
      },
    });
    expect(ok).toBe(true);
    expect(stderrText()).toBe("");
  });

  it("proceeds silently when nothing holds the conversation", async () => {
    writeRegistry([]);
    const ok = await guardConvWriters({
      convId: "conv-1",
      cwd: "/home/u/src/projA",
      registryPath: regPath,
      fetchRemoteSessions: async () => [],
    });
    expect(ok).toBe(true);
    expect(stderrText()).toBe("");
  });
});

describe("formatConvConflict", () => {
  it("lists every owner with its location tag", () => {
    const msg = formatConvConflict("conv-1", [
      { where: "local-tmux", label: "projA", detail: "tmux remote-projA" },
      { where: "remote", label: "sess-b", detail: "pod sess-b" },
    ]);
    expect(msg).toContain("[local-tmux] projA");
    expect(msg).toContain("[remote] sess-b");
    expect(msg).toContain("--force");
  });
});
