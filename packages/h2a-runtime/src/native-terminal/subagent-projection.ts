/**
 * Incremental, read-only, exact-identity projection for conductor sub-agents
 * (`ARCH.md §1 L2.1 & L2.2`).
 *
 * - Mirrors `packages/h2a/src/runtime/local-files/store.ts:1038-1076`:
 *   `subagents.jsonl` (append-only registrations) and `subagent-audit.jsonl`
 *   (append-only lifecycle events where any `type === "revoked"` revokes
 *   the sub-agent).
 * - Reads asynchronously in 64 KiB chunks with per-file incremental offsets so
 *   files larger than 64 KiB are NEVER rejected and the station input thread
 *   never blocks.
 * - Fails closed on unreadable, corrupt, or truncated files by flagging
 *   `incomplete: true` with `"provenance indéterminée"` so affected activations
 *   are suspended.
 * - Preserves exact case-sensitive parent and child identities (no case
 *   folding, no label-based merging).
 * - Requires a `local-native` registry row AND a unique live native host +
 *   generation + incarnation match to expose an attachable `sessionId`.
 */

import { open, stat } from "node:fs/promises";
import { join } from "node:path";

import type { RegistryEntry } from "../registry.js";
import {
  isWellFormedBootId,
  readBootId,
  readBootTimeMs,
  rowRecordedUnderAnotherBoot,
} from "../proc-identity.js";
import {
  projectDelegatedExecutions,
  type H2AMcpDelegationAttestationV1,
} from "../status-projection.js";
import { localSessionAgentPanePid, type LocalSession } from "../tmux.js";
import {
  resolveNativeOwner,
  type NativeInventory,
  type NativeInventoryClient,
} from "./fleet.js";
import {
  normalizeDisplayRole,
  type RightPanelDelegatedChild,
  type RightPanelDelegatedChildBinding,
} from "./right-panel.js";

export const PROVENANCE_INDETERMINATE_LABEL = "provenance indéterminée";
const CHUNK_BYTES = 64 * 1024;

/** Legacy lane names may carry a role as a complete token, e.g. fable-plan-review. */
function roleFromLaneName(name: string | undefined): string | undefined {
  const tokens = name?.toLowerCase().split(/[^a-z0-9]+/) ?? [];
  const roles = new Set<string>();
  for (const token of tokens) {
    if (token === "builder" || token === "build") roles.add("builder");
    if (token === "reviewer" || token === "review") roles.add("reviewer");
    if (token === "architect" || token === "archi") roles.add("archi");
    if (token === "conductor") roles.add("conductor");
  }
  return roles.size === 1 ? [...roles][0] : undefined;
}

function declaredSubagentRole(raw: unknown): string | undefined {
  const role = normalizeDisplayRole(raw);
  return role === "agent" ? undefined : role;
}

export type RegisteredSubagentRecord = Readonly<{
  id: string;
  parentInstance: string;
  label: string;
  role?: string | undefined;
}>;

export type SubagentRegistryProjection = Readonly<{
  /** Active (non-revoked) registered sub-agents indexed by EXACT case-sensitive `parentInstance`. */
  byParent: ReadonlyMap<string, readonly RegisteredSubagentRecord[]>;
  /** All revoked sub-agent IDs observed in `subagent-audit.jsonl`. */
  revokedIds: ReadonlySet<string>;
  /** True when either `subagents.jsonl` or `subagent-audit.jsonl` could not be completely verified. */
  incomplete: boolean;
  /** True specifically when `subagent-audit.jsonl` was unreadable, corrupt, or truncated. */
  auditIncomplete: boolean;
  /** Diagnostic reason when `incomplete === true`. */
  reason?: string;
}>;

export type SubagentProjectorOptions = Readonly<{
  /** Optional upper byte bound (used by tests to simulate incomplete reads; default unlimited). */
  maxFileBytes?: number;
}>;

