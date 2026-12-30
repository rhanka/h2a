import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, openSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalStore, parseSignedDriveInstruction, verifyEnvelopeSignature } from "../../dist/index.js";
import { waitForIdentity } from "./identity-readiness.js";

if (process.argv.includes("--version")) {
  console.log("1.5.17");
  process.exit(0);
}
// The terminal closes with the test, and takes the provider's errors with it.
process.on("uncaughtExceptionMonitor", error => appendFileSync("provider.log", error.stack + "\n"));
assert.equal(process.env.H2A_NATIVE_TARGET_SESSION, undefined);
assert.ok(process.stdin.isTTY && process.stdout.isTTY);
process.stdin.setRawMode(true);
const draw = text => process.stdout.write(`\x1b[2J\x1b[H❯ ${text}\r\n  muse-spark-1.3 · high · ~/orchard`);
draw("");
writeFileSync("agent.pid", String(process.pid));
let input = "";
process.stdin.on("data", bytes => {
  appendFileSync("input", bytes);
  input += bytes;
  if (input === "unfinished") draw(input);
});
const deadline = Date.now() + 30_000;
while (!existsSync("start-provider")) {
  if (Date.now() > deadline) throw Error("provider launch barrier timed out");
  await delay(20);
}
const env = { ...process.env };
if (existsSync("other-launch")) env.H2A_NATIVE_PRESENCE_BINDING = "muse:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
if (existsSync("no-binding")) delete env.H2A_NATIVE_PRESENCE_BINDING;
const host = existsSync("no-host") ? [] : ["--host", "muse"];
const autoOpen = existsSync("no-auto-open") ? [] : ["--auto-open", "--wake", "auto"];
const child = spawn("h2a", ["mcp-serve", ...host, ...autoOpen],
  { env, stdio: ["pipe", "pipe", openSync("provider.log", "a")] });
const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
let seq = 0;
async function call(name, args) {
  const id = ++seq;
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
  for (;;) {
    const { done, value } = await responses.next();
    assert.equal(done, false);
    const reply = JSON.parse(value);
    if (reply.id !== id) continue;
    assert.equal(reply.error, undefined);
    assert.ok(!reply.result.isError, reply.result.content[0].text);
    return JSON.parse(reply.result.content[0].text);
  }
}
if (!autoOpen.length) {
  const status = await call("h2a_identity_status", {});
  assert.equal(status.state, "identity_disabled");
  writeFileSync("disabled", "");
  await once(child, "exit");
  process.exit(0);
}
const identity = await waitForIdentity(() => call("h2a_identity_status", {}));
assert.equal(identity.signingAvailable, true);
const { instance } = identity;
writeFileSync("signer", instance);
while (!input.includes("\r") || !existsSync("verified")) {
  if (existsSync("stop-provider")) {
    child.stdin.end();
    break;
  }
  await delay(20);
}
if (input.includes("\r") && existsSync("verified")) {
  assert.equal(parseSignedDriveInstruction(input.slice(0, -1))?.payload.instruction, "h2a inbox has pending mail.");
  const { envelopes } = await call("h2a_inbox", { instance, action: "read" });
  assert.equal(envelopes.length, 1);
  const [mail] = envelopes;
  const store = createLocalStore({ root: process.env.H2A_ROOT });
  const by = mail.actor.instance;
  assert.ok(store.listInstanceKeys(by).some(key => verifyEnvelopeSignature(mail, key, { by })));
  const popped = await call("h2a_inbox", { instance, action: "pop", envelopeId: mail.id });
  assert.deepEqual(popped.envelope, mail);
  writeFileSync("received", mail.id);
}
