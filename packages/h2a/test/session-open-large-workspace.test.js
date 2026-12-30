import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  appendJournalEntry, createEnvelope, createJournalEntry, createLocalStore, signCanonical, signEnvelope
} from "../dist/index.js";
import { consentPairId, consentScope } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/drive/consent";
import { negotiationJournalFile } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/paths";
import { runMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/stdio";
import { startEventLoopWorkProbe } from "./helpers/event-loop-work.js";
import { qualifiedEnvironment } from "./helpers/qual-env.js";

function workspace(cwd, env) {
  fs.mkdirSync(cwd);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd, env });
  const history = Array.from({ length: 5000 }, (_, n) =>
    `commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> ${1700000000 + n} +0000\ndata 1\nx\n\n`);
  execFileSync("git", ["fast-import", "--quiet"], { cwd, env, input: history.join("") });
  for (let i = 0; i < 128; i++) {
    const dir = join(cwd, "data", String(i));
    fs.mkdirSync(dir, { recursive: true });
    for (let j = 0; j < 64; j++) fs.writeFileSync(join(dir, String(j)), "");
  }
  fs.truncateSync(join(cwd, "data", "0", "0"), 21 * 1024 ** 3); // sparse
}

const from = "codex:fixture", to = "claude:fixture";
const iso = ms => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();

function seedRegistry(paths, publicKey, batches = 240) {
  const registrations = [from, to].map(id => JSON.stringify({
    id, instance: id, roles: ["AGENTS"], scopes: ["scope:default"], capabilities: [],
    endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: iso(0)
  }));
  fs.writeFileSync(paths.instances, registrations.join("\n") + "\n");
  // No derived launch index. Only the last event supplies the historical signing key.
  const row = instance => JSON.stringify({ instance, publicKey, type: "added", at: iso(0) }) + "\n";
  for (let i = 0; i < batches; i++) {
    fs.appendFileSync(paths.keys, Array.from({ length: 1000 }, (_, j) => row(`codex:peer-${i}-${j}`)).join(""));
  }
  fs.appendFileSync(paths.keys, row(from));
}

function publishHistory(paths, signer) {
  const negotiationId = consentPairId(from, to);
  const event = { type: "event", actor: { instance: to, role: "AGENTS", scope: "drive-consent" }, negotiationId };
  const payload = { kind: "h2a.drive.consent.request", v: 1, requestId: randomUUID(), from, to,
    scope: consentScope, createdAt: iso(0), answerBy: iso(60_000), requestedNotAfter: iso(120_000) };
  const request = createJournalEntry({ ...event, id: "request", createdAt: iso(0),
    body: { kind: payload.kind, payload, signature: signCanonical(payload, signer) } });
  const audit = appendJournalEntry(request, { ...event, id: "audit", createdAt: iso(180_000),
    body: { kind: "drive-consent.audit", observedAt: Date.parse(iso(180_000)) } });
  const file = negotiationJournalFile(paths, negotiationId);
  fs.mkdirSync(join(file, ".."), { recursive: true });
  fs.writeFileSync(file, [request, audit].map(entry => JSON.stringify(entry) + "\n").join(""));
}

