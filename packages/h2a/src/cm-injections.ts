/**
 * Composition root for the cluster-mesh local runtime (big-bang P9).
 *
 * Registers the 18 host-injected seams (17 in P8 + registerHostPaths in P8b, via the early leaf) of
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
import type { H2aLaneScopeAdapterModulePort, H2aRuntimePort } from "@sentropic/cluster-mesh/workstation/local/h2a";
import {
  assertInjected,
  registerConductorTrustLoader,
  registerFocusArtifactWriter,
  registerFocusDossierValidator,
  registerFocusReleaseBundleBuilder,
  registerFocusThemeValidator,
  registerH2aRuntimeLoader,
  registerHostOperatorNoticesReader,
  registerLaneScopeAdapterLoader,
  registerMcpDelegationAttestationsReader,
  registerMcpServe,
  registerProviderEvidenceLoader,
  registerTrackEngine,
  registerTrackRegistryManifest,
} from "@sentropic/cluster-mesh/workstation/local/h2a";
import { validateThemeCss, validateThemeId } from "@sentropic/focus";
import { validateDecisionDossierDocument } from "@sentropic/focus/validate";
import { EventStore, Track } from "@sentropic/track";
import { trackRegistryPackageManifest } from "@sentropic/track/registry/manifest";
import type { FocusReleaseBundleOptions } from "./focus-build.js";
import { buildFocusReleaseBundle, writeFocusArtifactFile } from "./focus-build.js";
import { captureHostOperatorNotices } from "./hosts/operator-notices.js";
import { readMcpDelegationAttestations } from "./status-surface.js";

registerMcpServe(async (flags, io) => (await import("./cli.js")).runMcpServe(flags, io));
registerHostOperatorNoticesReader(captureHostOperatorNotices);
registerMcpDelegationAttestationsReader(readMcpDelegationAttestations);
// Port types widen host payloads (`unknown`, `Record<string, unknown>`)
// where the real implementations are narrower; these pass-through adapters
// keep runtime identity and only re-type the boundary.
registerFocusReleaseBundleBuilder((input, options) =>
  buildFocusReleaseBundle(input, options as FocusReleaseBundleOptions | undefined));
registerFocusArtifactWriter(writeFocusArtifactFile);
registerTrackRegistryManifest(trackRegistryPackageManifest);
registerTrackEngine({ EventStore, Track });
registerFocusThemeValidator({ validateThemeCss, validateThemeId });
registerFocusDossierValidator({ validateDecisionDossierDocument });
registerH2aRuntimeLoader(async () => (await import("@sentropic/h2a-runtime")) as unknown as H2aRuntimePort);
registerProviderEvidenceLoader(() => import("@sentropic/h2a-runtime/provider-evidence"));
registerLaneScopeAdapterLoader(
  async () => (await import("@sentropic/h2a-runtime/lane-scope-adapter")) as unknown as H2aLaneScopeAdapterModulePort);
registerConductorTrustLoader(() => import("@sentropic/h2a-runtime/conductor-trust"));
assertInjected();
