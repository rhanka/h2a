/**
 * Detached boot upgrade worker, h2a side: argv is `<root> <ttlMs> <auto|check>`.
 *
 * The boot worker lives in cluster-mesh and needs the h2a host paths (installed
 * version, managed root). A `--import` preload cannot register them: the managed
 * image policy refuses every loader but its own. This entry is part of the image,
 * so it registers the seams itself, then runs the boot worker in the same process.
 */
const upgrade = new URL("./runtime/upgrade/", import.meta.resolve("@sentropic/cluster-mesh/workstation/local/h2a"));
// The image gate comes first: no other image module may evaluate before it.
const { ensureManagedImageExecution } = await import(new URL("image-entry.js", upgrade).href);
await ensureManagedImageExecution(import.meta.url);
await import("./cm-injections-early.js");
await import(new URL("boot-worker.js", upgrade).href);
export {};
