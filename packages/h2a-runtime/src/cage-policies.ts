import { CAGE_POLICY_SCHEMA, CagePolicyError, validateCagePolicy, type CageControls, type CagePolicyDocument } from "./cage-policy.js";
/** Destinations `paranoid` relays. An engine's model hosts are added by the custom policy extending it. */
export const CAGE_PARANOID_RELAY_ALLOW: readonly string[] = Object.freeze(["github.com", "api.github.com", "registry.npmjs.org"]);
const OPEN_CONTROLS: CageControls = {
  engineSockets: "masked", jobs: "api", spool: "isolated", userBus: "shared", run: "host", dev: "host", descriptors: "inherit",
  environment: "inherit", network: "shared", home: "host-readonly", engineState: "shared", caches: "shared",
  controlSpace: "writable", git: "linked-worktree", intake: "local", secrets: "files", account: "owner",
};
/** Every control strict; `account` stays reserved (r3 D2) and `secrets` waits for the registry (r3 section 3). */
const PARANOID_CONTROLS: CageControls = {
  ...OPEN_CONTROLS, userBus: "masked", run: "allowlist", dev: "private", descriptors: "closed", environment: "allowlist",
  network: "relay", home: "allowlist", engineState: "private", caches: "private", controlSpace: "readonly",
  git: "standalone-clone", intake: "origin-only", account: "owner",
};
export function freezeCagePolicy(policy: CagePolicyDocument): CagePolicyDocument {
  Object.freeze(policy.controls);
  Object.freeze(policy.relayAllow);
  return Object.freeze(policy);
}
export const CAGE_BUILTIN_POLICIES: Readonly<Record<string, CagePolicyDocument>> = Object.freeze({
  open: freezeCagePolicy(validateCagePolicy({ schema: CAGE_POLICY_SCHEMA, name: "open", version: "1", controls: OPEN_CONTROLS })),
  paranoid: freezeCagePolicy(validateCagePolicy({ schema: CAGE_POLICY_SCHEMA, name: "paranoid", version: "1", controls: PARANOID_CONTROLS, relayAllow: CAGE_PARANOID_RELAY_ALLOW })),
});
export const CAGE_BUILTIN_POLICY_NAMES: readonly string[] = Object.freeze(Object.keys(CAGE_BUILTIN_POLICIES));
export function builtinCagePolicy(name: string): CagePolicyDocument {
  const policy = CAGE_BUILTIN_POLICIES[name];
  if (!Object.hasOwn(CAGE_BUILTIN_POLICIES, name) || !policy) throw new CagePolicyError([`unknown built-in cage policy: ${name} (built in: ${CAGE_BUILTIN_POLICY_NAMES.join(", ")})`]);
  return policy;
}
