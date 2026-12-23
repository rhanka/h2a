/**
 * Public subpath `@sentropic/h2a/registry/definitions` (big-bang P9): the
 * module moved verbatim to `@sentropic/cluster-mesh/workstation/local/h2a`;
 * this shim keeps the published h2a subpath working.
 */
// Host paths and the Track seam must be registered before the module evaluates.
import "./cm-injections-early.js";

export * from "@sentropic/cluster-mesh/workstation/local/h2a/registry/definitions";
