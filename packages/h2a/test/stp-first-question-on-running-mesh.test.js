// stp-first-question-on-running-mesh: real local router with fake planner/upstream (fixtures only).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { after, afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import manifest from "../../cli/package.json" with { type: "json" };

process.env.NODE_ENV = "test";
process.env.H2A_LLM_MESH_OWNER_SCOPE = "cli:test-owner";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const bin = (name) => join(repoRoot, "packages/cli", manifest.bin[name]);
const router = makeTempHome("stp-router-");
process.env.HOME = router.home;
process.env.XDG_CONFIG_HOME = join(router.home, ".config");
after(() => rmSync(router.dir, { recursive: true, force: true }));
afterEach(() => { resetSessions(); resetSessionLedger(); });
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

function cliHome(t) {
  const { dir, home } = makeTempHome();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return home;
}

async function invokeCli(argv, home, { input = undefined, envExtra = {}, name = "stp" } = {}) {
  const env = {
    PATH: process.env.PATH, TMPDIR: home, TMP: home, TEMP: home,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"),
    ...envExtra,
  };
  const child = spawn(process.execPath, [bin(name), ...argv], { env, cwd: home });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  if (input !== undefined) child.stdin.write(input);
  child.stdin.end();
  const [code] = await once(child, "close");
  return { status: code, stdout: out, stderr: err };
}

async function startFakeGateway({ answer = "mesh answer", empty = false, onTurn } = {}) {
  const { createLlmMesh, createProviderRegistry, MuseAdapter, InMemoryRoutePlanner } = mesh;
  const runtime = createLlmMesh({
    registry: createProviderRegistry([
      new MuseAdapter({
        client: {
          async generate() {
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
  const turns = [], sessions = [], paths = [];
  const wrappedFetch = async (request, env) => {
    const { pathname } = new URL(request.url);
    paths.push(pathname);
    if (pathname === "/v1/session") sessions.push(await request.clone().json());
    if (pathname === "/v1/messages") {
      turns.push(await request.clone().json());
      if (onTurn) return onTurn(request);
    }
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
  return { server, baseUrl, pid, turns, sessions, paths, stop: async () => new Promise((res) => server.close(() => res())) };
}

test("stp-first-question-on-running-mesh", async (t) => {
  const home = cliHome(t);
  const gw = await startFakeGateway();
  t.after(async () => { await gw.stop(); });
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: gw.pid }));
  const { status, stdout, stderr } = await invokeCli(["-p", "Explain the difference between a branch and a worktree"], home);
  assert.equal(status, 0, `stderr: ${stderr}`);
  assert.equal(stdout, "mesh answer\n");
  assert.equal(stderr, "");
  assert.deepEqual(gw.paths, ["/readyz", "/v1/session", "/v1/models", "/v1/messages"]);
  const [session] = gw.sessions;
  assert.match(session.sessionId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(session, {
    sessionId: session.sessionId, clientSessionId: session.sessionId, workspaceId: realpathSync(home),
  });
  const [turn] = gw.turns;
  assert.deepEqual(Object.keys(turn).sort(), ["max_tokens", "messages", "model", "stream"]);
  assert.ok(turn, "gateway must receive one turn");
  assert.equal(turn.stream, false);
  assert.equal(turn.max_tokens, 1024);
  assert.equal(turn.model, "muse-ember-1.0");
  assert.deepEqual(turn.messages, [{ role: "user", content: "Explain the difference between a branch and a worktree" }]);
  assert.doesNotMatch(stdout + stderr, /gw-v2-/);

  // sentropic alias shares the same bin and must behave identically.
  const second = await invokeCli(["--prompt", "-"], home, { name: "sentropic", input: "ping 🐝" });
  assert.equal(gw.turns.length, 2);
  assert.equal(gw.turns[1].messages[0].content, "ping 🐝");
  assert.notEqual(gw.sessions[1].sessionId, session.sessionId);
  assert.equal(second.status, 0);
  assert.equal(second.stdout, "mesh answer\n");
});

test("stopped daemon exits 1 with h2a llm-mesh start hint and no prompt sent", async (t) => {
  const home = cliHome(t);
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: "http://127.0.0.1:1", pid: 999999 }));
  const { status, stdout, stderr } = await invokeCli(["-p", "hello"], home);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /h2a llm-mesh start/);
  assert.doesNotMatch(stdout + stderr, /gw-v2-/);
});

test("stale daemon (pid mismatch) exits 1 with h2a llm-mesh start", async (t) => {
  const home = cliHome(t);
  const gw = await startFakeGateway();
  t.after(async () => { await gw.stop(); });
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: 999999 }));
  const { status, stderr } = await invokeCli(["-p", "hello"], home);
  assert.equal(status, 1);
  assert.deepEqual(gw.paths, ["/readyz"]);
  assert.match(stderr, /h2a llm-mesh start/);
  assert.doesNotMatch(stderr, /gw-v2-/);
});

