/**
 * #873: mcp-serve diagnostics must never paint over a terminal it does not own.
 *
 * Muse 1.4.28 lets an MCP server's stderr inherit its TTY, so the phase spans
 * (`h2a.mcp.phase …`) and human lines (`auto-opened session…`) overwrote the
 * TUI status line and interactive launches timed out. When stderr IS a TTY,
 * mcp-serve now DISCARDS its diagnostics by default: zero bytes reach the TTY
 * and nothing is persisted anywhere. When stderr is NOT a TTY (pipes consumed
 * by hosts, the phase probe and the identity-worker stderr forwarding),
 * behaviour is byte-identical to before.
 *
 * Fixtures are sanitised: fictitious instance, home and paths only.
 */

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import { createLocalStore } from "../dist/index.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createMcpServer, runMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/index";
import * as diagnosticLog from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/diagnostic-log";
import { createDiagnosticWriter, wrapDiagnosticStream } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/diagnostic-log";
import { createMcpTrace, setActiveMcpTrace, TRACE_LINE_PREFIX } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/phase-trace";
import { paneIsReady } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/onboarding-core";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKTREE_TMP = join(HERE, "..", "..", "..", "tmp");

function scratch() {
  mkdirSync(WORKTREE_TMP, { recursive: true });
  return mkdtempSync(join(WORKTREE_TMP, "mcp-tty-"));
}

async function bootAutoOpen({ stderr, stderrIsTTY }) {
  const dir = scratch();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let errText = "";
  stderr.on("data", (c) => (errText += c.toString()));
  const opts = {
    root: join(dir, "store"),
    stdin,
    stdout,
    stderr,
    autoOpen: { instance: "muse:fake-proj", host: "muse" }
  };
  if (stderrIsTTY !== undefined) opts.stderrIsTTY = stderrIsTTY;
  const done = runMcpStdio(opts);
  await new Promise((r) => setTimeout(r, 80));
  stdin.end();
  await done;
  return { dir, errText: () => errText };
}

function fakeTTY() {
  const stream = new PassThrough();
  stream.isTTY = true;
  let captured = "";
  stream.on("data", (c) => (captured += c.toString()));
  return { stream, captured: () => captured };
}

