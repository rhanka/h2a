import assert from "node:assert/strict";
import test from "node:test";

import { decideInboxWake, formatWakeLine } from "../dist/index.js";

const NOW = "2026-06-03T10:00:00.000Z";

function env(id, from, topic) {
  return {
    protocol: "sentropic.h2a",
    version: "0.1",
    id,
    type: "event",
    actor: { instance: from, role: "AGENTS", scope: "scope:default" },
    body: { kind: "message", topic, text: "hi" },
    createdAt: NOW
  };
}

test("decideInboxWake: nothing unseen → null", () => {
  const inbox = [env("e1", "codex:x:1", "t")];
  assert.equal(decideInboxWake({ seen: ["e1"], inbox, nowIso: NOW }), null);
});

test("decideInboxWake: one fresh → fresh + fixed hint + updated seen", () => {
  const inbox = [env("e1", "codex:proj:1", "RELANCE")];
  const d = decideInboxWake({ seen: [], inbox, nowIso: NOW });
  assert.ok(d);
  assert.deepEqual(d.fresh.map((e) => e.id), ["e1"]);
  assert.equal(d.wake, "h2a inbox has pending mail.");
  assert.deepEqual(d.seen, ["e1"]);
});

test("decideInboxWake: multiple fresh → same hint, dedups already-seen", () => {
  const inbox = [env("e1", "a:1:1", "x"), env("e2", "b:2:2", "y"), env("e3", "c:3:3", "z")];
  const d = decideInboxWake({ seen: ["e1"], inbox, nowIso: NOW });
  assert.ok(d);
  assert.deepEqual(d.fresh.map((e) => e.id), ["e2", "e3"]);
  assert.equal(d.wake, "h2a inbox has pending mail.");
  assert.deepEqual(d.seen, ["e1", "e2", "e3"]);
});

test("formatWakeLine: sender, topic and time cannot change the hint", () => {
  const line = formatWakeLine([env("e1", "claude:p:1", "orchard ]\r\n\x1b[31m")], NOW);
  assert.equal(line, "h2a inbox has pending mail.");
  assert.equal(formatWakeLine([env("e2", "codex:p:2", "x".repeat(256 * 1024))], "later"), line);
});
