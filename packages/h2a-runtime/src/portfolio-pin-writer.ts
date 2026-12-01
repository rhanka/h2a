/**
 * Atomic pin writer for `ARCH.md §3 L5` (pin/unpin via the same locked
 * single writer as the import).
 *
 * `opId` + expected local revision, reread under the common file lock,
 * per-group validation, targeted `pinned[]` (and, for `H2aGroup`,
 * `managers[].pinned`) update, recoverable local journal
 * `portfolio.pin.changed` under `policy.changed` (`provenance: h2a-local`),
 * atomic replace in the same directory.
 *
 * Neither pin, unpin, open, re-pin nor refresh ever lifts a `manual`
 * owner stop: this writer never touches `restorePolicy`.
 */

import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isValidUlid } from "./config.js";
import { acquireFileLock, releaseFileLock } from "./file-lock.js";

export type PinWriteAction = "pin" | "unpin";

export type PinWriteResult =
  | { ok: true; status: "saved"; changed: boolean; opId: string; groupKey: string }
  | {
      ok: false;
      status: "not-found" | "ambiguous" | "permanent" | "error";
      opId: string;
      reason: string;
    };

function journalPathFor(configPath: string): string {
  return join(dirname(configPath), "policy-journal.jsonl");
}

function readJournalLength(journalPath: string): number {
  if (!existsSync(journalPath)) return 0;
  try {
    const text = readFileSync(journalPath, "utf8");
    if (text.trim().length === 0) return 0;
    return text.split("\n").filter((l) => l.trim().length > 0).length;
  } catch {
    return 0;
  }
}

export function appendPolicyJournal(
  configPath: string,
  entry: Record<string, unknown>,
): { opId: string; revision: number } {
  const journalPath = journalPathFor(configPath);
  mkdirSync(dirname(journalPath), { recursive: true });
  const opId =
    typeof entry.opId === "string" && entry.opId.length > 0
      ? (entry.opId as string)
      : `pin-${randomBytes(8).toString("hex")}`;
  const revision = readJournalLength(journalPath) + 1;
  const line =
    JSON.stringify({
      provenance: "h2a-local",
      type: "policy.changed",
      ts: new Date().toISOString(),
      revision,
      ...entry,
      opId,
    }) + "\n";
  appendFileSync(journalPath, line, { mode: 0o600 });
  return { opId, revision };
}

function resolveGroupIndex(
  rawGroups: unknown[],
  target: string,
): { indices: number[]; reason?: string } {
  const isGroup = (g: unknown): g is Record<string, unknown> =>
    g !== null && typeof g === "object" && !Array.isArray(g);
  if (target.startsWith("view:") || target.startsWith("invalid-id:")) {
    return { indices: [], reason: "synthetic-view-not-persisted" };
  }
  if (target.startsWith("id:")) {
    const rawId = target.slice(3);
    if (!isValidUlid(rawId)) return { indices: [], reason: "malformed-id" };
    const out: number[] = [];
    rawGroups.forEach((g, i) => {
      if (isGroup(g) && g.id === rawId) out.push(i);
    });
    return { indices: out };
  }
  if (target.startsWith("title:")) {
    const rawTitle = target.slice(6);
    const out: number[] = [];
    rawGroups.forEach((g, i) => {
      if (isGroup(g) && g.title === rawTitle) out.push(i);
    });
    return { indices: out };
  }
  const byId: number[] = [];
  rawGroups.forEach((g, i) => {
    if (isGroup(g) && typeof g.id === "string" && g.id === target) byId.push(i);
  });
  if (byId.length > 0) {
    if (!isValidUlid(target)) return { indices: [], reason: "malformed-id" };
    return { indices: byId };
  }
  const byTitle: number[] = [];
  rawGroups.forEach((g, i) => {
    if (isGroup(g) && g.title === target) byTitle.push(i);
  });
  return { indices: byTitle };
}

/**
 * Pin or unpin a conversation in a portfolio group, atomically.
 * Rejects deletion of the pin pointed by `managerConvId` /
 * `supervisorAssignmentRef`, duplicate `convId` across groups, and missing
 * supervisor targets. Never lifts a manual owner stop.
 */
