import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

import { startCentralMcpServer } from "../dist/runtime/mcp-central.js";
import { authenticatedHttpRequest } from "../dist/runtime/handover/authenticated-http.js";
import { readState } from "../dist/runtime/handover/state.js";
import { captureCentralAttachment } from "../dist/runtime/mcp-central-context.js";
import { bridgeCentralMcpStdio } from "../dist/runtime/handover/shim-bridge.js";
import { centralStatusReport } from "../dist/runtime/unmanaged-handover.js";
import { embeddedPackageVersion, embeddedTools } from "../dist/runtime/mcp-central-descriptor.js";
import { describeCatalogue } from "../dist/runtime/handover/catalogue.js";
import { H2A_CLI_MCP_TOOL_DESCRIPTORS } from "../dist/runtime/mcp/tools.js";
import { runCli } from "../dist/cli.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const WORK_TMP = join(REPO_ROOT, "tmp");
const EXPECTED_HINT = "reload plugins (/reload-plugins) or relaunch the session";

function makeTempDir(prefix) {
  fs.mkdirSync(WORK_TMP, { recursive: true });
  return fs.mkdtempSync(join(WORK_TMP, prefix));
}

function makeIo(cwd) {
  let stdout = "";
  let stderr = "";
  return {
    stdout: { write: (s) => { stdout += s; return true; } },
    stderr: { write: (s) => { stderr += s; return true; } },
    cwd: () => cwd,
    getStdout: () => stdout,
    getStderr: () => stderr
  };
}

function initStore(root) {
  const io = makeIo(dirname(root));
  const rc = runCli(["init", "--root", root], io);
  assert.equal(rc, 0, `h2a init failed: ${io.getStderr()}`);
}

async function until(fn, timeoutMs = 8000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function initializeRaw(markerPath, marker, { attachment, headers = {} }) {
  const res = await authenticatedHttpRequest(
    markerPath,
    marker,
    new URL(marker.endpoint),
    {
      method: "POST",
      attachmentId: attachment.id,
      transportEpoch: 1,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-h2a-workspace": encodeURIComponent(attachment.workspace),
        "x-h2a-attachment-id": attachment.id,
        "x-h2a-transport-epoch": "1",
        "x-h2a-attachment": Buffer.from(JSON.stringify(attachment)).toString("base64url"),
        ...headers
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "h2a-central-shim", version: "3" }
        }
      })
    }
  );
  return res;
}

test("detectBridgeVersionSkew handles unknown, matching, mismatch, and legacy shimVersion", async () => {
  const mod = await import("../dist/runtime/mcp-version-alignment.js");
  assert.equal(mod.BRIDGE_VERSION_RELOAD_HINT, EXPECTED_HINT);
  assert.equal(typeof mod.normalizeBridgeVersion, "function");
  assert.equal(typeof mod.detectBridgeVersionSkew, "function");

  assert.equal(mod.normalizeBridgeVersion(" 0.98.13-rc.10 "), "0.98.13-rc.10");
  assert.equal(mod.normalizeBridgeVersion(""), null);
  assert.equal(mod.normalizeBridgeVersion(null), null);
  assert.equal(mod.normalizeBridgeVersion("bad\nversion"), null);
  assert.equal(mod.normalizeBridgeVersion("v".repeat(200)), null);

  const transports = [
    { attachmentId: "att-match", sessionId: "sess-match", instanceId: "claude:match", bridgeVersion: "0.98.13-rc.10" },
    { attachmentId: "att-old-none", sessionId: "sess-old" },
    { attachmentId: "att-mismatch", sessionId: "sess-skew", instanceId: "claude:skew", bridgeVersion: "0.98.13-rc.9" },
    { attachmentId: "att-legacy-reg", sessionId: "sess-legacy", shimVersion: "0.98.13-rc.8" },
    { attachmentId: "att-bad", sessionId: "sess-bad", bridgeVersion: "bad\x00ver" }
  ];

  const drift = mod.detectBridgeVersionSkew(transports, "0.98.13-rc.10");
  assert.equal(drift.length, 4, "matching attachment produces no entry");
  assert.equal(drift.some((d) => d.attachmentId === "att-match"), false);

  const none = drift.find((d) => d.attachmentId === "att-old-none");
  assert.deepEqual(none, {
    attachmentId: "att-old-none",
    sessionId: "sess-old",
    bridgeVersion: "unknown",
    installedVersion: "0.98.13-rc.10",
    reason: "unknown",
    hint: EXPECTED_HINT
  });

  const mismatch = drift.find((d) => d.attachmentId === "att-mismatch");
  assert.deepEqual(mismatch, {
    attachmentId: "att-mismatch",
    sessionId: "sess-skew",
    instanceId: "claude:skew",
    bridgeVersion: "0.98.13-rc.9",
    installedVersion: "0.98.13-rc.10",
    reason: "mismatch",
    hint: EXPECTED_HINT
  });

  const legacy = drift.find((d) => d.attachmentId === "att-legacy-reg");
  assert.equal(legacy.bridgeVersion, "0.98.13-rc.8");
  assert.equal(legacy.installedVersion, "0.98.13-rc.10");
  assert.equal(legacy.reason, "mismatch");
  assert.equal(legacy.hint, EXPECTED_HINT);

  const bad = drift.find((d) => d.attachmentId === "att-bad");
  assert.equal(bad.bridgeVersion, "unknown");
  assert.equal(bad.reason, "unknown");

  assert.deepEqual(
    mod.detectBridgeVersionSkew(
      [{ attachmentId: "att-ok", bridgeVersion: "0.98.13-rc.10" }],
      "0.98.13-rc.10"
    ),
    []
  );
});