type FileCursorState<T> = {
  dev: bigint;
  ino: bigint;
  offset: number;
  mtimeNs: bigint;
  remainder: string;
  incomplete: boolean;
  reason?: string;
  data: T;
};

type SubagentsData = {
  /** Ordered exact-id map of registered sub-agents. */
  recordsById: Map<string, RegisteredSubagentRecord>;
};

type AuditData = {
  revokedIds: Set<string>;
};

function sanitizeSubagentLabel(raw: string, maxChars = 64): string {
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const scalars = Array.from(cleaned);
  return scalars.length > maxChars
    ? `${scalars.slice(0, maxChars - 1).join("")}…`
    : cleaned;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readIncrementalJsonl<T>(args: {
  filePath: string;
  cache: Map<string, FileCursorState<T>>;
  createEmpty: () => T;
  applyLine: (data: T, parsed: unknown) => boolean;
  maxFileBytes?: number;
}): Promise<{
  readonly exists: boolean;
  readonly data: T;
  readonly incomplete: boolean;
  readonly reason?: string;
}> {
  const { filePath, cache, createEmpty, applyLine, maxFileBytes } = args;
  let st: Awaited<ReturnType<typeof stat>>;
  try {
    st = await stat(filePath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    cache.delete(filePath);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { exists: false, data: createEmpty(), incomplete: false };
    }
    return {
      exists: true,
      data: createEmpty(),
      incomplete: true,
      reason: `${PROVENANCE_INDETERMINATE_LABEL} (${error instanceof Error ? error.message : String(error)})`,
    };
  }

  if (!st.isFile()) {
    cache.delete(filePath);
    return {
      exists: true,
      data: createEmpty(),
      incomplete: true,
      reason: `${PROVENANCE_INDETERMINATE_LABEL} (not a regular file)`,
    };
  }

  const fileSize = Number(st.size);
  if (!Number.isSafeInteger(fileSize) || fileSize < 0) {
    return {
      exists: true,
      data: createEmpty(),
      incomplete: true,
      reason: `${PROVENANCE_INDETERMINATE_LABEL} (file size out of range)`,
    };
  }
  if (maxFileBytes !== undefined && fileSize > maxFileBytes) {
    return {
      exists: true,
      data: createEmpty(),
      incomplete: true,
      reason: `${PROVENANCE_INDETERMINATE_LABEL} (read budget exceeded)`,
    };
  }

  let cursor = cache.get(filePath);
  const replacedOrTruncated =
    cursor === undefined ||
    cursor.dev !== st.dev ||
    cursor.ino !== st.ino ||
    fileSize < cursor.offset ||
    cursor.incomplete;

  if (replacedOrTruncated) {
    cursor = {
      dev: st.dev,
      ino: st.ino,
      offset: 0,
      mtimeNs: st.mtimeNs,
      remainder: "",
      incomplete: false,
      data: createEmpty(),
    };
  } else if (
    cursor !== undefined &&
    fileSize === cursor.offset &&
    cursor.mtimeNs === st.mtimeNs &&
    cursor.remainder.length === 0
  ) {
    return {
      exists: true,
      data: cursor.data,
      incomplete: false,
    };
  }

  const activeCursor = cursor!;
  const prevOffset = activeCursor.offset;
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(filePath, "r");
    const chunkBuf = Buffer.allocUnsafe(CHUNK_BYTES);
    let pos = activeCursor.offset;
    let carry = activeCursor.remainder;
    let incomplete = false;
    let reason: string | undefined;

    while (pos < fileSize) {
      const toRead = Math.min(CHUNK_BYTES, fileSize - pos);
      const { bytesRead } = await fh.read(chunkBuf, 0, toRead, pos);
      if (bytesRead <= 0) {
        incomplete = true;
        reason = `${PROVENANCE_INDETERMINATE_LABEL} (short read)`;
        break;
      }
      pos += bytesRead;
      carry += chunkBuf.subarray(0, bytesRead).toString("utf8");

      let nlIdx = carry.indexOf("\n");
      while (nlIdx !== -1) {
        const line = carry.slice(0, nlIdx).trim();
        carry = carry.slice(nlIdx + 1);
        if (line.length > 0) {
          try {
            const parsed = JSON.parse(line) as unknown;
            if (!applyLine(activeCursor.data, parsed)) {
              incomplete = true;
              reason = `${PROVENANCE_INDETERMINATE_LABEL} (invalid record)`;
            }
          } catch {
            incomplete = true;
            reason = `${PROVENANCE_INDETERMINATE_LABEL} (corrupt jsonl line)`;
          }
        }
        nlIdx = carry.indexOf("\n");
      }
    }

    // Handle a final non-empty line without trailing newline: accept ONLY if
    // it is a complete, valid JSON object; otherwise mark incomplete (truncated write).
    if (carry.trim().length > 0) {
      const trimmed = carry.trim();
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (applyLine(activeCursor.data, parsed)) {
          carry = "";
        } else {
          incomplete = true;
          reason = `${PROVENANCE_INDETERMINATE_LABEL} (invalid trailing record)`;
        }
      } catch {
        incomplete = true;
        reason = `${PROVENANCE_INDETERMINATE_LABEL} (truncated jsonl line)`;
      }
    }

    activeCursor.offset = pos;
    activeCursor.mtimeNs = st.mtimeNs;
    activeCursor.remainder = carry;
    activeCursor.incomplete = incomplete;
    if (reason !== undefined) activeCursor.reason = reason;
    else delete activeCursor.reason;

    // Cache only complete reads so a transient mid-write truncation retries cleanly.
    if (!incomplete && pos >= prevOffset) {
      cache.set(filePath, activeCursor);
    } else {
      cache.delete(filePath);
    }

    return {
      exists: true,
      data: activeCursor.data,
      incomplete,
      ...(reason !== undefined ? { reason } : {}),
    };
  } catch (error) {
    cache.delete(filePath);
    return {
      exists: true,
      data: createEmpty(),
      incomplete: true,
      reason: `${PROVENANCE_INDETERMINATE_LABEL} (${error instanceof Error ? error.message : String(error)})`,
    };
  } finally {
    if (fh !== undefined) {
      try {
        await fh.close();
      } catch {
        /* best effort */
      }
    }
  }
}

