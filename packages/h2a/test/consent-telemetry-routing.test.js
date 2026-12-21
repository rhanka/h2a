/**
 * Consent telemetry routing (#873 x #1139 CI fix 407b01ef4).
 *
 * Every consent telemetry write of a store goes to `consentTelemetry` when one
 * is injected (default: console.error): the full-verification measurement, the
 * periodic maintenance failure and the non-ENOENT history readdir failure. The
 * MCP reader injects its routed diagnostic stream, so a reader sharing an agent
 * terminal never paints over its composer.
 *
 * Fixtures are fictitious; scratch roots live under the worktree tmp/.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";

import { createLocalStore, localStorePaths } from "../dist/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKTREE_TMP = join(HERE, "..", "..", "..", "tmp");

function scratch(t) {
  mkdirSync(WORKTREE_TMP, { recursive: true });
  const dir = mkdtempSync(join(WORKTREE_TMP, "consent-telemetry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "store");
}

/** Capture process.stderr for the duration of fn; console.error writes through it. */
async function captureProcessStderr(fn) {
  const original = process.stderr.write;
  let captured = "";
  process.stderr.write = (chunk) => { captured += String(chunk); return true; };
  try { await fn(); } finally { process.stderr.write = original; }
  return captured;
}

const events = (lines) => lines.map((line) => JSON.parse(line).event);

test("createLocalStore routes the full-verification measurement to consentTelemetry", async (t) => {
  const root = scratch(t);
  const lines = [];
  const leaked = await captureProcessStderr(() => {
    createLocalStore({ root, alwaysEmitConsentBudget: true, consentTelemetry: (line) => lines.push(line) });
  });
  assert.ok(events(lines).includes("drive-consent.full-verification"), "measurement reaches the injected sink");
  assert.equal(leaked, "", "nothing is written to process.stderr when a sink is injected");
});

test("the periodic maintenance readdir failure (non-ENOENT) goes to consentTelemetry", async (t) => {
  const root = scratch(t);
  createLocalStore({ root });
  const { negotiations } = localStorePaths(root);
  rmSync(negotiations, { recursive: true, force: true });
  writeFileSync(negotiations, "not a directory\n"); // readdir -> ENOTDIR, never ENOENT
  mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => mock.timers.reset());
  const lines = [];
  const store = createLocalStore({
    root, initialize: false, deferConsentHistoryVerification: true, consentTelemetry: (line) => lines.push(line)
  });
  const leaked = await captureProcessStderr(async () => {
    mock.timers.tick(60_000);
    for (let i = 0; i < 20 && lines.length === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
  });
  assert.ok(store, "store stays referenced across the maintenance pass");
  const failure = lines.map((line) => JSON.parse(line)).find((entry) => entry.event === "drive-consent.verification-error");
  assert.ok(failure, `verification error reaches the injected sink: ${JSON.stringify(lines)}`);
  assert.equal(failure.stage, "readdir");
  assert.equal(failure.code, "ENOTDIR");
  assert.equal(leaked.includes("drive-consent"), false, "no consent telemetry on process.stderr");
});

test("without a sink, the CLI default stays console.error", async (t) => {
  const root = scratch(t);
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { value: false, configurable: true });
  t.after(() => {
    if (originalIsTTY) Object.defineProperty(process.stderr, "isTTY", originalIsTTY);
    else delete process.stderr.isTTY;
  });
  const leaked = await captureProcessStderr(() => {
    createLocalStore({ root, alwaysEmitConsentBudget: true });
  });
  assert.match(leaked, /^\{"event":"drive-consent\.full-verification",/m);
});

test("on a TTY, the default sink discards drive-consent telemetry including replayed budget markers", async (t) => {
  const root = scratch(t);
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "drive-consent-budget.json"),
    JSON.stringify({ durationMs: 999, thresholdMs: 500, identityDeadlineMs: 5000, crossedAt: "2026-12-21T00:00:00.000Z", track: "01M39VC11XBNSE8W2ASMQRRKZV" }) + "\n"
  );
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
  t.after(() => {
    if (originalIsTTY) Object.defineProperty(process.stderr, "isTTY", originalIsTTY);
    else delete process.stderr.isTTY;
  });
  const leaked = await captureProcessStderr(() => {
    createLocalStore({ root, alwaysEmitConsentBudget: true });
  });
  assert.equal(leaked, "", "zero drive-consent bytes may reach a TTY stderr");
});

test("central-shaped store (initialize:false, defer:true, alwaysEmitConsentBudget:true) still arms its timer and emits off-TTY", async (t) => {
  const root = scratch(t);
  createLocalStore({ root, disableConsentHistoryMaintenance: true });
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { value: false, configurable: true });
  mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => {
    mock.timers.reset();
    if (originalIsTTY) Object.defineProperty(process.stderr, "isTTY", originalIsTTY);
    else delete process.stderr.isTTY;
  });
  const store = createLocalStore({
    root, initialize: false, deferConsentHistoryVerification: true, alwaysEmitConsentBudget: true
  });
  const leaked = await captureProcessStderr(async () => {
    let sawEvent = false;
    const origWrite = process.stderr.write;
    process.stderr.write = (chunk) => {
      if (String(chunk).includes("drive-consent.full-verification")) sawEvent = true;
      return origWrite(chunk);
    };
    try {
      mock.timers.tick(60_000);
      const deadline = Date.now() + 2_000;
      while (!sawEvent && Date.now() < deadline) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      process.stderr.write = origWrite;
    }
  });
  assert.ok(store, "store stays referenced across the maintenance pass");
  assert.match(leaked, /^\{"event":"drive-consent\.full-verification",/m);
});

test("disableConsentHistoryMaintenance skips marker replay, initial verification, and the 60s timer", async (t) => {
  const root = scratch(t);
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "drive-consent-budget.json"),
    JSON.stringify({ durationMs: 999, thresholdMs: 500, identityDeadlineMs: 5000, crossedAt: "2026-12-21T00:00:00.000Z", track: "01M39VC11XBNSE8W2ASMQRRKZV" }) + "\n"
  );
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { value: false, configurable: true });
  mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => {
    mock.timers.reset();
    if (originalIsTTY) Object.defineProperty(process.stderr, "isTTY", originalIsTTY);
    else delete process.stderr.isTTY;
  });
  const leaked = await captureProcessStderr(async () => {
    const store = createLocalStore({
      root, initialize: false, alwaysEmitConsentBudget: true, disableConsentHistoryMaintenance: true
    });
    mock.timers.tick(60_000);
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(store);
  });
  assert.equal(leaked, "", "maintenance-disabled store emits nothing even off-TTY with a planted budget marker");
});
