import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { runCentralMcpServe } from "../dist/cli.js";
import { provisionBridgeLock } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock";
import { centralMcpMarkerPath } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-discovery";
import * as policy from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-policy";
import { configuration, entry } from "./helpers/engram-memory-contract.js";

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "h2a-memory-central-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "store");
  const runtimeBase = join(dir, "runtime");
  const physicalPrefix = join(dir, "prefix");
  const env = { HOME: join(dir, "home"), REMOTE_CLI_CONFIG_HOME: join(dir, "config-home") };
  const configPath = join(env.REMOTE_CLI_CONFIG_HOME, ".config", "sentropic", "h2a", "config.json");
  for (const path of [root, runtimeBase, physicalPrefix, env.HOME, dirname(configPath)]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  return { dir, root, runtimeBase, physicalPrefix, env, configPath };
}

function installHostFixture(t, dir) {
  const fixture = new URL("./helpers/engram-memory-contract.js", import.meta.url);
  const host = new URL("../dist/memory/host-adapter.js", import.meta.url);
  const modulePath = join(dir, "host.mjs");
  writeFileSync(modulePath, `
    import { fixture } from ${JSON.stringify(fixture.href)};
    export function createH2AMemoryHostAdapterV1({ hostBindingRef }) {
      if (hostBindingRef !== "memory-pilot") throw new Error("fixture host is unbound");
      return { contract: "sentropic.h2a-memory-host/v1", ...fixture().memory,
        async resolveSession() {}, async callTool() {}, async ingest() {} };
    }
  `);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(specifier === "@sentropic/cluster-mesh" && context.parentURL === host.href
        ? modulePath : specifier, context);
    }
  });
  t.after(() => hooks.deregister());
}

async function serve(f, requireMemory) {
  const controller = new AbortController();
  const stderr = new PassThrough();
  const markerPath = centralMcpMarkerPath({ runtimeBase: f.runtimeBase });
  let log = "";
  let descriptorDigest;
  stderr.on("data", chunk => { log += chunk; });
  const states = [];
  const code = await runCentralMcpServe({
    supervised: "true", root: f.root, "runtime-base": f.runtimeBase
  }, {
    stderr, env: f.env, physicalPrefix: f.physicalPrefix, signal: controller.signal, requireMemory,
    onStateChange(state) {
      states.push(state);
      if (state === "SERVING") {
        controller.abort();
        if (existsSync(markerPath)) descriptorDigest = JSON.parse(readFileSync(markerPath, "utf8")).descriptorDigest;
      }
    }
  });
  return { code, log, states, descriptorDigest, markerPath };
}

test("isMemoryConfigured returns false on ENOENT, true when h2a.memory is present, and throws on malformed central config JSON", t => {
  const { env, configPath } = scratch(t);
  assert.equal(typeof policy.isMemoryConfigured, "function");
  assert.equal(policy.isMemoryConfigured(env), false);
  for (const value of [null, [], { h2a: [] }, { h2a: { central: {} } }]) {
    writeFileSync(configPath, JSON.stringify(value));
    assert.equal(policy.isMemoryConfigured(env), false);
  }
  for (const memory of [null, false, {}, { bridgeLockPath: join(configPath, "missing-lock") }]) {
    writeFileSync(configPath, JSON.stringify({ h2a: { memory } }));
    assert.equal(policy.isMemoryConfigured(env), true);
  }
  writeFileSync(configPath, "{");
  const check = error => error.message.startsWith(`cannot read central configuration ${configPath}: `);
  assert.throws(() => policy.isMemoryConfigured(env), check);
  rmSync(configPath);
  mkdirSync(configPath);
  assert.throws(() => policy.isMemoryConfigured(env), check);
});

const settings = { hostScope: "host-demo", purposeRef: "purpose-demo", hostBindingRef: "memory-pilot" };
const config = memory => JSON.stringify({ h2a: { memory } });
const lockOptions = lockPath => ({
  lockPath, host: "claude", profile: "default", bridge: { command: "h2a", args: [] }
});

test("runCentralMcpServe with requireMemory: true exits 1 without creating marker when h2a.memory is absent, malformed, or lacks a memory-selecting bridgeLockPath", {
  skip: process.platform !== "linux"
}, async t => {
  const f = scratch(t);
  installHostFixture(t, f.dir);
  const defaultLock = join(f.dir, "default.lock.json");
  const memoryLock = join(f.dir, "memory.lock.json");
  provisionBridgeLock(lockOptions(defaultLock));
  provisionBridgeLock({ ...lockOptions(memoryLock), memory: { entry, config: configuration } });
  const tampered = JSON.parse(readFileSync(memoryLock, "utf8"));
  tampered.entries[entry.id].config.hostBindingRef = "other-host";
  writeFileSync(memoryLock, JSON.stringify(tampered));
  for (const [name, body, diagnostic] of [
    ["absent", "{}", /requireMemory.*h2a\.memory/],
    ["malformed JSON", "{", /cannot read central configuration/],
    ["malformed setting", config(null), /invalid_parameters/],
    ["invalid policy", config({ ...settings, timeoutMs: 0 }), /invalid_parameters/],
    ["unbound host", config({ ...settings, hostBindingRef: "unbound" }), /fixture host is unbound/],
    ["missing lock", config(settings), /requireMemory.*bridgeLockPath/],
    ["lock selects no memory", config({ ...settings, bridgeLockPath: defaultLock }), /requireMemory.*bridgeLockPath/],
    ["lock failed validation", config({ ...settings, bridgeLockPath: memoryLock }), /integrity_mismatch/]
  ]) {
    await t.test(name, async () => {
      writeFileSync(f.configPath, body);
      const result = await serve(f, true);
      assert.equal(result.code, 1, result.log);
      assert.match(result.log, diagnostic);
      assert.deepEqual(result.states, []);
      assert.equal(result.descriptorDigest, undefined);
      assert.equal(existsSync(result.markerPath), false);
    });
  }
});

test("runCentralMcpServe starts with a validated memory lock or with memory optional", {
  skip: process.platform !== "linux"
}, async t => {
  const f = scratch(t);
  installHostFixture(t, f.dir);
  const lockPath = join(f.dir, "memory.lock.json");
  provisionBridgeLock({ ...lockOptions(lockPath), memory: { entry, config: configuration } });
  let memoryDescriptor;
  for (const [requireMemory, body] of [
    [true, config({ ...settings, bridgeLockPath: lockPath })],
    [undefined, config(null)],
    [false, config(null)]
  ]) {
    writeFileSync(f.configPath, body);
    const result = await serve(f, requireMemory);
    assert.equal(result.code, 0, result.log);
    assert.ok(result.descriptorDigest, result.log);
    if (requireMemory) memoryDescriptor = result.descriptorDigest;
    else {
      assert.notEqual(result.descriptorDigest, memoryDescriptor);
      assert.match(result.log, /memory is not configured: invalid_parameters/);
    }
  }
});
