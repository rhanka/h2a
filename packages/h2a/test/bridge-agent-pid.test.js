/**
 * Review #705 §3 (the original bug): `sessions.ts` built the presence with
 * `pid: request.pid ?? process.pid`, so a presence opened THROUGH the central
 * carried the CENTRAL's pid whenever the caller omitted `pid`.
 *
 * Contract pinned here:
 *  - the bridge always passes the agent's own pid (plus its start-time, same
 *    units as conv-guard's `observeProcess`/`currentIdentity`), so the row
 *    names its real owner;
 *  - a registry running behind a central never silently stamps its own pid:
 *    with `requireExplicitPid` it REFUSES a pid-less open with a typed error,
 *    and with `defaultPid` (the agent pid the bridge resolved) it stamps the
 *    agent instead.
 *
 * Pids below are fictive fixtures, never live processes.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { SessionRegistry } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/sessions";
import { sessionOpenRequest } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/handlers";
import { isH2ASession } from "../dist/session.js";
import { computeDurableWorkspaceId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import { readPresence } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";

/** Fictive agent pid: far above any real pid, so it can never match central. */
const AGENT_PID = 42424242;
const AGENT_START_TIME = 123456789;
const INSTANCE = "codex:swarm:eeeeeeeeeeee";

function fixture(t) {
  const scratch = join(process.cwd(), ".tmp");
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "bridge-pid-")));
  const bus = join(root, "bus", ".h2a");
  const workspace = root;
  // Deterministic fixture id: the pure derivation over fixed inputs keeps the
  // production `ws:<hex>` shape with no live `git` call, so the id resolves
  // identically inside the D16 sandbox (where the outer checkout is unreadable
  // to git) and outside it.
  const workspaceId = computeDurableWorkspaceId("ci-705-bridge-pid-fixture", "");
  assert.match(workspaceId, /^ws:[a-f0-9]{64}$/);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRef = { id: workspaceId, path: workspace, host: "codex", label: "swarm" };
  return { bus, workspaceRef };
}

test("a central-hosted registry refuses a pid-less open instead of stamping its own pid", async (t) => {
  const { bus, workspaceRef } = fixture(t);
  const session = new SessionRegistry(bus, { autoHeartbeat: false, requireExplicitPid: true });
  t.after(() => session.closeAll());
  assert.throws(
    () => session.open({ instance: INSTANCE, workspace: workspaceRef }),
    (err) => typeof err === "object" && err !== null && err.code === "session_pid_required",
    "pid-less open behind a central is a typed refusal, never a central-pid row"
  );
  assert.equal(readPresence(bus, "sess:never-written"), undefined);
});

test("with the bridge-resolved agent pid, a pid-less open stamps the agent, never the central", async (t) => {
  const { bus, workspaceRef } = fixture(t);
  const session = new SessionRegistry(bus, { autoHeartbeat: false, defaultPid: AGENT_PID });
  t.after(() => session.closeAll());
  const row = session.open({ instance: INSTANCE, workspace: workspaceRef });
  assert.equal(row.pid, AGENT_PID);
  assert.equal(readPresence(bus, row.sessionId)?.pid, AGENT_PID);
  assert.notEqual(row.pid, process.pid, "the central pid is never stamped");
});

test("an explicit caller pid still wins over the bridge default", async (t) => {
  const { bus, workspaceRef } = fixture(t);
  const session = new SessionRegistry(bus, { autoHeartbeat: false, defaultPid: AGENT_PID });
  t.after(() => session.closeAll());
  const row = session.open({ instance: INSTANCE, workspace: workspaceRef, pid: 7777777 });
  assert.equal(row.pid, 7777777);
  assert.equal(readPresence(bus, row.sessionId)?.pid, 7777777);
});

test("the bridge forwards the agent pid and start-time into the stored presence", async (t) => {
  const { bus, workspaceRef } = fixture(t);
  const session = new SessionRegistry(bus, { autoHeartbeat: false });
  t.after(() => session.closeAll());
  const request = sessionOpenRequest(
    { instance: INSTANCE, host: "codex", pid: AGENT_PID, startTime: AGENT_START_TIME },
    undefined
  );
  assert.equal(request.pid, AGENT_PID);
  assert.equal(request.startTime, AGENT_START_TIME);
  const row = session.open({ ...request, workspace: workspaceRef });
  assert.equal(row.pid, AGENT_PID);
  assert.equal(row.startTime, AGENT_START_TIME);
  const stored = readPresence(bus, row.sessionId);
  assert.equal(stored?.pid, AGENT_PID);
  assert.equal(stored?.startTime, AGENT_START_TIME);
});

test("a pid-less open without central mode keeps the standalone fallback", async (t) => {
  const { bus, workspaceRef } = fixture(t);
  const session = new SessionRegistry(bus, { autoHeartbeat: false });
  t.after(() => session.closeAll());
  const row = session.open({ instance: INSTANCE, workspace: workspaceRef });
  assert.equal(row.pid, process.pid, "standalone mcp-serve keeps stamping its own (agent-side) pid");
});

test("startTime is validated like pid: integer only", async (t) => {
  const base = {
    sessionId: "sess:eeeeeeeeeeee",
    instance: INSTANCE,
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    state: "live",
    interests: { scopes: [], negotiations: [] },
    subscribedTopics: []
  };
  assert.equal(isH2ASession({ ...base, startTime: AGENT_START_TIME }), true);
  assert.equal(isH2ASession({ ...base, startTime: 12.5 }), false);
  assert.equal(isH2ASession({ ...base, startTime: "123" }), false);
});
