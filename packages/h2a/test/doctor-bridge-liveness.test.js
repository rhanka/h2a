import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { runCli } from "../dist/index.js";

function captureStreams(cwd) {
  let stdout = "";
  let stderr = "";
  return {
    stdout: { write: (chunk) => void (stdout += chunk) },
    stderr: { write: (chunk) => void (stderr += chunk) },
    cwd: () => cwd,
    get stdoutText() { return stdout; },
    get stderrText() { return stderr; }
  };
}

test("doctor: reports bridgeLiveness check in output", () => {
  const dir = mkdtempSync(join(process.cwd(), ".tmp", "doctor-bridge-red-"));
  const root = join(dir, "bus");
  try {
    runCli(["init", "--root", root], captureStreams(dir));
    const streams = captureStreams(dir);
    const rc = runCli(["doctor", "--root", root], streams);
    const report = JSON.parse(streams.stdoutText);
    assert.ok(
      report.checks?.bridgeLiveness !== undefined,
      `expected checks.bridgeLiveness in doctor output, got keys: ${Object.keys(report.checks ?? {}).join(", ")}`
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor: bridgeLiveness warns when no live claude bridge presence exists", () => {
  const dir = mkdtempSync(join(process.cwd(), ".tmp", "doctor-bridge-red2-"));
  const root = join(dir, "bus");
  try {
    runCli(["init", "--root", root], captureStreams(dir));
    const streams = captureStreams(dir);
    const rc = runCli(["doctor", "--root", root], streams);
    const report = JSON.parse(streams.stdoutText);
    const bl = report.checks?.bridgeLiveness;
    assert.ok(bl, "bridgeLiveness check must exist");
    // With no presence files at all, the check should report disconnected.
    assert.equal(bl.ok, false);
    assert.match(bl.message ?? "", /reload-plugins|disconnected|no live bridge/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor: bridgeLiveness is ok when a live claude presence exists", () => {
  const dir = mkdtempSync(join(process.cwd(), ".tmp", "doctor-bridge-red3-"));
  const root = join(dir, "bus");
  try {
    runCli(["init", "--root", root], captureStreams(dir));
    const presenceDir = join(root, "presence");
    mkdirSync(presenceDir, { recursive: true });
    writeFileSync(
      join(presenceDir, "sess__doctor-red3.json"),
      JSON.stringify({
        sessionId: "sess:doctor-red3",
        instance: "claude:test:doctor3",
        host: "claude",
        pid: process.pid,
        startedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
        state: "live",
        interests: { scopes: [], negotiations: [] },
        subscribedTopics: []
      })
    );
    const streams = captureStreams(dir);
    const rc = runCli(["doctor", "--root", root], streams);
    const report = JSON.parse(streams.stdoutText);
    const bl = report.checks?.bridgeLiveness;
    assert.ok(bl, "bridgeLiveness check must exist");
    assert.equal(bl.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
