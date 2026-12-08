import { listModelProfilesByProvider } from "@sentropic/cluster-mesh/llm-mesh";

/**
 * Mistral-vibe catalogue lookup for the Vibe seat lane, kept in its own module
 * so `vibe-gateway.ts` carries no static edge to llm-mesh. `vibe-gateway.ts` is
 * imported by `vibe-headless.ts`, which the DIRECT path loads too, and a direct
 * lane must never import or evaluate the packaged catalogue; only
 * `vibeGatewayCatalogue()` pulls this module in, dynamically.
 *
 * The ids are DERIVED from the installed llm-mesh catalogue through the
 * sanctioned cluster-mesh re-export (the package's own profile table), so the
 * lane cannot drift from what the enrolled seat actually serves.
 */
export function installedMistralCatalogue(): readonly string[] {
  return listModelProfilesByProvider("mistral").map((profile) => profile.modelId);
}
