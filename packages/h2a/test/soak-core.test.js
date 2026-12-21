import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { scopedMkdtemp } from "@sentropic/h2a-runtime/scoped-temp";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

function scratchDir(prefix) {
  return scopedMkdtemp(prefix, REPO_ROOT, "soak-core-test");
}

test("soak core: host model defines every matrix host with unknown rows until MR-01b", async () => {
  const hostModel = await import("./soak/host-model.js");
  assert.deepEqual(
    [...hostModel.MATRIX_HOST_IDS].sort(),
    ["agy", "claude", "codex", "gemini", "hermes", "muse", "opencode", "vibe"]
  );
  const profiles = hostModel.listHostProfiles();
  assert.equal(profiles.length, 8);
  const expectedRows = [
    "bootExitCache",
    "mcpRecovery",
    "listChanged",
    "customNotifications",
    "stderrOverTty",
    "schemaShapes",
    "hookEventsVisibleToModel",
    "stdioPickup"
  ];
  for (const profile of profiles) {
    assert.ok(["registry-bridge", "direct-mcp-serve"].includes(profile.transport));
    assert.equal(profile.measured, false);
    assert.equal(profile.hostVersion, null);
    assert.equal(profile.measuredDate, null);
    for (const row of expectedRows) {
      assert.equal(profile.capabilities[row], "unknown", `${profile.id}.${row} must be unknown until MR-01b`);
    }
  }
  assert.equal(hostModel.getHostProfile("claude").transport, "registry-bridge");
  assert.equal(hostModel.getHostProfile("muse").transport, "registry-bridge");
  assert.equal(hostModel.getHostProfile("gemini").transport, "direct-mcp-serve");
  assert.equal(hostModel.getHostProfile("hermes").transport, "direct-mcp-serve");
  assert.equal(hostModel.getHostProfile("opencode").transport, "direct-mcp-serve");
  assert.throws(() => hostModel.getHostProfile("unknown-host"), /unknown host/i);
});