test("missing h2a metadata exits 1 with h2a llm-mesh start and no network leak", async (t) => {
  const home = cliHome(t);
  const { status, stdout, stderr } = await invokeCli(["-p", "hello"], home);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /h2a llm-mesh start/);
  assert.match(stderr, /gateway/i);
});

test("empty models exits 1 with enrollment guidance before any turn", async (t) => {
  const home = cliHome(t);
  const gw = await startFakeGateway({ empty: true });
  t.after(async () => { await gw.stop(); });
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: gw.pid }));
  const { status, stdout, stderr } = await invokeCli(["-p", "hello"], home);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /enroll|no models/i);
  assert.match(stderr, /h2a llm-mesh start/);
  assert.deepEqual(gw.turns, []);
  assert.doesNotMatch(stderr, /gw-v2-/);
});

test("refusal (unknown model) exits 1 without silent substitution", async (t) => {
  const home = cliHome(t);
  const gw = await startFakeGateway();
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
  const home = cliHome(t);
  const gw = await startFakeGateway({
    onTurn: (req) => Response.json({
      error: { message: "Authorization: Bearer private-upstream " + req.headers.get("x-api-key") },
    }, { status: 403 }),
  });
  t.after(async () => { await gw.stop(); });
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: gw.pid }));
  const { status, stderr } = await invokeCli(["-p", "hello"], home);
  assert.equal(status, 1);
  assert.match(stderr, /refused/i);
  assert.doesNotMatch(stderr, /private-upstream|gw-v2-|x-api-key|Authorization/i);
});

test("Ctrl-C aborts the turn with exit 130", { timeout: 20000 }, async (t) => {
  const home = cliHome(t);
  let child;
  const gw = await startFakeGateway({
    onTurn: () => {
      const body = new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"content":')); },
      });
      setImmediate(() => child.kill("SIGINT"));
      return new Response(body);
    },
  });
  t.after(async () => { await gw.stop(); });
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: gw.pid }));
  const env = { HOME: home, TMPDIR: home, TMP: home, TEMP: home };
  child = spawn(process.execPath, [bin("stp"), "-p", "slow question"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  const closed = once(child, "close");
  t.after(() => child.kill());
  const [code, signal] = await closed;
  assert.equal(out, "");
  assert.equal(code, 130, `code ${code} signal ${signal} stderr ${err}`);
  assert.doesNotMatch(out + err, /gw-v2-/);
});

test("dispatch and help stay on the umbrella path", async (t) => {
  const home = cliHome(t);
  for (const argv of [["--help"], ["-h"]]) {
    const { status, stdout } = await invokeCli(argv, home);
    assert.equal(status, 0, argv.join(" "));
    assert.match(stdout, /Usage:/);
    assert.match(stdout, /-p .*--model/);
  }
  for (const argv of [["--version"], ["-v"]]) {
    const { status, stdout } = await invokeCli(argv, home);
    assert.equal(status, 0, argv.join(" "));
    assert.ok(stdout.includes("stp " + manifest.version));
  }
  const unknown = await invokeCli(["hello world"], home);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown subcommand/i);
  const empty = await invokeCli(["-p", ""], home);
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /empty|requires/i);
});

