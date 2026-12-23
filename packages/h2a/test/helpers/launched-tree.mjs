// One node of a real process tree. argv[2] is `{ role, title?, children?, caller? }`.
// Every node prints `<role> <pid>`; a `caller` node answers one JSON request per
// stdin line with the delegation verdict of the process it really is.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const { role, title, children = [], caller } = JSON.parse(process.argv[2]);
if (title) process.title = title;
for (const child of children) {
  spawn(process.execPath, [process.argv[1], JSON.stringify(child)], { stdio: "inherit" });
}
process.stdout.write(`${JSON.stringify({ role, pid: process.pid })}\n`);
setTimeout(() => process.exit(0), 60_000);
if (caller) {
  // Runs as its own process, outside the test runner's preload.
  await import("../../dist/cm-injections.js");
  const { authorizeCliVibeDelegation } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/vibe-delegation");
  createInterface({ input: process.stdin }).on("line", line => {
    const { root, lane, main } = JSON.parse(line);
    process.env.H2A_ROOT = root;
    let verdict = "accepted";
    try { authorizeCliVibeDelegation(lane, main); } catch (error) { verdict = error.message; }
    process.stdout.write(`${JSON.stringify({ role, verdict })}\n`);
  });
}
