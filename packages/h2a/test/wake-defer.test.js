import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { canonicalModule, readMoved } from "../../../scripts/moved-source.mjs";
import { runAttach } from "../../h2a-runtime/dist/native-terminal/op.js";
import {
  chainDriver,
  createInboxWakeHandler,
  createMcpServer,
  createReplayGuard,
  detectTmuxLaunchContext,
  localTmuxDriver,
  paneHasRecentHumanActivity,
  verifySignedDriveInstruction
} from "../dist/index.js";
import { paneHasRecentHumanActivityAsync } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/drumbeat/relaunchers";

test("the core and standalone wake-request use the same tmux activity guard", () => {
  assert.equal(canonicalModule(readMoved("runtime/drumbeat/tmux-activity.ts")),
    canonicalModule(readFileSync(new URL("../../h2a-runtime/src/tmux-activity.ts", import.meta.url), "utf8")));
});

// ── paneHasRecentHumanActivity (pure-ish, injected capture) ──────────────────

function captureRuntime(sessionName, activityEpochSec) {
  return {
    capture(file, args) {
      if (args.includes("display-message")) return sessionName == null ? undefined : `${sessionName}\n`;
      if (args.includes("list-clients")) return activityEpochSec == null ? "" : `${activityEpochSec}\n`;
      return undefined;
    }
  };
}

const NOW = Date.parse("2026-06-21T12:00:00.000Z");
const nowSec = Math.floor(NOW / 1000);

test("paneHasRecentHumanActivity: true when a client was active within the window", () => {
  const rt = captureRuntime("sess", nowSec - 2); // 2s ago
  assert.equal(paneHasRecentHumanActivity(rt, "%1", { now: NOW }), true);
});

test("paneHasRecentHumanActivity: false when activity is stale (past the window)", () => {
  const rt = captureRuntime("sess", nowSec - 60); // 60s ago
  assert.equal(paneHasRecentHumanActivity(rt, "%1", { now: NOW }), false);
});

test("paneHasRecentHumanActivity: no client or capture with no prior activity", () => {
  assert.equal(paneHasRecentHumanActivity(captureRuntime("sess", null), "%1", { now: NOW }), false); // no client
  assert.equal(paneHasRecentHumanActivity({}, "%1", { now: NOW }), false); // no capture
});

// ── localTmuxDriver defers a wake while a human is active in the pane ─────────

function driverRuntime(activeSecAgo) {
  const calls = [];
  return {
    calls,
    run(file, args) {
      calls.push([file, ...args]);
      return true;
    },
    capture(file, args) {
      if (args.includes("capture-pane")) return "❯\n  claude · ~/orchard\n";
      if (args.includes("display-message")) return "mysess\n";
      if (args.includes("list-clients")) return `${Math.floor(Date.now() / 1000) - activeSecAgo}\n`;
      return undefined;
    }
  };
}

const REQ = {
  to: "claude:proj:aaaaaaaaaaaa",
  instructionLine: "[h2a-wake] go",
  launchContext: { cwd: "/x", command: "claude", tmux: { session: "mysess", pane: "%1" } }
};

const selfPane = (pane) => ({
  ...REQ,
  launchContext: detectTmuxLaunchContext({ TMUX: "fictional,1,0", TMUX_PANE: pane }, "/x", "claude")
});

function wakeFixture(asyncMode) {
  const writes = [];
  const probe = { clients: `${nowSec}\n`, session: "mysess" };
  function capture(file, args) {
    if (args[0] === "display-message") return args[3] === "%2" ? "decoy" : probe.session;
    if (args[0] === "list-clients") return args[2] === "=decoy" ? "" : probe.clients;
    if (args[0] === "capture-pane") return "❯\n  claude · ~/orchard\n";
  }
  function run(file, args) {
    writes.push(args);
    return true;
  }
  const runtime = asyncMode
    ? { captureAsync: async (...args) => capture(...args), runAsync: async (...args) => run(...args) }
    : { capture, run };
  return { probe, writes, drive: localTmuxDriver({ runtime }).drive };
}

