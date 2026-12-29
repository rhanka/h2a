/**
 * Remote V6 cluster chooser (design §1 Account flow and P, §4 row 02), shared by `h2a cluster login` and
 * `h2a cluster enroll`. It offers only profiles that pass verifyRemoteProfile: verified Sentropic production
 * or a company cluster. It never falls back to a built-in address. A qualification (preprod) cluster is
 * never listed and never picked by default: it must be named with an explicit qualification choice. The same
 * holds on upgrade, because a bound cluster is re-verified against its accepted profile, which freezes the
 * profile kind. A binding is never retargeted.
 *
 * Source-gap P: Sentropic #1281 defines no client profile distribution, so the caller supplies the candidate
 * bytes, trust and the authority of that trust (one profile kind on one cluster): a company key cannot vouch
 * for Sentropic production. `h2a cluster login --preprod <clusterId>` uses it as the only path to a preprod target
 * (publish-config.ts has no built-in preprod); rows 03 and 04 wire the menu.
 */
import { SentropicPublishError } from "@sentropic/cluster-mesh/workstation/enrolment-client";
import { verifyRemoteProfile, type RemoteClientProfile, type RemoteProfileTrust } from "./remote-profile.js";

export interface RemoteProfileCandidate {
  readonly bytes: Uint8Array;
  readonly trust: RemoteProfileTrust;
  /** What the caller's independent pin or key may vouch for. A profile outside it is never offered. */
  readonly authority: { readonly profile: RemoteClientProfile["profile"]; readonly clusterId: string };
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
  const offers = new Map<string, RemoteClientProfile>();
  for (const candidate of candidates) {
    let profile: RemoteClientProfile;
    let snapshot: { bytes: Uint8Array; trust: RemoteProfileTrust };
    try {
      // One read of the caller's candidate: this private snapshot is the only one verified, checked and returned.
      const { bytes, trust, authority } = candidate;
      if (!(bytes instanceof Uint8Array)) continue;
      snapshot = { bytes: new Uint8Array(bytes), trust: { ...trust } };
      const scope = { profile: authority.profile, clusterId: authority.clusterId };
      profile = verifyRemoteProfile(snapshot.bytes, snapshot.trust, { now });
      if (profile.profile !== scope.profile || profile.clusterId !== scope.clusterId) continue; // Outside the trust authority.
    } catch {
      continue; // Unverified bytes are never offered.
    }
    if (offers.has(profile.clusterId)) refuse("two verified profiles name the same cluster");
    // Continuity: the bound cluster is re-verified on the same snapshot against its accepted profile.
    offers.set(profile.clusterId, profile.clusterId === bound?.clusterId
      ? verifyRemoteProfile(snapshot.bytes, snapshot.trust, { now, previous: bound }) : profile);
  }
  const target = choice?.clusterId ?? bound?.clusterId;
  if (bound !== undefined && target !== bound.clusterId) refuse("this workstation is bound to another cluster; a binding is never retargeted");
  if (target === undefined) {
    return { kind: "menu", offers: [...offers.values()].filter(({ profile }) => profile !== "qualification") };
  }
  const profile = offers.get(target) ?? refuse("the cluster has no verified profile");
  // Decided on the returned profile, including an existing qualification binding: never an implicit qualification target.
  const isQualification = profile.profile === "qualification";
  if (isQualification !== (choice?.qualification === true)) {
    refuse(isQualification ? "a qualification cluster needs an explicit qualification choice" : "this is not a qualification cluster");
  }
  return { kind: "chosen", profile };
}
