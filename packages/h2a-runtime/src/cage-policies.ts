/** Built-in cage policies (r3 sections 2 and 3). `open` is the local default, `paranoid` the opt-in ceiling. */
import { CAGE_POLICY_SCHEMA, CagePolicyError, validateCagePolicy, type CageControls, type CagePolicyDocument } from "./cage-policy.js";
/** Destinations `paranoid` relays. An engine's model hosts are added by the custom policy extending it. */
export const CAGE_PARANOID_RELAY_ALLOW: readonly string[] = Object.freeze(["github.com", "api.github.com", "registry.npmjs.org"]);
/** The floor, then every other control at its open value: today's comfort minus the engine sockets. */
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
export const CAGE_BUILTIN_POLICIES: Readonly<Record<string, CagePolicyDocument>> = Object.freeze({
  open: validateCagePolicy({ schema: CAGE_POLICY_SCHEMA, name: "open", version: "1", controls: { ...OPEN_CONTROLS } }),
  paranoid: validateCagePolicy({ schema: CAGE_POLICY_SCHEMA, name: "paranoid", version: "1", controls: { ...PARANOID_CONTROLS }, relayAllow: [...CAGE_PARANOID_RELAY_ALLOW] }),
});
export const CAGE_BUILTIN_POLICY_NAMES: readonly string[] = Object.freeze(Object.keys(CAGE_BUILTIN_POLICIES));
/** A built-in by name: an unknown name refuses here instead of resolving to a fallback. */
export function builtinCagePolicy(name: string): CagePolicyDocument {
  const policy = CAGE_BUILTIN_POLICIES[name];
  if (!policy) throw new CagePolicyError([`unknown built-in cage policy: ${name} (built in: ${CAGE_BUILTIN_POLICY_NAMES.join(", ")})`]);
  return policy;
}
