// Remote V6 increment 14 (Plugin): `/h2a:rc` is the `rc` skill of the `h2a`
// plugin in both Claude Code and Codex, and both reach the same request-only
// MCP tool `h2a_remote_rc`. The tool never approves: only the human does, on a
// trusted local prompt (increment 16), and without a verified workspace
// binding (increment 13, site source-gap W) every request pauses locally.
// Every store, HOME and XDG dir is a fixture under the temp root; no live
// state, no network, nothing written into the checkout.

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import {
  H2A_CLI_MCP_TOOL_NAMES,
  H2A_CLI_MCP_TOOL_DESCRIPTORS,
  createMcpServer,
  createLocalStore
} from "../dist/index.js";
import { renderCliHelp } from "../dist/cli.js";
import { runMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/stdio";
import { setRemoteControlKillFlag } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import { embeddedTools } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-descriptor";

const TOOL = "h2a_remote_rc";
const COMMAND = "/h2a:rc";
const PKG = new URL("../", import.meta.url);
const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, PKG), "utf8"));
const ENV_KEYS = ["H2A_REMOTE_CONTROL", "H2A_REMOTE_OFF", "XDG_CONFIG_HOME", "HOME"];
const MALFORMED = [null, [], [{}], "approve", 1, true, { extra: 1 }];

function withServer(flag, fn) {
  const base = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "v6-14-"));
  const root = join(base, "store");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const prev = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  if (flag === undefined) delete process.env.H2A_REMOTE_CONTROL;
  else process.env.H2A_REMOTE_CONTROL = flag;
  delete process.env.H2A_REMOTE_OFF;
  process.env.HOME = join(base, "home");
  process.env.XDG_CONFIG_HOME = join(base, "config");
  const restore = () => {
    for (const key of ENV_KEYS) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
    rmSync(base, { recursive: true, force: true });
  };
  let result;
  try {
    const store = createLocalStore({ root });
    result = fn(createMcpServer({ root, store }), { root, store });
  } catch (err) {
    restore();
    throw err;
  }
  if (result instanceof Promise) return result.finally(restore);
  restore();
  return result;
}

// Host skill discovery, as both CLIs load it and as the shipped h2a skills
// (`/h2a:h2a`, `/h2a:remote`, ...) already use: the manifest `name` is the
// namespace, `skills` is the directory, and each `<dir>/SKILL.md` whose YAML
// front matter `name` equals `<dir>` is the command `/<plugin>:<name>`.
function hostCommands(manifestRel) {
  const manifest = readJson(manifestRel);
  const dir = new URL(`${manifest.skills.replace(/^\.\//, "").replace(/\/?$/, "/")}`, PKG);
  const commands = new Map();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = new URL(`${entry.name}/SKILL.md`, dir);
    if (!entry.isDirectory() || !existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
    const field = (key) => new RegExp(`^${key}: (.+)$`, "m").exec(front)?.[1].trim();
    if (field("name") !== entry.name) continue;
    commands.set(`/${manifest.name}:${entry.name}`, { description: field("description") ?? "", body: text.slice(front.length + 8) });
  }
  return commands;
}

const dispatchTargets = (body) => [...new Set([...body.matchAll(/`(h2a_[a-z_]+)`/g)].map((m) => m[1]))];

test("both hosts load the literal /h2a:rc from their on-disk plugin layout and dispatch it to h2a_remote_rc", () => {
  const pkg = readJson("package.json");
  for (const shipped of [".claude-plugin", ".codex-plugin", "skills"]) assert.ok(pkg.files.includes(shipped), `${shipped} is packed`);
  for (const manifestRel of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
    const commands = hostCommands(manifestRel);
    assert.ok(commands.has("/h2a:remote") && commands.has("/h2a:h2a"), `${manifestRel}: the rule must yield the commands h2a already ships`);
    const rc = commands.get(COMMAND);
    assert.ok(rc, `${manifestRel}: ${COMMAND} is unrecognized (have ${[...commands.keys()].join(", ")})`);
    assert.ok(rc.description.includes(COMMAND), `${manifestRel}: the description must name ${COMMAND} so the host routes it`);
    assert.deepEqual(dispatchTargets(rc.body), [TOOL], `${manifestRel}: ${COMMAND} must dispatch to ${TOOL} only`);
  }
  const shared = readJson("registry/entries.v1.json").entries.find((e) => e.id === "sentropic.h2a")
    .mcp.capabilityProfiles.find((p) => p.id === "shared-central");
  assert.ok(shared.tools.includes(TOOL), "the plugin MCP endpoint profile serves the dispatch target");
  assert.ok(readJson("registry/manifest.h2a.json").tools.some((t) => t.name === TOOL), "registry manifest lists it");
});

