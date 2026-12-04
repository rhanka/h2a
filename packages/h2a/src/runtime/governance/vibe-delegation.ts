import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { effectiveOrgInstances } from "../../org.js";
import { canonicalAddress, listPresence } from "../local-files/index.js";
import { createLocalStore } from "../local-files/store.js";
import type { H2ASession } from "../../session.js";
import { conductorFor } from "./conductor.js";

const REFUSAL = "Vibe headless requires a live conductor or swarm (CONTROL) authorized in the target workspace";

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function checkDelegation(root: string, lane: string, main: string, ownsSession: (session: H2ASession) => boolean): void {
  const candidates = listPresence(root, { sweep: false }).filter(session => {
    if (!session.workspace?.path || !ownsSession(session)) return false;
    try {
      const path = realpathSync(session.workspace.path);
      return path === lane || path === main;
    } catch { return false; }
  });
  const instances = new Set(candidates.map(session => canonicalAddress(session.instance)));
  if (instances.size !== 1) throw new Error(REFUSAL);
  const instance = [...instances][0];
  if (candidates.some(session => {
    const elected = conductorFor({ root, workspaceId: session.workspace!.id }).conductor;
    return elected !== null && canonicalAddress(elected) === instance;
  })) return;
  // CONTROL is the registered swarm role used by the central MCP policy.
  const store = createLocalStore({ root, allowVersionMismatch: true, initialize: false });
  const swarm = effectiveOrgInstances(store.listInstances(), store.listOrgMembership()).some(entry =>
    canonicalAddress(entry.instance) === instance && entry.roles.includes("CONTROL"));
  if (!swarm) throw new Error(REFUSAL);
}

/**
 * Sessions already living in the lane. A headless run is dispatched to a whole
 * worktree, so an interactive session there is an occupant the reservation must
 * refuse: two Vibe processes would otherwise share one `.tmp`, one run tree and
 * one MCP-free premise.
 */
export function liveWorkspaceSessions(root: string, lane: string): readonly string[] {
  let canonical: string;
  try { canonical = realpathSync(lane); } catch { return []; }
  return listPresence(root, { sweep: false }).filter(session => {
    if (!session.workspace?.path) return false;
    try { if (realpathSync(session.workspace.path) !== canonical) return false; } catch { return false; }
    if (session.mirroredAt !== undefined) return false;
    return session.pid === undefined || processAlive(session.pid);
  }).map(session => session.sessionId);
}

export function authorizeMcpVibeDelegation(root: string, lane: string, main: string, caller?: {
  delegatorInstance: string;
  delegatorTmuxSession: string;
}): void {
  if (!caller) throw new Error(REFUSAL);
  checkDelegation(root, lane, main, session => session.mirroredAt === undefined &&
    canonicalAddress(session.instance) === canonicalAddress(caller.delegatorInstance) &&
    (session.launchContext?.nativePty?.session ?? session.launchContext?.tmux?.session) === caller.delegatorTmuxSession);
}

export function authorizeCliVibeDelegation(lane: string, main: string): void {
  const root = process.env.H2A_ROOT || join(homedir(), "h2a-workspace", ".h2a");
  const ancestors = new Set<number>();
  // The local process ancestry ties the CLI to the live host. Session names
  // and H2A_INSTANCE supplied through the environment do not prove ownership.
  for (let pid = process.ppid; pid > 1 && !ancestors.has(pid);) {
    ancestors.add(pid);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    } catch { break; }
  }
  const pane = process.env.TMUX_PANE;
  let panePid: number | undefined;
  if (/^%\d+$/.test(pane ?? "")) {
    try {
      panePid = Number(execFileSync("tmux", ["display-message", "-p", "-t", pane!, "#{pane_pid}"],
        { encoding: "utf8", timeout: 250, stdio: ["ignore", "pipe", "ignore"] }).trim());
    } catch { /* Fail closed if the pane cannot be resolved. */ }
  }
  checkDelegation(root, lane, main, session => {
    if (session.mirroredAt !== undefined) return false;
    const nativePid = session.launchContext?.nativePty?.cliPid;
    if (nativePid !== undefined) return ancestors.has(nativePid);
    return panePid !== undefined && ancestors.has(panePid) && session.launchContext?.tmux?.pane === pane;
  });
}
