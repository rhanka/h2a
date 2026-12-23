/**
 * B4 (bridge re-registration): after a sweep or a central reconnect an
 * attachment re-asserts what it still holds.
 *
 * Field bug (swarm, 06/12 15:30): the conductor's presence row was swept during
 * an event-loop stall. Nothing re-published it — rows are only ever reaped or
 * deleted — so the claim stopped electing anything (the fold counts claims over
 * LIVE candidates only) and every `h2a_run` refused with "requires a live
 * conductor", with no path back short of a restart.
 *
 * Contract pinned here, on the heartbeat the bridge already runs:
 *  - a vanished row is re-published while the session lives on (idempotent);
 *  - a held claim is re-asserted so the election finds it again;
 *  - a claim another LIVE session holds is never stolen (typed conflict);
 *  - an explicitly closed session is a decision, not a gap: never re-registered;
 *  - retries are bounded, and a failing publish is reported.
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
import { reassertAttachment } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/reassert";
import { SessionRegistry } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/sessions";
import { canonicalAddress } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/index";
import { listPresence, readPresence, writePresence } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import { localStorePaths, presenceFile } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/paths";

const INSTANCE = "codex:swarm:aaaaaaaaaaaa";
const OTHER = "claude:swarm:bbbbbbbbbbbb";
/** Five minutes before the fixture: another session's claim is older than ours. */
const EARLIER = new Date(Date.now() - 5_000).toISOString();

function fixture(t) {
  const scratch = join(process.cwd(), "tmp");
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "bridge-reregister-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bus = join(root, "bus", ".h2a");
  const session = new SessionRegistry(bus, { autoHeartbeat: false });
  t.after(() => session.closeAll());
  const workspaceId = "ws:aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa";
  return { root, bus, workspace: root, workspaceId, session };
}

/** Open a session the way the bridge does, attributed to the workspace. */
function open(session, workspace, workspaceId, instance = INSTANCE) {
  return session.open({
    instance,
    host: instance.split(":")[0],
    workspace: { id: workspaceId, path: workspace, host: instance.split(":")[0], label: "swarm" }
  });
}

function presence(bus, sessionId) {
  return listPresence(bus, { sweep: false, includeExpired: true })
    .find((row) => row.sessionId === sessionId);
}

/** The sweep: the janitor removes a live row while the process still holds it. */
function sweep(bus, sessionId) {
  rmSync(presenceFile(localStorePaths(bus), sessionId), { force: true });
}

/** The bridge's ports, wired exactly as production wires them. */
function ports(session, bus) {
  return {
    holds: (id) => session.holds(id),
    publish: (id) => session.reassertPresenceAsync(id),
    readClaims: () => listConductorClaims(bus),
    liveInWorkspace: (workspaceId) => listPresence(bus, { sweep: false })
      .filter((row) => row.workspace?.id === workspaceId)
      .map((row) => row.instance),
    appendClaim: assert.fail
  };
}

function claimFor(bus, workspaceId, instance, at = EARLIER) {
  seedClaimHistory(bus, { type: "claim", workspaceId, instance, at });
}

test("a presence swept while the session lives is re-registered by the heartbeat", async (t) => {
  const { bus, workspace, workspaceId, session } = fixture(t);
  const row = open(session, workspace, workspaceId);
  const bridgePorts = ports(session, bus);

  const healthy = await reassertAttachment(
    { sessionId: row.sessionId, instance: INSTANCE, workspace: row.workspace },
    bridgePorts
  );
  assert.equal(healthy.repaired, false, "an intact row is not rewritten");

  sweep(bus, row.sessionId);
  assert.equal(presence(bus, row.sessionId), undefined, "the sweep really removed the row");

  const repaired = await reassertAttachment(
    { sessionId: row.sessionId, instance: INSTANCE, workspace: row.workspace },
    bridgePorts
  );
  assert.equal(repaired.repaired, true);
  assert.equal(repaired.attempts, 1);
  assert.equal(presence(bus, row.sessionId)?.workspace?.id, workspaceId, "the row comes back attributed");
});

test("a held claim re-asserts after the sweep and the election finds it again", async (t) => {
  const { bus, workspace, workspaceId, session } = fixture(t);
  const row = open(session, workspace, workspaceId);
  const bridgePorts = ports(session, bus);

  claimFor(bus, workspaceId, INSTANCE, new Date().toISOString());
  captureLegacyClaimCutoff(bus);
  assert.equal(conductorFor({ root: bus, workspaceId }).conductor, INSTANCE);
  sweep(bus, row.sessionId);
  assert.equal(conductorFor({ root: bus, workspaceId }).conductor, null, "the sweep lost the election");

  const stated = await reassertAttachment(
    { sessionId: row.sessionId, instance: INSTANCE, workspace: row.workspace },
    bridgePorts
  );
  assert.equal(stated.repaired, true);
  assert.equal(stated.reasserted, true);
  assert.equal(conductorFor({ root: bus, workspaceId }).conductor, INSTANCE, "the claim elects again");

  // Idempotent: a LIVE holder claims nothing again — the row is back, so the
  // attachment is visible and the election already counts it. (The log may gain
  // nothing at all; what must not happen is a second claim for a holder the
  // fold already sees.)
  const appended = listConductorClaims(bus).filter(
    (event) => canonicalAddress(event.instance) === canonicalAddress(INSTANCE)
  ).length;
  const again = await reassertAttachment(
    { sessionId: row.sessionId, instance: INSTANCE, workspace: row.workspace },
    bridgePorts
  );
  assert.equal(again.repaired, false);
  assert.equal(
    again.reasserted,
    true,
    "the claim still stands: the election already counts it"
  );
  assert.equal(
    listConductorClaims(bus).filter(
      (event) => canonicalAddress(event.instance) === canonicalAddress(INSTANCE)
    ).length,
    appended,
    "a live holder does not re-append its claim on every heartbeat"
  );
});