test("central tracks bridgeVersion per attachment without altering admission and reports drift in centralStatusReport", { timeout: 30_000 }, async () => {
  const dir = makeTempDir("bridge-ver-central-");
  const root = join(dir, "store");
  const runtimeBase = join(dir, "run");
  fs.mkdirSync(runtimeBase, { mode: 0o700 });
  initStore(root);
  let central;
  const abort = new AbortController();
  const input = new PassThrough();
  const output = new PassThrough();
  let reader;
  let running;
  try {
    central = await startCentralMcpServer({ root, runtimeBase, physicalPrefix: dir });
    const marker = readState(central.markerPath, "marker").value;

    // 1. Old bridge sending neither header nor /register -> admitted, reported as "unknown".
    const oldAtt = captureCentralAttachment(root, dir, { host: "claude" }, { CLAUDE_CODE_SESSION_ID: "old-bridge-sess" });
    const oldInit = await initializeRaw(central.markerPath, marker, { attachment: oldAtt });
    assert.equal(oldInit.status, 200, "old bridge without version is still admitted");

    // 2. Legacy rc.9 bridge sending no header, only /register shimVersion -> reported as rc.9.
    const legacyAtt = captureCentralAttachment(root, dir, { host: "claude" }, { CLAUDE_CODE_SESSION_ID: "legacy-rc9-sess" });
    const legacyInit = await initializeRaw(central.markerPath, marker, { attachment: legacyAtt });
    assert.equal(legacyInit.status, 200);
    const legacySessionId = legacyInit.headers.get("mcp-session-id");
    assert.ok(legacySessionId);
    const served = describeCatalogue(embeddedTools);
    const profileId = `linux-${process.arch}-node${process.versions.node.split(".")[0]}`;
    const regRes = await authenticatedHttpRequest(
      central.markerPath,
      marker,
      new URL(`/_h2a-central/shim/${legacyAtt.id}/register`, marker.endpoint),
      {
        method: "POST",
        attachmentId: legacyAtt.id,
        transportEpoch: 1,
        headers: {
          "content-type": "application/json",
          "x-h2a-attachment": Buffer.from(JSON.stringify(legacyAtt)).toString("base64url")
        },
        body: JSON.stringify({
          attachmentId: legacyAtt.id,
          shimVersion: "0.98.13-rc.9",
          shimBuildId: "npm-unmanaged",
          shimProcessIdentity: legacyAtt.shimProcessIdentity,
          attachmentProtocol: 1,
          handoverProtocol: 1,
          downstreamProtocolVersion: "2025-06-18",
          servedDescriptorDigest: served.descriptorDigest,
          servedContractDigest: served.contractDigest,
          supportedCheckpointVersions: [1],
          capabilities: { listChanged: true, attachTransfer: true, admissionProof: true, transportResume: true },
          clientQualification: { profileId },
          sourceView: {
            generation: null,
            buildId: "npm-unmanaged",
            profileId,
            descriptorDigest: served.descriptorDigest,
            contractDigest: served.contractDigest
          }
        })
      }
    );
    assert.equal(regRes.status, 200, "legacy /register still succeeds");

    // 3. Mismatched bridge sending x-h2a-bridge-version header directly -> admitted, reported as mismatch.
    const skewAtt = captureCentralAttachment(root, dir, { host: "claude" }, { CLAUDE_CODE_SESSION_ID: "skew-header-sess" });
    const skewInit = await initializeRaw(central.markerPath, marker, {
      attachment: skewAtt,
      headers: { "x-h2a-bridge-version": "0.98.13-rc.8" }
    });
    assert.equal(skewInit.status, 200, "mismatched version header does not refuse admission");

    // 3b. Malformed/overlong header -> still admitted, reported as "unknown".
    const badHdrAtt = captureCentralAttachment(root, dir, { host: "claude" }, { CLAUDE_CODE_SESSION_ID: "bad-header-sess" });
    const badHdrInit = await initializeRaw(central.markerPath, marker, {
      attachment: badHdrAtt,
      headers: { "x-h2a-bridge-version": "v".repeat(200) }
    });
    assert.equal(badHdrInit.status, 200, "overlong version header does not refuse admission");

    // 4. Real shim-bridge attaches with its own embeddedPackageVersion (matching).
    const realAtt = captureCentralAttachment(root, dir, { host: "claude" }, { CLAUDE_CODE_SESSION_ID: "matching-shim-sess" });
    const frames = [];
    reader = createInterface({ input: output });
    reader.on("line", (line) => frames.push(JSON.parse(line)));
    running = bridgeCentralMcpStdio({ runtimeBase, stdin: input, stdout: output, signal: abort.signal, attachment: realAtt });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
    await until(() => frames.some((f) => f.id === "init"), 8000, "shim init");

    // Wait until central reflects all 5 attachments.
    let status;
    const fetchStatus = async () => {
      const res = await authenticatedHttpRequest(
        central.markerPath,
        marker,
        new URL("/_h2a-central/status", marker.endpoint)
      );
      return res.json();
    };
    for (let i = 0; i < 40; i++) {
      status = await fetchStatus();
      if (status.transports?.length === 5) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(status.transports.length, 5);

    const byId = new Map(status.transports.map((t) => [t.attachmentId, t]));
    assert.equal(byId.get(oldAtt.id).bridgeVersion, "unknown");
    assert.equal(byId.get(oldAtt.id).sessionId, "old-bridge-sess");
    assert.equal(byId.get(badHdrAtt.id).bridgeVersion, "unknown");
    assert.equal(byId.get(badHdrAtt.id).sessionId, "bad-header-sess");
    assert.equal(byId.get(legacyAtt.id).bridgeVersion, "0.98.13-rc.9");
    assert.equal(byId.get(legacyAtt.id).sessionId, "legacy-rc9-sess");
    assert.equal(byId.get(skewAtt.id).bridgeVersion, "0.98.13-rc.8");
    assert.equal(byId.get(skewAtt.id).sessionId, "skew-header-sess");
    assert.equal(byId.get(realAtt.id).bridgeVersion, embeddedPackageVersion);
    assert.equal(byId.get(realAtt.id).sessionId, "matching-shim-sess");

    // centralStatusReport lists unknown + legacy mismatch + header mismatch, NOT matching.
    const report = await centralStatusReport({ runtimeBase });
    assert.ok(Array.isArray(report.bridgeVersionDrift), "report must include bridgeVersionDrift array");
    const driftById = new Map(report.bridgeVersionDrift.map((d) => [d.attachmentId, d]));
    assert.equal(driftById.has(realAtt.id), false, "matching bridge must not be listed");
    assert.equal(driftById.get(oldAtt.id)?.reason, "unknown");
    assert.equal(driftById.get(oldAtt.id)?.bridgeVersion, "unknown");
    assert.equal(driftById.get(oldAtt.id)?.hint, EXPECTED_HINT);
    assert.equal(driftById.get(legacyAtt.id)?.reason, "mismatch");
    assert.equal(driftById.get(legacyAtt.id)?.bridgeVersion, "0.98.13-rc.9");
    assert.equal(driftById.get(legacyAtt.id)?.installedVersion, marker.packageVersion);
    assert.equal(driftById.get(skewAtt.id)?.reason, "mismatch");
    assert.equal(driftById.get(skewAtt.id)?.bridgeVersion, "0.98.13-rc.8");
    assert.equal(driftById.get(skewAtt.id)?.installedVersion, marker.packageVersion);
    assert.equal(report.bridgeVersionHint, EXPECTED_HINT);

    // Real CLI `h2a doctor` subprocess picks up the live central for matching root
    // and skips it for an unrelated root (never touches another central).
    const binPath = join(REPO_ROOT, "packages/h2a/dist/bin.js");
    const fakeHome = join(dir, "home");
    fs.mkdirSync(fakeHome, { recursive: true });
    const runBin = (args, env) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [binPath, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      const timer = setTimeout(() => { child.kill(); reject(new Error("runBin timeout")); }, 15_000);
      child.once("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
      child.once("error", (err) => { clearTimeout(timer); reject(err); });
    });
    const docRes = await runBin(
      ["doctor", "--root", root, "--runtime-base", runtimeBase, "--skip-hosts"],
      { ...process.env, HOME: fakeHome, H2A_ROOT: root }
    );
    assert.equal(docRes.status, 0, docRes.stderr);
    const docJson = JSON.parse(docRes.stdout);
    assert.equal(docJson.ok, true);
    assert.equal(docJson.checks.bridgeVersionDrift.mismatchedCount, 4);
    assert.equal(docJson.checks.bridgeVersionDrift.hint, EXPECTED_HINT);
    assert.ok(docJson.warnings.some((w) => w.check === "bridgeVersionDrift"));

    const otherRoot = join(dir, "other-store");
    initStore(otherRoot);
    const otherRes = await runBin(
      ["doctor", "--root", otherRoot, "--runtime-base", runtimeBase, "--skip-hosts"],
      { ...process.env, HOME: fakeHome, H2A_ROOT: otherRoot }
    );
    assert.equal(otherRes.status, 0, otherRes.stderr);
    const otherJson = JSON.parse(otherRes.stdout);
    assert.equal(otherJson.checks.bridgeVersionDrift.skipped, true);
  } finally {
    abort.abort();
    input.end();
    await running;
    reader?.close();
    output.end();
    await central?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("h2a doctor reports bridgeVersionDrift as a non-fatal warning and emits no warning when matching", () => {
  const dir = makeTempDir("bridge-ver-doctor-");
  const root = join(dir, "store");
  initStore(root);
  try {
    // Matching -> no warning
    const okIo = makeIo(dir);
    const okExit = runCli(["doctor", "--root", root, "--skip-hosts"], okIo, {
      centralStatus: () => ({
        running: true,
        root,
        installedVersion: "0.98.13-rc.10",
        transports: [{ attachmentId: randomUUID(), sessionId: "sess-ok", instanceId: "claude:ok", bridgeVersion: "0.98.13-rc.10" }]
      })
    });
    assert.equal(okExit, 0);
    const okReport = JSON.parse(okIo.getStdout());
    assert.equal(okReport.ok, true);
    assert.equal(okReport.warnings.some((w) => w.check === "bridgeVersionDrift"), false);
    assert.equal(okReport.checks.bridgeVersionDrift.mismatchedCount, 0);

    // Mismatch + unknown -> warning with hint, report.ok remains true
    const warnIo = makeIo(dir);
    const warnExit = runCli(["doctor", "--root", root, "--skip-hosts"], warnIo, {
      centralStatus: () => ({
        running: true,
        root,
        installedVersion: "0.98.13-rc.10",
        transports: [
          { attachmentId: "att-1", sessionId: "sess-rc9", instanceId: "claude:rc9", bridgeVersion: "0.98.13-rc.9" },
          { attachmentId: "att-2", sessionId: "sess-old" }
        ]
      })
    });
    assert.equal(warnExit, 0);
    const warnReport = JSON.parse(warnIo.getStdout());
    assert.equal(warnReport.ok, true, "bridge version drift is a read-only warning");
    assert.equal(warnReport.checks.bridgeVersionDrift.mismatchedCount, 2);
    assert.equal(warnReport.checks.bridgeVersionDrift.hint, EXPECTED_HINT);
    const warning = warnReport.warnings.find((w) => w.check === "bridgeVersionDrift");
    assert.ok(warning, "doctor warnings must include bridgeVersionDrift");
    assert.equal(warning.hint, EXPECTED_HINT);
    assert.match(warning.message, /claude:rc9/);
    assert.match(warning.message, /0\.98\.13-rc\.9/);
    assert.match(warning.message, /0\.98\.13-rc\.10/);
    assert.match(warning.message, /unknown/);
    assert.match(warning.message, /\/reload-plugins/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("h2a_central_status tool description documents bridgeVersionDrift and reload hint", () => {
  const tool = H2A_CLI_MCP_TOOL_DESCRIPTORS.find((t) => t.name === "h2a_central_status");
  assert.ok(tool);
  assert.match(tool.description, /bridgeVersionDrift/);
  assert.match(tool.description, /\/reload-plugins/);
});