/**
 * Stateful, read-only incremental projector over `<h2aRoot>/registry/subagents.jsonl`
 * and `subagent-audit.jsonl` (`ARCH.md §1 L2.1`).
 */
export class SubagentRegistryProjector {
  readonly #subagentsCache = new Map<string, FileCursorState<SubagentsData>>();
  readonly #auditCache = new Map<string, FileCursorState<AuditData>>();

  clear(): void {
    this.#subagentsCache.clear();
    this.#auditCache.clear();
  }

  async read(
    h2aRoot: string | undefined,
    opts?: SubagentProjectorOptions,
  ): Promise<SubagentRegistryProjection> {
    if (!h2aRoot) {
      return {
        byParent: new Map(),
        revokedIds: new Set(),
        incomplete: false,
        auditIncomplete: false,
      };
    }
    const registryDir = join(h2aRoot, "registry");
    const subagentsPath = join(registryDir, "subagents.jsonl");
    const auditPath = join(registryDir, "subagent-audit.jsonl");

    const [subRes, auditRes] = await Promise.all([
      readIncrementalJsonl<SubagentsData>({
        filePath: subagentsPath,
        cache: this.#subagentsCache,
        createEmpty: () => ({ recordsById: new Map() }),
        ...(opts?.maxFileBytes !== undefined ? { maxFileBytes: opts.maxFileBytes } : {}),
        applyLine: (data, parsed) => {
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
          const row = parsed as {
            id?: unknown;
            parentInstance?: unknown;
            name?: unknown;
            role?: unknown;
          };
          if (
            typeof row.id !== "string" ||
            row.id.length === 0 ||
            typeof row.parentInstance !== "string" ||
            row.parentInstance.length === 0 ||
            typeof row.name !== "string" ||
            row.name.trim().length === 0
          ) {
            return false;
          }
          // Preserve exact case-sensitive `id` and `parentInstance` (ARCH.md §1 L2.2).
          if (!data.recordsById.has(row.id)) {
            const role = normalizeDisplayRole(row.role);
            data.recordsById.set(row.id, {
              id: row.id,
              parentInstance: row.parentInstance,
              label: sanitizeSubagentLabel(row.name, 64) || row.name,
              ...(role !== undefined ? { role } : {}),
            });
          }
          return true;
        },
      }),
      readIncrementalJsonl<AuditData>({
        filePath: auditPath,
        cache: this.#auditCache,
        createEmpty: () => ({ revokedIds: new Set() }),
        ...(opts?.maxFileBytes !== undefined ? { maxFileBytes: opts.maxFileBytes } : {}),
        applyLine: (data, parsed) => {
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
          const row = parsed as { subagent?: unknown; type?: unknown };
          if (typeof row.subagent !== "string" || row.subagent.length === 0 || typeof row.type !== "string") {
            return false;
          }
          if (row.type === "revoked") {
            data.revokedIds.add(row.subagent);
          }
          return true;
        },
      }),
    ]);

    const incomplete = subRes.incomplete || auditRes.incomplete;
    const auditIncomplete = auditRes.incomplete;
    const reason = auditRes.reason ?? subRes.reason;

    const byParent = new Map<string, RegisteredSubagentRecord[]>();
    for (const rec of subRes.data.recordsById.values()) {
      if (auditRes.data.revokedIds.has(rec.id)) continue;
      const list = byParent.get(rec.parentInstance) ?? [];
      list.push(rec);
      byParent.set(rec.parentInstance, list);
    }

    return {
      byParent,
      revokedIds: new Set(auditRes.data.revokedIds),
      incomplete,
      auditIncomplete,
      ...(reason !== undefined ? { reason } : {}),
    };
  }
}

