import { describe, expect, it } from "vitest";
import type { RegistryEntry } from "./registry.js";
import { resolveNamedResume } from "./resume-named.js";

const conv = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const row = (over: Partial<RegistryEntry> = {}): RegistryEntry => ({
  id: "fixture-build", tool: "claude", kind: "local-native", cwd: "/work/fixture", label: "fixture-build",
  enrolledAt: "2026-01-05T10:00:00.000Z", lastSeenAt: "2026-01-05T10:00:00.000Z", source: "run", ...over,
} as RegistryEntry);
const target = { name: "fixture-build", profile: "claude", cwd: "/work/fixture" };

describe("named resume", () => {
  it("returns the exact conversation recorded on the row or by its owner stop", () => {
    expect(resolveNamedResume([row({ convId: conv(1) })], target)).toEqual({ ok: true, convId: conv(1) });
    const stopped = row({ stopIntent: { convId: conv(2) } as RegistryEntry["stopIntent"] });
    expect(resolveNamedResume([stopped], target)).toEqual({ ok: true, convId: conv(2) });
    expect(resolveNamedResume([row({ convId: conv(1), stopIntent: { convId: conv(1) } as RegistryEntry["stopIntent"] })], target))
      .toEqual({ ok: true, convId: conv(1) });
  });
  it("never reads a label, another workspace, another CLI or a job as the conversation", () => {
    expect(resolveNamedResume([row({ convId: "fixture-build" })], target)).toMatchObject({ code: "resume-conversation-unrecorded" });
    for (const other of [{ cwd: "/work/other" }, { tool: "codex" as const }, { role: "job" as const }, { kind: "remote" as const }]) {
      expect(resolveNamedResume([row({ convId: conv(1), ...other })], target)).toMatchObject({ code: "resume-name-unknown" });
    }
  });
  it("refuses a name that two sessions or two conversations carry", () => {
    const twoSessions = [row({ convId: conv(1) }), row({ id: "fixture-other", convId: conv(1) })];
    expect(resolveNamedResume(twoSessions, target)).toMatchObject({ ok: false, code: "resume-name-ambiguous" });
    const twoConversations = [row({ convId: conv(1) }), row({ convId: conv(2), lastSeenAt: "2026-01-05T11:00:00.000Z" })];
    expect(resolveNamedResume(twoConversations, target)).toMatchObject({ ok: false, code: "resume-name-ambiguous" });
    expect(resolveNamedResume([row({ convId: conv(1), stopIntent: { convId: conv(2) } as RegistryEntry["stopIntent"] })], target))
      .toMatchObject({ ok: false, code: "resume-name-ambiguous" });
  });
});
