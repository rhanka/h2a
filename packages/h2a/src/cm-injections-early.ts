/**
 * Load-time-read seams of the cluster-mesh local runtime (big-bang P9).
 *
 * Copied modules read these collections while they themselves evaluate —
 * `H2A_CLI_MCP_TOOL_DESCRIPTORS` spreads `TRACK_READ_TOOL_DESCRIPTORS`
 * (`runtime/mcp/tools`), `TRACK_READ_TOOL_NAMES` maps it
 * (`runtime/mcp/server`), and `V2_FLAG_VERB` spreads `V2_KEYS`
 * (`runtime/subcontractors/webjobs-cli-verbs`). They must therefore be
 * registered before any copied module evaluates, from a leaf module whose
 * only dependencies are the seam registry and the provider leaves — never
 * from the main composition root, whose own dependency subtree evaluates
 * copied modules first. `cm-injections.ts` imports this module first;
 * registration here is fully synchronous (the webjobs leaves load on first
 * use, because the h2a-runtime peer may be absent). Port types widen host payloads where the real implementations
 * are narrower; the pass-through adapter only re-types the boundary.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  hostPathsFromPackageRoot,
  registerHostPaths,
  registerProviderEvidence,
  registerTrackMcp,
  registerWebjobs,
  registerWebjobsAuth,
  registerWebjobsProc,
} from "@sentropic/cluster-mesh/workstation/local/h2a";
import type { H2aProviderEvidenceModulePort } from "@sentropic/cluster-mesh/workstation/local/h2a";
import { requireEsm } from "./require-esm.js";

// Seam 18 (P8b): real h2a package-root asset/entrypoint paths. This
// module compiles to `dist/cm-injections-early.js`, so the installed
// `@sentropic/h2a` root (holding `dist/`, `focus-kit/`, `registry/`,
// `vendor/`, `focus-app/`) is one level up.
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
// The helper also derives `workerPreload` (`dist/cm-injections.js`): Focus build
// workers are fresh Node processes and register the same seams through it.
registerHostPaths(hostPathsFromPackageRoot(packageRoot));
// Loaded on first read: `run` and `restore` evaluate this module in every
// process and never serve a Track tool, so they must not pay for its MCP graph.
type TrackMcpModule = typeof import("@sentropic/track/mcp");
const trackMcp = () => requireEsm<TrackMcpModule>("@sentropic/track/mcp");
registerTrackMcp({
  get descriptors() { return trackMcp().TRACK_READ_TOOL_DESCRIPTORS; },
  callTool: (source, name, args) =>
    trackMcp().callTrackReadTool(source as Parameters<TrackMcpModule["callTrackReadTool"]>[0], name, args),
});
// The core must start without the h2a-runtime peer: load these leaves on first
// property access, never at registration.
const lazyModule = <T extends object>(specifier: string): T =>
  new Proxy({} as T, { get: (_target, name) => Reflect.get(requireEsm<T>(specifier), name) });
registerWebjobs(lazyModule("@sentropic/h2a-runtime/subcontractors/webjobs"));
registerWebjobsAuth(lazyModule("@sentropic/h2a-runtime/subcontractors/webjobs-auth"));
registerWebjobsProc(lazyModule("@sentropic/h2a-runtime/subcontractors/webjobs-proc"));
// Synchronous: `createMcpServer` reads `directProvider` while it is created, and
// a session opened in the same tick must already carry provider proof. The
// runtime peer stays optional, so only an absent peer degrades to "no proof";
// any other load failure stops the server.
registerProviderEvidence({
  get directProvider() {
    try {
      return requireEsm<H2aProviderEvidenceModulePort>("@sentropic/h2a-runtime/provider-evidence").directProvider;
    } catch (error) {
      if (!["ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      return undefined;
    }
  },
} as H2aProviderEvidenceModulePort);
