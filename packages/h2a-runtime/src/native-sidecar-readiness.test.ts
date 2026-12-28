import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { op, proc } = vi.hoisted(() => ({ op: vi.fn(), proc: new Map<string, string>() }));
vi.mock("node:child_process", () => ({ spawnSync: op }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: (path: string, ...args: unknown[]) => {
    if (path.startsWith("/proc/")) {
      const value = proc.get(path);
      if (value === undefined) throw new Error("unreadable synthetic process");
      return value;
    }
    return (fs.readFileSync as (...args: unknown[]) => unknown)(path, ...args);
  } };
});
import { startNativeH2aSidecar } from "./native-host.js";
import { renderTerminalScreen } from "./native-terminal/screen.js";
import type { StructuredReadinessFailure } from "./tmux.js";

// All PID/group observations are synthetic: this test never inspects a host.
function procStat(pid: number, ppid: number, group: number, state = "S"): string {
  const fields = Array<string>(20).fill("0");
  fields[0] = state; fields[1] = String(ppid); fields[2] = String(group); fields[19] = "123";
  return `${pid} (synthetic process) ${fields.join(" ")}`;
}

// The step the gate must name for each refusal: a spontaneous agent death is
// never reported as a sidecar failure, and vice versa.
const EXPECTED_STEP: Record<string, string | undefined> = {
  ready: undefined,
  "foreign-group": "ack-invalid", "foreign-parent": "ack-invalid", zombie: "ack-invalid",
  unreadable: "ack-invalid", "wrong-nonce": "ack-invalid", "wrong-mode": "ack-invalid",
  "parent-replaced": "probe-failed", "parent-exited": "agent-exited", "parent-unknown": "probe-failed",
  "parent-exited-with-output": "agent-exited",
  "parent-exited-with-wrapped-secret": "agent-exited",
  "parent-exited-with-empty-output": "agent-exited",
  "parent-exited-with-replay-gap": "agent-exited",
  "parent-reclaimed-by-sidecar": "agent-exited",
  "sidecar-replaced": "sidecar-exited", "exited-without-ack": "sidecar-exited",
};

