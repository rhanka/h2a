// Sanctioned MCP central handover for unmanaged (npm -g) installations.
// Every world is a throwaway HOME / runtime base / npm prefix under TMPDIR:
// no live central, socket, pid or workspace of the host is ever touched.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs, { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Agent, ServerResponse, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bridgeCentralMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-client";
import { captureCentralAttachment } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-context";
import { canonicalRootPath, currentIdentity, ownerLiveness } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { readCentralClientMarker } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-discovery";
import { startCentralMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";
import { ensureCentralForRoot } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-start";
import { centralOperator } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-operator";
import { centralHandoverTool, runUnmanagedHandover, handoverTracePath } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/unmanaged-handover";
import { provisionBridgeLock, readBridgeLock } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock";
import { configuration as memoryConfiguration, entry as memoryEntry, fixture as memoryFixture } from "./helpers/engram-memory-contract.js";
import { ColdAdministration } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/administration";
import { HandoverGate, handoverRefusal } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/unmanaged-gate";
import { AttachmentParticipant } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/participants";
import { DriftSensor } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/unmanaged-install";
import { CatalogueView, describeCatalogue } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/catalogue";
import { readState, publishState, replaceState } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state";
import { OwnershipRegistry, OperationLedger } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/ownership";
import { authenticatedHttpRequest, createAuthenticatedServer, readAuthenticationKey } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authenticated-http";
import { ConnectionAuthentication, FrameVerifier } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authentication";
import { embeddedTools } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-descriptor";
import { digest } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/wire";
import { createLocalStore } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/index";
import { runCentralMcpServe } from "../dist/cli.js";
import { qualificationRoot } from "./helpers/qual-env.js";

const PKG = fileURLToPath(new URL("../", import.meta.url));
const REPO_NODE_MODULES = fileURLToPath(new URL("../../../node_modules", import.meta.url));
const LEGACY_FIXTURE = fileURLToPath(new URL("./fixtures/central-legacy-source.mjs", import.meta.url));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// Safety net only: every wait below also ends on its own event (a child that
// exits fails its marker wait at once; the shim answers each request by its
// 55 s deadline). Loaded runners slow these events down; they never skip them.
const EVENT_SAFETY_MS = 600_000;

// ---------------------------------------------------------------- worlds

// h2a_run refuses durable agent workspaces under the OS temporary directory:
// worlds that launch runs live under the repository qualification root.
function createWorld(label, { durableWorkspace = false } = {}) {
  const base = durableWorkspace ? join(qualificationRoot, "central-unmanaged-handover") : tmpdir();
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, `h2a-uh-${label}-`));
  chmodSync(dir, 0o700);
  const home = join(dir, "home"), runtime = join(dir, "run"), repo = join(dir, "repo");
  const prefix = join(home, ".npm-global"), rootDir = join(home, "h2a-workspace", ".h2a");
  for (const path of [home, runtime, repo, prefix, rootDir, join(home, ".config")]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const env = {
    PATH: `${join(prefix, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_RUNTIME_DIR: runtime, H2A_ROOT: rootDir,
    H2A_MCP_CENTRAL: "1", H2A_MCP_CENTRAL_SYSTEMD_SCOPE: "0", H2A_MCP_CENTRAL_QUIET_SCOPE_FALLBACK: "1",
    H2A_CENTRAL_DRIFT_POLL_MS: "200", TMPDIR: tmpdir(), LANG: "C.UTF-8"
  };
  return { label, dir, home, runtime, repo, prefix, root: canonicalRootPath(rootDir), env,
    entry: join(prefix, "lib/node_modules/@sentropic/h2a/dist/bin.js"),
    markerPath: join(runtime, "h2a-mcp-central", "marker.json"), stateDirectory: join(runtime, "h2a-mcp-central"),
    children: [], shims: [] };
}

/** Emulates `npm i -g @sentropic/h2a@<version>`: staged payload renamed over the old one. */
function install(world, version, { corruptEntry = false } = {}) {
  const scope = join(world.prefix, "lib/node_modules/@sentropic");
  mkdirSync(scope, { recursive: true, mode: 0o755 });
  const staging = join(scope, `.h2a-staging-${randomUUID()}`);
  mkdirSync(staging, { mode: 0o755 });
  cpSync(join(PKG, "dist"), join(staging, "dist"), { recursive: true });
  const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8"));
  writeFileSync(join(staging, "package.json"), JSON.stringify({ ...pkg, version }, null, 2) + "\n", { mode: 0o644 });
  for (const name of ["registry", "schema", "skills", "scripts", "hooks", "focus-kit", "vendor", "fixtures", "focus-app", ".claude-plugin", ".codex-plugin"]) {
    if (existsSync(join(PKG, name))) symlinkSync(join(PKG, name), join(staging, name));
  }
  symlinkSync(REPO_NODE_MODULES, join(staging, "node_modules"));
  if (corruptEntry) writeFileSync(join(staging, "dist/bin.js"), "#!/usr/bin/env node\nthrow new Error('corrupt payload');\n");
  chmodSync(join(staging, "dist/bin.js"), 0o755);
  const target = join(scope, "h2a");
  if (existsSync(target)) {
    const trash = join(scope, `.h2a-trash-${randomUUID()}`);
    renameSync(target, trash);
    rmSync(trash, { recursive: true, force: true });
  }
  renameSync(staging, target);
  const bin = join(world.prefix, "bin");
  mkdirSync(bin, { recursive: true, mode: 0o755 });
  if (!existsSync(join(bin, "h2a"))) symlinkSync("../lib/node_modules/@sentropic/h2a/dist/bin.js", join(bin, "h2a"));
}

function readMarker(world) {
  try { return readCentralClientMarker(world.markerPath); } catch { return undefined; }
}

// A v2 marker shaped like the one the central publishes, for suites that stand
// in for the central with an authenticated fixture instead of a real process.
function fixtureMarker({ stateDirectory, root }) {
  const bootId = randomUUID();
  return { schemaVersion: 2, service: "h2a-mcp-central", namespaceId: randomUUID(),
    prefixId: digest({ canonicalPrefix: root, uid: process.getuid() }), uid: process.getuid(),
    stateDirectory, endpoint: "http://127.0.0.1:1/mcp", endpointMode: "discovered", generation: randomUUID(),
    publicationEpoch: { bootId, counter: 1 },
    processIdentity: { machineId: randomUUID().replaceAll("-", ""), bootId, pidNamespace: "1", nsNet: "1",
      pid: process.pid, startTime: 1 },
    predecessorGeneration: null, root, pid: process.pid, startedAt: new Date().toISOString(),
    packageVersion: "0.0.0-fixture", buildId: "fixture", manifestDigest: digest({ buildId: "fixture" }),
    protocol: 2, handoverProtocol: 1,
    handoverCapabilities: { managedImage: false, endpointPinned: false, restrictions: [], primitives: [], attachTransfer: false, liveCoordinator: false },
    mcpProtocolVersions: ["2025-06-18"], descriptorDigest: digest({ tools: [] }), contractDigest: digest({ tools: [] }),
    state: "ready", token: randomUUID(), authKeyReference: "authentication-key.json" };
}

async function waitFor(predicate, { timeoutMs = 30_000, pollMs = 50, describe = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await delay(pollMs);
  }
  throw new Error(`timeout waiting for ${describe}`);
}

async function status(world) {
  return centralOperator("status", { runtimeBase: world.runtime });
}

async function waitStatus(world, predicate, describe, timeoutMs = EVENT_SAFETY_MS) {
  let last;
  try {
    return await waitFor(async () => { last = await status(world); return predicate(last) ? last : undefined; }, { timeoutMs, pollMs: 100, describe });
  } catch (error) { throw new Error(`${error.message} (last=${JSON.stringify(last)?.slice(0, 600)})`); }
}

function startCliCentral(world, args = []) {
  const child = spawn(process.execPath, [world.entry, "mcp-central-serve", "--root", world.root, "--runtime-base", world.runtime, ...args],
    { env: world.env, cwd: world.home, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  world.children.push(child);
  const exited = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
  return waitFor(() => {
    if (child.exitCode !== null) throw new Error(`central exited ${child.exitCode}: ${stderr}`);
    const marker = readMarker(world);
    return marker?.pid === child.pid ? { child, marker, exited, stderr: () => stderr } : undefined;
  }, { timeoutMs: EVENT_SAFETY_MS, describe: "central marker" });
}

function startLegacyCentral(world) {
  const child = spawn(process.execPath, [LEGACY_FIXTURE, join(world.prefix, "lib/node_modules/@sentropic/h2a/dist"), world.root, world.runtime, world.prefix],
    { env: world.env, cwd: world.home, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  world.children.push(child);
  const exited = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
  return waitFor(() => {
    if (child.exitCode !== null) throw new Error(`legacy central exited ${child.exitCode}: ${stderr}`);
    const marker = readMarker(world);
    return marker?.pid === child.pid ? { child, marker, exited, stderr: () => stderr } : undefined;
  }, { timeoutMs: EVENT_SAFETY_MS, describe: "legacy central marker" });
}

function runCli(world, args, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [world.entry, ...args], { env: world.env, cwd: world.home, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += String(chunk); });
    child.stderr.on("data", chunk => { stderr += String(chunk); });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`cli timeout: ${stderr}`)); }, timeoutMs);
    child.once("exit", code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function cleanupWorld(world) {
  await Promise.all(world.shims.map(shim => shim.close().catch(() => {})));
  // Detached successors are only ever processes of this world's own marker.
  const marker = readMarker(world);
  if (marker && ownerLiveness(marker, currentIdentity()) === "alive") { try { process.kill(marker.pid, "SIGKILL"); } catch { /* gone */ } }
  for (const child of world.children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await delay(50);
  rmSync(world.dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- shims

function openShim(world, index, { attachOnly, ensure, fetchCatalogue, session, attachmentEnv } = {}) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const attachment = captureCentralAttachment(world.root, world.repo, { host: "claude", "auto-open": "true", wake: "auto" },
    { ...attachmentEnv, CLAUDE_CODE_SESSION_ID: session ?? `uh-${world.label}-${index}` });
  const frames = [], pending = new Map();
  let nextId = 0, ended = false;
  createInterface({ input: stdout }).on("line", line => {
    let frame; try { frame = JSON.parse(line); } catch { return; }
    frames.push(frame);
    if (frame.id !== undefined && pending.has(frame.id)) {
      const entry = pending.get(frame.id); pending.delete(frame.id); clearTimeout(entry.timer); entry.resolve(frame);
    }
  });
  const done = bridgeCentralMcpStdio({ runtimeBase: world.runtime, stdin, stdout, workspaceRoot: world.repo, attachment,
    // Like the product shim: ensure() reuses a healthy central (or starts the
    // installed entry). A shim whose handshake timed out on a starved central
    // goes through it before retrying, so a throwing stub would strand it.
    ...(attachOnly ? { attachOnly } : { ensure: ensure ?? (async () => { const { launchCentral } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/launch");
      await launchCentral({ directory: world.stateDirectory, root: world.root, installation: undefined,
        physicalPrefix: world.prefix, fallbackEntry: world.entry, environment: world.env }); }) }), stderr: { write() {} },
    ...(fetchCatalogue ? { fetchCatalogue } : {}) })
    .then(() => { ended = true; });
  const shim = {
    index, attachment, frames, done,
    get ended() { return ended; },
    call(method, params, timeoutMs = 180_000) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`shim ${index}: timeout waiting for ${method}`)); }, timeoutMs);
        pending.set(id, { resolve, timer });
        stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
      });
    },
    notify(method, params) { stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }) + "\n"); },
    async tool(name, args = {}, timeoutMs) {
      const frame = await shim.call("tools/call", { name, arguments: args }, timeoutMs);
      return frame;
    },
    close() { stdin.end(); return done; }
  };
  world.shims.push(shim);
  return shim;
}

const toolJson = frame => JSON.parse(frame.result.content[0].text);

// A shim that observed a successor's marker before a rollback stays in its
// bounded reconnection backoff for a few seconds and answers a retry-safe
// central_unavailable meanwhile; it must converge back to a served call.
async function servedEventually(shim, name, args = {}) {
  let last;
  return waitFor(async () => {
    last = await shim.tool(name, args);
    if (last.result) return last;
    assert.doesNotMatch(JSON.stringify(last.error), PERMANENT_TOOL_ERRORS);
    return undefined;
  }, { timeoutMs: EVENT_SAFETY_MS, pollMs: 500, describe: `shim ${shim.index} served ${name}` }).catch(error => { throw new Error(`${error.message}: ${JSON.stringify(last)}`); });
}

// Waits on the identity outcome, not on a short clock: transient states
// (pending, retryable identity_timeout, a reconnecting transport answering a
// retry-safe central_unavailable, a busy mutation lock, an idempotent status
// read that timed out on a starved central) keep waiting, while a permanent
// outcome fails at once. tool_unavailable_on_generation is never a transient
// state: it is the regression this suite guards (a lost catalogue).
const PERMANENT_TOOL_ERRORS = /tool_unavailable_on_generation|legacy_requires_cold_upgrade/;
async function identityOf(shim, timeoutMs = 600_000) {
  let last;
  try {
    return await waitFor(async () => {
      const frame = await shim.tool("h2a_identity_status", {}, 120_000);
      last = frame;
      if (!frame.result) {
        if (PERMANENT_TOOL_ERRORS.test(JSON.stringify(frame.error))) throw new Error(`shim ${shim.index} identity call refused: ${JSON.stringify(frame.error)}`);
        return undefined;
      }
      const value = toolJson(frame);
      if (value.state === "identity_failed" && value.retryable === false) throw new Error(`shim ${shim.index} identity failed permanently: ${JSON.stringify(value).slice(0, 600)}`);
      return value.state === "identity_ready" ? value.instance : undefined;
    }, { timeoutMs, pollMs: 500, describe: `shim ${shim.index} identity` });
  } catch (error) { throw new Error(`${error.message}: ${JSON.stringify(last)?.slice(0, 1200)}`); }
}

async function attach(world, count, options) {
  // Serial activation: each identity mint holds the registry lock; a burst of
  // twenty concurrent mints is a different (covered elsewhere) scenario.
  // Setup only: a host whose first activation failed on a starved store
  // (e.g. session_open_failed: mutation_lock_unavailable) reconnects with a
  // new conversation; the swap invariants are asserted from the baseline on.
  const shims = [], instances = [];
  for (let i = 0; i < count; i++) {
    for (let attempt = 0; ; attempt++) {
      const shim = openShim(world, i, { ...(options ?? {}), session: `uh-${world.label}-${i}${attempt ? `-r${attempt}` : ""}` });
      const init = await shim.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1.0" } });
      assert.ok(init.result, JSON.stringify(init));
      shim.notify("notifications/initialized");
      try { instances.push(await identityOf(shim)); shims.push(shim); break; }
      catch (error) {
        if (attempt >= 2 || !/identity failed permanently/.test(error.message)) throw error;
        world.shims.splice(world.shims.indexOf(shim), 1);
        await shim.close().catch(() => {});
      }
    }
  }
  // The handover invariants (0 outcome_unknown, 0 refusal) apply from here:
  // a starved central during the initial attach is not part of the swap.
  for (const shim of shims) shim.baseline = shim.frames.length;
  return { shims, instances };
}

// expectedInstance is the identity a shim carries across generations: it
// never changes, and the successor re-activates exactly that instance.
async function assertIdentityKept(shim, expected) {
  assert.equal(shim.attachment.expectedInstance, expected, `shim ${shim.index} expectedInstance kept`);
  assert.equal(await identityOf(shim), expected, `shim ${shim.index} kept its instance`);
}
async function assertIdentitiesKept(shims, instances) {
  for (const [i, shim] of shims.entries()) await assertIdentityKept(shim, instances[i]);
}

function assertNoCut(shims) {
  for (const shim of shims) {
    assert.equal(shim.ended, false, `shim ${shim.index} stdio ended`);
    const unknown = shim.frames.slice(shim.baseline ?? 0).filter(frame => frame.error && /outcome_unknown/.test(JSON.stringify(frame.error)));
    assert.deepEqual(unknown, [], `shim ${shim.index} saw outcome_unknown: ${JSON.stringify(unknown)}`);
  }
}

// Signed generation end of a generation, wherever compaction put it (the
// state directory or an archive/batch-* directory), checked by the verifier.
function generationEndProved(world, sourceMarker) {
  const archive = join(world.stateDirectory, "archive"), batches = new Map();
  if (existsSync(archive)) for (const batch of readdirSync(archive)) {
    if (batch.startsWith("batch-") && existsSync(join(archive, batch, `generation-end-${sourceMarker.generation}.json`))) batches.set(sourceMarker.generation, batch);
  }
  // The proof is published once, at commit, by the source itself (signed);
  // its presence (state directory or archive batch) is the durable fact.
  const name = `generation-end-${sourceMarker.generation}.json`;
  const proved = existsSync(join(world.stateDirectory, name)) || batches.has(sourceMarker.generation);
  const listing = () => JSON.stringify({ expected: name, state: readdirSync(world.stateDirectory).filter(name => name.startsWith("generation-end-")),
    archive: existsSync(archive) ? readdirSync(archive).map(entry => entry.startsWith("batch-") ? { [entry]: readdirSync(join(archive, entry)).filter(f => f.startsWith("generation-end-")) } : entry) : [],
    manifest: existsSync(join(archive, "manifest.jsonl")) ? readFileSync(join(archive, "manifest.jsonl"), "utf8").slice(-1500) : null,
    traces: readdirSync(world.stateDirectory).filter(f => /^handover-[0-9a-f]+\.json$/.test(f)).map(f => { try { const t = JSON.parse(readFileSync(join(world.stateDirectory, f), "utf8")); return { state: t.state, source: t.source?.generation, target: t.target?.generation, events: t.events?.map(e => e.state) }; } catch { return f; } }) });
  return { proved, listing };
}

// Diagnostics for an unexpected outcome: the detached centrals' own log.
function centralLog(world) {
  try { return readFileSync(join(world.stateDirectory, "mcp-central.log"), "utf8").split("\n")
    .filter(line => !/identity ready|auto-opened|inbox-wake|identity migration|drive-consent|h2a\.mcp\.phase/.test(line)).slice(-40).join("\n"); }
  catch { return "(no central log)"; }
}

function pauseState(world) {
  try { return readState(join(world.stateDirectory, "operator-stop.json"), "pause")?.value ?? null; } catch { return null; }
}

function trace(world, handoverId) {
  return readState(handoverTracePath(world.stateDirectory, handoverId), "unmanagedHandover")?.value;
}

// ---------------------------------------------------------------- units

test("handover gate holds work, then releases it as reopened or committed", async () => {
  const gate = new HandoverGate();
  assert.equal(await gate.wait(10), "reopened");
  gate.close("h-1");
  const held = gate.wait(5_000);
  assert.equal(gate.held(), 1);
  gate.reopen();
  assert.equal(await held, "reopened");
  gate.close("h-2"); gate.standby();
  const committed = gate.wait(5_000);
  gate.commit("00000000-0000-4000-8000-000000000001");
  assert.equal(await committed, "committed");
  const refusal = handoverRefusal(gate);
  assert.equal(refusal.accepted, false);
  assert.equal(refusal.execution, "not_started");
  assert.equal(refusal.handover.handoverId, "h-2");
  assert.throws(() => gate.reopen(), /handover_gate_committed/);
});

test("passive drift sensor reports served vs installed version from one stat per poll", () => {
  const world = createWorld("drift");
  try {
    install(world, "0.0.1-drift.1");
    const sensor = new DriftSensor({ entry: world.entry, servedVersion: "0.0.1-drift.1", pollMs: 60_000 });
    let snapshot = sensor.poll();
    assert.equal(snapshot.installation, "npm-global");
    assert.equal(snapshot.driftDetected, false);
    install(world, "0.0.1-drift.2");
    snapshot = sensor.poll();
    assert.equal(snapshot.driftDetected, true);
    assert.equal(snapshot.servedVersion, "0.0.1-drift.1");
    assert.equal(snapshot.installedVersion, "0.0.1-drift.2");
    assert.match(snapshot.installedEntryDigest, /^sha256:/);
    const unsupported = new DriftSensor({ entry: join(PKG, "dist/bin.js"), servedVersion: "x" }).poll();
    assert.equal(unsupported.installation, "unsupported");
    assert.equal(unsupported.driftDetected, false);
  } finally { rmSync(world.dir, { recursive: true, force: true }); }
});

test("shim catalogue adopts an unmanaged successor's catalogue", () => {
  const base = describeCatalogue([{ name: "a", inputSchema: { type: "object" } }]);
  const next = describeCatalogue([{ name: "a", inputSchema: { type: "object" } }, { name: "b", inputSchema: { type: "object" } }]);
  const view = new CatalogueView(base);
  assert.equal(view.install(next), false, "a contract change without proof stays degraded");
  assert.equal(view.state, "DEGRADED_CATALOGUE");
  assert.equal(view.adopt(next), true);
  assert.equal(view.state, "CURRENT");
  assert.deepEqual(view.tools().map(tool => tool.name), ["a", "b"]);
  assert.equal(view.canCall("b"), true);
});

test("unlocked OwnershipRegistry sync tolerates concurrent atomic state replacement (StateIncarnationChangedError)", () => {
  const dir = mkdtempSync(join(tmpdir(), "h2a-uh-sync-swap-"));
  chmodSync(dir, 0o700);
  const origOpenSync = fs.openSync;
  try {
    const identity = currentIdentity();
    const writer = new OwnershipRegistry({ directory: dir, generation: randomUUID(), processIdentity: identity });
    const attachmentId = randomUUID();
    const token = writer.claim({ attachmentId, presenceSessionId: `pending:${attachmentId}`, expectedInstance: "identity_disabled" });
    const reader = new OwnershipRegistry({ directory: dir, generation: randomUUID(), processIdentity: identity, readOnly: true });
    const ownerPath = writer.ownerPath(attachmentId);

    // Advance the file once so reader.syncIfExternalChange() must re-ingest ownerPath.
    writer.updateIdentity(token, "session-1", "inst-1");
    const afterFirst = readState(ownerPath, "ownership");
    assert.equal(afterFirst.value.expectedInstance, "inst-1");

    // Inject an atomic rename between readState's lstatSync and openSync on the first read.
    let swapped = false;
    fs.openSync = (path, ...args) => {
      if (!swapped && path === ownerPath) {
        swapped = true;
        replaceState(ownerPath, { ...afterFirst.value, expectedInstance: "inst-2" }, "ownership", afterFirst);
      }
      return origOpenSync(path, ...args);
    };
    syncBuiltinESMExports();

    assert.equal(reader.syncIfExternalChange(), true);
    assert.equal(swapped, true, "test must trigger the lstat/open inode swap");
    assert.equal(reader.ownersById.get(attachmentId)?.expectedInstance, "inst-2");
  } finally {
    fs.openSync = origOpenSync;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Exhaustion regression (review #1017 round 2): startup hydration must never
// publish a clean revision stamp after a contended read. Four consecutive
// atomic swaps exhaust readStateToleratingSwap's bounded retry on BOTH the
// control-file hydration (owner) and the ledger hydration (operation); the
// next sync must re-read and recover both instead of silently omitting them
// until some unrelated revision bump.
test("startup hydration exhausted by four consecutive swaps stays dirty and recovers owner and operation on next sync", () => {
  const dir = mkdtempSync(join(tmpdir(), "h2a-uh-hydrate-swap-"));
  chmodSync(dir, 0o700);
  const origOpenSync = fs.openSync;
  try {
    const identity = currentIdentity();
    const writer = new OwnershipRegistry({ directory: dir, generation: randomUUID(), processIdentity: identity });
    const attachmentId = randomUUID();
    const token = writer.claim({ attachmentId, presenceSessionId: `pending:${attachmentId}`, expectedInstance: "identity_disabled" });
    const writerLedger = new OperationLedger(writer);
    const op = writerLedger.begin(token, "call-hydrate-swap", "call");
    const ownerPath = writer.ownerPath(attachmentId);
    const operationName = readdirSync(dir).find(name => name.startsWith("operation-"));
    assert.ok(operationName, "writer published the operation root file");
    const operationPath = join(dir, operationName);

    // Swap a target file atomically between readState's lstatSync and
    // openSync on each of the first four opens, exhausting the bounded retry.
    const swaps = new Map();
    let swapping = false;
    const swapOnce = (path, mutate) => {
      swapping = true;
      try {
        const current = readState(path, path === ownerPath ? "ownership" : "admittedOperation");
        replaceState(path, mutate(current.value), path === ownerPath ? "ownership" : "admittedOperation", current);
      } finally { swapping = false; }
    };
    fs.openSync = (path, ...args) => {
      if (!swapping && (path === ownerPath || path === operationPath)) {
        const count = swaps.get(path) ?? 0;
        if (count < 4) {
          swaps.set(path, count + 1);
          swapOnce(path, value => path === ownerPath
            ? { ...value, expectedInstance: `inst-swap-${count + 1}` }
            : { ...value, revision: value.revision + 1 });
        }
      }
      return origOpenSync(path, ...args);
    };
    syncBuiltinESMExports();

    // Startup: control hydration (owner) then ledger hydration (operation),
    // all four-attempt reads exhausted by consecutive swaps.
    const reader = new OwnershipRegistry({ directory: dir, generation: randomUUID(), processIdentity: identity, readOnly: true });
    const ledger = new OperationLedger(reader, { skipAutoMigration: true });
    fs.openSync = origOpenSync;
    syncBuiltinESMExports();

    assert.equal(swaps.get(ownerPath), 4, "owner hydration exhausted its retries");
    assert.equal(swaps.get(operationPath), 4, "operation hydration exhausted its retries");
    assert.equal(reader.isRevisionClean(), false, "a contended hydration must never publish a clean revision stamp");
    assert.equal(reader.syncIfExternalChange(), true, "the next sync re-reads after contended hydration");
    assert.equal(reader.ownersById.get(attachmentId)?.expectedInstance, "inst-swap-4",
      "the owner skipped by exhausted hydration is recovered, not silently omitted");
    assert.equal(ledger.activeById.has(op.operationId), true,
      "the operation skipped by exhausted ledger hydration is recovered, not silently omitted");
    assert.equal(reader.isRevisionClean(), true, "the recovering sync publishes the clean stamp");
  } finally {
    fs.openSync = origOpenSync;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- acceptance

test("handover reports ALREADY_CURRENT only when the served version and entry digest match", async (t) => {
  const version = "0.0.1-digest";
  const steady = createWorld("digest-steady"), legacy = createWorld("digest-legacy");
  t.after(() => Promise.all([cleanupWorld(steady), cleanupWorld(legacy)]));
  for (const world of [steady, legacy]) install(world, version);
  await startCliCentral(steady);
  await startLegacyCentral(legacy);
  const check = world => runUnmanagedHandover({ paths: { runtimeBase: world.runtime }, entry: world.entry, check: true });

  const matching = await check(steady);
  assert.equal(matching.state, "ALREADY_CURRENT", JSON.stringify(matching));
  assert.match((await status(steady)).entryDigest, /^sha256:/);
  appendFileSync(steady.entry, "\n");
  const different = await check(steady);
  assert.equal(different.state, "CHECKED", JSON.stringify(different));
  assert.equal(different.servedVersion, version);
  assert.equal(different.installedVersion, version);
  assert.notEqual(different.target.entryDigest, matching.target.entryDigest);

  assert.equal((await status(legacy)).entryDigest, undefined);
  const missing = await check(legacy);
  assert.equal(missing.state, "CHECKED", JSON.stringify(missing));
  assert.equal(missing.path, "legacy");
  assert.equal(missing.servedVersion, version);
  assert.equal(missing.installedVersion, version);
});

test("legacy handover defers busy work at the coordinator's 120 second drain cap", async (t) => {
  const world = createWorld("legacy-drain-cap");
  let source;
  try {
    install(world, "0.0.1-legacy-drain-cap");
    source = await startCentralMcpServer({ root: world.root, runtimeBase: world.runtime, physicalPrefix: world.prefix,
      env: world.env, unmanagedHandover: false });
    assert.equal(source.kind, "started");
    const now = Date.now;
    let samples = 0;
    t.mock.method(Date, "now", () => now() + samples * 120_000);
    const drain = ColdAdministration.prototype.drain;
    t.mock.method(ColdAdministration.prototype, "drain", function () {
      const sample = drain.call(this);
      samples++;
      return { ...sample, calls: 1, complete: false };
    });

    const result = await runUnmanagedHandover({ paths: { runtimeBase: world.runtime }, entry: world.entry, env: world.env,
      drainTimeoutMs: 240_000 });
    assert.equal(result.state, "DEFERRED_BUSY", JSON.stringify(result));
    assert.equal(result.path, "legacy");
    assert.equal(samples, 1, "the first busy sample reaches the drain cap");
    assert.equal(readMarker(world).generation, source.generation);
  } finally {
    t.mock.restoreAll();
    await source?.stop();
    await cleanupWorld(world);
  }
});

test("20 attached clients move to the installed version with 0 cut, no pause, durable trace; a second handover follows", { timeout: 1_200_000 }, async () => {
  const world = createWorld("twenty");
  try {
    install(world, "0.0.1-uh.1");
    const g0 = await startCliCentral(world);
    assert.equal(g0.marker.packageVersion, "0.0.1-uh.1");
    const { shims, instances } = await attach(world, 20);
    await waitStatus(world, s => s.attachments === 20, "20 attachments on G0");

    install(world, "0.0.1-uh.2");
    const drift = await waitStatus(world, s => s.driftDetected === true, "drift sensor");
    assert.equal(drift.servedVersion, "0.0.1-uh.1");
    assert.equal(drift.installedVersion, "0.0.1-uh.2");
    assert.equal(drift.handoverProtocol, 1);

    const run = await runCli(world, ["central", "handover", "--runtime-base", world.runtime, "--json"], EVENT_SAFETY_MS);
    const result = JSON.parse(run.stdout);
    // The owner CLI observes reattachment for a bounded window (30 s) and
    // reports CONVERGED (exit 0) or PARTIAL (exit 2) with the count seen; the
    // swap itself is committed either way. The test then waits on the event
    // (20 attachments on G1) rather than on that clock.
    assert.ok(["CONVERGED", "PARTIAL"].includes(result.state), run.stdout);
    assert.equal(run.code, result.state === "CONVERGED" ? 0 : 2, `${run.stdout}\n${run.stderr}`);
    assert.equal(result.path, "steady");
    assert.equal(result.servedVersion, "0.0.1-uh.2");
    assert.ok(result.outcome.reattached <= 20 && result.outcome.attachmentsBefore === 20, run.stdout);
    assert.equal(result.outcome.paused, false);
    assert.equal(result.outcome.sourceExited, true);
    await g0.exited;

    const after = await waitStatus(world, s => s.attachments === 20 && s.generation !== g0.marker.generation, "20 attachments on G1");
    assert.equal(after.servedVersion, "0.0.1-uh.2");
    assert.equal(after.driftDetected, false);
    assert.equal(after.paused, false);
    assert.notEqual(pauseState(world)?.paused, true, "operator-stop.json must never carry a pause");
    assertNoCut(shims);
    await assertIdentitiesKept(shims, instances);
    const persisted = trace(world, result.handoverId);
    assert.equal(persisted.state, result.state);
    assert.ok(persisted.events.some(event => event.state === "STANDBY"));
    // The signed proof may already sit in a compaction batch (archive/): read
    // it through the same verifier the shims use, wherever it lives.
    const end = generationEndProved(world, g0.marker);
    assert.ok(end.proved, `signed generation end of G0: ${end.listing()}`);
    assert.match(readFileSync(join(world.root, "central-handover", "history.jsonl"), "utf8"), new RegExp(result.handoverId));

    // Second consecutive handover: G1 now speaks the protocol itself.
    const g1 = readMarker(world);
    install(world, "0.0.1-uh.3");
    const second = await runUnmanagedHandover({ paths: { runtimeBase: world.runtime }, entry: world.entry, env: world.env, convergeTimeoutMs: EVENT_SAFETY_MS });
    assert.equal(second.state, "CONVERGED", `${JSON.stringify(second)}\n${centralLog(world)}`);
    assert.equal(second.servedVersion, "0.0.1-uh.3");
    await waitFor(() => ownerLiveness(g1, currentIdentity()) === "dead", { timeoutMs: EVENT_SAFETY_MS, describe: "G1 exit" });
    await waitStatus(world, s => s.attachments === 20 && s.servedVersion === "0.0.1-uh.3", "20 attachments on G2");
    assertNoCut(shims);
    await assertIdentitiesKept(shims, instances);
  } finally { await cleanupWorld(world); }
});

test("drain: busy work past drainTimeoutMs defers with every client kept on G0; a short h2a_run finishes on G0 before cutover", { timeout: 1_200_000 }, async (t) => {
  const world = createWorld("drain", { durableWorkspace: true });
  const longRun = Promise.withResolvers(), shortRun = Promise.withResolvers();
  const drainTimeoutMs = 300;
  let drainTime = 0;
  let longDrain = true;
  let shortActive = false;
  let g0, swap;
  try {
    install(world, "0.0.2-uh.target");
    // Event: the executor of a given h2a_run started on G0 (the launch is
    // admitted and in flight), so the handover provably begins mid-launch.
    const started = new Map(), startedPromises = new Map();
    for (const prompt of ["slow-long", "slow-short"]) startedPromises.set(prompt, new Promise(resolve => started.set(prompt, resolve)));
    const admitted = (prompt, reply) => Promise.race([
      startedPromises.get(prompt),
      reply.then(frame => assert.fail(`${prompt} replied before admission: ${JSON.stringify(frame)}`))
    ]);
    g0 = await startCentralMcpServer({ root: world.root, runtimeBase: world.runtime, physicalPrefix: world.prefix, env: world.env,
      drainNow: () => longDrain ? (drainTime += drainTimeoutMs) : Date.now(),
      runExecutor: async request => {
        if (request.headless) return { state: "started", ok: true, session: { id: request.name, mode: "headless" } };
        if (request.prompt === "slow-short") shortActive = true;
        started.get(request.prompt)?.();
        // The long launch stays in flight until the test has observed the
        // deferral (event), however long the precheck takes on a slow runner.
        await (request.prompt === "slow-long" ? longRun.promise : shortRun.promise);
        if (request.prompt === "slow-short") shortActive = false;
        return { state: "stopped", workspace: request.workspace, prompt: request.prompt };
      } });
    const { shims, instances } = await attach(world, 20);
    await waitStatus(world, s => s.attachments === 20, "20 attachments on G0");
    const runArgs = (name, prompt) => ({ profile: "claude", name, workspace: world.repo, prompt, background: true });

    // Held past drainTimeoutMs = 300 -> deferred_busy, the gate reopens.
    const long = shims[0].tool("h2a_run", runArgs("long-run", "slow-long"));
    await admitted("slow-long", long);
    const busy = await runUnmanagedHandover({ paths: { runtimeBase: world.runtime }, entry: world.entry, env: world.env, convergeTimeoutMs: EVENT_SAFETY_MS, drainTimeoutMs });
    assert.equal(busy.state, "DEFERRED_BUSY", JSON.stringify(busy));
    assert.ok(busy.outcome.drain.blockers.some(call => call.tool === "h2a_run" &&
      call.attachmentId === shims[0].attachment.id && Number.isFinite(call.startedAt)));
    longRun.resolve();
    const longFrame = await long;
    assert.ok(longFrame.result && !longFrame.result.isError, JSON.stringify(longFrame));
    const kept = await waitStatus(world, s => s.running === true, "a status reply after deferral");
    assert.equal(kept.generation, g0.generation);
    assert.equal(kept.attachments, 20);
    assert.equal(kept.handover.state, "OPEN");
    assert.equal(pauseState(world)?.paused ?? false, false);

    // Repeated terminal headless launches without prompt telemetry used to
    // leave one brief and one effect in the drain for each reply.
    for (const shim of shims.slice(0, 2)) {
      const name = `finished-${shim.index}`;
      const frame = await shim.tool("h2a_run", { ...runArgs(name, "fixture brief"), headless: true });
      assert.equal(toolJson(frame).session.id, name);
      assert.equal(toolJson(frame).prompt, undefined);
    }

    // Observe G0 draining with the executor still held. The short drain
    // uses the real clock and standby cannot wait for the shim's reply.
    longDrain = false;
    const short = shims[1].tool("h2a_run", runArgs("short-run", "slow-short"));
    await admitted("slow-short", short);
    const shortHandoverId = randomUUID();
    const quiescing = Promise.withResolvers();
    const closeGate = HandoverGate.prototype.close;
    t.mock.method(HandoverGate.prototype, "close", function (handoverId) {
      closeGate.call(this, handoverId);
      if (handoverId === shortHandoverId) quiescing.resolve();
    });
    const standbyGate = HandoverGate.prototype.standby;
    t.mock.method(HandoverGate.prototype, "standby", function () {
      if (this.handoverId === shortHandoverId) {
        assert.equal(shortActive, false, "G0 entered STANDBY while its admitted run was still active");
      }
      standbyGate.call(this);
    });
    let heldCall;
    swap = runUnmanagedHandover({ paths: { runtimeBase: world.runtime }, entry: world.entry, env: world.env,
      convergeTimeoutMs: EVENT_SAFETY_MS, handoverId: shortHandoverId,
      hooks: { afterStandby: () => {
        heldCall = shims[2].tool("h2a_identity_status");
      } } });
    await Promise.race([quiescing.promise, swap.then(result => assert.fail(`handover ended before quiescing: ${JSON.stringify(result)}`))]);
    const draining = await waitStatus(world, s => s.running === true, "G0 status during the active run", 8_000);
    assert.equal(draining.generation, g0.generation);
    assert.equal(draining.handover.handoverId, shortHandoverId);
    assert.equal(draining.handover.state, "QUIESCING");
    assert.equal(shortActive, true);
    shortRun.resolve();

    const shortFrame = await short;
    assert.ok(shortFrame.result && !shortFrame.result.isError, JSON.stringify(shortFrame));
    assert.equal(toolJson(shortFrame).prompt, "slow-short", "the admitted run completed on G0");
    const done = await swap;
    if (done.state !== "CONVERGED") {
      const g1 = await status(world);
      const seen = new Set(g1.transports?.map(transport => transport.attachmentId));
      const missing = shims.filter(shim => !seen.has(shim.attachment.id)).map(shim => ({
        index: shim.index, attachmentId: shim.attachment.id,
        frames: shim.frames.slice(shim.baseline).filter(frame => frame.error || frame.method === "notifications/h2a/session_state_gap")
      }));
      assert.fail(`${JSON.stringify({ done, g1, missing })}\n${centralLog(world)}`);
    }
    const heldFrame = await heldCall;
    assert.ok(heldFrame.result, `call issued during the barrier surfaced ${JSON.stringify(heldFrame.error)}`);
    await g0.closed;
    g0 = undefined;
    await waitStatus(world, s => s.attachments === 20 && s.servedVersion === "0.0.2-uh.target", "20 attachments on G1");
    assert.equal(done.outcome.attachmentsBefore, 20);
    assert.equal(done.outcome.reattached, 20);
    await assertIdentitiesKept(shims, instances);
    assertNoCut(shims);
  } finally {
    longRun.resolve();
    shortRun.resolve();
    await swap?.catch(() => {});
    await g0?.stop();
    await cleanupWorld(world);
  }
});

test("handover defers while a cancelled wait can still complete", { timeout: EVENT_SAFETY_MS }, async t => {
  const world = createWorld("cancel-expired");
  const entered = Promise.withResolvers();
  const cooperativeEntered = Promise.withResolvers();
  const work = Promise.withResolvers();
  const bind = AttachmentParticipant.prototype.bind;
  t.mock.method(AttachmentParticipant.prototype, "bind", function (mcp) {
    const call = mcp.callTool;
    mcp.callTool = (name, args, context) => name === "h2a_send" && context?.waitFor
      ? context.waitFor("io", 1, signal => {
        if (args.message === "late") {
          entered.resolve(signal);
          return work.promise;
        }
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          cooperativeEntered.resolve();
        });
      })
      : call(name, args, context);
    bind.call(this, mcp);
  });
  let g0;
  try {
    install(world, "0.0.2-uh.target");
    g0 = await startCentralMcpServer({ root: world.root, runtimeBase: world.runtime, physicalPrefix: world.prefix, env: world.env });
    const { shims: [shim] } = await attach(world, 1);
    const request = shim.tool("h2a_send", { to: "fixture", message: "late" });
    const signal = await Promise.race([entered.promise, request.then(frame => assert.fail(JSON.stringify(frame)))]);
    const running = await status(world);
    assert.ok(running.blockers.some(call => call.tool === "h2a_send" && call.wait === "io" &&
      call.attachmentId === shim.attachment.id));
    const swap = () => runUnmanagedHandover({ paths: { runtimeBase: world.runtime }, entry: world.entry,
      env: world.env, drainTimeoutMs: 50, convergeTimeoutMs: EVENT_SAFETY_MS });
    const busy = await swap();
    assert.equal(busy.state, "DEFERRED_BUSY", JSON.stringify(busy));
    assert.equal(signal.aborted, true);
    assert.ok(busy.outcome.drain.blockers.some(call => call.tool === "h2a_send" && call.wait === "io" &&
      call.attachmentId === shim.attachment.id));
    assert.equal((await status(world)).generation, running.generation);

    work.resolve({ content: [{ type: "text", text: JSON.stringify({ delivered: true }) }] });
    assert.deepEqual(toolJson(await request), { delivered: true });
    const cooperative = shim.tool("h2a_send", { to: "fixture", message: "cooperative" });
    await Promise.race([cooperativeEntered.promise, cooperative.then(frame => assert.fail(JSON.stringify(frame)))]);
    const [result, reply] = await Promise.all([swap(), cooperative]);
    assert.equal(result.state, "CONVERGED", JSON.stringify(result));
    assert.deepEqual(toolJson(reply), { error: "handover_call_cancelled", retrySafe: true });
    assert.ok(readdirSync(world.stateDirectory, { recursive: true }).filter(name => /(^|[/\\])effect-/.test(name)).some(name => {
      const effect = readState(join(world.stateDirectory, name), "ownerEffect")?.value;
      return effect?.attachmentId === shim.attachment.id && effect.result?.state === "unknown" &&
        effect.result?.reason === "handover_call_cancelled";
    }));
  } finally {
    work.resolve({ content: [] });
    await g0?.stop().catch(() => {});
    await cleanupWorld(world);
  }
});

test("rollback: corrupt payload aborts at precheck; successor crash before and after marker publication restores G0", { timeout: 1_200_000 }, async () => {
  const world = createWorld("rollback");
  try {
    install(world, "0.0.3-uh.1");
    const g0 = await startCliCentral(world);
    const { shims, instances } = await attach(world, 3);
    await waitStatus(world, s => s.attachments === 3, "3 attachments on G0");
    const handover = hooks => runUnmanagedHandover({ paths: { runtimeBase: world.runtime }, entry: world.entry, env: world.env, convergeTimeoutMs: EVENT_SAFETY_MS, ...(hooks ? { hooks } : {}) });

    // Gate 1: a corrupt dist/bin.js never reaches G0.
    install(world, "0.0.3-uh.2", { corruptEntry: true });
    const aborted = await handover();
    assert.equal(aborted.state, "ABORTED_PRECHECK", JSON.stringify(aborted));
    let s = await status(world);
    assert.equal(s.generation, g0.marker.generation);
    assert.equal(s.handover.state, "OPEN");
    assert.equal(s.handover.last, null, "G0 was never quiesced");

    // Gate 3a: the successor dies before publishing its marker.
    install(world, "0.0.3-uh.2");
    const before = await handover({ afterStandby: () => {
      writeFileSync(world.entry, "#!/usr/bin/env node\nprocess.exit(70);\n");
    } });
    assert.equal(before.state, "ROLLED_BACK", JSON.stringify(before));
    s = await waitStatus(world, x => x.handover?.state === "OPEN", "G0 reopened");
    assert.equal(s.generation, g0.marker.generation);
    assert.equal(readMarker(world).generation, g0.marker.generation);
    for (const shim of shims) await servedEventually(shim, "h2a_discover_instances");

    // Gate 3b: the successor publishes its marker, then crashes before commit.
    install(world, "0.0.3-uh.3");
    const after = await handover({ afterSuccessorPublished: ({ successor }) => { process.kill(successor.pid, "SIGKILL"); } });
    assert.equal(after.state, "ROLLED_BACK", JSON.stringify(after));
    assert.equal(after.outcome.rollback.markerRestored, true);
    assert.equal(readMarker(world).generation, g0.marker.generation, "G0 marker restored");
    s = await waitStatus(world, x => x.generation === g0.marker.generation && x.attachments === 3 && x.handover?.state === "OPEN", "shims back on G0");
    assert.equal(generationEndProved(world, g0.marker).proved, false, "no generation end before commit (R1)");
    for (const shim of shims) await servedEventually(shim, "h2a_discover_instances");
    assertNoCut(shims);
    await assertIdentitiesKept(shims, instances);
    assert.equal(g0.child.exitCode, null, "G0 still serving");
  } finally { await cleanupWorld(world); }
});

// Deterministic successor-verification coverage (review #1017 round 2):
// the `successorStatus` hook injects the successor's authenticated status
// answer per attempt — a transient HTTP 500 must be retried (never read as
// a version mismatch), a persistent HTTP 500 must exhaust the bounded
// retries and roll back, and an answered status with the wrong protocol
// must roll back as successor_version_mismatch with the source restored.
test("successor status verification: HTTP 500 then success converges, persistent HTTP 500 rolls back, protocol mismatch rolls back", { timeout: 1_200_000 }, async () => {
  const world = createWorld("successor-status");
  try {
    install(world, "0.0.4-uh.1");
    const g0 = await startCliCentral(world);
    await attach(world, 2);
    await waitStatus(world, s => s.attachments === 2, "2 attachments on G0");
    const handover = hooks => runUnmanagedHandover({ paths: { runtimeBase: world.runtime }, entry: world.entry, env: world.env, convergeTimeoutMs: EVENT_SAFETY_MS, hooks });

    // Transient HTTP 500 on attempt 0, real answer afterwards: converges.
    install(world, "0.0.4-uh.2");
    const transientAttempts = [];
    const converged = await handover({ successorStatus: ({ attempt }) => {
      transientAttempts.push(attempt);
      return attempt === 0 ? { ok: false, status: 500, body: { error: "injected-transient" } } : undefined;
    } });
    assert.equal(converged.state, "CONVERGED", JSON.stringify(converged));
    assert.deepEqual(transientAttempts, [0, 1], "the HTTP 500 attempt is retried, then the real status is accepted");
    const g1 = readMarker(world).generation;
    assert.notEqual(g1, g0.marker.generation, "successor published its marker");
    await g0.exited;

    // Persistent HTTP 500: bounded retries exhaust, rollback restores G1.
    install(world, "0.0.4-uh.3");
    const persistentAttempts = [];
    const rolledBack = await handover({ successorStatus: ({ attempt }) => {
      persistentAttempts.push(attempt);
      return { ok: false, status: 500, body: { error: "injected-persistent" } };
    } });
    assert.equal(rolledBack.state, "ROLLED_BACK", JSON.stringify(rolledBack));
    assert.equal(rolledBack.reason, "successor_status_http_500", JSON.stringify(rolledBack));
    assert.equal(persistentAttempts.length, 8, "the bounded verification loop ran every attempt");
    assert.equal(readMarker(world).generation, g1, "G1 marker restored after persistent failure");
    const s1 = await waitStatus(world, x => x.generation === g1 && x.handover?.state === "OPEN", "G1 reopened");
    assert.equal(s1.attachments, 2, "shims are back on G1");

    // Answered status with the wrong protocol: version/protocol mismatch.
    install(world, "0.0.4-uh.4");
    const mismatched = await handover({ successorStatus: ({ attempt }) =>
      attempt === 0 ? { ok: true, status: 200, body: { protocol: 1 } } : undefined });
    assert.equal(mismatched.state, "ROLLED_BACK", JSON.stringify(mismatched));
    assert.equal(mismatched.reason, "successor_version_mismatch", JSON.stringify(mismatched));
    assert.equal(readMarker(world).generation, g1, "G1 marker restored after protocol mismatch");
    await waitStatus(world, x => x.generation === g1 && x.handover?.state === "OPEN" && x.attachments === 2, "G1 serving after mismatch rollback");
  } finally { await cleanupWorld(world); }
});

// Regression (CI node-shard flake, rc.6/rc.7): under load the first catalogue
// fetch on a fresh generation timed out, view.upstream stayed empty and every
// later tools/call (h2a_identity_status included) answered
// tool_unavailable_on_generation until the next reconnect. The fault is now
// injected deterministically: the first fetch on EVERY generation fails.
test("a lost catalogue fetch on a new generation is re-established, never a persistent tool_unavailable_on_generation", { timeout: 1_200_000 }, async () => {
  const world = createWorld("catalogue");
  let g0;
  try {
    install(world, "0.0.8-uh.target");
    g0 = await startCentralMcpServer({ root: world.root, runtimeBase: world.runtime, physicalPrefix: world.prefix, env: world.env });
    const failed = new Set(), injected = [];
    const fetchCatalogue = async (owner, fetch) => {
      if (!failed.has(owner.generation)) {
        failed.add(owner.generation); injected.push(owner.generation);
        throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
      }
      return fetch();
    };
    const { shims, instances } = await attach(world, 3, { fetchCatalogue });
    assert.deepEqual(injected, [g0.generation], "the first fetch on G0 was lost");
    const done = await runUnmanagedHandover({ paths: { runtimeBase: world.runtime }, entry: world.entry, env: world.env, convergeTimeoutMs: EVENT_SAFETY_MS });
    assert.equal(done.state, "CONVERGED", `${JSON.stringify(done)}\n${centralLog(world)}`);
    await g0.closed; g0 = undefined;
    const successor = readMarker(world).generation;
    await waitStatus(world, s => s.attachments === 3 && s.generation === successor, "3 attachments on G1");
    await waitFor(() => injected.includes(successor), { timeoutMs: EVENT_SAFETY_MS, describe: "the first fetch on G1 was lost" });
    for (const [i, shim] of shims.entries()) {
      const frame = await shim.tool("h2a_identity_status");
      assert.ok(frame.result, `shim ${i}: ${JSON.stringify(frame.error)}`);
      assert.equal(toolJson(frame).instance, instances[i]);
    }
    const unavailable = shims.flatMap(shim => shim.frames.filter(frame => /tool_unavailable_on_generation/.test(JSON.stringify(frame.error ?? ""))));
    // (checked over the whole session, initial attach included)
    assert.deepEqual(unavailable, [], "no tool call was refused for a missing catalogue");
    assertNoCut(shims);
  } finally { await g0?.stop(); await cleanupWorld(world); }
});

// Guard on the in-process proof `authenticated-http` produces when a call dies
// before its POST is bound (`applicationDispatched === false`). The transport
// death is injected, so this is the one path whose answer is deterministic: it
// dies before the body, the shim cannot mistake it for a request the central
// might have run, and R3/R4 requires a retry-safe refusal rather than an
// `outcome_unknown` the client cannot replay. A central that stands in for a
// live one serves the fixture, and every challenge of that one call is
// destroyed, so neither the transport's own handshake retry nor the shim's
// bounded redispatch can quietly succeed.
//
// This is NOT the legacy drain window, and it does not guard it: it runs no
// legacy source and no drain, and the drain-window call asserted in the Day-1
// legacy test is what covers that window. What this test pins is the answer a
// provably undispatched request gets.
test("a request proven never dispatched is refused retry-safe, never outcome_unknown", { timeout: 300_000 }, async () => {
  const world = createWorld("pre-dispatch");
  let face;
  const sockets = new Set();
  try {
    const key = randomBytes(32);
    const stateDirectory = join(world.runtime, "h2a-mcp-central");
    mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
    const markerPath = join(stateDirectory, "marker.json");
    const base = fixtureMarker({ stateDirectory, root: world.root });
    const catalogue = { ...describeCatalogue(embeddedTools), revision: 1 };
    let faulting = false;
    const authentication = new ConnectionAuthentication(base, key);
    face = createAuthenticatedServer(authentication, async request => {
      const path = new URL(request.url).pathname;
      const json = (value, headers = {}) => new Response(JSON.stringify(value),
        { status: 200, headers: { "content-type": "application/json", ...headers } });
      if (path.startsWith("/_h2a-central/catalogue")) return json(catalogue);
      if (path === "/_h2a-central/resume") return json({ attachmentId: base.attachmentId ?? "fixture", generation: base.generation,
        transportEpoch: 2, sessionId: "fixture-session-2", notifications: [], notificationGap: false });
      if (path !== "/mcp") return json({ ok: true });
      if (request.method === "GET") return new Response(new ReadableStream({ start() { /* held open */ } }),
        { status: 200, headers: { "content-type": "text/event-stream" } });
      const body = JSON.parse(await request.text());
      if (body.method === "initialize") return json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18",
        capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "0.0.0" } } }, { "mcp-session-id": "fixture-session" });
      if (body.method === undefined) return json({ ok: true });
      return json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ state: "identity_ready", instance: "fixture" }) }] } });
    });
    // The fault lands on the CHALLENGE of the next tools/call, before its POST
    // is ever attached to a socket. That is the only death
    // `authenticated-http` can prove undispatched (`applicationDispatched ===
    // false`); a death after the POST is bound is genuinely ambiguous. Every
    // challenge of that call is failed, so neither the transport's own
    // handshake retry nor the shim's bounded redispatch can quietly succeed.
    face.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    face.prependListener("request", (request, response) => {
      if (!faulting || !String(request.url).includes("/_h2a-central/challenge/")) return;
      request.socket.destroy();
      response.destroy?.();
    });
    await new Promise(resolve => face.listen(0, "127.0.0.1", resolve));
    const published = { ...structuredClone(base), endpoint: `http://127.0.0.1:${face.address().port}/mcp`, endpointMode: "fixed",
      handoverCapabilities: { managedImage: false, endpointPinned: true, restrictions: [], primitives: [], attachTransfer: false, liveCoordinator: false } };
    authentication.marker = published;
    publishState(join(stateDirectory, "authority-domain.json"), { schemaVersion: 1, namespaceId: published.namespaceId,
      prefixId: published.prefixId, uid: published.uid, canonicalMarkerLocation: markerPath, canonicalRoot: published.root,
      processFrame: { machineId: published.processIdentity.machineId, bootId: published.processIdentity.bootId,
        pidNamespace: published.processIdentity.pidNamespace, nsNet: published.processIdentity.nsNet },
      lockSecretReference: "lock-key.json", revision: 1 }, "authorityDomain");
    publishState(join(stateDirectory, "authentication-key.json"), { schemaVersion: 1,
      authorityBinding: digest({ canonicalMarkerLocation: markerPath, prefixId: published.prefixId, uid: published.uid }),
      purpose: "authentication", key: key.toString("hex") }, "secret");
    publishState(markerPath, published, "marker");

    const shim = openShim(world, 0, {});
    const init = await shim.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1.0" } });
    assert.ok(init.result, JSON.stringify(init));
    shim.notify("notifications/initialized");
    // The first call proves the bridge is admitted and READY.
    const served = await shim.tool("h2a_identity_status");
    assert.ok(served.result, `the fixture must serve before the fault: ${JSON.stringify(served.error)}`);

    faulting = true;
    const frame = await shim.tool("h2a_identity_status");
    // R3/R4 residual: provably never dispatched is retry-safe, and the client
    // can replay it without any risk of double dispatch.
    assert.equal(frame.error?.data?.code, "central_unavailable", `expected a retry-safe refusal, got ${JSON.stringify(frame)}`);
    assert.equal(frame.error?.data?.retrySafe, true, JSON.stringify(frame));
    assert.doesNotMatch(JSON.stringify(frame.error), /outcome_unknown/);
  } finally {
    for (const socket of sockets) socket.destroy();
    face?.close();
    await cleanupWorld(world);
  }
});

