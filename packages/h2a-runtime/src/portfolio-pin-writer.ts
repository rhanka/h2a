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

import { createHash, randomBytes } from "node:crypto";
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
import { isValidUlid, normalizeLayoutConfig, type LayoutGroup } from "./config.js";
import { acquireFileLock, releaseFileLock } from "./file-lock.js";

export type PaneSwitch = {
  id: string; scope: string; localCloneKey: string; cwd: string; sourceRun: string; receiverRun: string;
  claim: string; claimedAt: string; reverseOf?: string;
};
type Receipt = PaneSwitch & {
  convId: string; replacement: string; groupKey: string; before: LayoutGroup; after: LayoutGroup;
  layoutRevision: string; postRevision: string;
};
const revisionOf = (layout: unknown) => createHash("sha256").update(JSON.stringify(layout)).digest("hex");

export function readPaneReceipts(configPath: string, includePending = false) {
  const path = journalPathFor(configPath);
  const stages = new Map<string, Receipt & { digest: string; committed: boolean }>();
  if (existsSync(path)) for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const { detail, pane, committedSwitch, digest } = JSON.parse(line);
    if (detail === "portfolio.pin.staged" && pane?.id) {
      if (stages.has(pane.id)) throw new Error("duplicate pane receipt");
      stages.set(pane.id, { ...pane, digest: revisionOf(pane), committed: false });
    } else if (detail === "portfolio.pin.changed" && committedSwitch) {
      const stage = stages.get(committedSwitch);
      if (!stage || stage.digest !== digest) throw new Error("invalid pane receipt");
      stage.committed = true;
    }
  }
  return [...stages.values()].filter(stage => includePending || stage.committed);
}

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
  appendFileSync(journalPath, line, { mode: 0o600, flush: true });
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

// The caller holds the layout lock. Keep the original records intact for the journal.
function replacePin(groups: LayoutGroup[], group: LayoutGroup, from: string, to: string) {
  const affected = (id?: string) => id === from || id === to;
  const normalized = () => normalizeLayoutConfig({ groups: [group] }).groups[0];
  const original = normalized();
  const pins = group.pinned;
  if (!pins || !original || original.readOnlyReason || original.remote || original.pinned?.length !== pins.length) {
    return "invalid-source-group";
  }
  for (const g of groups) {
    if (g !== group && (group.id ? g?.id === group.id : !g?.id && g?.title === group.title)) {
      return "ambiguous-group-key";
    }
    const refs = Array.isArray(g?.managers)
      ? g.managers.filter(m => affected(m?.agentRef) || affected(m?.assignmentRef)) : [];
    if (affected(g?.managerConvId) || affected(g?.supervisorAssignmentRef) ||
        (g.supervisorAssignmentRef !== undefined && refs.some(m => m.assignmentRef === g.supervisorAssignmentRef))) {
      return "supervisor-pin-cannot-be-removed";
    }
    if (g !== group && refs.length) return "cross-group-manager";
  }

  const managers = group.managers ?? [];
  const before = {
    pins: pins.flatMap((pin, index) => affected(pin.convId) ? [{ index, pin }] : []),
    managers: managers.flatMap((manager, index) => affected(manager.agentRef) ? [{ index, manager }] : []),
  };
  const at = pins.findIndex(p => p.convId === from);
  const existing = pins.findIndex(p => p.convId === to);
  if (group.schemaVersion === 1) {
    // Only agentRef can move. An assignment alias cannot prove a conversation binding.
    const sources = managers.filter(m => m.agentRef === from);
    const targets = managers.filter(m => m.agentRef === to);
    const source = sources[0], target = targets[0];
    if (!source || sources.length !== 1 || targets.length > 1 ||
        managers.some(m => affected(m.assignmentRef)) ||
        before.managers.some(({ manager }) => managers.some(m =>
          m !== manager && (m.assignmentRef === manager.assignmentRef || m.agentRef === manager.assignmentRef)))) {
      return "ambiguous-manager-transfer";
    }
    const restore = source.restoreTarget;
    if (!source.pinned || !restore || source.roleRef !== "conductor" ||
        source.targetWorkspaceId !== restore.workspaceId ||
        !group.members?.some(m => m.home && m.status === "active" && m.tenantId === source.tenantId &&
          m.workspaceId === restore.workspaceId)) return "invalid-conductor-manager";
    if (target) {
      if (target.pinned !== (existing >= 0) || target.tenantId !== source.tenantId ||
          target.roleRef !== source.roleRef || target.targetWorkspaceId !== source.targetWorkspaceId ||
          (target.restoreTarget && (target.restoreTarget.workspaceId !== restore.workspaceId ||
            target.restoreTarget.scopeRef !== restore.scopeRef))) return "incompatible-manager";
      const { restoreTarget: _, ...prior } = source;
      managers[managers.indexOf(source)] = { ...prior, pinned: false };
      managers[managers.indexOf(target)] = { ...target, pinned: true, restoreTarget: restore };
    } else {
      managers[managers.indexOf(source)] = { ...source, agentRef: to };
    }
  }
  pins[at] = { ...pins[at]!, convId: to };
  if (existing >= 0) pins.splice(existing, 1);
  const result = normalized();
  if (!result || result.readOnlyReason || result.pinned?.length !== pins.length) return "invalid-result-group";
  return { replacement: to, before };
}