test("tmux_zero_env_and_second_boundary_never_shorten_floor", async (t) => {
  const original = process.env.H2A_WAKE_DEFER_ACTIVITY_MS;
  function setOverride(value) {
    if (value === undefined) delete process.env.H2A_WAKE_DEFER_ACTIVITY_MS;
    else process.env.H2A_WAKE_DEFER_ACTIVITY_MS = value;
  }
  t.after(() => setOverride(original));
  let now;
  t.mock.method(Date, "now", () => now);
  for (const mode of ["sync", "async"]) {
    for (const value of ["0", "1", "3999", "invalid", undefined, "4000", "60000"]) {
      await t.test(`${mode}, override ${value}`, async () => {
        setOverride(value);
        const { drive, writes } = wakeFixture(mode === "async");
        const endOfSecond = NOW + 1000;
        for (const elapsed of [0, 3000, 3999]) {
          now = endOfSecond + elapsed;
          assert.equal(await drive(selfPane("%1")), false, `elapsed ${elapsed}`);
          assert.deepEqual(writes, []);
        }
        now = endOfSecond + 4000;
        assert.equal(await drive(selfPane("%1")), true);
        assert.deepEqual(writes, [
          ["send-keys", "-t", "%1", "-l", REQ.instructionLine],
          ["send-keys", "-t", "%1", "Enter"],
          ["send-keys", "-t", "%1", "Enter"]
        ]);
      });
    }
  }
});

for (const mode of ["sync", "async"]) {
  test(`${mode}: a failed probe, detach or older client cannot erase observed activity`, async (t) => {
    let now = NOW + 999;
    t.mock.method(Date, "now", () => now);
    const { probe, drive, writes } = wakeFixture(mode === "async");
    probe.clients = `${nowSec}\n${nowSec - 60}\n`;
    assert.equal(await drive(selfPane("%1")), false);
    now = NOW + 4999;
    for (const clients of [undefined, "", `${nowSec - 60}\n`]) {
      probe.clients = clients;
      assert.equal(await drive(selfPane("%1")), false);
    }
    probe.session = undefined;
    assert.equal(await drive(selfPane("%1")), false);
    assert.deepEqual(writes, []);
    assert.equal(await drive(selfPane("%2")), true, "a separate detached pane stays eligible");
    assert.ok(writes.every((args) => args[2] === "%2"));
    now++;
    assert.equal(await drive(selfPane("%1")), true, "the hold expires even if the probe still fails");
  });

  test(`${mode}: corrupt or future activity defers without typing`, async (t) => {
    t.mock.method(Date, "now", () => NOW);
    const { probe, drive, writes } = wakeFixture(mode === "async");
    for (const bad of ["junk", "123junk", "1.5", "-1", "0", " ", "", "9007199254740992", nowSec + 1]) {
      probe.clients = `${nowSec - 60}\n${bad}\n`;
      assert.equal(await drive(selfPane("%1")), false, String(bad));
      assert.deepEqual(writes, []);
    }
  });

  test(`${mode}: explicit windows respect the floor and preserve longer waits`, async () => {
    const guard = mode === "async" ? paneHasRecentHumanActivityAsync : paneHasRecentHumanActivity;
    for (const windowMs of [0, 1, 3999, 4000, 7000]) {
      const runtime = captureRuntime("sess", nowSec);
      const boundary = NOW + 1000 + Math.max(4000, windowMs);
      assert.equal(await guard(runtime, "%1", { now: boundary - 1, windowMs }), true);
      assert.equal(await guard(runtime, "%1", { now: boundary, windowMs }), false);
    }
  });
}

test("localTmuxDriver: DEFERS (no send-keys) when a human was just active in the pane", () => {
  const rt = driverRuntime(1); // active 1s ago → within the 4s window
  const ok = localTmuxDriver({ runtime: rt }).drive(REQ);
  assert.equal(ok, false, "deferred → reports failure so the dispatcher retries");
  assert.equal(
    rt.calls.some((c) => c.includes("send-keys")),
    false,
    "must NOT type into the pane while the human is active"
  );
});

test("localTmuxDriver: sends normally when the pane has no recent human activity", () => {
  const rt = driverRuntime(120); // last activity 2min ago → past the window
  const ok = localTmuxDriver({ runtime: rt }).drive(REQ);
  assert.equal(ok, true);
  assert.ok(
    rt.calls.some((c) => c[0] === "tmux" && c.includes("send-keys") && c.includes("-l")),
    "the literal instruction is typed when the pane is idle"
  );
});

// ── dispatcher re-fires the wake each tick while the inbox is non-empty ───────