test("single flight, active pause and successor guard: concurrent triggers converge; a pause is respected, never written", { timeout: 1_200_000 }, async () => {
  const world = createWorld("flight");
  let g0;
  try {
    install(world, "0.0.4-uh.1");
    g0 = await startCentralMcpServer({ root: world.root, runtimeBase: world.runtime, physicalPrefix: world.prefix, env: world.env });
    const { shims } = await attach(world, 2);
    // A successor cannot replace a live source that did not declare STANDBY.
    await assert.rejects(startCentralMcpServer({ root: world.root, runtimeBase: world.runtime, physicalPrefix: world.prefix, env: world.env,
      handoverFrom: { handoverId: "rogue", sourceGeneration: g0.generation } }), /handover_source_not_standby/);

    const pausePath = join(world.stateDirectory, "operator-stop.json");
    publishState(pausePath, { schemaVersion: 1, revision: 1, paused: true, requestedAt: Date.now(), generation: g0.generation }, "pause");
    const before = readFileSync(pausePath, "utf8");
    const paused = await runUnmanagedHandover({ paths: { runtimeBase: world.runtime }, entry: world.entry, env: world.env, convergeTimeoutMs: EVENT_SAFETY_MS });
    assert.equal(paused.state, "DEFERRED_PAUSED");
    assert.equal(readFileSync(pausePath, "utf8"), before, "the operator pause is never written by a handover");
    rmSync(pausePath);

    const [a, b] = await Promise.all([
      runUnmanagedHandover({ paths: { runtimeBase: world.runtime }, entry: world.entry, env: world.env, convergeTimeoutMs: EVENT_SAFETY_MS }),
      runUnmanagedHandover({ paths: { runtimeBase: world.runtime }, entry: world.entry, env: world.env, convergeTimeoutMs: EVENT_SAFETY_MS })
    ]);
    const winner = [a, b].find(r => r.state !== "IN_PROGRESS"), loser = [a, b].find(r => r.state === "IN_PROGRESS");
    assert.ok(winner && loser, JSON.stringify([a, b]));
    assert.equal(loser.activeHandoverId, winner.handoverId, "concurrent triggers converge on one handoverId");
    assert.equal(winner.state, "CONVERGED", `${JSON.stringify(winner)}\n${centralLog(world)}`);
    await g0.closed; g0 = undefined;
    await waitStatus(world, s => s.attachments === 2 && s.servedVersion === "0.0.4-uh.1", "2 attachments on G1");
    assertNoCut(shims);
  } finally { await g0?.stop(); await cleanupWorld(world); }
});

