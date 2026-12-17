import test from "node:test";
import assert from "node:assert/strict";
import { verifyEnvelopeSignature } from "../dist/index.js";
import { fixture, source, swarm, muse, launch, scope } from "./helpers/agent-switch.js";

test("selfAndScopedControlCanRequestOnBothSurfaces", async () => {
  const f = fixture();
  for (const actor of [source, swarm]) {
    const cli = await f.cli(actor, launch);
    assert.equal(cli.code, 0, cli.stderr);
    for (const result of [cli.value, await f.mcp(actor, launch), await f.mcp(actor, { agent: source, to: muse },
      { participant: { callAsync: fn => fn() } })]) {
      assert.equal(result.phase, "PREPARE");
      assert.equal(result.holder, source);
      assert.equal(result.source, source);
      assert.match(result.id, /^[a-f0-9-]{36}$/);
      assert.ok(result.next.includes(source));
      assert.ok(result.next.includes("/.h2a/handovers/" + result.id + "/handover.md"));
    }
  }
  assert.equal(f.messages.length, 3);
  for (const [i, envelope] of f.messages.entries()) {
    assert.equal(f.effects[i].backend, "local");
    assert.equal(envelope.target.instance, source);
    assert.ok(verifyEnvelopeSignature(envelope, f.keys[swarm].publicKey, { by: swarm }));
    assert.equal(JSON.parse(envelope.body.text).phase, "REQUEST");
  }
  f.rows[1].roles = ["AGENTS"];
  f.grants.push({ instance: swarm, role: "CONTROL", scope });
  assert.equal((await f.mcp(swarm, launch)).phase, "PREPARE");
});

test("wrongScopeOrStaleSessionHasNoEffects", async () => {
  const f = fixture();
  const deny = async () => {
    assert.equal((await f.cli(swarm, launch)).code, 2);
    assert.ok((await f.mcp(swarm, launch)).error);
    assert.deepEqual(f.effects, []);
  };
  f.rows[1].scopes = ["scope:default"];
  f.grants.push({ instance: swarm, role: "AGENTS", scope });
  await deny();
  f.rows[1].roles.push("AGENTS");
  f.rows[1].scopes = [scope];
  await deny();
  f.rows[1].roles = ["CONTROL"];
  f.sessions[0].mirroredAt = "2026-12-16T11:59:00Z";
  await deny();
  delete f.sessions[0].mirroredAt;
  const stale = f.server(swarm);
  f.sessions[1].sessionId = "replaced";
  assert.ok((await stale.callTool("h2a_agent_switch", launch)).error);
  f.sessions.push({ ...f.sessions[0], sessionId: "ambiguous" });
  await deny();
  f.sessions.pop();
  f.election.claimedBy = null;
  await deny();
  f.election.claimedBy = source;
  f.keys[swarm].privateKey = f.keys[muse].privateKey;
  await deny();
});

test("switch rejects mixed forms, caller overrides, shortcuts and duplicate flags", async () => {
  const f = fixture();
  assert.equal((await f.cli(source, launch, ["--cli", "muse"])).code, 1);
  for (const input of [{ ...launch, agent: "graphlm" }, { ...launch, instance: swarm }, { ...launch, to: muse },
    { ...launch, model: "other" }, { agent: source }, { agent: source, to: swarm }, { ...launch, handover: "../other" }]) {
    assert.ok((await f.mcp(source, input)).error);
  }
  assert.ok((await f.mcp(swarm, { ...launch, handover: "00000000-0000-4000-a000-000000000000" })).error);
  assert.deepEqual(f.effects, []);
});

import { runtimeFixture } from "./helpers/agent-switch.js";
import { createHash } from "node:crypto";

test("emberStartsVisibleAndClaudeKeepsClaim", async () => {
  const f = runtimeFixture(), args = { ...launch, handover: f.id };
  const started = await f.mcp(source, args);
  assert.equal(started.phase, "ATTACH_REQUIRED", started.error);
  assert.equal(started.holder, source);
  assert.equal(f.launched.length, 1);
  const { prompt, ...request } = f.launched[0];
  assert.deepEqual(request, { profile: "muse", model: launch.model, effort: "xhigh", gateway: "off", name: "switch-" + f.id,
    workspace: f.binding.repoMainRoot, h2aSidecar: true, background: true, headless: false });
  assert.match(prompt, /read.only/i);
  assert.ok(prompt.includes(createHash("sha256").update(f.doc.text).digest("hex")));
  assert.match(started.next, /resume .*--attach/);
  assert.equal(f.messages.length, 0);
  const offer = await f.offer();
  assert.equal(offer.phase, "OFFER", offer.error);
  assert.equal(f.launched.length, 1);
  const ready = await f.ready();
  assert.equal(ready.phase, "READY", ready.error);
  assert.equal(ready.holder, source);
  assert.equal(f.checks.length, 1);
  assert.equal(f.checks[0][1].instance, muse);
  assert.equal(f.checks[0][2].env.H2A_SESSION_CLASS, "human");
  assert.equal(f.messages[1].target.instance, source);
  assert.equal(JSON.parse(f.messages[1].body.text).previous, f.messages[0].id);
  assert.ok(f.reads.some(a => a.action === "read" && a.instance === muse));
  await f.ready();
  assert.equal(f.messages.length, 2);
  assert.equal(f.claims[0].instance, source);
});