function envelope(id) {
  return {
    protocol: "sentropic.h2a",
    version: "0.1",
    id,
    type: "event",
    actor: { instance: "codex:peer:bbbbbbbbbbbb", role: "AGENTS", scope: "scope:default" },
    body: { kind: "message", text: "hi" },
    createdAt: "2026-06-21T12:00:00.000Z"
  };
}

test("NotificationDispatcher: re-fires onInboxArrival every tick while inbox non-empty (retry a deferred wake)", () => {
  const root = mkdtempSync(join(tmpdir(), "h2a-wake-retry-"));
  try {
    const server = createMcpServer({ root, notifications: { sink: () => {} } });
    server.callTool("h2a_session_open", {
      instance: "claude:proj-1",
      sessionId: "sess:p1",
      subscribedTopics: ["inbox.envelope_arrived"]
    });
    let wakeCalls = 0;
    server.notifications.setOnInboxArrival((inst) => {
      if (inst === "claude:proj-1") wakeCalls++;
    });

    server.notifications.tick(); // baseline, inbox empty → no wake
    assert.equal(wakeCalls, 0);

    server.callTool("h2a_inbox", {
      action: "put",
      instance: "claude:proj-1",
      envelope: envelope("env:1")
    });
    server.notifications.tick(); // arrival → wake #1
    server.notifications.tick(); // NO new envelope, but inbox still non-empty → wake #2 (the retry)
    server.notifications.tick(); // → wake #3

    assert.equal(wakeCalls, 3, "a still-pending inbox re-triggers the wake each tick (so a deferral retries)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("constant_signed_line_and_detach_warning_stay_separate", async t => {
  await t.test("writable attach warns only on operator stderr", async () => {
    const stdout = new PassThrough();
    const writes = [];
    let warning = "", clock = 0;
    const id = "h2a-orchard";
    const client = {
      async state() { return { id, status: clock >= 1000 ? "exited" : "running", exit: null }; },
      async acquireController() { return { id, role: "controller", epoch: 1 }; },
      async releaseController() {},
      async readOutput() { return { id, chunks: [], latestSeq: 0, truncated: false }; },
      async write(_, bytes) { writes.push(bytes); },
      async resize() {}, close() {},
    };
    await runAttach(id, {
      connect: async () => client, stdin: new PassThrough(), stdout,
      stderr: { write: line => { warning += line; } },
      now: () => clock, delay: async ms => { clock += ms; },
      onResize() {}, offResize() {},
    }, { statusBar: false, rightPanel: false });
    assert.deepEqual(writes, []);
    assert.equal(stdout.read(), null);
    assert.match(warning, /writable attach.*pauses automatic inbox wakes/i);
    assert.match(warning, /detach.*draft.*submit/i);
    assert.doesNotMatch(warning, /h2a inbox has pending mail/);
  });

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const screens = {
    muse: "❯\n  muse-spark-1.3 · high · ~/orchard",
    codex: "›\n  gpt-5 · ~/orchard",
    claude: "❯\n  claude · ~/orchard",
    agy: ">\n  ? for shortcuts",
    vibe: ">\n  shift+tab to cycle",
    gemini: ">\n  ? for shortcuts",
    agent: "❯\n  muse-spark-1.3 · high · ~/orchard",
  };
  for (const [host, screen] of Object.entries(screens)) {
    await t.test(host, async () => {
      const runtime = driverRuntime(120);
      const capture = runtime.capture;
      runtime.capture = (file, args) => args[0] === "capture-pane" ? screen : capture(file, args);
      const instance = host + ":orchard:aaaaaaaaaaaa";
      const inbox = [envelope("env:fruit")];
      inbox[0].body.topic = "Saffron ]\r\nsecond line";
      const wake = createInboxWakeHandler({
        instance, host, restoredSeen: [], readInbox: () => inbox,
        privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }),
        resolveLaunchContext: () => ({ ...REQ.launchContext, command: host }),
        driver: localTmuxDriver({ runtime }),
      });
      assert.equal(await wake(), true);
      assert.equal(await wake(), false);
      const literals = runtime.calls.filter(args => args.includes("-l"));
      assert.equal(literals.length, 1);
      assert.equal(runtime.calls.length, 3);
      assert.equal(runtime.calls.at(-1).at(-1), "Enter");
      const verified = verifySignedDriveInstruction(literals[0].at(-1), {
        resolvePublicKeys: () => [publicKey.export({ format: "pem", type: "spki" })],
        guard: createReplayGuard(),
      });
      assert.equal(verified.ok, true);
      assert.equal(verified.payload.from, instance);
      assert.equal(verified.payload.to, instance);
      assert.equal(verified.payload.instruction, "h2a inbox has pending mail.");
    });
  }
});

