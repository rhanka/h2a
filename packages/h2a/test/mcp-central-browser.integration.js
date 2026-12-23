import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { BrowserConnection, BrowserError } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/browser/cdp";
import { BrowserDriver } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/browser/driver";
import { authenticatedHttpRequest } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authenticated-http";
import { BROWSER_TOOL_NAMES } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/browser/tools";
import { connectFixtureClient, eventually, makeBrowserFixture, rawBrowser, startFixtureCentral } from "./helpers/central-browser-fixture.js";

const chromium = process.env.H2A_BROWSER_TEST_CHROMIUM;
assert.ok(chromium && existsSync(chromium), "Set H2A_BROWSER_TEST_CHROMIUM to an installed Chromium binary.");
const browserTest = { timeout: 60_000 };
const call = (session, name, args = {}) => session.client.callTool({ name: `browser_${name}`, arguments: args });
async function ok(session, name, args) {
  const result = await call(session, name, args);
  assert.ok(!result.isError, JSON.stringify(result.content));
  return result.content[0];
}
async function evaluate(session, fn, args = {}) {
  const result = await ok(session, "evaluate", { function: fn, ...args });
  return JSON.parse(result.text.split("\n").at(-1));
}

test("central browser tools isolate Claude and Codex and release only the dead shim's context", browserTest, async () => {
  const f = await makeBrowserFixture(chromium);
  const clients = [];
  const browser = await rawBrowser(f.browsers[0]);
  try {
    const { targetId: humanTab } = await browser.send("Target.createTarget", { url: f.origin + "/human" });
    const { sessionId: human } = await browser.send("Target.attachToTarget", { targetId: humanTab, flatten: true });
    const humanEval = async expression => (await browser.send("Runtime.evaluate", { expression, returnByValue: true }, human)).result.value;
    await eventually(async () => await humanEval("document.title") === "human", "Human fixture did not load");
    await humanEval("document.cookie = 'owner=human'; window.before = { url: location.href, focus: document.hasFocus() }; window.events = []; for (const type of ['focus', 'blur', 'click', 'keydown']) addEventListener(type, () => events.push(type));");
    const central = await startFixtureCentral(f);
    const alice = await connectFixtureClient(f, "alice", { plugin: true });
    clients.push(alice);
    const bob = await connectFixtureClient(f, "bob", { host: "codex", plugin: true });
    clients.push(bob);
    assert.notEqual(alice.status.instance, bob.status.instance);
    const tools = (await alice.client.listTools()).tools.map(tool => tool.name);
    assert.ok(BROWSER_TOOL_NAMES.every(name => tools.includes(name)));
    await Promise.all([
      ok(alice, "navigate", { url: f.origin + "/alice?audit-secret=do-not-log" }),
      ok(bob, "navigate", { url: f.origin + "/bob" })
    ]);
    assert.equal((await browser.send("Target.getBrowserContexts")).browserContextIds.length, 2);
    for (const url of [f.browsers[0].url + "/json/list", central.endpoint]) {
      assert.ok((await call(alice, "navigate", { url })).isError);
    }
    assert.match((await ok(alice, "tabs", { action: "list" })).text, /0: \(current\) \[alice\]/);
    assert.doesNotMatch((await ok(alice, "tabs", { action: "list" })).text, /bob|human/);
    assert.doesNotMatch((await ok(bob, "tabs", { action: "list" })).text, /alice|human/);
    assert.equal(await evaluate(alice, "() => document.cookie = 'isolated=alice'"), "isolated=alice");
    assert.equal(await evaluate(bob, "() => document.cookie"), "");
    assert.equal(await evaluate(alice, "() => document.cookie"), "isolated=alice");

    const snapshot = await ok(alice, "snapshot", { depth: 15, boxes: true });
    const button = snapshot.text.match(/button "Click me" \[ref=(e\d+)\]/)[1];
    assert.ok((await call(bob, "click", { target: button })).isError);
    await ok(alice, "hover", { ref: button, element: "Click me" });
    assert.equal(await evaluate(alice, "el => el.dataset.hovered", { target: button }), "yes");
    await ok(alice, "click", { target: button });
    await ok(alice, "wait_for", { text: "clicked" });
    await ok(alice, "type", { target: "#name", text: "hello", slowly: true });
    await ok(alice, "press_key", { key: "Backspace" });
    assert.equal(await evaluate(alice, "el => el.value", { target: "#name" }), "hell");
    await ok(alice, "fill_form", { fields: [
      { name: "Name", type: "textbox", ref: "#name", value: "fixture" },
      { name: "Check", type: "checkbox", target: "#check", value: "true" }
    ] });
    await ok(alice, "select_option", { target: "#choice", values: ["two"] });
    assert.deepEqual(await evaluate(alice, "() => ['#name', '#check', '#choice'].map(s => document.querySelector(s)).map(el => el.type === 'checkbox' ? el.checked : el.value)"), ["fixture", true, "two"]);
    assert.match((await ok(alice, "console_messages", { level: "info" })).text, /fixture log/);
    assert.match((await ok(alice, "network_requests", { filter: "/api$" })).text, /GET.*\/api/);
    await ok(alice, "resize", { width: 640, height: 480 });
    assert.equal(await evaluate(alice, "() => innerWidth"), 640);
    const shot = await ok(alice, "take_screenshot", { type: "png" });
    assert.equal(shot.mimeType, "image/png");
    assert.equal(Buffer.from(shot.data, "base64").subarray(1, 4).toString(), "PNG");
    const { handle } = JSON.parse((await ok(alice, "take_screenshot", { filename: "fixture.png", target: "#name" })).text);
    assert.ok((await call(bob, "read_artifact", { handle })).isError);
    assert.equal(JSON.parse((await ok(alice, "read_artifact", { handle })).text).mimeType, "image/png");
    assert.ok((await call(alice, "snapshot", { filename: "../escape" })).isError);
    await ok(alice, "tabs", { action: "new", url: f.origin + "/other" });
    assert.ok((await call(bob, "tabs", { action: "select", index: 1 })).isError);
    await ok(alice, "tabs", { action: "select", index: 0 });
    await ok(alice, "click", { target: "a[href='/second']" });
    await eventually(async () => (await evaluate(alice, "() => location.pathname")) === "/second", "Click navigation not observed");
    assert.ok((await call(alice, "click", { target: button })).isError);
    await ok(alice, "navigate_back");
    assert.equal(await evaluate(alice, "() => location.pathname"), "/alice");
    await ok(alice, "navigate", { url: f.origin + "/redirect" });
    await evaluate(alice, "() => history.pushState({}, '', '#script-secret')");
    const auditPath = join(f.root, "browser-audit.jsonl");
    const audit = await eventually(async () => {
      const rows = await readFile(auditPath, "utf8");
      return rows.includes("navigation_same_document") ? rows : undefined;
    }, "Script navigation audit did not appear");
    assert.doesNotMatch(audit, /audit-secret|redirect-secret|script-secret|fixture log|\/second/);
    const rows = audit.trim().split("\n").map(JSON.parse);
    assert.ok(rows.some(row => row.agent === alice.status.instance && row.scope === "scope:default" &&
      row.origin === f.origin && row.action === "browser_click" && Number.isFinite(Date.parse(row.time))));
    assert.ok(rows.some(row => row.action === "navigation_redirect"));
    const marker = JSON.parse(await readFile(central.markerPath, "utf8"));
    const request = (id, method, params, sessionId) => authenticatedHttpRequest(central.markerPath, marker, central.endpoint, {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
    });
    const anonymous = await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "observer", version: "1" } });
    const anonymousId = anonymous.headers.get("mcp-session-id");
    await anonymous.json();
    const refusal = await request(2, "tools/call", { name: "browser_tabs", arguments: { action: "list" } }, anonymousId);
    assert.equal((await refusal.json()).result.isError, true);

    process.kill(alice.pid, "SIGKILL");
    await eventually(async () => (await browser.send("Target.getBrowserContexts")).browserContextIds.length === 1, "Dead shim context was not reaped");
    assert.equal(await evaluate(bob, "() => document.title"), "bob");
    assert.deepEqual(await humanEval("[location.href === before.url, document.hasFocus() === before.focus, document.cookie, events]"), [true, true, "owner=human", []]);
    await ok(bob, "close");
    assert.deepEqual((await browser.send("Target.getBrowserContexts")).browserContextIds, []);
  } finally {
    browser.close();
    await Promise.allSettled(clients.map(client => client.close()));
    await f.stop();
  }
});

