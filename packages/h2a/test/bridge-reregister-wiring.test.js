/**
 * B4 wiring (review #705 §1): the automatic re-registration must run WITHOUT
 * any manual call — after a presence sweep (the heartbeat finds its presence
 * gone or stale) or after a central reconnect.
 *
 * Pre-fix, `SessionRegistry.reassertAsync` (sessions.ts) has no production
 * caller and `scheduleHeartbeat` only touches: a swept row comes back through
 * the touch fallback but a stale/`opening` row never returns to the election,
 * and `resume()` (the reconnect path) never re-asserts anything. These tests
 * drive the heartbeat tick and `resume()` only — never `reassertAsync` or
 * `reassertPresence` directly.
 */
import { seedClaimHistory } from "./helpers/claim-history.js";
import { captureLegacyClaimCutoff } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/index";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  listConductorClaims
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/claims";
import { conductorFor } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/conductor";
import { SessionRegistry } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/sessions";
import { readPresence, writePresence } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import { localStorePaths, presenceFile } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/paths";

const INSTANCE = "codex:swarm:cccccccccccc";
const OTHER = "claude:swarm:dddddddddddd";

const flush = async () => { for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve)); };

function fixture(t) {
  const scratch = join(process.cwd(), "tmp");
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "bridge-wiring-")));
  const bus = join(root, "bus", ".h2a");
  const workspace = root;
  const workspaceId = "ws:aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa";
  // Capture the heartbeat timers the registry arms so ticks are driven
  // manually: no real time passes, no load-dependent sleeps.
  const ticks = [];
  const mock = t.mock.method(globalThis, "setInterval", (fn) => {
    ticks.push(fn);
    return 0;
  });
  t.after(() => mock.mock.restore());
  const session = new SessionRegistry(bus, { autoHeartbeat: true });
  t.after(() => {
    try { session.closeAll(); } catch { /* best-effort */ }
    rmSync(root, { recursive: true, force: true });
  });
  return { bus, workspace, workspaceId, session, ticks };
}

function open(session, workspace, workspaceId, instance = INSTANCE) {
  return { row: session.open({
    instance,
    host: instance.split(":")[0],
    workspace: { id: workspaceId, path: workspace, host: instance.split(":")[0], label: "swarm" }
  }) };
}

/**
 * The heartbeat tick armed synchronously by that `open`. The global capture
 * also sees unrelated timers (the conductor store arms its own sweeper on
 * first use), so the tick is snapshotted around the open — never "the last
 * captured timer".
 */
function openTicked(session, ticks, workspace, workspaceId, instance = INSTANCE) {
  const at = ticks.length;
  const { row } = open(session, workspace, workspaceId, instance);
  assert.equal(ticks.length, at + 1, "open arms exactly one heartbeat tick");
  return { row, tick: ticks[at] };
}

function sweep(bus, sessionId) {
  rmSync(presenceFile(localStorePaths(bus), sessionId), { force: true });
}

function selfClaims(bus) {
  return listConductorClaims(bus).filter(
    (event) => event.type === "claim" && event.instance === INSTANCE
  ).length;
}

test("a swept row comes back on the next heartbeat tick with no manual call", async (t) => {
  const { bus, workspace, workspaceId, session, ticks } = fixture(t);
  const { row, tick } = openTicked(session, ticks, workspace, workspaceId);
  seedClaimHistory(bus, { type: "claim", workspaceId, instance: INSTANCE, at: new Date().toISOString() });
  captureLegacyClaimCutoff(bus);
  assert.equal(conductorFor({ root: bus, workspaceId }).conductor, INSTANCE);

  sweep(bus, row.sessionId);
  assert.equal(readPresence(bus, row.sessionId), undefined);

  assert.ok(ticks.length > 0, "the heartbeat is scheduled");
  tick();
  await flush();

  assert.equal(readPresence(bus, row.sessionId)?.workspace?.id, workspaceId, "the tick re-registered the presence");
  assert.equal(conductorFor({ root: bus, workspaceId }).conductor, INSTANCE, "the held claim elects again");
});

