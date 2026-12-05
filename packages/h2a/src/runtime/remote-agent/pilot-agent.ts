/**
 * Pilot agent lifecycle (rc2 L3, first slice of LH-10). `up` runs the agent in the foreground of the terminal that typed it,
 * `down` asks it to stop. One agent per OS account: it holds `acquireAgentLock` for its whole life. No PID file: liveness and
 * the outcome of `down` are read by probing that lock, and `down` leaves an empty stop request next to it. The agent also
 * ends on kill, at its next poll. An `up` typed at the terminal is what lifts the kill flag file (LH-10).
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isRemoteControlKilledByEnv } from "./flag.js";
import { KEYRING_DIR, NODE_KEY_DIR, resolveNodeKeyDir } from "./keyring.js";
import { acquireAgentLock } from "./keyring-lock.js";
import { createLinkPort, remoteLinkGate, type LinkPort } from "./link-port.js";
import { createPilotHttpsTransport, type PilotHttpsOptions } from "./pilot-https.js";
import { remoteControlKillFlagFile, type RemoteControlResult, type RemoteControlRunOptions } from "./service.js";

export const AGENT_STOP_FILE = "agent.stop";
export const PILOT_AGENT_POLL_MS = 200;
export const PILOT_AGENT_DOWN_TIMEOUT_MS = 5_000;
type Env = Readonly<Record<string, string | undefined>>;
export type PilotStation = Pick<PilotHttpsOptions, "server" | "credential">;
/** What runs under the lock: the publisher (L4) and the executor (L12) join here. `stop` aborts when the agent ends. */
export type PilotAgentTask = (port: LinkPort, stop: AbortSignal) => Promise<void>;
export type PilotAgentPorts = Readonly<{ station?: (env: Env) => PilotStation | Promise<PilotStation>; tasks?: readonly PilotAgentTask[]; log?: (line: string) => void }>;

/** The bound server and the station bearer of the active sentropic federation, from the lazily loaded runtime package. */
async function runtimeStation(env: Env): Promise<PilotStation> {
  const packageName: string = "@sentropic/h2a-runtime";
  const runtime = (await import(packageName)) as { pilotLinkStationForH2a?: (request: { env: Env }) => PilotStation };
  if (typeof runtime.pilotLinkStationForH2a !== "function") throw new Error("@sentropic/h2a-runtime does not export pilotLinkStationForH2a");
  return runtime.pilotLinkStationForH2a({ env });
}

export async function runPilotAgentVerb(verb: "up" | "down", options: RemoteControlRunOptions, ports: PilotAgentPorts = {}): Promise<RemoteControlResult> {
  const env = options.env ?? process.env;
  const keyring = { env, ...(options.configDir !== undefined ? { configDir: options.configDir } : {}) };
  const stopFile = join(resolveNodeKeyDir(keyring), NODE_KEY_DIR, KEYRING_DIR, AGENT_STOP_FILE);
  const refuse = (reason: string, detail = reason): RemoteControlResult => ({ ok: false, verb, reason, message: `h2a remote ${verb}: ${detail}` });
  for (let waited = 0; verb === "down"; waited += PILOT_AGENT_POLL_MS) {
    const probe = await acquireAgentLock(keyring);
    if (probe.ok) { probe.release(); rmSync(stopFile, { force: true }); return { ok: true, verb, state: "ok" }; }
    if (probe.reason !== "agent-already-running") return refuse(probe.reason);
    if (waited >= PILOT_AGENT_DOWN_TIMEOUT_MS) return refuse("agent-still-running");
    writeFileSync(stopFile, "", { mode: 0o600 });
    await delay(PILOT_AGENT_POLL_MS);
  }
  if (isRemoteControlKilledByEnv(env)) return refuse("killed", "killed (H2A_REMOTE_OFF is set)");
  const lock = await acquireAgentLock(keyring);
  if (!lock.ok) return refuse(lock.reason);
  const stop = new AbortController();
  try {
    const station = await (ports.station ?? runtimeStation)(env);
    const gate = remoteLinkGate(options.root, env);
    const port = createLinkPort(createPilotHttpsTransport(station), gate);
    rmSync(remoteControlKillFlagFile(options.root), { force: true });
    rmSync(stopFile, { force: true });
    const log = ports.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
    log(`h2a remote up: agent running, link to ${new URL(station.server).origin}; stop it with \`h2a remote down\``);
    const tasks = (ports.tasks ?? []).map((task) => task(port, stop.signal).catch((error: unknown) => log(`h2a remote up: a task ended on ${String(error)}`)));
    while (gate() === undefined && !existsSync(stopFile)) await delay(PILOT_AGENT_POLL_MS);
    stop.abort();
    await Promise.allSettled([port.close(), ...tasks]);
    return { ok: true, verb, state: "ok" };
  } catch (error) {
    return refuse("link-unconfigured", `link-unconfigured (${(error as Error).message})`);
  } finally {
    lock.release();
  }
}