test("TTY stderr: human lines are discarded, zero bytes reach stderr, nothing persisted", async () => {
  const dir = scratch();
  const logPath = join(dir, "state", "h2a", "mcp-serve.log");
  const previous = process.env.H2A_MCP_SERVE_DIAGNOSTIC_LOG;
  process.env.H2A_MCP_SERVE_DIAGNOSTIC_LOG = logPath;
  const { stream, captured } = fakeTTY();
  try {
    const { errText } = await bootAutoOpen({ stderr: stream });
    assert.equal(errText(), "", "no diagnostic byte may reach a TTY mcp-serve does not own");
    assert.equal(captured(), "");
    assert.equal(existsSync(logPath), false, "no persistent log file is created on a TTY");
    assert.equal(existsSync(join(dir, "state")), false, "no state directory is created for diagnostics");
  } finally {
    if (previous === undefined) delete process.env.H2A_MCP_SERVE_DIAGNOSTIC_LOG;
    else process.env.H2A_MCP_SERVE_DIAGNOSTIC_LOG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TTY stderr: phase spans are discarded, not written to process.stderr", () => {
  const originalWrite = process.stderr.write.bind(process.stderr);
  let captured = "";
  process.stderr.write = (chunk, ...rest) => {
    captured += String(chunk);
    return true;
  };
  try {
    const trace = createMcpTrace({ role: "server", env: {}, stderrIsTTY: true });
    trace.phase("session_open");
    trace.error("boot_failed", { code: "fake" });
  } finally {
    process.stderr.write = originalWrite;
    setActiveMcpTrace(undefined);
  }
  assert.equal(captured, "", "phase spans must not reach a TTY stderr");
});

test("TTY stderr: worker-forwarded lines are discarded", () => {
  const { stream, captured } = fakeTTY();
  const wrapped = wrapDiagnosticStream(stream);
  wrapped.write("identity-worker: fake worker line\n");
  wrapped.write("h2a mcp-serve: identity ready: muse:fake-proj (signing available)\n");
  assert.equal(captured(), "", "forwarded worker lines must not reach a TTY");
});

test("TTY stderr: a fatal-handler line through the diagnostic writer is discarded", () => {
  const seen = [];
  const target = { isTTY: true, write: (line) => seen.push(line) };
  createDiagnosticWriter(target)("h2a mcp-serve: fatal: fake boot failure\n");
  assert.deepEqual(seen, [], "fatal line must not reach a TTY; exit code still reports failure");
});

test("persistent log sink is removed: no path helper, env override or cap exports", () => {
  assert.equal(diagnosticLog.diagnosticLogPath, undefined);
  assert.equal(diagnosticLog.MCP_SERVE_DIAGNOSTIC_LOG_ENV, undefined);
  assert.equal(diagnosticLog.MCP_SERVE_DIAGNOSTIC_LOG_MAX_BYTES, undefined);
});

const CONSENT_LINE = /^\{"event":"drive-consent\./;

test("non-TTY stderr: human lines are byte-identical complete output", async () => {
  const stderr = new PassThrough(); // pipe: isTTY undefined, as hosts/probe/worker forwarding use
  try {
    const { errText } = await bootAutoOpen({ stderr, stderrIsTTY: false });
    const lines = errText().split("\n").filter(Boolean);
    // Consent telemetry now follows the same injected stream (one JSON line each).
    const human = lines.filter((line) => !CONSENT_LINE.test(line));
    assert.deepEqual(human, ["h2a mcp-serve: auto-opened session for muse:fake-proj"]);
    assert.ok(lines.some((line) => CONSENT_LINE.test(line)), "consent telemetry reaches the injected pipe");
    assert.ok(errText().endsWith("\n"), "every line is newline-terminated");
  } finally {
    setActiveMcpTrace(undefined);
  }
});

async function captureProcessStderr(fn, { isTTY } = {}) {
  const originalWrite = process.stderr.write;
  const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  let captured = "";
  process.stderr.write = (chunk) => { captured += String(chunk); return true; };
  if (isTTY !== undefined) Object.defineProperty(process.stderr, "isTTY", { value: isTTY, configurable: true, writable: true });
  try {
    await fn();
  } finally {
    process.stderr.write = originalWrite;
    if (ttyDescriptor) Object.defineProperty(process.stderr, "isTTY", ttyDescriptor);
    else delete process.stderr.isTTY;
    setActiveMcpTrace(undefined);
  }
  return captured;
}

test("TTY stderr: consent telemetry never reaches the injected TTY nor process.stderr", async () => {
  const { stream, captured } = fakeTTY();
  let errText;
  const leaked = await captureProcessStderr(async () => {
    ({ errText } = await bootAutoOpen({ stderr: stream }));
  }, { isTTY: false });
  assert.equal(errText(), "");
  assert.equal(captured(), "");
  assert.equal(CONSENT_LINE.test(leaked) || leaked.includes("drive-consent"), false,
    "consent telemetry must follow the injected stderr route, not process.stderr");
});

test("stderrIsTTY: true discards consent telemetry on a pipe; false keeps it when process.stderr is a TTY", async () => {
  const forcedTTY = new PassThrough();
  let forcedText;
  const leakedA = await captureProcessStderr(async () => {
    ({ errText: forcedText } = await bootAutoOpen({ stderr: forcedTTY, stderrIsTTY: true }));
  }, { isTTY: false });
  assert.equal(forcedText(), "", "an injected TTY verdict wins over the stream");
  assert.equal(leakedA.includes("drive-consent"), false);

  const pipe = new PassThrough();
  let pipeText;
  const leakedB = await captureProcessStderr(async () => {
    ({ errText: pipeText } = await bootAutoOpen({ stderr: pipe, stderrIsTTY: false }));
  }, { isTTY: true });
  assert.ok(pipeText().split("\n").some((line) => CONSENT_LINE.test(line)),
    "a TTY process.stderr must not drop telemetry routed to a non-TTY injected stream");
  assert.equal(leakedB.includes("drive-consent"), false);
});

test("createMcpServer: an injected consentTelemetry sink receives the store measurement", async () => {
  const dir = scratch();
  const lines = [];
  try {
    const leaked = await captureProcessStderr(() => {
      createMcpServer({ root: join(dir, "store"), consentTelemetry: (line) => lines.push(line) }).sessions.closeAll();
    });
    assert.ok(lines.some((line) => CONSENT_LINE.test(line)));
    assert.equal(leaked.includes("drive-consent"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createMcpServer default: consent telemetry is discarded on a TTY process.stderr, byte-identical off-TTY", async () => {
  const dir = scratch();
  try {
    const onTTY = await captureProcessStderr(() => {
      createMcpServer({ root: join(dir, "tty") }).sessions.closeAll();
    }, { isTTY: true });
    assert.equal(onTTY, "", "zero bytes on an inherited TTY");
    const offTTY = await captureProcessStderr(() => {
      createMcpServer({ root: join(dir, "pipe") }).sessions.closeAll();
    }, { isTTY: false });
    const lines = offTTY.split("\n").filter(Boolean);
    assert.ok(lines.length > 0 && lines.every((line) => CONSENT_LINE.test(line)), offTTY);
    assert.ok(offTTY.endsWith("\n"), "same framing as console.error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-TTY stderr: phase spans are byte-identical on process.stderr", () => {
  const originalWrite = process.stderr.write.bind(process.stderr);
  let captured = "";
  process.stderr.write = (chunk, ...rest) => {
    captured += String(chunk);
    return true;
  };
  try {
    const trace = createMcpTrace({
      role: "server",
      env: {},
      attemptId: "00000000-0000-4000-8000-000000000000",
      pid: 4242,
      now: () => 12.5,
      stderrIsTTY: false
    });
    trace.phase("session_open");
  } finally {
    process.stderr.write = originalWrite;
    setActiveMcpTrace(undefined);
  }
  const expected =
    `${TRACE_LINE_PREFIX}{"v":1,"attemptId":"00000000-0000-4000-8000-000000000000","pid":4242,` +
    `"role":"server","seq":0,"monotonicMs":12.5,"phase":"session_open","event":"sample"}\n`;
  assert.equal(captured, expected);
});

test("non-TTY stderr: stream is returned untouched and lines pass byte for byte", () => {
  const pipe = new PassThrough();
  assert.equal(wrapDiagnosticStream(pipe), pipe, "off-TTY the target stream is returned untouched");
  const seen = [];
  const target = { write: (line) => seen.push(line) };
  createDiagnosticWriter(target)("h2a mcp-serve: fatal: fake boot failure\n");
  assert.deepEqual(seen, ["h2a mcp-serve: fatal: fake boot failure\n"]);
});

test("a throwing stderr never breaks the diagnostic writer or the server", async () => {
  const throwing = {
    write: () => {
      throw new Error("fake stderr failure");
    }
  };
  createDiagnosticWriter(throwing)("h2a mcp-serve: line\n"); // must not throw
  const { stream } = fakeTTY();
  stream.write = () => {
    throw new Error("fake TTY failure");
  };
  const { errText } = await bootAutoOpen({ stderr: stream });
  assert.equal(errText(), "", "server boots and shuts down cleanly with a throwing TTY stderr");
});

// Sanitised captures modelled on the real Muse 1.4.28 captures (#873):
// the clean idle composer carries the `· ~/…` status line; the polluted one
// has that line overwritten by mcp-serve diagnostics painted on the TTY.
const CLEAN_CAPTURE = [
  "",
  "  Muse Code 1.4.28",
  "",
  "  Skills: 47 loaded · 1 warning · 32 details hidden (ctrl+o to expand)",
  "",
  "─".repeat(120),
  "❯",
  "─".repeat(120),
  "  muse-fake-1.0 · xhigh · ~/src/fake-ws · YOLO",
  ""
].join("\n");

const POLLUTED_CAPTURE = [
  "",
  "  Muse Code 1.4.28",
  "",
  "  Skills: 47 loaded · 1 warning · 32 details hidden (ctrl+o to expand)",
  "",
  "─".repeat(120),
  "❯ h2a mcp-serve: identity migration: muse:fake-proj:0123456789ab reads legacy muse:fake-old; minted net-new keys" +
    'h2a.mcp.phase {"v":1,"attemptId":"00000000-0000-4000-8000-000000000000","pid":4242,"role":"server","seq":4,' +
    '"monotonicMs":1679.027,"phase":"session_open","event":"sample"}' +
    "─".repeat(40),
  "         h2a mcp-serve: auto-opened session for muse:fake-proj:0123456789ab",
  "         h2a mcp-serve: inbox-wake armed for muse:fake-proj:0123456789ab",
  "         h2a mcp-serve: identity ready: muse:fake-proj:0123456789ab (signing available)",
  ""
].join("\n");

test("paneIsReady(muse): true on the clean capture, false when diagnostics overwrote the status line", () => {
  assert.equal(paneIsReady(CLEAN_CAPTURE, "muse"), true);
  assert.equal(paneIsReady(POLLUTED_CAPTURE, "muse"), false);
});

// Model a private state volume outside the checkout. All actual I/O stays
// inside the disposable worktree fixture, including rotation and links.
function traceVolume(t) {
  const dir = scratch();
  const volume = "/fictitious-state";
  const map = p => typeof p === "string" && (p === volume || p.startsWith(volume + "/"))
    ? dir + p.slice(volume.length) : p;
  for (const name of ["lstatSync", "mkdirSync", "openSync", "renameSync", "unlinkSync", "rmdirSync", "existsSync"]) {
    const original = fs[name];
    t.mock.method(fs, name, (path, ...args) => {
      if (name === "renameSync") args[0] = map(args[0]);
      return original(map(path), ...args);
    });
  }
  const previous = process.env.H2A_WAKE_TRACE_DIR;
  process.env.H2A_WAKE_TRACE_DIR = join(volume, "trace");
  t.after(() => {
    if (previous === undefined) delete process.env.H2A_WAKE_TRACE_DIR;
    else process.env.H2A_WAKE_TRACE_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, volume, trace: join(dir, "trace"), file: join(dir, "trace", "wake.jsonl") };
}

// The dispatcher scans grouped IDs and the wake handler reads full envelopes.
function useWakeInbox(store) {
  store.scanInboxGroups = instance => new Map(store.readInbox(instance).map(({ id }) => [id, []]));
}

test("wrapper_wake_trace_survives_inherited_tty_without_payload", async (t) => {
  const { dir, trace, file } = traceVolume(t);
  const root = join(dir, "store");
  const store = createLocalStore({ root });
  const stdin = new PassThrough();
  const tty = fakeTTY();
  const instance = "muse:fictitious-reader";
  const workspace = { id: "ws:fictitious", host: "muse", label: "fictitious", path: dir };
  const target = "h2a-fictitious-pty";
  const privateKeyPem = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" });
  const calls = [];
  let server;
  const done = runMcpStdio({
    root, store, stdin, stderr: tty.stream, stdout: new PassThrough(), workspaceRoot: dir,
    sessionEnv: {
      H2A_NATIVE_PTY_SESSION: target, H2A_NATIVE_TARGET_SESSION: target,
      H2A_NATIVE_PRESENCE_BINDING: "muse:00000000-0000-4000-8000-000000000001",
      H2A_NATIVE_PRESENCE_NAME: "fictitious", H2A_MCP_CENTRAL: "0", SECRET: "env-canary"
    },
    autoOpen: { instance, workspace, host: "muse" },
    wake: {
      privateKeyPem, nativeSessionId: target, wakePendingInbox: true, selfWakeTargetRequired: true,
      driver: { drive(request) { calls.push(request); return calls.length > 1; } }
    },
    notifyIntervalMs: 60_000,
    onServer(s) { server = s; }
  });
  try {
    const [row] = server.sessions.list();
    assert.equal(row.instance, instance);
    useWakeInbox(store);
    store.readInbox = () => { throw new Error("read-error-canary"); };
    server.notifications.tick();
    assert.equal(calls.length, 0);
    store.readInbox = () => [{
      id: "envelope-canary", actor: { instance: "peer:sender-canary" },
      body: { topic: "topic-canary", text: "message-canary" }
    }];
    for (let i = 0; i < 3; i++) {
      server.notifications.tick();
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.deepEqual(calls.map(c => c.to), [target, target], "one retry, then deduplicated");
    server.sessions.open({ instance, workspace, host: "muse", pid: process.pid });
    assert.equal(server.sessions.holds(row.sessionId), false);
    assert.equal(tty.captured(), "");
    assert.ok(existsSync(file), "opted-in wrapper wake trace missing under inherited TTY");
    assert.equal(fs.statSync(trace).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const raw = fs.readFileSync(file, "utf8");
    for (const secret of ["canary", "fictitious", "PRIVATE KEY", privateKeyPem.split("\n")[1],
      row.sessionId, dir, calls[0].instructionLine, "mcp-serve", "H2A_", "00000000-0000"]) {
      assert.ok(!raw.includes(secret));
    }
    const events = raw.trim().split("\n").map(line => JSON.parse(line));
    for (const event of events) {
      assert.ok(Number.isFinite(event.time));
      assert.equal(event.route, "standalone");
      assert.equal(event.role, "wrapper");
      assert.equal(event.targetPresent, true);
      for (const field of ["launch", "instance", "workspace", "row"]) {
        assert.match(event[field], /^[a-f0-9]{24}$/);
        assert.equal(event[field], events[0][field]);
      }
    }
    for (const stage of ["route", "arm", "read-failed", "poll", "decision", "retired"]) {
      assert.ok(events.some(e => e.stage === stage), stage);
    }
    const receipts = events.filter(e => e.stage === "receipt");
    assert.deepEqual(receipts.map(e => e.result), ["failed", "ok"]);
    assert.match(receipts[0].ids, /^[a-f0-9]{24}$/);
    assert.equal(receipts[0].ids, events.find(e => e.stage === "decision").ids);
  } finally {
    stdin.end();
    await done;
  }
});

test("wake trace is server opt-in only and rotates a single private generation", async t => {
  const { trace, file } = traceVolume(t);
  const { createWakeTrace } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/wake-trace");
  const row = { instance: "agent:fictitious", sessionId: "sess:fictitious" };
  const env = { H2A_NATIVE_TARGET_SESSION: "h2a-fictitious", H2A_WAKE_TRACE_DIR: process.env.H2A_WAKE_TRACE_DIR };
  delete process.env.H2A_WAKE_TRACE_DIR;
  createWakeTrace(env, true, row)?.("route");
  assert.equal(existsSync(trace), false, "attachment cannot opt the daemon in");
  process.env.H2A_WAKE_TRACE_DIR = env.H2A_WAKE_TRACE_DIR;
  const emit = createWakeTrace(env, false, row);
  emit("route");
  const first = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(first.role, "companion");
  for (let generation = 0; generation < 2; generation++) {
    const full = String(generation).repeat(64 * 1024);
    fs.writeFileSync(file, full);
    emit("poll", undefined, Array.from({ length: 5000 }, (_, i) => "envelope-" + i));
    assert.equal(fs.readFileSync(file + ".1", "utf8"), full);
    assert.equal(fs.statSync(file + ".1").mode & 0o777, 0o600);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(fs.statSync(file).size < 512);
    assert.match(JSON.parse(fs.readFileSync(file, "utf8")).ids, /^[a-f0-9]{24}$/);
  }
  assert.deepEqual(fs.readdirSync(trace).sort(), ["wake.jsonl", "wake.jsonl.1"]);
});

test("wake trace rejects temporary, checkout, linked and non-private destinations", async t => {
  const { dir, trace, file, volume } = traceVolume(t);
  const { createWakeTrace } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/wake-trace");
  const emit = (path = join(volume, "trace")) => {
    process.env.H2A_WAKE_TRACE_DIR = path;
    createWakeTrace({}, false, { instance: "muse:fictitious", sessionId: "sess:fictitious" })?.("route");
  };
  const temp = process.env.TMPDIR;
  try {
    process.env.TMPDIR = volume;
    emit();
    assert.equal(existsSync(trace), false);
  } finally {
    if (temp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = temp;
  }
  fs.writeFileSync(join(dir, ".git"), "gitdir: fictitious");
  emit();
  assert.equal(existsSync(trace), false);
  fs.unlinkSync(join(dir, ".git"));
  const destination = join(dir, "destination");
  mkdirSync(destination, { mode: 0o700 });
  fs.symlinkSync(destination, trace);
  emit();
  emit(join(volume, "trace", "child"));
  assert.deepEqual(fs.readdirSync(destination), []);
  fs.unlinkSync(trace);
  mkdirSync(trace);
  fs.chmodSync(trace, 0o750);
  emit();
  assert.equal(existsSync(file), false);
  fs.chmodSync(trace, 0o700);
  const victim = join(dir, "unrelated");
  fs.writeFileSync(victim, "untouched", { mode: 0o600 });
  for (const link of [fs.symlinkSync, fs.linkSync]) {
    for (const path of [file, file + ".1"]) {
      link(victim, path);
      emit();
      assert.equal(fs.readFileSync(victim, "utf8"), "untouched");
      fs.unlinkSync(path);
      assert.equal(existsSync(file), false);
    }
  }
  fs.writeFileSync(file, "untouched");
  fs.chmodSync(file, 0o640);
  emit();
  assert.equal(fs.readFileSync(file, "utf8"), "untouched");
});

test("central wake trace distinguishes failed reads, empty polls and targetless refusal", t =>
  checkCentralWakeTrace(t, "codex", ["refused", "idle"]));

test("central wake trace records Claude inbox polls without arming wake or making decisions", t =>
  checkCentralWakeTrace(t, "claude", []));

async function checkCentralWakeTrace(t, host, expectedDecisions) {
  const { dir, file } = traceVolume(t);
  const root = join(dir, "store");
  const store = createLocalStore({ root });
  const stdin = new PassThrough();
  const tty = fakeTTY();
  let server, drives = 0;
  const done = runMcpStdio({
    root, store, stdin, stdout: new PassThrough(), stderr: tty.stream, workspaceRoot: dir,
    sessionEnv: {}, centralAttachment: true, agentPid: process.pid, notifyIntervalMs: 60_000,
    autoOpen: { instance: `${host}:fictitious`, host },
    wake: {
      privateKeyPem: generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }),
      driver: { drive() { drives++; return true; } }, selfWakeTargetRequired: true, wakePendingInbox: true
    },
    onServer(s) { server = s; }
  });
  try {
    // Central publishes the session before it finishes arming a wake-capable host.
    const readyStage = host === "codex" ? "arm" : "route";
    const readEvents = () => {
      if (!existsSync(file)) return [];
      const raw = fs.readFileSync(file, "utf8");
      assert.doesNotMatch(raw, /canary/);
      return raw.trim().split("\n").map(line => JSON.parse(line));
    };
    const ready = () => readEvents().some(e => e.stage === readyStage);
    const deadline = Date.now() + 3000;
    while (!ready() && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    assert.ok(ready(), `missing ${readyStage} trace for ${host}`);
    assert.equal(server.sessions.list().length, 1);
    useWakeInbox(store);
    store.readInbox = () => { throw new Error("raw-error-canary"); };
    server.notifications.tick(0);
    store.readInbox = () => [];
    server.notifications.tick(0);
    store.readInbox = () => [{ id: "id-canary", body: { topic: "topic-canary" }, actor: { instance: "canary" } }];
    server.notifications.tick(0);
    await new Promise(resolve => setImmediate(resolve));
    server.notifications.tick(0);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(tty.captured(), "");
    assert.equal(drives, 0);
    const events = readEvents();
    assert.ok(events.every(e => e.route === "central" && e.role === "provider" && e.targetPresent === false));
    assert.equal(events.some(e => e.stage === "arm"), host === "codex");
    assert.deepEqual(events.filter(e => e.stage === "decision").map(e => e.result), expectedDecisions);
    assert.ok(events.some(e => e.stage === "read-failed"));
    assert.ok(events.some(e => e.stage === "poll" && !e.ids));
    assert.ok(events.some(e => e.stage === "poll" && e.ids));
    assert.ok(!events.some(e => e.stage === "receipt"));
  } finally {
    stdin.end();
    await done;
  }
}
