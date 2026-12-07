/**
 * H2A-RA r4 (BRIEF §4 "Required `ready` fields", §8 native authorization,
 * §10 non-resurrection): the runner-authority checker lane A calls at the
 * native effect boundary.
 *
 * Authority is not a boolean derived from "is the process still alive". It is
 * one exact tuple — this runner, this trunk, this broker generation, this boot,
 * and a deadline that has not passed — stored durably so a restarted host reads
 * a revocation it did not witness, and so a store it cannot read is a refusal
 * rather than a stale positive.
 *
 * Two rules shape every entry point below:
 *
 * 1. FAIL CLOSED. A missing, unreadable, malformed or expired authority is
 *    `authority-invalid`. There is no default grant, and no cached positive
 *    that survives a revocation.
 * 2. ONE WAY. Every transition is terminal for the identity it revokes: an
 *    expired generation cannot be renewed by a delayed frame, and an invalid
 *    record keeps its `invalidatedReason` so a caller can report WHY instead of
 *    a bare "no".
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

import {
  isAbsoluteDeadlineMs,
  isCanonicalDecimalString,
  type RemoteRunnerAuthorityIds
} from "./authority-ids.js";
import type { ExclusionsLocationOptions } from "./exclusions.js";
import { resolveExclusionsDir } from "./exclusions.js";

export const RUNNER_AUTHORITY_FILENAME = "runner-authority.json";

/** Why a check answered no. Every value is reportable; none is a secret. */
export type RunnerAuthorityRefusal =
  | "authority-absent"
  | "authority-unavailable"
  | "authority-invalid"
  | "authority-expired"
  | "authority-generation-mismatch"
  | "authority-boot-mismatch"
  | "authority-trunk-mismatch";

/** The durable record: the identity the whole workstation serves under. */
export interface RunnerAuthorityRecord extends RemoteRunnerAuthorityIds {
  /** Absolute deadline of this authority, epoch milliseconds. */
  readonly authorityExpiresAtMs: number;
  readonly version: 1;
  /** Stable per claim of the runner lock: a new runner is a new authority. */
  readonly runnerIncarnation: string;
  /** When this record was published (epoch ms), for status only. */
  readonly issuedAtMs: number;
}

export type RunnerAuthorityState =
  | { readonly state: "valid"; readonly record: RunnerAuthorityRecord }
  | { readonly state: "invalid"; readonly reason: RunnerAuthorityRefusal };

export type RunnerAuthorityCheck =
  | { readonly valid: true; readonly record: RunnerAuthorityRecord }
  | { readonly valid: false; readonly reason: RunnerAuthorityRefusal };

/** What a caller must present to be authorized under the current authority. */
export interface RunnerAuthorityQuery {
  /** The trunk identity the effect arrived on, when the caller knows it. */
  readonly trunkId?: string;
  /** The broker generation the effect was signed under, when known. */
  readonly brokerGeneration?: string;
  /** The boot the effect was issued for, when known. */
  readonly bootId?: string;
  /** The workstation's current UTC reading, for the deadline comparison. */
  readonly nowMs?: number;
}

export interface RunnerAuthorityStoreOptions extends ExclusionsLocationOptions {
  /** Injected for tests and for the qualified clock; defaults to `Date.now`. */
  readonly now?: () => number;
}

export function resolveRunnerAuthorityPath(options: ExclusionsLocationOptions = {}): string {
  return join(resolveExclusionsDir(options), RUNNER_AUTHORITY_FILENAME);
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parseRecord(raw: string): RunnerAuthorityRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (rec["version"] !== 1) return null;
  // The shared parser is written for the share-scoped identity, which carries a
  // share revision; the runner authority is runner-scoped and has none, so the
  // generation/boot/trunk fields are validated with the same predicates here.
  if (!isCanonicalDecimalString(rec["brokerGeneration"])) return null;
  if (!isCanonicalDecimalString(rec["bootId"])) return null;
  if (!isCanonicalDecimalString(rec["trunkId"])) return null;
  if (!isNonEmpty(rec["runnerIncarnation"])) return null;
  if (typeof rec["issuedAtMs"] !== "number" || !Number.isSafeInteger(rec["issuedAtMs"])) return null;
  if (!isAbsoluteDeadlineMs(rec["authorityExpiresAtMs"])) return null;
  // An extra field is a record this build cannot reason about: refuse it
  // rather than silently ignoring something another writer added.
  const expected = [
    "authorityExpiresAtMs",
    "bootId",
    "brokerGeneration",
    "issuedAtMs",
    "runnerIncarnation",
    "trunkId",
    "version"
  ];
  if (Object.keys(rec).some((key) => !expected.includes(key))) return null;
  return {
    version: 1,
    brokerGeneration: rec["brokerGeneration"] as string,
    bootId: rec["bootId"] as string,
    trunkId: rec["trunkId"] as string,
    runnerIncarnation: rec["runnerIncarnation"] as string,
    issuedAtMs: rec["issuedAtMs"],
    authorityExpiresAtMs: rec["authorityExpiresAtMs"]
  };
}

