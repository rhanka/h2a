/**
 * Host contract for `h2a mcp-serve --host vibe` (Mistral Vibe 3.1.5).
 *
 * Vibe fails `session/start` with `[internal_error] ('h2a', 'submit_intent')`
 * when the server lists a tool its route snapshot does not enable: an
 * app-only tool (`_meta.ui.visibility: ["app"]`) or a tool whose input
 * schema's top-level type is not `object`. The rule is ported to TypeScript
 * in `src/hosts/vibe-mcp-admission.ts`; this file pins the port against
 * Vibe's documented semantics, then checks every tool actually served for
 * `--host vibe` passes it, and that the full tool list keeps the `h2a_` /
 * `track_` prefixes outside the documented UI-render and browser names.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_TOOL_NAMES } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/browser/tools";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  createUiRenderModule,
  H2A_CLI_MCP_TOOL_DESCRIPTORS,
  H2A_TOOL_NAME_PREFIXES,
  isDocumentedUnprefixedToolName,
  isUiRenderToolName,
  runMcpServe,
  runMcpStdio,
  toolsForHost,
  UI_RENDER_TOOL_NAMES,
  UI_RENDER_UNSUPPORTED_HOSTS,
  vibeDisplayNames,
  vibeProgrammaticNames,
  vibeToolRefusal,
  vibeToolVisibility,
  vibeTypeIsNotObject
} from "../dist/index.js";

const OBJECT = { type: "object", properties: {} };

function freshRoot() {
  return mkdtempSync(join(tmpdir(), "h2a-mcp-host-vibe-"));
}

async function listTools(start) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let buffered = "";
  stdout.on("data", (chunk) => {
    buffered += chunk.toString("utf8");
  });
  const done = start({ stdin, stdout, stderr });
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  stdin.end();
  await done;
  const responses = buffered.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const listed = responses.find((response) => response.id === 2);
  assert.ok(listed?.result?.tools, `tools/list answered: ${buffered.slice(0, 400)}`);
  return listed.result.tools;
}

/** Every Vibe check on one server's tool list, as `_session_mcp_state` needs it. */
function assertVibeAdmitsAll(tools, label) {
  const names = tools.map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length, `${label}: tool names are unique`);
  for (const tool of tools) {
    assert.equal(vibeToolRefusal(tool), undefined, `${label}: vibe routes ${tool.name}`);
  }
  // Names never crash Vibe, but a renamed tool breaks `disabled_tools` /
  // permission rules written as `h2a_<tool>`: keep them stable.
  const display = vibeDisplayNames("h2a", names);
  const programmatic = vibeProgrammaticNames(names);
  for (const name of names) {
    assert.equal(display.get(name), `h2a_${name}`, `${label}: display name of ${name}`);
    assert.equal(programmatic.get(name), name, `${label}: programmatic name of ${name}`);
  }
}

test("vibe rule port: visibility follows _meta.ui.visibility, malformed or absent means both", () => {
  assert.deepEqual([...vibeToolVisibility(undefined)].sort(), ["app", "model"]);
  assert.deepEqual([...vibeToolVisibility({ ui: { visibility: ["app"] } })], ["app"]);
  assert.deepEqual([...vibeToolVisibility({ ui: { visibility: ["model"] } })], ["model"]);
  assert.deepEqual([...vibeToolVisibility({ ui: { visibility: ["app", "other"] } })].sort(), ["app", "model"]);
  assert.deepEqual([...vibeToolVisibility({ ui: { visibility: "app" } })].sort(), ["app", "model"]);
  assert.deepEqual([...vibeToolVisibility({ ui: { visibility: [] } })], []);
});

test("vibe rule port: the top-level schema type must be object (type, anyOf/oneOf, local $ref)", () => {
  assert.equal(vibeTypeIsNotObject(OBJECT), false);
  assert.equal(vibeTypeIsNotObject({}), false, "no type passes");
  assert.equal(vibeTypeIsNotObject({ type: "string" }), true);
  assert.equal(vibeTypeIsNotObject({ type: ["object", "null"] }), true);
  assert.equal(vibeTypeIsNotObject({ anyOf: [OBJECT, { type: "object" }] }), false);
  assert.equal(vibeTypeIsNotObject({ anyOf: [OBJECT, { type: "null" }] }), true);
  assert.equal(vibeTypeIsNotObject({ oneOf: [OBJECT, {}] }), false, "a branch without type stops the union");
  assert.equal(vibeTypeIsNotObject({ type: "object", anyOf: [{ type: "string" }] }), true, "type ∩ union");
  assert.equal(vibeTypeIsNotObject({ $ref: "#/$defs/a", $defs: { a: OBJECT } }), false);
  assert.equal(vibeTypeIsNotObject({ $ref: "#/$defs/a", $defs: { a: { type: "array" } } }), true);
  assert.equal(vibeTypeIsNotObject({ $ref: "#/$defs/missing", type: "string" }), false, "$ref replaces siblings");
  assert.equal(vibeTypeIsNotObject({ $ref: "#", type: "string" }), false, "a cycle sets no type");
  assert.equal(vibeTypeIsNotObject({ $ref: "https://example.invalid/s.json" }), false);
});

