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

import { governanceFixture } from "./helpers/agent-switch.js";
import { randomUUID } from "node:crypto";

function verifiedTransfer(f) {
  return async (from, to, id, beforeConfirmation = () => {}) => {
    const offer = await f.mcp(from, { agent: from, to, handover: id });
    assert.equal(offer.phase, "OFFER", offer.error);
    const ready = await f.turn(to, "ready");
    assert.equal(ready.phase, "READY", ready.error);
    const readyRef = f.last();
    assert.equal(f.election.claimedBy, from);
    const release = await f.turn(from, "release");
    assert.equal(release.phase, "RELEASED", release.error);
    assert.equal(release.holder, null);
    assert.equal(f.election.claimedBy, null);
    const releasedRef = f.last(), data = JSON.parse(f.messages.at(-1).body.text);
    assert.equal(data.previous, readyRef);
    assert.equal(data.releasedAt, f.events.at(-1).at);
    const claim = await f.turn(to, "claim");
    assert.equal(claim.phase, "CLAIMED", claim.error);
    assert.equal(claim.holder, to);
    assert.equal(f.claims.length, 1);
    assert.equal(f.claims[0].instance, to);
    const claimed = f.last();
    assert.equal(JSON.parse(f.messages.at(-1).body.text).previous, releasedRef);
    assert.equal(f.writes.at(-1).options.identity.instance, to);
    assert.equal(f.writes.at(-1).options.env.H2A_SESSION_CLASS, "human");
    assert.deepEqual(f.writes.slice(-2).map(w => w.args), [from, to].map(instance => ({ instance, workspacePath: f.binding.repoMainRoot })));
    const ack = await f.turn(from, "release", readyRef);
    assert.equal(ack.phase, "ACK", ack.error);
    assert.equal(JSON.parse(f.messages.at(-1).body.text).previous, claimed);
    beforeConfirmation();
    f.reply(to, from, { phase: "CONFIRMED", id, previous: f.last(), address: to, evidence: "CI run 42 passed", decision: "accept lane A", go: "owner review outstanding" });
    const confirmed = await f.turn(to, "claim", releasedRef);
    assert.equal(confirmed.phase, "CONFIRMED", confirmed.error);
    assert.ok(confirmed.next.includes("STOP_PENDING"));
    assert.equal(f.election.conductor, to);
    assert.equal(confirmed.holder, to);
    return confirmed;
  };
}

test("claudeReleasesThenMuseWinsAndHandsBack", async () => {
  const f = governanceFixture(), transfer = verifiedTransfer(f);
  await transfer(source, muse, f.id);
  const revision = randomUUID();
  f.doc.text = f.handover(muse, f.claims[0].at, revision, "claude", "opus");
  await transfer(muse, source, revision);
  assert.deepEqual(f.writes.map(w => w.type), ["release", "claim", "release", "claim"]);
  assert.ok(f.electionReads.filter(o => o.gitCommonDir === f.binding.gitCommonDir).length >= 8);
  assert.ok(f.electionReads.filter(o => o.workspacePath === f.binding.repoMainRoot).length >= 8);
});

test("rivalOrLostReplyStopsWorkWithoutClearing", async () => {
  for (const mode of ["rival", "lost", "fallback", "legacy", "stale", "disagree", "claim lost", "gap", "tamper"]) {
    const f = governanceFixture();
    await f.offer();
    await f.ready();
    const readyRef = f.last(), send = f.deps.send, write = f.deps.claim;
    if (mode === "fallback") f.election.candidates.push({ instance: swarm, roles: ["CONDUCTOR"] });
    if (mode === "legacy") f.claims.push({ instance: swarm, at: f.claims[0].at });
    if (mode === "stale") f.sessions[2].sessionId = "changed";
    if (mode === "tamper") f.messages[0].body.text += " ";
    if (mode === "disagree") f.deps.lookup = () => ({ conductor: null, claimedBy: null });
    if (mode === "lost") f.deps.send = () => ({ error: "delivery unknown" });
    const released = await f.turn(source, "release");
    if (["rival", "claim lost", "gap"].includes(mode)) {
      assert.equal(released.phase, "RELEASED", released.error);
      if (mode === "gap") f.events.push({ ...f.events.at(-1), instance: swarm });
      if (mode === "claim lost") f.deps.send = () => ({ error: "lost" });
      if (mode === "rival") f.deps.claim = (...args) => {
        write(...args);
        f.claims.unshift({ instance: swarm, at: f.events[0].at });
        f.election.conductor = f.election.claimedBy = swarm;
        return f.election;
      };
      const result = await f.turn(muse, "claim");
      assert.equal(result.phase, "RECOVERY_REQUIRED", mode);
      assert.equal(f.writes.length, mode === "gap" ? 1 : 2);
      assert.equal(f.election.conductor, mode === "gap" ? null : mode === "rival" ? swarm : muse);
    } else {
      assert.equal(released.phase, "RECOVERY_REQUIRED", mode);
      assert.equal(f.writes.length, mode === "lost" ? 1 : 0);
      assert.equal(f.election.conductor, mode === "lost" ? null : source);
    }
    const count = f.writes.length;
    f.deps.send = send;
    await f.turn(source, "release", readyRef);
    assert.equal(f.writes.length, count, mode);
    assert.equal(f.writes.filter(w => w.type === "release" && w.args.instance !== source).length, 0);
  }
});

