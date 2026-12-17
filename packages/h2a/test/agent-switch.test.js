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