test("/h2a:rc skill text states the request-only contract and the narrowed host source-gap", () => {
  const text = readFileSync(new URL("skills/rc/SKILL.md", PKG), "utf8");
  assert.match(text, /^---\nname: rc\n/, "skill must be named rc");
  assert.match(text, /[Oo]nly the human approves/);
  assert.match(text, /source-gap/, "live host resolution of the slash command stays an explicit source-gap");
  assert.equal(/h2a_remote_(enrol|up|on)\b/.test(text), false, "skill must not name gated MCP tools");
  const refusalRow = text.split("\n").find((line) => line.startsWith("| `invalid-arguments`")) ?? "";
  assert.ok(refusalRow, "the answer table describes invalid-arguments");
  assert.equal(/\b(call|try|retry)\b/i.test(refusalRow), false, `a refusal row must not instruct another call: ${refusalRow}`);
});

test("both CLIs launch the same h2a MCP server, which exposes the tool once", () => {
  const serverArgs = (rel) => readJson(rel).mcpServers.h2a.args.filter((a) => !a.includes("h2a-bridge-shim"));
  for (const args of [serverArgs(".claude-plugin/registry.mcp.json"), serverArgs(".codex-plugin/registry.mcp.json")]) {
    assert.deepEqual(args.slice(0, 2), ["registry-bridge", "serve"]);
    assert.equal(args[args.indexOf("--profile") + 1], "default");
  }
  assert.equal([...H2A_CLI_MCP_TOOL_NAMES].filter((n) => n === TOOL).length, 1);
  const descriptor = H2A_CLI_MCP_TOOL_DESCRIPTORS.find((d) => d.name === TOOL);
  assert.ok(descriptor, `missing descriptor for ${TOOL}`);
  assert.deepEqual(descriptor.inputSchema, { type: "object", properties: {}, additionalProperties: false },
    "the request takes no session, flag or consent argument");
  assert.match(descriptor.description, /request-only/);
  assert.match(descriptor.description, /never approves/);
  assert.deepEqual(embeddedTools.find((d) => d.name === TOOL), descriptor, "embedded central descriptor in step");
});

test("the tool is hidden from CLI help while remote control is off", () => {
  assert.equal(renderCliHelp({ H2A_REMOTE_CONTROL: "0" }).includes(TOOL), false);
  assert.equal(renderCliHelp({}).includes(TOOL), true);
  assert.equal(renderCliHelp({ H2A_REMOTE_CONTROL: "1" }).includes(TOOL), true);
});

test("the request is refused while remote control is off, env-killed or durably killed", () => {
  withServer("0", (server) => {
    const result = server.callTool(TOOL, {});
    assert.match(String(result.error), /remote-control-disabled/);
    assert.equal(result.approved, undefined);
  });
  withServer("1", (server) => {
    process.env.H2A_REMOTE_OFF = "1";
    assert.match(String(server.callTool(TOOL, {}).error), /killed/);
  });
  withServer("1", (server, { root }) => {
    setRemoteControlKillFlag(root);
    const result = server.callTool(TOOL, {});
    assert.match(String(result.error), /killed/);
    assert.equal(result.approved, undefined);
  });
});

test("an agent cannot name a session, pass a flag, self-approve or send a malformed argument shape", () => {
  withServer("1", (server) => {
    for (const args of [{ approve: true }, { session: "n-" + "0".repeat(32) }, { consent: "yes", tty: true }, ...MALFORMED]) {
      const result = server.callTool(TOOL, args);
      assert.match(String(result.error), /invalid-arguments/, JSON.stringify(args));
      assert.equal(result.approved, undefined);
      assert.equal(result.requested, undefined);
    }
  });
});