test("switch requires the same live result for the initiator and incumbent", async () => {
  const f = governanceFixture();
  f.registry[0].id = "graphlm-local";
  const opening = await f.mcp(swarm, launch);
  const id = opening.id, request = f.last();
  f.doc.text = f.handover(source, f.claims[0].at, id);
  const offer = await f.mcp(source, { agent: source, to: muse, handover: id });
  assert.equal(offer.phase, "OFFER", offer.error);
  assert.equal(JSON.parse(f.messages.at(-1).body.text).previous, request);
  await f.turn(muse, "ready");
  const ready = f.last();
  const forbidden = await f.turn(swarm, "release", ready);
  assert.equal(forbidden.phase, "RECOVERY_REQUIRED");
  assert.equal(f.writes.length, 0);
  assert.equal((await f.turn(source, "release", ready)).phase, "RELEASED");
  const released = f.last();
  assert.equal((await f.turn(muse, "claim")).phase, "CLAIMED");
  assert.equal((await f.turn(muse, "claim", released)).phase, "CLAIMED");
  assert.equal((await f.turn(source, "release", ready)).phase, "ACK");
  const previous = f.last(), confirm = { phase: "CONFIRMED", id, previous, address: muse,
    evidence: "CI 505 succeeded", decision: "accept lane A", go: "NONE" };
  assert.equal((await f.turn(source, "release", ready)).phase, "ACK");
  assert.equal(f.last(), previous);
  f.reply(muse, source, confirm);
  assert.equal((await f.turn(muse, "claim", released)).phase, "ACK");
  f.reply(muse, swarm, confirm);
  const final = await f.turn(muse, "claim", released);
  assert.equal(final.phase, "CONFIRMED", final.error);
  assert.ok(final.evidence.includes(confirm.evidence));
  assert.match(final.next, /h2a stop graphlm-local --reason agent-switch/);
  f.registry.push({ ...f.registry[0], kind: "remote" });
  const ambiguous = await f.turn(muse, "claim", released);
  assert.ok(ambiguous.next.includes("STOP_PENDING"));
  assert.doesNotMatch(ambiguous.next, /h2a stop/);
  assert.equal(f.writes.length, 2);
});

test("switch rejects a different release event, failed read or ineligible central identity", async () => {
  const f = governanceFixture();
  const central = { participant: { callAsync: fn => fn() } };
  f.env.H2A_SESSION_CLASS = "background";
  // The pre-append checks must reject before a workspace lookup. No path or id is supplied here.
  const denied = await f.server(muse, central).callTool("h2a_conductor_claim", { instance: muse });
  assert.match(denied.error, /background/);
  f.env.H2A_SESSION_CLASS = "human";
  const mismatch = await f.server(source, central).callTool("h2a_conductor_claim", { instance: muse });
  assert.match(mismatch.error, /does not match/);
  await f.offer();
  await f.ready();
  const ready = f.last();
  const read = f.deps.lookup;
  f.deps.lookup = () => ({ error: "unknown" });
  assert.equal((await f.turn(source, "release")).phase, "RECOVERY_REQUIRED");
  assert.equal(f.writes.length, 0);
  f.deps.lookup = read;
  const released = await f.cli(source, { agent: source, release: ready });
  assert.equal(released.value.phase, "RELEASED");
  f.events.at(-1).at = f.events[0].at;
  assert.equal((await f.turn(muse, "claim")).phase, "RECOVERY_REQUIRED");
  assert.equal(f.writes.length, 1);
});

test("switch refuses handback to an unrelated registered Claude", async () => {
  const f = governanceFixture();
  f.election.conductor = f.election.claimedBy = muse;
  f.claims[0].instance = muse;
  f.doc.text = f.handover(muse, f.claims[0].at, f.id, "claude", "opus");
  assert.ok((await f.mcp(muse, { agent: muse, to: source, handover: f.id })).error);
  assert.deepEqual(f.writes, []);
  assert.equal(f.messages.length, 0);
});

