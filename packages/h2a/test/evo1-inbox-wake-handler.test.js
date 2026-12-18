import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";

import { buildInboxWakeDriver } from "../dist/cli.js";
import { createInboxWakeHandler, parseSignedDriveInstruction } from "../dist/index.js";

const INSTANCE = "claude:proj:aaaaaaaaaaaa";
let CLOCK = Date.parse("2026-06-03T10:00:00.000Z");
const now = () => CLOCK;

function priv() {
  return generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
}

function env(id, from, topic) {
  return {
    protocol: "sentropic.h2a",
    version: "0.1",
    id,
    type: "event",
    actor: { instance: from, role: "AGENTS", scope: "scope:default" },
    body: { kind: "message", topic, text: "hi" },
    createdAt: "2026-06-03T09:00:00.000Z"
  };
}

test("assigned native wake targets keep typed helper receipts even with a provider and pane available", async () => {
  const to = "h2a-saffron";
  const request = { to, host: "codex", instructionLine: "fictitious line",
    launchContext: { cwd: "/work", command: "codex resume saffron", tmux: { session: "decoy", pane: "%7" } } };
  const responses = [
    [{ outcome: "deferred", code: "controller-held" }, "controller-held"],
    [{ outcome: "deferred" }, "deferred"],
    [{ outcome: "unresolved" }, "unavailable"],
    [{ outcome: "unavailable" }, "unavailable"],
    [{ outcome: "failed", reason: "private detail" }, "refused"],
    [{ outcome: "driven" }, "accepted"],
    [{ outcome: "unexpected" }, "unknown"],
    [{ outcome: "driven" }, "unknown", 1],
    [{ outcome: "driven" }, "unknown", null, true],
    [undefined, "unknown"]
  ];
  for (const kind of ["auto", "native", "local-tmux"]) {
    for (const [result, expected, status = 0, timedOut = false] of responses) {
      const calls = [];
      const driver = buildInboxWakeDriver(kind, to, assert.fail, {}, async (file, args) => {
        calls.push([file, ...args]);
        return { status, stdout: JSON.stringify(result) ?? "{", timedOut };
      });
      assert.equal(await driver.drive(request), expected);
      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], process.execPath);
      assert.deepEqual(calls[0].slice(2, 5), ["drive", "--target", to]);
      assert.equal(await driver.drive({ ...request, to: "decoy" }), "refused");
      assert.equal(calls.length, 1);
    }
  }
});

test("assigned draft defers the same signed mail until the helper confirms a clear retry", async () => {
  const target = "h2a-orchard";
  const inbox = [env("draft-mail", "codex:peer:2", "MESSAGE")];
  const results = [{ outcome: "deferred", guard: "draft" }, { outcome: "deferred", guard: "capture-unavailable" },
    { outcome: "driven" }, { outcome: "driven" }];
  const retries = [], traces = [];
  const handler = createInboxWakeHandler({
    instance: INSTANCE, restoredSeen: [], privateKeyPem: priv(), now,
    readInbox: () => inbox, resolveNativeSessionId: () => target,
    wakeTrace: (event, reason) => traces.push([event, reason]),
    driver: buildInboxWakeDriver("auto", target, assert.fail, {}, async (_, args) => {
      retries.push(args.includes("--require-clear"));
      return { status: 0, stdout: JSON.stringify(results.shift()) };
    }),
  });
  assert.equal(await handler(), false);
  assert.deepEqual(traces.at(-1), ["receipt", "draft"]);
  assert.equal(await handler(), false);
  assert.deepEqual(handler.checkpointState().seen, []);
  assert.equal(await handler(), true);
  assert.deepEqual(handler.checkpointState().seen, ["draft-mail"]);
  inbox.push(env("next", "codex:peer:2", "MESSAGE"));
  assert.equal(await handler(), true);
  assert.deepEqual(retries, [false, true, true, false]);
});

test("typed native wake receipts leave controller deferrals pending and only accept a confirmed write", async () => {
  const inbox = [env("held", "codex:peer:2", "MESSAGE")];
  const receipts = ["controller-held", "unavailable", "deferred", "accepted"];
  const logs = [];
  const handler = createInboxWakeHandler({
    instance: INSTANCE, readInbox: () => inbox, restoredSeen: [], privateKeyPem: priv(), now,
    resolveNativeSessionId: () => "h2a-saffron",
    driver: { drive: async () => receipts.shift() },
    log: line => logs.push(line)
  });
  for (const status of ["controller-held", "unavailable", "deferred"]) {
    assert.equal(await handler(), false);
    assert.deepEqual(handler.checkpointState().seen, []);
    assert.match(logs.at(-1), new RegExp(status));
  }
  assert.equal(await handler(), true);
  assert.deepEqual(handler.checkpointState().seen, ["held"]);
  assert.equal(await handler(), false);
  assert.equal(logs.length, 4);
});

for (const receipt of ["unknown", "refused"]) {
  test("native " + receipt + " never counts as success or triggers a blind retry", async () => {
    let attempts = 0;
    const logs = [];
    const handler = createInboxWakeHandler({
      instance: INSTANCE, restoredSeen: [], privateKeyPem: priv(), now,
      readInbox: () => [env("mail", "codex:peer:2", "MESSAGE")],
      resolveNativeSessionId: () => "h2a-saffron",
      driver: { drive: () => { attempts++; return receipt; } },
      log: line => logs.push(line)
    });
    assert.equal(await handler(), false);
    assert.equal(await handler(), false);
    assert.deepEqual(handler.checkpointState().seen, []);
    assert.equal(attempts, 1);
    assert.match(logs[0], new RegExp(receipt));
  });
}

