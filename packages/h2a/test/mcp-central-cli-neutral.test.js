// Host-neutral central attachment tests (CLI-neutral build, Option A + B1/B2/B5).
// Verifies:
// 1. diagnoseBridgeCentralAttachment applies one rule across SUPPORTED_CENTRAL_HOSTS:
//    claude via CLAUDE_CODE_SESSION_ID; any supported host via valid readNativeLaunchPresence binding.
// 2. parseCentralAttachment enforces the same rule server-side while keeping agy lazy ephemeral intact.
// 3. Isolated central E2E (temp H2A_ROOT + XDG_RUNTIME_DIR under .qual-tmp, read-only 0555 store
//    view on the shim side): vibe and muse shims attach alongside claude, h2a_send round-trips
//    between all three, h2a_run executes via a stub executor, and h2a_conductor_claim stays refused.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { SUPPORTED_CENTRAL_HOSTS } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-qualification";
import { diagnoseBridgeCentralAttachment } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-policy";
import { captureCentralAttachment, parseCentralAttachment } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-context";
import { startCentralMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";
import { bridgeCentralMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-client";
import { qualificationRoot, qualifiedEnvironment } from "./helpers/qual-env.js";

const UUID = {
  codex: "11111111-1111-4111-8111-111111111111",
  agy: "22222222-2222-4222-8222-222222222222",
  muse: "33333333-3333-4333-8333-333333333333",
  vibe: "44444444-4444-4444-8444-444444444444"
};

function bindingEnv(host, id = UUID[host]) {
  return {
    H2A_NATIVE_PRESENCE_NAME: `${host}-fixture`,
    H2A_NATIVE_PRESENCE_BINDING: `${host}:${id}`,
    H2A_NATIVE_PTY_SESSION: `h2a-${host}-fixture`
  };
}

function resumeEnv(host, resumeId = `conv-${host}`) {
  return {
    H2A_NATIVE_PRESENCE_NAME: `${host}-fixture`,
    H2A_NATIVE_PRESENCE_BINDING: `${host}:resume:${resumeId}`,
    H2A_NATIVE_PTY_SESSION: `h2a-${host}-fixture`
  };
}

function nativeIdentityEnv(host) {
  return host === "claude" ? { CLAUDE_CODE_SESSION_ID: "claude-fixture-session" } : bindingEnv(host);
}

function makeFixture() {
  mkdirSync(qualificationRoot, { recursive: true });
  const dir = mkdtempSync(join(qualificationRoot, "cli-neutral-"));
  const qualEnv = qualifiedEnvironment(dir);
  const root = join(dir, "state");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true, mode: 0o700 });
  const runtimeBase = qualEnv.XDG_RUNTIME_DIR;
  const env = { ...qualEnv, H2A_ROOT: root, H2A_MCP_CENTRAL: "1", LANG: "C.UTF-8" };
  return {
    dir,
    root: realpathSync(root),
    repo: realpathSync(repo),
    runtimeBase,
    env,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function fabricateMarker(runtimeBase, root, overrides = {}) {
  const parent = join(runtimeBase, "h2a-mcp-central");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(parent, "marker.json"),
    JSON.stringify({
      endpoint: "http://127.0.0.1:9/mcp",
      generation: "gen-fixture",
      pid: process.pid,
      startedAt: new Date().toISOString(),
      token: "fixture-token",
      protocol: 2,
      root,
      ...overrides
    }),
    { mode: 0o600 }
  );
}

test("diagnoseBridgeCentralAttachment admits every supported host under one host-neutral rule", () => {
  const f = makeFixture();
  try {
    fabricateMarker(f.runtimeBase, f.root);
    for (const host of SUPPORTED_CENTRAL_HOSTS) {
      const flags = { host, "runtime-base": f.runtimeBase };
      const env = { ...f.env, ...nativeIdentityEnv(host) };
      const result = diagnoseBridgeCentralAttachment(flags, env);
      assert.equal(result.admitted, true, `${host} should be admitted: ${JSON.stringify(result)}`);
      if (host !== "claude") {
        const resumeResult = diagnoseBridgeCentralAttachment(flags, { ...f.env, ...resumeEnv(host) });
        assert.equal(resumeResult.admitted, true, `${host} resume binding should be admitted: ${JSON.stringify(resumeResult)}`);
      }
    }
  } finally {
    f.cleanup();
  }
});

test("diagnoseBridgeCentralAttachment refuses missing/malformed bindings, unsupported hosts, --instance, disabled central, and bad markers", () => {
  const f = makeFixture();
  try {
    fabricateMarker(f.runtimeBase, f.root);
    // Missing identity on every supported host.
    for (const host of SUPPORTED_CENTRAL_HOSTS) {
      const flags = { host, "runtime-base": f.runtimeBase };
      const res = diagnoseBridgeCentralAttachment(flags, { ...f.env });
      assert.equal(res.admitted, false, `${host} without identity must be refused`);
      assert.equal(res.condition, 2, `${host} without identity must fail condition 2`);
    }
    // Malformed bindings on non-claude hosts.
    for (const host of ["codex", "agy", "muse", "vibe"]) {
      const flags = { host, "runtime-base": f.runtimeBase };
      const other = host === "vibe" ? "muse" : "vibe";
      const badCases = [
        ["wrong host prefix", { ...bindingEnv(host), H2A_NATIVE_PRESENCE_BINDING: `${other}:${UUID[host]}` }],
        ["non-v4 uuid", { ...bindingEnv(host), H2A_NATIVE_PRESENCE_BINDING: `${host}:not-a-uuid` }],
        ["empty resume id", { ...bindingEnv(host), H2A_NATIVE_PRESENCE_BINDING: `${host}:resume:   ` }],
        ["control char in resume id", { ...bindingEnv(host), H2A_NATIVE_PRESENCE_BINDING: `${host}:resume:bad\nid` }],
        ["missing presence name", { ...bindingEnv(host), H2A_NATIVE_PRESENCE_NAME: "" }],
        ["non-h2a pty session", { ...bindingEnv(host), H2A_NATIVE_PTY_SESSION: "tmux-123" }],
        ["missing pty session", { ...bindingEnv(host), H2A_NATIVE_PTY_SESSION: undefined }]
      ];
      for (const [label, bad] of badCases) {
        const res = diagnoseBridgeCentralAttachment(flags, { ...f.env, ...bad });
        assert.equal(res.admitted, false, `${host} (${label}) must be refused`);
        assert.equal(res.condition, 2, `${host} (${label}) must fail condition 2`);
      }
    }
    // Unsupported host & --instance & H2A_MCP_CENTRAL=0 & bad marker.
    assert.equal(diagnoseBridgeCentralAttachment({ host: "hermes", "runtime-base": f.runtimeBase }, { ...f.env, ...bindingEnv("vibe") }).condition, 1);
    assert.equal(diagnoseBridgeCentralAttachment({ host: "vibe", instance: "sidecar", "runtime-base": f.runtimeBase }, { ...f.env, ...bindingEnv("vibe") }).condition, 1);
    assert.equal(diagnoseBridgeCentralAttachment({ host: "vibe", "runtime-base": f.runtimeBase }, { ...f.env, ...bindingEnv("vibe"), H2A_MCP_CENTRAL: "0" }).condition, 3);
    assert.equal(diagnoseBridgeCentralAttachment({ host: "vibe", "runtime-base": join(f.dir, "missing-rt") }, { ...f.env, ...bindingEnv("vibe") }).condition, 4);
    const badBase = join(f.dir, "bad-rt");
    fabricateMarker(badBase, f.root, { protocol: 1 });
    assert.equal(diagnoseBridgeCentralAttachment({ host: "muse", "runtime-base": badBase }, { ...f.env, ...bindingEnv("muse") }).condition, 4);
  } finally {
    f.cleanup();
  }
});

test("parseCentralAttachment enforces the same host-neutral identity rule and keeps agy lazy ephemeral", () => {
  const encode = obj => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  for (const host of SUPPORTED_CENTRAL_HOSTS) {
    const ok = captureCentralAttachment("/abs/root", `/repo/${host}`, { host }, nativeIdentityEnv(host));
    const parsed = parseCentralAttachment(encode(ok), "/abs/root");
    assert.equal(parsed.host, host);

    const missing = captureCentralAttachment("/abs/root", `/repo/${host}`, { host }, {});
    assert.throws(() => parseCentralAttachment(encode(missing), "/abs/root"), /native|binding/);

    if (host !== "claude") {
      const bad = captureCentralAttachment("/abs/root", `/repo/${host}`, { host }, {
        ...bindingEnv(host),
        H2A_NATIVE_PRESENCE_BINDING: `${host}:not-a-uuid`
      });
      assert.throws(() => parseCentralAttachment(encode(bad), "/abs/root"), /native|binding/);
    }
  }
  // Agy ephemeral lazy path (no presence env, auto-open set) stays admitted.
  const lazyAgy = captureCentralAttachment("/abs/root", "/repo/agy", { host: "agy", "auto-open": "true" }, { H2A_MCP_LAZY: "1" });
  assert.equal(lazyAgy.lazy, true);
  assert.equal(parseCentralAttachment(encode(lazyAgy), "/abs/root").lazy, true);

  // A forged lazy agy carrying presence env is rejected.
  const forgedLazy = { ...lazyAgy, env: { ...lazyAgy.env, ...bindingEnv("agy") } };
  assert.throws(() => parseCentralAttachment(encode(forgedLazy), "/abs/root"), /lazy|presence|binding/);

  // Non-agy lazy without binding is rejected.
  const lazyVibe = captureCentralAttachment("/abs/root", "/repo/vibe", { host: "vibe", "auto-open": "true" }, { H2A_MCP_LAZY: "1" });
  assert.throws(() => parseCentralAttachment(encode(lazyVibe), "/abs/root"), /native|binding/);
});

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freeEndpoint() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return `http://127.0.0.1:${port}/mcp`;
}

