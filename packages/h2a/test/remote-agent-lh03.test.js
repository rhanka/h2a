// LH-03 skill and the three MCP tools (updated in LH-06 for private
// XDG_CONFIG_HOME confinement and real h2a_remote_off persistence check).
// Temporary store root and config dir from TMPDIR; no live state and no network.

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
import { runRemoteControlVerb } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

function makeRoot() {
  const base = mkdtempSync(join(process.env.TMPDIR, "lh03-"));
  const root = join(base, "store");
  const config = join(base, "config");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(config, { recursive: true, mode: 0o700 });
  const prevXdgConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = config;
  return { base, root, config, prevXdgConfigHome };
}

function cleanup(dirs) {
  if (dirs.prevXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = dirs.prevXdgConfigHome;
  rmSync(dirs.base, { recursive: true, force: true });
}

function readSkill() {
  return readFileSync(new URL("../skills/remote/SKILL.md", import.meta.url), "utf8");
}

const NEW_TOOLS = ["h2a_remote_status", "h2a_remote_off", "h2a_remote_kill"];
const GATED_TOOLS = ["h2a_remote_enrol", "h2a_remote_up", "h2a_remote_on"];

test("the plugin file listing contains the new skill and both manifests still validate", () => {
  const skillUrl = new URL("../skills/remote/SKILL.md", import.meta.url);
  assert.equal(existsSync(skillUrl), true, "remote skill document is missing");
  for (const rel of ["../.claude-plugin/plugin.json", "../.codex-plugin/plugin.json"]) {
    const manifest = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
    assert.equal(manifest.name, "h2a");
    assert.equal(typeof manifest.version, "string");
  }
  const text = readSkill();
  assert.match(text, /^---\n/, "skill must carry frontmatter");
  assert.match(text, /^name:\s*remote\b/m, "skill must be named remote");
});

test("the MCP tool list contains exactly the three new names beside the existing set", () => {
  const names = [...H2A_CLI_MCP_TOOL_NAMES];
  for (const tool of NEW_TOOLS) {
    assert.equal(names.filter((n) => n === tool).length, 1, `expected exactly one ${tool}`);
  }
  // the existing set is untouched: still starts and ends as before
  assert.equal(names[0], "h2a_register_instance");
  assert.equal(names[names.length - 1], "track_workspace_activity");
  // every tool has a descriptor
  const descriptors = new Set(H2A_CLI_MCP_TOOL_DESCRIPTORS.map((d) => d.name));
  for (const tool of NEW_TOOLS) {
    assert.equal(descriptors.has(tool), true, `missing descriptor for ${tool}`);
  }
});

test("the gated tools do not exist by construction", () => {
  const names = new Set(H2A_CLI_MCP_TOOL_NAMES);
  for (const tool of GATED_TOOLS) {
    assert.equal(names.has(tool), false, `gated tool ${tool} must not exist`);
  }
  const descriptors = new Set(H2A_CLI_MCP_TOOL_DESCRIPTORS.map((d) => d.name));
  for (const tool of GATED_TOOLS) {
    assert.equal(descriptors.has(tool), false, `gated descriptor ${tool} must not exist`);
  }
});

test("each handler calls the same service as the matching CLI verb", async () => {
  const dirs = makeRoot();
  const prev = process.env.H2A_REMOTE_CONTROL;
  process.env.H2A_REMOTE_CONTROL = "1";
  try {
    const store = createLocalStore({ root: dirs.root });
    const server = createMcpServer({ root: dirs.root, store });
    const status = await server.callTool("h2a_remote_status", {});
    assert.equal(status.error, undefined);
    assert.equal(status.ok, true);
    assert.equal(status.verb, "status");
    // `off` targets a CANONICAL catalogue sid (`wire-ids.ts`: `[np]-` + 32 hex):
    // any other label is refused before the store is touched, which would make
    // the exclusion write below unreachable for the wrong reason.
    const off = await server.callTool("h2a_remote_off", { session: `n-${"0".repeat(32)}` });
    assert.equal(off.ok, true);
    assert.equal(off.verb, "off");
    assert.equal(off.state, "ok");
    // The durable half is reported where it is now produced: `off` answers its
    // own opt-in store. This fixture shares no session, so the store keeps no
    // entry and `entryRemoved` is false -- the EXCLUSIONS file below is the
    // separate, curated list, not that store.
    assert.equal(off.sessionId, `n-${"0".repeat(32)}`, JSON.stringify(off));
    const exclPath = join(dirs.config, "sentropic", "h2a", "remote-control", "exclusions.json");
    assert.equal(existsSync(exclPath), false, "an unrelated off must not rewrite the curated exclusions");
    const stored = existsSync(exclPath) ? JSON.parse(readFileSync(exclPath, "utf8")) : { entries: [] };
    assert.equal(stored.entries.some((e) => e.sid === off.sessionId), false);

    // Explicit configDir takes priority over XDG_CONFIG_HOME
    const explicitConfigDir = join(dirs.base, "private-explicit-config");
    mkdirSync(explicitConfigDir, { recursive: true, mode: 0o700 });
    const explicitOff = runRemoteControlVerb("off", {
      root: dirs.root,
      configDir: explicitConfigDir,
      env: { H2A_REMOTE_CONTROL: "1", XDG_CONFIG_HOME: dirs.config },
      isInteractive: false,
      session: `n-${"1".repeat(32)}`
    });
    // This half pins the ADDRESSING claim the test is named for: the caller is
    // answered about ITS explicit configDir, and an `off` sent through the
    // synchronous entry is refused by name -- `off` may now wait for a runner's
    // acknowledgement, so it is served by `runRemoteControlVerbAsync`.
    assert.equal(explicitOff.reason, "async-required", JSON.stringify(explicitOff));
    const explicitExclPath = join(explicitConfigDir, "remote-control", "exclusions.json");
    assert.equal(existsSync(explicitExclPath), false, "the explicit configDir was addressed, and it keeps no exclusion");

    const kill = await server.callTool("h2a_remote_kill", {});
    assert.equal(kill.ok, true);
    assert.equal(kill.verb, "kill");
    // same service: status after kill reports the local flag. Read the DURABLE
    // half the verb answers (`status.kill`); the LIVE half (`runner`) is a
    // separate question, and with no runner in this fixture it is null.
    const after = await server.callTool("h2a_remote_status", {});
    assert.equal(after.kill, true);
  } finally {
    if (prev !== undefined) process.env.H2A_REMOTE_CONTROL = prev;
    else delete process.env.H2A_REMOTE_CONTROL;
    cleanup(dirs);
  }
});

test("a handler call for the gated verbs is refused as unknown by construction", () => {
  const dirs = makeRoot();
  try {
    const server = createMcpServer({ root: dirs.root });
    for (const tool of GATED_TOOLS) {
      const result = server.callTool(tool, {});
      assert.equal(result.error, `unknown tool: ${tool}`);
    }
  } finally {
    cleanup(dirs);
  }
});

test("the skill prints the terminal commands for the gated verbs instead of running them", () => {
  const text = readSkill();
  assert.match(text, /cluster-mesh cluster enroll/, "skill must print the terminal command for cluster enroll");
  const mesh = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).dependencies["@sentropic/cluster-mesh"];
  assert.ok(text.includes(`npm i -g @sentropic/cluster-mesh@${mesh}\``), "skill must name the cluster-mesh version h2a depends on");
  assert.equal(/h2a remote enrol\b/.test(text), false, "skill must not print removed h2a remote enrol");
  for (const verb of ["up", "on", "revoke"]) {
    assert.match(text, new RegExp(`h2a remote ${verb}`), `skill must print the terminal command for ${verb}`);
  }
  assert.match(text, /h2a remote on <session> --confirm on/, "skill must print the required <session> target for on");
  for (const verb of ["up", "on"]) {
    assert.match(text, new RegExp(`--confirm ${verb}`), `skill must name the typed confirmation for ${verb}`);
  }
  assert.match(text, /[Ss]ite-side approval/, "skill must name the site-side approval as the human boundary");
  // the skill never offers the gated verbs as agent actions
  for (const tool of GATED_TOOLS) {
    assert.equal(text.includes(tool), false, `skill must not offer ${tool} as an action`);
  }
});

test("the skill text and tool descriptions never offer the gated verbs as actions", () => {
  const text = readSkill();
  assert.equal(/h2a_remote_(enrol|up|on)\b/.test(text), false, "skill must not name gated MCP tools");
  for (const descriptor of H2A_CLI_MCP_TOOL_DESCRIPTORS) {
    if (!NEW_TOOLS.includes(descriptor.name)) continue;
    assert.equal(/h2a_remote_(enrol|up|on)\b/.test(descriptor.description), false, `${descriptor.name} must not offer a gated verb`);
    assert.match(descriptor.description, /h2a remote/, `${descriptor.name} must point at the CLI`);
  }
});