test("Day-1 legacy source (no handover route) drains via drain-status, verified SIGTERM, clients land on the installed version", { timeout: 1_200_000 }, async () => {
  const world = createWorld("legacy");
  try {
    install(world, "0.0.5-uh.1");
    const legacy = await startLegacyCentral(world);
    const { launchCentral } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/launch");
    // A shim's own ensure() resolves the installed entry, like the live bridge.
    const ensure = async () => { await launchCentral({ directory: world.stateDirectory, root: world.root, installation: undefined,
      physicalPrefix: world.prefix, fallbackEntry: world.entry, environment: world.env }); };
    const { shims, instances } = await attach(world, 5, { ensure });
    const before = await waitStatus(world, s => s.attachments === 5, "5 attachments on legacy");
    assert.equal(before.handoverProtocol, undefined, "legacy source does not speak the handover protocol");
    install(world, "0.0.5-uh.2");
    let windowCall;
    const result = await runUnmanagedHandover({ paths: { runtimeBase: world.runtime }, entry: world.entry, env: world.env, convergeTimeoutMs: EVENT_SAFETY_MS,
      hooks: { beforeLegacySignal: () => { windowCall = (async () => { await delay(300); return shims[4].tool("h2a_identity_status"); })(); } } });
    assert.equal(result.state, "CONVERGED", `${JSON.stringify(result)}\n${centralLog(world)}`);
    assert.equal(result.path, "legacy");
    assert.equal(result.servedVersion, "0.0.5-uh.2");
    assert.ok(Number.isSafeInteger(result.outcome.quietToSignalMs), "R3 residual window is measured");
    await legacy.exited;
    await waitStatus(world, s => s.attachments === 5 && s.servedVersion === "0.0.5-uh.2", "5 attachments on successor");
    assert.notEqual(pauseState(world)?.paused, true);
    const frame = await windowCall;
    // A call in the legacy shutdown window must get a definite outcome:
    // either its reply was flushed before connections closed, or admission was
    // refused retry-safe; never outcome_unknown.
    assert.ok(
      Boolean(frame.result) || (frame.error?.data?.retrySafe === true && !/outcome_unknown/.test(JSON.stringify(frame.error))),
      JSON.stringify(frame)
    );
    assertNoCut(shims);
    await assertIdentitiesKept(shims, instances);
  } finally { await cleanupWorld(world); }
});

