// Remote V6 increment 14 (Plugin): `/h2a:rc` is the `rc` skill of the `h2a`
// plugin in both Claude Code and Codex, and both reach the same request-only
// MCP tool `h2a_remote_rc`. The tool never approves: only the human does, on a
// trusted local prompt (increment 16), and without a verified workspace
// binding (increment 13, site source-gap W) every request pauses locally.
// Temporary store root from TMPDIR; no live state and no network.

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import {
  H2A_CLI_MCP_TOOL_NAMES,
  H2A_CLI_MCP_TOOL_DESCRIPTORS,
  createMcpServer,
  createLocalStore
} from "../dist/index.js";
import { renderCliHelp } from "../dist/cli.js";
import { embeddedTools } from "../src/runtime/mcp-central-descriptor.js";

const TOOL = "h2a_remote_rc";
const SKILL_URL = new URL("../skills/rc/SKILL.md", import.meta.url);
const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));

function withServer(flag, fn) {
  const base = mkdtempSync(join(process.env.TMPDIR, "v6-14-"));
  const root = join(base, "store");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const prev = { flag: process.env.H2A_REMOTE_CONTROL, off: process.env.H2A_REMOTE_OFF, xdg: process.env.XDG_CONFIG_HOME };
  if (flag === undefined) delete process.env.H2A_REMOTE_CONTROL;
  else process.env.H2A_REMOTE_CONTROL = flag;
  delete process.env.H2A_REMOTE_OFF;
  process.env.XDG_CONFIG_HOME = join(base, "config");
  try {
    return fn(createMcpServer({ root, store: createLocalStore({ root }) }));
  } finally {
    for (const [key, value] of [["H2A_REMOTE_CONTROL", prev.flag], ["H2A_REMOTE_OFF", prev.off], ["XDG_CONFIG_HOME", prev.xdg]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(base, { recursive: true, force: true });
  }
}

test("/h2a:rc is the rc skill shipped by the h2a plugin of both CLIs", () => {
  assert.equal(existsSync(SKILL_URL), true, "skills/rc/SKILL.md is missing: /h2a:rc is unrecognized");
  for (const rel of ["../.claude-plugin/plugin.json", "../.codex-plugin/plugin.json"]) {
    const manifest = readJson(rel);
    assert.equal(manifest.name, "h2a", `${rel}: the plugin namespace gives the h2a: prefix`);
    assert.equal(manifest.skills, "./skills/", `${rel}: skills load from the shared skills directory`);
  }
  const text = readFileSync(SKILL_URL, "utf8");
  assert.match(text, /^---\nname: rc\n/, "skill must be named rc");
  assert.match(text, /\/h2a:rc/);
  assert.match(text, new RegExp(`\`${TOOL}\``), "skill must route to the request-only tool");
  assert.match(text, /[Oo]nly the human approves/);
  assert.match(text, /source-gap/, "the literal slash in each installed CLI is an open host source-gap");
  assert.equal(/h2a_remote_(enrol|up|on)\b/.test(text), false, "skill must not name gated MCP tools");
});

test("both CLIs launch the same h2a MCP server, which exposes the tool once", () => {
  const serverArgs = (rel) => readJson(rel).mcpServers.h2a.args.filter((a) => !a.includes("h2a-bridge-shim"));
  const claude = serverArgs("../.claude-plugin/registry.mcp.json");
  const codex = serverArgs("../.codex-plugin/registry.mcp.json");
  for (const args of [claude, codex]) {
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
  assert.equal(renderCliHelp({}).includes(TOOL), false);
  assert.equal(renderCliHelp({ H2A_REMOTE_CONTROL: "1" }).includes(TOOL), true);
});

test("the request is refused while remote control is off or killed", () => {
  withServer(undefined, (server) => {
    const result = server.callTool(TOOL, {});
    assert.match(String(result.error), /remote-control-disabled/);
    assert.equal(result.approved, undefined);
  });
  withServer("1", (server) => {
    process.env.H2A_REMOTE_OFF = "1";
    const result = server.callTool(TOOL, {});
    assert.match(String(result.error), /killed/);
  });
});

test("an agent cannot name a session, pass a flag or self-approve", () => {
  withServer("1", (server) => {
    for (const args of [{ approve: true }, { session: "n-" + "0".repeat(32) }, { consent: "yes", tty: true }]) {
      const result = server.callTool(TOOL, args);
      assert.match(String(result.error), /invalid-arguments/, JSON.stringify(args));
      assert.equal(result.approved, undefined);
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