describe("native sidecar readiness", () => {
  let exitDir: string | undefined;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (exitDir) rmSync(exitDir, { recursive: true, force: true });
    exitDir = undefined;
  });

  for (const scenario of Object.keys(EXPECTED_STEP)) {
    it(`should ${scenario === "ready" ? "accept" : "refuse"} ${scenario} using the owned incarnation and correlated ACK`, async () => {
      const wrappedSecret = scenario === "parent-exited-with-wrapped-secret";
      const emptyOutput = scenario === "parent-exited-with-empty-output";
      const replayGap = scenario === "parent-exited-with-replay-gap";
      const reclaimed = scenario === "parent-reclaimed-by-sidecar";
      const exitedWithOutput = scenario === "parent-exited-with-output" || wrappedSecret || reclaimed;
      const prefix = "x".repeat(149);
      const secret = "fixtureOpaqueCredentialAcrossBothCuts";
      vi.stubEnv("H2A_TEST_CUT_SECRET", secret);
      const raw = wrappedSecret
        ? `Starting Muse\r\n${prefix} ${secret} ghp_fake eyJhbGciOiJIUzI1NiJ9.e30.c2ln Authorization: Token x\r\n`
        : "Starting Muse\r\nMuse refused a tool-output root inside the workspace token=fixture-secret\r\n\n";
      const lastLine = exitedWithOutput ? await renderTerminalScreen(raw, undefined, undefined, true) : "";
      let created = false;
      let challengeFile: string | undefined;
      let sidecarProbes = 0;
      proc.clear();
      proc.set("/proc/334/stat", procStat(334, scenario === "foreign-parent" ? 999 : 333,
        scenario === "foreign-group" ? 999 : 333, scenario === "zombie" ? "Z" : "S"));
      if (scenario === "unreadable") proc.clear();
      const state = (id: string, incarnation: string, pid: number) => ({ id, generation: "g", incarnation, pid, status: "running", socketPath: "/synthetic.sock" });
      op.mockImplementation((_command, argv: string[]) => {
        const operation = argv[1];
        let payload: unknown;
        if (operation === "ensure-host") payload = { hostPid: 1, socketPath: "/synthetic.sock", generation: "g", launchFence: true };
        if (operation === "admit") payload = { admitted: true };
        if (operation === "probe") {
          const id = argv[argv.indexOf("--id") + 1]!;
          if (created) expect(argv).toContain("/synthetic.sock");
          if (!id.endsWith(".h2a") && reclaimed) {
            payload = created ? { verdict: "dead" }
              : { verdict: "dead", state: { ...state(id, "parent", 222), status: "exited" } };
          } else if (created && !id.endsWith(".h2a") && (exitedWithOutput || emptyOutput || replayGap)) {
            payload = { verdict: "dead", state: { ...state(id, "parent", 222), status: "exited" } };
          } else if (!id.endsWith(".h2a")) payload = created && scenario === "parent-exited"
            ? { verdict: "dead" }
            : created && scenario === "parent-unknown" ? { verdict: "unknown", reason: "fixture host unreachable" }
              : { verdict: "live", state: state(id, created && scenario === "parent-replaced" ? "replaced" : "parent", 222) };
          else {
            if (created) sidecarProbes++;
            payload = !created ? { verdict: "dead" } : { verdict: "live", state: {
              ...state(id, scenario === "sidecar-replaced" && sidecarProbes > 1 ? "replaced" : "sidecar", 333),
              ...(scenario === "exited-without-ack" ? { status: "exited" } : {})
            } };
          }
        }
        if (operation === "create") {
          expect(argv.at(-1)).toBe("exec h2a mcp-serve --auto-open");
          const env = JSON.parse(readFileSync(argv[argv.indexOf("--env-file") + 1]!, "utf8"));
          challengeFile = env.H2A_MCP_READY_FILE;
          if (scenario !== "exited-without-ack" && scenario !== "parent-exited") writeFileSync(challengeFile!, JSON.stringify({
            kind: "h2a.mcp.ready", version: 1, pid: 334, sessionId: "ready-session",
            nonce: scenario === "wrong-nonce" ? "wrong" : env.H2A_MCP_READY_NONCE
          }), { mode: scenario === "wrong-mode" ? 0o644 : 0o600 });
          created = true;
          payload = state("h2a-worker.h2a", "sidecar", 333);
        }
        if (operation === "capture-since" && (exitedWithOutput || emptyOutput || replayGap)) {
          if (reclaimed) expect(created).toBe(false);
          expect(argv).toEqual(expect.arrayContaining(["--id", "h2a-worker", "--socket", "/synthetic.sock", "--format", "last-line"]));
          payload = { ...state("h2a-worker", "parent", 222), status: "exited", latestSeq: 1,
            text: lastLine, ...(replayGap ? { gap: true } : {}) };
        }
        return { status: 0, stdout: JSON.stringify(payload), stderr: "" };
      });
      op.mockClear();
      const failures: StructuredReadinessFailure[] = [];
      exitDir = mkdtempSync(join(tmpdir(), "sidecar-exit-"));
      const exitTailPath = join(exitDir, "exit.tail");
      if (exitedWithOutput) writeFileSync(exitTailPath, raw, { mode: 0o600 });
      expect(startNativeH2aSidecar("h2a-worker", tmpdir(), "h2a mcp-serve --auto-open",
        { verified: true, exitTailPath, onFailure: failure => failures.push(failure) }))
        .toBe(scenario === "ready");
      // The gate names the step it refused at, so a caller never has to guess.
      const expected = EXPECTED_STEP[scenario];
      expect(failures.map(failure => failure.step)).toEqual(expected === undefined ? [] : [expected]);
      if (expected === "agent-exited") {
        const line = !exitedWithOutput ? ""
          : wrappedSecret ? `: ${prefix} [REDACTED]`
          : ": Muse refused a tool-output root inside the workspace [REDACTED]";
        // The launching session keeps this one redacted line, JSON output included.
        expect(failures[0]?.detail).toBe(`the agent session h2a-worker exited during sidecar readiness${line} (exit output: ${exitTailPath})`);
        expect(statSync(exitTailPath).mode & 0o777).toBe(0o600);
        const expectedTail = replayGap ? "output truncated\n" : emptyOutput ? "empty output\n" : "session gone\n";
        expect(readFileSync(exitTailPath, "utf8")).toBe(exitedWithOutput ? raw : expectedTail);
      }
      if (reclaimed) expect(created).toBe(false);
      else {
        expect(challengeFile).toBeDefined();
        expect(() => readFileSync(challengeFile!, "utf8")).toThrow();
      }
    });
  }
});

it.each(["absent", "receipt-mismatch", "replaced-after-create", "same-parent"])(
  "checks the parent for an unverified companion (%s)", scenario => {
    const cwd = mkdtempSync(join(tmpdir(), "companion-parent-"));
    const parent = { socketPath: join(cwd, "fake.sock"), generation: "g", incarnation: "parent" };
    let created = false;
    op.mockImplementation((_command, argv: string[]) => {
      const id = argv[argv.indexOf("--id") + 1];
      const running = (incarnation: string) => ({ verdict: "live", state: { ...parent, id, incarnation, pid: 123, status: "running" } });
      let payload: unknown;
      switch (argv[1]) {
        case "probe":
          payload = id === "h2a-worker"
            ? scenario === "absent" ? { verdict: "dead" }
              : running(created && scenario === "replaced-after-create" ? "replacement" : "parent")
            : created ? running("companion") : { verdict: "dead" };
          break;
        case "ensure-host": payload = { ...parent, hostPid: 1, launchFence: true }; break;
        case "admit": payload = { admitted: true }; break;
        case "create": created = true; break;
      }
      return { status: 0, stdout: JSON.stringify(payload), stderr: "" };
    });
    try {
      expect(startNativeH2aSidecar("h2a-worker", cwd, "fixture", {
        parent: { ...parent, incarnation: scenario === "receipt-mismatch" ? "stale" : "parent" },
      })).toBe(scenario === "same-parent");
      expect(created).toBe(scenario === "replaced-after-create" || scenario === "same-parent");
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  },
);