test("legacy shutdown flushes admitted replies and refuses late or pre-challenged calls retry-safe (#968)", { timeout: 300_000 }, async t => {
  const world = createWorld("legacy-flush-968");
  const admitted = Promise.withResolvers();
  const releaseCall = Promise.withResolvers();
  let armed = false;
  let admittedCompleted = false;
  let closedBeforeAdmittedDone = false;
  const origBind = AttachmentParticipant.prototype.bind;
  const origClose = AttachmentParticipant.prototype.closeAsync;
  t.mock.method(AttachmentParticipant.prototype, "bind", function (mcp) {
    const origCallTool = mcp.callTool.bind(mcp);
    mcp.callTool = async (name, args, ctx) => {
      if (armed && name === "h2a_identity_status") {
        armed = false;
        admitted.resolve();
        await releaseCall.promise;
        const result = await origCallTool(name, args, ctx);
        admittedCompleted = true;
        return result;
      }
      return origCallTool(name, args, ctx);
    };
    return origBind.call(this, mcp);
  });
  t.mock.method(AttachmentParticipant.prototype, "closeAsync", async function (...args) {
    if (!admittedCompleted) closedBeforeAdmittedDone = true;
    return origClose.apply(this, args);
  });
  const rawExchange = (agent, url, method, headers, body) => new Promise((resolve, reject) => {
    const req = httpRequest(url, { agent, method, headers }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
  let server;
  const preChallengedAgent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  try {
    server = await startCentralMcpServer({
      root: world.root, runtimeBase: world.runtime, physicalPrefix: world.prefix, env: world.env, unmanagedHandover: false
    });
    assert.equal(server.kind, "started");
    const shim = openShim(world, 0, { ensure: async () => { throw new Error("no_successor"); } });
    const init = await shim.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1.0" } });
    assert.ok(init.result, JSON.stringify(init));
    shim.notify("notifications/initialized");
    const baseline = await shim.tool("h2a_identity_status");
    assert.ok(baseline.result, JSON.stringify(baseline));

    // Complete a challenge on a keep-alive socket before shutdown begins.
    const marker = readCentralClientMarker(server.markerPath);
    const key = readAuthenticationKey(server.markerPath, marker);
    const auth = new ConnectionAuthentication(marker, key);
    const verifier = new FrameVerifier(marker, key);
    const clientNonce = randomBytes(32).toString("hex");
    const challengeRes = await rawExchange(preChallengedAgent, new URL(`/_h2a-central/challenge/${clientNonce}`, marker.endpoint), "GET", {});
    assert.equal(challengeRes.status, 200);
    const proof = JSON.parse(challengeRes.text);
    assert.equal(auth.verifyChallenge(proof, clientNonce), true);

    // Admit a call and hold it in flight via the bind hook before starting stop().
    armed = true;
    const inFlight = shim.tool("h2a_identity_status");
    await admitted.promise;
    const stopping = server.stop();

    // A POST arriving on the already-challenged socket after stop() began gets
    // a signed non-admission proof (retry-safe), not a cut socket or unsigned 503.
    const rpcBody = JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "h2a_identity_status", arguments: {} } });
    const wireBody = { method: "POST", headers: { "content-type": "application/json" }, body: rpcBody };
    const signed = auth.request(proof, "/mcp", wireBody, { attachmentId: "control", transportEpoch: 1 });
    const postPayload = JSON.stringify(wireBody);
    const postRes = await rawExchange(preChallengedAgent, new URL("/mcp", marker.endpoint), "POST", {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(postPayload)),
      "x-h2a-proof": Buffer.from(JSON.stringify(signed)).toString("base64url")
    }, postPayload);
    const verified = verifier.accept(JSON.parse(postRes.text), { attachmentId: "control", transportEpoch: 1, requestUid: signed.requestUid });
    assert.equal(verified.status, 503, JSON.stringify(verified));
    assert.equal(verified.body.accepted, false, JSON.stringify(verified));
    assert.equal(verified.body.execution, "not_started", JSON.stringify(verified));
    assert.equal(verified.body.retrySafe, true, JSON.stringify(verified));
    assert.equal(verified.body.reason, "admission_closed", JSON.stringify(verified));
    assert.equal(verified.body.requestUid, signed.requestUid);

    // A fresh call dispatched from the shim during legacy drain is refused
    // before dispatch as retry-safe, never outcome_unknown.
    const lateFrame = await shim.tool("h2a_identity_status");
    assert.equal(lateFrame.error?.data?.retrySafe, true, JSON.stringify(lateFrame));
    assert.doesNotMatch(JSON.stringify(lateFrame.error), /outcome_unknown/);

    // Release the admitted call: its reply must flush before attachments close.
    releaseCall.resolve();
    const admittedFrame = await inFlight;
    assert.ok(admittedFrame.result, `admitted call must finish on legacy shutdown: ${JSON.stringify(admittedFrame)}`);
    await stopping;
    assert.equal(closedBeforeAdmittedDone, false, "attachments must not close before admitted call replies flush");
  } finally {
    preChallengedAgent.destroy();
    releaseCall.resolve();
    t.mock.restoreAll();
    await server?.stop().catch(() => {});
    await cleanupWorld(world);
  }
});