test("vibe rule port: an app-only or non-object tool is refused, a model tool is routed", () => {
  assert.equal(vibeToolRefusal({ name: "t", inputSchema: OBJECT }), undefined);
  assert.equal(vibeToolRefusal({ name: "t", inputSchema: OBJECT, _meta: { ui: { visibility: ["model", "app"] } } }), undefined);
  assert.equal(vibeToolRefusal({ name: "t", inputSchema: OBJECT, _meta: { ui: { visibility: ["app"] } } }), "model_invisible");
  assert.equal(vibeToolRefusal({ name: "t", inputSchema: { type: "array" } }), "schema_not_object");
});

test("vibe rule port: names keep <server>_<remote> unless not an identifier or colliding", () => {
  const display = vibeDisplayNames("h2a", ["submit_intent", "a-b", "a_b", "9x"]);
  assert.equal(display.get("submit_intent"), "h2a_submit_intent");
  assert.equal(display.get("9x"), "h2a_9x");
  // `a-b` and `a_b` both normalize to h2a_a_b: a shared candidate is owned
  // by neither, so Vibe suffixes BOTH with sha256("h2a\0<remote>")[:8].
  const suffix = (remote) => createHash("sha256").update(`h2a\0${remote}`).digest("hex").slice(0, 8);
  assert.equal(display.get("a_b"), `h2a_a_b_${suffix("a_b")}`);
  assert.equal(display.get("a-b"), `h2a_a_b_${suffix("a-b")}`);
  const programmatic = vibeProgrammaticNames(["render", "9x", "a.b"]);
  assert.equal(programmatic.get("render"), "render");
  assert.equal(programmatic.get("9x"), "_9x");
  assert.equal(programmatic.get("a.b"), "a_b");
});

test("vibe contract: the unprojected list holds a tool Vibe refuses (the submit_intent crash)", () => {
  const uiRender = createUiRenderModule();
  const all = [...H2A_CLI_MCP_TOOL_DESCRIPTORS, ...uiRender.tools.listTools()];
  const refused = all.filter((tool) => vibeToolRefusal(tool) !== undefined).map((tool) => tool.name);
  assert.deepEqual(refused, ["submit_intent"]);
  assert.ok(UI_RENDER_UNSUPPORTED_HOSTS.includes("vibe"));
  assertVibeAdmitsAll(toolsForHost(all, "vibe"), "toolsForHost(vibe)");
  // Hosts other than vibe keep the full MCP Apps surface.
  assert.deepEqual(toolsForHost(all, "claude").map((tool) => tool.name), all.map((tool) => tool.name));
  assert.deepEqual(toolsForHost(all, undefined).map((tool) => tool.name), all.map((tool) => tool.name));
});

test("vibe contract: the central catalogue (no ui-render) passes Vibe's rule unprojected", () => {
  assertVibeAdmitsAll(H2A_CLI_MCP_TOOL_DESCRIPTORS, "central catalogue");
});

test("vibe contract: runMcpServe --host vibe serves only tools Vibe routes, without the ui-render set", async () => {
  const root = freshRoot();
  try {
    const tools = await listTools((io) => runMcpServe({ root, host: "vibe" }, { ...io, cwd: () => root }));
    assertVibeAdmitsAll(tools, "mcp-serve --host vibe");
    assert.deepEqual(tools.filter((tool) => isUiRenderToolName(tool.name)).map((tool) => tool.name), []);
    assert.ok(tools.some((tool) => tool.name === "h2a_identity_status"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tool names: every tool carries h2a_/track_ except the documented UI-render and browser sets", async () => {
  const root = freshRoot();
  try {
    const tools = await listTools((io) => runMcpStdio({ root, ...io }));
    const unprefixed = tools
      .map((tool) => tool.name)
      .filter((name) => !H2A_TOOL_NAME_PREFIXES.some((prefix) => name.startsWith(prefix)));
    // `cluster_mesh_accounts` belongs to cluster-mesh and is named after `cluster-mesh accounts`.
    // This exact name only; remove it once cluster-mesh documents it itself.
    const undocumented = unprefixed.filter(
      (name) => name !== "cluster_mesh_accounts" && !isDocumentedUnprefixedToolName(name)
    );
    assert.deepEqual(undocumented, [], "no unprefixed tool outside the documented exceptions");
    const uiRenderNames = createUiRenderModule().tools.listTools().map((tool) => tool.name);
    assert.deepEqual([...unprefixed].sort(), [...uiRenderNames, ...BROWSER_TOOL_NAMES, "cluster_mesh_accounts"].sort());
    assert.equal(isDocumentedUnprefixedToolName("browser_unknown"), false);
    for (const name of UI_RENDER_TOOL_NAMES) assert.ok(unprefixed.includes(name), `${name} is served`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