/**
 * The relapse: the row is still there but no longer fresh — the heartbeat the
 * stall outran, or a session parked in `opening` because it never completed its
 * handshake.
 */
function goStale(bus, sessionId, patch = {}) {
  const row = readPresence(bus, sessionId);
  assert.ok(row, "the row exists before it goes stale");
  writePresence(bus, {
    ...row,
    heartbeatAt: new Date(Date.now() - 3_600_000).toISOString(),
    ...patch
  });
}

test("a STALE presence is re-registered and its standing claim elects again", async (t) => {
  const { bus, workspace, workspaceId, session } = fixture(t);
  const row = open(session, workspace, workspaceId);
  claimFor(bus, workspaceId, INSTANCE, new Date().toISOString());
  captureLegacyClaimCutoff(bus);

  goStale(bus, row.sessionId);
  // The field signature: the workspace has no live candidate, so the election
  // elects nobody even though the claim is in the log.
  const before = conductorFor({ root: bus, workspaceId });
  assert.deepEqual(before.candidates, []);
  assert.equal(before.live, false);
  assert.equal(before.conductor, null);

  const repaired = await session.reassertAsync(row.sessionId);
  assert.equal(repaired.repaired, true, "a stale row is published live again");
  const after = conductorFor({ root: bus, workspaceId });
  assert.equal(after.live, true, "the session is a live candidate again");
  assert.equal(after.conductor, INSTANCE, "the claim it still held elects again");
});

test("a session parked in 'opening' (handshake never completed) is re-registered live", async (t) => {
  const { bus, workspace, workspaceId, session } = fixture(t);
  const row = open(session, workspace, workspaceId);

  goStale(bus, row.sessionId, { state: "opening" });
  assert.equal(readPresence(bus, row.sessionId)?.state, "opening");

  const repaired = await session.reassertAsync(row.sessionId);
  assert.equal(repaired.repaired, true);
  assert.notEqual(readPresence(bus, row.sessionId)?.state, "opening");
  assert.equal(conductorFor({ root: bus, workspaceId }).live, true);
});

test("a session that never had a live row is re-registered before its claim is elected", async (t) => {
  const { bus, workspace, workspaceId, session } = fixture(t);
  const row = open(session, workspace, workspaceId);
  claimFor(bus, workspaceId, INSTANCE, new Date().toISOString());
  captureLegacyClaimCutoff(bus);

  sweep(bus, row.sessionId);
  // h2a_conductor_claim's shape: append, then resolve. With the row gone the
  // appended claim is invisible — the repair runs on the heartbeat instead.
  const repaired = await session.reassertAsync(row.sessionId);
  assert.equal(repaired.repaired, true);
  const resolved = conductorFor({ root: bus, workspaceId });
  assert.equal(resolved.conductor, INSTANCE);
  assert.equal(resolved.live, true);
});

test("a claim another LIVE session holds is never stolen", async (t) => {
  const { bus, workspace, workspaceId, session } = fixture(t);
  const row = open(session, workspace, workspaceId);
  // The other session is live and attributed to the workspace, and claimed first.
  open(session, workspace, workspaceId, OTHER);
  claimFor(bus, workspaceId, OTHER);
  claimFor(bus, workspaceId, INSTANCE, new Date().toISOString());
  captureLegacyClaimCutoff(bus);

  // This session's row is gone; the other keeps the workspace.
  sweep(bus, row.sessionId);
  const stated = await reassertAttachment(
    { sessionId: row.sessionId, instance: INSTANCE, workspace: row.workspace },
    ports(session, bus)
  );
  assert.equal(stated.repaired, true, "the presence is still repaired");
  assert.equal(stated.reasserted, false);
  assert.equal(stated.conflict?.instance, OTHER);
  assert.equal(conductorFor({ root: bus, workspaceId }).conductor, null, "two standing claims freeze election");
});

test("an explicitly closed session is never re-registered", async (t) => {
  const { bus, workspace, workspaceId, session } = fixture(t);
  const row = open(session, workspace, workspaceId);
  const bridgePorts = ports(session, bus);
  await reassertAttachment(
    { sessionId: row.sessionId, instance: INSTANCE, workspace: row.workspace },
    bridgePorts
  );

  session.close(row.sessionId);
  sweep(bus, row.sessionId);
  const stated = await reassertAttachment(
    { sessionId: row.sessionId, instance: INSTANCE, workspace: row.workspace },
    bridgePorts
  );
  assert.equal(stated.repaired, false);
  assert.equal(stated.attempts, 0, "a closed session is not even attempted");
  assert.equal(presence(bus, row.sessionId), undefined, "close is a decision, not a gap to repair");
});

test("a failing publish is retried a bounded number of times and reported", async (t) => {
  const { bus, workspace, workspaceId, session } = fixture(t);
  const row = open(session, workspace, workspaceId);
  let attempts = 0;
  const stated = await reassertAttachment(
    { sessionId: row.sessionId, instance: INSTANCE, workspace: row.workspace },
    {
      ...ports(session, bus),
      publish: async () => {
        attempts++;
        throw new Error("store unavailable");
      }
    }
  );
  assert.equal(attempts, 3, "three attempts, never an unbounded loop");
  assert.equal(stated.repaired, false);
  assert.equal(stated.reasserted, false);
  assert.match(String(stated.error), /store unavailable/);
});
