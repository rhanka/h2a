import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createMcpServer,
  runMcpStdio
} from "../dist/index.js";

const KIT_DIR = fileURLToPath(new URL("../focus-kit/", import.meta.url));
const H2A_PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const KIT_PKG = JSON.parse(readFileSync(join(KIT_DIR, "package.json"), "utf8"));
const RENDERER_MANIFEST = JSON.parse(readFileSync(join(KIT_DIR, "renderer-manifest.json"), "utf8"));
const RENDERER_HTML_DIGEST = `sha256:${createHash("sha256").update(readFileSync(join(KIT_DIR, "renderer.html"))).digest("hex")}`;
const RENDERER_VUE_MANIFEST = JSON.parse(readFileSync(join(KIT_DIR, "renderer-vue-manifest.json"), "utf8"));
const RENDERER_VUE_HTML_DIGEST = `sha256:${createHash("sha256").update(readFileSync(join(KIT_DIR, "renderer-vue.html"))).digest("hex")}`;

function readFixture(name) {
  return JSON.parse(readFileSync(join(KIT_DIR, name), "utf8"));
}

async function withWorkspaceAsync(fn) {
  const tmpBase = join(realpathSync(process.cwd()), "tmp");
  mkdirSync(tmpBase, { recursive: true });
  const fixtureParent = mkdtempSync(join(tmpBase, ".h2a-focus-ver-test-"));
  const workspaceRoot = join(fixtureParent, "workspace");
  const storeRoot = join(fixtureParent, "store");
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(storeRoot, { recursive: true });
  try {
    return await fn({ fixtureParent, workspaceRoot, storeRoot });
  } finally {
    rmSync(fixtureParent, { recursive: true, force: true });
  }
}

function assertRendererIdentity(identity, expectedRenderer = "svelte") {
  assert.ok(identity && typeof identity === "object", "rendererIdentity must be an object");
  assert.equal(identity.h2aVersion, H2A_PKG.version);
  assert.equal(identity.renderer, expectedRenderer);
  if (expectedRenderer === "vue") {
    assert.equal(identity.rendererVersion, RENDERER_VUE_MANIFEST.rendererVersion);
    assert.equal(identity.validatorVersion, RENDERER_VUE_MANIFEST.validatorVersion);
    assert.equal(identity.rendererDigest, RENDERER_VUE_HTML_DIGEST);
  } else {
    assert.equal(identity.rendererVersion, RENDERER_MANIFEST.rendererVersion);
    assert.equal(identity.validatorVersion, RENDERER_MANIFEST.validatorVersion);
    assert.equal(identity.rendererDigest, RENDERER_HTML_DIGEST);
  }
  assert.equal(identity.dsElementsVersion, KIT_PKG.dependencies["@sentropic/design-system-elements"]);
  assert.equal(identity.diagramCanvasVersion, KIT_PKG.dependencies["@sentropic/diagram-canvas"]);
}

function assertStaleWarning(result, servedVersion, installedVersion) {
  const expectedHint = "reload plugins (/reload-plugins) or relaunch the session";
  assert.ok(result.staleWarning && typeof result.staleWarning === "object", "staleWarning must be present");
  assert.equal(result.staleWarning.code, "focus-renderer-stale");
  assert.equal(result.staleWarning.servedVersion, servedVersion);
  assert.equal(result.staleWarning.installedVersion, installedVersion);
  assert.equal(result.staleWarning.hint, expectedHint);
  assert.match(result.staleWarning.message, /focus-renderer-stale/);
  assert.ok(result.staleWarning.message.includes(servedVersion));
  assert.ok(result.staleWarning.message.includes(installedVersion));
  assert.ok(result.staleWarning.message.includes(expectedHint));
  assert.ok(Array.isArray(result.warnings) && result.warnings.some((w) => w.includes("focus-renderer-stale")), "warnings must include stale message");
}

