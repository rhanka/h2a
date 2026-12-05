import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { reapDeadPresenceBatch, runPresenceJanitorPass } from "../dist/runtime/local-files/presence.js";
import {
  reapAllDeadPresence,
  reapDeadInstancePresence,
  runCli,
  runMcpStdio,
  writePresence
} from "../dist/index.js";

/** A minimal-but-valid presence session (mirrors SessionRegistry.open output). */
function sess(sessionId, instance, pid) {
  return {
    sessionId,
    instance,
    host: "claude",
    pid,
    startedAt: "2026-06-10T00:00:00.000Z",
    heartbeatAt: "2026-06-10T00:00:00.000Z",
    state: "live",
    interests: { scopes: ["scope:default"], negotiations: [] },
    subscribedTopics: []
  };
}

function presenceInstances(root) {
  const dir = join(root, "presence");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
}

const LIVE = process.pid;

test("reapDeadInstancePresence: reaps SAME-instance dead-pid presence, keeps live + caller + other instances", () => {
  const root = mkdtempSync(join(tmpdir(), "h2a-reap-inst-"));
  try {
    writePresence(root, sess("sess:keep-live", "claude:x", LIVE)); // caller, live
    writePresence(root, sess("sess:x-dead-1", "claude:x", 11111)); // reap
    writePresence(root, sess("sess:x-dead-2", "claude:x", 33333)); // reap
    writePresence(root, sess("sess:y-dead", "claude:y", 22222)); // other instance: keep

    // Injected liveness probe: only the current process is "alive".
    const reaped = reapDeadInstancePresence(
      root,
      "claude:x",
      "sess:keep-live",
      (pid) => pid === LIVE
    );

    assert.deepEqual([...reaped].sort(), ["sess:x-dead-1", "sess:x-dead-2"]);
    const left = presenceInstances(root).map((s) => s.sessionId).sort();
    assert.deepEqual(left, ["sess:keep-live", "sess:y-dead"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reapDeadInstancePresence: keepSessionId is never reaped even if its pid reads dead", () => {
  const root = mkdtempSync(join(tmpdir(), "h2a-reap-keep-"));
  try {
    writePresence(root, sess("sess:self", "claude:x", 99999)); // caller, pid reads dead
    const reaped = reapDeadInstancePresence(root, "claude:x", "sess:self", () => false);
    assert.deepEqual(reaped, []);
    assert.ok(existsSync(join(root, "presence", "sess__self.json")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reapAllDeadPresence: reaps EVERY dead-pid presence across instances, keeps live", () => {
  const root = mkdtempSync(join(tmpdir(), "h2a-reap-all-"));
  try {
    writePresence(root, sess("sess:live", "claude:x", LIVE));
    writePresence(root, sess("sess:x-dead", "claude:x", 11111));
    writePresence(root, sess("sess:y-dead", "claude:y", 22222));

    const reaped = reapAllDeadPresence(root, (pid) => pid === LIVE);
    assert.equal(reaped.length, 2);
    assert.deepEqual(reaped.map((r) => r.sessionId).sort(), ["sess:x-dead", "sess:y-dead"]);
    assert.deepEqual([...new Set(reaped.map((r) => r.instance))].sort(), ["claude:x", "claude:y"]);

    const left = presenceInstances(root).map((s) => s.sessionId);
    assert.deepEqual(left, ["sess:live"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runMcpStdio: abort signal shuts down gracefully and closes presence (no false-live)", async () => {
  const root = mkdtempSync(join(tmpdir(), "h2a-abort-"));
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let errText = "";
  stderr.on("data", (c) => (errText += c.toString()));
  const ac = new AbortController();
  try {
    const done = runMcpStdio({
      root,
      stdin,
      stdout,
      stderr,
      signal: ac.signal,
      autoOpen: { instance: "claude:abortproj", host: "claude" }
    });
    await new Promise((r) => setTimeout(r, 60));
    // presence exists while connected
    assert.ok(
      presenceInstances(root).some((s) => s.instance === "claude:abortproj"),
      "presence should exist after auto-open"
    );
    // host kill → abort → graceful shutdown closes the session (presence removed)
    ac.abort();
    await done;
    assert.equal(
      presenceInstances(root).some((s) => s.instance === "claude:abortproj"),
      false,
      "presence must be cleared on graceful shutdown (closed, not false-live)"
    );
    assert.match(errText, /auto-opened session for claude:abortproj/);
  } finally {
    stdin.end();
    rmSync(root, { recursive: true, force: true });
  }
});

test("cmdPresenceReap (CLI): keeps live presence, reaps a genuinely-dead pid; reports JSON", async () => {
  const root = mkdtempSync(join(tmpdir(), "h2a-reap-cli-"));
  try {
    // A genuinely-dead pid: spawn a node that exits, then await its exit so the
    // kernel has reaped it (process.kill(pid,0) → ESRCH).
    const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
    const deadPid = child.pid;
    await new Promise((r) => child.on("exit", r));
    await new Promise((r) => setTimeout(r, 30));

    writePresence(root, sess("sess:cli-live", "claude:z", LIVE));
    writePresence(root, sess("sess:cli-dead", "claude:z", deadPid));

    let out = "";
    const streams = {
      stdout: { write: (c) => void (out += c) },
      stderr: { write: () => {} }
    };
    const rc = runCli(["presence-reap", "--root", root], streams);
    assert.equal(rc, 0);
    const report = JSON.parse(out);
    assert.equal(report.ok, true);
    assert.equal(report.scope, "all-dead-pid");
    assert.equal(report.count, 1);
    assert.equal(report.reaped[0].sessionId, "sess:cli-dead");

    // live presence survived
    const left = presenceInstances(root).map((s) => s.sessionId);
    assert.deepEqual(left, ["sess:cli-live"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cmdPresenceReap (CLI): --instance scopes the reap label", () => {
  const root = mkdtempSync(join(tmpdir(), "h2a-reap-cli-inst-"));
  try {
    writePresence(root, sess("sess:live", "claude:z", LIVE));
    let out = "";
    const streams = { stdout: { write: (c) => void (out += c) }, stderr: { write: () => {} } };
    const rc = runCli(["presence-reap", "--root", root, "--instance", "claude:z"], streams);
    assert.equal(rc, 0);
    const report = JSON.parse(out);
    assert.equal(report.scope, "claude:z");
    assert.equal(report.count, 0); // live pid kept
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const leftIds = (root) => presenceInstances(root).map((s) => s.sessionId).sort();

test("presence janitor: bounded slices, local dead pids only, one runner per period slot", async () => {
  const root = mkdtempSync(join(tmpdir(), "h2a-janitor-"));
  try {
    for (let i = 0; i < 5; i += 1) writePresence(root, sess(`sess:dead-${i}`, "claude:x", 40000 + i));
    writePresence(root, sess("sess:live", "claude:x", LIVE));
    writePresence(root, sess("sess:nopid", "claude:y", undefined));
    writePresence(root, { ...sess("sess:mirror", "claude:m", 40010), mirroredAt: "2026-06-10T00:00:00.000Z" });
    const probed = [];
    const isAlive = (pid) => (probed.push(pid), pid === LIVE);
    const batch = await reapDeadPresenceBatch(root, { limit: 3, budgetMs: 1e9, isAlive }); // the bound holds
    assert.deepEqual([probed, batch.reaped.length, batch.next], [[40000, 40001, 40002], 3, "sess__dead-2"]);
    // A spent time budget ends the slice after one delete; the pass still drains everything.
    const options = { limit: 9, budgetMs: -1, periodMs: 1000, now: () => 5000, isAlive };
    const runs = await Promise.all([runPresenceJanitorPass(root, options), runPresenceJanitorPass(root, options)]);
    assert.deepEqual(runs, [2, undefined]); // the second claimant of the slot does not run
    assert.deepEqual(leftIds(root), ["sess:live", "sess:mirror", "sess:nopid"]);
    writePresence(root, sess("sess:late-dead", "claude:x", 40009));
    assert.equal(await runPresenceJanitorPass(root, options), undefined); // same slot: still claimed
    assert.equal(await runPresenceJanitorPass(root, { ...options, now: () => 6000 }), 1);
    assert.deepEqual(readdirSync(join(root, "presence")).filter((f) => f.startsWith(".janitor-")), [".janitor-6"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cmdPresenceReap (CLI): --dry-run prints the would-be reaped set and deletes nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "h2a-reap-cli-dry-"));
  try {
    writePresence(root, sess("sess:live", "claude:z", LIVE));
    writePresence(root, sess("sess:dead", "claude:z", 2147483646)); // above any pid_max: provably dead
    let out = "";
    const streams = { stdout: { write: (c) => void (out += c) }, stderr: { write: () => {} } };
    assert.equal(runCli(["presence-reap", "--root", root, "--dry-run"], streams), 0);
    const report = JSON.parse(out);
    assert.deepEqual([report.dryRun, report.count, report.reaped[0].sessionId], [true, 1, "sess:dead"]);
    assert.deepEqual(leftIds(root), ["sess:dead", "sess:live"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cmdPresenceReap (CLI): --help and -h print the usage and delete nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "h2a-reap-cli-help-"));
  try {
    writePresence(root, sess("sess:dead", "claude:z", 2147483646)); // above any pid_max: provably dead
    for (const flag of ["--help", "-h"]) {
      let out = "";
      let err = "";
      const streams = { stdout: { write: (c) => void (out += c) }, stderr: { write: (c) => void (err += c) } };
      assert.equal(runCli(["presence-reap", flag, "--root", root], streams), 0);
      assert.match(out, /^usage: h2a presence-reap \[--root/u);
      assert.equal(err, "");
      // The help run must be inert: the reap would have deleted sess:dead.
      assert.deepEqual(leftIds(root), ["sess:dead"], `${flag} must delete nothing`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cmdPresenceReap (CLI): a mirrored presence with a dead pid is kept (remote pid)", () => {
  const root = mkdtempSync(join(tmpdir(), "h2a-reap-cli-mirror-"));
  try {
    writePresence(root, sess("sess:live", "claude:z", LIVE));
    writePresence(root, { ...sess("sess:mirror", "claude:m", 2147483646), mirroredAt: "2026-06-10T00:00:00.000Z" });
    let out = "";
    const streams = { stdout: { write: (c) => void (out += c) }, stderr: { write: () => {} } };
    assert.equal(runCli(["presence-reap", "--root", root], streams), 0);
    assert.deepEqual([JSON.parse(out).count, leftIds(root)], [0, ["sess:live", "sess:mirror"]]);
    // Same rule under --instance, and on the automatic janitor's host-wide pass.
    assert.deepEqual(reapDeadInstancePresence(root, "claude:m", ""), []);
    assert.deepEqual(reapAllDeadPresence(root), []);
    assert.deepEqual(leftIds(root), ["sess:live", "sess:mirror"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installed bin entry: `h2a presence-reap [--dry-run]` is a native verb, never the runtime's unknown command", () => {
  // The real `bin` of package.json (dist/bin.js → bin-heavy → bin-routing):
  // a first word outside the CLI contract is dispatched to the runtime
  // commander, which answered "error: unknown command" for this verb.
  const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
  const root = mkdtempSync(join(tmpdir(), "h2a-reap-bin-"));
  try {
    writePresence(root, sess("sess:live", "claude:z", LIVE));
    writePresence(root, sess("sess:dead", "claude:z", 2147483646)); // above any pid_max: provably dead
    const run = (...extra) => spawnSync(process.execPath, [bin, "presence-reap", "--root", root, ...extra], { encoding: "utf8" });
    const dry = run("--dry-run");
    assert.equal(dry.status, 0, dry.stderr);
    assert.doesNotMatch(dry.stderr, /unknown command/u);
    const report = JSON.parse(dry.stdout);
    assert.deepEqual([report.ok, report.dryRun, report.root, report.count, report.reaped[0].sessionId], [true, true, root, 1, "sess:dead"]);
    assert.deepEqual(leftIds(root), ["sess:dead", "sess:live"], "--dry-run must delete nothing");
    const real = run();
    assert.equal(real.status, 0, real.stderr);
    assert.equal(JSON.parse(real.stdout).count, 1);
    assert.deepEqual(leftIds(root), ["sess:live"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