test("soak core: SLO report schema v1 validates adopted A1..A15 and byHost breakdown", async () => {
  const slo = await import("./soak/slo.js");
  assert.equal(slo.SOAK_REPORT_SCHEMA_VERSION, 1);
  assert.equal(slo.TARGET_STATUS, "adopted");
  assert.equal(slo.CRITERIA_IDS.length, 15);
  const dir = scratchDir("slo-");
  try {
    const report = slo.evaluateSloReport({
      scenario: "unit-check",
      seed: 42,
      hostProfiles: ["claude", "muse"],
      startedAt: "2026-12-19T00:00:00.000Z",
      finishedAt: "2026-12-19T00:00:01.000Z",
      observations: {
        boot: [
          { host: "claude", initialized: true, initializeLatencyMs: 120, exitedBeforeEof: false },
          { host: "muse", initialized: false, initializeLatencyMs: null, exitedBeforeEof: true, exitCode: 2 }
        ]
      }
    });
    const validation = slo.validateSoakReport(report);
    assert.equal(validation.valid, true, validation.errors.join("; "));
    const a1 = report.criteria.find((c) => c.id === "A1");
    assert.equal(a1.status, "breach");
    assert.equal(a1.byHost.claude.status, "ok");
    assert.equal(a1.byHost.muse.status, "breach");
    const a15 = report.criteria.find((c) => c.id === "A15");
    assert.equal(a15.status, "ok");
    assert.equal(report.criteria.find((c) => c.id === "A9").status, "no-data");

    const outPath = join(dir, "nested", "soak-report.json");
    slo.writeSoakReport(outPath, report);
    assert.equal(existsSync(outPath), true);
    const reloaded = JSON.parse(readFileSync(outPath, "utf8"));
    assert.equal(slo.validateSoakReport(reloaded).valid, true);

    assert.equal(slo.validateSoakReport({ schemaVersion: 99 }).valid, false);
    assert.equal(slo.validateSoakReport({ ...report, targetStatus: "proposed" }).valid, false);
    assert.equal(slo.validateSoakReport({ ...report, criteria: report.criteria.slice(0, 5) }).valid, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("soak core: fault preload is inert when unconfigured and injects fs errors when configured", () => {
  const preloadUrl = pathToFileURL(join(import.meta.dirname, "soak", "fault-preload.mjs")).href;
  assert.equal(existsSync(join(import.meta.dirname, "soak", "fault-preload.mjs")), true);
  const dir = scratchDir("fault-");
  try {
    const target = join(dir, "state.json");
    const logPath = join(dir, "timings.jsonl");
    writeFileSync(target, '{"ok":true}\n', "utf8");
    const probeScript = [
      'import fs from "node:fs";',
      "try {",
      `  const data = fs.readFileSync(${JSON.stringify(target)}, "utf8");`,
      '  console.log(JSON.stringify({ ok: true, data: data.trim() }));',
      "} catch (err) {",
      '  console.log(JSON.stringify({ ok: false, code: err.code }));',
      "}"
    ].join("\n");

    const inert = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
      env: { ...process.env, TMPDIR: dir, NODE_OPTIONS: `--import=${preloadUrl}` },
      encoding: "utf8"
    });
    assert.equal(inert.status, 0, inert.stderr);
    assert.deepEqual(JSON.parse(inert.stdout.trim()), { ok: true, data: '{"ok":true}' });

    const faultConfig = JSON.stringify({
      fsErrors: [{ match: "state.json", ops: ["readFileSync"], code: "EACCES", delayMs: 5 }],
      timingLogPath: logPath
    });
    const injected = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
      env: {
        ...process.env,
        TMPDIR: dir,
        NODE_OPTIONS: `--import=${preloadUrl}`,
        H2A_SOAK_FAULT_CONFIG: faultConfig
      },
      encoding: "utf8"
    });
    assert.equal(injected.status, 0, injected.stderr);
    assert.deepEqual(JSON.parse(injected.stdout.trim()), { ok: false, code: "EACCES" });
    const entries = readFileSync(logPath, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].code, "EACCES");
    assert.equal(entries[0].op, "readFileSync");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("soak core: probes parse status payloads and summarize latency percentiles", async () => {
  const probes = await import("./soak/probes.js");
  const summary = probes.summarizeLatencies([10, 20, 30, 40, 100]);
  assert.equal(summary.count, 5);
  assert.equal(summary.min, 10);
  assert.equal(summary.max, 100);
  assert.equal(summary.p50, 30);
  assert.ok(summary.p95 >= 40);
  assert.ok(summary.p99 >= summary.p95);

  const okClient = {
    async callTool(name) {
      assert.equal(name, "h2a_central_status");
      return {
        result: {
          content: [{
            type: "text",
            text: JSON.stringify({
              lag: { p99Ms: 12 },
              rssBytes: 64 * 1024 * 1024,
              openFds: 25,
              presenceCount: 2,
              deliveryStates: { deposited: 1, surfaced: 4 },
              blockerAges: [500]
            })
          }]
        }
      };
    }
  };
  const probed = await probes.probeCentralStatus(okClient);
  assert.equal(probed.ok, true);
  assert.equal(probed.rssBytes, 64 * 1024 * 1024);
  assert.equal(probed.presenceCount, 2);

  const failClient = {
    async callTool() {
      return { error: { code: -32000, message: "central_unavailable" } };
    }
  };
  const failed = await probes.probeCentralStatus(failClient);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /central_unavailable/);
});

test("soak core: startMcpClient detects exit before EOF", async () => {
  const { createDisposableEnv, startMcpClient } = await import("./soak/fleet.js");
  const { getHostProfile } = await import("./soak/host-model.js");
  const workDir = scratchDir("eof-");
  try {
    const env = createDisposableEnv(workDir);
    const client = startMcpClient({
      hostProfile: getHostProfile("claude"),
      args: ["-e", "process.exit(3)"],
      env
    });
    try {
      const exited = await client.waitForExit(2000);
      assert.equal(exited, true);
      const snap = client.snapshot();
      assert.equal(snap.exitedBeforeEof, true);
      assert.equal(snap.exitCode, 3);
    } finally {
      await client.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("soak core: S01 runs under every host profile and emits a valid SLO report", async () => {
  const { runS01 } = await import("./soak/scenarios/s01.js");
  const { getHostProfile, MATRIX_HOST_IDS } = await import("./soak/host-model.js");
  const { validateSoakReport } = await import("./soak/slo.js");
  const workDir = scratchDir("s01-");
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  try {
    const report = await runS01({ workDir, seed: 1080, timeoutMs: 8000 });
    const check = validateSoakReport(report);
    assert.equal(check.valid, true, check.errors.join("; "));
    assert.equal(report.scenario, "S01");
    assert.equal(report.targetStatus, "adopted");
    assert.deepEqual([...report.hosts].sort(), [...MATRIX_HOST_IDS].sort());
    const a1 = report.criteria.find((c) => c.id === "A1");
    const a3 = report.criteria.find((c) => c.id === "A3");
    const a15 = report.criteria.find((c) => c.id === "A15");
    assert.ok(a1 && a3 && a15);
    for (const host of MATRIX_HOST_IDS) {
      assert.ok(a1.byHost[host], `A1 missing host ${host}`);
      // Current unmodified binary: registry-bridge hosts exit before EOF (INV-1, assigned to MR-04a);
      // direct-mcp-serve hosts stay open until stdin EOF. Flip bridge expectation to 0 in MR-04a.
      const expectedExited = getHostProfile(host).transport === "registry-bridge" ? 1 : 0;
      assert.equal(a1.byHost[host].value.exitedBeforeEof, expectedExited, `A1 exitedBeforeEof for ${host}`);
      assert.equal(a1.byHost[host].status, expectedExited === 0 ? "ok" : "breach", `A1 status for ${host}`);
      assert.ok(a3.byHost[host], `A3 missing host ${host}`);
    }
    assert.equal(a15.status, "ok");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
