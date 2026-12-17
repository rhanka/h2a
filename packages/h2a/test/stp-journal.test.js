import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPrompt } from "../../cli/src/agent/prompt.mjs";

const journal = () => import("../../cli/src/agent/journal.mjs");
const turn = { type: "commit", model: "fixture", prompt: "hello", content: "world" };

function fixture(t) {
  const tmp = fileURLToPath(new URL("../../../tmp/", import.meta.url));
  mkdirSync(tmp, { recursive: true });
  const home = mkdtempSync(join(tmp, "stp-journal-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, env: { HOME: home, XDG_STATE_HOME: join(home, "state") } };
}

test("torn-tail-no-replay", async (t) => {
  const scope = fixture(t);
  const root = join(scope.env.XDG_STATE_HOME, "sentropic", "stp");
  let sessionId, atOutput;
  const status = await runPrompt(["-p", turn.prompt], {
    env: scope.env, error: assert.fail,
    turn: async (request) => {
      sessionId = request.sessionId;
      request.onModel(turn.model);
      return turn.content;
    },
    log: (answer) => {
      assert.equal(answer, turn.content);
      atOutput = existsSync(root) ? readdirSync(root, { recursive: true })
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => readFileSync(join(root, name), "utf8")) : [];
    },
  });
  assert.equal(status, 0);
  assert.equal(atOutput.length, 1);
  assert.deepEqual(JSON.parse(atOutput[0]), turn, "commit must precede stdout");
  const { openJournal, recoverJournal } = await journal();
  const writer = openJournal(scope, sessionId);
  const { path } = writer;
  const prefix = readFileSync(path);
  writer.append({ type: "intent", callId: "effect-1" });
  writer.close();
  assert.deepEqual(readFileSync(path).subarray(0, prefix.length), prefix);
  // A syntactically valid outcome without its newline is still torn.
  appendFileSync(path, JSON.stringify({ type: "outcome", callId: "effect-1" }));
  const evidence = readFileSync(path);
  for (let restart = 0; restart < 2; restart++) {
    const state = recoverJournal(scope, sessionId);
    assert.deepEqual(state.commits, [turn]);
    assert.deepEqual(state.unresolved, ["effect-1"]);
    assert.equal(state.quarantined, true);
    assert.throws(() => openJournal(scope, sessionId), /quarantin/i);
    assert.deepEqual(readFileSync(path), evidence);
  }
});

test("torn commits and interrupted tool groups never enter recovered history", async (t) => {
  const scope = fixture(t);
  const { openJournal, recoverJournal } = await journal();
  for (const [index, tail] of ["", '{"type":', JSON.stringify(turn), Buffer.from([0xf0, 0x9f])].entries()) {
    const id = "session-" + index;
    const writer = openJournal(scope, id);
    writer.append(turn);
    writer.append({ type: "intent", callId: "write" });
    writer.append({ type: "outcome", callId: "write", result: "done" });
    writer.close();
    appendFileSync(writer.path, tail);
    const state = recoverJournal(scope, id);
    assert.deepEqual(state.commits, [turn]);
    assert.deepEqual(state.unresolved, []);
    assert.equal(state.quarantined, true);
  }
});

test("one private writer per canonical scope, bounded records, scrubbed disk content", async (t) => {
  const scope = fixture(t);
  const { openJournal, recoverJournal } = await journal();
  const writer = openJournal(scope, "sample");
  t.after(() => writer.close());
  assert.equal(statSync(writer.path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(writer.path)).mode & 0o777, 0o700);
  assert.throws(() => openJournal(scope, "sample"), /busy/i);
  assert.throws(() => openJournal(scope, "../foreign"));
  for (const field of ["profile", "tenant", "principal", "workspace"]) {
    const other = openJournal({ ...scope, [field]: "other" }, "sample");
    assert.notEqual(other.path, writer.path);
    other.close();
  }
  assert.throws(() => writer.append({ ...turn, content: "é".repeat(2 ** 20) }), /limit|large/i);
  assert.equal(statSync(writer.path).size, 0);
  writer.append({ type: "intent", callId: "tool", args: { apiKey: "fake-one" } });
  assert.throws(() => writer.append(turn));
  writer.append({ type: "outcome", callId: "tool", result: "Bearer fake-two" });
  writer.append({ ...turn, prompt: "\x1b[31mhi\x1b[0m\x07", content: "gw-v2-fake-three" });
  const raw = readFileSync(writer.path, "utf8");
  assert.doesNotMatch(raw, /fake-|\\u001b|\\u0007/);
  const state = recoverJournal(scope, "sample");
  assert.equal(state.quarantined, false);
  assert.equal(state.commits[0].prompt, "hi");
});
