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

function runDoctor(root, dir, extraArgs = []) {
  const streams = captureStreams(dir);
  const rc = runCli(["doctor", "--root", root, ...extraArgs], streams);
  return { rc, report: JSON.parse(streams.stdoutText) };
}

function writeLivePresence(root, name, overrides = {}) {
  const presenceDir = join(root, "presence");
  mkdirSync(presenceDir, { recursive: true });
  writeFileSync(
    join(presenceDir, name),
    JSON.stringify({
      sessionId: "sess:doctor",
      instance: "claude:test:doctor",
      host: "claude",
      pid: process.pid,
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      state: "live",
      interests: { scopes: [], negotiations: [] },
      subscribedTopics: [],
      ...overrides
    })
  );
}

test("doctor: reports bridgeLiveness check in output", (t) => {
  const dir = mkdtempSync(join(process.cwd(), ".tmp", "doctor-bridge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "bus");
  runCli(["init", "--root", root], captureStreams(dir));
  const { rc, report } = runDoctor(root, dir);
  assert.ok(
    report.checks?.bridgeLiveness !== undefined,
    `expected checks.bridgeLiveness in doctor output, got keys: ${Object.keys(report.checks ?? {}).join(", ")}`
  );
  assert.equal(typeof rc, "number");
  assert.equal(typeof report.ok, "boolean");
});

test("doctor: bridgeLiveness warns when no live bridge, and does NOT flip report.ok or rc", (t) => {
  const dir = mkdtempSync(join(process.cwd(), ".tmp", "doctor-bridge-warn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "bus");
  runCli(["init", "--root", root], captureStreams(dir));

  // Baseline: doctor with a live presence (bridgeLiveness ok).
  writeLivePresence(root, "sess__baseline.json");
  const baseline = runDoctor(root, dir);
  assert.equal(baseline.report.checks?.bridgeLiveness?.ok, true);

  // Now remove the presence: bridgeLiveness warns.
  rmSync(join(root, "presence"), { recursive: true, force: true });
  const warned = runDoctor(root, dir);
  const bl = warned.report.checks?.bridgeLiveness;
  assert.ok(bl, "bridgeLiveness check must exist");
  assert.equal(bl.ok, false);
  assert.match(bl.message ?? "", /reload-plugins|disconnected|no live bridge/i);
  assert.ok(
    (warned.report.warnings ?? []).some((w) => w.check === "bridgeLiveness"),
    "bridgeLiveness warning must be listed in warnings[]"
  );

  // The ONLY difference between baseline and warned is bridgeLiveness.
  // report.ok and rc must be IDENTICAL: the warning never flips them.
  assert.equal(
    warned.report.ok,
    baseline.report.ok,
    "bridgeLiveness warning must not flip report.ok"
  );
  assert.equal(warned.rc, baseline.rc, "bridgeLiveness warning must not change the exit code");
});

test("doctor: bridgeLiveness is ok when a live presence exists (any host)", (t) => {
  const dir = mkdtempSync(join(process.cwd(), ".tmp", "doctor-bridge-live-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "bus");
  runCli(["init", "--root", root], captureStreams(dir));
  writeLivePresence(root, "sess__doctor-live.json");

  const { rc, report } = runDoctor(root, dir);
  const bl = report.checks?.bridgeLiveness;
  assert.ok(bl, "bridgeLiveness check must exist");
  assert.equal(bl.ok, true);
});

test("doctor: bridgeLiveness counts a live non-claude host bridge (no hardcoded host filter)", (t) => {
  const dir = mkdtempSync(join(process.cwd(), ".tmp", "doctor-bridge-codex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "bus");
  runCli(["init", "--root", root], captureStreams(dir));
  writeLivePresence(root, "sess__doctor-codex.json", {
    sessionId: "sess:doctor-codex",
    instance: "codex:test:doctorcodex",
    host: "codex"
  });

  const { report } = runDoctor(root, dir, ["--host", "codex"]);
  const bl = report.checks?.bridgeLiveness;
  assert.ok(bl, "bridgeLiveness check must exist");
  // A live codex bridge must satisfy the check even when --host codex is
  // passed: the bus is shared across hosts, no hardcoded claude filter.
  assert.equal(bl.ok, true);
});