test("detached_visible_draft_never_gets_text_cr_or_fallback", async t => {
  const privateKeyPem = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" });
  for (const mode of ["sync", "async"]) for (const host of ["muse", undefined]) {
    await t.test(`${mode} ${host ?? "unlabelled"}`, async () => {
      const runtime = driverRuntime(7200);
      const inbox = [envelope("env:pending")];
      const events = [];
      const clean = "❯\n  muse-spark-1.3 · high · ~/orchard";
      let screen = clean;
      let occupied = true;
      runtime.capture = (_, [cmd]) => {
        if (cmd === "display-message") return "orchard";
        if (cmd === "list-clients") return "";
        if (cmd === "show-options" && occupied) screen = "❯ unfinished\n  muse-spark-1.3 · high · ~/orchard";
        if (cmd === "capture-pane") return screen;
      };
      if (host) screen = "❯ unfinished\n  muse-spark-1.3 · high · ~/orchard";
      if (mode === "async") runtime.captureAsync = async (...args) => runtime.capture(...args);
      const handler = createInboxWakeHandler({
        instance: "muse:orchard:aaaaaaaaaaaa", privateKeyPem, host, restoredSeen: [],
        readInbox: () => inbox,
        resolveLaunchContext: () => detectTmuxLaunchContext({ TMUX: "fictional,1,0", TMUX_PANE: "%8" }),
        driver: chainDriver(localTmuxDriver({ runtime }), { drive: () => assert.fail("fallback") }),
        wakeTrace: (event, reason) => events.push([event, reason]),
      });
      for (const next of ["unrecognized", clean]) {
        assert.equal(await handler(), false);
        assert.deepEqual(events.at(-1), ["receipt", "draft"]);
        assert.deepEqual(runtime.calls, []);
        assert.deepEqual(handler.checkpointState().seen, []);
        assert.deepEqual(inbox, [envelope("env:pending")]);
        occupied = false;
        screen = next;
      }
      assert.equal(await handler(), true);
      assert.deepEqual(handler.checkpointState().seen, ["env:pending"]);
      assert.equal(runtime.calls.filter(args => args.includes("-l")).length, 1);
      assert.ok(runtime.calls.every(args => args.includes("%8")));
      assert.equal(runtime.calls.at(-1).at(-1), "Enter");
    });
  }
});

for (const mode of ["sync", "async"]) {
  test(`${mode}: a failed literal never sends Enter`, async () => {
    const runtime = driverRuntime(60);
    const calls = [];
    runtime.run = (_, args) => {
      calls.push(args);
      return false;
    };
    if (mode === "async") runtime.runAsync = async (...args) => runtime.run(...args);
    assert.equal(await localTmuxDriver({ runtime }).drive(REQ), false);
    assert.deepEqual(calls, [["send-keys", "-t", "%1", "-l", REQ.instructionLine]]);
  });

  test(`${mode}: guarded pane never hands input to a decoy driver`, async () => {
    for (const [expected, capture, host = "claude"] of [
      ["recent-activity", "ready"],
      ["capture-unavailable", undefined],
      ["pane-not-ready", "Starting Antigravity CLI…", "agy"],
      ["modal", "This session belongs to another account. Change login"],
    ]) {
      const guards = [];
      const runtime = driverRuntime(expected === "recent-activity" ? 0 : 60);
      const probe = runtime.capture;
      runtime.capture = (file, args) => args[0] === "capture-pane" ? capture : probe(file, args);
      if (mode === "async") runtime.captureAsync = async (...args) => runtime.capture(...args);
      const driver = chainDriver(localTmuxDriver({ runtime }), {
        drive() { assert.fail("guarded pane fell through"); }
      });
      assert.equal(await driver.drive({ ...REQ, host, onGuard: guard => guards.push(guard) }), false);
      assert.deepEqual(guards, [expected]);
      assert.deepEqual(runtime.calls, []);
    }
  });
}