test("committed handover flushes a refusal released during attachment teardown", { timeout: EVENT_SAFETY_MS }, async t => {
  const world = createWorld("committed-flush-968");
  const handoverId = randomUUID(), requestUid = randomUUID();
  const tearingDown = Promise.withResolvers(), finishTeardown = Promise.withResolvers();
  const framed = Promise.withResolvers(), writeReply = Promise.withResolvers();
  let source, successor;
  const close = AttachmentParticipant.prototype.closeAsync;
  t.mock.method(AttachmentParticipant.prototype, "closeAsync", async function (...args) {
    await close.apply(this, args);
    if (source?.handoverCommitted()) {
      tearingDown.resolve();
      await finishTeardown.promise;
    }
  });
  const end = ServerResponse.prototype.end;
  t.mock.method(ServerResponse.prototype, "end", function (chunk, ...args) {
    if (this.statusCode === 409 && this.req.url === "/mcp" && typeof chunk === "string" &&
        JSON.parse(chunk).header?.requestUid === requestUid) {
      framed.resolve();
      void writeReply.promise.then(() => { if (!this.destroyed) end.call(this, chunk, ...args); });
      return this;
    }
    return end.call(this, chunk, ...args);
  });
  try {
    const options = { root: world.root, runtimeBase: world.runtime, physicalPrefix: world.prefix, env: world.env };
    source = await startCentralMcpServer(options);
    assert.equal(source.kind, "started");
    await attach(world, 1);
    const marker = readMarker(world);
    const post = (path, body, options = {}) => authenticatedHttpRequest(source.markerPath, marker, new URL(path, marker.endpoint), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...options
    });
    const control = async (op, payload) => (await post("/_h2a-central/handover", { op, handoverId, ...payload })).json();
    assert.equal((await control("begin", { standbyTimeoutMs: 30_000 })).state, "STANDBY");
    successor = await startCentralMcpServer({ ...options, handoverFrom: { handoverId, sourceGeneration: source.generation } });
    assert.equal(successor.kind, "started");
    assert.equal((await control("commit", { successorGeneration: successor.generation })).state, "COMMITTED");

    const stopping = source.stop();
    await Promise.race([tearingDown.promise, stopping.then(() => assert.fail("source stopped before attachment teardown"))]);
    // Let any 2 s budget started before teardown expire, then dispatch to G0.
    await delay(2_100);
    const reply = post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { requestUid });
    await Promise.race([framed.promise, reply.then(() => assert.fail("expected a signed refusal during teardown"))]);
    finishTeardown.resolve();
    // Simulate a write that outlasts the final 50 ms socket close grace.
    await delay(120);
    writeReply.resolve();
    const response = await reply;
    assert.equal(response.status, 409);
    const refusal = await response.json();
    assert.equal(refusal.requestUid, requestUid);
    assert.equal(refusal.accepted, false);
    assert.equal(refusal.execution, "not_started");
    assert.equal(refusal.retrySafe, true);
    assert.deepEqual(refusal.handover, { handoverId, state: "COMMITTED", successorGeneration: successor.generation });
    await stopping;
  } finally {
    finishTeardown.resolve();
    writeReply.resolve();
    await source?.stop();
    await successor?.stop();
    await cleanupWorld(world);
  }
});