const sharedSubagentProjector = new SubagentRegistryProjector();

export async function readSubagentRegistryProjection(
  h2aRoot: string | undefined,
  projector: SubagentRegistryProjector = sharedSubagentProjector,
  opts?: SubagentProjectorOptions,
): Promise<SubagentRegistryProjection> {
  return projector.read(h2aRoot, opts);
}

/**
 * Check fresh revocation status of a single sub-agent right before click
 * activation (`ARCH.md §1 L2.2`). Always reads `subagent-audit.jsonl`
 * incrementally off the input thread.
 */
export async function checkSubagentRevocationFresh(
  h2aRoot: string | undefined,
  idsToCheck: readonly string[],
  projector: SubagentRegistryProjector = sharedSubagentProjector,
  opts?: SubagentProjectorOptions,
): Promise<
  | { readonly state: "ok" }
  | { readonly state: "revoked"; readonly revokedId: string }
  | { readonly state: "incomplete"; readonly reason: string }
> {
  if (!h2aRoot || idsToCheck.length === 0) return { state: "ok" };
  const projection = await projector.read(h2aRoot, opts);
  if (projection.auditIncomplete) {
    return {
      state: "incomplete",
      reason: projection.reason ?? PROVENANCE_INDETERMINATE_LABEL,
    };
  }
  for (const id of idsToCheck) {
    if (projection.revokedIds.has(id)) {
      return { state: "revoked", revokedId: id };
    }
  }
  return { state: "ok" };
}

export type AttachableNativeChildResolution =
  | {
      readonly state: "attachable";
      readonly binding: RightPanelDelegatedChildBinding;
    }
  | {
      readonly state: "not-native" | "absent" | "ambiguous-owner" | "unknown" | "mismatch";
      readonly detail?: string;
    };

