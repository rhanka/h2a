import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
const { Command } = createRequire(new URL("../../h2a-runtime/package.json", import.meta.url))("commander");
import { registerClusterCommand } from "../../h2a-runtime/dist/sentropic/cluster-registry.js";
import { writeAuth } from "../../h2a-runtime/dist/sentropic/auth-token.js";
import { loadNodeKey } from "../dist/runtime/remote-agent/node-key.js";
import { isRemoteControlVerb } from "../dist/runtime/remote-agent/service.js";

test("remote rejects the retired spelling and has no replacement alias", () => {
  for (const verb of ["enrol", "enroll"]) assert.equal(isRemoteControlVerb(verb), false);
});

async function fixture(t) {
  const { createWorkstationCommand } = await import("../dist/runtime/workstation.js");
  const home = mkdtempSync(join(process.env.TMPDIR, "cluster-enroll-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const configDir = join(home, ".config", "sentropic", "h2a");
  mkdirSync(configDir, { recursive: true });
  const path = join(configDir, "clusters.json");
  const journal = join(configDir, "enrollment.jsonl");
  const clusters = ["blue", "green"].map(alias => ({
    alias, issuer: `https://auth.${alias}.example.test`, clusterId: `mesh-${alias}`,
    discoveryUrl: `https://${alias}.example.test/discovery`, pairedAt: new Date().toISOString(), trust: "paired",
    resources: { mcp: `https://${alias}.example.test/mcp` },
    endpoints: { remote: `https://site.${alias}.example.test/api`, mcp: `https://${alias}.example.test/mcp` }
  }));
  const seed = defaultAlias => writeFileSync(path, JSON.stringify({ version: 1, defaultAlias, clusters }));
  seed("blue");
  writeFileSync(join(configDir, "config.json"), JSON.stringify({
    federations: clusters.map(({alias, issuer, resources}) => ({name: alias, issuer, mcpUrl: resources.mcp, clientId: "fixture"}))
  }));
  for (const { alias, issuer, resources } of clusters) {
    writeAuth({ issuer, federation: alias, subject: "user-" + alias, server: resources.mcp, resource: resources.mcp,
      expiresAt: new Date(Date.now() + 600000).toISOString(), accessToken: "fixture-secret" }, join(home, ".sentropic"));
  }
  const calls = [];
  const fakeSite = async (site, key) => {
    calls.push({site, key});
    throw new Error("fixture-secret");
  };
  async function run(args, tty = true) {
    let output = "", code = 0;
    const program = new Command().exitOverride();
    const write = line => { output += line; };
    registerClusterCommand(program, { path, out: write, err: write, setExitCode: value => { code = value; },
      workstation: createWorkstationCommand(fakeSite, () => tty),
      sentropic: { env: { HOME: home }, homeDir: () => home, clientVersion: "fixture" } });
    await program.parseAsync(["cluster", "enroll", ...args], { from: "user" });
    return {output, code};
  }
  return {run, seed, calls, configDir, journal, clusters, home, path};
}

test("cluster enroll gates before key creation and never selects an implicit site", async t => {
  const fx = await fixture(t);
  for (const [args, tty] of [[[], true], [["--confirm","yes"], true], [["--confirm","enroll"], false]]) {
    const result = await fx.run(args, tty);
    assert.equal(result.code, 1);
    assert.match(result.output, /interactive terminal.*--confirm enroll/);
  }
  fx.seed(null);
  assert.match((await fx.run(["--confirm","enroll"])).output, /No default cluster/);
  assert.match((await fx.run(["unknown","--confirm","enroll"])).output, /Unknown cluster/);
  fx.clusters[0].trust = "unpaired";
  fx.clusters[0].pairedAt = null;
  fx.seed("blue");
  assert.equal((await fx.run(["--confirm","enroll"])).code, 1);
  assert.equal(fx.calls.length, 0);
  assert.equal(existsSync(join(fx.configDir,"remote")), false);
});

test("cluster enroll binds the login to explicit then default site and journals failed admission without secrets", async t => {
  const fx = await fixture(t);
  for (const alias of ["green","blue"]) {
    const result = await fx.run([...(alias === "green" ? [alias] : []), "--confirm","enroll"]);
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.output, /fixture-secret|PRIVATE KEY/);
    const {site, key} = fx.calls.at(-1);
    assert.equal(site.server, `https://site.${alias}.example.test`);
    assert.equal(site.userId, "user-" + alias);
    assert.equal(key.fingerprint, loadNodeKey(fx).fingerprint);
    assert.equal(key.privateKeyPem, undefined);
  }
  assert.equal(fx.calls[0].key.nodeId, fx.calls[1].key.nodeId);
  const log = readFileSync(fx.journal, "utf8");
  assert.doesNotMatch(log, /fixture-secret|PRIVATE KEY/);
  const rows = log.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, 2);
  for (const [i, {site, key}] of fx.calls.entries()) {
    const {at, ...row} = rows[i];
    assert.ok(Number.isFinite(Date.parse(at)));
    assert.deepEqual(row, {server: site.server, userId: site.userId, fingerprint: key.fingerprint, outcome: "failed"});
  }
  if (process.platform !== "win32") assert.equal(statSync(fx.journal).mode & 0o777, 0o600);
});

test("predefined preprod derives the sibling site from its registered issuer after login and use", async t => {
  const fx = await fixture(t);
  rmSync(fx.path);
  const {loadClusterRegistry} = await import("../../h2a-runtime/dist/sentropic/cluster-registry.js");
  const registry = loadClusterRegistry(fx.path);
  const {issuer, resources} = registry.clusters.find(entry => entry.alias === "preprod");
  writeFileSync(fx.path, JSON.stringify({...registry, defaultAlias: "preprod"}));
  assert.match((await fx.run(["--confirm","enroll"])).output, /cluster login/);
  assert.equal(fx.calls.length, 0);
  writeAuth({ issuer, federation: "preprod", subject: "fixture-user", server: resources.mcp, resource: resources.mcp,
    expiresAt: new Date(Date.now() + 600000).toISOString(), accessToken: "fixture-secret" }, join(fx.home, ".sentropic"));
  const result = await fx.run(["--confirm","enroll"]);
  assert.equal(fx.calls.length, 1, result.output);
  const { site } = fx.calls[0];
  assert.equal(site.meshId, "remote-preprod");
  assert.equal(site.tenantId, "sentropic");
  assert.equal(site.server, issuer.replace(".auth.", ".remote."));
});