test("MCP trigger: check is open, execute is role-guarded; a CONTROL caller schedules it without deadlock and keeps its session", { timeout: 1_200_000 }, async () => {
  const world = createWorld("mcp");
  try {
    install(world, "0.0.6-uh.1");
    await startCliCentral(world);
    const { shims, instances } = await attach(world, 3);
    const store = createLocalStore({ root: world.root });
    store.grantOrgMembership({ instance: instances[0], role: "CONTROL", scope: "scope:default", by: "test-owner", at: new Date().toISOString() });

    const status = toolJson(await shims[1].tool("h2a_central_status"));
    assert.equal(status.servedVersion, "0.0.6-uh.1");
    assert.equal(status.driftDetected, false);
    install(world, "0.0.6-uh.2");
    await waitStatus(world, s => s.driftDetected === true, "drift visible");
    const check = toolJson(await shims[1].tool("h2a_central_handover", { mode: "check" }));
    assert.equal(check.state, "CHECKED", JSON.stringify(check));
    const refused = toolJson(await shims[1].tool("h2a_central_handover", { mode: "execute" }));
    assert.match(String(refused.error), /handover_role_required/, JSON.stringify(refused));
    assert.equal(readMarker(world).packageVersion, "0.0.6-uh.1", "a refused caller changes nothing");

    const started = Date.now();
    const scheduled = toolJson(await shims[0].tool("h2a_central_handover", { mode: "execute" }));
    assert.equal(scheduled.state, "handover_scheduled", JSON.stringify(scheduled));
    assert.ok(Date.now() - started < 45_000, "execute returns without waiting for its own drain");
    const final = await waitFor(async () => {
      const frame = await shims[0].tool("h2a_central_handover", { mode: "status", handoverId: scheduled.handoverId });
      const value = frame.result ? toolJson(frame) : undefined;
      return value?.trace && ["CONVERGED", "PARTIAL", "ROLLED_BACK", "FAILED", "DEFERRED_BUSY"].includes(value.trace.state) ? value : undefined;
    }, { timeoutMs: EVENT_SAFETY_MS, pollMs: 500, describe: "MCP-scheduled handover outcome" });
    assert.ok(["CONVERGED", "PARTIAL"].includes(final.trace.state), JSON.stringify(final.trace));
    assert.equal(final.trace.trigger, "mcp");
    await waitStatus(world, s => s.attachments === 3 && s.servedVersion === "0.0.6-uh.2", "3 attachments on G1");
    assertNoCut(shims);
    await assertIdentitiesKept(shims, instances);
    // New shims adopt the successor catalogue (same unmanaged prefix).
    const listed = await shims[2].call("tools/list", {});
    assert.ok(listed.result.tools.some(tool => tool.name === "h2a_central_handover"));
  } finally { await cleanupWorld(world); }
});