test("inbox-wake handler threads launchContext from resolveLaunchContext into the drive request", async () => {
  const inbox = [];
  const calls = [];
  const driver = {
    drive(req) {
      calls.push(req);
      return true;
    }
  };
  const tmuxContext = { cwd: "/work", command: "claude", tmux: { session: "s", pane: "%1" } };
  const handler = createInboxWakeHandler({
    instance: INSTANCE,
    readInbox: () => inbox,
    privateKeyPem: priv(),
    driver,
    resolveLaunchContext: () => tmuxContext,
    now
  });

  // No envelope yet — no wake, no drive call.
  assert.equal(await handler(), false);
  assert.equal(calls.length, 0);

  // New envelope arrives → wake with launchContext set.
  inbox.push(env("lc1", "codex:peer:2", "RELANCE"));
  assert.equal(await handler(), true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].launchContext, tmuxContext, "drive request must carry launchContext");
});

test("inbox-wake handler separates the native PTY target from the signed agent address", async () => {
  const inbox = [];
  const calls = [];
  const handler = createInboxWakeHandler({
    instance: INSTANCE,
    readInbox: () => inbox,
    privateKeyPem: priv(),
    driver: { drive: (request) => void calls.push(request) || true },
    resolveNativeSessionId: () => "h2a-native-worker",
    now
  });

  inbox.push(env("native-target-1", "codex:peer:2", "MESSAGE"));
  assert.equal(await handler(), true);
  assert.equal(calls[0].to, "h2a-native-worker");
  assert.equal(
    parseSignedDriveInstruction(calls[0].instructionLine)?.payload.to,
    INSTANCE,
    "the tmux/native shared signed envelope must keep the perennial instance"
  );
});

test("inbox-wake handler injects a signed wake on a NEW envelope, dedups, and ignores boot backlog", async () => {
  const inbox = [env("boot1", "x:1:1", "old")]; // backlog present at construction
  const calls = [];
  const driver = {
    drive(req) {
      calls.push(req);
      return true;
    }
  };
  const handler = createInboxWakeHandler({
    instance: INSTANCE,
    readInbox: () => inbox,
    privateKeyPem: priv(),
    driver,
    now
  });

  // 1. Boot backlog must NOT wake.
  assert.equal(await handler(), false);
  assert.equal(calls.length, 0, "boot backlog must not trigger a wake");

  // 2. A new envelope arrives → wake injected, signed, carrying only the hint.
  inbox.push(env("new1", "codex:peer:2", "RELANCE"));
  assert.equal(await handler(), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, INSTANCE);
  assert.match(calls[0].instructionLine, /^\[h2a from=claude:proj:aaaaaaaaaaaa to=claude:proj:aaaaaaaaaaaa nonce=\S+ at=\S+ sig=\S+\] /);
  assert.equal(parseSignedDriveInstruction(calls[0].instructionLine).payload.instruction, "h2a inbox has pending mail.");

  // 3. No new envelope → no second wake (seen dedup).
  assert.equal(await handler(), false);
  assert.equal(calls.length, 1, "must not re-wake on already-seen envelopes");
});

test("inbox-wake handler bounds an inject that never answers instead of wedging its in-flight slot (#938)", async () => {
  // The deadline timer is unref'd (B2): keep this process alive while awaiting it.
  const keepAlive = setTimeout(() => {}, 10_000);
  try {
    const inbox = [];
    const logs = [];
    let calls = 0;
    const handler = createInboxWakeHandler({
      instance: INSTANCE,
      readInbox: () => inbox,
      privateKeyPem: priv(),
      driver: {
        drive() {
          calls += 1;
          return new Promise(() => {});
        }
      },
      injectDeadlineMs: 25,
      log: (line) => logs.push(line),
      now
    });

    inbox.push(env("stuck1", "codex:peer:2", "RELANCE"));
    const started = Date.now();
    assert.equal(await handler(), false, "an unanswered inject is never a delivered wake");
    assert.ok(Date.now() - started < 5_000, "the inject must settle at its deadline, not hang the handler");
    assert.equal(calls, 1);
    assert.match(logs[0] ?? "", /drive failed \(deadline 25ms exceeded\)/, "journal-less expiry is diagnosed in the log (M3)");

    // The next tick still runs: the abandoned inject does not own the slot forever.
    assert.equal(await handler(), false);
    assert.equal(calls, 2, "a bounded handler must reach its next tick");
  } finally {
    clearTimeout(keepAlive);
  }
});

for (const guard of ["helper-expired", "helper-unknown"]) {
  test(`${guard} never replays the same wake on a later poll`, async () => {
    const inbox = [];
    const receipts = [];
    let attempts = 0;
    const handler = createInboxWakeHandler({
      instance: INSTANCE, readInbox: () => inbox, privateKeyPem: priv(), now,
      wakeTrace(stage, result) { if (stage === "receipt") receipts.push(result); },
      driver: { drive(request) {
        attempts++;
        request.onGuard?.(attempts === 1 ? "controller-held" : guard);
        return false;
      } }
    });
    inbox.push(env("uncertain", "codex:peer:2", "MESSAGE"));
    assert.equal(await handler(), false);
    assert.equal(await handler(), false);
    assert.equal(await handler(), false);
    assert.equal(attempts, 2, "a zero-write hold retries, an uncertain effect does not");
    assert.deepEqual(receipts, ["controller-held", guard]);
    assert.deepEqual(handler.checkpointState().seen, []);
  });
}
