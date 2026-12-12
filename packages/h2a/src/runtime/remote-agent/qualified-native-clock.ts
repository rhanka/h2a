/**
 * H2A-RA r4 (BRIEF §7 "Suspend-aware clock and deadlines"): the adapter that
 * turns the operating system's own readings into a `QualifiedClockSample`.
 *
 * Three readings make a sample, and all three come from outside this process:
 *
 * - `CLOCK_BOOTTIME`, via `/proc/uptime`. This is the clock the workstation
 *   reasons on, because it keeps counting while the machine sleeps: a budget
 *   derived from it is SPENT by a suspend, never preserved through one.
 * - the wall clock, which is only ever an upper bound on the broker's clock.
 * - the wall clock's OWN uncertainty, which this adapter does not invent. It
 *   reads it from the time daemon's published tracking data (chrony's
 *   `System time` skew). A host that publishes no such evidence gets no
 *   qualified sample, and an unqualified clock authorizes nothing: a default
 *   constant here would be exactly the assumption BRIEF §7 forbids.
 *
 * Nothing is cached. The whole point is that a reading taken a minute ago says
 * nothing about the reading at the moment of an effect.
 */

import { closeSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

import { readProcUptime } from "./lease-deadline.js";
import { readQualifiedClockSample, type QualifiedClockSampleResult } from "./qualified-clock.js";

/** The files chrony publishes its tracking state in. */
export const CHRONY_TRACKING_FILENAMES = ["tracking", "tracking.txt"] as const;

/** Read at most this much of a tracking file: they are a few hundred bytes. */
const TRACKING_READ_LIMIT = 8_192;

export interface QualifiedNativeClockOptions {
  /**
   * Directory holding the time daemon's published tracking data. Defaults to
   * `/var/lib/chrony`; an injected directory is the test seam, not a
   * configuration surface.
   */
  readonly clockDir?: string;
  /** `CLOCK_BOOTTIME`, injected so a test can move it. */
  readonly bootTimeMs?: () => number;
  /** The wall clock reading taken at the same instant. */
  readonly utcMs?: () => number;
  /**
   * The uncertainty the UTC source claims about itself. Production leaves this
   * unset so it is read from the time daemon; supplying it here is a test seam,
   * and the value still has to pass the qualification limit to be used.
   */
  readonly utcErrorBoundMs?: () => number;
}

function readBounded(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(TRACKING_READ_LIMIT);
    const read = readSync(fd, buffer, 0, TRACKING_READ_LIMIT, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // The close failing changes nothing about what was read.
      }
    }
  }
}

/**
 * The uncertainty the time daemon reports about the system clock, in
 * milliseconds, rounded UP. Chrony states it as
 *
 *     System time     : 0.000123456 seconds fast of NTP time
 *
 * i.e. how far the system clock is estimated to be off; that offset IS the
 * bound this host can honestly claim. `null` when no tracking file can be read
 * or no such line is present: absence of evidence is not evidence of accuracy.
 */
export function readSystemClockErrorBoundMs(clockDir = "/var/lib/chrony"): number | null {
  for (const name of CHRONY_TRACKING_FILENAMES) {
    const text = readBounded(join(clockDir, name));
    if (text === null) continue;
    const match = /^\s*System time\s*:\s*(-?\d+(?:\.\d+)?)\s*seconds\s/im.exec(text);
    if (match === null) continue;
    const seconds = Number.parseFloat(match[1] ?? "");
    if (!Number.isFinite(seconds)) return null;
    return Math.ceil(Math.abs(seconds) * 1_000);
  }
  return null;
}

/** The three sources a qualified sample is read from, as the sampler expects. */
export function qualifiedNativeClockSources(options: QualifiedNativeClockOptions = {}): {
  readonly bootTimeMs: () => number;
  readonly utcMs: () => number;
  readonly utcErrorBoundMs?: () => number;
} {
  const clockDir = options.clockDir ?? "/var/lib/chrony";
  return {
    bootTimeMs:
      options.bootTimeMs ??
      (() => {
        const parsed = readProcUptime();
        if (parsed === null) throw new Error("boottime-unavailable");
        return parsed.bootMs;
      }),
    utcMs: options.utcMs ?? (() => Date.now()),
    // Deliberately a source, not a value: `readQualifiedClockSample` refuses
    // the sample when it is absent, so an unqualified host fails closed.
    utcErrorBoundMs:
      options.utcErrorBoundMs ??
      (() => {
        const bound = readSystemClockErrorBoundMs(clockDir);
        if (bound === null) throw new Error("clock-error-bound-unavailable");
        return bound;
      })
  };
}

/**
 * Read one qualified sample at the native host. Every outcome is one of the
 * reportable refusals; none of them is a grant.
 */
export function readQualifiedNativeClock(
  options: QualifiedNativeClockOptions = {}
): QualifiedClockSampleResult {
  return readQualifiedClockSample(qualifiedNativeClockSources(options));
}