import { join } from "node:path";
import { mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";

function paneFixture() {
  const f = governanceFixture(), writes = [];
  f.env.REMOTE_CLI_CONFIG_HOME = f.root;
  f.registry[0].convId = randomUUID();
  f.registry[2].convId = randomUUID();
  f.deps.writePortfolioPin = args => {
    writes.push(args);
    return { ok: true, status: "saved", changed: true };
  };
  const confirm = change => verifiedTransfer(f)(source, muse, f.id, () => {
    assert.deepEqual(writes, [], "no pane writes through ACK");
    change?.();
  });
  return { ...f, confirm, paneWrites: writes };
}

test("missingReceiverIdPreservesConfirmedHolder", async () => {
  const f = paneFixture();
  delete f.registry[2].convId;
  const result = await f.confirm();
  assert.equal(result.pane?.status, "warning");
  assert.match(result.pane.warning, /verify.*conversation/i);
  assert.deepEqual(f.paneWrites, []);
  assert.deepEqual(f.writes.map(w => w.type), ["release", "claim"]);
});

test("switchUsesInjectedConfigHome", async t => {
  for (const dir of ["h2a", "remote-cli"]) {
    const f = paneFixture(), configDir = join(f.root, ".config", "sentropic", dir);
    mkdirSync(configDir, { recursive: true });
    t.after(() => rmSync(f.root, { recursive: true }));
    const configPath = join(configDir, "config.json");
    const resolved = [];
    if (dir === "remote-cli") {
      f.deps.resolveConfigPath = env => {
        resolved.push(env.REMOTE_CLI_CONFIG_HOME);
        return join(env.REMOTE_CLI_CONFIG_HOME, "custom.json");
      };
    }
    const result = await f.confirm();
    assert.deepEqual(resolved, dir === "remote-cli" ? [f.root] : []);
    assert.deepEqual(f.paneWrites.map(({ switchProof, ...args }) => args), [{
      action: "replace", configPath: dir === "h2a" ? configPath : join(f.root, "custom.json"),
      convId: f.registry[0].convId, replacement: f.registry[2].convId,
    }]);
    assert.equal(result.pane.status, "updated");
  }
});

test("pane requires the same exact participants at release and confirmation", async () => {
  for (const change of [
    f => f.registry[0].convId = randomUUID(),
    f => f.registry[2].convId = randomUUID(),
    f => f.registry[0].id = "other-run",
    f => f.registry[2].label = f.registry[2].convId,
    f => f.registry.push({ ...f.registry[0], id: "other-run" }),
  ]) {
    const f = paneFixture();
    const result = await f.confirm(() => change(f));
    assert.equal(result.pane.status, "warning", String(change));
    assert.deepEqual(f.paneWrites, []);
  }
  const late = paneFixture();
  delete late.registry[2].convId;
  const release = late.deps.release;
  late.deps.release = (...args) => {
    late.registry[2].convId = randomUUID();
    return release(...args);
  };
  assert.equal((await late.confirm()).pane.status, "warning");
  assert.deepEqual(late.paneWrites, []);
  for (const change of [
    f => delete f.registry[0].convId,
    f => f.registry[2].convId = f.registry[2].label = "receiver",
    f => f.registry[0].convId = f.sessions[0].sessionId,
    f => f.registry[2].convId = muse,
    f => f.registry[2].convId = " ",
    f => f.registry[0].id = "unrelated-run",
  ]) {
    const f = paneFixture();
    change(f);
    const result = await f.confirm();
    assert.equal(result.pane.status, "warning", String(change));
    assert.deepEqual(f.paneWrites, []);
  }
});

test("layout conflicts and I/O failures leave the confirmed election intact", async () => {
  for (const error of ["resolve", "write", "conflict"]) {
    const f = paneFixture();
    const fail = () => { throw new Error("private details"); };
    if (error === "resolve") f.deps.resolveConfigPath = fail;
    if (error === "write") f.deps.writePortfolioPin = fail;
    if (error === "conflict") f.deps.writePortfolioPin = () => ({ ok: false, status: "ambiguous", reason: "duplicate" });
    const result = await f.confirm();
    assert.equal(result.pane.status, "warning");
    assert.match(result.pane.warning, /check.*layout/i);
    assert.doesNotMatch(result.pane.warning, /private details/);
    assert.equal(result.error, undefined);
    assert.deepEqual(f.writes.map(w => w.type), ["release", "claim"]);
  }
});

test("same conversation and unpinned source are pane no-ops", async () => {
  const same = paneFixture();
  same.registry[2].convId = same.registry[0].convId;
  assert.equal((await same.confirm()).pane.status, "noop");
  assert.deepEqual(same.paneWrites, []);
  const unpinned = paneFixture();
  unpinned.deps.writePortfolioPin = () => ({ ok: false, status: "not-found", reason: "not-pinned" });
  assert.equal((await unpinned.confirm()).pane.status, "noop");
});

test("default pane writer moves only the pinned source after confirmation", async t => {
  for (const pinned of [false, true]) {
    const f = paneFixture(), dir = join(f.root, ".config", "sentropic", "remote-cli");
    mkdirSync(dir, { recursive: true });
    t.after(() => rmSync(f.root, { recursive: true }));
    const path = join(dir, "config.json");
    const config = JSON.stringify({ layout: { groups: [{ title: "Garden", pinned: pinned ? [{ convId: f.registry[0].convId, label: "Garden lead" }] : [] }] } });
    writeFileSync(path, config);
    delete f.deps.writePortfolioPin;
    const result = await f.confirm(() => assert.equal(readFileSync(path, "utf8"), config));
    assert.equal(result.pane.status, pinned ? "updated" : "noop");
    assert.equal(result.holder, muse);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).layout.groups[0].pinned,
      pinned ? [{ convId: f.registry[2].convId, label: "Garden lead" }] : []);
  }
});

