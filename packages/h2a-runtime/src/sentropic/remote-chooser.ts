/**
 * Remote V6 cluster chooser (design §1 Account flow and P, §4 row 02), shared by `h2a cluster login` and
 * `h2a cluster enroll`. It offers only profiles that pass verifyRemoteProfile: verified Sentropic production
 * or a company cluster. It never falls back to a built-in address. A qualification (preprod) cluster is
 * never listed and never picked by default: it must be named with an explicit qualification choice. The same
 * holds on upgrade, because a bound cluster is re-verified against its accepted profile, which freezes the
 * profile kind. A binding is never retargeted.
 *
 * Source-gap P: Sentropic #1281 defines no client profile distribution, so the caller supplies the candidate
 * bytes and trust. Nothing calls this module yet (rows 03 and 04 wire it). The legacy Pages publish catalog
 * (publish-config.ts) keeps its own built-in entries and is not an input here.
 */
import { SentropicPublishError } from "./publish-errors.js";
import { verifyRemoteProfile, type RemoteClientProfile, type RemoteProfileTrust } from "./remote-profile.js";

export interface RemoteProfileCandidate {
  readonly bytes: Uint8Array;
  readonly trust: RemoteProfileTrust;
}
/** The human's explicit pick. `qualification: true` is required for, and only accepted on, a qualification cluster. */
export interface RemoteClusterChoice {
  readonly clusterId: string;
  readonly qualification?: boolean | undefined;
}
export type RemoteChooserResult =
  | { readonly kind: "menu"; readonly offers: readonly RemoteClientProfile[] }
  | { readonly kind: "chosen"; readonly profile: RemoteClientProfile };

const refuse = (reason: string): never => {
  throw new SentropicPublishError("usage", `Remote cluster not chosen: ${reason}.`);
};

/** No choice and no binding returns the menu (never a pick). Otherwise returns the one verified target or refuses. */
export function chooseRemoteCluster(candidates: readonly RemoteProfileCandidate[], { now, choice, bound }: {
  now: number;
  choice?: RemoteClusterChoice | undefined;
  bound?: RemoteClientProfile | undefined;
}): RemoteChooserResult {
  if (!Array.isArray(candidates)) refuse("candidates are required");
  if (choice !== undefined && (typeof choice?.clusterId !== "string" ||
      !["boolean", "undefined"].includes(typeof choice.qualification))) refuse("malformed choice");
  const offers = new Map<string, { profile: RemoteClientProfile; candidate: RemoteProfileCandidate }>();
  for (const candidate of candidates) {
    let profile: RemoteClientProfile;
    try {
      profile = verifyRemoteProfile(candidate?.bytes, candidate?.trust, { now });
    } catch {
      continue; // Unverified bytes are never offered.
    }
    if (offers.has(profile.clusterId)) refuse("two verified profiles name the same cluster");
    offers.set(profile.clusterId, { profile, candidate });
  }
  const target = choice?.clusterId ?? bound?.clusterId;
  if (bound !== undefined && target !== bound.clusterId) refuse("this workstation is bound to another cluster; a binding is never retargeted");
  if (target === undefined) {
    return { kind: "menu", offers: [...offers.values()].map(({ profile }) => profile).filter(({ profile }) => profile !== "qualification") };
  }
  const found = offers.get(target) ?? refuse("the cluster has no verified profile");
  const isQualification = found.profile.profile === "qualification";
  if (choice !== undefined && isQualification !== (choice.qualification === true)) {
    refuse(isQualification ? "a qualification cluster needs an explicit qualification choice" : "this is not a qualification cluster");
  }
  const profile = bound === undefined ? found.profile
    : verifyRemoteProfile(found.candidate.bytes, found.candidate.trust, { now, previous: bound });
  return { kind: "chosen", profile };
}
