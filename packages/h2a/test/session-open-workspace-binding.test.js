/**
 * B4 (bridge re-registration): a session opened over MCP must publish a
 * presence the conductor election can ATTRIBUTE.
 *
 * Field bug (swarm, 06/12 15:30): the conductor's presence was swept during an
 * event-loop stall, and every repair path failed:
 *   1. `h2a_session_open` had no workspace parameter, so the reopened presence
 *      carried NO `workspace` and `h2a_conductor` answered conductor=null,
 *      candidates=[], live=false — `h2a_run` then refused with
 *      "requires a live conductor".
 *   2. Reopening the owner's own sessionId failed with "already open"
 *      (SessionRegistry held the entry while its presence row was gone), and
 *      another id failed on ownership: the session could not repair itself.
 *   3. A path that resolved before the sweep (a conductor's tmp/ worktree) was
 *      refused afterwards, because claimability had been lost with the row.
 *
 * These cases pin the contract: the presence is bound to the identity's
 * workspace root (never an arbitrary path argument), a same-instance re-open
 * UPDATES the row idempotently and keeps it claimable, and an explicit close
 * is never undone by a later open.
 */
import { fixtureAttachment, fixtureCommit, seedClaimHistory, seedVerifiedClaim } from "./helpers/claim-history.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { conductorFor } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/conductor";
import { createMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/server";
import { durableWorkspaceId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import { listPresence } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import { H2A_CLI_MCP_TOOL_DESCRIPTORS } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/tools";
import { localStorePaths, presenceFile } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/paths";

const INSTANCE = "codex:stp-apps:aaaaaaaaaaaa";

function fixture(t) {
  const scratch = join(process.cwd(), "tmp");
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "session-open-binding-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bus = join(root, "bus", ".h2a");
  const main = join(root, "project");
  mkdirSync(main, { recursive: true });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (...args) => execFileSync("git", args, { cwd: main, env, stdio: "pipe" });
  git("init", "-q");
  fixtureCommit(main);
  const lane = join(main, ".tmp", "builder");
  git("worktree", "add", "-q", "-b", "builder", lane);
  return { root, bus, main, lane, git };
}

/** A server whose identity reports `instance` on the workspace root `workspaceRoot`. */
function boundServer(bus, workspaceRoot, instance = INSTANCE) {
  return createMcpServer({
    root: bus,
    workspaceRoot,
    sessions: { provider: () => fixtureAttachment(instance) },
    identity: {
      status: () => ({
        state: "identity_ready",
        attemptId: "attempt-fixture",
        instance,
        sessionId: "sess:fixture",
        signingAvailable: true
      }),
      start: () => {},
      retry: () => false,
      cancel: () => {},
      signer: () => undefined
    }
  });
}

/** The published presence file for a session id (the sweep target). */
function presencePath(bus, sessionId) {
  return presenceFile(localStorePaths(bus), sessionId);
}

function sessions(bus) {
  return listPresence(bus, { sweep: false, includeExpired: true });
}

test("h2a_session_open binds the presence to the identity workspace and it is claimable as conductor", (t) => {
  const { bus, main } = fixture(t);
  const server = boundServer(bus, main);
  t.after(() => server.sessions.closeAll());

  const opened = server.callTool("h2a_session_open", { instance: INSTANCE, host: "codex" });
  assert.ok(!("error" in opened), `unexpected error: ${JSON.stringify(opened)}`);
  const expectedId = durableWorkspaceId(main);
  assert.equal(opened.session.workspace?.id, expectedId, "presence must carry the identity workspace id");
  assert.equal(realpathSync(opened.session.workspace.path), realpathSync(main));

  const [row] = sessions(bus);
  assert.equal(row.workspace?.id, expectedId, "the row on disk carries the workspace");

  seedVerifiedClaim(bus, {
    type: "claim", gitCommonDir: join(main, ".git"),
    workspaceId: expectedId,
    instance: INSTANCE,
    sessionId: opened.session.sessionId,
    at: new Date().toISOString()
  });
  const resolved = server.callTool("h2a_conductor", { workspacePath: main });
  assert.equal(resolved.conductor, INSTANCE, "an opened session must be electable");
  assert.equal(resolved.live, true);
  assert.equal(resolved.candidates.length, 1);
});

test("a swept presence is repaired by reopening the owner's sessionId (idempotent rewrite, still claimable)", (t) => {
  const { bus, main } = fixture(t);
  const server = boundServer(bus, main);
  t.after(() => server.sessions.closeAll());

  const first = server.callTool("h2a_session_open", { instance: INSTANCE, host: "codex" });
  assert.ok(!("error" in first));
  const sessionId = first.session.sessionId;
  // The sweep: the row is gone while the registry still holds the OPEN session.
  rmSync(presencePath(bus, sessionId));
  assert.equal(sessions(bus).length, 0);

  const again = server.callTool("h2a_session_open", { instance: INSTANCE, host: "codex", sessionId });
  assert.ok(!("error" in again), `a live owner must be able to repair: ${JSON.stringify(again)}`);
  assert.equal(again.session.sessionId, sessionId, "the same id is reused, never a second one");
  assert.equal(again.session.workspace?.id, durableWorkspaceId(main));
  const [row] = sessions(bus);
  assert.equal(row.sessionId, sessionId);
  assert.equal(row.state, "live");
  assert.ok(row.workspace?.id, "the resurrected row is attributed");

  // Idempotent: a second repair changes nothing but the heartbeat.
  const third = server.callTool("h2a_session_open", { instance: INSTANCE, host: "codex", sessionId });
  assert.ok(!("error" in third));
  assert.equal(sessions(bus).length, 1);

  seedVerifiedClaim(bus, {
    type: "claim", gitCommonDir: join(main, ".git"),
    workspaceId: durableWorkspaceId(main),
    instance: INSTANCE,
    sessionId,
    at: new Date().toISOString()
  });
  assert.equal(conductorFor({ root: bus, workspaceId: durableWorkspaceId(main) }).conductor, INSTANCE);
});

test("a linked path stays ineligible across presence repair", (t) => {
  const { bus, main, lane } = fixture(t);
  const server = boundServer(bus, main);
  t.after(() => server.sessions.closeAll());
  const laneId = durableWorkspaceId(lane);
  const claim = (workspaceId) => seedClaimHistory(bus, {
    type: "claim", gitCommonDir: join(main, ".git"),
    workspaceId,
    instance: INSTANCE,
    at: new Date().toISOString()
  });

  // Identity resolved on the conductor's worktree lane.
  const laneServer = boundServer(bus, lane);
  t.after(() => laneServer.sessions.closeAll());
  const opened = laneServer.callTool("h2a_session_open", { instance: INSTANCE, host: "codex" });
  assert.ok(!("error" in opened));
  assert.equal(opened.session.workspace?.id, laneId);
  claim(laneId);
  assert.equal(laneServer.callTool("h2a_conductor", { workspacePath: lane }).conductor, null);
  assert.equal(laneServer.callTool("h2a_conductor", { workspaceId: laneId }).conductor, null);

  // Sweep, then repair over MCP with the owner's sessionId.
  rmSync(presencePath(bus, opened.session.sessionId));
  assert.equal(conductorFor({ root: bus, workspaceId: laneId }).live, false, "the sweep really lost the election");
  const repaired = laneServer.callTool("h2a_session_open", {
    instance: INSTANCE,
    host: "codex",
    sessionId: opened.session.sessionId
  });
  assert.ok(!("error" in repaired), JSON.stringify(repaired));
  assert.equal(laneServer.callTool("h2a_conductor", { workspacePath: lane }).conductor, null);

  // The main checkout never resolved for this session and stays unresolved.
  assert.equal(conductorFor({ root: bus, workspaceId: durableWorkspaceId(main) }).conductor, null);
  assert.equal(server.sessions.list().length, 0, "a bound server never adopts another identity's session");
  void main;
});

test("a workspace argument on another path is refused, never published", (t) => {
  const { bus, main, lane } = fixture(t);
  const server = boundServer(bus, main);
  t.after(() => server.sessions.closeAll());

  const refused = server.callTool("h2a_session_open", {
    instance: INSTANCE,
    host: "codex",
    workspace: { id: durableWorkspaceId(lane), path: lane, host: "codex", label: "builder" }
  });
  assert.ok("error" in refused, "another path must not become this identity's presence");
  assert.equal(server.sessions.list().length, 0);
  assert.equal(sessions(bus).length, 0);

  // The manual workaround still works when it names the identity's own workspace.
  const accepted = server.callTool("h2a_session_open", {
    instance: INSTANCE,
    host: "codex",
    workspace: { id: durableWorkspaceId(main), path: main, host: "codex", label: "stp-apps" }
  });
  assert.ok(!("error" in accepted), JSON.stringify(accepted));
  assert.equal(accepted.session.workspace.label, "stp-apps");
});

test("an explicitly closed session is not re-registered by a later open", (t) => {
  const { bus, main } = fixture(t);
  const server = boundServer(bus, main);

  const opened = server.callTool("h2a_session_open", { instance: INSTANCE, host: "codex" });
  assert.ok(!("error" in opened));
  const sessionId = opened.session.sessionId;
  const closed = server.callTool("h2a_session_close", { sessionId });
  assert.ok(!("error" in closed));
  assert.equal(sessions(bus).length, 0);

  const reopened = server.callTool("h2a_session_open", { instance: INSTANCE, host: "codex", sessionId });
  assert.ok("error" in reopened, "close is a decision: no implicit resurrection");
  assert.match(String(reopened.error), /already open/);
  assert.equal(sessions(bus).length, 0, "no presence after the close");
});

test("a session opened without any identity stays workspace-free (tool-only mode)", (t) => {
  const { bus } = fixture(t);
  const server = createMcpServer({ root: bus });
  t.after(() => server.sessions.closeAll());

  const opened = server.callTool("h2a_session_open", { instance: INSTANCE, host: "codex" });
  assert.ok(!("error" in opened));
  assert.equal(opened.session.workspace, undefined);
  const [row] = sessions(bus);
  assert.equal(row.workspace, undefined);
});

test("the served h2a_session_open schema advertises the workspace binding", () => {
  const descriptor = H2A_CLI_MCP_TOOL_DESCRIPTORS.find((tool) => tool.name === "h2a_session_open");
  assert.ok(descriptor, "h2a_session_open must be served");
  const workspace = descriptor.inputSchema.properties.workspace;
  assert.ok(workspace, "the workspace binding is advertised (conductors rely on it)");
  assert.equal(workspace.type, "object");
  assert.deepEqual(
    [...(workspace.required ?? [])].sort(),
    ["host", "id", "label"]
  );
  for (const field of ["id", "path", "host", "label", "repo"]) {
    assert.ok(workspace.properties[field], `workspace.${field} must be described`);
  }
});