test("model precedence is flag, environment, config, then authenticated catalog", async (t) => {
  const home = cliHome(t);
  const gw = await startFakeGateway();
  t.after(gw.stop);
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: gw.pid }));
  const dir = join(home, ".config", "sentropic", "stp");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ defaultModel: "configured" }));
  for (const [flags, STP_MODEL, expected] of [
    [["--model", "explicit"], "environment", "explicit"],
    [[], "environment", "environment"],
    [[], "  ", "configured"],
  ]) {
    const result = await invokeCli([...flags, "--prompt=literal"], home, { envExtra: { STP_MODEL } });
    assert.equal(gw.turns.at(-1)?.model, expected);
    assert.equal(result.status, 1, "unknown model must fail without substitution");
  }
  assert.ok(!gw.paths.includes("/v1/models"));
  assert.equal(gw.turns.length, 3);
});

test("invalid syntax and oversized input fail before contacting the gateway", async (t) => {
  const home = cliHome(t);
  for (const [argv, input] of [
    [["-p", "--help"]], [["--model= ", "-p", "hi"]], [["-p", "a", "--prompt=b"]],
    [["-p", "-"], " ".repeat(10)], [["-p", "-"], "é".repeat(32769)],
  ]) {
    const result = await invokeCli(argv, home, { input });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /llm-mesh/);
  }
});

test("require loopback metadata, strict readiness and 201, never follow redirects", async (t) => {
  const { runCli } = await import("../../cli/src/index.mjs");
  const home = cliHome(t);
  const base = "http://127.0.0.1:12345";
  for (const [baseUrl, pid, ready, status, expected] of [
    ["https://example.invalid", "42", true, 201, []],
    ["http://user:secret@localhost", "42", true, 201, []],
    [base + "?secret", "42", true, 201, []],
    [base, "42junk", true, 201, ["/readyz"]],
    [base, "42", false, 201, ["/readyz"]],
    [base, "42", true, 302, ["/readyz", "/v1/session"]],
    [base, "42", true, 200, ["/readyz", "/v1/session"]],
  ]) {
    writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl, pid: 42 }));
    const calls = [], errors = [];
    const fetchImpl = async (url, opts) => {
      calls.push([new URL(url).pathname, opts.redirect]);
      if (calls.length === 1) return Response.json({ ready }, { headers: { "x-h2a-gateway-pid": pid } });
      return Response.json({ gatewayToken: "secret" }, { status });
    };
    const result = await runCli(["-p", "private"], null, {
      env: { HOME: home }, fetchImpl, log: assert.fail, error: (m) => errors.push(m),
    });
    assert.equal(result, 1);
    assert.deepEqual(calls.map(([path]) => path), expected);
    assert.ok(calls.every(([, redirect]) => ["error", "manual"].includes(redirect)));
    assert.doesNotMatch(errors.join(""), /secret|private/);
  }
});

test("refused, malformed, oversized or incomplete answers never print partial text", async (t) => {
  const home = cliHome(t);
  const content = [{ type: "text", text: "partial" }];
  const replies = [
    { content }, { content, stop_reason: "refusal" }, { content, stop_reason: "max_tokens" },
    { content: [...content, { type: "tool_use" }], stop_reason: "end_turn" },
    { content: [{ type: "text", text: "x".repeat(2 ** 20) }], stop_reason: "end_turn" },
  ];
  const gw = await startFakeGateway({
    onTurn: () => Response.json({ type: "message", role: "assistant", ...replies.shift() }),
  });
  t.after(gw.stop);
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: gw.pid }));
  for (const reply of [...replies]) {
    const result = await invokeCli(["-p", "hi"], home);
    assert.equal(result.status, 1, String(reply.stop_reason));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /refus|invalid|incomplete|large|limit/i);
  }
});