test("failed context disposal leaves another agent's context and connection live", browserTest, async t => {
  const f = await makeBrowserFixture(chromium);
  const driver = new BrowserDriver([{ alias: "fixture", url: new URL(f.browsers[0].url) }], f.dir, () => "http://127.0.0.1:1");
  const browser = await rawBrowser(f.browsers[0]);
  const lease = agent => driver.bind(() => ({ agent, session: agent, workspace: f.dir, scope: "fixture" }), 1_000_000);
  const alice = lease("alice");
  const bob = lease("bob");
  const invoke = async (attachment, name, args) => {
    const result = await attachment.call(`browser_${name}`, args, () => true);
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.content[0];
  };
  const contextIds = async () => (await browser.send("Target.getBrowserContexts")).browserContextIds;
  try {
    await invoke(alice, "navigate", { url: f.origin + "/alice" });
    const [aliceContext] = await contextIds();
    assert.ok(aliceContext);
    await invoke(bob, "navigate", { url: f.origin + "/bob" });
    const initialContexts = await contextIds();
    assert.equal(initialContexts.length, 2);
    const original = BrowserConnection.prototype.send;
    const attempts = [];
    let sharedConnection;
    t.mock.method(BrowserConnection.prototype, "send", function(method, params, sessionId) {
      if (method === "Target.disposeBrowserContext") {
        attempts.push(params.browserContextId);
        sharedConnection = this;
        throw new BrowserError("browser_command_failed", "Fixture refused context disposal.");
      }
      return original.call(this, method, params, sessionId);
    });
    await alice.release();
    assert.equal(alice.hasLease, false);
    assert.deepEqual(attempts, [aliceContext, aliceContext]);
    assert.equal(sharedConnection.disconnected, false);
    assert.deepEqual((await contextIds()).sort(), initialContexts.sort());
    const peer = await invoke(bob, "evaluate", { function: "() => document.title" });
    assert.match(peer.text, /"bob"$/);
    await driver.close();
    await eventually(async () => (await contextIds()).length === 0, "Chromium did not reap contexts on detach");
  } finally {
    await driver.close();
    browser.close();
    await f.stop();
  }
});