export function writePortfolioPin(args: {
  configPath: string;
  target: string;
  action: PinWriteAction;
  convId: string;
  label?: string;
  restoreTarget?: { workspaceId: string; scopeRef: string };
  expectedRevision?: number;
  opId?: string;
}): PinWriteResult {
  const opId = args.opId ?? `pin-${randomBytes(8).toString("hex")}`;
  const fail = (
    status: "not-found" | "ambiguous" | "permanent" | "error",
    reason: string,
  ): PinWriteResult => ({ ok: false, status, opId, reason });
  if (!args.convId || /\s/.test(args.convId)) {
    return fail("error", "invalid-convId");
  }
  if (args.action === "pin" && (!args.label || args.label.trim().length === 0)) {
    return fail("error", "missing-pin-label");
  }
  const configPath = args.configPath;
  let lockFd: number | undefined;
  try {
    lockFd = acquireFileLock(configPath);
  } catch (error) {
    return fail("error", error instanceof Error ? error.message : String(error));
  }
  if (lockFd === undefined) return fail("error", "config-lock-timeout");
  try {
    let rawText: string;
    let fileMode: number | undefined;
    try {
      rawText = readFileSync(configPath, "utf8");
      fileMode = statSync(configPath).mode & 0o777;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return fail("not-found", "config-not-found");
      return fail("error", error instanceof Error ? error.message : String(error));
    }
    let root: unknown;
    try {
      root = JSON.parse(rawText);
    } catch (error) {
      return fail("error", `invalid-config-json: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (root === null || typeof root !== "object" || Array.isArray(root)) {
      return fail("error", "invalid-config-root");
    }
    const rootRec = root as Record<string, unknown>;
    const layout =
      rootRec.layout !== null && typeof rootRec.layout === "object"
        ? (rootRec.layout as Record<string, unknown>)
        : undefined;
    if (!layout || !Array.isArray(layout.groups)) {
      return fail("not-found", "no-layout-groups");
    }
    const rawGroups = layout.groups as unknown[];
    const { indices, reason } = resolveGroupIndex(rawGroups, args.target);
    if (reason) return fail("not-found", reason);
    if (indices.length === 0) return fail("not-found", "group-not-found");
    if (indices.length > 1) return fail("ambiguous", `multiple groups match "${args.target}"`);
    const idx = indices[0]!;
    const group = rawGroups[idx] as Record<string, unknown>;
    if (typeof group.title !== "string" || group.title.length === 0) {
      return fail("error", "invalid-title");
    }
    const sv = group.schemaVersion;
    if (typeof sv === "number" && sv !== 1) {
      return fail("error", `unsupported-schema-version:${String(sv)}`);
    }
    if (sv !== undefined && sv !== 1) {
      return fail("error", `invalid-schema-version:${String(sv)}`);
    }
    // Duplicate convId across groups (ambiguous target => 0 autonomous starts).
    for (let i = 0; i < rawGroups.length; i += 1) {
      if (i === idx) continue;
      const other = rawGroups[i] as Record<string, unknown>;
      const pins = Array.isArray(other.pinned) ? other.pinned : [];
      for (const p of pins) {
        if (
          p !== null &&
          typeof p === "object" &&
          (p as Record<string, unknown>).convId === args.convId
        ) {
          if (args.action === "pin") {
            return fail("error", `duplicate-convId:${String(args.convId)}`);
          }
        }
      }
    }
    const pins = Array.isArray(group.pinned) ? [...(group.pinned as unknown[])] : [];
    const at = pins.findIndex(
      (p) =>
        p !== null &&
        typeof p === "object" &&
        (p as Record<string, unknown>).convId === args.convId,
    );
    // Supervisor pin is undeletable.
    if (args.action === "unpin" && group.managerConvId === args.convId) {
      return fail("permanent", "supervisor-pin-cannot-be-removed");
    }
    if (
      args.action === "unpin" &&
      sv === 1 &&
      typeof group.supervisorAssignmentRef === "string" &&
      at >= 0
    ) {
      // v1: also refuse when the pin's manager carries the supervisor ref.
      const managers = Array.isArray(group.managers) ? group.managers : [];
      for (const m of managers) {
        if (
          m !== null &&
          typeof m === "object" &&
          (m as Record<string, unknown>).assignmentRef === group.supervisorAssignmentRef &&
          ((m as Record<string, unknown>).agentRef === args.convId ||
            (m as Record<string, unknown>).assignmentRef === args.convId)
        ) {
          return fail("permanent", "supervisor-pin-cannot-be-removed");
        }
      }
    }
    let changed = false;
    if (args.action === "pin") {
      if (at >= 0) {
        const existing = pins[at] as Record<string, unknown>;
        if (existing.label !== args.label) {
          pins[at] = { convId: args.convId, label: args.label! };
          changed = true;
        }
      } else {
        pins.push({ convId: args.convId, label: args.label! });
        changed = true;
      }
      // Joint v1 managers update.
      if (sv === 1) {
        const managers = Array.isArray(group.managers) ? group.managers : [];
        const matched = managers.filter(
          (m) =>
            m !== null &&
            typeof m === "object" &&
            ((m as Record<string, unknown>).agentRef === args.convId ||
              (m as Record<string, unknown>).assignmentRef === args.convId),
        ) as Array<Record<string, unknown>>;
        if (matched.length === 0) {
          return fail("error", "manager-not-found");
        }
        if (!args.restoreTarget) {
          return fail("error", "missing-restore-target");
        }
        for (const m of matched) {
          m.pinned = true;
          m.restoreTarget = { ...args.restoreTarget };
        }
        changed = true;
      }
    } else {
      if (at < 0) {
        return { ok: true, status: "saved", changed: false, opId, groupKey: groupKeyOf(group, idx) };
      }
      pins.splice(at, 1);
      changed = true;
      if (sv === 1) {
        const managers = Array.isArray(group.managers) ? group.managers : [];
        for (const m of managers) {
          if (
            m !== null &&
            typeof m === "object" &&
            ((m as Record<string, unknown>).agentRef === args.convId ||
              (m as Record<string, unknown>).assignmentRef === args.convId)
          ) {
            (m as Record<string, unknown>).pinned = false;
            delete (m as Record<string, unknown>).restoreTarget;
          }
        }
      }
    }
    // Expected-revision CAS on the local journal (when provided).
    if (args.expectedRevision !== undefined) {
      const current = readJournalLength(journalPathFor(configPath));
      if (current !== args.expectedRevision) {
        return fail("error", `revision-mismatch: expected ${String(args.expectedRevision)}, got ${String(current)}`);
      }
    }
    group.pinned = pins;
    // Atomic replace in the same directory (tmp + fsync + rename).
    const nextText = JSON.stringify(root, null, 2) + "\n";
    // Validate the mutated JSON parses and preserves the group count.
    const reparsed = JSON.parse(nextText) as Record<string, unknown>;
    const reparsedGroups = (reparsed.layout as Record<string, unknown>).groups as unknown[];
    if (reparsedGroups.length !== rawGroups.length) {
      return fail("error", "group-count-changed");
    }
    const tmp = `${configPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    const wfd = openSync(tmp, "w", fileMode ?? 0o600);
    try {
      writeFileSync(wfd, nextText);
      fsyncSync(wfd);
    } finally {
      closeSync(wfd);
    }
    renameSync(tmp, configPath);
    try {
      const dfd = openSync(dirname(configPath), "r");
      try {
        fsyncSync(dfd);
      } finally {
        closeSync(dfd);
      }
    } catch {
      // Best effort.
    }
    appendPolicyJournal(configPath, {
      opId,
      detail: "portfolio.pin.changed",
      action: args.action,
      group: group.title,
      convId: args.convId,
      ...(args.label ? { label: args.label } : {}),
    });
    return {
      ok: true,
      status: "saved",
      changed,
      opId,
      groupKey: groupKeyOf(group, idx),
    };
  } finally {
    releaseFileLock(lockFd, configPath);
  }
}

function groupKeyOf(group: Record<string, unknown>, fallbackIndex: number): string {
  if (typeof group.id === "string" && isValidUlid(group.id)) return `id:${group.id}`;
  if (typeof group.id === "string") return `invalid-id:${String(fallbackIndex)}`;
  return `title:${String(group.title ?? `#${String(fallbackIndex)}`)}`;
}