test("only the newly minted key authenticates discovery and the single turn", async (t) => {
  const { runCli } = await import("../../cli/src/index.mjs");
  const home = cliHome(t);
  const metadata = { baseUrl: "http://localhost:3100/", pid: 37, gatewayToken: "stale" };
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify(metadata));
  const key = "synthetic-mint";
  const calls = [], stdout = [], stderr = [];
  const result = await runCli(["-p", "question"], null, {
    env: { HOME: home, ANTHROPIC_API_KEY: "unused" },
    stdin: { isTTY: false },
    log: (line) => stdout.push(line), error: (line) => stderr.push(line),
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      calls.push([url, init.method, init.headers["x-api-key"], init.headers.authorization]);
      if (path === "/readyz") return Response.json({ ready: true }, { headers: { "x-h2a-gateway-pid": "37" } });
      if (path === "/v1/session") return Response.json({ gatewayToken: key }, { status: 201 });
      if (path === "/v1/models") return Response.json({ data: [null, {}, { id: " " }, { id: "chosen" }] });
      assert.equal(JSON.parse(init.body).model, "chosen");
      return Response.json({
        type: "message", role: "assistant", stop_reason: "end_turn",
        content: [{ type: "text", text: "\x1b[31mHi " }, { type: "text", text: key }],
      });
    },
  });
  assert.deepEqual(calls, [
    ["http://127.0.0.1:3100/readyz", "GET", undefined, undefined],
    ["http://127.0.0.1:3100/v1/session", "POST", undefined, undefined],
    ["http://127.0.0.1:3100/v1/models", "GET", key, undefined],
    ["http://127.0.0.1:3100/v1/messages", "POST", key, undefined],
  ]);
  assert.equal(result, 0);
  assert.deepEqual(stdout, ["Hi [REDACTED]"]);
  assert.deepEqual(stderr, []);
});

test("second-turn-pipe-safe", { timeout: 20000 }, async (t) => {
  const home = cliHome(t);
  const gw = await startFakeGateway();
  t.after(gw.stop);
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: gw.pid }));
  const input = "first 🐝\r\n\nsecond\n/clear\nthird\n/exit\nignored\n";
  const bare = await invokeCli([], home, { input });
  assert.equal(bare.status, 0);
  assert.match(bare.stdout, /Usage:/);
  assert.deepEqual(gw.paths, []);

  const chat = await invokeCli(["chat"], home, { input });
  assert.equal(chat.status, 0, chat.stderr);
  assert.equal(chat.stderr, "");
  assert.equal(chat.stdout, "mesh answer\n".repeat(3));
  const first = { role: "user", content: "first 🐝" };
  assert.deepEqual(gw.turns.map(({ messages }) => messages), [
    [first],
    [first, { role: "assistant", content: "mesh answer" }, { role: "user", content: "second" }],
    [{ role: "user", content: "third" }],
  ]);
  const [a, b, c] = gw.sessions;
  assert.equal(a.clientSessionId, b.clientSessionId);
  assert.notEqual(a.clientSessionId, c.clientSessionId);
});

test("bare terminal Ctrl-C cancels an unfinished reply and returns to chat", {
  skip: process.platform !== "linux", timeout: 15000,
}, async (t) => {
  const home = cliHome(t);
  let terminal, requests = 0;
  const gw = await startFakeGateway({
    onTurn() {
      if (++requests === 1) {
        setImmediate(() => terminal.stdin.write("\x03"));
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('{"content":"unfinished')); },
        }));
      }
      return Response.json({
        type: "message", role: "assistant", stop_reason: "end_turn",
        content: [{ type: "text", text: "back in chat" }],
      });
    },
  });
  writeFileSync(join(home, ".sentropic", "llm-mesh-token.json"), JSON.stringify({ baseUrl: gw.baseUrl, pid: gw.pid }));
  // util-linux script gives the bin a controlling terminal without a native addon.
  terminal = spawn("script", ["-qefc", 'exec "$NODE" "$BIN"', "/dev/null"], {
    cwd: home, env: {
      HOME: home, TMPDIR: home, TMP: home, TEMP: home, PATH: process.env.PATH,
      SHELL: "/bin/sh", NODE: process.execPath, BIN: bin("stp"), TERM: "xterm",
    },
  });
  t.after(async () => {
    if (terminal.exitCode === null) terminal.kill();
    gw.server.closeAllConnections();
    await gw.stop();
  });
  let output = "", prompts = 0;
  const inputs = ["slow\r", "again\r", "/exit\r"];
  terminal.stdout.on("data", (data) => {
    output += data;
    if (prompts < inputs.length && output.split("stp> ").length - 1 > prompts) {
      terminal.stdin.write(inputs[prompts++]);
    }
  });
  const [code] = await once(terminal, "close");
  assert.equal(code, 0, output);
  assert.match(output, /Cancelled.*back in chat/s);
  assert.doesNotMatch(output, /unfinished|gw-v2-|invalid JSON/);
  assert.deepEqual(gw.turns.map((turn) => turn.messages), [
    [{ role: "user", content: "slow" }],
    [{ role: "user", content: "again" }],
  ]);
});