function rpcChannel(input, output) {
  const pending = new Map();
  let nextId = 0;
  const reader = createInterface({ input: output });
  reader.on("line", line => {
    const frame = JSON.parse(line);
    const handler = pending.get(frame.id);
    if (handler) { pending.delete(frame.id); handler(frame); }
  });
  return {
    call(method, params, timeout = 15_000) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC ${method} timed out`)); }, timeout);
        pending.set(id, frame => { clearTimeout(timer); resolve(frame); });
        input.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
      });
    },
    close() { reader.close(); input.end(); }
  };
}

function connectShim(f, url, host, workspace, env) {
  const input = new PassThrough();
  const output = new PassThrough();
  const controller = new AbortController();
  const channel = rpcChannel(input, output);
  const running = bridgeCentralMcpStdio({
    endpoint: url,
    runtimeBase: f.runtimeBase,
    stdin: input,
    stdout: output,
    signal: controller.signal,
    workspaceRoot: workspace,
    attachment: captureCentralAttachment(f.root, workspace, { host, "auto-open": "true" }, env)
  });
  return { ...channel, async close() { controller.abort(); channel.close(); await running; output.end(); } };
}

async function waitReady(channel) {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    const response = await channel.call("tools/call", { name: "h2a_identity_status", arguments: {} });
    if (!response.error) {
      const status = JSON.parse(response.result.content[0].text);
      if (status.state === "identity_ready") return status;
      if (status.state === "identity_failed") throw new Error(JSON.stringify(status));
    }
    await delay(100);
  }
  throw new Error("identity never became ready");
}

test("shim admission succeeds against a chmod 0555 read-only store directory", () => {
  const f = makeFixture();
  const roStore = join(f.dir, "ro-store");
  mkdirSync(roStore, { recursive: true, mode: 0o755 });
  const roRoot = realpathSync(roStore);
  fabricateMarker(f.runtimeBase, roRoot);
  chmodSync(roStore, 0o555);
  try {
    for (const host of ["vibe", "muse", "claude"]) {
      const env = { ...f.env, H2A_ROOT: roRoot, ...nativeIdentityEnv(host) };
      const res = diagnoseBridgeCentralAttachment({ host, "runtime-base": f.runtimeBase }, env);
      assert.equal(res.admitted, true, `${host} shim admission must succeed on 0555 store: ${JSON.stringify(res)}`);
      const attachment = captureCentralAttachment(roRoot, f.repo, { host, "auto-open": "true" }, env);
      assert.equal(attachment.host, host);
    }
  } finally {
    chmodSync(roStore, 0o755);
    f.cleanup();
  }
});

test("isolated central E2E: vibe, muse, and claude attach, h2a_send round-trips, h2a_run uses stub executor, claim stays refused", { timeout: 90_000 }, async () => {
  const f = makeFixture();
  const channels = [];
  const runCalls = [];
  let server;
  try {
    const url = await freeEndpoint();
    server = await startCentralMcpServer({
      root: f.root,
      runtimeBase: f.runtimeBase,
      env: { ...f.env, H2A_MCP_CENTRAL_ENDPOINT: url },
      runExecutor: request => {
        runCalls.push({ profile: request.profile, name: request.name, workspace: request.workspace });
        return { ok: true, workspace: request.workspace, stub: true };
      }
    });
    // Also verify shim-side admission succeeds against the live central marker.
    for (const host of ["vibe", "muse", "claude"]) {
      const diag = diagnoseBridgeCentralAttachment({ host, "runtime-base": f.runtimeBase }, { ...f.env, ...nativeIdentityEnv(host) });
      assert.equal(diag.admitted, true, `${host} diagnosed admitted against live marker`);
    }
    const hosts = [
      { host: "vibe", env: { ...bindingEnv("vibe"), H2A_SESSION_CLASS: "human" } },
      { host: "muse", env: { ...bindingEnv("muse"), H2A_SESSION_CLASS: "human" } },
      { host: "claude", env: { CLAUDE_CODE_SESSION_ID: "claude-e2e-session", H2A_SESSION_CLASS: "human" } }
    ];
    const readyMap = {};
    for (const { host, env } of hosts) {
      const ch = connectShim(f, url, host, f.repo, env);
      channels.push(ch);
      const init = await ch.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: `${host}-e2e`, version: "1" } });
      assert.ok(init.result, `${host} initialized`);
      readyMap[host] = { ch, status: await waitReady(ch) };
    }
    assert.equal(new Set(Object.values(readyMap).map(x => x.status.instance)).size, 3, "distinct identities per host");

    // h2a_send round-trip across vibe <-> muse <-> claude.
    const hops = [
      ["vibe", "muse", "hello-from-vibe"],
      ["muse", "claude", "hello-from-muse"],
      ["claude", "vibe", "hello-from-claude"]
    ];
    for (const [from, to, message] of hops) {
      const sent = await readyMap[from].ch.call("tools/call", {
        name: "h2a_send",
        arguments: { to: readyMap[to].status.instance, message }
      });
      assert.equal(sent.error, undefined, `${from}->${to} RPC error: ${JSON.stringify(sent.error)}`);
      assert.equal(sent.result.isError, false, `${from}->${to} tool error: ${JSON.stringify(sent.result)}`);
    }

    // Verify each host receives its message in inbox.
    for (const [from, to, message] of hops) {
      const inbox = await readyMap[to].ch.call("tools/call", {
        name: "h2a_inbox",
        arguments: { action: "read", instance: readyMap[to].status.instance }
      });
      assert.equal(inbox.error, undefined, `${to} inbox RPC error`);
      const text = JSON.stringify(inbox.result);
      assert.match(text, new RegExp(message), `${to} should receive ${message} from ${from}`);
    }

    // h2a_run executes via stub executor for vibe and muse.
    for (const host of ["vibe", "muse"]) {
      const run = await readyMap[host].ch.call("tools/call", {
        name: "h2a_run",
        arguments: { profile: host, name: `e2e-${host}`, workspace: f.repo, prompt: "fixture", background: true }
      });
      assert.equal(run.error, undefined, `${host} h2a_run RPC error`);
      const payload = JSON.parse(run.result.content[0].text);
      assert.equal(payload.stub, true, `${host} h2a_run used stub executor`);
      assert.equal(payload.workspace, f.repo);
    }
    assert.equal(runCalls.length, 2, "stub executor invoked for both vibe and muse");

    // #1230 unchanged: central self-claim remains refused for every host.
    for (const host of ["vibe", "muse", "claude"]) {
      const claim = await readyMap[host].ch.call("tools/call", {
        name: "h2a_conductor_claim",
        arguments: { instance: readyMap[host].status.instance, workspacePath: f.repo }
      });
      assert.match(JSON.stringify(claim), /attachment-provider-unverified/, `${host} central self-claim stays refused`);
    }
  } finally {
    await Promise.all(channels.map(ch => ch.close()));
    await server?.stop();
    f.cleanup();
  }
});