test("backgroundOrChangedHandoverCannotBeReady", async () => {
  for (const change of [
    f => f.env.H2A_SESSION_CLASS = "background",
    f => f.env.H2A_JOB_ID = "child",
    f => f.registry[2].sessionClass = "background",
    f => f.registry[2].model = "other",
    f => f.registry[2].effort = "low",
    f => f.deps.eligible = () => ({ error: "denied" }),
    f => f.doc.text += "changed\n",
    f => f.sessions[0].sessionId = "new",
    f => f.claims[0].at = "2025-01-01T00:00:00Z",
    f => f.messages[0].body.text += " ",
    f => f.clock.now += 120001,
  ]) {
    const f = runtimeFixture();
    const offer = await f.offer();
    assert.equal(offer.phase, "OFFER", offer.error);
    change(f);
    assert.ok((await f.ready()).error, String(change));
    assert.equal(f.messages.length, 1);
    assert.equal(f.launched.length, 0);
  }
});

test("switch refuses invalid files and inspects an uncertain launch by name only", async () => {
  const f = runtimeFixture(), original = f.doc.text;
  for (const bad of [original.replace(scope, "other"), original.replace(f.id, "other"), original.replace("v1","v2"),
    original.replace(source, muse), original.replace("## 10. Evidence",""), original + "é".repeat(8200)]) {
    f.doc.text = bad;
    assert.ok((await f.offer()).error);
  }
  assert.equal(f.messages.length, 0);
  f.doc.text = original;
  f.deps.run = args => { f.launched.push(args); return { state: f.launched.length === 1 ? "launching" : "unknown" }; };
  const result = await f.mcp(source, { ...launch, handover: f.id });
  assert.ok(result.error);
  assert.deepEqual(f.launched.slice(1), [{ name: "switch-" + f.id }]);
  assert.equal(f.election.conductor, source);
});

test("switch confines private handover files and refuses tracked or linked input", async t => {
  const { mkdirSync, symlinkSync, writeFileSync, rmSync, chmodSync } = await import("node:fs");
  const { join } = await import("node:path");
  const f = runtimeFixture();
  const dir = join(f.binding.repoMainRoot, ".h2a", "handovers", f.id);
  const file = join(dir, "handover.md");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(f.root, { recursive: true }));
  delete f.deps.file;
  f.deps.tracked = () => false;
  writeFileSync(file + ".other", f.doc.text, { mode: 0o600 });
  symlinkSync(file + ".other", file);
  assert.ok((await f.offer()).error);
  rmSync(file);
  writeFileSync(file, f.doc.text, { mode: 0o600 });
  chmodSync(file, 0o644);
  assert.ok((await f.offer()).error);
  chmodSync(file, 0o600);
  f.deps.tracked = () => true;
  assert.ok((await f.offer()).error);
  assert.equal(f.messages.length, 0);
  f.deps.tracked = () => false;
  const offered = await f.offer();
  assert.equal(offered.phase, "OFFER", offered.error);
  writeFileSync(file, f.doc.text.replace("NONE\n\n## 2", "Changed\n\n## 2"));
  assert.ok((await f.offer()).error);
  assert.equal(f.messages.length, 1);
});

test("switch checks launches and eligibility with injected caller observations", async () => {
  const f = runtimeFixture();
  const launchRun = f.deps.run;
  f.deps.run = args => {
    const result = launchRun(args);
    result.session.effectiveModel = "wrong";
    return result;
  };
  assert.ok((await f.mcp(source, { ...launch, handover: f.id })).error);
  f.deps.run = args => ({ state: "launching", launchId: args.name });
  assert.equal((await f.mcp(source, { ...launch, handover: f.id })).phase, "LAUNCHING");
  f.registry[2].sessionClass = "background";
  assert.ok((await f.offer()).error);
  f.registry[2].sessionClass = "human";
  const offered = await f.cli(source, { agent: source, to: muse, handover: f.id });
  assert.equal(offered.value.phase, "OFFER", offered.stdout);
  const ready = await f.cli(muse, { agent: muse, ready: f.messages[0].id });
  assert.equal(ready.value.phase, "READY", ready.stdout);
  assert.equal(f.checks[0][2].identity.sessionId, f.sessions[2].sessionId);
});
