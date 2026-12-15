/**
 * #873: mcp-serve diagnostics must never paint over a terminal it does not own.
 *
 * Muse 1.4.28 lets an MCP server's stderr inherit its TTY, so the phase spans
 * (`h2a.mcp.phase …`) and human lines (`auto-opened session…`) overwrote the
 * TUI status line and interactive launches timed out. When stderr IS a TTY,
 * every diagnostic goes to a bounded owner-only log file instead; when it is
 * NOT a TTY (pipes consumed by hosts, the phase probe and the identity-worker
 * stderr forwarding), behaviour is byte-identical to before.
 *
 * Fixtures are sanitised: fictitious instance, home and paths only.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runMcpStdio } from "../dist/runtime/mcp/index.js";
import { createMcpTrace, setActiveMcpTrace, TRACE_LINE_PREFIX } from "../dist/runtime/mcp/phase-trace.js";
import { paneIsReady } from "../dist/runtime/onboarding-core.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKTREE_TMP = join(HERE, "..", "..", "..", "tmp");

function scratch() {
  mkdirSync(WORKTREE_TMP, { recursive: true });
  return mkdtempSync(join(WORKTREE_TMP, "mcp-tty-"));
}

async function bootAutoOpen({ stderr, diagnosticOpts }) {
  const dir = scratch();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let errText = "";
  stderr.on("data", (c) => (errText += c.toString()));
  const done = runMcpStdio({
    root: join(dir, "store"),
    stdin,
    stdout,
    stderr,
    autoOpen: { instance: "muse:fake-proj", host: "muse" },
    ...diagnosticOpts
  });
  await new Promise((r) => setTimeout(r, 80));
  stdin.end();
  await done;
  return { dir, errText: () => errText };
}

test("TTY stderr: no diagnostic byte reaches stderr; lines land in the log file", async () => {
  const dir = scratch();
  const logPath = join(dir, "state", "h2a", "mcp-serve.log");
  const stderr = new PassThrough();
  stderr.isTTY = true; // fake TTY, as inherited by Muse 1.4.28
  try {
    const { errText } = await bootAutoOpen({
      stderr,
      diagnosticOpts: { diagnosticLogPath: logPath }
    });
    assert.equal(errText(), "", "no diagnostic byte may reach a TTY mcp-serve does not own");
    const logged = readFileSync(logPath, "utf8");
    assert.match(logged, /h2a mcp-serve: auto-opened session for muse:fake-proj\n/);
    assert.equal(statSync(logPath).mode & 0o777, 0o600, "log file is owner-only");
    assert.equal(statSync(join(dir, "state", "h2a")).mode & 0o777, 0o700, "log dir is owner-only");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TTY stderr: phase spans route to the log file, not to process.stderr", () => {
  const dir = scratch();
  const logPath = join(dir, "state", "mcp-serve.log");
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
      stderrIsTTY: true,
      diagnosticLogPath: logPath
    });
    trace.phase("session_open");
    trace.error("boot_failed", { code: "fake" });
  } finally {
    process.stderr.write = originalWrite;
  }
  try {
    assert.equal(captured, "", "phase spans must not reach a TTY stderr");
    const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    assert.equal(lines.length, 2);
    for (const line of lines) assert.ok(line.startsWith(TRACE_LINE_PREFIX), line);
    assert.equal(JSON.parse(lines[0].slice(TRACE_LINE_PREFIX.length)).phase, "session_open");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-TTY stderr: human lines are byte-identical and no log file is written", async () => {
  const dir = scratch();
  const logPath = join(dir, "state", "mcp-serve.log");
  const stderr = new PassThrough(); // pipe: isTTY undefined, as hosts/probe/worker forwarding use
  try {
    const { errText } = await bootAutoOpen({
      stderr,
      diagnosticOpts: { diagnosticLogPath: logPath }
    });
    assert.ok(
      errText().includes("h2a mcp-serve: auto-opened session for muse:fake-proj\n"),
      `line unchanged on a pipe; stderr=${JSON.stringify(errText())}`
    );
    assert.equal(existsSync(logPath), false, "no log file on the non-TTY path");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-TTY stderr: phase spans are byte-identical on process.stderr", () => {
  const dir = scratch();
  const logPath = join(dir, "state", "mcp-serve.log");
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
      stderrIsTTY: false,
      diagnosticLogPath: logPath
    });
    trace.phase("session_open");
  } finally {
    process.stderr.write = originalWrite;
  }
  try {
    const expected =
      `${TRACE_LINE_PREFIX}{"v":1,"attemptId":"00000000-0000-4000-8000-000000000000","pid":4242,` +
      `"role":"server","seq":0,"monotonicMs":12.5,"phase":"session_open","event":"sample"}\n`;
    assert.equal(captured, expected);
    assert.equal(existsSync(logPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TTY log is bounded: rotation caps the file size", () => {
  const dir = scratch();
  const logPath = join(dir, "mcp-serve.log");
  try {
    const trace = createMcpTrace({
      role: "server",
      env: {},
      detailed: true,
      stderrIsTTY: true,
      diagnosticLogPath: logPath,
      diagnosticLogMaxBytes: 300
    });
    for (let i = 0; i < 40; i++) trace.phase(`phase_${i}`);
    assert.ok(statSync(logPath).size <= 300 + 512, `log bounded, got ${statSync(logPath).size}`);
    assert.ok(existsSync(`${logPath}.1`), "rotated segment kept");
  } finally {
    setActiveMcpTrace(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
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
