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
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runMcpStdio } from "../dist/runtime/mcp/index.js";
import * as diagnosticLog from "../dist/runtime/mcp/diagnostic-log.js";
import { createDiagnosticWriter, wrapDiagnosticStream } from "../dist/runtime/mcp/diagnostic-log.js";
import { createMcpTrace, setActiveMcpTrace, TRACE_LINE_PREFIX } from "../dist/runtime/mcp/phase-trace.js";
import { paneIsReady } from "../dist/runtime/onboarding-core.js";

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

test("non-TTY stderr: human lines are byte-identical complete output", async () => {
  const stderr = new PassThrough(); // pipe: isTTY undefined, as hosts/probe/worker forwarding use
  try {
    const { errText } = await bootAutoOpen({ stderr, stderrIsTTY: false });
    assert.equal(errText(), "h2a mcp-serve: auto-opened session for muse:fake-proj\n");
  } finally {
    setActiveMcpTrace(undefined);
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