async function attendedPane(t) {
  const f = paneFixture();
  delete f.deps.writePortfolioPin;
  mkdirSync(f.root, { recursive: true });
  t.after(() => rmSync(f.root, { recursive: true }));
  const path = join(f.root, "layout.json");
  f.deps.resolveConfigPath = () => path;
  const before = { layout: { groups: [{ title: "Garden", pinned: [
    { convId: f.registry[2].convId, label: "Second", color: "blue" },
    { convId: "worker", label: "Worker" },
    { convId: f.registry[0].convId, label: "First", role: "conductor" },
  ] }] } };
  writeFileSync(path, JSON.stringify(before));
  assert.equal((await f.confirm()).pane.status, "updated");
  const reverseId = randomUUID();
  f.doc.text = f.handover(muse, f.claims[0].at, reverseId, "claude", "opus");
  const handback = () => verifiedTransfer(f)(muse, source, reverseId);
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  const journal = () => readFileSync(join(f.root, "policy-journal.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  return { f, before, path, read, journal, handback, reverseId };
}

test("handbackRestoresBothSlotsOnce", async t => {
  const { f, before, read, journal, handback, reverseId } = await attendedPane(t);
  assert.equal(read().layout.groups[0].pinned.length, 2);
  assert.equal((await handback()).pane.status, "updated");
  assert.deepEqual(read(), before);
  const entries = journal();
  const [forward, reverse] = entries.filter(e => e.pane).map(e => e.pane);
  assert.equal(forward.id, f.id);
  assert.equal(forward.scope, scope);
  assert.equal(forward.sourceRun, source);
  assert.equal(forward.receiverRun, muse);
  assert.equal(forward.groupKey, "title:Garden");
  assert.equal(reverse.id, reverseId);
  assert.equal(reverse.reverseOf, f.id);
  const release = f.messages.find(e => {
    const body = JSON.parse(e.body.text);
    return body.phase === "RELEASED" && body.id === reverseId;
  });
  const replay = await f.turn(source, "claim", release.id);
  assert.equal(replay.phase, "CONFIRMED");
  assert.equal(replay.pane.status, "noop");
  assert.deepEqual(read(), before);
  assert.deepEqual(journal(), entries);
});

test("ownerEditStopsReversal", async t => {
  for (const remove of [false, true]) {
    const { path, read, journal, handback } = await attendedPane(t);
    const edited = read(), pins = edited.layout.groups[0].pinned;
    if (remove) pins.pop();
    else pins.at(-1).label = "Owner choice";
    writeFileSync(path, JSON.stringify(edited));
    const entries = journal();
    const result = await handback();
    assert.equal(result.holder, source);
    assert.equal(result.pane.status, "warning");
    assert.deepEqual(read(), edited);
    assert.deepEqual(journal(), entries);
  }
});

test("a changed returning conversation cannot consume the forward receipt", async t => {
  const { f, read, handback } = await attendedPane(t);
  const prior = read();
  f.registry[0].convId = randomUUID();
  assert.equal((await handback()).pane.status, "warning");
  assert.deepEqual(read(), prior);
});

test("ambiguous signed release history leaves the pane alone on handback", async t => {
  const { f, read, handback } = await attendedPane(t);
  const prior = read();
  const release = f.messages.map(e => JSON.parse(e.body.text)).find(b => b.phase === "RELEASED");
  f.reply(source, muse, { ...release, id: randomUUID() });
  assert.equal((await handback()).pane.status, "warning");
  assert.deepEqual(read(), prior);
});
