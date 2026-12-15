import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

const { stop, probe, capture } = vi.hoisted(() => ({ stop: vi.fn(() => true), probe: vi.fn(), capture: vi.fn() }));
vi.mock("./native-host.js", () => ({ killNativeSessionIfIncarnation: stop, nativeSessionState: probe, probeNativeOutputSince: capture }));
import { startLaunchGuard } from "./launch-guard.js";

describe("launch guard lifecycle", () => {
  for (const otherAttempt of [false, true]) {
    it(`should ${otherAttempt ? "ignore another attempt's receipt" : "preserve a completed receipt"} at EOF`, async () => {
      const directory = mkdtempSync(join(tmpdir(), "launch-guard-receipt-"));
      const path = join(directory, "launch.json");
      writeFileSync(path, JSON.stringify({ token: otherAttempt ? "other" : "owned", state: "started",
        ownership: { host: "tmux", sessions: [] } }));
      const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./launch-guard.ts", import.meta.url)), path],
        { env: { ...process.env, H2A_RUN_LAUNCH_TOKEN: "owned" }, stdio: ["pipe", "ignore", "pipe"] });
      try {
        child.stdin.end(JSON.stringify({ ownership: { host: "native", sessions: [] } }) + "\n");
        const [code] = await once(child, "exit");
        expect(code).toBe(0);
        const receipt = JSON.parse(readFileSync(path, "utf8"));
        expect(receipt.state).toBe(otherAttempt ? "stopped" : "started");
        expect(receipt.ownership.host).toBe(otherAttempt ? "native" : "tmux");
        if (otherAttempt) expect(receipt).toMatchObject({
          retrySafe: false, reason: { process: "launcher", code: "launcher-disconnected" },
        });
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
  it("should ignore a late spawn error after completion", () => {
    const directory = mkdtempSync(join(tmpdir(), "launch-guard-test-"));
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), unref() {} });
    try {
      const guard = startLaunchGuard(directory, { host: "native", sessions: [
        { name: "worker", socketPath: "/private/owned.sock", generation: "g", incarnation: "i" },
      ] }, (() => child) as never);
      guard.complete();
      child.emit("error", new Error("late spawn error"));
      expect(probe).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(join(directory, "launch.json"), "utf8")).state).toBe("started");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("should attest stopped sessions without a second failing kill", () => {
    const directory = mkdtempSync(join(tmpdir(), "launch-guard-test-"));
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), unref() {} });
    probe.mockReturnValue({ state: "found", session: { socketPath: "/private/owned.sock", generation: "g", incarnation: "i", status: "exited", exit: { exitCode: 17 } } });
    capture.mockReturnValue({ generation: "g", incarnation: "i", text: "discard\n" + "recent\n".repeat(20) });
    try {
      const guard = startLaunchGuard(directory, { host: "native", sessions: [
        { name: "worker", socketPath: "/private/owned.sock", generation: "g", incarnation: "i" },
      ] }, (() => child) as never);
      expect(guard.stop()).toBe(true);
      expect(stop).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(join(directory, "launch.json"), "utf8"))).toMatchObject({
        state: "stopped", retrySafe: false, reason: { process: "launcher", code: "launch-rolled-back" },
        nativeExits: [{ process: "worker", exitCode: 17, output: "recent\n".repeat(20).trimEnd() }],
      });
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("should record a launch as stopped once its absent tmux session was released from ownership", () => {
    // The launcher releases an owned tmux session that is provably gone before
    // it asks the guard to stop: the guard's pane-and-pid fence cannot attest a
    // pane that no longer exists, and would otherwise record "cleanup-failed".
    const directory = mkdtempSync(join(tmpdir(), "launch-guard-test-"));
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), unref() {} });
    try {
      const guard = startLaunchGuard(directory, { host: "tmux", sessions: [
        { name: "h2a-lane", pane: "%7", pid: 4242 },
      ] }, (() => child) as never);
      guard.own({ host: "tmux", sessions: [] });
      expect(guard.stop()).toBe(true);
      const receipt = JSON.parse(readFileSync(join(directory, "launch.json"), "utf8"));
      expect(receipt.state).toBe("stopped");
      expect(receipt.ownership.sessions).toEqual([]);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
