/**
 * I0b (ACCT1) — Claude account-mismatch menu on resume/restart, passive only.
 *
 * The restart health check must fail on the menu and carry its code (so the
 * surface maps it to needs-attention (account-mismatch)), with zero keys
 * sent and zero pane text stored. Fixtures are fictive.
 */
import { describe, expect, it } from "vitest";

import {
  executeNativeRestart,
  type NativeRestartCandidate,
  type NativeRestartHealthCheckResult,
} from "./native-restart.js";
import { isRestartPromptAlive } from "./native-host.js";

const ACCOUNT_SCREEN = [
  "Resuming this session…",
  "",
  "This session belongs to another account",
  "",
  "❯ Exit",
  "  Change login",
  "  Copy to ops@example.invalid and continue",
  "",
  "↑/↓ to navigate · esc to cancel",
].join("\n");

const CANDIDATE: NativeRestartCandidate = {
  id: "alpha",
  name: "h2a-alpha",
  kind: "local-native",
  profile: "claude",
  cwd: "/tmp/fictive",
};

describe("I0b — restart with the account-mismatch menu", () => {
  it("isRestartPromptAlive stays false on the menu, true on a live prompt", () => {
    expect(isRestartPromptAlive(ACCOUNT_SCREEN, "claude")).toBe(false);
    expect(isRestartPromptAlive("Claude Code\n❯ ready\n", "claude")).toBe(true);
  });

  it("carries the modal code on the failed row, without pane text", async () => {
    const health = {
      ok: false,
      reason: "Claude is showing its account-mismatch prompt on resume",
      modalCode: "cli-account-mismatch",
    } as unknown as NativeRestartHealthCheckResult;

    const result = await executeNativeRestart(
      { target: "alpha", soft: true },
      {
        listSessions: () => [CANDIDATE],
        snapshot: () => ({
          state: "live",
          generation: "gen-1",
          incarnation: "inc-1",
          controlled: false,
        }),
        prepare: () => ({}),
        softRestart: () => ({ latestSeq: 7 }),
        healthCheck: () => health,
        drive: () => "driven" as const,
      },
    );

    expect(result.ok).toBe(false);
    const row = result.sessions[0]!;
    expect(row).toMatchObject({
      state: "failed",
      restarted: true,
      failure: "health-check-failed",
    });
    expect(row.detail).toBe("Claude is showing its account-mismatch prompt on resume");
    const carriers = row as unknown as { modalCode?: string };
    expect(carriers.modalCode).toBe("cli-account-mismatch");
    expect(JSON.stringify(row)).not.toContain("ops@example.invalid");
  });
});
