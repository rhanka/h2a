import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { accountPortOf, type AccountEvidenceV1 } from "../account-port.js";
import { readEvidenceTail, refreshAccountRows } from "./account-refresh.js";

it("pane-core account-port: every probe behind one port, rows carry state, windows and reset, and outlive the session", () => {
  const root = mkdtempSync(join(tmpdir(), "account-port-")); // fictitious seat homes, rollout, transcript and screen
  const put = (path: string, text: string): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
  const reset = Date.parse("2026-03-09T09:00:00.000Z");
  const rollout = put(join(root, "seat-plum/home/.codex/sessions/rollout.jsonl"), `${"x".repeat(400)}\n${JSON.stringify({ timestamp: "2026-03-02T09:00:00.000Z",
    payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 100, window_minutes: 10_080, resets_at: reset / 1000 } } } })}\n`);
  const transcript = put(join(root, "seat-fig/config/projects/orchard/session.jsonl"), `${JSON.stringify({ type: "assistant", timestamp: "2026-03-02T09:01:00.000Z",
    error: "rate_limit", quotaLimits: { status: "rejected", rateLimitType: "five_hour", resetsAt: reset / 1000 - 600_000 } })}\n`);
  const seats = [{ home: join(root, "seat-plum"), seatRef: "seat:plum", profile: "codex" }, { home: join(root, "seat-fig"), seatRef: "seat:fig", profile: "claude" }];
  const tails: string[] = [];
  const evidence = (now: number): AccountEvidenceV1[] => [
    { kind: "codex-rollout", ref: rollout, text: readEvidenceTail(rollout, 300).text }, { kind: "claude-transcript", ref: transcript, text: readEvidenceTail(transcript).text },
    { kind: "llm-mesh", ref: "llm-mesh:accounts", accounts: [{ accountId: "acct-pear", status: "cooldown" }] },
    { kind: "pty-screen", ref: "pty:vibe-orchard", text: "quota exceeded", producedAt: now, onLimitTail: (tail) => tails.push(tail) }];
  const state = join(root, "state/h2a/account-state.json");
  const now = Date.parse("2026-03-02T10:00:00.000Z");
  const options = { seats, reserve: { pools: { codex: 4, claude: 3 }, assigned: { codex: 1 } } };
  const rows = refreshAccountRows(accountPortOf(evidence, seats), state, now, options);
  expect(rows.map((row) => [row.key, row.state, row.nextResetAt, row.windows.map((window) => window.kind), row.source, row.seats])).toEqual([
    ["acct-pear", "cooldown", null, [], "llm-mesh-status", undefined],
    ["codex", "exhausted", new Date(reset).toISOString(), ["weekly"], "codex-rollout", { assigned: 1, pool: 4 }],
    ["seat:fig", "exhausted", new Date(reset - 600_000_000).toISOString(), ["five_hour"], "claude-transcript", { assigned: 0, pool: 3 }]]);
  expect(tails).toEqual(["quota exceeded"]); // the unbound Vibe screen names no account: no row, but its real tail reaches the host
  expect(refreshAccountRows(accountPortOf(() => []), state, now + 60_000, options)).toEqual(rows);
  expect(refreshAccountRows(accountPortOf(() => []), state, reset + 1, options).map((row) => [row.key, row.state, row.recheck])).toContainEqual(["codex", "unknown", true]);
  rmSync(root, { recursive: true, force: true });
});
