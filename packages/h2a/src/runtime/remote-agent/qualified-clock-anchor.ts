/**
 * H2A-RA r4 (BRIEF §7 "For each received absolute deadline `D` … The native
 * host requires both its qualified UTC upper bound and boot-time sample to
 * remain before their respective deadline bounds"): the durable ANCHOR sample.
 *
 * The sample is taken once, when the authority is established, and every
 * absolute deadline learned afterwards is matched to THAT sample. Two
 * consequences shape this file:
 *
 * 1. It has to be durable and machine-global. The process enforcing the
 *    deadline is the native host, which did not hold the handshake; it reads
 *    the anchor rather than sampling its own clock, because its own clock says
 *    nothing about when the deadline was matched to a UTC reading.
 * 2. It must not move. `publishQualifiedClockAnchor` refuses to overwrite an
 *    anchor unless the caller explicitly says this is a NEW authority
 *    (`replace`), because silently re-anchoring is exactly how a later sample
 *    buys a later bound out of the same stale deadline.
 *
 * An anchor that cannot be read, or that claims an uncertainty beyond the
 * qualification limit, is not repaired and not clamped: it is `invalid`, and an
 * invalid anchor authorizes nothing.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

import { MAX_UTC_ERROR_MS, type QualifiedClockSample } from "./qualified-clock.js";

export const REMOTE_QUALIFIED_CLOCK_FILENAME = "qualified-clock.json" as const;

export interface QualifiedClockAnchorOptions {
  readonly root: string;
}

export interface PublishQualifiedClockAnchorOptions extends QualifiedClockAnchorOptions {
  readonly sample: QualifiedClockSample;
  /**
   * Replace an existing anchor. Only a FRESH authority does this: re-anchoring
   * under a live deadline would move that deadline's bound later.
   */
  readonly replace?: boolean;
}

export type PublishQualifiedClockAnchorResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "anchor-invalid" | "anchor-already-published" | "anchor-unavailable";
    };

export type PublishedQualifiedClockRead =
  | { readonly state: "valid"; readonly sample: QualifiedClockSample }
  | { readonly state: "absent" }
  | { readonly state: "invalid"; readonly reason: "anchor-invalid" | "anchor-unavailable" };

export function resolveQualifiedClockPath(root: string): string {
  return join(root, "remote-control", REMOTE_QUALIFIED_CLOCK_FILENAME);
}

function isSample(value: unknown): value is QualifiedClockSample {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  if (keys.length !== 3) return false;
  if (keys[0] !== "bootTimeMs" || keys[1] !== "utcErrorBoundMs" || keys[2] !== "utcMs") return false;
  const boot = rec["bootTimeMs"];
  const utc = rec["utcMs"];
  const bound = rec["utcErrorBoundMs"];
  if (typeof boot !== "number" || !Number.isFinite(boot) || boot < 0) return false;
  if (typeof utc !== "number" || !Number.isSafeInteger(utc) || utc <= 0) return false;
  if (typeof bound !== "number" || !Number.isFinite(bound) || bound < 0) return false;
  // The qualification limit is enforced on the way IN and on the way OUT: a
  // file another writer produced cannot raise it either.
  if (bound > MAX_UTC_ERROR_MS) return false;
  return true;
}

function writeAnchor(path: string, sample: QualifiedClockSample): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // mode already requested on creation
  }
  const staging = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(staging, `${JSON.stringify({ version: 1, ...sample })}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    renameSync(staging, path);
  } catch (err) {
    try {
      rmSync(staging, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Record the anchor for the authority being established. A sample that does
 * not carry a usable, in-limit uncertainty is refused before anything is
 * written: there is no point storing an anchor no checker may use.
 */
export function publishQualifiedClockAnchor(
  options: PublishQualifiedClockAnchorOptions
): PublishQualifiedClockAnchorResult {
  if (!isSample(options.sample)) return { ok: false, reason: "anchor-invalid" };
  const path = resolveQualifiedClockPath(options.root);
  if (options.replace !== true && existsSync(path)) {
    return { ok: false, reason: "anchor-already-published" };
  }
  try {
    writeAnchor(path, options.sample);
    return { ok: true };
  } catch {
    return { ok: false, reason: "anchor-unavailable" };
  }
}

/**
 * Read the anchor. A missing file is `absent` — which a caller must treat as
 * "no qualified clock", never as an accurate one. A file that does not parse,
 * carries an extra field, or states an out-of-limit uncertainty is `invalid`.
 */
export function readPublishedQualifiedClock(
  options: QualifiedClockAnchorOptions
): PublishedQualifiedClockRead {
  const path = resolveQualifiedClockPath(options.root);
  if (!existsSync(path)) return { state: "absent" };
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { state: "invalid", reason: "anchor-unavailable" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: "invalid", reason: "anchor-invalid" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { state: "invalid", reason: "anchor-invalid" };
  }
  const rec = parsed as Record<string, unknown>;
  if (rec["version"] !== 1) return { state: "invalid", reason: "anchor-invalid" };
  // An unknown field is a shape this build cannot reason about: refuse rather
  // than ignore something another writer added.
  if (Object.keys(rec).some((key) => !["version", "bootTimeMs", "utcMs", "utcErrorBoundMs"].includes(key))) {
    return { state: "invalid", reason: "anchor-invalid" };
  }
  const sample = { bootTimeMs: rec["bootTimeMs"], utcMs: rec["utcMs"], utcErrorBoundMs: rec["utcErrorBoundMs"] };
  if (!isSample(sample)) return { state: "invalid", reason: "anchor-invalid" };
  return { state: "valid", sample };
}

/** Drop the anchor: `down`, a kill, or a fence of the whole authority. */
export function clearQualifiedClockAnchor(options: QualifiedClockAnchorOptions): void {
  rmSync(resolveQualifiedClockPath(options.root), { force: true });
}