test("session-open-large-workspace-keeps-loop-responsive", { timeout: 60_000 }, async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "session-open-"));
  const root = join(dir, "bus"), cwd = join(dir, "workspace");
  const env = { ...qualifiedEnvironment(dir), H2A_ROOT: root };
  const abort = new AbortController(), stdin = new PassThrough(), stderr = new PassThrough();
  let serving, log = "", instance, wakes = 0, passes = 0;
  t.after(async () => {
    abort.abort();
    stdin.end();
    await serving;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  workspace(cwd, env);
  fs.mkdirSync(join(env.CODEX_HOME, "sessions"));
  fs.writeFileSync(join(env.CODEX_HOME, "sessions", "fixture.jsonl"), JSON.stringify({ payload: { cwd, id: "fixture-1074" } }));
  const keys = generateKeyPairSync("ed25519");
  const signer = { by: from, privateKeyPem: keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString() };
  t.mock.method(console, "error", line => {
    if (String(line).includes("drive-consent.full-verification") && !String(line).includes("replayed")) passes++;
  });
  stderr.on("data", chunk => { log += chunk; });
  const until = async condition => {
    const deadline = performance.now() + 15_000;
    while (!condition() && performance.now() < deadline) await delay(5);
    assert.ok(condition(), `passes=${passes}, wakes=${wakes}, stderr=${log}`);
  };
  // Real setTimeout/performance for the loop probe, virtual time for the session timers.
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const store = createLocalStore({ root, deferConsentHistoryVerification: true,
    alwaysEmitConsentBudget: true, centralEventLoopMaxSyncWaitMs: 25 });
  seedRegistry(store.paths, keys.publicKey.export({ format: "pem", type: "spki" }).toString());
  const gaps = {}, cpu = {}, syncReads = [];
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (path, ...args) => {
    if (path === store.paths.keys || path === store.paths.instances) syncReads.push(path);
    return read(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  async function measure(label, work) {
    const probe = startEventLoopWorkProbe();
    try { await work(); } finally {
      const { maxWallLagMs, maxCpuMs } = probe.stop();
      gaps[label] = Math.ceil(maxWallLagMs);
      cpu[label] = Math.ceil(maxCpuMs);
    }
  }
  await measure("open", async () => {
    serving = runMcpStdio({
      root, workspaceRoot: cwd, store, centralAttachment: true, agentPid: process.pid,
      sessionEnv: env, stdin, stdout: new PassThrough(), stderr, signal: abort.signal,
      identityRequest: { root, cwd, host: "codex", providerEnv: env },
      identityActivation: {
        buildAutoOpen(identity) {
          instance = identity.instance;
          return { instance, host: "codex" };
        },
        buildWake: privateKeyPem => ({ privateKeyPem, driver: { drive() { wakes++; return true; } } })
      }
    });
    await until(() => log.includes("identity ready"));
    assert.match(log, /auto-opened session[\s\S]*inbox-wake armed/);
  });
  store.putInboxMessage(instance, signEnvelope(createEnvelope({
    id: "env:fixture", type: "event", actor: { instance: from, role: "AGENTS", scope: "scope:default" },
    target: { instance }, body: { kind: "message", topic: "MESSAGE", text: "fixture" }, createdAt: new Date().toISOString()
  }), signer));
  for (let minute = 1; minute <= 7; minute++) {
    if (minute === 3) publishHistory(store.paths, signer);
    await measure(`minute${minute}`, async () => {
      for (let tick = 0; tick < 12; tick++) {
        t.mock.timers.tick(5000);
        await delay(2);
      }
      await until(() => passes === minute && wakes === 1);
    });
  }
  const measured = `max event-loop lag (ms) ${JSON.stringify(gaps)}, main-thread CPU (ms) ${JSON.stringify(cpu)}`;
  t.diagnostic(measured);
  // A paused runner stretches wall time only; the CPU limit is the product's.
  assert.ok(Math.max(...Object.values(cpu)) <= 250, measured);
  assert.ok(Math.max(...Object.values(gaps)) <= 1000, measured);
  assert.deepEqual(syncReads, [], "background maintenance must not synchronously load the registry");
  assert.equal(store.findDriveConsent(from, to, Date.parse(iso(180_000))).decision.reason, "consent-expired");
});

test("consent maintenance retries a registry replacement before caching expired evidence", { timeout: 15_000 }, async t => {
  const root = fs.mkdtempSync(join(tmpdir(), "consent-replacement-"));
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const store = createLocalStore({ root, alwaysEmitConsentBudget: true, deferConsentHistoryVerification: true });
  const keys = generateKeyPairSync("ed25519");
  seedRegistry(store.paths, keys.publicKey.export({ format: "pem", type: "spki" }).toString(), 0);
  publishHistory(store.paths, {
    by: from, privateKeyPem: keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString()
  });

  const next = store.paths.keys + ".next";
  const priorKey = generateKeyPairSync("ed25519").publicKey.export({ format: "pem", type: "spki" }).toString();
  const prior = JSON.stringify({ instance: from, type: "added", publicKey: priorKey, at: iso(0) }) + "\n";
  fs.writeFileSync(next, prior.repeat(40) + fs.readFileSync(store.paths.keys, "utf8"));
  fs.writeFileSync(store.paths.keys, "\n");
  let scans = 0;
  const open = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (path, ...args) => {
    const stream = open(path, ...args);
    if (path === store.paths.keys && ++scans === 1) {
      stream.once("open", () => fs.renameSync(next, path));
    }
    return stream;
  });
  syncBuiltinESMExports();
  const done = new Promise(resolve => {
    t.mock.method(console, "error", line => {
      if (String(line).includes("drive-consent.full-verification")) resolve();
    });
  });
  t.mock.timers.tick(60_000);
  await done;
  assert.equal(scans, 2);
  assert.equal(store.findDriveConsent(from, to, Date.parse(iso(180_000))).decision.reason, "consent-expired");
});