function writeRecord(path: string, record: RunnerAuthorityRecord): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // mode already requested on creation
  }
  const staging = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(staging, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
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
 * Publish the authority a fresh `up` serves under. Called once per runner
 * claim, after the lock is won and before any remote effect is accepted.
 */
export function publishRunnerAuthority(
  input: RemoteRunnerAuthorityIds &
    RunnerAuthorityStoreOptions & {
      readonly runnerIncarnation?: string;
      /** Absolute deadline; the `ready`-stamped value once the broker names it. */
      readonly authorityExpiresAtMs: number;
    }
): RunnerAuthorityState {
  const nowMs = (input.now ?? Date.now)();
  const record: RunnerAuthorityRecord = {
    version: 1,
    brokerGeneration: input.brokerGeneration,
    bootId: input.bootId,
    trunkId: input.trunkId,
    runnerIncarnation: input.runnerIncarnation ?? randomUUID(),
    issuedAtMs: nowMs,
    authorityExpiresAtMs: input.authorityExpiresAtMs
  };
  if (
    !isCanonicalDecimalString(record.brokerGeneration) ||
    !isCanonicalDecimalString(record.bootId) ||
    !isCanonicalDecimalString(record.trunkId) ||
    !isAbsoluteDeadlineMs(record.authorityExpiresAtMs)
  ) {
    return { state: "invalid", reason: "authority-invalid" };
  }
  try {
    writeRecord(resolveRunnerAuthorityPath(input), record);
  } catch {
    return { state: "invalid", reason: "authority-unavailable" };
  }
  return { state: "valid", record };
}

/**
 * Read the current record without judging it. `null` covers both "no record"
 * and "unreadable": callers that must distinguish use `checkRunnerAuthority`,
 * which fails closed on both.
 */
export function readRunnerAuthority(
  options: RunnerAuthorityStoreOptions = {}
): RunnerAuthorityState {
  const path = resolveRunnerAuthorityPath(options);
  if (!existsSync(path)) return { state: "invalid", reason: "authority-absent" };
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { state: "invalid", reason: "authority-unavailable" };
  }
  const record = parseRecord(raw);
  if (record === null) return { state: "invalid", reason: "authority-invalid" };
  return { state: "valid", record };
}

/**
 * THE check lane A calls at the native effect boundary (BRIEF §8): before the
 * actual PTY write, resize or stop dispatch, under the local share gate.
 *
 * It re-reads the store every time — a positive answer is never cached — and
 * refuses on an absent, unreadable or malformed record, a passed deadline, or
 * any identity the caller names that the record does not match. Identity
 * comparison is exact string equality: a generation is never coerced, and
 * `"07"` never matches `"7"`.
 */
export function isRunnerAuthorityCurrent(
  query: RunnerAuthorityQuery,
  options: RunnerAuthorityStoreOptions = {}
): RunnerAuthorityCheck {
  const read = readRunnerAuthority(options);
  if (read.state !== "valid") return { valid: false, reason: read.reason };
  const record = read.record;
  if (query.brokerGeneration !== undefined && query.brokerGeneration !== record.brokerGeneration) {
    return { valid: false, reason: "authority-generation-mismatch" };
  }
  if (query.bootId !== undefined && query.bootId !== record.bootId) {
    return { valid: false, reason: "authority-boot-mismatch" };
  }
  if (query.trunkId !== undefined && query.trunkId !== record.trunkId) {
    return { valid: false, reason: "authority-trunk-mismatch" };
  }
  const nowMs = query.nowMs ?? (options.now ?? Date.now)();
  if (!Number.isFinite(nowMs) || nowMs >= record.authorityExpiresAtMs) {
    return { valid: false, reason: "authority-expired" };
  }
  return { valid: true, record };
}

/**
 * Fence every remote authority: `down`, a kill, an authority expiry or a clock
 * discontinuity. Removing the record — rather than flipping a flag inside it —
 * means a crash between the fence and its announcement cannot leave a readable
 * grant behind.
 */
export function invalidateRunnerAuthority(options: RunnerAuthorityStoreOptions = {}): void {
  rmSync(resolveRunnerAuthorityPath(options), { force: true });
}

/** Host identity of this machine, for the status line only. */
export function runnerAuthorityHost(): string {
  return hostname();
}
