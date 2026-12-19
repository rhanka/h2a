import { createServer } from "node:http";
import { verify } from "node:crypto";
import { once } from "node:events";
import { FakeBinaryTrunkPeer, createSimulatedTrunkContractProvider } from "./helpers/remote-trunk-peer.js";
import { createRemoteUpRunner, resolveRemoteUpPaths } from "../dist/runtime/remote-agent/up-runner.js";

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { registerClusterCommand } from "../../h2a-runtime/dist/sentropic/cluster-registry.js";
import { writeAuth } from "../../h2a-runtime/dist/sentropic/auth-token.js";
import { loadNodeKey } from "../dist/runtime/remote-agent/node-key.js";
import { isRemoteControlVerb } from "../dist/runtime/remote-agent/service.js";

const { Command } = createRequire(new URL("../../h2a-runtime/package.json", import.meta.url))("commander");

test("remote rejects the retired spelling and has no replacement alias", () => {
  for (const verb of ["enrol", "enroll"]) assert.equal(isRemoteControlVerb(verb), false);
});

async function fixture(t, liveAdapter = false) {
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
      workstation: createWorkstationCommand(liveAdapter ? undefined : fakeSite, () => tty),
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

async function ceremony(t, scenario) {
  const fx = await fixture(t, true);
  const recordPath = join(fx.configDir, "enrollment.json");
  const requests = [];
  const origin = "https://site.blue.example.test";
  const ceremonyRef = "cerem_abcdefghijklmnopqrstuv";
  const approvalUrl = origin + "/enrolment/approve?ceremonyRef=" + ceremonyRef;
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const {sig, ...body} = JSON.parse(text);
    const key = loadNodeKey(fx);
    const action = "enrol.ceremony-" + req.url.split("/").at(-1);
    const payload = {action, ...body};
    const fields = [...new Set([...Object.keys(payload), ...Object.keys(body.clientMeta ?? {})])].sort();
    const valid = verify(null, Buffer.from(JSON.stringify(payload, fields)), key.publicKeyPem, Buffer.from(sig, "base64"));
    requests.push({url: req.url, body, valid, headers: req.headers, persisted: existsSync(recordPath)});
    res.setHeader("Content-Type", "application/json");
    const nonce = "seed" + requests.length;
    if (scenario === "unmounted") {
      res.writeHead(404);
      return res.end("fixture-secret");
    }
    if (scenario === "redirect") {
      res.writeHead(302, {Location: origin + "/untrusted"});
      return res.end("fixture-secret");
    }
    if (requests.length === 1) {
      return res.end(JSON.stringify({
        ceremonyRef, approvalUrl: scenario === "foreign" ? "https://foreign.example.test/" : approvalUrl,
        code: "ABCD234567", fingerprint: scenario === "different key" ? "wrong" : key.fingerprint,
        pollNonce: nonce, expiresAt: new Date(Date.now() + (scenario === "timeout" ? 50 : 60000)).toISOString()
      }));
    }
    if (typeof scenario === "object" && requests.length === 2) return res.end(JSON.stringify(scenario));
    if (scenario === "approved" && requests.length === 2) return res.end(JSON.stringify({status:"pending", pollNonce:nonce}));
    if (scenario === "mixed") return res.end(JSON.stringify({status:"enrolled",pollNonce:nonce,enrolmentRef:"er_fixture",code:"denied"}));
    if (scenario === "denied") return res.end(JSON.stringify({status:"denied", pollNonce:nonce}));
    if (scenario === "replay") return res.end(JSON.stringify({status:"pending", pollNonce:body.pollNonce}));
    res.end(JSON.stringify({status:"enrolled", pollNonce:nonce, enrolmentRef:"er_abcdefghijklmnopqrstuv"}));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) => {
    assert.equal(new URL(url).origin, origin);
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    return localFetch("http://127.0.0.1:" + server.address().port + new URL(url).pathname, init);
  });
  const result = await fx.run(["--confirm","enroll"]);
  return {...fx, ...result, requests, recordPath, approvalUrl, origin};
}

