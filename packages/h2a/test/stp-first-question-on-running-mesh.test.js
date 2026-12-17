// stp-first-question-on-running-mesh: real local router with fake planner/upstream (fixtures only).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

process.env.NODE_ENV = "test";
process.env.H2A_LLM_MESH_OWNER_SCOPE = "cli:test-owner";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const stpBin = join(repoRoot, "packages/cli/bin/stp.mjs");
const { createLocalGatewayApp } = await import("../../h2a-runtime/dist/gateway-host/host.js");
const { resetSessionLedger } = await import("../../h2a-runtime/dist/gateway-host/ledger.js");
const { resetSessions } = await import("../../h2a-runtime/dist/gateway-host/sessions.js");
const mesh = await import("@sentropic/cluster-mesh/llm-mesh");
const { serve } = await import("@hono/node-server");

function makeTempHome(prefix = "stp-a1-") {
  const tmpBase = join(repoRoot, "tmp");
  mkdirSync(tmpBase, { recursive: true });
  const dir = mkdtempSync(join(tmpBase, prefix));
  const home = join(dir, "home");
  mkdirSync(join(home, ".sentropic"), { recursive: true });
  mkdirSync(join(home, ".config"), { recursive: true });
  return { dir, home };
}

async function invokeCli(argv, home, { input = undefined, envExtra = {}, cwd = undefined } = {}) {
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"),
    ...envExtra,
  };
  const child = spawn(process.execPath, [stpBin, ...argv], { env, cwd: cwd ?? home });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  if (input !== undefined) child.stdin.write(input);
  child.stdin.end();
  const [code] = await once(child, "close");
  return { status: code, stdout: out, stderr: err };
}

async function startFakeGateway({ home, answer = "mesh answer", empty = false, delayMs = 0 } = {}) {
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  const { createLlmMesh, createProviderRegistry, MuseAdapter, InMemoryRoutePlanner } = mesh;
  const runtime = createLlmMesh({
    registry: createProviderRegistry([
      new MuseAdapter({
        client: {
          async generate() {
            if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
            return {
              id: "msg_test",
              providerId: "muse",
              modelId: "muse-ember-1.0",
              text: answer,
              toolCalls: [],
              reasoning: [],
              warnings: [],
              finishReason: "stop",
              usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
            };
          },
          async *stream() {},
        },
      }),
    ]),
  });
  const accounts = empty ? [] : [{
    accountRef: "synthetic-muse",
    diagnosticAccountRef: "acct_muse",
    ownerScopeRef: "cli:test-owner",
    targetProviderId: "muse",
    transportProviderId: "muse",
    supportedModelIds: ["muse-ember-1.0"],
    enrollmentCompletedAt: "2026-11-15T00:00:00.000Z",
    readiness: "ready",
    revision: "r1",
  }];
  const planner = new InMemoryRoutePlanner({
    directory: {
      async listEligible() { return accounts; },
      async prepareAttempt({ target }) {
        const auth = { material: { type: "account-transport", provider: "muse", accessToken: "synthetic" }, descriptor: { sourceType: "account-transport", accountProviderId: "muse" } };
        const withRoute = (req) => ({ ...req, providerId: target.providerId, modelId: target.modelId, auth });
        return {
          attemptRef: "attempt-synthetic",
          generate: (req) => runtime.generate(withRoute(req)),
          stream: (req) => runtime.stream(withRoute(req)),
          async recordOutcome() {},
          async markCommitted() {},
          async complete() {},
          async releaseCancelled() {},
        };
      },
    },
  });
  const app = await createLocalGatewayApp({ routePlanner: planner, claudeClient: {}, ownerScopeRef: "cli:test-owner" });
  let lastTurn = null;
  const wrappedFetch = async (request, env) => {
    try {
      const url = new URL(request.url);
      if (url.pathname === "/v1/messages" && request.method === "POST") {
        const text = await request.clone().text();
        lastTurn = JSON.parse(text);
      }
    } catch {}
    return app.fetch(request, env);
  };
  const server = await new Promise((resolveServer, reject) => {
    const srv = serve({ fetch: wrappedFetch, port: 0, hostname: "127.0.0.1" }, () => resolveServer(srv));
    srv.once("error", reject);
  });
  const address = server.address();
  const port = address.port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const pid = process.pid;
  return { server, baseUrl, pid, lastTurn: () => lastTurn, app, stop: async () => new Promise((res) => server.close(() => res())) };
}

test("stp-first-question-on-running-mesh", async (t) => {
  const { dir, home } = makeTempHome("stp-a1-happy-");
  t.after(() => { rmSync(dir, { recursive: true, force: true }); resetSessions(); resetSessionLedger(); });
  const gw = await startFakeGateway({ home, answer: "mesh answer" });
  t.after(async () => { await gw.stop(); });
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: gw.pid }));
  const { status, stdout, stderr } = await invokeCli(["-p", "Explain the difference between a branch and a worktree"], home);
  assert.equal(status, 0, `stderr: ${stderr}`);
  assert.equal(stdout.trim(), "mesh answer");
  assert.equal(stderr, "");
  const turn = gw.lastTurn();
  assert.ok(turn, "gateway must receive one turn");
  assert.equal(turn.stream, false);
  assert.equal(turn.max_tokens, 1024);
  assert.equal(turn.model, "muse-ember-1.0");
  assert.deepEqual(turn.messages, [{ role: "user", content: "Explain the difference between a branch and a worktree" }]);
  assert.doesNotMatch(stdout + stderr, /gw-v2-/);

  // sentropic alias shares the same bin and must behave identically.
  const second = await invokeCli(["-p", "ping"], home);
  assert.equal(second.status, 0);
  assert.equal(second.stdout.trim(), "mesh answer");
});

