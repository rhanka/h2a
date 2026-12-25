/**
 * Composition root for the cluster-mesh local runtime (big-bang P9).
 *
 * Registers the 21 host-injected seams (load-time ones via the early leaf) of
 * `@sentropic/cluster-mesh/workstation/local/h2a` with their h2a
 * implementations (see P9-wiring), then calls `assertInjected()` so boot
 * fails fast when a seam is missing. Import this module for its side
 * effect FIRST in every h2a entry that can reach the copied runtime
 * (`cli.ts`, `index.ts`, `bin-heavy.ts`, and the MCP branch of `bin.ts`).
 *
 * `./cm-injections-early.js` runs first: it registers the seams that
 * copied modules read while evaluating (Track descriptors, webjobs
 * `V2_KEYS`) from a leaf module, because this module's own dependency
 * subtree evaluates copied modules before this body can run. Loader
 * seams stay lazy (`() => import(...)`) — the copied code relies on lazy
 * resolution of `@sentropic/h2a-runtime`. `runMcpServe` is registered
 * behind a lazy wrapper for the same reason: `cli.ts` is the heavy
 * monolith, it imports this module, and fast paths must not load it
 * eagerly. Registration is fully synchronous.
 */
import "./cm-injections-early.js";
import { fileURLToPath } from "node:url";
import { requireEsm } from "./require-esm.js";
import type { FocusDossierValidatorPort, H2aLaneScopeAdapterModulePort, H2aRuntimePort } from "@sentropic/cluster-mesh/workstation/local/h2a";
import {
  assertInjected,
  registerConductorTrustLoader,
  registerFocusArtifactWriter,
  registerFocusDossierValidator,
  registerFocusReleaseBundleBuilder,
  registerFocusThemeValidator,
  registerH2aRuntimeLoader,
  registerHostOperatorNoticesReader,
  registerHumanOutputLoader,
  registerLaneScopeAdapterLoader,
  registerMcpDelegationAttestationsReader,
  registerMcpServe,
  registerPeerPackageResolver,
  registerShippedEntryDigests,
  registerTrackEngine,
  registerTrackRegistryManifest,
  registryWorker,
} from "@sentropic/cluster-mesh/workstation/local/h2a";
import { CURRENT_SHIPPED_ENTRY_DIGESTS } from "./registry/shipped-entry-digests.js";
import { PRIOR_SHIPPED_ENTRY_DIGESTS } from "./registry/prior-shipped-entry-digests.js";
import { trackRegistryPackageManifest } from "@sentropic/track/registry/manifest";
import type { FocusReleaseBundleOptions } from "./focus-build.js";

// Every entry point evaluates this module, including the registry-bridge and
// shim fast paths and installs without the Focus kit. Load the heavy host
// modules on first use, never at registration.
const focusBuild = () => requireEsm<typeof import("./focus-build.js")>("./focus-build.js");
const focus = () => requireEsm<typeof import("@sentropic/focus")>("@sentropic/focus");
const focusValidate = () => requireEsm<typeof import("@sentropic/focus/validate")>("@sentropic/focus/validate");
const track = () => requireEsm<typeof import("@sentropic/track")>("@sentropic/track");
const operatorNotices = () => requireEsm<typeof import("./hosts/operator-notices.js")>("./hosts/operator-notices.js");
const statusSurface = () => requireEsm<typeof import("./status-surface.js")>("./status-surface.js");

// Fallback only: this wrapper is asynchronous, and central attachments need a
// synchronous activation. `cli.ts` replaces it when it evaluates.
registerMcpServe(async (flags, io) => (await import("./cli.js")).runMcpServe(flags, io));
registerHostOperatorNoticesReader((...args) => operatorNotices().captureHostOperatorNotices(...args));
registerMcpDelegationAttestationsReader((...args) => statusSurface().readMcpDelegationAttestations(...args));
// Port types widen host payloads (`unknown`, `Record<string, unknown>`)
// where the real implementations are narrower; these pass-through adapters
// keep runtime identity and only re-type the boundary.
registerFocusReleaseBundleBuilder((input, options) =>
  focusBuild().buildFocusReleaseBundle(input, options as FocusReleaseBundleOptions | undefined));
registerFocusArtifactWriter((output, content) => focusBuild().writeFocusArtifactFile(output, content));
registerTrackRegistryManifest(trackRegistryPackageManifest);
registerTrackEngine({
  get EventStore() { return track().EventStore; },
  get Track() { return track().Track; },
});
registerFocusThemeValidator({
  validateThemeCss: (...args) => focus().validateThemeCss(...args),
  validateThemeId: (...args) => focus().validateThemeId(...args),
});
// Getter, not a wrapper: `createUiRenderValidator()` reads this property while the
// ui-render module is created. A missing Focus kit must throw there, where the
// transports catch it and disable the surface, not at the first dossier render.
registerFocusDossierValidator({
  get validateDecisionDossierDocument() {
    return focusValidate().validateDecisionDossierDocument as FocusDossierValidatorPort["validateDecisionDossierDocument"];
  },
});
// The job counts read the session registry off the main thread. One reader per
// process, so its worker stays warm between two polls. Resolved with the lazy
// import: h2a also runs without the runtime package.
let readRegistryOffThread: ReturnType<typeof registryWorker> | undefined;
registerH2aRuntimeLoader(async () => ({
  ...(await import("@sentropic/h2a-runtime")),
  readTempAuditRegistryAsync: readRegistryOffThread ??= registryWorker(new URL(import.meta.resolve("@sentropic/h2a-runtime"))),
}) as unknown as H2aRuntimePort);
registerHumanOutputLoader(() => import("@sentropic/h2a-runtime/human-output"));
// Peers resolve in h2a scope, never in cluster-mesh scope: isolated installs only
// link them next to h2a.
// import.meta.resolve, not require.resolve: h2a-runtime exports only the "import" condition.
registerPeerPackageResolver((specifier) => fileURLToPath(import.meta.resolve(specifier)));
registerLaneScopeAdapterLoader(
  async () => (await import("@sentropic/h2a-runtime/lane-scope-adapter")) as unknown as H2aLaneScopeAdapterModulePort);
registerConductorTrustLoader(() => import("@sentropic/h2a-runtime/conductor-trust"));
// D3: the shipped-entry digest tables are h2a-owned release data (the
// current table is generated by scripts/generate-registry-entries.mjs,
// the prior table is appended by scripts/release.mjs); cluster-mesh
// verifies bridge locks against them and refuses without this seam.
registerShippedEntryDigests({ current: CURRENT_SHIPPED_ENTRY_DIGESTS, prior: PRIOR_SHIPPED_ENTRY_DIGESTS });
assertInjected();
