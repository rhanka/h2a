// Pilot link L3: `up` and `down` under the keyring agent lock, against the fake site peer on loopback. Fictitious data.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runPilotAgentVerb, setRemoteControlKillFlag } from "../dist/runtime/remote-agent/index.js";
import { runRemoteControlVerbAsync } from "../dist/runtime/remote-agent/service.js";
import { createFakeLinkPeer, listenFakeLinkPeer } from "./helpers/remote-link-peer.js";

const base = mkdtempSync(join(process.env.TMPDIR, "link-l3-"));
test.after(() => rmSync(base, { recursive: true, force: true }));
const at = (name, env = { H2A_REMOTE_CONTROL: "1" }) => ({ root: join(base, name, "store"), configDir: join(base, name, "config"), env });
const DOWN = { ok: true, verb: "down", state: "ok" };

test("up holds the agent lock for its whole life, a second up is refused and down stops the agent", async () => {
  const site = await listenFakeLinkPeer(createFakeLinkPeer(), "fictitious-bearer");
  const here = at("one");
  try {
    const published = Promise.withResolvers();
    const task = async (port, stop) => { published.resolve(await port.publishSnapshot({ sessions: [] })); await new Promise((done) => stop.addEventListener("abort", done)); };
    const ports = { station: () => ({ server: site.origin, credential: async () => "fictitious-bearer" }), tasks: [task], log: () => {} };
    setRemoteControlKillFlag(here.root);
    const agent = runPilotAgentVerb("up", here, ports);
    assert.deepEqual(await published.promise, { ok: true }, "up lifted the kill flag left by an earlier run and opened the link");
    assert.equal((await runPilotAgentVerb("up", here, ports)).reason, "agent-already-running");
    assert.deepEqual(await runRemoteControlVerbAsync("down", here), DOWN);
    assert.deepEqual(await agent, { ok: true, verb: "up", state: "ok" });
    assert.deepEqual(readdirSync(join(here.configDir, "remote", "keyring")).filter((file) => !file.startsWith("agent.lock")), [], "no PID file and no stop request left");
    assert.deepEqual(await runRemoteControlVerbAsync("down", here), DOWN, "down without an agent changes nothing");
  } finally { await site.close(); }
});

test("up refuses behind its gates and the agent ends on kill, releasing the lock", async () => {
  const here = at("two");
  const ports = { station: () => ({ server: "https://site.example", credential: () => undefined }), log: () => {} };
  assert.equal((await runRemoteControlVerbAsync("up", { ...at("two", {}), isInteractive: true, confirm: "up" })).reason, "remote-control-disabled");
  assert.equal((await runRemoteControlVerbAsync("up", { ...here, isInteractive: false, confirm: "up" })).reason, "terminal-gate");
  assert.equal((await runRemoteControlVerbAsync("up", { ...here, isInteractive: true })).reason, "terminal-gate", "the confirmation must be typed");
  assert.equal((await runPilotAgentVerb("up", at("two", { ...here.env, H2A_REMOTE_OFF: "1" }), ports)).reason, "killed");
  assert.equal((await runPilotAgentVerb("up", here, { station: () => { throw new Error("no session"); } })).reason, "link-unconfigured");
  assert.equal((await runPilotAgentVerb("up", here, { station: () => ({ server: "http://site.example", credential: () => undefined }) })).reason, "link-unconfigured");
  const running = Promise.withResolvers();
  const agent = runPilotAgentVerb("up", here, { ...ports, log: running.resolve });
  assert.match(await running.promise, /agent running, link to https:\/\/site\.example;/);
  setRemoteControlKillFlag(here.root);
  assert.deepEqual(await agent, { ok: true, verb: "up", state: "ok" });
  assert.deepEqual(await runRemoteControlVerbAsync("down", here), DOWN, "the lock is free again");
});
