import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

import { startCentralMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";
import { authenticatedHttpRequest } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authenticated-http";
import { readState } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state";
import { captureCentralAttachment } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-context";
import { bridgeCentralMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/shim-bridge";
import { centralStatusReport } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/unmanaged-handover";
import { embeddedTools } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-descriptor";
import { describeCatalogue } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/catalogue";
import { H2A_CLI_MCP_TOOL_DESCRIPTORS } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/tools";
import { runCli } from "../dist/cli.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const WORK_TMP = join(REPO_ROOT, "tmp");
const EXPECTED_HINT = "reload plugins (/reload-plugins) or relaunch the session";
// C1: the shim announces this (host) package's version, read at runtime;
// no h2a version is compiled into cluster-mesh any more.
const hostVersion = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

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
  const mod = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-version-alignment");
  assert.equal(mod.BRIDGE_VERSION_RELOAD_HINT, EXPECTED_HINT);
  assert.equal(typeof mod.normalizeBridgeVersion, "function");
  assert.equal(typeof mod.detectBridgeVersionSkew, "function");

  assert.equal(mod.normalizeBridgeVersion(" 0.98.13-rc.10 "), "0.98.13-rc.10");
  assert.equal(mod.normalizeBridgeVersion("0.98.13+build.1"), "0.98.13+build.1");
  assert.equal(mod.normalizeBridgeVersion("0.98.13_dev"), "0.98.13_dev");
  assert.equal(mod.normalizeBridgeVersion(""), null);
  assert.equal(mod.normalizeBridgeVersion(null), null);
  assert.equal(mod.normalizeBridgeVersion("bad\nversion"), null);
  assert.equal(mod.normalizeBridgeVersion("\x1b[31m0.98.13"), null);
  assert.equal(mod.normalizeBridgeVersion("\x9b31m0.98.13"), null);
  assert.equal(mod.normalizeBridgeVersion("0.98\x8013"), null);
  assert.equal(mod.normalizeBridgeVersion("0.98\x9f13"), null);
  assert.equal(mod.normalizeBridgeVersion("0.98\u202e13"), null);
  assert.equal(mod.normalizeBridgeVersion("0.98.13 rc.10"), null);
  assert.equal(mod.normalizeBridgeVersion("0.98.13;drop"), null);
  assert.equal(mod.normalizeBridgeVersion("v".repeat(200)), null);

  const transports = [
    { attachmentId: "att-match", sessionId: "sess-match", instanceId: "claude:match", bridgeVersion: "0.98.13-rc.10" },
    { attachmentId: "att-old-none", sessionId: "sess-old" },
    { attachmentId: "att-mismatch", sessionId: "sess-skew", instanceId: "claude:skew", bridgeVersion: "0.98.13-rc.9" },
    { attachmentId: "att-legacy-reg", sessionId: "sess-legacy", shimVersion: "0.98.13-rc.8" },
    { attachmentId: "att-empty-fallback", sessionId: "sess-empty-fb", bridgeVersion: "", shimVersion: "0.98.13-rc.9" },
    { attachmentId: "att-invalid-fallback", sessionId: "sess-invalid-fb", bridgeVersion: "\x9b31m", shimVersion: "0.98.13-rc.9" },
    { attachmentId: "att-bad", sessionId: "sess-bad", bridgeVersion: "bad\x00ver" }
  ];

  const drift = mod.detectBridgeVersionSkew(transports, "0.98.13-rc.10");
  assert.equal(drift.length, 6, "matching attachment produces no entry");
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

  const emptyFb = drift.find((d) => d.attachmentId === "att-empty-fallback");
  assert.equal(emptyFb.bridgeVersion, "0.98.13-rc.9");
  assert.equal(emptyFb.reason, "mismatch");

  const invalidFb = drift.find((d) => d.attachmentId === "att-invalid-fallback");
  assert.equal(invalidFb.bridgeVersion, "0.98.13-rc.9");
  assert.equal(invalidFb.reason, "mismatch");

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

    // 3c. Control-character headers that pass Fetch new Headers() -> admitted, downgraded to "unknown".
    const ctrlCases = [
      { label: "esc", header: "\x1b[31m0.98.13" },
      { label: "csi", header: "\x9b31m0.98.13" },
      { label: "tab", header: "0.98\t13" },
      { label: "del", header: "0.98\x7f13" }
    ];
    const ctrlAtts = [];
    for (const c of ctrlCases) {
      const att = captureCentralAttachment(root, dir, { host: "claude" }, { CLAUDE_CODE_SESSION_ID: `ctrl-${c.label}-sess` });
      const res = await initializeRaw(central.markerPath, marker, {
        attachment: att,
        headers: { "x-h2a-bridge-version": c.header }
      });
      assert.equal(res.status, 200, `control header ${c.label} must not refuse admission`);
      ctrlAtts.push({ ...c, att });
    }

    // 4. Real shim-bridge attaches with the host version (matching) and auto-open identity.
    const realAtt = captureCentralAttachment(root, dir, { host: "claude", "auto-open": "true", name: "bridge-ver-match" }, { CLAUDE_CODE_SESSION_ID: "matching-shim-sess" });
    const frames = [];
    reader = createInterface({ input: output });
    reader.on("line", (line) => frames.push(JSON.parse(line)));
    running = bridgeCentralMcpStdio({ runtimeBase, stdin: input, stdout: output, signal: abort.signal, attachment: realAtt });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
    await until(() => frames.some((f) => f.id === "init"), 8000, "shim init");
    input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    // Wait for identity_ready on the live central transport so instanceId is asserted end-to-end.
    let realInstanceId;
    let lastIdentity;
    for (let i = 0; i < 40 && !realInstanceId; i++) {
      const callId = `id-${i}`;
      input.write(JSON.stringify({ jsonrpc: "2.0", id: callId, method: "tools/call", params: { name: "h2a_identity_status", arguments: {} } }) + "\n");
      await until(() => frames.some((f) => f.id === callId), 8000, `identity status ${callId}`);
      const frame = frames.find((f) => f.id === callId);
      const text = frame?.result?.content?.[0]?.text;
      if (text) {
        const parsed = JSON.parse(text);
        lastIdentity = parsed;
        if (parsed.state === "identity_ready" && parsed.instance) realInstanceId = parsed.instance;
      } else {
        lastIdentity = frame;
      }
      if (!realInstanceId) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(realInstanceId, `real shim transport should reach identity_ready: ${JSON.stringify(lastIdentity)}`);

    // Wait until central reflects all 9 attachments.
    const expectedCount = 5 + ctrlAtts.length;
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
      if (status.transports?.length === expectedCount) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(status.transports.length, expectedCount);

    const byId = new Map(status.transports.map((t) => [t.attachmentId, t]));
    assert.equal(byId.get(oldAtt.id).bridgeVersion, "unknown");
    assert.equal(byId.get(oldAtt.id).sessionId, "old-bridge-sess");
    assert.equal(byId.get(badHdrAtt.id).bridgeVersion, "unknown");
    assert.equal(byId.get(badHdrAtt.id).sessionId, "bad-header-sess");
    for (const c of ctrlAtts) {
      assert.equal(byId.get(c.att.id).bridgeVersion, "unknown", `control header ${c.label} must downgrade to unknown`);
      assert.equal(byId.get(c.att.id).sessionId, `ctrl-${c.label}-sess`);
    }
    assert.equal(byId.get(legacyAtt.id).bridgeVersion, "0.98.13-rc.9");
    assert.equal(byId.get(legacyAtt.id).sessionId, "legacy-rc9-sess");
    assert.equal(byId.get(skewAtt.id).bridgeVersion, "0.98.13-rc.8");
    assert.equal(byId.get(skewAtt.id).sessionId, "skew-header-sess");
    assert.equal(byId.get(realAtt.id).bridgeVersion, hostVersion);
    assert.equal(byId.get(realAtt.id).sessionId, "matching-shim-sess");
    assert.equal(byId.get(realAtt.id).instanceId, realInstanceId);

    // End-to-end MCP tools/call for h2a_central_status (scoped to this temp marker via H2A_MCP_AUTHORITY).
    const prevAuthority = process.env.H2A_MCP_AUTHORITY;
    process.env.H2A_MCP_AUTHORITY = central.markerPath;
    let mcpStatus;
    try {
      input.write(JSON.stringify({ jsonrpc: "2.0", id: "central-status", method: "tools/call", params: { name: "h2a_central_status", arguments: {} } }) + "\n");
      await until(() => frames.some((f) => f.id === "central-status"), 8000, "h2a_central_status tools/call");
      const statusFrame = frames.find((f) => f.id === "central-status");
      assert.ok(statusFrame?.result?.content?.[0]?.text, `unexpected tools/call response: ${JSON.stringify(statusFrame)}`);
      mcpStatus = JSON.parse(statusFrame.result.content[0].text);
    } finally {
      if (prevAuthority === undefined) delete process.env.H2A_MCP_AUTHORITY;
      else process.env.H2A_MCP_AUTHORITY = prevAuthority;
    }
    assert.ok(Array.isArray(mcpStatus.bridgeVersionDrift), "MCP h2a_central_status must include bridgeVersionDrift");
    assert.equal(mcpStatus.bridgeVersionDrift.length, expectedCount - 1);
    assert.equal(mcpStatus.bridgeVersionHint, EXPECTED_HINT);
    assert.equal(mcpStatus.bridgeVersionDrift.some((d) => d.attachmentId === realAtt.id), false);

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
    assert.equal(docJson.checks.bridgeVersionDrift.mismatchedCount, expectedCount - 1);
    assert.equal(docJson.checks.bridgeVersionDrift.hint, EXPECTED_HINT);
    assert.ok(docJson.warnings.some((w) => w.check === "bridgeVersionDrift"));

    // --runtime-base=<val> syntax also resolves the matching central.
    const eqBaseRes = await runBin(
      ["doctor", "--root", root, `--runtime-base=${runtimeBase}`, "--skip-hosts"],
      { ...process.env, HOME: fakeHome, H2A_ROOT: root }
    );
    assert.equal(eqBaseRes.status, 0, eqBaseRes.stderr);
    const eqBaseJson = JSON.parse(eqBaseRes.stdout);
    assert.equal(eqBaseJson.checks.bridgeVersionDrift.mismatchedCount, expectedCount - 1);

    const otherRoot = join(dir, "other-store");
    initStore(otherRoot);
    const otherRes = await runBin(
      ["doctor", "--root", otherRoot, "--runtime-base", runtimeBase, "--skip-hosts"],
      { ...process.env, HOME: fakeHome, H2A_ROOT: otherRoot }
    );
    assert.equal(otherRes.status, 0, otherRes.stderr);
    const otherJson = JSON.parse(otherRes.stdout);
    assert.equal(otherJson.checks.bridgeVersionDrift.skipped, true);

    // --root=<otherRoot> skips central even when H2A_ROOT matches marker.root.
    const eqRootRes = await runBin(
      ["doctor", `--root=${otherRoot}`, `--runtime-base=${runtimeBase}`, "--skip-hosts"],
      { ...process.env, HOME: fakeHome, H2A_ROOT: root }
    );
    assert.equal(eqRootRes.status, 0, eqRootRes.stderr);
    const eqRootJson = JSON.parse(eqRootRes.stdout);
    assert.equal(eqRootJson.checks.bridgeVersionDrift.skipped, true);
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

    // --skip-central must not invoke options.centralStatus programmatically.
    let centralCalled = false;
    const skipIo = makeIo(dir);
    const skipExit = runCli(["doctor", "--root", root, "--skip-hosts", "--skip-central"], skipIo, {
      centralStatus: () => {
        centralCalled = true;
        return { running: true, root, installedVersion: "0.98.13-rc.10", transports: [] };
      }
    });
    assert.equal(skipExit, 0);
    assert.equal(centralCalled, false, "doctor --skip-central must not call options.centralStatus");
    const skipReport = JSON.parse(skipIo.getStdout());
    assert.equal(skipReport.checks.bridgeVersionDrift.skipped, true);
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