test("stopped daemon exits 1 with h2a llm-mesh start hint and no prompt sent", async (t) => {
  const { dir, home } = makeTempHome("stp-a1-stopped-");
  t.after(() => { rmSync(dir, { recursive: true, force: true }); resetSessions(); resetSessionLedger(); });
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: "http://127.0.0.1:1", pid: 999999 }));
  const { status, stdout, stderr } = await invokeCli(["-p", "hello"], home);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /h2a llm-mesh start/);
  assert.doesNotMatch(stdout + stderr, /gw-v2-/);
});

test("stale daemon (pid mismatch) exits 1 with h2a llm-mesh start", async (t) => {
  const { dir, home } = makeTempHome("stp-a1-stale-");
  t.after(() => { rmSync(dir, { recursive: true, force: true }); resetSessions(); resetSessionLedger(); });
  const gw = await startFakeGateway({ home, answer: "mesh answer" });
  t.after(async () => { await gw.stop(); });
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: 999999 }));
  const { status, stderr } = await invokeCli(["-p", "hello"], home);
  assert.equal(status, 1);
  assert.match(stderr, /h2a llm-mesh start/);
  assert.doesNotMatch(stderr, /gw-v2-/);
});

test("missing h2a metadata exits 1 with h2a llm-mesh start and no network leak", async (t) => {
  const { dir, home } = makeTempHome("stp-a1-missing-");
  t.after(() => { rmSync(dir, { recursive: true, force: true }); resetSessions(); resetSessionLedger(); });
  const { status, stdout, stderr } = await invokeCli(["-p", "hello"], home);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /h2a llm-mesh start/);
  assert.match(stderr, /gateway/i);
});

test("empty models exits 1 with enrollment guidance before any turn", async (t) => {
  const { dir, home } = makeTempHome("stp-a1-empty-");
  t.after(() => { rmSync(dir, { recursive: true, force: true }); resetSessions(); resetSessionLedger(); });
  const gw = await startFakeGateway({ home, empty: true });
  t.after(async () => { await gw.stop(); });
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: gw.pid }));
  const { status, stdout, stderr } = await invokeCli(["-p", "hello"], home);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /enroll|no models/i);
  assert.match(stderr, /h2a llm-mesh start/);
  assert.equal(gw.lastTurn(), null);
  assert.doesNotMatch(stderr, /gw-v2-/);
});

test("refusal (unknown model) exits 1 without silent substitution", async (t) => {
  const { dir, home } = makeTempHome("stp-a1-refuse-");
  t.after(() => { rmSync(dir, { recursive: true, force: true }); resetSessions(); resetSessionLedger(); });
  const gw = await startFakeGateway({ home, answer: "mesh answer" });
  t.after(async () => { await gw.stop(); });
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: gw.pid }));
  const { status, stdout, stderr } = await invokeCli(["-p", "hello", "--model", "unknown-model-xyz"], home);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /unknown model|refus|not_found|not found/i);
  assert.match(stderr, /unknown-model-xyz/);
  assert.doesNotMatch(stderr, /gw-v2-/);
});

test("secrets never leak on error surfaces", async (t) => {
  const { dir, home } = makeTempHome("stp-a1-redact-");
  t.after(() => { rmSync(dir, { recursive: true, force: true }); resetSessions(); resetSessionLedger(); });
  const gw = await startFakeGateway({ home, empty: true });
  t.after(async () => { await gw.stop(); });
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: gw.pid }));
  const { status, stderr } = await invokeCli(["-p", "hello"], home);
  assert.equal(status, 1);
  assert.match(stderr, /enroll|no models/i);
  assert.doesNotMatch(stderr, /gw-v2-|x-api-key|Authorization/i);
});

test("Ctrl-C aborts the turn with exit 130", { timeout: 20000 }, async (t) => {
  const { dir, home } = makeTempHome("stp-a1-abort-");
  t.after(() => { rmSync(dir, { recursive: true, force: true }); resetSessions(); resetSessionLedger(); });
  const gw = await startFakeGateway({ home, answer: "mesh answer", delayMs: 4000 });
  t.after(async () => { await gw.stop(); });
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: gw.pid }));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
  const child = spawn(process.execPath, [stpBin, "-p", "slow question"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  const closed = once(child, "close");
  setTimeout(() => { try { child.kill("SIGINT"); } catch {} }, 300);
  const [code, signal] = await closed;
  assert.equal(out, "");
  assert.equal(code, 130, `code ${code} signal ${signal} stderr ${err}`);
  assert.doesNotMatch(out + err, /gw-v2-/);
});

test("dispatch and help stay on the umbrella path", async (t) => {
  const { dir, home } = makeTempHome("stp-a1-help-");
  t.after(() => { rmSync(dir, { recursive: true, force: true }); resetSessions(); resetSessionLedger(); });
  for (const argv of [["--help"], ["-h"]]) {
    const { status, stdout } = await invokeCli(argv, home);
    assert.equal(status, 0, argv.join(" "));
    assert.match(stdout, /Usage:/);
  }
  for (const argv of [["--version"], ["-v"]]) {
    const { status, stdout } = await invokeCli(argv, home);
    assert.equal(status, 0, argv.join(" "));
    assert.match(stdout, /stp 0\.6\.0/);
  }
  const unknown = await invokeCli(["hello world"], home);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown subcommand/i);
  const empty = await invokeCli(["-p", ""], home);
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /empty|requires/i);
});