async function callStdioTool(serverOptions, name, args) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  stdout.on("data", (chunk) => { out += chunk.toString("utf8"); });
  const done = runMcpStdio({ ...serverOptions, stdin, stdout, stderr });
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0.0.0" } } })}\n`);
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } })}\n`);
  await new Promise((resolve) => {
    const check = () => {
      const lines = out.split("\n").filter(Boolean);
      if (lines.length >= 2) resolve();
      else setTimeout(check, 20);
    };
    check();
  });
  stdin.end();
  await done;
  const responses = out.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return responses.find((r) => r.id === 2);
}

test("h2a_focus_check, h2a_focus_build, h2a_focus_submit_build and h2a_focus_build_result carry rendererIdentity on success and refusal", async () => {
  await withWorkspaceAsync(async ({ workspaceRoot, storeRoot }) => {
    const server = createMcpServer({
      root: storeRoot,
      workspaceRoot,
      focusVersionStatus: () => ({ servedVersion: H2A_PKG.version, installedVersion: H2A_PKG.version })
    });
    const input = join(workspaceRoot, "valid.json");
    const badInput = join(workspaceRoot, "bad.json");
    const output = join(workspaceRoot, "valid.html");
    const submitOutput = join(workspaceRoot, "submit.html");
    writeFileSync(input, JSON.stringify(readFixture("dossier.template.json")), "utf8");
    const badDoc = readFixture("dossier.template.json");
    delete badDoc.readability;
    writeFileSync(badInput, JSON.stringify(badDoc), "utf8");

    try {
      const checkOk = await server.callTool("h2a_focus_check", { input });
      assert.equal(checkOk.ok, true);
      assertRendererIdentity(checkOk.rendererIdentity);
      assert.equal(checkOk.staleWarning, undefined);

      const checkErr = await server.callTool("h2a_focus_check", { input: badInput });
      assert.equal(checkErr.ok, false);
      assertRendererIdentity(checkErr.rendererIdentity);
      assert.equal(checkErr.staleWarning, undefined);

      const buildOk = await server.callTool("h2a_focus_build", { input, output });
      assert.equal(buildOk.ok, true);
      assertRendererIdentity(buildOk.rendererIdentity);
      assert.equal(buildOk.staleWarning, undefined);
      assert.deepEqual(buildOk.warnings, []);

      const buildErr = await server.callTool("h2a_focus_build", { input: badInput, output });
      assert.equal(buildErr.ok, false);
      assertRendererIdentity(buildErr.rendererIdentity);
      assert.equal(buildErr.staleWarning, undefined);

      const submitted = await server.callTool("h2a_focus_submit_build", { input, output: submitOutput });
      assert.equal(submitted.ok, true);
      assertRendererIdentity(submitted.rendererIdentity);
      assert.equal(submitted.staleWarning, undefined);

      const done = await server.callTool("h2a_focus_build_result", { jobId: submitted.jobId, waitMs: 15_000 });
      assert.equal(done.ok, true);
      assert.equal(done.state, "succeeded");
      assertRendererIdentity(done.rendererIdentity);
      assert.equal(done.staleWarning, undefined);
      assert.deepEqual(done.warnings, []);

      const submitBad = await server.callTool("h2a_focus_submit_build", { input: badInput, output: submitOutput });
      assert.equal(submitBad.ok, true);
      const doneBad = await server.callTool("h2a_focus_build_result", { jobId: submitBad.jobId, waitMs: 15_000 });
      assert.equal(doneBad.ok, false);
      assertRendererIdentity(doneBad.rendererIdentity);
      assert.equal(doneBad.staleWarning, undefined);

      const badArgs = await server.callTool("h2a_focus_submit_build", { input });
      assert.equal(badArgs.ok, false);
      assertRendererIdentity(badArgs.rendererIdentity);

      const vueSubmitted = await server.callTool("h2a_focus_submit_build", {
        input,
        output: join(workspaceRoot, "vue.html"),
        renderer: "vue"
      });
      assert.equal(vueSubmitted.ok, true);
      assertRendererIdentity(vueSubmitted.rendererIdentity, "vue");
      const vueDone = await server.callTool("h2a_focus_build_result", { jobId: vueSubmitted.jobId, waitMs: 15_000 });
      assert.equal(vueDone.ok, true);
      assertRendererIdentity(vueDone.rendererIdentity, "vue");
    } finally {
      await server.focusBuildManager.close();
    }
  });
});

test("when served h2a version is older than installedVersion, all four focus tools warn without refusing", async () => {
  await withWorkspaceAsync(async ({ workspaceRoot, storeRoot }) => {
    const served = "0.98.13-rc.9";
    const installed = "0.98.13-rc.12";
    const server = createMcpServer({
      root: storeRoot,
      workspaceRoot,
      focusVersionStatus: () => ({ servedVersion: served, installedVersion: installed })
    });
    const input = join(workspaceRoot, "valid.json");
    const output = join(workspaceRoot, "valid.html");
    const submitOutput = join(workspaceRoot, "submit.html");
    writeFileSync(input, JSON.stringify(readFixture("dossier.template.json")), "utf8");

    try {
      const checkRes = await server.callTool("h2a_focus_check", { input });
      assert.equal(checkRes.ok, true, "stale renderer must not refuse check");
      assertRendererIdentity(checkRes.rendererIdentity);
      assertStaleWarning(checkRes, served, installed);

      const buildRes = await server.callTool("h2a_focus_build", { input, output });
      assert.equal(buildRes.ok, true, "stale renderer must not refuse build");
      assertRendererIdentity(buildRes.rendererIdentity);
      assertStaleWarning(buildRes, served, installed);

      const submitRes = await server.callTool("h2a_focus_submit_build", { input, output: submitOutput });
      assert.equal(submitRes.ok, true, "stale renderer must not refuse submit");
      assertRendererIdentity(submitRes.rendererIdentity);
      assertStaleWarning(submitRes, served, installed);

      const resultRes = await server.callTool("h2a_focus_build_result", { jobId: submitRes.jobId, waitMs: 15_000 });
      assert.equal(resultRes.ok, true, "stale renderer must not refuse build_result");
      assert.equal(resultRes.state, "succeeded");
      assertRendererIdentity(resultRes.rendererIdentity);
      assertStaleWarning(resultRes, served, installed);
    } finally {
      await server.focusBuildManager.close();
    }
  });
});

test("when served h2a version is newer than installedVersion, no focus-renderer-stale warning is emitted", async () => {
  await withWorkspaceAsync(async ({ workspaceRoot, storeRoot }) => {
    const server = createMcpServer({
      root: storeRoot,
      workspaceRoot,
      focusVersionStatus: () => ({ servedVersion: "0.98.13-rc.14", installedVersion: "0.98.13-rc.12" })
    });
    const input = join(workspaceRoot, "valid.json");
    writeFileSync(input, JSON.stringify(readFixture("dossier.template.json")), "utf8");

    try {
      const checkRes = await server.callTool("h2a_focus_check", { input });
      assert.equal(checkRes.ok, true);
      assert.equal(checkRes.staleWarning, undefined);
      assert.equal(checkRes.warnings, undefined);
    } finally {
      await server.focusBuildManager.close();
    }
  });
});

test("stale warning is detected via real unmanaged npm -g layout (reusing DriftSensor/npmLayoutOf) and surfaced prominently over MCP stdio", async () => {
  await withWorkspaceAsync(async ({ fixtureParent, workspaceRoot, storeRoot }) => {
    const fakePkgDir = join(fixtureParent, "prefix", "lib", "node_modules", "@sentropic", "h2a");
    const fakeDistDir = join(fakePkgDir, "dist");
    mkdirSync(fakeDistDir, { recursive: true });
    const fakeEntry = join(fakeDistDir, "bin.js");
    writeFileSync(fakeEntry, "// fictitious entry\n", "utf8");
    writeFileSync(join(fakePkgDir, "package.json"), JSON.stringify({ name: "@sentropic/h2a", version: "0.98.99" }), "utf8");

    const { readInstalledVersionStatus, evaluateFocusStaleWarning } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/focus-renderer-identity");
    const status = readInstalledVersionStatus(undefined, fakeEntry, "0.98.13-rc.9");
    assert.equal(status.servedVersion, "0.98.13-rc.9");
    assert.equal(status.installedVersion, "0.98.99");
    const warning = evaluateFocusStaleWarning(status);
    assert.ok(warning);
    assert.equal(warning.code, "focus-renderer-stale");

    const input = join(workspaceRoot, "valid.json");
    writeFileSync(input, JSON.stringify(readFixture("dossier.template.json")), "utf8");
    const response = await callStdioTool(
      {
        root: storeRoot,
        workspaceRoot,
        focusVersionStatus: () => ({ servedVersion: "0.98.13-rc.9", installedVersion: "0.98.99" })
      },
      "h2a_focus_check",
      { input }
    );
    assert.ok(response?.result, "expected MCP tool result");
    assert.ok(Array.isArray(response.result.content) && response.result.content.length >= 2, "stale warning must add a prominent content block");
    const parsed = JSON.parse(response.result.content[0].text);
    assert.equal(parsed.ok, true);
    assertRendererIdentity(parsed.rendererIdentity);
    assertStaleWarning(parsed, "0.98.13-rc.9", "0.98.99");
    const banner = response.result.content[1].text;
    assert.match(banner, /WARNING \[focus-renderer-stale\]/);
    assert.ok(banner.includes("0.98.13-rc.9"));
    assert.ok(banner.includes("0.98.99"));
    assert.ok(banner.includes("reload plugins (/reload-plugins) or relaunch the session"));
  });
});

test("central MCP protocol server surfaces focus-renderer-stale prominently in CallToolResult content", async () => {
  await withWorkspaceAsync(async ({ workspaceRoot, storeRoot }) => {
    const { formatCentralToolResult } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central");
    const raw = {
      ok: true,
      documentType: "decision",
      staleWarning: {
        code: "focus-renderer-stale",
        servedVersion: "0.98.13-rc.9",
        installedVersion: "0.98.13-rc.12",
        hint: "reload plugins (/reload-plugins) or relaunch the session",
        message: "WARNING [focus-renderer-stale]: serving @sentropic/h2a 0.98.13-rc.9, but 0.98.13-rc.12 is installed on disk; reload plugins (/reload-plugins) or relaunch the session"
      }
    };
    const formatted = formatCentralToolResult("h2a_focus_check", raw);
    assert.equal(formatted.isError, false);
    assert.equal(formatted.content.length, 2);
    assert.deepEqual(JSON.parse(formatted.content[0].text), raw);
    assert.match(formatted.content[1].text, /WARNING \[focus-renderer-stale\]/);
    assert.ok(formatted.content[1].text.includes("0.98.13-rc.9"));
    assert.ok(formatted.content[1].text.includes("0.98.13-rc.12"));
  });
});