test("a stale `opening` row a sweep left parked returns live on the next tick", async (t) => {
  const { bus, workspace, workspaceId, session, ticks } = fixture(t);
  const { row, tick } = openTicked(session, ticks, workspace, workspaceId);
  seedClaimHistory(bus, { type: "claim", workspaceId, instance: INSTANCE, at: new Date().toISOString() });
  captureLegacyClaimCutoff(bus);

  // The stall case: the row is still there but no longer fresh, parked in
  // `opening` because the handshake never completed. A blind touch keeps it
  // parked — only the wired re-assert repairs it.
  const parked = readPresence(bus, row.sessionId);
  assert.ok(parked);
  writePresence(bus, {
    ...parked,
    state: "opening",
    heartbeatAt: new Date(Date.now() - 3_600_000).toISOString()
  });
  assert.equal(conductorFor({ root: bus, workspaceId }).conductor, null);

  tick();
  await flush();

  assert.notEqual(readPresence(bus, row.sessionId)?.state, "opening", "the tick repaired the parked row");
  assert.equal(conductorFor({ root: bus, workspaceId }).conductor, INSTANCE);
});

test("after a central reconnect, resume() re-registers and re-asserts with no manual call", async (t) => {
  const { bus, workspace, workspaceId, session, ticks } = fixture(t);
  const { row, tick } = openTicked(session, ticks, workspace, workspaceId);
  seedClaimHistory(bus, { type: "claim", workspaceId, instance: INSTANCE, at: new Date().toISOString() });
  captureLegacyClaimCutoff(bus);

  // The reconnect case: the row the central regenerated its consumers from is
  // gone while this bridge still holds the session.
  sweep(bus, row.sessionId);
  assert.equal(readPresence(bus, row.sessionId), undefined);

  session.resume();
  await flush();

  assert.equal(readPresence(bus, row.sessionId)?.workspace?.id, workspaceId, "resume re-registered the presence");
  assert.equal(conductorFor({ root: bus, workspaceId }).conductor, INSTANCE, "resume re-asserted the held claim");
});

test("the wired repair never steals a live adverse claim", async (t) => {
  const { bus, workspace, workspaceId, session, ticks } = fixture(t);
  const { row, tick } = openTicked(session, ticks, workspace, workspaceId);
  open(session, workspace, workspaceId, OTHER);
  // The rival established its claim well before: it is the live holder the
  // repair must never take over.
  seedClaimHistory(bus, { type: "claim", workspaceId, instance: OTHER, at: new Date(Date.now() - 300_000).toISOString() });
  seedClaimHistory(bus, { type: "claim", workspaceId, instance: INSTANCE, at: new Date().toISOString() });
  captureLegacyClaimCutoff(bus);

  sweep(bus, row.sessionId);
  tick();
  await flush();

  assert.equal(readPresence(bus, row.sessionId)?.workspace?.id, workspaceId, "the own presence is still repaired");
  assert.equal(conductorFor({ root: bus, workspaceId }).conductor, null, "two standing claims freeze election");
});

test("once repaired, later ticks append no further claim (no per-tick storm)", async (t) => {
  const { bus, workspace, workspaceId, session, ticks } = fixture(t);
  const { row, tick } = openTicked(session, ticks, workspace, workspaceId);
  seedClaimHistory(bus, { type: "claim", workspaceId, instance: INSTANCE, at: new Date().toISOString() });
  captureLegacyClaimCutoff(bus);

  sweep(bus, row.sessionId);
  tick();
  await flush();
  assert.equal(conductorFor({ root: bus, workspaceId }).conductor, INSTANCE);
  const afterRepair = selfClaims(bus);

  for (let i = 0; i < 5; i++) {
    tick();
    await flush();
  }
  assert.equal(selfClaims(bus), afterRepair, "steady-state ticks re-append nothing");
});
