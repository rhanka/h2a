/**
 * Single source of the WET-2.2 `clientMeta` tuple (clause 17).
 *
 * The enrolment ceremony, the trunk `auth` record and the HTTPS refresh all
 * sign the same three values. They must come from this module only: a
 * workstation that asserted one tuple at enrolment and another at its first
 * handshake would flag itself as an anomaly.
 */

import { readCliPackageVersion } from "../local-files/schema.js";
import { CLIENT_META_FIELD_MAX_BYTES, type TrunkClientMeta } from "./types.js";

const CLIENT_VERSION_PREFIX = "h2a/";
const UNKNOWN_FIELD = "unknown";
const FORBIDDEN_CHARS = /[^A-Za-z0-9._/+-]/g;

/**
 * h2a only emits `[A-Za-z0-9._/+-]`, at most 32 bytes per field. Every kept
 * character is one ASCII byte, so cutting by length cuts by bytes.
 */
function boundedField(raw: string): string {
  const kept = raw.replace(FORBIDDEN_CHARS, "").slice(0, CLIENT_META_FIELD_MAX_BYTES);
  return kept.length > 0 ? kept : UNKNOWN_FIELD;
}

/** `@sentropic/h2a@<version>` -> `<version>`: what follows the last `@`. */
function packageVersion(): string {
  const full = readCliPackageVersion();
  return full.slice(full.lastIndexOf("@") + 1);
}

export function currentClientMeta(): TrunkClientMeta {
  return {
    clientVersion: boundedField(`${CLIENT_VERSION_PREFIX}${packageVersion()}`),
    platform: boundedField(process.platform),
    arch: boundedField(process.arch)
  };
}

/**
 * `clientFamily` (clause 17): the part of `clientVersion` before the first
 * `.`, or the whole string when it has none. `h2a/0.27.0` -> `h2a/0`.
 * Display and test doubles only: the agent never sends it.
 */
export function clientFamilyOf(clientVersion: string): string {
  const dot = clientVersion.indexOf(".");
  return dot === -1 ? clientVersion : clientVersion.slice(0, dot);
}
