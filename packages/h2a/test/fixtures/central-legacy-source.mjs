// Day-1 fixture: a protocol-2 central that predates the unmanaged handover
// protocol (no /_h2a-central/handover route), loaded from an installed
// payload's dist. Stops like `h2a mcp-central-serve` on SIGTERM.
// argv: <dist-dir> <root> <runtime-base> <physical-prefix>
import { dirname } from "node:path";
import { importImageRuntime } from "../helpers/image-runtime.js";

const [distDir, root, runtimeBase, physicalPrefix] = process.argv.slice(2);
const { startCentralMcpServer } = await importImageRuntime(dirname(distDir), "runtime/mcp-central.js", ".");
const started = await startCentralMcpServer({ root, runtimeBase, physicalPrefix, env: process.env, unmanagedHandover: false });
if (started.kind !== "started") { process.stderr.write("legacy fixture: central already running\n"); process.exit(2); }
process.stdout.write(JSON.stringify({ ready: true, generation: started.generation, endpoint: started.endpoint }) + "\n");
let stopping = false;
const stop = async () => {
  if (stopping) return; stopping = true;
  await started.stop();
  process.exit(0);
};
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void stop());
await started.closed;
process.exit(0);