test("piped chat reads fragmented UTF-8 before EOF and drops a late cancelled answer", { timeout: 5000 }, async () => {
  const { runCli } = await import("../../cli/src/index.mjs");
  const stdin = new PassThrough();
  const calls = [], out = [], err = [];
  const before = ["SIGINT", "SIGTERM"].map((name) => process.listenerCount(name));
  const task = runCli(["chat", "--model", "fake"], null, {
    stdin, log: (m) => out.push(m), error: (m) => err.push(m),
    async turn(input) {
      calls.push(input);
      if (calls.length === 1) {
        stdin.end("stop\n-");
        return "hello";
      }
      if (calls.length === 2) {
        process.emit("SIGINT", "SIGINT");
        return "too late";
      }
      return "done";
    },
  });
  const bytes = Buffer.from("/help\nhi 🐝\n");
  stdin.write(bytes.subarray(0, -3));
  stdin.write(bytes.subarray(-3));
  assert.equal(await task, 0);
  assert.deepEqual(out, ["hello", "done"]);
  assert.match(err.join(" "), /\/clear.*\/exit.*Cancelled/);
  assert.deepEqual(calls.map(({ prompt, model, signal }) => [prompt, model, signal.aborted]), [
    ["hi 🐝", "fake", false], ["stop", "fake", true], ["-", "fake", false],
  ]);
  assert.deepEqual(calls[2].history, [
    { role: "user", content: "hi 🐝" }, { role: "assistant", content: "hello" },
  ]);
  assert.deepEqual(["SIGINT", "SIGTERM"].map((name) => process.listenerCount(name)), before);
});

test("chat rejects invalid options and oversized lines before the turn port", async () => {
  const { runCli } = await import("../../cli/src/index.mjs");
  for (const args of [["-p", "question"], ["--model", " "], ["unknown"], []]) {
    const err = [], calls = [];
    const status = await runCli(["chat", ...args], null, {
      stdin: Readable.from([Buffer.from("é".repeat(32769))]),
      turn: (input) => calls.push(input), log: assert.fail, error: (m) => err.push(m),
    });
    assert.equal(status, 1);
    assert.deepEqual(calls, []);
    assert.match(err.join(""), args.length ? /stp chat/ : /64 KiB/);
  }
});

test("chat rejects malformed UTF-8 and bounds an open pipe without waiting for EOF", { timeout: 5000 }, async () => {
  const { runCli } = await import("../../cli/src/index.mjs");
  for (const bytes of [Buffer.from([0xc2, 10]), Buffer.alloc(65537, 65)]) {
    const stdin = new PassThrough();
    const errors = [], calls = [];
    stdin.write(bytes);
    const code = await runCli(["chat"], null, {
      stdin, turn: (input) => calls.push(input), log: assert.fail, error: (m) => errors.push(m),
    });
    assert.equal(code, 1);
    assert.equal(errors.length, 1);
    assert.deepEqual(calls, []);
  }
});

test("external cancellation while waiting for a line closes chat", { timeout: 5000 }, async () => {
  const { runCli } = await import("../../cli/src/index.mjs");
  const stdin = new PassThrough();
  const controller = new AbortController();
  const task = runCli(["chat"], null, {
    stdin, signal: controller.signal, log: assert.fail, error: assert.fail, turn: assert.fail,
  });
  setImmediate(() => controller.abort());
  assert.equal(await task, 130);
  assert.equal(stdin.destroyed, true);
});
