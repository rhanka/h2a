import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyMemory, memorySessionOf, resumeMemoryInput, type MemoryHook } from "./memory-option.js";
import { enrollFromRun, loadRegistryWithDiagnostics } from "./registry.js";

const PSEUDO = `session:${"a".repeat(64)}`;
const bound: MemoryHook = async input => ({
  ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
  report: { requested: "engram", effective: "engram", session: { sessionPseudoId: PSEUDO, derivedWorktreeId: `wt:${"b".repeat(64)}` } },
});
const unavailable: MemoryHook = async () => ({ report: { requested: "engram", effective: "unavailable", reason: "memory-central-unreachable" } });

describe("memory session of a launch", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "h2a-memory-registry-"));
    vi.stubEnv("H2A_MEMORY_SESSION", undefined);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

  it("marks only the launched terminal, and only when memory was bound", async () => {
    await applyMemory(bound, { phase: "launch", workspace: dir, host: "codex" }, "h2a-lane-a");
    expect(process.env.H2A_MEMORY_SESSION).toBe(`h2a-lane-a:${PSEUDO}`);
    expect(memorySessionOf("h2a-lane-a")).toBe(PSEUDO);
    expect(memorySessionOf("h2a-lane-nested")).toBeUndefined();
    await applyMemory(unavailable, { phase: "launch", workspace: dir, host: "codex" }, "h2a-lane-a");
    expect(process.env.H2A_MEMORY_SESSION).toBeUndefined();
    vi.stubEnv("H2A_MEMORY_SESSION", "h2a-lane-a:not-a-session");
    expect(memorySessionOf("h2a-lane-a")).toBeUndefined();
  });

  it("keeps the association on the run row until a launch without memory replaces it", () => {
    const registryPath = join(dir, "registry.json");
    const run = (extra: { memorySession?: string; convId?: string }) => enrollFromRun({
      profile: "codex", slug: "lane-a", tmuxSession: "h2a-lane-a", hostKind: "local-native", cwd: dir, sessionClass: "background", registryPath, ...extra });
    run({ memorySession: PSEUDO });
    const [row] = loadRegistryWithDiagnostics(registryPath).entries;
    expect(row).toMatchObject({ id: "lane-a", memorySession: PSEUDO });
    expect(resumeMemoryInput("codex", dir, { convId: "thread-1", memorySession: row!.memorySession })).toEqual(
      { phase: "resume", host: "codex", workspace: dir, conversationId: "thread-1", launchedAs: PSEUDO });
    run({});
    expect(loadRegistryWithDiagnostics(registryPath).entries[0]).not.toHaveProperty("memorySession");
    expect(resumeMemoryInput("codex", dir, {})).toEqual({ phase: "resume", host: "codex", workspace: dir });
  });
});