/**
 * Require a `local-native` registry row AND a unique running native host +
 * generation + incarnation match before exposing an attachable `sessionId`
 * (`ARCH.md §1 L2.2`).
 *
 * - A `local-tmux` row with a homonymous session name NEVER matches a native terminal.
 * - Two native hosts carrying the same session id return `"ambiguous-owner"`.
 * - A host socket or PID mismatch against the registry row returns `"mismatch"`.
 *
 * The SESSION ID is the join key, never the pid or the socket: a session
 * resumed after a reboot (`claude --resume`, or a relaunch with Remote Control)
 * legitimately comes back under a NEW pid and a NEW socket, and the registry
 * row keeps describing the old ones. Such a row is compared on its boot id
 * instead — a row written during another boot cannot describe a process that
 * is running now, so its pid and socket are stale evidence and are ignored.
 * A row written during the SAME boot keeps the strict pid/socket proof.
 */
export function resolveAttachableNativeChild(
  entry: RegistryEntry | undefined,
  nativeInventory: NativeInventory<NativeInventoryClient>,
  opts: {
    readonly currentBootId?: string | undefined;
    readonly currentBootTimeMs?: number | undefined;
  } = {},
): AttachableNativeChildResolution {
  if (
    entry === undefined ||
    entry.kind !== "local-native" ||
    entry.endedAt !== undefined ||
    typeof entry.tmuxSession !== "string" ||
    entry.tmuxSession.length === 0
  ) {
    return { state: "not-native" };
  }

  const owner = resolveNativeOwner(entry.tmuxSession, nativeInventory);
  if (owner.state === "ambiguous-owner") {
    return {
      state: "ambiguous-owner",
      detail: `two hosts own ${entry.tmuxSession}`,
    };
  }
  if (owner.state === "unknown") {
    return { state: "unknown", detail: owner.reason };
  }
  if (owner.state === "absent" || owner.session.status !== "running") {
    return { state: "absent" };
  }

  if (
    !owner.socketPath ||
    typeof owner.session.generation !== "string" ||
    owner.session.generation.length === 0 ||
    typeof owner.session.incarnation !== "string" ||
    owner.session.incarnation.length === 0
  ) {
    return { state: "mismatch", detail: "missing host generation/incarnation" };
  }

  const anotherBoot = registryRowFromAnotherBoot(entry, opts);
  if (
    entry.ownerHostSocketPath !== undefined &&
    entry.ownerHostSocketPath.length > 0 &&
    entry.ownerHostSocketPath !== owner.socketPath &&
    !anotherBoot
  ) {
    return { state: "mismatch", detail: "ownerHostSocketPath mismatch" };
  }

  if (
    entry.pid !== undefined &&
    entry.pid > 0 &&
    owner.session.pid > 0 &&
    entry.pid !== owner.session.pid &&
    !anotherBoot
  ) {
    return { state: "mismatch", detail: "pid mismatch" };
  }

  return {
    state: "attachable",
    binding: {
      sessionId: owner.session.id,
      socketPath: owner.socketPath,
      generation: owner.session.generation,
      incarnation: owner.session.incarnation,
      ...(owner.session.pid > 0 ? { pid: owner.session.pid } : {}),
    },
  };
}

/**
 * True when the row was written during a DIFFERENT boot than the reader's, so
 * every pid/socket it records belongs to a process that cannot be the one
 * running now. Checks the row's own `bootId` first, then `pgidBootId`, and
 * falls back to `lastSeenAt < currentBootTimeMs` for pre-rc.16 rows carrying
 * neither stamp.
 */
export function registryRowFromAnotherBoot(
  entry: Pick<RegistryEntry, "bootId" | "pgidBootId" | "lastSeenAt">,
  opts: {
    readonly currentBootId?: string | undefined;
    readonly currentBootTimeMs?: number | undefined;
  } = {},
): boolean {
  const currentBootId = opts.currentBootId ?? readBootId();
  if (rowRecordedUnderAnotherBoot(entry, currentBootId)) return true;
  if (!isWellFormedBootId(entry.bootId) && !isWellFormedBootId(entry.pgidBootId)) {
    const bootMs = opts.currentBootTimeMs ?? readBootTimeMs();
    if (bootMs !== undefined && bootMs > 0) {
      const seenMs = Date.parse(entry.lastSeenAt);
      if (Number.isFinite(seenMs) && seenMs > 0 && seenMs < bootMs) return true;
    }
  }
  return false;
}