async function withBrowserClient(options, callback) {
  const f = await makeBrowserFixture(chromium, options);
  let caller;
  try {
    await startFixtureCentral(f);
    caller = await connectFixtureClient(f, "compatibility", { plugin: true });
    await ok(caller, "navigate", { url: f.origin + "/fixture" });
    await callback(caller, f);
  } finally {
    await caller?.close();
    await f.stop();
  }
}

test("tab select and close audit the indexed tab's origin", browserTest, () => withBrowserClient({}, async (caller, f) => {
  await ok(caller, "tabs", { action: "new", url: f.alternateOrigin + "/second?audit-secret=hidden" });
  await ok(caller, "tabs", { action: "select", index: 0 });
  await ok(caller, "tabs", { action: "select", index: 1 });
  await ok(caller, "tabs", { action: "close", index: 0 });
  const audit = await readFile(join(f.root, "browser-audit.jsonl"), "utf8");
  const rows = audit.trim().split("\n").map(JSON.parse).filter(row => /browser_tabs_(select|close)$/.test(row.action));
  assert.deepEqual(rows.map(({ action, origin }) => [action, origin]), [
    ["browser_tabs_select", f.origin], ["browser_tabs_select", f.alternateOrigin], ["browser_tabs_close", f.origin]
  ]);
  assert.doesNotMatch(audit, /audit-secret/);
}));

test("click succeeds and returns a page snapshot after the target removes itself", browserTest, () => withBrowserClient({}, async caller => {
  const snapshot = await ok(caller, "snapshot");
  const target = snapshot.text.match(/button "Remove me" \[ref=(e\d+)\]/)[1];
  const result = await ok(caller, "click", { target });
  assert.match(result.text, /Removed/);
  assert.doesNotMatch(result.text, /Remove me/);
}));

test("fill form accepts element metadata", browserTest, () => withBrowserClient({}, async caller => {
  await ok(caller, "fill_form", { fields: [{ name: "Name", element: "Name field", target: "#name", type: "textbox", value: "Test" }] });
  assert.equal(await evaluate(caller, "el => el.value", { target: "#name" }), "Test");
}));

test("fill form selects the combobox option by label", browserTest, () => withBrowserClient({}, async caller => {
  await ok(caller, "fill_form", { fields: [{ name: "Choice", target: "#choice", type: "combobox", value: "Third choice" }] });
  assert.equal(await evaluate(caller, "el => el.value", { target: "#choice" }), "three");
}));

test("screenshots support CSS and device pixels at DPR 2", browserTest, () => withBrowserClient({ deviceScaleFactor: 2 }, async caller => {
  assert.equal(await evaluate(caller, "() => devicePixelRatio"), 2);
  const css = await ok(caller, "take_screenshot", { type: "png", target: "#name" });
  const device = await ok(caller, "take_screenshot", { type: "png", target: "#name", scale: "device" });
  const width = shot => Buffer.from(shot.data, "base64").readUInt32BE(16);
  assert.ok(Math.abs(width(device) - 2 * width(css)) <= 1);
}));

test("central browser driver is disabled without explicit opt-in", browserTest, async () => {
  const f = await makeBrowserFixture(chromium, { endpoints: 0 });
  let caller;
  let probes = 0;
  const sentinel = createServer((_request, response) => { probes++; response.writeHead(500).end(); });
  try {
    await new Promise(resolve => sentinel.listen(0, "127.0.0.1", resolve));
    await writeFile(f.configPath, JSON.stringify({ h2a: { browser: { endpoints: {
      sentinel: { url: `http://127.0.0.1:${sentinel.address().port}` }
    } } } }));
    await startFixtureCentral(f);
    caller = await connectFixtureClient(f, "default-disabled", { host: "codex", plugin: true });
    const result = await call(caller, "navigate", { url: f.origin });
    assert.ok(result.isError);
    assert.equal(JSON.parse(result.content[0].text).code, "browser_disabled");
    assert.equal(probes, 0);
  } finally {
    sentinel.close();
    await caller?.close();
    await f.stop();
  }
});

test("central browser driver has an explicit disabled fallback", browserTest, async () => {
  const f = await makeBrowserFixture(chromium, { endpoints: 0, enabled: false });
  let caller;
  try {
    await startFixtureCentral(f);
    caller = await connectFixtureClient(f, "disabled", { host: "codex", plugin: true });
    const result = await call(caller, "navigate", { url: f.origin });
    assert.equal(JSON.parse(result.content[0].text).code, "browser_disabled");
  } finally {
    await caller?.close();
    await f.stop();
  }
});