test("supervised source re-executes into STANDBY after a committed handover", { timeout: 1_200_000 }, async () => {
  const world = createWorld("supervised");
  const controller = new AbortController();
  let reexecuted = 0;
  try {
    install(world, "0.0.7-uh.1");
    const stderr = { write() { return true; } };
    const serving = runCentralMcpServe({ supervised: "true", root: world.root, "runtime-base": world.runtime },
      { stderr, env: world.env, signal: controller.signal, physicalPrefix: world.prefix, reexec: () => { reexecuted++; return true; } });
    const g0 = await waitFor(() => readMarker(world), { timeoutMs: EVENT_SAFETY_MS, describe: "supervised marker" });
    const { shims } = await attach(world, 2, { attachOnly: true });
    install(world, "0.0.7-uh.2");
    const result = await runUnmanagedHandover({ paths: { runtimeBase: world.runtime }, entry: world.entry, env: world.env, convergeTimeoutMs: EVENT_SAFETY_MS });
    assert.equal(result.state, "CONVERGED", `${JSON.stringify(result)}\n${centralLog(world)}`);
    assert.equal(await serving, 0);
    assert.equal(reexecuted, 1, "the retired supervised image re-executes the installed one");
    assert.notEqual(readMarker(world).generation, g0.generation);
    assertNoCut(shims);
  } finally { controller.abort(); await cleanupWorld(world); }
});