test("signed open and rotating polls wait for a human before durable enrollment and remote up", async t => {
  const fx = await ceremony(t, "approved");
  assert.equal(fx.code, 0, fx.output);
  assert.ok(fx.output.includes(fx.approvalUrl));
  assert.match(fx.output, /ABCD234567/);
  const key = loadNodeKey(fx);
  assert.ok(fx.output.includes(key.fingerprint));
  assert.deepEqual(fx.requests.map(r => r.url), ["open","poll","poll"].map(x => "/enrolment/v1/ceremony/" + x));
  for (const {valid, persisted, headers} of fx.requests) {
    assert.equal(valid, true);
    assert.equal(persisted, false);
    for (const header of ["authorization","cookie","origin"]) assert.equal(headers[header], undefined);
  }
  const [open, first, second] = fx.requests.map(r => r.body);
  assert.equal(open.nodeId, key.nodeId);
  assert.equal(open.userId, "user-blue");
  assert.equal(open.publicKey, Buffer.from(key.publicKeyPem.split("\n")[1], "base64").subarray(-32).toString("base64"));
  assert.equal(open.endpoint, "wss://site.blue.example.test/trunk/v1");
  assert.equal(open.workspaceScope, "personal");
  assert.deepEqual(open.instances, []);
  assert.deepEqual(open.usages, ["sessions.observe"]);
  assert.equal(first.pollNonce, "seed1");
  assert.equal(second.pollNonce, "seed2");
  assert.equal(second.ceremonyRef, first.ceremonyRef);
  const saved = readFileSync(fx.recordPath, "utf8");
  const log = readFileSync(fx.journal,"utf8");
  assert.doesNotMatch(saved + log, /seed|ABCD234567|fixture-secret|PRIVATE KEY|sessions.observe|cerem_/);
  assert.equal(JSON.parse(log).outcome, "enrolled");
  const record = JSON.parse(saved);
  assert.deepEqual(record.acceptedServices, []);
  assert.equal(record.server, fx.origin);
  if (process.platform !== "win32") assert.equal(statSync(fx.recordPath).mode & 0o777, 0o600);
  const up = env => resolveRemoteUpPaths({configDir:fx.configDir, env});
  const paths = up({});
  assert.equal(paths.ok, true);
  assert.deepEqual(paths.enrolment, {nodeId:key.nodeId, meshId:open.meshId, tenantId:open.tenantId,
    enrolmentRef:"er_abcdefghijklmnopqrstuv", endpoint:open.endpoint});
  const root = join(fx.home, "store");
  mkdirSync(root);
  const env = { HOME: fx.home, H2A_REMOTE_CONTROL: "1", H2A_TEST_FAKES: "1" };
  const contract = createSimulatedTrunkContractProvider();
  const peer = new FakeBinaryTrunkPeer({meshId:open.meshId, tenantId:open.tenantId, endpoint:open.endpoint, contract, env});
  peer.registerEnrolment({...paths.enrolment, publicKeyPem:key.publicKeyPem, fingerprint:key.fingerprint});
  const runner = createRemoteUpRunner({root, env, contract, connector:peer.createConnector("enrolled"),
    readNativeInventory: async () => ({complete:true, sessions:[]})});
  try {
    assert.equal(runner.start().ok, true);
    for (let i = 0; i < 100 && runner.status().state !== "ready"; i++)
      await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(runner.status().state, "ready");
  } finally {
    runner.stop("test-finished");
  }
  assert.equal(up({H2A_REMOTE_ENDPOINT:"wss://elsewhere.example.test/trunk/v1"}).ok, false);
  writeFileSync(fx.recordPath, JSON.stringify({...record, fingerprint:"changed"}));
  assert.equal(up({}).ok, false);
  writeFileSync(fx.recordPath, "{");
  assert.equal(up({}).ok, false);
});

for (const [reply, outcome] of [
  [{status: "unknown"}, "unknown"],
  [{status: "unknown", pollNonce: "seed2"}, "invalid poll"],
  [{status: "unknown", enrolmentRef: "er_fixture"}, "invalid poll"],
  [{status: "expired", pollNonce: "seed2"}, "expired"],
  [{status: "pending"}, "invalid poll"],
  [{status: "denied"}, "invalid poll"],
  [{status: "expired"}, "invalid poll"],
  [{status: "enrolled", enrolmentRef: "er_fixture"}, "invalid poll"]
]) {
  test("terminal poll " + JSON.stringify(reply) + " journals " + outcome, async t => {
    const fx = await ceremony(t, reply);
    assert.equal(fx.code, 1);
    assert.deepEqual(fx.requests.map(r => r.url), ["/enrolment/v1/ceremony/open", "/enrolment/v1/ceremony/poll"]);
    assert.equal(existsSync(fx.recordPath), false);
    assert.equal(JSON.parse(readFileSync(fx.journal, "utf8")).outcome, outcome);
    if (outcome === "unknown") {
      assert.match(fx.output, /enrollment request unknown or expired, run h2a cluster enroll again/);
      assert.doesNotMatch(fx.output, /invalid poll|Workstation enrolled/);
    }
  });
}

for (const scenario of ["denied","mixed","unmounted","foreign","different key","redirect","timeout","replay"]) {
  test("admission fails closed without saving a grant on " + scenario, async t => {
    const fx = await ceremony(t, scenario);
    assert.equal(fx.code, 1);
    assert.equal(fx.requests.length, ["denied","mixed","replay"].includes(scenario) ? 2 : 1);
    assert.equal(existsSync(fx.recordPath), false);
    assert.doesNotMatch(fx.output, /foreign.example.test|fixture-secret|seed1/);
    const log = readFileSync(fx.journal, "utf8");
    assert.doesNotMatch(log, /ABCD234567|seed|fixture-secret|PRIVATE KEY/);
    assert.notEqual(JSON.parse(log).outcome, "enrolled");
    if (scenario === "unmounted") assert.match(fx.output, /HTTP 404/);
    if (scenario === "denied") assert.match(fx.output, /denied/);
  });
}
