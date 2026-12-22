// Plays the CLI of an `h2a run` launch: its parent is the wrapper, argv[2] the
// wrapper's reader, and the real `h2a mcp-serve` below is its direct child.
// Runs as its own process, outside the test runner's preload.
import "../../dist/cm-injections.js";
import { join } from "node:path";
import { createLocalStore } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/store";
import { listPresence, writePresence } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import { callRpc, spawnMcp, stopChildren, waitForIdentity } from "./mcp-fix-lab.js";
import { qualifiedEnvironment } from "./qual-env.js";

const [, , readerPid, dir, root, checkout, lane] = process.argv;
const env = qualifiedEnvironment(dir);
const server = spawnMcp({ root, cwd: checkout, useCentral: false, args: ["--auto-open", "--host", "muse"], env: {
  ...env, PATH: `${join(dir, "bin")}:${env.PATH}`, MISTRAL_API_KEY: "fictitious-delegated-key",
  H2A_VIBE_ENV_FILE: join(dir, "vibe.env"), VIBE_HOME: join(dir, "vibe-home"),
} });
let id = 0;
const rpc = (method, params) => callRpc(server, { jsonrpc: "2.0", id: ++id, method, params });
const run = async name => {
  const args = { profile: "vibe", name, workspace: lane, prompt: "Fictitious brief", background: true,
    role: "build", model: "deepseek-4.1-flash" };
  for (let attempt = 0; ; attempt++) {
    const { message } = await rpc("tools/call", { name: "h2a_run", arguments: args });
    const result = JSON.parse(message.result.content[0].text);
    if (attempt === 200 || !["launching", "started"].includes(result.state)) return result;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
};
try {
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } });
  const identity = await waitForIdentity(server, status => status.state !== "identity_pending");
  const own = listPresence(root, { sweep: false }).find(row => row.instance === identity.instance);
  const alone = await run("fixture-alone");
  const reader = "muse:cv-muse:aaaaaaaaaaaa";
  const at = new Date().toISOString();
  writePresence(root, { sessionId: "sess:reader", instance: reader, host: "muse", pid: Number(readerPid), state: "live",
    startedAt: at, heartbeatAt: at, workspace: own.workspace, interests: { scopes: ["scope:default"], negotiations: [] },
    subscribedTopics: [], launchContext: { cwd: checkout, command: "fixture",
      nativePty: { session: "h2a-cv-muse", cliPid: process.pid } } });
  const unseated = await run("fixture-unseated");
  createLocalStore({ root }).registerInstance({ id: reader, instance: reader, roles: ["CONTROL"], scopes: ["scope:default"],
    capabilities: [], endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: at });
  const seated = await run("fixture-seated");
  process.stdout.write(JSON.stringify({ terminal: own.launchContext ?? null, alone, unseated, seated }));
} finally {
  await stopChildren(server);
}