function delegatedChildLabel(entry: RegistryEntry | undefined, fallbackId: string): string {
  const raw = entry?.label ?? entry?.tmuxSession ?? fallbackId;
  return sanitizeSubagentLabel(raw, 64) || fallbackId;
}

function delegatedChildRole(
  entry: RegistryEntry | undefined,
  id: string,
  sessionId: string | undefined,
  roles: ReadonlyMap<string, string> | undefined,
): string | undefined {
  return declaredSubagentRole(entry?.role) ??
    declaredSubagentRole(sessionId === undefined ? undefined : roles?.get(sessionId)) ??
    declaredSubagentRole(roles?.get(id)) ??
    roleFromLaneName(entry?.label) ??
    roleFromLaneName(entry?.tmuxSession ?? id) ??
    roleFromLaneName(entry?.cwd.match(/\/(?:\.lanes|\.worktrees|worktrees)\/([^/]+)/)?.[1]);
}

/** Match the local MCP producer's default store when owner restore has no H2A_ROOT. */
export function resolvePanelH2aRoot(home: string, configuredRoot: string | undefined): string {
  return configuredRoot || join(home, "h2a-workspace", ".h2a");
}

/**
 * Project all sub-agents of one conductor parent by EXACT identity (`ARCH.md §1 L2.1 & L2.2`):
 * 1. F9 MCP-attested and `cli:h2a-delegate` workers (via `projectDelegatedExecutions`,
 *    with unambiguous native PID lookup so two hosts cannot forge an attestation).
 * 2. Parent-linked non-MCP `cli:h2a-delegate` jobs (exact parent id / instance match).
 * 3. Logical sub-agents registered in `subagents.jsonl` (exact case-sensitive
 *    `parentInstance`, state `"registered"`, never merged by label).
 */