/**
 * Pin, unpin or replace a conversation in a portfolio group, atomically.
 * Rejects deletion of the pin pointed by `managerConvId` /
 * `supervisorAssignmentRef`, duplicate `convId` across groups, and missing
 * supervisor targets. Never lifts a manual owner stop.
 */
export function writePortfolioPin(args: {
  configPath: string;
  convId: string;
  label?: string;
  restoreTarget?: { workspaceId: string; scopeRef: string };
  expectedRevision?: number;
  /** Validate under the lock and report `changed` without writing the config or journal. */
  dryRun?: boolean;
  opId?: string;
} & (
  | { action: PinWriteAction; target: string }
  | { action: "replace"; replacement: string; switchProof?: PaneSwitch }
  | { action: "retool"; newConvId?: string; profile: string }
)): PinWriteResult {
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
      if (code === "ENOENT") return fail(args.action === "replace" && args.switchProof?.reverseOf ? "error" : "not-found", "config-not-found");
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
    const proof = args.action === "replace" ? args.switchProof : undefined;
    // Resolve retries before looking for a pin that the first attempt may have displaced.
    const receipts = proof ? readPaneReceipts(configPath, true) : [];
    const previous = receipts.find(r => r.id === proof?.id);
    const forward = proof?.reverseOf && receipts.find(r => r.id === proof.reverseOf);
    const layoutRevision = proof ? revisionOf(layout ?? null) : "";
    const conflict = () => fail("error", "pane-receipt-conflict");
    if (proof && args.action === "replace") {
      if (previous) {
        if (previous.convId !== args.convId || previous.replacement !== args.replacement ||
            previous.reverseOf !== proof.reverseOf || Object.entries(proof).some(([k,v]) => previous[k as keyof PaneSwitch] !== v)) return conflict();
        const saved = { ok: true, status: "saved", changed: false, groupKey: previous.groupKey, opId } as const;
        if (previous.committed) return saved;
        if (layoutRevision === previous.postRevision) {
          appendPolicyJournal(configPath, { opId, detail: "portfolio.pin.changed", committedSwitch: proof.id, digest: previous.digest });
          return saved;
        }
        if (layoutRevision !== previous.layoutRevision) return conflict();
      }
      if (proof.reverseOf !== undefined && (!forward || !forward.committed || forward.reverseOf ||
          forward.scope !== proof.scope || forward.localCloneKey !== proof.localCloneKey || forward.cwd !== proof.cwd ||
          forward.claimedAt !== proof.claim || forward.sourceRun !== proof.receiverRun || forward.receiverRun !== proof.sourceRun ||
          forward.convId !== args.replacement || forward.replacement !== args.convId || layoutRevision !== forward.postRevision ||
          receipts.some(r => r.reverseOf === forward.id && r.id !== proof.id))) return conflict();
    }
    if (!layout || !Array.isArray(layout.groups)) {
      return fail("not-found", "no-layout-groups");
    }
    const rawGroups = layout.groups as unknown[];
    const pinGroups = (id: string) => rawGroups.flatMap((raw, i) => {
      const pins = (raw as LayoutGroup | null)?.pinned;
      return Array.isArray(pins) ? pins.flatMap(pin => pin?.convId === id ? [i] : []) : [];
    });
    const { indices, reason } = args.action === "replace"
      ? { indices: pinGroups(args.convId), reason: undefined }
      : args.action === "retool"
        ? {
            indices: rawGroups.flatMap((raw, i) => {
              const g = raw as Record<string, unknown> | null;
              if (!g || typeof g !== "object") return [];
              const inPins = Array.isArray(g.pinned) && g.pinned.some(
                (p) => p !== null && typeof p === "object" && (p as Record<string, unknown>).convId === args.convId,
              );
              const inMgrs = Array.isArray(g.managers) && g.managers.some(
                (m) => m !== null && typeof m === "object" && (m as Record<string, unknown>).agentRef === args.convId,
              );
              return inPins || g.managerConvId === args.convId || inMgrs ? [i] : [];
            }),
            reason: undefined,
          }
        : resolveGroupIndex(rawGroups, args.target);
    if (reason) return fail("not-found", reason);
    if (indices.length === 0) return fail("not-found", "group-not-found");
    if (indices.length > 1) return fail("ambiguous", args.action === "replace" || args.action === "retool"
      ? `duplicate-convId:${args.convId}` : `multiple groups match "${args.target}"`);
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
    if (args.action === "retool") {
      if (args.newConvId !== undefined && (!args.newConvId || /\s/.test(args.newConvId))) {
        return fail("error", "invalid-replacement");
      }
      if (!args.profile || /\s/.test(args.profile)) return fail("error", "invalid-profile");
      if (args.newConvId !== undefined && args.newConvId !== args.convId && pinGroups(args.newConvId).length > 0) {
        return fail("ambiguous", `duplicate-convId:${args.newConvId}`);
      }
    } else if (args.action !== "unpin") {
      const id = args.action === "replace" ? args.replacement : args.convId;
      if (typeof id !== "string" || !id || /\s/.test(id) || (args.action === "replace" && id === args.convId)) {
        return fail("error", "invalid-replacement");
      }
      const matches = pinGroups(id);
      if (matches.some(i => i !== idx) || (args.action === "replace" && matches.length > 1)) {
        return fail(args.action === "pin" ? "error" : "ambiguous", `duplicate-convId:${id}`);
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
    let transfer;
    const before = proof ? structuredClone(group as LayoutGroup) : undefined;
    if (args.action === "retool") {
      const nextConvId = args.newConvId ?? args.convId;
      for (let i = 0; i < pins.length; i++) {
        const p = pins[i];
        if (p && typeof p === "object" && (p as Record<string, unknown>).convId === args.convId) {
          const rec = p as Record<string, unknown>;
          if (rec.convId !== nextConvId || rec.profile !== args.profile) {
            pins[i] = { ...rec, convId: nextConvId, profile: args.profile };
            changed = true;
          }
        }
      }
      if (args.newConvId !== undefined && group.managerConvId === args.convId && group.managerConvId !== nextConvId) {
        group.managerConvId = nextConvId;
        changed = true;
      }
      if (Array.isArray(group.managers)) {
        group.managers = group.managers.map((m) => {
          if (m && typeof m === "object" && (m as Record<string, unknown>).agentRef === args.convId) {
            const rec = m as Record<string, unknown>;
            if (rec.agentRef !== nextConvId || rec.profileRef !== args.profile) {
              changed = true;
              return { ...rec, agentRef: nextConvId, profileRef: args.profile };
            }
          }
          return m;
        });
      }
      if (!changed) {
        return { ok: true, status: "saved", changed: false, opId, groupKey: groupKeyOf(group, idx) };
      }
    } else if (args.action === "replace") {
      if (forward) {
        if (groupKeyOf(group, idx) !== forward.groupKey) return conflict();
        rawGroups[idx] = forward.before;
        if (revisionOf(layout) !== forward.layoutRevision) return conflict();
      } else transfer = replacePin(rawGroups as LayoutGroup[], group as LayoutGroup, args.convId, args.replacement);
      if (typeof transfer === "string") {
        return fail(transfer === "supervisor-pin-cannot-be-removed" ? "permanent" : "error", transfer);
      }
      changed = true;
    } else if (args.action === "pin") {
      if (at >= 0) {
        const existing = pins[at] as Record<string, unknown>;
        if (existing.label !== args.label) {
          pins[at] = { ...existing, label: args.label! };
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
    if (args.action !== "replace" && (args.action !== "retool" || Array.isArray(group.pinned))) {
      group.pinned = pins;
    }
    // Atomic replace in the same directory (tmp + fsync + rename).
    const nextText = JSON.stringify(root, null, 2) + "\n";
    // Validate the mutated JSON parses and preserves the group count.
    const reparsed = JSON.parse(nextText) as Record<string, unknown>;
    const reparsedGroups = (reparsed.layout as Record<string, unknown>).groups as unknown[];
    if (reparsedGroups.length !== rawGroups.length) {
      return fail("error", "group-count-changed");
    }
    if (args.dryRun) {
      return { ok: true, status: "saved", changed, opId, groupKey: groupKeyOf(group, idx) };
    }
    let digest: string | undefined;
    if (proof && before && args.action === "replace") {
      const pane: Receipt = { ...proof, convId: args.convId, replacement: args.replacement, groupKey: groupKeyOf(group, idx),
        before, after: rawGroups[idx] as LayoutGroup, layoutRevision, postRevision: revisionOf(layout) };
      digest = revisionOf(pane);
      if (previous && previous.digest !== digest) return conflict();
      if (!previous) appendPolicyJournal(configPath, { opId, detail: "portfolio.pin.staged", pane });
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
      ...(proof && { committedSwitch: proof.id, digest }),
      ...(transfer && { ...transfer, groupKey: groupKeyOf(group, idx) }),
      group: group.title,
      convId: args.convId,
      ...(args.action === "retool" ? { profile: args.profile, ...(args.newConvId ? { newConvId: args.newConvId } : {}) } : {}),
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