test("over the stdio transport, malformed or consent-bearing arguments fail closed and only an empty request pauses", async () => {
  await withServer("1", async (_server, { root, store }) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const ac = new AbortController();
    const lines = [];
    let buffered = "";
    stdout.on("data", (chunk) => {
      buffered += chunk.toString("utf8");
      for (let i; (i = buffered.indexOf("\n")) >= 0; buffered = buffered.slice(i + 1)) {
        const line = buffered.slice(0, i).trim();
        if (line) lines.push(JSON.parse(line));
      }
    });
    const serving = runMcpStdio({ root, workspaceRoot: root, store, stdin, stdout, stderr, signal: ac.signal });
    const send = (msg) => stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    const reply = async (id) => {
      for (const deadline = Date.now() + 10_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 10))) {
        const found = lines.find((l) => l.id === id);
        if (found) return found;
      }
      throw new Error(`no response for id ${id}`);
    };
    const call = async (id, params) => {
      send({ id, method: "tools/call", params: { name: TOOL, ...params } });
      const res = await reply(id);
      return { isError: res.result?.isError, body: JSON.parse(res.result?.content?.[0]?.text ?? "{}") };
    };
    try {
      send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "v6-14", version: "1" } } });
      await reply(1);
      send({ method: "notifications/initialized" });
      send({ id: 2, method: "tools/list" });
      assert.ok((await reply(2)).result.tools.some((t) => t.name === TOOL), "tools/list exposes the dispatch target");
      let id = 10;
      for (const args of [...MALFORMED, { approve: true }, { consent: "yes" }]) {
        const { isError, body } = await call(id++, { arguments: args });
        assert.equal(isError, true, JSON.stringify(args));
        assert.match(String(body.error), /invalid-arguments/, JSON.stringify(args));
        assert.equal(body.requested, undefined);
      }
      for (const params of [{}, { arguments: {} }]) {
        const { isError, body } = await call(id++, params);
        assert.equal(isError, false, JSON.stringify(body));
        assert.deepEqual([body.requested, body.approved, body.state, body.reason], [true, false, "paused", "workspace-not-linked"]);
      }
    } finally {
      ac.abort();
      stdin.end();
      await Promise.race([serving.catch(() => {}), new Promise((r) => setTimeout(r, 3_000))]);
    }
  });
});

test("a valid request pauses locally and grants nothing until the human approves a linked workspace", () => {
  withServer("1", (server) => {
    const result = server.callTool(TOOL, {});
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.requested, true);
    assert.equal(result.approved, false);
    assert.equal(result.state, "paused");
    assert.equal(result.reason, "workspace-not-linked");
    assert.match(result.message, /human/);
  });
});

test("on a lazy stdio bridge, h2a_remote_rc never starts identity activation, whatever the arguments or gates", async () => {
  for (const gates of [{ flag: "1" }, { flag: undefined }, { flag: "0" }, { flag: "1", off: "1" }, { flag: "1", kill: true }]) {
    await withServer(gates.flag, async (_server, { root, store }) => {
      if (gates.off) process.env.H2A_REMOTE_OFF = gates.off;
      if (gates.kill) setRemoteControlKillFlag(root);
      let activations = 0;
      const identityWorkerGate = {
        limit: 1,
        tryAcquire() { activations++; return undefined; },
        acquire() { activations++; return Promise.resolve(undefined); }
      };
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const lines = [];
      let buffered = "";
      stdout.on("data", (chunk) => {
        buffered += chunk.toString("utf8");
        for (let i; (i = buffered.indexOf("\n")) >= 0; buffered = buffered.slice(i + 1)) {
          const line = buffered.slice(0, i).trim();
          if (line) lines.push(JSON.parse(line));
        }
      });
      const ac = new AbortController();
      const serving = runMcpStdio({
        root, workspaceRoot: root, store, stdin, stdout, stderr: new PassThrough(), signal: ac.signal,
        lazyAutoOpen: true, identityWorkerGate,
        identityRequest: { root, host: "claude", cwd: root, name: "v6-14-lazy" }
      });
      const reply = async (id) => {
        for (const deadline = Date.now() + 10_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 10))) {
          const found = lines.find((l) => l.id === id);
          if (found) return found;
        }
        throw new Error(`no response for id ${id}`);
      };
      try {
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "v6-14", version: "1" } } })}\n`);
        await reply(1);
        let id = 10;
        for (const params of [{}, { arguments: {} }, ...MALFORMED.map((args) => ({ arguments: args })), { arguments: { approve: true } }]) {
          stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: TOOL, ...params } })}\n`);
          const res = await reply(id++);
          const body = JSON.parse(res.result?.content?.[0]?.text ?? "{}");
          if ((gates.flag === "1" || gates.flag === undefined) && !gates.off && !gates.kill && (params.arguments === undefined || JSON.stringify(params.arguments) === "{}")) {
            assert.deepEqual([body.requested, body.approved, body.state, body.reason], [true, false, "paused", "workspace-not-linked"]);
          } else {
            assert.equal(res.result?.isError, true, JSON.stringify({ gates, params, body }));
            assert.equal(body.requested, undefined);
          }
          assert.equal(activations, 0, `identity activation started for ${JSON.stringify({ gates, params })}`);
        }
      } finally {
        ac.abort();
        stdin.end();
        await Promise.race([serving.catch(() => {}), new Promise((r) => setTimeout(r, 3_000))]);
      }
    });
  }
});