function writeCentralConfig(world, content) {
  const dir = join(world.home, ".config", "sentropic", "h2a");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "config.json");
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  return path;
}

test("ensureCentralForRoot refuses to spawn plain central when h2a.memory is configured and no live central exists, but reuses a healthy live central", {
  skip: process.platform !== "linux"
}, async () => {
  const world = createWorld("memory-usurper-spawn");
  let server;
  let registryServer;
  const registryWorld = createWorld("memory-usurper-autohandover-registry");
  try {
    writeCentralConfig(world, {
      h2a: {
        central: { autoHandover: true },
        memory: { hostBindingRef: "memory-pilot" }
      }
    });
    let spawned = 0;
    const onSpawn = child => { spawned++; world.children.push(child); };
    await assert.rejects(
      () => ensureCentralForRoot(world.root, { runtimeBase: world.runtime, env: world.env, onSpawn }),
      { code: "memory_central_deployment_managed" }
    );
    assert.equal(spawned, 0);
    assert.equal(readMarker(world), undefined);

    // Malformed central config JSON fails closed before spawn.
    writeCentralConfig(world, "{");
    await assert.rejects(
      () => ensureCentralForRoot(world.root, { runtimeBase: world.runtime, env: world.env, onSpawn }),
      /cannot read central configuration/
    );
    assert.equal(spawned, 0);
    assert.equal(readMarker(world), undefined);

    // A healthy live deployment central IS reused, and autoHandover is forced off.
    writeCentralConfig(world, {
      h2a: {
        central: { autoHandover: true },
        memory: { hostBindingRef: "memory-pilot" }
      }
    });
    server = await startCentralMcpServer({
      root: world.root,
      runtimeBase: world.runtime,
      env: world.env,
      autoHandover: { enabled: true, stableMs: 1_000 }
    });
    assert.equal(server.kind, "started");
    const reused = await ensureCentralForRoot(world.root, { runtimeBase: world.runtime, env: world.env, onSpawn });
    assert.equal(reused.generation, server.generation);
    assert.equal(spawned, 0);
    const liveStatus = await status(world);
    assert.equal(liveStatus.autoHandover, false, "autoHandover must stay disabled when h2a.memory is configured");

    // In-process registry.memory also forces autoHandover off even without h2a.memory in config.
    writeCentralConfig(registryWorld, { h2a: { central: { autoHandover: true } } });
    const lockPath = join(registryWorld.dir, "memory.lock.json");
    provisionBridgeLock({
      lockPath,
      host: "claude",
      profile: "default",
      bridge: { command: "h2a", args: [] },
      memory: { entry: memoryEntry, config: memoryConfiguration }
    });
    const lock = readBridgeLock(lockPath, memoryEntry);
    registryServer = await startCentralMcpServer({
      root: registryWorld.root,
      runtimeBase: registryWorld.runtime,
      env: registryWorld.env,
      autoHandover: { enabled: true, stableMs: 1_000 },
      registry: { lock, memory: memoryFixture().memory }
    });
    assert.equal(registryServer.kind, "started");
    const registryStatus = await status(registryWorld);
    assert.equal(registryStatus.autoHandover, false, "autoHandover must stay disabled when registry.memory is bound");
  } finally {
    await server?.stop().catch(() => {});
    await registryServer?.stop().catch(() => {});
    await cleanupWorld(world);
    await cleanupWorld(registryWorld);
  }
});

test("runUnmanagedHandover refuses --check and execute across cli, mcp, and auto triggers with memory_central_deployment_managed when h2a.memory is configured", {
  skip: process.platform !== "linux"
}, async () => {
  const world = createWorld("memory-usurper-handover");
  let server;
  try {
    writeCentralConfig(world, {
      h2a: { memory: { hostBindingRef: "memory-pilot" } }
    });
    for (const trigger of ["cli", "mcp", "auto"]) {
      for (const check of [true, false]) {
        const res = await runUnmanagedHandover({
          paths: { runtimeBase: world.runtime },
          check,
          trigger,
          env: world.env
        });
        assert.deepEqual(
          { ok: res.ok, state: res.state, path: res.path, reason: res.reason },
          { ok: false, state: "FAILED", path: "none", reason: "memory_central_deployment_managed" },
          `expected refusal for trigger=${trigger} check=${check}: ${JSON.stringify(res)}`
        );
      }
    }

    // Even with a live central running, handover refuses before claiming or touching it.
    server = await startCentralMcpServer({
      root: world.root,
      runtimeBase: world.runtime,
      env: world.env
    });
    assert.equal(server.kind, "started");
    const beforeGeneration = readMarker(world)?.generation;
    for (const trigger of ["cli", "mcp", "auto"]) {
      for (const check of [true, false]) {
        const res = await runUnmanagedHandover({
          paths: { runtimeBase: world.runtime },
          check,
          trigger,
          env: world.env
        });
        assert.deepEqual(
          { ok: res.ok, state: res.state, path: res.path, reason: res.reason },
          { ok: false, state: "FAILED", path: "none", reason: "memory_central_deployment_managed" },
          `expected refusal with live central for trigger=${trigger} check=${check}: ${JSON.stringify(res)}`
        );
      }
    }
    const mcpContext = {
      identity: { state: "identity_ready", instance: "ctrl-1" },
      rolesOf: () => ["CONTROL"],
      env: world.env,
      paths: { runtimeBase: world.runtime }
    };
    for (const mode of ["check", "execute"]) {
      const mcpRes = await centralHandoverTool({ mode }, mcpContext);
      assert.deepEqual(
        { ok: mcpRes.ok, state: mcpRes.state, path: mcpRes.path, reason: mcpRes.reason },
        { ok: false, state: "FAILED", path: "none", reason: "memory_central_deployment_managed" },
        `expected MCP tool refusal for mode=${mode}: ${JSON.stringify(mcpRes)}`
      );
    }
    assert.equal(readMarker(world)?.generation, beforeGeneration);
    assert.equal(existsSync(join(world.stateDirectory, "handover-active.json")), false);

    // Malformed central config JSON fails closed with memory_central_config_invalid.
    writeCentralConfig(world, "{");
    for (const check of [true, false]) {
      const invalid = await runUnmanagedHandover({
        paths: { runtimeBase: world.runtime },
        check,
        trigger: "cli",
        env: world.env
      });
      assert.deepEqual(
        { ok: invalid.ok, state: invalid.state, path: invalid.path, reason: invalid.reason },
        { ok: false, state: "FAILED", path: "none", reason: "memory_central_config_invalid" },
        `expected config-invalid refusal for check=${check}: ${JSON.stringify(invalid)}`
      );
    }
  } finally {
    await server?.stop().catch(() => {});
    await cleanupWorld(world);
  }
});