export function projectChildrenForConductor(args: {
  parentSessionId: string;
  parentConversationId?: string | undefined;
  parentInstances: readonly string[];
  parentTool: string;
  registryEntries: readonly RegistryEntry[];
  registryKnown: boolean;
  registryById: ReadonlyMap<string, RegistryEntry>;
  nativeInventory: NativeInventory<NativeInventoryClient>;
  liveTmuxSessions: readonly LocalSession[];
  mcpAttestations: Readonly<{
    values: readonly H2AMcpDelegationAttestationV1[];
    known: boolean;
  }>;
  subagentProjection: SubagentRegistryProjection;
  hasActiveDelegationCandidates: boolean;
  /** Optional declared role lookup by session id or registry/agent id (`ARCH.md §3`). */
  roleBySessionId?: ReadonlyMap<string, string> | undefined;
}): {
  readonly children: RightPanelDelegatedChild[];
  readonly degraded: boolean;
  readonly degradedReason?: string;
} {
  const {
    parentSessionId,
    parentConversationId,
    parentInstances,
    parentTool,
    registryEntries,
    registryKnown,
    registryById,
    nativeInventory,
    liveTmuxSessions,
    mcpAttestations,
    subagentProjection,
    hasActiveDelegationCandidates,
    roleBySessionId,
  } = args;

  // A row written during another boot carries a pid and a socket that no
  // running process can match; the session id is what still joins it to its
  // live handle after a reboot+resume.
  const currentBootId = readBootId();
  const currentBootTimeMs = readBootTimeMs();

  const liveTmuxNames = new Set(liveTmuxSessions.map((s) => s.name));
  const resolveUnambiguousNativeWorkerPid = (workerSession: string): number | undefined => {
    const owner = resolveNativeOwner(workerSession, nativeInventory);
    if (owner.state === "found" && owner.session.status === "running" && owner.session.pid > 0) {
      return owner.session.pid;
    }
    return undefined;
  };

  const ownerInstance = parentInstances.length === 1 ? parentInstances[0] : undefined;
  const children: RightPanelDelegatedChild[] = [];
  const seenChildIds = new Set<string>();
  let degraded = false;
  let degradedReason: string | undefined;

  const markDegraded = (reason?: string): void => {
    degraded = true;
    if (degradedReason === undefined) {
      degradedReason = reason ?? PROVENANCE_INDETERMINATE_LABEL;
    }
  };

  if (subagentProjection.incomplete) {
    markDegraded(subagentProjection.reason ?? PROVENANCE_INDETERMINATE_LABEL);
  }

  if (hasActiveDelegationCandidates || !mcpAttestations.known) {
    const projected = projectDelegatedExecutions(
      registryEntries,
      registryKnown,
      liveTmuxSessions,
      parentSessionId,
      ownerInstance,
      mcpAttestations.values,
      mcpAttestations.known,
      localSessionAgentPanePid,
      resolveUnambiguousNativeWorkerPid,
    );
    if (projected.degraded && !registryKnown) markDegraded("registre de sessions illisible");
    if (!mcpAttestations.known) markDegraded("attestations MCP illisibles");
    if (projected.degraded) markDegraded("registre sans lien parent");
    for (const exec of projected.executions) {
      if (subagentProjection.revokedIds.has(exec.id)) continue;
      if (seenChildIds.has(exec.id)) continue;
      seenChildIds.add(exec.id);
      const entry = registryById.get(exec.id);
      const nativeRes = resolveAttachableNativeChild(entry, nativeInventory, {
        currentBootId,
        currentBootTimeMs,
      });
      const suspended = subagentProjection.auditIncomplete;
      const sessionId = nativeRes.state === "attachable" ? nativeRes.binding.sessionId : entry?.tmuxSession;
      const role = delegatedChildRole(entry, exec.id, sessionId, roleBySessionId);
      children.push({
        id: exec.id,
        label: delegatedChildLabel(entry, exec.id),
        tool: exec.tool,
        ...(role !== undefined ? { role } : {}),
        state: exec.state,
        origin: exec.origin,
        ...(nativeRes.state === "attachable" && !suspended
          ? {
              sessionId: nativeRes.binding.sessionId,
              nativeBinding: nativeRes.binding,
            }
          : {}),
        ...(suspended ? { activationSuspended: true } : {}),
      });
    }
  }

  // The sidecar records launches, even after their worker exits. A matching
  // launch row may be shown for consultation, without granting attachment.
  // Conversation IDs allow an earlier parent session name for the same pin.
  for (const attestation of mcpAttestations.values) {
    const registeredParents = registryEntries.filter((row) =>
      row.tmuxSession === attestation.delegatorTmuxSession && row.convId !== undefined);
    const sameConversation = parentConversationId !== undefined &&
      registeredParents.length > 0 &&
      registeredParents.every((row) => row.convId === parentConversationId);
    const sameInstance = attestation.delegatorTmuxSession === parentSessionId &&
      parentInstances.includes(attestation.delegatorInstance);
    if (!sameInstance && !sameConversation) continue;
    const matches = registryEntries.filter((row) =>
      row.tmuxSession === attestation.workerTmuxSession &&
      row.pid === attestation.workerPid &&
      (row.sessionClass === "background" || row.role === "job"));
    const entry = matches.length === 1 ? matches[0] : undefined;
    if (!entry) {
      markDegraded("session du worker MCP non prouvée");
      continue;
    }
    if (attestation.recordedAt === undefined ||
        !(Date.parse(entry.enrolledAt) <= Date.parse(attestation.recordedAt))) continue;
    if (seenChildIds.has(entry.id) || subagentProjection.revokedIds.has(entry.id)) continue;
    seenChildIds.add(entry.id);
    const role = delegatedChildRole(entry, entry.id, attestation.workerTmuxSession, roleBySessionId);
    children.push({
      id: entry.id,
      label: delegatedChildLabel(entry, entry.id),
      tool: entry.tool,
      ...(role !== undefined ? { role } : {}),
      origin: "mcp:h2a_run",
      state: entry.jobState === "failed" ? "failed"
        : entry.endedAt !== undefined || entry.jobState === "done" ? "done" : "unavailable",
    });
  }

  // Parent-linked non-MCP delegated jobs (exact parent identity match, NO label merging).
  for (const entry of registryEntries) {
    if (entry.role !== "job" || entry.endedAt !== undefined || entry.jobState === "done") continue;
    if (entry.delegationOrigin === "mcp:h2a_run") continue; // Enforce F9 attestation boundary.
    const matchesParent =
      entry.parent !== undefined &&
      (entry.parent === parentSessionId || parentInstances.includes(entry.parent));
    if (!matchesParent) continue;
    if (subagentProjection.revokedIds.has(entry.id)) continue;
    if (seenChildIds.has(entry.id)) continue;

    seenChildIds.add(entry.id);
    const label = delegatedChildLabel(entry, entry.id);
    const nativeRes = resolveAttachableNativeChild(entry, nativeInventory, { currentBootId });

    // Separate registration from observed live execution (`ARCH.md §1 L2.1`).
    let state: RightPanelDelegatedChild["state"];
    if (entry.jobState === "throttled" || entry.jobState === "failed" || entry.jobState === "pending") {
      state = entry.jobState;
    } else if (entry.jobState === "running") {
      const observedLive =
        nativeRes.state === "attachable" ||
        (entry.kind === "local-tmux" &&
          entry.tmuxSession !== undefined &&
          liveTmuxNames.has(entry.tmuxSession)) ||
        (entry.kind === "local" && entry.pid !== undefined && entry.pid > 0 && isPidAlive(entry.pid));
      state = observedLive ? "running" : "registered";
    } else {
      state = "registered";
    }

    const suspended = subagentProjection.auditIncomplete;
    const sessionId = nativeRes.state === "attachable" ? nativeRes.binding.sessionId : entry.tmuxSession;
    const role = delegatedChildRole(entry, entry.id, sessionId, roleBySessionId);
    children.push({
      id: entry.id,
      label,
      tool: entry.tool,
      ...(role !== undefined ? { role } : {}),
      state,
      origin: "cli:h2a-delegate",
      ...(nativeRes.state === "attachable" && !suspended
        ? {
            sessionId: nativeRes.binding.sessionId,
            nativeBinding: nativeRes.binding,
          }
        : {}),
      ...(suspended ? { activationSuspended: true } : {}),
    });
  }

  // Registered logical sub-agents (`subagents.jsonl`): EXACT case-sensitive parentInstance,
  // NEVER merged by label, always `state: "registered"` (logical registration only).
  for (const inst of parentInstances) {
    const subRows = subagentProjection.byParent.get(inst) ?? [];
    for (const sub of subRows) {
      if (seenChildIds.has(sub.id)) continue;
      seenChildIds.add(sub.id);
      const suspended = subagentProjection.incomplete || subagentProjection.auditIncomplete;
      const role = declaredSubagentRole(sub.role) ??
        declaredSubagentRole(roleBySessionId?.get(sub.id)) ??
        roleFromLaneName(sub.label);
      children.push({
        id: sub.id,
        label: sub.label,
        tool: parentTool,
        ...(role !== undefined ? { role } : {}),
        state: "registered",
        origin: "h2a-subagent",
        ...(suspended ? { activationSuspended: true } : {}),
      });
    }
  }

  // Unlinked legacy workers cannot be assigned by repo or label.
  if (children.length === 0 && hasActiveDelegationCandidates && parentInstances.length !== 1) {
    markDegraded("registre sans lien parent");
  }

  return {
    children,
    degraded,
    ...(degradedReason !== undefined ? { degradedReason } : {}),
  };
}
