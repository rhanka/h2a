/**
 * Test-only preload: register the cluster-mesh host seams in the processes that
 * import the moved runtime directly (test files and their inline fixtures).
 *
 * `fork()` and `new Worker()` inherit `--import`, so this file is also evaluated
 * in real product children. Those must keep their production conditions:
 * - cluster-mesh worker entries start WITHOUT host registration, and a missing
 *   seam there is a product defect the suite has to expose;
 * - h2a entries register the seams themselves.
 */
import { readFileSync } from "node:fs";
import { isMainThread } from "node:worker_threads";

const entry = process.argv[1] ?? "";
const productEntry = entry.includes("/@sentropic/cluster-mesh/dist/") || /\/packages\/[^/]+\/dist\//.test(entry);
if (isMainThread && !productEntry) {
  await import("../../dist/cm-injections.js");
  // Before the move, runtime/mcp-central imported cli.js statically; central
  // attachments still need its synchronous runMcpServe registration.
  let source = "";
  try { source = readFileSync(entry, "utf8"); } catch { /* inline script */ }
  if (/runtime\/mcp-central(?:-attachment)?(?:\.js)?["'`]/.test(source)) await import("../../dist/cli.js");
}
